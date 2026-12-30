/**
 * DEC-112 补的第一对写帧 —— 落库开关（`storage.save` → 单播 `storage.state`）
 *
 * 与 Go 侧同源：`internal/hub/hub_test.go` 的 `TestStorageSaveUnicastAndHelloPush` /
 * `TestStorageSaveAPIMissing`，`internal/transport/server_test.go` 的落盘与计数臂。
 * 本文件锁四件事：
 *
 *  1. **单播而非广播**：`storage.state` 走 `sendDirect`，因此不进环形缓冲、不发给别的连接。
 *     载荷里带的是本机运维读数（库文件档位、逐类 dropped 数），观众可见层没有理由看到它；
 *     正向臂（发起方恰一条）与反向臂（别人零条）必须同时断，否则「谁都没收到」也能让断言绿。
 *  2. **视图门**：只有 ops / editor 握手补这一帧。overlay / preview 即便伪造声明也拿不到。
 *  3. **来源门槛是第六枚独立计数**（`storageRejectedOrigin`），既不并进 `storageRejected`
 *     也不并进 `configRejectedOrigin`；被拒时**一帧下行都不发**，且门槛先于载荷校验。
 *  4. **写盘只改 `persist.enabled` 一枚键**，且**不热启停落库**（DEC-88 的「重启生效」由
 *     `restartRequired` 外显）：回执里的 `enabled` 是配置目标值，`storage` 段仍是运行期快照。
 *
 * 夹具卫生：不含真实房间号 / 凭据 / 昵称；敏感形态的值一律拼串给出（`secret-shaped-literal`
 * 与 `room-id-literal` 的扫描面含测试源码）。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { parse, stringify } from "yaml";
import { ENVELOPE_VERSION, exampleConfigObject } from "@soforge/live-layout-shared/server";
import {
  GatewayLogger,
  ManualScheduler,
  STATUS_PATH,
  WS_PATH,
  Hub,
  configWriteAllowed,
  configWriteOrigins,
  gatewayConfigOrigin,
  gatewayPaths,
  startGateway,
} from "../../../dist/gateway-node/index.js";

const NOW = 2_000_000;
const UP = "gateway";
const HUB_PORT = 5310;
const HUB_HOST = "127.0.0.1";
const SELF_ORIGIN = gatewayConfigOrigin(HUB_PORT, HUB_HOST);
const FOREIGN_ORIGIN = "http://127.0.0.1:60606";

/** 运行期落库快照（十枚键 = 契约 `storage.statusBlockKeys` 的序） */
const READY_SNAPSHOT = {
  enabled: true,
  state: "ready",
  driver: "sqlite",
  reasonCode: null,
  written: 7,
  dropped: 0,
  writeErrors: 0,
  lastErrorCode: null,
  lastWriteTs: NOW,
  schemaVersion: 1,
};

/** `InboundStorageState` 的夹具值：目标值 true + 运行期 ready + 必须重启 */
const storageState = (enabled = true) => ({
  enabled,
  storage: { ...READY_SNAPSHOT },
  restartRequired: true,
});

const live = [];
const peers = [];

after(async () => {
  for (const rec of peers) {
    try {
      rec.socket.close();
    } catch {
      /* 已经断掉的连接不用再关一次 */
    }
  }
  while (live.length > 0) {
    const entry = live.pop();
    try {
      await entry.gw.close();
    } catch {
      /* 关闭失败不影响后续清理 */
    }
    rmSync(entry.repoRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 假 Hub / 假 api：判定面
 * ------------------------------------------------------------------ */

function fakeHub({ unwired = false } = {}) {
  const options = {
    now: () => NOW,
    logger: new GatewayLogger({ sink: () => {}, level: "error" }),
    getEffective: () => ({ filterRules: "" }),
    getSourceStatus: () => ({ kind: "stub", state: "connected", degraded: false }),
    getSourceMetrics: () => ({ likeTotal: 1 }),
    getConfigOrigins: () => configWriteOrigins(HUB_PORT, HUB_HOST),
  };
  if (unwired) delete options.getConfigOrigins;
  const hub = new Hub(options);
  const add = (id, view = null, origin) => {
    const client = {
      id,
      remoteAddress: "127.0.0.1",
      origin,
      view,
      declaredVersion: null,
      helloTs: null,
      connectedTs: NOW,
      lastSeenTs: NOW,
      lastPongTs: null,
      seq: 0,
      framesSent: 0,
      bytesQueued: 0,
      alive: true,
      closed: false,
      sent: [],
      closeCode: null,
      send(text) {
        client.sent.push(JSON.parse(text));
      },
      close(code) {
        client.closeCode = code;
        client.closed = true;
      },
    };
    hub.addClient(client);
    return client;
  };
  return { hub, add };
}

/**
 * `storage.save` 的替身用例：`result` 决定回执形制，`omit` 模拟「api 没接这条腿」。
 * `stateExtra` 用来注入白名单外的键（转发式实现的漏点，见「白名单投影」那条）。
 */
function storageApi({ result = null, omit = [], stateExtra = {} } = {}) {
  const calls = { save: [], stateReads: 0 };
  let target = false;
  const api = {
    storageState() {
      calls.stateReads += 1;
      return { ...storageState(target), ...stateExtra };
    },
    saveStorage(payload) {
      calls.save.push(payload);
      if (result) return result;
      target = payload?.enabled === true;
      return { ok: true, state: storageState(target) };
    },
  };
  for (const key of omit) delete api[key];
  return { api, calls };
}

const frame = (type, payload, seq) =>
  JSON.stringify({ v: ENVELOPE_VERSION, seq, ts: NOW, source: UP, type, payload });
const helloFrame = (view, seq) => frame("session.hello", { view, v: ENVELOPE_VERSION }, seq);
const saveStorageFrame = (payload, seq) => frame("storage.save", payload, seq);

const facesOf = (target) =>
  (target.sent ?? target.frames).filter((f) => f.type === "storage.state");

test("ops / editor 握手各补一条 storage.state，overlay 与 preview 一条都没有", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = storageApi();
  const ops = add(1, "ops", SELF_ORIGIN);
  const editor = add(2, "editor", SELF_ORIGIN);
  const overlay = add(3, "overlay", SELF_ORIGIN);
  const preview = add(4, "preview", SELF_ORIGIN);
  for (const [client, view] of [
    [ops, "ops"],
    [editor, "editor"],
    [overlay, "overlay"],
    [preview, "preview"],
  ]) {
    await hub.handleInbound(client.id, helloFrame(view, 1), api);
  }
  assert.equal(facesOf(ops).length, 1, "ops 握手缺落库状态 = 面板只能显示「未知」");
  assert.equal(facesOf(editor).length, 1, "editor 同样是本机层，握手要补");
  assert.deepEqual(facesOf(overlay), [], "落库状态进了观众可见层");
  assert.deepEqual(facesOf(preview), [], "落库状态进了预演层");
  assert.deepEqual(
    Object.keys(facesOf(ops)[0].payload),
    ["enabled", "storage", "restartRequired"],
    "载荷键序 = 契约声明序（界面按位取值，漂序等于换语义）",
  );
  assert.deepEqual(
    Object.keys(facesOf(ops)[0].payload.storage),
    [
      "enabled",
      "state",
      "driver",
      "reasonCode",
      "written",
      "dropped",
      "writeErrors",
      "lastErrorCode",
      "lastWriteTs",
      "schemaVersion",
    ],
    "storage 段十枚键序 = /status.storage 的既有键序",
  );
  assert.equal(ops.sent.at(-1).seq, ops.sent.length, "补发帧沿用连接内递增序号");
  assert.equal(hub.stats().counters.storageStatesSent, 2, "只有真发出去的帧才计数");
  assert.equal(calls.stateReads, 2, "overlay / preview 的握手不该去读一次状态再丢掉");
  assert.equal(hub.recent(10).length, 0, "握手补发帧进了环形缓冲 = 后来者会被它喂到");
});

test("保存成功只回发起方一帧；别的连接、环形缓冲、别人的计数都不动", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = storageApi();
  const ops = add(1, "ops", SELF_ORIGIN);
  const peer = add(2, "ops", SELF_ORIGIN);
  const overlay = add(3, "overlay", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  const buffered = hub.recent(10).length;
  assert.equal(facesOf(ops).length, 1, "正向臂：握手补发没发生，后面的断言全是空转");

  const outcome = await hub.handleInbound(ops.id, saveStorageFrame({ enabled: true }, 1), api);
  assert.deepEqual(outcome, { kind: "storage", ok: true });
  assert.equal(calls.save.length, 1, "没交给 api = 整条链路根本没跑");
  assert.equal(hub.stats().counters.storageSaved, 1);
  assert.equal(hub.stats().counters.storageStatesSent, 2, "握手一条 + 回执一条");
  assert.equal(facesOf(ops).length, 2, "发起方必须恰好收到回执（正向臂）");
  assert.deepEqual(
    facesOf(peer),
    [],
    "按连接单播而不是按视图广播：别的 ops 面板收不到别人的写结果",
  );
  assert.deepEqual(facesOf(overlay), [], "回执串进了观众可见层");
  assert.equal(hub.recent(10).length, buffered, "单播帧进了环形缓冲");
  const ack = facesOf(ops).at(-1);
  assert.equal(ack.payload.enabled, true, "enabled 是**目标值**（配置面刚写进去的那一枚）");
  assert.equal(
    ack.payload.restartRequired,
    true,
    "落库开关恒需重启（DEC-88），这一位不许跟着目标值变",
  );
  assert.deepEqual(
    ack.payload.storage,
    READY_SNAPSHOT,
    "运行期快照要原样带出去，界面才有「现在是 ready」的依据",
  );
  assert.equal(ack.payload.reasonCode, undefined, "成功的一帧不该带原因码");
});

test("被拒也单播回当前状态 + reasonCode + 字段路径；计数走 storageRejected 而非 origin", async () => {
  const { hub, add } = fakeHub();
  const { api } = storageApi({
    result: {
      ok: false,
      reasonCode: "invalid-payload",
      issues: [{ path: "enabled", message: "enabled 必须是布尔值" }],
    },
  });
  const ops = add(1, "ops", SELF_ORIGIN);
  const peer = add(2, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  const outcome = await hub.handleInbound(ops.id, saveStorageFrame({}, 1), api);
  assert.deepEqual(outcome, { kind: "storage", ok: false, reasonCode: "invalid-payload" });
  const counters = hub.stats().counters;
  assert.equal(counters.storageRejected, 1);
  assert.equal(counters.storageSaved, 0, "被拒的一帧计成了成功");
  assert.equal(counters.storageRejectedOrigin, 0, "形状拒串进了来源拒");
  assert.equal(counters.storageStatesSent, 2, "握手一条 + 被拒回执一条");
  assert.deepEqual(facesOf(peer), [], "被拒的回执也只在发起方那一条连接上");
  const ack = facesOf(ops).at(-1).payload;
  assert.deepEqual(
    Object.keys(ack),
    ["enabled", "storage", "restartRequired", "reasonCode", "issues"],
    "被拒回执的键集：当前状态在前，原因码与字段路径在后",
  );
  assert.deepEqual(ack.issues, [{ path: "enabled", message: "enabled 必须是布尔值" }]);
  assert.equal(ack.enabled, false, "被拒后回的是**盘上现值**，不是请求里那个值");
  assert.equal(hub.stats().lastError.code, "storage-invalid-payload");
  assert.equal(hub.stats().lastError.detail, "enabled", "detail 是字段路径序列，不是载荷原文");
});

test("api 没接 saveStorage：计数有名、一帧不发、lastError 独立；没接 storageState 时握手照常", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = storageApi({ omit: ["storageState", "saveStorage"] });
  const ops = add(1, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  assert.deepEqual(
    ops.sent.map((f) => f.type),
    ["session.snapshot"],
    "能力缺口不该让握手少发或报错帧",
  );
  assert.equal(hub.stats().counters.storageStatesSent, 0, "没发出去的帧计了数");
  assert.equal(hub.stats().lastError, null, "握手成功，一次能力缺口不该顶掉真正待排障的记录");

  const outcome = await hub.handleInbound(ops.id, saveStorageFrame({ enabled: true }, 1), api);
  assert.deepEqual(outcome, { kind: "storage", ok: false, reasonCode: "api-missing" });
  assert.equal(hub.stats().counters.storageRejected, 1);
  assert.deepEqual(calls.save, []);
  assert.deepEqual(facesOf(ops), [], "未接线却凭空发出一帧 = 载荷来自undefined");
  assert.equal(hub.stats().lastError.code, "storage-api-missing");
});

test("来源门槛先于载荷校验：外部 Origin 一帧不回、api 一次不调、独立计数", async () => {
  assert.equal(
    configWriteAllowed(FOREIGN_ORIGIN, configWriteOrigins(HUB_PORT, HUB_HOST)),
    false,
    "反例形制失效（白名单本身不再拦这枚 Origin，下面的臂就是空转）",
  );
  const { hub, add } = fakeHub();
  const { api, calls } = storageApi();
  const foreign = add(1, "ops", FOREIGN_ORIGIN);
  const outcome = await hub.handleInbound(
    foreign.id,
    // 载荷同时是非法形制：门槛若在载荷校验之后，这帧会记成 storageRejected 而不是 origin
    saveStorageFrame({ enabled: "true", extra: 1 }, 1),
    api,
  );
  assert.deepEqual(outcome, { kind: "storage", ok: false, reasonCode: "origin" });
  assert.deepEqual(calls.save, [], "api 缺腿却仍被调用 = 守卫没跑");
  assert.deepEqual(foreign.sent, [], "被来源拒的一帧还回了落库状态 = 白名单外拿到了本机读数");
  const counters = hub.stats().counters;
  assert.equal(counters.storageRejectedOrigin, 1);
  assert.equal(counters.storageRejected, 0, "来源拒串进了形状拒的计数");
  assert.equal(counters.configRejectedOrigin, 0, "storage 的来源拒串进了 config 的计数");
  assert.equal(counters.storageSaved, 0);
  assert.equal(counters.storageStatesSent, 0);
  assert.equal(hub.stats().lastError.code, "storage-origin");
  assert.equal(foreign.closed, false, "帧级拒不是策略违规，连接保留");
});

test("名单未接线时整帧拒并给独立原因码，不退回静态小名单", async () => {
  const { hub, add } = fakeHub({ unwired: true });
  const { api, calls } = storageApi();
  const local = add(1, "ops", SELF_ORIGIN);
  const outcome = await hub.handleInbound(local.id, saveStorageFrame({ enabled: true }, 1), api);
  assert.deepEqual(outcome, { kind: "storage", ok: false, reasonCode: "origin" });
  assert.deepEqual(calls.save, []);
  assert.equal(hub.stats().counters.storageRejectedOrigin, 1);
  assert.equal(hub.stats().lastError.code, "storage-origin-unwired");
});

test("载荷是白名单投影：用例多塞的原文键一枚都不上线", async () => {
  const { hub, add } = fakeHub();
  const { api } = storageApi({
    stateExtra: {
      dsn: "<postgres DSN>",
      dsnRef: "events",
      sqlitePath: join("data", "events.local.sqlite"),
    },
  });
  const ops = add(1, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  await hub.handleInbound(ops.id, saveStorageFrame({ enabled: true }, 1), api);
  for (const face of facesOf(ops)) {
    assert.deepEqual(
      Object.keys(face.payload),
      ["enabled", "storage", "restartRequired"],
      "转发式实现把用例层的额外键一起广播了（DSN 引用与库文件路径都不该上线）",
    );
    assert.equal(JSON.stringify(face.payload).includes("postgres"), false);
    assert.equal(JSON.stringify(face.payload).includes("events.local.sqlite"), false);
  }
});

test("计数投影含 DEC-112 的八枚新键，且键集总数有名（加计数器必须显式改这条）", async () => {
  const { hub } = fakeHub();
  const keys = Object.keys(hub.stats().counters);
  for (const key of [
    "storageSaved",
    "storageRejected",
    "storageRejectedOrigin",
    "storageStatesSent",
    "secretsSaved",
    "secretsRejected",
    "secretsRejectedOrigin",
    "secretsStatesSent",
  ]) {
    assert.equal(keys.includes(key), true, `计数投影缺 ${key}`);
  }
  // 40 = Go 侧 41 减去本载体尚未移植的 `overlaySuppressed`（DEC-102 的广播抑制面，登记在
  // DEC-112 未证段）。写死总数而不是写「≥」：新增一枚计数器时必须同时改这里，
  // 于是「状态端点多了一枚键」这件事在评审面上是可见的。
  assert.equal(keys.length, 40, `计数键集总数 = ${keys.length}，与两侧对账表不一致`);
});

/* ------------------------------------------------------------------ *
 * 真 socket + 真磁盘 + /status 读数
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort(host) {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once("error", rejectPort);
    probe.listen(0, host, () => {
      const addr = probe.address();
      probe.close(() => resolvePort(addr.port));
    });
  });
}

async function boot({ preboot } = {}) {
  const port = await freePort("127.0.0.1");
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-storage-"));
  const paths = gatewayPaths({ repoRoot });
  mkdirSync(paths.configDir, { recursive: true });
  if (preboot) preboot(paths);
  const clock = { at: 1_700_000_000_000 };
  const logged = [];
  const logger = new GatewayLogger({ sink: (line) => logged.push(line), now: () => clock.at });
  const started = await startGateway({
    host: "127.0.0.1",
    port,
    paths,
    logger,
    now: () => clock.at,
    scheduler: new ManualScheduler(),
    autoStartSource: false,
    heartbeatMs: 0,
    seed: 7,
  });
  assert.equal(started.ok, true, started.ok ? "" : started.reason);
  live.push({ gw: started.server, repoRoot, port });
  return { gw: started.server, paths, port, logged };
}

function connect(port, opts = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`, opts);
  const rec = { socket, frames: [], closed: null };
  socket.on("message", (data) => rec.frames.push(JSON.parse(data.toString("utf8"))));
  socket.on("close", (code) => {
    rec.closed = code;
  });
  rec.waitOpen = () =>
    new Promise((resolve, reject) => {
      if (socket.readyState === WebSocket.OPEN) return resolve();
      socket.once("open", resolve);
      socket.once("error", () => reject(new Error("握手失败")));
    });
  rec.send = (raw) => socket.send(raw);
  peers.push(rec);
  return rec;
}

async function waitFrame(rec, type, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = rec.frames.find((f) => f.type === type);
    if (hit) return hit;
    if (Date.now() > deadline)
      assert.fail(`没等到 ${type}（已收到 ${rec.frames.map((f) => f.type).join(",") || "无"}）`);
    await sleep(10);
  }
}

async function waitFaces(rec, count, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hits = facesOf(rec);
    if (hits.length >= count) return hits;
    if (Date.now() > deadline) assert.fail(`只等到 ${hits.length} 帧 storage.state，期待 ${count}`);
    await sleep(10);
  }
}

async function handshaked(port, view, opts = {}) {
  const rec = connect(port, opts);
  await rec.waitOpen();
  rec.send(helloFrame(view, 0));
  await waitFrame(rec, "session.snapshot");
  return rec;
}

async function status(port) {
  const res = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`);
  assert.equal(res.status, 200);
  return res.json();
}

/** 入库模板：落库段出厂是关闭态，`storage.save` 要改的正是这一枚 */
const writeTemplate = (paths) =>
  writeFileSync(paths.configBaseFile, stringify(exampleConfigObject()), "utf8");

test("真通路：storage.save 只写 persist.enabled，落库不热启停，重启位与目标值并列外显", async () => {
  const { gw, paths, port } = await boot({ preboot: writeTemplate });
  const templateBefore = readFileSync(paths.configBaseFile, "utf8");
  assert.equal(existsSync(paths.configLocalFile), false, "网关一起来就建了覆盖层 = 启动副作用");
  const baseStatus = await status(port);
  assert.deepEqual(baseStatus.storage.state, "disabled", "起栈时落库是关闭态（前提自证）");

  const ops = await handshaked(port, "ops");
  await waitFrame(ops, "storage.state");
  assert.equal(facesOf(ops)[0].payload.enabled, false, "握手补发的目标值不是盘上的 false");

  ops.send(saveStorageFrame({ enabled: true }, 1));
  const ack = (await waitFaces(ops, 2)).at(-1);
  assert.equal(ack.payload.enabled, true, "回执念的是刚写进去的目标值");
  assert.equal(ack.payload.restartRequired, true);
  assert.equal(ack.payload.storage.state, "disabled", "写盘之后运行期快照必须还没变（不热启停）");
  assert.equal(ack.payload.reasonCode, undefined);

  const local = parse(readFileSync(paths.configLocalFile, "utf8"));
  assert.deepEqual(Object.keys(local), ["persist"], "本机覆盖层只许出 persist 这一段（纪律①）");
  assert.deepEqual(Object.keys(local.persist), ["enabled"], "persist 段里只许改 enabled 一枚键");
  assert.equal(local.persist.enabled, true);
  assert.equal(readFileSync(paths.configBaseFile, "utf8"), templateBefore, "入库模板被碰了");
  assert.equal(
    existsSync(join(paths.dataDir, "events.local.sqlite")),
    false,
    "写开关顺手建了库文件",
  );
  assert.equal(existsSync(paths.dataDir), false, "写开关顺手建了数据目录");

  // 底稿已被采纳：后接入的连接握手就带新目标值（不需要重启进程去看配置面）
  const late = await handshaked(port, "editor");
  const lateFace = (await waitFaces(late, 1))[0];
  assert.equal(lateFace.payload.enabled, true, "adoptConfigDoc 没跑：新连接仍读到旧目标值");
  assert.equal(gw.hub.stats().counters.storageSaved, 1);

  const body = await status(port);
  assert.equal(body.hub.counters.storageSaved, 1);
  assert.equal(
    body.hub.counters.storageStatesSent,
    3,
    "ops 握手 + ops 回执 + 迟到 editor 握手，共三条",
  );
  assert.equal(body.storage.state, "disabled", "/status.storage 与回执同源，都在说「还没启」");
});

test("真通路：已有覆盖层时只换 persist.enabled，其余覆盖键、secrets 与注释原样保留", async () => {
  const seeded = [
    "# 运维手写的说明（就地改写不许吃掉这行注释）",
    "room:",
    "  idRef: primary",
    "  codeRef: host",
    "theme:",
    // 校验表只认 `cyber | classic`（首轮写过 `midnight`，覆盖层因此被装载侧整段丢弃、
    // 写盘也在合并校验上被拒 ⇒ 这条臂退化成「测了默认值 + 一次拒绝」），故取另一档真名
    "  template: classic",
    "secrets:",
    "  rooms:",
    '    primary: "<房间号>"',
    "persist:",
    "  enabled: false",
    "  driver: sqlite",
    "  retentionDays: 30",
    "",
  ].join("\n");
  const { paths, port } = await boot({
    preboot: (p) => {
      writeTemplate(p);
      writeFileSync(p.configLocalFile, seeded, "utf8");
    },
  });
  const ops = await handshaked(port, "ops");
  // 前提自证（比「enabled 是 false」更强）：覆盖层真被装载了。首轮漏了这一步，
  // 于是「非法模板名让整份 local 被丢弃」和「读到了 false」在断言里长得一模一样。
  const adopted = (await waitFrame(ops, "theme.state")).payload.config;
  assert.equal(adopted.template, "classic", "覆盖层没被装载：这条臂其实在测默认值");
  const before = (await waitFaces(ops, 1))[0];
  assert.equal(before.payload.enabled, false, "前提自证：覆盖层里的 false 读出来了");

  ops.send(saveStorageFrame({ enabled: true }, 1));
  await waitFaces(ops, 2);
  const text = readFileSync(paths.configLocalFile, "utf8");
  assert.equal(
    text.includes("# 运维手写的说明（就地改写不许吃掉这行注释）"),
    true,
    "注释被改写吃掉了",
  );
  assert.equal(text.includes("classic"), true, "theme 段被改写抹掉了");
  assert.equal(text.includes('"<房间号>"'), true, "secrets 段被改写抹掉了");
  const local = parse(text);
  assert.equal(local.persist.enabled, true, "目标键没写进去");
  assert.equal(local.persist.driver, "sqlite", "同段别的键被顺手删了");
  assert.equal(local.persist.retentionDays, 30);
  assert.deepEqual(local.room, { idRef: "primary", codeRef: "host" });
  assert.deepEqual(Object.keys(local).sort(), ["persist", "room", "secrets", "theme"]);
});

test("真通路：载荷严格（类型不对 / 缺键 / 未知键）三形制都拒，一字节都不落盘", async () => {
  const { gw, paths, port } = await boot({ preboot: writeTemplate });
  const ops = await handshaked(port, "ops");
  await waitFaces(ops, 1);
  const cases = [
    [{ enabled: "true" }, "enabled"],
    [{}, "enabled"],
    [{ enabled: true, driver: "postgres" }, "driver"],
  ];
  for (const [payload, path] of cases) {
    // 每轮先把已收到的帧清掉：`waitFaces` 数的是连接上的累计帧，不清就会拿上一轮的回执冒充
    ops.frames.splice(0, ops.frames.length);
    ops.send(saveStorageFrame(payload, 1));
    const face = (await waitFaces(ops, 1)).at(-1);
    assert.equal(face.payload.reasonCode, "invalid-payload", JSON.stringify(payload));
    assert.equal(
      face.payload.issues.some((i) => i.path === path),
      true,
      `${JSON.stringify(payload)} 的回执缺字段路径 ${path}`,
    );
    assert.deepEqual(Object.keys(face.payload.issues[0]).sort(), ["message", "path"]);
  }
  assert.equal(existsSync(paths.configLocalFile), false, "被拒的载荷写盘了");
  assert.equal(gw.hub.stats().counters.storageRejected, 3);
  assert.equal(gw.hub.stats().counters.storageSaved, 0);
  // 「多塞一枚键就静默忽略」是这条通道最贵的失效：driver 一旦跟着写进去，
  // 用户以为切了 PG、盘上仍是 sqlite，而界面报的还是 ready。
  const opsLate = await handshaked(port, "editor");
  assert.equal((await waitFaces(opsLate, 1))[0].payload.enabled, false);
});

test("真通路：入库模板不可读时拒写并给 config-invalid，覆盖层不被造出来", async () => {
  const { gw, paths, port, logged } = await boot();
  assert.equal(existsSync(paths.configBaseFile), false, "前提：本件要的就是模板缺失");
  const ops = await handshaked(port, "ops");
  await waitFaces(ops, 1);
  ops.send(saveStorageFrame({ enabled: true }, 1));
  const face = (await waitFaces(ops, 2)).at(-1);
  assert.equal(face.payload.reasonCode, "config-invalid");
  assert.equal(face.payload.issues, undefined, "模板读不到时没有字段可指，不该编造 issues");
  assert.equal(existsSync(paths.configLocalFile), false, "模板坏了还要写覆盖层 = 把坏状态钉死");
  assert.equal(gw.hub.stats().counters.storageRejected, 1);
  assert.equal(
    logged.some((line) => line.includes("events.local.sqlite")),
    false,
    "日志念出了库文件路径",
  );
});

test("真通路：外部 Origin 的 storage.save 无回执帧，且 /status 上只有 origin 计数在动", async () => {
  const { gw, paths, port } = await boot({ preboot: writeTemplate });
  assert.equal(configWriteAllowed(FOREIGN_ORIGIN, configWriteOrigins(port)), false, "反例形制失效");
  const foreign = await handshaked(port, "ops", { headers: { Origin: FOREIGN_ORIGIN } });
  const facesBefore = facesOf(foreign).length;
  const counters = gw.hub.stats().counters;
  foreign.send(saveStorageFrame({ enabled: true }, 1));
  await sleep(120);
  assert.equal(facesOf(foreign).length, facesBefore, "被来源拒的一帧还回了落库状态");
  const after = gw.hub.stats().counters;
  assert.equal(after.storageRejectedOrigin, 1);
  assert.equal(after.storageRejected, counters.storageRejected);
  assert.equal(after.storageSaved, counters.storageSaved);
  assert.equal(after.storageStatesSent, counters.storageStatesSent);
  assert.equal(existsSync(paths.configLocalFile), false, "白名单外的请求写盘了");
});

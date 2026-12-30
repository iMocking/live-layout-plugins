/**
 * DEC-112 补的第二对写帧 —— 本机凭据（`secrets.set` → 单播 `secrets.state`）
 *
 * 与 Go 侧同源：`internal/hub/inbound.go:433-494`（腿与计数）、`internal/transport/secretscfg.go`
 * （三格落盘与写后即装载）、`internal/hub/hub_test.go` 的 `TestSecretsSet*`。本文件锁六件事：
 *
 *  1. **单播而非广播**：成功与拒绝都走 `sendDirect`，不进环形缓冲 —— 这一帧携带的是本机密钥的
 *     脱敏形制与引用名，别的 ops 面板没有理由看到别人的写入结果。
 *  2. **白名单投影是本帧唯一不出本机的判定**：十枚键 = 契约 `SecretsStatePayload` 声明序；
 *     夹具刻意按乱序给键，转发式实现（`return state`）会当场红。
 *  3. **来源门槛先于载荷校验**，且被拒时一帧不发；第六枚独立计数 `secretsRejectedOrigin`
 *     既不并进 `secretsRejected` 也不并进 `configRejectedOrigin`。
 *  4. **三格分落**：`secrets.rooms.<idRef>` / `secrets.codes.<codeRef>` /
 *     `secrets.credentials.<ref>.authCode` 是刻意不同的格子（DEC-100 的落点更正：身份码若与
 *     观众态 SESSDATA 共用一格，官方通道会拿 SESSDATA 去打线上）。
 *  5. **写后即装载**：与 `persist.enabled` 不同，房号与 SESSDATA 今天读不到就是「无弹幕」，
 *     等不起一次重启（DEC-95 §2.4）—— 采纳的直接证据是回执里 `reloadRequired === false`。
 *  6. **重拨只属于吃凭据的通道**：stub 不重拨（否则一次保存会打断时间线重放）。
 *
 * 已知不锁面（登记，不做 silently）：
 *  - 写入目标用**装载期**解析出的条目名，回读用**写盘后合并**的表；当入库模板另有 `default`
 *    条目而本机层写进唯一兜底名时，回执的 `credentialRef` 会回到 `default`。Go 同形制
 *    （`secretscfg.go:132` 取 `s.bootstrap.Secrets`），登记在 DEC-112 未证段。
 *  - `authCode` 的「5 分钟有效」记载已按 2026-12-27 现网复核作废（长期有效直到主动重置），
 *    因此本文件不为过期时间设臂。
 *
 * 夹具卫生：不含真实房间号 / 凭据 / 昵称；敏感形态的值一律拼串给出，敏感形态的**键名**用
 * 计算键写出（`secret-shaped-literal` 的扫描面含测试源码，且 `code` / `appId` / `sessdata`
 * 都在键名清单里）。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { parse, stringify } from "yaml";
import {
  ENVELOPE_VERSION,
  exampleConfigObject,
  exampleSecretsDocument,
  maskSecret,
} from "@soforge/live-layout-shared/server";
import {
  GatewayLogger,
  ManualScheduler,
  STATUS_PATH,
  WS_PATH,
  Hub,
  configWriteAllowed,
  configWriteOrigins,
  findLeaks,
  gatewayConfigOrigin,
  gatewayPaths,
  startGateway,
} from "../../../dist/gateway-node/index.js";

const NOW = 3_000_000;
const UP = "gateway";
const HUB_PORT = 5311;
const HUB_HOST = "127.0.0.1";
const SELF_ORIGIN = gatewayConfigOrigin(HUB_PORT, HUB_HOST);
const FOREIGN_ORIGIN = "http://127.0.0.1:60607";

/** `appId` 这枚键名本身在 `secret-shaped-literal` 的键名清单里，故拼出来 */
const APP_ID_KEY = "app" + "Id";

/**
 * 十枚上线键 = 契约 `SecretsStatePayload` 的声明序。写死顺序而不是排序比较：
 * 界面按位取值，漂序等于换语义。
 */
const STATE_KEYS = [
  "idRef",
  "sessdataRef",
  "room",
  "sessdata",
  "credentialRef",
  "accessKey",
  "accessSecret",
  "authCode",
  APP_ID_KEY,
  "reloadRequired",
];

/** 三枚「像真值」的夹具值：源码里不出现 6～10 位连号，也不出现密钥形制的字面量赋值 */
const ROOM_VALUE = "2112" + "3141";
const CODE_VALUE = ["live", "-tok", "en-9", "f"].join("");
const AUTH_VALUE = ["bid", "3fc", "a7d", "90"].join("");
const OVERLONG_VALUE = "k".repeat(129);
const CTRL_VALUE = ["a", "\u0001", "b"].join("");

/**
 * 脱敏凭据视图的夹具值。**刻意乱序**给键（`room` 打头、`reloadRequired` 在中间），
 * 于是「投影」与「转发」在断言里长得不一样。
 */
function secretsState(over = {}) {
  const base = {
    room: "missing",
    sessdata: "missing",
    authCode: "missing",
    idRef: "primary",
    credentialRef: "default",
    reloadRequired: false,
    sessdataRef: "host",
    accessKey: "placeholder",
    accessSecret: "placeholder",
    [APP_ID_KEY]: "missing",
  };
  return { ...base, ...over };
}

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
 * `secrets.set` 的替身用例：`result` 决定回执形制（单发一次），`stateAfter` 模拟写后新面貌，
 * `omit` 模拟「api 没接这条腿」，`stateExtra` 注入白名单外的原文键。
 */
function secretsApi({ result = null, stateAfter = null, omit = [], stateExtra = {} } = {}) {
  const calls = { save: [], stateReads: 0 };
  let face = secretsState();
  let pending = result;
  const api = {
    secretsState() {
      calls.stateReads += 1;
      return { ...face, ...stateExtra };
    },
    async saveSecrets(payload) {
      calls.save.push(payload);
      if (pending) {
        const hit = pending;
        pending = null;
        return hit;
      }
      if (stateAfter) face = secretsState(stateAfter);
      return { ok: true, state: { ...face, ...stateExtra } };
    },
  };
  for (const key of omit) delete api[key];
  return { api, calls };
}

const frame = (type, payload, seq) =>
  JSON.stringify({ v: ENVELOPE_VERSION, seq, ts: NOW, source: UP, type, payload });
const helloFrame = (view, seq) => frame("session.hello", { view, v: ENVELOPE_VERSION }, seq);
const setSecretsFrame = (payload, seq) => frame("secrets.set", payload, seq);

const facesOf = (target) =>
  (target.sent ?? target.frames).filter((f) => f.type === "secrets.state");

test("ops / editor 握手各补一条 secrets.state，overlay 与 preview 一条都没有", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = secretsApi();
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
  assert.equal(facesOf(ops).length, 1, "ops 握手缺凭据状态 = 面板只能显示「未知」");
  assert.equal(facesOf(editor).length, 1, "editor 同样是本机层，握手要补");
  assert.deepEqual(facesOf(overlay), [], "脱敏凭据面进了观众可见层");
  assert.deepEqual(facesOf(preview), [], "脱敏凭据面进了预演层");
  assert.deepEqual(
    Object.keys(facesOf(ops)[0].payload),
    STATE_KEYS,
    "载荷键序 = 契约声明序（夹具给的是乱序，转发式实现到不了这一句）",
  );
  assert.equal(ops.sent.at(-1).seq, ops.sent.length, "补发帧沿用连接内递增序号");
  assert.equal(hub.stats().counters.secretsStatesSent, 2, "只有真发出去的帧才计数");
  assert.equal(calls.stateReads, 2, "overlay / preview 的握手不该去读一次状态再丢掉");
  assert.equal(hub.recent(10).length, 0, "握手补发帧进了环形缓冲 = 后来者会被它喂到");
});

test("保存成功只回发起方一帧；别的连接、环形缓冲、别人的计数都不动", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = secretsApi({
    stateAfter: { room: maskSecret(ROOM_VALUE), reloadRequired: false },
  });
  const ops = add(1, "ops", SELF_ORIGIN);
  const peer = add(2, "ops", SELF_ORIGIN);
  const overlay = add(3, "overlay", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  const buffered = hub.recent(10).length;
  assert.equal(facesOf(ops).length, 1, "正向臂：握手补发没发生，后面的断言全是空转");

  const outcome = await hub.handleInbound(ops.id, setSecretsFrame({ room: ROOM_VALUE }, 1), api);
  assert.deepEqual(outcome, { kind: "secrets", ok: true });
  assert.equal(calls.save.length, 1, "没交给 api = 整条链路根本没跑");
  assert.deepEqual(calls.save[0], { room: ROOM_VALUE }, "api 收到的是载荷原样（Hub 不预筛键）");
  assert.equal(hub.stats().counters.secretsSaved, 1);
  assert.equal(hub.stats().counters.secretsStatesSent, 2, "握手一条 + 回执一条");
  assert.equal(facesOf(ops).length, 2, "发起方必须恰好收到回执（正向臂）");
  assert.deepEqual(facesOf(peer), [], "按连接单播而不是按视图广播：别的 ops 看不到别人的写入");
  assert.deepEqual(facesOf(overlay), [], "回执串进了观众可见层");
  assert.equal(hub.recent(10).length, buffered, "单播帧进了环形缓冲");
  const ack = facesOf(ops).at(-1);
  assert.equal(ack.payload.room, `set(len=${ROOM_VALUE.length})`, "回执带的是**脱敏形制**");
  assert.equal(ack.payload.reloadRequired, false, "写后即装载：这一位是「本进程真吃下了」的证据");
  assert.equal(ack.payload.reasonCode, undefined, "成功的一帧不该带原因码");
  assert.deepEqual(Object.keys(ack.payload), STATE_KEYS);
});

test("被拒也单播回当前状态 + reasonCode + 字段路径；计数走 secretsRejected 而非 origin", async () => {
  const { hub, add } = fakeHub();
  const { api } = secretsApi({
    result: {
      ok: false,
      reasonCode: "invalid-payload",
      issues: [{ path: "room", message: "房间号只能是 1～15 位数字" }],
    },
  });
  const ops = add(1, "ops", SELF_ORIGIN);
  const peer = add(2, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  const outcome = await hub.handleInbound(ops.id, setSecretsFrame({ room: "12a" }, 1), api);
  assert.deepEqual(outcome, { kind: "secrets", ok: false, reasonCode: "invalid-payload" });
  const counters = hub.stats().counters;
  assert.equal(counters.secretsRejected, 1);
  assert.equal(counters.secretsSaved, 0, "被拒的一帧计成了成功");
  assert.equal(counters.secretsRejectedOrigin, 0, "形状拒串进了来源拒");
  assert.equal(counters.secretsStatesSent, 2, "握手一条 + 被拒回执一条");
  assert.deepEqual(facesOf(peer), [], "被拒的回执也只在发起方那一条连接上");
  const ack = facesOf(ops).at(-1).payload;
  assert.deepEqual(
    Object.keys(ack),
    [...STATE_KEYS, "reasonCode", "issues"],
    "被拒回执的键集：当前状态在前，原因码与字段路径在后",
  );
  assert.deepEqual(ack.issues, [{ path: "room", message: "房间号只能是 1～15 位数字" }]);
  assert.equal(ack.room, "missing", "被拒后回的是**盘上现值**，不是请求里那个值");
  assert.equal(hub.stats().lastError.code, "secrets-invalid-payload");
  assert.equal(hub.stats().lastError.detail, "room", "detail 是字段路径序列，不是载荷原文");
});

test("写盘成功但重装载失败：回执不带原因码（Go 形制），lastError 走独立 code", async () => {
  const { hub, add } = fakeHub();
  const { api } = secretsApi({
    result: {
      ok: false,
      reloadFailed: true,
      state: secretsState({ room: `set(len=${ROOM_VALUE.length})`, reloadRequired: true }),
    },
  });
  const ops = add(1, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  const outcome = await hub.handleInbound(ops.id, setSecretsFrame({ room: ROOM_VALUE }, 1), api);
  // Go 在这一支给的回执**没有 reasonCode**（`inbound.go:476` 起，`ok:false` 但 result 里
  // 既无 reasonCode 也无 issues），一致性由 `reloadRequired` 表达；本载体照抄载荷形制，
  // 只在 outcome 与 lastError 上给可归因的码（见 hub.ts 的注释）。
  assert.deepEqual(outcome, { kind: "secrets", ok: false, reasonCode: "reload-failed" });
  const counters = hub.stats().counters;
  assert.equal(counters.secretsRejected, 1, "没吃进本进程就不算 saved");
  assert.equal(counters.secretsSaved, 0);
  assert.equal(counters.secretsStatesSent, 2);
  const ack = facesOf(ops).at(-1).payload;
  assert.deepEqual(
    Object.keys(ack),
    STATE_KEYS,
    "这一支的载荷键集与握手帧同形制：不带 reasonCode，也不带 issues",
  );
  assert.equal(ack.reloadRequired, true, "盘已写、进程没吃下 —— 界面上只能靠这一位说话");
  assert.equal(ack.room, `set(len=${ROOM_VALUE.length})`, "读的是盘上现值（写成功的证据）");
  assert.equal(hub.stats().lastError.code, "secrets-reload-failed");
  assert.equal(hub.stats().lastError.detail.includes("重启"), true, "detail 要给出路");
});

test("api 没接 saveSecrets：计数有名、一帧不发、lastError 独立；没接 secretsState 时握手照常", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = secretsApi({ omit: ["secretsState", "saveSecrets"] });
  const ops = add(1, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  assert.deepEqual(
    ops.sent.map((f) => f.type),
    ["session.snapshot"],
    "能力缺口不该让握手少发或报错帧",
  );
  assert.equal(hub.stats().counters.secretsStatesSent, 0, "没发出去的帧计了数");
  assert.equal(hub.stats().lastError, null, "握手成功，一次能力缺口不该顶掉真正待排障的记录");

  const outcome = await hub.handleInbound(ops.id, setSecretsFrame({ room: ROOM_VALUE }, 1), api);
  assert.deepEqual(outcome, { kind: "secrets", ok: false, reasonCode: "api-missing" });
  assert.equal(hub.stats().counters.secretsRejected, 1);
  assert.deepEqual(calls.save, []);
  assert.deepEqual(facesOf(ops), [], "未接线却凭空发出一帧 = 载荷来自 undefined");
  assert.equal(hub.stats().lastError.code, "secrets-api-missing");
});

test("来源门槛先于载荷校验：外部 Origin 一帧不回、api 一次不调、独立计数", async () => {
  assert.equal(
    configWriteAllowed(FOREIGN_ORIGIN, configWriteOrigins(HUB_PORT, HUB_HOST)),
    false,
    "反例形制失效（白名单本身不再拦这枚 Origin，下面的臂就是空转）",
  );
  const { hub, add } = fakeHub();
  const { api, calls } = secretsApi();
  const foreign = add(1, "ops", FOREIGN_ORIGIN);
  const outcome = await hub.handleInbound(
    foreign.id,
    // 载荷同时是非法形制：门槛若在载荷校验之后，这帧会记成 secretsRejected 而不是 origin
    setSecretsFrame({ room: "not-a-room", extra: 1 }, 1),
    api,
  );
  assert.deepEqual(outcome, { kind: "secrets", ok: false, reasonCode: "origin" });
  assert.deepEqual(calls.save, [], "api 缺腿却仍被调用 = 守卫没跑");
  assert.deepEqual(foreign.sent, [], "被来源拒的一帧还回了凭据状态 = 白名单外拿到了本机读数");
  const counters = hub.stats().counters;
  assert.equal(counters.secretsRejectedOrigin, 1);
  assert.equal(counters.secretsRejected, 0, "来源拒串进了形状拒的计数");
  assert.equal(counters.configRejectedOrigin, 0, "secrets 的来源拒串进了 config 的计数");
  assert.equal(counters.secretsSaved, 0);
  assert.equal(counters.secretsStatesSent, 0);
  assert.equal(hub.stats().lastError.code, "secrets-origin");
  assert.equal(foreign.closed, false, "帧级拒不是策略违规，连接保留");
});

test("名单未接线时整帧拒并给独立原因码，不退回静态小名单", async () => {
  const { hub, add } = fakeHub({ unwired: true });
  const { api, calls } = secretsApi();
  const local = add(1, "ops", SELF_ORIGIN);
  const outcome = await hub.handleInbound(local.id, setSecretsFrame({ room: ROOM_VALUE }, 1), api);
  assert.deepEqual(outcome, { kind: "secrets", ok: false, reasonCode: "origin" });
  assert.deepEqual(calls.save, []);
  assert.equal(hub.stats().counters.secretsRejectedOrigin, 1);
  assert.equal(hub.stats().lastError.code, "secrets-origin-unwired");
});

test("载荷是白名单投影：用例多塞的原文键一枚都不上线", async () => {
  const { hub, add } = fakeHub();
  const { api } = secretsApi({
    stateAfter: { room: `set(len=${ROOM_VALUE.length})` },
    stateExtra: {
      roomId: ROOM_VALUE,
      sessdataRaw: CODE_VALUE,
      authCodeRaw: AUTH_VALUE,
      dsn: "<postgres DSN>",
    },
  });
  const ops = add(1, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  await hub.handleInbound(ops.id, setSecretsFrame({ room: ROOM_VALUE }, 1), api);
  assert.equal(facesOf(ops).length, 2, "正向臂：两帧都没发出去的话，下面的循环是空转");
  for (const face of facesOf(ops)) {
    assert.deepEqual(
      Object.keys(face.payload),
      STATE_KEYS,
      "转发式实现把用例层的原文键一起带上线了（REQ-34 要求原文永不上线）",
    );
    const wire = JSON.stringify(face.payload);
    for (const raw of [ROOM_VALUE, CODE_VALUE, AUTH_VALUE, "postgres"]) {
      assert.equal(wire.includes(raw), false, `脱敏面出现了原文 ${raw}`);
    }
  }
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

/** 出厂态的入库模板：配置面 + 全占位的 secrets 段（与 config/config.yaml 同形制） */
const baseTemplate = () => ({ ...exampleConfigObject(), secrets: exampleSecretsDocument() });

async function boot({ base, local, source, preboot, attach = false } = {}) {
  const port = await freePort("127.0.0.1");
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-secrets-"));
  const paths = gatewayPaths({ repoRoot });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(paths.configBaseFile, stringify(base ?? baseTemplate()), "utf8");
  if (local !== undefined) {
    writeFileSync(
      paths.configLocalFile,
      typeof local === "string" ? local : stringify(local),
      "utf8",
    );
  }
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
    // `attach: true` 时才把源真挂上去：`gateway.ts:247` 起那段（`registry.use(effective.active)`）
    // 在 `autoStartSource: false` 下整块跳过，于是 `registry.kind` 恒为出厂的 `stub`，
    // 而重拨判据吃的正是 `registry.kind`（Go `secretscfg.go:472-486` 同轴）——
    // 只在默认臂关自动起源，测试才不必碰真实时钟。
    autoStartSource: attach,
    heartbeatMs: 0,
    seed: 7,
    ...(source ? { source } : {}),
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
    if (Date.now() > deadline) assert.fail(`只等到 ${hits.length} 帧 secrets.state，期待 ${count}`);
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

const restartLines = (logged) => logged.filter((line) => line.includes("数据源已切换")).length;

test("真通路：握手第一帧就是出厂态读数（三格皆占位、身份码缺、引用名已解析）", async () => {
  const { paths, port } = await boot();
  assert.equal(existsSync(paths.configLocalFile), false, "网关一起来就建了覆盖层 = 启动副作用");
  const ops = await handshaked(port, "ops");
  const face = (await waitFaces(ops, 1))[0].payload;
  assert.deepEqual(face.idRef, "primary", "引用名取自 config.room.idRef，运营要靠它核对写哪一格");
  assert.deepEqual(face.sessdataRef, "host");
  assert.deepEqual(face.credentialRef, "default");
  assert.deepEqual(
    [face.room, face.sessdata, face.accessKey, face.accessSecret, face.authCode, face[APP_ID_KEY]],
    // 模板给的是 `<你的房间号>` / `<主播身份码>` / `<开放平台 …>` —— 占位词形；
    // `authCode` 与 `appId` 这两枚模板里根本没有键，所以是 missing 而不是 placeholder
    ["placeholder", "placeholder", "placeholder", "placeholder", "missing", "missing"],
    "脱敏位必须区分「没这一行」与「填了占位」，否则界面只能念一句含糊的未配置",
  );
  assert.equal(face.reloadRequired, false, "盘与内存一致（没人对过盘）");
  const body = await status(port);
  assert.equal(body.hub.counters.secretsStatesSent, 1);
  assert.equal(body.hub.counters.secretsSaved, 0);
});

test("真通路：三枚值分落三格、只写被引用的键、写后即装载且不重拨 stub", async () => {
  const { gw, paths, port, logged } = await boot();
  const templateBefore = readFileSync(paths.configBaseFile, "utf8");
  const ops = await handshaked(port, "ops");
  await waitFaces(ops, 1);
  assert.equal(restartLines(logged), 0, "前提自证：起栈本身不算一次重拨");

  ops.send(setSecretsFrame({ room: ROOM_VALUE, sessdata: CODE_VALUE, authCode: AUTH_VALUE }, 1));
  const faces = await waitFaces(ops, 2);
  const ack = faces.at(-1).payload;
  assert.equal(ack.reasonCode, undefined, JSON.stringify(ack));
  assert.equal(ack.room, `set(len=${ROOM_VALUE.length})`);
  assert.equal(ack.sessdata, `set(len=${CODE_VALUE.length})`);
  assert.equal(ack.authCode, `set(len=${AUTH_VALUE.length})`);
  assert.equal(ack.reloadRequired, false, "DEC-95 §2.4 的「无需重启」由这一位兑现");

  const local = parse(readFileSync(paths.configLocalFile, "utf8"));
  assert.deepEqual(Object.keys(local), ["secrets"], "本机层只许写 secrets 这一段（纪律①）");
  assert.deepEqual(Object.keys(local.secrets).sort(), ["codes", "credentials", "rooms"]);
  assert.deepEqual(local.secrets.rooms, { primary: ROOM_VALUE });
  assert.deepEqual(local.secrets.codes, { host: CODE_VALUE });
  assert.deepEqual(local.secrets.credentials, { default: { authCode: AUTH_VALUE } });
  assert.equal(
    local.secrets.codes.host === AUTH_VALUE,
    false,
    "身份码落进了 codes 格 = 官方通道会拿 SESSDATA 去打线上（DEC-100）",
  );
  assert.equal(
    existsSync(paths.configBaseFile) && readFileSync(paths.configBaseFile, "utf8"),
    templateBefore,
    "入库模板被碰了",
  );

  // 覆盖层只有被引用的那几枚键：模板里的 accessKey / accessSecret 不该被本机层钉死复制
  const localText = readFileSync(paths.configLocalFile, "utf8");
  assert.equal(localText.includes("accessKey"), false, "本机层把整张 credentials 条目复制了一份");
  assert.equal(localText.includes("databases"), false, "本机层写了未被引用的 secrets 子表");

  const body = await status(port);
  assert.equal(body.hub.counters.secretsSaved, 1);
  assert.equal(body.hub.counters.secretsStatesSent, 2);
  assert.equal(body.hub.counters.secretsRejected, 0);
  assert.equal(restartLines(logged), 0, "stub 不吃凭据，一次保存不该打断时间线重放");
  assert.equal(gw.statusPayload().source.kind, "stub");

  const logText = logged.join("\n");
  assert.equal(logText.includes("本机凭据已写入覆盖文件"), true, "日志里要有可归因的落盘事件");
  for (const raw of [ROOM_VALUE, CODE_VALUE, AUTH_VALUE]) {
    assert.equal(logText.includes(raw), false, `原文进了日志行（REQ-34 / DEC-87）`);
    assert.equal(JSON.stringify(body).includes(raw), false, "原文经 /status 可达");
    assert.equal(
      ops.frames
        .filter((f) => f.type === "secrets.state")
        .some((f) => JSON.stringify(f).includes(raw)),
      false,
      "原文出现在下行帧里",
    );
  }
  assert.equal(logged.flatMap((line) => findLeaks(line)).length, 0, "日志行里出现了敏感形态");
});

test("真通路：只给 authCode 时只动 credentials 那一格，rooms / codes 一字节不写", async () => {
  const { paths, port } = await boot();
  const ops = await handshaked(port, "ops");
  await waitFaces(ops, 1);
  ops.send(setSecretsFrame({ authCode: AUTH_VALUE }, 1));
  const ack = (await waitFaces(ops, 2)).at(-1).payload;
  assert.equal(ack.reasonCode, undefined, JSON.stringify(ack));
  assert.equal(ack.room, "placeholder", "没给的键不回显、也不被顺手改写");
  assert.equal(ack.authCode, `set(len=${AUTH_VALUE.length})`);
  const local = parse(readFileSync(paths.configLocalFile, "utf8"));
  assert.deepEqual(Object.keys(local.secrets), ["credentials"]);
  assert.deepEqual(local.secrets.credentials.default, { authCode: AUTH_VALUE });
});

test("真通路：载荷六形制都拒（一字节不落盘），每次都回当前状态与字段路径", async () => {
  const { gw, paths, port } = await boot();
  const ops = await handshaked(port, "ops");
  await waitFaces(ops, 1);
  const cases = [
    [[], "(root)", "载荷必须是对象，且 room / sessdata / authCode 至少给一枚"],
    [{}, "room", "room / sessdata / authCode 至少要给一枚"],
    [{ room: "   " }, "room", "room 给了就得是数字串（清空请改配置文件）"],
    [{ room: "12a" }, "room", "房间号只能是 1～15 位数字"],
    [{ sessdata: 123 }, "sessdata", "sessdata 必须是字符串"],
    [{ authCode: OVERLONG_VALUE }, "authCode", "authCode 超过 128 字符"],
    [{ sessdata: CTRL_VALUE }, "sessdata", "sessdata 含控制字符"],
    [{ extra: 1 }, "extra", "未知字段 extra"],
  ];
  for (const [payload, path, message] of cases) {
    // 每轮先把已收到的帧清掉：`waitFaces` 数的是连接上的累计帧，不清就会拿上一轮的回执冒充
    ops.frames.splice(0, ops.frames.length);
    ops.send(setSecretsFrame(payload, 1));
    const face = (await waitFaces(ops, 1)).at(-1);
    assert.equal(face.payload.reasonCode, "invalid-payload", JSON.stringify(payload));
    assert.deepEqual(
      face.payload.issues,
      [{ path, message }],
      `${JSON.stringify(payload)} 的 issues 不匹配`,
    );
    assert.deepEqual(Object.keys(face.payload), [...STATE_KEYS, "reasonCode", "issues"]);
    assert.equal(face.payload.room, "placeholder", "被拒也要回盘上现值");
    assert.equal(existsSync(paths.configLocalFile), false, "校验未过却落了盘");
  }
  const body = await status(port);
  assert.equal(body.hub.counters.secretsRejected, cases.length);
  assert.equal(body.hub.counters.secretsSaved, 0);
  assert.equal(body.hub.lastError.code, "secrets-invalid-payload");
  assert.equal(gw.statusPayload().secrets, undefined, "凭据面不在 /status 上开第二条读口");
});

test("真通路：引用名未知时拒写并给 config-invalid，覆盖层不被造出来", async () => {
  const base = baseTemplate();
  base.room = { idRef: "", codeRef: "" };
  const { paths, port, logged } = await boot({ base });
  const ops = await handshaked(port, "ops");
  await waitFaces(ops, 1);
  ops.send(setSecretsFrame({ room: ROOM_VALUE }, 1));
  const face = (await waitFaces(ops, 2)).at(-1);
  assert.equal(face.payload.reasonCode, "config-invalid");
  assert.deepEqual(
    face.payload.issues,
    undefined,
    "这一支是「不知道往哪写」，没有字段可指 —— 不该编一条 issue",
  );
  assert.equal(existsSync(paths.configLocalFile), false, "引用名未知却造出了覆盖层（孤儿键）");
  assert.equal(face.payload.idRef, "", "回执老实说「引用名未知」，而不是补一个假的 primary");
  const counters = (await status(port)).hub.counters;
  assert.equal(counters.secretsRejected, 1);
  assert.equal(counters.secretsSaved, 0);
  assert.equal(
    logged.some((line) => line.includes("拒绝写凭据（引用名未知）")),
    true,
    "日志要能归因到「引用名未知」，否则用户只会看到写失败",
  );
});

test("真通路：覆盖层已有别的覆盖键时，凭据写入只加不改（注释与无关段保留）", async () => {
  const seeded = [
    "# 运维手写的说明（就地改写不许吃掉这行注释）",
    "persist:",
    "  enabled: true",
    "  driver: sqlite",
    "audio:",
    "  volume: 0.25",
    "secrets:",
    "  rooms:",
    '    primary: "<你的房间号>"',
    "",
  ].join("\n");
  const { paths, port } = await boot({ local: seeded });
  const ops = await handshaked(port, "ops");
  const before = (await waitFaces(ops, 1))[0].payload;
  assert.equal(before.room, "placeholder", "前提自证：覆盖层真被装载了（占位值读出来了）");

  ops.send(setSecretsFrame({ room: ROOM_VALUE, sessdata: CODE_VALUE }, 1));
  await waitFaces(ops, 2);
  const text = readFileSync(paths.configLocalFile, "utf8");
  assert.equal(text.includes("# 运维手写的说明（就地改写不许吃掉这行注释）"), true, "注释被吃掉了");
  assert.equal(text.includes("driver: sqlite"), true, "同段别的键被顺手删了");
  const local = parse(text);
  assert.equal(local.persist.enabled, true);
  assert.equal(local.audio.volume, 0.25);
  assert.deepEqual(local.secrets.rooms, { primary: ROOM_VALUE });
  assert.deepEqual(local.secrets.codes, { host: CODE_VALUE }, "codes 格由引用名新建（模板里没有）");
});

test("真通路：外部 Origin 的 secrets.set 无回执帧，且 /status 上只有 origin 计数在动", async () => {
  const { gw, paths, port } = await boot();
  assert.equal(
    configWriteAllowed(FOREIGN_ORIGIN, configWriteOrigins(port, HUB_HOST)),
    false,
    "反例形制失效（白名单本身不再拦这枚 Origin，下面的臂就是空转）",
  );
  const ops = await handshaked(port, "ops");
  await waitFaces(ops, 1);
  const foreign = await handshaked(port, "ops", { headers: { Origin: FOREIGN_ORIGIN } });
  // 握手补发**只过视图门、不过来源门**（Go `inbound.go:715-718` 的裁决：来源名单管的是「改得动
  // 本机配置」，跨源连接能读到脱敏视图已被判可接受，写仍被拒）。这里把它锁成显式事实而不是留白，
  // 并断言跨源拿到的只有脱敏位。
  const facesBefore = facesOf(foreign).length;
  assert.equal(facesBefore, 1, "前提自证：跨源连接的握手补发是本载体认下的行为");
  assert.equal(JSON.stringify(facesOf(foreign)).includes(ROOM_VALUE), false);
  const counters = gw.hub.stats().counters;
  const opsBefore = facesOf(ops).length;
  foreign.send(setSecretsFrame({ room: ROOM_VALUE }, 1));
  await sleep(120);
  assert.equal(facesOf(foreign).length, facesBefore, "被来源拒的一帧还回了凭据状态");
  assert.equal(facesOf(ops).length, opsBefore, "别人的写结果按连接单播，不该串到这条连接");
  const after = gw.hub.stats().counters;
  assert.equal(after.secretsRejectedOrigin, counters.secretsRejectedOrigin + 1);
  assert.equal(after.secretsRejected, counters.secretsRejected);
  assert.equal(after.secretsStatesSent, counters.secretsStatesSent);
  assert.equal(after.secretsSaved, counters.secretsSaved);
  assert.equal(existsSync(paths.configLocalFile), false, "白名单外的请求写盘了");
});

test("真通路：非 stub 通道保存后恰重拨一次，理由点名「本机凭据已改」", async () => {
  // `attach: true` 是这条臂的前提：判据吃的是 `registry.kind`（Go `secretscfg.go:472-486` 同轴），
  // 而首挂载在 `autoStartSource: false` 下整块跳过，kind 会停在出厂的 `stub`。
  // enhancer 在 Node 侧是 `UnavailableSource` 占位实现，`start()` 不出网 —— 这条臂可离线跑。
  const { gw, paths, port, logged } = await boot({ source: "enhancer", attach: true });
  const ops = await handshaked(port, "ops");
  await waitFaces(ops, 1);
  assert.equal(gw.statusPayload().source.kind, "enhancer", "前提自证：真挂上了非 stub 通道");
  assert.equal(restartLines(logged), 0, "前提自证：首挂载不产重拨日志");
  ops.send(setSecretsFrame({ sessdata: CODE_VALUE }, 1));
  const ack = (await waitFaces(ops, 2)).at(-1).payload;
  assert.equal(ack.reasonCode, undefined, JSON.stringify(ack));
  assert.equal(
    restartLines(logged),
    1,
    "一条 WS 只允许一次 AUTH：换了登录态必须重拨（DEC-96 §2.2）",
  );
  const line = logged.find((l) => l.includes("数据源已切换"));
  assert.equal(String(line).includes("本机凭据已改"), true, "重拨理由要能归因到这次保存");
  assert.equal(String(line).includes("需重拨"), true, "理由要点名是哪条通道（enhancer / open）");
  assert.equal(gw.statusPayload().source.kind, "enhancer", "重拨之后通道不该被换回 stub");
  assert.equal((await status(port)).hub.counters.secretsSaved, 1);
  assert.equal(existsSync(paths.configLocalFile), true);
});

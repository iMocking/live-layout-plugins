/**
 * DEC-51 第一棒 —— 本机层写帧（`rundown.save` / `rundown.state` / `filter.append`）
 *
 * 本文件锁两条**跨单元**的硬判据，它们都不属于任何单个模块，因此落在 `test/`：
 *
 *  1. **清单文本不得进观众可见层的数据通路**。`rundown.state` 只走 `sendDirect` 单播给
 *     「发起这次 hello / save 的那一条 ops 会话」，因此它既不进环形缓冲（后来接入的 overlay
 *     连接翻不出来），也不广播（别的 ops 会话同样收不到）。反证臂是正向的：同一条保存必须
 *     让发起方收到恰好一帧，否则「谁都没收到」也能让这组断言变绿。
 *  2. **三枚写帧共用来源门槛、但按帧种分列计数**（REQ-47 / AC-A-54 的复用面 + DEC-51 第 4 项）。
 *     本文件说的是那三枚（`config.apply` / `rundown.save` / `filter.append`）；第四枚
 *     `theme.save` 的来源门与分列计数见 `test/gateway-theme.test.mjs`。
 *     并进 `configRejectedOrigin` 会让「配置改不动」与「清单存不下来」在状态端点上读成同一件事；
 *     给 `/status` 加 `refused` 一类的键会让一次被拒的写留下可见痕迹（AC-A-53 的探测机判据）。
 *
 * 假连接（HubClient 的 send 记在数组里）跑判定面，真 socket 跑「写盘 / 读数 / 无回执帧」面：
 * 后者必须碰磁盘与状态端点，否则「落盘」只是我没测到而已。夹具不含真实房间号 / 凭据 / 昵称。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { parse, stringify } from "yaml";
import {
  CONTROL_TYPES,
  ENVELOPE_VERSION,
  EVENT_TYPES,
  exampleConfigObject,
  toEnvelope,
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
  PERSIST_LIMITS,
  startGateway,
} from "../../../dist/gateway-node/index.js";

/** 仓根：本文件在 `apps/gateway/test/`，去掉文件名再往上三层 */
const REPO_ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

const NOW = 2_000_000;
const UP = "gateway";
const HUB_PORT = 5310;
const HUB_HOST = "127.0.0.1";
const SELF_ORIGIN = gatewayConfigOrigin(HUB_PORT, HUB_HOST);
const FOREIGN_ORIGIN = "http://127.0.0.1:60606";

/** 本机层正文的探针值：断言它们既不出现在状态端点，也不出现在日志行里 */
const ITEM_TITLE = "压轴环节";
const ITEM_NOTE = ["备注", "S7", "Kd9", "2AbC"].join("");
const NICK_LINE = ["ning", "meng-zhen", "07"].join("-");

const ITEM_A = { time: "20:00", title: ITEM_TITLE, note: ITEM_NOTE, done: false };
const ITEM_B = { time: "20:30", title: "抽奖", note: "", done: true };

/** 假 api 的生效值读数（DEC-85 之后只有名单正文，没有读取路径） */
const effective = { filterRules: ["甲昵称", "乙昵称"].join("\n") + "\n" };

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
 * 假 Hub：单播与帧级门槛
 * ------------------------------------------------------------------ */

function fakeHub({ unwired = false } = {}) {
  const clients = [];
  const options = {
    now: () => NOW,
    logger: new GatewayLogger({ sink: () => {}, level: "error" }),
    getEffective: () => effective,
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
    clients.push(client);
    hub.addClient(client);
    return client;
  };
  return { hub, add, clients };
}

/**
 * 一套**记账用**的入站 API 替身：写盘结果由用例给，调用次数留痕。
 * `omit` 用来模拟「api 没接这条腿」（老夹具的形制）。
 */
function apiSpy({ rundown = null, append = null, omit = [] } = {}) {
  const calls = { save: [], append: [], config: [], docReads: 0 };
  const api = {
    async applyConfig(patch) {
      calls.config.push(patch);
      return { ok: true, changed: Object.keys(patch) };
    },
    pin() {
      return { ok: false, reason: "未知候选编号" };
    },
    rundownDoc() {
      calls.docReads += 1;
      return rundown ?? { ok: true, doc: { rev: 0, items: [], savedTs: null } };
    },
    saveRundown(rev, items) {
      calls.save.push({ rev, items });
      return rundown ?? { ok: true, doc: { rev: Number(rev) + 1, items, savedTs: NOW } };
    },
    appendFilterLine(line) {
      calls.append.push(line);
      return append ?? { ok: true };
    },
  };
  for (const key of omit) delete api[key];
  return { api, calls };
}

const frame = (type, payload, seq) =>
  JSON.stringify({ v: ENVELOPE_VERSION, seq, ts: NOW, source: UP, type, payload });
const saveFrame = (rev, items, seq) => frame("rundown.save", { rev, items }, seq);
const appendFrame = (line, seq) => frame("filter.append", { line }, seq);
const helloFrame = (view, seq) => frame("session.hello", { view, v: ENVELOPE_VERSION }, seq);

/** 假连接记在 `sent`、真连接记在 `frames`：同一句判据要能跑在两种臂上 */
const statesOf = (target) =>
  (target.sent ?? target.frames).filter((f) => f.type === "rundown.state");

test("ops 保存成功只回它自己一帧 rundown.state；overlay 连接一帧不多", async () => {
  const { hub, add } = fakeHub();
  const ops = add(1, "ops", SELF_ORIGIN);
  const overlay = add(2, "overlay", SELF_ORIGIN);
  const { api, calls } = apiSpy();

  const outcome = await hub.handleInbound(ops.id, saveFrame(0, [ITEM_A, ITEM_B], 1), api);
  assert.deepEqual(outcome, { kind: "rundown", ok: true });
  assert.equal(calls.save.length, 1, "保存没交给 api = 整条链路根本没跑");

  const states = statesOf(ops);
  assert.equal(states.length, 1, "发起方必须恰好收到一帧权威状态（正向臂）");
  assert.deepEqual(states[0].payload.items, [ITEM_A, ITEM_B]);
  assert.equal(states[0].payload.rev, 1);
  assert.equal(states[0].payload.savedTs, NOW);
  assert.equal(states[0].payload.reasonCode, undefined, "成功的一帧不该带原因码");

  assert.deepEqual(overlay.sent, [], "清单文本进了广播通路 = 观众可见层拿到了本机正文");
  assert.equal(hub.stats().counters.rundownSaved, 1);
  assert.equal(hub.stats().counters.rundownStatesSent, 1);
  assert.equal(
    hub.recent(20).some((e) => e.envelope.type === "rundown.state"),
    false,
    "单播帧进了环形缓冲，之后任何连接都会被它喂到",
  );
});

test("保存之后接入的 overlay 连接，快照里也翻不出 rundown.state", async () => {
  const { hub, add } = fakeHub();
  const ops = add(1, "ops", SELF_ORIGIN);
  const { api } = apiSpy();
  await hub.handleInbound(ops.id, saveFrame(0, [ITEM_A], 1), api);
  hub.broadcastEvent(
    toEnvelope(
      {
        t: "chat.cmd",
        actor: { openId: "stub-openid-1", nickname: "示例观众甲" },
        text: "对照弹幕",
      },
      { seq: 9, ts: NOW, source: "stub" },
    ),
  );

  const late = add(3, "overlay");
  await hub.handleInbound(late.id, helloFrame("overlay", 1), api);
  const snapshot = late.sent.find((f) => f.type === "session.snapshot");
  assert.ok(snapshot, "后接入的连接应收到握手快照（否则下面的空清单是假绿）");
  assert.deepEqual(
    snapshot.payload.events.map((e) => e.t),
    ["chat.cmd"],
    "环形缓冲里混进了本机层正文",
  );
  assert.deepEqual(statesOf(late), [], "overlay 视图无论何时都不该拿到清单状态");
});

test("单播 ≠ 广播给 ops：另一条 ops 会话收不到别人的保存结果", async () => {
  const { hub, add } = fakeHub();
  const a = add(1, "ops", SELF_ORIGIN);
  const b = add(2, "ops", SELF_ORIGIN);
  const { api } = apiSpy();
  await hub.handleInbound(a.id, saveFrame(0, [ITEM_A], 1), api);
  assert.equal(statesOf(a).length, 1);
  assert.deepEqual(statesOf(b), [], "下行按连接而非按视图：别的 ops 面板不该被动收到写结果");
});

test("ops 握手补一条清单状态，overlay 握手不补；seq 在连接内连续", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = apiSpy({
    rundown: { ok: true, doc: { rev: 4, items: [ITEM_A, ITEM_B], savedTs: NOW } },
  });
  const ops = add(1, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  assert.deepEqual(
    ops.sent.map((f) => f.type),
    ["session.snapshot", "rundown.state"],
    "握手后必须把在盘清单带给面板，否则打开面板看不到已存的计划",
  );
  assert.equal(ops.sent[0].seq, 1);
  assert.equal(ops.sent[1].seq, 2, "单播帧沿用连接内递增序号");
  assert.equal(ops.sent[1].payload.rev, 4);
  assert.equal(calls.docReads, 1);

  const overlay = add(2, "overlay", SELF_ORIGIN);
  await hub.handleInbound(overlay.id, helloFrame("overlay", 1), api);
  assert.deepEqual(
    overlay.sent.map((f) => f.type),
    ["session.snapshot"],
  );
});

test("api 没接 rundownDoc 时握手照常；保存请求给出独立原因码且不回下行帧", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = apiSpy({ omit: ["rundownDoc", "saveRundown"] });
  const ops = add(1, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  assert.deepEqual(
    ops.sent.map((f) => f.type),
    ["session.snapshot"],
    "缺能力只是跳过补发，握手本身已成功",
  );
  assert.equal(hub.stats().lastError, null, "能力缺口不该顶掉真正待排障的 lastError");

  const outcome = await hub.handleInbound(ops.id, saveFrame(0, [ITEM_A], 2), api);
  assert.deepEqual(outcome, { kind: "rundown", ok: false, reasonCode: "api-missing" });
  assert.equal(hub.stats().counters.rundownRejected, 1);
  assert.equal(hub.stats().lastError.code, "rundown-api-missing");
  assert.deepEqual(statesOf(ops), [], "没写成就不该有一份权威状态可回");
  assert.equal(ops.closed, false);
  assert.equal(calls.save.length, 0, "api 缺腿却仍被调用 = 守卫没跑");
});

test("三枚写帧共用门槛但分列计数：跨源各拒一次，config 的读数不被串", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = apiSpy();
  const foreign = add(1, "ops", FOREIGN_ORIGIN);

  assert.equal(configWriteAllowed(FOREIGN_ORIGIN, configWriteOrigins(HUB_PORT, HUB_HOST)), false);
  assert.equal(configWriteAllowed(SELF_ORIGIN, configWriteOrigins(HUB_PORT, HUB_HOST)), true);

  assert.deepEqual(
    await hub.handleInbound(foreign.id, frame("config.apply", { patch: {} }, 1), api),
    {
      kind: "config",
      ok: false,
    },
  );
  assert.deepEqual(await hub.handleInbound(foreign.id, saveFrame(0, [ITEM_A], 2), api), {
    kind: "rundown",
    ok: false,
    reasonCode: "origin",
  });
  assert.deepEqual(await hub.handleInbound(foreign.id, appendFrame(NICK_LINE, 3), api), {
    kind: "filter-append",
    ok: false,
    reasonCode: "origin",
  });

  const counters = hub.stats().counters;
  assert.equal(counters.configRejectedOrigin, 1);
  assert.equal(counters.rundownRejectedOrigin, 1);
  assert.equal(counters.filterRejectedOrigin, 1);
  assert.equal(counters.configRejected, 0, "来源拒串进了形状拒的计数");
  assert.equal(counters.rundownRejected, 0, "清单来源拒串进了清单形状拒");
  assert.equal(counters.filterRejected, 0, "名单来源拒串进了名单形状拒");
  assert.equal(hub.stats().lastError.code, "filter-origin");

  assert.deepEqual(calls, { config: [], save: [], append: [], docReads: 0 });
  assert.deepEqual(statesOf(foreign), [], "被来源拒的一帧还回了清单状态 = 把正文送给了无资格来源");
  assert.equal(foreign.closed, false, "帧级拒不是策略违规，连接保留");
});

test("来源名单未接线：三枚写帧各自报 *-origin-unwired，不退成普通来源拒", async () => {
  const { hub, add } = fakeHub({ unwired: true });
  const { api, calls } = apiSpy();
  const ops = add(1, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, saveFrame(0, [ITEM_A], 1), api);
  assert.equal(hub.stats().lastError.code, "rundown-origin-unwired");
  await hub.handleInbound(ops.id, appendFrame(NICK_LINE, 2), api);
  assert.equal(hub.stats().lastError.code, "filter-origin-unwired");
  await hub.handleInbound(ops.id, frame("config.apply", { patch: {} }, 3), api);
  assert.equal(hub.stats().lastError.code, "config-origin-unwired");
  assert.equal(calls.save.length + calls.append.length + calls.config.length, 0);
  assert.equal(hub.stats().counters.rundownRejectedOrigin, 1);
  assert.equal(hub.stats().counters.filterRejectedOrigin, 1);
  assert.equal(ops.closed, false);
});

test("缺 Origin 头的本机客户端照旧放行（边界与 config.apply 一致）", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = apiSpy();
  const bare = add(1, "ops");
  await hub.handleInbound(bare.id, saveFrame(0, [ITEM_A], 1), api);
  await hub.handleInbound(bare.id, appendFrame(NICK_LINE, 2), api);
  assert.equal(calls.save.length, 1);
  assert.equal(calls.append.length, 1);
  assert.equal(hub.stats().counters.rundownRejectedOrigin, 0);
  assert.equal(hub.stats().counters.filterRejectedOrigin, 0);
  assert.equal(statesOf(bare).length, 1);
});

test("filter.append 没有回执帧：成功只计数，失败也只计数 + lastError", async () => {
  const okCase = fakeHub();
  const okApi = apiSpy();
  const ops = okCase.add(1, "ops", SELF_ORIGIN);
  const before = ops.sent.length;
  assert.deepEqual(await okCase.hub.handleInbound(ops.id, appendFrame(NICK_LINE, 1), okApi.api), {
    kind: "filter-append",
    ok: true,
  });
  assert.equal(okCase.hub.stats().counters.filterAppended, 1);
  assert.equal(okCase.hub.stats().counters.filterRejected, 0);
  assert.equal(ops.sent.length, before, "名单追加若多出回执帧，就和 config.apply 不同形制了");

  const badCase = fakeHub();
  const badApi = apiSpy({ append: { ok: false, reasonCode: "line-too-long", detail: "行长超限" } });
  const other = badCase.add(2, "ops", SELF_ORIGIN);
  const beforeBad = other.sent.length;
  assert.deepEqual(
    await badCase.hub.handleInbound(other.id, appendFrame("规".repeat(999), 1), badApi.api),
    { kind: "filter-append", ok: false, reasonCode: "line-too-long" },
  );
  assert.equal(badCase.hub.stats().counters.filterRejected, 1);
  assert.equal(badCase.hub.stats().lastError.code, "filter-line-too-long");
  assert.equal(badCase.hub.stats().lastError.detail, "行长超限");
  assert.equal(other.sent.length, beforeBad);
  assert.equal(other.closed, false);
});

test("rev 冲突仍回一份在盘权威状态，带 reasonCode 且不推进在盘文档", async () => {
  const { hub, add } = fakeHub();
  const ops = add(1, "ops", SELF_ORIGIN);
  const { api } = apiSpy({
    rundown: {
      ok: false,
      doc: { rev: 7, items: [ITEM_B], savedTs: NOW },
      reasonCode: "rev-conflict",
      detail: "请求 rev=0，在盘 rev=7",
    },
  });
  const outcome = await hub.handleInbound(ops.id, saveFrame(0, [ITEM_A], 1), api);
  assert.deepEqual(outcome, { kind: "rundown", ok: false, reasonCode: "rev-conflict" });
  const states = statesOf(ops);
  assert.equal(states.length, 1, "冲突没有别的收敛通道，必须回一份权威状态");
  assert.equal(states[0].payload.rev, 7, "回的应是在盘那份，否则页面会继续按旧 rev 重试");
  assert.equal(states[0].payload.reasonCode, "rev-conflict");
  assert.equal(hub.stats().counters.rundownRejected, 1);
  assert.equal(hub.stats().counters.rundownSaved, 0);
});

test("加了三个类型之后，未知 type / 高版本 / 下行方向仍是「只计数不断线」", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = apiSpy();
  const ops = add(1, "ops", SELF_ORIGIN);
  assert.deepEqual(
    await hub.handleInbound(
      ops.id,
      JSON.stringify({
        v: ENVELOPE_VERSION + 1,
        seq: 1,
        ts: NOW,
        source: UP,
        type: "rundown.save",
        payload: {},
      }),
      api,
    ),
    { kind: "ignored", reason: "unsupported-version" },
  );
  assert.deepEqual(await hub.handleInbound(ops.id, frame("rundown.delete", {}, 2), api), {
    kind: "ignored",
    reason: "unknown-type",
  });
  assert.deepEqual(await hub.handleInbound(ops.id, frame("filter.remove", {}, 3), api), {
    kind: "ignored",
    reason: "unknown-type",
  });
  // 下行类型从上行发过来：落到「其余已知 type」那条腿，仍是忽略
  assert.deepEqual(
    await hub.handleInbound(ops.id, frame("rundown.state", { rev: 1, items: [] }, 4), api),
    { kind: "ignored", reason: "wrong-direction" },
  );
  assert.equal(hub.stats().counters.inboundUnknownType, 3);
  assert.equal(hub.stats().counters.ignoredBadVersion, 1);
  assert.equal(calls.save.length + calls.append.length, 0, "被忽略的帧不得触到写盘");
  assert.equal(ops.closed, false);
  assert.equal(hub.stats().counters.rundownRejected, 0, "忽略不是拒绝，不该进写盘计数");
});

/**
 * 线上类型的唯一真相是 `contract/gateway-v1.json`（不是任何一侧的常量表）。
 * 退役前这里写的是「十一个类型」的硬编码清单，`storage.*` 与 `secrets.*` 四型进契约后
 * 清单本身过期——所以改成现读契约再比集合：新增一型时这里跟着动，漏登记时才红。
 */
const CONTRACT_WIRE_TYPES = JSON.parse(
  readFileSync(join(REPO_ROOT, "contract", "gateway-v1.json"), "utf8"),
).envelope.wireTypes;

test("契约枚举面：类型清单与 wireTypes 现读对齐，控制 / 事件两 disjoint 集合不重叠", () => {
  assert.deepEqual(
    [...CONTROL_TYPES].filter((t) => EVENT_TYPES.includes(t)),
    [],
    "控制类与事件类不得有交集（方向由集合唯一决定）",
  );
  assert.deepEqual(
    [...new Set([...CONTROL_TYPES, ...EVENT_TYPES])].sort(),
    [...CONTRACT_WIRE_TYPES].sort(),
    "两侧常量表并集与契约 wireTypes 不符",
  );
  assert.equal(
    new Set(CONTRACT_WIRE_TYPES).size,
    CONTRACT_WIRE_TYPES.length,
    "契约里有重复印的类型",
  );
  for (const type of [
    "rundown.save",
    "rundown.state",
    "filter.append",
    "theme.save",
    "theme.state",
  ]) {
    assert.equal(CONTROL_TYPES.includes(type), true, `${type} 应登记为控制类`);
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

/**
 * `opts.baseConfig`：DEC-85 之后 `filter.append` 与 `theme.save` 都要先读得到**入库模板**
 * （本机覆盖层只写被改的那一枚键，合不出可校验的整份配置），所以写盘类的臂必须带模板起。
 */
async function boot(opts = {}) {
  const port = await freePort("127.0.0.1");
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-rundown-"));
  const paths = gatewayPaths({ repoRoot });
  mkdirSync(paths.configDir, { recursive: true });
  if (opts.baseConfig) {
    writeFileSync(paths.configBaseFile, stringify(opts.baseConfig), "utf8");
  }
  if (opts.localConfigText !== undefined) {
    writeFileSync(paths.configLocalFile, opts.localConfigText, "utf8");
  }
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
  return { gw: started.server, paths, port, clock, logged };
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

/** 轮询到第 N 帧 rundown.state：/status 的计数可能早于下行帧落定 */
async function waitStates(rec, count, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hits = statesOf(rec);
    if (hits.length >= count) return hits;
    if (Date.now() > deadline)
      assert.fail(`只等到 ${hits.length} 帧 rundown.state，期待 ${count} 帧`);
    await sleep(10);
  }
}

async function handshaked(port, view, opts = {}) {
  const rec = connect(port, opts);
  await rec.waitOpen();
  rec.send(
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 0,
      ts: NOW,
      source: UP,
      type: "session.hello",
      payload: { view, v: ENVELOPE_VERSION },
    }),
  );
  await waitFrame(rec, "session.snapshot");
  return rec;
}

async function status(port) {
  const res = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`);
  assert.equal(res.status, 200);
  return res.json();
}

async function waitStatus(port, pick, what, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const body = await status(port);
    const value = pick(body);
    if (value !== undefined && value !== null && value !== false) return body;
    if (Date.now() > deadline) assert.fail(`状态端点期限内没有「${what}」`);
    await sleep(20);
  }
}

test("真通路：ops 保存把清单写进 paths.rundownFile，/status 只报条数与修订号，正文不进状态也不进日志", async () => {
  const { gw, paths, port, logged, clock } = await boot();
  // 前提自证：起网关本身不写盘（本机层是「按需产生」，不是启动副作用）
  assert.equal(existsSync(paths.rundownFile), false, "网关一起来就建了 data/ = 未使用也留下痕迹");
  assert.equal(gw.hub.stats().counters.rundownSaved, 0);

  const ops = await handshaked(port, "ops");
  await waitFrame(ops, "rundown.state");
  const before = ops.frames.length;
  ops.send(saveFrame(0, [ITEM_A, ITEM_B], 1));
  const body = await waitStatus(
    port,
    (b) => (b.rundown.items === 2 && b.rundown.rev === 1 ? b.rundown : null),
    "保存后 /status 的清单读数应当是 2 条 / 修订 1",
  );
  assert.equal(body.rundown.savedTs, clock.at);
  assert.equal(typeof body.rundown.detail, "string");
  assert.equal(ops.frames.length, before + 1, "发起方应收到恰好一帧 rundown.state");
  // 第 0 帧来自握手（空的那一份），最后一帧才是本次保存的权威回执
  const states = await waitStates(ops, 2);
  assert.equal(states.length, 2, "握手一帧 + 保存一帧");
  assert.deepEqual(
    states.at(-1).payload.items.map((i) => i.title),
    [ITEM_TITLE, "抽奖"],
  );

  const onDisk = JSON.parse(readFileSync(paths.rundownFile, "utf8"));
  assert.equal(onDisk.rev, 1);
  assert.equal(onDisk.items.length, 2);
  assert.equal(onDisk.savedTs, clock.at);
  assert.equal(
    existsSync(join(paths.dataDir, "rundown.local.bak")),
    false,
    "首次保存没有上一份，不该产出副本",
  );

  const wire = JSON.stringify(body);
  assert.equal(
    wire.includes(ITEM_TITLE),
    false,
    "清单正文经 /status 可达 = 本机层泄漏给本机任意进程",
  );
  assert.equal(wire.includes(ITEM_NOTE), false);
  const logText = logged.join("\n");
  assert.equal(logText.includes(ITEM_TITLE), false, "清单正文进了日志行（DEC-26 / REQ-34 的口径）");
  assert.equal(logText.includes(ITEM_NOTE), false);
  assert.equal(
    logText.includes("当日计划已原子写入"),
    true,
    "日志里要有可归因的落盘事件（只报数值）",
  );
  assert.equal(logged.flatMap((line) => findLeaks(line)).length, 0, "日志行里出现了敏感形态");
});

test("真通路：过期 rev 的保存被拒，盘与既有读数一字节都不动，发起方收到在盘权威状态", async () => {
  const { paths, port } = await boot();
  const ops = await handshaked(port, "ops");
  ops.send(saveFrame(0, [ITEM_A, ITEM_B], 1));
  const applied = (
    await waitStatus(port, (b) => (b.rundown.rev === 1 ? b.rundown : null), "首次保存生效")
  ).rundown;
  const fileBefore = readFileSync(paths.rundownFile, "utf8");

  ops.send(saveFrame(0, [{ time: "22:00", title: "覆盖尝试" }], 2));
  const rejectedBody = await waitStatus(
    port,
    (b) => (b.hub.counters.rundownRejected === 1 ? b.hub.counters : null),
    "过期 rev 被拒并计一次",
  );
  assert.equal(rejectedBody.hub.counters.rundownSaved, 1, "冲突那次不该同时算成一次成功保存");
  const after = await status(port);
  assert.deepEqual(after.rundown, applied, "被拒的写改了 /status 既有读数");
  assert.equal(readFileSync(paths.rundownFile, "utf8"), fileBefore, "被拒的写动了盘");

  const states = await waitStates(ops, 3);
  assert.equal(states.length, 3, "握手一帧 + 成功一帧 + 冲突一帧");
  assert.equal(states.at(-1).payload.reasonCode, "rev-conflict");
  assert.deepEqual(
    states.at(-1).payload.items.map((i) => i.title),
    [ITEM_TITLE, "抽奖"],
    "冲突要回在盘那份，页面据此收敛",
  );
  const err = (await status(port)).hub.lastError;
  assert.equal(err.code, "rundown-rev-conflict");
  assert.equal(err.detail.includes("覆盖尝试"), false, "拒绝理由回显了载荷正文");
  assert.equal(ops.closed, null);
});

test("真通路：非 HH:MM 的时间整帧被拒，盘与读数都不动，回一份在盘权威状态", async () => {
  const { paths, port } = await boot();
  const ops = await handshaked(port, "ops");
  ops.send(saveFrame(0, [ITEM_A], 1));
  await waitStatus(port, (b) => (b.rundown.items === 1 ? b.rundown : null), "合法时间先落盘");
  const fileBefore = readFileSync(paths.rundownFile, "utf8");

  ops.send(saveFrame(1, [{ time: "7:30", title: "缺前导零" }, ITEM_B], 2));
  const body = await waitStatus(
    port,
    (b) => (b.hub.counters.rundownRejected === 1 ? b : null),
    "非法时间被拒并计一次",
  );
  assert.equal(body.hub.counters.rundownSaved, 1, "整帧拒不该同时算成一次成功保存");
  assert.equal(body.rundown.items, 1, "被拒的写改了清单读数");
  assert.equal(body.hub.lastError.code, "rundown-time-format");
  assert.equal(body.hub.lastError.detail.includes("缺前导零"), false, "理由回显了条目正文");
  assert.equal(readFileSync(paths.rundownFile, "utf8"), fileBefore, "被拒的写动了盘");
  assert.deepEqual(
    (await waitStates(ops, 3)).at(-1).payload.items.map((i) => i.title),
    [ITEM_TITLE],
    "「不静默丢」的另一面：拒了就回在盘那份，让界面按权威值重画",
  );
  assert.equal(statesOf(ops).at(-1).payload.reasonCode, "time-format");
});

test("真通路：filter.append 没有回执帧，本机覆盖层多一行、/status 的名单读数跟着动；越界行两条都不动", async () => {
  // DEC-85：名单正文内联在 config.local.yaml 的 filter.rules，写盘目标是**本机覆盖层**，
  // 不再是一个能由补丁指定的文件路径；追加成功后走既有装载路径重读，因此没有回执帧（DEC-51 第 3 项）。
  const { gw, paths, port } = await boot({ baseConfig: exampleConfigObject() });
  const ops = await handshaked(port, "ops");
  // 先让握手期那帧清单状态落定，再取帧数基线；否则「没有回执帧」会被迟到的一帧冒充
  await waitFrame(ops, "rundown.state");
  const before = ops.frames.length;
  assert.equal(existsSync(paths.configLocalFile), false, "夹具不该预先存在本机覆盖层");

  ops.send(appendFrame(NICK_LINE, 1));
  const block = (
    await waitStatus(
      port,
      (b) => (b.filter.rules === 1 ? b.filter : null),
      "追加一条后名单应读到 1 条",
    )
  ).filter;
  assert.equal(block.exists, true);
  assert.equal(block.skipped, 0);
  const counters = (await status(port)).hub.counters;
  assert.equal(counters.filterAppended, 1);
  assert.equal(counters.filterRejected, 0);
  assert.equal(
    ops.frames.length,
    before,
    "filter.append 多出下行帧 = 与 DEC-51 定稿的「无回执」不符",
  );

  const written = readFileSync(paths.configLocalFile, "utf8");
  // 正文一律编成字面块标量（`|`）：折行串会把多行名单压成一行（就地改写的纪律②）
  assert.equal(written.includes("rules: |"), true, `名单没编成块标量：\n${written}`);
  assert.deepEqual(
    parse(written).filter,
    { rules: `${NICK_LINE}\n` },
    "新造的本机覆盖层只该含被改的那一枚键（纪律①）",
  );
  assert.equal(parse(written).secrets, undefined, "新造本机层不得把合并结果整份写回去");
  assert.equal(gw.getEffective().filterRules, `${NICK_LINE}\n`, "生效值没跟上写盘");

  ops.send(appendFrame("规".repeat(PERSIST_LIMITS.filterLineMaxChars + 1), 2));
  const after = await waitStatus(
    port,
    (b) => (b.hub.counters.filterRejected === 1 ? b : null),
    "越界行被拒并计一次",
  );
  assert.equal(after.hub.counters.filterAppended, 1, "被拒的追加也算写成了");
  assert.equal(after.filter.rules, 1, "被拒的追加改了名单读数");
  assert.equal(after.filter.detail, block.detail, "被拒的追加改了名单说明");
  assert.equal(readFileSync(paths.configLocalFile, "utf8"), written, "被拒的追加动了本机覆盖层");
  assert.equal(after.hub.lastError.code, "filter-line-too-long");
  assert.equal(
    JSON.stringify(after).includes("规".repeat(20)),
    false,
    "越界行的内容被回显进状态端点",
  );
  assert.equal(ops.frames.length, before, "被拒也不该补一帧回执");
});

test("真通路：filter.append 就地改写本机覆盖层——只动 filter.rules，其余覆盖、secrets 与注释原样保留", async () => {
  const roomId = "7".repeat(8);
  const localText = [
    "# 手写的本机覆盖（注释要活过就地改写）",
    "thresholds:",
    "  giftCoin: 8888",
    "source:",
    "  active: stub",
    "secrets:",
    "  rooms:",
    `    primary: "${roomId}"`,
    "",
  ].join("\n");
  const { gw, paths, port } = await boot({
    baseConfig: exampleConfigObject(),
    localConfigText: localText,
  });
  // 夹具自证：追加前名单为空、既有覆盖已生效——否则下面的「保留」断言是空的
  assert.equal(gw.getEffective().filterRules, "");
  assert.equal(gw.getEffective().giftCoin, 8888);

  const ops = await handshaked(port, "ops");
  await waitFrame(ops, "rundown.state");
  ops.send(appendFrame(NICK_LINE, 1));
  await waitStatus(port, (b) => (b.filter.rules === 1 ? b.filter : null), "追加进已有本机层");

  const after = readFileSync(paths.configLocalFile, "utf8");
  assert.equal(after.includes("# 手写的本机覆盖"), true, `就地改写抹掉了行注释：\n${after}`);
  assert.equal(after.includes("giftCoin: 8888"), true, "就地改写丢了其它覆盖键");
  assert.equal(after.includes("active: stub"), true, "就地改写丢了 source 段");
  assert.equal(after.includes(roomId), true, "就地改写丢了内联 secrets（DEC-95）");
  // 追加之后再装载一次：热路径读到的仍是合并后的生效值，不是本机层的孤键
  assert.equal(gw.getEffective().filterRules, `${NICK_LINE}\n`);
  assert.equal(gw.getEffective().giftCoin, 8888, "追加把无关覆盖改掉了");

  const body = JSON.stringify(await status(port));
  assert.equal(body.includes(roomId), false, "房间号经状态端点外显（REQ-34）");
  assert.equal(body.includes(NICK_LINE), false, "名单原文经状态端点外显（REQ-34）");
});

test("真通路：跨源连接写不动盘（握手仍按视图正常服务）；同源对照臂同一条帧必须写得上", async () => {
  const { paths, port } = await boot();
  const selfOrigin = gatewayConfigOrigin(port);
  assert.equal(configWriteAllowed(FOREIGN_ORIGIN, configWriteOrigins(port)), false, "反例形制失效");
  assert.equal(configWriteAllowed(selfOrigin, configWriteOrigins(port)), true, "对照臂形制失效");

  const foreign = await handshaked(port, "ops", { headers: { Origin: FOREIGN_ORIGIN } });
  foreign.send(saveFrame(0, [ITEM_A], 1));
  foreign.send(appendFrame(NICK_LINE, 2));
  const counters = await waitStatus(
    port,
    (b) =>
      b.hub.counters.rundownRejectedOrigin === 1 && b.hub.counters.filterRejectedOrigin === 1
        ? b.hub.counters
        : null,
    "跨源的两枚写帧都被来源门槛拦下",
  );
  assert.equal(counters.hub.counters.rundownSaved, 0);
  assert.equal(counters.hub.counters.filterAppended, 0);
  assert.equal(existsSync(paths.rundownFile), false, "跨源居然写得出盘");
  assert.equal(
    existsSync(paths.configLocalFile),
    false,
    "跨源居然建得出本机覆盖层（DEC-85 之后名单落在这里）",
  );
  // DEC-51 定稿：来源名单管的是「改得动本机配置」，不借来当读门槛 —— ops 本就是本机操作者界面。
  // 于是跨源 ops 连接握手期能读到在盘清单，但它的**写**帧一帧都落不了盘（下面逐条断）。
  assert.equal(
    (await waitStates(foreign, 1)).length,
    1,
    "同源/跨源在握手期同等：本棒不给下行补发套 Origin 门槛",
  );
  assert.equal(foreign.closed, null, "帧级拒不得断线");

  const local = await handshaked(port, "ops", { headers: { Origin: selfOrigin } });
  await waitFrame(local, "rundown.state");
  assert.equal(statesOf(local).length, 1, "同源 ops 握手应当拿到在盘清单（这里是空的那一份）");
  local.send(saveFrame(0, [ITEM_A, ITEM_B], 1));
  const applied = (
    await waitStatus(
      port,
      (b) => (b.rundown.items === 2 && b.rundown.rev === 1 ? b.rundown : null),
      "同源同一条保存必须写得上",
    )
  ).rundown;
  assert.equal(applied.savedTs, 1_700_000_000_000);
  assert.equal(JSON.stringify(await status(port)).includes(ITEM_TITLE), false);
});

test("真通路：/status 的清单块只有四键、无 refused 一类的键；坏文件与从未保存同形", async () => {
  const { paths, port, logged } = await boot();
  const fresh = await status(port);
  assert.deepEqual(Object.keys(fresh.rundown).sort(), ["detail", "items", "rev", "savedTs"]);
  assert.deepEqual(fresh.rundown, {
    items: 0,
    rev: 0,
    savedTs: null,
    detail: "本机层尚未保存可用的当日计划",
  });
  for (const key of Object.keys(fresh)) {
    assert.equal(/refused|rejected/i.test(key), false, `/status 顶层多出状态键 ${key}`);
  }
  for (const key of [
    "rundownSaved",
    "rundownRejected",
    "rundownRejectedOrigin",
    "rundownStatesSent",
    "filterAppended",
    "filterRejected",
    "filterRejectedOrigin",
  ]) {
    assert.equal(fresh.hub.counters[key], 0, `hub.counters 缺 ${key} 或起点不为 0`);
  }

  // 手改出一份坏文件：与「从未保存」在可见读数上不可区分（AC-A-53 的探测机判据）
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(
    paths.rundownFile,
    `{"rev":9,"items":[{"title":"${ITEM_TITLE}","note":"${ITEM_NOTE}"}],`,
    "utf8",
  );
  const broken = await status(port);
  assert.deepEqual(broken.rundown, fresh.rundown, "坏文件与不存在的文件在状态端点上可区分");
  assert.equal(JSON.stringify(broken).includes(ITEM_TITLE), false, "坏文件的正文被回显进状态端点");
  assert.equal(JSON.stringify(broken).includes(ITEM_NOTE), false);
  assert.equal(
    logged.some((line) => line.includes("在盘清单不可用")),
    false,
    "状态端点每读一次就写一条日志（/status/stream 会把日志刷满）",
  );
});

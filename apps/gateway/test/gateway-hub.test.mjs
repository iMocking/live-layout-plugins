/**
 * T-1.2 广播中枢的容错与握手（docs/02 §3.1 / T-1.2 / REQ-13 / REQ-24 / REQ-25 / REQ-47 / DEC-21）
 *
 * 这里用**假连接**（HubClient 的 send/close 记在数组里）而不是真 socket：
 * 版本容错、未知类型、快照 seq 这些都是纯判定，挂上真实网络只会引入时序抖动。
 * 真 socket 的通路在 test/gateway-server.test.mjs 里跑。
 *
 * 每条「忽略」都必须同时断言三件事，否则判据是空的：
 *   ① 该项没有进入环形缓冲 / 没有发给任何连接（不上屏），
 *   ② 状态里有对应的计数（可诊断），
 *   ③ 连接仍然可用（后续正常消息照样按连续 seq 送达）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTROL_TYPES, ENVELOPE_VERSION, toEnvelope } from "@soforge/live-layout-shared/server";
import {
  CONFIG_WRITE_ORIGINS,
  Hub,
  candidateRefId,
  configWriteAllowed,
  configWriteOrigins,
  effectiveFromConfig,
  gatewayConfigOrigin,
  silentLogger,
} from "../../../dist/gateway-node/index.js";

const NOW = 2_000_000;
const effective = effectiveFromConfig(undefined, "config/filter.local.txt");
/** 假 Hub 用的「实际监听」端口/主机：来源名单按这两个值算，与装配层同一取值函数 */
const HUB_PORT = 5310;
const HUB_HOST = "127.0.0.1";

/**
 * @param {{ unwired?: boolean }} [opts] `unwired: true` 构造一个**没接来源名单**的 Hub ——
 *   TS 面 `HubOptions.getConfigOrigins` 是必填的，正常调用方编译不过；这一档只对应
 *   非 TS 调用方（脚本 / 未来第二个入口）漏接线，用来锁「不退回静默小名单」。
 */
function fakeHub({ unwired = false } = {}) {
  const clients = [];
  const options = {
    now: () => NOW,
    logger: silentLogger(),
    getEffective: () => effective,
    getSourceStatus: () => ({
      kind: "stub",
      state: "connected",
      degraded: false,
      reasonCode: "stub-link-up",
    }),
    getSourceMetrics: () => ({ likeTotal: 7 }),
    // 与 `interfaces/gateway/gateway.ts` 注入的是**同一个来源函数**：判定面与 /status 外显面同源
    getConfigOrigins: () => configWriteOrigins(HUB_PORT, HUB_HOST),
  };
  if (unwired) delete options.getConfigOrigins;
  const hub = new Hub(options);
  const add = (id, view = null) => {
    const client = {
      id,
      remoteAddress: "127.0.0.1",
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

const chat = (text, ordinalSeed = 0) =>
  toEnvelope(
    {
      t: "chat.cmd",
      actor: { openId: `stub-openid-${ordinalSeed}`, nickname: "示例观众甲" },
      text,
    },
    { seq: 1, ts: NOW, source: "stub" },
  );

/**
 * 上行 envelope 的 `source`：`classifyEnvelope()` 只接受 `stub | open | enhancer | gateway`
 * ——docs/02 §3.1 的枚举里**没有「页面」这一档**，浏览器上行的控制消息只能标 `gateway`
 * （写成 `overlay` / `ops` 会被判 `malformed`，握手中断）。已作为契约缺口登记在报告里。
 */
const UP = "gateway";

/** 会话开场（Hub 靠它重置候选计数） */
function startSession(hub) {
  hub.broadcastEvent(
    toEnvelope({ t: "metric.live", state: "started" }, { seq: 0, ts: NOW, source: "stub" }),
  );
}

/* ------------------------------------------------------------------ *
 * 出站容错：源发来脏 envelope 时不得上屏
 * ------------------------------------------------------------------ */

test("源发来高于支持表的 v：该项不上屏、有计数、连接照常可用（REQ-24）", () => {
  const { hub, add } = fakeHub();
  const client = add(1, "overlay");
  startSession(hub);
  hub.broadcastEvent(chat("正常一条"));
  const before = client.sent.length;
  const bufferedBefore = hub.stats().buffered;

  const future = { ...chat("未来的消息"), v: ENVELOPE_VERSION + 3 };
  hub.broadcastEvent(future);

  assert.equal(hub.stats().buffered, bufferedBefore, "高版本 envelope 不得进环形缓冲");
  assert.equal(client.sent.length, before, "高版本 envelope 不得发给任何连接");
  assert.equal(
    client.sent.some((e) => e.payload?.text === "未来的消息"),
    false,
    "更不得出现在快照里",
  );
  assert.equal(hub.stats().counters.ignoredMalformed >= 1, true, "被忽略要留下计数");
  assert.equal(client.closed, false, "忽略不等于断线");
  assert.equal(hub.stats().lastError?.code ?? null, "self-envelope-rejected");

  hub.broadcastEvent(chat("后面这条照常"));
  const texts = client.sent.map((e) => e.payload?.text ?? e.type);
  assert.deepEqual(texts, ["metric.live", "正常一条", "后面这条照常"]);
  assert.deepEqual(
    client.sent.map((e) => e.seq),
    [1, 2, 3],
    "跳过的项不得占连接内 seq，否则客户端会误判漏帧",
  );
});

test("源发来未知 type：静默忽略、计入状态、不断线（REQ-13）", () => {
  const { hub, add } = fakeHub();
  const client = add(1, "ops");
  startSession(hub);
  const unknown = {
    v: ENVELOPE_VERSION,
    seq: 1,
    ts: NOW,
    source: "stub",
    type: "event.mystery",
    payload: { whatever: true },
  };
  hub.broadcastEvent(unknown);
  assert.equal(hub.stats().buffered, 1, "只有开场那条 metric.live 进了缓冲");
  assert.deepEqual(
    client.sent.map((e) => e.type),
    ["metric.live"],
  );
  assert.equal(hub.stats().counters.ignoredMalformed >= 1, true);
  assert.equal(client.closed, false);
  assert.equal(
    hub.recent(5).some((e) => e.envelope.type === "event.mystery"),
    false,
  );
});

/* ------------------------------------------------------------------ *
 * 入站容错
 * ------------------------------------------------------------------ */

function apiSpy(overrides = {}) {
  const calls = { config: [], pin: [] };
  return {
    calls,
    api: {
      async applyConfig(patch) {
        calls.config.push(patch);
        return overrides.config ?? { ok: true, changed: Object.keys(patch) };
      },
      pin(refId) {
        calls.pin.push(refId);
        return overrides.pin ?? { ok: false, reason: "未知候选编号" };
      },
    },
  };
}

test("入站的高版本与未知 type 都只是计数，连接保留（同一判定两条腿）", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = apiSpy();
  const client = add(1, "overlay");

  const hiVersion = JSON.stringify({
    v: ENVELOPE_VERSION + 1,
    seq: 1,
    ts: NOW,
    source: UP,
    type: "config.apply",
    payload: { patch: { thresholds: { giftCoin: 1 } } },
  });
  const r1 = await hub.handleInbound(client.id, hiVersion, api);
  assert.deepEqual(r1, { kind: "ignored", reason: "unsupported-version" });
  assert.equal(hub.stats().counters.ignoredBadVersion, 1);
  assert.deepEqual(calls.config, [], "被忽略的补丁不得生效");

  const unknownType = JSON.stringify({
    v: ENVELOPE_VERSION,
    seq: 2,
    ts: NOW,
    source: UP,
    type: "action.teleport",
    payload: {},
  });
  assert.deepEqual(await hub.handleInbound(client.id, unknownType, api.api), {
    kind: "ignored",
    reason: "unknown-type",
  });
  assert.equal(hub.stats().counters.inboundUnknownType, 1);

  assert.deepEqual(await hub.handleInbound(client.id, "{不是 JSON", api.api), {
    kind: "malformed",
    reason: "not-json",
  });
  assert.equal(hub.stats().counters.inboundMalformedJson, 1);

  // 下行方向的已知类型从上行发过来 → wrong-direction，同样不断线
  assert.deepEqual(
    await hub.handleInbound(client.id, JSON.stringify(chat("弹幕从上行来了")), api.api),
    { kind: "ignored", reason: "wrong-direction" },
  );
  assert.equal(client.closed, false, "四条脏消息都没让连接断掉");
});

/**
 * DEC-92 的 `config.save` 在本载体上的形制（界面层据此把「保存」解释成载体不支持）。
 *
 * 这一条要钉住的是**拒绝的形制**而不是判定分支，且拒绝的理由是**能力缺口**：本载体的 `InboundApi`
 * 没有 `saveConfig` / `configState` 这条写盘通道（Go 侧那条在 `internal/transport/config_save.go`）。
 * 下面那条断言同时钉住「型集自 DEC-117 起已经收了这两枚」——所以最坏的写法不再是「落到未知 type 被
 * 静默忽略」，而是放行之后落到没有分支接的写面：按了保存的人照样等不到回执，只是连一枚拒绝码都没有。
 * 于是断言分四块：① 返回值给出与界面层同一枚原因码；② 一点写盘都没发生、也没伪造下行回执；
 * ③ 诊断面留得下（`lastError` 的码可查）且**没有**冒充 `inboundUnknownType`；④ 拒绝只针对这一枚
 * 帧种，本载体真正在的那条写通道（`config.apply`）照旧可用、连接照旧不断。
 */
test("config.save 在本载体上是具名拒绝：不写盘、不伪造回执、不冒充未知 type（DEC-92）", async () => {
  const { hub, add } = fakeHub();
  const spy = apiSpy();
  const { calls } = spy;
  const client = add(1, "ops");

  // 拒绝的成因是「本载体没这条写盘通道」，不是「型集里缺这枚帧种」：后者自 DEC-117 起已经不成立
  assert.equal(
    CONTROL_TYPES.includes("config.save"),
    true,
    "型集没收 config.save：本条的成因描述过期了",
  );
  assert.equal(CONTROL_TYPES.includes("config.state"), true, "型集没收 config.state：同上");
  assert.equal(spy.api.saveConfig, undefined, "写盘通道已接线：本条的具名拒绝该整格改写");

  const outcome = await hub.handleInbound(
    client.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 1,
      ts: NOW,
      source: UP,
      type: "config.save",
      payload: { set: { "thresholds.giftCoin": 8800 }, unset: ["persist.retentionDays"] },
    }),
    spy.api,
  );
  assert.deepEqual(outcome, { kind: "config-save", ok: false, reasonCode: "carrier-unsupported" });
  assert.deepEqual(calls.config, [], "被拒的 config.save 仍去写了运行态");
  assert.deepEqual(client.sent, [], "拒绝不得伪装成一帧下行回执");
  assert.equal(hub.stats().lastError?.code, "config-save-unsupported");
  assert.equal(
    hub.stats().counters.inboundUnknownType,
    0,
    "具名拒绝被记成了「未知 type 静默忽略」",
  );
  assert.equal(hub.stats().counters.inboundMalformedJson, 0, "合法 JSON 被记成了畸形");
  assert.equal(hub.stats().buffered, 0, "上行的写帧不得进环形缓冲（那是观众可见层的数据通路）");

  // 只拒这一枚帧种：本载体在的那条写通道照旧能用，连接也照旧保留
  const applied = await hub.handleInbound(
    client.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 2,
      ts: NOW,
      source: UP,
      type: "config.apply",
      payload: { patch: { thresholds: { giftCoin: 1 } } },
    }),
    spy.api,
  );
  assert.deepEqual(applied, { kind: "config", ok: true });
  assert.equal(calls.config.length, 1);
  assert.equal(client.closed, false);
});

/* ------------------------------------------------------------------ *
 * 握手与重连对齐
 * ------------------------------------------------------------------ */

test("session.hello 谈定视图并立刻补发 session.snapshot，seq 自证对齐", async () => {
  const { hub, add } = fakeHub();
  const spy = apiSpy();
  const client = add(1);
  startSession(hub);
  hub.broadcastEvent(chat("弹幕一"));

  const outcome = await hub.handleInbound(
    client.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 1,
      ts: NOW,
      source: UP,
      type: "session.hello",
      payload: { view: "overlay", v: ENVELOPE_VERSION },
    }),
    spy.api,
  );
  assert.equal(outcome.kind, "snapshot-sent");
  assert.equal(client.view, "overlay");
  assert.equal(client.helloTs, NOW);

  const snapshot = client.sent.at(-1);
  assert.equal(snapshot.type, "session.snapshot");
  assert.equal(snapshot.seq, outcome.seq, "payload.seq 必须等于快照 envelope 自己的连接内序号");
  assert.equal(snapshot.payload.seq, snapshot.seq);
  assert.deepEqual(
    snapshot.payload.events.map((e) => e.t),
    ["metric.live", "chat.cmd"],
    "快照要带上已错过的历史事件（重连对齐）",
  );
  assert.deepEqual(snapshot.payload.metrics, { likeTotal: 7 });

  // 下一条实时消息的 seq === snapshot.seq + 1，客户端据此断言「没漏帧」
  hub.broadcastEvent(chat("弹幕二"));
  assert.equal(client.sent.at(-1).seq, snapshot.seq + 1);
});

test("重连：第二条同视图连接替换旧的，并拿到含全部历史的快照", async () => {
  const { hub, add } = fakeHub();
  const spy = apiSpy();
  const first = add(1);
  await hub.handleInbound(
    first.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 0,
      ts: NOW,
      source: UP,
      type: "session.hello",
      payload: { view: "overlay" },
    }),
    spy.api,
  );
  startSession(hub);
  hub.broadcastEvent(chat("刷新前的一条"));

  const second = add(2);
  await hub.handleInbound(
    second.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 0,
      ts: NOW,
      source: UP,
      type: "session.hello",
      payload: { view: "overlay" },
    }),
    spy.api,
  );
  assert.equal(hub.stats().counters.connectionsReplaced, 1, "DEC-21：每视图只保留最新一条");
  assert.equal(first.closed, true);
  assert.equal(first.closeCode, 1000, "替换是优雅收尾，不是策略断开（1008 留给违规）");
  assert.equal(hub.clientCount(), 1);

  const snap = second.sent.at(-1);
  assert.equal(snap.type, "session.snapshot");
  assert.equal(snap.payload.events.length >= 2, true, "刷新前的历史事件要在快照里补回来");
  assert.equal(snap.seq, 1, "新连接的 seq 从 1 开始，与旧连接互不相干");

  // 未声明 hello 的连接受预算约束（探针 / 半握手页面），超预算才拒
  const before = hub.clientCount();
  add(3);
  add(4);
  assert.equal(hub.clientCount(), before + 2, "未声明 hello 的连接预算是 2 条（DEC-21）");
  const fifth = add(5);
  assert.equal(hub.clientCount(), before + 2, "第 3 条未声明连接应被预算挡在门外");
  assert.equal(hub.stats().counters.connectionsRejectedBudget, 1);
  assert.deepEqual(fifth.sent, [], "被拒的连接不该收到任何帧");
  assert.equal(fifth.closed, false, "关闭由 server 侧做，中枢不擅自标死没接进来的对象");
});

test("hello 里声明高于支持表的版本：继续服务，只计数（REQ-24 的客户端侧）", async () => {
  const { hub, add } = fakeHub();
  const spy = apiSpy();
  const client = add(1);
  await hub.handleInbound(
    client.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 0,
      ts: NOW,
      source: UP,
      type: "session.hello",
      payload: { view: "ops", v: ENVELOPE_VERSION + 5 },
    }),
    spy.api,
  );
  assert.equal(client.view, "ops");
  assert.equal(client.declaredVersion, ENVELOPE_VERSION + 5);
  assert.equal(hub.stats().counters.helloUnsupportedVersion, 1);
  assert.equal(client.sent.length, 1, "握手照常完成并补发了快照");
  assert.equal(client.closed, false);

  // view 不是 overlay / ops → 按未声明处理并计数，但仍给快照（不断线）
  const odd = add(2);
  await hub.handleInbound(
    odd.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 0,
      ts: NOW,
      source: UP,
      type: "session.hello",
      payload: { view: "dashboards" },
    }),
    spy.api,
  );
  assert.equal(odd.view, null);
  assert.equal(hub.stats().counters.helloMissing, 1);
  assert.equal(odd.sent.at(-1).type, "session.snapshot");
});

/* ------------------------------------------------------------------ *
 * config.apply / action.pin
 * ------------------------------------------------------------------ */

test("config.apply 走 api，成功与拒绝都进计数", async () => {
  const { hub, add } = fakeHub();
  const spy = apiSpy();
  const client = add(1, "ops");
  const raw = JSON.stringify({
    v: ENVELOPE_VERSION,
    seq: 1,
    ts: NOW,
    source: UP,
    type: "config.apply",
    payload: { patch: { thresholds: { giftCoin: 5001 }, audio: { volume: 0.4 } } },
  });
  assert.deepEqual(await hub.handleInbound(client.id, raw, spy.api), { kind: "config", ok: true });
  assert.deepEqual(spy.calls.config, [{ thresholds: { giftCoin: 5001 }, audio: { volume: 0.4 } }]);
  assert.equal(hub.stats().counters.configApplied, 1);

  const rejected = apiSpy({
    config: { ok: false, issues: [{ path: "thresholds.giftCoin", code: "min" }] },
  });
  assert.deepEqual(await hub.handleInbound(client.id, raw, rejected.api), {
    kind: "config",
    ok: false,
  });
  assert.equal(rejected.calls.config.length, 1, "拒绝也要交给 api 校验，中枢不自己判字段");
  assert.equal(hub.stats().counters.configRejected, 1);
  assert.equal(hub.stats().lastError?.code, "config-apply");
  assert.equal(client.closed, false);
});

test("action.pin：命中候选才广播 pin.ask，未知引用只计数（REQ-12 / DEC-19）", async () => {
  const { hub, add } = fakeHub();
  const overlay = add(1, "overlay");
  const ops = add(2, "ops");
  startSession(hub);
  hub.broadcastEvent(chat("能被翻的问题"));

  // 候选编号是跨 chat.cmd / chat.raw 合并计数的，与桩源同一口径
  assert.deepEqual(hub.candidateIds(), [candidateRefId("chat.cmd", 1)]);

  const realApi = {
    async applyConfig() {
      return { ok: true, changed: [] };
    },
    pin: (refId) => hub.buildPin(refId),
  };
  await hub.handleInbound(
    ops.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 1,
      ts: NOW,
      source: UP,
      type: "action.pin",
      payload: { refId: candidateRefId("chat.cmd", 1) },
    }),
    realApi,
  );
  for (const client of [overlay, ops]) {
    const pinned = client.sent.at(-1);
    assert.equal(pinned.type, "pin.ask", "同一事实喂两个视图（REQ-25）");
    assert.deepEqual(pinned.payload, {
      actor: { openId: "stub-openid-0", nickname: "示例观众甲" },
      text: "能被翻的问题",
      refId: candidateRefId("chat.cmd", 1),
    });
    assert.equal(typeof pinned.ts, "number");
  }
  assert.equal(hub.stats().counters.pinsApplied, 1);
  assert.deepEqual(hub.stats().lastPin?.refId ?? null, candidateRefId("chat.cmd", 1));

  await hub.handleInbound(
    ops.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 2,
      ts: NOW,
      source: UP,
      type: "action.pin",
      payload: { refId: "ask-cmd-99" },
    }),
    realApi,
  );
  assert.equal(hub.stats().counters.pinsUnknownRef, 1);
  assert.equal(hub.stats().counters.pinsApplied, 1, "未知引用不得算成翻牌成功");
  assert.equal(overlay.sent.at(-1).type, "pin.ask", "多出来的消息不能广播");
  assert.equal(ops.closed, false);

  // 空 refId 与缺字段都走同一条拒绝路径
  await hub.handleInbound(
    ops.id,
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 3,
      ts: NOW,
      source: UP,
      type: "action.pin",
      payload: {},
    }),
    realApi,
  );
  assert.equal(hub.stats().counters.pinsUnknownRef, 2);
});

test("候选编号在 chat.cmd / chat.raw 上合并递增，换场次归零（与桩源同口径）", () => {
  const { hub } = fakeHub();
  startSession(hub);
  const rawMsg = toEnvelope(
    { t: "chat.raw", actor: { openId: "stub-openid-r" }, text: "普通弹幕", origin: "open" },
    { seq: 1, ts: NOW, source: "stub" },
  );
  hub.broadcastEvent(chat("提问一"));
  hub.broadcastEvent(rawMsg);
  hub.broadcastEvent(chat("提问二"));
  assert.deepEqual(hub.candidateIds(), [
    candidateRefId("chat.cmd", 1),
    candidateRefId("chat.raw", 2),
    candidateRefId("chat.cmd", 3),
  ]);
  assert.equal(hub.candidateIds().length, hub.stats().candidates);

  // 新场次：候选集合归零，但环形缓冲里的事件不清空（快照仍要能补历史）
  startSession(hub);
  assert.deepEqual(hub.candidateIds(), []);
  hub.broadcastEvent(chat("新场次的第一条提问"));
  assert.deepEqual(hub.candidateIds(), [candidateRefId("chat.cmd", 1)]);
});

/* ------------------------------------------------------------------ *
 * 配置写准入的名单来源（REQ-47 / AC-A-54）
 *
 * 真 socket 侧的形制在 test/gateway-server.test.mjs 里跑；这里只管中枢这一层：
 * **判定用的名单必须是注入的装配函数**，不是 hub 里另一份静态常量。少了这条，
 * 「忘接线的入口静默拿到少一员的名单」只表现为计数上涨，读不出原因。
 * ------------------------------------------------------------------ */

const cfgRaw = (seq, patch) =>
  JSON.stringify({
    v: ENVELOPE_VERSION,
    seq,
    ts: NOW,
    source: UP,
    type: "config.apply",
    payload: { patch },
  });

test("来源门槛用注入的装配名单：网关自托管源写得进、外来源被拒且 api 一次都不被调用", async () => {
  const { hub, add } = fakeHub();
  const selfOrigin = gatewayConfigOrigin(HUB_PORT, HUB_HOST);
  // 前提自证：装配名单比静态名单多这一员（少了它就会出现「同源页面写不进自己的配置」）
  assert.equal(
    configWriteAllowed(selfOrigin, CONFIG_WRITE_ORIGINS),
    false,
    "前置失效：静态兜底名单本应少一员",
  );
  assert.equal(configWriteAllowed(selfOrigin, configWriteOrigins(HUB_PORT, HUB_HOST)), true);

  const spy = apiSpy();
  const self = add(1, "ops");
  self.origin = selfOrigin;
  assert.deepEqual(
    await hub.handleInbound(self.id, cfgRaw(1, { feed: { maxItems: 4 } }), spy.api),
    {
      kind: "config",
      ok: true,
    },
  );
  assert.deepEqual(
    spy.calls.config,
    [{ feed: { maxItems: 4 } }],
    "白名单内的源应照常交给 api 校验",
  );
  assert.equal(hub.stats().counters.configApplied, 1);
  assert.equal(hub.stats().counters.configRejectedOrigin, 0);

  const foreign = add(2, "overlay");
  foreign.origin = `http://127.0.0.1:60606`;
  assert.deepEqual(
    await hub.handleInbound(foreign.id, cfgRaw(2, { feed: { maxItems: 9 } }), spy.api),
    { kind: "config", ok: false },
  );
  assert.equal(spy.calls.config.length, 1, "被来源门槛拦下的补丁不得再交给 api（形状层都不该跑）");
  assert.equal(hub.stats().counters.configRejectedOrigin, 1);
  assert.equal(hub.stats().counters.configRejected, 0, "来源拒串进了形状拒的计数");
  assert.equal(hub.stats().lastError?.code, "config-origin");
  assert.equal(foreign.closed, false, "帧级拒不是策略违规，连接保留");
});

test("来源名单未接线时不给静默小名单：整帧拒 + 独立原因码（必填之外的非 TS 调用方）", async () => {
  // 这一档在 TS 面是编译错误（`getConfigOrigins` 必填）；构造出来只为锁运行期形制：
  // 漏接线必须**报得出原因**，而不是退回 CONFIG_WRITE_ORIGINS 后表现为一次普通的 config-origin 拒。
  const { hub, add } = fakeHub({ unwired: true });
  const spy = apiSpy();
  const client = add(1, "ops");
  client.origin = gatewayConfigOrigin(HUB_PORT, HUB_HOST);

  assert.deepEqual(
    await hub.handleInbound(client.id, cfgRaw(3, { feed: { maxItems: 7 } }), spy.api),
    {
      kind: "config",
      ok: false,
    },
  );
  assert.equal(spy.calls.config.length, 0, "未接线却把补丁送进了 api = 门槛根本没跑");
  assert.equal(hub.stats().counters.configApplied, 0);
  assert.equal(hub.stats().counters.configRejectedOrigin, 1);
  assert.equal(
    hub.stats().lastError?.code,
    "config-origin-unwired",
    "未接线与策略拒共用一个原因码 = 状态端点读不出是漏接线（旧兜底臂的形制）",
  );
  assert.equal(client.closed, false, "仍然只在帧级拒，不断线");
});

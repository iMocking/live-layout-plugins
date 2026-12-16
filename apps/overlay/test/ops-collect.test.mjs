/**
 * T-1.7 · 本机层（ops）的收帧侧判据 —— 「只到能收帧」这条边界的两侧都锁
 *
 * 工单原话：ops 侧「用同一个客户端以 `hello({view:"ops"})` 建连，把入站帧（含 `rundown.state`
 * 单播）交给一份内存态供下一棒画面板；**本棒不画任何面板**」。
 * 于是判据有两个方向：
 *  1. **收得到**（正向）：快照三项扩展、全量事件、当日计划单播、计数与订阅都齐备 —— 下一棒
 *     不需要再改链路层；
 *  2. **不越界**（反向）：本层不写 DOM、不引用上屏渲染模块、不请求 /status、无常驻定时器；
 *     顶栏两枚 chip（脏计数 / 被拒来源）**没有**被伪造接上（现读没有可消费的计数源）。
 *
 * 分区判据（`lh-ops` 标记只在本机层出现、上屏入口 0 命中）由 ops-entry.test.mjs 负责，
 * 本文件只补收帧侧的新文件；DOM 判据同样跑在模块层 / 源码层（AC-A-16 已登记的欠账）。
 * 夹具一律假名 / 假标识符（REQ-1 / REQ-21）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ENVELOPE_VERSION, EMPTY_VALUE_PLACEHOLDER } from "@live-layout/shared";

const SRC = new URL("../src/", import.meta.url);
const opsCollect = await import(new URL("ops/collect.ts", SRC).href);
const clientMod = await import(new URL("link/client.ts", SRC).href);

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, SRC)), "utf8");
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const env = (type, payload = {}, shell = {}) => ({
  v: ENVELOPE_VERSION,
  seq: 1,
  ts: 1700000000000,
  source: "stub",
  type,
  payload,
  ...shell,
});

const actor = (nickname = "观众甲") => ({ openId: "openid-placeholder", nickname });

/** 与 link.test.mjs 同一形制的假 socket / 假计时器（这里只用到建连与握手两位） */
function fakeSocket() {
  const sockets = [];
  const factory = (url) => {
    const s = {
      url,
      sent: [],
      closes: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data) {
        s.sent.push(data);
      },
      close() {
        s.closes += 1;
        s.onclose?.();
      },
      open() {
        s.onopen?.();
      },
      push(message) {
        s.onmessage?.({
          data: JSON.stringify({
            v: ENVELOPE_VERSION,
            seq: 1,
            ts: 1700000000000,
            source: "stub",
            ...message,
          }),
        });
      },
    };
    sockets.push(s);
    return s;
  };
  factory.sockets = sockets;
  return factory;
}

/* ------------------------------------------------------------------ *
 * 1. 收得到：快照 / 全量事件 / 单播 / 计数 / 订阅
 * ------------------------------------------------------------------ */

test("快照的三项网关扩展只在这里可读（DEC-35 把它限定给本机层）", () => {
  const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  assert.equal(c.extensions(), null, "还没收帧就有扩展读数 = 伪造");
  c.applyEnvelope(
    env("session.snapshot", {
      seq: 12,
      metrics: { likeTotal: 900, watched: 4211 },
      events: [],
      config: { giftCoin: 5000, feed: { maxItems: 8 } },
      link: { state: "connected", sourceStatus: "open" },
      session: { roomId: "placeholder-room", writes: 3, refused: 1 },
    }),
  );
  const ext = c.extensions();
  assert.deepEqual(Object.keys(ext).sort(), ["config", "link", "session"]);
  assert.equal(ext.config.giftCoin, 5000);
  assert.equal(ext.session.refused, 1, "被拒来源读数取不到 = T-2.7 的诊断面没有数据源");
  assert.equal(c.metrics().watched, 4211, "ops-only 指标在本机层应可见（REQ-19 只禁上屏）");
  assert.equal(c.counters().snapshots, 1);
});

test("本机事件缓冲是全量（普通弹幕 / 进场 / SC 都在），上屏那条四类门不在这里", () => {
  const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  for (const [type, payload] of [
    ["chat.raw", { actor: actor(), text: "普通弹幕", origin: "open" }],
    ["enter.note", { actor: actor() }],
    ["event.sc", { actor: actor(), amount: 3000, text: "Super Chat 正文" }],
    ["event.follow", { actor: actor() }],
  ]) {
    c.applyEnvelope(env(type, payload));
  }
  assert.deepEqual(
    c.events().map((r) => r.type),
    ["chat.raw", "enter.note", "event.sc", "event.follow"],
  );
  assert.equal(c.counters().events, 4);
  assert.equal(c.events()[0].event.t, "chat.raw", "记录里要带已解析的事件载荷");
  assert.equal(c.events()[2].seq, 3, "序号是连接内单调的（面板按它回看）");
});

test("事件缓冲的上界是节点数、溢出丢最旧并计数（OPS_EVENT_WINDOW 写在一处）", () => {
  assert.equal(opsCollect.OPS_EVENT_WINDOW, 50);
  const c = opsCollect.createOpsCollector({ now: () => 1700000000000, window: 3 });
  for (let i = 0; i < 5; i += 1) {
    c.applyEnvelope(
      env("chat.raw", {
        actor: actor(`观众${String(i)}`),
        text: `第 ${String(i)} 条`,
        origin: "open",
      }),
    );
  }
  const list = c.events();
  assert.equal(list.length, 3);
  assert.deepEqual(
    list.map((r) => r.seq),
    [3, 4, 5],
    "丢的必须是最旧的",
  );
  assert.equal(c.counters().dropped, 2);
  // 快照带来的历史也受同一上界约束（重连对齐不该把缓冲撑爆）
  const fromSnapshot = opsCollect.createOpsCollector({ now: () => 1700000000000, window: 2 });
  fromSnapshot.applyEnvelope(
    env("session.snapshot", {
      seq: 9,
      metrics: {},
      events: [
        { t: "chat.raw", actor: actor(), text: "一", origin: "open" },
        { t: "chat.raw", actor: actor(), text: "二", origin: "open" },
        { t: "chat.raw", actor: actor(), text: "三", origin: "open" },
      ],
    }),
  );
  assert.equal(fromSnapshot.events().length, 2);
  assert.equal(fromSnapshot.counters().dropped, 1);
  // 快照之后再来实时帧：序号必须接在快照已经用过的号后面。游标不对齐快照的下一号就是复号
  // （面板按 seq 回看，两条同号记录会让"点一条跳到另一条"），所以这条断言是那段对齐的唯一锁。
  fromSnapshot.applyEnvelope(
    env("chat.raw", { actor: actor(), text: "实时的一条", origin: "open" }),
  );
  const after = fromSnapshot.events();
  assert.deepEqual(
    after.map((r) => r.seq),
    [12, 13],
    "实时帧的序号接续快照（窗口上界 2 留最新两条：快照用到了 12，实时那条该是 13）",
  );
  assert.equal(new Set(after.map((r) => r.seq)).size, 2, "序号集合出现重号");
});

test("rundown.state 是单播帧：原样进内存态，reasonCode 只在被拒那一次出现（DEC-51）", () => {
  const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  assert.equal(c.rundown(), null);
  c.applyEnvelope(
    env("rundown.state", {
      rev: 4,
      items: [
        { id: "r-1", time: "20:00", title: "开场", done: true },
        { id: "r-2", time: "21:30", title: "抽奖环节", done: false },
      ],
      savedTs: 1700000000000,
    }),
  );
  const view = c.rundown();
  assert.equal(view.rev, 4);
  assert.equal(view.items.length, 2);
  assert.equal(view.items[1].title, "抽奖环节");
  assert.equal(view.savedTs, 1700000000000);
  assert.equal("reasonCode" in view, false, "成功回执里出现了拒绝码（状态键被新增）");
  assert.equal(c.counters().rundownStates, 1);
  // 被拒那一次：载荷带 reasonCode，这里只原样留读，不新增状态
  c.applyEnvelope(
    env("rundown.state", { rev: 4, items: [], savedTs: null, reasonCode: "conflict" }),
  );
  assert.equal(c.rundown().reasonCode, "conflict");
  // 坏载荷不炸：items 不是数组时按空表处理（面板拿到就炸是这一层的失职）
  c.applyEnvelope(env("rundown.state", { rev: "x", items: "nope" }));
  assert.deepEqual(
    { rev: c.rundown().rev, items: c.rundown().items, savedTs: c.rundown().savedTs },
    { rev: 0, items: [], savedTs: null },
  );
});

test("控制帧分轨计数，session.hello / config.apply 不会伪装成事件", () => {
  const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  c.applyEnvelope(env("config.apply", { giftCoin: 5000 }));
  c.applyEnvelope(env("action.pin", { refId: "r-1", text: "翻牌" }));
  c.applyEnvelope(env("filter.append", { uid: "openid-placeholder", reason: "刷屏" }));
  c.applyEnvelope(env("link.status", { degraded: true, reasonCode: "source-down" }));
  const counters = c.counters();
  assert.equal(counters.frames, 4);
  assert.equal(counters.events, 0, "控制帧被计成了事件（面板会画出不存在的行）");
  assert.equal(counters.unhandled, 3, "config.apply / action.pin / filter.append 应归入未消费");
  assert.equal(counters.linkStatuses, 1);
  assert.equal(c.events().length, 0);
});

test("session.end 清掉事件与当日计划投影，指标不伪造归零", () => {
  const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  c.applyEnvelope(
    env("session.snapshot", {
      seq: 3,
      metrics: { likeTotal: 700 },
      events: [{ t: "chat.raw", actor: actor(), text: "弹幕", origin: "open" }],
    }),
  );
  c.applyEnvelope(
    env("rundown.state", {
      rev: 1,
      items: [{ id: "r-1", time: "20:00", title: "开场", done: false }],
      savedTs: null,
    }),
  );
  c.applyEnvelope(env("session.end", { reason: "normal" }));
  assert.equal(c.events().length, 0);
  assert.equal(c.rundown(), null);
  assert.equal(c.counters().sessionEnds, 1);
  assert.equal(
    c.metrics().likeTotal,
    700,
    "下播把指标清了：/status 侧的清空由网关负责，本机不自作主张",
  );
});

test("订阅者坏掉不拖垮收帧；退订后不再被通知", () => {
  const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  let good = 0;
  const stop = c.subscribe(() => {
    good += 1;
    throw new Error("面板炸了");
  });
  c.applyEnvelope(env("event.follow", { actor: actor() }));
  assert.equal(good, 1);
  assert.equal(c.counters().frames, 1, "监听者抛错把帧本身吞了");
  stop();
  c.applyEnvelope(env("event.follow", { actor: actor() }));
  assert.equal(good, 1, "退订之后还在收通知");
});

/* ------------------------------------------------------------------ *
 * 2. 不越界：这一棒不画面板
 * ------------------------------------------------------------------ */

test("ops/collect.ts 是纯内存态：没有 DOM 成员、没有上屏渲染模块引用", () => {
  const code = stripComments(read("ops/collect.ts"));
  for (const banned of [
    "document",
    "window.",
    "innerHTML",
    "querySelector",
    "getElementById",
    "classList",
    "fetch(",
    "setTimeout",
    "setInterval",
    "requestAnimationFrame",
  ]) {
    assert.equal(
      code.includes(banned),
      false,
      `collect.ts 出现 ${banned}（本棒不画面板、不建定时器）`,
    );
  }
  for (const banned of [
    "../hud/",
    "../frame/",
    "../feed/",
    "../link/store.ts",
    "../link/client.ts",
  ]) {
    assert.equal(code.includes(banned), false, `collect.ts 引用了上屏面模块 ${banned}`);
  }
  // 反例：谓词能抓到越界形制（否则「没有 DOM」是恒真）
  assert.equal(
    stripComments("const x = 1; // document.body.innerHTML = y").includes("innerHTML"),
    false,
    "剥注释谓词失效",
  );
  assert.equal(
    stripComments("root.innerHTML = shell;").includes("innerHTML"),
    true,
    "抓 DOM 写入的谓词失效",
  );
});

test("ops/main.ts 的接线形状：一条 view:ops 连接 + 一份内存态，无 fetch、无面板渲染", () => {
  const code = stripComments(read("ops/main.ts"));
  assert.equal(/view:\s*"ops"/.test(code), true, "本机层没按 ops 视图握手");
  assert.equal(code.includes("fetch("), false, "ops/main.ts 请求了端点（壳不该请求 /status）");
  assert.equal(code.includes("/status"), false, "ops/main.ts 出现只读端点路径（属于 T-2.7）");
  assert.equal(/createOpsCollector\(/.test(code), true);
  assert.equal(/createLinkClient\(/.test(code), true);
  assert.equal(code.includes("renderCells"), false);
  assert.equal(/setInterval|requestAnimationFrame/.test(code), false, "本机层入口有常驻循环");
  // 端点解析与上屏同一函数：不给本机层编一个默认地址
  assert.equal(
    code.includes("resolveGatewayUrl(window.location.search, window.__LH_GATEWAY__)"),
    true,
  );
});

test("按 main.ts 的形制接一条 ops 连接：握手声明视图、入站帧进内存态、不建第二条", () => {
  const collector = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  const socket = fakeSocket();
  const clock = { scheduled: [], schedule: (fn) => clock.scheduled.push(fn), clear: () => {} };
  const client = clientMod.createLinkClient({
    view: "ops",
    url: "ws://127.0.0.1:9100/ws",
    socket,
    schedule: clock.schedule,
    clear: clock.clear,
    now: () => 1700000000000,
    onFrame: (envelope) => collector.applyEnvelope(envelope),
    onPhase: (change) => collector.setPhase(change.phase),
  });
  client.start();
  assert.equal(socket.sockets.length, 1, "一条连接之外的第二条（每视图一条，DEC-21）");
  socket.sockets[0].open();
  const hello = JSON.parse(socket.sockets[0].sent[0]);
  assert.equal(hello.type, "session.hello");
  assert.equal(hello.payload.view, "ops", "ops 视图没被声明：网关的单播与预算都无依据");
  socket.sockets[0].push({ type: "rundown.state", payload: { rev: 2, items: [], savedTs: null } });
  socket.sockets[0].push({
    type: "chat.raw",
    payload: { actor: actor(), text: "本机可见的弹幕", origin: "open" },
  });
  assert.equal(collector.rundown().rev, 2, "单播的当日计划没进内存态");
  assert.deepEqual(
    collector.events().map((r) => r.type),
    ["chat.raw"],
  );
  assert.equal(collector.counters().phase, "connected");
  client.stop();
  assert.equal(collector.counters().phase, "disconnected");
  assert.equal(
    clock.scheduled.filter((fn) => fn !== undefined).length,
    0,
    "stop 之后仍有待触发的重连",
  );
});

test("顶栏两枚 chip 未被伪造：hidden 仍在，且没有任何写读数的代码（缺口按实登记）", () => {
  const opsCode = read("ops/ops.ts");
  assert.equal(
    /data-lh-ops="dirty"\s+hidden/.test(opsCode),
    true,
    "脏计数 chip 已被接上（本棒不写面板）",
  );
  assert.equal(
    /data-lh-ops="rejected"\s+hidden/.test(opsCode),
    true,
    "被拒来源 chip 已被接上（数据源在 /status）",
  );
  // 收帧侧没有提供这两枚计数：脏计数要面板编辑态，被拒来源只在网关 /status（DEC-51 不发回执帧）
  const collector = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  const shape = Object.keys(collector.counters()).sort();
  assert.equal(shape.includes("dirty"), false);
  assert.equal(shape.includes("rejected"), false);
  assert.deepEqual(shape, [
    "dropped",
    "events",
    "frames",
    "linkStatuses",
    "phase",
    "rundownStates",
    "sessionEnds",
    "snapshots",
    "unhandled",
  ]);
  // 反例：空占位词汇仍然出现在壳上（不是伪造的 0 读数）
  assert.equal(opsCode.includes('data-lh-ops-value="dirty">0<'), true, "壳上的占位读数被改动");
});

test("本机层不引用上屏画法层，且 EMPTY 词汇与上屏同源（分区线在模块层）", () => {
  const mainCode = stripComments(read("ops/main.ts"));
  const opsShell = stripComments(read("ops/ops.ts"));
  for (const rel of [mainCode, opsShell]) {
    assert.equal(rel.includes("../hud/"), false, "本机层入口引用了上屏 HUD 模块");
    assert.equal(rel.includes("renderSlotLayer"), false);
    assert.equal(rel.includes("renderOverlay"), false);
  }
  assert.equal(EMPTY_VALUE_PLACEHOLDER, "—", "空占位词汇换人了，上屏与本机不再同源");
});

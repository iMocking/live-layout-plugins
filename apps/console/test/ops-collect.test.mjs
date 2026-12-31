/**
 * T-1.7 · 本机层（ops）的收帧侧判据 —— 「只到能收帧」这条边界的两侧都锁
 *
 * 工单原话：ops 侧「用同一个客户端以 `hello({view:"ops"})` 建连，把入站帧（含 `rundown.state`
 * 单播）交给一份内存态供下一棒画面板；**本棒不画任何面板**」。
 * 于是判据有两个方向：
 *  1. **收得到**（正向）：快照三项扩展、全量事件、当日计划单播、计数与订阅都齐备 —— 下一棒
 *     不需要再改链路层；
 *  2. **不越界**（反向）：本层不写 DOM、不引用上屏渲染模块、不请求 /status、无常驻定时器；
 *     顶栏两枚 chip 都不由这里写（脏计数是 T-2.2 面板的草稿差异，被拒来源仍留空待 T-2.7）。
 *     —— 「本棒不画面板」这条边界在 T-2.2 / T-2.3 已翻正：面板的存在由 ops-rundown.test.mjs
 *     与 ops-feed.test.mjs 正面锁，本文件只保证**收帧侧**没有被画面板的需求拖着摸 DOM。
 *
 * 分区判据（`lh-ops` 标记只在本机层出现、上屏入口 0 命中）由 ops-entry.test.mjs 负责，
 * 本文件只补收帧侧的新文件；DOM 判据同样跑在模块层 / 源码层（AC-A-16 已登记的欠账）。
 * 夹具一律假名 / 假标识符（REQ-1 / REQ-21）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ENVELOPE_VERSION, EMPTY_VALUE_PLACEHOLDER } from "@soforge/live-layout-shared";

const SRC = new URL("../src/", import.meta.url);
const STAGE_SRC = new URL("../../../packages/stage/src/", import.meta.url);
const opsCollect = await import(new URL("legacy/ops/collect.ts", SRC).href);
const clientMod = await import(new URL("link/client.ts", STAGE_SRC).href);

// 旧判据：ops 源在 apps/live/src/ops → 新判据：P3 迁到 apps/console/src/legacy/ops（下面 read 的 rel 已带 legacy/ops 前缀）
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, SRC)), "utf8");
/**
 * 配置表的源文本。`opsBuffer` 的字段声明在 `@soforge/live-layout-shared/server` 入口里（浏览器入口取不到，
 * 硬 import 会把配置校验器带进产物、撞产物纯净性），所以这里按源文本对表——与 feed.test.mjs 锁
 * FEED_WINDOW↔maxItems 同一手法。
 */
const CONFIG_SRC = readFileSync(
  fileURLToPath(new URL("../../../packages/shared/src/config.ts", SRC)),
  "utf8",
);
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

test("事件缓冲的上界是节点数、溢出丢最旧并计数（OPS_EVENT_WINDOW 只是兜底位）", () => {
  assert.equal(opsCollect.OPS_EVENT_WINDOW, 200);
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

/* ------------------------------------------------------------------ *
 * 1b. 事件窗口的口径：从快照 config.feed.opsBuffer 取，带显式夹钳（T-2.3）
 * ------------------------------------------------------------------ */

const snapWithBuffer = (opsBuffer, eventCount = 0) =>
  env("session.snapshot", {
    seq: 0,
    metrics: {},
    events: Array.from({ length: eventCount }, (_unused, i) => ({
      t: "chat.raw",
      actor: actor(`观众${String(i)}`),
      text: `历史第 ${String(i)} 条`,
      origin: "open",
    })),
    ...(opsBuffer === undefined ? {} : { config: { feed: { maxItems: 8, opsBuffer } } }),
  });

test("ops 窗口取自快照的 feed.opsBuffer，读数含来源与夹钳痕迹", () => {
  const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  assert.deepEqual(
    c.windowState(),
    { limit: opsCollect.OPS_EVENT_WINDOW, source: "default", configured: null, clamped: false },
    "没收到配置时的兜底读数不对",
  );
  c.applyEnvelope(snapWithBuffer(40));
  assert.deepEqual(c.windowState(), {
    limit: 40,
    source: "config",
    configured: 40,
    clamped: false,
  });
  // 生效值真作用到装载：opsBuffer=25 的快照带 30 条历史 → 只留最新 25 条并计丢弃
  const shrunk = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  shrunk.applyEnvelope(snapWithBuffer(25, 30));
  assert.equal(shrunk.events().length, 25);
  assert.equal(shrunk.counters().dropped, 5);
  assert.equal(shrunk.windowState().limit, 25);
  // 下一条实时帧按新上界滚动（窗口不是只读出来的装饰值）
  for (let i = 0; i < 5; i += 1) {
    shrunk.applyEnvelope(env("chat.raw", { actor: actor(`新观众${String(i)}`), origin: "open" }));
  }
  assert.equal(shrunk.events().length, 25);
  assert.equal(shrunk.counters().dropped, 10);
  // 后面的快照没带 config：维持已采纳的口径，不回落到兜底值（否则口径会随帧型抖动）
  shrunk.applyEnvelope(env("session.snapshot", { seq: 9, metrics: {}, events: [] }));
  assert.deepEqual(shrunk.windowState(), {
    limit: 25,
    source: "config",
    configured: 25,
    clamped: false,
  });
});

test("配置值不原样生效一律留痕（越界被夹、非整数被取整），形状坏了维持现值", () => {
  for (const [raw, expected] of [
    [60000, opsCollect.OPS_WINDOW_MAX],
    [1, opsCollect.OPS_WINDOW_MIN],
    [0, opsCollect.OPS_WINDOW_MIN],
    [-50, opsCollect.OPS_WINDOW_MIN],
    [250.7, 250],
  ]) {
    const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
    c.applyEnvelope(snapWithBuffer(raw));
    const state = c.windowState();
    assert.equal(state.limit, expected, `${raw} 应夹到 ${expected}`);
    assert.equal(state.source, "config");
    // configured 是**配置原样**读数：取整只能落在生效值一侧，否则面板那格会把夹后的数冒充成配置值
    assert.equal(state.configured, raw, `${raw} 的 configured 不是原样读数，面板点不出配错`);
    assert.equal(
      state.clamped,
      expected !== raw,
      `${raw} 的 clamped 口径变了（生效值 ≠ 配置值即为真）`,
    );
  }
  // D5 · 非整数：既不静默取整、也不冒充配置值（250.7 → 生效 250 且 clamped=true，面板要念出 250.7）
  const frac = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  frac.applyEnvelope(snapWithBuffer(250.7));
  assert.deepEqual(frac.windowState(), {
    limit: 250,
    source: "config",
    configured: 250.7,
    clamped: true,
  });
  // 对照臂：区间内的整数不该被标成不一致（否则上面那条 clamped=true 只是恒真的副产物）
  const plain = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  plain.applyEnvelope(snapWithBuffer(250));
  assert.equal(plain.windowState().clamped, false, "区间内整数被标成未原样生效：告警行会说谎");
  // 坏形状：没有 feed、opsBuffer 非数值、NaN —— 都不该改口径，也不该炸
  for (const payload of [
    { seq: 0, metrics: {}, events: [], config: {} },
    { seq: 0, metrics: {}, events: [], config: { feed: { opsBuffer: "80" } } },
    { seq: 0, metrics: {}, events: [], config: { feed: { opsBuffer: Number.NaN } } },
    { seq: 0, metrics: {}, events: [], config: "nope" },
  ]) {
    const c = opsCollect.createOpsCollector({ now: () => 1700000000000 });
    c.applyEnvelope(env("session.snapshot", payload));
    assert.deepEqual(c.windowState(), {
      limit: opsCollect.OPS_EVENT_WINDOW,
      source: "default",
      configured: null,
      clamped: false,
    });
  }
  // 显式 window 是调用方口径，钉死不被配置改写（测试夹具与宿主的旋钮不是远端可调项）
  const pinned = opsCollect.createOpsCollector({ now: () => 1700000000000, window: 3 });
  pinned.applyEnvelope(snapWithBuffer(40));
  assert.deepEqual(pinned.windowState(), {
    limit: 3,
    source: "option",
    configured: null,
    clamped: false,
  });
});

test("OPS_EVENT_WINDOW / OPS_WINDOW_MIN / OPS_WINDOW_MAX 与配置表 opsBuffer 声明同源", () => {
  const block = /opsBuffer:\s*Object\.freeze\(\{[\s\S]*?\n\s*\}\)/.exec(CONFIG_SRC);
  assert.ok(block, "config.ts 里找不到 opsBuffer 的字段声明——口径已改，这条锁失效了");
  const pick = (key) => Number(new RegExp(`${key}:\\s*(\\d+)`).exec(block[0])?.[1]);
  for (const key of ["min", "max", "example"]) {
    assert.ok(Number.isFinite(pick(key)), `opsBuffer 的 ${key} 读不出来：${block[0].slice(0, 90)}`);
  }
  assert.equal(
    pick("example"),
    opsCollect.OPS_EVENT_WINDOW,
    "兜底窗口与配置表的示例值分叉：本机层与网关侧不再是同一个口径",
  );
  assert.equal(pick("min"), opsCollect.OPS_WINDOW_MIN, "夹钳下限与配置表分叉");
  assert.equal(pick("max"), opsCollect.OPS_WINDOW_MAX, "夹钳上限与配置表分叉");
  // 反例：锁对漂移敏感（把示例值改一个数，谓词必须读出新的数；恒等改写不算反证）
  const drifted = block[0].replace(/example:\s*200/, "example: 201");
  assert.notEqual(drifted, block[0], "反例臂是恒等改写（锁对漂移不敏感）");
  assert.equal(Number(new RegExp("example:\\s*(\\d+)").exec(drifted)[1]), 201);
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
  const code = stripComments(read("legacy/ops/collect.ts"));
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

test("ops/main.ts 的接线形状：一条 view:ops 连接 + 一份内存态 + 面板只经句柄挂载，无 fetch、无常驻循环", () => {
  const code = stripComments(read("legacy/ops/main.ts"));
  assert.equal(/view:\s*"ops"/.test(code), true, "本机层没按 ops 视图握手");
  assert.equal(code.includes("fetch("), false, "ops/main.ts 请求了端点（壳不该请求 /status）");
  assert.equal(code.includes("/status"), false, "ops/main.ts 出现只读端点路径（属于 T-2.7）");
  assert.equal(/createOpsCollector\(/.test(code), true);
  assert.equal(/createLinkClient\(/.test(code), true);
  assert.equal(code.includes("renderCells"), false);
  // 面板是挂载进来的，不是入口自己画的：入口里不出现行级 markup 与容器查询
  assert.equal(
    code.includes("mountOpsPanels"),
    true,
    "入口没挂载面板（三块面板失去了唯一的装配点）",
  );
  assert.equal(code.includes("querySelector"), false, "入口自己摸 DOM 节点：绘制职责漏到了装配层");
  assert.equal(/<div class="lh-ops-(dm|rd)"/.test(code), false, "入口里出现了行级标记");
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

test("顶栏两枚 chip 的现况：脏计数由面板写、被拒来源仍留空，收帧侧一律不伪造读数", () => {
  const opsCode = read("legacy/ops/ops.ts");
  // 壳里两枚都仍是 hidden：脏计数只在真有未提交差异时由面板揭开（无改动就不该显示「待提交 0 项」），
  // 被拒来源则整块未接。两者的「壳不改」都由下面 ops-rundown.test.mjs 的挂载后读数正面锁住。
  assert.equal(
    /data-lh-ops="dirty"\s+hidden/.test(opsCode),
    true,
    "脏计数 chip 的初始 hidden 被改动（无脏改动时它会一直亮着）",
  );
  assert.equal(
    /data-lh-ops="rejected"\s+hidden/.test(opsCode),
    true,
    "被拒来源 chip 已被接上（数据源在 /status，属 T-2.7）",
  );
  // 收帧侧没有提供这两枚计数：脏计数活在面板的编辑态，被拒来源只在网关 /status（DEC-51 不发回执帧）
  const collector = opsCollect.createOpsCollector({ now: () => 1700000000000 });
  const shape = Object.keys(collector.counters()).sort();
  assert.equal(shape.includes("dirty"), false, "内存态伪造了一个脏计数：它只能来自面板的草稿差异");
  assert.equal(shape.includes("rejected"), false);
  assert.deepEqual(shape, [
    "configStates",
    "dropped",
    "events",
    "frames",
    "linkStatuses",
    "phase",
    "rundownStates",
    "secretsStates",
    "sessionEnds",
    "snapshots",
    "storageStates",
    "unhandled",
  ]);
  // 写 chip 的位置只许有一处，且在面板层：入口与收帧侧都不许自己摸顶栏
  assert.equal(
    stripComments(read("legacy/ops/main.ts")).includes("dirtyChip"),
    false,
    "入口直接写了顶栏 chip",
  );
  assert.equal(
    stripComments(read("legacy/ops/collect.ts")).includes("dirty"),
    false,
    "收帧侧出现了脏计数",
  );
  assert.equal(
    /syncDirtyChip\(\s*opts\.root/.test(stripComments(read("legacy/ops/panels.ts"))),
    true,
    "脏计数的写点调用丢了（只剩 import 不算接上）",
  );
  // 反例：空占位词汇仍然出现在壳上（不是伪造的 0 读数）
  assert.equal(opsCode.includes('data-lh-ops-value="dirty">0<'), true, "壳上的占位读数被改动");
});

test("本机层不引用上屏画法层，且 EMPTY 词汇与上屏同源（分区线在模块层）", () => {
  const mainCode = stripComments(read("legacy/ops/main.ts"));
  const opsShell = stripComments(read("legacy/ops/ops.ts"));
  for (const rel of [mainCode, opsShell]) {
    assert.equal(rel.includes("../hud/"), false, "本机层入口引用了上屏 HUD 模块");
    assert.equal(rel.includes("renderSlotLayer"), false);
    assert.equal(rel.includes("renderOverlay"), false);
  }
  assert.equal(EMPTY_VALUE_PLACEHOLDER, "—", "空占位词汇换人了，上屏与本机不再同源");
});

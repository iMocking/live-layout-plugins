/**
 * T-2.3 · 普通弹幕本机滚动面板的判据（容量 / 暂停 / 筛选 / 复制 / 分区面）
 *
 * 工单给这一棒的三条验收都由本文件机检：
 *  - **容量只有一份**：面板上界逐字取自 `collect.ts` 的 `windowState().limit`。这里两侧同锁：
 *    运行侧灌 1.5 倍容量的夹具（显式 `window` 与快照 `config.feed.opsBuffer` 两条路各一次），
 *    源码侧锁「面板层没有任何非零数字字面量」——把 200 / 5000 抄进面板的那次改动会在这里响。
 *  - **暂停期间条数不再增长，且此期间 overlay 条数不变**：负向断言必须有对照臂，所以本文件
 *    直接 import 上屏内存态 `link/store.ts` 的 `createStore()`，同一批帧双投：普通弹幕两型在
 *    上屏侧一条都不进事件流（`NON_OVERLAY_EVENT_TYPES`），再投一枚 `event.follow` 证明
 *    「条数不变」不是探针坏了。
 *  - `clamped=true`（生效值 ≠ 配置值：越界被夹或非整数被取整）时点名「按 N 生效，配置写的是 M」：
 *    两者一致时那一行必须不出现。
 *
 * 假根与选择器形制与 apps/console/test/ops-rundown.test.mjs 同一套（从真实壳文本解析，
 * 不支持的选择器直接抛）；两份文件各自自带假根，本仓测试无共享夹具的先例。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../", import.meta.url));
const SRC = join(APP, "src");
const REPO_ROOT = join(APP, "..", "..");
const DIST = join(REPO_ROOT, "dist", "live");
const norm = (p) => p.split(sep).join("/");

const LIVE_SRC = join(REPO_ROOT, "apps", "live", "src");
const STAGE_SRC = join(REPO_ROOT, "packages", "stage", "src");
const srcUrl = (rel) => new URL(`../src/${rel}`, import.meta.url).href;
const stageUrl = (rel) => new URL(`../../../packages/stage/src/${rel}`, import.meta.url).href;
const readSrc = (rel) => {
  const live = join(SRC, rel);
  return readFileSync(existsSync(live) ? live : join(STAGE_SRC, rel), "utf8");
};
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const panelsMod = await import(srcUrl("legacy/ops/panels.ts"));
const collectMod = await import(srcUrl("legacy/ops/collect.ts"));
const feedlistMod = await import(srcUrl("legacy/ops/feedlist.ts"));
const domMod = await import(srcUrl("legacy/ops/dom.ts"));
const opsShellMod = await import(srcUrl("legacy/ops/ops.ts"));
const storeMod = await import(stageUrl("link/store.ts"));
const composeMod = await import(stageUrl("compose.ts"));

const { PANEL_ANCHORS, mountOpsPanels } = panelsMod;
const { OPS_ANCHORS } = domMod;
const { createFeedListModel, renderFeedRead, renderFeedRow, renderFeedRows, renderFeedShell } =
  feedlistMod;
const { OPS_EVENT_WINDOW, OPS_WINDOW_MAX, OPS_WINDOW_MIN, createOpsCollector } = collectMod;

/* ------------------------------------------------------------------ *
 * 假根（形制口径同 ops-rundown.test.mjs）
 * ------------------------------------------------------------------ */

const VOID_TAGS = new Set(["input", "br", "img", "meta", "hr", "source"]);
const TAG_RE = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|[^>"])*)>/g;
const ATTR_RE = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|([^\s">]+)))?/g;
const SEL_RE = /^\[([\w:-]+)(?:="([^"]*)")?\]$/;

const dashToCamel = (name) => name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

function findIn(list, sel) {
  const m = SEL_RE.exec(sel);
  if (!m) throw new Error(`假根不支持的选择器：${sel}`);
  for (const node of list) {
    const attrs = node.attrs;
    const hit = m[1] === "class" ? node.classes.has(m[2]) : attrs[m[1]] === (m[2] ?? attrs[m[1]]);
    if (hit) return node;
    const deeper = findIn(node.kids, sel);
    if (deeper) return deeper;
  }
  return null;
}

function parseTags(html) {
  const root = { kids: [] };
  const stack = [root];
  for (const m of html.matchAll(TAG_RE)) {
    if (m[1] === "/") {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(ATTR_RE)) {
      if (!a[1]) continue;
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? "";
    }
    const node = makeNode({ tag: m[2].toLowerCase(), attrs });
    stack[stack.length - 1].kids.push(node);
    if (!VOID_TAGS.has(m[2].toLowerCase()) && !/\/\s*$/.test(m[3])) stack.push(node);
  }
  return root.kids;
}

function makeNode(parsed) {
  const dataset = {};
  for (const [key, value] of Object.entries(parsed.attrs)) {
    if (key.startsWith("data-")) dataset[dashToCamel(key.slice(5))] = value;
  }
  const node = {
    tag: parsed.tag,
    attrs: parsed.attrs,
    dataset,
    textContent: null,
    hidden: "hidden" in parsed.attrs,
    value: parsed.attrs.value ?? "",
    checked: "checked" in parsed.attrs,
    scrollTop: 900,
    clientHeight: 300,
    scrollHeight: 900,
    classes: new Set((parsed.attrs.class ?? "").split(" ").filter(Boolean)),
    listeners: new Map(),
    kids: [],
    _html: "",
    scrollWrites: 0,
  };
  node.classList = {
    add: (name) => node.classes.add(name),
    remove: (name) => node.classes.delete(name),
  };
  Object.defineProperty(node, "innerHTML", {
    get: () => node._html,
    set: (html) => {
      node._html = html;
      node.kids = parseTags(html);
    },
    configurable: true,
  });
  // scrollTop 记写次数：滚动跟随是面板唯一写几何的地方，「不该写」与「写了」要分得开
  let top = 900;
  Object.defineProperty(node, "scrollTop", {
    get: () => top,
    set: (v) => {
      top = v;
      node.scrollWrites += 1;
    },
  });
  node.querySelector = (sel) => findIn(node.kids, sel);
  node.addEventListener = (type, fn) => node.listeners.set(type, fn);
  // P3：panels.dispose() 要摘监听（可重入）；假件补同形成员
  node.removeEventListener = (type) => node.listeners.delete(type);
  node.fire = (type, target) => {
    const fn = node.listeners.get(type);
    if (!fn) throw new Error(`容器上没有 ${type} 监听器（委托没接上）`);
    fn({ target: target ?? node });
  };
  return node;
}

function makeRoot() {
  const tree = parseTags(opsShellMod.opsShell());
  return { tree, querySelector: (sel) => findIn(tree, sel) };
}

function targetNode(attrs) {
  return makeNode({ tag: "button", attrs });
}

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const NOW_TS = 1700000000000;
const VIEWER_ENTRIES = ["index.html", "probe.html"];

function env(type, payload, seq = 1) {
  return { v: 1, seq, ts: NOW_TS, source: "stub", type, payload };
}

const chat = (text, origin = "open", nickname = "观众甲", seq = 1) =>
  env("chat.raw", { actor: { nickname, uid: "u-1" }, text, origin }, seq);

/** 灌入若干条普通弹幕（序号自增，正文可预测） */
function flood(collector, n, start = 1, origin = "open") {
  for (let i = 0; i < n; i += 1) {
    collector.applyEnvelope(chat(`第${String(start + i)}条`, origin, "观众甲", start + i));
  }
}

/** 挂载一对面板（feed 与 rundown 同批挂，工单判据要的是「同一页面里」的行为） */
function mountFeed(opts = {}) {
  const collector = opts.collector ?? createOpsCollector({ now: () => NOW_TS });
  const root = makeRoot();
  const panels = mountOpsPanels({
    root,
    collector,
    send: opts.send ?? (() => true),
    phase: opts.phase ?? (() => "connected"),
    now: () => NOW_TS,
    clipboard: opts.clipboard,
  });
  const mount = root.querySelector(OPS_ANCHORS.mountFor("feed"));
  return {
    root,
    collector,
    panels,
    mount,
    box: mount.querySelector(PANEL_ANCHORS.feedBox),
    read: () => mount.querySelector(PANEL_ANCHORS.feedRead).innerHTML,
    count: () => mount.querySelector(PANEL_ANCHORS.feedCount).textContent,
    droppedText: () => mount.querySelector(PANEL_ANCHORS.feedDropped).textContent,
    feed: panels.feedModel(),
  };
}

/* ------------------------------------------------------------------ *
 * 1. 容量只有一份
 * ------------------------------------------------------------------ */

test("面板层没有第二个容量数：feedlist.ts 无非零数字字面量，panels.ts 不自己读窗口", () => {
  const list = stripComments(readSrc("legacy/ops/feedlist.ts"));
  assert.deepEqual(
    list.match(/[1-9]\d*/g) ?? [],
    [],
    `弹幕面板里出现非零数字字面量：${JSON.stringify(list.match(/[1-9]\d*/g))}（容量只许来自 windowState()）`,
  );
  assert.equal(list.includes("windowState()"), true, "面板没在读 windowState()：上界从哪来的？");
  const wiring = stripComments(readSrc("legacy/ops/panels.ts"));
  assert.equal(
    wiring.includes("windowState("),
    false,
    "panels.ts 又读了一次窗口读数：容量出现第二个消费点，会与内存态分叉",
  );
  const SECOND_LIMIT_RE = /[1-9]\d{2,}/g;
  assert.deepEqual(
    wiring.match(SECOND_LIMIT_RE) ?? [],
    [],
    `接线层出现百位以上的数字字面量：${JSON.stringify(wiring.match(SECOND_LIMIT_RE))}`,
  );
  // 反证：谓词跑在真文本上（把 200 抄进任一文件必须响）
  assert.deepEqual((list + "\nconst hardcoded = 200;").match(/[1-9]\d*/g) ?? [], ["200"]);
  assert.deepEqual((wiring + "\nconst limit = () => 200;").match(SECOND_LIMIT_RE) ?? [], ["200"]);
});

test("上界逐字取自内存态：显式 window 夹具下面板读数与 collector 同源", () => {
  const collector = createOpsCollector({ now: () => NOW_TS, window: 7 });
  const h = mountFeed({ collector });
  assert.equal(h.feed.limit(), collector.windowState().limit);
  assert.equal(h.feed.limit(), 7);
  assert.equal(
    h.feed.window().source,
    "option",
    "显式口径的来源读数没外显（面板会误说是配置给的）",
  );
  flood(collector, 3);
  assert.equal(h.feed.limit(), 7, "条数变化改了上界（面板自己算了一份）");
  assert.equal(h.count(), "3 / 7", "滚动区计数格的读数形制不对");
});

test("灌 1.5 倍容量（显式口径）：条数不超上限、保留最新、丢弃数点名", () => {
  const limit = OPS_WINDOW_MIN;
  const collector = createOpsCollector({ now: () => NOW_TS, window: limit });
  const h = mountFeed({ collector });
  flood(collector, Math.round(limit * 1.5));
  assert.equal(h.feed.rows().length, limit, "溢出后仍多画条目（面板自己又攒了一份缓冲）");
  assert.equal(h.feed.buffered(), limit);
  assert.deepEqual(
    h.feed.rows().map((r) => r.seq),
    Array.from({ length: limit }, (_, i) => i + Math.round(limit * 1.5) - limit + 1),
    "保留的不是最新那一批",
  );
  assert.equal(h.feed.dropped(), Math.round(limit * 1.5) - limit);
  assert.equal(h.count(), `${String(limit)} / ${String(limit)}`);
  assert.equal(h.droppedText(), `丢弃最旧 ${String(Math.round(limit * 1.5) - limit)}`);
  assert.match(h.read(), new RegExp(`<b>${String(limit)}</b> / ${String(limit)} 条`));
});

test("灌 1.5 倍容量（快照 config.feed.opsBuffer 这条路）：上界跟着配置走，丢弃照计", () => {
  const configured = 30;
  const collector = createOpsCollector({ now: () => NOW_TS });
  const h = mountFeed({ collector });
  assert.equal(h.feed.limit(), OPS_EVENT_WINDOW, "未收快照时不该用兜底默认");
  collector.applyEnvelope(
    env("session.snapshot", {
      seq: 0,
      metrics: {},
      events: [],
      config: { feed: { opsBuffer: configured } },
    }),
  );
  assert.equal(h.feed.limit(), configured);
  assert.equal(h.feed.window().source, "config");
  assert.equal(h.feed.window().clamped, false, "区间内的配置值被标成越界");
  flood(collector, Math.round(configured * 1.5));
  assert.equal(h.feed.rows().length, configured);
  assert.equal(
    h.feed.rows().at(-1).text,
    `第${String(Math.round(configured * 1.5))}条`,
    "最新的没在底部",
  );
  assert.equal(h.feed.dropped(), Math.round(configured * 1.5) - configured);
  assert.match(h.read(), /快照配置 feed\.opsBuffer = 30/);
});

test("配置值不原样生效要点名：clamped 时外显「按 N 生效（配置写的是 M）」，一致时那一行不出现", () => {
  const low = createOpsCollector({ now: () => NOW_TS });
  const hLow = mountFeed({ collector: low });
  low.applyEnvelope(env("session.snapshot", { seq: 0, config: { feed: { opsBuffer: 5 } } }));
  assert.equal(low.windowState().limit, OPS_WINDOW_MIN, "越界值没被夹回下限");
  assert.equal(
    hLow.feed.clampNotice(),
    `配置值未原样生效，按 ${String(OPS_WINDOW_MIN)} 生效（配置写的是 5）`,
  );
  assert.match(hLow.read(), /配置值未原样生效，按 20 生效（配置写的是 5）/);

  const high = createOpsCollector({ now: () => NOW_TS });
  const hHigh = mountFeed({ collector: high });
  high.applyEnvelope(env("session.snapshot", { seq: 0, config: { feed: { opsBuffer: 99999 } } }));
  assert.equal(high.windowState().limit, OPS_WINDOW_MAX, "越上界没夹：面板会按那个夸张值去画");
  assert.match(hHigh.read(), /按 5000 生效（配置写的是 99999）/);

  // D5 · 非整数也要点名，且念的是配置真写过的数（不是被 floor 后的 120）
  const frac = createOpsCollector({ now: () => NOW_TS });
  const hFrac = mountFeed({ collector: frac });
  frac.applyEnvelope(env("session.snapshot", { seq: 0, config: { feed: { opsBuffer: 120.5 } } }));
  assert.equal(frac.windowState().limit, 120, "非整数没按节点数取整");
  assert.match(hFrac.read(), /按 120 生效（配置写的是 120\.5）/);
  assert.equal(
    hFrac.read().includes("快照配置 feed.opsBuffer = 120.5"),
    true,
    "容量来源那格冒充了配置值：它该念原样读数",
  );

  const ok = createOpsCollector({ now: () => NOW_TS });
  const hOk = mountFeed({ collector: ok });
  ok.applyEnvelope(env("session.snapshot", { seq: 0, config: { feed: { opsBuffer: 120 } } }));
  assert.equal(hOk.feed.clampNotice(), "");
  assert.equal(
    hOk.read().includes("配置值未原样生效"),
    false,
    "生效值与配置一致也念告警行（读数会说谎）",
  );
  assert.equal(hOk.read().includes("配置告警"), false);
});

/* ------------------------------------------------------------------ *
 * 2. 暂停
 * ------------------------------------------------------------------ */

test("暂停冻结条数与视图：缓冲照滚、丢弃照涨、错过的条数点名；继续后回到当前缓冲", () => {
  const collector = createOpsCollector({ now: () => NOW_TS, window: 5 });
  const h = mountFeed({ collector });
  flood(collector, 3);
  assert.equal(h.feed.buffered(), 3);
  h.mount.fire("click", targetNode({ "data-lh-ops-act": "pause" }));
  assert.equal(h.feed.paused(), true);
  const pausedRead = h.mount.querySelector(PANEL_ANCHORS.feedRead).innerHTML;
  assert.match(pausedRead, /已暂停：滚动区冻结/);
  assert.match(pausedRead, /新条目仍进缓冲/, "暂停读数没说清缓冲仍在接收");
  assert.equal(pausedRead.includes("不再接收"), false, "暂停语义写反：缓冲仍收新条目");
  assert.equal(
    h.mount.querySelector(PANEL_ANCHORS.feedPause).textContent,
    "继续",
    "暂停后按钮仍写「暂停」：REQ-16 的「暂停 / 继续」两态在按钮上分不出来",
  );
  const frozen = h.box.innerHTML;
  flood(collector, 4, 4);
  assert.equal(h.feed.rows().length, 3, "暂停期间还在接收新条目");
  assert.equal(h.feed.buffered(), 3, "暂停期间条数增长了");
  assert.equal(h.feed.dropped(), 2, "暂停不该停掉内存态的溢出计数");
  assert.equal(h.feed.missed(), 4, "错过条数没点名（暂停后到了四条，用户该看得见）");
  assert.match(h.read(), /此后又进 4 条/, "暂停读数没跟着缓冲增量刷新");
  assert.equal(h.box.innerHTML, frozen, "暂停期间滚动区被重画了");
  assert.equal(h.droppedText(), "丢弃最旧 2", "顶格的丢弃读数没跟着内存态走");

  h.mount.fire("click", targetNode({ "data-lh-ops-act": "pause" }));
  assert.equal(h.feed.paused(), false);
  assert.equal(
    h.mount.querySelector(PANEL_ANCHORS.feedPause).textContent,
    "暂停",
    "继续后按钮文案没翻回来",
  );
  assert.equal(h.feed.rows().length, 5, "继续后没回到当前缓冲");
  assert.equal(h.feed.missed(), 0);
  assert.equal(h.feed.rows().at(-1).text, "第7条");
});

test("暂停只冻本机滚动区，不冻上屏事件流（chat.raw 是第五枚上屏类）", () => {
  const collector = createOpsCollector({ now: () => NOW_TS, window: 20 });
  const h = mountFeed({ collector });
  const store = storeMod.createStore({ giftCoin: 100, now: () => NOW_TS });
  const dual = (envelope) => {
    store.applyEnvelope(envelope);
    collector.applyEnvelope(envelope);
  };
  flood(collector, 2); // 先让本机滚动区有内容，暂停才是「冻住」而不是「本来就空」
  h.mount.fire("click", targetNode({ "data-lh-ops-act": "pause" }));
  const before = {
    feed: store.feed().length,
    applied: store.counters().feedApplied,
    ops: h.feed.rows().length,
  };
  assert.equal(before.feed, 0);
  for (let i = 0; i < 5; i += 1) dual(chat(`暂停期第${String(i + 1)}条`, "open", "观众甲", i + 1));
  // DEC-96 §7 Q3 裁甲：`chat.raw` 自本批起是第五枚上屏类，旧文断的「条数不变」方向是反的
  // （规格 §10.4 点名这条要整条重写而不是加注）。现在钉的是增量与型别两轴，不是「不变」。
  assert.equal(store.feed().length, before.feed + 5, "五条 chat.raw 没进上屏事件流（甲 未生效）");
  assert.equal(store.counters().feedApplied, before.applied + 5, "上屏 feedApplied 没跟着弹幕走");
  dual(env("chat.cmd", { actor: { nickname: "观众乙", uid: "u-2" }, text: "命令弹幕" }, 6));
  assert.equal(store.feed().length, before.feed + 5, "非上屏类 chat.cmd 混进了上屏事件流");
  assert.equal(store.counters().feedApplied, before.applied + 5, "chat.cmd 涨了上屏 feedApplied");
  assert.equal(h.feed.rows().length, before.ops, "暂停没冻住本机滚动区");
  assert.equal(h.feed.missed(), 6, "六个事件都没记成错过（暂停与内存态脱了节）");
  // 对照臂：上屏面收得到另一枚可上屏事件型，否则上面的增量数不出「弹幕专属」那一档
  dual(env("event.follow", { actor: { nickname: "新观众", uid: "u-3" } }, 7));
  assert.equal(store.feed().length, before.feed + 6, "对照臂没画上条目：本条用例的增量无意义");
  assert.equal(h.feed.rows().length, before.ops, "可上屏事件混进了本机普通弹幕缓冲");
  // 源码面：本机层不调用上屏内存态
  const code = stripComments(readSrc("legacy/ops/feedlist.ts") + readSrc("legacy/ops/panels.ts"));
  assert.equal(code.includes("createStore"), false, "面板层直接构造了上屏内存态");
  assert.equal(/link\/store/.test(code), false, "面板层引用了上屏 store 模块");
});

/* ------------------------------------------------------------------ *
 * 3. 来源筛选
 * ------------------------------------------------------------------ */

test("来源筛选：chat.cmd 只在「全部」下出现，筛空时说的是筛选而不是「没有数据」", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const h = mountFeed({ collector });
  collector.applyEnvelope(chat("官方通道的一条", "open", "观众甲", 1));
  collector.applyEnvelope(chat("增强通道的一条", "unofficial", "观众乙", 2));
  collector.applyEnvelope(
    env("chat.cmd", { actor: { nickname: "房管", uid: "u-3" }, text: "命令" }, 3),
  );
  assert.equal(h.feed.rows().length, 3);
  const cmdKey = h.feed.rows().find((r) => r.kind === "chat.cmd").key;
  assert.equal(h.feed.rows().find((r) => r.key === cmdKey).origin, "", "chat.cmd 被编了个来源值");
  assert.equal(h.feed.setSource("open"), "open");
  assert.equal(h.feed.rows().length, 1, "open 档画出了不止 open 的行（cmd 的空来源混进了档位）");
  assert.equal(
    h.feed.rows().some((r) => r.key === cmdKey),
    false,
    "cmd 行出现在 open 档下",
  );
  assert.equal(h.feed.setSource("unofficial"), "unofficial");
  assert.deepEqual(
    h.feed.rows().map((r) => r.text),
    ["增强通道的一条"],
  );
  assert.equal(h.feed.setSource("bogus"), "all", "非法筛选值没退回「全部」");

  // 筛空：话术要指筛选，不能说缓冲是空的。走真实的 change 事件——直接调模型不会重画
  const only = createOpsCollector({ now: () => NOW_TS });
  const hOnly = mountFeed({ collector: only });
  only.applyEnvelope(
    env("chat.cmd", { actor: { nickname: "房管", uid: "u-9" }, text: "只有命令" }, 1),
  );
  hOnly.mount.fire("change", targetNode({ "data-lh-ops-field": "source", value: "open" }));
  assert.equal(hOnly.feed.source(), "open", "下拉的 change 没翻成模型动作");
  assert.match(hOnly.box.innerHTML, /当前帧标注筛选（open）下没有条目/);
  assert.equal(hOnly.box.innerHTML.includes("暂无普通弹幕"), false, "筛空被说成了缓冲为空");
  assert.match(hOnly.box.innerHTML, /缓冲里仍有条目/);
  hOnly.mount.fire("change", targetNode({ "data-lh-ops-field": "source", value: "all" }));
  assert.match(hOnly.box.innerHTML, /只有命令/);

  // 空缓冲（另一次 session.end 之后）才是「暂无」
  const empty = createOpsCollector({ now: () => NOW_TS });
  const hEmpty = mountFeed({ collector: empty });
  empty.applyEnvelope(chat("先有一条", "open", "观众甲", 1));
  empty.applyEnvelope(env("session.end", {}), 2);
  assert.match(hEmpty.box.innerHTML, /暂无普通弹幕/);
  assert.match(hEmpty.read(), /<b>0<\/b> /);
});

/* ------------------------------------------------------------------ *
 * 4. 复制单条
 * ------------------------------------------------------------------ */

test("复制只给正文；行不在视图 / 未注入通道 / 写入被拒 三种失败各说各话", async () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const notes = [];
  const h = mountFeed({
    collector,
    clipboard: (text) => {
      notes.push(text);
      return `已复制正文（${String(Array.from(text).length)} 字）`;
    },
  });
  collector.applyEnvelope(chat("抽奖口令 1234", "open", "观众甲", 1));
  const row = h.feed.rows()[0];
  assert.equal(h.feed.copyText(row.key), "抽奖口令 1234", "复制带了昵称或时刻（口径是只复制正文）");
  h.mount.fire("click", targetNode({ "data-lh-ops-act": "copy", "data-lh-ops-key": row.key }));
  assert.deepEqual(notes, ["抽奖口令 1234"]);
  assert.match(h.read(), /已复制正文（9 字）/);

  h.mount.fire("click", targetNode({ "data-lh-ops-act": "copy", "data-lh-ops-key": "dm-999" }));
  assert.match(h.read(), /该行已不在当前视图/);

  const noClip = mountFeed({ collector: createOpsCollector({ now: () => NOW_TS }) });
  noClip.collector.applyEnvelope(chat("没有通道", "open", "观众甲", 1));
  noClip.mount.fire(
    "click",
    targetNode({ "data-lh-ops-act": "copy", "data-lh-ops-key": noClip.feed.rows()[0].key }),
  );
  assert.match(noClip.read(), /复制未接：入口未注入剪贴板通道/);

  const denied = mountFeed({
    collector: createOpsCollector({ now: () => NOW_TS }),
    clipboard: () => Promise.reject(new Error("denied")),
  });
  denied.collector.applyEnvelope(chat("被拒的一条", "open", "观众甲", 1));
  denied.mount.fire(
    "click",
    targetNode({ "data-lh-ops-act": "copy", "data-lh-ops-key": denied.feed.rows()[0].key }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(denied.read(), /复制失败：写入剪贴板被拒/);
});

/* ------------------------------------------------------------------ *
 * 5. 外部数据现校 + 滚动跟随 + 重写时机
 * ------------------------------------------------------------------ */

test("坏载荷照样列行：缺昵称 / 缺正文 / 正文带标签都不改面板结构", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const h = mountFeed({ collector });
  collector.applyEnvelope({
    v: 1,
    seq: 1,
    ts: NOW_TS,
    source: "stub",
    type: "chat.raw",
    payload: { text: '</span><img src=x onerror="bad">' },
  });
  collector.applyEnvelope(env("chat.raw", { origin: "weird", text: 12345 }, 2));
  collector.applyEnvelope(env("chat.raw", { actor: { nickname: "  " }, text: "" }, 3));
  assert.equal(h.feed.rows().length, 3, "缺字段的帧被丢掉了（本机层要看见坏数据）");
  assert.equal(h.feed.rows()[0].who, "");
  assert.equal(h.feed.rows()[1].origin, "", "非法来源值被原样接受（未现校）");
  const html = h.box.innerHTML;
  assert.equal(html.includes("<img src=x"), false, "正文里的标签没转义（面板结构可被改写）");
  assert.equal(html.includes("&lt;/span&gt;"), true, "转义过头或漏转义（要按字面显示）");
  assert.equal(html.includes("</span><img"), false);
  assert.equal((html.match(/class="lh-ops-dm"/g) ?? []).length, 3, "行数与节点数不符");
  // 时刻格与来源格都在（缺字段不影响结构）
  assert.match(html, /lh-ops-dm-src--weird|lh-ops-dm-src--cmd/);
});

test("滚动跟随只在本来就在底部时生效；不跟随的一次都不写 scrollTop", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const h = mountFeed({ collector });
  h.box.scrollTop = 0; // 用户翻到了顶部
  const writesAtStart = h.box.scrollWrites;
  flood(collector, 2);
  assert.equal(h.box.scrollWrites, writesAtStart, "用户在看历史，面板却把他拽回底部");
  assert.equal(h.box.scrollTop, 0);
  h.box.scrollTop = h.box.scrollHeight; // 回到底部
  const afterManual = h.box.scrollWrites;
  flood(collector, 2, 3);
  assert.ok(h.box.scrollWrites > afterManual, "本来在底部时没跟随新行");
  assert.equal(h.box.scrollTop, h.box.scrollHeight);
});

test("没有新帧时重画不重建节点（指纹门挡住重复写入）", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const h = mountFeed({ collector });
  flood(collector, 2);
  const first = h.box.kids[0];
  const html = h.box.innerHTML;
  h.panels.refresh();
  h.panels.refresh();
  assert.equal(h.box.innerHTML, html);
  assert.equal(h.box.kids[0], first, "同一批行被反复重建（选中与滚动状态会丢）");
});

test("面板缺位时报锚点名而不是静默：壳写不进去时 missing 逐个点名落点", () => {
  const root = makeRoot();
  const mount = root.querySelector(OPS_ANCHORS.mountFor("feed"));
  // 挂载点在、壳写不进去（真实页面上等价于容器被别的脚本清空 / 选择器换了名）：
  // 只摘属性不行——panels.ts 会先把 renderFeedShell() 写回去，锚点又全齐了。
  Object.defineProperty(mount, "innerHTML", { get: () => "", set: () => {}, configurable: true });
  mount.kids = [];
  const collector = createOpsCollector({ now: () => NOW_TS });
  const panels = mountOpsPanels({ root, collector, send: () => true, phase: () => "connected" });
  const missing = panels.missing();
  assert.equal(
    missing.length,
    5,
    `缺位报了 ${missing.length} 枚（应为五枚 feed 锚点）：${JSON.stringify(missing)}`,
  );
  for (const name of ["feed-box", "feed-read", "feed-count", "feed-dropped", "feed-pause"]) {
    assert.equal(missing.includes(name), true, `${name} 的缺位没被点名`);
  }
  assert.equal(missing.includes("rundown-body"), false, "另一块面板被牵连（挂载互相污染）");
  assert.equal(panels.rundownModel().dirtyCount(), 0);
});

/* ------------------------------------------------------------------ *
 * 6. 分区面：弹幕面板字面在观众可见层 0 命中
 * ------------------------------------------------------------------ */

const FEED_TEXTS = [
  "普通弹幕",
  "丢弃最旧",
  "已暂停：滚动区冻结",
  "当前帧标注筛选",
  "lh-ops-dm",
  "data-lh-ops-dm",
  "lh-ops-scroller--feed",
];

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(abs));
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

function referencedAssets(htmlRel) {
  const text = readFileSync(join(DIST, htmlRel), "utf8");
  const set = new Set();
  for (const m of text.matchAll(/["'(](\/?assets\/[^"')]+)["')]/g)) {
    const abs = join(DIST, m[1].replace(/^\/+/, ""));
    if (existsSync(abs)) set.add(abs);
  }
  return [...set];
}

test("分区对照臂：弹幕面板字面在本机层装配面 ≥1 命中（0 命中才有意义）", () => {
  const collector = createOpsCollector({ now: () => NOW_TS, window: 5 });
  collector.applyEnvelope(chat("一条", "open", "观众甲", 1));
  const model = createFeedListModel(collector);
  const assembled = [
    renderFeedShell(),
    renderFeedRows(model.rows(), model.source()),
    renderFeedRow(model.rows()[0]),
    renderFeedRead(model, "", "connected"),
    // 暂停态与筛空态的外显也在探测范围内：漏了它们，0 命中可能只是夹具没走到那一步
    (model.togglePause(), renderFeedRead(model, "", "connected")),
    renderFeedRows([], "open"),
    opsShellMod.opsShell(),
  ].join("\n");
  const misses = FEED_TEXTS.filter((t) => assembled.includes(t) === false);
  assert.deepEqual(misses, [], `本机层装配面缺这些字面：${misses.join(" / ")}`);
  // 谓词不恒真的反证：抹掉一枚字面（全部出现），收集器就要报出来
  const oneOff = assembled.replaceAll("丢弃最旧", "改个说法");
  assert.deepEqual(
    FEED_TEXTS.filter((t) => oneOff.includes(t) === false),
    ["丢弃最旧"],
  );
});

test("弹幕面板字面在观众可见层源码面与上屏渲染结果都 0 命中", () => {
  // 旧判据（P1 抽包后）：apps/live/src 除 src/ops/ 之外 + packages/stage/src；新判据（P3）：
  // ops 源码迁到 apps/console/src/legacy/ops，观众可见层源码面就是 apps/live/src + packages/stage/src，
  // 天然不含 ops（不再需要排除前缀，扫描根也从 console/src 切回 apps/live/src）
  const files = [
    ...walkFiles(LIVE_SRC).map((abs) => ({
      abs,
      rel: "apps/live" + norm(abs).slice(join(REPO_ROOT, "apps", "live").length),
    })),
    ...walkFiles(STAGE_SRC).map((abs) => ({
      abs,
      rel: "packages/stage" + norm(abs).slice(STAGE_SRC.length),
    })),
  ];
  assert.ok(files.length >= 16, `上屏源码面只扫到 ${files.length} 个文件，枚举已失效`);
  const offenders = [];
  for (const { abs, rel } of files) {
    const code = stripComments(readFileSync(abs, "utf8"));
    for (const text of FEED_TEXTS) {
      if (code.includes(text)) offenders.push(`${rel} → ${text}`);
    }
  }
  assert.deepEqual(offenders, [], `上屏源码面出现本机层弹幕字面：${JSON.stringify(offenders)}`);
  const page = composeMod.renderOverlay(false);
  for (const text of FEED_TEXTS) {
    assert.equal(page.includes(text), false, `上屏页面标记出现 ${text}`);
  }
});

test("弹幕面板字面在上屏产物实际装载的 chunk 里 0 命中（ops 产物命中作对照）", () => {
  assert.ok(
    existsSync(join(DIST, "index.html")),
    "dist/live 不在：先跑 npm run build（产物面不能因为没有产物而静默绿）",
  );
  const offenders = [];
  let scanned = 0;
  for (const name of VIEWER_ENTRIES) {
    const assets = referencedAssets(name);
    assert.ok(assets.length >= 2, `${name} 只引用到 ${assets.length} 个 asset：提取已失效`);
    for (const abs of assets) {
      scanned += 1;
      const text = readFileSync(abs, "utf8");
      for (const probe of FEED_TEXTS) {
        if (text.includes(probe))
          offenders.push(`${norm(abs).slice(REPO_ROOT.length + 1)} → ${probe}`);
      }
    }
  }
  assert.ok(scanned >= 8, `产物面只扫了 ${scanned} 个 asset，覆盖面不对`);
  assert.deepEqual(offenders, [], `上屏产物里出现本机层弹幕面：${JSON.stringify(offenders)}`);
  // 旧判据（五入口时代）：`referencedAssets("ops.html")` 必须 ≥3 命中弹幕字面。DEC-83 起 live 只有
  // index / probe 两枚产物，ops 入口随 console-react 批迁往 apps/console —— 这里先断它不在 live
  // 产物里，正臂改在仍属本仓的 ops 源码面 ≥3 命中（谓词与真码不脱钩）；产物正臂归 console 批。
  assert.ok(
    !existsSync(join(DIST, "ops.html")),
    "dist/live 不应再产出 ops.html（ops 归 apps/console，console-react 批）",
  );
  const opsHits = [];
  const opsSource = walkFiles(join(SRC, "legacy", "ops"))
    .map((abs) => readFileSync(abs, "utf8"))
    .join("\n");
  for (const probe of FEED_TEXTS) {
    if (opsSource.includes(probe)) opsHits.push(probe);
  }
  assert.ok(
    opsHits.length >= 3,
    `ops 源码只命中 ${opsHits.length} 枚弹幕字面：谓词已与 ops 真码脱钩`,
  );
});

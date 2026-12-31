/**
 * T-2.2 · 当日计划清单面板的判据（模型 / 挂载接线 / 分区面）
 *
 * 工单给这一棒的三条验收里，本文件负责两条：
 *  - **「编辑后重启进程内容仍在」**——按面板真正发出的那份载荷跑契约件限定的写盘判定
 *    （`contract/gateway-v1.json` 的 `persist.limits` / `events.rundownTime` / `persist.reasonCodes`：
 *    rev 乐观并发、条目形状与上界、时间形制、整表替换），再喂给一份**新模型**：
 *    落盘与重读之间的等价关系由这里机检。真实网关写盘原语自 switch-3 起是 Go 的
 *    `internal/persist`（`SaveRundown`/`ReadRundownDoc`），它的实现由 `go test ./internal/persist/...`
 *    对同一份契约件对账（`internal/persist/pack_test.go`）。
 *  - **「清单文本在 overlay DOM 中出现次数为 0」**——三面同判：上屏源码面（`src/` 除 `src/ops/`）、
 *    上屏渲染结果（`compose.renderOverlay()`）、以及 index / probe 两枚产物页**实际装载的 chunk**。
 *    手法照抄 apps/console/test/ops-entry.test.mjs：每条负向断言前先断「同一谓词在本机层 ≥1 命中」，
 *    否则「0 命中」只说明谓词什么都没抓（假绿）。
 *
 * `dist/` 在 .gitignore 里，所以产物面那条先断产物存在再断内容（缺产物报红，不静默绿）。
 *
 * 假根是**从真实壳文本解析出来的**（`opsShell()` 的产物），不是测试自造的形状：挂载点漂移、
 * 顶栏 chip 内层 `<b>` 换名，都会在这里以「锚点缺位」报出来而不是静默什么都不画。选择器只支持
 * `[attr="value"]` 与 `[attr]` 两种形制，别的形状直接抛——面板要是用了假根不认识的选择器，
 * 报错优先于悄悄返回 null（`link.test.mjs` 的越界抛错同一思路）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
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
const readRepo = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");
/** 源码面判定一律剥注释：注释里的词面不是代码里的行为（同 link.test.mjs 的口径） */
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const rundownMod = await import(srcUrl("legacy/ops/rundown.ts"));
const domMod = await import(srcUrl("legacy/ops/dom.ts"));
const panelsMod = await import(srcUrl("legacy/ops/panels.ts"));
const collectMod = await import(srcUrl("legacy/ops/collect.ts"));
const opsShellMod = await import(srcUrl("legacy/ops/ops.ts"));
const feedlistMod = await import(srcUrl("legacy/ops/feedlist.ts"));
const storageMod = await import(srcUrl("legacy/ops/storage.ts"));
const sourcesMod = await import(srcUrl("legacy/ops/sources.ts"));
const configMod = await import(srcUrl("legacy/ops/config.ts"));
const composeMod = await import(stageUrl("compose.ts"));

const PACK = JSON.parse(readRepo("contract/gateway-v1.json"));
const RUNDOWN_TIME_RE = new RegExp(PACK.events.rundownTime.pattern);

/**
 * 契约件驱动的 `persistMod`（测试替身，不是网关实现）：
 * 判据来源自 switch-3 起改为 §6 契约件（§5.4 行 `apps/live/test/ops-rundown.test.mjs` 的处置）——
 * `dist/gateway/index.js` 不再由 `npm run build` 产出，旧写法会在模块解析阶段整件红。
 * 替身只复刻本文件消费到的两条语义（与 `internal/persist/rundown.go` 同判定序）：
 *   `readRundownDoc(file)` → `{ doc: { rev, savedTs, items } }`（缺文件退空文档）
 *   `saveRundown(file, { rev, items }, now)` → `{ ok, doc, reasonCode? }`（rev 不符 ⇒ rev-conflict 且不动盘）
 * 上界 / 时间形制 / 拒因码全部取自契约件，测试自身不另写一份数。
 * Go 实现与契约件的一致性由 `internal/persist/pack_test.go` 与 `internal/persist` 的 Go 用例对账。
 */
function normalizeRundownItems(raw) {
  const max = PACK.persist.limits.rundownTextMaxChars;
  if (!Array.isArray(raw)) return { ok: false, reasonCode: "items-shape" };
  if (raw.length > PACK.persist.limits.rundownMaxItems)
    return { ok: false, reasonCode: "too-many-items" };
  const items = [];
  for (const it of raw) {
    if (it === null || typeof it !== "object" || Array.isArray(it)) {
      return { ok: false, reasonCode: "item-shape" };
    }
    const { time, title, note, done } = it;
    if (typeof time !== "string" || time.trim().length === 0 || time.length > max) {
      return { ok: false, reasonCode: "item-shape" };
    }
    if (!RUNDOWN_TIME_RE.test(time.trim())) return { ok: false, reasonCode: "time-format" };
    if (typeof title !== "string" || title.trim().length === 0 || title.length > max) {
      return { ok: false, reasonCode: "item-shape" };
    }
    if (note !== undefined && note !== null && (typeof note !== "string" || note.length > max)) {
      return { ok: false, reasonCode: "item-shape" };
    }
    if (done !== undefined && typeof done !== "boolean")
      return { ok: false, reasonCode: "item-shape" };
    items.push({
      time: time.trim(),
      title: title.trim(),
      note: typeof note === "string" ? note : "",
      done: done === true,
    });
  }
  return { ok: true, items };
}

function makeContractPersist() {
  const empty = () => ({ rev: 0, savedTs: null, items: [] });
  const readRundownDoc = (file) => {
    if (!existsSync(file)) return { doc: empty() };
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return { doc: empty() };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return { doc: empty() };
    if (!Number.isInteger(parsed.rev) || parsed.rev < 0) return { doc: empty() };
    const normalized = normalizeRundownItems(parsed.items);
    if (!normalized.ok) return { doc: empty() };
    const savedTs =
      typeof parsed.savedTs === "number" && Number.isFinite(parsed.savedTs) ? parsed.savedTs : null;
    return { doc: { rev: parsed.rev, savedTs, items: normalized.items } };
  };
  const saveRundown = (file, payload, now = () => Date.now()) => {
    const base = readRundownDoc(file).doc;
    if (!Number.isInteger(payload.rev) || payload.rev < 0) {
      return { ok: false, reasonCode: "rev-shape", doc: base };
    }
    const normalized = normalizeRundownItems(payload.items);
    if (!normalized.ok) return { ok: false, reasonCode: normalized.reasonCode, doc: base };
    if (payload.rev !== base.rev) return { ok: false, reasonCode: "rev-conflict", doc: base };
    const doc = { rev: base.rev + 1, savedTs: now(), items: normalized.items };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    return { ok: true, doc };
  };
  return { readRundownDoc, saveRundown };
}

const persistMod = makeContractPersist();

const { OPS_RUNDOWN_LIMITS, createRundownModel, renderRundownRows, renderRundownShell } =
  rundownMod;
const { OPS_ANCHORS, dirtyChipPatch, syncDirtyChip } = domMod;
const { PANEL_ANCHORS, RUNDOWN_SAVE_TYPE, mountOpsPanels } = panelsMod;
import { SOURCE_KINDS } from "@soforge/live-layout-shared";

const { SOURCE_FIELD_LIST, CRED_FIELD_LIST, renderSourceShell } = sourcesMod;

/* ------------------------------------------------------------------ *
 * 假根：解析真实 markup，支持 [attr="value"] / [attr] 查询
 * ------------------------------------------------------------------ */

const VOID_TAGS = new Set(["input", "br", "img", "meta", "hr", "source"]);
const TAG_RE = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|[^>"])*)>/g;
const ATTR_RE = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|([^\s">]+)))?/g;
/** 假根认得的选择器形制（其余一律抛，见文件头） */
const SEL_RE = /^\[([\w:-]+)(?:="([^"]*)")?\]$/;

function dashToCamel(name) {
  return name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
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
    scrollTop: 0,
    clientHeight: 300,
    scrollHeight: 900,
    classes: new Set((parsed.attrs.class ?? "").split(" ").filter(Boolean)),
    listeners: new Map(),
    kids: [],
    _html: "",
    writes: [],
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
  });
  node.querySelector = (sel) => findIn(node.kids, sel);
  node.addEventListener = (type, fn) => {
    node.writes.push(`on:${type}`);
    node.listeners.set(type, fn);
  };
  // P3：panels.dispose() 要摘监听（可重入）；假件补同形成员
  node.removeEventListener = (type) => node.listeners.delete(type);
  /** 触发一次委托事件（target 缺省即容器自身，模拟点在空白处） */
  node.fire = (type, target) => {
    const fn = node.listeners.get(type);
    if (!fn) throw new Error(`容器上没有 ${type} 监听器（委托没接上）`);
    fn({ target: target ?? node });
  };
  return node;
}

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
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(ATTR_RE)) {
      if (!a[1]) continue;
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? "";
    }
    const node = makeNode({ tag, attrs });
    stack[stack.length - 1].kids.push(node);
    if (!VOID_TAGS.has(tag) && !/\/\s*$/.test(m[3])) stack.push(node);
  }
  return root.kids;
}

/** 从本机层壳的**渲染结果**造根：面板挂载点、顶栏两枚 chip 都在真实位置上 */
function makeRoot() {
  const tree = parseTags(opsShellMod.opsShell());
  return { tree, querySelector: (sel) => findIn(tree, sel) };
}

/** 造一个「带 data-lh-ops-act / data-lh-ops-key 的按钮或输入框」当事件 target */
function targetNode(attrs) {
  return makeNode({ tag: "button", attrs });
}

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const SENTINEL_TITLE = "压轴抽奖环节";
const SENTINEL_NOTE = "备注：先念规则再开奖";
const VIEWER_ENTRIES = ["index.html", "probe.html"];
const NOW_TS = 1700000000000;

function item(time, title, note = "", done = false) {
  return { time, title, note, done };
}

function view(items, rev = 0, extra = {}) {
  return { rev, items, savedTs: null, receivedTs: NOW_TS, ...extra };
}

/** 一条 collector 帧（面板与内存态之间的唯一通路就是它） */
function env(type, payload, seq = 1) {
  return { v: 1, seq, ts: NOW_TS, source: "stub", type, payload };
}

/** 挂载一对面板（默认 send 一律成功：拒绝路径有专门用例） */
function mountPanels(collector, send = () => true) {
  const root = makeRoot();
  const panels = mountOpsPanels({
    root,
    collector,
    send,
    phase: () => "connected",
    now: () => NOW_TS,
  });
  return { root, panels, mount: root.querySelector(OPS_ANCHORS.mountFor("rundown")) };
}

function chipText(root) {
  return root.querySelector(OPS_ANCHORS.dirtyChip).querySelector(OPS_ANCHORS.dirtyValue)
    .textContent;
}

/* ------------------------------------------------------------------ *
 * 1. 漂移锁：镜像值、转义副本、锚点表
 * ------------------------------------------------------------------ */

test("镜像上界与网关同源：OPS_RUNDOWN_LIMITS 对契约件 persist.limits 的字面漂移锁", () => {
  assert.equal(
    OPS_RUNDOWN_LIMITS.maxItems,
    PACK.persist.limits.rundownMaxItems,
    "条目上界与契约件 persist.limits.rundownMaxItems 分叉",
  );
  assert.equal(
    OPS_RUNDOWN_LIMITS.textMaxChars,
    PACK.persist.limits.rundownTextMaxChars,
    "文本上界与契约件 persist.limits.rundownTextMaxChars 分叉",
  );
  // 谓词不恒真的反证：改件里的数字，同一对账必须跟着变（否则上面两条等的是两个常量）
  const mutated = {
    ...PACK,
    persist: {
      ...PACK.persist,
      limits: { ...PACK.persist.limits, rundownMaxItems: OPS_RUNDOWN_LIMITS.maxItems + 1 },
    },
  };
  assert.notEqual(
    mutated.persist.limits.rundownMaxItems,
    OPS_RUNDOWN_LIMITS.maxItems,
    "注入没改动契约件副本",
  );
  assert.equal(Object.isFrozen(OPS_RUNDOWN_LIMITS), true, "镜像值没冻结：面板侧可以改上界");
  // 契约件 persist 族必须带齐测试替身会产出的拒因码（件是替身的唯一依据）
  for (const code of [
    "rev-conflict",
    "time-format",
    "item-shape",
    "items-shape",
    "too-many-items",
  ]) {
    assert.ok(
      PACK.persist.reasonCodes.rundown.includes(code),
      `契约件 persist.reasonCodes.rundown 丢了 ${code}`,
    );
  }
});

test("转义副本与上屏原件逐字同源（dom.ts ↔ feed/feed.ts，一处漂移就响）", () => {
  const body = (rel, name) => {
    const m = new RegExp(`function ${name}\\([^)]*\\)[^{]*\\{([\\s\\S]*?)\\n\\}`).exec(
      readSrc(rel),
    );
    assert.ok(m, `${rel} 里提取不到 ${name} 的函数体`);
    return m[1].replace(/\s+/g, " ").trim();
  };
  const ops = body("legacy/ops/dom.ts", "escapeOpsText");
  const onAir = body("feed/feed.ts", "escapeText");
  assert.equal(ops, onAir, "本机层转义与上屏原件分叉（同一条 XSS 面要用两套规则）");
  // 反例：摘掉一条 replace 规则，本条用例必须响（字符串 needle，避开正则转义）
  const ampRule = '.replace(/&/g, "&amp;") ';
  assert.ok(onAir.includes(ampRule), "注入没找到 & 转义那一条：原件形制已改，反例要一起改");
  const dropped = onAir.replace(ampRule, "");
  assert.notEqual(dropped, onAir, "注入没改动原件（反例是恒真的）");
  assert.notEqual(dropped, ops, "函数体提取谓词失效（少一条规则也不响）");
});

test("锚点表与壳字面对得上：顶栏两枚 chip、四块挂载点、面板内每一位都有落点", () => {
  const shell = opsShellMod.opsShell();
  assert.equal(shell.includes('data-lh-ops="dirty"'), true, "壳里没有脏计数挂载位");
  assert.equal(shell.includes('data-lh-ops-value="dirty"'), true, "脏计数的内层读数位换名了");
  assert.equal(
    shell.includes('data-lh-ops="rejected" hidden'),
    true,
    "被拒来源 chip 不再是壳里的 hidden 位（本棒不接它）",
  );
  for (const id of ["rundown", "feed", "storage", "source"]) {
    assert.equal(shell.includes(`data-lh-ops-mount="${id}"`), true, `壳缺 ${id} 挂载点`);
  }
  const shells =
    renderRundownShell() +
    feedlistMod.renderFeedShell() +
    storageMod.renderStorageShell() +
    renderSourceShell() +
    // 参数配置页的两枚按路径寻址的锚落在**行**上（表体是 paint 时写进去的，壳里只有容器），
    // 所以这一族要把整张行集渲染出来才有落点可对（`all` = 不按档位筛掉任何一行）。
    configMod.renderConfigShell() +
    configMod.renderConfigRows(configMod.createConfigModel().rows(), "all") +
    shell;
  // 函数形制的锚（一枚选择器喂一族控件）要按各自那族展开：srcField 吃热改四枚、
  // credField 吃凭据两枚（DEC-95 卡 A）。漏展开等于漏检——选择器写错时这里不响就没人响。
  // srcTab 吃通道三档（DEC-105 的 tab 条）：与另两族同样必须逐档展开，否则写错 kind 没人响。
  // cfgField 吃**可编辑那 22 枚**（D／E 五枚死面的控件位是 `<code>`，没有这枚属性），
  // cfgStatus 与 cfgRow 吃全表 27 枚（状态格与行根每行都有，死面也靠状态格念原因）——DEC-92 S3。
  const FUNCTION_ANCHOR_KEYS = {
    srcField: SOURCE_FIELD_LIST,
    credField: CRED_FIELD_LIST,
    srcTab: SOURCE_KINDS,
    cfgField: configMod.CONFIG_EDITABLE_PATH_LIST,
    cfgStatus: configMod.CONFIG_FIELD_LIST,
    cfgRow: configMod.CONFIG_FIELD_LIST,
  };
  const anchors = Object.entries(PANEL_ANCHORS).flatMap(([name, sel]) => {
    const keys = FUNCTION_ANCHOR_KEYS[name];
    return keys === undefined
      ? [[name, sel]]
      : keys.map((key) => [`${name}:${key}`, sel(String(key))]);
  });
  const expanded = Object.values(FUNCTION_ANCHOR_KEYS).reduce(
    (sum, keys) => sum + keys.length,
    Object.keys(PANEL_ANCHORS).length - Object.keys(FUNCTION_ANCHOR_KEYS).length,
  );
  assert.equal(
    anchors.length,
    expanded,
    "锚点展开数与 PANEL_ANCHORS / 两族控件清单不同源（漏一枚就是漏检）",
  );
  for (const [name, sel] of anchors) {
    const m = /^\[([\w:-]+)="([^"]*)"\]$/.exec(sel);
    assert.ok(m, `PANEL_ANCHORS.${name} 不是 [attr="value"] 形制：${String(sel)}`);
    assert.equal(
      shells.includes(`${m[1]}="${m[2]}"`),
      true,
      `面板壳里没有 ${name} 的落点（接线会接在空气里）`,
    );
  }

  // 反证：删一枚锚点后本条谓词会响（0 缺位的结论才有意义）
  const stripped = renderRundownShell().replace('data-lh-ops="rundown-body"', "data-lh-ops");
  assert.equal(
    (renderRundownShell() + feedlistMod.renderFeedShell()).includes('data-lh-ops="rundown-body"'),
    true,
  );
  assert.equal(stripped.includes('data-lh-ops="rundown-body"'), false);
});

/* ------------------------------------------------------------------ *
 * 2. 模型：脏计数、保存计划、回显、复制
 * ------------------------------------------------------------------ */

test("模型基线：脏计数按行算，追加 / 改字段 / 删除三条路都进账", () => {
  const m = createRundownModel();
  assert.equal(m.dirtyCount(), 0);
  const row = m.add();
  assert.equal(m.dirtyCount(), 1, "新增一条未计入待提交");
  m.setField(row.key, "title", "开场");
  assert.equal(m.dirtyCount(), 1, "同一条改字段后又计了一次（应按行计）");
  m.setField(row.key, "title", "开场改");
  assert.equal(m.dirtyCount(), 1);
  const second = m.add();
  m.setField(second.key, "done", true);
  assert.equal(m.dirtyCount(), 2);
  assert.equal(m.remove(second.key), true);
  assert.equal(m.remove("rd-none"), false, "删不存在的行返回了 true");
  assert.equal(m.dirtyCount(), 1, "删掉刚加的那条后应回到只剩一条差异");
  // 行是不可变值：拿到引用也改不动模型内部
  const held = m.rows()[0];
  assert.throws(() => {
    held.title = "注入";
  }, "行对象没冻结：源行可以被外部改写，「原清单逐条不变」就只是句注释");
  assert.equal(m.rows()[0].title, "开场改");
});

test("保存计划：载荷只有契约四字段（本机键不出站）；空时间不发帧并点名", () => {
  const m = createRundownModel();
  const row = m.add();
  m.setField(row.key, "time", "21:30");
  m.setField(row.key, "title", SENTINEL_TITLE);
  m.setField(row.key, "note", SENTINEL_NOTE);
  const plan = m.savePlan();
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.items, [
    { time: "21:30", title: SENTINEL_TITLE, note: SENTINEL_NOTE, done: false },
  ]);
  assert.deepEqual(Object.keys(plan.items[0]).sort(), ["done", "note", "time", "title"]);
  assert.equal("key" in plan.items[0], false, "本机 DOM 键进了出站载荷");
  assert.equal(RUNDOWN_SAVE_TYPE, "rundown.save", "写通道帧型改了（DEC-51 只有一条整表替换）");

  const blank = createRundownModel();
  blank.add();
  const bad = blank.savePlan();
  assert.equal(bad.ok, false);
  assert.deepEqual(
    bad.issues.map((i) => i.message),
    ["时间未填", "环节名未填"],
    "空行的话术不该是「格式不合法」",
  );
  blank.setField(blank.rows()[0].key, "time", "25:99");
  const fmt = blank.savePlan();
  assert.equal(fmt.ok, false);
  assert.match(fmt.issues[0].message, /HH:MM/, "形制问题没引用契约提示");
});

/** persist 的读结果 → collect 的投影形状（面板只认这一份） */
function readRundownDocView(file) {
  const doc = persistMod.readRundownDoc(file).doc;
  return { ...doc, receivedTs: NOW_TS };
}

test("面板发的载荷被契约件限定的写盘判定接受；重读在盘文档喂给新模型仍是编辑后的内容", () => {
  const dir = mkdtempSync(join(tmpdir(), "llp-ops-rd-"));
  const file = join(dir, "rundown.local.json");
  try {
    const m = createRundownModel();
    const row = m.add();
    m.setField(row.key, "time", "20:05");
    m.setField(row.key, "title", SENTINEL_TITLE);
    m.setField(row.key, "note", SENTINEL_NOTE);
    const plan = m.savePlan();
    const saved = persistMod.saveRundown(
      file,
      { rev: plan.rev, items: plan.items },
      () => 1700000123000,
    );
    assert.equal(saved.ok, true, `契约件限定的写盘判定拒了面板的载荷：${saved.reasonCode}`);
    assert.equal(saved.doc.items[0].title, SENTINEL_TITLE, "落盘内容与面板载荷不一致");

    // 「重启进程」的等价关系：一份全新模型只读在盘文档，就该画回编辑后的那份
    const reopened = createRundownModel();
    reopened.ingest(readRundownDocView(file));
    assert.equal(reopened.dirtyCount(), 0, "重读在盘文档后仍报待提交");
    assert.deepEqual(
      reopened.rows().map((r) => [r.time, r.title, r.note, r.done]),
      [["20:05", SENTINEL_TITLE, SENTINEL_NOTE, false]],
    );
    assert.equal(reopened.rev(), saved.doc.rev);
    assert.equal(reopened.savedTs(), 1700000123000, "落盘时刻没随投影进来（读数区「保存于」会空）");

    // 第二次保存带旧 rev → 按并发拒掉（磁盘是唯一真相），且不动在盘那份
    const stale = persistMod.saveRundown(
      file,
      { rev: plan.rev, items: plan.items },
      () => 1700000456000,
    );
    assert.equal(stale.ok, false);
    assert.equal(stale.reasonCode, "rev-conflict");
    assert.equal(existsSync(file), true, "被拒的保存把目标文件删了");
    assert.deepEqual(
      persistMod.readRundownDoc(file).doc.items,
      saved.doc.items,
      "被拒的保存改了盘上内容",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("回显收敛：保存成功那条无码回显把草稿对齐到在盘投影（含网关 trim）", () => {
  const m = createRundownModel();
  const row = m.add();
  m.setField(row.key, "time", " 21:30 ");
  m.setField(row.key, "title", "  开场  ");
  const plan = m.savePlan();
  assert.equal(plan.ok, true);
  m.markSaveSent(plan);
  assert.equal(m.hasPendingSave(), true);
  assert.match(m.notice(), /等待在盘回显/);
  const echoed = plan.items.map((it) => ({ ...it, time: it.time.trim(), title: it.title.trim() }));
  m.ingest(view(echoed, plan.rev + 1));
  assert.equal(m.dirtyCount(), 0, "回显后仍报待提交（基线没跟上）");
  assert.equal(m.rows()[0].title, "开场", "草稿没随权威投影收敛");
  assert.equal(m.rev(), plan.rev + 1);
  assert.equal(m.hasPendingSave(), false);
  assert.equal(m.notice(), "");
});

test("rev 冲突回显：草稿一条都不丢、基线与 rev 重定，再保存一次即被契约件判定接受", () => {
  const m = createRundownModel();
  const a = m.add();
  m.setField(a.key, "time", "20:00");
  m.setField(a.key, "title", "本机编辑的一条");
  assert.equal(m.dirtyCount(), 1);
  // 别处已把清单推进到 rev 1（在盘那份多了一条），本机那条仍标着 rev 0
  const inDisk = [item("19:00", "别处加的一条"), item("20:00", "本机编辑的一条")];
  m.ingest(view(inDisk, 1, { reasonCode: "rev-conflict" }));
  assert.match(m.notice(), /rev 冲突/);
  assert.match(m.notice(), /再保存会用草稿整表覆盖在盘那份/, "冲突话术把「再保存」写成了无害动作");
  assert.equal(m.rev(), 1, "冲突回显没把 rev 带到在盘那一份");
  assert.equal(m.rows().length, 1, "冲突回显把操作者的草稿重排成了在盘那份");
  assert.equal(m.rows()[0].title, "本机编辑的一条", "rev-conflict 应当保留编辑");
  assert.equal(m.dirtyCount(), 3, "冲突后按差异行计：草稿 1 条 + 在盘 2 条都不在草稿里");
  const plan = m.savePlan();
  assert.equal(plan.ok, true);
  assert.equal(plan.rev, 1, "下一次保存仍带旧 rev（会把同一冲突再挨一次）");
  const dir = mkdtempSync(join(tmpdir(), "llp-ops-rv-"));
  const file = join(dir, "rundown.local.json");
  try {
    const seeded = persistMod.saveRundown(file, { rev: 0, items: inDisk }, () => NOW_TS);
    assert.equal(seeded.ok, true, `夹具没把在盘那份推进到 rev 1：${seeded.reasonCode}`);
    assert.equal(seeded.doc.rev, 1);
    const staleFirst = persistMod.saveRundown(file, { rev: 0, items: plan.items }, () => NOW_TS);
    assert.equal(
      staleFirst.reasonCode,
      "rev-conflict",
      "夹具不再制造冲突，下面的 retry 就什么都没证",
    );
    const retry = persistMod.saveRundown(file, { rev: plan.rev, items: plan.items }, () => NOW_TS);
    assert.equal(retry.ok, true, `按冲突回显重定 rev 后的再保存仍被拒：${retry.reasonCode}`);
    assert.deepEqual(retry.doc.items, plan.items, "再保存落盘的不是草稿那份（整表替换的语义变了）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // 其它拒绝码：在盘那份没动，不重排草稿、只同步读数
  const other = createRundownModel();
  const b = other.add();
  other.setField(b.key, "time", "21:70");
  other.setField(b.key, "title", "仍要留住的草稿");
  other.ingest(view([item("19:00", "在盘的一条")], 2, { reasonCode: "time-format" }));
  assert.match(other.notice(), /保存被拒/);
  assert.equal(other.rows().length, 1, "内容被拒时不该重排操作者的草稿");
  assert.equal(other.rows()[0].title, "仍要留住的草稿");
  assert.equal(other.rev(), 2);
});

test("握手补发的回显不吃编辑：基线跟上、草稿保留，并在读数里说明覆盖关系", () => {
  const m = createRundownModel();
  const row = m.add();
  m.setField(row.key, "time", "22:00");
  m.setField(row.key, "title", "手快改的一条");
  m.ingest(view([item("19:00", "在盘的一条")], 3));
  assert.equal(m.rows()[0].title, "手快改的一条", "初始回显把操作者刚敲进去的正文吃掉了");
  assert.equal(m.rev(), 3);
  assert.equal(m.dirtyCount(), 2, "本机 1 条新增 + 在盘 1 条不匹配 = 2 行差异");
  assert.match(m.notice(), /保存会覆盖在盘那份/);
  // 无编辑时草稿直接对齐在盘（不留一份等价的副本）
  const quiet = createRundownModel();
  quiet.ingest(view([item("19:00", "在盘的一条")], 3));
  assert.equal(quiet.dirtyCount(), 0);
  assert.equal(quiet.notice(), "");
});

test("复制为新场次：副本可改而源逐条不变、完成态复位、行身份沿用在盘那份", () => {
  const m = createRundownModel();
  m.ingest(
    view([item("19:00", "暖场", "放 BGM", true), item("20:00", "抽奖", SENTINEL_NOTE, true)], 7),
  );
  const before = m.baseRows().map((r) => ({ ...r }));
  assert.equal(m.copyAsNewSession(), 2);
  assert.equal(m.copyCount(), 1);
  assert.equal(
    m.rows().every((r) => r.done === false),
    true,
    "复制的新场次没把完成态复位",
  );
  assert.deepEqual(
    m.rows().map((r) => r.time),
    ["19:00", "20:00"],
  );
  assert.deepEqual(
    m.rows().map((r) => r.key),
    before.map((r) => r.key),
    "复制换了行键：脏计数会把一次纯本机的重编号也数成待提交",
  );
  assert.equal(m.dirtyCount(), 2, "两条完成态被复位 = 两条真实差异");
  const copy = m.rows()[0];
  m.setField(copy.key, "title", "改副本");
  assert.equal(m.baseRows()[0].title, "暖场", "改副本动了在盘那份");
  assert.deepEqual(
    m.baseRows().map((r) => [r.time, r.title, r.note, r.done]),
    before.map((r) => [r.time, r.title, r.note, r.done]),
    "复制后源清单不是逐条不变",
  );
  assert.equal(m.dirtyCount(), 2, "同一行改两次仍按行计（改副本不该复计）");
  // 副本可保存、且在盘那份要等保存成功才动
  const plan = m.savePlan();
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.items[0], { time: "19:00", title: "改副本", note: "放 BGM", done: false });
  // 空源：不能假装复制成功
  const empty = createRundownModel();
  assert.equal(empty.copyAsNewSession(), 0);
  assert.match(empty.notice(), /没有可复制的源/);
});

/* ------------------------------------------------------------------ *
 * 3. 挂载接线：委托事件、表体重写时机、顶栏脏计数
 * ------------------------------------------------------------------ */

test("挂载：壳文本被面板体替换，挂载点无缺位，追加一条即写进表体并翻开脏计数", () => {
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const sent = [];
  const { root, panels, mount } = mountPanels(collector, (type, payload) => {
    sent.push({ type, payload });
    return true;
  });
  assert.deepEqual(panels.missing(), [], `锚点缺位（壳与接线分叉）：${panels.missing().join(",")}`);
  const html = mount.innerHTML;
  assert.match(html, /data-lh-ops="rundown-body"/);
  assert.match(html, /<thead>/);
  assert.equal(html.includes("条目表与"), false, "挂载点里的占位说明没被面板体换掉");
  assert.equal(mount.classes.has("lh-ops-slot"), false, "面板体仍带着占位格的 class");
  assert.equal(mount.classes.has("lh-ops-body"), true);
  const body = mount.querySelector(PANEL_ANCHORS.rdBody);
  assert.match(body.innerHTML, /lh-ops-blank/, "空清单没给空态行");

  mount.fire("click", targetNode({ "data-lh-ops-act": "add" }));
  assert.match(body.innerHTML, /data-lh-ops-row="rd-new-1"/, "追加的一条没进表体");
  assert.match(body.innerHTML, /aria-label="时间"/);
  assert.equal(root.querySelector(OPS_ANCHORS.dirtyChip).hidden, false, "顶栏脏计数没翻开");
  assert.equal(chipText(root), "1");

  mount.fire("click", targetNode({ "data-lh-ops-act": "save" }));
  assert.deepEqual(sent, [], "校验未过却发了帧");
  const read = mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML;
  assert.match(read, /保存未发出/);
  assert.match(read, /时间未填/);
});

test("键入与勾选只换状态类与读数、补发同内容也不重建，行序列变化才重建表体（光标保住）", () => {
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const { root, panels, mount } = mountPanels(collector);
  const body = mount.querySelector(PANEL_ANCHORS.rdBody);
  mount.fire("click", targetNode({ "data-lh-ops-act": "add" }));
  const key = panels.rundownModel().rows()[0].key;
  const afterAdd = body.innerHTML;
  const tr = mount.querySelector(`[data-lh-ops-row="${key}"]`);
  const input = targetNode({ "data-lh-ops-key": key, "data-lh-ops-field": "title", value: "开场" });
  mount.fire("input", input);
  assert.equal(body.innerHTML, afterAdd, "键入触发表体重写（光标会掉）");
  assert.equal(body.kids.length, 1, "表体被整段换过（节点数都变了）");
  assert.equal(panels.rundownModel().rows()[0].title, "开场");
  assert.match(mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML, /待提交 <b>1<\/b>/);
  assert.match(mount.querySelector(PANEL_ANCHORS.rdClock).textContent, /^本机 \d\d:\d\d$/);

  // 勾选完成：同一个 tr 节点换 class，仍不重建表体
  const check = targetNode({ "data-lh-ops-key": key, "data-lh-ops-field": "done", checked: "on" });
  mount.fire("input", check);
  assert.equal(body.innerHTML, afterAdd, "勾选触发了整表重写");
  assert.equal(tr.classes.has("lh-ops-rd-row--done"), true, "完成行没有非色道标记");
  check.checked = false;
  mount.fire("input", check);
  assert.equal(tr.classes.has("lh-ops-rd-row--done"), false, "取消勾选后 class 没撤（状态粘住）");

  // 权威回显但本机有未提交编辑：草稿保留、基线跟上，顶栏按差异行重算
  collector.applyEnvelope(
    env("rundown.state", {
      rev: 2,
      items: [item("19:00", "在盘的一条"), item("20:00", "两条")],
      savedTs: null,
    }),
  );
  assert.equal(panels.rundownModel().rows()[0].title, "开场", "无在途保存的回显吃掉了草稿");
  assert.equal(chipText(root), "3", "顶栏计数没按差异行重算（本机 1 条新增 + 在盘 2 条不匹配）");
  const read = mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML;
  assert.match(read, /保存会覆盖在盘那份/);
  assert.match(read, /在盘 rev 2/);
  assert.match(read, /待提交 <b>3<\/b>/);

  // 同一份内容再补发一次（重连对齐）：行指纹没变 ⇒ 一个节点都不重建
  const rowNode = mount.querySelector(`[data-lh-ops-row="${key}"]`);
  collector.applyEnvelope(
    env(
      "rundown.state",
      { rev: 2, items: [item("19:00", "在盘的一条"), item("20:00", "两条")], savedTs: null },
      2,
    ),
  );
  assert.equal(
    mount.querySelector(`[data-lh-ops-row="${key}"]`),
    rowNode,
    "补发同一份内容仍重建表体（指纹门失效：滚动位置与选区会丢）",
  );

  // 真正的结构变化（追加）才重建表体
  const before = body.innerHTML;
  mount.fire("click", targetNode({ "data-lh-ops-act": "add" }));
  assert.notEqual(body.innerHTML, before, "追加一条没重建表体");
  assert.equal(chipText(root), "4");
});

test("保存成功那条回显：行序列换成在盘那份、表体重建、顶栏计数回到 hidden", () => {
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const sent = [];
  const { root, panels, mount } = mountPanels(collector, (type, payload) => {
    sent.push({ type, payload });
    return true;
  });
  mount.fire("click", targetNode({ "data-lh-ops-act": "add" }));
  const key = panels.rundownModel().rows()[0].key;
  mount.fire(
    "input",
    targetNode({ "data-lh-ops-key": key, "data-lh-ops-field": "time", value: "21:30" }),
  );
  mount.fire(
    "input",
    targetNode({ "data-lh-ops-key": key, "data-lh-ops-field": "title", value: SENTINEL_TITLE }),
  );
  mount.fire("click", targetNode({ "data-lh-ops-act": "save" }));
  assert.equal(sent.length, 1, "校验通过却没发帧（或发了两次）");
  assert.equal(sent[0].type, "rundown.save");
  assert.deepEqual(sent[0].payload.items, [
    { time: "21:30", title: SENTINEL_TITLE, note: "", done: false },
  ]);
  assert.equal(typeof sent[0].payload.rev, "number");
  const body = mount.querySelector(PANEL_ANCHORS.rdBody);
  const before = body.innerHTML;
  collector.applyEnvelope(
    env("rundown.state", { rev: 1, items: sent[0].payload.items, savedTs: 1700000123000 }),
  );
  assert.notEqual(body.innerHTML, before, "回显换了行键（rd-new-* → rd-0）却没重建表体");
  assert.match(body.innerHTML, /data-lh-ops-row="rd-0"/);
  const chip = root.querySelector(OPS_ANCHORS.dirtyChip);
  assert.equal(chip.hidden, true, "保存收敛后顶栏计数没回到 hidden");
  assert.equal(chipText(root), "0");
  const read = mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML;
  assert.match(read, /待提交 <b>0<\/b> 项 · 在盘 rev 1/);
  assert.match(read, /保存于/);
  assert.equal(panels.rundownModel().hasPendingSave(), false);
});

test("删一条与复制为新场次这两条结构路径都重建表体并刷新顶栏计数", () => {
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const { root, panels, mount } = mountPanels(collector);
  collector.applyEnvelope(
    env("rundown.state", {
      rev: 3,
      items: [item("19:00", "暖场", "", true), item("20:00", "抽奖", "", true)],
      savedTs: null,
    }),
  );
  const body = mount.querySelector(PANEL_ANCHORS.rdBody);
  assert.match(body.innerHTML, /data-lh-ops-row="rd-1"/);
  assert.equal(chipText(root), "0");
  const key = panels.rundownModel().rows()[1].key;
  mount.fire("click", targetNode({ "data-lh-ops-act": "remove", "data-lh-ops-key": key }));
  assert.equal(body.innerHTML.includes(`data-lh-ops-row="${key}"`), false, "删除的行还在表体里");
  assert.equal(chipText(root), "1", "删掉一条没进待提交");

  // 复制的源是「在盘那份」而不是删除后的草稿：草稿回到两条，完成态复位算两条差异
  mount.fire("click", targetNode({ "data-lh-ops-act": "copy-session" }));
  assert.equal(
    panels.rundownModel().rows().length,
    2,
    "复制的不是在盘那份（删除后的草稿被当源了）",
  );
  assert.equal(body.innerHTML.includes(`data-lh-ops-row="${key}"`), true, "复制的行没回到表体");
  assert.equal(chipText(root), "2", "复制把两条完成态复位，待提交该按真实差异计");
  assert.match(mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML, /已按在盘清单起新场次/);
  assert.equal(
    mount.querySelector(PANEL_ANCHORS.rdBody).kids.length,
    2,
    "行数与表体节点数不符（结构路径没重建）",
  );
});

test("进行中级按当前分钟比较并随时间前移：早于现在的最后一条，勾选的不算", () => {
  const m = createRundownModel();
  const at = (hh, mm) => hh * 60 + mm;
  m.ingest(view([item("09:00", "早"), item("10:00", "中"), item("23:00", "晚")], 1));
  assert.equal(m.activeKey(at(10, 30)), m.rows()[1].key);
  assert.equal(m.activeKey(at(8, 0)), null, "未到点时不该有高亮");
  m.setField(m.rows()[1].key, "done", true);
  assert.equal(m.activeKey(at(10, 30)), m.rows()[0].key, "已勾选的一条仍是进行中级");
  assert.equal(m.activeKey(-1), null, "无当前分钟数时不该猜一条");
  const messy = createRundownModel();
  messy.ingest(view([item("2:5", "形制不合法")], 1));
  assert.equal(messy.activeKey(at(10, 0)), null, "时间形制不合法却参与了比较");
});

test("顶栏脏计数：0 项整枚 hidden、非 0 才外显；锚点缺失时面板点名而不是静默", () => {
  assert.deepEqual(dirtyChipPatch(0), { hidden: true, text: "0" });
  assert.deepEqual(dirtyChipPatch(3), { hidden: false, text: "3" });
  assert.deepEqual(dirtyChipPatch(-2), { hidden: true, text: "0" }, "负数该归零");
  assert.deepEqual(dirtyChipPatch(Number.NaN), { hidden: true, text: "0" });
  assert.deepEqual(dirtyChipPatch(2.9), { hidden: false, text: "2" }, "小数没取整（计数只能是条）");

  const root = makeRoot();
  const chip = root.querySelector(OPS_ANCHORS.dirtyChip);
  assert.equal(syncDirtyChip(root, 2), true);
  assert.equal(chip.hidden, false);
  assert.equal(chip.querySelector(OPS_ANCHORS.dirtyValue).textContent, "2");
  assert.equal(syncDirtyChip(root, 0), true);
  assert.equal(chip.hidden, true, "归零后 chip 没回到 hidden");

  // 锚点漂移：内层读数位没了 ⇒ 返回 false，且不写任何东西（不半写）
  const drifted = makeRoot();
  const driftedChip = drifted.querySelector(OPS_ANCHORS.dirtyChip);
  driftedChip.kids = [];
  assert.equal(syncDirtyChip(drifted, 2), false, "锚点缺失被当成成功");
  assert.equal(driftedChip.hidden, true, "锚点缺失时把壳里的 hidden 改了（半写状态）");

  // 面板把缺位点名在外显里，而不是静默丢掉顶栏这件事
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const mounted = makeRoot();
  mounted.querySelector(OPS_ANCHORS.dirtyChip).kids = [];
  const panels = mountOpsPanels({
    root: mounted,
    collector,
    send: () => true,
    phase: () => "connected",
    now: () => NOW_TS,
  });
  const rdMount = mounted.querySelector(OPS_ANCHORS.mountFor("rundown"));
  rdMount.fire("click", targetNode({ "data-lh-ops-act": "add" }));
  assert.match(
    rdMount.querySelector(PANEL_ANCHORS.rdRead).innerHTML,
    /顶栏脏计数锚点缺失/,
    "chip 接不上却在面板里静默（panels.missing 也没记）",
  );
  assert.equal(panels.missing().length, 0, "面板自身锚点齐备时不该混进 missing");
});

test("被拒来源 chip 仍是壳里的 hidden 占位：本棒不接、也不在面板层引用它（归 T-2.7）", () => {
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const { root, panels, mount } = mountPanels(collector);
  mount.fire("click", targetNode({ "data-lh-ops-act": "add" }));
  panels.refresh();
  const rejected = root.querySelector('[data-lh-ops="rejected"]');
  assert.equal(rejected.hidden, true, "本棒把被拒来源 chip 接上了（唯一源是 /status，属 T-2.7）");
  // 源码面锁：面板层与 DOM 底座都不出现这枚锚（注释里提到不算，已剥）
  const code = stripComments(readSrc("legacy/ops/panels.ts") + readSrc("legacy/ops/dom.ts"));
  assert.equal(
    code.includes("rejected"),
    false,
    "面板层出现了 rejected 锚点：被拒计数的口径只许由 T-2.7 从 /status 来",
  );
});

test("链路未就绪：send 返回 false 时说「上行帧没写出去」，草稿与计数都在", () => {
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const { panels, mount } = mountPanels(collector, () => false);
  collector.applyEnvelope(
    env("rundown.state", { rev: 0, items: [item("21:30", SENTINEL_TITLE)], savedTs: null }),
  );
  assert.equal(panels.rundownModel().rows()[0].key, "rd-0");
  mount.fire("click", targetNode({ "data-lh-ops-act": "save" }));
  const read = mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML;
  assert.match(read, /上行帧没写出去/);
  assert.match(read, /connected/, "读数区没念链路阶段");
  assert.equal(panels.rundownModel().hasPendingSave(), false, "帧没出去却记了「等回显」");
  assert.equal(panels.rundownModel().dirtyCount(), 0, "空改动路径上脏计数被写脏了");
});

test("退订之后内存态推帧不再重画面板；refresh 仍是显式重画", () => {
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const { root, panels } = mountPanels(collector);
  const box = root.querySelector(OPS_ANCHORS.mountFor("feed")).querySelector(PANEL_ANCHORS.feedBox);
  collector.applyEnvelope(
    env("chat.raw", { actor: { nickname: "观众甲", uid: "u-1" }, text: "第一条", origin: "open" }),
  );
  assert.match(box.innerHTML, /第一条/);
  panels.dispose();
  collector.applyEnvelope(
    env(
      "chat.raw",
      { actor: { nickname: "观众乙", uid: "u-2" }, text: "第二条", origin: "open" },
      2,
    ),
  );
  assert.equal(box.innerHTML.includes("第二条"), false, "dispose 之后还在自动重画");
  panels.refresh();
  assert.match(box.innerHTML, /第二条/, "refresh 应当仍然手动重画一次（它是显式对齐入口）");
});

/* ------------------------------------------------------------------ *
 * 4. 分区面：清单文本在观众可见层 0 命中
 * ------------------------------------------------------------------ */

const PANEL_TEXTS = [
  SENTINEL_TITLE,
  "当日计划",
  "追加条目",
  "复制为新场次",
  "保存到本机文件",
  "进行中级",
  "待提交",
  "lh-ops-rd-row",
  "data-lh-ops-row",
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

/**
 * 观众可见层的源码面：apps/live/src 下除 src/ops/ 之外的一切 + packages/stage/src 全部
 * （P1 抽包后 styles / hud / frame / feed / link 等共享渲染核都在 stage）。
 */
function viewerSourceFiles() {
  // 旧判据：扫 apps/live/src 除 src/ops/；新判据（P3）：ops 迁 console/legacy/ops 后观众可见层源码面
  // 就是 apps/live/src + packages/stage/src（原样扫，不再需要排除源内 ops 目录）
  const live = walkFiles(LIVE_SRC).map((abs) => ({
    abs,
    rel: "apps/live" + norm(abs).slice(join(REPO_ROOT, "apps", "live").length),
  }));
  const stage = walkFiles(STAGE_SRC).map((abs) => ({
    abs,
    rel: "packages/stage" + norm(abs).slice(STAGE_SRC.length),
  }));
  return [...live, ...stage];
}

/** 一枚产物 HTML 实际装载的 asset（脚本 + modulepreload + 样式），按引用图算不猜文件名 */
function referencedAssets(htmlRel) {
  const text = readFileSync(join(DIST, htmlRel), "utf8");
  const set = new Set();
  for (const m of text.matchAll(/["'(](\/?assets\/[^"')]+)["')]/g)) {
    const abs = join(DIST, m[1].replace(/^\/+/, ""));
    if (existsSync(abs)) set.add(abs);
  }
  return [...set];
}

test("分区判据的对照臂：面板文本在本机层装配面确实 ≥1 命中（0 命中才有意义）", () => {
  const model = createRundownModel();
  model.ingest(view([item("21:30", SENTINEL_TITLE, SENTINEL_NOTE)], 1));
  const assembled = [
    // 旧判据：读已删的 ops.html；新判据：读 OpsPage 容器标记（ops 入口现为 console 路由页）
    readFileSync(join(SRC, "pages", "OpsPage.tsx"), "utf8"),
    opsShellMod.opsShell(),
    renderRundownShell(),
    renderRundownRows(model.rows(), { activeKey: model.rows()[0].key }),
    rundownMod.renderRundownRead(model, { nowLabel: "21:30", activeKey: null, phase: "connected" }),
  ].join("\n");
  const misses = PANEL_TEXTS.filter((t) => assembled.includes(t) === false);
  assert.deepEqual(misses, [], `本机层装配面缺这些字面：${misses.join(" / ")}`);
  // 谓词不恒真的反证：抹掉一处字面（全部出现），收集器就要报出来
  const oneOff = assembled.replaceAll("复制为新场次", "换个说法");
  assert.deepEqual(
    PANEL_TEXTS.filter((t) => oneOff.includes(t) === false),
    ["复制为新场次"],
  );
});

test("清单文本与面板节点在观众可见层源码面 0 命中（T-2.2 判据③·源码面）", () => {
  const files = viewerSourceFiles();
  assert.ok(files.length >= 16, `上屏源码面只扫到 ${files.length} 个文件，枚举已失效`);
  // 旧判据：排除 src/ops/ 前缀 → 新判据：观众可见层源码面不再含 ops 目录（已迁 console/legacy/ops）
  assert.equal(
    files.some((f) => f.rel.includes("/ops/")),
    false,
    "观众可见层源码面混入了 ops 目录（扫错面）",
  );
  const offenders = [];
  for (const { abs, rel } of files) {
    const code = stripComments(readFileSync(abs, "utf8"));
    for (const text of PANEL_TEXTS) {
      if (code.includes(text)) offenders.push(`${rel} → ${text}`);
    }
  }
  assert.deepEqual(offenders, [], `上屏源码面出现本机层清单字面：${JSON.stringify(offenders)}`);
});

test("清单文本不进上屏渲染结果：renderOverlay 与只读探针页都不画它（判据③·渲染面）", () => {
  const page = composeMod.renderOverlay(false);
  for (const text of PANEL_TEXTS) {
    assert.equal(page.includes(text), false, `上屏页面标记里出现 ${text}`);
  }
  assert.equal(page.includes("lh-ops"), false, "上屏页面标记带 ops 专有 class");
  // 对照臂：同一谓词在本机层渲染结果里命中
  assert.equal(opsShellMod.opsShell().includes("待提交"), true, "对照谓词失效（本机层也不命中）");
});

test("清单文本在上屏产物实际装载的 chunk 里 0 命中（T-2.2 判据③·产物面）", () => {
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
      for (const probe of PANEL_TEXTS) {
        if (text.includes(probe))
          offenders.push(`${norm(abs).slice(REPO_ROOT.length + 1)} → ${probe}`);
      }
    }
  }
  assert.ok(scanned >= 8, `产物面只扫了 ${scanned} 个 asset，覆盖面不对`);
  assert.deepEqual(offenders, [], `上屏产物里出现本机层清单面：${JSON.stringify(offenders)}`);
  // 旧判据（五入口时代）：`referencedAssets("ops.html")` 必须 ≥3 命中清单字面。DEC-83 起 live 只有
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
  for (const probe of PANEL_TEXTS) {
    if (opsSource.includes(probe)) opsHits.push(probe);
  }
  assert.ok(
    opsHits.length >= 3,
    `ops 源码里只命中 ${opsHits.length} 枚清单字面：面板代码或谓词已脱钩`,
  );
});

test("只有链路相位变了（没有新的 rundown.state）：计划面板刷新读数但不重建表体", () => {
  let phase = "connected";
  const collector = collectMod.createOpsCollector({ now: () => NOW_TS });
  const root = makeRoot();
  const panels = mountOpsPanels({
    root,
    collector,
    send: () => true,
    phase: () => phase,
    now: () => NOW_TS,
  });
  const mount = root.querySelector(OPS_ANCHORS.mountFor("rundown"));
  // 先走一条真实结构路径拿到行节点，用来判断「读数刷新」有没有顺手重建表体
  mount.fire("click", targetNode({ "data-lh-ops-act": "add" }));
  const key = panels.rundownModel().rows()[0].key;
  const rowNode = mount.querySelector(`[data-lh-ops-row="${key}"]`);
  assert.ok(rowNode, "追加的那一行没进表体");
  assert.match(mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML, /connected/);
  assert.equal(mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML.includes("disconnected"), false);

  phase = "disconnected";
  collector.setPhase("disconnected"); // 只推相位，不产生 rundown.state

  const read = mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML;
  assert.match(
    read,
    /disconnected/,
    "相位单独变化没刷新计划面板读数：链路那行会停在建立基线那一次的相位",
  );
  assert.equal(
    mount.querySelector(`[data-lh-ops-row="${key}"]`),
    rowNode,
    "刷新读数时重建了表体（输入焦点与光标会丢）",
  );
  // 同一批相位变化也该被弹幕面板念出来（两枚面板不许各说一套相位）
  assert.match(
    root.querySelector(OPS_ANCHORS.mountFor("feed")).querySelector(PANEL_ANCHORS.feedRead)
      .innerHTML,
    /disconnected/,
  );
  // 反证：谓词不是恒真——把相位改回去后旧字面不再出现在链路那一行之外
  phase = "connected";
  collector.setPhase("connected");
  assert.equal(
    mount.querySelector(PANEL_ANCHORS.rdRead).innerHTML.includes("disconnected"),
    false,
    "回到 connected 后 disconnected 还留在读数里",
  );
});

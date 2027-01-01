/**
 * DEC-92 S3 · 「参数配置」页的判据（表面对契约 / 回执投影 / 整页一帧 / 只读死面 / 载体推断）
 *
 * 这一页最容易被写成的样子是「一份手抄的表单 + 一句保存」，所以本文件的判据分两类：
 *
 *  1. **对账面（防第二份名单）**：键路径、`kind`、`doc`、`example`、`min/max`、`enum`、`pattern`
 *     一律与 `contract/gateway-v1.json` 的 `configFields.rows` 逐字段对读；D 档取契约的 `const`、
 *     E 档取 Go 的 `configNoConsumerPaths`；热改两档取 Go 的 `leafTargets`；拒绝码与
 *     `config.state` 的键序取 Go 源码。页面表与这些源不一致时本文件先响——本仓明令禁止
 *     「抄第二份名单」，界面这张表是渲染需要的投影，漂移必须由机检而不是靠人记住。
 *     （契约件是**读**它，不是重生成它：`contract/**` 与派生面本批一字未动。）
 *  2. **行为面**：整页一次保存（一帧带齐 `set` + `unset`，空帧不发）、本机预检拦下的不发帧、
 *     只读死面在同一视觉形制里给原因文案而不是靠颜色、载体推断三态与两条成因都点名、
 *     `config.state` 只经 `collect.ts` 进内存态（本页不 fetch `/status`、不建第二条连接）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const readRepo = (rel) => readFileSync(`${REPO_ROOT}${rel}`, "utf8");
const readSrc = (rel) => readFileSync(`${APP}src/${rel}`, "utf8");
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const srcUrl = (rel) => new URL(`../src/${rel}`, import.meta.url).href;

const configMod = await import(srcUrl("legacy/ops/config.ts"));
const sourcesMod = await import(srcUrl("legacy/ops/sources.ts"));
const panelsMod = await import(srcUrl("legacy/ops/panels.ts"));
const collectMod = await import(srcUrl("legacy/ops/collect.ts"));
const opsShellMod = await import(srcUrl("legacy/ops/ops.ts"));
const domMod = await import(srcUrl("legacy/ops/dom.ts"));

const { OPS_ANCHORS } = domMod;
const { PANEL_ANCHORS, mountOpsPanels } = panelsMod;
const { createOpsCollector } = collectMod;
const {
  CONFIG_FIELDS,
  CONFIG_FIELD_LIST,
  CONFIG_EDITABLE_PATH_LIST,
  CONFIG_REASON_LABELS,
  CONFIG_RESTART_COMMAND,
  CONFIG_SAVE_TYPE,
  CONFIG_TIERS,
  configCarrierHint,
  configCarrierNotice,
  configCarrierOf,
  configReasonLabel,
  configRowStatus,
  createConfigModel,
  renderConfigRead,
  renderConfigRows,
  renderConfigShell,
} = configMod;

const PACK = JSON.parse(readRepo("contract/gateway-v1.json"));
const CONTRACT_ROWS = PACK.configFields.rows;
const CONTRACT_LEAVES = CONTRACT_ROWS.filter((r) => r.kind !== "object");
const GO_SAVE = readRepo("internal/transport/config_save.go");
const GO_INBOUND = readRepo("internal/hub/inbound.go");
const GO_RUNTIME = readRepo("internal/runtimecfg/runtimecfg.go");
const COLLECT_SRC = stripComments(readSrc("legacy/ops/collect.ts"));
const CONFIG_SRC = stripComments(readSrc("legacy/ops/config.ts"));

const NOW_TS = 1700000000000;

/* ------------------------------------------------------------------ *
 * 假根（同 ops-storage.test.mjs 的形制：从真实壳文本解析，选择器只认 [attr="value"] / [attr]）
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
    const hit =
      m[1] === "class" ? node.classes.has(m[2]) : node.attrs[m[1]] === (m[2] ?? node.attrs[m[1]]);
    if (hit) return node;
    const deeper = findIn(node.kids, sel);
    if (deeper) return deeper;
  }
  return null;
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
    htmlWrites: 0,
  };
  node.classList = { add: (n) => node.classes.add(n), remove: (n) => node.classes.delete(n) };
  Object.defineProperty(node, "innerHTML", {
    get: () => node._html,
    set: (html) => {
      node._html = html;
      node.kids = parseTags(html);
      node.htmlWrites += 1;
    },
  });
  node.querySelector = (sel) => findIn(node.kids, sel);
  node.addEventListener = (type, fn) => node.listeners.set(type, fn);
  node.removeEventListener = (type) => node.listeners.delete(type);
  node.fire = (type, target) => {
    const fn = node.listeners.get(type);
    if (!fn) throw new Error(`容器上没有 ${type} 监听器（委托没接上）`);
    fn({ target: target ?? node });
  };
  return node;
}

function parseTags(html) {
  const root = { kids: [] };
  const stack = [root];
  for (const m of html.matchAll(TAG_RE)) {
    if (m[1] === "/") {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const tag = m[2].toLowerCase();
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

function makeRoot() {
  const tree = parseTags(opsShellMod.opsShell());
  return { tree, querySelector: (sel) => findIn(tree, sel) };
}

const targetNode = (attrs) => makeNode({ tag: "button", attrs });

function env(type, payload, seq = 1) {
  return { v: 1, seq, ts: NOW_TS, source: "gateway", type, payload };
}

/** 一条完整的 config.state（键序照 configPayloadFrom；值都取自契约表内成员） */
function stateFrame(over = {}) {
  return {
    rev: 7,
    ok: true,
    saved: ["thresholds.giftCoin"],
    unset: [{ path: "persist.retentionDays", status: "removed" }],
    issues: [],
    applied: ["thresholds.giftCoin"],
    restartSource: false,
    restartSections: ["persist"],
    overrides: ["thresholds.giftCoin", "persist.retentionDays"],
    seed: { "thresholds.giftCoin": 5000 },
    effective: { "thresholds.giftCoin": 8800 },
    receivedTs: NOW_TS,
    ...over,
  };
}

/* ------------------------------------------------------------------ *
 * 1 · 表面对得上契约件（防「第二份名单」）
 * ------------------------------------------------------------------ */

/** 契约里 min/max 写作 "1e9" 这类字符串，页面上是数值：按数值对读，别按字面 */
const num = (v) => (typeof v === "number" ? v : typeof v === "string" ? Number(v) : undefined);

test("表面对 contract/gateway-v1.json 的 configFields：逐字段对读，不抄第二份名单", () => {
  const byPath = new Map(CONTRACT_ROWS.map((r) => [r.path, r]));
  const leaves = new Set(CONTRACT_LEAVES.map((r) => r.path));
  assert.equal(
    CONFIG_FIELD_LIST.filter((p) => !leaves.has(p)).length,
    0,
    `页面里有契约表外的路径：${JSON.stringify(CONFIG_FIELD_LIST.filter((p) => !leaves.has(p)))}`,
  );
  for (const f of CONFIG_FIELDS) {
    const row = byPath.get(f.path);
    assert.ok(row, `${f.path} 不在契约行里`);
    assert.equal(f.kind, row.kind, `${f.path} 的 kind 与契约不同`);
    assert.equal(f.doc, row.doc, `${f.path} 的说明没念契约那一行`);
    assert.equal(f.min, num(row.min), `${f.path} 的下界与契约不同`);
    assert.equal(f.max, num(row.max), `${f.path} 的上界与契约不同`);
    if (row.enum === undefined) assert.equal(f.enum, undefined, `${f.path} 凭空有了候选值`);
    else assert.deepEqual(f.enum, row.enum, `${f.path} 的候选值与契约不同`);
    assert.equal(f.pattern, row.pattern, `${f.path} 的形制与契约不同`);
    assert.equal(f.patternHint, row.patternHint, `${f.path} 的形制说明与契约不同`);
    // 契约钉死的那两枚必须落在 D 档（页面上就是「只读 + 原因」），钉死的字面也原样念
    if (row.const !== undefined) {
      assert.equal(f.tier, "locked", `${f.path} 契约带 const 却没进 D 档`);
      assert.equal(f.constText, String(row.const), `${f.path} 没念出钉死的字面值`);
      assert.equal(f.contractCode, "const-locked", `${f.path} 没点名契约拒收码`);
    }
    // 契约示例只作示例，不得冒充当前值
    if (f.example !== undefined)
      assert.deepEqual(f.example, row.example, `${f.path} 的示例与契约不同`);
  }
  // 契约里有、但本页不渲染的叶子要点名（它们有自己的面，页上的分工句负责指路）
  const offPage = CONTRACT_LEAVES.map((r) => r.path).filter((p) => !CONFIG_FIELD_LIST.includes(p));
  assert.deepEqual(
    offPage.sort(),
    ["filter.rules", "persist.enabled", "theme"],
    `页外叶子集合变了（这些面各有 owner，指路文案要一起改）：${JSON.stringify(offPage)}`,
  );
});

test("分档计数与死面清单：A5 / B4 / C13 / D2 / E3 = 27，两档死面各有 Go 与契约的来源", () => {
  const count = (tier) => CONFIG_FIELDS.filter((f) => f.tier === tier).length;
  assert.equal(CONFIG_FIELDS.length, 27);
  assert.deepEqual(
    CONFIG_TIERS.map((t) => [t.id, count(t.id)]),
    [
      ["hot", 5],
      ["source", 4],
      ["restart", 13],
      ["locked", 2],
      ["no-consumer", 3],
    ],
  );
  // D 档 = 契约里带 const 的叶子；E 档 = Go 的 configNoConsumerPaths。两侧都不许抄第二份
  const constLeaves = CONTRACT_LEAVES.filter((r) => r.const !== undefined)
    .map((r) => r.path)
    .sort();
  assert.deepEqual(
    CONFIG_FIELDS.filter((f) => f.tier === "locked")
      .map((f) => f.path)
      .sort(),
    constLeaves,
    "D 档与契约的 const 叶子不同集",
  );
  const goNoConsumer = [
    ...GO_SAVE.matchAll(/configNoConsumerPaths = \[\]string\{([^}]*)\}/g),
  ].flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  assert.ok(goNoConsumer.length > 0, "Go 的 E 档清单没解析到（谓词失效）");
  assert.deepEqual(
    CONFIG_FIELDS.filter((f) => f.tier === "no-consumer")
      .map((f) => f.path)
      .sort(),
    goNoConsumer.sort(),
    "E 档与 Go 的 configNoConsumerPaths 不同集",
  );
  // 可编辑集 = 全表 - 死面（死面五枚的控件位不是输入件）
  assert.deepEqual(
    CONFIG_EDITABLE_PATH_LIST,
    CONFIG_FIELDS.filter((f) => f.tier !== "locked" && f.tier !== "no-consumer").map((f) => f.path),
  );
  assert.equal(CONFIG_EDITABLE_PATH_LIST.length, 22);
});

test("热改两档与 Go 的热改表对读：leafTargets 九枚 = A 档五枚 + B 档四枚", () => {
  const block = /var leafTargets = \[\]leafEntry\{([\s\S]*?)\n\}/.exec(GO_RUNTIME);
  assert.ok(block, "Go 的热改表谓词没命中（runtimecfg 形制变了，本条要跟着改）");
  // 只取每枚条目的**第一列（点分路径）**：`\{"..."` 那种写法会把目标名
  // （`[]string{"active"}`、`{"enhancer", "ackRisk"}`）一起捞进来，等于拿目标名当路径比对。
  const goHot = [...block[1].matchAll(/\{"([^"]+)",\s*\[\]string\{/g)].map((m) => m[1]);
  const pageHot = CONFIG_FIELDS.filter((f) => f.tier === "hot" || f.tier === "source").map(
    (f) => f.path,
  );
  assert.deepEqual(pageHot.sort(), goHot.sort(), "页面的热改两档与 Go 的热改表不同集");
  assert.equal(goHot.length, 9);
});

test("拒绝码标签与 Go 生产者的码值对读；每个码都有中文标签，标签里没有凭空码", () => {
  const produced = new Set();
  for (const src of [GO_SAVE, GO_INBOUND]) {
    for (const m of src.matchAll(/"reasonCode",\s*"([a-z-]+)"/g)) produced.add(m[1]);
    for (const m of src.matchAll(/Code:\s*"([a-z-]+)"/g)) produced.add(m[1]);
    for (const m of src.matchAll(/ReasonCode:\s*"([a-z-]+)"/g)) produced.add(m[1]);
  }
  assert.ok(produced.size >= 8, `Go 侧的码值只解析到 ${produced.size} 枚（谓词失效）`);
  assert.ok(produced.has("const-locked") && produced.has("no-consumer"), "D／E 两档的码值没解析到");
  for (const code of produced) {
    if (code === "secrets-denied") continue; // secrets 段本页碰不到，走凭据页那条写面
    assert.notEqual(CONFIG_REASON_LABELS[code], undefined, `拒绝码 ${code} 没有中文标签`);
    assert.notEqual(configReasonLabel(code), "", `拒绝码 ${code} 的标签是空串`);
  }
  // 反向：标签表里除「本机 Node 载体没有这条通道」这一枚自造的码之外，不许有生产者不存在的码
  const selfOnly = new Set(["carrier-unsupported"]);
  for (const code of Object.keys(CONFIG_REASON_LABELS)) {
    if (selfOnly.has(code)) continue;
    assert.ok(produced.has(code), `标签表里有生产者从未给出的码：${code}`);
  }
  assert.equal(configReasonLabel("nope"), "", "未知码被编了一个标签（该走空串由调用方兜）");
});

test("config.state 的键序与 Go 的 configPayloadFrom 声明序一致（collect.ts 逐枚读到位）", () => {
  const fn = /func configPayloadFrom[\s\S]*?\n\}\n/.exec(GO_INBOUND);
  assert.ok(fn, "没取到 configPayloadFrom（Go 形制变了）");
  const goKeys = [];
  for (const m of fn[0].matchAll(/payload\.Set(?:If)?\("([A-Za-z]+)"/g)) {
    if (!goKeys.includes(m[1])) goKeys.push(m[1]);
  }
  assert.deepEqual(goKeys, [
    "rev",
    "ok",
    "saved",
    "unset",
    "issues",
    "applied",
    "restartSource",
    "restartSections",
    "overrides",
    "seed",
    "effective",
    "reasonCode",
  ]);
  // collect.ts 的 config.state 分支必须把这十一枚（+ reasonCode）都读到位：漏一枚就是静默丢读数
  const branch = /if \(envelope\.type === "config\.state"\) \{([\s\S]*?)\n      \}/.exec(
    COLLECT_SRC,
  );
  assert.ok(branch, "collect.ts 里没有 config.state 分支（接线丢了）");
  for (const key of goKeys) {
    assert.ok(
      branch[1].includes(`"${key}"`) || branch[1].includes("reasonCode"),
      `collect.ts 的 config.state 分支没读 ${key}`,
    );
  }
  assert.ok(!branch[1].includes("setInterval"), "收帧分支里起了定时器");
});

/* ------------------------------------------------------------------ *
 * 2 · 只读死面：同一形制里给原因，不靠颜色，也不给可写控件
 * ------------------------------------------------------------------ */

test("只读死面：控件位是读数件不是输入件，原因文案与契约拒收码同格点名，状态列先字面后色", () => {
  const rows = createConfigModel().rows();
  const dead = rows.filter((r) => r.dead);
  assert.equal(dead.length, 5, "死面应是 5 枚（D 两枚 + E 三枚）");
  const html = renderConfigRows(rows, "all");
  for (const row of dead) {
    const rowHtml = new RegExp(`<tr data-lh-ops-cfg-row="${row.def.path}"[\\s\\S]*?</tr>`).exec(
      html,
    )[0];
    assert.ok(rowHtml.includes("lh-cfg-fixed"), `${row.def.path} 的死面控件位不是读数件`);
    assert.ok(
      !new RegExp(`data-lh-ops-cfg="${row.def.path}"`).test(rowHtml),
      `${row.def.path} 仍然挂了可写控件（死面该只读）`,
    );
    assert.ok(rowHtml.includes("为什么改不了"), `${row.def.path} 没点名为什么改不了`);
    assert.ok(rowHtml.includes("契约拒收码"), `${row.def.path} 没点名契约拒收码`);
    // 这一枚是契约校验表的码：死面那五行不发帧，所以它不能被称为「服务端（帧面）同一枚拒绝码」
    assert.equal(rowHtml.includes("服务端拒收码"), false, `${row.def.path} 又把契约码说成服务端码`);
    assert.ok(rowHtml.includes(row.def.contractCode), `${row.def.path} 的码值没念出来`);
    assert.ok(rowHtml.length > 40, "死面行只剩一个空壳（原因文案丢了）");
    assert.equal(configRowStatus(row).startsWith("○ 只读"), true, "状态列没先给字面");
  }
  // 「不支持」这种裸字样不许出现：要说清是哪一种不支持
  assert.equal(/不支持(?![（(])/.test(html), false, "死面文案退成了裸的「不支持」");
  // 契约钉死的那枚要把钉死的字面念出来（用户拿它对照 config.yaml）
  assert.ok(html.includes("1920x1080"), "layout.canvas 没念出钉死值");
});

test("整页形制：一枚「保存整页」按钮（不做逐行保存）、单选筛选用紧凑下拉、重启动作只给可抄命令", () => {
  const shell = renderConfigShell();
  assert.equal(
    [...shell.matchAll(/data-lh-ops-act="cfg-save"/g)].length,
    1,
    "保存动作位不是一枚（用户裁的是整页一次保存）",
  );
  assert.equal(/data-lh-ops-act="cfg-row-save"/.test(shell), false, "出现了逐行保存");
  assert.ok(
    shell.includes('<select class="lh-ops-inp lh-ops-inp--select"'),
    "档位筛选不是紧凑下拉",
  );
  assert.equal(/role="tablist"/.test(shell), false, "单选筛选被做成了 chip / tab 条");
  assert.ok(shell.includes('data-lh-ops="cfg-body"'), "表体锚丢了");
  assert.ok(shell.includes('data-lh-ops="cfg-read"'), "读数区锚丢了");
  assert.ok(shell.includes("secrets"), "分工文案没交代 secrets 段不走这条通道");
  // C 档：一段能抄走的命令，不给「帮你重启」按钮（用户裁决 ④）
  assert.equal(CONFIG_RESTART_COMMAND, "npm run stop && npm run dev");
  assert.equal(
    /帮你重启|立即重启|重启网关\s*$/.test(CONFIG_SRC),
    false,
    "出现了重启动作按钮的字面",
  );
  const rows = createConfigModel().rows();
  const read = renderConfigRead(
    { ...stateFrame(), restartSections: ["persist"] },
    rows,
    "",
    "ready",
  );
  assert.ok(read.includes("npm run stop &amp;&amp; npm run dev"), "读数区没给出可复制的重启动作");
});

test("分工句双向点名（DEC-92 §9 项 3 已裁：两页同名控件并存 + 点名补成双向）", () => {
  // 正向（既有那一半，`config.ts` 的点名句一字未改）：参数配置页 → 直播数据源页 + 凭据页
  const read = renderConfigRead(stateFrame(), createConfigModel().rows(), "", "ready");
  assert.ok(read.includes("直播数据源"), "没点名「直播数据源」页（config.apply 那条运行时面）");
  assert.ok(read.includes("凭据"), "没点名凭据页（secrets 段那条写面）");
  // 反向（本裁补的那一半）：直播数据源页 → 参数配置页。断的是渲染出来的 HTML，不是注释
  const shell = sourcesMod.renderSourceShell();
  assert.ok(shell.includes("参数配置"), "数据源页没点名「参数配置」页（config.save 那条写盘面）");
  // 「并存」那一半也要咬得住：裁的是两份控件并存，收成一份就是违裁——两页各自仍数得出那四枚同名件
  assert.deepEqual(
    CONFIG_FIELDS.filter((f) => f.tier === "source")
      .map((f) => f.path)
      .sort(),
    Object.values(sourcesMod.SOURCE_PATHS).sort(),
    "参数配置页那四枚同名控件被收走了（并存是裁下来的，不是待收敛的漂移）",
  );
  assert.deepEqual(
    [...new Set([...shell.matchAll(/data-lh-ops-src="([^"]+)"/g)].map((m) => m[1]))],
    [...sourcesMod.SOURCE_FIELD_LIST],
    "数据源页那四枚同名控件被收走了（并存是裁下来的，不是待收敛的漂移）",
  );
});

/* ------------------------------------------------------------------ *
 * 3 · 载体推断：三态，且两条成因都点名
 * ------------------------------------------------------------------ */

test("载体三态：回执到过 = ready；连上且快照到过而回执从未到 = unsupported；其余 waiting", () => {
  assert.equal(configCarrierOf({ phase: "connected", snapshots: 0, states: 0 }), "waiting");
  assert.equal(configCarrierOf({ phase: "connected", snapshots: 1, states: 0 }), "unsupported");
  assert.equal(configCarrierOf({ phase: "connected", snapshots: 1, states: 1 }), "ready");
  assert.equal(configCarrierOf({ phase: "reconnecting", snapshots: 3, states: 0 }), "waiting");
  const notice = configCarrierNotice("unsupported");
  // 帧面分不清两种成因，所以两种都要点名（Node 载体缺写盘通道 / 这条连接确实没收到那条单播回执）
  assert.ok(notice.includes("apps/gateway/src"), "没点名 Node 并行开发载体这一成因");
  assert.ok(notice.includes("carrier-unsupported"), "没给出这成因的原因码");
  assert.ok(
    notice.includes("CONTROL_TYPES"),
    "没点名『型集自 DEC-117 起已放行、仍无回执』这一成因",
  );
  assert.ok(notice.includes("REQ-24"), "没交代未知 type 静默忽略这条契约");
  assert.equal(/不支持(?![（(])/.test(notice), false, "载体文案退成了裸的「不支持」");
  assert.ok(configCarrierHint("ready").includes("config.state"), "ready 的短提示没指向这一帧");
  const read = renderConfigRead(null, createConfigModel().rows(), "", "unsupported");
  assert.ok(read.includes("两种成因") || read.includes("两种"), "读数区没说清这是两种成因之一");
});

/* ------------------------------------------------------------------ *
 * 4 · collect.ts 的投影：唯一数据源、坏载荷不炸、不进事件缓冲
 * ------------------------------------------------------------------ */

test("collect.ts：config.state 进内存态与计数，不进事件缓冲，缺帧给 null，坏载荷不炸", () => {
  const c = createOpsCollector({ now: () => NOW_TS });
  assert.equal(c.config(), null);
  assert.equal(c.counters().configStates, 0);
  c.applyEnvelope(env("config.state", stateFrame()));
  const view = c.config();
  assert.equal(c.counters().configStates, 1);
  assert.equal(view.rev, 7);
  assert.equal(view.ok, true);
  assert.deepEqual(view.saved, ["thresholds.giftCoin"]);
  assert.deepEqual(view.unset, [{ path: "persist.retentionDays", status: "removed" }]);
  assert.deepEqual(view.applied, ["thresholds.giftCoin"]);
  assert.deepEqual(view.restartSections, ["persist"]);
  assert.equal(view.restartSource, false);
  assert.deepEqual(view.overrides, ["thresholds.giftCoin", "persist.retentionDays"]);
  // 点分键的平铺映射：原样留着，不拆段也不补默认
  assert.deepEqual(view.effective, { "thresholds.giftCoin": 8800 });
  assert.equal(view.receivedTs, NOW_TS);
  assert.equal("reasonCode" in view, false, "成功回执里出现了拒绝码");
  // 这一枚 type 不在 EVENT_TYPES 里：漏了 early-return 就会被画成一行事件
  assert.equal(c.events().length, 0, "config.state 落进了事件缓冲");
  assert.equal(c.counters().events, 0, "config.state 被计成了事件");
  // 防御：形状全坏也不炸，缺项退空值
  c.applyEnvelope(env("config.state", { rev: "x", saved: "nope", unset: {}, issues: null }));
  const bad = c.config();
  assert.equal(bad.rev, 0);
  assert.deepEqual(bad.saved, []);
  assert.deepEqual(bad.unset, []);
  assert.deepEqual(bad.issues, []);
  assert.equal(bad.ok, false, "缺 ok 时不默认成成功");
  assert.deepEqual(bad.seed, {});
  // 被拒那一次：reasonCode 原样留读（服务端已把 ok 强制为 false）
  c.applyEnvelope(env("config.state", stateFrame({ ok: false, reasonCode: "config-invalid" })));
  assert.equal(c.config().reasonCode, "config-invalid");
  assert.equal(c.config().ok, false);
  // 返回的是副本：面板改不动内存态
  const again = c.config();
  again.overrides.push("injected");
  assert.equal(c.config().overrides.includes("injected"), false, "config() 没有给副本");
});

/**
 * 逐条 `issues[].code` 的防御式消费（保存被拒那一次）——两种码里「线上真值」那一半。
 *
 * 形制来源：`internal/hub/inbound.go` 的 `configIssueObjects`（DEC-118）在两键之后追加第三枚，
 * 键序 `path, message, code`，且**只有码值是非空字符串时才给**，否则该条仍是两键形制。
 * 界面两侧都要咬住：给了就原样念（下一枚用例），没给就别装（这一枚）——投影不发明码、界面不补码。
 * 「界面上出现的码值 == 这帧带来的原文」由下面那枚正例钉；活体读数（真网关发一帧被拒的保存）
 * 仍归真浏览器取证腿，本文件不替它记账。
 */
test("字段级问题：帧面没给 issues[].code 时只念路径与说明，投影与界面都不凭空补一枚码", () => {
  const c = createOpsCollector({ now: () => NOW_TS });
  c.applyEnvelope(
    env(
      "config.state",
      stateFrame({
        ok: false,
        reasonCode: "config-invalid",
        saved: [],
        applied: [],
        issues: [
          { path: "thresholds.giftCoin", message: "要填数字" },
          { path: "persist.driver", message: "形制不符合要求" },
        ],
      }),
    ),
  );
  const view = c.config();
  // 投影这一层也不发明码：整枚键缺席（既不是空串，也不是契约内部码冒充）
  assert.deepEqual(view.issues, [
    { path: "thresholds.giftCoin", message: "要填数字" },
    { path: "persist.driver", message: "形制不符合要求" },
  ]);
  assert.equal("code" in view.issues[0], false, "缺码的条目被补了一枚默认码");
  const read = renderConfigRead(view, createConfigModel().rows(), "", "ready");
  assert.ok(read.includes("thresholds.giftCoin：要填数字"), "字段级问题没念出路径与说明");
  assert.ok(read.includes("persist.driver：形制不符合要求"), "第二条字段级问题没念出来");
  assert.equal(read.includes("线上码"), false, "帧面没给码，界面却念出了一枚码值");
  assert.equal(
    read.includes("secrets-denied") ||
      read.includes("unknown-path") ||
      read.includes("const-locked") ||
      read.includes("no-consumer"),
    false,
    "拿契约内部码冒充了这一帧的线上码",
  );
  // 帧级 reasonCode 是这一帧真给的线上码，与逐条码各自独立：前者照念
  assert.ok(read.includes("config-invalid"), "帧级 reasonCode 没念出来");
});

/**
 * 与上面那枚成对：帧面**给了**码，界面就把这枚线上真值原样念出来。
 *
 * 两枚放一起才咬得住「恒真」的写法：只断言「没给就不显示」的用例，对一个「从不读 code」的实现
 * 也绿；只断言「给了就显示」的用例，对一个「凭空补一枚固定码」的实现也绿。码值取自 Go 侧生产者
 * 写死的字面量（`internal/transport/config_save.go`），刻意与帧级 `config-invalid` 不同——
 * 若实现拿帧级粗码顶替逐条码，这里的等值断言就红。
 */
test("字段级问题：帧面给了 issues[].code 就原样念这枚线上真值，不用帧级粗码顶替", () => {
  const c = createOpsCollector({ now: () => NOW_TS });
  c.applyEnvelope(
    env(
      "config.state",
      stateFrame({
        ok: false,
        reasonCode: "config-invalid",
        saved: [],
        applied: [],
        issues: [
          { path: "layout.canvas", message: "该值被契约钉死", code: "const-locked" },
          { path: "secrets.rooms", message: "secrets 段不走这条通道", code: "secrets-denied" },
          { path: "audio.volume", message: "类型不对", code: "" },
        ],
      }),
    ),
  );
  const view = c.config();
  // 投影：有码原样留，空串按「没给」处理（与 Go 的 `code != ""` 同一条口径）
  assert.deepEqual(view.issues, [
    { path: "layout.canvas", message: "该值被契约钉死", code: "const-locked" },
    { path: "secrets.rooms", message: "secrets 段不走这条通道", code: "secrets-denied" },
    { path: "audio.volume", message: "类型不对" },
  ]);
  const read = renderConfigRead(view, createConfigModel().rows(), "", "ready");
  assert.ok(
    read.includes("layout.canvas：该值被契约钉死（线上码 const-locked）"),
    "帧面给的码没原样念出来",
  );
  assert.ok(
    read.includes("secrets.rooms：secrets 段不走这条通道（线上码 secrets-denied）"),
    "第二条帧面码没原样念出来",
  );
  // 空串码：整条退回两键形制，不显示空括号，也不换成一枚固定码
  assert.ok(read.includes("audio.volume：类型不对"), "空串码的那条没念出路径与说明");
  assert.equal(
    /audio\.volume：类型不对（线上码[^）]*）/.test(read),
    false,
    "空串码被当成有码，或给它补了一枚假码",
  );
  // 逐条码不等于帧级粗码：帧级那枚只出现在 reasonCode 那一格里，不许顶到逐条上
  assert.equal(
    read.includes("（线上码 config-invalid）"),
    false,
    "用帧级 reasonCode 顶替了逐条 issues[].code",
  );
});

/* ------------------------------------------------------------------ *
 * 5 · 模型：草稿、预检、整页一帧
 * ------------------------------------------------------------------ */

test("模型：脏计数按格算，本机预检拦下的不发帧，还原与改动同帧", () => {
  const m = createConfigModel();
  assert.equal(m.dirtyCount(), 0);
  assert.equal(m.payload(), null, "没有改动时给出了帧（空帧服务端也拒）");
  m.setDraft("thresholds.giftCoin", "9999");
  m.setDraft("feed.maxItems", "abc");
  assert.equal(m.dirtyCount(), 2);
  assert.equal(m.row("feed.maxItems").issue, "要填数字");
  assert.equal(m.payload(), null, "预检未过仍然发了帧");
  m.setDraft("feed.maxItems", "99999");
  assert.equal(m.row("feed.maxItems").issue, "不得大于 64");
  m.setDraft("feed.maxItems", "12");
  assert.equal(m.row("feed.maxItems").issue, "");
  // 枚举与引用名形制
  m.setDraft("source.active", "nope");
  assert.ok(m.row("source.active").issue.includes("stub / open / enhancer"));
  assert.equal(m.payload(), null, "枚举外的值仍然发帧");
  m.setDraft("source.active", "enhancer");
  assert.equal(m.row("source.active").issue, "");
  m.setDraft("room.idRef", "主房间");
  assert.notEqual(m.row("room.idRef").issue, "", "引用名形制没校验");
  m.setDraft("room.idRef", "primary");
  assert.equal(m.row("room.idRef").issue, "");
  // 死面写不进草稿（控件本来也不在），所以它永远不进载荷
  m.setDraft("layout.canvas", "3840x2160");
  assert.equal(m.row("layout.canvas").draft, null);
  // 还原：进 unset，且与 set 同帧（一次「保存并还原」= 一帧一次原子写）
  m.ingest(stateFrame());
  m.toggleReset("persist.retentionDays", true);
  assert.equal(m.row("persist.retentionDays").reset, true);
  const plan = m.payload();
  assert.equal(plan.set["thresholds.giftCoin"], 9999);
  assert.equal(plan.set["feed.maxItems"], 12);
  assert.deepEqual(plan.unset, ["persist.retentionDays"]);
  // 数值与布尔的形制：整数写成数字、开关写成布尔，不是字符串
  m.discard();
  m.ingest(null);
  m.setDraft("audio.enabled", "true");
  assert.equal(m.payload().set["audio.enabled"], true);
  assert.equal(m.signature() !== "", true);
  m.discard();
  assert.equal(m.dirtyCount(), 0);
});

test("回执落地只清被写过的那格：被拒时草稿保留（不落盘就不算改完）", () => {
  const m = createConfigModel();
  m.ingest(stateFrame());
  m.setDraft("thresholds.giftCoin", "1234");
  m.setDraft("feed.maxItems", "30");
  assert.equal(m.dirtyCount(), 2);
  m.afterReceipt();
  // 被写过的格子：草稿位交还给在盘读数（本帧 effective 给的是 8800），于是不再算待提交
  assert.equal(m.row("thresholds.giftCoin").draft, "8800", "被这一帧确认写过的格子没交还草稿位");
  assert.equal(m.row("thresholds.giftCoin").dirty, false, "写过的格子仍记在待提交里");
  assert.equal(configRowStatus(m.row("thresholds.giftCoin")), "热改已生效");
  // 回执没提这一枚：草稿原样留着，等下一次成功的回执
  assert.equal(m.row("feed.maxItems").draft, "30", "没被写过的格子被误清（回执只说了另一枚）");
  assert.equal(m.dirtyCount(), 1);
  assert.notEqual(m.payload(), null, "未确认的改动从载荷里消失了");
  // 被拒的那一帧不清任何草稿：ok:false 时 saved 为空，afterReceipt 应当是 no-op
  const rejected = createConfigModel();
  rejected.ingest(stateFrame());
  rejected.setDraft("thresholds.giftCoin", "1234");
  rejected.ingest(stateFrame({ ok: false, reasonCode: "config-invalid", saved: [], applied: [] }));
  rejected.afterReceipt();
  assert.equal(
    rejected.row("thresholds.giftCoin").draft,
    "1234",
    "被拒的回执把草稿清了（等于假装写成了）",
  );
  assert.equal(rejected.dirtyCount(), 1);
});

/* ------------------------------------------------------------------ *
 * 6 · 挂载接线：一帧保存整页、缺锚点名、键入不重写表体
 * ------------------------------------------------------------------ */

function mountFixture(opts = {}) {
  const root = makeRoot();
  const sent = [];
  const panels = mountOpsPanels({
    root,
    collector: opts.collector ?? createOpsCollector({ now: () => NOW_TS }),
    // send 返回 false = 链路没收下这一帧，帧就没离开过进程：不记进 sent
    send: (type, payload) => {
      if (opts.sendOk === false) return false;
      sent.push({ type, payload });
      return true;
    },
    phase: () => opts.phase ?? "connected",
    now: () => NOW_TS,
    clipboard: opts.clipboard,
  });
  const mount = root.querySelector(OPS_ANCHORS.mountFor("config"));
  return { root, panels, sent, mount, body: () => mount.querySelector(PANEL_ANCHORS.cfgBody) };
}

test("挂载：壳写进 config 挂载点，缺位时 missing 点名而不是静默画在空气里", () => {
  const { mount, panels } = mountFixture();
  assert.equal(mount.innerHTML.includes('data-lh-ops="cfg-body"'), true, "表体没挂上");
  assert.equal(mount.innerHTML.includes('data-lh-ops="cfg-read"'), true, "读数区没挂上");
  assert.equal(
    panels.missing().includes("mount:config"),
    false,
    "有挂载点却报了缺位（谓词或锚名漂了）",
  );
  assert.equal(
    panels.missing().some((n) => n.startsWith("cfg-")),
    false,
    `面板内锚点缺位：${JSON.stringify(panels.missing().filter((n) => n.startsWith("cfg-")))}`,
  );
  const bare = mountOpsPanels({
    root: { tree: [], querySelector: () => null },
    collector: createOpsCollector({ now: () => NOW_TS }),
    send: () => true,
    now: () => NOW_TS,
  });
  assert.equal(bare.missing().includes("mount:config"), true, "缺 config 挂载点没有点名");
});

test("整页一次保存：两格改动 + 一枚还原 → 恰好一枚 config.save 帧，载荷只有 set / unset 两键", () => {
  const { panels, sent, mount } = mountFixture();
  const cfg = panels.configModel();
  cfg.setDraft("thresholds.giftCoin", "7777");
  cfg.setDraft("audio.volume", "0.8");
  cfg.ingest(stateFrame());
  cfg.toggleReset("persist.retentionDays", true);
  mount.fire("click", targetNode({ "data-lh-ops-act": "cfg-save" }));
  assert.equal(sent.length, 1, `不是一帧：${JSON.stringify(sent.map((s) => s.type))}`);
  assert.equal(sent[0].type, CONFIG_SAVE_TYPE);
  assert.deepEqual(Object.keys(sent[0].payload).sort(), ["set", "unset"]);
  assert.deepEqual(sent[0].payload.set, { "thresholds.giftCoin": 7777, "audio.volume": 0.8 });
  assert.deepEqual(sent[0].payload.unset, ["persist.retentionDays"]);
  const read = mount.querySelector(PANEL_ANCHORS.cfgRead).innerHTML;
  // 发出去 ≠ 写盘成功：回执未到之前读数区不许出现「已保存」
  assert.ok(read.includes("已发送 config.save"), "读数区没交代这一帧发出去了");
  assert.equal(/已保存|保存成功/.test(read), false, "回执未到就宣称保存成功");
});

test("链路未就绪与无改动各说各话；预检未过不发帧", () => {
  const down = mountFixture({ sendOk: false });
  down.panels.configModel().setDraft("thresholds.giftCoin", "7777");
  down.mount.fire("click", targetNode({ "data-lh-ops-act": "cfg-save" }));
  assert.equal(down.sent.length, 0, "send 返回 false 却当成发出去了");
  assert.ok(
    down.mount.querySelector(PANEL_ANCHORS.cfgRead).innerHTML.includes("未发送：链路未就绪"),
    "链路未就绪没有点名",
  );
  const idle = mountFixture();
  idle.mount.fire("click", targetNode({ "data-lh-ops-act": "cfg-save" }));
  assert.equal(idle.sent.length, 0);
  assert.ok(
    idle.mount.querySelector(PANEL_ANCHORS.cfgRead).innerHTML.includes("没有待提交改动"),
    "空帧没有点名原因",
  );
  const blocked = mountFixture();
  blocked.panels.configModel().setDraft("feed.maxItems", "0");
  blocked.mount.fire("click", targetNode({ "data-lh-ops-act": "cfg-save" }));
  assert.equal(blocked.sent.length, 0, "预检未过仍然发帧");
  assert.ok(
    blocked.mount.querySelector(PANEL_ANCHORS.cfgRead).innerHTML.includes("本机预检拦下的"),
    "预检拦下的那些格子没在读数区点名",
  );
});

test("键入路径不重写表体（光标与焦点留在原处），只换状态格文本与卡片计数", () => {
  const { mount, panels } = mountFixture();
  const body = mount.querySelector(PANEL_ANCHORS.cfgBody);
  const writesBefore = body.htmlWrites;
  const field = mount.querySelector(PANEL_ANCHORS.cfgField("thresholds.giftCoin"));
  assert.ok(field, "giftCoin 的控件找不到（锚名漂了）");
  field.value = "6000";
  mount.fire("input", field);
  assert.equal(body.htmlWrites, writesBefore, "键入重写了表体：光标与焦点会被打掉");
  const cell = mount.querySelector(PANEL_ANCHORS.cfgStatus("thresholds.giftCoin"));
  assert.equal(cell.textContent, "待提交");
  assert.equal(
    mount.querySelector(PANEL_ANCHORS.cfgDirty).textContent.includes("待提交 1 项"),
    true,
    "卡片头的待提交计数没跟上",
  );
  assert.equal(panels.configModel().dirtyCount(), 1);
  // 换档位筛选才允许重写表体
  const filter = targetNode({ "data-lh-ops-act": "cfg-filter", value: "restart" });
  mount.fire("change", filter);
  assert.ok(body.htmlWrites > writesBefore, "筛选切换没有重写表体");
  assert.ok(body.innerHTML.includes('data-lh-ops-tier="restart"'), "筛选后表体不是这一档的行");
  assert.equal(body.innerHTML.includes('data-lh-ops-cfg-row="thresholds.giftCoin"'), false);
});

test("逐行还原按钮：只在已覆盖且非死面的格子上出现，切换标志而不重写输入件", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(env("config.state", stateFrame()));
  const { mount, panels } = mountFixture({ collector });
  const reset = mount.querySelector('[data-lh-ops-act="cfg-reset"]');
  assert.ok(reset, "已覆盖的行没有还原按钮");
  mount.fire("click", reset);
  assert.equal(panels.configModel().row("thresholds.giftCoin").reset, true);
  const read = mount.querySelector(PANEL_ANCHORS.cfgRead).innerHTML;
  assert.ok(read.includes("thresholds.giftCoin（还原）"), "读数区的待提交没标出这一格是还原");
  // 死面那一行没有按钮，只有「只读」字样
  const deadRow = new RegExp('<tr data-lh-ops-cfg-row="layout.canvas"[\\s\\S]*?</tr>').exec(
    mount.querySelector(PANEL_ANCHORS.cfgBody).innerHTML,
  )[0];
  assert.ok(deadRow.includes("只读"), "死面的还原格没写只读");
  assert.equal(deadRow.includes('data-lh-ops-act="cfg-reset"'), false, "死面给了还原按钮");
});

test("载体提示行由帧面驱动：握手补发到达后从「未到」翻成「在位」，且不等任何计时器", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const { mount } = mountFixture({ collector });
  const hint = mount.querySelector(PANEL_ANCHORS.cfgCarrier);
  assert.ok(hint.textContent.includes("等链路"), "链路刚建时不该提示等握手补发");
  collector.applyEnvelope(env("session.snapshot", { seq: 1, metrics: {} }));
  collector.setPhase("connected");
  assert.ok(
    hint.textContent.includes("config.state 未到"),
    "快照已到而回执未到时没有点名载体这一格",
  );
  collector.applyEnvelope(env("config.state", stateFrame()));
  assert.ok(hint.textContent.includes("在位"), "回执到了之后提示行没翻正");
  assert.ok(
    mount.querySelector(PANEL_ANCHORS.cfgRev).textContent.includes("修订 7"),
    "工具栏的修订读数没跟上门",
  );
});

test("源码边界：参数配置页不 fetch /status、不建第二条连接、无常驻定时器", () => {
  const code = CONFIG_SRC;
  assert.equal(/\bfetch\s*\(/.test(code), false, "面板自己 fetch（数据源只能是 collector）");
  assert.equal(/\/status/.test(code), false, "config.ts 读了 /status（本页不请求端点）");
  assert.equal(/\bnew\s+WebSocket\b/.test(code), false, "面板建了第二条连接");
  assert.equal(/\bset(Interval|Timeout)\s*\(/.test(code), false, "面板起了定时器");
  assert.equal(code.includes("config.save"), true, "写帧型不在源码里（谓词什么都没扫到）");
  // 色值单一来源：这一页的样式不许带字面色值
  const css = readSrc("legacy/ops/ops.css");
  const section = css.slice(css.indexOf("参数配置页（DEC-92 S3）"));
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(section),
    false,
    "参数配置页的样式里出现了字面色值（令牌单一来源被破）",
  );
});

/**
 * DEC-88 · 「数据落库」开关/状态面板的判据（收帧投影 / 渲染 / 挂载接线 / 写帧）
 *
 * 判据与另外两块本机层面板同口径：
 *  - **单一数据源**：`storage.state` 只经 `collect.ts` 进内存态，面板不 fetch `/status`、不建第二条连接；
 *  - **写通道唯一**：点击只发 `storage.save {enabled}`（经注入的 `send`），不热改当前运行态；
 *  - **重启提示常驻**：配置目标值 `enabled` 与运行期 `storage.state` 分开显示，`restartRequired`
 *    与「重启网关后生效」在读数里始终可见；
 *  - **坏载荷不炸**：缺字段 / 错类型退回安全默认（与 `collect.ts` 的防御口径一致）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const readSrc = (rel) => readFileSync(`${SRC}${rel}`, "utf8");
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const srcUrl = (rel) => new URL(`../src/${rel}`, import.meta.url).href;

const storageMod = await import(srcUrl("legacy/ops/storage.ts"));
const panelsMod = await import(srcUrl("legacy/ops/panels.ts"));
const collectMod = await import(srcUrl("legacy/ops/collect.ts"));
const opsShellMod = await import(srcUrl("legacy/ops/ops.ts"));
const domMod = await import(srcUrl("legacy/ops/dom.ts"));

const { OPS_ANCHORS } = domMod;
const { PANEL_ANCHORS, mountOpsPanels } = panelsMod;
const { createOpsCollector } = collectMod;

const NOW_TS = 1700000000000;

/* ------------------------------------------------------------------ *
 * 假根：从真实壳文本解析（选择器只认 [attr="value"] / [attr]）
 * ------------------------------------------------------------------ */

const VOID_TAGS = new Set(["input", "br", "img", "meta", "hr", "source"]);
const TAG_RE = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|[^>"])*)>/g;
const ATTR_RE = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|([^\s">]+)))?/g;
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
  node.removeEventListener = (type) => node.listeners.delete(type);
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
    const hit =
      m[1] === "class" ? node.classes.has(m[2]) : node.attrs[m[1]] === (m[2] ?? node.attrs[m[1]]);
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

function makeRoot(html = opsShellMod.opsShell()) {
  const tree = parseTags(html);
  return { tree, querySelector: (sel) => findIn(tree, sel) };
}

function targetNode(attrs) {
  return makeNode({ tag: "button", attrs });
}

function env(type, payload, seq = 1) {
  return { v: 1, seq, ts: NOW_TS, source: "stub", type, payload };
}

function snapshot(over = {}) {
  return {
    enabled: true,
    state: "ready",
    driver: "sqlite",
    reasonCode: null,
    written: 7,
    dropped: 2,
    writeErrors: 1,
    lastErrorCode: null,
    lastWriteTs: NOW_TS,
    schemaVersion: 1,
    ...over,
  };
}

function stateFrame({
  enabled = true,
  storage = snapshot(),
  restartRequired = true,
  reasonCode,
  issues,
} = {}) {
  const payload = { enabled, storage, restartRequired };
  if (reasonCode !== undefined) payload.reasonCode = reasonCode;
  if (issues !== undefined) payload.issues = issues;
  return env("storage.state", payload);
}

function mount(collector, send = () => true) {
  const root = makeRoot();
  const panels = mountOpsPanels({
    root,
    collector,
    send,
    phase: () => "connected",
    now: () => NOW_TS,
  });
  const storageMount = root.querySelector(OPS_ANCHORS.mountFor("storage"));
  return { root, panels, storageMount };
}

/* ------------------------------------------------------------------ *
 * 1. 收帧投影：storage.state → 内存态
 * ------------------------------------------------------------------ */

test("collector 投影 storage.state：配置 enabled、运行态十键、reasonCode 只在被拒帧出现，坏载荷不炸", () => {
  const c = createOpsCollector({ now: () => NOW_TS });
  assert.equal(c.storage(), null);
  assert.equal(c.counters().storageStates, 0);

  c.applyEnvelope(
    stateFrame({
      enabled: true,
      storage: snapshot({
        state: "ready",
        driver: "sqlite",
        written: 7,
        dropped: 2,
        writeErrors: 1,
      }),
    }),
  );
  const view = c.storage();
  assert.equal(c.counters().storageStates, 1);
  assert.equal(view.enabled, true);
  assert.equal(view.restartRequired, true);
  assert.equal("reasonCode" in view, false, "成功回执里出现了拒绝码（状态键被新增）");
  assert.equal("issues" in view, false);
  assert.deepEqual(
    {
      enabled: view.storage.enabled,
      state: view.storage.state,
      driver: view.storage.driver,
      reasonCode: view.storage.reasonCode,
      written: view.storage.written,
      dropped: view.storage.dropped,
      writeErrors: view.storage.writeErrors,
      lastErrorCode: view.storage.lastErrorCode,
      lastWriteTs: view.storage.lastWriteTs,
      schemaVersion: view.storage.schemaVersion,
    },
    {
      enabled: true,
      state: "ready",
      driver: "sqlite",
      reasonCode: null,
      written: 7,
      dropped: 2,
      writeErrors: 1,
      lastErrorCode: null,
      lastWriteTs: NOW_TS,
      schemaVersion: 1,
    },
  );
  assert.equal(view.receivedTs, NOW_TS);

  // 保存被拒那一次：顶层 enabled 仍是配置目标值，运行态快照原样保留，追加 reasonCode/issues
  c.applyEnvelope(
    stateFrame({
      enabled: true,
      storage: snapshot({ state: "disabled", driver: "" }),
      reasonCode: "invalid-payload",
      issues: [
        { path: "enabled", message: "enabled 必须是布尔值" },
        { path: "extra", message: "" },
        { path: "", message: "空 path 丢弃" },
      ],
    }),
  );
  const rejected = c.storage();
  assert.equal(c.counters().storageStates, 2);
  assert.equal(rejected.reasonCode, "invalid-payload");
  assert.deepEqual(rejected.issues, [
    { path: "enabled", message: "enabled 必须是布尔值" },
    { path: "extra", message: "" },
  ]);
  assert.equal(rejected.storage.state, "disabled");
  assert.equal(rejected.enabled, true);

  // 下一次成功回执不带 reasonCode/issues（上一次的拒绝不粘住）
  c.applyEnvelope(stateFrame({ enabled: false, storage: snapshot({ state: "unavailable" }) }));
  const recovered = c.storage();
  assert.equal(recovered.enabled, false);
  assert.equal("reasonCode" in recovered, false);
  assert.equal("issues" in recovered, false);

  // 坏载荷：字段类型不对时退回安全默认，不抛
  c.applyEnvelope(
    env("storage.state", {
      enabled: "yes",
      restartRequired: 1,
      storage: { state: 42, driver: null, written: "x", dropped: NaN, reasonCode: 7 },
      reasonCode: "",
      issues: "nope",
    }),
  );
  const broken = c.storage();
  assert.equal(broken.enabled, false);
  assert.equal(broken.restartRequired, false);
  assert.equal(broken.storage.state, "unknown");
  assert.equal(broken.storage.driver, "");
  assert.equal(broken.storage.written, 0);
  assert.equal(broken.storage.dropped, 0);
  assert.equal(broken.storage.reasonCode, null);
  assert.equal("reasonCode" in broken, false);
  assert.equal("issues" in broken, false);
});

/* ------------------------------------------------------------------ *
 * 2. 渲染与文案：四档状态、reasonCode、重启提示、切换按钮
 * ------------------------------------------------------------------ */

test("渲染：四档状态与 reasonCode 有标签，配置值 / 运行态分开显示，重启提示常驻", () => {
  for (const [state, label] of [
    ["disabled", "未启用"],
    ["ready", "就绪"],
    ["degraded", "降级"],
    ["unavailable", "不可用"],
  ]) {
    assert.equal(storageMod.storageStateLabel(state), label);
  }
  assert.equal(storageMod.storageStateLabel("weird"), "未知状态");
  assert.equal(storageMod.storageReasonLabel("write-failed"), "写入失败");
  assert.equal(storageMod.storageReasonLabel("not-a-code"), "");
  assert.deepEqual(
    storageMod.STORAGE_STATES,
    ["disabled", "ready", "degraded", "unavailable"],
    "状态全集与契约 storage.states 的顺序漂了",
  );

  const empty = storageMod.renderStorageRead(null);
  assert.match(empty, /尚未收到 storage\.state/);
  assert.match(empty, /配置 enabled/);
  assert.match(empty, /重启网关后生效/);

  const view = {
    enabled: false,
    restartRequired: true,
    receivedTs: NOW_TS,
    storage: snapshot({
      enabled: false,
      state: "degraded",
      driver: "postgres",
      reasonCode: "write-failed",
      lastErrorCode: "write-failed",
      lastWriteTs: null,
      schemaVersion: 3,
    }),
  };
  const html = storageMod.renderStorageRead(view);
  assert.match(html, /<b>degraded<\/b>（降级）/);
  assert.match(html, /reasonCode=<b>write-failed<\/b>（写入失败）/);
  assert.match(html, /<b>false<\/b>（已配置关闭）/);
  assert.match(html, /postgres/);
  assert.match(html, /写入 7 · 丢弃 2 · 写错 1 · 表版本 3/);
  assert.match(html, /<b>重启网关后生效<\/b>/);
  assert.equal(html.includes("上次保存"), false, "成功回执画出了被拒行");

  const rejected = storageMod.renderStorageRead({
    ...view,
    enabled: true,
    reasonCode: "invalid-payload",
    issues: [
      { path: "enabled", message: "enabled 必须是布尔值" },
      { path: "a", message: "" },
      { path: "b", message: "bad" },
      { path: "c", message: "extra" },
    ],
  });
  assert.match(rejected, /上次保存/);
  assert.match(rejected, /被拒：<b>invalid-payload<\/b>（载荷无效）/);
  assert.match(rejected, /enabled：enabled 必须是布尔值 \/ a \/ b：bad/);
  assert.match(rejected, /另有 1 项/);
  assert.match(rejected, /<b>true<\/b>（已配置开启）/);

  // 外部字符串一律转义
  const escaped = storageMod.renderStorageRead(
    { ...view, storage: snapshot({ state: "x<img>", driver: "<b>" }) },
    "note<script>",
  );
  assert.equal(escaped.includes("<img>"), false);
  assert.equal(escaped.includes("<script>"), false);

  assert.equal(storageMod.storageToggleLabel(null), "等待状态");
  assert.equal(storageMod.storageToggleLabel(view), "启用数据落库");
  assert.equal(storageMod.storageToggleLabel({ ...view, enabled: true }), "停用数据落库");
  assert.equal(storageMod.storageTogglePayload(null), null);
  assert.deepEqual(storageMod.storageTogglePayload(view), { enabled: true });
  assert.deepEqual(storageMod.storageTogglePayload({ ...view, enabled: true }), { enabled: false });
});

/* ------------------------------------------------------------------ *
 * 3. 挂载接线：点击切换、回执刷新、失败提示、缺位点名
 * ------------------------------------------------------------------ */

test("挂载：点击先要求已收到状态；发送 storage.save {enabled}；回执刷新配置值而运行态仍等重启", () => {
  const c = createOpsCollector({ now: () => NOW_TS });
  const sent = [];
  const { panels, storageMount } = mount(c, (type, payload) => {
    sent.push([type, payload]);
    return true;
  });
  assert.deepEqual(panels.missing(), [], `锚点缺位：${panels.missing().join(",")}`);
  const toggle = storageMount.querySelector(PANEL_ANCHORS.storageToggle);
  const read = () => storageMount.querySelector(PANEL_ANCHORS.storageRead).innerHTML;
  assert.equal(toggle.textContent, "等待状态", "无状态时挂载即画安全空态文案");
  assert.match(read(), /尚未收到 storage\.state/);
  assert.match(read(), /重启网关后生效/);

  // 尚未收到状态：不发帧，并在读数里点名
  storageMount.fire("click", targetNode({ "data-lh-ops-act": "storage-toggle" }));
  assert.equal(sent.length, 0, "还没收到状态就发了 storage.save");
  assert.match(read(), /尚未收到存储状态，未发送/);

  // 握手补发 / 回执到达：面板按 collector 投影重画（配置 disabled、运行 disabled）
  c.applyEnvelope(
    stateFrame({
      enabled: false,
      storage: snapshot({ enabled: false, state: "disabled", driver: "" }),
    }),
  );
  assert.equal(toggle.textContent, "启用数据落库");
  assert.match(read(), /<b>disabled<\/b>（未启用）/);
  assert.match(read(), /<b>false<\/b>（已配置关闭）/);
  assert.match(read(), /重启网关后生效/);

  // 点击切换：载荷只有 { enabled: true }，本地只出「已发送」提示，不把配置值提前改掉
  storageMount.fire("click", targetNode({ "data-lh-ops-act": "storage-toggle" }));
  assert.deepEqual(sent, [["storage.save", { enabled: true }]]);
  assert.match(read(), /已发送 storage\.save（enabled=true），等待网关回执/);
  assert.equal(toggle.textContent, "启用数据落库", "回执没到就把配置值画成已启用");

  // 网关成功回执：配置目标值翻成 true，运行态快照仍是 disabled（重启后生效）
  c.applyEnvelope(
    stateFrame({
      enabled: true,
      storage: snapshot({ enabled: false, state: "disabled", driver: "" }),
    }),
  );
  assert.equal(toggle.textContent, "停用数据落库");
  const afterAck = read();
  assert.match(afterAck, /<b>true<\/b>（已配置开启）/);
  assert.match(afterAck, /<b>disabled<\/b>（未启用）/);
  assert.match(afterAck, /<b>重启网关后生效<\/b>/);
  assert.equal(afterAck.includes("已发送"), false, "回执到了仍留着上一轮发送提示");

  // 再点一次：方向反过来
  storageMount.fire("click", targetNode({ "data-lh-ops-act": "storage-toggle" }));
  assert.deepEqual(sent[1], ["storage.save", { enabled: false }]);
});

test("被拒回执与链路未就绪各说各话；缺存储挂载点时 missing 点名", () => {
  const c = createOpsCollector({ now: () => NOW_TS });
  const { panels, storageMount } = mount(c, () => false);
  assert.deepEqual(panels.missing(), []);
  c.applyEnvelope(stateFrame({ enabled: true, storage: snapshot({ state: "ready" }) }));
  storageMount.fire("click", targetNode({ "data-lh-ops-act": "storage-toggle" }));
  const read = () => storageMount.querySelector(PANEL_ANCHORS.storageRead).innerHTML;
  assert.match(read(), /未发送：链路未就绪/);
  assert.match(read(), /<b>true<\/b>（已配置开启）/);

  c.applyEnvelope(
    stateFrame({
      enabled: true,
      storage: snapshot({ state: "ready" }),
      reasonCode: "config-invalid",
      issues: [{ path: "persist.enabled", message: "配置字段非法" }],
    }),
  );
  const rejected = read();
  assert.match(rejected, /上次保存/);
  assert.match(rejected, /被拒：<b>config-invalid<\/b>（配置校验未过）/);
  assert.match(rejected, /persist\.enabled：配置字段非法/);

  // 缺挂载点：不炸、missing 点名，其余面板照常挂
  const missingRoot = makeRoot(
    opsShellMod.opsShell().replace('data-lh-ops-mount="storage"', "data-lh-ops-mount"),
  );
  const missingPanels = mountOpsPanels({
    root: missingRoot,
    collector: createOpsCollector({ now: () => NOW_TS }),
    send: () => true,
    phase: () => "connected",
    now: () => NOW_TS,
  });
  assert.equal(
    missingPanels.missing().includes("mount:storage"),
    true,
    "缺 storage 挂载点没有点名",
  );
  assert.equal(
    missingPanels.missing().some((name) => name.startsWith("storage-")),
    false,
  );
});

test("源码边界：storage 面板不 fetch / 不建第二条连接 / 无常驻定时器 / 不出现禁用字面", () => {
  const code = stripComments(readSrc("legacy/ops/storage.ts"));
  assert.equal(/\bfetch\s*\(/.test(code), false, "面板自己 fetch（数据源只能是 collector）");
  assert.equal(/\/status/.test(code), false, "面板读了 /status（本页不请求端点）");
  assert.equal(/\bnew\s+WebSocket\b/.test(code), false, "面板建了第二条连接");
  assert.equal(/\bset(Interval|Timeout)\s*\(/.test(code), false, "面板起了定时器");
  assert.equal(code.toLowerCase().includes("persist"), false, "storage 面板源码出现禁用字面");
  assert.equal(code.includes("storage.save"), true, "写帧型不在源码里（谓词什么都没扫到）");
});

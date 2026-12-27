/**
 * DEC-95 卡 A · 20 页「直播间凭据」真写面的判据（secrets.set 发帧 / 真值不留存 / secrets.state 三态 / 五道自检）
 *
 * 这一页的用户可见价值只有一件事：**把「配了房号为什么还没弹幕」变成屏幕上读得出的缺项**。
 * 围绕它的判据分四段，缺一都会撒谎：
 *  1. **发帧形制**：`secrets.set` 的载荷只含被填过的那一格，键序固定 `room` → `sessdata`，
 *     值等于输入原文（网关侧要照这一形制写解析，所以逐字断言而不是断语义）；
 *  2. **真值不留存**：提交后控件立即清空，原文不进面板状态、不进 `collect.ts` 缓冲、不进读数区
 *     HTML——形制外的回执（有人把原文塞进 `room`）也只念「读不出」，一个字符都不回显；
 *  3. **回执三态**：`missing / placeholder / set(len=N)` 各有自己的读法，`reloadRequired`（写成了
 *     但还没生效）与「被拒 + 字段级原因」（没写成）是两条不同的外显，不许混成一件事；
 *  4. **五道自检（DEC-96 §11）**：只读、不改状态；读不到的格子必须落在 `none`（未接入）档，
 *     所以判据要能抓到「把未接入画成满足」，而不是只断言有五行。
 *
 * 假根与 `ops-sources.test.mjs` 同一手法（从真实壳文本解析，选择器只认 `[attr="value"]`）。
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

const sourcesMod = await import(srcUrl("legacy/ops/sources.ts"));
const panelsMod = await import(srcUrl("legacy/ops/panels.ts"));
const collectMod = await import(srcUrl("legacy/ops/collect.ts"));
const opsShellMod = await import(srcUrl("legacy/ops/ops.ts"));
const domMod = await import(srcUrl("legacy/ops/dom.ts"));

const { OPS_ANCHORS } = domMod;
const { PANEL_ANCHORS, mountOpsPanels } = panelsMod;
const { createOpsCollector } = collectMod;
const {
  CRED_FIELDS,
  CRED_FIELD_LIST,
  CRED_SEND_ACTION,
  SECRETS_SET_TYPE,
  ROOM_MAX_DIGITS,
  credCheckRows,
  credPlanPayload,
  credStateKind,
  isCredField,
  isSourceField,
  linkReadOf,
  renderCredCheckRead,
  renderCredRead,
  renderSourceShell,
  sourceConfigOf,
} = sourcesMod;

const NOW_TS = 1700000000000;
/**
 * 只在测试里出现一次的「原文」：任何一条断言抓到它，都说明值漏去了不该去的地方。
 * 分段拼出来——`scripts/lint.mjs` 的 `room-id-literal` 按形制扫裸的 6～10 位数字，
 * 夹具写成一整串会被当成「仓内出现了真房间号」（同 `packages/stage/test/link.test.mjs` 的手法）。
 */
const ROOM_SAMPLE = ["1234", "5678"].join("");
const SESSDATA_SAMPLE = ["sessdata", "abcdef", "0123", "4567"].join("-");
/** 原文的首段：抓「只截断留了一部分」这类残留 */
const SESSDATA_HEAD = ["sessdata", "abcdef"].join("-");
/**
 * 主播身份码夹具（官方通道 start 的入参，现网形制是 32 位十六进制串）。
 * 同样分段拼：`secret-shaped-literal` 门按形制扫真值串，写成整串会被当成仓内出现真凭据。
 */
const AUTHCODE_SAMPLE = ["0123", "4567", "89ab", "cdef"].join("");
const AUTHCODE_HEAD = ["0123", "4567"].join("");

/* ------------------------------------------------------------------ *
 * 假根（与 ops-sources.test.mjs 同一份最小 DOM）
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
  };
  node.classList = {
    add: (name) => node.classes.add(name),
    remove: (name) => node.classes.delete(name),
  };
  Object.defineProperty(node, "innerHTML", {
    configurable: true,
    get: () => node._html,
    set: (html) => {
      node._html = html;
      node.kids = parseTags(html);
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

function makeRoot(html = opsShellMod.opsShell("source")) {
  const tree = parseTags(html);
  return { tree, querySelector: (sel) => findIn(tree, sel) };
}

function env(type, payload, seq = 1) {
  return { v: 1, seq, ts: NOW_TS, source: "stub", type, payload };
}

/** 快照：C3 的三枚读数（active / enhancer.enabled / enhancer.ackRisk）全来自这里 */
function snapshotFrame({ active = "stub", enabled = false, ackRisk = false } = {}) {
  return env("session.snapshot", {
    seq: 0,
    metrics: {},
    events: [],
    config: {
      source: { active, seed: 0, enhancer: { enabled, ackRisk } },
      feed: { opsBuffer: 64 },
    },
    link: { kind: active, state: "connected", degraded: false, reasonCode: null },
    session: { busSeq: 0, buffered: 0, window: 64, endedTs: null },
  });
}

/** `secrets.state` 的回执载荷基线（内存态里的 SecretsView 就是它 + receivedTs） */
function credPayload(over = {}) {
  return {
    idRef: "primary",
    sessdataRef: "host",
    room: `set(len=${ROOM_SAMPLE.length})`,
    sessdata: "missing",
    // 官方通道那四条腿（secrets.set 只写 authCode，另三枚由本机文件手填）
    credentialRef: "default",
    accessKey: "set(len=32)",
    accessSecret: "set(len=32)",
    authCode: "missing",
    appId: "present",
    reloadRequired: true,
    ...over,
  };
}

/** `renderCredRead` 直接吃内存态里的形状，不经收帧侧 */
function credView(over = {}) {
  return { ...credPayload(over), receivedTs: NOW_TS };
}

function harness(start = snapshotFrame()) {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const sent = [];
  if (start !== null) collector.applyEnvelope(start);
  const root = makeRoot();
  const panels = mountOpsPanels({
    root,
    collector,
    send: (type, payload) => {
      sent.push({ type, payload });
      return true;
    },
    now: () => NOW_TS,
  });
  const mount = root.querySelector(OPS_ANCHORS.mountFor("source"));
  return {
    collector,
    sent,
    root,
    panels,
    mount,
    cred: (key) => mount.querySelector(PANEL_ANCHORS.credField(key)),
    chip: () => mount.querySelector(PANEL_ANCHORS.credSent),
    read: (name) => mount.querySelector(`[data-lh-ops="${name}"]`),
    /** 按提交按钮（走真实委托入口，不直接调内部函数） */
    send: (values = {}) => {
      for (const field of CRED_FIELD_LIST) {
        const box = mount.querySelector(PANEL_ANCHORS.credField(field));
        if (box !== null) box.value = values[field] ?? "";
      }
      mount.fire("click", mount.querySelector(PANEL_ANCHORS.credSend));
    },
  };
}

/** 搜遍一个状态对象里的每个字符串（含键名与数组项）：原文判据用它，而不是手抄字段名单 */
function stringsIn(value, out = []) {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) stringsIn(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      stringsIn(item, out);
    }
  }
  return out;
}

/** 本机层可能留住原文的每一个地方：内存态 + 面板状态 + 已画出去的读数区 HTML（帧记录可排除） */
function stateStrings(h, { withSent = true } = {}) {
  const model = h.panels.sourceModel();
  const html = ["src-cred", "src-check", "src-effect", "src-link", "src-scope"]
    .map((name) => h.read(name).innerHTML)
    .concat(h.chip().textContent ?? "")
    .join("\n");
  return [
    ...stringsIn(h.collector.secrets()),
    ...stringsIn(h.collector.counters()),
    ...stringsIn(h.collector.events()),
    ...stringsIn(h.collector.storage()),
    ...stringsIn(h.collector.rundown()),
    ...stringsIn(h.collector.linkStatus()),
    ...stringsIn(model.outcomes()),
    ...stringsIn(model.heldPaths()),
    ...stringsIn(model.config()),
    ...stringsIn(model.link()),
    ...(withSent ? stringsIn(h.sent) : []),
    html,
  ].join("\n");
}

/* ------------------------------------------------------------------ *
 * 1. 发帧形制（逐字）
 * ------------------------------------------------------------------ */

test("提交：只填房间号 → 一帧 secrets.set，载荷逐字 {room}（键序 room 在前，供 Go 侧对表）", () => {
  const h = harness();
  h.send({ room: ROOM_SAMPLE });
  assert.equal(h.sent.length, 1, "一次提交发了多帧");
  assert.equal(h.sent[0].type, SECRETS_SET_TYPE);
  assert.equal(
    JSON.stringify(h.sent[0].payload),
    JSON.stringify({ room: ROOM_SAMPLE }),
    `载荷形制变了：${JSON.stringify(h.sent[0].payload)}`,
  );
  // 反证：逐字比较不是恒过的——把键名抄错就该响
  assert.notEqual(JSON.stringify(h.sent[0].payload), JSON.stringify({ roomId: ROOM_SAMPLE }));
});

test("提交：只填 SESSDATA → 载荷只有 sessdata；多格都填 → 键序固定 room → sessdata → authCode", () => {
  const h = harness();
  h.send({ sessdata: SESSDATA_SAMPLE });
  assert.equal(h.sent.length, 1);
  assert.deepEqual(Object.keys(h.sent[0].payload), [CRED_FIELDS.sessdata]);
  assert.equal(h.sent[0].payload.sessdata, SESSDATA_SAMPLE, "cookie 被改了形制才发出去");

  h.send({ room: ROOM_SAMPLE, sessdata: SESSDATA_SAMPLE });
  assert.equal(h.sent.length, 2);
  assert.deepEqual(Object.keys(h.sent[1].payload), [CRED_FIELDS.room, CRED_FIELDS.sessdata]);

  // 只填身份码：官方通道续命的那条路不能顺带把房号或 SESSDATA 写空
  h.send({ authCode: AUTHCODE_SAMPLE });
  assert.equal(h.sent.length, 3);
  assert.deepEqual(Object.keys(h.sent[2].payload), [CRED_FIELDS.authCode]);
  assert.equal(h.sent[2].payload.authCode, AUTHCODE_SAMPLE, "身份码被改了形制才发出去");

  h.send({ room: ROOM_SAMPLE, sessdata: SESSDATA_SAMPLE, authCode: AUTHCODE_SAMPLE });
  assert.equal(h.sent.length, 4);
  assert.deepEqual(Object.keys(h.sent[3].payload), [
    CRED_FIELDS.room,
    CRED_FIELDS.sessdata,
    CRED_FIELDS.authCode,
  ]);
});

test("提交：房间号两侧空白不算内容，夹到纯数字再发（粘贴带空格是常态）", () => {
  const h = harness();
  h.send({ room: `  ${ROOM_SAMPLE}\n` });
  assert.equal(h.sent[0].payload.room, ROOM_SAMPLE, "输入里的空白被原样写进了配置文件");
});

test("空着 = 不改这一项：三格都空时不发帧，并把这句话写在读数里", () => {
  const h = harness();
  h.send({});
  assert.deepEqual(h.sent, [], "空提交也发了帧（等于让网关去清一个没人要求清的项）");
  assert.match(h.read("src-cred").innerHTML, /三格都空着/);
  assert.equal(h.chip().textContent, "未提交", "没发出去的提交被数进了发帧计数");
});

/* ------------------------------------------------------------------ *
 * 2. 真值纪律（本页最容易写坏的一段）
 * ------------------------------------------------------------------ */

test("提交后控件立即清空；清空后再按一次不会把上一轮的值再发一遍", () => {
  const h = harness();
  h.send({ room: ROOM_SAMPLE, sessdata: SESSDATA_SAMPLE, authCode: AUTHCODE_SAMPLE });
  assert.equal(h.cred(CRED_FIELDS.room).value, "", "房间号留在控件里（会进浏览器的表单历史）");
  assert.equal(h.cred(CRED_FIELDS.sessdata).value, "", "SESSDATA 留在控件里");
  assert.equal(h.cred(CRED_FIELDS.authCode).value, "", "身份码留在控件里（它会反复覆盖写）");
  h.send({});
  assert.equal(h.sent.length, 1, "面板另存了一份值，清空后还能把旧值发出去");
  assert.equal(h.chip().textContent, "本机已发 1 次 secrets.set");
});

test("原文不落任何一处状态：内存态、面板状态、读数区 HTML 全为 0 命中（唯一持有者是那一帧）", () => {
  const h = harness();
  h.send({ room: ROOM_SAMPLE, sessdata: SESSDATA_SAMPLE, authCode: AUTHCODE_SAMPLE });
  assert.equal(h.sent.length, 1);
  assert.equal(
    stringsIn(h.sent).join("\n").includes(SESSDATA_SAMPLE),
    true,
    "夹具本身没带上原文（判据空转）",
  );
  const rest = stateStrings(h, { withSent: false });
  assert.equal(
    rest.includes(ROOM_SAMPLE),
    false,
    "房间号原文留在了内存态 / 面板状态 / 读数区某一处",
  );
  assert.equal(rest.includes(SESSDATA_SAMPLE), false, "SESSDATA 原文活过了发帧那一瞬");
  assert.equal(rest.includes(SESSDATA_HEAD), false);
  // 身份码与另两枚同档（凭据纪律）：漏在内存态或读数区就是「不进日志、不进外显」这条纪律破了
  assert.equal(rest.includes(AUTHCODE_SAMPLE), false, "身份码原文活过了发帧那一瞬");
  assert.equal(rest.includes(AUTHCODE_HEAD), false, "身份码原文截断后仍留在某一处状态里");
});

test("回执把原文当值送来（form 外载荷）时，读数区一个字都不回显", () => {
  const h = harness();
  h.collector.applyEnvelope(env("secrets.state", credPayload({ room: ROOM_SAMPLE })));
  const html = h.read("src-cred").innerHTML;
  assert.equal(html.includes(ROOM_SAMPLE), false, "回执形制外时被原样画了出来（REQ-34 破口）");
  assert.match(html, /不是 missing \/ placeholder \/ set\(len=N\) 三态之一/);
});

test("被拒与未写出的外显只念字段名；先清后发，失败路径同样不留值", () => {
  const h = harness();
  h.send({ room: "12abc" });
  const notice = h.read("src-cred").innerHTML;
  assert.match(notice, /未发送：房间号/);
  assert.equal(notice.includes("12abc"), false, "拒发的提示里回显了用户刚填的东西");
  assert.equal(h.cred(CRED_FIELDS.room).value, "");

  // 链路未就绪（send 回 false）：一帧都没写出去，值也不该留下
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(snapshotFrame());
  const root = makeRoot();
  const panels = mountOpsPanels({ root, collector, send: () => false, now: () => NOW_TS });
  const mount = root.querySelector(OPS_ANCHORS.mountFor("source"));
  mount.querySelector(PANEL_ANCHORS.credField(CRED_FIELDS.room)).value = ROOM_SAMPLE;
  mount.fire("click", mount.querySelector(PANEL_ANCHORS.credSend));
  assert.equal(mount.querySelector(PANEL_ANCHORS.credField(CRED_FIELDS.room)).value, "");
  assert.match(mount.querySelector('[data-lh-ops="src-cred"]').innerHTML, /未写出：链路未就绪/);
  assert.equal(
    mount.querySelector('[data-lh-ops="src-cred"]').innerHTML.includes(ROOM_SAMPLE),
    false,
  );
  panels.dispose();
});

test("源文本锁：真值面没有第二个家（无日志、无存储、不碰本机配置文件路径）", () => {
  const code = stripComments(
    [
      readSrc("legacy/ops/sources.ts"),
      readSrc("legacy/ops/panels.ts"),
      readSrc("legacy/ops/collect.ts"),
    ].join("\n"),
  );
  for (const dead of ["console.log", "console.info", "localStorage", "sessionStorage"]) {
    assert.equal(code.includes(dead), false, `本机层出现了 ${dead}：凭据面尤其不许`);
  }
  assert.equal(/config\.local\.yaml/.test(code), false, "面板代码里出现了本机配置文件路径");
  // 反证：谓词在跑，不是恒假
  assert.equal(stripComments("a\nconsole.log\n").includes("console.log"), true);
});

/* ------------------------------------------------------------------ *
 * 3. 回执三态与生效语义
 * ------------------------------------------------------------------ */

test("收帧：secrets.state 入内存态并计数，且不进事件缓冲（否则回执会被画成一行弹幕）", () => {
  const c = createOpsCollector({ now: () => NOW_TS });
  assert.equal(c.secrets(), null);
  c.applyEnvelope(env("secrets.state", credPayload({ room: "missing", sessdata: "placeholder" })));
  assert.equal(c.counters().secretsStates, 1);
  assert.equal(c.counters().events, 0, "凭据回执被当成事件入了缓冲");
  assert.equal(c.events().length, 0);
  assert.deepEqual(
    { idRef: c.secrets().idRef, sessdataRef: c.secrets().sessdataRef, room: c.secrets().room },
    { idRef: "primary", sessdataRef: "host", room: "missing" },
  );
  // 官方通道那五条腿同帧投影（条目名原样、四枚读数按三态），旧网关帧没有它们时一律空串
  assert.deepEqual(
    {
      credentialRef: c.secrets().credentialRef,
      accessKey: c.secrets().accessKey,
      accessSecret: c.secrets().accessSecret,
      authCode: c.secrets().authCode,
      appId: c.secrets().appId,
    },
    {
      credentialRef: "default",
      accessKey: "set(len=32)",
      accessSecret: "set(len=32)",
      authCode: "missing",
      // 载荷里 authCode 被 over 覆盖成了 missing，accessKey 保持夹具值
      appId: "present",
    },
  );
  c.applyEnvelope(env("secrets.state", { idRef: "primary", room: "set(len=8)" }));
  const stale = c.secrets();
  assert.deepEqual(
    [stale.credentialRef, stale.accessKey, stale.accessSecret, stale.authCode, stale.appId],
    ["", "", "", "", ""],
    "旧回执的缺键被发明成了某个三态值（面板会把它念成「未填」）",
  );
  // 回执只读不写：这一帧不该发任何上行帧
  // 坏载荷不炸：缺字段一律空串，非布尔 reloadRequired 当 false，非数组 issues 不发明清单
  c.applyEnvelope(env("secrets.state", { room: 5, issues: "nope" }));
  const odd = c.secrets();
  assert.deepEqual([odd.idRef, odd.room, odd.reloadRequired], ["", "", false]);
  assert.equal(odd.issues, undefined, "形制外的 issues 被发明成了清单");
  // 取到的视图是副本：改它不回写内存态
  const copy = c.secrets();
  copy.room = "missing";
  assert.equal(c.secrets().room, "");
});

test("回执三态各自念法，且回执没给引用名时点名「无从核对写去哪条」", () => {
  assert.deepEqual(
    [credStateKind("missing"), credStateKind("placeholder"), credStateKind("set(len=8)")],
    ["missing", "placeholder", "set"],
  );
  assert.deepEqual([credStateKind(""), credStateKind("set(len=abc)")], ["unknown", "unknown"]);
  assert.equal(credStateKind(ROOM_SAMPLE), "unknown", "把数字房号当成了合法三态");

  assert.match(
    renderCredRead(credView({ room: "missing" }), ""),
    /<b>missing<\/b>（本机文件里没有这一项）/,
  );
  assert.match(
    renderCredRead(credView({ room: "placeholder" }), ""),
    /<b>placeholder<\/b>（仍是模板占位值（等于没填））/,
  );
  assert.match(
    renderCredRead(credView({ room: "set(len=8)" }), ""),
    /<b>set\(len=8\)<\/b>（已写入真值）/,
  );
  // 键名是这一页要核对的东西：写去哪条必须看得见（DEC-95 §2.2）
  const keys = renderCredRead(credView(), "");
  assert.match(keys, /secrets\.rooms\.primary/);
  // 2026-12-27 本批改锁（DEC-101 同批）：原断言是 /secrets\.credentials\.host\.sessdata/，
  // 但 `internal/transport/secretscfg.go` 的 setYAMLSecrets 写的是 secrets.codes.<codeRef>，
  // credentials 表只放官方通道的 accessKey / accessSecret（DEC-99）——页面外显抄的是设计稿的
  // 「新键」草案而不是实物，故按实物改锁，不是放宽。
  assert.match(keys, /secrets\.codes\.host/);
  assert.match(renderCredRead(credView({ idRef: "" }), ""), /回执没给 idRef/);
  assert.match(renderCredRead(credView({ sessdataRef: "" }), ""), /secrets\.codes\./);
  // D6 反向锁（2026-12-27，与 DEC-100 同批）：这一页的理由句曾写「secrets.codes.* 写进去没有消费者、
  // 画出来就是一格死值」——enhancer 拿这一格当登录态之后，那句话是假话，且它正是 D7 抄草案键名的成因。
  // 2026-12-27 官方通道接线批（DEC-101 同批）：用户裁决「身份码走运营面新增输入框」，
  // DEC-100 那句「没有单独的主播身份码那一格」随之作废——两通道共用一格会让官方通道把
  // SESSDATA 当身份码去打线上。旧句回流即红，独立控件必须在场（同一条判据的两半）。
  const shell = renderSourceShell();
  assert.equal(
    shell.includes("没有消费者"),
    false,
    "「secrets.codes 无消费者」的旧死值理由回流（DEC-100 起 enhancer 读这一格）",
  );
  assert.equal(
    shell.includes("没有单独的「主播身份码」那一格"),
    false,
    "DEC-100 的「身份码与 SESSDATA 同格」文案回流",
  );
  assert.match(shell, /data-lh-ops-cred="authCode"/);
  assert.match(shell, /secrets\.codes\.\*/);
  assert.match(shell, /secrets\.credentials\.\*\.authCode/);
  // 三条手填腿（access_key / access_secret / app_id）要能核对到缺哪一条，且页面对它们只读
  const legs = renderCredRead(credView({ appId: "missing", accessKey: "placeholder" }), "");
  assert.match(legs, /access_key <b>占位<\/b>/);
  assert.match(legs, /app_id <b>未填<\/b>/);
  assert.match(legs, /credentials\.default/);
  assert.match(legs, /本页不写/);
  // 旧网关回执没有这五枚键：按「读不出」处理，不许抛错把整块读数画空
  const stale = renderCredRead(
    {
      idRef: "primary",
      sessdataRef: "host",
      room: "set(len=8)",
      sessdata: "missing",
      reloadRequired: false,
      receivedTs: NOW_TS,
    },
    "",
  );
  assert.match(stale, /回执没给 credentialRef/);
  assert.match(stale, /app_id <b>读不出<\/b>/);
  assert.match(stale, /身份码 <b>—<\/b>/);

  // 还没收到回执时的空态也要说清「本页仍会把值写出去」，别让人以为按钮是死的
  const empty = renderCredRead(null, "");
  assert.match(empty, /还没收到 secrets\.state/);
  assert.match(empty, /本页仍会把值写出去/);
});

test("生效语义：reloadRequired 为真念「本次进程尚未用上这枚新值」，为假时不念", () => {
  const reload = renderCredRead(credView({ reloadRequired: true }), "");
  assert.match(reload, /本次进程尚未用上这枚新值/);
  assert.match(reload, /重启网关/);
  const loaded = renderCredRead(credView({ reloadRequired: false }), "");
  assert.equal(loaded.includes("本次进程尚未用上这枚新值"), false, "已装载却被念成要重启");
  assert.match(loaded, /本进程已装载这枚值/);
  // 面板侧同一条：回执一到就重画，不等人再按一次
  const h = harness();
  assert.match(h.read("src-cred").innerHTML, /还没收到 secrets\.state/);
  h.collector.applyEnvelope(env("secrets.state", credPayload({ room: "placeholder" })));
  assert.match(h.read("src-cred").innerHTML, /placeholder<\/b>（仍是模板占位值/);
  assert.match(h.read("src-cred").innerHTML, /本次进程尚未用上这枚新值/);
});

test("被拒路径：reasonCode 与字段级 issues 一起显示；认不出的码原样念码名，不编解释", () => {
  const rejected = renderCredRead(
    credView({
      reasonCode: "room-number-invalid",
      issues: [{ path: "room", message: "不是合法房号" }],
    }),
    "",
  );
  assert.match(rejected, /上次写入/);
  assert.match(rejected, /room-number-invalid/);
  assert.match(rejected, /房间号不是合法房号/);
  assert.match(rejected, /room：不是合法房号/);
  // 成功回执里没有「上次写入」这一行（被拒位只在那一次存在）
  assert.equal(renderCredRead(credView(), "").includes("上次写入"), false);

  const unknown = renderCredRead(credView({ reasonCode: "made-up-code", issues: undefined }), "");
  assert.match(unknown, /made-up-code/);
  assert.equal(unknown.includes("未知原因"), false, "给没登记的码编了一句解释");
});

test("issues 只念前三条并点名剩余条数（长清单不撑爆读数区）", () => {
  const html = renderCredRead(
    credView({
      reasonCode: "config-invalid",
      issues: [
        { path: "room", message: "a" },
        { path: "sessdata", message: "b" },
        { path: "x", message: "c" },
        { path: "y", message: "d" },
        { path: "z" },
      ],
    }),
    "",
  );
  assert.match(html, /另有 2 项/);
  assert.equal(html.includes("y：d"), false, "第四条也念了出来（截断判据没生效）");
});

test("新回执到时会清掉上一轮的操作结果，两条结论不同时挂在外显上", () => {
  const h = harness();
  h.send({}); // 只留「三格都空着」这条本机回执
  assert.match(h.read("src-cred").innerHTML, /三格都空着/);
  h.collector.applyEnvelope(env("secrets.state", credPayload()));
  assert.equal(
    h.read("src-cred").innerHTML.includes("三格都空着"),
    false,
    "旧的操作结果赖在了回执下面",
  );
});

/* ------------------------------------------------------------------ *
 * 4. 房间号客户端现校（不发帧 + 页面上给提示）
 * ------------------------------------------------------------------ */

test("房间号非数字 / 只有符号 / 全角：一律不发帧，且原因里不回显输入", () => {
  for (const raw of ["12abc", "12 34", "1.5e7", "-12", "０１２３", "①②③", "1e2"]) {
    const plan = credPlanPayload(raw, "");
    assert.equal(plan.ok, false, `${raw} 被当成合法房号发了出去`);
    assert.match(plan.reason, /房间号只能是 1～12 位数字/);
    assert.equal(plan.reason.includes(raw), false, "拒发原因里回显了用户刚填的东西");
  }
  const h = harness();
  h.send({ room: "12abc" });
  assert.deepEqual(h.sent, [], "客户端没拦住，帧已经发出去了");
  assert.match(h.read("src-cred").innerHTML, /房间号只能是 1～12 位数字/);
});

test("房间号位数上下界闭区间，控件的 maxlength 与判据同源", () => {
  assert.equal(credPlanPayload("1", "").ok, true, "1 位房号被拒了（区间写成了开区间）");
  assert.equal(credPlanPayload("9".repeat(ROOM_MAX_DIGITS), "").ok, true);
  assert.equal(credPlanPayload("9".repeat(ROOM_MAX_DIGITS + 1), "").ok, false);
  const h = harness();
  h.send({ room: "1234567890123" });
  assert.deepEqual(h.sent, [], "13 位房号发出去了");
  const roomBox = h.cred(CRED_FIELDS.room).attrs;
  assert.equal(roomBox.maxlength, String(ROOM_MAX_DIGITS));
  assert.equal(roomBox.inputmode, "numeric");
  assert.equal(h.cred(CRED_FIELDS.sessdata).attrs.type, "password");
  for (const field of CRED_FIELD_LIST) {
    assert.equal(h.cred(field).attrs.autocomplete, "off");
    assert.equal("spellcheck" in h.cred(field).attrs, true, `${field} 的 spellcheck 没关`);
  }
});

test("两族控件互不相认：凭据格不走 config.apply，热改字段名不认凭据", () => {
  assert.equal(isCredField(CRED_FIELDS.room), true);
  assert.equal(isCredField("active"), false);
  assert.equal(isCredField("nope"), false);
  assert.equal(isSourceField(CRED_FIELDS.room), false, "房间号被认成了热改字段");
  const h = harness();
  // 在凭据格上触发 change（用户改完就 blur）：不该走进热改分派
  h.mount.fire("change", h.cred(CRED_FIELDS.room));
  assert.deepEqual(h.sent, [], "凭据控件的 change 走进了 config.apply 分派");
  // 动作位上挂别的名字：委托只认 cred-send
  h.mount.fire("click", { dataset: { lhOpsAct: "storage-toggle" }, querySelector: () => null });
  assert.deepEqual(h.sent, [], "委托没认动作名，别的按钮也会被当成提交凭据");
});

/* ------------------------------------------------------------------ *
 * 5. 五道自检（只读）
 * ------------------------------------------------------------------ */

test("自检：没有快照、没有回执时五道里没有一道被画成满足（绝不用假数据凑绿色）", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const rows = credCheckRows(sourceConfigOf(collector), linkReadOf(collector), collector.secrets());
  assert.deepEqual(
    rows.map((row) => [row.id, row.tone]),
    [
      ["C1", "none"],
      ["C2", "none"],
      ["C3", "none"],
      ["C4", "none"],
      ["C5", "none"],
    ],
    `空盘结论不对：${JSON.stringify(rows.map((r) => [r.id, r.tone, r.detail]))}`,
  );
  assert.match(renderCredCheckRead(rows), /缺项：C1（未接入）、C2（未接入）/);
});

test("自检：凭据已写 + 通道双开关就位 + 链路给了未落码旁证 → C1/C3 满足、C2 不满足、C4/C5 未接入", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(snapshotFrame({ active: "enhancer", enabled: true, ackRisk: true }));
  collector.applyEnvelope(
    env("link.status", {
      degraded: true,
      reasonCode: "source-not-ready",
      status: { kind: "enhancer", state: "unconfigured", sinceTs: NOW_TS },
    }),
  );
  collector.applyEnvelope(env("secrets.state", credPayload({ room: "set(len=8)" })));
  const rows = credCheckRows(sourceConfigOf(collector), linkReadOf(collector), collector.secrets());
  assert.deepEqual(
    rows.map((row) => [row.id, row.tone]),
    [
      ["C1", "ok"],
      ["C2", "bad"],
      ["C3", "ok"],
      ["C4", "none"],
      ["C5", "none"],
    ],
    `五道结论不对：${JSON.stringify(rows.map((r) => [r.id, r.tone, r.detail]))}`,
  );
  const byId = Object.fromEntries(rows.map((row) => [row.id, row.detail]));
  assert.match(byId.C1, /set\(len=8\)/, "满足却没念出依据");
  assert.match(byId.C2, /source-not-ready/);
  assert.match(byId.C3, /active=enhancer/);
  assert.match(byId.C4, /未接入/);
  assert.match(byId.C5, /REQ-8|不 fetch/);
  const html = renderCredCheckRead(rows);
  assert.match(html, /缺项：[^\n]*C4（未接入）、C5（未接入）/, "读不到的两道没被念成缺项");
  assert.match(
    html,
    /lh-ops-check--none/,
    "未接入没有单独的态色（与「不满足」混档就是把缺口说成故障）",
  );
});

test("自检 C1 分档：placeholder / missing 落「不满足」，形制外的回执落「未接入」且不回显", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(snapshotFrame());
  for (const [room, tone] of [
    ["set(len=8)", "ok"],
    ["placeholder", "bad"],
    ["missing", "bad"],
    [ROOM_SAMPLE, "none"],
  ]) {
    collector.applyEnvelope(env("secrets.state", credPayload({ room })));
    const c1 = credCheckRows(
      sourceConfigOf(collector),
      linkReadOf(collector),
      collector.secrets(),
    ).find((row) => row.id === "C1");
    assert.equal(c1.tone, tone, `回执 room=${room} 时的 C1 结论：${c1.tone}（应为 ${tone}）`);
    assert.equal(
      renderCredCheckRead(
        credCheckRows(sourceConfigOf(collector), linkReadOf(collector), collector.secrets()),
      ).includes(ROOM_SAMPLE),
      false,
      "自检块把回执里的原文念了出来",
    );
  }
});

test("自检 C3：差哪枚点哪枚的名，并已开的那枚不被念成缺项（REQ-19 缺一不连）", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(snapshotFrame({ active: "stub", enabled: true, ackRisk: false }));
  const c3 = credCheckRows(sourceConfigOf(collector), linkReadOf(collector), null).find(
    (row) => row.id === "C3",
  );
  assert.equal(c3.tone, "bad");
  assert.match(c3.detail, /当前通道=stub/);
  assert.match(c3.detail, /ackRisk=false/);
  assert.equal(c3.detail.includes("enhancer.enabled=false"), false, "已开的那枚开关被念成了缺项");
  assert.match(c3.detail, /两枚开关缺一不连/);
});

test("自检是只读的：重画一遍不发帧、不改内存态、不动控件", () => {
  const h = harness();
  h.send({ room: ROOM_SAMPLE });
  const before = JSON.stringify(h.collector.counters());
  const boxes = CRED_FIELD_LIST.map((f) => h.cred(f));
  const sentCount = h.sent.length;
  h.read("src-check").innerHTML = "";
  h.panels.refresh();
  assert.equal(JSON.stringify(h.collector.counters()), before, "重画自检改了内存态");
  assert.equal(h.sent.length, sentCount, "自检块发出了帧（它必须只读）");
  assert.deepEqual(
    boxes.map((b) => b.value),
    // 逐枚点名空串，而不是 CRED_FIELD_LIST.map(() => "")：期望值取自同一个名单就成了自证，
    // 控件多发一枚或少发一枚都照样绿。三格＝房号 / SESSDATA / 身份码。
    ["", "", ""],
    "自检把值写回了控件",
  );
  assert.equal(h.read("src-check").innerHTML.includes("C5"), true, "自检块没在重画时画出来");
});

test("渲染：五道各一行并念「满足 / 不满足 / 未接入」的字面（色之外必须有字）", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(snapshotFrame({ active: "enhancer", enabled: true, ackRisk: true }));
  collector.applyEnvelope(env("secrets.state", credPayload()));
  const rows = credCheckRows(sourceConfigOf(collector), linkReadOf(collector), collector.secrets());
  const html = renderCredCheckRead(rows);
  for (const id of ["C1", "C2", "C3", "C4", "C5"]) {
    assert.ok(html.includes(`>${id}</span>`), `自检块漏了 ${id} 这一道`);
  }
  assert.match(html, /<b class="lh-ops-check--ok">满足<\/b>/);
  assert.match(html, /<b class="lh-ops-check--none">未接入<\/b>/);
  assert.equal(html.includes("五道都满足"), false, "还有缺项却念了「都满足」");
  const allOk = renderCredCheckRead(rows.map((row) => ({ ...row, tone: "ok" })));
  assert.match(allOk, /五道都满足/);
  // 结论位上的「未接入」只能来自 tone=none，判据细节里出现这个词不算（C4/C5 的文案本身带它）
  assert.equal(allOk.includes('<b class="lh-ops-check--none">未接入</b>'), false);
  assert.equal(
    allOk.match(/<b class="lh-ops-check--ok">满足<\/b>/g).length,
    5,
    "五道没都落到「满足」档",
  );
});

test("自检摘要优先：只展开「不满足」的依据，满足 / 未接入的依据收进折叠区", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(snapshotFrame());
  collector.applyEnvelope(env("secrets.state", credPayload({ room: "set(len=8)" })));
  const rows = credCheckRows(sourceConfigOf(collector), linkReadOf(collector), collector.secrets());
  const html = renderCredCheckRead(rows);
  const bad = rows.find((row) => row.tone === "bad");
  const none = rows.find((row) => row.tone === "none");
  assert.ok(html.includes(`>${bad.id}</span>`), "不满足项没在列表里");
  assert.equal(
    html.includes(`<p class="lh-src-check-detail">${bad.detail}</p>`),
    true,
    "不满足项没把依据摊开",
  );
  assert.equal(
    html.includes(`<p class="lh-src-check-detail">${none.detail}</p>`),
    false,
    "未接入项仍占着主视图的篇幅",
  );
  const inline = html.slice(html.indexOf('<ul class="lh-src-checks">'), html.indexOf("</ul>"));
  assert.equal(
    (inline.match(/<li class="lh-src-check"/g) ?? []).length,
    1,
    "主视图不只摊开不满足项",
  );
  assert.match(html, /<details class="lh-src-more lh-src-check-more">/, "缺「全部判据」折叠区");
  for (const row of rows) {
    assert.equal(html.includes(row.detail), true, `折叠区漏了 ${row.id} 的判据`);
  }
});

/* ------------------------------------------------------------------ *
 * 6. 与现盘的接缝：壳、挂载、样式、留位纪律
 * ------------------------------------------------------------------ */

test("壳：三格凭据控件 + 唯一动作位，且文案不再说「两条通道都没落码」", () => {
  const shell = renderSourceShell();
  const credInputs = [...shell.matchAll(/<input[^>]*data-lh-ops-cred="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(credInputs, [CRED_FIELDS.room, CRED_FIELDS.sessdata, CRED_FIELDS.authCode]);
  // 身份码与 SESSDATA 同为真值，控件必须同为 password（模板里可见的 inputmode="numeric" 只属于房号）
  const authInput = shell.match(/<input[^>]*data-lh-ops-cred="authCode"[^>]*>/);
  assert.ok(authInput, "身份码控件没进壳");
  assert.match(authInput[0], /type="password"/, "身份码控件是明文输入框");
  assert.match(authInput[0], /autocomplete="off"/, "浏览器会把它存进密码管理器");
  assert.match(
    authInput[0],
    new RegExp(`maxlength="${String(sourcesMod.AUTHCODE_MAX_CHARS)}"`),
    "控件 maxlength 与客户端长度判据不同源",
  );
  const acts = [...shell.matchAll(/data-lh-ops-act="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(acts, [CRED_SEND_ACTION], "凭据段之外又长了动作位（20 页只有这一枚写盘按钮）");
  assert.match(shell, /直播间凭据/);
  assert.equal(shell.includes("两条通道都没落码"), false, "旧前提还挂在页面上（增强链路正在落码）");
  assert.match(shell, /还差三步/);
  assert.match(shell, /ackRisk|已确认存续与合规风险/);
  assert.match(shell, /secrets\.codes/, "SESSDATA 的落点没写在页面上");
  assert.match(shell, /另一条写通道/);
});

test("挂载：missing() 为空，回执空态与五道自检挂载即画好", () => {
  const h = harness();
  assert.deepEqual(
    h.panels.missing(),
    [],
    `挂载后仍有缺位锚点：${JSON.stringify(h.panels.missing())}`,
  );
  assert.equal(h.read("src-cred").innerHTML.includes("还没收到 secrets.state"), true);
  assert.equal(h.read("src-check").innerHTML.includes("C1"), true);
  assert.equal(h.chip().textContent, "未提交");
});

test("样式落点：新类只在 ops.css 有定义，且不引入第二处色值来源", () => {
  const css = readSrc("legacy/ops/ops.css");
  for (const cls of [
    "lh-ops-inp--cred",
    "lh-ops-cred-title",
    "lh-ops-check--ok",
    "lh-ops-check--bad",
    "lh-ops-check--none",
  ]) {
    assert.equal(css.includes(`.${cls}`), true, `ops.css 里没有 .${cls}（壳用了没定义的类名）`);
  }
  for (const cls of [...renderSourceShell().matchAll(/class="([^"]+)"/g)].flatMap((m) =>
    m[1].split(" "),
  )) {
    if (!cls.startsWith("lh-ops-")) continue;
    assert.equal(css.includes(`.${cls}`), true, `壳里的 .${cls} 在 ops.css 没有定义`);
  }
  assert.equal(
    /#[0-9A-Fa-f]{3,8}\b/.test(css),
    false,
    "ops.css 出现了色值字面量（REQ-4 单一来源）",
  );
});

test("留位：本页仍只留「确实读不到的落点文件」一项，凭据那一格已翻成真写面", () => {
  const scope = sourcesMod.renderSourceScopeRead();
  assert.match(scope, /留位/);
  assert.match(scope, /不 fetch \/status/);
  assert.equal(scope.includes("<input"), false, "留位块里冒出了控件");
  assert.equal(scope.includes("EffectiveView 只投影"), false, "旧文案还钉在页面上");
  assert.match(scope, /本页唯一会写本机文件的动作是凭据那枚 secrets\.set/);
});

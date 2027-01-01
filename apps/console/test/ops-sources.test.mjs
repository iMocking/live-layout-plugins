/**
 * DEC-91 P3 / DEC-94 · 「直播数据源」页面板的判据（现校投影 / 一控件一帧 / 无回执下的旁证）
 *
 * 这一页最难判的地方是**没有回执帧**：`config.apply` 在网关只动计数（
 * `internal/hub/inbound.go:176-213`，`OutcomeConfig` 无下游消费者），所以「已发送」不等于
 * 「已生效」。判据就分成三段，缺一会撒谎：
 *  1. **发帧形制**：一控件一帧、单一键路径、值现校（`active` 只认三档、`seed` 只认 0～1e9 整数），
 *     不知道现值时**拒发**——盲发一帧改不动也看不见的东西比不发更糟；
 *  2. **在途不回滚**：帧发出后旧快照不许把控件刷回去（否则界面把已经生效的改动显示成没生效）；
 *  3. **两条证据各有分工**：`source.active` 的旁证是重启后那条 `link.status` 里的 `kind`，
 *     权威对齐点是下一次 `session.snapshot`；enhancer 两枚**没有任何旁证**，只能等快照——
 *     页面上必须把这条差异说出来，而不是统一写成「已生效」。
 *
 * 反向锁（同 ops-entry / ops-feed 的手法）：读数为空的夹具、退役文案的字面、把 pending 清掉的
 * 假对齐，都要能被同一条谓词抓到，判据才不是恒真。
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
const readRepo = (rel) =>
  readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), "utf8");

const sourcesMod = await import(srcUrl("legacy/ops/sources.ts"));
const panelsMod = await import(srcUrl("legacy/ops/panels.ts"));
const collectMod = await import(srcUrl("legacy/ops/collect.ts"));
const opsShellMod = await import(srcUrl("legacy/ops/ops.ts"));
const domMod = await import(srcUrl("legacy/ops/dom.ts"));
const feedMod = await import(srcUrl("legacy/ops/feedlist.ts"));

import { SOURCE_KINDS } from "@soforge/live-layout-shared";

const { OPS_ANCHORS } = domMod;
const { PANEL_ANCHORS, mountOpsPanels } = panelsMod;
const { createOpsCollector } = collectMod;
const {
  CONFIG_APPLY_TYPE,
  SOURCE_FIELDS,
  SOURCE_PANEL_ANCHOR,
  SOURCE_TABS_ANCHOR,
  SOURCE_TAB_GROUP,
  SOURCE_SEED_MIN,
  SOURCE_SEED_MAX,
  isSourceField,
  renderSourceChannelPanel,
  renderSourceShell,
  renderSourceLinkRead,
  renderSourceScopeRead,
  renderSourceTabs,
  sourceConfigOf,
  linkReadOf,
} = sourcesMod;

const NOW_TS = 1700000000000;

/* ------------------------------------------------------------------ *
 * 假根（与 ops-storage.test.mjs 同一手法：从真实壳文本解析，选择器只认 [attr="value"] / [attr]）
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
    contains: (name) => node.classes.has(name),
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

function makeRoot(html = opsShellMod.opsShell("source")) {
  const tree = parseTags(html);
  return { tree, querySelector: (sel) => findIn(tree, sel) };
}

function env(type, payload, seq = 1) {
  return { v: 1, seq, ts: NOW_TS, source: "stub", type, payload };
}

/** 快照载荷：`config` / `link` / `session` 是网关侧扩展段（契约里没有，DEC-35 / AC-A-52） */
function snapshotFrame({ active = "stub", seed = 0, enabled = false, ackRisk = false, link } = {}) {
  return env("session.snapshot", {
    seq: 0,
    metrics: {},
    events: [],
    config: { source: { active, seed, enhancer: { enabled, ackRisk } }, feed: { opsBuffer: 64 } },
    link: link ?? { kind: active, state: "connected", degraded: false, reasonCode: null },
    session: { busSeq: 0, buffered: 0, window: 64, endedTs: null },
  });
}

/** `link.status` 的真实形制：顶层 degraded / reasonCode + 内层 status{kind,state,…} */
function linkFrame(kind, over = {}) {
  return env("link.status", {
    degraded: over.degraded ?? false,
    reasonCode: over.reasonCode ?? null,
    status: {
      kind,
      state: over.state ?? "connected",
      degraded: over.degraded ?? false,
      reasonCode: over.reasonCode ?? null,
      sinceTs: over.sinceTs ?? NOW_TS,
      lastEventTs: over.lastEventTs ?? NOW_TS,
    },
  });
}

/** 一帧一记：写帧通道用数组冒充，好断「一控件一帧」与载荷形制 */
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
    phase: () => "open",
    now: () => NOW_TS,
  });
  const mount = root.querySelector(OPS_ANCHORS.mountFor("source"));
  const field = (key) => mount.querySelector(PANEL_ANCHORS.srcField(key));
  const read = (sel) => mount.querySelector(`[data-lh-ops="${sel}"]`);
  const tabOf = (kind) => mount.querySelector(PANEL_ANCHORS.srcTab(kind));
  /** 当前位（DEC-105 的三枚 radio）：按 `.checked` 认，不认 value 属性——那三枚的 value 恒等于自己那一档 */
  const selectedKind = () => SOURCE_KINDS.filter((k) => tabOf(k)?.checked === true);
  /**
   * 提交一次控件改动。通道那一格是 radio：真浏览器里点 label 会把同组其它枚弹开并给被点的那枚
   * `checked=true`，再发 `change`（target 是 input）；假根没有这套互斥，所以这里手工补齐，
   * 免得判据只覆盖「值传对了」而漏掉「当前位真的换了」。
   */
  const commit = (key, patch) => {
    if (key === SOURCE_FIELDS.active) {
      const hit = tabOf(patch.value);
      const node =
        hit ??
        makeNode({
          tag: "input",
          attrs: {
            "data-lh-ops-src": SOURCE_FIELDS.active,
            "data-lh-ops-kind": String(patch.value),
            value: String(patch.value),
            type: "radio",
          },
        });
      if (hit !== null) {
        for (const kind of SOURCE_KINDS) {
          const tab = tabOf(kind);
          if (tab !== null) tab.checked = kind === patch.value;
        }
      }
      mount.fire("change", node);
      return node;
    }
    const node = field(key);
    if (patch.value !== undefined) node.value = patch.value;
    if (patch.checked !== undefined) node.checked = patch.checked;
    mount.fire("change", node);
    return node;
  };
  return { collector, sent, root, panels, mount, field, read, commit, tabOf, selectedKind };
}

/* ------------------------------------------------------------------ *
 * 1. 壳与挂载
 * ------------------------------------------------------------------ */

test("壳：四个控件位、三块读数容器、且明写「热改不写盘」", () => {
  const html = renderSourceShell();
  const keys = [...html.matchAll(/data-lh-ops-src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    keys,
    [
      // 通道那一格是三枚同组 radio（DEC-105），所以 active 锚出现三次的形制是预期的
      ...SOURCE_KINDS.map(() => SOURCE_FIELDS.active),
      SOURCE_FIELDS.seed,
      SOURCE_FIELDS.enhancerEnabled,
      SOURCE_FIELDS.enhancerAckRisk,
    ],
    `控件锚与 SOURCE_FIELDS 不同源（漏一枚就没有写通道，多一枚是死控件）：${JSON.stringify(keys)}`,
  );
  for (const anchor of [
    "src-effect",
    "src-link",
    "src-scope",
    SOURCE_TABS_ANCHOR,
    SOURCE_PANEL_ANCHOR,
  ]) {
    assert.equal(
      html.split(`data-lh-ops="${anchor}"`).length - 1,
      1,
      `读数容器 ${anchor} 应当有且只有一枚`,
    );
  }
  /* DEC-105：通道那一格是 tab 条（三枚同组原生 radio），不是下拉。
     下拉的三宗罪都在这页说过：看不见另外两档、切换要两次交互、当前位被折进控件里读不出代价。 */
  assert.equal(
    html.split("<select").length - 1,
    0,
    "通道切换件又退回下拉（DEC-105 已换形制，回滚要连本条判据一起撤）",
  );
  const kinds = [...html.matchAll(/data-lh-ops-kind="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    kinds,
    [...SOURCE_KINDS],
    `tab 条的档集与契约 SOURCE_KINDS 不同源（少一枚就没有写通道，多一枚是死档）：${JSON.stringify(kinds)}`,
  );
  assert.equal(html.split('type="radio"').length - 1, SOURCE_KINDS.length, "每档一枚原生 radio");
  assert.deepEqual(
    [...html.matchAll(/name="([^"]+)"/g)].map((m) => m[1]),
    SOURCE_KINDS.map(() => SOURCE_TAB_GROUP),
    "三枚 radio 不同名就不是互斥组（能同时按下两档，切通道就成了多值）",
  );
  assert.match(html, /role="radiogroup"/, "整组没有语义名，读屏只念到三枚孤立控件");
  // 反证：role 只到 radiogroup 为止——本层没有方向键接线，标 tablist 就是兑现不了的 ARIA 承诺
  assert.equal(/role="tablist"|role="tab"/.test(html), false, "出现了没接线的 tab 语义");
  assert.match(html, /不写盘/, "热改不落盘这件事必须写在页面上，不能只在文档里");
  assert.match(html, /config\.apply/, "页面上要点名走的是哪条写通道");
  /* 反向点名句（DEC-92 §9 项 3：点名补成双向）。原先只有参数配置页单向指过来，本页 0 命中；
     断的是渲染出来的 HTML 而不是源码注释——那句沿用 .lh-src-hint 说明行，不新造控件。 */
  assert.match(html, /参数配置/, "数据源页没反向点名「参数配置」页（点名仍是单边就违裁）");
  // 契约区间要落到控件属性上：只写 min 时浏览器给的 valuemax 是 0，超限值只剩发帧前那道现校。
  const pack = JSON.parse(readRepo("contract/gateway-v1.json"));
  const seedField = pack.configFields.rows.find((f) => f.path === "source.seed");
  const seedInput = html.match(/<input[^>]*data-lh-ops-src="seed"[^>]*>/)?.[0] ?? "";
  assert.equal(
    `${seedInput.includes(`min="${String(SOURCE_SEED_MIN)}"`)}|${seedInput.includes(
      `max="${String(SOURCE_SEED_MAX)}"`,
    )}`,
    "true|true",
    `种子控件缺 min/max 属性：${seedInput}`,
  );
  assert.equal(Number(seedField.max), SOURCE_SEED_MAX, "页面常数与契约上限不同源");
  assert.equal(Number(seedField.min), SOURCE_SEED_MIN, "页面常数与契约下限不同源");
  // 反向锁：本页只有**一枚**动作位，且它就是凭据提交（DEC-95 卡 A 把留位翻成真写面那一枚）。
  // 多一枚就是没有接线的死按钮——`panels.ts` 只认 CRED_SEND_ACTION 这一个 act 值。
  const acts = [...html.matchAll(/data-lh-ops-act="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    acts,
    [sourcesMod.CRED_SEND_ACTION],
    `动作位与凭据提交按钮不同源（要么多画了死控件，要么写面按钮换了名）：${JSON.stringify(acts)}`,
  );
  assert.equal(
    new RegExp(`data-lh-ops-act="(?!${sourcesMod.CRED_SEND_ACTION}")`).test(html),
    false,
    "出现了没接线的动作位",
  );
  // 反证（收集器不恒真）：把 seed 锚抄掉，键集要报缺
  const stripped = html.replace('data-lh-ops-src="seed"', 'data-lh-ops-x="seed"');
  assert.equal(
    [...stripped.matchAll(/data-lh-ops-src="([^"]+)"/g)].length,
    SOURCE_KINDS.length + 2,
    "控件锚收集器漏判（上面那条形制断言就是空转）",
  );
});

test("挂载：source 页的壳被换成面板体，缺位会被点名而不是画在空气里", () => {
  const h = commit_less();
  assert.deepEqual(h.panels.missing(), [], "挂载后仍有缺位锚点（壳与接线对不上）");
  assert.equal(h.mount.classList.contains("lh-ops-body"), true, "挂载点没换成面板体样式");
  assert.equal(h.mount.classList.contains("lh-ops-slot"), false, "占位样式还留在已挂载的面板上");
  // 反证：容器换进 DOM 时摘掉 src-link 的夹具必须被点名（模拟"改了面板体、忘了这里的锚"）
  const bare = makeRoot();
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(snapshotFrame());
  const slot = bare.querySelector(OPS_ANCHORS.mountFor("source"));
  Object.defineProperty(slot, "innerHTML", {
    get: () => slot._html,
    set: (html) => {
      const cut = html.replace('data-lh-ops="src-link"', 'data-lh-ops="src-link-gone"');
      if (cut === html) throw new Error("夹具没改动到容器（这条反证是空转）");
      slot._html = cut;
      slot.kids = parseTags(cut);
    },
  });
  const panels = mountOpsPanels({ root: bare, collector, send: () => true });
  assert.deepEqual(
    panels.missing().filter((name) => name.includes("src-link")),
    ["src-link"],
    `摘掉容器后没被点名：${JSON.stringify(panels.missing())}`,
  );
});

/** 与 harness 同setup但不含任何提交动作（挂载断言用，免得把 commit 的副作用混进来） */
function commit_less() {
  return harness();
}

/* ------------------------------------------------------------------ *
 * 2. 现校投影
 * ------------------------------------------------------------------ */

test("投影：没有快照就没有现值——控件不猜、帧不发", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  const cfg = sourceConfigOf(collector);
  assert.equal(cfg.ready, false, "extensions 为 null 时不该装作有配置");
  assert.equal(cfg.active, "");
  assert.equal(cfg.seed, null);
  assert.equal(cfg.seedText, "");
  // 契约要整数：非整数只进原样文本，不进控件值（悄悄 floor 等于改了快照）
  collector.applyEnvelope(
    env("session.snapshot", {
      config: {
        source: { active: "open", seed: 2.5, enhancer: { enabled: true, ackRisk: false } },
      },
      link: {},
      session: {},
    }),
  );
  const odd = sourceConfigOf(collector);
  assert.equal(odd.ready, true);
  assert.equal(odd.active, "open");
  assert.equal(odd.seed, null, "2.5 被当成整数读数写进控件了");
  assert.equal(odd.seedText, "2.5", "非整数的现值要在界面上隐身");
  assert.equal(odd.enhancerEnabled, true);
  assert.equal(odd.enhancerAckRisk, false);
  // 坏形制不炸：source 是字符串 / 缺 enhancer 段
  const junk = createOpsCollector({ now: () => NOW_TS });
  junk.applyEnvelope(env("session.snapshot", { config: { source: "stub" }, link: 3, session: [] }));
  assert.equal(sourceConfigOf(junk).ready, false, "形制外的 source 段被当成了有效读数");
  assert.equal(linkReadOf(junk).from, "none", "坏 link 段被读成了有读数");
});

test("链路读数：广播优先于快照，且说不出出处就不外显", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  assert.equal(linkReadOf(collector).from, "none");
  collector.applyEnvelope(
    snapshotFrame({ active: "stub", link: { kind: "stub", state: "connected" } }),
  );
  assert.equal(linkReadOf(collector).from, "snapshot");
  collector.applyEnvelope(
    linkFrame("open", { state: "unconfigured", reasonCode: "source-not-ready" }),
  );
  const live = linkReadOf(collector);
  assert.equal(live.from, "link.status");
  assert.equal(live.kind, "open");
  assert.equal(live.state, "unconfigured");
  assert.equal(live.reasonCode, "source-not-ready");
  assert.equal(live.degraded, false);
  const html = renderSourceLinkRead(live);
  assert.match(html, /link\.status 广播/, "读数没说出它是从哪一条来的");
  assert.match(html, /source-not-ready/, "理由码被中文标签吃掉了");
  // 反向锁：占位源的 available 在状态帧里没有字段源，不许冒充实测读数（同 T-2.7 诊断面规矩）
  assert.equal(
    renderSourceLinkRead(live).includes("available"),
    false,
    "外显了一个帧里根本没有的字段",
  );
  const probe = renderSourceLinkRead({ ...live, kind: "open" });
  assert.equal(probe.includes("available"), false, "available 的收集器恒真（上面那条空转）");
  assert.match(renderSourceLinkRead(linkReadOf(createOpsCollector())), /还没收到 link\.status/);
});

/* ------------------------------------------------------------------ *
 * DEC-96 · 五道自检的 C2 档（2026-12-25 落码轮）
 *
 * 落码前这一道只有「占位源旁证 → 不满足」和「读不到 → 未接入」两档，因为本机层确实没有字段源。
 * enhancer 落码后多了一枚**读数**：`enhancer-*` 这族理由码只由 `internal/enhancer` 发（现读：
 * `reasonDisabled` / `reasonRoomUnset` / `reasonLinkUp` / `reasonEgressDenied`），注册表占位源给的
 * 是 `source-not-ready`（`internal/source/sources.go:130`）。所以这一道现在能判绿，但**只能按前缀判**——
 * 放宽成「任何非空理由码」就把 stub 的读数也算成落码，那是把绿写成假绿。
 * ------------------------------------------------------------------ */

test("C2 三档：占位源判不满足、enhancer 族理由码判满足、其余判读不出", () => {
  const cfg = {
    ready: true,
    active: "enhancer",
    seed: 0,
    seedText: "0",
    enhancerEnabled: true,
    enhancerAckRisk: true,
  };
  const view = {
    idRef: "primary",
    sessdataRef: "enhancer",
    room: "set(len=8)",
    sessdata: "missing",
    reloadRequired: false,
  };
  const base = {
    kind: "enhancer",
    state: "connected",
    degraded: false,
    sinceTs: null,
    from: "snapshot",
    receivedTs: NOW_TS,
  };
  const c2 = (over) =>
    sourcesMod.credCheckRows(cfg, { ...base, ...over }, view).find((row) => row.id === "C2");

  const notReady = c2({ reasonCode: "source-not-ready", kind: "open", state: "unconfigured" });
  assert.equal(notReady.tone, "bad", "占位源的旁证没被判成不满足");
  assert.match(notReady.detail, /source-not-ready/, "不满足的理由没带上那枚理由码");

  const up = c2({ reasonCode: "enhancer-link-up" });
  assert.equal(up.tone, "ok", "enhancer 落码后这一道仍判读不出");
  assert.match(up.detail, /enhancer-link-up/, "满足的判据没说出是哪枚理由码给的");
  // 双开关缺一仍是「代码在跑」，缺的那道由 C3 点名——这一格不许替 C3 说差项
  const disabled = c2({ reasonCode: "enhancer-disabled", state: "unconfigured" });
  assert.equal(disabled.tone, "ok");
  assert.match(disabled.detail, /enhancer-disabled/);

  assert.equal(
    c2({ reasonCode: "stub-seed", kind: "stub" }).tone,
    "none",
    "非本族的理由码被判成了落码",
  );
  assert.equal(c2({ reasonCode: "link-up" }).tone, "none", "前缀判据被放宽成了「任何非空理由码」");
  assert.equal(
    c2({ reasonCode: null, kind: "", state: "" }).tone,
    "none",
    "没有任何链路读数时被当成了有读数",
  );
});

/* ------------------------------------------------------------------ *
 * 3. 发帧形制
 * ------------------------------------------------------------------ */

test("发帧：一控件一帧、单一键路径、值现校", () => {
  const h = harness();
  h.commit(SOURCE_FIELDS.active, { value: "open" });
  assert.equal(h.sent.length, 1, "一次控件提交发了多帧（DEC-94 的单键路径口径破了）");
  assert.equal(h.sent[0].type, CONFIG_APPLY_TYPE);
  const src = h.sent[0].payload.patch.source;
  assert.deepEqual(Object.keys(src), ["active"], `载荷里混进了第二个键：${JSON.stringify(src)}`);
  assert.equal(src.active, "open");
  // seed 与两枚开关各自独立成帧
  h.commit(SOURCE_FIELDS.seed, { value: "7" });
  h.commit(SOURCE_FIELDS.enhancerEnabled, { checked: true });
  h.commit(SOURCE_FIELDS.enhancerAckRisk, { checked: true });
  assert.equal(h.sent.length, 4);
  assert.deepEqual(Object.keys(h.sent[1].payload.patch.source), ["seed"]);
  assert.equal(h.sent[1].payload.patch.source.seed, 7, "种子被当成字符串发出去了");
  assert.deepEqual(Object.keys(h.sent[2].payload.patch.source.enhancer), ["enabled"]);
  assert.equal(h.sent[2].payload.patch.source.enhancer.enabled, true);
  assert.deepEqual(Object.keys(h.sent[3].payload.patch.source.enhancer), ["ackRisk"]);
});

test("拒发：不知道现值 / 形制外的值都不发帧，并把原因写在读数里", () => {
  const h = harness(null);
  h.commit(SOURCE_FIELDS.active, { value: "open" });
  assert.deepEqual(h.sent, [], "没有快照也发了帧（等于盲改运行态）");
  assert.match(h.read("src-effect").innerHTML, /尚未收到 session\.snapshot/);

  const h2 = harness();
  h2.commit(SOURCE_FIELDS.active, { value: "gateway" });
  assert.equal(h2.sent.length, 0, "三档之外的通道名被发了出去");
  assert.match(h2.read("src-effect").innerHTML, /不在三档通道里/);

  h2.commit(SOURCE_FIELDS.seed, { value: "abc" });
  assert.equal(h2.sent.length, 0, "非数字种子发出去了");
  assert.match(h2.read("src-effect").innerHTML, /种子要整数/);

  h2.commit(SOURCE_FIELDS.seed, { value: "-3" });
  assert.equal(h2.sent.length, 0, "越界种子发出去了");
  assert.match(h2.read("src-effect").innerHTML, /种子要落在 0～1e9/);

  // 未知锚点不参与分派（第四枚之外的名字一律不认）
  h2.mount.fire("change", { dataset: { lhOpsSrc: "room" }, value: "1", checked: false });
  assert.equal(h2.sent.length, 0, "认下了不存在的控件位");
  assert.equal(isSourceField("room"), false);
  assert.equal(isSourceField(SOURCE_FIELDS.enhancerAckRisk), true);
});

/* ------------------------------------------------------------------ *
 * 4. 无回执下的在途与旁证
 * ------------------------------------------------------------------ */

test("在途：帧发出后，旧快照不许把控件刷回改动之前的值", () => {
  const h = harness();
  assert.deepEqual(
    h.selectedKind(),
    ["stub"],
    "初始值没从快照带进当前位（radio 的 value 恒等于自己那一档，只能看 checked）",
  );
  h.commit(SOURCE_FIELDS.active, { value: "open" });
  // 中间插一条与本页无关的帧：面板会重画，此时快照里的 config 还是 stub
  h.collector.applyEnvelope(env("theme.state", { name: "demo" }));
  assert.deepEqual(h.selectedKind(), ["open"], "在途改动被旧快照回滚了");
  assert.deepEqual(h.panels.sourceModel().heldPaths(), ["source.active"]);
  assert.match(h.read("src-effect").innerHTML, /待对齐/);
  assert.match(h.read("src-effect").innerHTML, /等 link\.status 或下一次快照佐证/);
});

test("切换件（DEC-105）：三档并排、当前档说明随当前位走，同一段话不在两处重复", () => {
  const tabs = renderSourceTabs();
  for (const kind of SOURCE_KINDS) {
    assert.ok(
      tabs.includes(`<code class="lh-ops-tab-k">${kind}</code>`),
      `tab 上没有契约通道码 ${kind}`,
    );
  }
  const h = harness();
  const panel = () => h.read(SOURCE_PANEL_ANCHOR).innerHTML;
  assert.deepEqual(h.selectedKind(), ["stub"], "挂载即对齐时当前位没落到快照那一档");
  assert.match(panel(), /本机演示流/, "stub 档的说明没进面板");
  assert.equal(
    h.read("src-effect").innerHTML.includes("通道说明"),
    false,
    "通道说明同时挂在改动结论区与面板里（DEC-105 起只该有一处）",
  );
  h.commit(SOURCE_FIELDS.active, { value: "enhancer" });
  assert.deepEqual(h.selectedKind(), ["enhancer"], "点档没换当前位");
  assert.match(panel(), /双开关同真且已填房间号/, "面板文案没跟着换档");
  // 在途优先：与控件同一条判据——旧快照不许把面板刷回改动之前的档
  h.collector.applyEnvelope(env("theme.state", { name: "demo" }));
  assert.match(panel(), /双开关同真且已填房间号/, "在途改动被旧快照回滚了面板");
  // 面板只在换档时重画（同表体的理由：无谓重建节点会把焦点与选区打掉）
  const painted = panel();
  h.collector.applyEnvelope(env("theme.state", { name: "demo-2" }));
  assert.equal(panel(), painted, "同档重画了面板");
});

test("切换件：未知通道名不猜当前位，面板点名它不在三档里", () => {
  assert.match(renderSourceChannelPanel("gateway"), /不在三档通道里/);
  assert.match(renderSourceChannelPanel(""), /还没收到 session\.snapshot/);
  const h = harness();
  h.commit(SOURCE_FIELDS.active, { value: "open" });
  assert.equal(h.selectedKind().length, 1, "当前位不止一枚（互斥没生效）");
  // 反证：三档之外没有第四枚 radio，形制外的值只能靠现校拒发（见「拒发」那条）
  assert.equal(h.tabOf("gateway"), null, "切换件里出现了契约之外的档位");
});

test("旁证一：切通道后那条 link.status 才算证据，握手时的旧广播不算", () => {
  const h = harness();
  // 发出**之前**就有的一条广播（kind=open）不能替刚发的帧作证
  h.collector.applyEnvelope(linkFrame("open"));
  h.commit(SOURCE_FIELDS.active, { value: "enhancer" });
  let out = h.panels
    .sourceModel()
    .outcomes()
    .map((o) => o.text);
  assert.equal(
    out.some((t) => t.includes("link.status 已回显")),
    false,
    "把发出之前的广播当成了本次改动的旁证",
  );
  h.collector.applyEnvelope(
    linkFrame("enhancer", { state: "unconfigured", reasonCode: "source-disabled" }),
  );
  out = h.panels
    .sourceModel()
    .outcomes()
    .map((o) => o.text);
  assert.ok(
    out.some((t) => t === "link.status 已回显 kind=enhancer"),
    `新广播没被认成旁证：${JSON.stringify(out)}`,
  );
  // 旁证不等于对齐：没有新快照就仍在途（权威值只能来自下一次 session.snapshot）
  assert.deepEqual(h.panels.sourceModel().heldPaths(), ["source.active"]);
  assert.match(h.read("src-link").innerHTML, /unconfigured/);
});

test("旁证二：新快照是权威对齐点，值不一致要说「不一致」而不是悄悄吞下", () => {
  const h = harness();
  h.commit(SOURCE_FIELDS.active, { value: "open" });
  h.collector.applyEnvelope(snapshotFrame({ active: "open" }));
  const texts = h.panels
    .sourceModel()
    .outcomes()
    .map((o) => o.text);
  assert.ok(
    texts.some((t) => t === "快照已对齐为 open"),
    `对齐结论没出来：${JSON.stringify(texts)}`,
  );
  assert.deepEqual(h.panels.sourceModel().heldPaths(), [], "对齐后仍占着在途位");
  assert.deepEqual(h.selectedKind(), ["open"], "快照对齐后当前位没跟上");

  // 反方向：网关没接受（快照还是旧值）
  const h2 = harness();
  h2.commit(SOURCE_FIELDS.active, { value: "enhancer" });
  h2.collector.applyEnvelope(snapshotFrame({ active: "stub" }));
  const bad = h2.panels.sourceModel().outcomes();
  assert.ok(
    bad.some((o) => o.text === "快照显示 stub，与发出的 enhancer 不一致" && o.tone === "bad"),
    `分歧被静默吞掉了：${JSON.stringify(bad)}`,
  );
  assert.deepEqual(h2.selectedKind(), ["stub"], "权威值没夺回当前位");
});

test("enhancer 两枚：没有旁证就只有「等快照」这一句话，且双开关只开一枚要点名", () => {
  const h = harness();
  h.commit(SOURCE_FIELDS.enhancerEnabled, { checked: true });
  assert.match(h.read("src-effect").innerHTML, /无回执帧：等下一次快照才看得见/);
  assert.deepEqual(h.panels.sourceModel().heldPaths(), ["source.enhancer.enabled"]);
  const dual = h.panels.sourceModel().dualSwitchNotice();
  assert.match(dual, /只开了一个/, "两枚开关只开了一枚却没点名（热改不会报错，界面不说就是埋雷）");
  assert.match(dual, /跨字段校验/);
  h.commit(SOURCE_FIELDS.enhancerAckRisk, { checked: true });
  assert.equal(
    h.panels.sourceModel().dualSwitchNotice(),
    "",
    "两枚同真后还在报双开关问题（判据看的是当前形制而不是最后一次动作）",
  );
});

test("seed：改动会让网关重启数据源，link.status 到达即算旁证；同种子读数为文案不是实测", () => {
  const h = harness();
  h.commit(SOURCE_FIELDS.seed, { value: "11" });
  assert.deepEqual(h.panels.sourceModel().heldPaths(), ["source.seed"]);
  h.collector.applyEnvelope(linkFrame("stub"));
  const texts = h.panels
    .sourceModel()
    .outcomes()
    .map((o) => o.text);
  assert.ok(
    texts.some((t) => t.includes("链路已重启")),
    `重启旁证没落到 seed 上：${JSON.stringify(texts)}`,
  );
  assert.deepEqual(h.panels.sourceModel().heldPaths(), ["source.seed"], "旁证被当成了对齐");
});

/* ------------------------------------------------------------------ *
 * 5. 留位与跨页一致性
 * ------------------------------------------------------------------ */

test("留位：只剩「确实读不到的两项」留位，凭据那一格已翻成真写面", () => {
  const scope = renderSourceScopeRead();
  assert.match(scope, /留位/);
  assert.match(scope, /不 fetch \/status/);
  // DEC-95 卡 A 落地后，这一格再说「凭据不在 ops 这条 WS 上」就是假话：那句留在位说明已退场
  assert.equal(
    scope.includes("EffectiveView 只投影"),
    false,
    "留位格仍宣称凭据没有写帧面（secrets.set 已落，读着像还没做）",
  );
  // 反向锁：仍留位的两项之外不许混进没接线的输入控件——真值输入只在 shell 里，且只这三枚
  assert.equal(/<input/.test(scope), false, "留位格里画了控件（那里的读数根本没有字段源）");
  const shell = renderSourceShell();
  const credInputs = [...shell.matchAll(/<input[^>]*data-lh-ops-cred="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    credInputs,
    [sourcesMod.CRED_FIELDS.room, sourcesMod.CRED_FIELDS.sessdata, sourcesMod.CRED_FIELDS.authCode],
    `凭据控件与 CRED_FIELDS 不同源：${JSON.stringify(credInputs)}`,
  );
  // 真值纪律的控件侧：SESSDATA 必须是密码框且关掉自动填/拼写检查；房间号只收数字
  const sessdata = shell.match(/<input[^>]*data-lh-ops-cred="sessdata"[^>]*>/)?.[0] ?? "";
  assert.equal(
    `${/type="password"/.test(sessdata)}|${sessdata.includes('autocomplete="off"')}|${sessdata.includes("spellcheck=")}`,
    "true|true|true",
    `SESSDATA 控件缺三项之一（明文字符 / 浏览器自动填 / 拼写检查都会把凭据留在别处）：${sessdata}`,
  );
  const room = shell.match(/<input[^>]*data-lh-ops-cred="room"[^>]*>/)?.[0] ?? "";
  assert.equal(
    `${room.includes('inputmode="numeric"')}|${room.includes(
      `maxlength="${String(sourcesMod.ROOM_MAX_DIGITS)}"`,
    )}`,
    "true|true",
    `房间号控件缺 inputmode / maxlength：${room}`,
  );
  // 身份码是第三枚真值控件，形制必须与 SESSDATA 同档（同为凭据，不是同为输入框）
  const authCode = shell.match(/<input[^>]*data-lh-ops-cred="authCode"[^>]*>/)?.[0] ?? "";
  assert.equal(
    `${/type="password"/.test(authCode)}|${authCode.includes('autocomplete="off"')}|${authCode.includes("spellcheck=")}`,
    "true|true|true",
    `身份码控件缺三项之一（它会随每次开播覆盖写，留痕面比 SESSDATA 更宽）：${authCode}`,
  );
  // 页面上必须印出「还差三步」的动作口径（DEC-96 §11 的直接产物），且不再留旧稿那句假话
  assert.match(shell, /还差三步/);
  assert.match(shell, /ackRisk|已确认存续与合规风险/);
  assert.equal(
    shell.includes("两条通道都没落码"),
    false,
    "仍写着「两条通道都没落码」——本轮增强链路正在落码，这句已是假话",
  );
  // 两条通道两个落点，页面上要各自说出写去哪（DEC-101 起身份码另有独立一格）
  assert.match(shell, /secrets\.codes/);
  assert.match(shell, /secrets\.credentials\.\*\.authCode/);
});

test("跨页：弹幕页把「帧标注」与「当前通道」分成两行，旧口径的字面已退场", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(snapshotFrame({ active: "stub" }));
  const feed = feedMod.createFeedListModel(collector);
  assert.equal(feed.channelText(), "stub（桩数据）");
  assert.match(feed.channelLinkText(), /stub · connected/);
  const shell = feedMod.renderFeedShell();
  for (const stale of ["open（官方通道）", "unofficial（非官方增强）"]) {
    assert.equal(shell.includes(stale), false, `筛选器还在宣称一条没建立的连接：${stale}`);
  }
  assert.match(shell, /全部标注/);
  assert.match(shell, /标注 open/);
  // 反证：把旧文案抄回来，上面那条谓词要能抓到
  const probe = shell + "<option>unofficial（非官方增强）</option>";
  assert.equal(probe.includes("unofficial（非官方增强）"), true, "旧文案的收集器恒真");
  assert.match(feedMod.renderFeedRead(feed, "", "open"), /标注口径/);
  assert.match(feedMod.renderFeedRead(feed, "", "open"), /当前通道/);
});

/* ------------------------------------------------------------------ *
 * 6. 第三轮精简：参数按通道收口 / 摘要态色 / 无改动静默
 * ------------------------------------------------------------------ */

test("参数按通道收口：stub 只显示种子、enhancer 只显示双开关、open 两者都收起", () => {
  const h = harness();
  const seedBox = () => h.mount.querySelector('[data-lh-ops-value="src-seed-box"]');
  const switches = () => h.mount.querySelector('[data-lh-ops-value="src-switches"]');
  const noParam = () => h.mount.querySelector('[data-lh-ops-value="src-no-param"]');
  assert.deepEqual(
    [seedBox().hidden, switches().hidden, noParam().hidden],
    [false, true, true],
    "stub 档把种子藏了，或把双开关露了出来",
  );
  h.commit(SOURCE_FIELDS.active, { value: "enhancer" });
  assert.deepEqual(
    [seedBox().hidden, switches().hidden, noParam().hidden],
    [true, false, true],
    "enhancer 档的参数组不对",
  );
  h.commit(SOURCE_FIELDS.active, { value: "open" });
  assert.deepEqual(
    [seedBox().hidden, switches().hidden, noParam().hidden],
    [true, true, false],
    "open 档应只留一句「无需额外参数」",
  );
  // 隐藏期间控件节点仍在 DOM 里，在途值与提交链路不丢
  assert.equal(h.field(SOURCE_FIELDS.seed) !== null, true);
  h.commit(SOURCE_FIELDS.seed, { value: "9" });
  assert.equal(h.sent.at(-1).payload.patch.source.seed, 9);
});

test("页头与摘要条已删：只留 #/ops/source，状态改由卡片与顶栏承担", () => {
  const shell = opsShellMod.opsShell("source");
  const start = shell.indexOf('data-lh-ops-page="source"');
  const head = shell.slice(start, shell.indexOf("</header>", start));
  assert.match(head, /#\/ops\/source/, "可照抄的路由标记不该被删");
  assert.equal(head.includes("直播数据源"), false, "source 页头标题没删干净");
  assert.equal(head.includes("选择弹幕来源通道"), false, "source 页头说明没删干净");

  const html = renderSourceShell();
  for (const dead of [
    "lh-src-summary",
    "src-sum-kind",
    "src-sum-link",
    "src-sum-cred",
    "src-dirty",
  ]) {
    assert.equal(html.includes(dead), false, `摘要条残留 ${dead}`);
  }
  const h = harness();
  assert.deepEqual(h.panels.missing(), [], "删掉摘要锚后仍有缺位");
  // 在途改动数仍在改动结论区可读，全站待提交计数仍在顶栏 chip
  h.commit(SOURCE_FIELDS.active, { value: "open" });
  assert.match(h.read("src-effect").innerHTML, /待对齐/);
  assert.notEqual(h.root.querySelector('[data-lh-ops="dirty"]'), null, "顶栏待提交计数的锚被误删");
});

test("无在途热改时改动结论区静默，不与顶部「待对齐 0」重复", () => {
  const h = harness();
  assert.equal(h.read("src-effect").innerHTML, "", "空状态仍画了一行「待对齐 0」");
  h.commit(SOURCE_FIELDS.active, { value: "open" });
  assert.match(h.read("src-effect").innerHTML, /待对齐/);
});

test("四卡说明与明细折叠：默认只留主操作与一行摘要，工程细节一键展开", () => {
  const shell = renderSourceShell();
  assert.equal(shell.includes('class="lh-src-sub"'), false, "卡片副标题仍占着视觉层");
  assert.match(shell, /<details class="lh-src-more lh-src-panel-more">/, "通道说明没折叠");
  assert.match(shell, /<details class="lh-src-more"><summary>数据口径与边界<\/summary>/);
  const cred = sourcesMod.renderCredRead(
    {
      idRef: "primary",
      sessdataRef: "host",
      room: "set(len=8)",
      sessdata: "placeholder",
      reloadRequired: false,
      receivedTs: NOW_TS,
    },
    "",
  );
  assert.match(cred, /房间号 <b>已写入<\/b> · SESSDATA <b>占位<\/b>/);
  assert.match(cred, /<details class="lh-src-more lh-src-cred-more"><summary>回执详情<\/summary>/);
  const link = sourcesMod.renderSourceLinkRead({
    kind: "stub",
    state: "connected",
    degraded: false,
    reasonCode: "stub-link-up",
    sinceTs: NOW_TS,
    from: "snapshot",
    receivedTs: NOW_TS,
  });
  assert.match(link, /<b>connected<\/b>（已连接） · <b>stub<\/b> · stub-link-up/);
  assert.match(link, /<details class="lh-src-more lh-src-link-more"><summary>链路明细<\/summary>/);
});

test("源文本锁：面板层不 fetch、不建第二条连接、无常驻定时器（REQ-8 / AC-A-09）", () => {
  const live = stripComments(
    [readSrc("legacy/ops/sources.ts"), readSrc("legacy/ops/panels.ts")].join("\n"),
  );
  for (const dead of ["fetch(", "new WebSocket", "setInterval(", "setTimeout("]) {
    assert.equal(
      live.includes(dead),
      false,
      `本机层面板里出现了 ${dead}——取数只能经 collect.ts，刷新只能由帧到达/操作驱动`,
    );
  }
  // 反证：谓词真的在跑
  assert.equal(stripComments("a\n// fetch(\n/* setTimeout( */ b\nfetch(").includes("fetch("), true);
  assert.equal(stripComments("// fetch(\n/* setTimeout( */").includes("fetch("), false);
  // 配置落点文件的路径字面属于卡 B 的说明文，不在活代码里（真值永不进面板）
  assert.equal(/config\.local\.yaml/.test(live), false, "面板代码里出现了本机配置文件路径");
  // 一控件一帧的形制锁：写帧只带一个叶子键
  assert.equal(
    /patch:\s*\{\s*source:\s*\{\s*\w+:\s*[^,}]+,\s*\w+:/.test(live),
    false,
    "出现了多键 patch（网关记的 changed 路径会与控件对不上号）",
  );
});

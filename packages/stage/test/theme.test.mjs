/**
 * 主题编辑器落地面的模块层判据（DEC-61～DEC-64）：令牌 → CSS 变量、经典分区 markup、
 * 舞台渲染控制器（同结构键只刷变量 / 结构变了先停旧绑定器再挂新）、内存态 theme.state、
 * 编辑器草稿纯函数、位图上传纯函数。
 *
 * 与 link.test.mjs 同一口径：DOM 判据跑在模块层（假根 / 假舞台），假件只实现被触碰的成员。
 * 色值夹具用拼接或预设令牌（仓库 scan-rules 的 color-single-source 同样管测试文件），
 * 位图夹具用 THEME_ASSET_PREFIX 拼，不写裸字面量。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ENVELOPE_VERSION,
  EMPTY_VALUE_PLACEHOLDER,
  STYLE_PRESET_TOKENS,
  hexToRgbChannels,
} from "@soforge/live-layout-shared";
import {
  DEFAULT_THEME_TEXTS,
  STYLE_PRESET_KEYS,
  THEME_ASSET_MAX_CHARS,
  THEME_ASSET_PREFIX,
  THEME_ASSET_TOTAL_MAX_CHARS,
  THEME_BACKGROUND_KINDS,
  THEME_TICKER_ITEM_MAX,
  THEME_TICKER_MAX,
  isValidThemeAsset,
  resolveTheme,
  validateThemeConfig,
} from "@soforge/live-layout-shared/theme";

const SRC = new URL("../src/", import.meta.url);
const LIVE_SRC = new URL("../../../apps/live/src/", import.meta.url);
/** P3：editor 孤岛源迁到 apps/console/src/legacy/editor（draft / image 的 import 落点） */
const CONSOLE_LEGACY_SRC = new URL("../../../apps/console/src/legacy/", import.meta.url);
const compose = await import(new URL("compose.ts", SRC).href);
const classic = await import(new URL("classic/classic.ts", SRC).href);
const runtime = await import(new URL("theme/runtime.ts", SRC).href);
const stageMod = await import(new URL("theme/stage.ts", SRC).href);
const storeMod = await import(new URL("link/store.ts", SRC).href);
const bindMod = await import(new URL("link/bind.ts", SRC).href);
const hud = await import(new URL("hud/hud.ts", SRC).href);
const draftMod = await import(new URL("editor/draft.ts", CONSOLE_LEGACY_SRC).href);
const imageMod = await import(new URL("editor/image.ts", CONSOLE_LEGACY_SRC).href);
const geometry = await import(new URL("geometry.ts", SRC).href);

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const NOW = 1_700_000_000_000;
const ALT_PRIMARY = "#" + ["A1", "B2", "C3"].join("");
const ALT_INK = "#" + ["0f", "1e", "2d"].join("");
/** 合法内嵌位图串（前缀取自导出常量；夹具先自证合法，免得后面的断言建立在脏样本上） */
const asset = (kind = "png", payload = "AAAA") => `${THEME_ASSET_PREFIX}${kind};base64,${payload}`;

const env = (type, payload = {}, shell = {}) => ({
  v: ENVELOPE_VERSION,
  seq: 1,
  ts: NOW,
  source: "gateway",
  type,
  payload,
  ...shell,
});

/** 临时挂全局 document（stage.ts 的页面入口默认取它），用例结束无论成败都还原 */
async function withDocument(doc, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "document");
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    return await fn();
  } finally {
    if (had) globalThis.document = prev;
    else delete globalThis.document;
  }
}

function fakeStage() {
  const st = {
    writes: 0,
    content: "",
    get innerHTML() {
      return st.content;
    },
    set innerHTML(value) {
      st.content = String(value);
      st.writes += 1;
    },
  };
  return st;
}

/** 假 document：根元素记属性 / 变量写入；querySelectorAll 只认 bind.ts 声明的四个锚点 */
function fakeDocument() {
  const cells = hud.defaultMetricCells().map((cell) => {
    const value = { textContent: EMPTY_VALUE_PLACEHOLDER, dataset: { empty: "true" } };
    return {
      key: cell.key,
      value,
      el: {
        dataset: { metric: cell.key },
        querySelector: (sel) => (sel === bindMod.BIND_ANCHORS.cellValue ? value : null),
      },
    };
  });
  const feedNode = { innerHTML: "" };
  const statusNode = {
    classes: [],
    classList: {
      add: (name) => statusNode.classes.push(`+${name}`),
      remove: (name) => statusNode.classes.push(`-${name}`),
    },
  };
  const statusTextNode = { textContent: EMPTY_VALUE_PLACEHOLDER };
  const root = {
    attrs: {},
    props: {},
    propWrites: 0,
  };
  root.setAttribute = (name, value) => {
    root.attrs[name] = value;
  };
  root.style = {
    setProperty: (name, value) => {
      root.props[name] = value;
      root.propWrites += 1;
    },
  };
  return {
    documentElement: root,
    cells,
    feedNode,
    statusNode,
    statusTextNode,
    querySelectorAll(selector) {
      if (selector === bindMod.BIND_ANCHORS.cell) return cells.map((c) => c.el);
      if (selector === bindMod.BIND_ANCHORS.feed) return [feedNode];
      if (selector === bindMod.BIND_ANCHORS.status) return [statusNode];
      if (selector === bindMod.BIND_ANCHORS.statusText) return [statusTextNode];
      return [];
    },
  };
}

/* ------------------------------------------------------------------ *
 * A. 令牌 → CSS 变量
 * ------------------------------------------------------------------ */

test("themeCssVars：35 枚变量键名与 tokens.css 同源，六套预设的令牌逐一落地", () => {
  const cute = resolveTheme({ template: "classic", style: "cute" });
  const vars = runtime.themeCssVars(cute);
  assert.equal(Object.keys(vars).length, 35);
  assert.equal(vars["--lh-color-ink-dim"], STYLE_PRESET_TOKENS.cute.color.inkDim);
  assert.equal(
    vars["--lh-color-ink-dim-rgb"],
    hexToRgbChannels(STYLE_PRESET_TOKENS.cute.color.inkDim),
  );
  assert.equal(vars["--lh-color-surface-alt"], STYLE_PRESET_TOKENS.cute.color.surfaceAlt);
  assert.equal(vars["--lh-alpha-surface"], "0.92");
  assert.equal(vars["--lh-alpha-scrim"], String(STYLE_PRESET_TOKENS.cute.alpha.scrim));
  assert.equal(vars["--lh-radius-sm"], "10px");
  assert.equal(vars["--lh-radius-xl"], "40px");
  assert.equal(vars["--lh-line-hairline"], "1px");
  assert.equal(vars["--lh-line-frame"], "4px");
  assert.equal(vars["--lh-font-display"], STYLE_PRESET_TOKENS.cute.fonts.display);
  assert.equal(vars["--lh-font-body"], STYLE_PRESET_TOKENS.cute.fonts.body);
  assert.equal(vars["--lh-theme-bg-image"], "none");

  for (const style of STYLE_PRESET_KEYS) {
    const t = resolveTheme({ template: "cyber", style });
    const v = runtime.themeCssVars(t);
    assert.equal(Object.keys(v).length, 35, `${style} 的变量键数不对`);
    for (const [key, value] of Object.entries(t.colors)) {
      const cssKey = "--lh-color-" + key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
      assert.equal(v[cssKey], value, `${style}.${key} 没落到 ${cssKey}`);
      assert.equal(
        v[`${cssKey}-rgb`],
        hexToRgbChannels(value),
        `${style}.${key} 的 RGB 通道没落到 ${cssKey}-rgb（DEC-68）`,
      );
    }
    for (const [key, value] of Object.entries(t.radius)) {
      assert.equal(v[`--lh-radius-${key}`], `${String(value)}px`);
    }
    for (const [key, value] of Object.entries(t.lineWidth)) {
      assert.equal(v[`--lh-line-${key}`], `${String(value)}px`);
    }
    for (const [key, value] of Object.entries(t.alpha)) {
      assert.equal(v[`--lh-alpha-${key}`], String(value));
    }
  }
});

test("--lh-theme-bg-image：只有 image 档且资源非空才出 url()，其余档一律 none", () => {
  const png = asset("png");
  assert.equal(isValidThemeAsset(png), true, "位图夹具本身必须合法");
  const imgTheme = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: { background: { kind: "image", image: png } },
  });
  assert.equal(runtime.themeCssVars(imgTheme)["--lh-theme-bg-image"], `url("${png}")`);
  const plainWithImage = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: { background: { kind: "plain", image: png } },
  });
  assert.equal(runtime.themeCssVars(plainWithImage)["--lh-theme-bg-image"], "none");
  const gradient = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: { background: { kind: "gradient" } },
  });
  assert.equal(runtime.themeCssVars(gradient)["--lh-theme-bg-image"], "none");
  const imageNoAsset = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: { background: { kind: "image" } },
  });
  assert.equal(runtime.themeCssVars(imageNoAsset)["--lh-theme-bg-image"], "none");
});

test("applyThemeToRoot：data-template / data-style + 35 枚变量整表写到根元素", () => {
  const theme = resolveTheme({
    template: "classic",
    style: "game",
    overrides: { colors: { primary: ALT_PRIMARY }, radius: { xl: 48 } },
  });
  const attrs = {};
  const props = {};
  let writes = 0;
  const root = {
    setAttribute(name, value) {
      attrs[name] = value;
    },
    style: {
      setProperty(name, value) {
        props[name] = value;
        writes += 1;
      },
    },
  };
  runtime.applyThemeToRoot(theme, root);
  assert.deepEqual(attrs, { "data-template": "classic", "data-style": "game" });
  assert.deepEqual(props, runtime.themeCssVars(theme));
  assert.equal(writes, 35);
  assert.equal(props["--lh-color-primary"], ALT_PRIMARY);
  assert.equal(props["--lh-radius-xl"], "48px");

  // 换风格档：写的是同一组键（键集稳定，不是增量补丁）
  const ink = resolveTheme({ template: "classic", style: "ink" });
  const inkProps = {};
  runtime.applyThemeToRoot(ink, {
    setAttribute() {},
    style: {
      setProperty(name, value) {
        inkProps[name] = value;
      },
    },
  });
  assert.deepEqual(Object.keys(inkProps).sort(), Object.keys(props).sort());
  assert.equal(inkProps["--lh-font-display"], ink.fonts.display);
  assert.notEqual(ink.fonts.display, theme.fonts.display);
});

/* ------------------------------------------------------------------ *
 * B. 经典分区模板与模板选择
 * ------------------------------------------------------------------ */

test("classicMarkup：五分区包围盒与布局表同源，全在安全区内且两两不重叠", () => {
  const theme = resolveTheme({ template: "classic", style: "cute" });
  const markup = classic.classicMarkup(theme);
  assert.ok(
    // 根节点自 DEC-102 起还带 data-bg-kind（云朵挂在 .lh-classic 的伪元素上，按档撤掉），故不收尾于 `>`
    markup.startsWith('<div class="lh-classic" data-template="classic" data-style="cute"'),
  );
  assert.ok(
    markup.includes('<div class="lh-classic-bg" data-bg-kind="plain" aria-hidden="true"></div>'),
  );
  assert.equal(markup.includes("lh-classic-decor"), false, "没有立绘素材却画了立绘节点");

  const safe = geometry.SAFE;
  const names = Object.keys(classic.CLASSIC_LAYOUT);
  assert.deepEqual(names.slice().sort(), ["banner", "labels", "main", "rank", "side"]);
  const rects = names.map((name) => classic.CLASSIC_LAYOUT[name]);
  for (const [i, name] of names.entries()) {
    const rect = rects[i];
    assert.ok(
      rect.x >= safe.x &&
        rect.y >= safe.y &&
        rect.x + rect.w <= safe.x + safe.w &&
        rect.y + rect.h <= safe.y + safe.h,
      `${name} 越出安全区`,
    );
    const open =
      `  <section class="lh-classic-region lh-classic-${name}" data-region="${name}"` +
      ` data-filled="true" data-bbox="${String(rect.x)},${String(rect.y)},${String(rect.w)},${String(rect.h)}"` +
      ` style="left:${String(rect.x)}px;top:${String(rect.y)}px;width:${String(rect.w)}px;height:${String(rect.h)}px">`;
    assert.ok(markup.includes(open), `${name} 的开启标签与 CLASSIC_LAYOUT 不同源`);
  }
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
      assert.ok(apart, `${names[i]} 与 ${names[j]} 重叠`);
    }
  }
  assert.equal((markup.match(/class="lh-classic-region /g) ?? []).length, 5);
  assert.equal((markup.match(/data-filled="true"/g) ?? []).length, 5);
  assert.equal((markup.match(/<span class="lh-classic-pill">/g) ?? []).length, 4);
  for (const label of DEFAULT_THEME_TEXTS.labels) {
    assert.ok(
      markup.includes(`<span class="lh-classic-pill">${label}</span>`),
      `默认胶囊 ${label} 没画`,
    );
  }
  assert.ok(markup.includes(DEFAULT_THEME_TEXTS.welcome));
  assert.ok(markup.includes(DEFAULT_THEME_TEXTS.rankTitle));
});

test("classicMarkup：绑定锚点与 cyber 同形（指标格 / 事件流 / 链路标记），换模板不换接线", () => {
  const theme = resolveTheme({ template: "classic", style: "cute" });
  const markup = classic.classicMarkup(theme);
  const cells = hud.defaultMetricCells();
  assert.equal(cells.length, 6, "默认白名单恰好六格（DEC-65 撤下求讲解）");
  const cols = Math.ceil(cells.length / 2);
  assert.ok(
    markup.includes(
      `    <div class="lh-cells" style="grid-template-columns: repeat(${String(cols)}, 1fr); grid-template-rows: repeat(2, 1fr)">`,
    ),
    "主窗指标格是 3×2 网格（cols 由白名单长度推出）",
  );
  assert.equal((markup.match(/class="lh-cell" data-metric="/g) ?? []).length, cells.length);
  assert.equal((markup.match(/class="lh-cell-value" /g) ?? []).length, cells.length);
  for (const cell of cells) {
    assert.ok(markup.includes(`data-metric="${cell.key}"`), `少了指标锚点 ${cell.key}`);
  }
  assert.equal(markup.includes('data-metric="pinText"'), false, "求讲解格不在经典分区的指标网格里");
  assert.ok(markup.includes('class="lh-classic-side-head"'), "侧栏头部（直播动态 + LIVE）");
  assert.equal(markup.split('data-lh-feed="window"').length - 1, 1);
  assert.ok(markup.includes("lh-feed-empty"));
  assert.ok(markup.includes('class="lh-status" data-lh-status="link"'));
  assert.ok(markup.includes('class="lh-status-dot" aria-hidden="true"'));
  assert.ok(
    markup.includes(
      `class="lh-status-text" data-lh-status="text">${EMPTY_VALUE_PLACEHOLDER}</span>`,
    ),
  );
});

test("分区可配透明：data-filled 跟着 region 开关走，节点与锚点一个不少", () => {
  const sparse = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: { regions: { main: false, labels: false } },
  });
  const markup = classic.classicMarkup(sparse);
  assert.equal((markup.match(/data-filled="false"/g) ?? []).length, 2);
  assert.equal((markup.match(/data-filled="true"/g) ?? []).length, 3);
  assert.equal((markup.match(/class="lh-classic-region /g) ?? []).length, 5);
  assert.equal((markup.match(/<span class="lh-classic-pill">/g) ?? []).length, 4);
  assert.equal((markup.match(/class="lh-cell" data-metric="/g) ?? []).length, 6);
  assert.equal(markup.split('data-lh-feed="window"').length - 1, 1);
  assert.equal(markup.split('data-lh-status="link"').length - 1, 1);
});

test("文案与标签一律过 escapeText：主题文本不能变成标记", () => {
  const theme = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: {
      texts: {
        welcome: "<b>欢迎</b>",
        welcomeSub: 'a & "b"',
        rankTitle: "<script>x</script>",
        rankSub: "a<b",
        labels: ['<img src="x">', "正常标签"],
      },
    },
  });
  const markup = classic.classicMarkup(theme);
  assert.ok(markup.includes("&lt;b&gt;欢迎&lt;/b&gt;"));
  assert.ok(markup.includes("a &amp; &quot;b&quot;"));
  assert.ok(markup.includes("&lt;script&gt;x&lt;/script&gt;"));
  assert.ok(markup.includes("a&lt;b"));
  assert.ok(markup.includes("&lt;img src=&quot;x&quot;&gt;"));
  assert.ok(markup.includes(">正常标签<"));
  for (const raw of ["<b>欢迎", "<script", '<img src="x">', "a<b"]) {
    assert.equal(markup.includes(raw), false, `未转义文本进了 markup：${raw}`);
  }
  assert.equal((markup.match(/<span class="lh-classic-pill">/g) ?? []).length, 2);
});

test("背景档与立绘素材：image 档换 data-bg-kind，左右立绘各自只在非空时出节点", () => {
  const left = asset("png");
  const right = asset("webp");
  const both = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: {
      background: { kind: "image", image: asset("jpeg") },
      decor: { left, right },
    },
  });
  const markup = classic.classicMarkup(both);
  assert.ok(markup.includes('data-bg-kind="image"'));
  assert.ok(
    markup.includes(
      `  <img class="lh-classic-decor lh-classic-decor--left" src="${left}" alt="" />`,
    ),
  );
  assert.ok(
    markup.includes(
      `  <img class="lh-classic-decor lh-classic-decor--right" src="${right}" alt="" />`,
    ),
  );
  assert.equal((markup.match(/<img class="lh-classic-decor /g) ?? []).length, 2);

  const rightOnly = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: { decor: { right } },
  });
  const rMarkup = classic.classicMarkup(rightOnly);
  assert.equal((rMarkup.match(/<img class="lh-classic-decor /g) ?? []).length, 1);
  assert.equal(rMarkup.includes("lh-classic-decor--left"), false);
  assert.ok(rMarkup.includes(`src="${right}"`));

  // cyber 模板同口径（DEC-66）：默认 plain 整屏底景，image 档与左右立绘各自只在非空时出节点
  const cyberBoth = resolveTheme({
    template: "cyber",
    style: "cyber",
    overrides: {
      background: { kind: "image", image: asset("jpeg") },
      decor: { left, right },
    },
  });
  const cyberMarkup = compose.renderOverlayFor(cyberBoth, false);
  assert.ok(
    cyberMarkup.includes('<div class="lh-hud-bg" data-bg-kind="image" aria-hidden="true"></div>'),
  );
  const scene = /  <div class="lh-hud-scene" aria-hidden="true">\n([\s\S]*?)\n  <\/div>/.exec(
    cyberMarkup,
  );
  assert.ok(scene, "cyber 底景与立绘必须包在场景层里（DEC-67）");
  assert.ok(scene[1].includes('class="lh-hud-bg"'));
  assert.ok(scene[1].includes("lh-hud-decor--left"));
  assert.ok(scene[1].includes("lh-hud-decor--right"));
  assert.ok(
    cyberMarkup.includes(`<img class="lh-hud-decor lh-hud-decor--left" src="${left}" alt="" />`),
  );
  assert.ok(
    cyberMarkup.includes(`<img class="lh-hud-decor lh-hud-decor--right" src="${right}" alt="" />`),
  );
  assert.equal((cyberMarkup.match(/<img class="lh-hud-decor /g) ?? []).length, 2);
  const cyberRightOnly = resolveTheme({
    template: "cyber",
    style: "cyber",
    overrides: { decor: { right } },
  });
  const crMarkup = compose.renderOverlayFor(cyberRightOnly, false);
  assert.equal((crMarkup.match(/<img class="lh-hud-decor /g) ?? []).length, 1);
  assert.equal(crMarkup.includes("lh-hud-decor--left"), false);
  assert.ok(crMarkup.includes(`src="${right}"`));

  // DEC-77：形象站位与左右立绘同一条渲染通道 —— 只在非空时出节点，且排在左右之后
  const figure = asset("png", "QUJD");
  const cyberFigure = resolveTheme({
    template: "cyber",
    style: "cyber",
    overrides: { decor: { left, right, figure } },
  });
  const fMarkup = compose.renderOverlayFor(cyberFigure, false);
  assert.ok(
    fMarkup.includes(`<img class="lh-hud-decor lh-hud-decor--figure" src="${figure}" alt="" />`),
    "形象站位非空时必须出场景位图节点",
  );
  assert.equal((fMarkup.match(/<img class="lh-hud-decor /g) ?? []).length, 3);
  assert.ok(
    fMarkup.indexOf("lh-hud-decor--left") < fMarkup.indexOf("lh-hud-decor--figure"),
    "绘制序：左 → 右 → 形象站位",
  );
  assert.ok(fMarkup.includes('<div class="lh-hud-scene" aria-hidden="true">'));
  assert.equal(
    (compose.renderOverlayFor(cyberRightOnly, false).match(/lh-hud-decor--figure/g) ?? []).length,
    0,
    "空素材不出形象节点（也不能出 src=undefined）",
  );
  // classic 不消费形象站位（DEC-77）：即使主题里有，也不出节点、不涨图片数
  const classicFigure = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: { decor: { left, right, figure } },
  });
  const cfMarkup = classic.classicMarkup(classicFigure);
  assert.equal(cfMarkup.includes("lh-classic-decor--figure"), false);
  assert.equal(cfMarkup.includes(figure), false);
  assert.equal((cfMarkup.match(/<img class="lh-classic-decor /g) ?? []).length, 2);
});

test("renderOverlayFor：classic 走经典分区（调试层可选），cyber / null 与默认画面逐字节相同", () => {
  const classicTheme = resolveTheme({ template: "classic", style: "cute" });
  const baseMarkup = classic.classicMarkup(classicTheme);
  assert.equal(compose.renderOverlayFor(classicTheme, false), baseMarkup + "\n");
  const debugMarkup = compose.renderOverlayFor(classicTheme, true);
  assert.ok(debugMarkup.startsWith(baseMarkup));
  assert.ok(debugMarkup.includes('data-layer="debug-safe"'));
  assert.equal(baseMarkup.includes('data-layer="debug-safe"'), false);

  const cyberTheme = resolveTheme({
    template: "cyber",
    style: "game",
    overrides: { regions: { main: false } },
  });
  assert.equal(compose.renderOverlayFor(cyberTheme, false), compose.renderOverlay(false));
  assert.equal(compose.renderOverlayFor(null, false), compose.renderOverlay(false));
  assert.equal(compose.renderOverlayFor(undefined, false), compose.renderOverlay(false));
  const cyberPage = compose.renderOverlayFor(cyberTheme, false);
  assert.ok(cyberPage.includes('data-layer="frame"'));
  assert.equal(cyberPage.includes("lh-classic"), false);
  assert.ok(
    cyberPage.includes('<div class="lh-hud-bg" data-bg-kind="plain" aria-hidden="true"></div>'),
    "cyber 默认画面也有整屏底景（DEC-66）",
  );
  assert.equal((cyberPage.match(/id="lh-main-cutout"/g) ?? []).length, 1, "主视窗镂空（DEC-67）");
  assert.equal((cyberPage.match(/data-part="main-viewport"/g) ?? []).length, 1);
  assert.equal(baseMarkup.includes("lh-main-cutout"), false, "经典分区不套用 cyber 主视窗镂空");
  assert.equal(baseMarkup.includes("lh-hud-scene"), false, "经典分区用 .lh-classic-bg，不是场景层");
  assert.ok(cyberPage.includes(DEFAULT_THEME_TEXTS.welcome), "默认画面含主题欢迎标题");
  assert.ok(compose.renderOverlay(true).includes('data-layer="debug-safe"'));
  assert.equal(compose.renderOverlay(false).includes('data-layer="debug-safe"'), false);

  // cyber 标题条与滚动消息都吃主题文案，且一律过 escapeText（DEC-65 / DEC-73）
  const cyberTexts = resolveTheme({
    template: "cyber",
    style: "tech",
    overrides: {
      texts: {
        welcome: "<i>标题</i>",
        welcomeSub: '副题 & "引"',
        tickerMessages: ["<b>滚动</b>", "安全消息"],
      },
    },
  });
  const cyberWithTexts = compose.renderOverlayFor(cyberTexts, false);
  assert.ok(cyberWithTexts.includes("&lt;i&gt;标题&lt;/i&gt;"));
  assert.ok(cyberWithTexts.includes("副题 &amp; &quot;引&quot;"));
  assert.ok(cyberWithTexts.includes("&lt;b&gt;滚动&lt;/b&gt;"));
  assert.equal(cyberWithTexts.includes("<i>标题</i>"), false);
  assert.equal(cyberWithTexts.includes("<b>滚动</b>"), false);
  assert.equal((cyberWithTexts.match(/安全消息/g) ?? []).length, 2, "两组同内容各渲染一次");

  const cyberEmptyTicker = resolveTheme({
    template: "cyber",
    style: "cyber",
    overrides: { texts: { tickerMessages: [] } },
  });
  const emptyTickerMarkup = compose.renderOverlayFor(cyberEmptyTicker, false);
  const emptyTickerSlot = /<section[^>]*data-slot="metrics"[^>]*>\n([\s\S]*?)\n  <\/section>/.exec(
    emptyTickerMarkup,
  );
  assert.ok(emptyTickerSlot, "metrics 槽缺失");
  assert.equal(
    emptyTickerSlot[1],
    '<div class="lh-ticker"></div>',
    "空列表只留空态容器（CSS :empty 显示空态提示），不回落默认文案",
  );
  assert.equal(emptyTickerMarkup.includes("lh-ticker-track"), false, "空列表不得渲染动画轨道");
});

/* ------------------------------------------------------------------ *
 * C. 舞台渲染控制器
 * ------------------------------------------------------------------ */

test("structureKey：只算会改 markup 的字段；颜色 / 圆角 / 线宽 / 字体 / 透明度 / 风格档不在键里", () => {
  assert.equal(stageMod.structureKey(null), "default");
  const cyber = resolveTheme({
    template: "cyber",
    style: "game",
    overrides: { texts: { welcome: "乙" }, regions: { main: false }, decor: { left: asset() } },
  });
  assert.equal(
    stageMod.structureKey(cyber),
    JSON.stringify([
      "cyber",
      "plain",
      { left: asset(), right: "", figure: "" },
      "乙",
      DEFAULT_THEME_TEXTS.welcomeSub,
      [...DEFAULT_THEME_TEXTS.tickerMessages],
    ]),
    "cyber 模板的 key 认背景档 / 整份 decor（左右立绘 + 形象站位）/ 标题两句文案 / 滚动消息（槽位与边框固定，分区不进结构）",
  );
  const cyberTicker = resolveTheme({
    template: "cyber",
    style: "game",
    overrides: {
      texts: { welcome: "乙", tickerMessages: ["新滚动消息"] },
      decor: { left: asset() },
    },
  });
  assert.notEqual(
    stageMod.structureKey(cyberTicker),
    stageMod.structureKey(cyber),
    "cyber：滚动消息改动要进结构键",
  );
  const cyberRestyled = resolveTheme({
    template: "cyber",
    style: "cute",
    overrides: {
      colors: { primary: ALT_INK },
      alpha: { surface: 0.3 },
      radius: { xl: 10 },
      lineWidth: { frame: 2 },
      fonts: { display: "Custom Sans" },
      texts: { welcome: "乙" },
      decor: { left: asset() },
    },
  });
  assert.equal(
    stageMod.structureKey(cyberRestyled),
    stageMod.structureKey(cyber),
    "cyber：纯样式改动不该让结构键变化",
  );
  const cyberSub = resolveTheme({
    template: "cyber",
    style: "game",
    overrides: { texts: { welcome: "乙", welcomeSub: "丙" }, decor: { left: asset() } },
  });
  assert.notEqual(
    stageMod.structureKey(cyberSub),
    stageMod.structureKey(cyber),
    "cyber：副题改动要进结构键",
  );
  for (const [why, overrides] of [
    ["背景档", { background: { kind: "gradient" } }],
    ["左立绘", { decor: { left: asset("webp") } }],
    ["右立绘", { decor: { right: asset("webp") } }],
    ["形象站位", { decor: { figure: asset("webp") } }],
  ]) {
    const changed = resolveTheme({
      template: "cyber",
      style: "game",
      overrides: { texts: { welcome: "乙" }, decor: { left: asset() }, ...overrides },
    });
    assert.notEqual(
      stageMod.structureKey(changed),
      stageMod.structureKey(cyber),
      `cyber：${why}改动没进结构键`,
    );
  }
  const cyberRegions = resolveTheme({
    template: "cyber",
    style: "game",
    overrides: { texts: { welcome: "乙" }, regions: { main: true }, decor: { left: asset() } },
  });
  assert.equal(
    stageMod.structureKey(cyberRegions),
    stageMod.structureKey(cyber),
    "cyber：分区开关不进结构键（只有 classic 消费）",
  );

  const base = resolveTheme({
    template: "classic",
    style: "cute",
    overrides: { texts: { welcome: "甲" } },
  });
  const key = stageMod.structureKey(base);
  assert.notEqual(key, "cyber");
  assert.notEqual(key, "default");

  const restyled = resolveTheme({
    template: "classic",
    style: "ink",
    overrides: {
      colors: { primary: ALT_INK },
      alpha: { surface: 0.3 },
      radius: { xl: 10 },
      lineWidth: { frame: 2 },
      fonts: { display: "Custom Sans" },
      texts: { welcome: "甲" },
    },
  });
  assert.equal(stageMod.structureKey(restyled), key, "纯样式改动不该让结构键变化");

  for (const [why, overrides] of [
    ["文案", { texts: { welcome: "乙" } }],
    ["分区开关", { regions: { main: false } }],
    ["背景档", { background: { kind: "gradient" } }],
    ["立绘", { decor: { left: asset() } }],
    ["标签", { texts: { welcome: "甲", labels: ["只有一条"] } }],
    ["滚动消息", { texts: { welcome: "甲", tickerMessages: ["另一条"] } }],
  ]) {
    const changed = resolveTheme({ template: "classic", style: "cute", overrides });
    assert.notEqual(stageMod.structureKey(changed), key, `${why}改动没进结构键`);
  }
  // DEC-77：形象站位只有 cyber 消费，classic 分支的键里不能出现它（否则改一张不上屏的图会白重画一次）
  assert.equal(
    stageMod.structureKey(
      resolveTheme({
        template: "classic",
        style: "cute",
        overrides: { texts: { welcome: "甲" }, decor: { figure: asset() } },
      }),
    ),
    key,
    "classic：形象站位改动不该让结构键变化",
  );
});

test("createStageRenderer：同键只刷变量（不重建 DOM）；键变先停旧绑定器再挂新并回填当前数据", async () => {
  const doc = fakeDocument();
  const stageEl = fakeStage();
  const store = storeMod.createStore({ now: () => NOW, giftCoin: 5000 });
  await withDocument(doc, () => {
    const renderer = stageMod.createStageRenderer(stageEl, store);
    assert.equal(renderer.key(), null);

    renderer.apply(null);
    assert.equal(stageEl.writes, 1);
    assert.equal(renderer.key(), "default");
    assert.ok(stageEl.innerHTML.includes('data-layer="frame"'), "零主题应画默认 cyber 边框");
    assert.equal(stageEl.innerHTML.includes("lh-classic"), false);
    assert.equal(doc.documentElement.attrs["data-template"], undefined);
    assert.equal(doc.documentElement.propWrites, 0, "null 主题不写根变量");
    assert.equal(doc.statusTextNode.textContent, "未配置网关");

    const base = resolveTheme({
      template: "classic",
      style: "cute",
      overrides: { colors: { primary: ALT_PRIMARY } },
    });
    renderer.apply(base);
    assert.equal(stageEl.writes, 2);
    assert.equal(renderer.key(), stageMod.structureKey(base));
    assert.notEqual(renderer.key(), "cyber");
    assert.ok(stageEl.innerHTML.includes("lh-classic"), "经典模板没画出来");
    assert.ok(stageEl.innerHTML.includes('data-style="cute"'));
    assert.equal(doc.documentElement.attrs["data-template"], "classic");
    assert.equal(doc.documentElement.attrs["data-style"], "cute");
    assert.equal(doc.documentElement.props["--lh-color-primary"], ALT_PRIMARY);
    assert.equal(doc.documentElement.props["--lh-radius-xl"], `${String(base.radius.xl)}px`);
    assert.equal(doc.documentElement.props["--lh-alpha-surface"], "0.92");
    assert.equal(doc.documentElement.props["--lh-font-display"], base.fonts.display);
    assert.equal(doc.documentElement.props["--lh-theme-bg-image"], "none");
    assert.equal(doc.documentElement.propWrites, 35);
    assert.match(doc.feedNode.innerHTML, /lh-feed-empty/);

    // 订阅已挂：链路状态变化立刻写进（假的）DOM
    store.setPhase("connected");
    assert.equal(doc.statusTextNode.textContent, "实时");
    store.applyEnvelope(env("link.status", { degraded: true }));
    assert.match(doc.statusTextNode.textContent, /链路降级/);
    assert.ok(doc.statusNode.classes.includes("+lh-status--degraded"));

    // 颜色 / 透明度 / 圆角改动：结构键相同 ⇒ 不重建 DOM，只重写根变量
    const recolored = resolveTheme({
      template: "classic",
      style: "cute",
      overrides: { colors: { primary: ALT_INK }, alpha: { surface: 0.5 }, radius: { xl: 48 } },
    });
    assert.equal(stageMod.structureKey(recolored), renderer.key());
    const propWritesBefore = doc.documentElement.propWrites;
    renderer.apply(recolored);
    assert.equal(stageEl.writes, 2, "颜色类改动重建了 DOM");
    assert.ok(doc.documentElement.propWrites > propWritesBefore, "根变量没被重写");
    assert.equal(doc.documentElement.props["--lh-color-primary"], ALT_INK);
    assert.equal(doc.documentElement.props["--lh-radius-xl"], "48px");
    assert.equal(doc.documentElement.props["--lh-alpha-surface"], "0.5");
    assert.equal(doc.documentElement.attrs["data-style"], "cute", "只刷变量不该改风格档属性");

    // 同一个主题对象再 apply 一遍：连变量都不重写
    const propWritesSteady = doc.documentElement.propWrites;
    renderer.apply(recolored);
    assert.equal(doc.documentElement.propWrites, propWritesSteady, "同一对象重复 apply 仍在写变量");

    // 换风格预设（仍同结构键）：只换变量与 data-style
    const restyled = resolveTheme({
      template: "classic",
      style: "ink",
      overrides: { colors: { primary: ALT_INK }, alpha: { surface: 0.5 }, radius: { xl: 48 } },
    });
    assert.equal(stageMod.structureKey(restyled), renderer.key());
    renderer.apply(restyled);
    assert.equal(stageEl.writes, 2);
    assert.equal(doc.documentElement.attrs["data-style"], "ink");
    assert.equal(doc.documentElement.props["--lh-font-display"], restyled.fonts.display);

    // 文案改动 ⇒ 结构键变化：重画 + 新绑定器立刻按当前 store 回填（先清空假节点以证回填）
    const keyBefore = renderer.key();
    doc.statusTextNode.textContent = "";
    doc.feedNode.innerHTML = "";
    for (const c of doc.cells) c.value.textContent = "";
    const retexted = resolveTheme({
      template: "classic",
      style: "ink",
      overrides: {
        colors: { primary: ALT_INK },
        alpha: { surface: 0.5 },
        radius: { xl: 48 },
        texts: { welcome: "新欢迎语" },
      },
    });
    assert.notEqual(stageMod.structureKey(retexted), keyBefore);
    renderer.apply(retexted);
    assert.equal(stageEl.writes, 3);
    assert.ok(stageEl.innerHTML.includes("新欢迎语"));
    assert.match(doc.statusTextNode.textContent, /链路降级/, "重画后新绑定器没回填链路标记");
    assert.match(doc.feedNode.innerHTML, /lh-feed-empty/, "重画后新绑定器没回填事件流");
    for (const c of doc.cells) {
      assert.equal(c.value.textContent, EMPTY_VALUE_PLACEHOLDER, "重画后新绑定器没回填指标格");
    }

    // 切回 cyber 模板：换回默认边框标记，仍是重画
    const game = resolveTheme({ template: "cyber", style: "game" });
    renderer.apply(game);
    assert.equal(stageEl.writes, 4);
    assert.equal(renderer.key(), stageMod.structureKey(game));
    assert.ok(stageEl.innerHTML.includes('data-layer="frame"'));
    assert.equal(stageEl.innerHTML.includes("lh-classic"), false);
    assert.equal(doc.documentElement.attrs["data-template"], "cyber");
    assert.equal(doc.documentElement.attrs["data-style"], "game");

    // dispose 之后旧绑定器不再写画面
    renderer.dispose();
    store.applyEnvelope(env("link.status", { degraded: false }));
    assert.match(doc.statusTextNode.textContent, /链路降级/, "dispose 后绑定器仍在写画面");
  });
  assert.equal("document" in globalThis, false, "测试收尾没还原全局 document");
});

/* ------------------------------------------------------------------ *
 * D. 内存态 theme.state
 * ------------------------------------------------------------------ */

test("store：theme.state 是控制帧 —— 原样存下并通知；缺字段不清旧值；theme.save 不动作", () => {
  const store = storeMod.createStore({ now: () => NOW, giftCoin: 5000 });
  assert.equal(store.theme(), null);
  assert.equal(store.themeConfig(), null);
  assert.equal(store.themeRev(), null);
  let notified = 0;
  const off = store.subscribe(() => {
    notified += 1;
  });

  const first = resolveTheme({ template: "classic", style: "cute" });
  const firstConfig = { template: "classic", style: "cute" };
  assert.equal(
    store.applyEnvelope(env("theme.state", { rev: 3, theme: first, config: firstConfig })),
    "control",
  );
  assert.deepEqual(store.theme(), first);
  assert.deepEqual(store.themeConfig(), firstConfig);
  assert.equal(store.themeRev(), 3);
  assert.equal(notified, 1);
  assert.deepEqual(store.counters(), {
    snapshots: 0,
    events: 0,
    feedApplied: 0,
    linkStatus: 0,
    sessionEnds: 0,
    ignored: 0,
  });
  assert.equal(store.feed().length, 0);
  assert.equal(store.status().text, "未配置网关", "主题帧不该伪装成携带数据的帧");
  assert.equal(store.status().lastKnownTs, null);

  // 没带 config 的主题帧：只换主题与修订号，配置回显保持上一份
  const second = resolveTheme({ template: "cyber", style: "ink" });
  assert.equal(store.applyEnvelope(env("theme.state", { rev: 4, theme: second })), "control");
  assert.deepEqual(store.theme(), second);
  assert.equal(store.themeRev(), 4);
  assert.deepEqual(store.themeConfig(), firstConfig, "缺 config 的主题帧把配置回显冲掉了");
  assert.equal(notified, 2);

  // 畸形载荷：仍是 control，不清掉已收到的主题
  assert.equal(
    store.applyEnvelope(env("theme.state", { rev: "x", theme: "bad", config: 7 })),
    "control",
  );
  assert.deepEqual(store.theme(), second);
  assert.deepEqual(store.themeConfig(), firstConfig);
  assert.equal(store.themeRev(), 4);

  // theme.save 是编辑器发出去的请求帧：观众可见层只记 ignored，不改主题
  const ignoredBefore = store.counters().ignored;
  assert.equal(
    store.applyEnvelope(env("theme.save", { theme: { template: "classic", style: "ink" } })),
    "ignored",
  );
  assert.equal(store.counters().ignored, ignoredBefore + 1);
  assert.deepEqual(store.theme(), second);

  off();
  store.applyEnvelope(env("theme.state", { rev: 5, theme: second }));
  assert.equal(notified, 3, "退订后仍在通知");
});

/* ------------------------------------------------------------------ *
 * E. 编辑器草稿模型（纯函数）
 * ------------------------------------------------------------------ */

test("草稿模型：draftFromConfig 归一化、换预设清覆盖、换模板保留覆盖、逐项 withXxx 只收合法值", () => {
  const fromNull = draftMod.draftFromConfig(null);
  assert.deepEqual(fromNull, { template: "cyber", style: "cyber", overrides: {} });
  assert.deepEqual(draftMod.draftFromConfig(undefined), fromNull);
  assert.deepEqual(
    draftMod.draftFromConfig({
      template: "bogus",
      style: "cute",
      overrides: { colors: { primary: "bad", ink: ALT_INK }, alpha: { surface: 9 } },
    }),
    { template: "cyber", style: "cute", overrides: { colors: { ink: ALT_INK } } },
  );
  const raw = {
    template: "classic",
    style: "cute",
    overrides: { colors: { primary: ALT_PRIMARY } },
  };
  const snapshot = structuredClone(raw);
  const fromRaw = draftMod.draftFromConfig(raw);
  assert.deepEqual(fromRaw, raw);
  assert.notEqual(fromRaw.overrides, raw.overrides, "草稿与入参共用同一个 overrides 对象");
  assert.deepEqual(raw, snapshot, "draftFromConfig 改写了入参");
  assert.equal("overrides" in draftMod.draftConfig(fromNull), false, "空覆盖不该输出 overrides 键");

  const styled = draftMod.withColor(fromNull, "primary", ALT_PRIMARY);
  assert.equal(styled.overrides.colors.primary, ALT_PRIMARY);
  assert.deepEqual(fromNull.overrides, {}, "withColor 改了原草稿");
  assert.equal(draftMod.withColor(styled, "primary", "red") === styled, true);
  assert.equal(draftMod.withColor(styled, "primary", "#" + "abc") === styled, true);
  assert.equal(draftMod.withColor(styled, "accent", ALT_PRIMARY) === styled, true);

  const classicDraft = draftMod.withTemplate(styled, "classic");
  assert.equal(classicDraft.template, "classic");
  assert.equal(classicDraft.overrides.colors.primary, ALT_PRIMARY, "换模板把覆盖清掉了");
  assert.deepEqual(draftMod.withPreset(classicDraft, "ink"), {
    template: "classic",
    style: "ink",
    overrides: {},
  });

  // 数值三档：圆角取整、透明度实数、线宽允许半像素；越界 / 非数 / 未知键一律原样退回
  assert.equal(draftMod.withNumber(classicDraft, "radius", "xl", 48.6).overrides.radius.xl, 49);
  assert.equal(
    draftMod.withNumber(classicDraft, "alpha", "surface", 0.5).overrides.alpha.surface,
    0.5,
  );
  assert.equal(
    draftMod.withNumber(classicDraft, "lineWidth", "frame", 5.5).overrides.lineWidth.frame,
    5.5,
  );
  for (const [section, key, value] of [
    ["radius", "xl", 97],
    ["radius", "sm", -1],
    ["radius", "md", NaN],
    ["alpha", "surface", 1.2],
    ["alpha", "stroke", -0.1],
    ["alpha", "glow", Infinity],
    ["lineWidth", "frame", 24.5],
    ["lineWidth", "thin", -0.5],
  ]) {
    assert.equal(
      draftMod.withNumber(classicDraft, section, key, value) === classicDraft,
      true,
      `${section}.${key}=${String(value)} 被收下`,
    );
  }
  assert.equal(draftMod.withNumber(classicDraft, "radius", "xxl", 8) === classicDraft, true);
  assert.equal(draftMod.withNumber(classicDraft, "radius", "md", "8") === classicDraft, true);

  assert.equal(
    draftMod.withFont(classicDraft, "display", "Custom Sans").overrides.fonts.display,
    "Custom Sans",
  );
  assert.equal(draftMod.withFont(classicDraft, "display", "bad;font") === classicDraft, true);
  assert.equal(draftMod.withFont(classicDraft, "body", "x".repeat(161)) === classicDraft, true);
  assert.equal(draftMod.withFont(classicDraft, "ghost", "F") === classicDraft, true);

  assert.equal(draftMod.withRegion(classicDraft, "main", false).overrides.regions.main, false);
  assert.equal(draftMod.withRegion(classicDraft, "main", "no") === classicDraft, true);
  assert.equal(draftMod.withRegion(classicDraft, "ghost", true) === classicDraft, true);

  assert.equal(
    draftMod.withText(classicDraft, "welcome", "欢迎光临").overrides.texts.welcome,
    "欢迎光临",
  );
  assert.equal(draftMod.withText(classicDraft, "welcome", "x".repeat(61)) === classicDraft, true);
  assert.equal(draftMod.withText(classicDraft, "welcome", "a\nb") === classicDraft, true);
  assert.equal(draftMod.withText(classicDraft, "ghost", "x") === classicDraft, true);

  assert.deepEqual(draftMod.withLabels(classicDraft, ["甲", "乙"]).overrides.texts.labels, [
    "甲",
    "乙",
  ]);
  assert.deepEqual(
    draftMod.withLabels(classicDraft, []).overrides.texts.labels,
    [],
    "清空标签被拒",
  );
  assert.equal(
    draftMod.withLabels(
      classicDraft,
      Array.from({ length: 9 }, (_, i) => `l${String(i)}`),
    ) === classicDraft,
    true,
  );
  assert.equal(draftMod.withLabels(classicDraft, ["x".repeat(25)]) === classicDraft, true);
  assert.equal(draftMod.withLabels(classicDraft, ["a\nb"]) === classicDraft, true);

  assert.deepEqual(
    draftMod.withTickerMessages(classicDraft, ["甲", "乙"]).overrides.texts.tickerMessages,
    ["甲", "乙"],
  );
  assert.deepEqual(
    draftMod.withTickerMessages(classicDraft, []).overrides.texts.tickerMessages,
    [],
    "清空滚动消息是合法意图",
  );
  assert.equal(
    draftMod.withTickerMessages(
      classicDraft,
      Array.from({ length: THEME_TICKER_MAX + 1 }, (_, i) => `m${String(i)}`),
    ) === classicDraft,
    true,
  );
  assert.equal(
    draftMod.withTickerMessages(classicDraft, ["x".repeat(THEME_TICKER_ITEM_MAX + 1)]) ===
      classicDraft,
    true,
  );
  assert.equal(draftMod.withTickerMessages(classicDraft, ["a\nb"]) === classicDraft, true);
  assert.equal(
    draftMod.withTickerMessages(classicDraft, ["x".repeat(THEME_TICKER_ITEM_MAX)]).overrides.texts
      .tickerMessages.length,
    1,
    "单条上限边界合法",
  );

  const gradientDraft = draftMod.withBackgroundKind(classicDraft, "gradient");
  assert.equal(gradientDraft.overrides.background.kind, "gradient");
  assert.equal(draftMod.withBackgroundKind(classicDraft, "video") === classicDraft, true);

  const png = asset("png");
  const imgDraft = draftMod.withBackgroundImage(gradientDraft, png);
  assert.deepEqual(
    imgDraft.overrides.background,
    { image: png, kind: "image" },
    "非空背景图必须强制 image 档",
  );
  assert.equal(draftMod.withBackgroundImage(imgDraft, "nope") === imgDraft, true);
  assert.deepEqual(draftMod.withBackgroundImage(imgDraft, "").overrides.background, {
    image: "",
    kind: "plain",
  });
  assert.deepEqual(draftMod.withBackgroundImage(gradientDraft, "").overrides.background, {
    kind: "gradient",
    image: "",
  });

  const leftDraft = draftMod.withDecor(classicDraft, "left", png);
  assert.equal(leftDraft.overrides.decor.left, png);
  const bothDecor = draftMod.withDecor(leftDraft, "right", asset("webp"));
  assert.deepEqual(bothDecor.overrides.decor, { left: png, right: asset("webp") });
  assert.equal(draftMod.withDecor(bothDecor, "right", "nope") === bothDecor, true);
  assert.equal(draftMod.withDecor(bothDecor, "left", "").overrides.decor.left, "");

  let built = draftMod.draftFromConfig(null);
  built = draftMod.withPreset(built, "cute");
  built = draftMod.withTemplate(built, "classic");
  built = draftMod.withColor(built, "primary", ALT_PRIMARY);
  built = draftMod.withNumber(built, "radius", "xl", 48);
  const persisted = draftMod.draftConfig(built);
  assert.deepEqual(persisted, {
    template: "classic",
    style: "cute",
    overrides: { colors: { primary: ALT_PRIMARY }, radius: { xl: 48 } },
  });
  assert.deepEqual(validateThemeConfig(persisted), [], "草稿存盘形制过不了校验器");
  assert.deepEqual(draftMod.draftResolved(built), resolveTheme(persisted));
});

test("DEC-75 编辑器派生纯函数：基线 / 归一化 / 摊平差异 / 覆盖写清 / 分区可见性 / 保存前校验", () => {
  const base = draftMod.draftFromConfig(null);
  assert.deepEqual(
    draftMod.baseResolved("cyber", "cyber"),
    resolveTheme({ template: "cyber", style: "cyber" }),
    "baseResolved 与无覆盖的 resolveTheme 同源",
  );
  assert.deepEqual(
    draftMod.draftResolved(draftMod.normalizeDraft(base)),
    draftMod.baseResolved("cyber", "cyber"),
  );
  assert.deepEqual(
    draftMod.normalizeDraft(base),
    { template: "cyber", style: "cyber", overrides: {} },
    "空覆盖归一化后 overrides 仍是对象（draftConfig 才省键）",
  );

  const baseTheme = draftMod.baseResolved("cyber", "cyber");
  const normalized = draftMod.normalizeDraft({
    template: "cyber",
    style: "cyber",
    overrides: {
      colors: { primary: baseTheme.colors.primary, secondary: ALT_PRIMARY },
      texts: {
        welcome: baseTheme.texts.welcome,
        welcomeSub: "自定义副标题",
        labels: [...baseTheme.texts.labels],
        tickerMessages: ["自定义滚动消息"],
      },
      regions: { banner: true, rank: false },
    },
  });
  assert.deepEqual(
    normalized.overrides,
    {
      colors: { secondary: ALT_PRIMARY },
      texts: { welcomeSub: "自定义副标题", tickerMessages: ["自定义滚动消息"] },
      regions: { rank: false },
    },
    "等于基线的覆盖项与空分组被丢掉",
  );

  const flat = draftMod.flattenResolved(baseTheme);
  assert.equal(flat["colors.primary"], baseTheme.colors.primary);
  assert.equal(flat["texts.welcome"], baseTheme.texts.welcome);
  assert.equal(flat["texts.labels"], JSON.stringify(baseTheme.texts.labels));
  assert.equal(flat["texts.tickerMessages"], JSON.stringify(baseTheme.texts.tickerMessages));
  assert.equal(flat["background.kind"], "plain");
  assert.equal(flat["decor.left"], "");
  assert.equal(flat["decor.figure"], "");
  assert.equal(flat["regions.banner"], true);
  assert.equal(
    Object.keys(flat).length,
    41,
    "9 色 + 6 透明 + 4 圆角 + 4 线宽 + 2 字体 + 2 背景 + 3 贴图 + 5 分区 + 4 文案 + 2 列表 = 41",
  );

  const changed = draftMod.draftResolved(
    draftMod.withText(draftMod.withColor(base, "primary", ALT_PRIMARY), "welcomeSub", "新副标题"),
  );
  assert.deepEqual(draftMod.diffPaths(baseTheme, changed), ["colors.primary", "texts.welcomeSub"]);
  assert.deepEqual(draftMod.diffPaths(baseTheme, baseTheme), []);

  const set1 = draftMod.setOverride(base, "colors.ink", ALT_INK);
  assert.equal(set1.overrides.colors.ink, ALT_INK);
  assert.equal("colors.primary" in (set1.overrides.colors ?? {}), false);
  assert.equal(
    draftMod.setOverride(base, "colors.primary", "nope") === base,
    true,
    "非法颜色原样返回",
  );
  assert.equal(
    draftMod.setOverride(base, "colors.unknown", ALT_INK) === base,
    true,
    "未知键原样返回",
  );
  assert.equal(draftMod.setOverride(base, "radius.sm", 200) === base, true, "越界圆角原样返回");
  assert.equal(draftMod.setOverride(base, "fonts.display", "bad;font") === base, true);
  assert.deepEqual(
    draftMod.setOverride(base, "texts.tickerMessages", ["甲", "乙"]).overrides.texts,
    {
      tickerMessages: ["甲", "乙"],
    },
  );
  assert.equal(draftMod.setOverride(base, "regions.main", false).overrides.regions.main, false);
  // DEC-77 的形象站位走 decor 通路：合法素材写入、非法素材原样返回、可单条清除
  const fig = draftMod.setOverride(base, "decor.figure", asset("png", "QUJD"));
  assert.equal(fig.overrides.decor.figure, asset("png", "QUJD"));
  assert.equal(draftMod.setOverride(base, "decor.figure", "nope") === base, true);
  assert.equal(draftMod.setOverride(base, "decor.bogus", asset()) === base, true);
  assert.equal(
    draftMod.clearOverride(fig, "decor.figure").overrides.decor,
    undefined,
    "形象站位是 decor 里唯一的键时，清除后整组消失",
  );
  assert.equal(
    draftMod.setOverride(base, "background.kind", "gradient").overrides.background.kind,
    "gradient",
  );

  const cleared = draftMod.clearOverride(set1, "colors.ink");
  assert.equal(cleared.overrides.colors, undefined, "键删空则删分组");
  assert.equal(draftMod.clearOverride(base, "colors.ink") === base, true, "无覆盖可清原样返回");
  const twoKeys = draftMod.setOverride(set1, "colors.glow", ALT_PRIMARY);
  const clearedOne = draftMod.clearOverride(twoKeys, "colors.ink");
  assert.deepEqual(clearedOne.overrides.colors, { glow: ALT_PRIMARY });
  assert.equal("ink" in twoKeys.overrides.colors, true, "清覆盖不可变，原草稿不被改写");

  const sections = [
    ["colors.primary", "colors"],
    ["radius.sm", "metrics"],
    ["lineWidth.frame", "metrics"],
    ["alpha.pulse", "alpha"],
    ["fonts.body", "fonts"],
    ["background.kind", "media"],
    ["decor.right", "media"],
    ["decor.figure", "media"],
    ["texts.welcome", "content"],
    ["texts.labels", "content"],
    ["regions.banner", "regions"],
    ["template", null],
  ];
  for (const [path, sec] of sections) assert.equal(draftMod.sectionOfPath(path), sec, path);

  assert.equal(draftMod.isVisiblePath("texts.welcome", "cyber"), true);
  assert.equal(draftMod.isVisiblePath("texts.rankTitle", "cyber"), false);
  assert.equal(draftMod.isVisiblePath("texts.rankSub", "cyber"), false);
  assert.equal(draftMod.isVisiblePath("texts.labels", "cyber"), false);
  assert.equal(draftMod.isVisiblePath("regions.banner", "cyber"), false);
  assert.equal(draftMod.isVisiblePath("texts.tickerMessages", "cyber"), true);
  assert.equal(draftMod.isVisiblePath("texts.tickerMessages", "classic"), false);
  assert.equal(draftMod.isVisiblePath("texts.labels", "classic"), true);
  assert.equal(draftMod.isVisiblePath("regions.banner", "classic"), true);
  // DEC-77：形象站位只在 cyber 版式可见（classic 不渲染它，控件跟着藏，不留死开关）
  assert.equal(draftMod.isVisiblePath("decor.figure", "cyber"), true);
  assert.equal(draftMod.isVisiblePath("decor.figure", "classic"), false);
  assert.equal(draftMod.isVisiblePath("decor.left", "classic"), true);

  assert.deepEqual(draftMod.validateDraft(base), [], "出厂草稿可保存");
  const emptyTexts = draftMod.withText(draftMod.withText(base, "welcome", " "), "welcomeSub", "");
  assert.deepEqual(draftMod.validateDraft(emptyTexts), [
    { path: "texts.welcome", msg: "标题主文案不能为空" },
    { path: "texts.welcomeSub", msg: "标题副文案不能为空" },
  ]);
  const emptyTicker = draftMod.withTickerMessages(base, ["保留", " "]);
  assert.deepEqual(draftMod.validateDraft(emptyTicker), [
    { path: "texts.tickerMessages", item: 1, msg: "第 2 条滚动消息为空" },
  ]);
  const classicBad = draftMod.withLabels(
    draftMod.withText(draftMod.withTemplate(base, "classic"), "rankTitle", ""),
    ["甲", ""],
  );
  assert.deepEqual(draftMod.validateDraft(classicBad), [
    { path: "texts.rankTitle", msg: "周榜标题不能为空" },
    { path: "texts.labels", item: 1, msg: "第 2 枚标签为空" },
  ]);
});

test("位图池额度（DEC-78）：与校验器同一把尺、classic 的形象站位占池但不渲染、分组串不靠 locale", () => {
  const base = draftMod.draftFromConfig(null);
  const empty = draftMod.assetQuota(base);
  assert.deepEqual(
    empty.rows.map((row) => row.path),
    ["background.image", "decor.left", "decor.right", "decor.figure"],
    "额度行清单必须与四张贴图同集同序",
  );
  assert.equal(empty.total, 0);
  assert.equal(empty.limit, THEME_ASSET_TOTAL_MAX_CHARS);
  assert.equal(empty.singleLimit, THEME_ASSET_MAX_CHARS);
  assert.equal(empty.remaining, THEME_ASSET_TOTAL_MAX_CHARS);
  assert.equal(empty.over, false);
  assert.equal(empty.orphan, 0);
  assert.equal(
    empty.rows.every((row) => row.chars === 0 && row.consumed === true),
    true,
    "cyber 下四张都可渲染",
  );

  const filled = draftMod.setOverride(
    draftMod.setOverride(base, "decor.figure", asset()),
    "background.image",
    asset("webp", "QUJD"),
  );
  const q = draftMod.assetQuota(filled);
  assert.equal(q.total, asset("webp", "QUJD").length + asset().length);
  assert.equal(
    q.rows.find((row) => row.path === "background.image").chars,
    asset("webp", "QUJD").length,
  );
  assert.equal(q.rows.find((row) => row.path === "decor.figure").consumed, true);
  assert.equal(q.remaining, THEME_ASSET_TOTAL_MAX_CHARS - q.total);
  assert.equal(q.over, false);
  assert.equal(q.orphan, 0);

  // 换版式不改占用，但形象站位在 classic 不渲染：占池字符要如实标成 orphan
  const qc = draftMod.assetQuota(draftMod.withTemplate(filled, "classic"));
  assert.equal(qc.total, q.total, "位图池与版式无关");
  assert.equal(
    qc.rows.find((row) => row.path === "decor.figure").consumed,
    false,
    "classic 不消费形象站位",
  );
  assert.equal(qc.orphan, asset().length, "不渲染的那张仍计入池");

  // 超池：四张各自都合法，被破的只有池 ⇒ over 为真、余量为负，且校验器报的就是同一个数
  const head = `${THEME_ASSET_PREFIX}png;base64,`;
  const room = THEME_ASSET_MAX_CHARS - head.length;
  const big = `${head}${"A".repeat(room - (room % 4))}`;
  let over = base;
  for (const path of ["background.image", "decor.left", "decor.right", "decor.figure"]) {
    over = draftMod.setOverride(over, path, big);
  }
  const qo = draftMod.assetQuota(over);
  assert.equal(qo.total, big.length * 4);
  assert.equal(qo.over, true);
  assert.ok(qo.remaining < 0, "超池时余量报负数而不是 0");
  const issues = validateThemeConfig(draftMod.draftConfig(over));
  assert.equal(
    issues.length,
    1,
    `四张都在单张上限内，只该剩总账那一条：${issues.map((i) => `${i.code}@${i.path}`).join(",")}`,
  );
  assert.equal(issues[0].code, "max");
  assert.equal(issues[0].path, "theme.overrides");
  assert.ok(
    issues[0].message.includes(`总长 ${qo.total}`),
    "额度条显示的合计与校验器报的数不同源 ⇒ 界面是假账",
  );

  // 池上限写成裸六位数会被 room-id-literal 扫描咬（与房间号同形制），一律从常量派生
  assert.equal(draftMod.groupChars(THEME_ASSET_TOTAL_MAX_CHARS), "180,000");
  assert.equal(draftMod.groupChars(-1234), "-1,234");
  assert.equal(draftMod.groupChars(5), "5");
  assert.equal(draftMod.groupChars(0), "0");
});

/* ------------------------------------------------------------------ *
 * F. 位图上传纯函数
 * ------------------------------------------------------------------ */

test("位图上传：fitWithin 等比缩不放、只认四种位图 MIME、压缩档位逐档降", async () => {
  assert.deepEqual(imageMod.fitWithin(1920, 1080, 720), { width: 720, height: 405 });
  assert.deepEqual(imageMod.fitWithin(300, 200, 720), { width: 300, height: 200 }, "小图不放大");
  assert.deepEqual(imageMod.fitWithin(1000, 4000, 720), { width: 180, height: 720 });
  assert.deepEqual(imageMod.fitWithin(1, 1, 720), { width: 1, height: 1 });
  assert.deepEqual(imageMod.fitWithin(1, 4000, 720), { width: 1, height: 720 }, "窄边至少留 1px");
  for (const [w, h, max] of [
    [0, 100, 720],
    [100, 0, 720],
    [-5, 100, 720],
    [100, 100, 0],
    [NaN, 100, 720],
    [100, 100, NaN],
  ]) {
    assert.deepEqual(
      imageMod.fitWithin(w, h, max),
      { width: 0, height: 0 },
      `${String(w)}x${String(h)}@${String(max)} 应判不可用`,
    );
  }

  assert.deepEqual(
    [...imageMod.THEME_UPLOAD_TYPES],
    ["image/png", "image/jpeg", "image/webp", "image/gif"],
  );
  for (const type of imageMod.THEME_UPLOAD_TYPES) {
    assert.equal(imageMod.isThemeUploadType(type), true, type);
  }
  for (const type of [
    "image/svg+xml",
    "image/bmp",
    "image/avif",
    "text/html",
    "application/octet-stream",
    "",
  ]) {
    assert.equal(imageMod.isThemeUploadType(type), false, `${type} 不该被当位图`);
  }
  for (let i = 1; i < imageMod.ASSET_MAX_DIMS.length; i += 1) {
    assert.ok(imageMod.ASSET_MAX_DIMS[i] < imageMod.ASSET_MAX_DIMS[i - 1], "压缩档位没有逐档降");
  }
  assert.equal(imageMod.ASSET_MAX_DIMS[0], 720);
  assert.equal(imageMod.ASSET_MAX_DIMS.at(-1), 40);

  for (const type of ["image/svg+xml", "text/html", ""]) {
    const result = await imageMod.fileToThemeAsset({ type });
    assert.equal(result.ok, false, `${type} 被当位图收下`);
    assert.match(result.message, /PNG/, "拒收文案要说明只收哪几种位图");
    assert.equal(result.asset, undefined);
  }
});

/* ------------------------------------------------------------------ *
 * DEC-102 · 透明底景档（background.kind = "none"）
 * ------------------------------------------------------------------ */

/** 取选择器的声明块正文（与 frame-static.test.mjs 的 .lh-slot--x 取块同一口径） */
function cssBlock(css, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 选择器组写成 `a,\nb {…}` 时两枚都要取得到块，故允许 selector 后面先跟逗号表
  const m = new RegExp(`${esc}\\s*(?:,\\s*[^{}]*)?\\{([^}]*)\\}`).exec(css);
  return m ? m[1] : null;
}

const HUD_CSS = readFileSync(new URL("hud/hud.css", SRC), "utf8");
const CLASSIC_CSS = readFileSync(new URL("classic/classic.css", SRC), "utf8");

test("DEC-102 加档位必须连着样式表面：枚举里每一档在两模板各有自己的规则", () => {
  // 断「每一档都有规则」而不是只断 none 有——下一枚档位加进来时这条仍咬得住
  for (const kind of THEME_BACKGROUND_KINDS) {
    assert.ok(
      HUD_CSS.includes(`.lh-hud-bg[data-bg-kind="${kind}"] {`),
      `hud.css 没有 ${kind} 档的底景规则（枚举加了、样式忘了＝该档在 cyber 上是死面）`,
    );
    assert.ok(
      CLASSIC_CSS.includes(`.lh-classic-bg[data-bg-kind="${kind}"] {`),
      `classic.css 没有 ${kind} 档的天空板规则（枚举加了、样式忘了＝该档在 classic 上是死面）`,
    );
  }
  assert.ok(THEME_BACKGROUND_KINDS.includes("none"));
  assert.deepEqual(
    // 入参是整份主题配置（缺 template / style 会先报 missing），不是裸 overrides
    validateThemeConfig({
      template: "cyber",
      style: "cyber",
      overrides: { background: { kind: "none" } },
    }),
    [],
    "透明档应通过主题校验（否则存盘被拒）",
  );
});

test("DEC-102 透明档 markup：只换档位属性，边框 / 槽位 / 立绘一个都不动", () => {
  const left = asset("png");
  const none = resolveTheme({
    template: "cyber",
    style: "cyber",
    overrides: { background: { kind: "none" }, decor: { left } },
  });
  const page = compose.renderOverlayFor(none, false);
  assert.ok(
    page.includes('<div class="lh-hud-bg" data-bg-kind="none" aria-hidden="true"></div>'),
    "档位要写到底景节点上（CSS 靠它撤底色）",
  );
  const base = compose.renderOverlay(false);
  const count = (text, re) => (text.match(re) ?? []).length;
  for (const re of [/data-layer="frame"/g, /data-slot="/g, /<section/g, /id="lh-main-cutout"/g]) {
    assert.equal(count(page, re), count(base, re), `透明档动了整屏结构（${re.source}）`);
  }
  assert.ok(page.includes('class="lh-hud-scene"'), "场景层不因透明档消失（立绘还要排在里面）");
  assert.ok(page.includes(`src="${left}"`), "立绘在透明档仍出节点：透明的是底景，素材由用户自己清");

  // classic：根节点也带档位——云朵挂在 .lh-classic 的伪元素上，只能由根属性撤掉
  const classicNone = classic.classicMarkup(
    resolveTheme({
      template: "classic",
      style: "cute",
      overrides: { background: { kind: "none" } },
    }),
  );
  assert.ok(
    classicNone.includes(
      '<div class="lh-classic" data-template="classic" data-style="cute" data-bg-kind="none">',
    ),
    "classic 根节点要带档位，否则云朵无法按档撤",
  );
  assert.ok(
    classicNone.includes(
      '<div class="lh-classic-bg" data-bg-kind="none" aria-hidden="true"></div>',
    ),
  );
  assert.ok(
    classic
      .classicMarkup(resolveTheme({ template: "classic", style: "cute" }))
      .includes('data-style="cute" data-bg-kind="plain">'),
    "档位属性恒发（不是只有透明档才发），两档的云朵钩子形制必须一致",
  );

  // 换档要重画 DOM 而不只刷变量（structureKey 已吃 background.kind）
  assert.notEqual(
    stageMod.structureKey(none),
    stageMod.structureKey(resolveTheme({ template: "cyber", style: "cyber" })),
    "透明档没进结构键：切档后底景节点不会重画",
  );
});

test("DEC-102 透明档样式：两模板各自撤掉整屏底景，且压得住默认档", () => {
  const hudNone = cssBlock(HUD_CSS, '.lh-hud-bg[data-bg-kind="none"]');
  assert.ok(hudNone, 'hud.css 缺 .lh-hud-bg[data-bg-kind="none"] 规则');
  assert.match(hudNone, /background[^;]*transparent/, "cyber 透明档没撤底色");
  // 基座底色不许顺手改成 transparent：image 档靠它兜底（DEC-66），撤了会连带改三档观感
  assert.match(
    cssBlock(HUD_CSS, ".lh-hud-bg"),
    /background-color:\s*var\(--lh-color-surface\)/,
    "基座 .lh-hud-bg 的兜底色被动过",
  );

  const classicNone = cssBlock(CLASSIC_CSS, '.lh-classic-bg[data-bg-kind="none"]');
  assert.ok(classicNone, 'classic.css 缺 .lh-classic-bg[data-bg-kind="none"] 规则');
  assert.match(classicNone, /background[^;]*transparent/, "classic 透明档没撤天空板");
  assert.match(classicNone, /box-shadow:\s*none/, "classic 透明档没撤天空板描边");
  // 顶部压暗带与那颗 ✦ 是伪元素盒，只有 content:none 才真的不出盒
  for (const pseudo of ["::before", "::after"]) {
    assert.match(
      cssBlock(CLASSIC_CSS, `.lh-classic-bg[data-bg-kind="none"]${pseudo}`) ?? "",
      /content:\s*none/,
      `classic 透明档没撤天空板的 ${pseudo} 装饰`,
    );
    assert.match(
      cssBlock(CLASSIC_CSS, `.lh-classic[data-bg-kind="none"]${pseudo}`) ?? "",
      /content:\s*none/,
      `classic 透明档没撤根节点的 ${pseudo} 云朵`,
    );
  }

  // none 与 plain / gradient / image 特异性并列 (0,2,0)，压过它们靠的是来源序 ⇒ 顺序锁
  const at = (sel) => CLASSIC_CSS.indexOf(sel);
  const noneAt = at('.lh-classic-bg[data-bg-kind="none"] {');
  for (const kind of ["plain", "gradient", "image"]) {
    assert.ok(
      at(`.lh-classic-bg[data-bg-kind="${kind}"] {`) < noneAt,
      `${kind} 档规则排到了透明档之后：同特异性下天空板会盖回底色`,
    );
  }
});

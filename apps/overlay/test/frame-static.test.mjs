/**
 * T-1.3 · 零网关渲染完整性（docs/03 T-1.3 验收方法；docs/04 AC-A-15；REQ-14 / DEC-12）
 *
 * 断言的是**结构**而不是截图：页面源码由纯函数组装（compose.ts），
 * 槽位包围盒写进 `data-bbox`，几何只来自 `HUD_SLOTS` 表与生成的 `--lh-slot-*` 变量。
 * 「槽位包围盒与有数据时逐像素一致」= 同一张表 + 内容无关的固定网格，两条都可机判。
 *
 * 每个检查都配**植入反例**（a gate that cannot go red is not a gate）：
 * 先证明检查函数会对被篡改的输入报错，再对真实输出断言通过。
 *
 * 第 4 节是 2026-12-15 签核的「指标格中文标签 → 语义图标」四裁决（图形 / 中文降级为
 * 不渲染的 data-label / 暗场 dim 档取色 / 48 盒尺 + 上移补偿）。落点那条是**算式断言**：
 * 数从 hud.css 的令牌表达式与生成的 tokens.css 现读，对账基准是浏览器实测（见该节注释）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EMPTY_VALUE_PLACEHOLDER,
  HUD_SLOTS,
  TOKENS,
  metricByKey,
  overlayDefaultMetricKeys,
  overlayForbiddenMetricKeys,
} from "@soforge/live-layout-shared";
import { DEFAULT_THEME_TEXTS, resolveTheme } from "@soforge/live-layout-shared/theme";

const SRC = new URL("../src/", import.meta.url);
const compose = await import(new URL("compose.ts", SRC).href);
const hud = await import(new URL("hud/hud.ts", SRC).href);
const icons = await import(new URL("hud/icons.ts", SRC).href);
/** 裁决 4 的尺寸都换算自令牌，所以算式的数只能从生成的令牌表里现读 */
const GENERATED_TOKENS = readFileSync(fileURLToPath(new URL("tokens/tokens.css", SRC)), "utf8");
const HUD_CSS = readFileSync(fileURLToPath(new URL("hud/hud.css", SRC)), "utf8");
const FRAME_CSS = readFileSync(fileURLToPath(new URL("frame/frame.css", SRC)), "utf8");

/* ------------------------------------------------------------------ *
 * 检查器（纯函数，先被反例验证，再对真实输出运行）
 * ------------------------------------------------------------------ */

/** 每个承载槽位的 section 都带 data-slot + data-bbox="x,y,w,h" */
function slotBboxes(markup) {
  const re = /<section[^>]*data-slot="([a-z]+)"[^>]*data-bbox="([\d.,-]+)"[^>]*>/g;
  const out = {};
  for (const m of markup.matchAll(re)) out[m[1]] = m[2];
  return out;
}

/** 整页所有分区的 data-bbox 读数（classic 用 data-region 而不是 data-slot） */
function bboxAttrs(markup) {
  return [...markup.matchAll(/data-bbox="([\d.,-]+)"/g)].map((m) => m[1]);
}

/**
 * 喂数据替换的锚（评审 E 项，2026-12-15）：`String.replace` 在**锚不命中时原样返回**，
 * 于是「包围盒不变」变成 `after===before` 的恒真式 —— markup 一漂移这条就静默空转。
 * 所以替换要过一道自检：结果必须真的动了，且动出来的是夹具值。
 */
const CELLS_ANCHOR = /<div class="lh-cells"[\s\S]*?<\/div>\n\s*<\/div>/;
function feedCells(markup, loaded, fixture) {
  const replaced = markup.replace(CELLS_ANCHOR, loaded);
  return {
    replaced,
    anchorHit: replaced !== markup,
    carriedFixture: replaced.includes(fixture),
  };
}

/** 六格喂入夹具：7 位数字运行时拼（源码里留裸 7 连数字会撞 room-id-literal） */
const BIG_LIKE = ["123", "456", "7"].join("");
function loadedCellsMarkup() {
  return hud.renderCells(
    hud.withMetricValues({
      likeTotal: BIG_LIKE,
      guardCount: "88",
      giftQualifiedCount: "9,999",
      superChatCount: "1",
      liveDuration: "10:59:59",
      followCount: "0",
    }),
  );
}

/** 指标单元：值必须是空占位（em dash），不是 "0"、不是空白 */
function placeholderViolations(markup) {
  const re = /<span class="lh-cell-value"[^>]*>([^<]*)<\/span>/g;
  const bad = [];
  const found = [...markup.matchAll(re)];
  if (found.length === 0) bad.push("没有任何指标单元");
  for (const m of found) {
    const v = m[1];
    if (v !== EMPTY_VALUE_PLACEHOLDER) bad.push(`占位符不是 em dash：「${v}」`);
  }
  return bad;
}

/** 边框层不得承载文本（REQ-6：越界装饰只允许描线） */
function frameTextViolations(frameMarkup) {
  return /<text[\s>]/.test(frameMarkup) ? ["边框 SVG 里出现文本节点"] : [];
}

/* ------------------------------------------------------------------ *
 * 0. 检查器自身的可信度（植入反例必须先让闸门红）
 * ------------------------------------------------------------------ */

test("反例：占位符检查能抓出 0 / 空白 / 缺单元", () => {
  const fakeZero = '<span class="lh-cell-value" data-empty="false">0</span>';
  const fakeBlank = '<span class="lh-cell-value" data-empty="true"></span>';
  assert.ok(placeholderViolations(fakeZero).length > 0);
  assert.ok(placeholderViolations(fakeBlank).length > 0);
  assert.ok(placeholderViolations("<div>没有单元</div>").length > 0);
});

test("反例：包围盒解析对篡改过的 data-bbox 报不一致", () => {
  const tampered =
    '<section class="lh-slot" data-slot="metrics" data-bbox="136,178,1160,121"></section>';
  const got = slotBboxes(tampered).metrics;
  const want = Object.values(HUD_SLOTS.metrics).slice(0, 4).join(",");
  assert.equal(got, "136,178,1160,121");
  assert.notEqual(got, want, "篡改必须与表不一致");
});

test("反例：边框文本检查能抓出被塞进 SVG 的标签", () => {
  assert.ok(frameTextViolations('<svg><text x="1" y="2">泄漏</text></svg>').length > 0);
});

/* ------------------------------------------------------------------ *
 * 1. 零网关渲染（页面源码不含任何连接逻辑，网关关了也照样组装）
 * ------------------------------------------------------------------ */

const page = compose.renderOverlay(false);
const CLASSIC_THEME = resolveTheme({ template: "classic", style: "cute" });
const classicPage = compose.renderOverlayFor(CLASSIC_THEME, false);

test("画面完整：边框层 + 四个信息槽位都在，且默认无调试节点（REQ-6/REQ-14）", () => {
  assert.equal((page.match(/data-layer="frame"/g) ?? []).length, 1);
  assert.ok(
    page.includes('<div class="lh-hud-bg" data-bg-kind="plain" aria-hidden="true"></div>'),
    "默认画面必须有整屏底景（DEC-66）：缺了它透明页会把玻璃面板冲成灰白",
  );
  const boxes = slotBboxes(page);
  assert.deepEqual(Object.keys(boxes).sort(), ["feed", "metrics", "status", "title"]);
  assert.ok(!page.includes('data-layer="debug-safe"'), "默认必须没有调试层");
});

test("画布 1920×1080：边框 SVG 的 viewBox 即画布本身（REQ-5）", () => {
  assert.ok(page.includes('viewBox="0 0 1920 1080"'), "边框 viewBox = 画布");
  const html = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url)), "utf8");
  assert.ok(html.includes('data-viewbox="0 0 1920 1080"'), "挂载点声明画布尺寸");
});

test("边框层不承载信息：SVG 部件零文本（REQ-6）", async () => {
  const frame = await import(new URL("frame/frame.ts", SRC).href);
  assert.deepEqual(frameTextViolations(frame.frameSvg()), []);
});

test("DEC-72 外框收至 2px 后裁切标记贴画布边缘：四角刻度不出现负坐标", async () => {
  const frame = await import(new URL("frame/frame.ts", SRC).href);
  const edge = frame.canvasEdge();
  assert.ok(
    edge.includes('<line x1="0" y1="0" x2="24" y2="0" />'),
    "左上角裁切标记应被钳到画布边缘 (0,0)→(24,0)",
  );
  assert.ok(edge.includes('<line x1="0" y1="0" x2="0" y2="24" />'), "左上角纵向裁切标记同理");
  assert.ok(!/<line[^>]*(?:x1|x2|y1|y2)="[^"]*-/.test(edge), "裁切标记不得越出画布（负坐标）");
});

test("cyber 底部 metrics 槽是跑马灯滚动条（DEC-73）：无指标格、双组同内容、唯一 feed 锚点在右栏", () => {
  assert.equal((page.match(/class="lh-cells"/g) ?? []).length, 0, "cyber 画面不该再有指标网格");
  assert.equal((page.match(/class="lh-cell"/g) ?? []).length, 0, "cyber 画面不该再有指标格");
  assert.equal((page.match(/data-metric="/g) ?? []).length, 0, "cyber 画面不该再挂指标锚点");
  const slot = /<section class="lh-slot lh-slot--metrics"[^>]*>\n([\s\S]*?)\n  <\/section>/.exec(
    page,
  );
  assert.ok(slot, "metrics 槽缺失");
  assert.ok(
    slot[1].startsWith('<div class="lh-ticker"><div class="lh-ticker-track">'),
    "底部槽不是滚动条轨道 markup",
  );
  assert.equal(
    (slot[1].match(/class="lh-ticker-track"/g) ?? []).length,
    1,
    "轨道应恰好一条（两组内容共用一条动画轨）",
  );
  assert.equal(
    (slot[1].match(/class="lh-ticker-group"/g) ?? []).length,
    2,
    "跑马灯必须两组同内容首尾相接",
  );
  assert.equal(
    (slot[1].match(/class="lh-ticker-group" aria-hidden="true"/g) ?? []).length,
    1,
    "第二组必须 aria-hidden（重复内容不进无障碍树）",
  );
  for (const message of DEFAULT_THEME_TEXTS.tickerMessages) {
    const item = `<span class="lh-ticker-item">${message}</span>`;
    assert.equal(
      slot[1].split(item).length - 1,
      2,
      `出厂滚动消息「${message}」应在两组里各出现一次`,
    );
  }
  assert.equal(slot[1].includes("lh-feed"), false, "滚动条不得再渲染事件流节点");
  assert.equal(slot[1].includes("data-lh-feed"), false, "滚动条已与事件流解耦（DEC-73）");
  assert.equal(
    (page.match(/data-lh-feed="window"/g) ?? []).length,
    1,
    "cyber 只保留右侧事件流一枚 feed 锚点",
  );
  assert.equal(
    slotBboxes(page).metrics,
    `${HUD_SLOTS.metrics.x},${HUD_SLOTS.metrics.y},${HUD_SLOTS.metrics.w},${HUD_SLOTS.metrics.h}`,
    "metrics 槽键与几何必须保留（MAIN_RECT 仍由 title/metrics 槽推导）",
  );
});

test("classic 指标网格仍是六格 em dash，不是 0、不是空白（REQ-14 / AC-A-15 / DEC-71 保留 classic）", () => {
  assert.deepEqual(placeholderViolations(classicPage), []);
  const cells = [...classicPage.matchAll(/data-metric="([A-Za-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cells, overlayDefaultMetricKeys());
});

test("看过/在线/粉丝数在观众可见层没有渲染入口（REQ-19 / DEC-10）", () => {
  for (const key of overlayForbiddenMetricKeys()) {
    assert.ok(!page.includes(`data-metric="${key}"`), `ops-only 键 ${key} 不得出现在 cyber 面`);
    assert.ok(
      !classicPage.includes(`data-metric="${key}"`),
      `ops-only 键 ${key} 不得出现在 classic 面`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 2. 包围盒与槽位表同源；有数据时逐像素一致（DEC-12 / AC-A-15）
 * ------------------------------------------------------------------ */

test("data-bbox 逐项等于 HUD_SLOTS 表（槽位是数据，不是散落的 style）", () => {
  const boxes = slotBboxes(page);
  for (const [name, attr] of Object.entries(boxes)) {
    const b = HUD_SLOTS[name];
    assert.equal(attr, `${b.x},${b.y},${b.w},${b.h}`, `${name} 的包围盒漂移`);
  }
});

test("cyber 主视窗镂空（DEC-67）：场景层裁掉底景/立绘，边框与几何同源且只取令牌", async () => {
  const geo = await import(new URL("geometry.ts", SRC).href);
  assert.ok(
    page.includes('<div class="lh-hud-scene" aria-hidden="true">'),
    "底景与立绘必须在同一场景层里被裁切（DEC-67）",
  );
  assert.equal(
    (page.match(/<clipPath id="lh-main-cutout" clipPathUnits="userSpaceOnUse">/g) ?? []).length,
    1,
    "主视窗镂空 clipPath 恰好一枚，坐标与画布同系",
  );
  const cut = geo.octagonPath(
    geo.MAIN_RECT.x,
    geo.MAIN_RECT.y,
    geo.MAIN_RECT.w,
    geo.MAIN_RECT.h,
    geo.MAIN_CHAMFER,
  );
  assert.ok(
    page.includes(`<path clip-rule="evenodd" d="M 0 0 H 1920 V 1080 H 0 Z ${cut}" />`),
    "clipPath 必须用 evenodd 挖掉与 MAIN_RECT 同源的八边形",
  );
  assert.equal((page.match(/data-part="main-viewport"/g) ?? []).length, 1);
  assert.ok(page.includes(`<path class="lh-main-under" d="${cut}" />`));
  assert.ok(page.includes(`<path class="lh-main-line" d="${cut}" />`));
  assert.ok(
    page.includes(
      `<path class="lh-main-hair" d="${geo.octagonPath(
        geo.MAIN_RECT.x + geo.INNER_GAP,
        geo.MAIN_RECT.y + geo.INNER_GAP,
        geo.MAIN_RECT.w - geo.INNER_GAP * 2,
        geo.MAIN_RECT.h - geo.INNER_GAP * 2,
        geo.MAIN_INNER_CHAMFER,
      )}" />`,
    ),
  );
  assert.equal((page.match(/class="lh-main-bracket"/g) ?? []).length, 4);
  assert.equal((page.match(/class="lh-main-dot"/g) ?? []).length, 4);

  assert.equal(declared(HUD_CSS, ".lh-hud-scene", "clip-path"), "url(#lh-main-cutout)");
  assert.equal(declared(HUD_CSS, ".lh-hud-scene", "z-index"), "0");
  assert.equal(declared(FRAME_CSS, ".lh-main-under", "stroke"), "var(--lh-surface-fill)");
  assert.equal(declared(FRAME_CSS, ".lh-main-line", "stroke"), "url(#lh-frame-grad)");
  assert.equal(declared(FRAME_CSS, ".lh-main-line", "stroke-width"), "var(--lh-line-base)");
  assert.equal(declared(FRAME_CSS, ".lh-main-hair", "stroke-width"), "var(--lh-line-hairline)");
  assert.equal(declared(FRAME_CSS, ".lh-main-bracket", "stroke-width"), "var(--lh-line-frame)");
  assert.equal(declared(FRAME_CSS, ".lh-main-dot", "fill"), "var(--lh-color-glow)");

  // 反例：撤掉场景层 clip-path，镂空就退化成整屏不透明底景，检查必须报
  const noClip = HUD_CSS.replace("  clip-path: url(#lh-main-cutout);\n", "");
  assert.notEqual(noClip, HUD_CSS, "反例锚点没命中（场景层 clip-path 写法变了）");
  assert.notEqual(declared(noClip, ".lh-hud-scene", "clip-path"), "url(#lh-main-cutout)");
});

test("槽位几何只引用 --lh-slot-* 令牌变量（改令牌即可对位，T-5.2）", () => {
  const css = readFileSync(fileURLToPath(new URL("hud/hud.css", SRC)), "utf8");
  for (const name of hud.INFO_SLOTS) {
    const block = new RegExp(`\\.lh-slot--${name}\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(block, `hud.css 缺少 .lh-slot--${name} 规则`);
    for (const axis of ["x", "y", "w", "h", "z"]) {
      const varName = `--lh-slot-${name}-${axis}`;
      assert.ok(block[1].includes(`var(${varName})`), `${name} 未引用 ${varName}`);
    }
  }
});

test("喂入数据后包围盒逐像素不变：几何与文本无关（同宽同高断言）", () => {
  // classic 指标网格值替换只发生在 .lh-cell-value 的文本上；分区的 data-bbox 一个字节都没变
  const before = bboxAttrs(classicPage);
  assert.equal(before.length, 5, "classic 五个分区的 data-bbox 都要读得到");
  const fed = feedCells(classicPage, loadedCellsMarkup(), BIG_LIKE);
  assert.equal(
    fed.anchorHit,
    true,
    "喂数据的锚点没命中（.lh-cells 的 markup 漂移了）—— 这条已空转",
  );
  assert.equal(fed.carriedFixture, true, "替换结果里没有夹具值 = 替换发生在别处");
  assert.deepEqual(bboxAttrs(fed.replaced), before, "喂入数据后 data-bbox 不得漂移");
  assert.notEqual(fed.replaced.indexOf(BIG_LIKE), -1, "夹具确实喂进去了");
  // 网格列 / 行数固定 1fr，不随内容变化（classic 3×2）
  assert.match(
    classicPage,
    /grid-template-columns: repeat\(3, 1fr\); grid-template-rows: repeat\(2, 1fr\)/,
  );
});

test("反例：喂数据锚点漂移时自检会红，不会退化成恒真（评审 E 项）", () => {
  // 只改 .lh-cells 那个 div 的类名：锚点断了，但 section 的 data-bbox 一个字节都没动。
  const drifted = classicPage.replace(
    '<div class="lh-cells"',
    '<div class="lh-cells lh-cells--v2"',
  );
  assert.notEqual(drifted, classicPage, "构造漂移样本的锚点本身没命中（页面 markup 变了）");
  const fed = feedCells(drifted, loadedCellsMarkup(), BIG_LIKE);
  // 旧形制在这份样本上是**恒真**的：替换根本没发生，两侧读到的 bbox 自然「逐像素不变」。
  assert.deepEqual(
    bboxAttrs(fed.replaced),
    bboxAttrs(drifted),
    "没替换成功时读数当然相同 —— 这条正是空转的样子",
  );
  // 新加的两条自检必须把这种「相同」报出来（正向用例里断的是 true，这里是 false）：
  assert.equal(fed.anchorHit, false, "漂移样本没能骗到 anchorHit 自检 = 它不是恒真的探针");
  assert.equal(fed.carriedFixture, false, "夹具值没进替换结果却自称替换成功");
});

test("T-1.4 接缝：withMetricValues 未提供的键保持 em dash", () => {
  const cells = hud.withMetricValues({ likeTotal: "42" });
  assert.equal(cells.find((c) => c.key === "likeTotal").value, "42");
  assert.equal(cells.find((c) => c.key === "guardCount").value, EMPTY_VALUE_PLACEHOLDER);
  assert.equal(
    cells.find((c) => c.key === "pinText"),
    undefined,
    "求讲解格已撤下默认白名单",
  );
});

/* ------------------------------------------------------------------ *
 * 3. 本层零网络、零常驻循环（T-1.3 不连网关；REQ-8 / DEC-6 的静态部分）
 * ------------------------------------------------------------------ */

test("src 下（除 link/transport.ts）不存在 WS/fetch/RAF/setInterval —— 零数据画面不被接线带偏", () => {
  // T-1.4 / T-1.7 之后，建连点从「不存在」变成「只有一处」：link/transport.ts 是唯一的
  // `new WebSocket` 现场，那条单点判据在 apps/overlay/test/link.test.mjs 里按文件数断。
  // 这里的名单因此是**显式**的：新增运行面文件要一起进来，漏一个就是无人看管的一面。
  const files = [
    "compose.ts",
    "geometry.ts",
    "letterbox.ts",
    "main.ts",
    "frame/frame.ts",
    "hud/hud.ts",
    "hud/icons.ts",
    "debug/debug.ts",
    "probe/probe.ts",
    "probe/main.ts",
    "feed/feed.ts",
    "link/store.ts",
    "link/bind.ts",
    "link/endpoint.ts",
    "link/client.ts",
    "ops/main.ts",
    "ops/ops.ts",
    "ops/collect.ts",
    // T-2.2 / T-2.3 的面板运行面：按上面那句话的规矩一起进来（这里也不许有建连与常驻循环）
    "ops/dom.ts",
    "ops/rundown.ts",
    "ops/feedlist.ts",
    "ops/panels.ts",
    // DEC-61 主题 / 经典分区 / 预览 / 编辑器运行面：同一条纪律（无建连、无常驻循环）
    "theme/runtime.ts",
    "theme/stage.ts",
    "classic/classic.ts",
    "preview/main.ts",
    "editor/main.ts",
    "editor/draft.ts",
    "editor/image.ts",
  ];
  const banned = [
    /new\s+WebSocket\b/,
    /\bfetch\s*\(/,
    /XMLHttpRequest/,
    /requestAnimationFrame/,
    /\bsetInterval\b/,
  ];
  for (const rel of files) {
    const text = readFileSync(fileURLToPath(new URL(rel, SRC)), "utf8");
    for (const re of banned) {
      assert.ok(
        !re.test(text),
        `${rel} 出现被禁原语 ${re}（画面先渲染、数据只盖文本，无常驻循环）`,
      );
    }
  }
  // 反例：名单必须真的覆盖到运行面新增文件——transport.ts 之外再出现一处建连就要响
  const widened = "link/store.ts";
  assert.equal(/new\s+WebSocket\b/.test(`const s = new WebSocket(u); // ${widened}`), true);
  assert.equal(files.includes("link/transport.ts"), false, "唯一豁免点被并进了名单（豁免失效）");
});

/* ------------------------------------------------------------------ *
 * 4. 指标格的语义图标形态（2026-12-15 四条签核裁决）
 *
 * 裁决落到机判的四件事：
 *  (a) 标签形态 —— 默认白名单六格只渲染图标、中文降级为不渲染的 data-label（DEC-65 撤下
 *      「求讲解」格后不再有文本标签特赦）；
 *  (b) 图标 SVG 的节点卫生 —— 零 <text>、aria-hidden、viewBox 是 24 网格、没有内联取色；
 *  (c) 线宽与取色只换算自令牌 —— stroke: currentColor、stroke-width 走 --lh-line-*、盒尺走 --lh-font-xl；
 *  (d) 数值行落点 —— 上移补偿把换图标造成的位移抵消掉。
 *
 * (d) 是**算式断言**而不是截图断言：predicted 值由 hud.css 的令牌表达式 + 生成的 tokens.css
 * 现读出来，再和浏览器实测对账（数值见下面 MEASURED_* 的注释）。三个检查都配植入反例。
 * ------------------------------------------------------------------ */

const ICON_KEYS = overlayDefaultMetricKeys();

/** 注释会粘在紧邻的选择器上，解析前先剥掉（声明里的注释不影响取值） */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** 取 `class` 命中的规则体（支持 `.a, .b { … }` 的分组选择器，按文档序返回全部命中） */
function rulesFor(css, cls) {
  const out = [];
  for (const m of stripComments(css).matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (m[1].split(",").some((s) => s.trim() === cls)) out.push(m[2]);
  }
  return out;
}

function declIn(body, prop) {
  if (!body) return null;
  const m = new RegExp(`(?:^|[;}])\\s*${prop}:\\s*([^;]+)`).exec(body);
  return m ? m[1].trim() : null;
}

/** 层叠口径：同名属性取后写的声明 —— `.lh-ic-thin` 的线宽正是靠后面那条单选择器覆盖分组声明 */
function declared(css, cls, prop) {
  let last = null;
  for (const body of rulesFor(css, cls)) {
    const v = declIn(body, prop);
    if (v !== null) last = v;
  }
  return last;
}

function tokenPx(name) {
  const m = new RegExp(`${name}:\\s*([\\d.]+)px`).exec(GENERATED_TOKENS);
  return m ? parseFloat(m[1]) : null;
}

/**
 * 把长度写成 px：只认 `var(--lh-*)` 与「calc 里一个令牌乘或除一个常数」两种形制。
 * 裸像素、多令牌混合、别的函数一律返回 null —— 解析不了要判红，不能默默放过（裁决 4）。
 */
function evalLength(expr) {
  if (typeof expr !== "string") return null;
  const s = expr.trim();
  const single = /^var\((--[a-z-]+)\)$/.exec(s);
  if (single) return tokenPx(single[1]);
  const calc = /^calc\(var\((--[a-z-]+)\)\s*([*/])\s*(\d+(?:\.\d+)?)\)$/.exec(s);
  if (!calc) return null;
  const px = tokenPx(calc[1]);
  if (px === null) return null;
  return calc[2] === "/" ? px / Number(calc[3]) : px * Number(calc[3]);
}

/** (a) 混合标签形态 */
function labelFormViolations(markup) {
  const bad = [];
  const rows = markup
    .split("\n")
    .filter((line) => line.includes('class="lh-cell"'))
    .map((line) =>
      /data-metric="([A-Za-z]+)"><span class="lh-cell-label"([^>]*)>([\s\S]*?)<\/span>/.exec(line),
    );
  if (rows.some((r) => !r)) bad.push("有单元的标签 span 不符合「一行一单元」的接缝");
  const found = rows.filter(Boolean).map((m) => m[1]);
  if (found.join(",") !== overlayDefaultMetricKeys().join(",")) {
    bad.push(`单元顺序 / 键集与白名单不同源：${JSON.stringify(found)}`);
  }
  for (const [, key, attrs, inner] of rows.filter(Boolean)) {
    const def = metricByKey(key);
    if (!def) {
      bad.push(`${key} 不在指标契约里`);
      continue;
    }
    const visible = inner.replace(/<[^>]*>/g, "").trim();
    if (visible !== "") bad.push(`${key} 的图标格里还在渲染文字：「${visible}」`);
    if (!attrs.includes(`data-label="${def.label}"`)) bad.push(`${key} 缺不渲染的 data-label`);
    if (!inner.startsWith("<svg")) bad.push(`${key} 的标签带里没有内联 SVG`);
  }
  return bad;
}

/** (b) 图标 SVG 的节点卫生（数量 + 可达性 + 无文本 + 无内联取色） */
function iconMarkupViolations(markup, expect) {
  const bad = [];
  const svgs = [...markup.matchAll(/<svg class="lh-cell-icon"([^>]*)>([\s\S]*?)<\/svg>/g)];
  if (svgs.length !== expect) bad.push(`图标数 ${svgs.length} ≠ 期望 ${expect}`);
  for (const [, attrs, inner] of svgs) {
    if (!/aria-hidden="true"/.test(attrs)) bad.push('图标 SVG 缺 aria-hidden="true"');
    if (!/focusable="false"/.test(attrs)) bad.push('图标 SVG 缺 focusable="false"');
    if (!/viewBox="0 0 24 24"/.test(attrs)) bad.push("图标 SVG 不是 24 网格 viewBox");
    if (/<text[\s>]/.test(inner)) bad.push("图标 SVG 里出现文本节点（图形不许自带字）");
    // 内联取色的来路不止属性位那一条（评审 D 项，2026-12-15）：
    //   `fill="…"` / `stroke="…"` / `color="…"`（presentation attribute）与 `style="…"`
    //   （内联样式压过 hud.css 的 currentColor 继承链，且色值就此变成第二处来源）。
    // 刻意**不**拦 `stroke-width="9"` / `fill-rule="…"` / `stroke-linecap` 这类几何属性，两条理由：
    //   1. 形状上它们不是取色 —— 颜色词后面跟的是连字符，谓词一放宽就会把假警报写进锁里；
    //   2. 危害上它们也不构成旁路 —— presentation attribute 的优先级低于作者样式表，
    //      icons.ts 的 renderMetricIcon 发出 `<path class="lh-ic-line">`，而 hud.css 的
    //      `.lh-ic-line, .lh-ic-thin`（stroke-width / stroke-linecap 都在那里）压住它。
    // 也就是说：拦取色词是拦「色值来源」，不是拦「SVG 上任何带值的属性」。
    if (/\s(?:style\s*=|(?:fill|stroke|color)[\s=])/.test(attrs + inner)) {
      bad.push("图标 SVG 上有内联取色（fill / stroke / color / style）");
    }
  }
  return bad;
}

/** (c) 线宽与取色的令牌换算是否仍然成立 */
function iconStyleViolations(css) {
  const bad = [];
  const iconPx = evalLength(declared(css, ".lh-cell-icon", "height"));
  if (iconPx !== evalLength(declared(css, ".lh-cell-icon", "width"))) {
    bad.push("图标盒的宽高令牌不一致");
  }
  if (iconPx !== tokenPx("--lh-font-xl")) bad.push("图标盒不是 var(--lh-font-xl) 档（裁决 4）");
  if (declared(css, ".lh-cell-label", "color") !== "var(--lh-ink-dim-fill)") {
    bad.push("label 带不再是暗场 dim 档取色（裁决 3）");
  }
  for (const prop of ["color", "stroke", "fill"]) {
    if (declared(css, ".lh-cell-icon", prop) !== null) {
      bad.push(`.lh-cell-icon 自己覆写了 ${prop}，currentColor 继承链被切断`);
    }
  }
  const scale = iconPx === null ? null : iconPx / 24;
  for (const [cls, want] of [
    [".lh-ic-line", tokenPx("--lh-line-frame")],
    [".lh-ic-thin", tokenPx("--lh-line-thin")],
  ]) {
    if (rulesFor(css, cls).length === 0) {
      bad.push(`hud.css 缺少 ${cls} 规则`);
      continue;
    }
    const raw = declared(css, cls, "stroke-width");
    if (!raw || !raw.includes("var(--lh-line-")) bad.push(`${cls} 的线宽没引用 --lh-line-* 令牌`);
    if (declared(css, cls, "stroke") !== "currentColor") bad.push(`${cls} 的描色不是 currentColor`);
    if (declared(css, cls, "fill") !== "none") bad.push(`${cls} 是描线图形，fill 必须是 none`);
    const width = raw === null ? null : evalLength(raw);
    const rendered = width === null || scale === null ? null : width * scale;
    if (rendered !== want) {
      bad.push(`${cls} 渲染后是 ${String(rendered)}px，期望 ${want}px（1 / 2 个网格单位）`);
    }
  }
  return bad;
}

/**
 * (d) 数值行 top 的算式（槽内坐标，单位 px）：
 *   可用带高 = 槽高 − 下内边距补偿
 *   top = (可用带高 − (label 带 + 值行盒)) / 2 + label 带
 * 解析不了（长度不是令牌形制、带高 ≠ 图标盒）返回 null，由调用方判红。
 */
function predictedValueTop(css) {
  const band = evalLength(declared(css, ".lh-cell-label", "line-height"));
  const box = evalLength(declared(css, ".lh-cell-icon", "height"));
  const valueFs = evalLength(declared(css, ".lh-cell-value", "font-size"));
  const valueLh = parseFloat(declared(css, ".lh-cell-value", "line-height") ?? "");
  const pad = evalLength(declared(css, ".lh-cell", "padding-bottom")) ?? 0;
  if ([band, box, valueFs, valueLh].some((x) => x === null || !Number.isFinite(x))) return null;
  if (band !== box) return null; // 带高 ≠ 图标盒 ⇒ 图标被 overflow 裁掉、或六格数值行不同高
  return (HUD_SLOTS.metrics.h - pad - (band + valueFs * valueLh)) / 2 + band;
}

/** 图标表本身：键集 = 默认白名单，每格至少一条主描线 */
function iconTableViolations(table, keys) {
  const bad = [];
  const got = Object.keys(table);
  if (got.join(",") !== keys.join(",")) {
    bad.push(`图标表键集 / 顺序与白名单不同源：${JSON.stringify(got)}`);
  }
  for (const k of got) {
    const line = table[k].line ?? [];
    if (!Array.isArray(line) || line.length === 0) bad.push(`${k} 没有主描线`);
    if (line.some((d) => !/^M/.test(d))) bad.push(`${k} 有不是路径的数据`);
    if (line.some((d) => /#|rgb\(|hsl\(/.test(d))) bad.push(`${k} 的路径里混进了色值`);
  }
  return bad;
}

/**
 * 纵向补偿的令牌语义（2026-12-15 清掉的语义债）：padding-bottom 必须引用**专用偏移档**，
 * 不许借圆角令牌（圆角阶梯一改，HUD 落点就静默漂移）、不许裸像素（绕过令牌单一来源）。
 */
function paddingTokenViolations(css) {
  const raw = declared(css, ".lh-cell", "padding-bottom");
  if (raw === null) return ["hud.css 里没有 .lh-cell 的下内边距补偿声明"];
  const value = raw.trim();
  const bad = [];
  if (!/^var\(--lh-offset-[a-z-]+\)$/.test(value)) bad.push(`补偿不是专用偏移令牌：${value}`);
  if (value.includes("--lh-radius-")) bad.push("补偿又借用了圆角令牌（语义错位）");
  if (/[0-9]px/.test(value)) bad.push(`补偿写进了裸像素：${value}`);
  const px = tokenPx("--lh-offset-band-delta");
  if (px === null) bad.push("生成的 tokens.css 里没有 --lh-offset-band-delta（先 npm run gen）");
  else if (px !== TOKENS.offset.bandDelta) bad.push(`令牌值 ${px} 与 shared 数值组不一致`);
  return bad;
}

/* ---------------------------- 植入反例（先证明会红） ---------------------------- */

/** 色值弹药一律运行时拼：本文件在仓库 source 作用域里，写全就被 color-single-source 判红 */
const PLANT_HEX = ["#", "FF", "00", "00"].join("");

test("反例：图标表多出 / 缺项、空路径、带色值都要红", () => {
  assert.deepEqual(iconTableViolations(icons.METRIC_ICONS, overlayDefaultMetricKeys()), []);
  const extra = { ...icons.METRIC_ICONS, pinText: { line: ["M0 0 H1"] } };
  assert.ok(iconTableViolations(extra, overlayDefaultMetricKeys()).length > 0);
  const empty = { ...icons.METRIC_ICONS, likeTotal: { line: [] } };
  assert.ok(iconTableViolations(empty, overlayDefaultMetricKeys()).length > 0);
  const colored = {
    ...icons.METRIC_ICONS,
    likeTotal: { line: [["M0 0 stroke ", PLANT_HEX].join("")] },
  };
  assert.ok(iconTableViolations(colored, overlayDefaultMetricKeys()).length > 0);
});

test("反例：标签形态检查抓得住旧文本形态、图标里塞字、缺 data-label、多出已撤下的格", () => {
  const oldText =
    '      <div class="lh-cell" data-metric="likeTotal"><span class="lh-cell-label">点赞累计</span><span class="lh-cell-value" data-empty="true">—</span></div>';
  assert.ok(labelFormViolations(oldText + "\n" + classicPage).length > 0, "旧文本形态必须报");
  const textInIcon =
    '      <div class="lh-cell" data-metric="guardCount"><span class="lh-cell-label" data-label="上舰事件数"><svg class="lh-cell-icon" viewBox="0 0 24 24"><text>9</text></svg>舰</span><span class="lh-cell-value">—</span></div>';
  assert.ok(labelFormViolations(textInIcon).length >= 2, "图标格里带文字 + <text> 都要报");
  const noAttr =
    '      <div class="lh-cell" data-metric="followCount"><span class="lh-cell-label"><svg class="lh-cell-icon" viewBox="0 0 24 24"></svg></span><span class="lh-cell-value">—</span></div>';
  assert.ok(labelFormViolations(noAttr).length > 0, "缺 data-label 必须报");
  const strayPin =
    '      <div class="lh-cell" data-metric="pinText"><span class="lh-cell-label">翻牌提问文本</span><span class="lh-cell-value">—</span></div>';
  assert.ok(labelFormViolations(strayPin).length > 0, "已撤下的求讲解格回到 HUD 必须报");
});

test("反例：SVG 卫生检查抓得住裸文本、缺 aria-hidden、内联取色", () => {
  assert.ok(
    iconMarkupViolations('<svg class="lh-cell-icon" viewBox="0 0 24 24"><text>1</text></svg>', 1)
      .length >= 3,
    "缺 aria-hidden / focusable + 出现 <text> 三样都得报",
  );
  /** 一具合规的图标壳，反例只往里插被禁的取色来路 */
  const shell = (child) =>
    [
      '<svg class="lh-cell-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">',
      child,
      "</svg>",
    ].join("");
  const bypassArms = [
    ["属性位 stroke", `<path stroke="${PLANT_HEX}" d="M0 0" />`],
    ["属性位 fill", `<path fill="${PLANT_HEX}" d="M0 0" />`],
    ["属性位 color", `<path color="red" d="M0 0" />`],
    ["内联 style（fill）", '<path style="fill:red" d="M0 0" />'],
    ["内联 style（stroke，单引号）", "<path style='stroke:blue' d=\"M0 0\" />"],
    ["svg 根上带 style", `<svg class="lh-cell-icon" style="color:${PLANT_HEX}"></svg>`],
  ];
  for (const [label, child] of bypassArms) {
    assert.ok(
      iconMarkupViolations(shell(child), 1).some((v) => /内联取色/.test(v)),
      `${label} 是内联取色的旁路，必须被检出`,
    );
  }
  // 对照臂（评审 D 项的另一半）：**几何属性不是取色旁路**。裸 `stroke-width="9"` 的颜色词
  // 后面跟的是连字符，且类样式（.lh-ic-*）压得过 presentation attribute，不构成第二处色值来源。
  // 没有这条对照，谓词会被写成「见 stroke 就报」的恒红闸门。
  assert.deepEqual(
    iconMarkupViolations(shell('<path stroke-width="9" fill-rule="evenodd" d="M0 0" />'), 1),
    [],
    "stroke-width / fill-rule 不该被当成内联取色",
  );
  // 现盘绿证：图标源码本身（不是渲染结果）也不许留取色字面，图标面 widening 后仍零命中。
  const iconSrc = readFileSync(fileURLToPath(new URL("hud/icons.ts", SRC)), "utf8");
  assert.deepEqual(
    (iconSrc.match(/\s(?:style\s*=|(?:fill|stroke|color)[\s=])/g) ?? []).slice(0, 3),
    [],
    "apps/overlay/src/hud/icons.ts 里有内联取色形制",
  );
});

test("反例：线宽/取色检查对裸像素线宽与色值描边都会红", () => {
  const bareWidth = HUD_CSS.replace(
    "stroke-width: calc(var(--lh-line-thin) / 2);",
    "stroke-width: 2px;",
  );
  assert.notEqual(bareWidth, HUD_CSS, "反例锚点没命中（hud.css 的写法变了）");
  assert.ok(iconStyleViolations(bareWidth).length > 0, "裸像素线宽必须报");
  const painted = HUD_CSS.replace("stroke: currentColor;", ["stroke: ", PLANT_HEX, ";"].join(""));
  assert.notEqual(painted, HUD_CSS, "反例锚点没命中（描色声明变了）");
  assert.ok(iconStyleViolations(painted).length > 0, "写死色值描边必须报");
  const wrongBox = HUD_CSS.replace(
    "  width: var(--lh-font-xl);\n  height: var(--lh-font-xl);",
    "  width: var(--lh-font-xxl);\n  height: var(--lh-font-xxl);",
  );
  assert.notEqual(wrongBox, HUD_CSS, "反例锚点没命中（图标盒声明变了）");
  assert.ok(iconStyleViolations(wrongBox).length > 0, "盒尺换档必须报（裁决 4 定死 48）");
  const lightTone = HUD_CSS.replace(
    "  color: var(--lh-ink-dim-fill);\n  white-space: nowrap;",
    "  color: var(--lh-ink-fill);\n  white-space: nowrap;",
  );
  assert.notEqual(lightTone, HUD_CSS, "反例锚点没命中（取色声明变了）");
  assert.ok(iconStyleViolations(lightTone).length > 0, "取色从 dim 档抬到 ink 必须报（裁决 3）");
});

test("反例：落点算式对「没补偿」「带高 ≠ 图标盒」都判红", () => {
  const real = predictedValueTop(HUD_CSS);
  assert.ok(real !== null, "真实 hud.css 要能解析（否则下面的落点断言是空的）");
  assert.ok(Math.abs(real - 51.3) <= 0.5, `解析出的落点 ${real} 与实测基线 51.3 不符`);
  const noPad = HUD_CSS.replace("  padding-bottom: var(--lh-offset-band-delta);\n", "");
  assert.notEqual(noPad, HUD_CSS, "反例锚点没命中（补偿声明变了）");
  const uncompensated = predictedValueTop(noPad);
  assert.ok(
    uncompensated !== null && Math.abs(uncompensated - 63.3) <= 0.5,
    `撤掉补偿必须回到未补偿读数 63.3，实际 ${String(uncompensated)}`,
  );
  const noBand = HUD_CSS.replace("  line-height: var(--lh-font-xl);\n", "");
  assert.notEqual(noBand, HUD_CSS, "反例锚点没命中（label 带声明变了）");
  assert.equal(
    predictedValueTop(noBand),
    null,
    "label 带没钉成图标盒 ⇒ 六格数值行不同高，算式必须拒绝而不是给个数",
  );
  const tooTall = HUD_CSS.replace(
    "  width: var(--lh-font-xl);\n  height: var(--lh-font-xl);",
    "  width: var(--lh-font-xxl);\n  height: var(--lh-font-xxl);",
  );
  assert.notEqual(tooTall, HUD_CSS, "反例锚点没命中（图标盒声明变了）");
  assert.equal(
    predictedValueTop(tooTall),
    null,
    "图标盒 64 ≠ label 带 48 ⇒ 图标被 overflow 裁掉，算式必须拒绝",
  );
});

test("反例：补偿令牌检查对「借圆角」「裸像素」「删声明」都会红", () => {
  assert.deepEqual(paddingTokenViolations(HUD_CSS), [], "真实 hud.css 要能过这条检查");
  const borrowed = HUD_CSS.replace(
    "  padding-bottom: var(--lh-offset-band-delta);",
    "  padding-bottom: calc(var(--lh-radius-md) * 2);",
  );
  assert.notEqual(borrowed, HUD_CSS, "反例锚点没命中（补偿声明变了）");
  assert.ok(
    paddingTokenViolations(borrowed).some((v) => v.includes("圆角")),
    `又借回圆角令牌却没报：${JSON.stringify(paddingTokenViolations(borrowed))}`,
  );
  const bare = HUD_CSS.replace(
    "  padding-bottom: var(--lh-offset-band-delta);",
    "  padding-bottom: 24px;",
  );
  assert.notEqual(bare, HUD_CSS, "反例锚点没命中（补偿声明变了）");
  assert.ok(paddingTokenViolations(bare).length > 0, "裸像素补偿必须报");
  const removed = HUD_CSS.replace("  padding-bottom: var(--lh-offset-band-delta);\n", "");
  assert.notEqual(removed, HUD_CSS, "反例锚点没命中（补偿声明变了）");
  assert.deepEqual(
    paddingTokenViolations(removed),
    ["hud.css 里没有 .lh-cell 的下内边距补偿声明"],
    "整条补偿被删掉时，检查要给的是「缺声明」而不是空",
  );
});

/* ---------------------------- 对真实产物断言 ---------------------------- */

test("图标表与默认白名单同源：六格键集顺序一致，已撤下的求讲解格没有图形（裁决 1 / 2）", () => {
  assert.deepEqual(iconTableViolations(icons.METRIC_ICONS, overlayDefaultMetricKeys()), []);
  assert.equal(icons.METRIC_ICONS.pinText, undefined, "pinText 已撤下默认白名单，不许留图形");
});

test("标签形态落地（classic 指标网格）：六格图标 + 不渲染的 data-label，求讲解格不在页面上（裁决 2 / DEC-65 / DEC-71）", () => {
  assert.deepEqual(labelFormViolations(classicPage), []);
  const labels = [...classicPage.matchAll(/data-label="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    labels,
    ICON_KEYS.map((k) => metricByKey(k).label),
    "六格的中文名都要在属性面上",
  );
  assert.equal(
    classicPage.includes('data-metric="pinText"'),
    false,
    "求讲解格不得再出现在指标网格上",
  );
  assert.equal(
    classicPage.includes(metricByKey("pinText").label),
    false,
    "求讲解格的可见中文标签不得残留（默认白名单已关闭它）",
  );
  assert.equal(
    (page.match(/class="lh-cell"/g) ?? []).length,
    0,
    "cyber 的 metrics 槽已改为消息滚动条",
  );
  // 共享契约没动：label 字段仍然非空（metrics.ts 的契约测试负责内容，这里负责它继续被消费）
  for (const key of overlayDefaultMetricKeys()) assert.ok(metricByKey(key).label.length > 0);
});

test("图标 SVG 零文本节点、全部 aria-hidden、24 网格（裁决 1 / classic 指标网格）", () => {
  assert.deepEqual(iconMarkupViolations(classicPage, ICON_KEYS.length), []);
  assert.equal(/<text[\s>]/.test(classicPage), false, "指标网格整体不许出现 SVG 文本节点");
});

test("盒尺与线宽只换算自令牌：48 盒、主描线 4px、细部 2px、取色 dim 档（裁决 3 / 4）", () => {
  assert.deepEqual(iconStyleViolations(HUD_CSS), []);
});

test("数值行落点：上移补偿把 top 拉回换图标前的实测基线（裁决 4）", () => {
  // 算式与读数（2026-12-15，in-app browser 开 dev server，#stage 强制 scale(1)，
  // 取 .lh-cell-value 相对 .lh-slot--metrics 的 rect.top；六格读数完全一致）：
  //   换图标前   = 51.30   label 带是自然行盒 24（font-size 18 × line-height:normal）
  //   未加补偿   = 63.30   = (120 − (48 + 41.39)) / 2 + 48  ⇒ 下压 (48 − 24) / 2 = 12
  //   加补偿后   = 51.30   = (120 − 24 − (48 + 36 × 1.15)) / 2 + 48，下内边距 24 让整组上移 12
  // 浏览器实测的补偿后落点同样是 51.30（spread 0.00），即**净位移 0**；
  // 图标实绘下沿最深 45.70，数字字形上沿 53.99，留 8.29px 空隙，没有相撞。
  const predicted = predictedValueTop(HUD_CSS);
  assert.ok(predicted !== null, "落点算式解析不了 hud.css，闸门失效");
  assert.ok(Math.abs(predicted - 51.3) <= 0.5, `补偿后预测落点 ${predicted}，应回到实测基线 51.3`);
});

test("补偿走专用纵向偏移令牌：数值仍是带差 24，且不再借圆角（语义债已清）", () => {
  assert.deepEqual(paddingTokenViolations(HUD_CSS), []);
  // 换令牌不许改变落点：补偿量必须仍等于「图标盒 48 − 中文标签自然行盒 24」的带差
  //（24 是浏览器实测的 font-size 18 × line-height:normal 行盒，见上面那条落点测试的读数）
  assert.equal(
    evalLength(declared(HUD_CSS, ".lh-cell", "padding-bottom")),
    tokenPx("--lh-font-xl") - 24,
    "补偿量与裁决 4 的带差不同源，落点会跟着漂",
  );
});

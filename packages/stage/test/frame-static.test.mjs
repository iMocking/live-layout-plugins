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
 * 不渲染的 data-label / 暗场 dim 档取色 / 48 盒尺 + 上移补偿）。落点那条曾用「算式断言」
 * 对账 120 高 cyber 指标槽的浏览器实测；DEC-71 起 cyber metrics 槽改消息滚动条、
 * DEC-74 起槽高收至 74，该算式基线随 120 高指标带一并退役，改由 DEC-74 槽位公式断言接管。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EMPTY_VALUE_PLACEHOLDER,
  HUD_SLOTS,
  TOKENS,
  metricByKey,
  overlayDefaultMetricKeys,
  overlayForbiddenMetricKeys,
} from "@soforge/live-layout-shared";
import {
  DEFAULT_THEME_TEXTS,
  THEME_TICKER_ITEM_MAX,
  THEME_TICKER_MAX,
  resolveTheme,
} from "@soforge/live-layout-shared/theme";

const SRC = new URL("../src/", import.meta.url);
const LIVE_SRC = new URL("../../../apps/live/src/", import.meta.url);
/** P3：ops / editor / preview 孤岛源迁到 apps/console/src/legacy（stage 测试仍按原相对名读，落点回退到这里） */
const CONSOLE_LEGACY_SRC = new URL("../../../apps/console/src/legacy/", import.meta.url);
/**
 * P1：运行面分住 stage 与 live 两处，按相对路径查两棵树；
 * P3：ops / preview / editor 迁到 apps/console/src/legacy，最后一档回落到那里
 */
const srcPath = (rel) => {
  const stage = fileURLToPath(new URL(rel, SRC));
  if (existsSync(stage)) return stage;
  const live = fileURLToPath(new URL(rel, LIVE_SRC));
  if (existsSync(live)) return live;
  return fileURLToPath(new URL(rel, CONSOLE_LEGACY_SRC));
};
const compose = await import(new URL("compose.ts", SRC).href);
const hud = await import(new URL("hud/hud.ts", SRC).href);
/** DEC-79 的补丁出口要一起验（键序跟着生效值走），所以这里也装载 link/bind.ts */
const bind = await import(new URL("link/bind.ts", SRC).href);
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
  const html = readFileSync(
    fileURLToPath(new URL("../../../apps/live/index.html", import.meta.url)),
    "utf8",
  );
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
  // DEC-107：轨道开标签多带一枚一次性内联时长，形制锁到 style 属性而不是标签相邻关系
  const trackOpen =
    /^<div class="lh-ticker"><div class="lh-ticker-track" style="--lh-ticker-duration:(\d+)ms">/.exec(
      slot[1],
    );
  assert.ok(trackOpen, "底部槽不是滚动条轨道 markup（或缺少内联 --lh-ticker-duration）");
  assert.equal(
    Number(trackOpen[1]),
    hud.tickerMarqueeMs(DEFAULT_THEME_TEXTS.tickerMessages),
    "轨道内联时长不等于渲染层按内容算出的值",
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

/**
 * DEC-107：跑马灯一圈时长由固定档改为内容驱动 T = max(下限档, Σ 条目派生项)。
 *
 * 断言全部走纯算术（不读 offsetWidth），所以在无字体的 node 环境下同样成立；
 * 字宽 29.12 px/字是「--lh-font-md 28px × (1 + letter-spacing 0.04em)」的推算口径，
 * 已经折算进 TICKER_CHAR_MS / TICKER_ITEM_MS 两枚常数，真浏览器排版实测仍未做（AC-A-84 点名）。
 */
test("DEC-107 跑马灯时长内容驱动：出厂两条留在下限、满配按字数线性变慢，且只一次性内联", () => {
  const floor = hud.TICKER_FLOOR_FACTOR * TOKENS.motion.pulseMs;
  assert.equal(floor, 24960, "下限档必须等于 DEC-73 的固定档 --lh-pulse-ms × 48");
  assert.equal(hud.tickerContentMs([]), 0, "空列表的内容项应为 0，时长交给下限档");
  assert.equal(hud.tickerMarqueeMs([]), floor, "空列表不得把时长压到下限以下");
  assert.equal(
    hud.tickerMarqueeMs(DEFAULT_THEME_TEXTS.tickerMessages),
    floor,
    "出厂两条短消息必须仍取下限档（用户可见手感不变）",
  );
  const full = Array.from({ length: THEME_TICKER_MAX }, () => "字".repeat(THEME_TICKER_ITEM_MAX));
  const perItemMs = THEME_TICKER_ITEM_MAX * hud.TICKER_CHAR_MS + hud.TICKER_ITEM_MS;
  assert.equal(hud.tickerContentMs(full), THEME_TICKER_MAX * perItemMs, "内容项必须逐条线性累加");
  assert.ok(hud.tickerContentMs(full) > floor, "满配内容项没越过下限档：这条锁是恒真");
  assert.equal(hud.tickerMarqueeMs(full), hud.tickerContentMs(full), "满配时长应取内容项");
  // 读速标定：一组两条同内容，一圈平移恰好一组宽度 ⇒ 单条通过固定点 = 一圈时长 ÷ 条数
  const secondsPerItem = hud.tickerMarqueeMs(full) / THEME_TICKER_MAX / 1000;
  const charsPerSecond = THEME_TICKER_ITEM_MAX / secondsPerItem;
  assert.ok(
    secondsPerItem >= 20 && secondsPerItem <= 26,
    "满配单条通过 " + secondsPerItem.toFixed(2) + "s，出标定目标（约 23s）之外",
  );
  assert.ok(
    charsPerSecond >= 6 && charsPerSecond <= 7,
    "满配读速 " + charsPerSecond.toFixed(2) + " 字/s，出标定目标（6.5 字/s）之外",
  );
  // 旧满配（放宽前的 8 条 × 40 字）今天也离开下限：证明内容驱动对既有配置同样生效
  const legacy = Array.from({ length: 8 }, () => "字".repeat(40));
  assert.ok(
    hud.tickerContentMs(legacy) > floor,
    "旧满配未越过下限：内容驱动对既有配置根本不会生效",
  );
  let prev = floor;
  for (const n of [1, 2, 4, 8, 12, THEME_TICKER_MAX]) {
    const msgs = Array.from({ length: n }, () => "字".repeat(THEME_TICKER_ITEM_MAX));
    const t = hud.tickerMarqueeMs(msgs);
    assert.ok(t >= floor, "条数 " + n + " 的时长破了下限档");
    assert.ok(t >= prev, "条数 " + n + " 的时长不再随内容单调不减");
    prev = t;
  }
  // 反例（闸门不能恒真）：公式退化成恒取下限 / 恒取内容项时，各有一条断言变红
  assert.notEqual(hud.tickerMarqueeMs(full), floor, "满配时长恒等于下限档 = 退化成固定档");
  assert.notEqual(
    hud.tickerMarqueeMs(DEFAULT_THEME_TEXTS.tickerMessages),
    hud.tickerContentMs(DEFAULT_THEME_TEXTS.tickerMessages),
    "出厂时长恒等于内容项 = 下限档失效",
  );
  // 渲染面：一次性的自定义属性，只出现在轨道一处，且渲染侧不内联任何 animation 声明
  const longLayer = hud.renderSlotLayer({
    welcome: "甲",
    welcomeSub: "乙",
    tickerMessages: full,
  });
  assert.equal(
    (longLayer.match(/--lh-ticker-duration:/g) ?? []).length,
    1,
    "时长只许写在轨道一处（两组内容共用一条动画轨）",
  );
  assert.equal(
    Number(/--lh-ticker-duration:(\d+)ms/.exec(longLayer)?.[1]),
    hud.tickerMarqueeMs(full),
    "内联时长与算式不一致",
  );
  assert.equal(
    longLayer.includes("animation"),
    false,
    "渲染侧不得内联动画声明（常驻动画只许 hud.css 那一条）",
  );
  assert.equal(
    hud
      .renderSlotLayer({ welcome: "甲", welcomeSub: "乙", tickerMessages: [] })
      .includes("lh-ticker-track"),
    false,
    "空列表仍画轨道 = 空态形制变了",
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

/**
 * T-2b.1 / DEC-79 的渲染源接缝：格序与键集来自**传入的生效键序**，不传时与白名单默认同源。
 * 这条与 `labelFormViolations()` 那条钉的是不同侧：后者钉「不传时的 markup 顺序 = 默认键序」，
 * 这条钉「传了之后顺序/键集真的跟着走」——接配置时不需要放宽任何一条。
 */
test("指标渲染源可被生效键序替换：乱序与换集都跟着走，缺省仍是白名单默认（DEC-79）", () => {
  const base = overlayDefaultMetricKeys();
  assert.deepEqual(
    hud.defaultMetricCells().map((c) => c.key),
    base,
    "不传实参时渲染源应仍是默认键序",
  );

  // 乱序臂：把首尾两端调换，其余不动
  const shuffled = [base[base.length - 1], ...base.slice(1, -1), base[0]];
  assert.notEqual(shuffled.join(","), base.join(","), "乱序夹具没乱起来");
  assert.deepEqual(
    hud.defaultMetricCells(shuffled).map((c) => c.key),
    shuffled,
  );

  // 换集臂：用「可选但默认不渲染」的 pinText 顶掉一格（DEC-65 撤下的那格）
  const swapped = base.map((k) => (k === "followCount" ? "pinText" : k));
  assert.notEqual(swapped.join(","), base.join(","), "换集夹具没换起来");
  const swappedCells = hud.defaultMetricCells(swapped);
  assert.deepEqual(
    swappedCells.map((c) => c.key),
    swapped,
  );
  assert.equal(
    swappedCells.every((c) => typeof c.label === "string" && c.label.length > 0),
    true,
    "换集后每格仍要有非空标签（未知键回退键名，不得空标签）",
  );

  // 值补丁侧同样跟着走：未提供值的键保持 em dash，被顶掉的键不再出现
  const patched = hud.withMetricValues({ pinText: "求讲解" }, swapped);
  assert.equal(patched.find((c) => c.key === "pinText").value, "求讲解");
  assert.equal(
    patched.find((c) => c.key === "followCount"),
    undefined,
  );
  assert.equal(patched.find((c) => c.key === "likeTotal").value, EMPTY_VALUE_PLACEHOLDER);

  // 补丁出口同一条链：cellPatches 的键序 = 传入的生效键序
  const patches = bind.cellPatches({ likeTotal: 7 }, shuffled);
  assert.deepEqual(
    patches.map((p) => p.key),
    shuffled,
  );
});

/* ------------------------------------------------------------------ *
 * 3. 本层零网络、零常驻循环（T-1.3 不连网关；REQ-8 / DEC-6 的静态部分）
 * ------------------------------------------------------------------ */

test("src 下（除 link/transport.ts）不存在 WS/fetch/RAF/setInterval —— 零数据画面不被接线带偏", () => {
  // T-1.4 / T-1.7 之后，建连点从「不存在」变成「只有一处」：link/transport.ts 是唯一的
  // `new WebSocket` 现场，那条单点判据在 packages/stage/test/link.test.mjs 里按文件数断。
  // 这里的名单因此是**显式**的：新增运行面文件要一起进来，漏一个就是无人看管的一面。
  const files = [
    "compose.ts",
    "geometry.ts",
    "letterbox.ts",
    "main.tsx",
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
    const text = readFileSync(srcPath(rel), "utf8");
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
    "packages/stage/src/hud/icons.ts 里有内联取色形制",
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

test("DEC-74 槽位公式刷新：滚动条槽高 74 = fontStep.xl + radius.lg + radius.sm、事件栏宽 384 = fontStep.xxl × 6，旧 120 / 448 口径退役", () => {
  assert.equal(
    HUD_SLOTS.metrics.h,
    TOKENS.fontStep.xl + TOKENS.radius.lg + TOKENS.radius.sm,
    "滚动条高度必须从令牌组合推导（48 + 20 + 6 = 74）",
  );
  assert.equal(HUD_SLOTS.metrics.h, 74);
  assert.equal(
    HUD_SLOTS.feed.w,
    TOKENS.fontStep.xxl * 6,
    "事件栏宽度必须从字号阶梯推导（64 × 6 = 384）",
  );
  assert.equal(HUD_SLOTS.feed.w, 384);
  // 反例：旧两行指标带高（xl×2 + md×2 = 120）与旧栏宽（xxl×7 = 448）不得回潮
  assert.notEqual(HUD_SLOTS.metrics.h, TOKENS.fontStep.xl * 2 + TOKENS.radius.md * 2);
  assert.notEqual(HUD_SLOTS.feed.w, TOKENS.fontStep.xxl * 7);
  // 变矮 46px + 收窄 64px ⇒ 主视窗宽高同向放大：1348×768 → 1412×814
  assert.equal(HUD_SLOTS.title.w, 1412);
  assert.equal(HUD_SLOTS.metrics.y, 964);
  assert.equal(HUD_SLOTS.feed.x, 1494);
  // 生成物 tokens.css 与 HUD_SLOTS 同源：新值在、旧值不在
  assert.equal(GENERATED_TOKENS.includes("--lh-slot-metrics-h: 74px;"), true);
  assert.equal(GENERATED_TOKENS.includes("--lh-slot-metrics-h: 120px;"), false);
  assert.equal(GENERATED_TOKENS.includes("--lh-slot-feed-w: 384px;"), true);
  assert.equal(GENERATED_TOKENS.includes("--lh-slot-feed-w: 448px;"), false);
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

test("DEC-74 滚动条槽高 74：栏标与跑马灯条目在槽内垂直居中，槽高只由 --lh-slot-metrics-h 驱动", () => {
  assert.equal(
    declared(HUD_CSS, ".lh-slot--metrics", "height"),
    "var(--lh-slot-metrics-h)",
    "槽高必须只引用生成的槽位变量",
  );
  assert.equal(
    HUD_SLOTS.metrics.h,
    tokenPx("--lh-font-xl") + tokenPx("--lh-radius-lg") + tokenPx("--lh-radius-sm"),
  );
  const plate = rulesFor(HUD_CSS, ".lh-slot--metrics::after")[0] ?? "";
  assert.equal(declIn(plate, "top"), "0");
  assert.equal(declIn(plate, "bottom"), "0");
  assert.equal(declIn(plate, "align-items"), "center");
  const ticker = rulesFor(HUD_CSS, ".lh-ticker")[0] ?? "";
  assert.equal(declIn(ticker, "top"), "0");
  assert.equal(declIn(ticker, "bottom"), "0");
  assert.equal(declIn(ticker, "align-items"), "center");
  const item = rulesFor(HUD_CSS, ".lh-ticker-item")[0] ?? "";
  assert.equal(declIn(item, "font-size"), "var(--lh-font-md)");
  assert.equal(declIn(item, "white-space"), "nowrap");
  // 条目行盒（font md 28 × line-height 1.2 = 33.6）在 74 高的槽里上下各余 ≈20px（radius.lg 档）
  const line = tokenPx("--lh-font-md") * 1.2;
  assert.ok(
    line < HUD_SLOTS.metrics.h - 2 * tokenPx("--lh-radius-sm"),
    "条目行盒在槽内应留出上下内边距",
  );
  // 反例：旧 120 高指标带与 DEC-74 的 74 不等价，说明上面的余量断言确实绑在新槽高上
  assert.notEqual(HUD_SLOTS.metrics.h, 120);
});

test("补偿走专用纵向偏移令牌：数值仍是带差 24，且不再借圆角（语义债已清）", () => {
  assert.deepEqual(paddingTokenViolations(HUD_CSS), []);
  // 换令牌不许改变落点：补偿量必须仍等于「图标盒 48 − 中文标签自然行盒 24」的带差
  //（24 是浏览器实测的 font-size 18 × line-height:normal 行盒）
  assert.equal(
    evalLength(declared(HUD_CSS, ".lh-cell", "padding-bottom")),
    tokenPx("--lh-font-xl") - 24,
    "补偿量与裁决 4 的带差不同源，落点会跟着漂",
  );
});

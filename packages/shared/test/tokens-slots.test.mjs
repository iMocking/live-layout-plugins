/**
 * T-0.2 设计令牌与 HUD 槽位表（REQ-4 / REQ-5 / REQ-6 / DEC-4 / DEC-5）
 *
 * 验收方法逐条对应 docs/03 T-0.2：
 * - 断言 safeInset 为 5%；
 * - 断言每个槽位包围盒在「1920×1080 内缩 5%（左右各 96px、上下各 54px）」的矩形内；
 * - 「改动一个主色令牌后 overlay 侧无第二处硬编码颜色需要同步」以扫描 `#` 色值字面量数量验证。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CSS_PREFIX,
  HUD_SLOTS,
  SLOT_COORDS,
  SLOT_NAMES,
  TOKENS,
  alphaTokens,
  canvasTokens,
  colorTokenValues,
  colorTokens,
  computeHudSlots,
  cssName,
  fontStepTokens,
  formatPercent,
  hudContentRect,
  isInsideSafe,
  lineWidthTokens,
  mergeSlotOverrides,
  radiusTokens,
  renderTokensCss,
  resolveSlots,
  safeArea,
  safeAreaViolations,
  safeRect,
  slotCssVars,
} from "../dist/index.js";

/** 令牌里声明的全部色值（生成的 CSS 只允许出现这些） */
const TOKEN_HEXES = colorTokenValues();

/** 主色替身：运行时拼出来，避免测试文件里出现第二个硬编码色值字面量 */
const ALT_PRIMARY = "#" + "F".repeat(3) + "0".repeat(3);

function hexLiterals(text) {
  return [...text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
}

function countOf(text, needle) {
  return text.split(needle).length - 1;
}

test("令牌集合齐备：主色/辅助色/发光色/线宽/圆角/字号阶梯/透明度/safeInset", () => {
  for (const key of ["primary", "secondary", "glow", "ink", "surface", "degraded", "alert"]) {
    assert.ok(colorTokens[key], `缺少颜色令牌 ${key}`);
    assert.match(colorTokens[key], /^#[0-9a-fA-F]{6}$/);
  }
  assert.ok(Object.keys(lineWidthTokens).length >= 3, "线宽至少三档");
  assert.ok(Object.keys(radiusTokens).length >= 3, "圆角至少三档");
  assert.ok(Object.keys(alphaTokens).length >= 4, "透明度至少四档");
  for (const [k, v] of Object.entries(alphaTokens)) {
    assert.ok(v >= 0 && v <= 1, `alpha ${k} 不在 0..1`);
  }
  assert.ok(Object.keys(TOKENS).includes("safeInset"), "TOKENS 未导出 safeInset");
});

test("字号阶梯单调递增（REQ-4 的阶梯语义）", () => {
  const steps = Object.values(fontStepTokens);
  assert.ok(steps.length >= 4);
  for (let i = 1; i < steps.length; i += 1) assert.ok(steps[i] > steps[i - 1], "字号阶梯必须递增");
});

test("safeInset 断言为 5%", () => {
  assert.equal(TOKENS.safeInset, 0.05);
  assert.equal(formatPercent(TOKENS.safeInset), "5%");
  assert.equal(safeArea().safeInset, 0.05);
});

test("安全区 = 1920×1080 左右各 96px、上下各 54px", () => {
  assert.equal(canvasTokens.width, 1920);
  assert.equal(canvasTokens.height, 1080);
  assert.deepEqual(safeRect(), { x: 96, y: 54, w: 1728, h: 972 });
  assert.equal(safeArea().insetX, Math.round(1920 * 0.05));
  assert.equal(safeArea().insetY, Math.round(1080 * 0.05));
});

test("槽位表可枚举且恰为 frame/title/metrics/feed/figure/status", () => {
  assert.deepEqual([...SLOT_NAMES].sort(), [
    "feed",
    "figure",
    "frame",
    "metrics",
    "status",
    "title",
  ]);
  assert.deepEqual(Object.keys(HUD_SLOTS).sort(), [...SLOT_NAMES].sort());
  for (const name of SLOT_NAMES) {
    const box = HUD_SLOTS[name];
    for (const k of ["x", "y", "w", "h", "z"]) {
      assert.ok(Number.isInteger(box[k]), `${name}.${k} 必须是整数`);
    }
    assert.ok(box.w > 0 && box.h > 0, `${name} 尺寸为正`);
    assert.ok(box.z >= 0, `${name}.z 非负`);
  }
});

test("HUD 槽位按高亮外框内距 40 排布（DEC-69 / DEC-70 / DEC-72 / DEC-74 / DEC-77）：外框 2、内容 42、事件栏与标题同顶、水平较 5% 安全区外扩 54px、事件栏宽 384", () => {
  const content = hudContentRect();
  assert.deepEqual(content, { x: 42, y: 42, w: 1836, h: 996 });
  assert.deepEqual(
    [HUD_SLOTS.frame.x, HUD_SLOTS.frame.y, HUD_SLOTS.frame.w, HUD_SLOTS.frame.h],
    [2, 2, 1916, 1076],
  );
  const gap = TOKENS.radius.lg * 2;
  assert.equal(HUD_SLOTS.title.x - HUD_SLOTS.frame.x, gap);
  assert.equal(HUD_SLOTS.frame.x + HUD_SLOTS.frame.w - (HUD_SLOTS.feed.x + HUD_SLOTS.feed.w), gap);
  assert.equal(HUD_SLOTS.title.y - HUD_SLOTS.frame.y, gap);
  assert.equal(
    HUD_SLOTS.frame.y + HUD_SLOTS.frame.h - (HUD_SLOTS.metrics.y + HUD_SLOTS.metrics.h),
    gap,
  );
  // DEC-70：弹幕（事件）板块顶部与最顶部标题条同顶；DEC-77：底边让给形象站位竖幅，间隔仍是一个 rowGap
  assert.equal(HUD_SLOTS.feed.y, HUD_SLOTS.title.y);
  assert.deepEqual(HUD_SLOTS.feed, { x: 1494, y: 42, w: 384, h: 384, z: 4 });
  assert.deepEqual(HUD_SLOTS.figure, { x: 1494, y: 450, w: 384, h: 512, z: 1 });
  assert.equal(HUD_SLOTS.feed.y + HUD_SLOTS.feed.h, HUD_SLOTS.figure.y - TOKENS.radius.md * 2);
  assert.equal(HUD_SLOTS.figure.y + HUD_SLOTS.figure.h, HUD_SLOTS.status.y - TOKENS.radius.md * 2);
  assert.equal(HUD_SLOTS.figure.h, (HUD_SLOTS.figure.w * 4) / 3);
  for (const name of ["title", "metrics", "feed", "figure", "status"]) {
    assert.ok(isInsideSafe(HUD_SLOTS[name], content), `${name} 越出 HUD 内容包络`);
  }
  // 5% 安全区检查如实反映 DEC-69 / DEC-72 的外扩：六枚槽位都报越界（不是静默放过）
  assert.deepEqual(safeAreaViolations(HUD_SLOTS), [
    "frame: 包围盒越出安全区",
    "title: 包围盒越出安全区",
    "metrics: 包围盒越出安全区",
    "feed: 包围盒越出安全区",
    "figure: 包围盒越出安全区",
    "status: 包围盒越出安全区",
  ]);
});

test("frame 是最低层的内容边框，其余槽位不互相遮挡（REQ-13 / REQ-14）", () => {
  const zs = SLOT_NAMES.map((n) => HUD_SLOTS[n].z);
  assert.equal(HUD_SLOTS.frame.z, Math.min(...zs));
  const inner = SLOT_NAMES.filter((n) => n !== "frame");
  for (let i = 0; i < inner.length; i += 1) {
    for (let j = i + 1; j < inner.length; j += 1) {
      const a = HUD_SLOTS[inner[i]];
      const b = HUD_SLOTS[inner[j]];
      const overlapX = a.x < b.x + b.w && b.x < a.x + a.w;
      const overlapY = a.y < b.y + b.h && b.y < a.y + a.h;
      assert.ok(!(overlapX && overlapY), `${inner[i]} 与 ${inner[j]} 的包围盒相交`);
    }
  }
});

test("指标条贴内容区底边，与右侧状态栏底边对齐（DEC-65 / DEC-69 / DEC-72 / DEC-74）：高 74、宽随事件栏收窄", () => {
  assert.equal(HUD_SLOTS.metrics.y, 964);
  assert.equal(HUD_SLOTS.metrics.h, 74);
  assert.equal(HUD_SLOTS.metrics.y + HUD_SLOTS.metrics.h, HUD_SLOTS.status.y + HUD_SLOTS.status.h);
  assert.equal(HUD_SLOTS.metrics.y + HUD_SLOTS.metrics.h, 1038);
  assert.equal(HUD_SLOTS.metrics.h, TOKENS.fontStep.xl + TOKENS.radius.lg + TOKENS.radius.sm);
  assert.equal(HUD_SLOTS.feed.w, TOKENS.fontStep.xxl * 6);
  assert.equal(HUD_SLOTS.title.w, 1412);
  assert.equal(HUD_SLOTS.feed.x - (HUD_SLOTS.title.x + HUD_SLOTS.title.w), 40);
});

test("槽位覆写只改被点名的槽位，且仍从令牌组合派生", () => {
  const merged = resolveSlots({ metrics: { x: 200 } });
  assert.equal(merged.metrics.x, 200);
  assert.equal(merged.metrics.w, HUD_SLOTS.metrics.w);
  assert.equal(merged.title.x, HUD_SLOTS.title.x);
  assert.notEqual(merged.metrics, HUD_SLOTS.metrics);
  const infoOnly = Object.fromEntries(Object.entries(merged).filter(([name]) => name !== "frame"));
  assert.deepEqual(safeAreaViolations(infoOnly, hudContentRect()), []);
});

test("生成的 CSS 变量：每个令牌出现且仅出现一次", () => {
  assert.equal(cssName("surfaceAlt"), "surface-alt");
  assert.equal(cssName("inkDim"), "ink-dim");
  assert.equal(cssName("primary"), "primary");
  const css = renderTokensCss();
  assert.ok(css.startsWith("/* GENERATED"), "生成物必须带 GENERATED 头，供扫描器识别");
  for (const [key, value] of Object.entries(colorTokens)) {
    const decl = `--${CSS_PREFIX}-color-${cssName(key)}:`;
    assert.equal(countOf(css, decl), 1, `${decl} 应恰好一次`);
    assert.ok(css.includes(`${decl} ${value};`), `${key} 的值应与令牌一致`);
  }
  assert.ok(css.includes(`--${CSS_PREFIX}-safe-inset: 5%;`), "CSS 里必须能看到 5% 的安全区");
  for (const name of SLOT_NAMES) {
    for (const k of ["x", "y", "w", "h", "z"]) {
      assert.ok(css.includes(`--${CSS_PREFIX}-slot-${name}-${k}:`), `缺少槽位变量 ${name}-${k}`);
    }
  }
  const names = [...css.matchAll(/^\s*--[a-z-]+(?::|,)/gm)].map((m) =>
    m[0].trim().replace(/:$/, ""),
  );
  assert.equal(new Set(names).size, names.length, "CSS 变量名不得重复");
});

test("自定义令牌驱动安全区、槽位与生成 CSS：不再引用默认画布/默认几何", () => {
  const custom = {
    ...TOKENS,
    canvas: { ...TOKENS.canvas, width: 1280, height: 720 },
    safeInset: 0.1,
    lineWidth: { ...TOKENS.lineWidth, thin: 3 },
    radius: { ...TOKENS.radius, sm: 4, md: 8, lg: 16, xl: 20 },
    fontStep: { ...TOKENS.fontStep, xs: 14, sm: 18, md: 20, lg: 30, xl: 40, xxl: 50 },
  };
  assert.deepEqual(safeRect(custom), { x: 128, y: 72, w: 1024, h: 576 });
  const area = safeArea(custom);
  assert.equal(area.safeInset, 0.1);
  assert.equal(area.insetX, 128);
  assert.equal(area.insetY, 72);
  assert.deepEqual(area.rect, safeRect(custom));
  const slots = computeHudSlots(custom);
  assert.deepEqual(hudContentRect(custom), { x: 35, y: 35, w: 1210, h: 650 });
  assert.deepEqual(slots.frame, { x: 3, y: 3, w: 1274, h: 714, z: 0 });
  assert.deepEqual(slots.title, { x: 35, y: 35, w: 878, h: 48, z: 2 });
  assert.deepEqual(slots.metrics, { x: 35, y: 625, w: 878, h: 60, z: 3 });
  assert.deepEqual(slots.feed, { x: 945, y: 35, w: 300, h: 182, z: 4 });
  assert.deepEqual(slots.figure, { x: 945, y: 233, w: 300, h: 400, z: 1 });
  assert.deepEqual(slots.status, { x: 945, y: 649, w: 300, h: 36, z: 5 });
  // DEC-77 的竖幅形制随令牌走：高 = xxl × 8 = 栏宽 × 4/3，间隙 = radius.md × 2
  assert.equal(slots.figure.h, custom.fontStep.xxl * 8);
  assert.equal(slots.figure.h, (slots.figure.w * 4) / 3);
  assert.equal(slots.figure.y + slots.figure.h, slots.status.y - custom.radius.md * 2);
  for (const name of ["title", "metrics", "feed", "figure", "status"]) {
    assert.ok(isInsideSafe(slots[name], hudContentRect(custom)), `${name} 越出自定义内容包络`);
  }
  const css = renderTokensCss(custom);
  const lines = [
    `--${CSS_PREFIX}-canvas-w: 1280px;`,
    `--${CSS_PREFIX}-canvas-h: 720px;`,
    `--${CSS_PREFIX}-safe-inset: 10%;`,
    `--${CSS_PREFIX}-safe-x: 128px;`,
    `--${CSS_PREFIX}-safe-y: 72px;`,
    `--${CSS_PREFIX}-safe-w: 1024px;`,
    `--${CSS_PREFIX}-safe-h: 576px;`,
    `--${CSS_PREFIX}-slot-title-x: 35px;`,
    `--${CSS_PREFIX}-slot-title-h: 48px;`,
    `--${CSS_PREFIX}-slot-feed-x: 945px;`,
    `--${CSS_PREFIX}-slot-feed-y: 35px;`,
    `--${CSS_PREFIX}-slot-feed-w: 300px;`,
    `--${CSS_PREFIX}-slot-feed-h: 182px;`,
    `--${CSS_PREFIX}-slot-figure-x: 945px;`,
    `--${CSS_PREFIX}-slot-figure-y: 233px;`,
    `--${CSS_PREFIX}-slot-figure-w: 300px;`,
    `--${CSS_PREFIX}-slot-figure-h: 400px;`,
    `--${CSS_PREFIX}-slot-status-y: 649px;`,
    `--${CSS_PREFIX}-slot-status-h: 36px;`,
    `--${CSS_PREFIX}-radius-lg: 16px;`,
    `--${CSS_PREFIX}-font-xxl: 50px;`,
  ];
  for (const line of lines) assert.ok(css.includes(line), `自定义令牌输出缺少 ${line}`);
  assert.equal(css.includes(`--${CSS_PREFIX}-canvas-w: 1920px;`), false);
  assert.equal(css.includes(`--${CSS_PREFIX}-safe-inset: 5%;`), false);
  // 自定义调用不得反向污染模块默认表（默认仍是 1920×1080 / 5%）
  assert.deepEqual(safeRect(), { x: 96, y: 54, w: 1728, h: 972 });
  assert.equal(HUD_SLOTS.frame.x, 2);
  assert.equal(renderTokensCss().includes(`--${CSS_PREFIX}-safe-inset: 5%;`), true);
});

test("主色只有一个来源：改令牌后色值字面量数量不变（扫描 # 色值验证）", () => {
  const base = renderTokensCss();
  const swapped = renderTokensCss({
    ...TOKENS,
    color: { ...TOKENS.color, primary: ALT_PRIMARY },
  });

  // 未改：全部色值字面量 = 令牌数量本身，没有第二处硬编码
  assert.equal(hexLiterals(base).length, TOKEN_HEXES.length);
  for (const hex of TOKEN_HEXES) assert.equal(countOf(base, hex), 1, `${hex} 不应出现多次`);

  // 改一处主色：新值一次、旧值零次、总数不变 → 无需同步第二个位置
  assert.equal(countOf(swapped, ALT_PRIMARY), 1);
  assert.equal(countOf(swapped, TOKENS.color.primary), 0);
  assert.equal(hexLiterals(swapped).length, TOKEN_HEXES.length);
});

test("派生色走令牌 RGB 通道 rgba，不生成 color-mix 也不引入新色值（DEC-68）", () => {
  const css = renderTokensCss();
  assert.equal(css.includes("color-mix("), false, "旧内核不执行 color-mix，派生值不得再生成它");
  const derived = [
    ...css.matchAll(
      /--lh-[a-z0-9-]+:\s*rgba\(var\(--lh-color-[a-z0-9-]+-rgb\),\s*var\(--lh-alpha-[a-z0-9-]+\)\);/g,
    ),
  ].map((m) => m[0]);
  assert.ok(derived.length >= 4, "应有派生色（surface-fill / frame-stroke / glow-* 等）");
  for (const d of derived) assert.equal(hexLiterals(d).length, 0, `${d} 不得内联色值`);
  const channels = [
    ...css.matchAll(/--lh-color-[a-z0-9-]+-rgb:\s*\d{1,3},\s*\d{1,3},\s*\d{1,3};/g),
  ];
  assert.equal(
    channels.length,
    TOKEN_HEXES.length,
    "每枚颜色令牌都应生成对应的 RGB 通道变量（主题热改才能跟着走）",
  );
});

/**
 * T-2b.1 / DEC-79：槽位覆写的合并与 CSS 变量发射只有一处写法。
 * 播出面（T-2b.2 待接）将来套 `layout.slots` 用的就是这里断言的同一批键与单位形制。
 */
test("槽位覆写与生成路径同源：合并一处、基表可换、覆写只换值不增减行（DEC-79）", () => {
  const defaults = computeHudSlots(TOKENS);
  const vars = slotCssVars(defaults);

  // 键集 = 槽位数 × 坐标数；z 是裸整数，其余四坐标带 px
  assert.equal(Object.keys(vars).length, SLOT_NAMES.length * SLOT_COORDS.length);
  for (const name of SLOT_NAMES) {
    assert.equal(vars[`--${CSS_PREFIX}-slot-${name}-z`], String(defaults[name].z));
    for (const coord of ["x", "y", "w", "h"]) {
      assert.equal(vars[`--${CSS_PREFIX}-slot-${name}-${coord}`], `${defaults[name][coord]}px`);
    }
  }

  // 生成物里的槽位行（含顺序）逐条等于 slotCssVars 的产物 —— 运行期与生成期共用一个来源
  const cssSlotLines = renderTokensCss()
    .split("\n")
    .filter((line) => line.trim().startsWith(`--${CSS_PREFIX}-slot-`))
    .map((line) => line.trim());
  assert.deepEqual(
    cssSlotLines,
    Object.entries(vars).map(([key, value]) => `${key}: ${value};`),
  );
  assert.deepEqual(
    slotCssVars(resolveSlots(undefined)),
    vars,
    "默认基表下的发射结果应与 HUD_SLOTS 一致",
  );

  // 合并语义：只有 number 形制生效；未覆写的坐标保持基表值
  const merged = mergeSlotOverrides(defaults, { title: { x: 10, y: "9" } });
  assert.equal(merged.title.x, 10, "数字覆写没有叠上去");
  assert.equal(merged.title.y, defaults.title.y, "字符串形制的覆写不该生效");
  assert.deepEqual(merged.metrics, defaults.metrics, "未覆写的槽位不该被动到");

  // 覆写只换值：行数不变，且差异行恰好是被覆写的那两条
  const baseLines = renderTokensCss().split("\n");
  const patchLines = renderTokensCss(TOKENS, { title: { x: 10 }, feed: { z: 9 } }).split("\n");
  assert.equal(patchLines.length, baseLines.length, "套覆写不该增减 CSS 行");
  assert.deepEqual(
    patchLines.map((line, i) => (line === baseLines[i] ? null : line.trim())).filter(Boolean),
    [`--${CSS_PREFIX}-slot-title-x: 10px;`, `--${CSS_PREFIX}-slot-feed-z: 9;`],
  );

  // 基表可换：自定义令牌下未覆写的坐标仍取自定义组合值。
  // 夹具刻意只改 radius.lg，让 title.y 在两套基表里不同（34 vs 42），否则误传默认基表也测不出来。
  const customTokens = { ...TOKENS, radius: { ...TOKENS.radius, lg: 16 } };
  const customBase = computeHudSlots(customTokens);
  assert.notEqual(customBase.title.y, HUD_SLOTS.title.y, "夹具没能区分两套基表");
  const viaCss = renderTokensCss(customTokens, { metrics: { x: 7 } });
  assert.ok(
    viaCss.includes(`--${CSS_PREFIX}-slot-title-y: ${customBase.title.y}px;`),
    "未覆写坐标被默认基表顶掉了：生成路径没把令牌基表传给合并函数",
  );
  assert.ok(viaCss.includes(`--${CSS_PREFIX}-slot-metrics-x: 7px;`), "覆写没落到自定义令牌输出里");
  assert.deepEqual(resolveSlots(undefined, customBase).title, customBase.title);

  // 单参调用（配置校验面）行为不变：仍按默认基表合并，本机配置不进生成物
  assert.deepEqual(resolveSlots({ title: { x: 10 } }).title, { ...HUD_SLOTS.title, x: 10 });
});

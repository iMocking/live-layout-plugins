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
  SLOT_NAMES,
  TOKENS,
  alphaTokens,
  canvasTokens,
  colorTokenValues,
  colorTokens,
  cssName,
  fontStepTokens,
  formatPercent,
  isInsideSafe,
  lineWidthTokens,
  radiusTokens,
  renderTokensCss,
  resolveSlots,
  safeArea,
  safeAreaViolations,
  safeRect,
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

test("槽位表可枚举且恰为 frame/metrics/feed/title/status", () => {
  assert.deepEqual([...SLOT_NAMES].sort(), ["feed", "frame", "metrics", "status", "title"]);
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

test("每个槽位包围盒都在内缩 5% 后的矩形内（docs/03 T-0.2 验收方法）", () => {
  assert.deepEqual(safeAreaViolations(HUD_SLOTS), []);
  for (const name of SLOT_NAMES) {
    assert.ok(isInsideSafe(HUD_SLOTS[name]), `${name} 越出安全区`);
  }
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

test("槽位覆写只改被点名的槽位，且仍从令牌组合派生", () => {
  const merged = resolveSlots({ metrics: { x: 200 } });
  assert.equal(merged.metrics.x, 200);
  assert.equal(merged.metrics.w, HUD_SLOTS.metrics.w);
  assert.equal(merged.title.x, HUD_SLOTS.title.x);
  assert.notEqual(merged.metrics, HUD_SLOTS.metrics);
  assert.deepEqual(safeAreaViolations(merged), []);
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

test("派生色只用 var()/color-mix 引用令牌，不引入新色值", () => {
  const css = renderTokensCss();
  const mixes = [...css.matchAll(/color-mix\([^)]*\)/g)].map((m) => m[0]);
  assert.ok(mixes.length >= 4, "应有派生色（surface-fill / frame-stroke / glow-* 等）");
  for (const m of mixes) {
    assert.ok(m.includes(`var(--${CSS_PREFIX}-color-`), `${m} 必须引用令牌变量`);
    assert.equal(hexLiterals(m).length, 0, `${m} 不得内联色值`);
  }
});

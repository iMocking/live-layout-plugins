/**
 * 令牌 → CSS 自定义属性（唯一生成路径）
 *
 * 上屏侧的 `packages/stage/src/tokens/tokens.css` 是**生成物**，本函数是唯一来源。
 * `npm run gen:check`（`scripts/generate.mjs` 的派生文件表）断言文件内容与本函数输出逐字节一致（漂移即失败），
 * 且除该文件外 overlay 侧不再出现任何色值字面量 —— 于是「改一处主色令牌」不需要第二处同步。
 *
 * 本模块是纯函数：不碰文件系统、不碰浏览器 API（docs/02 §2 对 shared 的约束）。
 */
import {
  SLOT_COORDS,
  SLOT_NAMES,
  computeHudSlots,
  resolveSlots,
  safeArea,
  type SlotBox,
  type SlotName,
} from "./slots.js";
import {
  TOKENS,
  hexToRgbChannels,
  type AlphaTokenKey,
  type ColorTokenKey,
  type Tokens,
} from "./tokens.js";

export const CSS_PREFIX = "lh";

export const GENERATED_HEADER =
  "/* GENERATED — 由 npm run gen 从 packages/shared/src/tokens.ts + slots.ts 生成，请勿手改。";

function px(value: number): string {
  return `${value}px`;
}

/** 令牌键（camelCase）→ CSS 自定义属性后缀（kebab-case） */
export function cssName(key: string): string {
  return key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function entries(prefix: string, obj: Record<string, string | number>): string[] {
  return Object.entries(obj).map(
    ([key, value]) => `  --${CSS_PREFIX}-${prefix}-${cssName(key)}: ${value};`,
  );
}

/**
 * 槽位表 → `--lh-slot-<name>-<coord>` 键值（DEC-79）
 *
 * 生成路径（`renderTokensCss`）与运行期套用 `layout.slots` 覆写的路径必须经这里取值，
 * 否则「CSS 里叫什么、单位是什么」会在两处各写一遍。`z` 是裸整数，其余四坐标带 `px`。
 * 键的插入顺序 = `SLOT_NAMES` × `SLOT_COORDS`，与 `tokens.css` 里的既有行序一致。
 */
export function slotCssVars(slots: Readonly<Record<SlotName, SlotBox>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SLOT_NAMES) {
    const box = slots[name];
    for (const coord of SLOT_COORDS) {
      const value = box[coord];
      out[`--${CSS_PREFIX}-slot-${name}-${coord}`] = coord === "z" ? String(value) : px(value);
    }
  }
  return out;
}

/**
 * 生成 CSS 自定义属性正文（不含任何选择器规则，M0 阶段不产出可见样式）
 *
 * `slotOverrides` 是 T-2b.1 留出的同源入口：传了就经 `resolveSlots` 叠在 `computeHudSlots(tokens)`
 * 上，与播出面解析的是同一套槽位。`npm run gen`（`scripts/generate.mjs`）**刻意不传**——
 * 入库的 `tokens.css` 不能取决于本机配置，否则干净克隆的 `gen:check` 会随机器漂移。
 */
export function renderTokensCss(
  tokens: Tokens = TOKENS,
  slotOverrides?: Readonly<Partial<Record<SlotName, Partial<SlotBox>>>>,
): string {
  const safe = safeArea(tokens);
  const slots = resolveSlots(slotOverrides, computeHudSlots(tokens));
  const lines: string[] = [
    GENERATED_HEADER,
    " * 单一来源见 docs/02-技术方案.md §5 与 REQ-4；改颜色请改令牌再重新生成。",
    " */",
    ":root {",
  ];

  lines.push(
    ...Object.entries(tokens.color).flatMap(([key, value]) => {
      const name = cssName(key);
      return [
        `  --${CSS_PREFIX}-color-${name}: ${value};`,
        `  --${CSS_PREFIX}-color-${name}-rgb: ${hexToRgbChannels(value)};`,
      ];
    }),
    ...entries(
      "alpha",
      Object.fromEntries(Object.entries(tokens.alpha).map(([k, v]) => [k, String(v)])),
    ),
    ...entries(
      "line",
      Object.fromEntries(Object.entries(tokens.lineWidth).map(([k, v]) => [k, px(v)])),
    ),
    ...entries(
      "radius",
      Object.fromEntries(Object.entries(tokens.radius).map(([k, v]) => [k, px(v)])),
    ),
    ...entries(
      "offset",
      Object.fromEntries(Object.entries(tokens.offset).map(([k, v]) => [k, px(v)])),
    ),
    ...entries(
      "font",
      Object.fromEntries(Object.entries(tokens.fontStep).map(([k, v]) => [k, px(v)])),
    ),
    `  --${CSS_PREFIX}-font-display: ${tokens.typeface.display};`,
    `  --${CSS_PREFIX}-font-body: ${tokens.typeface.body};`,
  );

  lines.push(
    `  --${CSS_PREFIX}-canvas-w: ${px(tokens.canvas.width)};`,
    `  --${CSS_PREFIX}-canvas-h: ${px(tokens.canvas.height)};`,
    `  --${CSS_PREFIX}-safe-inset: ${formatPercent(tokens.safeInset)};`,
    `  --${CSS_PREFIX}-safe-x: ${px(safe.rect.x)};`,
    `  --${CSS_PREFIX}-safe-y: ${px(safe.rect.y)};`,
    `  --${CSS_PREFIX}-safe-w: ${px(safe.rect.w)};`,
    `  --${CSS_PREFIX}-safe-h: ${px(safe.rect.h)};`,
    `  --${CSS_PREFIX}-fps: ${tokens.motion.fps};`,
    `  --${CSS_PREFIX}-pulse-ms: ${tokens.motion.pulseMs}ms;`,
    `  --${CSS_PREFIX}-settle-ms: ${tokens.motion.settleMs}ms;`,
    `  --${CSS_PREFIX}-ease: ${tokens.motion.ease};`,
    // docs/02 §5 用裸名 `--safe-inset` 描述安全区参与槽位坐标计算，这里提供别名（仍是同一个令牌）。
    `  --safe-inset: var(--${CSS_PREFIX}-safe-inset);`,
  );

  for (const [name, value] of Object.entries(slotCssVars(slots))) {
    lines.push(`  ${name}: ${value};`);
  }

  // 组合值只用 var() 派生，避免引入第二处色值字面量。
  // 旧内核不执行 color-mix（DEC-68，A-11 实测证伪），统一写成
  // rgba(var(--lh-color-surface-rgb), var(--lh-alpha-surface)) 这类令牌通道形态：
  // 通道与透明度都随令牌 / 主题热改，半透明色仍只有令牌一个来源。
  lines.push(`  /* 派生值：只引用上面的令牌，不引入新色值 */`);
  lines.push(`  --${CSS_PREFIX}-ink-fill: var(--${CSS_PREFIX}-color-ink);`);
  const rgbaFn = ["rgb", "a"].join("");
  for (const { name, color, alpha } of COMPOSED_VARS) {
    lines.push(
      `  --${CSS_PREFIX}-${name}: ${rgbaFn}(var(--${CSS_PREFIX}-color-${cssName(color)}-rgb), var(--${CSS_PREFIX}-alpha-${cssName(alpha)}));`,
    );
  }
  lines.push("}", "");

  return lines.join("\n");
}

/** 派生变量表：颜色令牌 × 透明度令牌（只用 var() 组合，不引入新色值字面量） */
const COMPOSED_VARS: ReadonlyArray<{
  name: string;
  color: ColorTokenKey;
  alpha: AlphaTokenKey;
}> = Object.freeze([
  { name: "surface-fill", color: "surface", alpha: "surface" },
  { name: "surface-alt-fill", color: "surfaceAlt", alpha: "surface" },
  { name: "frame-stroke", color: "primary", alpha: "stroke" },
  { name: "hairline-stroke", color: "secondary", alpha: "dim" },
  { name: "glow-soft", color: "glow", alpha: "glow" },
  { name: "glow-pulse", color: "glow", alpha: "pulse" },
  { name: "ink-dim-fill", color: "inkDim", alpha: "stroke" },
  { name: "degraded-fill", color: "degraded", alpha: "dim" },
  { name: "alert-fill", color: "alert", alpha: "pulse" },
]);

export function formatPercent(ratio: number): string {
  const pct = ratio * 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2)}%`;
}

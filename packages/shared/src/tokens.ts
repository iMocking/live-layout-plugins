/**
 * 设计令牌（唯一来源）
 *
 * 依据 docs/02-技术方案.md §5「令牌」与 docs/01-需求说明.md REQ-4 / REQ-6：
 * 颜色、字号、线宽、圆角、纵向偏移、透明度、安全区只在本文件声明一次；
 * `apps/overlay` 使用的 CSS 自定义属性文件由 `renderTokensCss()` 从本表生成，
 * 不允许在 overlay 侧再写第二处硬编码颜色（由 `apps/overlay/test` 的扫描断言）。
 */

/** 主色 / 辅助色 / 发光色 + 文字与底板色（科技/赛博风，REQ-4） */
export const colorTokens = Object.freeze({
  /** 主色：边框主描线、指标数字 */
  primary: "#35E0F2",
  /** 辅助色：分隔线、次级图元 */
  secondary: "#8A5CFF",
  /** 发光色：脉冲峰值与外发光 */
  glow: "#6FF3FF",
  /** 主要文字 */
  ink: "#EAF6FF",
  /** 次要文字与标注 */
  inkDim: "#9FB3D1",
  /** HUD 底板 */
  surface: "#0B1220",
  /** 底板上的分层 */
  surfaceAlt: "#16233B",
  /** 链路降级标记（低对比，REQ-13） */
  degraded: "#FFB020",
  /** 达标事件强调（脉冲峰值叠加） */
  alert: "#FF4D6D",
  /**
   * B-1 探针专用（docs/04 B-1「粗红边框」）：校准边框 + 内侧刻度尺。
   * 刻意不复用 `alert`：`alert` 是 HUD 语义色（会被皮肤/主题覆写带走），且 `--lh-alert-fill`
   * 读起来偏粉红（#FF4D6D），与「红边框」的签核语义不符。探针是测量基准，基准不能跟着皮肤漂。
   * 取色后直接以 `var(--lh-color-probe-border)` 使用（**不套 alpha**）：探针缺口外的像素必须是
   * 全不透明参考点，否则 B-1 判「有没有真 alpha」时把自身半透明算进去。
   */
  probeBorder: "#FF3B30",
});

/** 透明度令牌（同一色值配合 alpha 组合，避免出现新色值字面量） */
export const alphaTokens = Object.freeze({
  /** 画布背景：观众可见层必须透明（docs/04 B-1 探针前置） */
  canvas: 0,
  /** HUD 底板 */
  surface: 0.62,
  /** 描边 */
  stroke: 0.85,
  /** 发光 */
  glow: 0.35,
  /** 次要信息 */
  dim: 0.5,
  /** 遮罩 */
  scrim: 0.28,
  /** 脉冲峰值 */
  pulse: 0.9,
});

/** 线宽令牌 */
export const lineWidthTokens = Object.freeze({
  hairline: 1,
  thin: 2,
  base: 3,
  frame: 4,
});

/** 圆角令牌 */
export const radiusTokens = Object.freeze({
  sm: 6,
  md: 12,
  lg: 20,
  xl: 28,
});

/**
 * 纵向偏移令牌（px）。
 *
 * 这一档存在的理由是一次上报的语义债（2026-12-15）：HUD 指标格的居中列里，标签带从
 * 「中文行」换成「图标盒」后，内容带高了 48 − 24 = 24，flex 居中会把整组（图标 + 数值）
 * 压下 24 / 2 = 12px，于是用下内边距反向补偿。补偿量最初借写了 `var(--lh-radius-md) * 2`
 * —— 数值对得上，但用圆角令牌表达纵向位移，改圆角阶梯会静默改掉 HUD 落点。
 *
 * `bandDelta` = 图标盒（fontStep.xl）− 中文标签自然行盒，即补偿量的**原值**：
 * 消费方直接把它当 padding-bottom 用，居中后整组上移 bandDelta / 2。
 */
export const offsetTokens = Object.freeze({
  /** HUD 指标格：图标盒与中文标签行的带差（48 − 24），用于纵向补偿 */
  bandDelta: 24,
});

/** 字号阶梯令牌（1920×1080 原生画布上的 px，REQ-5） */
export const fontStepTokens = Object.freeze({
  xs: 18,
  sm: 22,
  md: 28,
  lg: 36,
  xl: 48,
  xxl: 64,
});

/** 动效令牌：一次事件 → 一次限时脉冲 → 回基线（REQ-8 / DEC-6） */
export const motionTokens = Object.freeze({
  /** 脉冲从峰值回到基线的总时长 */
  pulseMs: 520,
  /** 事件条目让位位移时长 */
  settleMs: 240,
  ease: "cubic-bezier(0.2, 0.7, 0.2, 1)",
  /** 渲染调度目标帧率（REQ-33 自设目标，非官方规格） */
  fps: 30,
});

/** 画布令牌：v1 只有 16:9 横屏（REQ-5 / REQ-7 / DEC-4） */
export const canvasTokens = Object.freeze({
  width: 1920,
  height: 1080,
  /** 配置里 `layout.canvas` 的合法值，v1 唯一值 */
  label: "1920x1080",
});

/**
 * 内容安全区内缩比例（REQ-6）。
 * 0.05 => 1920×1080 上左右各 96px、上下各 54px。
 * T-0.2 的验收直接断言这个值。
 */
export const SAFE_INSET = 0.05;

/** 令牌聚合出口（生成 CSS 与测试都读这份） */
export const TOKENS = Object.freeze({
  color: colorTokens,
  alpha: alphaTokens,
  lineWidth: lineWidthTokens,
  radius: radiusTokens,
  offset: offsetTokens,
  fontStep: fontStepTokens,
  motion: motionTokens,
  canvas: canvasTokens,
  safeInset: SAFE_INSET,
});

export type ColorTokenKey = keyof typeof colorTokens;
export type AlphaTokenKey = keyof typeof alphaTokens;
export type OffsetTokenKey = keyof typeof offsetTokens;
export type Tokens = typeof TOKENS;

/** 全部颜色令牌值（扫描器用它断言「每个色值只出现一次」） */
export function colorTokenValues(): string[] {
  return Object.values(colorTokens);
}

/** 安全区矩形（px） */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function safeRect(tokens: Pick<Tokens, "canvas" | "safeInset"> = TOKENS): Rect {
  const { width, height } = tokens.canvas;
  const x = Math.round(width * tokens.safeInset);
  const y = Math.round(height * tokens.safeInset);
  return { x, y, w: width - x * 2, h: height - y * 2 };
}

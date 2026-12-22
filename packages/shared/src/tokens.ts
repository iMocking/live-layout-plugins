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

/**
 * 字体族令牌（REQ-4 / 主题编辑）：显示字（标题、徽标）与正文字。
 * 只写字体栈，不写色值；主题编辑器可覆盖这两项（写入本机配置的 overrides.fonts）。
 */
export const typefaceTokens = Object.freeze({
  display: '"Segoe UI Variable Display", "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif',
  body: '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif',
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
  typeface: typefaceTokens,
  motion: motionTokens,
  canvas: canvasTokens,
  safeInset: SAFE_INSET,
});

/**
 * 一套风格预设可覆盖的令牌子集（不含 probeBorder：探针是测量基准，不跟皮肤漂）。
 * 六套预设的色值全部只写在这里（tokens.ts 是颜色豁免面），`theme.ts` 只读不抄。
 */
export interface StylePresetTokens {
  color: Readonly<
    Record<
      | "primary"
      | "secondary"
      | "glow"
      | "ink"
      | "inkDim"
      | "surface"
      | "surfaceAlt"
      | "degraded"
      | "alert",
      string
    >
  >;
  alpha: Readonly<Record<"surface" | "stroke" | "glow" | "dim" | "scrim" | "pulse", number>>;
  radius: Readonly<Record<"sm" | "md" | "lg" | "xl", number>>;
  lineWidth: Readonly<Record<"hairline" | "thin" | "base" | "frame", number>>;
  fonts: Readonly<Record<"display" | "body", string>>;
}

export const STYLE_PRESET_KEYS = ["cute", "tech", "warm", "game", "cyber", "ink"] as const;
export type StylePresetKey = (typeof STYLE_PRESET_KEYS)[number];

/**
 * 六套内置风格预设（cute 可爱 / tech 科技 / warm 温馨 / game 游戏 / cyber 赛博 / ink 水墨）。
 * 全是静态令牌组合，不含任何运行时逻辑；用户主题以「预设 + 逐项覆盖」表示（theme.ts 的 resolveTheme）。
 */
export const STYLE_PRESET_TOKENS: Readonly<Record<StylePresetKey, StylePresetTokens>> =
  Object.freeze({
    cute: Object.freeze({
      color: Object.freeze({
        primary: "#7CC7FF",
        secondary: "#FF9EC4",
        glow: "#BFE9FF",
        ink: "#2B3A67",
        inkDim: "#5B6C9A",
        surface: "#F4FAFF",
        surfaceAlt: "#DCEFFF",
        degraded: "#FFB54D",
        alert: "#FF6B8A",
      }),
      alpha: Object.freeze({
        surface: 0.92,
        stroke: 0.85,
        glow: 0.4,
        dim: 0.65,
        scrim: 0.18,
        pulse: 0.9,
      }),
      radius: Object.freeze({ sm: 10, md: 18, lg: 28, xl: 40 }),
      lineWidth: Object.freeze({ hairline: 1, thin: 2, base: 3, frame: 4 }),
      fonts: Object.freeze({
        display: '"YouYuan", "Yuanti SC", "Microsoft YaHei", "PingFang SC", sans-serif',
        body: '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif',
      }),
    }),
    tech: Object.freeze({
      color: Object.freeze({
        primary: "#3AA0FF",
        secondary: "#38E1C4",
        glow: "#8CD4FF",
        ink: "#F0F7FF",
        inkDim: "#9DB6D6",
        surface: "#081426",
        surfaceAlt: "#12284A",
        degraded: "#FFC24B",
        alert: "#FF5A6E",
      }),
      alpha: Object.freeze({
        surface: 0.72,
        stroke: 0.85,
        glow: 0.35,
        dim: 0.55,
        scrim: 0.28,
        pulse: 0.9,
      }),
      radius: Object.freeze({ sm: 4, md: 8, lg: 12, xl: 18 }),
      lineWidth: Object.freeze({ hairline: 1, thin: 2, base: 3, frame: 4 }),
      fonts: Object.freeze({
        display: '"Bahnschrift", "Segoe UI", "Microsoft YaHei", sans-serif',
        body: '"Segoe UI", "Microsoft YaHei", system-ui, sans-serif',
      }),
    }),
    warm: Object.freeze({
      color: Object.freeze({
        primary: "#FFB56B",
        secondary: "#FF8FA3",
        glow: "#FFE0B2",
        ink: "#4A3426",
        inkDim: "#8A6A55",
        surface: "#FFF7EE",
        surfaceAlt: "#FFE6CF",
        degraded: "#F2A23A",
        alert: "#E8596B",
      }),
      alpha: Object.freeze({
        surface: 0.9,
        stroke: 0.8,
        glow: 0.35,
        dim: 0.65,
        scrim: 0.2,
        pulse: 0.9,
      }),
      radius: Object.freeze({ sm: 10, md: 16, lg: 24, xl: 34 }),
      lineWidth: Object.freeze({ hairline: 1, thin: 2, base: 3, frame: 4 }),
      fonts: Object.freeze({
        display: '"KaiTi", "STKaiti", "Microsoft YaHei", serif',
        body: '"Microsoft YaHei", "PingFang SC", sans-serif',
      }),
    }),
    game: Object.freeze({
      color: Object.freeze({
        primary: "#FFD23F",
        secondary: "#7C4DFF",
        glow: "#FFE985",
        ink: "#FFF9E8",
        inkDim: "#C8BCA8",
        surface: "#1B1230",
        surfaceAlt: "#2C1F52",
        degraded: "#FF9F1C",
        alert: "#FF4D6D",
      }),
      alpha: Object.freeze({
        surface: 0.8,
        stroke: 0.9,
        glow: 0.4,
        dim: 0.6,
        scrim: 0.32,
        pulse: 0.95,
      }),
      radius: Object.freeze({ sm: 4, md: 8, lg: 14, xl: 20 }),
      lineWidth: Object.freeze({ hairline: 1, thin: 2, base: 3, frame: 5 }),
      fonts: Object.freeze({
        display: '"Impact", "Arial Black", "Microsoft YaHei", sans-serif',
        body: '"Microsoft YaHei", "Segoe UI", sans-serif',
      }),
    }),
    /** 赛博风 = 默认设计令牌本身（既有 HUD 的出厂主题） */
    cyber: Object.freeze({
      color: Object.freeze({
        primary: colorTokens.primary,
        secondary: colorTokens.secondary,
        glow: colorTokens.glow,
        ink: colorTokens.ink,
        inkDim: colorTokens.inkDim,
        surface: colorTokens.surface,
        surfaceAlt: colorTokens.surfaceAlt,
        degraded: colorTokens.degraded,
        alert: colorTokens.alert,
      }),
      alpha: Object.freeze({
        surface: alphaTokens.surface,
        stroke: alphaTokens.stroke,
        glow: alphaTokens.glow,
        dim: alphaTokens.dim,
        scrim: alphaTokens.scrim,
        pulse: alphaTokens.pulse,
      }),
      radius: Object.freeze({
        sm: radiusTokens.sm,
        md: radiusTokens.md,
        lg: radiusTokens.lg,
        xl: radiusTokens.xl,
      }),
      lineWidth: Object.freeze({
        hairline: lineWidthTokens.hairline,
        thin: lineWidthTokens.thin,
        base: lineWidthTokens.base,
        frame: lineWidthTokens.frame,
      }),
      fonts: Object.freeze({
        display: typefaceTokens.display,
        body: typefaceTokens.body,
      }),
    }),
    ink: Object.freeze({
      color: Object.freeze({
        primary: "#2F3542",
        secondary: "#7A5C45",
        glow: "#A8A29A",
        ink: "#1E222A",
        inkDim: "#5E6470",
        surface: "#F5F1E8",
        surfaceAlt: "#E5DFD2",
        degraded: "#B0895A",
        alert: "#A63D40",
      }),
      alpha: Object.freeze({
        surface: 0.88,
        stroke: 0.75,
        glow: 0.25,
        dim: 0.62,
        scrim: 0.16,
        pulse: 0.85,
      }),
      radius: Object.freeze({ sm: 2, md: 4, lg: 8, xl: 12 }),
      lineWidth: Object.freeze({ hairline: 1, thin: 2, base: 2, frame: 3 }),
      fonts: Object.freeze({
        display: '"KaiTi", "STKaiti", "FangSong", "Microsoft YaHei", serif',
        body: '"FangSong", "KaiTi", "Microsoft YaHei", serif',
      }),
    }),
  });

export type ColorTokenKey = keyof typeof colorTokens;
export type AlphaTokenKey = keyof typeof alphaTokens;
export type OffsetTokenKey = keyof typeof offsetTokens;
export type Tokens = typeof TOKENS;

/** 全部颜色令牌值（扫描器用它断言「每个色值只出现一次」） */
export function colorTokenValues(): string[] {
  return Object.values(colorTokens);
}

/**
 * `#RRGGBB` → `r, g, b` 通道串（DEC-68）。
 *
 * 旧内核不执行 `color-mix()`，半透明派生色改走
 * `rgba(var(--lh-color-<name>-rgb), alpha)`：通道变量随令牌 / 主题热改，色值仍只有
 * `tokens.ts` 这一处来源。这里只做进制换算，不产生新的颜色语义。
 */
export function hexToRgbChannels(hex: string): string {
  const value = hex.startsWith("#") ? hex.slice(1) : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(value)) {
    throw new Error(`期望 6 位十六进制色值，收到 ${JSON.stringify(hex)}`);
  }
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return `${r}, ${g}, ${b}`;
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

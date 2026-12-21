/**
 * HUD 槽位表（REQ-5 / REQ-6 / DEC-4）
 *
 * 槽位是数据，不是散落的 style（docs/02 §5）。坐标全部由 `tokens.ts` 的令牌组合而成，
 * 因此真机对位时改令牌即可（docs/03 T-5.2 要求「调整槽位只需修改令牌文件」）。
 *
 * 约定：1920×1080 原生画布，绝对定位；内容安全区 = 画布内缩 `SAFE_INSET`（5%）。
 * v1 不做竖屏（REQ-7），因此这里只有横屏一套表。
 */
import { TOKENS, safeRect, type Rect, type Tokens } from "./tokens.js";

export interface SlotBox extends Rect {
  /** 叠放次序；frame 在最底，status 在最上 */
  z: number;
}

export const SLOT_NAMES = ["frame", "title", "metrics", "feed", "status"] as const;
export type SlotName = (typeof SLOT_NAMES)[number];

/** 按给定令牌表计算槽位：改令牌（画布 / 安全区 / 圆角 / 字号）槽位跟着走 */
export function computeHudSlots(tokens: Tokens = TOKENS): Readonly<Record<SlotName, SlotBox>> {
  /** 画布内缩安全区后的可用矩形 */
  const safe = safeRect(tokens);
  /** 槽位内边距：由圆角令牌组合（40px） */
  const gutter = tokens.radius.lg * 2;
  /** 右侧信息栏宽度：由字号阶梯组合（448px） */
  const railWidth = tokens.fontStep.xxl * 7;
  /** 内容区左边界 / 右边界 / 上边界 / 下边界 */
  const contentLeft = safe.x + gutter;
  const contentRight = safe.x + safe.w - gutter;
  const contentTop = safe.y + gutter;
  const contentBottom = safe.y + safe.h - gutter;
  /** 纵向间距：由圆角令牌组合（24px） */
  const rowGap = tokens.radius.md * 2;

  const titleHeight = tokens.fontStep.xl + tokens.radius.sm * 2;
  const metricsHeight = tokens.fontStep.xl * 2 + tokens.radius.md * 2;
  const statusHeight = tokens.fontStep.md + tokens.radius.md * 2;
  const railLeft = contentRight - railWidth;
  const mainWidth = railLeft - gutter - contentLeft;
  const railTop = contentTop + titleHeight + rowGap;
  const statusTop = contentBottom - statusHeight;
  /** 指标条贴内容区底边（DEC-65：与右侧状态栏底边对齐） */
  const metricsTop = contentBottom - metricsHeight;

  return Object.freeze({
    /** 装饰性边框层：正好等于安全区矩形；装饰描线可溢出，但不承载信息（REQ-6） */
    frame: Object.freeze({ x: safe.x, y: safe.y, w: safe.w, h: safe.h, z: 0 }),
    /** 标题条 */
    title: Object.freeze({ x: contentLeft, y: contentTop, w: mainWidth, h: titleHeight, z: 2 }),
    /** 指标条（REQ-9 白名单渲染区）：贴内容区底边，与右侧状态栏底边对齐 */
    metrics: Object.freeze({
      x: contentLeft,
      y: metricsTop,
      w: mainWidth,
      h: metricsHeight,
      z: 3,
    }),
    /** 事件流区（REQ-10 四类事件） */
    feed: Object.freeze({
      x: railLeft,
      y: railTop,
      w: railWidth,
      h: statusTop - rowGap - railTop,
      z: 4,
    }),
    /** 降级状态标记：角落、小尺寸、低对比（REQ-13） */
    status: Object.freeze({
      x: railLeft,
      y: statusTop,
      w: railWidth,
      h: statusHeight,
      z: 5,
    }),
  });
}

/** 默认槽位表：每个槽位的包围盒都落在安全区内（由 `safeAreaViolations()` 断言） */
export const HUD_SLOTS: Readonly<Record<SlotName, SlotBox>> = computeHudSlots(TOKENS);

export interface SafeArea {
  rect: Rect;
  insetX: number;
  insetY: number;
  safeInset: number;
}

export function safeArea(tokens: Tokens = TOKENS): SafeArea {
  const rect = safeRect(tokens);
  return {
    rect,
    insetX: Math.round(tokens.canvas.width * tokens.safeInset),
    insetY: Math.round(tokens.canvas.height * tokens.safeInset),
    safeInset: tokens.safeInset,
  };
}

export function isInsideSafe(box: Rect, rect: Rect = safeRect()): boolean {
  return (
    box.x >= rect.x &&
    box.y >= rect.y &&
    box.x + box.w <= rect.x + rect.w &&
    box.y + box.h <= rect.y + rect.h
  );
}

export function nonNegativeInt(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

/**
 * 返回越界/非法槽位名列表（T-0.2 验收方法的断言入口）。
 * 空数组 = 全部槽位包围盒都在安全区内。
 */
export function safeAreaViolations(
  slots: Readonly<Record<string, Partial<SlotBox>>> = HUD_SLOTS,
  rect: Rect = safeRect(),
): string[] {
  const out: string[] = [];
  for (const [name, box] of Object.entries(slots)) {
    const { x, y, w, h } = box as Partial<SlotBox>;
    if ([x, y, w, h].some((v) => typeof v !== "number" || !Number.isFinite(v))) {
      out.push(`${name}: 坐标不是有限数值`);
      continue;
    }
    if (!nonNegativeInt(x!) || !nonNegativeInt(y!) || !nonNegativeInt(w!) || !nonNegativeInt(h!)) {
      out.push(`${name}: 坐标必须是非负整数`);
      continue;
    }
    if (w! <= 0 || h! <= 0) {
      out.push(`${name}: 宽高必须为正`);
      continue;
    }
    if (!isInsideSafe({ x: x!, y: y!, w: w!, h: h! }, rect)) {
      out.push(`${name}: 包围盒越出安全区`);
    }
  }
  return out;
}

/** 配置里的槽位覆写（REQ-27「槽位覆写」）；未覆写的槽位保持令牌组合值 */
export function resolveSlots(
  overrides?: Readonly<Partial<Record<SlotName, Partial<SlotBox>>>> | Record<string, unknown>,
): Record<SlotName, SlotBox> {
  const result = {} as Record<SlotName, SlotBox>;
  for (const name of SLOT_NAMES) {
    const base = HUD_SLOTS[name];
    const patch = (overrides as Record<string, Partial<SlotBox>> | undefined)?.[name];
    result[name] = patch
      ? {
          x: typeof patch.x === "number" ? patch.x : base.x,
          y: typeof patch.y === "number" ? patch.y : base.y,
          w: typeof patch.w === "number" ? patch.w : base.w,
          h: typeof patch.h === "number" ? patch.h : base.h,
          z: typeof patch.z === "number" ? patch.z : base.z,
        }
      : { ...base };
  }
  return result;
}

export const DEFAULT_SLOT_Z = Object.freeze(
  SLOT_NAMES.reduce(
    (acc, name) => {
      acc[name] = HUD_SLOTS[name].z;
      return acc;
    },
    {} as Record<SlotName, number>,
  ),
);

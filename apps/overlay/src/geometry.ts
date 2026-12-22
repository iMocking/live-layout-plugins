/**
 * T-1.3 · 几何组合层（docs/02 §2 `frame/`、REQ-4 / REQ-5 / DEC-4 / DEC-5）
 *
 * 这里只做一件事：把 `packages/shared` 的令牌表与槽位表**组合**成边框绘制要用的坐标。
 * 数字的唯一事实来源仍然是 `tokens.ts` / `slots.ts`；本文件不引入新的魔法常数，
 * 真机对位时改令牌即可（docs/03 T-5.2「调整槽位只需修改令牌文件」）。
 *
 * 纯函数模块：不碰 DOM、不 import CSS —— `apps/overlay/test` 在 Node 侧直接导入它做断言。
 */
import { HUD_SLOTS, TOKENS, safeRect } from "@soforge/live-layout-shared";
import type { Rect, SlotName } from "@soforge/live-layout-shared";

export const CANVAS = { width: TOKENS.canvas.width, height: TOKENS.canvas.height };

/** 安全区矩形（REQ-6：1920×1080 内缩 5% → 左右各 96、上下各 54） */
export const SAFE: Rect = safeRect();
export const INSET = { x: SAFE.x, y: SAFE.y };
export const RIGHT = SAFE.x + SAFE.w;
export const BOTTOM = SAFE.y + SAFE.h;
export const CENTER = { x: SAFE.x + SAFE.w / 2, y: SAFE.y + SAFE.h / 2 };

/** 外框 45° 切角：圆角阶梯最小档 = 极小切角（DEC-68，几何由令牌组合，REQ-4） */
export const CHAMFER = TOKENS.radius.sm;
/** 内层发丝线相对外框的偏移：圆角中档 */
export const INNER_GAP = TOKENS.radius.md;
/** 内层发丝线切角：极小外切角减去内缩后归零（保持直角内框，不出现负切角） */
export const FRAME_INNER_CHAMFER = Math.max(0, CHAMFER - INNER_GAP);
/** 角括号臂长 = 安全区横向内缩（与 5% 内缩在视觉上对齐） */
export const BRACKET_ARM = INSET.x;
/** 装饰点/刻度尺寸 */
export const DOT = TOKENS.radius.sm;
export const BEAD = TOKENS.radius.sm + TOKENS.lineWidth.frame;
export const TICK = TOKENS.lineWidth.frame * 3;
/** 行/列间距：圆角中档 × 2（24px），标题槽 / 指标槽 / 事件栏同源（DEC-65 / DEC-67） */
export const ROW_GAP = TOKENS.radius.md * 2;

/** 高亮边框四周外边距 = 既有线宽 thin 令牌（DEC-72，2px）；取 HUD_SLOTS.frame 保持与槽位表同源 */
export const FRAME_MARGIN = HUD_SLOTS.frame.x;
/** 高亮边框主体矩形：四周各留 `FRAME_MARGIN`（2px） */
export const FRAME_RECT: Rect = Object.freeze({
  x: FRAME_MARGIN,
  y: FRAME_MARGIN,
  w: CANVAS.width - FRAME_MARGIN * 2,
  h: CANVAS.height - FRAME_MARGIN * 2,
});

/**
 * cyber 主视窗镂空矩形（DEC-67）：标题槽与底部 metrics 槽之间、事件栏左侧，
 * 左右与标题 / 指标槽同宽对齐，上下各留一个 ROW_GAP；主视窗内不画底景与立绘。
 * DEC-71 起 cyber 的 metrics 槽承载消息滚动条，DEC-73 改为主题配置驱动的跑马灯；
 * DEC-74 起滚动条高 74、事件栏收窄到 384，本矩形随之重算为 1412×814（仍由槽位表推导，不写死数字）。
 */
const titleSlot = HUD_SLOTS.title;
const metricsSlot = HUD_SLOTS.metrics;
export const MAIN_RECT: Rect = Object.freeze({
  x: titleSlot.x,
  y: titleSlot.y + titleSlot.h + ROW_GAP,
  w: titleSlot.w,
  h: metricsSlot.y - ROW_GAP - (titleSlot.y + titleSlot.h + ROW_GAP),
});
/** 主视窗切角：圆角阶梯最小档 = 极小切角（DEC-68，与高亮边框同形） */
export const MAIN_CHAMFER = TOKENS.radius.sm;
/** 主视窗内层发丝线切角：与外框同一归零规则 */
export const MAIN_INNER_CHAMFER = Math.max(0, MAIN_CHAMFER - INNER_GAP);
/** 主视窗角括号臂长：字号顶档（与外框角括号同形，按内容窗尺度收短） */
export const MAIN_BRACKET_ARM = TOKENS.fontStep.xl;

/** 路径坐标一律整数或一位小数，避免浮点长尾进入产物（diff 可读性） */
export function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export function slotBox(name: SlotName): Rect & { z: number } {
  return HUD_SLOTS[name];
}

/** 槽位包围盒的稳定字符串形态，渲染进 `data-bbox` 供测试与调试层比对（AC-A-15） */
export function slotBboxAttr(name: SlotName): string {
  const b = HUD_SLOTS[name];
  return `${fmt(b.x)},${fmt(b.y)},${fmt(b.w)},${fmt(b.h)}`;
}

/** 带 45° 切角的八边形路径（外框主体线） */
export function octagonPath(x: number, y: number, w: number, h: number, c: number): string {
  return [
    `M ${fmt(x + c)} ${fmt(y)}`,
    `H ${fmt(x + w - c)}`,
    `L ${fmt(x + w)} ${fmt(y + c)}`,
    `V ${fmt(y + h - c)}`,
    `L ${fmt(x + w - c)} ${fmt(y + h)}`,
    `H ${fmt(x + c)}`,
    `L ${fmt(x)} ${fmt(y + h - c)}`,
    `V ${fmt(y + c)}`,
    "Z",
  ].join(" ");
}

/**
 * 单角括号：两条臂在角上以 45° 对角相接（`dx`/`dy` 是两臂指向画布内部的方向）。
 * 例：左上角 = cornerBracket(ox, oy, 1, 1, ...)。
 */
export function cornerBracketPath(
  ox: number,
  oy: number,
  dx: 1 | -1,
  dy: 1 | -1,
  arm: number,
  cut: number,
): string {
  return [
    `M ${fmt(ox + dx * arm)} ${fmt(oy)}`,
    `L ${fmt(ox + dx * cut)} ${fmt(oy)}`,
    `L ${fmt(ox)} ${fmt(oy + dy * cut)}`,
    `L ${fmt(ox)} ${fmt(oy + dy * arm)}`,
  ].join(" ");
}

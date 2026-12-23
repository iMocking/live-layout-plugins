/**
 * HUD 槽位表（REQ-5 / REQ-6 / DEC-4 / DEC-69 / DEC-71 / DEC-72 / DEC-74 / DEC-79）
 *
 * 槽位是数据，不是散落的 style（docs/02 §5）。坐标全部由 `tokens.ts` 的令牌组合而成，
 * 因此真机对位时改令牌即可（docs/03 T-5.2 要求「调整槽位只需修改令牌文件」）。
 *
 * 约定：1920×1080 原生画布，绝对定位。高亮外框外边距取既有线宽 thin 令牌（DEC-72，
 * 默认 2px）；信息槽位贴外框内侧留白 `gutter = radius.lg × 2`（40px，与主视窗—事件栏
 * 间距同源，DEC-69）——外框到内容的四边间隙一致为 40px；DEC-72 将内容包络随外间距
 * 等比向四周外扩（67 → 42，四边各外扩 25px）：水平方向较 5% 安全区外扩 54px、纵向
 * 外扩 12px（显式视觉裁决）。事件栏与标题条同顶（DEC-70），底边仍距状态栏
 * `rowGap = radius.md × 2`（24px）。DEC-71 起 cyber 的 `metrics` 槽承载底部消息滚动条
 * （`.lh-ticker`；槽键与几何保留，classic 3×2 指标网格沿用）。
 * DEC-74：滚动条高度收到 `fontStep.xl + radius.lg + radius.sm`（74px，对齐参考图红框），
 * 右侧事件栏收窄到 `fontStep.xxl × 6`（384px），主视窗随之等比外扩到 1412×814。
 * DEC-77：右栏底部切出「形象站位」竖幅区（宽 = 栏宽 384、高 = `fontStep.xxl × 8` = 512，即 3:4
 * 竖幅），事件流相应减高到 384；三块卡片之间的间隙仍是同一个 `rowGap`（24px），不引入新间隙形制。
 * v1 不做竖屏（REQ-7），因此这里只有横屏一套表。
 */
import { TOKENS, safeRect, type Rect, type Tokens } from "./tokens.js";

const freeze = Object.freeze;

export interface SlotBox extends Rect {
  /** 叠放次序；frame 在最底，status 在最上 */
  z: number;
}

export const SLOT_NAMES = ["frame", "title", "metrics", "feed", "figure", "status"] as const;
export type SlotName = (typeof SLOT_NAMES)[number];

/** HUD 内容包络：外框外边距取既有线宽 thin 令牌（DEC-72，2px）+ 内侧 gutter（默认 40px；DEC-69），信息槽位与槽位覆写都落在这里 */
export function hudContentRect(tokens: Tokens = TOKENS): Rect {
  const inset = tokens.lineWidth.thin + tokens.radius.lg * 2;
  return freeze({
    x: inset,
    y: inset,
    w: tokens.canvas.width - inset * 2,
    h: tokens.canvas.height - inset * 2,
  });
}

/** 按给定令牌表计算槽位：改令牌（画布 / 安全区 / 圆角 / 字号）槽位跟着走 */
export function computeHudSlots(tokens: Tokens = TOKENS): Readonly<Record<SlotName, SlotBox>> {
  /** 槽位内边距：由圆角令牌组合（40px，与主视窗—事件栏栏距同源；DEC-69） */
  const gutter = tokens.radius.lg * 2;
  /** 右侧信息栏宽度：由字号阶梯组合（384px = xxl × 6；DEC-74 由 448 收窄 64px，主视窗等比外扩） */
  const railWidth = tokens.fontStep.xxl * 6;
  /** 内容包络（外框内侧各留 gutter；DEC-69） */
  const content = hudContentRect(tokens);
  /** 内容区下边界 */
  const contentBottom = content.y + content.h;
  /** 纵向间距：由圆角令牌组合（24px） */
  const rowGap = tokens.radius.md * 2;

  const titleHeight = tokens.fontStep.xl + tokens.radius.sm * 2;
  /** 底部滚动条高（DEC-74）：一行 xl 字号 + radius.lg + radius.sm = 74px（原 120 的两行指标高） */
  const metricsHeight = tokens.fontStep.xl + tokens.radius.lg + tokens.radius.sm;
  const statusHeight = tokens.fontStep.md + tokens.radius.md * 2;
  const railLeft = content.x + content.w - railWidth;
  const mainWidth = content.w - railWidth - gutter;
  const statusTop = contentBottom - statusHeight;
  /** 指标槽贴内容区底边（DEC-65：与右侧状态栏底边对齐；DEC-71 保留槽键与几何，cyber 改消息滚动条；DEC-74 高 74） */
  const metricsTop = contentBottom - metricsHeight;
  /** 形象站位高（DEC-77）：栏宽的 4/3 竖幅 = `fontStep.xxl × 8`（512），仍是字号阶梯的既有整倍形制，不新增令牌 */
  const figureHeight = tokens.fontStep.xxl * 8;
  /** 形象站位顶边：贴状态栏上方留一个 `rowGap`（DEC-77 用户要求卡片间隙与原视觉间隙同值 = 24px） */
  const figureTop = statusTop - rowGap - figureHeight;
  /** 高亮外框内缩（DEC-72：既有线宽 thin 令牌 2px；由内容包络反推） */
  const frameInset = content.x - gutter;

  return freeze({
    /** 装饰性高亮边框层：四周各内缩 frameInset（默认 2px；DEC-72），与 overlay 的 FRAME_RECT 同源 */
    frame: freeze({
      x: frameInset,
      y: frameInset,
      w: content.w + gutter * 2,
      h: content.h + gutter * 2,
      z: 0,
    }),
    /** 标题条 */
    title: freeze({ x: content.x, y: content.y, w: mainWidth, h: titleHeight, z: 2 }),
    /** 指标槽（REQ-9 白名单渲染区；DEC-71 起 cyber 承载消息滚动条、classic 3×2 指标网格沿用）：贴内容区底边，与右侧状态栏底边对齐 */
    metrics: freeze({
      x: content.x,
      y: metricsTop,
      w: mainWidth,
      h: metricsHeight,
      z: 3,
    }),
    /** 事件流区（REQ-10 四类事件；DEC-73 起 cyber 底部滚动条改由主题配置驱动，不再占用此锚点）：与标题条同顶（DEC-70），底边距形象站位栏 `rowGap`（DEC-77 由贴 status 改为让出底部竖幅区） */
    feed: freeze({
      x: railLeft,
      y: content.y,
      w: railWidth,
      h: figureTop - rowGap - content.y,
      z: 4,
    }),
    /** 形象站位（REQ-53 / DEC-77）：右栏底部竖幅，宽 = 栏宽、高 = 栏宽 × 4/3；只由 cyber 的场景层立绘节点消费（无 section），层序与左右立绘同带 */
    figure: freeze({
      x: railLeft,
      y: figureTop,
      w: railWidth,
      h: figureHeight,
      z: 1,
    }),
    /** 降级状态标记：角落、小尺寸、低对比（REQ-13） */
    status: freeze({
      x: railLeft,
      y: statusTop,
      w: railWidth,
      h: statusHeight,
      z: 5,
    }),
  });
}

/** 默认槽位表：信息槽落在高亮外框内侧 40px 的内容包络（DEC-69；DEC-72 起外框 2px、内容 42 / 42 / 1836 / 996，水平较 5% 安全区外扩 54px、上下外扩 12px，由 hudContentRect 断言；DEC-74 起 title/metrics 宽 1412、metrics 高 74 贴底 y=964，feed/status 宽 384 贴右 x=1494；DEC-77 起 figure 384×512 贴右贴底上方 y=450、feed 高 384） */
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
 * 返回越出给定矩形（默认 5% 安全区）的槽位名列表（T-0.2 验收方法的断言入口）。
 * 空数组 = 全部槽位包围盒都在该矩形内。HUD 默认信息槽按 DEC-69 / DEC-72 落在 `hudContentRect()`，
 * 较 5% 安全区四边外扩（水平 54px、纵向 12px），直接按默认安全区调用会把几乎全部槽位报成越界（是预期现态，条数随槽位数走，别当不变量）。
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

/** 槽位可覆写的属性集（合并、CSS 变量发射、配置校验的未知键判定共用这一枚表；DEC-79） */
export const SLOT_COORDS = ["x", "y", "w", "h", "z"] as const;
export type SlotCoord = (typeof SLOT_COORDS)[number];

/** 逐坐标叠覆写：只有 `number` 形制的覆写生效，其余保持基表值 */
function mergeBox(base: SlotBox, patch: Partial<SlotBox> | undefined): SlotBox {
  if (!patch) return { ...base };
  const out = { ...base };
  for (const coord of SLOT_COORDS) {
    const value = patch[coord];
    if (typeof value === "number") out[coord] = value;
  }
  return out;
}

/**
 * 槽位覆写的**唯一合并函数**（DEC-79）：把 `overrides` 里逐坐标的覆写值叠到任意基表上，
 * 未覆写的坐标保持基表值。`resolveSlots`（配置校验 / 播出面）与 `renderTokensCss`（CSS 生成路径）
 * 都只能经这里合并，不再有第二套「覆写怎么叠上去」的写法 —— T-2b.1 的同源要求就是这一枚函数。
 */
export function mergeSlotOverrides(
  base: Readonly<Record<SlotName, SlotBox>>,
  overrides?: Readonly<Partial<Record<SlotName, Partial<SlotBox>>>> | Record<string, unknown>,
): Record<SlotName, SlotBox> {
  const result = {} as Record<SlotName, SlotBox>;
  for (const name of SLOT_NAMES) {
    result[name] = mergeBox(
      base[name],
      (overrides as Record<string, Partial<SlotBox>> | undefined)?.[name],
    );
  }
  return result;
}

/**
 * 配置里的槽位覆写（REQ-27「槽位覆写」）；未覆写的槽位保持令牌组合值。
 * `base` 默认 `HUD_SLOTS`（默认令牌组合值）。**自定义令牌时须传 `computeHudSlots(tokens)`**，
 * 否则合并出的包围盒与页面实际渲染的槽位不同源（DEC-79；校验面目前仍走默认基表，见 docs/02）。
 */
export function resolveSlots(
  overrides?: Readonly<Partial<Record<SlotName, Partial<SlotBox>>>> | Record<string, unknown>,
  base: Readonly<Record<SlotName, SlotBox>> = HUD_SLOTS,
): Record<SlotName, SlotBox> {
  return mergeSlotOverrides(base, overrides);
}

export const DEFAULT_SLOT_Z = freeze(
  SLOT_NAMES.reduce(
    (acc, name) => {
      acc[name] = HUD_SLOTS[name].z;
      return acc;
    },
    {} as Record<SlotName, number>,
  ),
);

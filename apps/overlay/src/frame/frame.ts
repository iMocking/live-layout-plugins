/**
 * T-1.3 · 内联 SVG 边框部件（docs/02 §2 `frame/`、§5「视觉实现」、DEC-5、REQ-4）
 *
 * 约束与对应关系：
 * - 零位图：全部部件都是 path/line/rect/gradient（AC-A-05「无 png/jpg/webp 边框资源」）。
 * - 零色值字面量：颜色只经 frame.css 的 `var(--lh-*)` 取令牌（REQ-4 / color-single-source）。
 * - 零常驻动画：没有 SVG animate 标签、没有 keyframes、没有 RAF（REQ-8 / DEC-6）。
 * - 装饰越界不带信息：本层**没有任何文本节点**，越出安全区的只有描线（REQ-6）。
 *
 * 导出的都是「返回标记字符串」的纯函数，`main.ts` 挂载它们；测试在 Node 侧直接调用。
 */
import { HUD_SLOTS } from "@soforge/live-layout-shared";
import {
  BEAD,
  BOTTOM,
  BRACKET_ARM,
  CANVAS,
  CENTER,
  CHAMFER,
  DOT,
  INSET,
  INNER_GAP,
  RIGHT,
  SAFE,
  TICK,
  cornerBracketPath,
  fmt,
  octagonPath,
} from "../geometry.ts";

/** 渐变/滤镜定义：stop-color 只引用令牌；objectBoundingBox 用细 rect 承担，避开零面积包围盒 */
export function frameDefs(): string {
  return [
    "  <defs>",
    '    <linearGradient id="lh-fade-x" x1="0" y1="0" x2="1" y2="0">',
    '      <stop offset="0" style="stop-color: var(--lh-color-secondary); stop-opacity: 0" />',
    '      <stop offset="1" style="stop-color: var(--lh-color-secondary); stop-opacity: var(--lh-alpha-dim)" />',
    "    </linearGradient>",
    '    <linearGradient id="lh-fade-x-rev" x1="1" y1="0" x2="0" y2="0">',
    '      <stop offset="0" style="stop-color: var(--lh-color-secondary); stop-opacity: 0" />',
    '      <stop offset="1" style="stop-color: var(--lh-color-secondary); stop-opacity: var(--lh-alpha-dim)" />',
    "    </linearGradient>",
    '    <linearGradient id="lh-fade-y" x1="0" y1="0" x2="0" y2="1">',
    '      <stop offset="0" style="stop-color: var(--lh-color-primary); stop-opacity: 0" />',
    '      <stop offset="0.5" style="stop-color: var(--lh-color-primary); stop-opacity: var(--lh-alpha-scrim)" />',
    '      <stop offset="1" style="stop-color: var(--lh-color-primary); stop-opacity: 0" />',
    "    </linearGradient>",
    "  </defs>",
  ].join("\n");
}

/**
 * 画布外围装饰：1px 贴边发丝框 + 安全区四角外侧的裁切标记。
 * 只在画布边界上，供 B-1d 对位肉眼比对；不承载任何信息（REQ-6）。
 */
export function canvasEdge(): string {
  const len = TICK * 2;
  const gap = INNER_GAP;
  const corners = [
    [SAFE.x - gap, SAFE.y - gap, 1, 1],
    [RIGHT + gap, SAFE.y - gap, -1, 1],
    [SAFE.x - gap, BOTTOM + gap, 1, -1],
    [RIGHT + gap, BOTTOM + gap, -1, -1],
  ] as const;
  const marks = corners.map(([ox, oy, dx, dy]) => {
    return [
      `    <line class="lh-frame-hair" x1="${fmt(ox)}" y1="${fmt(oy)}" x2="${fmt(ox + dx * len)}" y2="${fmt(oy)}" />`,
      `    <line class="lh-frame-hair" x1="${fmt(ox)}" y1="${fmt(oy)}" x2="${fmt(ox)}" y2="${fmt(oy + dy * len)}" />`,
    ].join("\n");
  });
  return [
    '  <g data-part="canvas-edge">',
    `    <rect class="lh-frame-edge" x="0" y="0" width="${CANVAS.width}" height="${CANVAS.height}" />`,
    marks.join("\n"),
    "  </g>",
  ].join("\n");
}

/** 安全区主框：八边形（切角）+ 内层虚线发丝副框，双层线宽来自线宽阶梯 */
export function safeFrame(): string {
  const inner = INNER_GAP;
  return [
    '  <g data-part="safe-frame">',
    `    <path class="lh-frame-line" d="${octagonPath(SAFE.x, SAFE.y, SAFE.w, SAFE.h, CHAMFER)}" />`,
    `    <path class="lh-frame-hair" d="${octagonPath(SAFE.x + inner, SAFE.y + inner, SAFE.w - inner * 2, SAFE.h - inner * 2, CHAMFER - inner)}" />`,
    "  </g>",
  ].join("\n");
}

/**
 * 四角括号 + 发光点：边框的主重量（`--lh-line-frame`），唯一挂 glow 的组（克制发光，REQ-4 设计说明）。
 * 括号对角与八边形切角共线，角点在视觉上「断开再接上」，形成 HUD 取景框。
 */
export function cornerBrackets(): string {
  const corners = [
    [SAFE.x, SAFE.y, 1, 1],
    [RIGHT, SAFE.y, -1, 1],
    [SAFE.x, BOTTOM, 1, -1],
    [RIGHT, BOTTOM, -1, -1],
  ] as const;
  const arms = corners.map(([ox, oy, dx, dy]) =>
    cornerBracketPath(ox, oy, dx, dy, BRACKET_ARM, CHAMFER),
  );
  const half = fmt(DOT / 2);
  // 发光点压在每个切角的对角中点上，与括号臂共线
  const dots = corners.map(([ox, oy, dx, dy]) => {
    const tx = fmt(ox + dx * (CHAMFER / 2));
    const ty = fmt(oy + dy * (CHAMFER / 2));
    return `    <rect class="lh-frame-dot" x="-${half}" y="-${half}" width="${fmt(DOT)}" height="${fmt(DOT)}" transform="translate(${tx} ${ty}) rotate(45)" />`;
  });
  return [
    '  <g class="lh-frame-glow" data-part="corner-brackets">',
    ...arms.map((d) => `    <path class="lh-frame-bracket" d="${d}" />`),
    ...dots,
    "  </g>",
  ].join("\n");
}

/**
 * 中线与导轨：上下边中心「珠 + 渐隐线段」，左右画布边与右侧信息栏各一条纵向渐隐导轨。
 * 全部是装饰（无文本），坐标全部由安全区/槽位表组合而来。
 */
export function accents(): string {
  const cx = fmt(CENTER.x);
  const fadeLen = TICK * 6;
  const fadeGap = TICK;
  const top = fmt(SAFE.y);
  const bottom = fmt(BOTTOM);
  const railW = fmt(TICK / 6);
  const railNum = TICK / 6;
  const railLen = fmt(INSET.y * 6);
  const feed = HUD_SLOTS.feed;
  const status = HUD_SLOTS.status;
  const railX = fmt(feed.x - TICK * 2);
  const railY = fmt(feed.y);
  const railH = fmt(status.y + status.h - feed.y);
  return [
    '  <g data-part="accents">',
    // 上边中心：珠 + 左右渐隐
    `    <rect class="lh-frame-bead" x="${fmt(CENTER.x - BEAD / 2)}" y="${fmt(SAFE.y - BEAD / 2)}" width="${fmt(BEAD)}" height="${fmt(BEAD)}" transform="rotate(45 ${cx} ${top})" />`,
    `    <rect class="lh-frame-fade" x="${fmt(CENTER.x - fadeGap - fadeLen)}" y="${fmt(SAFE.y - 1)}" width="${fmt(fadeLen)}" height="2" fill="url(#lh-fade-x-rev)" />`,
    `    <rect class="lh-frame-fade" x="${fmt(CENTER.x + fadeGap)}" y="${fmt(SAFE.y - 1)}" width="${fmt(fadeLen)}" height="2" fill="url(#lh-fade-x)" />`,
    // 下边中心镜像
    `    <rect class="lh-frame-bead" x="${fmt(CENTER.x - BEAD / 2)}" y="${fmt(BOTTOM - BEAD / 2)}" width="${fmt(BEAD)}" height="${fmt(BEAD)}" transform="rotate(45 ${cx} ${bottom})" />`,
    `    <rect class="lh-frame-fade" x="${fmt(CENTER.x - fadeGap - fadeLen)}" y="${fmt(BOTTOM - 1)}" width="${fmt(fadeLen)}" height="2" fill="url(#lh-fade-x-rev)" />`,
    `    <rect class="lh-frame-fade" x="${fmt(CENTER.x + fadeGap)}" y="${fmt(BOTTOM - 1)}" width="${fmt(fadeLen)}" height="2" fill="url(#lh-fade-x)" />`,
    // 左右画布边导轨（安全区之外的纯装饰）
    `    <rect class="lh-frame-fade" x="${fmt(INSET.x / 2)}" y="${fmt(CENTER.y - INSET.y * 3)}" width="${railW}" height="${railLen}" fill="url(#lh-fade-y)" />`,
    `    <rect class="lh-frame-fade" x="${fmt(CANVAS.width - INSET.x / 2)}" y="${fmt(CENTER.y - INSET.y * 3)}" width="${railW}" height="${railLen}" fill="url(#lh-fade-y)" />`,
    `    <rect class="lh-frame-fade" x="${fmt(CANVAS.width - INSET.x / 2 - railNum)}" y="${railY}" width="${railW}" height="${railH}" fill="url(#lh-fade-y)" />`,
    `    <rect class="lh-frame-fade" x="${railX}" y="${railY}" width="${railW}" height="${railH}" fill="url(#lh-fade-y)" />`,
    "  </g>",
  ].join("\n");
}

/** 边框层整棵 SVG（绝对定位铺满 1920×1080，`viewBox` 即画布本身） */
export function frameSvg(): string {
  return [
    `  <svg class="lh-frame" data-layer="frame" viewBox="0 0 ${CANVAS.width} ${CANVAS.height}"`,
    `    width="${CANVAS.width}" height="${CANVAS.height}" aria-hidden="true" focusable="false">`,
    frameDefs(),
    canvasEdge(),
    safeFrame(),
    cornerBrackets(),
    accents(),
    "  </svg>",
  ].join("\n");
}

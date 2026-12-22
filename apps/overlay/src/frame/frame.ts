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
import { HUD_SLOTS, TOKENS } from "@soforge/live-layout-shared";
import {
  BEAD,
  BRACKET_ARM,
  CANVAS,
  CENTER,
  CHAMFER,
  FRAME_INNER_CHAMFER,
  FRAME_MARGIN,
  FRAME_RECT,
  INNER_GAP,
  MAIN_BRACKET_ARM,
  MAIN_CHAMFER,
  MAIN_INNER_CHAMFER,
  MAIN_RECT,
  ROW_GAP,
  TICK,
  cornerBracketPath,
  fmt,
  octagonPath,
} from "../geometry.ts";

/** 主视窗镂空路径（DEC-67）：整画布矩形挖掉主视窗八边形，供底景/立绘场景层 clip-path */
export function mainCutoutPath(): string {
  const r = MAIN_RECT;
  return [
    `M 0 0 H ${fmt(CANVAS.width)} V ${fmt(CANVAS.height)} H 0 Z`,
    octagonPath(r.x, r.y, r.w, r.h, MAIN_CHAMFER),
  ].join(" ");
}

/** 渐变/滤镜定义：stop-color 只引用令牌；objectBoundingBox 用细 rect 承担，避开零面积包围盒 */
export function frameDefs(): string {
  return [
    "  <defs>",
    '    <linearGradient id="lh-frame-grad" x1="0" y1="0" x2="1" y2="1">',
    '      <stop offset="0" style="stop-color: var(--lh-color-primary)" />',
    '      <stop offset="0.55" style="stop-color: var(--lh-color-secondary)" />',
    '      <stop offset="1" style="stop-color: var(--lh-color-primary)" />',
    "    </linearGradient>",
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
    '    <clipPath id="lh-main-cutout" clipPathUnits="userSpaceOnUse">',
    `      <path clip-rule="evenodd" d="${mainCutoutPath()}" />`,
    "    </clipPath>",
    "  </defs>",
  ].join("\n");
}

/**
 * 画布外围装饰：1px 贴边发丝框 + 高亮边框四角外侧的裁切标记。
 * 只在画布边界上，供 B-1d 对位肉眼比对；不承载任何信息（REQ-6）。
 * DEC-72 外间距 2px 小于内层偏移 12px，刻度钳到画布边缘（off = 0），不画负坐标。
 */
export function canvasEdge(): string {
  const off = Math.max(0, FRAME_MARGIN - INNER_GAP);
  const len = TICK * 2;
  const corners = [
    [off, off, 1, 1],
    [CANVAS.width - off, off, -1, 1],
    [off, CANVAS.height - off, 1, -1],
    [CANVAS.width - off, CANVAS.height - off, -1, -1],
  ] as const;
  const marks = corners.map(([ox, oy, dx, dy]) => {
    return [
      `      <line x1="${fmt(ox)}" y1="${fmt(oy)}" x2="${fmt(ox + dx * len)}" y2="${fmt(oy)}" />`,
      `      <line x1="${fmt(ox)}" y1="${fmt(oy)}" x2="${fmt(ox)}" y2="${fmt(oy + dy * len)}" />`,
    ].join("\n");
  });
  return [
    '  <g data-part="canvas-edge">',
    `    <rect class="lh-frame-edge" x="0" y="0" width="${CANVAS.width}" height="${CANVAS.height}" />`,
    '    <g class="lh-frame-ticks">',
    marks.join("\n"),
    "    </g>",
    "  </g>",
  ].join("\n");
}

/** 高亮边框主框：极小切角八边形（`CHAMFER = radius.sm`，DEC-68）+ 内层虚线发丝副框，双层线宽来自线宽阶梯 */
export function safeFrame(): string {
  const inner = INNER_GAP;
  const r = FRAME_RECT;
  return [
    '  <g data-part="safe-frame">',
    `    <path class="lh-frame-line" d="${octagonPath(r.x, r.y, r.w, r.h, CHAMFER)}" />`,
    `    <path class="lh-frame-hair" d="${octagonPath(r.x + inner, r.y + inner, r.w - inner * 2, r.h - inner * 2, FRAME_INNER_CHAMFER)}" />`,
    "  </g>",
  ].join("\n");
}

/**
 * 四角括号 + 发光点：边框的主重量（`--lh-line-frame` + 2px），唯一挂 glow 的组
 * （克制发光，REQ-4 设计说明）。括号对角与八边形切角共线，形成 HUD 取景框。
 */
export function cornerBrackets(): string {
  const r = FRAME_RECT;
  const corners = [
    [r.x, r.y, 1, 1],
    [r.x + r.w, r.y, -1, 1],
    [r.x, r.y + r.h, 1, -1],
    [r.x + r.w, r.y + r.h, -1, -1],
  ] as const;
  const arms = corners.map(([ox, oy, dx, dy]) =>
    cornerBracketPath(ox, oy, dx, dy, BRACKET_ARM, CHAMFER),
  );
  const half = fmt(BEAD / 2);
  // 发光点压在每个切角的对角中点上，与括号臂共线
  const dots = corners.map(([ox, oy, dx, dy]) => {
    const tx = fmt(ox + dx * (CHAMFER / 2));
    const ty = fmt(oy + dy * (CHAMFER / 2));
    return `    <rect class="lh-frame-dot" x="-${half}" y="-${half}" width="${fmt(BEAD)}" height="${fmt(BEAD)}" transform="translate(${tx} ${ty}) rotate(45)" />`;
  });
  return [
    '  <g class="lh-frame-glow" data-part="corner-brackets">',
    ...arms.map((d) => `    <path class="lh-frame-bracket" d="${d}" />`),
    ...dots,
    "  </g>",
  ].join("\n");
}

/**
 * 中线与导轨：上下边中心「菱珠 + 渐隐线段」，主列/信息栏左右的纵向渐隐导轨。
 * 全部是装饰（无文本），坐标全部由 `FRAME_RECT` 与槽位表组合而来。
 */
export function accents(): string {
  const r = FRAME_RECT;
  const cx = fmt(CENTER.x);
  const fadeLen = TICK * 6;
  const fadeGap = TICK;
  const top = fmt(r.y);
  const bottom = fmt(r.y + r.h);
  const half = fmt(BEAD / 2);
  const railW = fmt(TICK / 6);
  const rowGap = ROW_GAP;
  const title = HUD_SLOTS.title;
  const feed = HUD_SLOTS.feed;
  const status = HUD_SLOTS.status;
  const bottomEdge = status.y + status.h;
  const railLen = fmt(bottomEdge - title.y);
  const railFeedLen = fmt(bottomEdge - feed.y);
  const rails = [
    [title.x - rowGap, title.y],
    [feed.x - rowGap, title.y],
    [feed.x + feed.w + rowGap, feed.y],
  ] as const;
  const bead = (y: number) =>
    `    <rect class="lh-frame-bead" x="-${half}" y="-${half}" width="${fmt(BEAD)}" height="${fmt(BEAD)}" transform="translate(${cx} ${fmt(y)}) rotate(45)" />`;
  const fade = (x: number, y: number, id: string) =>
    `    <rect class="lh-frame-fade" x="${fmt(x)}" y="${fmt(y)}" width="${fmt(fadeLen)}" height="2" fill="url(#${id})" />`;
  return [
    '  <g data-part="accents">',
    bead(r.y),
    fade(CENTER.x - fadeGap - fadeLen, r.y - 1, "lh-fade-x-rev"),
    fade(CENTER.x + fadeGap, r.y - 1, "lh-fade-x"),
    bead(r.y + r.h),
    fade(CENTER.x - fadeGap - fadeLen, r.y + r.h - 1, "lh-fade-x-rev"),
    fade(CENTER.x + fadeGap, r.y + r.h - 1, "lh-fade-x"),
    ...rails.map(([x, y], i) => {
      const h = i === 2 ? railFeedLen : railLen;
      return `    <rect class="lh-frame-rail" x="${fmt(x)}" y="${fmt(y)}" width="${railW}" height="${h}" fill="url(#lh-fade-y)" />`;
    }),
    "  </g>",
  ].join("\n");
}

/**
 * 主视窗边框（DEC-67 / DEC-68）：与高亮边框同族的「垫底描边 + 渐变主框 + 虚线副框 + 角括号/菱点」，
 * 围住被 clip-path 挖空的主视窗；切角取极小档（radius.sm），内层发丝线保持直角；不填色、不承载文本。
 */
export function mainViewport(): string {
  const r = MAIN_RECT;
  const outer = octagonPath(r.x, r.y, r.w, r.h, MAIN_CHAMFER);
  const inner = octagonPath(
    r.x + INNER_GAP,
    r.y + INNER_GAP,
    r.w - INNER_GAP * 2,
    r.h - INNER_GAP * 2,
    MAIN_INNER_CHAMFER,
  );
  const corners = [
    [r.x, r.y, 1, 1],
    [r.x + r.w, r.y, -1, 1],
    [r.x, r.y + r.h, 1, -1],
    [r.x + r.w, r.y + r.h, -1, -1],
  ] as const;
  const arms = corners.map(([ox, oy, dx, dy]) =>
    cornerBracketPath(ox, oy, dx, dy, MAIN_BRACKET_ARM, MAIN_CHAMFER),
  );
  const half = fmt(BEAD / 2);
  const dots = corners.map(([ox, oy, dx, dy]) => {
    const tx = fmt(ox + dx * (MAIN_CHAMFER / 2));
    const ty = fmt(oy + dy * (MAIN_CHAMFER / 2));
    return `      <rect class="lh-main-dot" x="-${half}" y="-${half}" width="${fmt(BEAD)}" height="${fmt(BEAD)}" transform="translate(${tx} ${ty}) rotate(45)" />`;
  });
  return [
    '  <g data-part="main-viewport">',
    `    <path class="lh-main-under" d="${outer}" />`,
    `    <path class="lh-main-line" d="${outer}" />`,
    `    <path class="lh-main-hair" d="${inner}" />`,
    '    <g class="lh-main-glow">',
    ...arms.map((d) => `      <path class="lh-main-bracket" d="${d}" />`),
    ...dots,
    "    </g>",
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
    mainViewport(),
    "  </svg>",
  ].join("\n");
}

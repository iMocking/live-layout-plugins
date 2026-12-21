/**
 * T-1.3 · HUD 指标格的语义图标（2026-12-15 用户逐条签核的形制；路径取自签核原型页的 24 网格）
 *
 * 三条纪律（docs/02 §5「槽位」、REQ-4 / DEC-5、docs/04 AC-A-15）：
 * - 只用内联 SVG：不引图标库、不引位图 / base64 / `data:`，本文件除了路径字符串没有任何资源引用；
 * - 网格 24 → 渲染 var(--lh-font-xl) = 48，缩放比 2 ⇒ 1 网格单位 = 2px，于是
 *   主描线 2u = 4px = --lh-line-frame、细部 1u = 2px = --lh-line-thin。
 *   **宽度写在 hud.css、色值一律 currentColor**，这里不出现任何颜色或像素字面量；
 * - `pinText` 特赦保留中文标签、不放图标（混合形态：六格图标 + 一格文本），
 *   所以这张表恰好六项 —— frame-static.test.mjs 按「表键集 = 默认白名单去掉 pinText」锁住它。
 */
import type { MetricKey } from "@soforge/live-layout-shared";

/** 一枚图标 = 主描线（2u）+ 可选细部（1u）；两组都只由 currentColor 取色 */
export interface MetricIcon {
  line: readonly string[];
  thin?: readonly string[];
}

/** 图标网格边长：viewBox 与渲染尺寸之比 = 48 / 24 = 2 ⇒ 1 单位 = 2px */
const ICON_GRID = 24;

/**
 * 语义形制（逐格签核结论）：
 * - `liveDuration` 用秒表（冠钮 + 侧键），刻意区别于挂钟；
 * - `giftQualifiedCount` 用纯礼盒，「达标」语义不画进图形；
 * - `superChatCount` 用气泡 + 两条细线，归到「被强调的留言」一族；
 * - 其余沿用签核原型页已定形的路径。
 */
export const METRIC_ICONS: Partial<Record<MetricKey, MetricIcon>> = {
  likeTotal: {
    line: [
      "M7.4 20.8 V10.6 L10.5 4.3 C10.8 3.7 11.4 3.3 12.1 3.3 C13.1 3.3 13.9 4.1 13.9 5.1 V8.7 H18.7 C19.9 8.7 20.8 9.8 20.6 11.0 L19.7 17.7 C19.5 19.5 18.4 20.8 16.9 20.8 Z",
      "M7.4 10.6 H5.0 C4.2 10.6 3.5 11.3 3.5 12.1 V19.3 C3.5 20.1 4.2 20.8 5.0 20.8 H7.4",
    ],
  },
  guardCount: {
    line: [
      "M12 2.6 C13.05 2.6 13.9 3.45 13.9 4.5 C13.9 5.55 13.05 6.4 12 6.4 C10.95 6.4 10.1 5.55 10.1 4.5 C10.1 3.45 10.95 2.6 12 2.6 Z",
      "M12 6.4 V21",
      "M8.1 9.5 H15.9",
      "M3.6 12.4 C3.6 17.2 7.3 20.7 12 20.7 C16.7 20.7 20.4 17.2 20.4 12.4",
    ],
  },
  giftQualifiedCount: {
    line: [
      "M3.4 6.4 H20.6 V9.9 H3.4 Z",
      "M5.2 9.9 V19.1 H18.8 V9.9",
      "M12 6.4 V19.1",
      "M11.9 6.4 C10.6 4.1 6.9 4.5 7.6 6.2 C8.0 7.2 10.2 6.9 11.9 6.4 Z",
      "M12.1 6.4 C13.4 4.1 17.1 4.5 16.4 6.2 C16.0 7.2 13.8 6.9 12.1 6.4 Z",
    ],
  },
  superChatCount: {
    line: [
      "M4.7 3.9 H19.3 C20.2 3.9 21.0 4.7 21.0 5.6 V14.1 C21.0 15.0 20.2 15.8 19.3 15.8 H10.6 L6.9 19.3 V15.8 H4.7 C3.8 15.8 3.0 15.0 3.0 14.1 V5.6 C3.0 4.7 3.8 3.9 4.7 3.9 Z",
    ],
    thin: ["M6.6 7.9 H17.4", "M6.6 11.6 H13.2"],
  },
  liveDuration: {
    line: [
      "M4.7 13.9 C4.7 9.9 8.0 6.6 12 6.6 C16.0 6.6 19.3 9.9 19.3 13.9 C19.3 17.9 16.0 21.2 12 21.2 C8.0 21.2 4.7 17.9 4.7 13.9 Z",
      "M12 6.6 V3.6",
      "M10.2 3.6 H13.8",
      "M12 13.9 L15.2 11.0",
      "M17.4 6.4 L19.0 4.8",
    ],
  },
  followCount: {
    line: [
      "M9.2 4.1 C10.97 4.1 12.4 5.53 12.4 7.3 C12.4 9.07 10.97 10.5 9.2 10.5 C7.43 10.5 6.0 9.07 6.0 7.3 C6.0 5.53 7.43 4.1 9.2 4.1 Z",
      "M3.5 20.5 C3.5 16.7 6.1 14.0 9.2 14.0 C10.6 14.0 11.9 14.4 12.9 15.1",
      "M17.8 12.7 V20.5",
      "M13.9 16.6 H21.6",
    ],
  },
};

/** 内联 SVG 片段；表里没有该键（`pinText`）时返回空串，由渲染层退回中文标签 */
export function renderMetricIcon(key: MetricKey): string {
  const icon = METRIC_ICONS[key];
  if (!icon) return "";
  const paths = icon.line.map((d) => `<path class="lh-ic-line" d="${d}" />`);
  for (const d of icon.thin ?? []) paths.push(`<path class="lh-ic-thin" d="${d}" />`);
  return (
    `<svg class="lh-cell-icon" viewBox="0 0 ${ICON_GRID} ${ICON_GRID}" ` +
    `width="${ICON_GRID}" height="${ICON_GRID}" aria-hidden="true" focusable="false">` +
    `${paths.join("")}</svg>`
  );
}

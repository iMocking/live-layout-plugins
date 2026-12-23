/**
 * T-1.3 · 调试态安全区线框（docs/02 §5「安全区」、REQ-6；docs/04 AC-A-07）
 *
 * - 默认关闭：只有 URL 参数（`?safe=1` / `?debug=1`）或宿主注入的
 *   `window.__LH_FLAGS__.safeArea` 为真才产生 DOM 节点。
 * - 「不进入产物的可见逻辑」：关闭态下 `safeAreaLayer()` 根本不被 main.ts 调用，
 *   页面里没有任何 `data-layer="debug-safe"` 节点（测试断言这一点）。
 * - 线框几何与槽位表同源：矩形 = `safeRect()`，标注 = `SAFE_INSET` 换算。
 */
import { HUD_SLOTS, TOKENS, formatPercent } from "@soforge/live-layout-shared";
import { BOTTOM, CANVAS, CENTER, INSET, RIGHT, SAFE, fmt } from "../geometry.ts";

export interface OverlayFlags {
  safeArea: boolean;
}

declare global {
  interface Window {
    /** 宿主（如构建注入或本机脚本）可在这里放开关；浏览器页面本身不请求任何配置 */
    __LH_FLAGS__?: Partial<OverlayFlags>;
  }
}

const FALSY = new Set(["0", "false", "off", "no"]);

/** 纯函数：从 search 串与宿主注入位解析调试开关（便于 Node 侧测试，不碰 location） */
export function parseFlags(
  search: string,
  injected?: Partial<OverlayFlags> | Record<string, unknown>,
): OverlayFlags {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const raw = params.get("safe") ?? params.get("debug");
  const byUrl = raw !== null && !FALSY.has(raw.toLowerCase());
  const flag = (injected as Partial<OverlayFlags> | undefined)?.safeArea;
  return { safeArea: byUrl || flag === true };
}

function labelGap(): number {
  return TOKENS.fontStep.xs;
}

/** 调试态给每个槽位包围盒打名字标签（含 frame），关闭时整层不存在 */
function debugSlotTags(): string {
  return Object.entries(HUD_SLOTS)
    .map(
      ([name, box]) =>
        `    <text class="lh-debug-label lh-debug-tag" x="${fmt(box.x + TOKENS.lineWidth.frame * 2)}"` +
        ` y="${fmt(box.y - TOKENS.lineWidth.thin)}" data-debug-slot="${name}">${name}</text>`,
    )
    .join("\n");
}

/** 安全区线框层：虚线矩形 + 内缩标注 + 越界方向的引导线（仅调试态） */
export function safeAreaLayer(): string {
  const insetLabel = `${formatPercent(TOKENS.safeInset)} · ${fmt(INSET.x)} / ${fmt(INSET.y)}`;
  const gap = labelGap();
  return [
    `  <svg class="lh-debug" data-layer="debug-safe" viewBox="0 0 ${CANVAS.width} ${CANVAS.height}"`,
    `    width="${CANVAS.width}" height="${CANVAS.height}" aria-hidden="true" focusable="false">`,
    `    <rect class="lh-debug-rect" x="${fmt(SAFE.x)}" y="${fmt(SAFE.y)}" width="${fmt(SAFE.w)}" height="${fmt(SAFE.h)}" />`,
    `    <line class="lh-debug-axis" x1="0" y1="${fmt(CENTER.y)}" x2="${fmt(SAFE.x - INSET.x / 2)}" y2="${fmt(CENTER.y)}" />`,
    `    <line class="lh-debug-axis" x1="${fmt(RIGHT + INSET.x / 2)}" y1="${fmt(CENTER.y)}" x2="${fmt(CANVAS.width)}" y2="${fmt(CENTER.y)}" />`,
    `    <line class="lh-debug-axis" x1="${fmt(CENTER.x)}" y1="0" x2="${fmt(CENTER.x)}" y2="${fmt(SAFE.y - INSET.y / 2)}" />`,
    `    <line class="lh-debug-axis" x1="${fmt(CENTER.x)}" y1="${fmt(BOTTOM + INSET.y / 2)}" x2="${fmt(CENTER.x)}" y2="${fmt(CANVAS.height)}" />`,
    `    <text class="lh-debug-label" x="${fmt(CENTER.x)}" y="${fmt(SAFE.y - gap)}">安全区 ${insetLabel}</text>`,
    `    <text class="lh-debug-label" x="${fmt(CENTER.x)}" y="${fmt(BOTTOM + gap * 2)}">画布 ${CANVAS.width}×${CANVAS.height} · 槽位距外框 ${fmt(HUD_SLOTS.title.x - HUD_SLOTS.frame.x)}</text>`,
    debugSlotTags(),
    "  </svg>",
  ].join("\n");
}

/**
 * T-1.3 · 页面组装（纯标记，无 CSS 导入 —— Node 测试与浏览器入口共用同一函数）。
 * 调试关闭时输出中不含任何 debug 节点（REQ-6「不进入产物的可见逻辑」的可断言形态）。
 */
import { frameSvg } from "./frame/frame.ts";
import { renderSlotLayer, type HudTexts } from "./hud/hud.ts";
import { safeAreaLayer } from "./debug/debug.ts";
import { classicMarkup } from "./classic/classic.ts";
import { escapeText } from "./feed/feed.ts";
import type { ResolvedTheme } from "@soforge/live-layout-shared/theme";

/** HUD 整屏底景与立绘（DEC-66 / DEC-77）：背景档 + 三张位图与 classic 同口径，默认 plain = 令牌派生的场景 */
export interface HudBackdrop {
  kind: ResolvedTheme["background"]["kind"];
  /** 与主题 `decor` 同形：`left` / `right` 为左右立绘，`figure` 为右栏底部形象站位（REQ-53 / DEC-77）；空串=不显示 */
  decor: ResolvedTheme["decor"];
}

export const DEFAULT_HUD_BACKDROP: Readonly<HudBackdrop> = Object.freeze({
  kind: "plain",
  decor: Object.freeze({ left: "", right: "", figure: "" }),
});

/** 场景位图节点序：数组顺序即绘制序（左 → 右 → 形象站位），项名同时是类名后缀与 `decor` 键 */
const DECOR_NODES = ["left", "right", "figure"] as const;

function backdropLayer(backdrop: HudBackdrop): string {
  const parts = [
    '  <div class="lh-hud-scene" aria-hidden="true">',
    `<div class="lh-hud-bg" data-bg-kind="${backdrop.kind}" aria-hidden="true"></div>`,
  ];
  for (const side of DECOR_NODES) {
    const src = backdrop.decor[side];
    if (src) {
      parts.push(
        `<img class="lh-hud-decor lh-hud-decor--${side}" src="${escapeText(src)}" alt="" />`,
      );
    }
  }
  parts.push("  </div>");
  return parts.join("\n");
}

export function renderOverlay(
  safeAreaDebug: boolean,
  texts?: HudTexts,
  backdrop: HudBackdrop = DEFAULT_HUD_BACKDROP,
): string {
  const debug = safeAreaDebug ? "\n" + safeAreaLayer() : "";
  return [backdropLayer(backdrop), frameSvg(), renderSlotLayer(texts), debug].join("\n");
}

/** 按主题选版式模板（DEC-61～DEC-66）：`classic` 走经典分区，其余仍是默认 cyber HUD */
export function renderOverlayFor(
  theme: ResolvedTheme | null | undefined,
  safeAreaDebug: boolean,
): string {
  if (theme && theme.template === "classic") {
    const debug = safeAreaDebug ? "\n" + safeAreaLayer() : "";
    return [classicMarkup(theme), debug].join("\n");
  }
  const backdrop: HudBackdrop = theme
    ? { kind: theme.background.kind, decor: theme.decor }
    : DEFAULT_HUD_BACKDROP;
  return renderOverlay(safeAreaDebug, theme ? theme.texts : undefined, backdrop);
}

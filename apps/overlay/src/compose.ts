/**
 * T-1.3 · 页面组装（纯标记，无 CSS 导入 —— Node 测试与浏览器入口共用同一函数）。
 * 调试关闭时输出中不含任何 debug 节点（REQ-6「不进入产物的可见逻辑」的可断言形态）。
 */
import { frameSvg } from "./frame/frame.ts";
import { renderSlotLayer, type HudTexts } from "./hud/hud.ts";
import { safeAreaLayer } from "./debug/debug.ts";
import { classicMarkup } from "./classic/classic.ts";
import type { ResolvedTheme } from "@soforge/live-layout-shared/theme";

export function renderOverlay(safeAreaDebug: boolean, texts?: HudTexts): string {
  const debug = safeAreaDebug ? "\n" + safeAreaLayer() : "";
  return [frameSvg(), renderSlotLayer(texts), debug].join("\n");
}

/** 按主题选版式模板（DEC-61～DEC-64）：`classic` 走经典分区，其余仍是默认 cyber HUD */
export function renderOverlayFor(
  theme: ResolvedTheme | null | undefined,
  safeAreaDebug: boolean,
): string {
  if (theme && theme.template === "classic") {
    const debug = safeAreaDebug ? "\n" + safeAreaLayer() : "";
    return [classicMarkup(theme), debug].join("\n");
  }
  return renderOverlay(safeAreaDebug, theme ? theme.texts : undefined);
}

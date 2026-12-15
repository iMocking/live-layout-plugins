/**
 * T-1.3 · 页面组装（纯标记，无 CSS 导入 —— Node 测试与浏览器入口共用同一函数）。
 * 调试关闭时输出中不含任何 debug 节点（REQ-6「不进入产物的可见逻辑」的可断言形态）。
 */
import { frameSvg } from "./frame/frame.ts";
import { renderSlotLayer } from "./hud/hud.ts";
import { safeAreaLayer } from "./debug/debug.ts";

export function renderOverlay(safeAreaDebug: boolean): string {
  const debug = safeAreaDebug ? "\n" + safeAreaLayer() : "";
  return [frameSvg(), renderSlotLayer(), debug].join("\n");
}

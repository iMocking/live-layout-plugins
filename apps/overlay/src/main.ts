/**
 * 观众可见层入口（T-1.3 · 边框静态层 / 零数据渲染）
 *
 * 挂载 docs/02 §2 的内部分层：`tokens/` → `frame/` → `hud/`（+ 默认关闭的 `debug/`）。
 * 本页面**不发起任何网络/WS 连接**：网关关闭时画面完整（REQ-14 / AC-A-15），
 * `link/`（envelope 客户端）由 T-1.4/T-1.7 引入，届时也只能更新文本与类名，
 * 不得改动任何几何（槽位包围盒恒定的结构性约束见 hud/hud.css 头注释）。
 *
 * 样式一律走生成的 CSS 自定义属性；本文件不写任何颜色字面量（REQ-4，由测试扫描断言）。
 */
import "./tokens/tokens.css";
import "./styles/base.css";
import "./frame/frame.css";
import "./hud/hud.css";
import "./debug/debug.css";
import { ENVELOPE_VERSION, HUD_SLOTS, TOKENS } from "@live-layout/shared";
import type { SlotName } from "@live-layout/shared";
import { renderOverlay } from "./compose.ts";
import { parseFlags } from "./debug/debug.ts";
import { applyLetterbox } from "./letterbox.ts";

/** 供 HUD 组件使用：槽位名 → 令牌组合出的包围盒（docs/02 §5：槽位表是数据） */
export const slotsForMount: typeof HUD_SLOTS = HUD_SLOTS;

/** 槽位名的稳定顺序，渲染层按它叠放 */
export const slotOrder: SlotName[] = (Object.keys(HUD_SLOTS) as SlotName[]).sort(
  (a, b) => HUD_SLOTS[a].z - HUD_SLOTS[b].z,
);

/** 挂载点标记：把契约版本/画布/槽位表写进 data-*，供真机清单与测试读取 */
export function annotateStage(doc: Document = document): void {
  const stage = doc.getElementById("stage");
  if (!stage) return;
  stage.dataset["contractVersion"] = String(ENVELOPE_VERSION);
  stage.dataset["canvas"] = `${TOKENS.canvas.width}x${TOKENS.canvas.height}`;
  stage.dataset["slots"] = (Object.keys(HUD_SLOTS) as SlotName[]).join(",");
  stage.dataset["safeInset"] = String(TOKENS.safeInset);
}

/** 页面源码组装在 `compose.ts`（纯函数、可被 Node 测试直接调用） */

function boot(): void {
  const stage = document.getElementById("stage");
  if (!stage) return;
  annotateStage();
  const flags = parseFlags(window.location.search, window.__LH_FLAGS__);
  stage.innerHTML = renderOverlay(flags.safeArea);
  applyLetterbox(stage, window);
}

boot();

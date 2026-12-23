/**
 * 主题预览入口（DEC-61～DEC-64 的所见即所得面）
 *
 * 与上屏页共用 `theme/stage.ts` 的渲染控制器和同一套数据绑定，所以编辑器里看到的
 * 画面就是观众可见层的画面。两种取主题的方式：
 *  1. 嵌在编辑器 iframe 里：父页 postMessage 推草稿 `{ lh: "draft", theme }`，
 *     只在本页渲染（不写盘、不广播）；
 *  2. 单独打开：跟随后台网关 `theme.state`（与上屏页同一条 store 订阅）。
 * 草稿一旦到达就压过 store 的版本 —— 编辑器正在改的才是要看的。
 *
 * 本文件不值导入 `@soforge/live-layout-shared/theme`：主题校验器只进编辑器 chunk，
 * 预览页按原样应用解析后的主题对象（合法性由网关收口）。
 *
 * P3 孤岛包装：顶层副作用收进 `mountPreview()`；返回清理函数（停连接 / 退订 / 摘 message
 * 监听 / 摘 letterbox resize 监听 / renderer.dispose），可重入 mount → unmount → mount。
 */
import "@soforge/live-layout-stage/tokens/tokens.css";
import "@soforge/live-layout-stage/styles/base.css";
import "@soforge/live-layout-stage/frame/frame.css";
import "@soforge/live-layout-stage/hud/hud.css";
import "@soforge/live-layout-stage/debug/debug.css";
import "@soforge/live-layout-stage/classic/classic.css";
import { ENVELOPE_VERSION, HUD_SLOTS, TOKENS } from "@soforge/live-layout-shared";
import type { SlotName } from "@soforge/live-layout-shared";
import type { ResolvedTheme } from "@soforge/live-layout-shared/theme";
import { parseFlags } from "@soforge/live-layout-stage/debug/debug.ts";
import { resolveGatewayUrl } from "@soforge/live-layout-stage/link/endpoint.ts";
import { createLinkClient } from "@soforge/live-layout-stage/link/client.ts";
import { createStore } from "@soforge/live-layout-stage/link/store.ts";
import { createStageRenderer } from "@soforge/live-layout-stage/theme/stage.ts";
import { applyLetterbox } from "@soforge/live-layout-stage/letterbox.ts";
import { CLASSIC_LAYOUT } from "@soforge/live-layout-stage/classic/classic.ts";

function annotateStage(doc: Document = document): void {
  const stage = doc.getElementById("stage");
  if (!stage) return;
  stage.dataset["contractVersion"] = String(ENVELOPE_VERSION);
  stage.dataset["canvas"] = `${TOKENS.canvas.width}x${TOKENS.canvas.height}`;
  stage.dataset["slots"] = (Object.keys(HUD_SLOTS) as SlotName[]).join(",");
  stage.dataset["safeInset"] = String(TOKENS.safeInset);
}

interface DraftMessage {
  lh?: unknown;
  theme?: unknown;
}

/** 挂载预览页；返回清理函数（可重入） */
export function mountPreview(): () => void {
  const stage = document.getElementById("stage");
  if (!stage) return () => {};
  annotateStage();
  const flags = parseFlags(window.location.search, window.__LH_FLAGS__);
  const store = createStore();
  const renderer = createStageRenderer(stage, store, { safeAreaDebug: flags.safeArea });
  renderer.apply(null);
  const stopLetterbox = applyLetterbox(stage, window);

  let draftActive = false;
  const onMessage = (ev: MessageEvent): void => {
    if (ev.source !== window.parent) return;
    const data = ev.data as DraftMessage | null;
    if (data === null || typeof data !== "object" || data.lh !== "draft") return;
    if (data.theme === null || typeof data.theme !== "object") return;
    draftActive = true;
    renderer.apply(data.theme as ResolvedTheme);
  };
  window.addEventListener("message", onMessage);
  if (window.parent !== window) {
    try {
      // 随 ready 带上经典分区几何：编辑器的分区叠加层读它，不直接 import classic.ts
      // （否则 classic.ts 同时被 editor 与上屏入口引用，vite 会把播出面拆出额外的共享 chunk）
      window.parent.postMessage({ lh: "ready", layout: CLASSIC_LAYOUT }, "*");
    } catch {
      // 无法回告时靠 iframe 的 load 事件再推一次草稿
    }
  }

  const unsubscribe = store.subscribe(() => {
    if (draftActive) return;
    const theme = store.theme();
    if (theme !== null) renderer.apply(theme);
  });
  const client = createLinkClient({
    view: "preview",
    url: resolveGatewayUrl(window.location.search, window.__LH_GATEWAY__),
    onFrame: (envelope) => {
      store.applyEnvelope(envelope);
    },
    onPhase: (change) => {
      store.setPhase(change.phase);
    },
  });
  client.start();

  return () => {
    client.stop();
    unsubscribe();
    window.removeEventListener("message", onMessage);
    stopLetterbox();
    renderer.dispose();
  };
}

/**
 * 观众可见层入口（T-1.3 零数据渲染 + T-1.4 / T-1.7 运行数据通道 + DEC-61～DEC-64 主题）
 *
 * 挂载 docs/02 §2 的内部分层：`tokens/` → `frame/` → `hud/`（+ 默认关闭的 `debug/`），
 * 然后才接 `link/`。顺序是有意的：**先渲染完整的零数据画面，再建连**（REQ-14 / AC-A-15）。
 * 因此网关关了、端点没配、连上就断，画面都还是那一套完整画面 —— 链路只往里盖文本与类名，
 * 不动任何几何（写法层的约束见 link/bind.ts 头注释）。
 *
 * 主题走 `theme/stage.ts`：`session.hello` 之后网关补发的 `theme.state` 到达时，颜色类改动
 * 只重写根元素 CSS 变量，版式模板 / 文案 / 分区开关才重画 markup。
 *
 * 端点不是本页能推断的量（三种装载方式的宿主各不相同），解析顺序是注入位 → 查询参数，
 * 两级都拿不到就是契约里的 `unconfigured` 一档：不建连、不排程、不重试（link/endpoint.ts）。
 *
 * P2（DEC-81/82/83）：本文件是 live 的 React 壳。React 只拥有 `#stage` 容器节点本身
 * （无 children）；`#stage` 子树与 HUD 全部归 `StageRenderer`（`innerHTML`）所有，compose /
 * 字符串拼装层零改动。不使用 `<StrictMode>`：`client.start()` 不是幂等的，dev 双调用会起两条 WS。
 *
 * 样式一律走生成的 CSS 自定义属性；本文件不写任何颜色字面量（REQ-4，由测试扫描断言）。
 */
import "@soforge/live-layout-stage/tokens/tokens.css";
import "@soforge/live-layout-stage/styles/base.css";
import "@soforge/live-layout-stage/frame/frame.css";
import "@soforge/live-layout-stage/hud/hud.css";
import "@soforge/live-layout-stage/debug/debug.css";
import "@soforge/live-layout-stage/classic/classic.css";
import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { ENVELOPE_VERSION, HUD_SLOTS, TOKENS } from "@soforge/live-layout-shared";
import type { SlotName } from "@soforge/live-layout-shared";
import { parseFlags } from "@soforge/live-layout-stage/debug/debug.ts";
import { resolveGatewayUrl } from "@soforge/live-layout-stage/link/endpoint.ts";
import { createLinkClient } from "@soforge/live-layout-stage/link/client.ts";
import { createStore } from "@soforge/live-layout-stage/link/store.ts";
import { createStageRenderer } from "@soforge/live-layout-stage/theme/stage.ts";
import { applyLetterbox } from "@soforge/live-layout-stage/letterbox.ts";

/** 供 HUD 组件使用：槽位名 → 令牌组合出的包围盒（docs/02 §5：槽位表是数据） */
export const slotsForMount: typeof HUD_SLOTS = HUD_SLOTS;

/** 槽位名的稳定顺序，渲染层按它叠放 */
export const slotOrder: SlotName[] = (Object.keys(HUD_SLOTS) as SlotName[]).sort(
  (a, b) => HUD_SLOTS[a].z - HUD_SLOTS[b].z,
);

/** 挂载点标记：把契约版本 / 画布 / 槽位表写进 data-*，供真机清单与测试读取 */
export function annotateStage(doc: Document = document): void {
  const stage = doc.getElementById("stage");
  if (!stage) return;
  stage.dataset["contractVersion"] = String(ENVELOPE_VERSION);
  stage.dataset["canvas"] = `${TOKENS.canvas.width}x${TOKENS.canvas.height}`;
  stage.dataset["slots"] = (Object.keys(HUD_SLOTS) as SlotName[]).join(",");
  stage.dataset["safeInset"] = String(TOKENS.safeInset);
}

/** 页面源码组装在 `compose.ts`（纯函数、可被 Node 测试直接调用，本文件不碰字符串层） */

export function OnAirStage() {
  const stageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    annotateStage(document);
    const flags = parseFlags(window.location.search, window.__LH_FLAGS__);
    const store = createStore();
    const renderer = createStageRenderer(stage, store, { safeAreaDebug: flags.safeArea });
    renderer.apply(null);
    const stopLetterbox = applyLetterbox(stage, window);
    const unsubscribe = store.subscribe(() => {
      const theme = store.theme();
      if (theme !== null) renderer.apply(theme);
    });
    const client = createLinkClient({
      view: "overlay",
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
      stopLetterbox();
      renderer.dispose();
    };
  }, []);
  return <div id="stage" data-layer="stage" data-viewbox="0 0 1920 1080" ref={stageRef} />;
}

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("live 入口缺少 #root 挂载点（index.html 应由 vite 注入）");
}
createRoot(rootElement).render(<OnAirStage />);

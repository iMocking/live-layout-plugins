/**
 * 观众可见层入口（T-1.3 零数据渲染 + T-1.4 / T-1.7 运行数据通道）
 *
 * 挂载 docs/02 §2 的内部分层：`tokens/` → `frame/` → `hud/`（+ 默认关闭的 `debug/`），
 * 然后才接 `link/`。顺序是有意的：**先渲染完整的零数据画面，再建连**（REQ-14 / AC-A-15）。
 * 因此网关关了、端点没配、连上就断，画面都还是那一套完整画面 —— 链路只往里盖文本与类名，
 * 不动任何几何（写法层的约束见 link/bind.ts 头注释）。
 *
 * 端点不是本页能推断的量（三种装载方式的宿主各不相同），解析顺序是注入位 → 查询参数，
 * 两级都拿不到就是契约里的 `unconfigured` 一档：不建连、不排程、不重试（link/endpoint.ts）。
 *
 * 样式一律走生成的 CSS 自定义属性；本文件不写任何颜色字面量（REQ-4，由测试扫描断言）。
 */
import "./tokens/tokens.css";
import "./styles/base.css";
import "./frame/frame.css";
import "./hud/hud.css";
import "./debug/debug.css";
import { ENVELOPE_VERSION, HUD_SLOTS, TOKENS } from "@soforge/live-layout-shared";
import type { SlotName } from "@soforge/live-layout-shared";
import { renderOverlay } from "./compose.ts";
import { parseFlags } from "./debug/debug.ts";
import { createBinder } from "./link/bind.ts";
import { resolveGatewayUrl } from "./link/endpoint.ts";
import { createLinkClient } from "./link/client.ts";
import { createStore } from "./link/store.ts";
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

/**
 * 接线：一条 overlay 视图的连接 + 一份内存态 + 一个只写文本与类名的画法层。
 * 返回退订函数（页面不需要它，测试与排障需要）。
 *
 * 画法层只声明它**实际触碰**的那几个 DOM 成员（link/bind.ts 的 `ElementLike`），为的是让这条
 * 接线能在 Node 里被假件驱动着断言 —— `document` 直接满足该形状，不需要转换。
 */
function connect(): () => void {
  const store = createStore();
  const binder = createBinder(document, store);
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
  const stopBinder = binder.start();
  client.start();
  return () => {
    stopBinder();
    client.stop();
  };
}

function boot(): void {
  const stage = document.getElementById("stage");
  if (!stage) return;
  annotateStage();
  const flags = parseFlags(window.location.search, window.__LH_FLAGS__);
  stage.innerHTML = renderOverlay(flags.safeArea);
  applyLetterbox(stage, window);
  connect();
}

boot();

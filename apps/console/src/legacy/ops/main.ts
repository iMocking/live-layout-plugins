/**
 * T-2.1 · 本机层入口脚本（挂载壳）+ T-1.7 · 收帧接线 + T-2.2 / T-2.3 · 两块面板挂载。
 *
 * 装四样东西：生成的令牌（与观众可见层同一份来源）、本机层自己的 chrome 样式、分区壳、
 * 然后是当日计划与普通弹幕两块面板（`panels.ts`）；连接由 `link/client.ts` 建，
 * 视图声明 `view:"ops"`，入站帧交 `collect.ts` 的内存态，面板订阅它。
 *
 * 顺序是刻意的：**先有壳与面板，再开连接**——链路连不上（`?gw=` 给了空端口）时页面仍是一份
 * 完整表单，读数区显示 `unconfigured`，这是 REQ-14 在本机层的同一条不变量。
 * 与上屏面同一条纪律：无常驻定时器、无循环动画（REQ-8 / AC-A-09），面板的外显一律由
 * 「帧到达 / 操作发生」驱动；端点拿不到就停在 `unconfigured` 且不建连（link/endpoint.ts）。
 *
 * 本文件仍不 fetch `/status`：被拒来源计数（顶栏 `data-lh-ops="rejected"`）的唯一可消费源是
 * 那个只读端点，归 T-2.7（理由写在 panels.ts 文件头，本棒不自行发明口径）。
 *
 * P3 孤岛包装：顶层副作用收进 `mountOps(root, page)` 导出函数；返回 `{ stop, setPage }`
 * （解绑面板监听 + 停连接 / 换页只切 `hidden`），可重入 mount → unmount → mount 不重复挂监听。
 * DEC-93 起十块分区各成一页（`#/ops/<page>`），页面清单单源在 `pages.ts`。
 */
import "@soforge/live-layout-stage/tokens/tokens.css";
import "./ops.css";
import { createLinkClient } from "@soforge/live-layout-stage/link/client.ts";
import { resolveGatewayUrl } from "@soforge/live-layout-stage/link/endpoint.ts";
import { createOpsCollector } from "./collect.ts";
import type { OpsRoot } from "./dom.ts";
import { mountOps as mountOpsShell } from "./ops.ts";
import { mountOpsPanels } from "./panels.ts";
import { DEFAULT_OPS_PAGE, isOpsPageId, type OpsPageId } from "./pages.ts";
import { gatewayJson } from "../../lib/gateway.ts";

/**
 * 剪贴板通道：本机层唯一直接依赖的浏览器能力，注入给面板，`panels.ts` 因此仍可在 Node 里断言。
 * 非安全上下文（`http://` 且无剪贴板 API）时给话术，不抛——复制失败不该带崩面板。
 */
function copyToClipboard(text: string): Promise<string> {
  const clip: Clipboard | undefined = navigator.clipboard;
  if (typeof clip?.writeText !== "function") {
    return Promise.resolve("复制不可用：此浏览器的运行环境未提供剪贴板写入接口");
  }
  const chars = Array.from(text).length;
  return clip.writeText(text).then(
    () => `已复制正文（${String(chars)} 字）`,
    () => "复制失败：写入剪贴板被拒（权限或非安全上下文）",
  );
}

/**
 * 试听提示音：WebAudio 现算一声短音，不引入音频资源（REQ-18 / DEC-13）。
 * 浏览器不支持或被策略拦下时静默返回，不让试听失败带崩面板。
 */
function playBeep(volume: number): void {
  const Ctx = window.AudioContext;
  if (typeof Ctx !== "function") return;
  try {
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    gain.gain.value = Math.max(0, Math.min(1, volume));
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
    osc.addEventListener("ended", () => {
      void ctx.close();
    });
  } catch {
    // 试听只是辅助动作：失败不抛
  }
}

/**
 * 挂载运营台：写壳（揭开 `page` 那一页）→ 建内存态 → 建连接 → 挂面板 → 开连接。
 * root 可以是元素（OpsPage 的 `#ops-root`）或 `document`（独立入口语义）。
 *
 * 返回句柄而不是清理函数（DEC-93）：路由页 `#/ops/<page>` 共用这一条连接与这一份面板，
 * 换页只走 `setPage` 切 `hidden`。重挂会把链路断掉再重建，并让当日计划重新按回显值定基线——
 * 用户正在编辑的草稿会当场被冲掉，所以这里刻意不这么做。
 */
export interface OpsHandle {
  stop(): void;
  setPage(page: OpsPageId): void;
}

export function mountOps(root: Document | HTMLElement = document, page?: unknown): OpsHandle {
  const active: OpsPageId = isOpsPageId(page) ? page : DEFAULT_OPS_PAGE;
  mountOpsShell(root, active);

  /** 本机层的运行数据面：一条连接 + 一份内存态 + 两块面板。 */
  const opsCollector = createOpsCollector();
  const opsLink = createLinkClient({
    view: "ops",
    url: resolveGatewayUrl(window.location.search, window.__LH_GATEWAY__),
    onFrame: (envelope) => {
      opsCollector.applyEnvelope(envelope);
    },
    onPhase: (change) => {
      opsCollector.setPhase(change.phase);
    },
  });
  const opsPanels = mountOpsPanels({
    root: root as unknown as OpsRoot,
    collector: opsCollector,
    send: (type, payload) => opsLink.send(type, payload),
    phase: () => opsLink.phase,
    clipboard: copyToClipboard,
    http: (path) => gatewayJson<unknown>(path),
    reconnect: () => opsLink.retry(),
    audio: playBeep,
  });

  opsLink.start();
  return {
    stop: () => {
      opsPanels.dispose();
      opsLink.stop();
    },
    setPage: (next) => opsPanels.setPage(next),
  };
}

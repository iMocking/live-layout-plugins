/**
 * T-2.1 · 本机层入口脚本（挂载薄壳）+ T-1.7 · 收帧接线（只收不画）。
 *
 * 装三样东西：生成的令牌（与观众可见层同一份来源）、本机层自己的 chrome 样式、分区壳；
 * 然后建一条 `view:"ops"` 的连接，把入站帧交给 `collect.ts` 的内存态。
 *
 * 这一棒到「能收帧」为止：本文件**不渲染任何面板**，也不 fetch `/status`。
 * 面板的数据绑定属于 T-2.2 ～ T-2.8；配置写回属于 T-2.4 / T-2.2。
 * 与上屏面同一条纪律：无常驻定时器、无循环动画（REQ-8 / AC-A-09），端点拿不到就停在
 * `unconfigured` 且不建连（link/endpoint.ts）。
 */
import "../tokens/tokens.css";
import "./ops.css";
import { createLinkClient } from "../link/client.ts";
import { resolveGatewayUrl } from "../link/endpoint.ts";
import { createOpsCollector } from "./collect.ts";
import { mountOps } from "./ops.ts";

mountOps(document);

/**
 * 本机层的运行数据面：一条连接 + 一份内存态。
 * 导出来是给下一棒的面板直接取用（`opsCollector.subscribe(render)`），
 * 不是为了再挂一个全局——页面里没有第二个消费者。
 */
export const opsCollector = createOpsCollector();

export const opsLink = createLinkClient({
  view: "ops",
  url: resolveGatewayUrl(window.location.search, window.__LH_GATEWAY__),
  onFrame: (envelope) => {
    opsCollector.applyEnvelope(envelope);
  },
  onPhase: (change) => {
    opsCollector.setPhase(change.phase);
  },
});

opsLink.start();

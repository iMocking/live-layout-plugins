/**
 * B-1 探针入口（挂载脚本）。独立 HTML 入口 `/probe.html`，与主页共享令牌与几何表，
 * 不共享组件逻辑 —— 探针必须尽可能笨：透明底、静态标记、无数据、无网络。
 */
import "@soforge/live-layout-stage/tokens/tokens.css";
import "./probe.css";
import { mountProbe } from "./probe.ts";

mountProbe(document, window);

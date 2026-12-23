/**
 * 共享渲染核的 barrel（纯 TS 再导出）。
 *
 * CSS 不进 barrel：各入口按深路径显式 `import "@soforge/live-layout-stage/tokens/tokens.css"`，
 * 与搬家前「CSS 只在入口 import」的形态一致；`sideEffects: false` + 本 barrel 无副作用，
 * 探针只经深路径取 `geometry.ts`，Rollup 可整模块树摇掉其余运行时。
 */
export * from "./compose.ts";
export * from "./geometry.ts";
export * from "./letterbox.ts";
export * from "./feed/feed.ts";
export * from "./frame/frame.ts";
export * from "./hud/hud.ts";
export * from "./hud/icons.ts";
export * from "./classic/classic.ts";
export * from "./debug/debug.ts";
export * from "./theme/runtime.ts";
export * from "./theme/stage.ts";
export * from "./link/bind.ts";
export * from "./link/client.ts";
export * from "./link/endpoint.ts";
export * from "./link/store.ts";
export * from "./link/transport.ts";

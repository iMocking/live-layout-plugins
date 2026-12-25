/**
 * @soforge/live-layout-shared —— 契约与令牌的唯一来源（docs/02 §2）
 *
 * **本入口 = 浏览器入口**：这里的每一个模块都会进入 `apps/live` 的构建产物。
 * 约束有两条：
 * 1. 不含任何依赖浏览器 API 或 Node API 的副作用代码；
 * 2. 不含任何只在开发期 / 本机运行期有意义的模块 —— 仓库扫描规则表、配置校验器与
 *    密钥引用机制都带大量中文说明字符串，并且**必须把被禁关键词原样写出来**才能表达规则
 *    本身（竖屏比例、非 npm 包管理器名等）。这些东西一旦被观众可见层打包进去，
 *    就同时违反产物纯净性（REQ-21 / REQ-30、DEC-14 被拒③），
 *    并让 `scripts/lint.mjs` 扫到自己被序列化进产物的规则定义（自污染）。
 *
 * 因此这些模块从这里移出，改由两个专用入口导出（同一份源码，不做第二份）：
 *   `@soforge/live-layout-shared/server` → `scripts/` 与 `test/` 的 Node 面（本入口 + config + secrets；
 *    Go 网关不 import 本包，经契约件 `contract/gateway-v1.json` 取同一批常量，原 `apps/gateway` 已随 DEC-89 删除）
 *   `@soforge/live-layout-shared/dev`    → scripts/ 与 test/（仓库扫描规则表）
 */
export * from "./common.js";
export * from "./tokens.js";
export * from "./slots.js";
export * from "./css.js";
export * from "./metrics.js";
export * from "./events.js";
export * from "./envelope.js";
export * from "./source.js";
export * from "./ports.js";

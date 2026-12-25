/**
 * `@soforge/live-layout-shared/server` —— 本机 Node 侧入口（`scripts/` 与 `test/` 用；原 `apps/gateway` 已随 DEC-89 删除）
 *
 * 为什么要有这个入口而不是全用 `@soforge/live-layout-shared`：配置校验器与密钥引用机制
 * （`config.ts` / `secrets.ts`）的字段说明里必然要写「身份码」「access_secret」
 * 这些词，把它们挂在浏览器入口上就等于把这些字符串打进观众可见层产物
 * （REQ-21 / REQ-30 / DEC-14 被拒③）。同一份源码，两个入口，不复制实现。
 *
 * 本入口是浏览器入口的**超集**：网关既要用契约，也要用配置与密钥的解析逻辑。
 * 任何模块都不许从这里再被 `index.ts` 反向引用。
 */
export * from "./index.js";
export * from "./config.js";
export * from "./secrets.js";
export * from "./theme.js";

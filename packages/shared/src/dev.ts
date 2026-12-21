/**
 * `@soforge/live-layout-shared/dev` —— 开发期入口（scripts/ 与 test/ 专用）
 *
 * 仓库扫描规则表（`scan-rules.ts`）是**开发工具的数据**，不是运行时契约：
 * 它必须把被禁关键词原样写出来（竖屏比例、非 npm 的包管理器名、豁免字段名等）
 * 才能表达规则本身。
 * 这些东西一旦被 `apps/overlay` 的入口链可达，就会被打进浏览器产物，
 * 于是「规则扫到自己被内联进产物」，闸门变成只能靠删规则才过（不可满足）。
 * 所以它只从这个入口导出，只有 scripts/ 与 test/ 会用。
 */
export * from "./scan-rules.js";

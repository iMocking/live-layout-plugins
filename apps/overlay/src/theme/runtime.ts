/**
 * 主题运行时：ResolvedTheme → CSS 自定义属性（DEC-61～DEC-64）
 *
 * 解析后的主题**不进 DOM 结构**：颜色 / 透明度 / 圆角 / 线宽 / 字体 / 背景图全部写到
 * 根元素的 CSS 变量上，现有样式表本来就只读 `--lh-*`，于是改这些项不需要重建任何节点
 * （主题编辑器拖动滑块走的就是这条热更新路）。只有版式模板 / 分区开关 / 文案 / 装饰图
 * 这类会改 markup 的字段才由 `stage.ts` 重画。
 *
 * 本模块只做键名映射，不做校验：主题合法性已在网关侧 `validateThemeConfig` 收口。
 * 颜色同时写 `--lh-color-*` 与 `--lh-color-*-rgb` 通道（DEC-68）：样式表用
 * `rgba(var(--lh-color-surface-rgb), var(--lh-alpha-surface))` 这类令牌通道形态派生半透明色，
 * 旧内核（无 color-mix）也能热改主题。
 */
import { cssName, hexToRgbChannels } from "@soforge/live-layout-shared";
import type { ResolvedTheme } from "@soforge/live-layout-shared/theme";

export interface ThemeRoot {
  setAttribute(name: string, value: string): void;
  style: { setProperty(name: string, value: string): void };
}

/** 主题解析值 → 要写到根元素的 CSS 变量表（键名与 tokens.css 同源） */
export function themeCssVars(theme: ResolvedTheme): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(theme.colors)) {
    vars[`--lh-color-${cssName(key)}`] = value;
    vars[`--lh-color-${cssName(key)}-rgb`] = hexToRgbChannels(value);
  }
  for (const [key, value] of Object.entries(theme.alpha)) {
    vars[`--lh-alpha-${cssName(key)}`] = String(value);
  }
  for (const [key, value] of Object.entries(theme.radius)) {
    vars[`--lh-radius-${cssName(key)}`] = `${String(value)}px`;
  }
  for (const [key, value] of Object.entries(theme.lineWidth)) {
    vars[`--lh-line-${cssName(key)}`] = `${String(value)}px`;
  }
  vars["--lh-font-display"] = theme.fonts.display;
  vars["--lh-font-body"] = theme.fonts.body;
  vars["--lh-theme-bg-image"] =
    theme.background.kind === "image" && theme.background.image !== ""
      ? `url("${theme.background.image}")`
      : "none";
  return vars;
}

/**
 * 把解析后的主题应用到根元素：data 属性给样式表区分模板 / 风格档，变量覆盖 `:root`。
 * 内联 `style.setProperty` 的特异性高于 tokens.css 的 `:root`，不需要 `!important`。
 */
export function applyThemeToRoot(
  theme: ResolvedTheme,
  root: ThemeRoot = document.documentElement,
): void {
  root.setAttribute("data-template", theme.template);
  root.setAttribute("data-style", theme.style);
  for (const [name, value] of Object.entries(themeCssVars(theme))) {
    root.style.setProperty(name, value);
  }
}

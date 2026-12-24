/**
 * 九组导航的单一清单（DEC-91：统一左栏由 console 外壳拥有，孤岛不再自绘导航）。
 *
 * 只放导航元数据：属性面板的标题与说明仍归 main.ts 的 SECTION_META——把面板文案搬进来会让
 * console 入口 chunk 带上编辑器的全部内容，而左栏在 /ops 页也要能画这九枚条目。
 */
import type { TemplateKey } from "@soforge/live-layout-shared/theme";
import type { DraftSection } from "./draft.ts";

export type SectionId = "template" | "preset" | DraftSection;

export interface SectionDef {
  id: SectionId;
  num: string;
  label: string;
  templateOnly?: TemplateKey;
}

export const SECTIONS: readonly SectionDef[] = Object.freeze([
  { id: "template", num: "01", label: "版式模板" },
  { id: "preset", num: "02", label: "风格预设" },
  { id: "colors", num: "03", label: "色彩" },
  { id: "metrics", num: "04", label: "圆角与线宽" },
  { id: "alpha", num: "05", label: "透明度" },
  { id: "fonts", num: "06", label: "字体" },
  { id: "media", num: "07", label: "背景与立绘" },
  { id: "content", num: "08", label: "文案与列表" },
  { id: "regions", num: "09", label: "分区显示", templateOnly: "classic" },
]);

/** 打开 /editor 时落的那一组：现盘初值就是「色彩」而非列表首项，改它属于行为变更，本批不碰。 */
export const DEFAULT_SECTION: SectionId = "colors";

export function isSectionId(value: unknown): value is SectionId {
  return SECTIONS.some((s) => s.id === value);
}

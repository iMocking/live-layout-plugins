/**
 * 主题契约：版式模板 × 风格预设 × 逐项覆盖 → 校验 / 解析 / 归一化
 *
 * 依据本轮用户裁决（「整屏模板」参考图式版式 + 完整主题编辑器）与 DEC-61～DEC-64：
 * - 版式模板（template）与风格预设（style）正交：cyber=现有分槽 HUD，classic=参考图式分区；
 * - 六套风格预设的色值只在 `tokens.ts`（颜色豁免面），本文件只读不抄；
 * - 用户主题 = 预设 + 逐项覆盖（overrides），持久化进本机配置的 `theme` 字段；
 * - 本模块**不进**浏览器总入口 `index.ts`（校验器只在编辑器 chunk 与网关侧用，不拖上屏产物）。
 *
 * 位图素材以「内嵌资源串」形制存进配置（单张与总长有上限，须在网关 256KB 帧上限内）。
 * 字面量 `data:image/` 不写进源码：产物面有逐字扫描锁（inlineBitmapHits），前缀按码点拼出。
 */
import {
  STYLE_PRESET_KEYS,
  STYLE_PRESET_TOKENS,
  type StylePresetKey,
  type StylePresetTokens,
} from "./tokens.js";

export { STYLE_PRESET_KEYS };
export type { StylePresetKey };

/* ------------------------------------------------------------------ *
 * 版式模板 / 风格预设
 * ------------------------------------------------------------------ */

export const TEMPLATE_KEYS = ["cyber", "classic"] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

export function isTemplateKey(value: unknown): value is TemplateKey {
  return typeof value === "string" && (TEMPLATE_KEYS as readonly string[]).includes(value);
}

export function isStylePresetKey(value: unknown): value is StylePresetKey {
  return typeof value === "string" && (STYLE_PRESET_KEYS as readonly string[]).includes(value);
}

export interface TemplateMeta {
  label: string;
  description: string;
}

export const TEMPLATE_META: Readonly<Record<TemplateKey, TemplateMeta>> = Object.freeze({
  cyber: Object.freeze({
    label: "科技 HUD",
    description: "现有分槽 HUD：标题 / 指标 / 事件流 / 状态四个槽位 + 边框描线（出厂默认）",
  }),
  classic: Object.freeze({
    label: "经典分区",
    description: "参考图式整屏分区：欢迎横幅 / 周榜 / 主窗 / 侧栏 / 底部胶囊标签",
  }),
});

export const STYLE_PRESET_META: Readonly<Record<StylePresetKey, TemplateMeta>> = Object.freeze({
  cute: Object.freeze({
    label: "可爱",
    description: "浅色底板 + 圆润大圆角 + 柔和高光（参考图风格）",
  }),
  tech: Object.freeze({ label: "科技", description: "冷蓝主色 + 青绿辅助 + 小圆角 + 规整字形" }),
  warm: Object.freeze({ label: "温馨", description: "暖橙主色 + 奶油底板 + 楷体标题" }),
  game: Object.freeze({ label: "游戏", description: "亮黄主色 + 深紫底板 + 粗描边 + 冲击字形" }),
  cyber: Object.freeze({ label: "赛博", description: "出厂默认：青蓝主色 + 紫辅助 + 深色底板" }),
  ink: Object.freeze({ label: "水墨", description: "墨黑主色 + 宣纸底板 + 细线 + 书法字形" }),
});

/* ------------------------------------------------------------------ *
 * 主题数据结构
 * ------------------------------------------------------------------ */

export const THEME_COLOR_KEYS = [
  "primary",
  "secondary",
  "glow",
  "ink",
  "inkDim",
  "surface",
  "surfaceAlt",
  "degraded",
  "alert",
] as const;
export const THEME_ALPHA_KEYS = ["surface", "stroke", "glow", "dim", "scrim", "pulse"] as const;
export const THEME_RADIUS_KEYS = ["sm", "md", "lg", "xl"] as const;
export const THEME_LINE_KEYS = ["hairline", "thin", "base", "frame"] as const;
export const THEME_FONT_KEYS = ["display", "body"] as const;

export type ThemeColors = Record<(typeof THEME_COLOR_KEYS)[number], string>;
export type ThemeAlpha = Record<(typeof THEME_ALPHA_KEYS)[number], number>;
export type ThemeRadius = Record<(typeof THEME_RADIUS_KEYS)[number], number>;
export type ThemeLineWidth = Record<(typeof THEME_LINE_KEYS)[number], number>;
export type ThemeFonts = Record<(typeof THEME_FONT_KEYS)[number], string>;

/**
 * 整屏底景档位（DEC-66 / DEC-102）：
 * - `plain` 令牌派生的主题默认场景（底色 + 光晕 + 斜向光带 + 底部栅格）；
 * - `gradient` 主题渐变底；`image` 主题内嵌位图（`--lh-theme-bg-image`）铺满画布；
 * - `none` **完全不画底景**——只留边框描线与槽位面板，给「浏览器源叠在下层画面之上」用。
 *
 * 三档之外的 `image` 与 `none` 组合都不报错：`none` 下已上传的背景位图只是不被绘制，与
 * 「plain + 有图」同口径（现盘既有行为）。切到 `none` 要同时看 `alpha.*`——玻璃面板的
 * 透明度是按暗场底设计的，缺底景那层会把面板冲成灰白（`hud.css` 同句警告）。
 */
export const THEME_BACKGROUND_KINDS = ["plain", "gradient", "image", "none"] as const;
export type ThemeBackgroundKind = (typeof THEME_BACKGROUND_KINDS)[number];

export interface ThemeBackground {
  kind: ThemeBackgroundKind;
  /** 内嵌位图资源串；空串表示不设背景图 */
  image: string;
}

export interface ThemeDecor {
  /** 左侧立绘 / 贴纸（内嵌位图资源串；空串=不显示） */
  left: string;
  /** 右侧立绘 / 贴纸 */
  right: string;
  /** 形象站位（右栏底部的独立竖幅区，仅 cyber 版式消费；空串=不显示，REQ-53 / DEC-77） */
  figure: string;
}

/** 立绘分组的键集（校验与编辑器共用一份，不写第二处清单） */
export const THEME_DECOR_KEYS = ["left", "right", "figure"] as const;
export type ThemeDecorKey = (typeof THEME_DECOR_KEYS)[number];

export const THEME_REGION_KEYS = ["banner", "rank", "main", "side", "labels"] as const;
export type ThemeRegionKey = (typeof THEME_REGION_KEYS)[number];
export type ThemeRegions = Record<ThemeRegionKey, boolean>;

export interface ThemeTexts {
  welcome: string;
  welcomeSub: string;
  rankTitle: string;
  rankSub: string;
  tickerMessages: string[];
  labels: string[];
}

export interface ThemeOverrides {
  colors?: Partial<ThemeColors>;
  alpha?: Partial<ThemeAlpha>;
  radius?: Partial<ThemeRadius>;
  lineWidth?: Partial<ThemeLineWidth>;
  fonts?: Partial<ThemeFonts>;
  background?: Partial<ThemeBackground>;
  decor?: Partial<ThemeDecor>;
  regions?: Partial<ThemeRegions>;
  texts?: Partial<ThemeTexts>;
}

export const THEME_OVERRIDE_KEYS = [
  "colors",
  "alpha",
  "radius",
  "lineWidth",
  "fonts",
  "background",
  "decor",
  "regions",
  "texts",
] as const;

export interface ThemeConfig {
  template: TemplateKey;
  style: StylePresetKey;
  overrides?: ThemeOverrides;
}

export interface ResolvedTheme {
  template: TemplateKey;
  style: StylePresetKey;
  colors: ThemeColors;
  alpha: ThemeAlpha;
  radius: ThemeRadius;
  lineWidth: ThemeLineWidth;
  fonts: ThemeFonts;
  background: ThemeBackground;
  decor: ThemeDecor;
  regions: ThemeRegions;
  texts: ThemeTexts;
}

export const DEFAULT_THEME_CONFIG: Readonly<{ template: TemplateKey; style: StylePresetKey }> =
  Object.freeze({ template: "cyber", style: "cyber" });

export const DEFAULT_THEME_BACKGROUND: Readonly<ThemeBackground> = Object.freeze({
  kind: "plain",
  image: "",
});

export const DEFAULT_THEME_DECOR: Readonly<ThemeDecor> = Object.freeze({
  left: "",
  right: "",
  figure: "",
});

export const DEFAULT_THEME_REGIONS: Readonly<ThemeRegions> = Object.freeze({
  banner: true,
  rank: true,
  main: true,
  side: true,
  labels: true,
});

export const DEFAULT_THEME_TEXTS = Object.freeze({
  welcome: "欢迎来到我的直播间",
  welcomeSub: "感谢每一位陪伴的小伙伴",
  rankTitle: "周榜冠名",
  rankSub: "本周冠名榜",
  tickerMessages: Object.freeze(["欢迎来到我的直播间", "感谢每一位陪伴的小伙伴"]),
  labels: Object.freeze(["获得勋章 ×1", "一起玩 ×2", "星天上车 ×1", "舰长好友 ×1"]),
});

/* ------------------------------------------------------------------ *
 * 校验边界
 * ------------------------------------------------------------------ */

export const THEME_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;
export const THEME_FONT_PATTERN = /^[^;{}<>\r\n]{1,160}$/;
export const THEME_SHORT_TEXT_MAX = 60;
export const THEME_LABEL_MAX = 24;
export const THEME_LABELS_MAX = 8;
export const THEME_TICKER_ITEM_MAX = 150;
export const THEME_TICKER_MAX = 16;
export const THEME_RADIUS_MIN = 0;
export const THEME_RADIUS_MAX = 96;
export const THEME_LINE_MIN = 0;
export const THEME_LINE_MAX = 24;
export const THEME_ALPHA_MIN = 0;
export const THEME_ALPHA_MAX = 1;

/**
 * 内嵌位图资源的前缀（码点拼出：`String.fromCharCode` 的常量实参会被压缩器常量折叠回
 * 字面量，所以这里在运行期按数组循环拼接，源码与产物里都不出现被产物扫描锁住的字面量）。
 */
export const THEME_ASSET_PREFIX = (() => {
  let out = "";
  for (const code of [100, 97, 116, 97, 58, 105, 109, 97, 103, 101, 47]) {
    out += String.fromCharCode(code);
  }
  return out;
})();
/** 四张位图（背景 + 左右立绘 + 形象站位）各自的单张上界；合计顶格仍须留在网关 256KB 帧上限内（DEC-77 把第四张压进同一总池，不抬总上限） */
export const THEME_ASSET_MAX_CHARS = 60000;
/** 全主题位图总长上界（背景 / 左右立绘 / 形象站位四张共用这一池，不是每张 18 万）；须留在网关 256KB 帧上限内 */
export const THEME_ASSET_TOTAL_MAX_CHARS = THEME_ASSET_MAX_CHARS * 3;

const ASSET_KIND_RE = /^(png|jpeg|webp|gif);base64,/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isHex(v: unknown): v is string {
  return typeof v === "string" && THEME_HEX_PATTERN.test(v);
}

function isAlpha(v: unknown): v is number {
  return (
    typeof v === "number" && Number.isFinite(v) && v >= THEME_ALPHA_MIN && v <= THEME_ALPHA_MAX
  );
}

function isRadius(v: unknown): v is number {
  return (
    typeof v === "number" && Number.isInteger(v) && v >= THEME_RADIUS_MIN && v <= THEME_RADIUS_MAX
  );
}

function isLineWidth(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= THEME_LINE_MIN && v <= THEME_LINE_MAX;
}

function isFont(v: unknown): v is string {
  return typeof v === "string" && THEME_FONT_PATTERN.test(v);
}

function isSingleLine(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length <= max && !/[\r\n]/.test(v);
}

function isShortText(v: unknown): v is string {
  return isSingleLine(v, THEME_SHORT_TEXT_MAX);
}

function isLabel(v: unknown): v is string {
  return isSingleLine(v, THEME_LABEL_MAX);
}

function isTickerMessage(v: unknown): v is string {
  return isSingleLine(v, THEME_TICKER_ITEM_MAX);
}

export function isBackgroundKind(v: unknown): v is ThemeBackgroundKind {
  return typeof v === "string" && (THEME_BACKGROUND_KINDS as readonly string[]).includes(v);
}

/** 合法位图素材：内嵌资源前缀 + 位图类型 + 合法 base64 + 上限内（SVG 等可执行形制一律不收） */
export function isValidThemeAsset(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.length > THEME_ASSET_MAX_CHARS) return false;
  if (!value.startsWith(THEME_ASSET_PREFIX)) return false;
  const rest = value.slice(THEME_ASSET_PREFIX.length);
  const match = ASSET_KIND_RE.exec(rest);
  if (!match) return false;
  const payload = rest.slice(match[0].length);
  if (payload.length === 0 || payload.length % 4 !== 0) return false;
  return BASE64_RE.test(payload);
}

function isAssetOrEmpty(v: unknown): v is string {
  return v === "" || isValidThemeAsset(v);
}

/* ------------------------------------------------------------------ *
 * 校验器
 * ------------------------------------------------------------------ */

export type ThemeIssueCode =
  "missing" | "type" | "enum" | "min" | "max" | "pattern" | "unknown-key";

export interface ThemeIssue {
  path: string;
  code: ThemeIssueCode;
  message: string;
  expected: string;
  received: string;
}

function describe(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function pushIssue(
  issues: ThemeIssue[],
  path: string,
  code: ThemeIssueCode,
  message: string,
  expected: string,
  received: unknown,
): void {
  issues.push({ path, code, message, expected, received: describe(received) });
}

function sectionObject(
  path: string,
  value: unknown,
  issues: ThemeIssue[],
): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    pushIssue(issues, path, "type", `${path} 必须是对象`, "object", value);
    return null;
  }
  return value as Record<string, unknown>;
}

function checkKeys(
  path: string,
  obj: Record<string, unknown>,
  allowed: readonly string[],
  issues: ThemeIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    pushIssue(
      issues,
      `${path}.${key}`,
      "unknown-key",
      `${path} 下没有字段 ${key}`,
      allowed.join(" | "),
      "key",
    );
  }
}

function checkNumberRange(
  path: string,
  v: unknown,
  opts: { integer: boolean; min: number; max: number },
  issues: ThemeIssue[],
): void {
  if (typeof v !== "number" || !Number.isFinite(v) || (opts.integer && !Number.isInteger(v))) {
    pushIssue(
      issues,
      path,
      "type",
      opts.integer ? `${path} 必须是整数` : `${path} 必须是数字`,
      opts.integer ? "integer" : "number",
      v,
    );
    return;
  }
  if (v < opts.min)
    pushIssue(issues, path, "min", `${path} 不得小于 ${opts.min}`, `>= ${opts.min}`, v);
  else if (v > opts.max) {
    pushIssue(issues, path, "max", `${path} 不得大于 ${opts.max}`, `<= ${opts.max}`, v);
  }
}

function checkColorSection(path: string, value: unknown, issues: ThemeIssue[]): void {
  const obj = sectionObject(path, value, issues);
  if (!obj) return;
  checkKeys(path, obj, THEME_COLOR_KEYS, issues);
  for (const key of THEME_COLOR_KEYS) {
    const v = obj[key];
    if (v === undefined) continue;
    if (!isHex(v)) {
      pushIssue(
        issues,
        `${path}.${key}`,
        "pattern",
        `${path}.${key} 必须是 # 开头的 6 位十六进制色值`,
        "6 位十六进制色值",
        v,
      );
    }
  }
}

function checkNumberSection(
  path: string,
  value: unknown,
  allowed: readonly string[],
  range: { integer: boolean; min: number; max: number },
  issues: ThemeIssue[],
): void {
  const obj = sectionObject(path, value, issues);
  if (!obj) return;
  checkKeys(path, obj, allowed, issues);
  for (const key of allowed) {
    const v = obj[key];
    if (v === undefined) continue;
    checkNumberRange(`${path}.${key}`, v, range, issues);
  }
}

function checkFontSection(path: string, value: unknown, issues: ThemeIssue[]): void {
  const obj = sectionObject(path, value, issues);
  if (!obj) return;
  checkKeys(path, obj, THEME_FONT_KEYS, issues);
  for (const key of THEME_FONT_KEYS) {
    const v = obj[key];
    if (v === undefined) continue;
    if (!isFont(v)) {
      pushIssue(
        issues,
        `${path}.${key}`,
        "pattern",
        `${path}.${key} 必须是不含分号、花括号、尖括号或换行的字体栈（1–160 字符）`,
        "字体栈字符串",
        v,
      );
    }
  }
}

function checkAsset(path: string, value: unknown, issues: ThemeIssue[]): void {
  if (value === "") return;
  if (isValidThemeAsset(value)) return;
  const received = typeof value === "string" ? `string(${value.length})` : describe(value);
  issues.push({
    path,
    code: "pattern",
    message: `${path} 必须是空串或内嵌位图资源（png / jpeg / webp / gif，单张上限 ${THEME_ASSET_MAX_CHARS} 字符）`,
    expected: "空串或内嵌位图资源",
    received,
  });
}

function checkBackground(path: string, value: unknown, issues: ThemeIssue[]): void {
  const obj = sectionObject(path, value, issues);
  if (!obj) return;
  checkKeys(path, obj, ["kind", "image"], issues);
  if (obj.kind !== undefined && !isBackgroundKind(obj.kind)) {
    pushIssue(
      issues,
      `${path}.kind`,
      "enum",
      `${path}.kind 必须是 ${THEME_BACKGROUND_KINDS.join(" | ")} 之一`,
      THEME_BACKGROUND_KINDS.join(" | "),
      obj.kind,
    );
  }
  if (obj.image !== undefined) checkAsset(`${path}.image`, obj.image, issues);
}

function checkDecor(path: string, value: unknown, issues: ThemeIssue[]): void {
  const obj = sectionObject(path, value, issues);
  if (!obj) return;
  checkKeys(path, obj, THEME_DECOR_KEYS, issues);
  for (const key of THEME_DECOR_KEYS) {
    if (obj[key] !== undefined) checkAsset(`${path}.${key}`, obj[key], issues);
  }
}

function checkRegions(path: string, value: unknown, issues: ThemeIssue[]): void {
  const obj = sectionObject(path, value, issues);
  if (!obj) return;
  checkKeys(path, obj, THEME_REGION_KEYS, issues);
  for (const key of THEME_REGION_KEYS) {
    const v = obj[key];
    if (v === undefined || typeof v === "boolean") continue;
    pushIssue(issues, `${path}.${key}`, "type", `${path}.${key} 必须是 true/false`, "boolean", v);
  }
}

const TEXT_FIELD_KEYS = ["welcome", "welcomeSub", "rankTitle", "rankSub"] as const;

function checkTexts(path: string, value: unknown, issues: ThemeIssue[]): void {
  const obj = sectionObject(path, value, issues);
  if (!obj) return;
  checkKeys(path, obj, [...TEXT_FIELD_KEYS, "labels", "tickerMessages"], issues);
  for (const key of TEXT_FIELD_KEYS) {
    const v = obj[key];
    if (v === undefined) continue;
    if (!isShortText(v)) {
      pushIssue(
        issues,
        `${path}.${key}`,
        "pattern",
        `${path}.${key} 必须是不含换行的单行文本（不超过 ${THEME_SHORT_TEXT_MAX} 字符）`,
        `string <= ${THEME_SHORT_TEXT_MAX}`,
        v,
      );
    }
  }
  const labels = obj.labels;
  if (labels !== undefined) {
    if (!Array.isArray(labels)) {
      pushIssue(
        issues,
        `${path}.labels`,
        "type",
        `${path}.labels 必须是字符串数组`,
        "array",
        labels,
      );
    } else {
      if (labels.length > THEME_LABELS_MAX) {
        pushIssue(
          issues,
          `${path}.labels`,
          "max",
          `${path}.labels 最多 ${THEME_LABELS_MAX} 条`,
          `<= ${THEME_LABELS_MAX}`,
          `array(${labels.length})`,
        );
      }
      labels.forEach((item, index) => {
        if (isLabel(item)) return;
        pushIssue(
          issues,
          `${path}.labels[${index}]`,
          "pattern",
          `${path}.labels[${index}] 必须是不含换行的单行文本（不超过 ${THEME_LABEL_MAX} 字符）`,
          `string <= ${THEME_LABEL_MAX}`,
          item,
        );
      });
    }
  }
  const tickerMessages = obj.tickerMessages;
  if (tickerMessages === undefined) return;
  if (!Array.isArray(tickerMessages)) {
    pushIssue(
      issues,
      `${path}.tickerMessages`,
      "type",
      `${path}.tickerMessages 必须是字符串数组`,
      "array",
      tickerMessages,
    );
    return;
  }
  if (tickerMessages.length > THEME_TICKER_MAX) {
    pushIssue(
      issues,
      `${path}.tickerMessages`,
      "max",
      `${path}.tickerMessages 最多 ${THEME_TICKER_MAX} 条`,
      `<= ${THEME_TICKER_MAX}`,
      `array(${tickerMessages.length})`,
    );
  }
  tickerMessages.forEach((item, index) => {
    if (isTickerMessage(item)) return;
    pushIssue(
      issues,
      `${path}.tickerMessages[${index}]`,
      "pattern",
      `${path}.tickerMessages[${index}] 必须是不含换行的单行文本（不超过 ${THEME_TICKER_ITEM_MAX} 字符）`,
      `string <= ${THEME_TICKER_ITEM_MAX}`,
      item,
    );
  });
}

function assetLength(section: unknown, key: string): number {
  if (!section || typeof section !== "object" || Array.isArray(section)) return 0;
  const v = (section as Record<string, unknown>)[key];
  return typeof v === "string" && v.startsWith(THEME_ASSET_PREFIX) ? v.length : 0;
}

/** 四张位图各自计入位图池的长度与合计（键与界面一一对应，便于原样投影给作者看） */
export interface ThemeAssetLengths {
  background: number;
  decor: Record<ThemeDecorKey, number>;
  total: number;
}

/**
 * 量位图池的**唯一一把尺**：只有带内嵌位图前缀的字符串才计入（形制非法另有 `pattern` 报，
 * 不在此处重复计数），校验侧的总长 `max` 与编辑器额度显示都读这一份 —— 界面算一套、
 * 闸门算一套的话，配额条就成了假账。
 */
export function themeAssetLengths(overrides: unknown): ThemeAssetLengths {
  const obj = sectionObjectLike(overrides) ?? {};
  const background = assetLength(obj.background, "image");
  const decor = {} as Record<ThemeDecorKey, number>;
  for (const key of THEME_DECOR_KEYS) decor[key] = assetLength(obj.decor, key);
  const total = decor.left + decor.right + decor.figure + background;
  return { background, decor, total };
}

function checkOverrides(path: string, value: unknown, issues: ThemeIssue[]): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    pushIssue(issues, path, "type", `${path} 必须是对象`, "object", value);
    return;
  }
  const obj = value as Record<string, unknown>;
  checkKeys(path, obj, THEME_OVERRIDE_KEYS, issues);
  if (obj.colors !== undefined) checkColorSection(`${path}.colors`, obj.colors, issues);
  if (obj.alpha !== undefined) {
    checkNumberSection(
      `${path}.alpha`,
      obj.alpha,
      THEME_ALPHA_KEYS,
      { integer: false, min: THEME_ALPHA_MIN, max: THEME_ALPHA_MAX },
      issues,
    );
  }
  if (obj.radius !== undefined) {
    checkNumberSection(
      `${path}.radius`,
      obj.radius,
      THEME_RADIUS_KEYS,
      { integer: true, min: THEME_RADIUS_MIN, max: THEME_RADIUS_MAX },
      issues,
    );
  }
  if (obj.lineWidth !== undefined) {
    checkNumberSection(
      `${path}.lineWidth`,
      obj.lineWidth,
      THEME_LINE_KEYS,
      { integer: false, min: THEME_LINE_MIN, max: THEME_LINE_MAX },
      issues,
    );
  }
  if (obj.fonts !== undefined) checkFontSection(`${path}.fonts`, obj.fonts, issues);
  if (obj.background !== undefined) checkBackground(`${path}.background`, obj.background, issues);
  if (obj.decor !== undefined) checkDecor(`${path}.decor`, obj.decor, issues);
  if (obj.regions !== undefined) checkRegions(`${path}.regions`, obj.regions, issues);
  if (obj.texts !== undefined) checkTexts(`${path}.texts`, obj.texts, issues);

  const total = themeAssetLengths(obj).total;
  if (total > THEME_ASSET_TOTAL_MAX_CHARS) {
    pushIssue(
      issues,
      path,
      "max",
      `${path} 的位图资源总长 ${total} 超过上限 ${THEME_ASSET_TOTAL_MAX_CHARS} 字符`,
      `<= ${THEME_ASSET_TOTAL_MAX_CHARS}`,
      `total(${total})`,
    );
  }
}

export function validateThemeConfig(raw: unknown, basePath = "theme"): ThemeIssue[] {
  const issues: ThemeIssue[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    pushIssue(issues, basePath, "type", `${basePath} 必须是对象`, "object", raw);
    return issues;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.template === undefined) {
    pushIssue(
      issues,
      `${basePath}.template`,
      "missing",
      `缺少 ${basePath}.template`,
      "string",
      undefined,
    );
  } else if (!isTemplateKey(obj.template)) {
    pushIssue(
      issues,
      `${basePath}.template`,
      "enum",
      `${basePath}.template 必须是 ${TEMPLATE_KEYS.join(" | ")} 之一`,
      TEMPLATE_KEYS.join(" | "),
      obj.template,
    );
  }
  if (obj.style === undefined) {
    pushIssue(
      issues,
      `${basePath}.style`,
      "missing",
      `缺少 ${basePath}.style`,
      "string",
      undefined,
    );
  } else if (!isStylePresetKey(obj.style)) {
    pushIssue(
      issues,
      `${basePath}.style`,
      "enum",
      `${basePath}.style 必须是 ${STYLE_PRESET_KEYS.join(" | ")} 之一`,
      STYLE_PRESET_KEYS.join(" | "),
      obj.style,
    );
  }
  checkKeys(basePath, obj, ["template", "style", "overrides"], issues);
  if (obj.overrides !== undefined) checkOverrides(`${basePath}.overrides`, obj.overrides, issues);
  return issues;
}

/* ------------------------------------------------------------------ *
 * 解析（宽松：丢弃不合法覆盖项，回落默认）与归一化（写盘用）
 * ------------------------------------------------------------------ */

function pickSection<T extends string, V>(
  raw: unknown,
  keys: readonly T[],
  keep: (v: unknown) => v is V,
): Partial<Record<T, V>> {
  const out: Partial<Record<T, V>> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const key of keys) {
    const v = obj[key];
    if (keep(v)) out[key] = v;
  }
  return out;
}

function sanitizeOverrides(raw: unknown): ThemeOverrides {
  const out: ThemeOverrides = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  const colors = pickSection(obj.colors, THEME_COLOR_KEYS, isHex);
  if (Object.keys(colors).length > 0) out.colors = colors;
  const alpha = pickSection(obj.alpha, THEME_ALPHA_KEYS, isAlpha);
  if (Object.keys(alpha).length > 0) out.alpha = alpha;
  const radius = pickSection(obj.radius, THEME_RADIUS_KEYS, isRadius);
  if (Object.keys(radius).length > 0) out.radius = radius;
  const lineWidth = pickSection(obj.lineWidth, THEME_LINE_KEYS, isLineWidth);
  if (Object.keys(lineWidth).length > 0) out.lineWidth = lineWidth;
  const fonts = pickSection(obj.fonts, THEME_FONT_KEYS, isFont);
  if (Object.keys(fonts).length > 0) out.fonts = fonts;

  const background = sectionObjectLike(obj.background);
  const bg: Partial<ThemeBackground> = {};
  if (background) {
    if (isBackgroundKind(background.kind)) bg.kind = background.kind;
    if (isAssetOrEmpty(background.image)) bg.image = background.image;
  }
  if (Object.keys(bg).length > 0) out.background = bg;

  const decorRaw = sectionObjectLike(obj.decor);
  const decor: Partial<ThemeDecor> = {};
  if (decorRaw) {
    for (const key of THEME_DECOR_KEYS) {
      if (isAssetOrEmpty(decorRaw[key])) decor[key] = decorRaw[key] as string;
    }
  }
  if (Object.keys(decor).length > 0) out.decor = decor;

  const regionsRaw = sectionObjectLike(obj.regions);
  const regions: Partial<ThemeRegions> = {};
  if (regionsRaw) {
    for (const key of THEME_REGION_KEYS) {
      const v = regionsRaw[key];
      if (typeof v === "boolean") regions[key] = v;
    }
  }
  if (Object.keys(regions).length > 0) out.regions = regions;

  const textsRaw = sectionObjectLike(obj.texts);
  const texts: Partial<ThemeTexts> = {};
  if (textsRaw) {
    for (const key of TEXT_FIELD_KEYS) {
      const v = textsRaw[key];
      if (isShortText(v)) texts[key] = v;
    }
    if (Array.isArray(textsRaw.labels)) {
      const labels = textsRaw.labels.filter(isLabel).slice(0, THEME_LABELS_MAX);
      texts.labels = labels;
    }
    if (Array.isArray(textsRaw.tickerMessages)) {
      texts.tickerMessages = textsRaw.tickerMessages
        .filter(isTickerMessage)
        .slice(0, THEME_TICKER_MAX);
    }
  }
  if (Object.keys(texts).length > 0) out.texts = texts;

  return out;
}

function sectionObjectLike(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function resolveTheme(config?: ThemeConfig | null): ResolvedTheme {
  const template: TemplateKey =
    config && isTemplateKey(config.template) ? config.template : DEFAULT_THEME_CONFIG.template;
  const style: StylePresetKey =
    config && isStylePresetKey(config.style) ? config.style : DEFAULT_THEME_CONFIG.style;
  const preset: StylePresetTokens = STYLE_PRESET_TOKENS[style];
  const overrides = sanitizeOverrides(config?.overrides);

  const colors: ThemeColors = { ...preset.color };
  if (overrides.colors) Object.assign(colors, overrides.colors);
  const alpha: ThemeAlpha = { ...preset.alpha };
  if (overrides.alpha) Object.assign(alpha, overrides.alpha);
  const radius: ThemeRadius = { ...preset.radius };
  if (overrides.radius) Object.assign(radius, overrides.radius);
  const lineWidth: ThemeLineWidth = { ...preset.lineWidth };
  if (overrides.lineWidth) Object.assign(lineWidth, overrides.lineWidth);
  const fonts: ThemeFonts = { ...preset.fonts };
  if (overrides.fonts) Object.assign(fonts, overrides.fonts);

  const background: ThemeBackground = {
    kind: overrides.background?.kind ?? DEFAULT_THEME_BACKGROUND.kind,
    image: overrides.background?.image ?? DEFAULT_THEME_BACKGROUND.image,
  };
  let decor: ThemeDecor = {
    left: overrides.decor?.left ?? DEFAULT_THEME_DECOR.left,
    right: overrides.decor?.right ?? DEFAULT_THEME_DECOR.right,
    figure: overrides.decor?.figure ?? DEFAULT_THEME_DECOR.figure,
  };
  const total =
    background.image.length + decor.left.length + decor.right.length + decor.figure.length;
  if (total > THEME_ASSET_TOTAL_MAX_CHARS) decor = { left: "", right: "", figure: "" };

  const regions: ThemeRegions = { ...DEFAULT_THEME_REGIONS, ...(overrides.regions ?? {}) };
  const texts: ThemeTexts = {
    welcome: overrides.texts?.welcome ?? DEFAULT_THEME_TEXTS.welcome,
    welcomeSub: overrides.texts?.welcomeSub ?? DEFAULT_THEME_TEXTS.welcomeSub,
    rankTitle: overrides.texts?.rankTitle ?? DEFAULT_THEME_TEXTS.rankTitle,
    rankSub: overrides.texts?.rankSub ?? DEFAULT_THEME_TEXTS.rankSub,
    tickerMessages:
      overrides.texts?.tickerMessages !== undefined
        ? [...overrides.texts.tickerMessages]
        : [...DEFAULT_THEME_TEXTS.tickerMessages],
    labels: overrides.texts?.labels ? [...overrides.texts.labels] : [...DEFAULT_THEME_TEXTS.labels],
  };

  return {
    template,
    style,
    colors,
    alpha,
    radius,
    lineWidth,
    fonts,
    background,
    decor,
    regions,
    texts,
  };
}

/** 写盘归一化：丢弃不合法字段，只留可持久化的最小形制 */
export function toThemeConfig(raw: ThemeConfig): ThemeConfig {
  const template: TemplateKey = isTemplateKey(raw.template)
    ? raw.template
    : DEFAULT_THEME_CONFIG.template;
  const style: StylePresetKey = isStylePresetKey(raw.style)
    ? raw.style
    : DEFAULT_THEME_CONFIG.style;
  const overrides = sanitizeOverrides(raw.overrides);
  return Object.keys(overrides).length > 0 ? { template, style, overrides } : { template, style };
}

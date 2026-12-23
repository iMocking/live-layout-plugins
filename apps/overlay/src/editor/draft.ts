/**
 * 主题编辑器的草稿模型（纯函数，Node 测试可直接调用）
 *
 * 草稿 = 预设 + 逐项覆盖（与落盘的 `ThemeConfig` 同形，只是 `overrides` 总是对象）。
 * 每个 `withXxx` 都是「合法才写入、不合法原样返回」：界面控件的取值范围可能随浏览器而变，
 * 但写进草稿的每个值都必须过一遍主题契约的同一套边界，保存前的 `validateThemeConfig`
 * 才不会因为一枚脏值拒掉整份草稿。
 *
 * 换风格预设会清空覆盖（「复制预设 → 修改 → 存成自定义主题」的起点是干净预设）；
 * 换版式模板保留覆盖（版式与风格正交，用户裁决③）。
 */
import {
  DEFAULT_THEME_CONFIG,
  THEME_ALPHA_KEYS,
  THEME_ALPHA_MAX,
  THEME_ALPHA_MIN,
  THEME_ASSET_MAX_CHARS,
  THEME_ASSET_TOTAL_MAX_CHARS,
  THEME_COLOR_KEYS,
  THEME_DECOR_KEYS,
  THEME_FONT_KEYS,
  THEME_FONT_PATTERN,
  THEME_HEX_PATTERN,
  THEME_LABEL_MAX,
  THEME_LABELS_MAX,
  THEME_LINE_KEYS,
  THEME_LINE_MAX,
  THEME_LINE_MIN,
  THEME_RADIUS_KEYS,
  THEME_RADIUS_MAX,
  THEME_RADIUS_MIN,
  THEME_REGION_KEYS,
  THEME_SHORT_TEXT_MAX,
  THEME_TICKER_ITEM_MAX,
  THEME_TICKER_MAX,
  isBackgroundKind,
  isValidThemeAsset,
  resolveTheme,
  themeAssetLengths,
  toThemeConfig,
} from "@soforge/live-layout-shared/theme";
import type {
  ResolvedTheme,
  StylePresetKey,
  TemplateKey,
  ThemeConfig,
  ThemeDecorKey,
  ThemeOverrides,
  ThemeRegionKey,
} from "@soforge/live-layout-shared/theme";

export interface ThemeDraft {
  template: TemplateKey;
  style: StylePresetKey;
  overrides: ThemeOverrides;
}

export type NumberSection = "alpha" | "radius" | "lineWidth";
export type TextFieldKey = "welcome" | "welcomeSub" | "rankTitle" | "rankSub";
export type FontKey = "display" | "body";
/** 立绘分组的键（左 / 右 / 形象站位）；沿用旧名以免界面各处再改一遍，键集与共享契约同源 */
export type DecorSide = ThemeDecorKey;

const NUMBER_KEYS: Readonly<Record<NumberSection, readonly string[]>> = {
  alpha: THEME_ALPHA_KEYS,
  radius: THEME_RADIUS_KEYS,
  lineWidth: THEME_LINE_KEYS,
};

const NUMBER_RANGE: Readonly<
  Record<NumberSection, { min: number; max: number; integer: boolean }>
> = {
  alpha: { min: THEME_ALPHA_MIN, max: THEME_ALPHA_MAX, integer: false },
  radius: { min: THEME_RADIUS_MIN, max: THEME_RADIUS_MAX, integer: true },
  lineWidth: { min: THEME_LINE_MIN, max: THEME_LINE_MAX, integer: false },
};

const TEXT_KEYS: readonly TextFieldKey[] = ["welcome", "welcomeSub", "rankTitle", "rankSub"];

export function draftFromConfig(config: ThemeConfig | null | undefined): ThemeDraft {
  const source: ThemeConfig = config ?? DEFAULT_THEME_CONFIG;
  const normalized = toThemeConfig({
    template: source.template,
    style: source.style,
    overrides: source.overrides,
  });
  return {
    template: normalized.template,
    style: normalized.style,
    overrides: structuredClone(normalized.overrides ?? {}),
  };
}

/** 草稿 → 落盘口径的配置（`toThemeConfig` 归一化；空覆盖不输出 overrides 键） */
export function draftConfig(draft: ThemeDraft): ThemeConfig {
  return toThemeConfig(draft);
}

/** 草稿 → 解析后的主题（预览渲染与控件回显读它） */
export function draftResolved(draft: ThemeDraft): ResolvedTheme {
  return resolveTheme(draftConfig(draft));
}

export function withTemplate(draft: ThemeDraft, template: TemplateKey): ThemeDraft {
  return { ...draft, template };
}

/** 换预设 = 清空覆盖（干净预设是自定义主题的起点） */
export function withPreset(draft: ThemeDraft, style: StylePresetKey): ThemeDraft {
  return { template: draft.template, style, overrides: {} };
}

export function withColor(draft: ThemeDraft, key: string, value: string): ThemeDraft {
  if (!(THEME_COLOR_KEYS as readonly string[]).includes(key)) return draft;
  if (!THEME_HEX_PATTERN.test(value)) return draft;
  return {
    ...draft,
    overrides: {
      ...draft.overrides,
      colors: { ...draft.overrides.colors, [key]: value },
    },
  };
}

export function withNumber(
  draft: ThemeDraft,
  section: NumberSection,
  key: string,
  value: number,
): ThemeDraft {
  if (!NUMBER_KEYS[section].includes(key)) return draft;
  if (typeof value !== "number" || !Number.isFinite(value)) return draft;
  const range = NUMBER_RANGE[section];
  const next = range.integer ? Math.round(value) : value;
  if (next < range.min || next > range.max) return draft;
  return {
    ...draft,
    overrides: {
      ...draft.overrides,
      [section]: {
        ...(draft.overrides[section] as Record<string, number> | undefined),
        [key]: next,
      },
    } as ThemeOverrides,
  };
}

export function withFont(draft: ThemeDraft, key: string, value: string): ThemeDraft {
  if (!(THEME_FONT_KEYS as readonly string[]).includes(key)) return draft;
  if (!THEME_FONT_PATTERN.test(value)) return draft;
  return {
    ...draft,
    overrides: { ...draft.overrides, fonts: { ...draft.overrides.fonts, [key]: value } },
  };
}

export function withRegion(draft: ThemeDraft, key: string, filled: boolean): ThemeDraft {
  if (!(THEME_REGION_KEYS as readonly string[]).includes(key)) return draft;
  if (typeof filled !== "boolean") return draft;
  return {
    ...draft,
    overrides: {
      ...draft.overrides,
      regions: { ...draft.overrides.regions, [key as ThemeRegionKey]: filled },
    },
  };
}

export function withText(draft: ThemeDraft, key: string, value: string): ThemeDraft {
  if (!(TEXT_KEYS as readonly string[]).includes(key)) return draft;
  if (value.length > THEME_SHORT_TEXT_MAX || /[\r\n]/.test(value)) return draft;
  return {
    ...draft,
    overrides: {
      ...draft.overrides,
      texts: { ...draft.overrides.texts, [key as TextFieldKey]: value },
    },
  };
}

export function withLabels(draft: ThemeDraft, labels: readonly string[]): ThemeDraft {
  if (labels.length > THEME_LABELS_MAX) return draft;
  const invalid = labels.some((label) => label.length > THEME_LABEL_MAX || /[\r\n]/.test(label));
  if (invalid) return draft;
  return {
    ...draft,
    overrides: {
      ...draft.overrides,
      texts: { ...draft.overrides.texts, labels: [...labels] },
    },
  };
}

export function withTickerMessages(
  draft: ThemeDraft,
  tickerMessages: readonly string[],
): ThemeDraft {
  if (tickerMessages.length > THEME_TICKER_MAX) return draft;
  const invalid = tickerMessages.some(
    (message) => message.length > THEME_TICKER_ITEM_MAX || /[\r\n]/.test(message),
  );
  if (invalid) return draft;
  return {
    ...draft,
    overrides: {
      ...draft.overrides,
      texts: { ...draft.overrides.texts, tickerMessages: [...tickerMessages] },
    },
  };
}

export function withBackgroundKind(draft: ThemeDraft, kind: string): ThemeDraft {
  if (!isBackgroundKind(kind)) return draft;
  return {
    ...draft,
    overrides: {
      ...draft.overrides,
      background: { ...draft.overrides.background, kind },
    },
  };
}

/** 背景图：空串 = 清除（若当前是 image 档回落 plain）；非空必须是合法的内嵌位图资源 */
export function withBackgroundImage(draft: ThemeDraft, image: string): ThemeDraft {
  if (image !== "" && !isValidThemeAsset(image)) return draft;
  const prev = draft.overrides.background ?? {};
  let kind = prev.kind;
  if (image !== "") kind = "image";
  else if (kind === "image") kind = "plain";
  const next: NonNullable<ThemeOverrides["background"]> = { ...prev, image };
  if (kind !== undefined) next.kind = kind;
  return { ...draft, overrides: { ...draft.overrides, background: next } };
}

export function withDecor(draft: ThemeDraft, side: DecorSide, asset: string): ThemeDraft {
  if (asset !== "" && !isValidThemeAsset(asset)) return draft;
  return {
    ...draft,
    overrides: { ...draft.overrides, decor: { ...draft.overrides.decor, [side]: asset } },
  };
}

/* ------------------------------------------------------------------ *
 * 编辑器外壳（DEC-75）用的派生纯函数：对照预设 / 归一化 / 差异 / 校验
 * ------------------------------------------------------------------ */

/** 校验问题的界面口径：`item` 只对列表项（labels / tickerMessages）出现 */
export interface DraftIssue {
  path: string;
  item?: number;
  msg: string;
}

export type DraftSection =
  "colors" | "metrics" | "alpha" | "fonts" | "media" | "content" | "regions";

const SCALAR_SECTIONS = ["colors", "alpha", "radius", "lineWidth", "fonts"] as const;
const TEXT_ORDER: readonly TextFieldKey[] = ["welcome", "welcomeSub", "rankTitle", "rankSub"];

/** 当前模板 + 风格的出厂基础解析（无任何逐项覆盖） */
export function baseResolved(template: TemplateKey, style: StylePresetKey): ResolvedTheme {
  return resolveTheme({ template, style });
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** 丢掉与基础值相等的覆盖项与空分组；空覆盖不输出 overrides 键 */
export function normalizeDraft(draft: ThemeDraft): ThemeDraft {
  const base = baseResolved(draft.template, draft.style);
  const src: ThemeOverrides = draft.overrides ?? {};
  const out: ThemeOverrides = {};
  for (const section of SCALAR_SECTIONS) {
    const part = src[section] as Record<string, unknown> | undefined;
    if (!part) continue;
    const basePart = base[section] as unknown as Record<string, unknown>;
    const keep: Record<string, unknown> = {};
    for (const key of Object.keys(part)) {
      if (part[key] !== undefined && part[key] !== basePart[key]) keep[key] = part[key];
    }
    if (Object.keys(keep).length > 0) Object.assign(out, { [section]: keep });
  }
  if (src.background) {
    const keep: NonNullable<ThemeOverrides["background"]> = {};
    if (src.background.kind !== undefined && src.background.kind !== base.background.kind) {
      keep.kind = src.background.kind;
    }
    if (src.background.image !== undefined && src.background.image !== base.background.image) {
      keep.image = src.background.image;
    }
    if (Object.keys(keep).length > 0) out.background = keep;
  }
  if (src.decor) {
    const keep: NonNullable<ThemeOverrides["decor"]> = {};
    for (const key of THEME_DECOR_KEYS) {
      const value = src.decor[key];
      if (value !== undefined && value !== base.decor[key]) keep[key] = value;
    }
    if (Object.keys(keep).length > 0) out.decor = keep;
  }
  if (src.regions) {
    const keep: NonNullable<ThemeOverrides["regions"]> = {};
    for (const key of THEME_REGION_KEYS) {
      const value = src.regions[key];
      if (value !== undefined && value !== base.regions[key]) keep[key] = value;
    }
    if (Object.keys(keep).length > 0) out.regions = keep;
  }
  if (src.texts) {
    const keep: NonNullable<ThemeOverrides["texts"]> = {};
    for (const key of TEXT_ORDER) {
      const value = src.texts[key];
      if (value !== undefined && value !== base.texts[key]) keep[key] = value;
    }
    if (src.texts.labels !== undefined && !sameList(src.texts.labels, base.texts.labels)) {
      keep.labels = [...src.texts.labels];
    }
    if (
      src.texts.tickerMessages !== undefined &&
      !sameList(src.texts.tickerMessages, base.texts.tickerMessages)
    ) {
      keep.tickerMessages = [...src.texts.tickerMessages];
    }
    if (Object.keys(keep).length > 0) out.texts = keep;
  }
  return { template: draft.template, style: draft.style, overrides: out };
}

/** 解析结果摊平成 `路径 → 值`（列表按 JSON 串比较） */
export function flattenResolved(r: ResolvedTheme): Record<string, string | number | boolean> {
  const m: Record<string, string | number | boolean> = {};
  for (const k of THEME_COLOR_KEYS) m[`colors.${k}`] = r.colors[k];
  for (const k of THEME_ALPHA_KEYS) m[`alpha.${k}`] = r.alpha[k];
  for (const k of THEME_RADIUS_KEYS) m[`radius.${k}`] = r.radius[k];
  for (const k of THEME_LINE_KEYS) m[`lineWidth.${k}`] = r.lineWidth[k];
  for (const k of THEME_FONT_KEYS) m[`fonts.${k}`] = r.fonts[k];
  m["background.kind"] = r.background.kind;
  m["background.image"] = r.background.image;
  m["decor.left"] = r.decor.left;
  m["decor.right"] = r.decor.right;
  m["decor.figure"] = r.decor.figure;
  for (const k of THEME_REGION_KEYS) m[`regions.${k}`] = r.regions[k];
  for (const k of TEXT_ORDER) m[`texts.${k}`] = r.texts[k];
  m["texts.labels"] = JSON.stringify(r.texts.labels);
  m["texts.tickerMessages"] = JSON.stringify(r.texts.tickerMessages);
  return m;
}

/** 两份解析结果之间值不同的路径清单（顺序跟随摊平表） */
export function diffPaths(a: ResolvedTheme, b: ResolvedTheme): string[] {
  const fa = flattenResolved(a);
  const fb = flattenResolved(b);
  const out: string[] = [];
  for (const key of Object.keys(fa)) {
    if (fa[key] !== fb[key]) out.push(key);
  }
  return out;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** 按路径写一条覆盖：不合法 / 未知路径原样返回（同一张边界表仍由各 `withXxx` 把守） */
export function setOverride(draft: ThemeDraft, path: string, value: unknown): ThemeDraft {
  const [section, key] = path.split(".");
  if (section === undefined || key === undefined) return draft;
  if (section === "colors" && typeof value === "string") return withColor(draft, key, value);
  if (section === "fonts" && typeof value === "string") return withFont(draft, key, value);
  if (
    (section === "alpha" || section === "radius" || section === "lineWidth") &&
    typeof value === "number"
  ) {
    return withNumber(draft, section, key, value);
  }
  if (section === "regions" && typeof value === "boolean") {
    return withRegion(draft, key, value);
  }
  if (section === "background") {
    if (key === "kind" && typeof value === "string") return withBackgroundKind(draft, value);
    if (key === "image" && typeof value === "string") return withBackgroundImage(draft, value);
    return draft;
  }
  if (section === "decor") {
    if (!(THEME_DECOR_KEYS as readonly string[]).includes(key)) return draft;
    if (typeof value !== "string") return draft;
    return withDecor(draft, key as ThemeDecorKey, value);
  }
  if (section === "texts") {
    if ((TEXT_KEYS as readonly string[]).includes(key)) {
      return typeof value === "string" ? withText(draft, key, value) : draft;
    }
    if (key === "labels" && isStringArray(value)) return withLabels(draft, value);
    if (key === "tickerMessages" && isStringArray(value)) return withTickerMessages(draft, value);
  }
  return draft;
}

/** 删一条覆盖（不可变）：键删空则删分组，分组删空则删 overrides */
export function clearOverride(draft: ThemeDraft, path: string): ThemeDraft {
  const [section, key] = path.split(".");
  if (section === undefined || key === undefined) return draft;
  const sec = draft.overrides[section as keyof ThemeOverrides] as
    Record<string, unknown> | undefined;
  if (!sec || !Object.prototype.hasOwnProperty.call(sec, key)) return draft;
  const nextSec: Record<string, unknown> = { ...sec };
  delete nextSec[key];
  const nextOverrides: ThemeOverrides = { ...draft.overrides };
  if (Object.keys(nextSec).length === 0) {
    delete (nextOverrides as Record<string, unknown>)[section];
  } else {
    Object.assign(nextOverrides, { [section]: nextSec });
  }
  return { ...draft, overrides: nextOverrides };
}

/** 覆盖路径归属的编辑分区（模板 / 预设不属于覆盖路径） */
export function sectionOfPath(path: string): DraftSection | null {
  if (path.startsWith("colors.")) return "colors";
  if (path.startsWith("radius.") || path.startsWith("lineWidth.")) return "metrics";
  if (path.startsWith("alpha.")) return "alpha";
  if (path.startsWith("fonts.")) return "fonts";
  if (path.startsWith("background.") || path.startsWith("decor.")) return "media";
  if (path.startsWith("texts.")) return "content";
  if (path.startsWith("regions.")) return "regions";
  return null;
}

/** 该覆盖路径在当前模板下是否可见（cyber 不显示周榜 / 标签 / 分区；classic 不显示滚动消息与形象站位） */
export function isVisiblePath(path: string, template: TemplateKey): boolean {
  if (template === "cyber") {
    return (
      path !== "texts.rankTitle" &&
      path !== "texts.rankSub" &&
      path !== "texts.labels" &&
      !path.startsWith("regions.")
    );
  }
  return path !== "texts.tickerMessages" && path !== "decor.figure";
}

/** 保存前的内容校验（必填文案 / 列表项非空 / 字体栈形制）；空数组＝可保存 */
export function validateDraft(draft: ThemeDraft): DraftIssue[] {
  const r = draftResolved(draft);
  const issues: DraftIssue[] = [];
  const need = (path: string, value: string, label: string): void => {
    if (value.trim() === "") issues.push({ path, msg: `${label}不能为空` });
  };
  need("texts.welcome", r.texts.welcome, "标题主文案");
  need("texts.welcomeSub", r.texts.welcomeSub, "标题副文案");
  if (r.template === "classic") {
    need("texts.rankTitle", r.texts.rankTitle, "周榜标题");
    need("texts.rankSub", r.texts.rankSub, "周榜副标题");
    r.texts.labels.forEach((label, i) => {
      if (label.trim() === "") {
        issues.push({ path: "texts.labels", item: i, msg: `第 ${i + 1} 枚标签为空` });
      }
    });
  } else {
    r.texts.tickerMessages.forEach((message, i) => {
      if (message.trim() === "") {
        issues.push({ path: "texts.tickerMessages", item: i, msg: `第 ${i + 1} 条滚动消息为空` });
      }
    });
  }
  for (const key of THEME_FONT_KEYS) {
    if (!THEME_FONT_PATTERN.test(r.fonts[key])) {
      issues.push({ path: `fonts.${key}`, msg: "字体栈为空或含非法字符（; { } < >）" });
    }
  }
  return issues;
}

/* ------------------------------------------------------------------ *
 * 位图池额度（DEC-78）
 * ------------------------------------------------------------------ */

/** 四张位图的路径：背景一枚 + 立绘分组按契约键集派生，不在此另列一份清单 */
export type AssetSlotPath = "background.image" | `decor.${ThemeDecorKey}`;

/** 池里一张位图的投影 */
export interface AssetQuotaRow {
  path: AssetSlotPath;
  label: string;
  chars: number;
  /** 当前版式是否真会渲染这一张。`classic` 不消费形象站位，但它照样占池 —— 二者必须分开说 */
  consumed: boolean;
}

/** 「背景 + 左右立绘 + 形象站位」共用那只未抬高的池（`THEME_ASSET_TOTAL_MAX_CHARS`） */
export interface AssetQuota {
  rows: AssetQuotaRow[];
  /** 四张合计，与 `validateThemeConfig` 总长 `max` 里那个数同一份来源 */
  total: number;
  limit: number;
  singleLimit: number;
  /** 还能写多少字符；已超为负数 */
  remaining: number;
  over: boolean;
  /** 占了池却不被当前版式渲染的字符数 */
  orphan: number;
}

const ASSET_LABELS: Readonly<Record<AssetSlotPath, string>> = {
  "background.image": "位图背景",
  "decor.left": "左侧立绘",
  "decor.right": "右侧立绘",
  "decor.figure": "虚拟形象",
};

/**
 * 把草稿的位图占用摊成界面可读的额度：上传前先看见「池还剩多少」，而不是等保存报一条
 * 总长 `max`、或更糟——保存成功却因超池被 `resolveTheme` 把三张贴图整体清空。
 * 读数走共享包的 `themeAssetLengths`（校验器用的同一把尺），编辑器不得自己另算一遍。
 */
export function assetQuota(draft: ThemeDraft): AssetQuota {
  const lens = themeAssetLengths(draft.overrides);
  const rows: AssetQuotaRow[] = [
    {
      path: "background.image",
      label: ASSET_LABELS["background.image"],
      chars: lens.background,
      consumed: true,
    },
    {
      path: "decor.left",
      label: ASSET_LABELS["decor.left"],
      chars: lens.decor.left,
      consumed: true,
    },
    {
      path: "decor.right",
      label: ASSET_LABELS["decor.right"],
      chars: lens.decor.right,
      consumed: true,
    },
    {
      path: "decor.figure",
      label: ASSET_LABELS["decor.figure"],
      chars: lens.decor.figure,
      consumed: draft.template !== "classic",
    },
  ];
  return {
    rows,
    total: lens.total,
    limit: THEME_ASSET_TOTAL_MAX_CHARS,
    singleLimit: THEME_ASSET_MAX_CHARS,
    remaining: THEME_ASSET_TOTAL_MAX_CHARS - lens.total,
    over: lens.total > THEME_ASSET_TOTAL_MAX_CHARS,
    orphan: rows.reduce((sum, row) => (row.consumed ? sum : sum + row.chars), 0),
  };
}

/** 千分位分组：不用 `toLocaleString`，区域设置会随浏览器变，界面与测试要的是同一串 */
export function groupChars(value: number): string {
  const digits = String(Math.abs(Math.trunc(value)));
  const groups: string[] = [];
  for (let i = 0; i < digits.length; i += 3) {
    groups.push(digits.slice(Math.max(0, digits.length - 3 - i), digits.length - i));
  }
  return (value < 0 ? "-" : "") + groups.reverse().join(",");
}

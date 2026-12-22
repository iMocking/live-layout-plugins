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
  THEME_COLOR_KEYS,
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
  toThemeConfig,
} from "@soforge/live-layout-shared/theme";
import type {
  ResolvedTheme,
  StylePresetKey,
  TemplateKey,
  ThemeConfig,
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
export type DecorSide = "left" | "right";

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

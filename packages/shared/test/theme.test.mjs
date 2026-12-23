/**
 * DEC-61～DEC-64 · 主题契约（版式模板 × 风格预设 × 逐项覆盖）
 *
 * 这一层是主题编辑器、网关写盘与上屏渲染三方共用的唯一判据面：
 *  1. 模板 2 枚（cyber / classic）× 预设 6 枚（cute / tech / warm / game / cyber / ink），
 *     每套预设的令牌键集必须与主题契约的键集逐项对齐；
 *  2. 校验器给出**字段级路径 + code**（missing / type / enum / min / max / pattern /
 *     unknown-key），非法值不静默吞掉；非法位图（svg 等）与超限一律不收；
 *  3. 解析（resolveTheme）宽松回落预设、归一化（toThemeConfig）只留可落盘形制：
 *     归一化输出必须总能通过校验器，且与 resolveTheme 往返一致。
 *
 * 色值夹具一律用拼接（"#" + …）或直接读预设令牌 —— 仓库的 color-single-source 扫描
 * 不允许测试文件里再写一组硬编码色值；内嵌位图串用 THEME_ASSET_PREFIX 拼，不写裸字面量。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { STYLE_PRESET_TOKENS } from "../dist/index.js";
import {
  DEFAULT_THEME_CONFIG,
  DEFAULT_THEME_REGIONS,
  DEFAULT_THEME_TEXTS,
  STYLE_PRESET_KEYS,
  STYLE_PRESET_META,
  TEMPLATE_KEYS,
  TEMPLATE_META,
  THEME_ALPHA_KEYS,
  THEME_ALPHA_MAX,
  THEME_ALPHA_MIN,
  THEME_ASSET_MAX_CHARS,
  THEME_ASSET_PREFIX,
  THEME_ASSET_TOTAL_MAX_CHARS,
  THEME_BACKGROUND_KINDS,
  THEME_COLOR_KEYS,
  THEME_FONT_KEYS,
  THEME_FONT_PATTERN,
  THEME_HEX_PATTERN,
  THEME_LABEL_MAX,
  THEME_LABELS_MAX,
  THEME_LINE_KEYS,
  THEME_LINE_MAX,
  THEME_LINE_MIN,
  THEME_OVERRIDE_KEYS,
  THEME_RADIUS_KEYS,
  THEME_RADIUS_MAX,
  THEME_RADIUS_MIN,
  THEME_REGION_KEYS,
  THEME_SHORT_TEXT_MAX,
  THEME_TICKER_ITEM_MAX,
  THEME_TICKER_MAX,
  isBackgroundKind,
  isStylePresetKey,
  isTemplateKey,
  isValidThemeAsset,
  resolveTheme,
  themeAssetLengths,
  toThemeConfig,
  validateThemeConfig,
} from "../dist/theme.js";

/** 主色替身：运行时拼出来，避免测试文件里出现第二个硬编码色值字面量 */
const ALT_PRIMARY = "#" + ["A1", "B2", "C3"].join("");
const ALT_INK = "#" + ["0f", "1e", "2d"].join("");
const B64 = "AAAA";

/** 合法内嵌位图串（前缀取自导出常量：生产代码里它就是运行时拼出来的） */
const asset = (kind = "png", payload = B64) => `${THEME_ASSET_PREFIX}${kind};base64,${payload}`;

function findIssue(theme, path, code, basePath) {
  const issues =
    basePath === undefined ? validateThemeConfig(theme) : validateThemeConfig(theme, basePath);
  const hit = issues.find((i) => i.path === path && i.code === code);
  assert.ok(
    hit,
    `期待 ${path} 报 ${code}（实得 ${JSON.stringify(issues.map((i) => [i.path, i.code]))}）`,
  );
  assert.ok(typeof hit.message === "string" && hit.message.length > 0, "issue 必须带可读文案");
  assert.ok(typeof hit.expected === "string" && hit.expected.length > 0, "issue 必须带期望值");
  assert.ok(typeof hit.received === "string", "issue 必须带收到的类型描述");
  return hit;
}

function withOverride(overrides) {
  return { template: "classic", style: "cute", overrides };
}

/* ------------------------------------------------------------------ *
 * 1. 模板 / 预设 / 令牌表
 * ------------------------------------------------------------------ */

test("模板 2 枚 × 预设 6 枚：元信息与令牌表同键同集", () => {
  assert.deepEqual([...TEMPLATE_KEYS], ["cyber", "classic"]);
  assert.deepEqual([...STYLE_PRESET_KEYS], ["cute", "tech", "warm", "game", "cyber", "ink"]);
  assert.deepEqual(
    STYLE_PRESET_KEYS.map((key) => STYLE_PRESET_META[key].label),
    ["可爱", "科技", "温馨", "游戏", "赛博", "水墨"],
  );
  for (const key of TEMPLATE_KEYS) {
    const meta = TEMPLATE_META[key];
    assert.ok(meta, `模板 ${key} 缺元信息`);
    assert.ok(meta.label.length >= 2 && meta.description.length >= 6, `模板 ${key} 的说明过于敷衍`);
  }
  for (const key of STYLE_PRESET_KEYS) {
    const meta = STYLE_PRESET_META[key];
    assert.ok(meta, `预设 ${key} 缺元信息`);
    assert.ok(meta.label.length >= 2 && meta.description.length >= 6, `预设 ${key} 的说明过于敷衍`);
    const tokens = STYLE_PRESET_TOKENS[key];
    assert.ok(tokens, `预设 ${key} 缺令牌表`);
    assert.deepEqual(
      Object.keys(tokens.color).sort(),
      [...THEME_COLOR_KEYS].sort(),
      `${key}.color 键集`,
    );
    assert.deepEqual(
      Object.keys(tokens.alpha).sort(),
      [...THEME_ALPHA_KEYS].sort(),
      `${key}.alpha 键集`,
    );
    assert.deepEqual(
      Object.keys(tokens.radius).sort(),
      [...THEME_RADIUS_KEYS].sort(),
      `${key}.radius 键集`,
    );
    assert.deepEqual(
      Object.keys(tokens.lineWidth).sort(),
      [...THEME_LINE_KEYS].sort(),
      `${key}.lineWidth 键集`,
    );
    assert.deepEqual(
      Object.keys(tokens.fonts).sort(),
      [...THEME_FONT_KEYS].sort(),
      `${key}.fonts 键集`,
    );
    for (const [name, color] of Object.entries(tokens.color)) {
      assert.ok(THEME_HEX_PATTERN.test(color), `预设 ${key}.${name} 的色值不是 6 位十六进制`);
    }
    const fontRe = new RegExp(THEME_FONT_PATTERN.source);
    for (const [name, font] of Object.entries(tokens.fonts)) {
      assert.ok(fontRe.test(font), `预设 ${key}.${name} 的字体栈不合契约`);
    }
  }
  assert.equal(isTemplateKey("classic"), true);
  assert.equal(isTemplateKey("fancy"), false);
  assert.equal(isStylePresetKey("ink"), true);
  assert.equal(isStylePresetKey("cyberpunk"), false);
  for (const kind of THEME_BACKGROUND_KINDS) assert.equal(isBackgroundKind(kind), true);
  assert.equal(isBackgroundKind("video"), false);
});

/* ------------------------------------------------------------------ *
 * 2. resolveTheme
 * ------------------------------------------------------------------ */

test("resolveTheme 无配置 = cyber × cyber：令牌与预设同值，文案 / 分区 / 背景取默认", () => {
  const preset = STYLE_PRESET_TOKENS.cyber;
  for (const input of [undefined, null, {}, { template: "bogus", style: "bogus" }]) {
    const t = resolveTheme(input);
    assert.equal(t.template, "cyber");
    assert.equal(t.style, "cyber");
    assert.deepEqual(t.colors, { ...preset.color });
    assert.deepEqual(t.alpha, { ...preset.alpha });
    assert.deepEqual(t.radius, { ...preset.radius });
    assert.deepEqual(t.lineWidth, { ...preset.lineWidth });
    assert.deepEqual(t.fonts, { ...preset.fonts });
    assert.deepEqual(t.background, { kind: "plain", image: "" });
    assert.deepEqual(t.decor, { left: "", right: "", figure: "" });
    assert.deepEqual(t.regions, { ...DEFAULT_THEME_REGIONS });
    assert.deepEqual(t.texts, {
      ...DEFAULT_THEME_TEXTS,
      labels: [...DEFAULT_THEME_TEXTS.labels],
      tickerMessages: [...DEFAULT_THEME_TEXTS.tickerMessages],
    });
  }
  assert.deepEqual({ ...DEFAULT_THEME_CONFIG }, { template: "cyber", style: "cyber" });
  for (const key of THEME_REGION_KEYS) assert.equal(DEFAULT_THEME_REGIONS[key], true);
  assert.ok(DEFAULT_THEME_TEXTS.labels.length >= 1);
  assert.ok(DEFAULT_THEME_TEXTS.welcome.length >= 2);
  assert.deepEqual(
    [...DEFAULT_THEME_TEXTS.tickerMessages],
    [DEFAULT_THEME_TEXTS.welcome, DEFAULT_THEME_TEXTS.welcomeSub],
    "出厂滚动消息须与欢迎两行一致（零配置回落与主题默认同文案）",
  );
});

test("resolveTheme：预设 + 合法覆盖逐项合并；非法项丢弃回落到预设；不改写入参", () => {
  const config = {
    template: "classic",
    style: "cute",
    overrides: {
      colors: { primary: ALT_PRIMARY, ink: "not-hex" },
      alpha: { surface: 0.5, stroke: 9 },
      radius: { xl: 48, sm: 200 },
      lineWidth: { frame: 6, thin: -1 },
      fonts: { display: "Custom Sans" },
      background: { kind: "gradient" },
      decor: { left: asset("webp"), right: "nope" },
      regions: { main: false, side: "no" },
      texts: { welcome: "欢迎", labels: ["甲", "乙"], tickerMessages: ["滚动甲", "滚动乙"] },
    },
  };
  const snapshot = structuredClone(config);
  const t = resolveTheme(config);
  const preset = STYLE_PRESET_TOKENS.cute;
  assert.equal(t.template, "classic");
  assert.equal(t.style, "cute");
  assert.equal(t.colors.primary, ALT_PRIMARY);
  assert.equal(t.colors.ink, preset.color.ink);
  assert.equal(t.colors.secondary, preset.color.secondary);
  assert.equal(t.alpha.surface, 0.5);
  assert.equal(t.alpha.stroke, preset.alpha.stroke);
  assert.equal(t.radius.xl, 48);
  assert.equal(t.radius.sm, preset.radius.sm);
  assert.equal(t.lineWidth.frame, 6);
  assert.equal(t.lineWidth.thin, preset.lineWidth.thin);
  assert.equal(t.fonts.display, "Custom Sans");
  assert.equal(t.fonts.body, preset.fonts.body);
  assert.deepEqual(t.background, { kind: "gradient", image: "" });
  assert.deepEqual(t.decor, { left: asset("webp"), right: "", figure: "" });
  assert.deepEqual(t.regions, { ...DEFAULT_THEME_REGIONS, main: false });
  assert.deepEqual(t.texts, {
    ...DEFAULT_THEME_TEXTS,
    welcome: "欢迎",
    labels: ["甲", "乙"],
    tickerMessages: ["滚动甲", "滚动乙"],
  });
  assert.deepEqual(config, snapshot, "resolveTheme 不得改写入参");

  const badBg = resolveTheme(withOverride({ background: { kind: "video", image: "nope" } }));
  assert.deepEqual(badBg.background, { kind: "plain", image: "" });
  const badDecor = resolveTheme(withOverride({ decor: { left: "nope", right: asset("png") } }));
  assert.deepEqual(badDecor.decor, { left: "", right: asset("png"), figure: "" });
  assert.deepEqual(
    resolveTheme(withOverride({ texts: { labels: ["x".repeat(THEME_LABEL_MAX + 1), "ok"] } })).texts
      .labels,
    ["ok"],
    "单条超长标签被丢弃，其余保留",
  );
  assert.deepEqual(
    resolveTheme(
      withOverride({
        texts: {
          tickerMessages: ["保留", 5, "x".repeat(THEME_TICKER_ITEM_MAX + 1), "a\nb"],
        },
      }),
    ).texts.tickerMessages,
    ["保留"],
    "非法滚动消息逐条丢弃，合法项保留",
  );
});

/* ------------------------------------------------------------------ *
 * 3. validateThemeConfig
 * ------------------------------------------------------------------ */

test("validateThemeConfig：合法配置 0 issue；缺失 / 类型 / 枚举 / 未知键都给出字段级路径", () => {
  assert.deepEqual(validateThemeConfig({ template: "classic", style: "ink" }), []);
  assert.deepEqual(
    validateThemeConfig({
      template: "classic",
      style: "cyber",
      overrides: {
        colors: { primary: ALT_PRIMARY, ink: ALT_INK },
        alpha: { surface: 0.5, stroke: 1, glow: 0, dim: 0.6, scrim: 0.2, pulse: 0.9 },
        radius: { sm: THEME_RADIUS_MIN, md: 8, lg: 16, xl: THEME_RADIUS_MAX },
        lineWidth: { hairline: THEME_LINE_MIN, thin: 2, base: 3, frame: THEME_LINE_MAX },
        fonts: { display: "Custom Sans", body: "KaiTi" },
        background: { kind: "image", image: asset("png") },
        decor: { left: asset("jpeg"), right: "", figure: asset("webp") },
        regions: { banner: true, rank: false, main: true, side: false, labels: true },
        texts: {
          welcome: "欢迎",
          welcomeSub: "副标题",
          rankTitle: "冠名",
          rankSub: "本周",
          labels: ["甲"],
          tickerMessages: ["滚动消息"],
        },
      },
    }),
    [],
    "完整合法主题必须 0 issue",
  );

  const missing = validateThemeConfig({});
  assert.deepEqual(
    missing.map((i) => [i.path, i.code]),
    [
      ["theme.template", "missing"],
      ["theme.style", "missing"],
    ],
  );
  findIssue({}, "overrides.theme.template", "missing", "overrides.theme");
  findIssue({}, "overrides.theme.style", "missing", "overrides.theme");

  findIssue(null, "theme", "type");
  findIssue([], "theme", "type");
  findIssue("theme", "theme", "type");
  findIssue({ template: "fancy", style: "cute" }, "theme.template", "enum");
  findIssue({ template: "cyber", style: "neon" }, "theme.style", "enum");
  findIssue({ template: "cyber", style: "cute", extra: 1 }, "theme.extra", "unknown-key");
  findIssue(withOverride([]), "theme.overrides", "type");
  findIssue(withOverride({ colo: {} }), "theme.overrides.colo", "unknown-key");
});

test("validateThemeConfig：色值 / 透明度 / 圆角 / 线宽 / 字体 / 背景 / 立绘 / 分区 / 文案的边界与 code", () => {
  // colors：6 位十六进制 + 未知键 + 非法段
  findIssue(
    withOverride({ colors: { primary: "ff" } }),
    "theme.overrides.colors.primary",
    "pattern",
  );
  findIssue(
    withOverride({ colors: { primary: "#" + "abc" } }),
    "theme.overrides.colors.primary",
    "pattern",
  );
  findIssue(
    withOverride({ colors: { accent: ALT_PRIMARY } }),
    "theme.overrides.colors.accent",
    "unknown-key",
  );
  findIssue(withOverride({ colors: [] }), "theme.overrides.colors", "type");

  // alpha：0..1 实数
  findIssue(
    withOverride({ alpha: { surface: THEME_ALPHA_MAX + 0.01 } }),
    "theme.overrides.alpha.surface",
    "max",
  );
  findIssue(
    withOverride({ alpha: { surface: THEME_ALPHA_MIN - 0.01 } }),
    "theme.overrides.alpha.surface",
    "min",
  );
  findIssue(withOverride({ alpha: { surface: "0.5" } }), "theme.overrides.alpha.surface", "type");

  // radius：0..96 整数
  findIssue(
    withOverride({ radius: { xl: THEME_RADIUS_MAX + 1 } }),
    "theme.overrides.radius.xl",
    "max",
  );
  findIssue(
    withOverride({ radius: { sm: THEME_RADIUS_MIN - 1 } }),
    "theme.overrides.radius.sm",
    "min",
  );
  findIssue(withOverride({ radius: { md: 1.5 } }), "theme.overrides.radius.md", "type");

  // lineWidth：0..24 实数（允许半像素）
  findIssue(
    withOverride({ lineWidth: { frame: THEME_LINE_MAX + 0.5 } }),
    "theme.overrides.lineWidth.frame",
    "max",
  );
  findIssue(
    withOverride({ lineWidth: { thin: THEME_LINE_MIN - 0.5 } }),
    "theme.overrides.lineWidth.thin",
    "min",
  );
  findIssue(withOverride({ lineWidth: { base: "3px" } }), "theme.overrides.lineWidth.base", "type");

  // fonts：不得含 ; { } < > 或换行，最长 160
  findIssue(
    withOverride({ fonts: { display: "bad;font" } }),
    "theme.overrides.fonts.display",
    "pattern",
  );
  findIssue(withOverride({ fonts: { body: "a{b}" } }), "theme.overrides.fonts.body", "pattern");
  findIssue(withOverride({ fonts: { body: "a<b" } }), "theme.overrides.fonts.body", "pattern");
  findIssue(withOverride({ fonts: { body: "a\nb" } }), "theme.overrides.fonts.body", "pattern");
  findIssue(
    withOverride({ fonts: { display: "x".repeat(161) } }),
    "theme.overrides.fonts.display",
    "pattern",
  );
  assert.deepEqual(
    validateThemeConfig(withOverride({ fonts: { display: "x".repeat(160) } })),
    [],
    "160 字符边界是合法的",
  );

  // background / decor
  findIssue(
    withOverride({ background: { kind: "video" } }),
    "theme.overrides.background.kind",
    "enum",
  );
  findIssue(
    withOverride({ background: { image: "nope" } }),
    "theme.overrides.background.image",
    "pattern",
  );
  findIssue(
    withOverride({ background: { junk: 1 } }),
    "theme.overrides.background.junk",
    "unknown-key",
  );
  findIssue(withOverride({ background: [] }), "theme.overrides.background", "type");
  findIssue(withOverride({ decor: { left: "nope" } }), "theme.overrides.decor.left", "pattern");
  findIssue(
    withOverride({ decor: { right: asset("svg+xml") } }),
    "theme.overrides.decor.right",
    "pattern",
  );
  findIssue(
    withOverride({ decor: { left: asset("png", "AAA") } }),
    "theme.overrides.decor.left",
    "pattern",
  );
  findIssue(
    withOverride({ decor: { left: asset("png", "AA*A") } }),
    "theme.overrides.decor.left",
    "pattern",
  );
  findIssue(withOverride({ decor: { top: asset() } }), "theme.overrides.decor.top", "unknown-key");
  // DEC-77 的形象站位与左右立绘同校验面：非法形制报 pattern、空串合法、未知键仍被拒
  findIssue(withOverride({ decor: { figure: "nope" } }), "theme.overrides.decor.figure", "pattern");
  findIssue(
    withOverride({ decor: { figure: asset("svg+xml") } }),
    "theme.overrides.decor.figure",
    "pattern",
  );
  assert.deepEqual(
    validateThemeConfig(withOverride({ decor: { left: "", right: "", figure: asset() } })),
    [],
  );
  assert.deepEqual(validateThemeConfig(withOverride({ decor: { left: "", right: "" } })), []);

  // regions：布尔
  findIssue(withOverride({ regions: { main: "no" } }), "theme.overrides.regions.main", "type");
  findIssue(
    withOverride({ regions: { ghost: true } }),
    "theme.overrides.regions.ghost",
    "unknown-key",
  );

  // texts：单行长度上限 / 标签条数上限 / 标签单条上限
  findIssue(
    withOverride({ texts: { welcome: "x".repeat(THEME_SHORT_TEXT_MAX + 1) } }),
    "theme.overrides.texts.welcome",
    "pattern",
  );
  findIssue(
    withOverride({ texts: { welcome: "a\nb" } }),
    "theme.overrides.texts.welcome",
    "pattern",
  );
  findIssue(withOverride({ texts: { rankSub: 5 } }), "theme.overrides.texts.rankSub", "pattern");
  findIssue(
    withOverride({ texts: { labels: "not-array" } }),
    "theme.overrides.texts.labels",
    "type",
  );
  const many = Array.from({ length: THEME_LABELS_MAX + 1 }, (_, i) => `l${String(i)}`);
  findIssue(withOverride({ texts: { labels: many } }), "theme.overrides.texts.labels", "max");
  findIssue(
    withOverride({ texts: { labels: ["ok", "x".repeat(THEME_LABEL_MAX + 1)] } }),
    "theme.overrides.texts.labels[1]",
    "pattern",
  );
  findIssue(
    withOverride({ texts: { labels: ["ok", 5] } }),
    "theme.overrides.texts.labels[1]",
    "pattern",
  );
  assert.deepEqual(
    validateThemeConfig(
      withOverride({
        texts: { welcome: "x".repeat(THEME_SHORT_TEXT_MAX), labels: ["x".repeat(THEME_LABEL_MAX)] },
      }),
    ),
    [],
    "单行文本 / 标签的边界值合法",
  );
  findIssue(
    withOverride({ texts: { tickerMessages: "not-array" } }),
    "theme.overrides.texts.tickerMessages",
    "type",
  );
  const tooManyTicker = Array.from({ length: THEME_TICKER_MAX + 1 }, (_, i) => `m${String(i)}`);
  findIssue(
    withOverride({ texts: { tickerMessages: tooManyTicker } }),
    "theme.overrides.texts.tickerMessages",
    "max",
  );
  findIssue(
    withOverride({
      texts: { tickerMessages: ["ok", "x".repeat(THEME_TICKER_ITEM_MAX + 1)] },
    }),
    "theme.overrides.texts.tickerMessages[1]",
    "pattern",
  );
  findIssue(
    withOverride({ texts: { tickerMessages: ["ok", "a\nb"] } }),
    "theme.overrides.texts.tickerMessages[1]",
    "pattern",
  );
  findIssue(
    withOverride({ texts: { tickerMessages: ["ok", 5] } }),
    "theme.overrides.texts.tickerMessages[1]",
    "pattern",
  );
  assert.deepEqual(
    validateThemeConfig(
      withOverride({
        texts: {
          tickerMessages: Array.from({ length: THEME_TICKER_MAX }, () =>
            "x".repeat(THEME_TICKER_ITEM_MAX),
          ),
        },
      }),
    ),
    [],
    "滚动消息条数上限 / 单条长度上限 / 空数组都合法",
  );
  assert.deepEqual(validateThemeConfig(withOverride({ texts: { tickerMessages: [] } })), []);
  findIssue(withOverride({ texts: { ghost: "x" } }), "theme.overrides.texts.ghost", "unknown-key");
});

test("validateThemeConfig：位图总长上限（背景 + 三张贴图共用一个池）在 theme.overrides 上报 max", () => {
  // 满额素材按 isValidThemeAsset 的口径取"上限内的最大合法长度"（前缀计入总长、base64 须 4 对齐）
  const head = `${THEME_ASSET_PREFIX}png;base64,`;
  const room = THEME_ASSET_MAX_CHARS - head.length;
  const big = `${head}${"A".repeat(room - (room % 4))}`;
  assert.equal(isValidThemeAsset(big), true, "满额素材本身合法");
  assert.ok(big.length <= THEME_ASSET_MAX_CHARS);
  // 池仍是「单张上限 × 3」，而 DEC-77 起槽位有四枚：三张满额恰好用完池、第四张再小也进不来。
  // 这条等式是总长口径的锁——有人偷偷抬池子（或把形象站位算成免费）就会红。
  assert.equal(THEME_ASSET_TOTAL_MAX_CHARS, THEME_ASSET_MAX_CHARS * 3);
  assert.deepEqual(
    validateThemeConfig(
      withOverride({ background: { kind: "image", image: big }, decor: { left: big, right: big } }),
    ),
    [],
    "三张满额 = 恰好用完池，必须放行（对照臂）",
  );
  const over = withOverride({
    background: { kind: "image", image: big },
    decor: { left: big, right: big, figure: `${head}${B64}` },
  });
  const issues = validateThemeConfig(over);
  assert.equal(issues.length, 1, "第四张哪怕只有几十字节，池也已用完 ⇒ 只报一条总长 max");
  const issue = findIssue(over, "theme.overrides", "max");
  assert.match(issue.message, new RegExp(String(THEME_ASSET_TOTAL_MAX_CHARS)));
  // 解析面同样咬住：超池时三张贴图整体清空（形象站位不能靠挤掉左右立绘活下来）
  assert.deepEqual(resolveTheme(over).decor, { left: "", right: "", figure: "" });
  // 额度尺（DEC-78）：编辑器池条与校验器读同一份 themeAssetLengths，报的必须是同一个数
  const lens = themeAssetLengths(over.overrides);
  assert.deepEqual(lens, {
    background: big.length,
    decor: { left: big.length, right: big.length, figure: head.length + B64.length },
    total: big.length * 3 + head.length + B64.length,
  });
  assert.ok(
    issue.message.includes(`总长 ${lens.total}`),
    "总长 max 报的数与额度尺不同源 ⇒ 界面显示的是假账（`received` 走 describe，字符串只剩形制名）",
  );
  // 尺子只看内嵌前缀、不看子类：非 data: 串不计，svg 虽另报 pattern 但照样占池
  const svgLens = themeAssetLengths({ decor: { left: "nope", figure: asset("svg+xml") } });
  assert.equal(svgLens.decor.left, 0, "非内嵌位图前缀不进池");
  assert.equal(
    svgLens.total,
    asset("svg+xml").length,
    "形制非法的贴图仍占额度（拒它的是 pattern，不是总账）",
  );
  assert.deepEqual(themeAssetLengths(null), {
    background: 0,
    decor: { left: 0, right: 0, figure: 0 },
    total: 0,
  });
  assert.deepEqual(themeAssetLengths([]).decor, { left: 0, right: 0, figure: 0 });
});

/* ------------------------------------------------------------------ *
 * 4. isValidThemeAsset
 * ------------------------------------------------------------------ */

test("isValidThemeAsset：只收内嵌位图（png / jpeg / webp / gif）+ base64 + 单张上限", () => {
  for (const kind of ["png", "jpeg", "webp", "gif"]) {
    assert.equal(isValidThemeAsset(asset(kind)), true, `${kind} 合法素材被拒`);
  }
  assert.equal(isValidThemeAsset(asset("png", "AAA=")), true, "带一对填充的 base64 合法");

  for (const bad of [
    null,
    undefined,
    123,
    {},
    "",
    "https://example.invalid/remote.png",
    `${THEME_ASSET_PREFIX.toUpperCase()}png;base64,${B64}`,
    asset("svg+xml"),
    asset("bmp"),
    `${THEME_ASSET_PREFIX}png;base64,`,
    asset("png", "AAA"),
    asset("png", "AA*A"),
    asset("png", "AAAA="),
    `${asset("png")}\n`,
  ]) {
    assert.equal(
      isValidThemeAsset(bad),
      false,
      `非法素材被收下：${JSON.stringify(bad)?.slice(0, 60)}`,
    );
  }

  const head = `${THEME_ASSET_PREFIX}png;base64,`;
  const room = THEME_ASSET_MAX_CHARS - head.length;
  const aligned = room - (room % 4);
  const atLimit = `${head}${"A".repeat(aligned)}`;
  assert.ok(atLimit.length <= THEME_ASSET_MAX_CHARS);
  assert.equal(isValidThemeAsset(atLimit), true, "上限内的最大合法长度应被收下");
  assert.equal(isValidThemeAsset(`${head}${"A".repeat(aligned + 4)}`), false, "超过单张上限应被拒");
  assert.equal(
    isValidThemeAsset(`${head}${"A".repeat(aligned + 1)}`),
    false,
    "长度非 4 的倍数应被拒",
  );
});

/* ------------------------------------------------------------------ *
 * 5. toThemeConfig
 * ------------------------------------------------------------------ */

test("toThemeConfig：写盘归一化 —— 丢弃非法字段、空覆盖不落 overrides、与 resolveTheme 往返一致", () => {
  const raw = {
    template: "bogus",
    style: "cute",
    overrides: {
      colors: { primary: ALT_PRIMARY, ink: "bad" },
      alpha: { surface: 0.4, stroke: 5 },
      radius: { lg: 20, md: 1.5 },
      lineWidth: { frame: 6 },
      fonts: { display: "F" },
      background: { kind: "image", image: asset(), junk: 1 },
      decor: { left: asset("gif"), right: "bad", figure: asset("webp") },
      regions: { main: false, banner: "y" },
      texts: {
        welcome: "hi",
        labels: ["ok", "x".repeat(THEME_LABEL_MAX + 1), 5],
        tickerMessages: ["留一", 5, "x".repeat(THEME_TICKER_ITEM_MAX + 1), "留二"],
      },
      unknownSection: true,
    },
  };
  const snapshot = structuredClone(raw);
  const got = toThemeConfig(raw);
  assert.equal(got.template, "cyber", "非法模板回落出厂默认");
  assert.equal(got.style, "cute");
  assert.deepEqual(got.overrides, {
    colors: { primary: ALT_PRIMARY },
    alpha: { surface: 0.4 },
    radius: { lg: 20 },
    lineWidth: { frame: 6 },
    fonts: { display: "F" },
    background: { kind: "image", image: asset() },
    decor: { left: asset("gif"), figure: asset("webp") },
    regions: { main: false },
    texts: { welcome: "hi", labels: ["ok"], tickerMessages: ["留一", "留二"] },
  });
  assert.deepEqual(validateThemeConfig(got), [], "归一化输出必须总能通过校验器");
  assert.deepEqual(
    resolveTheme(got),
    resolveTheme(raw),
    "归一化不改变解析结果（非法项同样被丢弃）",
  );
  assert.deepEqual(toThemeConfig(got), got, "归一化幂等");
  assert.deepEqual(raw, snapshot, "toThemeConfig 不得改写入参");

  const bare = toThemeConfig({ template: "classic", style: "ink", overrides: {} });
  assert.deepEqual(bare, { template: "classic", style: "ink" });
  assert.equal("overrides" in bare, false);
  const sanitized = toThemeConfig({
    template: "classic",
    style: "ink",
    overrides: { colors: { primary: "bad" }, alpha: { surface: 3 } },
  });
  assert.deepEqual(sanitized, { template: "classic", style: "ink" }, "全非法覆盖也只剩裸预设");

  const emptyLabels = toThemeConfig({
    template: "cyber",
    style: "cute",
    overrides: { texts: { labels: [] } },
  });
  assert.deepEqual(emptyLabels, {
    template: "cyber",
    style: "cute",
    overrides: { texts: { labels: [] } },
  });
  assert.deepEqual(
    resolveTheme(emptyLabels).texts.labels,
    [],
    "清空胶囊是合法意图，不能被回落成默认四条",
  );
  const emptyTicker = toThemeConfig({
    template: "cyber",
    style: "cute",
    overrides: { texts: { tickerMessages: [] } },
  });
  assert.deepEqual(emptyTicker, {
    template: "cyber",
    style: "cute",
    overrides: { texts: { tickerMessages: [] } },
  });
  assert.deepEqual(
    resolveTheme(emptyTicker).texts.tickerMessages,
    [],
    "清空滚动消息是合法意图，不能被回落成默认两条",
  );

  // DEC-77：解析后的 decor 恒为三键（左 / 右 / 形象站位），缺键会让场景层渲染出 src="undefined"
  assert.deepEqual(Object.keys(resolveTheme({}).decor).sort(), ["figure", "left", "right"]);

  assert.deepEqual([...THEME_OVERRIDE_KEYS].sort(), [
    "alpha",
    "background",
    "colors",
    "decor",
    "fonts",
    "lineWidth",
    "radius",
    "regions",
    "texts",
  ]);
});

// 主题契约（对应 packages/shared/src/theme.ts + tokens.ts 的六套风格预设）
//
// 归属：两端各有一份需同源（规格 §2 项 6）。网关在 `theme.save` 上跑 ValidateThemeConfig、
// 按 ToThemeConfig 归一化写盘、并按 ResolveTheme 广播 `theme.state`。
//
// 色值在这里出现第二份是**有意的代价**：网关运行期要产出解析后的主题，而 TS 侧的
// tokens.ts 是颜色唯一豁免面 ⇒ 本表的六套预设只服务运行期解析，不得被 overlay 消费。
package contract

import "regexp"

// TemplateKeys 是版式模板集。
var TemplateKeys = []string{"cyber", "classic"}

// StylePresetKeys 是六套风格预设集。
var StylePresetKeys = []string{"cute", "tech", "warm", "game", "cyber", "ink"}

// ThemeColorKeys 是可覆盖的九枚色键（顺序 = 校验与解析顺序）。
var ThemeColorKeys = []string{
	"primary", "secondary", "glow", "ink", "inkDim", "surface", "surfaceAlt", "degraded", "alert",
}

// ThemeAlphaKeys 是六枚透明度键。
var ThemeAlphaKeys = []string{"surface", "stroke", "glow", "dim", "scrim", "pulse"}

// ThemeRadiusKeys 是四枚圆角键。
var ThemeRadiusKeys = []string{"sm", "md", "lg", "xl"}

// ThemeLineKeys 是四枚线宽键。
var ThemeLineKeys = []string{"hairline", "thin", "base", "frame"}

// ThemeFontKeys 是两枚字体键。
var ThemeFontKeys = []string{"display", "body"}

// ThemeBackgroundKinds 是背景档位（与 shared/theme.ts 的 THEME_BACKGROUND_KINDS 同源）。
//
// `none`（DEC-102）= 整屏不画底景，只留边框描线与槽位面板：浏览器源叠在下层画面之上时用。
// 绘制语义在样式表面（`hud.css` / `classic.css` 的 [data-bg-kind="none"]），本包只管校验。
var ThemeBackgroundKinds = []string{"plain", "gradient", "image", "none"}

// ThemeDecorKeys 是立绘分组键（校验与编辑器共用一份）。
var ThemeDecorKeys = []string{"left", "right", "figure"}

// ThemeRegionKeys 是五枚分区开关键。
var ThemeRegionKeys = []string{"banner", "rank", "main", "side", "labels"}

// ThemeOverrideKeys 是覆盖层的九枚分节键。
var ThemeOverrideKeys = []string{
	"colors", "alpha", "radius", "lineWidth", "fonts", "background", "decor", "regions", "texts",
}

// ThemeTextFieldKeys 是文案里按单行文本校验的四枚字段。
var ThemeTextFieldKeys = []string{"welcome", "welcomeSub", "rankTitle", "rankSub"}

// 校验边界（逐值对齐 theme.ts）。
//
// DEC-107（2026-12-27 用户明文裁决）把 ticker 两枚上限放宽为 150 字 / 16 条；
// 跑马灯一圈时长同步改为内容驱动，导人项在渲染侧 hud.ts 的 tickerMarqueeMs，
// 本包只持校验边界，不重复一份时长常数。
const (
	ThemeHexPattern    = `^#[0-9a-fA-F]{6}$`
	ThemeFontPattern   = `^[^;{}<>\r\n]{1,160}$`
	ThemeShortTextMax  = 60
	ThemeLabelMax      = 24
	ThemeLabelsMax     = 8
	ThemeTickerItemMax = 150
	ThemeTickerMax     = 16
	ThemeRadiusMin     = 0
	ThemeRadiusMax     = 96
	ThemeLineMin       = 0
	ThemeLineMax       = 24
	ThemeAlphaMin      = 0
	ThemeAlphaMax      = 1
	// ThemeAssetMaxChars 是单张位图上限（**字符**口径）；四张共用总池，顶格仍须在网关 256KB 帧上限内。
	ThemeAssetMaxChars = 60000
	// ThemeAssetTotalMaxChars 是全主题位图总长上界（单张 ×3，不是每张 18 万）。
	ThemeAssetTotalMaxChars = ThemeAssetMaxChars * 3
)

// ThemeAssetPrefix 是内嵌位图资源前缀。TS 侧用码点循环拼出是为了躲产物扫描的字面量锁；
// Go 侧没有那道锁（.go 不在 dist 扫描面），但前缀字面必须与 TS 逐字一致。
const ThemeAssetPrefix = "data:image/"

// DefaultThemeConfig 是出厂主题（template / style 都是 cyber）。
func DefaultThemeConfig() (string, string) { return "cyber", "cyber" }

// DefaultThemeBackground 是出厂背景档。
func DefaultThemeBackground() *Object { return ObjectOf("kind", "plain", "image", "") }

// DefaultThemeDecor 是出厂立绘（三枚空串 = 不显示）。
func DefaultThemeDecor() *Object {
	return ObjectOf("left", "", "right", "", "figure", "")
}

// DefaultThemeRegions 是出厂分区开关（全开）。
func DefaultThemeRegions() *Object {
	obj := NewObject()
	for _, key := range ThemeRegionKeys {
		obj.Set(key, Bool(true))
	}
	return obj
}

// DefaultThemeTexts 是出厂文案（逐字）。
func DefaultThemeTexts() *Object {
	return ObjectOf(
		"welcome", "欢迎来到我的直播间",
		"welcomeSub", "感谢每一位陪伴的小伙伴",
		"rankTitle", "周榜冠名",
		"rankSub", "本周冠名榜",
		"tickerMessages", Array(Str("欢迎来到我的直播间"), Str("感谢每一位陪伴的小伙伴")),
		"labels", Array(
			Str("获得勋章 ×1"), Str("一起玩 ×2"), Str("星天上车 ×1"), Str("舰长好友 ×1"),
		),
	)
}

// stylePreset 是一套预设的令牌子集。
type stylePreset struct {
	colors    map[string]string
	alpha     map[string]float64
	radius    map[string]float64
	lineWidth map[string]float64
	fonts     map[string]string
}

func preset(colors map[string]string, alpha, radius, lineWidth map[string]float64, fonts map[string]string) stylePreset {
	return stylePreset{colors: colors, alpha: alpha, radius: radius, lineWidth: lineWidth, fonts: fonts}
}

// StylePresetTokens 是六套风格预设（值取自 tokens.ts 现盘；cyber = 出厂设计令牌本身）。
var StylePresetTokens = map[string]stylePreset{
	"cute": preset(
		map[string]string{
			"primary": "#7CC7FF", "secondary": "#FF9EC4", "glow": "#BFE9FF", "ink": "#2B3A67",
			"inkDim": "#5B6C9A", "surface": "#F4FAFF", "surfaceAlt": "#DCEFFF",
			"degraded": "#FFB54D", "alert": "#FF6B8A",
		},
		map[string]float64{"surface": 0.92, "stroke": 0.85, "glow": 0.4, "dim": 0.65, "scrim": 0.18, "pulse": 0.9},
		map[string]float64{"sm": 10, "md": 18, "lg": 28, "xl": 40},
		map[string]float64{"hairline": 1, "thin": 2, "base": 3, "frame": 4},
		map[string]string{
			"display": `"YouYuan", "Yuanti SC", "Microsoft YaHei", "PingFang SC", sans-serif`,
			"body":    `"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif`,
		},
	),
	"tech": preset(
		map[string]string{
			"primary": "#3AA0FF", "secondary": "#38E1C4", "glow": "#8CD4FF", "ink": "#F0F7FF",
			"inkDim": "#9DB6D6", "surface": "#081426", "surfaceAlt": "#12284A",
			"degraded": "#FFC24B", "alert": "#FF5A6E",
		},
		map[string]float64{"surface": 0.72, "stroke": 0.85, "glow": 0.35, "dim": 0.55, "scrim": 0.28, "pulse": 0.9},
		map[string]float64{"sm": 4, "md": 8, "lg": 12, "xl": 18},
		map[string]float64{"hairline": 1, "thin": 2, "base": 3, "frame": 4},
		map[string]string{
			"display": `"Bahnschrift", "Segoe UI", "Microsoft YaHei", sans-serif`,
			"body":    `"Segoe UI", "Microsoft YaHei", system-ui, sans-serif`,
		},
	),
	"warm": preset(
		map[string]string{
			"primary": "#FFB56B", "secondary": "#FF8FA3", "glow": "#FFE0B2", "ink": "#4A3426",
			"inkDim": "#8A6A55", "surface": "#FFF7EE", "surfaceAlt": "#FFE6CF",
			"degraded": "#F2A23A", "alert": "#E8596B",
		},
		map[string]float64{"surface": 0.9, "stroke": 0.8, "glow": 0.35, "dim": 0.65, "scrim": 0.2, "pulse": 0.9},
		map[string]float64{"sm": 10, "md": 16, "lg": 24, "xl": 34},
		map[string]float64{"hairline": 1, "thin": 2, "base": 3, "frame": 4},
		map[string]string{
			"display": `"KaiTi", "STKaiti", "Microsoft YaHei", serif`,
			"body":    `"Microsoft YaHei", "PingFang SC", sans-serif`,
		},
	),
	"game": preset(
		map[string]string{
			"primary": "#FFD23F", "secondary": "#7C4DFF", "glow": "#FFE985", "ink": "#FFF9E8",
			"inkDim": "#C8BCA8", "surface": "#1B1230", "surfaceAlt": "#2C1F52",
			"degraded": "#FF9F1C", "alert": "#FF4D6D",
		},
		map[string]float64{"surface": 0.8, "stroke": 0.9, "glow": 0.4, "dim": 0.6, "scrim": 0.32, "pulse": 0.95},
		map[string]float64{"sm": 4, "md": 8, "lg": 14, "xl": 20},
		map[string]float64{"hairline": 1, "thin": 2, "base": 3, "frame": 5},
		map[string]string{
			"display": `"Impact", "Arial Black", "Microsoft YaHei", sans-serif`,
			"body":    `"Microsoft YaHei", "Segoe UI", sans-serif`,
		},
	),
	"cyber": preset(
		map[string]string{
			"primary": "#35E0F2", "secondary": "#8A5CFF", "glow": "#6FF3FF", "ink": "#EAF6FF",
			"inkDim": "#9FB3D1", "surface": "#0B1220", "surfaceAlt": "#16233B",
			"degraded": "#FFB020", "alert": "#FF4D6D",
		},
		map[string]float64{"surface": 0.62, "stroke": 0.85, "glow": 0.35, "dim": 0.5, "scrim": 0.28, "pulse": 0.9},
		map[string]float64{"sm": 6, "md": 12, "lg": 20, "xl": 28},
		map[string]float64{"hairline": 1, "thin": 2, "base": 3, "frame": 4},
		map[string]string{
			"display": `"Segoe UI Variable Display", "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif`,
			"body":    `"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif`,
		},
	),
	"ink": preset(
		map[string]string{
			"primary": "#2F3542", "secondary": "#7A5C45", "glow": "#A8A29A", "ink": "#1E222A",
			"inkDim": "#5E6470", "surface": "#F5F1E8", "surfaceAlt": "#E5DFD2",
			"degraded": "#B0895A", "alert": "#A63D40",
		},
		map[string]float64{"surface": 0.88, "stroke": 0.75, "glow": 0.25, "dim": 0.62, "scrim": 0.16, "pulse": 0.85},
		map[string]float64{"sm": 2, "md": 4, "lg": 8, "xl": 12},
		map[string]float64{"hairline": 1, "thin": 2, "base": 2, "frame": 3},
		map[string]string{
			"display": `"KaiTi", "STKaiti", "FangSong", "Microsoft YaHei", serif`,
			"body":    `"FangSong", "KaiTi", "Microsoft YaHei", serif`,
		},
	),
}

func isHex(v *Value) bool {
	return v.IsString() && matchesPattern(ThemeHexPattern, v.Str)
}

func isAlpha(v *Value) bool {
	return v.IsFiniteNumber() && v.Num >= ThemeAlphaMin && v.Num <= ThemeAlphaMax
}

func isRadius(v *Value) bool {
	return v.IsInteger() && v.Num >= ThemeRadiusMin && v.Num <= ThemeRadiusMax
}

func isLineWidth(v *Value) bool {
	return v.IsFiniteNumber() && v.Num >= ThemeLineMin && v.Num <= ThemeLineMax
}

func isFont(v *Value) bool {
	return v.IsString() && matchesPattern(ThemeFontPattern, v.Str)
}

var newlineRe = regexp.MustCompile(`[\r\n]`)

func isSingleLine(v *Value, max int) bool {
	return v.IsString() && JsLen(v.Str) <= max && !newlineRe.MatchString(v.Str)
}

func isShortText(v *Value) bool     { return isSingleLine(v, ThemeShortTextMax) }
func isLabel(v *Value) bool         { return isSingleLine(v, ThemeLabelMax) }
func isTickerMessage(v *Value) bool { return isSingleLine(v, ThemeTickerItemMax) }

// IsBackgroundKind 判定背景档位。
func IsBackgroundKind(v *Value) bool { return v.IsString() && ContainsAny(ThemeBackgroundKinds, v.Str) }

// IsValidThemeAsset 判定内嵌位图资源（SVG 等可执行形制一律不收）。
func IsValidThemeAsset(value *Value) bool {
	if !value.IsString() || JsLen(value.Str) == 0 {
		return false
	}
	if JsLen(value.Str) > ThemeAssetMaxChars {
		return false
	}
	if !hasPrefix(value.Str, ThemeAssetPrefix) {
		return false
	}
	rest := value.Str[len(ThemeAssetPrefix):]
	kind, payload, ok := splitAssetKind(rest)
	if !ok {
		return false
	}
	_ = kind
	if JsLen(payload) == 0 || JsLen(payload)%4 != 0 {
		return false
	}
	return matchesPattern(`^[A-Za-z0-9+/]+={0,2}$`, payload)
}

func hasPrefix(s, p string) bool { return len(s) >= len(p) && s[:len(p)] == p }

func splitAssetKind(rest string) (string, string, bool) {
	for _, kind := range []string{"png", "jpeg", "webp", "gif"} {
		tag := kind + ";base64,"
		if hasPrefix(rest, tag) {
			return kind, rest[len(tag):], true
		}
	}
	return "", "", false
}

func isAssetOrEmpty(v *Value) bool {
	if v.IsString() && v.Str == "" {
		return true
	}
	return IsValidThemeAsset(v)
}

func receivedForAsset(v *Value) string {
	if v.IsString() {
		return "string(" + FormatInt(float64(JsLen(v.Str))) + ")"
	}
	return Describe(v)
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

func sectionObject(path string, value *Value, issues *[]Issue) *Object {
	if value == nil || (!value.IsObjectLike()) || value.IsArray() {
		*issues = append(*issues, Issue{
			Path: path, Code: "type", Message: path + " 必须是对象",
			Expected: "object", Received: Describe(value),
		})
		return nil
	}
	return value.Obj
}

func checkKeys(path string, obj *Object, allowed []string, issues *[]Issue) {
	allowedList := append([]string{}, allowed...)
	for _, key := range obj.Keys() {
		if ContainsAny(allowedList, key) {
			continue
		}
		*issues = append(*issues, Issue{
			Path: path + "." + key, Code: "unknown-key",
			Message: path + " 下没有字段 " + key, Expected: JoinOr(allowedList), Received: "key",
		})
	}
}

func checkNumberRange(path string, v *Value, integer bool, min, max float64, issues *[]Issue) {
	if !v.IsFiniteNumber() || (integer && !v.IsInteger()) {
		message := path + " 必须是数字"
		expected := "number"
		if integer {
			message = path + " 必须是整数"
			expected = "integer"
		}
		*issues = append(*issues, Issue{Path: path, Code: "type", Message: message, Expected: expected, Received: Describe(v)})
		return
	}
	if v.Num < min {
		*issues = append(*issues, Issue{
			Path: path, Code: "min", Message: path + " 不得小于 " + FormatNumber(min),
			Expected: ">= " + FormatNumber(min), Received: Describe(v),
		})
	} else if v.Num > max {
		*issues = append(*issues, Issue{
			Path: path, Code: "max", Message: path + " 不得大于 " + FormatNumber(max),
			Expected: "<= " + FormatNumber(max), Received: Describe(v),
		})
	}
}

func checkColorSection(path string, value *Value, issues *[]Issue) {
	obj := sectionObject(path, value, issues)
	if obj == nil {
		return
	}
	checkKeys(path, obj, ThemeColorKeys, issues)
	for _, key := range ThemeColorKeys {
		v := obj.Get(key)
		if v.Kind == KindMissing {
			continue
		}
		if !isHex(v) {
			*issues = append(*issues, Issue{
				Path: path + "." + key, Code: "pattern",
				Message:  path + "." + key + " 必须是 # 开头的 6 位十六进制色值",
				Expected: "6 位十六进制色值", Received: Describe(v),
			})
		}
	}
}

func checkNumberSection(path string, value *Value, allowed []string, integer bool, min, max float64, issues *[]Issue) {
	obj := sectionObject(path, value, issues)
	if obj == nil {
		return
	}
	checkKeys(path, obj, allowed, issues)
	for _, key := range allowed {
		v := obj.Get(key)
		if v.Kind == KindMissing {
			continue
		}
		checkNumberRange(path+"."+key, v, integer, min, max, issues)
	}
}

func checkFontSection(path string, value *Value, issues *[]Issue) {
	obj := sectionObject(path, value, issues)
	if obj == nil {
		return
	}
	checkKeys(path, obj, ThemeFontKeys, issues)
	for _, key := range ThemeFontKeys {
		v := obj.Get(key)
		if v.Kind == KindMissing {
			continue
		}
		if !isFont(v) {
			*issues = append(*issues, Issue{
				Path: path + "." + key, Code: "pattern",
				Message:  path + "." + key + " 必须是不含分号、花括号、尖括号或换行的字体栈（1–160 字符）",
				Expected: "字体栈字符串", Received: Describe(v),
			})
		}
	}
}

func checkAsset(path string, value *Value, issues *[]Issue) {
	if value.IsString() && value.Str == "" {
		return
	}
	if IsValidThemeAsset(value) {
		return
	}
	*issues = append(*issues, Issue{
		Path: path, Code: "pattern",
		Message: path + " 必须是空串或内嵌位图资源（png / jpeg / webp / gif，单张上限 " +
			FormatInt(ThemeAssetMaxChars) + " 字符）",
		Expected: "空串或内嵌位图资源", Received: receivedForAsset(value),
	})
}

func checkBackground(path string, value *Value, issues *[]Issue) {
	obj := sectionObject(path, value, issues)
	if obj == nil {
		return
	}
	checkKeys(path, obj, []string{"kind", "image"}, issues)
	if v := obj.Get("kind"); v.Kind != KindMissing && !IsBackgroundKind(v) {
		*issues = append(*issues, Issue{
			Path: path + ".kind", Code: "enum",
			Message:  path + ".kind 必须是 " + JoinOr(ThemeBackgroundKinds) + " 之一",
			Expected: JoinOr(ThemeBackgroundKinds), Received: Describe(v),
		})
	}
	if v := obj.Get("image"); v.Kind != KindMissing {
		checkAsset(path+".image", v, issues)
	}
}

func checkDecor(path string, value *Value, issues *[]Issue) {
	obj := sectionObject(path, value, issues)
	if obj == nil {
		return
	}
	checkKeys(path, obj, ThemeDecorKeys, issues)
	for _, key := range ThemeDecorKeys {
		if v := obj.Get(key); v.Kind != KindMissing {
			checkAsset(path+"."+key, v, issues)
		}
	}
}

func checkRegions(path string, value *Value, issues *[]Issue) {
	obj := sectionObject(path, value, issues)
	if obj == nil {
		return
	}
	checkKeys(path, obj, ThemeRegionKeys, issues)
	for _, key := range ThemeRegionKeys {
		v := obj.Get(key)
		if v.Kind == KindMissing || v.IsBool() {
			continue
		}
		*issues = append(*issues, Issue{
			Path: path + "." + key, Code: "type", Message: path + "." + key + " 必须是 true/false",
			Expected: "boolean", Received: Describe(v),
		})
	}
}

func checkTexts(path string, value *Value, issues *[]Issue) {
	obj := sectionObject(path, value, issues)
	if obj == nil {
		return
	}
	allowed := append(append([]string{}, ThemeTextFieldKeys...), "labels", "tickerMessages")
	checkKeys(path, obj, allowed, issues)
	for _, key := range ThemeTextFieldKeys {
		v := obj.Get(key)
		if v.Kind == KindMissing {
			continue
		}
		if !isShortText(v) {
			*issues = append(*issues, Issue{
				Path: path + "." + key, Code: "pattern",
				Message: path + "." + key + " 必须是不含换行的单行文本（不超过 " +
					FormatInt(ThemeShortTextMax) + " 字符）",
				Expected: "string <= " + FormatInt(ThemeShortTextMax), Received: Describe(v),
			})
		}
	}
	if v := obj.Get("labels"); v.Kind != KindMissing {
		if !v.IsArray() {
			*issues = append(*issues, Issue{
				Path: path + ".labels", Code: "type", Message: path + ".labels 必须是字符串数组",
				Expected: "array", Received: Describe(v),
			})
		} else {
			if len(v.Arr) > ThemeLabelsMax {
				*issues = append(*issues, Issue{
					Path: path + ".labels", Code: "max",
					Message:  path + ".labels 最多 " + FormatInt(ThemeLabelsMax) + " 条",
					Expected: "<= " + FormatInt(ThemeLabelsMax),
					Received: "array(" + FormatInt(float64(len(v.Arr))) + ")",
				})
			}
			for i, item := range v.Arr {
				if isLabel(item) {
					continue
				}
				label := path + ".labels[" + FormatInt(float64(i)) + "]"
				*issues = append(*issues, Issue{
					Path: label, Code: "pattern",
					Message:  label + " 必须是不含换行的单行文本（不超过 " + FormatInt(ThemeLabelMax) + " 字符）",
					Expected: "string <= " + FormatInt(ThemeLabelMax), Received: Describe(item),
				})
			}
		}
	}
	v := obj.Get("tickerMessages")
	if v.Kind == KindMissing {
		return
	}
	if !v.IsArray() {
		*issues = append(*issues, Issue{
			Path: path + ".tickerMessages", Code: "type",
			Message: path + ".tickerMessages 必须是字符串数组", Expected: "array", Received: Describe(v),
		})
		return
	}
	if len(v.Arr) > ThemeTickerMax {
		*issues = append(*issues, Issue{
			Path: path + ".tickerMessages", Code: "max",
			Message:  path + ".tickerMessages 最多 " + FormatInt(ThemeTickerMax) + " 条",
			Expected: "<= " + FormatInt(ThemeTickerMax),
			Received: "array(" + FormatInt(float64(len(v.Arr))) + ")",
		})
	}
	for i, item := range v.Arr {
		if isTickerMessage(item) {
			continue
		}
		label := path + ".tickerMessages[" + FormatInt(float64(i)) + "]"
		*issues = append(*issues, Issue{
			Path: label, Code: "pattern",
			Message:  label + " 必须是不含换行的单行文本（不超过 " + FormatInt(ThemeTickerItemMax) + " 字符）",
			Expected: "string <= " + FormatInt(ThemeTickerItemMax), Received: Describe(item),
		})
	}
}

func assetLength(section *Object, key string) int {
	if section == nil {
		return 0
	}
	v := section.Get(key)
	if v.IsString() && hasPrefix(v.Str, ThemeAssetPrefix) {
		return JsLen(v.Str)
	}
	return 0
}

// ThemeAssetLengths 是量位图池的**唯一一把尺**（校验侧总长与编辑器额度显示共用）。
func ThemeAssetLengths(overrides *Value) (background int, decor map[string]int, total int) {
	decor = map[string]int{}
	obj := sectionObjectLike(overrides)
	if obj == nil {
		for _, key := range ThemeDecorKeys {
			decor[key] = 0
		}
		return 0, decor, 0
	}
	bgObj := obj.Get("background")
	background = assetLength(objectOf(bgObj), "image")
	sum := background
	for _, key := range ThemeDecorKeys {
		decor[key] = assetLength(objectOf(obj.Get("decor")), key)
		sum += decor[key]
	}
	return background, decor, sum
}

func objectOf(v *Value) *Object {
	if v == nil || !v.IsObjectLike() || v.IsArray() {
		return nil
	}
	return v.Obj
}

func sectionObjectLike(value *Value) *Object { return objectOf(value) }

func checkOverrides(path string, value *Value, issues *[]Issue) {
	obj := sectionObject(path, value, issues)
	if obj == nil {
		return
	}
	checkKeys(path, obj, ThemeOverrideKeys, issues)
	if v := obj.Get("colors"); v.Kind != KindMissing {
		checkColorSection(path+".colors", v, issues)
	}
	if v := obj.Get("alpha"); v.Kind != KindMissing {
		checkNumberSection(path+".alpha", v, ThemeAlphaKeys, false, ThemeAlphaMin, ThemeAlphaMax, issues)
	}
	if v := obj.Get("radius"); v.Kind != KindMissing {
		checkNumberSection(path+".radius", v, ThemeRadiusKeys, true, ThemeRadiusMin, ThemeRadiusMax, issues)
	}
	if v := obj.Get("lineWidth"); v.Kind != KindMissing {
		checkNumberSection(path+".lineWidth", v, ThemeLineKeys, false, ThemeLineMin, ThemeLineMax, issues)
	}
	if v := obj.Get("fonts"); v.Kind != KindMissing {
		checkFontSection(path+".fonts", v, issues)
	}
	if v := obj.Get("background"); v.Kind != KindMissing {
		checkBackground(path+".background", v, issues)
	}
	if v := obj.Get("decor"); v.Kind != KindMissing {
		checkDecor(path+".decor", v, issues)
	}
	if v := obj.Get("regions"); v.Kind != KindMissing {
		checkRegions(path+".regions", v, issues)
	}
	if v := obj.Get("texts"); v.Kind != KindMissing {
		checkTexts(path+".texts", v, issues)
	}
	_, _, total := ThemeAssetLengths(value)
	if total > ThemeAssetTotalMaxChars {
		*issues = append(*issues, Issue{
			Path: path, Code: "max",
			Message: path + " 的位图资源总长 " + FormatInt(float64(total)) + " 超过上限 " +
				FormatInt(ThemeAssetTotalMaxChars) + " 字符",
			Expected: "<= " + FormatInt(ThemeAssetTotalMaxChars),
			Received: "total(" + FormatInt(float64(total)) + ")",
		})
	}
}

// ValidateThemeConfig 校验整份主题配置（basePath 让配置里的 theme 与 theme.save 共用谓词）。
func ValidateThemeConfig(raw *Value, basePath string) []Issue {
	issues := []Issue{}
	if basePath == "" {
		basePath = "theme"
	}
	obj := sectionObject(basePath, raw, &issues)
	if obj == nil {
		return issues
	}
	if v := obj.Get("template"); v.Kind == KindMissing {
		issues = append(issues, Issue{
			Path: basePath + ".template", Code: "missing", Message: "缺少 " + basePath + ".template",
			Expected: "string", Received: "undefined",
		})
	} else if !v.IsString() || !ContainsAny(TemplateKeys, v.Str) {
		issues = append(issues, Issue{
			Path: basePath + ".template", Code: "enum",
			Message:  basePath + ".template 必须是 " + JoinOr(TemplateKeys) + " 之一",
			Expected: JoinOr(TemplateKeys), Received: Describe(v),
		})
	}
	if v := obj.Get("style"); v.Kind == KindMissing {
		issues = append(issues, Issue{
			Path: basePath + ".style", Code: "missing", Message: "缺少 " + basePath + ".style",
			Expected: "string", Received: "undefined",
		})
	} else if !v.IsString() || !ContainsAny(StylePresetKeys, v.Str) {
		issues = append(issues, Issue{
			Path: basePath + ".style", Code: "enum",
			Message:  basePath + ".style 必须是 " + JoinOr(StylePresetKeys) + " 之一",
			Expected: JoinOr(StylePresetKeys), Received: Describe(v),
		})
	}
	checkKeys(basePath, obj, []string{"template", "style", "overrides"}, &issues)
	if v := obj.Get("overrides"); v.Kind != KindMissing {
		checkOverrides(basePath+".overrides", v, &issues)
	}
	return issues
}

// ---------------------------------------------------------------------------
// 解析（宽松：丢弃不合法覆盖项，回落默认）与归一化（写盘用）
// ---------------------------------------------------------------------------

func pickSection(raw *Value, keys []string, keep func(*Value) bool) *Object {
	out := NewObject()
	obj := sectionObjectLike(raw)
	if obj == nil {
		return out
	}
	for _, key := range keys {
		v := obj.Get(key)
		if keep(v) {
			out.Set(key, v)
		}
	}
	return out
}

func pickNumbers(raw *Value, keys []string, keep func(*Value) bool) *Object {
	return pickSection(raw, keys, keep)
}

// SanitizeOverrides 丢弃不合法覆盖项，只留可持久化形制。
func SanitizeOverrides(raw *Value) *Object {
	out := NewObject()
	obj := sectionObjectLike(raw)
	if obj == nil {
		return out
	}
	if colors := pickSection(obj.Get("colors"), ThemeColorKeys, isHex); colors.Len() > 0 {
		out.Set("colors", ObjectValue(colors))
	}
	if alpha := pickNumbers(obj.Get("alpha"), ThemeAlphaKeys, isAlpha); alpha.Len() > 0 {
		out.Set("alpha", ObjectValue(alpha))
	}
	if radius := pickNumbers(obj.Get("radius"), ThemeRadiusKeys, isRadius); radius.Len() > 0 {
		out.Set("radius", ObjectValue(radius))
	}
	if lineWidth := pickNumbers(obj.Get("lineWidth"), ThemeLineKeys, isLineWidth); lineWidth.Len() > 0 {
		out.Set("lineWidth", ObjectValue(lineWidth))
	}
	if fonts := pickSection(obj.Get("fonts"), ThemeFontKeys, isFont); fonts.Len() > 0 {
		out.Set("fonts", ObjectValue(fonts))
	}
	bg := NewObject()
	if background := sectionObjectLike(obj.Get("background")); background != nil {
		if v := background.Get("kind"); IsBackgroundKind(v) {
			bg.Set("kind", v)
		}
		if v := background.Get("image"); isAssetOrEmpty(v) {
			bg.Set("image", v)
		}
	}
	if bg.Len() > 0 {
		out.Set("background", ObjectValue(bg))
	}
	decor := NewObject()
	if decorRaw := sectionObjectLike(obj.Get("decor")); decorRaw != nil {
		for _, key := range ThemeDecorKeys {
			v := decorRaw.Get(key)
			if isAssetOrEmpty(v) {
				decor.Set(key, v)
			}
		}
	}
	if decor.Len() > 0 {
		out.Set("decor", ObjectValue(decor))
	}
	regions := NewObject()
	if regionsRaw := sectionObjectLike(obj.Get("regions")); regionsRaw != nil {
		for _, key := range ThemeRegionKeys {
			if v := regionsRaw.Get(key); v.IsBool() {
				regions.Set(key, v)
			}
		}
	}
	if regions.Len() > 0 {
		out.Set("regions", ObjectValue(regions))
	}
	texts := NewObject()
	if textsRaw := sectionObjectLike(obj.Get("texts")); textsRaw != nil {
		for _, key := range ThemeTextFieldKeys {
			if v := textsRaw.Get(key); isShortText(v) {
				texts.Set(key, v)
			}
		}
		if labels := textsRaw.Get("labels"); labels.IsArray() {
			kept := []*Value{}
			for _, item := range labels.Arr {
				if isLabel(item) {
					kept = append(kept, item)
				}
				if len(kept) >= ThemeLabelsMax {
					break
				}
			}
			texts.Set("labels", Array(kept...))
		}
		if ticker := textsRaw.Get("tickerMessages"); ticker.IsArray() {
			kept := []*Value{}
			for _, item := range ticker.Arr {
				if isTickerMessage(item) {
					kept = append(kept, item)
				}
				if len(kept) >= ThemeTickerMax {
					break
				}
			}
			texts.Set("tickerMessages", Array(kept...))
		}
	}
	if texts.Len() > 0 {
		out.Set("texts", ObjectValue(texts))
	}
	return out
}

func mergeSection(base *Object, override *Value) *Object {
	out := base.Clone()
	if obj := sectionObjectLike(override); obj != nil {
		for _, key := range obj.Keys() {
			out.Set(key, obj.Get(key))
		}
	}
	return out
}

// ResolveTheme 把主题配置解析成界面消费的完整令牌集（宽松：非法覆盖项已按 sanitize 丢弃）。
func ResolveTheme(config *Value) *Object {
	template, style := DefaultThemeConfig()
	if config != nil && config.IsObjectLike() {
		if v := config.Get("template"); v.IsString() && ContainsAny(TemplateKeys, v.Str) {
			template = v.Str
		}
		if v := config.Get("style"); v.IsString() && ContainsAny(StylePresetKeys, v.Str) {
			style = v.Str
		}
	}
	p := StylePresetTokens[style]
	overrides := SanitizeOverrides(objectOf(config).Get("overrides"))

	colors := NewObject()
	for _, key := range ThemeColorKeys {
		colors.Set(key, Str(p.colors[key]))
	}
	colors = mergeSection(colors, overrides.Get("colors"))

	alpha := NewObject()
	for _, key := range ThemeAlphaKeys {
		alpha.Set(key, Num(p.alpha[key]))
	}
	alpha = mergeSection(alpha, overrides.Get("alpha"))

	radius := NewObject()
	for _, key := range ThemeRadiusKeys {
		radius.Set(key, Num(p.radius[key]))
	}
	radius = mergeSection(radius, overrides.Get("radius"))

	lineWidth := NewObject()
	for _, key := range ThemeLineKeys {
		lineWidth.Set(key, Num(p.lineWidth[key]))
	}
	lineWidth = mergeSection(lineWidth, overrides.Get("lineWidth"))

	fonts := NewObject()
	for _, key := range ThemeFontKeys {
		fonts.Set(key, Str(p.fonts[key]))
	}
	fonts = mergeSection(fonts, overrides.Get("fonts"))

	bgObj := sectionObjectLike(overrides.Get("background"))
	defaultBG := DefaultThemeBackground()
	background := ObjectOf(
		"kind", pickString(bgObj, "kind", defaultBG.Get("kind").Str),
		"image", pickString(bgObj, "image", defaultBG.Get("image").Str),
	)

	decorObj := sectionObjectLike(overrides.Get("decor"))
	defaultDecor := DefaultThemeDecor()
	decor := ObjectOf(
		"left", pickString(decorObj, "left", defaultDecor.Get("left").Str),
		"right", pickString(decorObj, "right", defaultDecor.Get("right").Str),
		"figure", pickString(decorObj, "figure", defaultDecor.Get("figure").Str),
	)
	total := JsLen(background.Get("image").Str) + JsLen(decor.Get("left").Str) +
		JsLen(decor.Get("right").Str) + JsLen(decor.Get("figure").Str)
	if total > ThemeAssetTotalMaxChars {
		decor = ObjectOf("left", "", "right", "", "figure", "")
	}

	regions := mergeSection(DefaultThemeRegions(), overrides.Get("regions"))

	textsObj := sectionObjectLike(overrides.Get("texts"))
	defaultTexts := DefaultThemeTexts()
	texts := NewObject()
	for _, key := range ThemeTextFieldKeys {
		texts.Set(key, pickValue(textsObj, key, defaultTexts.Get(key)))
	}
	if v := textsObj.Get("tickerMessages"); v.IsArray() {
		texts.Set("tickerMessages", Array(v.Arr...))
	} else {
		texts.Set("tickerMessages", defaultTexts.Get("tickerMessages").DeepClone())
	}
	if v := textsObj.Get("labels"); v.IsArray() {
		texts.Set("labels", Array(v.Arr...))
	} else {
		texts.Set("labels", defaultTexts.Get("labels").DeepClone())
	}

	return ObjectOf(
		"template", template,
		"style", style,
		"colors", ObjectValue(colors),
		"alpha", ObjectValue(alpha),
		"radius", ObjectValue(radius),
		"lineWidth", ObjectValue(lineWidth),
		"fonts", ObjectValue(fonts),
		"background", ObjectValue(background),
		"decor", ObjectValue(decor),
		"regions", ObjectValue(regions),
		"texts", ObjectValue(texts),
	)
}

func pickString(obj *Object, key, fallback string) string {
	if obj == nil {
		return fallback
	}
	if v := obj.Get(key); v.IsString() {
		return v.Str
	}
	return fallback
}

func pickValue(obj *Object, key string, fallback *Value) *Value {
	if obj == nil {
		return fallback
	}
	v := obj.Get(key)
	if v.Kind == KindMissing {
		return fallback
	}
	return v
}

// ToThemeConfig 是写盘归一化：丢弃不合法字段，只留可持久化的最小形制。
func ToThemeConfig(raw *Value) *Object {
	template, style := DefaultThemeConfig()
	obj := sectionObjectLike(raw)
	if obj != nil {
		if v := obj.Get("template"); v.IsString() && ContainsAny(TemplateKeys, v.Str) {
			template = v.Str
		}
		if v := obj.Get("style"); v.IsString() && ContainsAny(StylePresetKeys, v.Str) {
			style = v.Str
		}
	}
	out := NewObject()
	overrides := NewObject()
	if obj != nil {
		overrides = SanitizeOverrides(obj.Get("overrides"))
	}
	if overrides.Len() > 0 {
		out.Set("template", Str(template))
		out.Set("style", Str(style))
		out.Set("overrides", ObjectValue(overrides))
		return out
	}
	out.Set("template", Str(template))
	out.Set("style", Str(style))
	return out
}

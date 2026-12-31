// 配置字段表（唯一来源）→ 校验器 + 示例对象
// 对应 packages/shared/src/config.ts（docs/02 §6，REQ-11 / REQ-19 / REQ-27 / REQ-1 / DEC-1 / DEC-22）
//
// 归属：两端各有一份需同源。判定次序是契约（规格 §3.4）：
// 根非对象 → 单条 type 且立即返回；否则逐顶层键做 missing / walk；再扫根上多余键；
// **只要 issue 非空就返回，不做跨字段检查**；最后才跑跨字段。
package contract

import "regexp"

// Issue 是一条字段级校验结果（ConfigIssue / ThemeIssue 在 TS 里同形制，这里共用一枚）。
type Issue struct {
	Path     string
	Code     string
	Message  string
	Expected string
	Received string
}

// IssueCode 全集（十一枚）。
var IssueCodes = []string{
	"missing", "type", "const", "enum", "min", "max", "pattern",
	"unknown-key", "out-of-safe-area", "conflict", "persist-dsn-ref-missing",
}

// DocKeys 是示例文件里允许出现的说明性键（校验器忽略，不算 unknown-key）。
var DocKeys = []string{"_readme", "_doc"}

// ConfigBaseFileName / ConfigLocalFileName 是 config 目录两份 YAML 的文件名（DEC-84）。
// config/config.yaml 入库（默认模板）；config/config.local.yaml 仅本机（gitignored 覆盖写 + secrets 段）。
const (
	ConfigBaseFileName  = "config.yaml"
	ConfigLocalFileName = "config.local.yaml"
)

const (
	refPattern    = `^[a-z][a-z0-9_-]{0,31}$`
	refHint       = "引用名（小写字母开头的短名），不是房间号或身份码本身"
	gatewayPat    = `^ws://127\.0\.0\.1:[0-9]{2,5}$`
	gatewayHint   = "ws://127.0.0.1:<port>"
	devServerPat  = `^http://127\.0\.0\.1:[0-9]{2,5}$`
	devServerHint = "http://127.0.0.1:<port>"
)

// FieldKind 是字段表支持的种类。
type FieldKind string

const (
	FkString  FieldKind = "string"
	FkInteger FieldKind = "integer"
	FkNumber  FieldKind = "number"
	FkBoolean FieldKind = "boolean"
	FkObject  FieldKind = "object"
	FkSlots   FieldKind = "slots"
	FkTheme   FieldKind = "theme"
)

// NamedField 保持子字段的声明序（Object.keys 序即契约序）。
type NamedField struct {
	Name  string
	Field *ConfigField
}

// ConfigField 是字段表的一节（叶子 / 对象 / slots / theme 四种形态共用一枚结构）。
type ConfigField struct {
	Kind        FieldKind
	Doc         string
	Example     *Value
	Const       *Value
	Enum        []string
	Min         *float64
	Max         *float64
	Pattern     string
	PatternHint string
	Fields      []NamedField
	SubDocs     []NamedField
}

func fMin(v float64) *float64 { return &v }

func leaf(kind FieldKind, doc string, example *Value) *ConfigField {
	return &ConfigField{Kind: kind, Doc: doc, Example: example}
}

func object(doc string, fields ...NamedField) *ConfigField {
	return &ConfigField{Kind: FkObject, Doc: doc, Fields: fields}
}

func named(name string, field *ConfigField) NamedField { return NamedField{Name: name, Field: field} }

// OverlayConfigFields 是配置字段表本体（十枚顶层键，展开共四十一行）。
var OverlayConfigFields = []NamedField{
	named("room", object("房间标识：只存放指向密钥文件的引用名，真值不进仓库（REQ-1 / REQ-27 / DEC-1）",
		named("idRef", &ConfigField{
			Kind:        FkString,
			Doc:         "指向 config/config.local.yaml 的 secrets.rooms 表的键名；房间号本身不写在这里",
			Pattern:     refPattern,
			PatternHint: refHint,
			Example:     Str("primary"),
		}),
		named("codeRef", &ConfigField{
			Kind:        FkString,
			Doc:         "指向 config/config.local.yaml 的 secrets.codes 表的键名；主播身份码本身不写在这里",
			Pattern:     refPattern,
			PatternHint: refHint,
			Example:     Str("host"),
		}),
	)),
	named("source", object("数据源选择（REQ-20 / DEC-7）",
		named("active", &ConfigField{
			Kind:    FkString,
			Doc:     "当前数据源：stub=桩（v1 默认与验收路径）、open=官方通道、enhancer=非官方增强",
			Enum:    append([]string{}, SourceKinds...),
			Example: Str("stub"),
		}),
		named("seed", &ConfigField{
			Kind:    FkInteger,
			Doc:     "桩源种子；同种子必须逐条重放出同一序列（REQ-25）",
			Min:     fMin(0),
			Max:     fMin(1e9),
			Example: Int(0),
		}),
		named("enhancer", object("非官方增强开关（REQ-19 / DEC-11）",
			named("enabled", leaf(FkBoolean, "是否允许建立非官方连接；出厂默认 false", Bool(false))),
			named("ackRisk", leaf(FkBoolean, "是否已确认非公开接口的法律与存续风险；与 enabled 同时为 true 才连接（摩擦设计）", Bool(false))),
		)),
	)),
	named("thresholds", object("上屏阈值（REQ-11）",
		named("giftCoin", &ConfigField{
			Kind:    FkInteger,
			Doc:     "礼物金瓜子阈值，价值 ≥ 该值才进入观众可见层；改后即时生效不需重启",
			Min:     fMin(1),
			Max:     fMin(1e7),
			Example: Int(DefaultGiftCoin),
		}),
	)),
	named("audio", object("本机提示音（REQ-18 / DEC-13）；只在本机层播放，不进推流音轨",
		named("volume", &ConfigField{
			Kind:    FkNumber,
			Doc:     "提示音音量，0 为完全静音",
			Min:     fMin(0),
			Max:     fMin(1),
			Example: Num(0.4),
		}),
		named("enabled", leaf(FkBoolean, "提示音总开关", Bool(true))),
	)),
	named("layout", object("画布与安全区（REQ-5 / REQ-6 / DEC-4）",
		named("canvas", &ConfigField{
			Kind:    FkString,
			Doc:     "画布规格；v1 只有横屏 16:9，不做竖屏（REQ-7）",
			Const:   Str(DefaultGeomTokens.CanvasLabel),
			Example: Str(DefaultGeomTokens.CanvasLabel),
		}),
		named("safeInset", &ConfigField{
			Kind:    FkNumber,
			Doc:     "内容安全区内缩比例；固定 0.05（1920×1080 下左右各 96px、上下各 54px）",
			Const:   Num(DefaultGeomTokens.SafeInset),
			Example: Num(DefaultGeomTokens.SafeInset),
		}),
		named("slots", &ConfigField{
			Kind:    FkSlots,
			Doc:     "槽位覆写表，键取自 " + JoinSlash(SlotNames) + "；值是 {x,y,w,h,z} 的任意子集，缺省沿用令牌组合值。信息槽覆写后仍必须落在 HUD 内容包络内（DEC-69：外框内侧 40px），frame 不越画布",
			Example: ObjectValue(NewObject()),
		}),
	)),
	named("feed", object("事件流容量（REQ-10 / REQ-16）",
		named("maxItems", &ConfigField{
			Kind:    FkInteger,
			Doc:     "观众可见层事件流的滚动窗口条数",
			Min:     fMin(1),
			Max:     fMin(64),
			Example: Int(8),
		}),
		named("opsBuffer", &ConfigField{
			Kind:    FkInteger,
			Doc:     "本机层弹幕缓冲上限，超出丢弃最旧",
			Min:     fMin(20),
			Max:     fMin(5000),
			Example: Int(200),
		}),
	)),
	named("filter", object("不上屏名单（REQ-17 / DEC-85）；内联在本机覆盖配置 config.local.yaml 的 filter.rules",
		named("rules", &ConfigField{
			Kind:    FkString,
			Doc:     "多行文本，每行一条规则；空行忽略、以 # 开头的行是注释；含控制字符或超过 120 字符的行计入 parseErrors 并跳过。写在 config/config.local.yaml 的 filter.rules（YAML 块 `|`）；filter.append 追加时会把生效规则整体物化写回本机覆盖",
			Example: Str(""),
		}),
	)),
	named("transport", object("传输端点（DEC-18 / DEC-23）；联调地址由配置注入而不是代码常量（REQ-30）",
		named("gateway", &ConfigField{
			Kind:        FkString,
			Doc:         "网关本地 WebSocket 地址；只允许环回地址，绝不公网暴露（REQ-21）",
			Pattern:     gatewayPat,
			PatternHint: gatewayHint,
			Example:     Str(GatewayWsURL(DefaultGatewayPort)),
		}),
		named("devServer", &ConfigField{
			Kind:        FkString,
			Doc:         "overlay 开发服务地址；直播姬「素材 → 浏览器」填这个值（docs/02 §1）",
			Pattern:     devServerPat,
			PatternHint: devServerHint,
			Example:     Str(DevServerURL(DefaultDevServerPort)),
		}),
	)),
	named("theme", &ConfigField{
		Kind: FkTheme,
		Doc:  "版式模板 + 风格主题（DEC-61～DEC-64）：template 选版式，style 选六套预设之一，overrides 再逐项覆盖色值/圆角/线宽/字体/背景/立绘/分区开关/文案；由主题编辑器写入",
		SubDocs: []NamedField{
			{Name: "template", Field: &ConfigField{Doc: "版式模板：cyber = 科技 HUD（既有上屏面）；classic = 经典分区（参考图布局，分区可配）"}},
			{Name: "style", Field: &ConfigField{Doc: "风格预设：cute / tech / warm / game / cyber / ink 六选一；清空 overrides 即回到所选预设"}},
		},
		Example: ObjectValue(ObjectOf("template", "cyber", "style", "cyber")),
	}),
	named("persist", object("数据落库开关组（DEC-87）：默认关闭；改后需重启网关生效，关闭不删除已有数据",
		named("enabled", leaf(FkBoolean, "总开关；opt-in，默认 false（关闭时不建目录、不读驱动，/api/* 返回 503 storage-disabled）", Bool(false))),
		named("driver", &ConfigField{
			Kind:        FkString,
			Doc:         "落库驱动：sqlite = 本机 data/events.local.sqlite；postgres = 连接串取自 config/config.local.yaml 的 secrets.databases.<dsnRef>.dsn",
			Pattern:     "^(sqlite|postgres)$",
			PatternHint: "sqlite | postgres",
			Example:     Str("sqlite"),
		}),
		named("dsnRef", &ConfigField{
			Kind:    FkString,
			Doc:     "driver=postgres 且 enabled=true 时必填：指向 config/config.local.yaml 的 secrets.databases 表的键名；DSN 原文不写在这里，也永不外显",
			Example: Str(""),
		}),
		named("retentionDays", &ConfigField{
			Kind:    FkInteger,
			Doc:     "保留天数：0 = 永久保留；>0 时按事件 ts 删除早于 now - retentionDays 天 的行（sessions 不删）",
			Min:     fMin(0),
			Example: Int(0),
		}),
		named("categories", object("落库事件类别开关（逐型映射见各子项；关闭的类别不入库，也不算 dropped）",
			named("chat", leaf(FkBoolean, "弹幕：chat.raw / chat.cmd", Bool(true))),
			named("gift", leaf(FkBoolean, "礼物：event.gift", Bool(true))),
			named("superchat", leaf(FkBoolean, "醒目留言：event.sc", Bool(true))),
			named("guard", leaf(FkBoolean, "上舰：event.guard", Bool(true))),
			named("follow", leaf(FkBoolean, "关注：event.follow", Bool(true))),
			named("enter", leaf(FkBoolean, "进场：enter.note（进场量大，默认关）", Bool(false))),
			named("metrics", leaf(FkBoolean, "指标：metric.like / metric.live / metric.extended（高频，默认关）", Bool(false))),
			named("pin", leaf(FkBoolean, "标记/点歌：pin.ask", Bool(true))),
		)),
	)),
}

// FieldByName 按顶层键查字段表。
func FieldByName(name string) *ConfigField {
	for _, nf := range OverlayConfigFields {
		if nf.Name == name {
			return nf.Field
		}
	}
	return nil
}

// ConfigRootNames 列出配置根的顶层段名（声明序，即契约件 configFields.rootOrder 的那十枚）。
// 写面的首段合法性吃它，不在调用方另抄一份名单。
func ConfigRootNames() []string {
	out := make([]string, 0, len(OverlayConfigFields))
	for _, nf := range OverlayConfigFields {
		out = append(out, nf.Name)
	}
	return out
}

func isDocKey(key string) bool { return ContainsAny(DocKeys, key) }

// Validation 是校验结果（ok / issues / value）。
type Validation struct {
	OK     bool
	Issues []Issue
	Value  *Object
}

var patternCache = map[string]*regexp.Regexp{}

func compilePattern(pattern string) *regexp.Regexp {
	if re, ok := patternCache[pattern]; ok {
		return re
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil
	}
	patternCache[pattern] = re
	return re
}

func matchesPattern(pattern, value string) bool {
	re := compilePattern(pattern)
	if re == nil {
		return false
	}
	return re.MatchString(value)
}

// checkLeaf 复刻 config.ts 的叶子判定次序：
// string 走 type → const → enum → pattern；boolean 走 type → const；
// number/integer 走 type(有限数) → type(整数) → const → min → max。
func checkLeaf(path string, field *ConfigField, value *Value, issues *[]Issue) {
	push := func(code, message, expected string) {
		*issues = append(*issues, Issue{
			Path: path, Code: code, Message: message, Expected: expected, Received: Describe(value),
		})
	}

	switch field.Kind {
	case FkString:
		if !value.IsString() {
			push("type", path+" 必须是字符串", "string")
			return
		}
		if field.Const != nil && value.Str != field.Const.Str {
			push("const", path+" 只能是 "+JsString(field.Const), JsString(field.Const))
			return
		}
		if len(field.Enum) > 0 && !ContainsAny(field.Enum, value.Str) {
			joined := JoinOr(field.Enum)
			push("enum", path+" 必须是 "+joined+" 之一", joined)
			return
		}
		if field.Pattern != "" && !matchesPattern(field.Pattern, value.Str) {
			hint := field.PatternHint
			if hint == "" {
				hint = field.Pattern
			}
			push("pattern", path+" 不符合格式："+hint, hint)
			return
		}
	case FkBoolean:
		if !value.IsBool() {
			push("type", path+" 必须是 true/false", "boolean")
			return
		}
		if field.Const != nil && value.Bool != field.Const.Bool {
			push("const", path+" 只能是 "+JsString(field.Const), JsString(field.Const))
		}
	default: // number / integer
		if !value.IsFiniteNumber() {
			push("type", path+" 必须是数字", "number")
			return
		}
		if field.Kind == FkInteger && !value.IsInteger() {
			push("type", path+" 必须是整数", "integer")
			return
		}
		if field.Const != nil && value.Num != field.Const.Num {
			push("const", path+" 只能是 "+JsString(field.Const), JsString(field.Const))
			return
		}
		if field.Min != nil && value.Num < *field.Min {
			push("min", path+" 不得小于 "+FormatNumber(*field.Min), ">= "+FormatNumber(*field.Min))
			return
		}
		if field.Max != nil && value.Num > *field.Max {
			push("max", path+" 不得大于 "+FormatNumber(*field.Max), "<= "+FormatNumber(*field.Max))
		}
	}
}

// checkSlots 复刻 config.ts 的 checkSlots（含用户裁定保留的越界校验）。
func checkSlots(path string, value *Value, issues *[]Issue) {
	if value == nil || (!value.IsObjectLike()) || value.IsArray() {
		*issues = append(*issues, Issue{
			Path: path, Code: "type",
			Message:  path + " 必须是对象（槽位名 → 覆写值）",
			Expected: "object", Received: Describe(value),
		})
		return
	}
	push := func(i Issue) { *issues = append(*issues, i) }

	for _, key := range value.Obj.Keys() {
		if isDocKey(key) {
			continue
		}
		raw := value.Obj.Get(key)
		if !IsSlotName(key) {
			push(Issue{
				Path: path + "." + key, Code: "unknown-key",
				Message:  "未知槽位名 " + key + "，可用槽位：" + JoinSlash(SlotNames),
				Expected: JoinOr(SlotNames), Received: "key",
			})
			continue
		}
		if raw == nil || (!raw.IsObjectLike()) || raw.IsArray() {
			push(Issue{
				Path: path + "." + key, Code: "type",
				Message:  "槽位 " + key + " 的覆写必须是对象",
				Expected: "object", Received: Describe(raw),
			})
			continue
		}
		override := NewObject()
		for _, coord := range raw.Obj.Keys() {
			v := raw.Obj.Get(coord)
			coordPath := path + "." + key + "." + coord
			if !IsSlotCoord(coord) {
				push(Issue{
					Path: coordPath, Code: "unknown-key",
					Message:  "未知槽位属性 " + coord + "，可用属性：" + JoinSlash(SlotCoords),
					Expected: JoinOr(SlotCoords), Received: "key",
				})
				continue
			}
			if !v.IsInteger() || (coord != "z" && v.Num < 0) {
				message := coordPath + " 必须是非负整数"
				expected := "integer >= 0"
				if coord == "z" {
					message = coordPath + " 必须是整数"
					expected = "integer"
				}
				push(Issue{Path: coordPath, Code: "type", Message: message, Expected: expected, Received: Describe(v)})
				continue
			}
			override.Set(coord, Num(v.Num))
		}
		merged := ResolveSlots(ObjectValue(ObjectOf(key, ObjectValue(override))))[key]
		limit := HudContentRect()
		if key == "frame" {
			limit = Rect{X: 0, Y: 0, W: DefaultGeomTokens.CanvasWidth, H: DefaultGeomTokens.CanvasHeight}
		}
		if !IsInsideSafe(Rect{X: merged.X, Y: merged.Y, W: merged.W, H: merged.H}, limit) {
			message := "槽位 " + key + " 的包围盒越出 HUD 内容包络（DEC-69：外框内距 40px）"
			expected := "落在内容包络内"
			if key == "frame" {
				message = "槽位 frame 的包围盒越出画布"
				expected = "落在画布内"
			}
			push(Issue{
				Path: path + "." + key, Code: "out-of-safe-area", Message: message, Expected: expected,
				Received: "x=" + FormatInt(float64(merged.X)) + " y=" + FormatInt(float64(merged.Y)) +
					" w=" + FormatInt(float64(merged.W)) + " h=" + FormatInt(float64(merged.H)),
			})
		}
	}
}

func walk(path string, field *ConfigField, value *Value, issues *[]Issue) {
	switch field.Kind {
	case FkObject:
		if value == nil || (!value.IsObjectLike()) || value.IsArray() {
			*issues = append(*issues, Issue{
				Path: path, Code: "type", Message: path + " 必须是对象",
				Expected: "object", Received: Describe(value),
			})
			return
		}
		obj := value.Obj
		names := make([]string, 0, len(field.Fields))
		for _, child := range field.Fields {
			names = append(names, child.Name)
			childPath := path + "." + child.Name
			v := obj.Get(child.Name)
			if v.Kind == KindMissing {
				*issues = append(*issues, Issue{
					Path: childPath, Code: "missing", Message: "缺少 " + childPath,
					Expected: string(child.Field.Kind), Received: "undefined",
				})
				continue
			}
			walk(childPath, child.Field, v, issues)
		}
		for _, key := range obj.Keys() {
			if isDocKey(key) || ContainsAny(names, key) {
				continue
			}
			*issues = append(*issues, Issue{
				Path: path + "." + key, Code: "unknown-key",
				Message:  path + " 下没有字段 " + key,
				Expected: JoinOr(names), Received: "key",
			})
		}
	case FkSlots:
		checkSlots(path, value, issues)
	case FkTheme:
		*issues = append(*issues, ValidateThemeConfig(value, path)...)
	default:
		checkLeaf(path, field, value, issues)
	}
}

// crossFieldIssues 是跨字段约束（enhancer 双开关；REQ-19；persist 的 postgres 必须给 dsnRef）。
func crossFieldIssues(config *Object) []Issue {
	issues := []Issue{}
	source := config.Get("source").Obj
	enhancer := source.Get("enhancer").Obj
	active, _ := source.Get("active").Text()
	if active == "enhancer" && !(enhancer.Get("enabled").Bool && enhancer.Get("ackRisk").Bool) {
		issues = append(issues, Issue{
			Path: "source.enhancer.ackRisk",
			Code: "conflict",
			Message: "source.active=enhancer 需要 enabled 与 ackRisk 同时为 true（DEC-11 的摩擦设计）；" +
				"请把 source.active 改回 stub 或补齐两个开关",
			Expected: "enabled && ackRisk === true",
			Received: "enabled=" + JsString(enhancer.Get("enabled")) + " ackRisk=" + JsString(enhancer.Get("ackRisk")),
		})
	}
	persist := config.Get("persist").Obj
	enabled := persist.Get("enabled").Bool
	driver, _ := persist.Get("driver").Text()
	dsnRef, _ := persist.Get("dsnRef").Text()
	if enabled && driver == "postgres" && dsnRef == "" {
		issues = append(issues, Issue{
			Path:     "persist.dsnRef",
			Code:     "persist-dsn-ref-missing",
			Message:  "persist.driver=postgres 且 enabled=true 时必须填写 persist.dsnRef（指向 secrets.databases 的键名）",
			Expected: "非空引用名",
			Received: `dsnRef=""`,
		})
	}
	return issues
}

// ValidateOverlayConfig 是配置校验入口（判定次序见文件头）。
func ValidateOverlayConfig(raw *Value) Validation {
	issues := []Issue{}
	if raw == nil || (!raw.IsObjectLike()) || raw.IsArray() {
		issues = append(issues, Issue{
			Path: "(root)", Code: "type", Message: "配置根必须是对象",
			Expected: "object", Received: Describe(raw),
		})
		return Validation{OK: false, Issues: issues}
	}
	names := make([]string, 0, len(OverlayConfigFields))
	for _, entry := range OverlayConfigFields {
		names = append(names, entry.Name)
		value := raw.Obj.Get(entry.Name)
		if value.Kind == KindMissing {
			issues = append(issues, Issue{
				Path: entry.Name, Code: "missing", Message: "缺少 " + entry.Name,
				Expected: string(entry.Field.Kind), Received: "undefined",
			})
			continue
		}
		walk(entry.Name, entry.Field, value, &issues)
	}
	for _, key := range raw.Obj.Keys() {
		if isDocKey(key) || ContainsAny(names, key) {
			continue
		}
		issues = append(issues, Issue{
			Path: key, Code: "unknown-key", Message: "配置根没有字段 " + key,
			Expected: JoinOr(names), Received: "key",
		})
	}
	if len(issues) > 0 {
		return Validation{OK: false, Issues: issues}
	}
	conflicts := crossFieldIssues(raw.Obj)
	if len(conflicts) > 0 {
		return Validation{OK: false, Issues: conflicts}
	}
	return Validation{OK: true, Issues: []Issue{}, Value: raw.Obj}
}

// ConfigFieldDocs 收集逐路径说明（示例文件的 _doc 面）。
func ConfigFieldDocs() *Object {
	docs := NewObject()
	var collect func(prefix string, field *ConfigField)
	collect = func(prefix string, field *ConfigField) {
		docs.Set(prefix, Str(field.Doc))
		for _, child := range field.Fields {
			collect(prefix+"."+child.Name, child.Field)
		}
		for _, sub := range field.SubDocs {
			docs.Set(prefix+"."+sub.Name, Str(sub.Field.Doc))
		}
	}
	for _, entry := range OverlayConfigFields {
		collect(entry.Name, entry.Field)
	}
	return docs
}

// ExampleConfigObject 由字段表派生示例配置对象（与 TS 侧同一套 example 值，嵌套形制）。
func ExampleConfigObject() *Object {
	raw := NewObject()
	var build func(prefix []string, field *ConfigField)
	build = func(prefix []string, field *ConfigField) {
		target := raw
		for _, seg := range prefix[:len(prefix)-1] {
			v := target.Get(seg)
			if !v.IsObjectLike() {
				target.Set(seg, ObjectValue(NewObject()))
			}
			target = target.Get(seg).Obj
		}
		last := prefix[len(prefix)-1]
		if field.Kind == FkObject {
			obj := NewObject()
			target.Set(last, ObjectValue(obj))
			for _, child := range field.Fields {
				build(append(append([]string{}, prefix...), child.Name), child.Field)
			}
			return
		}
		target.Set(last, field.Example)
	}
	for _, entry := range OverlayConfigFields {
		build([]string{entry.Name}, entry.Field)
	}
	return raw
}

// ExampleConfigDocument 是入库模板 config/config.yaml 的整份文档（_readme + _doc + 字段默认值 + secrets 占位）。
func ExampleConfigDocument() *Object {
	doc := NewObject()
	doc.Set("_readme", Str("本文件是入库的默认配置模板（config/config.yaml）：所有字段给出默认值。 "+
		"本机覆盖写在 config/config.local.yaml（已被 .gitignore 忽略，只写需要改的键；对象递归合并，标量与数组整体替换）。 "+
		"本模板不含任何真实房间号 / 身份码 / 密钥：房间标识与身份码只写引用名，真值只填在 config/config.local.yaml 的 secrets 段。 "+
		"见 docs/02-技术方案.md §6。"))
	doc.Set("_doc", ObjectValue(ConfigFieldDocs()))
	example := ExampleConfigObject()
	for _, key := range example.Keys() {
		doc.Set(key, example.Get(key))
	}
	doc.Set("secrets", ObjectValue(ExampleSecretsDocument()))
	return doc
}

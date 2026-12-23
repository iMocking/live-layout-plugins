// Package runtimecfg 是运行期生效值、热改补丁校验/合并、生效值投影，
// 以及配置 + 密钥的装载三态（对应 apps/gateway/src/runtime-config.ts 与 apps/gateway/src/bootstrap.ts）。
//
// 分层（规格 §1.2）：本包只允许 import contract / paths / redact，且不得被 contract、paths 反向引用。
//
// 名单路径的限域（confineFilterPath / FILTER_RULE_MAX_CHARS）在 TS 侧虽住在本文件，
// 但规格 §1.2 的依赖表里没有 `persist → runtimecfg` 这条边，因此那段纯路径逻辑已落到
// internal/paths/confine.go（paths.ConfineFilterPath / paths.FilterRuleMaxChars）。
// 本包只调用它，不再实现第二份判定；下面的 FilterRuleMaxChars 只是同值别名（唯一来源仍在 paths）。
//
// 取值范围一律从共享包的字段表读（contract.OverlayConfigFields），不在这里重写数字：
// 阈值上限改一处就同时生效于配置校验与热加载校验，避免两套真相。
package runtimecfg

import (
	"regexp"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

// FilterRuleMaxChars 是单条规则的正文上限（同值别名，唯一来源是 paths.FilterRuleMaxChars，DEC-51）。
const FilterRuleMaxChars = paths.FilterRuleMaxChars

// ---------------------------------------------------------------------------
// 生效值
// ---------------------------------------------------------------------------

// EnhancerSwitches 对应 EffectiveRuntime.enhancer（两开关同时为真才连非官方源，DEC-11 的摩擦设计）。
type EnhancerSwitches struct {
	Enabled bool
	AckRisk bool
}

// Effective 是运行期生效值，字段与 apps/gateway/src/runtime-config.ts 的 EffectiveRuntime 一一对应。
//
// 它是**扁平**的（volume / audioEnabled / giftCoin…），而补丁用契约的分段形状（audio.volume /
// thresholds.giftCoin），两者之间唯一的映射是 leafTargets。
type Effective struct {
	Active       string
	Seed         float64
	GiftCoin     float64
	Volume       float64
	AudioEnabled bool
	MaxItems     float64
	OpsBuffer    float64
	Enhancer     EnhancerSwitches
	// FilterPath 是名单文件路径（出厂默认下来自 paths.FilterFile，绝对）。
	FilterPath string
}

// Clone 复刻 TS 的 `{ ...base, enhancer: { ...base.enhancer } }`：嵌套的 enhancer 也要拷一份，
// 否则两代生效值的开关会互相串（状态端点随时在读上一代）。
func (e *Effective) Clone() *Effective {
	if e == nil {
		return nil
	}
	out := *e
	out.Enhancer = e.Enhancer
	return &out
}

// Defaults 给出厂默认（缺配置时也要能演示，REQ-27）；名单路径留空，由调用方按 paths 填。
func Defaults() *Effective { return EffectiveFromConfig(nil, "") }

// EffectiveFromConfig 从落盘配置得到运行期有效值（缺配置时用出厂默认，REQ-27）。
//
// config 为 nil 对应 TS 的 `undefined`。逐字段只在「键存在且形制对」时取值，
// 与 TS 的 `??` 在已通过 validateOverlayConfig 的配置上等价（合法配置里不会出现 null 或错型）。
func EffectiveFromConfig(config *contract.Object, filterFile string) *Effective {
	e := &Effective{
		Active:       "stub",
		Seed:         0,
		GiftCoin:     float64(contract.DefaultGiftCoin),
		Volume:       0.4,
		AudioEnabled: true,
		MaxItems:     8,
		OpsBuffer:    200,
		Enhancer:     EnhancerSwitches{Enabled: false, AckRisk: false},
		FilterPath:   filterFile,
	}
	if config == nil {
		return e
	}
	source := config.Get("source").ObjOrEmpty()
	thresholds := config.Get("thresholds").ObjOrEmpty()
	audio := config.Get("audio").ObjOrEmpty()
	feed := config.Get("feed").ObjOrEmpty()
	enhancer := source.Get("enhancer").ObjOrEmpty()

	if v := source.Get("active"); v.IsString() {
		e.Active = v.Str
	}
	if v := source.Get("seed"); v.IsFiniteNumber() {
		e.Seed = v.Num
	}
	if v := thresholds.Get("giftCoin"); v.IsFiniteNumber() {
		e.GiftCoin = v.Num
	}
	if v := audio.Get("volume"); v.IsFiniteNumber() {
		e.Volume = v.Num
	}
	if v := audio.Get("enabled"); v.IsBool() {
		e.AudioEnabled = v.Bool
	}
	if v := feed.Get("maxItems"); v.IsFiniteNumber() {
		e.MaxItems = v.Num
	}
	if v := feed.Get("opsBuffer"); v.IsFiniteNumber() {
		e.OpsBuffer = v.Num
	}
	if v := enhancer.Get("enabled"); v.IsBool() {
		e.Enhancer.Enabled = v.Bool
	}
	if v := enhancer.Get("ackRisk"); v.IsBool() {
		e.Enhancer.AckRisk = v.Bool
	}
	return e
}

// EffectiveView 是生效值的脱敏投影（session.snapshot 的 config 扩展字段与状态端点共用）。
//
// 键序是契约：source{active,seed,enhancer{enabled,ackRisk}} / thresholds{giftCoin} /
// audio{volume,enabled} / feed{maxItems,opsBuffer} / filter{path}，逐字照 TS 的对象字面量。
func EffectiveView(e *Effective) *contract.Object {
	if e == nil {
		// TS 侧传 undefined 会抛 TypeError；Go 侧不留 panic 面，回一份空投影。
		return contract.NewObject()
	}
	return contract.ObjectOf(
		"source", contract.ObjectOf(
			"active", e.Active,
			"seed", contract.Num(e.Seed),
			"enhancer", contract.ObjectOf("enabled", e.Enhancer.Enabled, "ackRisk", e.Enhancer.AckRisk),
		),
		"thresholds", contract.ObjectOf("giftCoin", contract.Num(e.GiftCoin)),
		"audio", contract.ObjectOf("volume", contract.Num(e.Volume), "enabled", e.AudioEnabled),
		"feed", contract.ObjectOf("maxItems", contract.Num(e.MaxItems), "opsBuffer", contract.Num(e.OpsBuffer)),
		"filter", contract.ObjectOf("path", e.FilterPath),
	)
}

// ---------------------------------------------------------------------------
// 字段规格取数（leaf 的层级与 TS 侧一致：顶层是「段名 → 字段」的平表，段内才有 fields 一层）
// ---------------------------------------------------------------------------

func childField(field *contract.ConfigField, name string) *contract.ConfigField {
	if field == nil {
		return nil
	}
	for _, child := range field.Fields {
		if child.Name == name {
			return child.Field
		}
	}
	return nil
}

// leafField 对应 runtime-config.ts 的 `leaf(...path)`：取不到规格时返回 nil，
// 于是 checkLeaf 报「补丁字段不在契约内」而不是静默放行。
func leafField(path ...string) *contract.ConfigField {
	if len(path) == 0 {
		return nil
	}
	field := contract.FieldByName(path[0])
	for _, key := range path[1:] {
		if field == nil {
			return nil
		}
		field = childField(field, key)
	}
	if field == nil || field.Kind == "" {
		return nil
	}
	return field
}

var patternCache = map[string]*regexp.Regexp{}

func matchPattern(pattern, value string) bool {
	if pattern == "" {
		return false
	}
	if re, ok := patternCache[pattern]; ok {
		return re != nil && re.MatchString(value)
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		patternCache[pattern] = nil
		return false
	}
	patternCache[pattern] = re
	return re.MatchString(value)
}

// ---------------------------------------------------------------------------
// issue 形制
// ---------------------------------------------------------------------------

// IssueObject 把一条 issue 落成线上形制。键序 path/code/message/expected/received
// 取自 TS 的 mkIssue / fail 字面量，回显给运维的拒绝文案按这个序编码。
func IssueObject(issue contract.Issue) *contract.Object {
	return contract.ObjectOf(
		"path", issue.Path,
		"code", issue.Code,
		"message", issue.Message,
		"expected", issue.Expected,
		"received", issue.Received,
	)
}

// IssueObjects 批量投影（nil 与空切片都回空数组，对应 TS 的 `[]`）。
func IssueObjects(issues []contract.Issue) []*contract.Object {
	out := make([]*contract.Object, 0, len(issues))
	for _, issue := range issues {
		out = append(out, IssueObject(issue))
	}
	return out
}

func mkIssue(path, code, message string, expected, received string) contract.Issue {
	return contract.Issue{Path: path, Code: code, Message: message, Expected: expected, Received: received}
}

// jsTypeName 复刻 `typeof value`（null 与数组在 JS 里都是 "object"，与 contract.Describe 不同）。
func jsTypeName(v *contract.Value) string {
	if v == nil {
		return "undefined"
	}
	switch v.Kind {
	case contract.KindMissing:
		return "undefined"
	case contract.KindBool:
		return "boolean"
	case contract.KindNumber:
		return "number"
	case contract.KindString:
		return "string"
	default: // null / array / object
		return "object"
	}
}

func formatBound(f *float64) string {
	if f == nil {
		return "undefined" // JS 模板串里未定义的边界就是这样出现
	}
	return contract.FormatNumber(*f)
}

// expectedOf 复刻 fail() 里的 expected：`String(field.example ?? \`${kind} ${min}–${max}\`)`。
// 字段表里九枚可热改叶子都带 example，退路形制只在字段表改动时才会被读到。
func expectedOf(field *contract.ConfigField) string {
	if field.Example != nil && field.Example.Kind != contract.KindNull && field.Example.Kind != contract.KindMissing {
		return contract.JsString(field.Example)
	}
	s := string(field.Kind)
	if field.Min != nil {
		s += " " + contract.FormatNumber(*field.Min) + "–" + formatBound(field.Max)
	}
	return s
}

// checkLeaf 是本文件自己的叶子判定（次序与 TS 一致：boolean → string(type/enum/const/pattern)
// → number/integer(type/整数/min/max)）。注意它与 contract.checkLeaf 的文案不同形制，
// 热改面逐字对齐 runtime-config.ts，配置校验面逐字对齐 packages/shared/src/config.ts。
func checkLeaf(path []string, value *contract.Value) *contract.Issue {
	field := leafField(path...)
	label := strings.Join(path, ".")
	if field == nil {
		issue := mkIssue(label, "unknown-key", "补丁字段不在契约内", "", "")
		return &issue
	}
	fail := func(code, message, received string) *contract.Issue {
		return &contract.Issue{
			Path: label, Code: code, Message: message,
			Expected: expectedOf(field), Received: received,
		}
	}
	switch field.Kind {
	case contract.FkBoolean:
		if !value.IsBool() {
			return fail("type", "必须是布尔", jsTypeName(value))
		}
		return nil
	case contract.FkString:
		if !value.IsString() {
			return fail("type", "必须是字符串", jsTypeName(value))
		}
		if len(field.Enum) > 0 && !contract.ContainsAny(field.Enum, value.Str) {
			return fail("enum", "只能取 "+contract.JoinSlash(field.Enum), contract.JsString(value))
		}
		if field.Const != nil && field.Const.Kind != contract.KindMissing {
			if value.Str != field.Const.Str {
				return fail("const", "必须等于 "+contract.JsString(field.Const), contract.JsString(value))
			}
		}
		if field.Pattern != "" && !matchPattern(field.Pattern, value.Str) {
			hint := field.PatternHint
			if hint == "" {
				hint = "格式不符"
			}
			return fail("pattern", hint, contract.JsString(value))
		}
		return nil
	default:
		if !value.IsFiniteNumber() {
			return fail("type", "必须是数字", jsTypeName(value))
		}
		if field.Kind == contract.FkInteger && !value.IsInteger() {
			return fail("type", "必须是整数", contract.JsString(value))
		}
		if field.Min != nil && value.Num < *field.Min {
			return fail("min", "不得小于 "+contract.FormatNumber(*field.Min), contract.JsString(value))
		}
		if field.Max != nil && value.Num > *field.Max {
			return fail("max", "不得大于 "+contract.FormatNumber(*field.Max), contract.JsString(value))
		}
		return nil
	}
}

// ---------------------------------------------------------------------------
// LEAF_TARGET：可热改路径 → 扁平生效值上的落点（校验面与写入面共用同一张表）
// ---------------------------------------------------------------------------

type leafEntry struct {
	path   string
	target []string
}

// leafTargets 的声明序即 Object.keys(LEAF_TARGET) 序，也就是拒绝文案里 expected 的连接序。
var leafTargets = []leafEntry{
	{"thresholds.giftCoin", []string{"giftCoin"}},
	{"audio.volume", []string{"volume"}},
	{"audio.enabled", []string{"audioEnabled"}},
	{"feed.maxItems", []string{"maxItems"}},
	{"feed.opsBuffer", []string{"opsBuffer"}},
	{"source.active", []string{"active"}},
	{"source.seed", []string{"seed"}},
	{"source.enhancer.enabled", []string{"enhancer", "enabled"}},
	{"source.enhancer.ackRisk", []string{"enhancer", "ackRisk"}},
}

var (
	// patchablePaths 是 TS 的 [...PATHS]（Set 保插入序）。
	patchablePaths = func() []string {
		out := make([]string, 0, len(leafTargets))
		for _, entry := range leafTargets {
			out = append(out, entry.path)
		}
		return out
	}()
	patchableJoined  = contract.JoinSlash(patchablePaths)
	leafTargetByPath = func() map[string][]string {
		out := map[string][]string{}
		for _, entry := range leafTargets {
			out[entry.path] = entry.target
		}
		return out
	}()
)

// PatchablePaths 列出允许热改的契约路径（声明序）。
func PatchablePaths() []string {
	out := make([]string, len(patchablePaths))
	copy(out, patchablePaths)
	return out
}

func targetOf(path []string) []string {
	return leafTargetByPath[strings.Join(path, ".")]
}

// forEachLeaf 把分段补丁摊成叶子（数组与非对象都是叶子，只有普通对象往下递归）。
func forEachLeaf(patch *contract.Object, at []string, out *[]Leaf) {
	for _, key := range patch.Keys() {
		path := append(append([]string{}, at...), key)
		value := patch.Get(key)
		if value != nil && value.Kind == contract.KindObject {
			forEachLeaf(value.Obj, path, out)
			continue
		}
		*out = append(*out, Leaf{Path: path, Label: strings.Join(path, "."), Value: value})
	}
}

// Leaf 是一条摊平的补丁叶子。
type Leaf struct {
	Path  []string
	Label string
	Value *contract.Value
}

// ValidateReport 对应 TS 的 `{ issues, leaves }`。
type ValidateReport struct {
	Issues []contract.Issue
	Leaves []Leaf
}

// Objects 给出线上形制的 issue 序列（键序固定）。
func (r *ValidateReport) Objects() []*contract.Object { return IssueObjects(r.Issues) }

// filterPathHint 取字段表里名单路径的声明提示（唯一真相在共享包字段表，这里只读不重写）。
var filterPathHint = func() string {
	field := leafField("filter", "path")
	if field == nil || field.PatternHint == "" {
		return "以 .txt 结尾的相对路径"
	}
	return field.PatternHint
}()

// ValidatePatch 校验入站补丁：未知键与非法值都给字段级错误名（DEC-22 的代价项）。
//
// raw 对应 TS 的 `unknown`（非对象补丁要在 path="patch" 上给一条 type issue，
// 所以这里收 *contract.Value 而不是 *contract.Object）。configDir 是限域锚点，
// 空串对应 TS 的「未传」——那时只做词法判定（规格 §4.4）。
func ValidatePatch(raw *contract.Value, configDir string) *ValidateReport {
	issues := []contract.Issue{}
	if raw == nil || raw.Kind != contract.KindObject {
		return &ValidateReport{
			Issues: append(issues, mkIssue("patch", "type", "补丁必须是对象", "object", "")),
			Leaves: []Leaf{},
		}
	}
	patch := raw.Obj
	leaves := []Leaf{}
	for _, key := range patch.Keys() {
		if key == "filter" {
			continue // 网关扩展，单独校验
		}
		value := patch.Get(key)
		if value != nil && value.Kind == contract.KindObject {
			forEachLeaf(value.Obj, []string{key}, &leaves)
			continue
		}
		leaves = append(leaves, Leaf{Path: []string{key}, Label: key, Value: value})
	}
	for _, leaf := range leaves {
		if _, ok := leafTargetByPath[leaf.Label]; !ok {
			issues = append(issues, mkIssue(
				leaf.Label, "unknown-key", "该字段不支持热改", patchableJoined, jsTypeName(leaf.Value)))
			continue
		}
		if issue := checkLeaf(leaf.Path, leaf.Value); issue != nil {
			issues = append(issues, *issue)
		}
	}
	if patch.Has("filter") {
		issues = append(issues, validateFilterBranch(patch.Get("filter"), configDir)...)
	}
	return &ValidateReport{Issues: issues, Leaves: leaves}
}

// validateFilterBranch 是 filter 分支的形状校验 + 限域判定（REQ-46 / DEC-37 / AC-A-53）。
func validateFilterBranch(f *contract.Value, configDir string) []contract.Issue {
	issues := []contract.Issue{}
	if f == nil || f.Kind != contract.KindObject {
		received := jsTypeName(f)
		if f != nil && f.Kind == contract.KindArray {
			received = "array" // TS 在这里显式区分数组（typeof 给不出）
		}
		return append(issues, mkIssue("filter", "type", "filter 必须是对象", "object", received))
	}
	obj := f.Obj
	for _, key := range obj.Keys() {
		if key != "reload" && key != "path" {
			issues = append(issues, mkIssue(
				"filter."+key, "unknown-key", "filter 只支持 reload / path", "reload / path", key))
		}
	}
	if obj.Has("reload") && !obj.Get("reload").IsBool() {
		issues = append(issues, mkIssue(
			"filter.reload", "type", "必须是布尔", "boolean", jsTypeName(obj.Get("reload"))))
	}
	if obj.Has("path") {
		// 形状判定复用同一份声明（REQ-46）：checkLeaf 从字段表读 type / pattern / patternHint，
		// 不在这里重写长度或正则 —— 重写就是 DEC-37 被拒项③（热改分支私有正则）。
		if shape := checkLeaf([]string{"filter", "path"}, obj.Get("path")); shape != nil {
			issues = append(issues, *shape)
			return issues
		}
		value, _ := obj.Get("path").Text()
		confined := paths.ConfineFilterPath(value, configDir)
		if !confined.OK {
			reason := confined.Reason
			if reason == "" {
				reason = "越界"
			}
			issues = append(issues, mkIssue(
				"filter.path", "pattern",
				"名单路径越出配置目录："+reason+"（"+filterPathHint+"）",
				filterPathHint,
				// 回显补丁原值而不是解析结果：AC-A-53 要求拒绝文案里不出现绝对路径
				contract.JsString(obj.Get("path")),
			))
		}
	}
	return issues
}

// ---------------------------------------------------------------------------
// 补丁合并
// ---------------------------------------------------------------------------

// PatchResult 对应 TS 的 PatchResult 联合类型：OK 为假时 Effective 必须为 nil
// （「拒绝时不得返回半成品有效值」由这个不变量表达，而不是靠回滚）。
type PatchResult struct {
	OK        bool
	Effective *Effective
	Changed   []string
	Issues    []contract.Issue
	// RestartSource 是 TS 的同名字段（线上与日志都用 restartSource）：
	// 换源 / 换种子 / 换阈值要重放时间线，REQ-11 的「即时生效」因此表现为「重启数据源而不是重启进程」。
	RestartSource bool
}

// RestartRequired 是 RestartSource 的别名读法（便于按规格口径取值）。
func (r *PatchResult) RestartRequired() bool {
	if r == nil {
		return false
	}
	return r.RestartSource
}

// Touched 是 Changed 的别名读法。
func (r *PatchResult) Touched() []string {
	if r == nil {
		return nil
	}
	return r.Changed
}

// IssueObjects 给出拒绝时的线上形制 issue 序列。
func (r *PatchResult) IssueObjects() []*contract.Object {
	if r == nil {
		return nil
	}
	return IssueObjects(r.Issues)
}

// ApplyPatch 把补丁合进生效值。base 不被就地改写（状态端点随时在读它）。
func ApplyPatch(base *Effective, raw *contract.Value, configDir string) *PatchResult {
	report := ValidatePatch(raw, configDir)
	if len(report.Issues) > 0 {
		return &PatchResult{OK: false, Issues: report.Issues}
	}
	if base == nil {
		base = Defaults()
	}
	effective := base.Clone()
	changed := []string{}
	for _, leaf := range report.Leaves {
		target := targetOf(leaf.Path)
		if target == nil {
			continue
		}
		before := readTarget(effective, target)
		assignTarget(effective, target, leaf.Value)
		if !sameJSValue(before, leaf.Value) {
			changed = append(changed, leaf.Label)
		}
	}
	if raw != nil && raw.Kind == contract.KindObject {
		filterPatch := raw.Obj.Get("filter").ObjOrNil()
		if filterPatch != nil && filterPatch.Has("path") {
			// 走到这里说明 filter.path 已过声明式形状校验 + 限域判定（ValidatePatch 里，先于任何写入）：
			// 被拒的补丁在上面的 issues 就返回了，Effective.FilterPath 不会被换成越界值
			// ——「拒时配置不变」靠的是这个先后顺序，不是靠后面再回滚。
			if v, ok := filterPatch.Get("path").Text(); ok {
				effective.FilterPath = v
				changed = append(changed, "filter.path")
			}
		}
	}
	restart := false
	for _, p := range changed {
		if p == "source.active" || p == "source.seed" || p == "thresholds.giftCoin" {
			restart = true
			break
		}
	}
	return &PatchResult{OK: true, Effective: effective, Changed: changed, RestartSource: restart}
}

func assignTarget(e *Effective, target []string, value *contract.Value) {
	if len(target) != 1 && len(target) != 2 {
		return
	}
	if len(target) == 2 {
		if target[0] != "enhancer" {
			return
		}
		switch target[1] {
		case "enabled":
			if value.IsBool() {
				e.Enhancer.Enabled = value.Bool
			}
		case "ackRisk":
			if value.IsBool() {
				e.Enhancer.AckRisk = value.Bool
			}
		}
		return
	}
	switch target[0] {
	case "active":
		if value.IsString() {
			e.Active = value.Str
		}
	case "seed":
		if value.IsFiniteNumber() {
			e.Seed = value.Num
		}
	case "giftCoin":
		if value.IsFiniteNumber() {
			e.GiftCoin = value.Num
		}
	case "volume":
		if value.IsFiniteNumber() {
			e.Volume = value.Num
		}
	case "audioEnabled":
		if value.IsBool() {
			e.AudioEnabled = value.Bool
		}
	case "maxItems":
		if value.IsFiniteNumber() {
			e.MaxItems = value.Num
		}
	case "opsBuffer":
		if value.IsFiniteNumber() {
			e.OpsBuffer = value.Num
		}
	case "filterPath":
		if value.IsString() {
			e.FilterPath = value.Str
		}
	}
}

func readTarget(e *Effective, target []string) *contract.Value {
	if e == nil || len(target) != 1 && len(target) != 2 {
		return contract.Missing()
	}
	if len(target) == 2 {
		if target[0] != "enhancer" {
			return contract.Missing()
		}
		switch target[1] {
		case "enabled":
			return contract.Bool(e.Enhancer.Enabled)
		case "ackRisk":
			return contract.Bool(e.Enhancer.AckRisk)
		}
		return contract.Missing()
	}
	switch target[0] {
	case "active":
		return contract.Str(e.Active)
	case "seed":
		return contract.Num(e.Seed)
	case "giftCoin":
		return contract.Num(e.GiftCoin)
	case "volume":
		return contract.Num(e.Volume)
	case "audioEnabled":
		return contract.Bool(e.AudioEnabled)
	case "maxItems":
		return contract.Num(e.MaxItems)
	case "opsBuffer":
		return contract.Num(e.OpsBuffer)
	case "filterPath":
		return contract.Str(e.FilterPath)
	}
	return contract.Missing()
}

// sameJSValue 复刻 `===`（含 NaN !== NaN 这条：两边都是 NaN 时判不等，于是记成一次变化）。
func sameJSValue(a, b *contract.Value) bool {
	if a == nil {
		a = contract.Missing()
	}
	if b == nil {
		b = contract.Missing()
	}
	if a.Kind != b.Kind {
		return false
	}
	switch a.Kind {
	case contract.KindMissing, contract.KindNull:
		return true
	case contract.KindBool:
		return a.Bool == b.Bool
	case contract.KindNumber:
		return a.Num == b.Num
	case contract.KindString:
		return a.Str == b.Str
	default:
		return a == b
	}
}

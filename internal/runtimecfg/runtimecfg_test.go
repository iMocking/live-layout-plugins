// runtimecfg 的生效值 / 补丁校验 / 补丁合并 / 投影面用例（对照 dist/gateway/runtime-config.js 的现盘行为）。
package runtimecfg

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

type wantIssue struct {
	path     string
	code     string
	message  string
	expected string
	received string
}

func mustParse(t *testing.T, text string) *contract.Value {
	t.Helper()
	value, err := contract.Parse(text)
	if err != nil {
		t.Fatalf("补丁夹具不是合法 JSON：%v", err)
	}
	return value
}

func assertIssues(t *testing.T, got []contract.Issue, want []wantIssue) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("issue 条数不符：得 %d 条 %+v，期望 %d 条", len(got), got, len(want))
	}
	for i, w := range want {
		g := got[i]
		if g.Path != w.path || g.Code != w.code || g.Message != w.message ||
			g.Expected != w.expected || g.Received != w.received {
			t.Errorf("第 %d 条 issue 不符\n  得：%+v\n  望：{Path:%s Code:%s Message:%s Expected:%s Received:%s}",
				i, g, w.path, w.code, w.message, w.expected, w.received)
		}
	}
}

func base() *Effective { return EffectiveFromConfig(nil, "danmaku-filter.local.txt") }

// 九枚可热改路径：逐条过校验、逐条落到扁平生效值上，且不动其它字段。
func TestValidatePatchLeafTargets(t *testing.T) {
	cases := []struct {
		patch string
		label string
		check func(e *Effective) bool
	}{
		{`{"thresholds":{"giftCoin":6001}}`, "thresholds.giftCoin", func(e *Effective) bool { return e.GiftCoin == 6001 }},
		{`{"audio":{"volume":0.9}}`, "audio.volume", func(e *Effective) bool { return e.Volume == 0.9 }},
		{`{"audio":{"enabled":false}}`, "audio.enabled", func(e *Effective) bool { return e.AudioEnabled == false }},
		{`{"feed":{"maxItems":5}}`, "feed.maxItems", func(e *Effective) bool { return e.MaxItems == 5 }},
		{`{"feed":{"opsBuffer":40}}`, "feed.opsBuffer", func(e *Effective) bool { return e.OpsBuffer == 40 }},
		{`{"source":{"active":"enhancer"}}`, "source.active", func(e *Effective) bool { return e.Active == "enhancer" }},
		{`{"source":{"seed":12}}`, "source.seed", func(e *Effective) bool { return e.Seed == 12 }},
		{`{"source":{"enhancer":{"enabled":true}}}`, "source.enhancer.enabled", func(e *Effective) bool { return e.Enhancer.Enabled }},
		{`{"source":{"enhancer":{"ackRisk":true}}}`, "source.enhancer.ackRisk", func(e *Effective) bool { return e.Enhancer.AckRisk }},
	}
	for _, c := range cases {
		report := ValidatePatch(mustParse(t, c.patch), "")
		if len(report.Issues) != 0 {
			t.Errorf("%s 被拒：%+v", c.patch, report.Issues)
			continue
		}
		if len(report.Leaves) != 1 || report.Leaves[0].Label != c.label {
			t.Errorf("%s 摊平结果不符：%+v", c.patch, report.Leaves)
		}
		result := ApplyPatch(base(), mustParse(t, c.patch), "")
		if !result.OK {
			t.Errorf("%s applyPatch 被拒：%+v", c.patch, result.Issues)
			continue
		}
		if !c.check(result.Effective) {
			t.Errorf("%s 没有落到扁平生效值上：%+v", c.patch, result.Effective)
		}
		// 写入只碰目标字段：其它字段必须与基线一致（TS 侧靠「不长出野键」表达同一条）
		if result.Effective.FilterPath != base().FilterPath {
			t.Errorf("%s 动了名单路径：%q", c.patch, result.Effective.FilterPath)
		}
		if result.Effective.MaxItems != base().MaxItems && c.label != "feed.maxItems" {
			t.Errorf("%s 串改了 feed.maxItems", c.patch)
		}
	}
}

// 合法路径但值越界 / 形制不符：逐字对齐 runtime-config.ts 的 checkLeaf 文案
// （expected 取字段表的 example，与配置校验那套文案不同形制）。
func TestValidatePatchValueIssues(t *testing.T) {
	billion := "1" + strings.Repeat("0", 9)            // 上限读数
	billionPlus5 := "1" + strings.Repeat("0", 8) + "5" // 越线读数（拼出来，不留裸长数字字面量）
	cases := []struct {
		patch string
		want  []wantIssue
	}{
		{`{"audio":{"volume":2}}`, []wantIssue{{"audio.volume", "max", "不得大于 1", "0.4", "2"}}},
		{`{"audio":{"volume":"x"}}`, []wantIssue{{"audio.volume", "type", "必须是数字", "0.4", "string"}}},
		{`{"audio":{"volume":null}}`, []wantIssue{{"audio.volume", "type", "必须是数字", "0.4", "object"}}},
		{`{"audio":{"volume":[1]}}`, []wantIssue{{"audio.volume", "type", "必须是数字", "0.4", "object"}}},
		{`{"thresholds":{"giftCoin":0}}`, []wantIssue{{"thresholds.giftCoin", "min", "不得小于 1", "5000", "0"}}},
		{`{"thresholds":{"giftCoin":1.5}}`, []wantIssue{{"thresholds.giftCoin", "type", "必须是整数", "5000", "1.5"}}},
		{`{"audio":{"enabled":1}}`, []wantIssue{{"audio.enabled", "type", "必须是布尔", "true", "number"}}},
		{`{"feed":{"maxItems":100}}`, []wantIssue{{"feed.maxItems", "max", "不得大于 64", "8", "100"}}},
		{`{"feed":{"opsBuffer":3}}`, []wantIssue{{"feed.opsBuffer", "min", "不得小于 20", "200", "3"}}},
		{`{"source":{"active":"youtube"}}`, []wantIssue{{"source.active", "enum", "只能取 stub / open / enhancer", "stub", "youtube"}}},
		{`{"source":{"seed":-1}}`, []wantIssue{{"source.seed", "min", "不得小于 0", "0", "-1"}}},
		{`{"source":{"seed":` + billionPlus5 + `}}`, []wantIssue{{"source.seed", "max", "不得大于 " + billion, "0", billionPlus5}}},
		{`{"source":{"enhancer":{"enabled":"yes"}}}`, []wantIssue{{"source.enhancer.enabled", "type", "必须是布尔", "false", "string"}}},
		{`{"source":{"enhancer":{"ackRisk":1}}}`, []wantIssue{{"source.enhancer.ackRisk", "type", "必须是布尔", "false", "number"}}},
	}
	for _, c := range cases {
		checkOnePatchIssue(t, c.patch, c.want)
	}
}

func checkOnePatchIssue(t *testing.T, patch string, want []wantIssue) {
	t.Helper()
	report := ValidatePatch(mustParse(t, patch), "")
	assertIssues(t, report.Issues, want)
	if result := ApplyPatch(base(), mustParse(t, patch), ""); result.OK || result.Effective != nil {
		t.Errorf("%s 被拒却没给出 issues：%+v", patch, result)
	}
}

// 契约里存在但不支持热改的段，以及契约外的键：都落到「该字段不支持热改」，
// expected 是 LEAF_TARGET 的声明序（与写入面共用同一张表）。
func TestValidatePatchNotHotReloadable(t *testing.T) {
	cases := []struct {
		patch    string
		label    string
		received string
	}{
		{`{"layout":{"canvas":"1920x1080"}}`, "layout.canvas", "string"},
		{`{"room":{"idRef":"primary"}}`, "room.idRef", "string"},
		{`{"transport":{"gateway":"ws://127.0.0.1:8787"}}`, "transport.gateway", "string"},
		{`{"theme":{"template":"cyber"}}`, "theme.template", "string"},
		{`{"feed":{"no-such-leaf":1}}`, "feed.no-such-leaf", "number"},
		{`{"layout":{"slots":{"frame":{"x":0}}}}`, "layout.slots.frame.x", "number"},
		{`{"nope":true}`, "nope", "boolean"},
	}
	for _, c := range cases {
		report := ValidatePatch(mustParse(t, c.patch), "")
		assertIssues(t, report.Issues, []wantIssue{{
			path: c.label, code: "unknown-key", message: "该字段不支持热改",
			expected: strings.Join(PatchablePaths(), " / "), received: c.received,
		}})
	}
}

func TestValidatePatchNotAnObject(t *testing.T) {
	for _, raw := range []string{`"not-an-object"`, `null`, `[1,2]`, `42`} {
		assertIssues(t, ValidatePatch(mustParse(t, raw), "").Issues,
			[]wantIssue{{"patch", "type", "补丁必须是对象", "object", ""}})
	}
}

func TestValidatePatchFilterBranch(t *testing.T) {
	hint := filterPathHint
	cases := []struct {
		patch string
		want  []wantIssue
	}{
		{`{"filter":"x"}`, []wantIssue{{"filter", "type", "filter 必须是对象", "object", "string"}}},
		{`{"filter":null}`, []wantIssue{{"filter", "type", "filter 必须是对象", "object", "object"}}},
		{`{"filter":[1]}`, []wantIssue{{"filter", "type", "filter 必须是对象", "object", "array"}}},
		{`{"filter":{"nope":1,"reload":"yes"}}`, []wantIssue{
			{"filter.nope", "unknown-key", "filter 只支持 reload / path", "reload / path", "nope"},
			{"filter.reload", "type", "必须是布尔", "boolean", "string"},
		}},
		{`{"filter":{"path":5}}`, []wantIssue{{"filter.path", "type", "必须是字符串", "danmaku-filter.local.txt", "number"}}},
		{`{"filter":{"path":""}}`, []wantIssue{{"filter.path", "pattern", hint, "danmaku-filter.local.txt", ""}}},
		{`{"filter":{"path":"nope.md"}}`, []wantIssue{{"filter.path", "pattern", hint, "danmaku-filter.local.txt", "nope.md"}}},
	}
	for _, c := range cases {
		assertIssues(t, ValidatePatch(mustParse(t, c.patch), "").Issues, c.want)
	}
	for _, ok := range []string{
		`{"filter":{"reload":true}}`,
		`{"filter":{"path":"names.private.txt"}}`,
		`{"filter":{"path":"./ok.txt"}}`,
		`{"filter":{"path":"sub/names.private.txt"}}`,
	} {
		if report := ValidatePatch(mustParse(t, ok), ""); len(report.Issues) != 0 {
			t.Errorf("%s 不该被拒：%+v", ok, report.Issues)
		}
	}
}

// filter.path 的限域：目录内通过、含 `..` 拒（词法逃逸那一步）、绝对路径也拒；
// 拒绝理由只给拒因文案，绝不回显解析后的绝对落点。
func TestValidatePatchFilterConfinement(t *testing.T) {
	drive := volumeName()
	outside := drive + "/outside-of-config.txt"
	dotdot := "../escape.txt"

	report := ValidatePatch(mustParse(t, `{"filter":{"path":"`+dotdot+`"}}`), "")
	if len(report.Issues) != 1 {
		t.Fatalf("`..` 段必须被拒，得 %+v", report.Issues)
	}
	issue := report.Issues[0]
	if issue.Path != "filter.path" || issue.Code != "pattern" {
		t.Errorf("拒绝的 path/code 不符：%+v", issue)
	}
	if !strings.Contains(issue.Message, "名单路径越出配置目录：路径含上级目录段") {
		t.Errorf("拒绝文案没指词法逃逸那一步：%q", issue.Message)
	}
	if !strings.Contains(issue.Message, filterPathHint) {
		t.Errorf("拒绝理由没带上契约声明：%q", issue.Message)
	}
	if issue.Expected != filterPathHint {
		t.Errorf("限域拒绝的 expected 应是声明提示，得 %q", issue.Expected)
	}
	// AC-A-53：回显补丁原值而不是解析结果，拒绝文案里不出现绝对路径
	if issue.Received != dotdot {
		t.Errorf("received 应回显补丁原值，得 %q", issue.Received)
	}

	noAnchor := ValidatePatch(mustParse(t, `{"filter":{"path":"`+outside+`"}}`), "")
	if len(noAnchor.Issues) != 1 {
		t.Fatalf("目录外的绝对路径必须被拒，得 %+v", noAnchor.Issues)
	}
	absIssue := noAnchor.Issues[0]
	// 现盘上字段表的名单形状 `^[A-Za-z0-9._/-]{1,120}\.txt$` 不吃 `:`，也不吃行首 `/`，
	// 所以绝对路径先被形状轴挡下（no-anchor 那一步无从触发）；探针（dist/gateway）同此行为。
	// 形状轴一旦放宽到放行绝对路径，这里立刻改判锚点拒因，不给静默漏检留余地。
	// no-anchor / outside-config-dir 两条拒因本身在 TestLoadFilterListConfinement 里钉死。
	shapeOK := matchPattern(leafField("filter", "path").Pattern, outside)
	if !shapeOK {
		if absIssue.Code != "pattern" || absIssue.Message != filterPathHint {
			t.Errorf("绝对路径应先吃形状拒因：%+v", absIssue)
		}
		if absIssue.Received != outside {
			t.Errorf("received 应回显补丁原值，得 %q", absIssue.Received)
		}
	} else {
		if !strings.Contains(absIssue.Message,
			"名单路径越出配置目录：未提供配置目录锚点，绝对路径无从判定落点") {
			t.Errorf("无锚点的绝对路径应给 no-anchor，得 %+v", absIssue)
		}
	}
	anchored := ValidatePatch(mustParse(t, `{"filter":{"path":"`+outside+`"}}`), "anywhere/config")
	if len(anchored.Issues) != 1 {
		t.Fatalf("带锚点的目录外路径必须被拒，得 %+v", anchored.Issues)
	}
	if shapeOK && !strings.Contains(anchored.Issues[0].Message,
		"名单路径越出配置目录：解析后落在配置目录之外") {
		t.Errorf("带锚点的目录外路径应给落点拒因，得 %+v", anchored.Issues)
	}
}

// 重启条件三字段：改到它们时 restartSource 为真、其余为假。
func TestApplyPatchRestartSource(t *testing.T) {
	cases := []struct {
		patch   string
		changed []string
		restart bool
	}{
		{`{"thresholds":{"giftCoin":7001}}`, []string{"thresholds.giftCoin"}, true},
		{`{"source":{"seed":12}}`, []string{"source.seed"}, true},
		{`{"source":{"active":"open"}}`, []string{"source.active"}, true},
		{`{"audio":{"volume":0.2}}`, []string{"audio.volume"}, false},
		{`{"audio":{"enabled":false}}`, []string{"audio.enabled"}, false},
		{`{"feed":{"maxItems":3}}`, []string{"feed.maxItems"}, false},
		{`{"feed":{"opsBuffer":60}}`, []string{"feed.opsBuffer"}, false},
		{`{"source":{"enhancer":{"enabled":true}}}`, []string{"source.enhancer.enabled"}, false},
		{`{"source":{"enhancer":{"ackRisk":true}}}`, []string{"source.enhancer.ackRisk"}, false},
		{`{"filter":{"path":"names.private.txt"}}`, []string{"filter.path"}, false},
		{`{"filter":{"reload":true}}`, []string{}, false},
		// 同值补丁不谎报变化，也就不触发重放
		{`{"audio":{"volume":0.4}}`, []string{}, false},
		{`{"thresholds":{"giftCoin":5000}}`, []string{}, false},
		{`{"source":{"active":"stub"}}`, []string{}, false},
	}
	for _, c := range cases {
		result := ApplyPatch(base(), mustParse(t, c.patch), "")
		if !result.OK {
			t.Errorf("%s 被拒：%+v", c.patch, result.Issues)
			continue
		}
		if strings.Join(result.Changed, ",") != strings.Join(c.changed, ",") {
			t.Errorf("%s changed 不符：得 %v 望 %v", c.patch, result.Changed, c.changed)
		}
		if result.RestartSource != c.restart {
			t.Errorf("%s 的重放判定不符：得 %v 望 %v", c.patch, result.RestartSource, c.restart)
		}
		if result.RestartRequired() != result.RestartSource {
			t.Errorf("RestartRequired 别名读法与 RestartSource 不一致")
		}
	}
}

func TestApplyPatchRejectedLeavesEverythingAlone(t *testing.T) {
	original := base()
	result := ApplyPatch(original, mustParse(t, `{"audio":{"volume":2},"feed":{"maxItems":5}}`), "")
	if result.OK {
		t.Fatal("一个坏叶子就该整批拒绝（不留半套配置）")
	}
	if result.Effective != nil {
		t.Errorf("拒绝时不得返回半成品有效值：%+v", result.Effective)
	}
	if result.Changed != nil {
		t.Errorf("拒绝时不得报变化：%v", result.Changed)
	}
	// 合法的那一半也不该被写进去
	assertIssues(t, result.Issues, []wantIssue{{"audio.volume", "max", "不得大于 1", "0.4", "2"}})
	if original.Volume != 0.4 || original.MaxItems != 8 {
		t.Errorf("入参被就地改写：%+v", original)
	}
}

func TestApplyPatchCopiesBase(t *testing.T) {
	original := base()
	result := ApplyPatch(original, mustParse(t, `{"audio":{"volume":0.8},"source":{"enhancer":{"enabled":true}}}`), "")
	if !result.OK {
		t.Fatalf("合法补丁被拒：%+v", result.Issues)
	}
	if result.Effective == original {
		t.Fatal("applyPatch 必须返回新对象")
	}
	if original.Volume != 0.4 || original.Enhancer.Enabled {
		t.Errorf("入参必须原样保留：%+v", original)
	}
	nested := ApplyPatch(result.Effective, mustParse(t, `{"source":{"enhancer":{"ackRisk":true}}}`), "")
	if !nested.OK || !nested.Effective.Enhancer.Enabled {
		t.Fatalf("两代生效值串了：%+v", nested)
	}
	if result.Effective.Enhancer.AckRisk {
		t.Error("嵌套的 enhancer 没拷出来，开关互相串")
	}
}

func TestApplyPatchFilterPathStaysRawAndRefusedKeepsOld(t *testing.T) {
	original := base()
	moved := ApplyPatch(original, mustParse(t, `{"filter":{"path":"names.private.txt","reload":true}}`), "")
	if !moved.OK || moved.Effective.FilterPath != "names.private.txt" {
		t.Fatalf("换名单没落到生效值上：%+v", moved)
	}
	if moved.Effective == original {
		t.Error("生效值应是新对象")
	}
	if original.FilterPath != "danmaku-filter.local.txt" {
		t.Error("入参被就地改写")
	}
	blocked := ApplyPatch(original, mustParse(t, `{"filter":{"path":"../escape.txt"}}`), "")
	if blocked.OK {
		t.Fatal("越界名单路径必须被拒")
	}
	if original.FilterPath != "danmaku-filter.local.txt" {
		t.Errorf("被拒的补丁改动了生效路径：%q", original.FilterPath)
	}
}

func TestEffectiveViewKeyOrder(t *testing.T) {
	e := base()
	e.Volume = 0.75
	e.GiftCoin = 8001
	view := EffectiveView(e)
	wantTop := []string{"source", "thresholds", "audio", "feed", "filter"}
	if strings.Join(view.Keys(), ",") != strings.Join(wantTop, ",") {
		t.Errorf("顶层键序不符：%v（期望顺序比对，不是集合比对）", view.Keys())
	}
	source := view.Get("source").Obj
	wantSource := []string{"active", "seed", "enhancer"}
	if strings.Join(source.Keys(), ",") != strings.Join(wantSource, ",") {
		t.Errorf("source 键序不符：%v", source.Keys())
	}
	enhancer := source.Get("enhancer").Obj
	if strings.Join(enhancer.Keys(), ",") != "enabled,ackRisk" {
		t.Errorf("enhancer 键序不符：%v", enhancer.Keys())
	}
	if got := view.Get("audio").Obj.Keys(); strings.Join(got, ",") != "volume,enabled" {
		t.Errorf("audio 键序不符：%v", got)
	}
	if got := view.Get("feed").Obj.Keys(); strings.Join(got, ",") != "maxItems,opsBuffer" {
		t.Errorf("feed 键序不符：%v", got)
	}
	if got := view.Get("thresholds").Obj.Keys(); strings.Join(got, ",") != "giftCoin" {
		t.Errorf("thresholds 键序不符：%v", got)
	}
	if got := view.Get("filter").Obj.Keys(); strings.Join(got, ",") != "path" {
		t.Errorf("filter 键序不符：%v", got)
	}
	if view.Get("audio").Obj.Get("volume").Num != 0.75 || view.Get("thresholds").Obj.Get("giftCoin").Num != 8001 {
		t.Errorf("投影值不符：%s", contract.Encode(view))
	}
	if view.Get("filter").Obj.Get("path").Str != "danmaku-filter.local.txt" {
		t.Error("投影没带名单路径")
	}
	// 投影里不出现扁平字段名（快照与状态端点吃的是契约分段形状）
	if view.Has("volume") || view.Has("audioEnabled") || view.Has("giftCoin") {
		t.Errorf("投影漏出扁平字段：%v", view.Keys())
	}
	if len(EffectiveView(nil).Keys()) != 0 {
		t.Error("nil 生效值应回空投影而不是 panic")
	}
}

func TestEffectiveFromConfigDefaults(t *testing.T) {
	e := base()
	if e.Active != "stub" || e.Seed != 0 || e.GiftCoin != float64(contract.DefaultGiftCoin) ||
		e.Volume != 0.4 || !e.AudioEnabled || e.MaxItems != 8 || e.OpsBuffer != 200 ||
		e.Enhancer.Enabled || e.Enhancer.AckRisk {
		t.Errorf("出厂默认不符：%+v", e)
	}
	if Defaults().FilterPath != "" {
		t.Error("Defaults() 不该凭空造名单路径")
	}
	config, err := contract.Parse(contract.Encode(contract.ExampleConfigObject()))
	if err != nil {
		t.Fatalf("示例配置解析失败：%v", err)
	}
	// 名单路径入参只验「随参数走」这一条，不写死宿主绝对路径
	filterFile := filepath.Join("data", "names.private.txt")
	fromExample := EffectiveFromConfig(config.ObjOrNil(), filterFile)
	if fromExample.GiftCoin != float64(contract.DefaultGiftCoin) || fromExample.MaxItems != 8 ||
		fromExample.Volume != 0.4 || !fromExample.AudioEnabled || fromExample.Active != "stub" {
		t.Errorf("从示例配置派生不符：%+v", fromExample)
	}
	if fromExample.FilterPath != filterFile {
		t.Error("名单路径没随参数走")
	}
	if EffectiveFromConfig(contract.NewObject(), "f.txt").Active != "stub" {
		t.Error("空配置应全部回落出厂默认")
	}
}

func TestIssueObjectKeyOrder(t *testing.T) {
	obj := IssueObject(contract.Issue{
		Path: "a.b", Code: "type", Message: "必须是数字", Expected: "0.4", Received: "string",
	})
	if got := strings.Join(obj.Keys(), ","); got != "path,code,message,expected,received" {
		t.Errorf("issue 键序不符：%s", got)
	}
	if IssueObjects(nil) == nil || len(IssueObjects(nil)) != 0 {
		t.Error("空 issue 序列要回空切片而不是 nil（线上要编成 []）")
	}
}

// 名单装载面用例：parseFilterList 的行判定 + loadFilterList 的正文语义与「无名单」形制（DEC-85）。
package runtimecfg

import (
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// fixtureLoadedTs 是注入时钟的读数（写成幂而不是十进制，避开裸长数字字面量）。
const fixtureLoadedTs = 1e6

func TestParseFilterListLines(t *testing.T) {
	nickA := strings.Repeat("甲", 3)
	nickB := "刷屏昵称"
	tooLong := strings.Repeat("哈", FilterRuleMaxChars+1)
	// CRLF 与 LF 混排：分片只吃掉紧邻换行的那个回车
	parsed := ParseFilterList("# 注释行\r\n\n  \n"+nickA+"\r\n"+nickB+"\n带\x01控制符\n"+tooLong+"\n带\t制表符\n", 3)

	if got := strings.Join(parsed.Terms, "|"); got != nickA+"|"+nickB+"|带\t制表符" {
		t.Errorf("生效规则不符：%q", parsed.Terms)
	}
	if len(parsed.ParseErrors) != 2 {
		t.Fatalf("坏行条数不符：%+v", parsed.ParseErrors)
	}
	if parsed.ParseErrors[0].Line != 8 || parsed.ParseErrors[0].Reason != "含控制字符" {
		t.Errorf("控制字符行不符：%+v（望 line=8）", parsed.ParseErrors[0])
	}
	wantTooLong := "单条规则超过 " + contract.FormatNumber(float64(FilterRuleMaxChars)) + " 字符"
	if parsed.ParseErrors[1].Line != 9 || parsed.ParseErrors[1].Reason != wantTooLong {
		t.Errorf("超长行不符：%+v（望 line=9 reason=%q）", parsed.ParseErrors[1], wantTooLong)
	}
	// 行号从 firstLine 起算（首行索引 0 → 第 3 行），空行与注释也计行数
	if parsed.Lines != 9 {
		t.Errorf("行数不符：%d", parsed.Lines)
	}
	if got := contract.Encode(parsed.ErrorObjects()); !strings.HasPrefix(got, `[{"line":8,"reason":`) {
		t.Errorf("坏行的线上形制（键序 line/reason）不符：%s", got)
	}
}

// 长度上限按 UTF-16 码元计：中日韩字符一字一米，代理对一字两米。
func TestParseFilterListJsLength(t *testing.T) {
	cjkAt := strings.Repeat("囍", FilterRuleMaxChars)     // 120 码元 = 360 字节：必须放行
	cjkOver := strings.Repeat("囍", FilterRuleMaxChars+1) // 121 码元
	emojiAt := strings.Repeat("🙂", FilterRuleMaxChars/2) // 60 枚代理对 = 120 码元：放行
	emojiOver := strings.Repeat("🙂", FilterRuleMaxChars/2+1)
	if contract.JsLen(cjkAt) != FilterRuleMaxChars || contract.JsLen(emojiOver) <= FilterRuleMaxChars {
		t.Fatal("夹具自身的 UTF-16 口径就不对，下面的断言是空的")
	}
	parsed := ParseFilterList(cjkAt+"\n"+cjkOver+"\n"+emojiAt+"\n"+emojiOver, 1)
	if len(parsed.Terms) != 2 {
		t.Errorf("收下条数不符：%+v", parsed.Terms)
	}
	if len(parsed.ParseErrors) != 2 {
		t.Fatalf("坏行条数不符：%+v", parsed.ParseErrors)
	}
	if parsed.ParseErrors[0].Line != 2 || parsed.ParseErrors[1].Line != 4 {
		t.Errorf("坏行行号不符：%+v", parsed.ParseErrors)
	}
}

func TestParseFilterListEdges(t *testing.T) {
	empty := ParseFilterList("", 1)
	if empty.Lines != 1 || len(empty.Terms) != 0 || len(empty.ParseErrors) != 0 {
		t.Errorf("空文本应算一行且无规则：%+v", empty)
	}
	// firstLine 传 0 视作未给（TS 的默认参），行号从 1 起
	fromDefault := ParseFilterList("规则一", 0)
	if len(fromDefault.Terms) != 1 || fromDefault.Terms[0] != "规则一" || len(fromDefault.ParseErrors) != 0 {
		t.Errorf("默认行号下规则不符：%+v", fromDefault)
	}
	trimmed := ParseFilterList("   昵称   \n#  注释带空格  ", 1)
	if len(trimmed.Terms) != 1 || trimmed.Terms[0] != "昵称" {
		t.Errorf("行首尾空白要裁掉、# 起头的要当注释：%+v", trimmed.Terms)
	}
	if len(ParseFilterList("a\tb\rc", 1).ParseErrors) != 0 {
		t.Error("制表符 / 回车不该被判控制字符")
	}
	if len(ParseFilterList("a\x0bb", 1).ParseErrors) != 1 {
		t.Error("垂直制表符该被判控制字符")
	}
}

func TestLoadFilterListTextSemantics(t *testing.T) {
	now := func() float64 { return fixtureLoadedTs }
	rules := "# 名单\n甲昵称\n乙昵称\n带\x01的行\n\n    \n  # 缩进注释\n"

	loaded := LoadFilterList(rules, FilterLoadOptions{Now: now})
	if !loaded.Exists {
		t.Fatalf("正文非空应是 exists：%+v", loaded)
	}
	if strings.Join(loaded.Terms, "|") != "甲昵称|乙昵称" {
		t.Errorf("规则不符：%v", loaded.Terms)
	}
	if len(loaded.ParseErrors) != 1 || loaded.ParseErrors[0].Line != 4 {
		t.Errorf("坏行只跳行、不作废整份名单（行号按正文起算）：%+v", loaded.ParseErrors)
	}
	if want := "已载入 2 条规则；1 行被跳过"; loaded.Detail != want {
		t.Errorf("detail 不符：%q（望 %q）", loaded.Detail, want)
	}
	if loaded.LoadedTs != now() {
		t.Errorf("时钟没注入：%v", loaded.LoadedTs)
	}
	if loaded.Lines != 8 {
		t.Errorf("行数不符：%d", loaded.Lines)
	}
	if clean := LoadFilterList("甲昵称\r\n乙昵称", FilterLoadOptions{}); clean.Detail != "已载入 2 条规则" || !clean.Exists {
		t.Errorf("CRLF 正文与无跳过时的 detail 不符：%+v", clean)
	}

	// 只有注释/空白：trim 后非空 ⇒ exists；规则 0 条；无跳过
	comments := LoadFilterList("# 只有注释\n", FilterLoadOptions{Now: now})
	if !comments.Exists || len(comments.Terms) != 0 || comments.Detail != "已载入 0 条规则" {
		t.Errorf("只有注释的正文形制不符：%+v", comments)
	}
}

func TestLoadFilterListEmptyIsNotAnError(t *testing.T) {
	for _, rules := range []string{"", "   \n\t\n"} {
		empty := LoadFilterList(rules, FilterLoadOptions{})
		if empty.Exists || empty.Detail != filterAbsentDetail {
			t.Errorf("空正文是「无名单」状态而不是错误（rules=%q）：%+v", rules, empty)
		}
		if len(empty.Terms) != 0 || len(empty.ParseErrors) != 0 || empty.Lines != 0 {
			t.Errorf("缺失态的载荷要全空：%+v", empty)
		}
		if empty.LoadedTs <= 0 {
			t.Error("未注入时钟时要落本机时间")
		}
	}

	// 状态端点的 filter 块逐字段手写：六键固定，名单原文与文件路径都不列（REQ-34 / DEC-85）
	view := statusFilterView(LoadFilterList("", FilterLoadOptions{}))
	if keys := strings.Join(view.Keys(), ","); keys != "exists,rules,skipped,parseErrors,loadedTs,detail" {
		t.Errorf("状态端点键序不符：%s", keys)
	}
	for _, key := range []string{"refused", "reason", "terms", "path"} {
		if view.Has(key) {
			t.Errorf("状态端点不该出现 %q 键：%v", key, view.Keys())
		}
	}
	if encoded := contract.Encode(view); strings.Contains(encoded, "/") ||
		strings.Contains(encoded, ".txt") || strings.Contains(encoded, "config") {
		t.Error("状态视图不得带任何名单文件路径")
	}
}

// statusFilterView 复刻 server.ts 的 /status filter 块（只用于把「只出六键 / 不列原文」钉住）。
func statusFilterView(l FilterLoad) *contract.Object {
	items := make([]*contract.Value, 0, len(l.ParseErrors))
	for _, obj := range l.ErrorObjects() {
		items = append(items, contract.ObjectValue(obj))
	}
	return contract.ObjectOf(
		"exists", l.Exists,
		"rules", contract.Int(len(l.Terms)),
		"skipped", contract.Int(len(l.ParseErrors)),
		"parseErrors", contract.Array(items...),
		"loadedTs", contract.Num(l.LoadedTs),
		"detail", l.Detail,
	)
}

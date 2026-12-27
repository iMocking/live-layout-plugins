// 主题背景档的 Go 侧锁（DEC-102 新增「透明」档；此前 contract 包对主题校验没有任何测试）
//
// 断两件事：枚举里每一档都能过校验，以及未知档被拒时**文案与期望集跟着枚举走**。
// 后者是「跨语言镜像漏改」的探测点——TS 侧加成四枚而这里仍是三枚时，`none` 会被网关判非法；
// 反过来的漏改（只改 Go）由 packages/stage/test/theme.test.mjs 的样式表面那条锁咬住。
package contract

import (
	"strings"
	"testing"
)

func themeWithBackgroundKind(kind string) *Object {
	return ObjectOf(
		"template", "cyber",
		"style", "cyber",
		"overrides", ObjectOf("background", ObjectOf("kind", kind)),
	)
}

func TestValidateThemeAcceptsEveryBackgroundKind(t *testing.T) {
	// 4 枚 = plain / gradient / image / none：加第五枚时样式表面与编辑器标签要一起改
	if len(ThemeBackgroundKinds) != 4 {
		t.Errorf("背景档从 4 枚变成 %d 枚：%v", len(ThemeBackgroundKinds), ThemeBackgroundKinds)
	}
	for _, kind := range ThemeBackgroundKinds {
		issues := ValidateThemeConfig(ObjectValue(themeWithBackgroundKind(kind)), "")
		if len(issues) != 0 {
			t.Errorf("%q 档被主题校验拒了：%+v", kind, issues)
		}
	}
}

func TestValidateThemeRejectsUnknownBackgroundKind(t *testing.T) {
	issues := ValidateThemeConfig(ObjectValue(themeWithBackgroundKind("video")), "theme")
	var got *Issue
	for i := range issues {
		if issues[i].Path == "theme.overrides.background.kind" {
			got = &issues[i]
		}
	}
	if got == nil {
		t.Fatalf("未知档位没有落到底景键上：%+v", issues)
	}
	if got.Code != "enum" {
		t.Errorf("code = %q，望 enum", got.Code)
	}
	if !strings.Contains(got.Expected, "none") {
		t.Errorf("期望集没带上透明档（枚举与文案不同源）：%q", got.Expected)
	}
	// 宽松解析不能把非法档位写进结果：ResolveTheme 应回落到默认档
	resolved := ResolveTheme(ObjectValue(themeWithBackgroundKind("video")))
	// ResolveTheme 的产物是解析后的扁平主题（background 在顶层，不是 overrides 下）
	if v := resolved.Get("background").ObjOrEmpty().Get("kind"); v.Str != "plain" {
		t.Errorf("非法档位落进了解析结果：kind = %q，望回落 plain", v.Str)
	}
}

/* ------------------------------------------------------------------ *
 * DEC-107：滚动消息上限的 Go 侧锁（本包此前对 ticker 零断言）
 *
 * 三档都验：超条数（max 码）、单条超字数（pattern 码）、含换行（pattern 码），
 * 并且断言**文案里的数字来自常量本身**——只改常量不改文案、或只改文案不改常量，都会红。
 * 常数取值在这里硬编码一次（150 / 16），跨语言那把锁在
 * packages/stage/test/theme-sync.test.mjs（TS 侧真源比对），两边合起来才咬得住单边漏改。
 * ------------------------------------------------------------------ */

func themeWithTicker(items ...*Value) *Object {
	return ObjectOf(
		"template", "cyber",
		"style", "cyber",
		"overrides", ObjectOf("texts", ObjectOf("tickerMessages", Array(items...))),
	)
}

func tickerIssues(t *testing.T, items ...*Value) []Issue {
	t.Helper()
	issues := ValidateThemeConfig(ObjectValue(themeWithTicker(items...)), "theme")
	var out []Issue
	for _, is := range issues {
		if strings.Contains(is.Path, "tickerMessages") {
			out = append(out, is)
		}
	}
	return out
}

func tickerItems(theme *Object) []string {
	arr := theme.Get("texts").ObjOrEmpty().Get("tickerMessages")
	if !arr.IsArray() {
		return nil
	}
	out := make([]string, 0, len(arr.Arr))
	for _, item := range arr.Arr {
		out = append(out, item.Str)
	}
	return out
}

func TestThemeTickerLimitsMatchAdjudication(t *testing.T) {
	if ThemeTickerItemMax != 150 || ThemeTickerMax != 16 {
		t.Errorf("ticker 上限被单边改动：望 150 字 / 16 条，实为 %d / %d",
			ThemeTickerItemMax, ThemeTickerMax)
	}
}

func TestValidateThemeTickerAcceptsBoundary(t *testing.T) {
	// 满配边界：16 条、每条恰好 150 字符（UTF-16 code unit 口径）都须放行
	items := make([]*Value, 0, ThemeTickerMax)
	for i := 0; i < ThemeTickerMax; i++ {
		items = append(items, Str(strings.Repeat("x", ThemeTickerItemMax)))
	}
	if got := tickerIssues(t, items...); len(got) != 0 {
		t.Errorf("满配边界被拒：%+v", got)
	}
}

func TestValidateThemeTickerRejectsTooManyItems(t *testing.T) {
	items := make([]*Value, 0, ThemeTickerMax+1)
	for i := 0; i < ThemeTickerMax+1; i++ {
		items = append(items, Str("短消息"))
	}
	got := tickerIssues(t, items...)
	if len(got) != 1 {
		t.Fatalf("超条数没有恰好落一条问题：%+v", got)
	}
	is := got[0]
	if is.Code != "max" {
		t.Errorf("code = %q，望 max", is.Code)
	}
	if is.Path != "theme.overrides.texts.tickerMessages" {
		t.Errorf("path = %q，望落在列表本身", is.Path)
	}
	if want := "最多 " + FormatInt(ThemeTickerMax) + " 条"; !strings.Contains(is.Message, want) {
		t.Errorf("文案没跟常量同源：望含 %q，实为 %q", want, is.Message)
	}
	if is.Expected != "<= "+FormatInt(ThemeTickerMax) {
		t.Errorf("expected = %q，望 \"<= %d\"", is.Expected, ThemeTickerMax)
	}
	// 反向臂：少一条就不该红（否则这条 max 是恒真）
	if len(tickerIssues(t, items[:ThemeTickerMax]...)) != 0 {
		t.Errorf("恰好 %d 条也被拒 = max 校验越界", ThemeTickerMax)
	}
}

func TestValidateThemeTickerRejectsOverlongAndNewline(t *testing.T) {
	overlong := strings.Repeat("y", ThemeTickerItemMax+1)
	got := tickerIssues(t, Str("ok"), Str(overlong))
	if len(got) != 1 {
		t.Fatalf("超字数没有恰好落一条问题：%+v", got)
	}
	is := got[0]
	if is.Code != "pattern" || is.Path != "theme.overrides.texts.tickerMessages[1]" {
		t.Errorf("超字数定位或档位不对：code=%q path=%q", is.Code, is.Path)
	}
	if want := "不超过 " + FormatInt(ThemeTickerItemMax) + " 字符"; !strings.Contains(is.Message, want) {
		t.Errorf("文案没跟常量同源：望含 %q，实为 %q", want, is.Message)
	}
	if is.Expected != "string <= "+FormatInt(ThemeTickerItemMax) {
		t.Errorf("expected = %q，望 \"string <= %d\"", is.Expected, ThemeTickerItemMax)
	}
	// 换行（含 \r）走同一档 pattern，且必须点名下标
	for i, bad := range []string{"a\nb", "a\rb", "a\r\nb"} {
		line := tickerIssues(t, Str(bad))
		if len(line) != 1 || line[0].Code != "pattern" {
			t.Errorf("第 %d 种换行形制未被拒：%+v", i+1, line)
			continue
		}
		if !strings.Contains(line[0].Message, "不含换行") {
			t.Errorf("换行被拒的文案没说明原因：%q", line[0].Message)
		}
	}
	// 反向臂：恰好 150 字与单行空串之外的合法值不误报
	if len(tickerIssues(t, Str(strings.Repeat("z", ThemeTickerItemMax)), Str("带 空格 与 ，标点"))) != 0 {
		t.Errorf("边界内的单行消息被误拒")
	}
}

func TestResolveThemeSanitizeClampsTicker(t *testing.T) {
	// 宽松解析：超长的与换行的丢掉、条数截到上限，顺序保持
	items := []string{"留一", strings.Repeat("x", ThemeTickerItemMax+1), "a\nb", "留二"}
	for i := 0; i < ThemeTickerMax; i++ {
		items = append(items, "补"+FormatInt(float64(i)))
	}
	vals := make([]*Value, 0, len(items))
	for _, s := range items {
		vals = append(vals, Str(s))
	}
	kept := tickerItems(ResolveTheme(ObjectValue(themeWithTicker(vals...))))
	if len(kept) > ThemeTickerMax {
		t.Fatalf("宽松解析把条数放过了：保留 %d 条 > %d", len(kept), ThemeTickerMax)
	}
	for _, s := range kept {
		if JsLen(s) > ThemeTickerItemMax || strings.ContainsAny(s, "\r\n") {
			t.Errorf("非法条目进了结果：长度 %d %q", JsLen(s), s)
		}
	}
	if kept[0] != "留一" || kept[1] != "留二" {
		t.Errorf("保留顺序变了：%v", kept[:2])
	}
}

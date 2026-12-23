// 名单装载面用例：parseFilterList 的行判定 + loadFilterList 的限域与「无名单」形制。
package runtimecfg

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

// fixtureLoadedTs 是注入时钟的读数（写成幂而不是十进制，避开裸长数字字面量）。
const fixtureLoadedTs = 1e6

// volumeName 取当前工作目录所在卷标（Windows 给 "D:"，POSIX 给空串），
// 用来拼「绝对形态」的夹具路径而不在源码里写死本机路径。
func volumeName() string {
	wd, err := os.Getwd()
	if err != nil {
		return string(filepath.Separator)
	}
	if v := filepath.VolumeName(wd); v != "" {
		return v
	}
	return string(filepath.Separator)
}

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

// 限域装载：目录内通过、含 `..` 拒且 resolved 为空、无锚点的绝对形态给 no-anchor。
func TestLoadFilterListConfinement(t *testing.T) {
	root := t.TempDir()
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		t.Fatalf("夹具目录创建失败：%v", err)
	}
	mustWrite(t, filepath.Join(configDir, "names.local.txt"), "# 名单\n甲昵称\n乙昵称\n带\x01的行\n")
	now := func() float64 { return fixtureLoadedTs }

	loaded := LoadFilterList("names.local.txt", FilterLoadOptions{ConfigDir: configDir, Now: now})
	if !loaded.Exists {
		t.Fatalf("目录内名单该读到：%+v", loaded)
	}
	if strings.Join(loaded.Terms, "|") != "甲昵称|乙昵称" {
		t.Errorf("规则不符：%v", loaded.Terms)
	}
	if len(loaded.ParseErrors) != 1 || loaded.ParseErrors[0].Line != 4 {
		t.Errorf("坏行只跳行、不作废整份名单：%+v", loaded.ParseErrors)
	}
	if want := "载入 2 条规则，1 行被跳过"; loaded.Detail != want {
		t.Errorf("detail 不符：%q（望 %q）", loaded.Detail, want)
	}
	if loaded.Refused != "" {
		t.Errorf("通过时限域拒绝位应为空：%q", loaded.Refused)
	}
	if loaded.LoadedTs != now() {
		t.Errorf("时钟没注入：%v", loaded.LoadedTs)
	}
	if loaded.Lines != 5 {
		t.Errorf("行数不符：%d", loaded.Lines)
	}
	if !strings.HasPrefix(loaded.Path, filepath.Clean(configDir)) {
		t.Errorf("装载落点应在配置目录内：%q", loaded.Path)
	}
	if clean := LoadFilterList("names.local.txt", FilterLoadOptions{ConfigDir: configDir}); !strings.Contains(clean.Detail, "载入 2 条规则") {
		t.Errorf("未注入时钟时其余字段形制不符：%+v", clean)
	}

	nested := LoadFilterList("sub/names.local.txt", FilterLoadOptions{ConfigDir: configDir})
	if nested.Exists {
		t.Error("子目录不存在时不该读到名单")
	}
	if nested.Refused != "" {
		t.Errorf("目录内的子路径不该被限域拒：%q", nested.Refused)
	}
	if nested.Detail != filterAbsentDetail {
		t.Errorf("读不到要与「无名单」同形：%q", nested.Detail)
	}

	escaped := LoadFilterList("../outside.local.txt", FilterLoadOptions{ConfigDir: configDir})
	if escaped.Exists || escaped.Refused != paths.RefusalOutsideConfigDir {
		t.Errorf("`..` 段必须被限域拒：%+v", escaped)
	}
	if len(escaped.Terms) != 0 || len(escaped.ParseErrors) != 0 || escaped.Lines != 0 {
		t.Errorf("被拒时结果要与「缺失」同形：%+v", escaped)
	}
	if escaped.Detail != filterAbsentDetail {
		t.Errorf("被拒的 detail 要与「不存在」共用一句：%q", escaped.Detail)
	}
	if strings.Contains(escaped.Detail, "outside") || strings.Contains(escaped.Detail, root) {
		t.Errorf("detail 回显了路径：%q", escaped.Detail)
	}
	verdict := paths.ConfineFilterPath("../outside.local.txt", configDir)
	if verdict.OK || verdict.Resolved != "" {
		t.Errorf("被拒时必须给不出可读路径：%+v", verdict)
	}
	if strings.Contains(verdict.Reason, "outside.local.txt") {
		t.Errorf("拒绝短句回显了路径：%q", verdict.Reason)
	}

	absOutside := volumeName() + string(filepath.Separator) + "outside-of-everything.local.txt"
	noAnchor := LoadFilterList(absOutside, FilterLoadOptions{})
	if noAnchor.Exists || noAnchor.Refused != paths.RefusalNoAnchor {
		t.Errorf("无锚点的绝对路径应给 no-anchor：%+v（path=%q）", noAnchor, noAnchor.Path)
	}
	if strings.Contains(noAnchor.Detail, "outside-of-everything") {
		t.Errorf("detail 回显了绝对路径：%q", noAnchor.Detail)
	}
	anchored := LoadFilterList(absOutside, FilterLoadOptions{ConfigDir: configDir})
	if anchored.Exists || anchored.Refused != paths.RefusalOutsideConfigDir {
		t.Errorf("带锚点的目录外绝对路径应被拒：%+v", anchored)
	}
}

func TestLoadFilterListMissingIsNotAnError(t *testing.T) {
	root := t.TempDir()
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		t.Fatalf("夹具目录创建失败：%v", err)
	}
	missing := LoadFilterList("no-such-list.local.txt", FilterLoadOptions{ConfigDir: configDir})
	if missing.Exists || missing.Detail != filterAbsentDetail || missing.Refused != "" {
		t.Errorf("读不到文件是「无名单」状态而不是错误：%+v", missing)
	}
	if len(missing.Terms) != 0 || len(missing.ParseErrors) != 0 || missing.Lines != 0 {
		t.Errorf("缺失态的载荷要全空：%+v", missing)
	}
	if missing.LoadedTs <= 0 {
		t.Error("未注入时钟时要落本机时间")
	}
	// 状态端点的 filter 块逐字段手写：名单原文与限域拒绝位都不列（REQ-34 / AC-A-53）
	view := statusFilterView(missing)
	for _, key := range []string{"refused", "reason", "terms"} {
		if view.Has(key) {
			t.Errorf("状态端点不该出现 %q 键：%v", key, view.Keys())
		}
	}
	if strings.Contains(contract.Encode(view), "outside-of-everything") {
		t.Error("状态视图回显了路径")
	}

	// 目标是个目录：Node 侧给 EISDIR，Go 侧折成同一条「不可读」文案形制（口径差已登记）
	dir := LoadFilterList(".", FilterLoadOptions{ConfigDir: configDir})
	if dir.Exists {
		t.Errorf("目录不是名单：%+v", dir)
	}
	if !(strings.HasPrefix(dir.Detail, filterUnreadable) || dir.Detail == filterAbsentDetail) {
		t.Errorf("目录目标的 detail 形制不符：%q", dir.Detail)
	}
}

// statusFilterView 复刻 server.ts 的 /status filter 块（只用于把「不列 refused / 不列原文」钉住）。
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

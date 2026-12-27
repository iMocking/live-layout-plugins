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

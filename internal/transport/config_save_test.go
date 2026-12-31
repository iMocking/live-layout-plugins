// 参数配置写盘（DEC-92 S1/S2）的断言面：路径判定三条硬边界、合成文档校验先于写盘、
// 原子写失败停在写盘那步、unset 的 removed/absent 两态、空父映射随叶子一起消失、
// 相邻键的注释与键序不动、热改表命中才算 applied、/status.config.overrides 与回执同源。
//
// 夹具纪律：一律 `t.TempDir()` + `paths.GatewayPaths(Overrides{...})`（startTestServer 已是这个形制），
// 绝不碰仓库里的 config/config.local.yaml。
package transport

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
)

// configSaveStart 起一份带模板与（可选）本机覆盖的网关，并返回直连 api 与日志环。
// local 为空串时不写本机覆盖（走「新建」那条腿）。日志环用来断「被写的值不进日志」。
func configSaveStart(t *testing.T, local string) (*Server, inboundAPI, *[]string) {
	t.Helper()
	lines := &[]string{}
	s := startTestServer(t, nil, func(o *Options) {
		o.Logger = logging.New(logging.Options{Sink: collectedSink(lines), KeepLines: 256})
	})
	writeThemeBase(t, s)
	if local != "" {
		writeServerFile(t, s.paths.ConfigLocalFile, local)
	}
	return s, inboundAPI{s: s}, lines
}

// setPayload 拼 `{set: {路径: 值}}`；参数序即载荷键序（服务端按它决定新建映射的追加序）。
func setPayload(pairs ...any) *contract.Value {
	return contract.ObjectValue(contract.ObjectOf("set", contract.ObjectOf(pairs...)))
}

// bothPayload 拼 `{set: {…}, unset: […]}`：一帧里同时改与还原。
func bothPayload(set []any, unsets ...string) *contract.Value {
	items := make([]*contract.Value, 0, len(unsets))
	for _, p := range unsets {
		items = append(items, contract.Str(p))
	}
	return contract.ObjectValue(contract.ObjectOf(
		"set", contract.ObjectOf(set...),
		"unset", contract.Array(items...),
	))
}

func unsetPayload(paths ...string) *contract.Value {
	return bothPayload(nil, paths...)
}

// joinLabels 把读数里的清单压成可比串：字符串元素直接接，对象元素（unset）接 path:status。
func joinLabels(v *contract.Value) string {
	if v == nil || !v.IsArray() {
		return ""
	}
	parts := []string{}
	for _, item := range v.Arr {
		if item.IsString() {
			parts = append(parts, item.Str)
			continue
		}
		parts = append(parts, item.Get("path").Str+":"+item.Get("status").Str)
	}
	return strings.Join(parts, ",")
}

// TestConfigSaveWritesOnlyNamedPaths 断主路径：只改被点名的键路径，其它覆盖键、secrets、键序、
// 注释原样保留；回执是十一键的 config.state，热改表命中的那枚进 applied。
func TestConfigSaveWritesOnlyNamedPaths(t *testing.T) {
	local := "" +
		"# 本机覆盖：阈值与凭据\n" +
		"thresholds:\n" +
		"  giftCoin: 123\n" +
		"audio:\n" +
		"  # 音量注释\n" +
		"  volume: 0.4\n" +
		"feed:\n" +
		"  # 条数注释\n" +
		"  maxItems: 8\n" +
		"  # 缓冲注释\n" +
		"  opsBuffer: 200\n" +
		"secrets:\n" +
		"  rooms:\n" +
		"    primary: \"<占位房间>\"\n"
	s, api, _ := configSaveStart(t, local)
	baseBefore, err := os.ReadFile(s.paths.ConfigBaseFile)
	if err != nil {
		t.Fatalf("读模板失败：%v", err)
	}
	out := api.SaveConfig(bothPayload(
		[]any{"audio.volume", 0.8, "feed.opsBuffer", 300}, "feed.maxItems"))
	if out == nil || !out.Get("ok").Bool {
		t.Fatalf("保存未成功：%s", contract.Encode(out))
	}
	state := out.Get("state")
	wantObjKeys(t, state.Obj,
		"rev,ok,saved,unset,issues,applied,restartSource,restartSections,overrides,seed,effective")
	if state.Get("rev").Num != 1 {
		t.Errorf("rev = %v，应为 1", state.Get("rev").Num)
	}
	if got := joinLabels(state.Get("saved")); got != "audio.volume,feed.opsBuffer" {
		t.Errorf("saved = %q", got)
	}
	if got := joinLabels(state.Get("unset")); got != "feed.maxItems:removed" {
		t.Errorf("unset = %q，应为 feed.maxItems:removed", got)
	}
	// 两枚 set 都在热改表（runtimecfg.PatchablePaths 现读九枚）=> applied 有它们；
	// 被还原的 feed.maxItems 也在表内，但它的值与种子同值，ApplyConfig 不算 changed。
	if got := joinLabels(state.Get("applied")); got != "audio.volume,feed.opsBuffer" {
		t.Errorf("applied = %q，应为 audio.volume,feed.opsBuffer", got)
	}
	if got := joinLabels(state.Get("restartSections")); got != "" {
		t.Errorf("restartSections = %q，本帧没有热改表接不住的段", got)
	}
	if got := joinLabels(state.Get("overrides")); got != "thresholds.giftCoin,audio.volume,feed.opsBuffer" {
		t.Errorf("overrides = %q，应按本机覆盖的文档序且不外显 secrets 段与被还原的那格", got)
	}
	if got := state.Get("seed").Obj.Get("audio.volume").Num; got != 0.4 {
		t.Errorf("seed 的模板值 = %v，应为模板里的 0.4", got)
	}
	if got := state.Get("effective").Obj.Get("audio.volume").Num; got != 0.8 {
		t.Errorf("effective 的落盘值 = %v，应为刚写入的 0.8", got)
	}
	if state.Get("seed").Obj.Has("thresholds.giftCoin") != true {
		t.Error("被覆盖但未改写的 thresholds.giftCoin 也该有 seed / effective 两行")
	}

	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if keys := doc.Keys(); len(keys) != 4 || keys[0] != "thresholds" || keys[1] != "audio" ||
		keys[2] != "feed" || keys[3] != "secrets" {
		t.Errorf("根键序或其它覆盖键未保留：%v", keys)
	}
	if audioKeys := doc.Get("audio").Obj.Keys(); len(audioKeys) != 1 || audioKeys[0] != "volume" {
		t.Errorf("audio 键序不对：%v", audioKeys)
	}
	if got := doc.Get("audio").Get("volume").Num; got != 0.8 {
		t.Errorf("audio.volume 没写进去：%v", got)
	}
	feedKeys := doc.Get("feed").Obj.Keys()
	if len(feedKeys) != 1 || feedKeys[0] != "opsBuffer" {
		t.Errorf("feed 键集不对：%v", feedKeys)
	}
	if got := doc.Get("feed").Get("opsBuffer").Num; got != 300 {
		t.Errorf("feed.opsBuffer 没写进去：%v", got)
	}
	if doc.Get("thresholds").Get("giftCoin").Num != 123 {
		t.Errorf("未点名的覆盖键被改动：%s", contract.Encode(doc.Get("thresholds")))
	}
	if got := doc.Get("secrets").Get("rooms").Get("primary").Str; got != "<占位房间>" {
		t.Errorf("secrets 段被动过：%s", contract.Encode(doc.Get("secrets")))
	}
	raw, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("读本机覆盖失败：%v", err)
	}
	// 留下的注释：文件头、没被动的 audio.volume、被改写值的 feed.opsBuffer（值换了但它自己的注释跟着它）
	for _, want := range []string{"# 本机覆盖：阈值与凭据", "# 音量注释", "# 缓冲注释"} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("注释 %q 被抹掉：%s", want, head(string(raw), 400))
		}
	}
	// 走掉的注释：# 条数注释挂在被还原的 feed.maxItems 身上，删它才带走它，邻居的不动
	if strings.Contains(string(raw), "# 条数注释") {
		t.Errorf("被删那格的注释残留了：%s", head(string(raw), 400))
	}
	if baseAfter, err := os.ReadFile(s.paths.ConfigBaseFile); err != nil ||
		string(baseAfter) != string(baseBefore) {
		t.Error("config.save 动了入库模板 config.yaml")
	}
	if got := s.Effective().Volume; got != 0.8 {
		t.Errorf("运行期音量 = %v，应为 0.8（热改表命中即生效）", got)
	}
	if got := s.Effective().OpsBuffer; got != 300 {
		t.Errorf("运行期 opsBuffer = %v，应为 300", got)
	}
	if got := joinLabels(s.StatusPayload().Get("config").Get("overrides")); got !=
		joinLabels(state.Get("overrides")) {
		t.Errorf("/status.config.overrides = %q，与回执不同源", got)
	}
	// 备份是写盘前的原文（DEC-51 那条原子写纪律在 config.save 上同样成立）
	backup, err := os.ReadFile(filepath.Join(s.paths.ConfigDir, "config.local.bak"))
	if err != nil {
		t.Fatalf("未留下 config.local.bak 备份：%v", err)
	}
	if string(backup) != local {
		t.Error("备份不是写入前的原文")
	}
}

// TestConfigSaveRejectsSecretsPrefixWithoutEchoingValue 断 §7 的第一条硬边界：首段 secrets 整条硬拒，
// 且回执 / 日志两处都不复述被写的值（用一枚可辨认的假凭据当探针）。
func TestConfigSaveRejectsSecretsPrefixWithoutEchoingValue(t *testing.T) {
	const canary = "<占位会话凭据-勿复述>"
	s, api, lines := configSaveStart(t, "thresholds:\n  giftCoin: 123\n")
	before, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("夹具写入失败：%v", err)
	}
	out := api.SaveConfig(setPayload("secrets.rooms.primary", canary))
	if out == nil || out.Get("ok").Bool {
		t.Fatalf("secrets 前缀应硬拒：%s", contract.Encode(out))
	}
	if out.Get("reasonCode").Str != "invalid-payload" {
		t.Errorf("reasonCode = %q，应为 invalid-payload（路径判定先于写盘）", out.Get("reasonCode").Str)
	}
	items := out.Get("issues").Arr
	if len(items) == 0 || items[0].Get("code").Str != "secrets-denied" {
		t.Fatalf("issues = %s，应为 secrets-denied", contract.Encode(out.Get("issues")))
	}
	if strings.Contains(contract.Encode(out), canary) {
		t.Errorf("回执复述了被写的值：%s", head(contract.Encode(out), 300))
	}
	for _, line := range *lines {
		if strings.Contains(line, canary) {
			t.Errorf("日志复述了被写的值：%s", head(line, 300))
		}
	}
	after, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil || string(after) != string(before) {
		t.Error("被拒的写入动了本机覆盖")
	}
	// 同帧里混一枚 secrets 路径：整帧不落盘（一帧一次原子写，不存在部分落盘）
	mixed := api.SaveConfig(bothPayload([]any{"audio.volume", 0.9, "secrets.codes.host", canary}))
	if mixed == nil || mixed.Get("ok").Bool {
		t.Fatalf("混入 secrets 的整帧应拒：%s", contract.Encode(mixed))
	}
	if after2, _ := os.ReadFile(s.paths.ConfigLocalFile); string(after2) != string(before) {
		t.Error("混帧被拒后仍写了 audio.volume（应整帧不落盘）")
	}
	if strings.Contains(contract.Encode(mixed), canary) {
		t.Error("混帧的回执复述了凭据形态的值")
	}
}

// TestConfigSaveRejectsLockedAndConsumerlessPaths 断 D 档（契约 const 钉死）与 E 档（本机暂无消费者）
// 在**服务端**拒收，而不是只在界面不画控件。
func TestConfigSaveRejectsLockedAndConsumerlessPaths(t *testing.T) {
	cases := []struct {
		path string
		code string
	}{
		{"layout.canvas", "const-locked"},
		{"layout.safeInset", "const-locked"},
		{"layout.slots", "no-consumer"},
		{"transport.gateway", "no-consumer"},
		{"transport.devServer", "no-consumer"},
	}
	for _, tc := range cases {
		t.Run(tc.path, func(t *testing.T) {
			s, api, _ := configSaveStart(t, "thresholds:\n  giftCoin: 123\n")
			before, _ := os.ReadFile(s.paths.ConfigLocalFile)
			out := api.SaveConfig(setPayload(tc.path, 1))
			if out == nil || out.Get("ok").Bool {
				t.Fatalf("%s 应拒：%s", tc.path, contract.Encode(out))
			}
			items := out.Get("issues").Arr
			if len(items) == 0 || items[0].Get("code").Str != tc.code {
				t.Fatalf("%s 的 issues = %s，期望 code %s", tc.path,
					contract.Encode(out.Get("issues")), tc.code)
			}
			if after, _ := os.ReadFile(s.paths.ConfigLocalFile); string(after) != string(before) {
				t.Errorf("%s 被拒后仍动了盘", tc.path)
			}
		})
	}
}

// TestConfigSaveRejectsUnknownPaths 断路径必须逐段命中契约的 configFields：未知根、未知子段、
// 指向映射的整条、形制不对的点分串、同帧冲突、空帧都拒。
func TestConfigSaveRejectsUnknownPaths(t *testing.T) {
	cases := []struct {
		name string
		path string
		code string
	}{
		{"未知根", "nope.volume", "unknown-path"},
		{"未知子段", "audio.loudness", "unknown-path"},
		{"映射节点", "audio", "path-not-leaf"},
		{"空段", "audio..volume", "unknown-path"},
		{"首点", ".audio", "unknown-path"},
		{"尾点", "audio.", "unknown-path"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, api, _ := configSaveStart(t, "thresholds:\n  giftCoin: 123\n")
			before, _ := os.ReadFile(s.paths.ConfigLocalFile)
			out := api.SaveConfig(setPayload(tc.path, 1))
			if out == nil || out.Get("ok").Bool {
				t.Fatalf("%s（%s）应拒：%s", tc.name, tc.path, contract.Encode(out))
			}
			items := out.Get("issues").Arr
			if len(items) == 0 || items[0].Get("code").Str != tc.code {
				t.Fatalf("issues = %s，期望 code %s", contract.Encode(out.Get("issues")), tc.code)
			}
			if after, _ := os.ReadFile(s.paths.ConfigLocalFile); string(after) != string(before) {
				t.Errorf("%s 被拒后仍动了盘", tc.name)
			}
		})
	}
	t.Run("同帧冲突", func(t *testing.T) {
		_, api, _ := configSaveStart(t, "thresholds:\n  giftCoin: 123\n")
		out := api.SaveConfig(bothPayload([]any{"audio.volume", 0.5}, "audio.volume"))
		if out == nil || out.Get("ok").Bool {
			t.Fatalf("同一路径同时 set/unset 应拒：%s", contract.Encode(out))
		}
		if got := contract.Encode(out.Get("issues")); !strings.Contains(got, "conflict") {
			t.Errorf("issues 应为 conflict：%s", got)
		}
	})
	t.Run("未知载荷键", func(t *testing.T) {
		_, api, _ := configSaveStart(t, "thresholds:\n  giftCoin: 123\n")
		out := api.SaveConfig(contract.ObjectValue(contract.ObjectOf(
			"set", contract.ObjectOf("audio.volume", 0.5), "drop", 1)))
		if out == nil || out.Get("ok").Bool {
			t.Fatalf("未知字段应拒：%s", contract.Encode(out))
		}
		if got := contract.Encode(out.Get("issues")); !strings.Contains(got, "unknown-key") {
			t.Errorf("issues 应含 unknown-key：%s", got)
		}
	})
	t.Run("空帧不写盘", func(t *testing.T) {
		s, api, _ := configSaveStart(t, "thresholds:\n  giftCoin: 123\n")
		out := api.SaveConfig(contract.ObjectValue(contract.NewObject()))
		if out == nil || out.Get("ok").Bool {
			t.Fatalf("空帧应拒：%s", contract.Encode(out))
		}
		if got := contract.Encode(out.Get("issues")); !strings.Contains(got, "missing") {
			t.Errorf("issues 应含 missing：%s", got)
		}
		if fileExists(filepath.Join(s.paths.ConfigDir, "config.local.bak")) {
			t.Error("空帧不该产生备份")
		}
	})
}

// TestConfigSaveInvalidMergedDocDoesNotWrite 断「种子 + 新覆盖」合成整份文档过 ValidateOverlayConfig，
// 不过则**不落盘**、运行期值不动、不产生备份，回执带 issues。
func TestConfigSaveInvalidMergedDocDoesNotWrite(t *testing.T) {
	const local = "audio:\n  volume: 0.4\n"
	s, api, lines := configSaveStart(t, local)
	before := s.Effective().Volume
	out := api.SaveConfig(setPayload("audio.volume", 9)) // 契约上限 1
	if out == nil || out.Get("ok").Bool {
		t.Fatalf("越界值应拒：%s", contract.Encode(out))
	}
	if out.Get("reasonCode").Str != "config-invalid" {
		t.Errorf("reasonCode = %q，应为 config-invalid", out.Get("reasonCode").Str)
	}
	if got := contract.Encode(out.Get("issues")); !strings.Contains(got, "audio.volume") {
		t.Errorf("issues 没点到出问题的路径：%s", got)
	}
	if raw, err := os.ReadFile(s.paths.ConfigLocalFile); err != nil || string(raw) != local {
		t.Errorf("校验没过却改了本机覆盖：%s", head(string(raw), 200))
	}
	if fileExists(filepath.Join(s.paths.ConfigDir, "config.local.bak")) {
		t.Error("校验没过不该产生备份")
	}
	if got := s.Effective().Volume; got != before {
		t.Errorf("运行期音量被改成 %v（校验没过就不该动）", got)
	}
	for _, line := range *lines {
		if strings.Contains(line, "参数配置已写入") {
			t.Errorf("校验没过却记了写盘成功日志：%s", head(line, 200))
		}
	}
	// 模板里另一枚越界也照样拦住（断的是合成文档整体，不是只盯 set 里那格）
	second := api.SaveConfig(bothPayload([]any{"feed.maxItems", 9999}, "audio.volume"))
	if second == nil || second.Get("ok").Bool {
		t.Fatalf("越界的 feed.maxItems 应拒：%s", contract.Encode(second))
	}
	if raw, err := os.ReadFile(s.paths.ConfigLocalFile); err != nil || string(raw) != local {
		t.Errorf("第二次越界仍动了盘：%s", head(string(raw), 200))
	}
}

// TestConfigSaveUnsetMissingKeyMarksAbsent 断还原不存在的键：ok 仍为 true、unset 里标 absent，
// 不谎报删了东西，也不在盘上补出空映射。
func TestConfigSaveUnsetMissingKeyMarksAbsent(t *testing.T) {
	s, api, _ := configSaveStart(t, "audio:\n  volume: 0.4\n")
	out := api.SaveConfig(unsetPayload("thresholds.giftCoin"))
	if out == nil || !out.Get("ok").Bool {
		t.Fatalf("还原不存在的键应 ok:true：%s", contract.Encode(out))
	}
	items := out.Get("state").Get("unset").Arr
	if len(items) != 1 || items[0].Get("path").Str != "thresholds.giftCoin" ||
		items[0].Get("status").Str != "absent" {
		t.Fatalf("unset = %s，应为 [{thresholds.giftCoin absent}]",
			contract.Encode(out.Get("state").Get("unset")))
	}
	if got := joinLabels(out.Get("state").Get("restartSections")); got != "" {
		t.Errorf("没删掉任何东西却报了需重启的段：%q", got)
	}
	if got := joinLabels(out.Get("state").Get("saved")); got != "" {
		t.Errorf("没有 set 却报了 saved：%q", got)
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if doc.Has("thresholds") {
		t.Errorf("不存在的还原凭空补出了空映射：%s", contract.Encode(doc))
	}
	if keys := doc.Keys(); len(keys) != 1 || keys[0] != "audio" {
		t.Errorf("盘上键集被改动：%v", keys)
	}
}

// TestDeleteYAMLPathRemovesEmptiedParent 断泛化删除助手：叶子删掉后变空的父映射一并删，
// 相邻键的注释与键序不动；被删那格的注释随之消失而不是挂到邻居身上。
func TestDeleteYAMLPathRemovesEmptiedParent(t *testing.T) {
	const src = "" +
		"feed:\n" +
		"  # 条数注释\n" +
		"  maxItems: 8\n" +
		"  # 缓冲注释\n" +
		"  opsBuffer: 200\n" +
		"# 音频段说明\n" +
		"audio:\n" +
		"  # 音量注释\n" +
		"  volume: 0.4\n"
	s, api, _ := configSaveStart(t, src)
	out := api.SaveConfig(unsetPayload("audio.volume"))
	if out == nil || !out.Get("ok").Bool {
		t.Fatalf("还原未成功：%s", contract.Encode(out))
	}
	if got := joinLabels(out.Get("state").Get("unset")); got != "audio.volume:removed" {
		t.Errorf("unset = %q", got)
	}
	raw, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("读本机覆盖失败：%v", err)
	}
	text := string(raw)
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if doc.Has("audio") {
		t.Errorf("audio 已空却没被一起删掉：%s", head(text, 300))
	}
	if keys := doc.Keys(); len(keys) != 1 || keys[0] != "feed" {
		t.Errorf("键序或键集不对：%v", keys)
	}
	for _, want := range []string{"# 条数注释", "# 缓冲注释"} {
		if !strings.Contains(text, want) {
			t.Errorf("相邻键的注释 %q 被抹掉：%s", want, head(text, 300))
		}
	}
	for _, gone := range []string{"# 音量注释", "# 音频段说明"} {
		if strings.Contains(text, gone) {
			t.Errorf("属于被删那一段的注释 %q 残留了：%s", gone, head(text, 300))
		}
	}
	feedKeys := doc.Get("feed").Obj.Keys()
	if len(feedKeys) != 2 || feedKeys[0] != "maxItems" || feedKeys[1] != "opsBuffer" {
		t.Errorf("相邻段的键序不对：%v", feedKeys)
	}
}

// TestSetYAMLPathCreatesIntermediateMappingsInOrder 断泛化写入助手：缺失的中间映射按载荷序
// 追加在父映射尾部，多层路径一次写通。
func TestSetYAMLPathCreatesIntermediateMappingsInOrder(t *testing.T) {
	s, api, _ := configSaveStart(t, "thresholds:\n  giftCoin: 123\n")
	out := api.SaveConfig(setPayload(
		"persist.driver", "sqlite",
		"persist.categories.enter", true,
		"audio.enabled", false,
	))
	if out == nil || !out.Get("ok").Bool {
		t.Fatalf("多层写入未成功：%s", contract.Encode(out))
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	keys := doc.Keys()
	if len(keys) != 3 || keys[0] != "thresholds" || keys[1] != "persist" || keys[2] != "audio" {
		t.Errorf("新建的段没按载荷序追加在尾部：%v", keys)
	}
	cats := doc.Get("persist").Obj.Keys()
	if len(cats) != 2 || cats[0] != "driver" || cats[1] != "categories" {
		t.Errorf("persist 段内键序不对：%v", cats)
	}
	if !doc.Get("persist").Get("categories").Get("enter").Bool {
		t.Errorf("三层路径没写进去：%s", contract.Encode(doc.Get("persist")))
	}
	if doc.Get("audio").Get("enabled").Bool {
		t.Errorf("另一枚新建的映射不对：%s", contract.Encode(doc.Get("audio")))
	}
	if got := joinLabels(out.Get("state").Get("overrides")); got !=
		"thresholds.giftCoin,persist.driver,persist.categories.enter,audio.enabled" {
		t.Errorf("overrides = %q，应按文档序摊到叶子", got)
	}
	// audio.enabled 与 persist.* 不同：它在热改表九枚里，因此不算需重启段
	if got := joinLabels(out.Get("state").Get("restartSections")); got != "persist" {
		t.Errorf("restartSections = %q，应只剩 persist", got)
	}
	if got := joinLabels(out.Get("state").Get("applied")); got != "audio.enabled" {
		t.Errorf("applied = %q，应只有热改表命中的 audio.enabled", got)
	}
}

// TestConfigSaveAppliedOnlyWhenHotTableHit 断 applied 只在热改表（runtimecfg.PatchablePaths，
// 现读九枚）命中时出现；没命中的段落到 restartSections，applied 保持空。
func TestConfigSaveAppliedOnlyWhenHotTableHit(t *testing.T) {
	s, api, _ := configSaveStart(t, "")
	first := api.SaveConfig(setPayload("persist.retentionDays", 7))
	if first == nil || !first.Get("ok").Bool {
		t.Fatalf("第一次保存未成功：%s", contract.Encode(first))
	}
	state := first.Get("state")
	if got := joinLabels(state.Get("applied")); got != "" {
		t.Errorf("persist.retentionDays 不在热改表，applied 应空，得到 %q", got)
	}
	if got := joinLabels(state.Get("restartSections")); got != "persist" {
		t.Errorf("restartSections = %q，应为 persist", got)
	}
	if state.Get("restartSource").Bool {
		t.Error("没走热改就不该报 restartSource")
	}
	// 热改表命中：applied 有它，且与写盘前的值不同才算 changed（模板 giftCoin = 5000，这里写 4321）
	second := api.SaveConfig(setPayload("thresholds.giftCoin", 4321))
	if second == nil || !second.Get("ok").Bool {
		t.Fatalf("第二次保存未成功：%s", contract.Encode(second))
	}
	secondState := second.Get("state")
	if got := joinLabels(secondState.Get("applied")); got != "thresholds.giftCoin" {
		t.Errorf("applied = %q，应为 thresholds.giftCoin", got)
	}
	if got := joinLabels(secondState.Get("restartSections")); got != "" {
		t.Errorf("restartSections = %q，热改接住的帧不该报重启段", got)
	}
	if got := s.Effective().GiftCoin; got != 4321 {
		t.Errorf("运行期阈值 = %v，应为 4321", got)
	}
	// B 档：source.active 命中热改表但要重拨数据源 => restartSource
	third := api.SaveConfig(setPayload("source.seed", 7))
	if third == nil || !third.Get("ok").Bool {
		t.Fatalf("第三次保存未成功：%s", contract.Encode(third))
	}
	thirdState := third.Get("state")
	if got := joinLabels(thirdState.Get("applied")); got != "source.seed" {
		t.Errorf("applied = %q，应为 source.seed", got)
	}
	if got := joinLabels(thirdState.Get("restartSections")); got != "" {
		t.Errorf("restartSections = %q，source.seed 由热改表接住", got)
	}
}

// TestConfigSaveRestartSourceTwoStates 把 `restartSource` 的算式钉成四态对照（DEC-118 的落差乙定性）。
//
// 现读算式（`config_save.go:572`–`:582` + `server.go:642` + `runtimecfg.go:529`–`:536`）：
//
//	restartSource = 写盘成功且重读成功 && 热改表至少接住一格 && ApplyConfig 成功 &&
//	                (changed ∩ {source.active, source.seed, thresholds.giftCoin} ≠ ∅ || 增强通道许可位真变了)
//
// 也就是「**这一帧真的重拨了数据源**」，不是「这一帧点了重拨档那格的名」、更不是「这一帧要重启网关」
// （后者是 `restartSections`）。四态各砍一刀：
//
//	A 热改档但非重拨档（audio.volume）→ false：证明不是「走了热改就 true」
//	B 非热改档（persist.*）→ false：热改表没接住 → 根本不跑 ApplyConfig
//	C 重拨档且值与现值不同（thresholds.giftCoin 5000→4321）→ true
//	D 同一格再存**同一个值**→ false：算式吃的是 ApplyPatch 的 changed（值真变了），不是点名清单
//
// C / D 那一对是本条的要害：同一份 set 清单在两种在盘状态下给不同读数，这不是口径不稳，
// 而是「有没有真的重拨」本来就该不同。单态断言证不出这一点，所以四态都在同一台服务器上顺序跑。
func TestConfigSaveRestartSourceTwoStates(t *testing.T) {
	s, api, _ := configSaveStart(t, "")

	// A：热改表内的 audio.volume，但它不在重拨三格里
	first := api.SaveConfig(setPayload("audio.volume", 0.3))
	if first == nil || !first.Get("ok").Bool {
		t.Fatalf("A 帧未成功：%s", contract.Encode(first))
	}
	aState := first.Get("state")
	if got := joinLabels(aState.Get("applied")); got != "audio.volume" {
		t.Fatalf("A 帧 applied = %q，应为 audio.volume（热改表接住了）", got)
	}
	if aState.Get("restartSource").Bool {
		t.Errorf("A 帧 restartSource = true，但 audio.volume 不在重拨三格里：%s",
			head(contract.Encode(aState), 200))
	}

	// B：热改表外的 persist.*，整帧不跑 ApplyConfig
	second := api.SaveConfig(setPayload("persist.retentionDays", 7))
	if second == nil || !second.Get("ok").Bool {
		t.Fatalf("B 帧未成功：%s", contract.Encode(second))
	}
	bState := second.Get("state")
	if got := joinLabels(bState.Get("applied")); got != "" {
		t.Errorf("B 帧 applied = %q，persist.* 不在热改表应为空", got)
	}
	if bState.Get("restartSource").Bool {
		t.Error("B 帧 restartSource = true，但这一帧压根没走热改")
	}
	if got := joinLabels(bState.Get("restartSections")); got != "persist" {
		t.Errorf("B 帧 restartSections = %q，应为 persist（需重启的段与是否重拨数据源是两根轴）", got)
	}

	// C：重拨三格之一，且写进去的值与现值不同 → 真的重拨了一次
	third := api.SaveConfig(setPayload("thresholds.giftCoin", 4321))
	if third == nil || !third.Get("ok").Bool {
		t.Fatalf("C 帧未成功：%s", contract.Encode(third))
	}
	cState := third.Get("state")
	if got := joinLabels(cState.Get("applied")); got != "thresholds.giftCoin" {
		t.Fatalf("C 帧 applied = %q，应为 thresholds.giftCoin", got)
	}
	if !cState.Get("restartSource").Bool {
		t.Errorf("C 帧 restartSource = false，但 giftCoin 从模板值改成了 4321，数据源该被重拨")
	}
	if got := s.Effective().GiftCoin; got != 4321 {
		t.Errorf("C 帧后运行期阈值 = %v，应为 4321", got)
	}
	if got := joinLabels(cState.Get("restartSections")); got != "" {
		t.Errorf("C 帧 restartSections = %q，热改接住的段不算需重启", got)
	}

	// D：同一格、同一个值再存一遍 → 盘上照写、applied 空、没重拨
	fourth := api.SaveConfig(setPayload("thresholds.giftCoin", 4321))
	if fourth == nil || !fourth.Get("ok").Bool {
		t.Fatalf("D 帧未成功：%s", contract.Encode(fourth))
	}
	dState := fourth.Get("state")
	if got := joinLabels(dState.Get("saved")); got != "thresholds.giftCoin" {
		t.Errorf("D 帧 saved = %q，同值重存也该算写成了", got)
	}
	if got := joinLabels(dState.Get("applied")); got != "" {
		t.Errorf("D 帧 applied = %q，值没变就不该报 changed", got)
	}
	if dState.Get("restartSource").Bool {
		t.Error("D 帧 restartSource = true，但这一帧没有格子的值真的变了（算式被读成「点名即重拨」了）")
	}
	if got := joinLabels(dState.Get("restartSections")); got != "" {
		t.Errorf("D 帧 restartSections = %q，热改表命中的格不算需重启段（哪怕值没变）", got)
	}
}

// TestConfigSaveWriteFailureStopsAtWriteStep 断写盘失败时停在写盘那步：内存配置、运行期值、
// 盘上原文都不动，回执只给原因码不带读数。注入形制：把备份位 config.local.bak 做成目录，
// 于是 WriteAtomic 停在 backup-failed。
func TestConfigSaveWriteFailureStopsAtWriteStep(t *testing.T) {
	const local = "audio:\n  volume: 0.4\n"
	s, api, _ := configSaveStart(t, local)
	backupPath := filepath.Join(s.paths.ConfigDir, "config.local.bak")
	if err := os.MkdirAll(backupPath, 0o755); err != nil {
		t.Fatalf("造备份目录夹具失败：%v", err)
	}
	effectiveBefore := s.Effective().Volume
	statusBefore := s.StatusPayload().Get("config").Get("audio").Get("volume").Num
	overridesBefore := joinLabels(s.StatusPayload().Get("config").Get("overrides"))
	out := api.SaveConfig(setPayload("audio.volume", 0.2))
	if out == nil || out.Get("ok").Bool {
		t.Fatalf("写盘失败应 ok:false：%s", contract.Encode(out))
	}
	if code := out.Get("reasonCode").Str; code != "backup-failed" {
		t.Errorf("reasonCode = %q，应为 backup-failed", code)
	}
	if out.Get("state").Kind != contract.KindMissing {
		t.Errorf("写盘失败不该带 state 读数（停在写盘那步）：%s", contract.Encode(out))
	}
	if raw, err := os.ReadFile(s.paths.ConfigLocalFile); err != nil || string(raw) != local {
		t.Errorf("写盘失败却动了本机覆盖：%s", head(string(raw), 200))
	}
	if got := s.Effective().Volume; got != effectiveBefore {
		t.Errorf("运行期音量被改成 %v（写盘失败就不该动）", got)
	}
	if got := s.StatusPayload().Get("config").Get("audio").Get("volume").Num; got != statusBefore {
		t.Errorf("/status.config 的落盘读数变成 %v（内存配置被提前更新了）", got)
	}
	if got := joinLabels(s.StatusPayload().Get("config").Get("overrides")); got != overridesBefore {
		t.Errorf("/status.config.overrides 变成 %q（写盘失败不该改覆盖清单）", got)
	}
}

// TestConfigStateReadsDiskWithoutWrite 断 config.state 的读数面：没写过也能现读盘，
// overrides 与 /status.config.overrides 同源，secrets 的内容不外显。
func TestConfigStateReadsDiskWithoutWrite(t *testing.T) {
	s, api, _ := configSaveStart(t, "audio:\n  volume: 0.4\nsecrets:\n  rooms:\n    primary: \"<占位房间>\"\n")
	state := api.ConfigState()
	wantObjKeys(t, state,
		"rev,ok,saved,unset,issues,applied,restartSource,restartSections,overrides,seed,effective")
	if got := joinLabels(state.Get("overrides")); got != "audio.volume" {
		t.Errorf("overrides = %q", got)
	}
	if strings.Contains(contract.Encode(state), "占位房间") {
		t.Error("secrets 内容进了 config.state")
	}
	if state.Get("rev").Num != 0 || !state.Get("ok").Bool {
		t.Errorf("未写过时 rev/ok 不对：%s", contract.Encode(state))
	}
	if got := joinLabels(s.StatusPayload().Get("config").Get("overrides")); got != "audio.volume" {
		t.Errorf("/status.config.overrides = %q", got)
	}
	if got := s.StatusPayload().Get("config").Get("audio").Get("volume").Num; got != 0.4 {
		t.Errorf("/status.config 的落盘读数丢了：%s", contract.Encode(s.StatusPayload().Get("config")))
	}
	// config 段仍是 EffectiveView 的四组 + 追加的 overrides（键序：原四组在前）
	wantObjKeys(t, s.StatusPayload().Get("config").Obj, "source,thresholds,audio,feed,overrides")
}

// TestConfigSavePreservesOtherWritersKeys 断三条写面共用一份 config.local.yaml 时互不吃键：
// storage.save 与 theme.save 写过的键在 config.save 之后仍在，反向也一样。
func TestConfigSavePreservesOtherWritersKeys(t *testing.T) {
	s, api, _ := configSaveStart(t, "")
	if out := (inboundAPI{s: s}).SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", true))); out == nil ||
		!out.Get("ok").Bool {
		t.Fatalf("前置 storage.save 未成功：%s", contract.Encode(out))
	}
	if out := api.SaveConfig(setPayload("audio.volume", 0.6)); out == nil || !out.Get("ok").Bool {
		t.Fatalf("config.save 未成功：%s", contract.Encode(out))
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	keys := doc.Keys()
	if len(keys) != 2 || keys[0] != "persist" || keys[1] != "audio" {
		t.Errorf("config.save 吃掉或挪动了 storage 写的键：%v", keys)
	}
	if !doc.Get("persist").Get("enabled").Bool {
		t.Errorf("persist.enabled 被改动：%s", contract.Encode(doc.Get("persist")))
	}
	// 反向：storage.save 之后 config 写的键还在
	if out := (inboundAPI{s: s}).SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", false))); out == nil ||
		!out.Get("ok").Bool {
		t.Fatalf("后置 storage.save 未成功：%s", contract.Encode(out))
	}
	after := readYAMLObject(t, s.paths.ConfigLocalFile)
	if got := after.Get("audio").Get("volume").Num; got != 0.6 {
		t.Errorf("storage.save 抹掉了 config.save 写的 audio.volume：%s", contract.Encode(after.Get("audio")))
	}
}

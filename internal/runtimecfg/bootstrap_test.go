// 装载三态与脱敏视图用例（对照 config.yaml 模板 + config.local.yaml 深合并的现盘行为，DEC-84）。
//
// 夹具一律建在仓库之外的临时目录（t.TempDir），路径全部拼出来：源码里不留绝对路径字面量。
// JSON 是 YAML 1.2 的子集，所以「完整示例配置」夹具仍可用 contract.Encode 生成（yaml.v3 能直接读）；
// 覆盖片段与密钥段则用块形 YAML 字面量，钉住真正的 YAML 入口。
package runtimecfg

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

// 房间号形态的原文一律拼出来，避免在本仓库源码里落下裸数字字面量（REQ-1 的扫描面包含测试）。
var fixtureRoomID = strings.Repeat("7", 8)
var fixtureRoomCode = strings.Join([]string{"zq", "7f", "d2"}, "")

func mustWrite(t *testing.T, file, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatalf("建夹具目录失败：%v", err)
	}
	if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
		t.Fatalf("写夹具文件失败：%v", err)
	}
}

// scratchPaths 造一份指向临时目录的路径集（gatewayPaths 只算路径不建目录，夹具自己建）。
func scratchPaths(t *testing.T, withConfigDir bool) paths.Paths {
	t.Helper()
	repoRoot := t.TempDir()
	p := paths.GatewayPaths(paths.Overrides{RepoRoot: repoRoot})
	if withConfigDir {
		if err := os.MkdirAll(p.ConfigDir, 0o755); err != nil {
			t.Fatalf("建配置目录失败：%v", err)
		}
	}
	return p
}

func validConfigYAML(t *testing.T) string {
	t.Helper()
	return contract.Encode(contract.ObjectValue(contract.ExampleConfigObject()))
}

func templateConfigYAML(t *testing.T) string {
	t.Helper()
	return contract.Encode(contract.ExampleConfigDocument())
}

func TestLoadBootstrapUnconfiguredWhenBaseMissing(t *testing.T) {
	p := scratchPaths(t, true)
	// 本机覆盖存在也不能顶替入库模板：缺 config.yaml 就是未配置态
	mustWrite(t, p.ConfigLocalFile, "thresholds:\n  giftCoin: 123\n")
	if _, err := os.Stat(p.ConfigBaseFile); err == nil {
		t.Fatal("夹具目录里不该有入库模板")
	}
	b := LoadBootstrap(p)
	if b.State != StateUnconfigured {
		t.Fatalf("缺模板必须是未配置态而不是抛错：%+v", b.State)
	}
	if !strings.Contains(b.Message, "未配置") || !strings.Contains(b.Message, "下一步") {
		t.Errorf("失败项必须给出下一步动作：%q", b.Message)
	}
	if !strings.Contains(b.Message, "config.yaml") || !strings.Contains(b.Message, p.ConfigBaseFile) {
		t.Errorf("下一步要指向从版本库恢复的入库模板：%q", b.Message)
	}
	if len(b.Missing) != 1 || b.Missing[0] != p.ConfigBaseFile {
		t.Errorf("missing 要含模板文件路径：%v", b.Missing)
	}
	if len(b.Issues) != 0 {
		t.Errorf("文件缺失不是字段错误：%+v", b.Issues)
	}
	if b.Config != nil || b.Room != nil {
		t.Error("未配置态不得带出配置或房间解析")
	}
	if b.Paths.ConfigBaseFile != p.ConfigBaseFile {
		t.Error("装载结果要原样带回路数集")
	}

	view := RedactedStatus(b)
	if view.Get("state").Str != string(StateUnconfigured) {
		t.Errorf("视图 state 不符：%s", contract.Encode(view))
	}
	if view.Get("room").Kind != contract.KindNull || view.Get("source").Kind != contract.KindNull ||
		view.Get("thresholds").Kind != contract.KindNull {
		t.Errorf("没配置时字段本身要在且为 null：%s", contract.Encode(view))
	}
	if got, want := contract.Encode(view.Get("missing")), contract.Encode(contract.Array(contract.Str(p.ConfigBaseFile))); got != want {
		t.Errorf("视图 missing 不符：%s", got)
	}
	if encoded := contract.Encode(view.Get("issues")); encoded != "[]" {
		t.Errorf("视图 issues 要编成空数组：%s", encoded)
	}
}

// 连配置目录都不存在时同样是未配置态（缺文件 ≠ 缺目录，两者都要能走到）。
func TestLoadBootstrapWithoutConfigDir(t *testing.T) {
	b := LoadBootstrap(scratchPaths(t, false))
	if b.State != StateUnconfigured || len(b.Missing) != 1 {
		t.Fatalf("缺目录也要落未配置态：%+v", b)
	}
}

func TestLoadBootstrapInvalidBaseYAML(t *testing.T) {
	p := scratchPaths(t, true)
	mustWrite(t, p.ConfigBaseFile, "source: [stub\n")
	b := LoadBootstrap(p)
	if b.State != StateInvalid {
		t.Fatalf("畸形 YAML 必须是 invalid：%+v", b.State)
	}
	if !strings.Contains(b.Message, "无法读取") {
		t.Errorf("文案要说明读不动：%q", b.Message)
	}
	if len(b.Issues) != 1 {
		t.Fatalf("期望一条 issue：%+v", b.Issues)
	}
	assertIssues(t, b.Issues, []wantIssue{{
		path: "(file)", code: "type", message: b.Issues[0].Message,
		expected: "yaml", received: paths.ReasonInvalidYAML,
	}})
	if b.Config != nil {
		t.Error("非法配置不得带进运行时")
	}
}

func TestLoadBootstrapInvalidFields(t *testing.T) {
	p := scratchPaths(t, true)
	raw, err := contract.Parse(validConfigYAML(t))
	if err != nil {
		t.Fatalf("示例配置解析失败：%v", err)
	}
	raw.Obj.Get("audio").Obj.Set("volume", contract.Num(42))
	raw.Obj.Get("source").Obj.Set("active", contract.Str("bilibili"))
	mustWrite(t, p.ConfigBaseFile, contract.Encode(raw.Obj))

	b := LoadBootstrap(p)
	if b.State != StateInvalid {
		t.Fatalf("字段非法必须是 invalid：%+v", b.State)
	}
	if len(b.Issues) < 2 {
		t.Fatalf("要给逐条字段级错误名：%+v", b.Issues)
	}
	named := make([]string, 0, len(b.Issues))
	for _, issue := range b.Issues {
		named = append(named, issue.Code+"@"+issue.Path)
	}
	if strings.Join(named, ",") != "enum@source.active,max@audio.volume" {
		t.Errorf("字段级错误名不符：%v", named)
	}
	if !strings.Contains(b.Message, "下一步") || !strings.Contains(b.Message, p.ConfigLocalFile) ||
		!strings.Contains(b.Message, p.ConfigBaseFile) {
		t.Errorf("要给出修复动作与两个目标文件：%q", b.Message)
	}
	if !strings.Contains(b.Message, "配置字段非法：") {
		t.Errorf("messageFor 的拼法不符：%q", b.Message)
	}
	if b.Config != nil {
		t.Error("非法配置不得带出 config")
	}
}

func TestLoadBootstrapInvalidLocalYAML(t *testing.T) {
	p := scratchPaths(t, true)
	mustWrite(t, p.ConfigBaseFile, validConfigYAML(t))
	mustWrite(t, p.ConfigLocalFile, "audio: [1, 2\n")
	b := LoadBootstrap(p)
	if b.State != StateInvalid {
		t.Fatalf("本机覆盖坏 YAML 必须是 invalid：%+v", b.State)
	}
	if !strings.Contains(b.Message, "本机覆盖配置无法读取") {
		t.Errorf("文案要指名本机覆盖：%q", b.Message)
	}
	if len(b.Issues) != 1 {
		t.Fatalf("期望一条 file 级 issue：%+v", b.Issues)
	}
	assertIssues(t, b.Issues, []wantIssue{{
		path: "(file)", code: "type", message: b.Issues[0].Message,
		expected: "yaml", received: paths.ReasonInvalidYAML,
	}})
	if b.Config != nil {
		t.Error("本机覆盖非法时不得带出 config")
	}
}

func TestLoadBootstrapEmptyOrCommentOnlyLocalStaysNormal(t *testing.T) {
	cases := []struct {
		name    string
		content string
	}{
		{"空文件", ""},
		{"只有空白", "  \n\n   \n"},
		{"只有注释", "# 本机覆盖先留空\n# 待填 secrets\n"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := scratchPaths(t, true)
			mustWrite(t, p.ConfigBaseFile, validConfigYAML(t))
			mustWrite(t, p.ConfigLocalFile, c.content)
			b := LoadBootstrap(p)
			if b.State == StateInvalid {
				t.Fatalf("空/纯注释本机覆盖不该把配置打成 invalid：%s / %+v", b.Message, b.Issues)
			}
			if b.State != StateUnconfigured {
				t.Fatalf("模板无密钥时应为未配置态：%s", b.State)
			}
			if b.Config == nil || b.Config.Get("source").Get("active").Str != "stub" {
				t.Fatalf("模板配置没有保留下来：%+v", b.Config)
			}
			if len(b.Issues) != 0 {
				t.Errorf("不应产生字段级 issue：%+v", b.Issues)
			}
		})
	}
}

func TestLoadBootstrapInvalidLocalFields(t *testing.T) {
	p := scratchPaths(t, true)
	mustWrite(t, p.ConfigBaseFile, validConfigYAML(t))
	mustWrite(t, p.ConfigLocalFile, "audio:\n  volume: 42\n")
	b := LoadBootstrap(p)
	if b.State != StateInvalid {
		t.Fatalf("合并后字段非法必须是 invalid：%+v", b.State)
	}
	assertIssues(t, b.Issues, []wantIssue{{
		path: "audio.volume", code: "max", message: b.Issues[0].Message,
		expected: "<= 1", received: "number",
	}})
	if !strings.Contains(b.Message, p.ConfigLocalFile) || !strings.Contains(b.Message, p.ConfigBaseFile) {
		t.Errorf("修复文案要点名两份文件：%q", b.Message)
	}
	if b.Config != nil {
		t.Error("非法配置不得带出 config")
	}
}

func TestLoadBootstrapLocalUnreadable(t *testing.T) {
	p := scratchPaths(t, true)
	mustWrite(t, p.ConfigBaseFile, validConfigYAML(t))
	if err := os.MkdirAll(p.ConfigLocalFile, 0o755); err != nil {
		t.Fatalf("造本机覆盖目录失败：%v", err)
	}
	b := LoadBootstrap(p)
	if b.State != StateInvalid {
		t.Fatalf("本机覆盖不可读必须是 invalid：%+v", b.State)
	}
	if !strings.Contains(b.Message, "本机覆盖配置无法读取（"+paths.ReasonUnreadable+"）") {
		t.Errorf("文案要说明不可读：%q", b.Message)
	}
	assertIssues(t, b.Issues, []wantIssue{{
		path: "(file)", code: "type", message: b.Issues[0].Message,
		expected: "yaml", received: paths.ReasonUnreadable,
	}})
}

// 配置合法但密钥缺失 / 值是占位形态 / 只缺一半：都是未配置态，且 config 仍然可用。
func TestLoadBootstrapUnconfiguredSecretRefs(t *testing.T) {
	p := scratchPaths(t, true)
	mustWrite(t, p.ConfigBaseFile, validConfigYAML(t))
	// 本机覆盖缺省是合法的（不算错）
	b := LoadBootstrap(p)
	if b.State != StateUnconfigured {
		t.Fatalf("缺密钥必须是未配置态：%+v", b.State)
	}
	if len(b.Missing) != 1 || b.Missing[0] != "secrets（未找到 config/config.local.yaml 的 secrets 段）" {
		t.Errorf("missing 要指名缺 config.local.yaml 的 secrets 段：%v", b.Missing)
	}
	if !strings.Contains(b.Message, p.ConfigLocalFile) || !strings.Contains(b.Message, "下一步") ||
		!strings.Contains(b.Message, "secrets 段") {
		t.Errorf("文案要指向本机覆盖的 secrets 段与下一步：%q", b.Message)
	}
	if !strings.Contains(b.Message, "secrets.rooms.primary") || !strings.Contains(b.Message, "secrets.codes.host") {
		t.Errorf("下一步要点名引用名：%q", b.Message)
	}
	if b.Config == nil || b.Config.Get("source").Get("active").Str != "stub" {
		t.Error("配置本身仍然合法可用")
	}
	if b.Config != nil && b.Config.Has("secrets") {
		t.Error("secrets 段必须在校验前剥掉，不得进入运行时 config")
	}
	if b.Room == nil || b.Room.IDRef != "primary" || b.Room.CodeRef != "host" {
		t.Errorf("房间引用名要给出：%+v", b.Room)
	}
	if b.Room != nil && (b.Room.HasRoomID || b.Room.HasCode) {
		t.Error("未配置时不得凭空造出房间号")
	}
	if b.Room != nil && !strings.HasPrefix(b.Room.Summary, "未配置") {
		t.Errorf("摘要形制不符：%q", b.Room.Summary)
	}
	if b.Room != nil {
		if strings.HasPrefix(b.Message, "未配置：未配置") {
			t.Errorf("未配置前缀重复：%q", b.Message)
		}
		if !strings.HasPrefix(b.Message, b.Room.Summary+"。下一步：") {
			t.Errorf("message 应以 Room.Summary 起头：%q", b.Message)
		}
	}

	// 入库模板自带 secrets 占位段：值是占位形态也是未配置态
	p2 := scratchPaths(t, true)
	mustWrite(t, p2.ConfigBaseFile, templateConfigYAML(t))
	b2 := LoadBootstrap(p2)
	if b2.State != StateUnconfigured {
		t.Fatalf("占位密钥必须是未配置态：%+v", b2.State)
	}
	joint := strings.Join(b2.Missing, "|")
	if !strings.Contains(joint, "rooms.primary（占位值）") || !strings.Contains(joint, "codes.host（占位值）") {
		t.Errorf("missing 要标出占位值：%v", b2.Missing)
	}
	if b2.Config == nil || b2.Config.Has("secrets") {
		t.Errorf("模板的 secrets 段不得进入运行时 config：%+v", b2.Config)
	}

	// 本机覆盖只填了 rooms：missing 只剩 codes（且是从模板占位段深合并后的结果）
	p3 := scratchPaths(t, true)
	mustWrite(t, p3.ConfigBaseFile, templateConfigYAML(t))
	mustWrite(t, p3.ConfigLocalFile, "secrets:\n  rooms:\n    primary: \""+fixtureRoomID+"\"\n")
	b3 := LoadBootstrap(p3)
	if b3.State != StateUnconfigured || len(b3.Missing) != 1 || b3.Missing[0] != "codes.host（占位值）" {
		t.Errorf("只缺身份码时 missing 要只剩一条：%+v", b3.Missing)
	}
	if b3.Room == nil || !b3.Room.HasRoomID || b3.Room.RoomID != fixtureRoomID || b3.Room.HasCode {
		t.Errorf("rooms 已填要反映在解析结果里：%+v", b3.Room)
	}
	if b3.Config == nil || b3.Config.Has("secrets") {
		t.Error("深合并后的 secrets 同样不得进入运行时 config")
	}
}

func TestLoadBootstrapReadyAndRedactedStatus(t *testing.T) {
	p := scratchPaths(t, true)
	mustWrite(t, p.ConfigBaseFile, templateConfigYAML(t))
	// 本机覆盖只写差异键：改一个阈值 + 填真密钥；其余字段沿用模板默认值
	mustWrite(t, p.ConfigLocalFile, ""+
		"thresholds:\n"+
		"  giftCoin: 88\n"+
		"secrets:\n"+
		"  rooms:\n"+
		"    primary: \""+fixtureRoomID+"\"\n"+
		"  codes:\n"+
		"    host: \""+fixtureRoomCode+"\"\n")
	b := LoadBootstrap(p)
	if b.State != StateReady {
		t.Fatalf("模板 + 本机覆盖合出密钥齐备应是 ready：%+v", b.State)
	}
	if !strings.HasPrefix(b.Message, "已配置：") {
		t.Errorf("ready 文案形制不符：%q", b.Message)
	}
	if len(b.Issues) != 0 || len(b.Missing) != 0 {
		t.Errorf("ready 态不留错误：%+v %v", b.Issues, b.Missing)
	}
	if b.Room == nil || !b.Room.HasRoomID || b.Room.RoomID != fixtureRoomID {
		t.Fatalf("房间原文只进本机内存：%+v", b.Room)
	}
	if strings.Contains(b.Room.Summary, fixtureRoomID) {
		t.Error("摘要不得回显房间号")
	}
	if !strings.Contains(b.Room.Summary, "code=set(len=") {
		t.Errorf("摘要只说在不在、多长：%q", b.Room.Summary)
	}
	if b.Config == nil || b.Config.Has("secrets") {
		t.Fatal("secrets 段必须在校验前剥掉")
	}
	if b.Config.Get("thresholds").Obj.Get("giftCoin").Num != 88 {
		t.Errorf("本机覆盖未生效：%s", contract.Encode(b.Config.Get("thresholds")))
	}
	if !b.Config.Get("audio").Obj.Get("enabled").Bool || b.Config.Get("source").Obj.Get("active").Str != "stub" {
		t.Error("模板里未被覆盖的默认值必须保留（对象深合并）")
	}
	configDump := contract.Encode(b.Config)
	if strings.Contains(configDump, fixtureRoomID) || strings.Contains(configDump, fixtureRoomCode) {
		t.Errorf("运行时 config 不得带上密钥原文：%s", configDump)
	}
	if b.Config.Get("secrets").Kind != contract.KindMissing {
		t.Error("运行时 config 不得带上 secrets 键")
	}

	view := RedactedStatus(b)
	wantKeys := []string{"state", "message", "missing", "issues", "source", "thresholds", "room"}
	if strings.Join(view.Keys(), ",") != strings.Join(wantKeys, ",") {
		t.Errorf("视图键序不符：%v（望 %v）", view.Keys(), wantKeys)
	}
	room := view.Get("room").Obj
	if strings.Join(room.Keys(), ",") != "idRef,codeRef,summary" {
		t.Errorf("room 键序不符：%v", room.Keys())
	}
	if room.Get("idRef").Str != "primary" || room.Get("codeRef").Str != "host" {
		t.Errorf("room 引用名不符：%s", contract.Encode(room))
	}
	if view.Get("source").Obj.Get("active").Str != "stub" {
		t.Errorf("source 投影不符：%s", contract.Encode(view.Get("source")))
	}
	if view.Get("thresholds").Obj.Get("giftCoin").Num != 88 {
		t.Errorf("thresholds 投影不符：%s", contract.Encode(view.Get("thresholds")))
	}

	// 状态端点的脱敏判据：房间号 / 身份码原文一律不出（REQ-34 / REQ-21）。
	// 这里**不 import internal/redact**：该包的 cookieHeaderRe 用了 Go RE2 不接受的 `\u00a0`
	// 形制，MustCompile 在包初始化阶段就 panic（已按现盘事实登记）。等那处修好，
	// 本用例还应补一条 `redact.FindLeaks(dump) == 0`。
	dump := contract.Encode(view)
	if strings.Contains(dump, fixtureRoomID) {
		t.Error("状态端点不得含房间号原文（REQ-21 / REQ-34）")
	}
	if strings.Contains(dump, fixtureRoomCode) {
		t.Error("状态端点不得含身份码原文")
	}
	if runs := roomIDShapedRuns(dump); len(runs) > 0 {
		t.Errorf("视图里仍有房间号形态的裸数字串：%v / %s", runs, dump)
	}
	if idx := credentialShapedRuns(dump); len(idx) > 0 {
		t.Errorf("视图里仍有赋值形制的密钥：%v / %s", idx, dump)
	}
	if strings.Contains(contract.Encode(view.Get("room")), fixtureRoomID) {
		t.Error("room 块只给引用名与摘要")
	}
	if !strings.Contains(b.Room.Summary, "set(len=") {
		t.Errorf("摘要要只说在不在、多长：%q", b.Room.Summary)
	}
}

// 未配置态的 issues / missing 必须是可编码的空数组与字符串数组（状态端点逐字段一致性）。
func TestRedactedStatusShapesWithoutConfig(t *testing.T) {
	b := LoadBootstrap(scratchPaths(t, false))
	view := RedactedStatus(b)
	encoded := contract.Encode(view)
	if !strings.Contains(encoded, `"issues":[]`) || !strings.Contains(encoded, `"missing":[`) {
		t.Errorf("空集合形制不符：%s", encoded)
	}
	if strings.Contains(encoded, fixtureRoomID) || strings.Contains(encoded, "access_secret=") {
		t.Errorf("未配置态视图不该带敏感形态：%s", encoded)
	}
	if strings.Contains(encoded, fixtureRoomCode) {
		t.Errorf("未配置态不该带身份码：%s", encoded)
	}
}

// Bootstrap.Secrets 只作进程内传递（eventstore 解析 databases DSN）；脱敏视图与 /status 不得外显。
func TestBootstrapSecretsInternalOnly(t *testing.T) {
	p := scratchPaths(t, true)
	mustWrite(t, p.ConfigBaseFile, templateConfigYAML(t))
	dsn := "postgres://dbuser@localhost:5432/dbname"
	mustWrite(t, p.ConfigLocalFile,
		"secrets:\n"+
			"  rooms:\n    primary: \""+fixtureRoomID+"\"\n"+
			"  codes:\n    host: \""+fixtureRoomCode+"\"\n"+
			"  databases:\n    events:\n      dsn: \""+dsn+"\"\n")
	b := LoadBootstrap(p)
	if b.State != StateReady {
		t.Fatalf("夹具应装载为 ready：state=%s message=%s", b.State, b.Message)
	}
	if b.Secrets == nil || b.Secrets.Get("databases").ObjOrNil() == nil {
		t.Fatalf("Bootstrap.Secrets 未带出 databases：%+v", b.Secrets)
	}
	if state, _ := contract.ResolveDsn(b.Secrets, "events"); state != contract.RefPresent {
		t.Errorf("ResolveDsn(events) = %q，望 present", state)
	}
	view := RedactedStatus(b)
	if view.Has("secrets") {
		t.Errorf("RedactedStatus 不得含 secrets 键：%s", contract.Encode(view))
	}
	encoded := contract.Encode(view)
	if strings.Contains(encoded, dsn) {
		t.Errorf("脱敏视图泄漏了 DSN：%s", encoded)
	}
	if strings.Contains(encoded, fixtureRoomID) || strings.Contains(encoded, fixtureRoomCode) {
		t.Errorf("脱敏视图泄漏了房间标识：%s", encoded)
	}
}

/* ------------------------------------------------------------------ *
 * 泄漏自检（本地复刻 redact 的两条尺，绕开该包当前的 init panic）
 * ------------------------------------------------------------------ */

// bareDigitRun 是房间号形态：6–10 位纯数字（redact 的 BARE_DIGITS 同一条尺）。
var bareDigitRun = regexp.MustCompile(`[0-9]{6,10}`)

func roomIDShapedRuns(text string) []string {
	if hits := bareDigitRun.FindAllString(text, -1); hits != nil {
		return hits
	}
	return nil
}

// credentialAssign 抓「密钥键名 + 赋值符」这种把原文写进产物的形制（REQ-21 的禁止面）。
var credentialAssign = regexp.MustCompile(`(?i)(access_secret|access_key|sessdata|buvid3|bili_jct|cookie)\s*[=:]`)

func credentialShapedRuns(text string) []string {
	if hits := credentialAssign.FindAllString(text, -1); hits != nil {
		return hits
	}
	return nil
}

// TestLoadBootstrapEnhancerNeedsNoCode 锁 DEC-100 的装载面：enhancer 通道只填房号就算就绪，
// 且下一步文案不许再点名身份码——「叫你去填一个这一轮不要求的键」正是「配了却没弹幕」最难归因的地方。
func TestLoadBootstrapEnhancerNeedsNoCode(t *testing.T) {
	p := scratchPaths(t, true)
	mustWrite(t, p.ConfigBaseFile, templateConfigYAML(t))
	mustWrite(t, p.ConfigLocalFile, "source:\n  active: enhancer\n  enhancer:\n    enabled: true\n    ackRisk: true\nsecrets:\n  rooms:\n    primary: \""+fixtureRoomID+"\"\n")
	b := LoadBootstrap(p)
	if b.State != StateReady {
		t.Fatalf("enhancer 只缺身份码不该判未配置：%+v missing=%v msg=%q issues=%+v", b.State, b.Missing, b.Message, b.Issues)
	}
	if b.Room == nil || b.Room.NeedCode {
		t.Fatalf("Room.NeedCode 要为假：%+v", b.Room)
	}
	if strings.Contains(b.Message, "secrets.codes.") {
		t.Errorf("就绪态文案不该点身份码的名：%q", b.Message)
	}
	if b.Config == nil || b.Config.Get("source").Get("active").Str != "enhancer" {
		t.Error("本机覆盖的通道名要落进生效配置")
	}

	// 对照臂：同样的 secrets，通道换成 stub 就把身份码算回缺项（规则只放宽 enhancer 一枚）
	p2 := scratchPaths(t, true)
	mustWrite(t, p2.ConfigBaseFile, templateConfigYAML(t))
	mustWrite(t, p2.ConfigLocalFile, "secrets:\n  rooms:\n    primary: \""+fixtureRoomID+"\"\n")
	b2 := LoadBootstrap(p2)
	if b2.State != StateUnconfigured || len(b2.Missing) != 1 || b2.Missing[0] != "codes.host（占位值）" {
		t.Errorf("stub 通道仍要算身份码缺项：%+v missing=%v", b2.State, b2.Missing)
	}
	if !strings.Contains(b2.Message, "secrets.codes.host") || !strings.Contains(b2.Message, "secrets.rooms.primary") {
		t.Errorf("stub 的下一步要点名两枚引用：%q", b2.Message)
	}

	// enhancer 且房号也没填：缺项只剩房号，文案只指房号
	p3 := scratchPaths(t, true)
	mustWrite(t, p3.ConfigBaseFile, templateConfigYAML(t))
	mustWrite(t, p3.ConfigLocalFile, "source:\n  active: enhancer\n  enhancer:\n    enabled: true\n    ackRisk: true\n")
	b3 := LoadBootstrap(p3)
	if b3.State != StateUnconfigured || len(b3.Missing) != 1 || b3.Missing[0] != "rooms.primary（占位值）" {
		t.Errorf("enhancer 缺房号要照判未配置：%+v missing=%v", b3.State, b3.Missing)
	}
	if strings.Contains(b3.Message, "secrets.codes.host") {
		t.Errorf("免掉的键不许出现在下一步文案里：%q", b3.Message)
	}
	if !strings.HasPrefix(b3.Message, b3.Room.Summary+"。下一步：") {
		t.Errorf("message 仍要以 Room.Summary 起头：%q", b3.Message)
	}
}

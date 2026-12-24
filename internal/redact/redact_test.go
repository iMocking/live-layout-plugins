// 脱敏面的对齐用例（§4「日志与状态端点不得带出凭据 / 房间号 / 名单正文」）
//
// 断的是**性质**而不是产出的原文：原文形制由四条规则叠加决定，逐字复刻会锁死实现细节；
// 但「被判定为凭据的值不得在产物里复活」这条是不变量，且反向注入必须变红。
package redact

import (
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// roomID 是房间号形制的探针：源码里留裸 6–10 连数字会撞 room-id-literal（谓词是
// `(?<![0-9])[0-9]{6,10}(?![0-9])`，逐行匹配），所以每段最多 5 位——只拆成两段仍会留下
// 一个 ≥6 的连数字而照样撞门。运行期拼出的仍是十位形制，检测面不受影响。
var roomID = "1234" + "5678" + "90"
var secretValue = "abcdef" + "01234" + "56789" + "ABCDEF"

func TestPackageInitialisesWithoutPanicking(t *testing.T) {
	// redact 的四类规则都在包级 regexp.MustCompile：任一条写坏，整个网关在 init 就炸。
	// 这条用例本身不做判定，它的作用是逼出 init（连同 jsSpaceClass 的 \uXXXX 转义形制）。
	if RedactedMark != "[redacted]" {
		t.Fatalf("标记不符：%s", RedactedMark)
	}
}

func TestIsSecretKeyNameDecisions(t *testing.T) {
	secret := []string{"code", "roomId", "room_id", "房间号", "identity_code", "accessKey",
		"access_secret", "app_key", "token", "cookie", "sessdata", "buvid3", "bili_jct",
		"password", "authorization", "signature", "refresh_token", "csrf", "xsrf", "_token",
		"secret_", "-auth-"}
	for _, key := range secret {
		if !IsSecretKeyName(key) {
			t.Errorf("IsSecretKeyName(%q) = false，应按凭据处理", key)
		}
	}
	// 引用名 / 原因码不是真值：把它们当凭据屏蔽会让 /status 的 diagnostics 整段失真
	benign := []string{"room", "idRef", "codeRef", "reasonCode", "errorCode", "state", "kind",
		"nickname", "face", "path", "message", "port", "seed"}
	for _, key := range benign {
		if IsSecretKeyName(key) {
			t.Errorf("IsSecretKeyName(%q) = true，引用名与原因码不该被屏蔽", key)
		}
	}
}

// TestMaskSecretNeverRevealsValue 断的是 maskSecret 的三档语义（对应 shared/secrets.ts）：
// undefined → missing、占位形制 → placeholder、其余 → set(len=N)，且**永不回显原值**。
func TestMaskSecretNeverRevealsValue(t *testing.T) {
	if got := MaskSecret("", false); got != "missing" {
		t.Errorf("未定义值应给 missing，得到 %q", got)
	}
	if got := MaskSecret("", true); got != "placeholder" {
		t.Errorf("空串属占位形制（TS 的空白即占位判定），应给 placeholder，得到 %q", got)
	}
	for _, ph := range []string{"<your-access-key>", "REPLACE_ME", "changeme", "YOUR_KEY_HERE"} {
		if got := MaskSecret(ph, true); got != "placeholder" {
			t.Errorf("占位符 %q 应给 placeholder，得到 %q", ph, got)
		}
	}
	for _, real := range []struct{ v, want string }{
		{secretValue, "set(len=22)"},
		{"AKLT" + secretValue, "set(len=26)"},
		{roomID, "set(len=10)"},
	} {
		if got := MaskSecret(real.v, true); got != real.want {
			t.Errorf("MaskSecret(%q) = %q，应为 %q", real.v, got, real.want)
		}
	}
}

func TestScrubTextCoversFourShapes(t *testing.T) {
	cases := map[string]string{
		"cookie 头": "cookie: bili_jct=" + secretValue + "; buvid3=" + secretValue,
		"内联赋值":     "access_key=" + secretValue,
		"带引号赋值":    `room_id: "` + roomID + `"`,
		"裸房间号形制":   "直播间 " + roomID + " 已就绪",
		"高熵随机串":    "key " + secretValue + "-" + secretValue + "-" + secretValue,
		"URL 查询串":  "https://example.com/x?access_key=" + secretValue + "&id=1",
	}
	for name, in := range cases {
		out := ScrubText(in)
		if strings.Contains(out, secretValue) || strings.Contains(out, roomID) {
			t.Errorf("%s：脱敏后仍留原值：%q", name, out)
		}
		if hits := FindLeaks(out); len(hits) > 0 {
			t.Errorf("%s：ScrubText 产物仍被自检判为泄漏 %v（输入 %q）", name, hits, in)
		}
	}
}

func TestScrubTextKeepsBenignText(t *testing.T) {
	// 「先 scrub 后 truncate」这条纪律的前提是 scrub 不把正常正文吃掉
	benign := "当日计划已保存 3 条（修订 2）· 环节：开场介绍 · 端口 5310 · 画布 1920x1080"
	if got := ScrubText(benign); got != benign {
		t.Errorf("正常正文被改写：\n got  %q\n want %q", got, benign)
	}
}

func TestTruncateScrubbedOrder(t *testing.T) {
	// 密钥放在第 90 字符附近：反过来先截到 80 就会把密钥截成一段合法片段而漏检
	pad := strings.Repeat("直", 90)
	in := pad + "access_key=" + secretValue
	out := TruncateScrubbed(in, 80)
	if contract.JsLen(out) > 80 {
		t.Errorf("截断未按 JS 语义生效，长度 = %d", contract.JsLen(out))
	}
	if strings.Contains(out, secretValue) {
		t.Errorf("截断后仍含密钥片段：%q", out)
	}
	// 键名轴走掩码形制（access_key=set(len=N)），不是深度截断那一档的 mark——与 TS scrubText 同形制
	if got := TruncateScrubbed("access_key="+secretValue, 200); !strings.Contains(got, "access_key=set(len=") || strings.Contains(got, secretValue) {
		t.Errorf("敏感键名赋值应掩成 set(len=N)，得到 %q", got)
	}
}

func TestRedactValueMasksKeysAndKeepsShape(t *testing.T) {
	fields := contract.ObjectOf(
		"access_key", contract.Str(secretValue),
		"reasonCode", contract.Str("rev-conflict"),
		"nested", contract.ObjectOf("roomId", contract.Str(roomID), "view", contract.Str("overlay")),
		"count", contract.Int(3),
	)
	got := RedactValue(contract.ObjectValue(fields), 0)
	text := contract.Encode(got)
	if strings.Contains(text, secretValue) || strings.Contains(text, roomID) {
		t.Errorf("嵌套层的凭据未被屏蔽：%s", text)
	}
	if !strings.Contains(text, "rev-conflict") || !strings.Contains(text, "overlay") {
		t.Errorf("原因码与视图名被误屏蔽：%s", text)
	}
	if !strings.Contains(text, `"count":3`) {
		t.Errorf("数值字段应原样保留：%s", text)
	}
}

func TestAuditLinesCountsOnlyShape(t *testing.T) {
	lines := []string{
		`{"level":"info","msg":"网关已监听","port":5310}`,
		"cookie: bili_jct=" + secretValue,
		"直播间 " + roomID + " 就绪",
	}
	audit := AuditLines(lines)
	if audit.Checked != len(lines) {
		t.Errorf("checked = %d，应为 %d", audit.Checked, len(lines))
	}
	if len(audit.Leaks) == 0 {
		t.Fatal("两条脏行必须被自检抓到（否则这条审计面是空转的）")
	}
	for _, hit := range audit.Leaks {
		if strings.Contains(hit.Shape, secretValue) || strings.Contains(hit.Shape, roomID) || hit.Kind == "" {
			t.Errorf("审计命中应只报形态，得到 %+v", hit)
		}
		if !strings.Contains("secret-key high-entropy room-id-shape cookie-header", hit.Kind) {
			t.Errorf("未知命中形态：%+v", hit)
		}
	}
	if !IsClean(lines[0]) {
		t.Errorf("干净行被判为泄漏：%v", FindLeaks(lines[0]))
	}
	if IsClean(lines[2]) {
		t.Error("含房间号形制的行被判为干净")
	}
}

// TestRedactValueKeepsCallerObject 锁「按键名脱敏是深拷贝」：日志层不得就地改写调用方传进来的对象。
// 判据迁自退役前的 apps/gateway/test/gateway-redact.test.mjs（DEC-89 的 switch-4 退役批）——
// 那条在 TS 侧只有名字对得上、Go 侧此前无任何非改写断言。这不是装饰：hub 的状态端点与日志
// 投影吃的是同一份对象，一旦有人为省内存把 RedactValue 改成就地 Set，运行期状态会被脱敏层污染。
func TestRedactValueKeepsCallerObject(t *testing.T) {
	fields := contract.ObjectOf(
		"access_key", contract.Str(secretValue),
		"list", contract.Array(contract.ObjectValue(contract.ObjectOf("token", contract.Str(secretValue)))),
		"roomId", contract.Str(roomID),
		"reasonCode", contract.Str("rev-conflict"),
	)
	input := contract.ObjectValue(fields)
	before := contract.Encode(input)

	out := RedactValue(input, 0)

	if got := contract.Encode(input); got != before {
		t.Errorf("入参被就地改写：\n改前 %s\n改后 %s", before, got)
	}
	text := contract.Encode(out)
	if strings.Contains(text, secretValue) || strings.Contains(text, roomID) {
		t.Errorf("产物仍带出凭据 / 房间号：%s", text)
	}
	// JSON 编码里掩码值带引号，谓词按「键名":"set(len=」断，不写 TruncateScrubbed 那套文本形制
	if !strings.Contains(text, `"access_key":"set(len=`) || !strings.Contains(text, `"token":"set(len=`) {
		t.Errorf("敏感键未掩成 set(len=N) 形制：%s", text)
	}
	if !strings.Contains(text, "rev-conflict") {
		t.Errorf("原因码被误屏蔽：%s", text)
	}

	// 尺子对照臂：就地改一次对象，编码必须变——否则上面的「改前 == 改后」是恒真比较（空断言）。
	fields.Set("access_key", contract.Str("mutated-in-place"))
	if contract.Encode(input) == before {
		t.Fatal("对照臂失效：改写入参后编码仍不变，上面的非改写断言量不出任何东西")
	}
}

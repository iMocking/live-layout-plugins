// config.save / config.state 的 Hub 侧断言（DEC-92）：帧种沿用 `config` 因此来源被拒计进
// configRejectedOrigin 同一条桶；成功与都被拒都只单播回发起方且不进环形缓冲；载荷走白名单投影，
// api 侧多带的键上不了线；握手补发只给 ops / editor。
package hub

import (
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// configSaveAPI 装一条会成功的写面：回执直接给一份十一键读数。
func configSaveAPI(fx *fixture, overrides ...string) {
	fx.api.configStateFn = func() *contract.Object { return configStateFixture(0, "audio.volume") }
	fx.api.saveConfigFn = func(payload *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", true, "state", configStateFixture(1, "audio.volume"))
	}
	if len(overrides) > 0 {
		fx.api.configStateFn = func() *contract.Object {
			state := configStateFixture(0, "audio.volume")
			state.Set("overrides", stringsValueOf(overrides))
			return state
		}
	}
}

func stringsValueOf(items []string) *contract.Value {
	vals := make([]*contract.Value, 0, len(items))
	for _, item := range items {
		vals = append(vals, contract.Str(item))
	}
	return contract.Array(vals...)
}

// TestConfigSaveUnicastAndHelloPush 断成功面：ops / editor 握手各补一条 config.state（十一键），
// overlay / preview 一条都收不到；保存成功只单播回发起方、不进环、计数分列。
func TestConfigSaveUnicastAndHelloPush(t *testing.T) {
	fx := newFixture(t)
	configSaveAPI(fx, "audio.volume", "thresholds.giftCoin")
	fx.add(1, "")
	fx.hello(1, "ops", nil)
	fx.add(2, "")
	fx.hello(2, "editor", nil)
	fx.add(3, "")
	fx.hello(3, "overlay", nil)
	fx.add(4, "")
	fx.hello(4, "preview", nil)

	opsFrame := fx.senders[1].last("config.state")
	editorFrame := fx.senders[2].last("config.state")
	if opsFrame == nil || editorFrame == nil {
		t.Fatal("ops/editor 握手缺 config.state")
	}
	wantKeys(t, opsFrame.Get("payload").Obj,
		"rev,ok,saved,unset,issues,applied,restartSource,restartSections,overrides,seed,effective")
	if fx.senders[3].countOf("config.state") != 0 || fx.senders[4].countOf("config.state") != 0 {
		t.Fatal("overlay / preview 握手不该收到 config.state")
	}
	if got := fx.hub.CountersView().Get("configSaveStatesSent").Num; got != 2 {
		t.Fatalf("configSaveStatesSent = %v, want 2", got)
	}
	if got := joinLabelsOf(opsFrame.Get("payload").Get("overrides")); got != "audio.volume,thresholds.giftCoin" {
		t.Fatalf("握手补发的 overrides = %q", got)
	}
	buffered := fx.hub.Buffered()

	out := fx.send(1, "config.save", contract.ObjectOf("set", contract.ObjectOf("audio.volume", 0.8)))
	if !out.OK || out.Kind != OutcomeConfigSave {
		t.Fatalf("结局 = %+v", out)
	}
	counters := fx.hub.CountersView()
	if counters.Get("configSaveSaved").Num != 1 || counters.Get("configSaveStatesSent").Num != 3 {
		t.Fatalf("config 计数 = saved %v sent %v",
			counters.Get("configSaveSaved").Num, counters.Get("configSaveStatesSent").Num)
	}
	if counters.Get("storageStatesSent").Num != 0 || counters.Get("secretsStatesSent").Num != 0 {
		t.Fatal("config.state 不该抬别的族的计数")
	}
	if fx.hub.Buffered() != buffered {
		t.Fatalf("config.state 单播不该进环形缓冲: %d -> %d", buffered, fx.hub.Buffered())
	}
	if fx.senders[1].countOf("config.state") != 2 {
		t.Fatal("发起方没收到 config.state 回执")
	}
	if fx.senders[2].countOf("config.state") != 1 || fx.senders[3].countOf("config.state") != 0 {
		t.Fatal("回执串到了别的连接")
	}
	ack := fx.senders[1].last("config.state").Get("payload").Obj
	wantKeys(t, ack, "rev,ok,saved,unset,issues,applied,restartSource,restartSections,overrides,seed,effective")
	if ack.Get("rev").Num != 1 || !ack.Get("ok").Bool {
		t.Fatalf("成功回执不对: %s", contract.Encode(ack))
	}
	if seqs := fx.senders[1].seqs(); len(seqs) < 3 || seqs[len(seqs)-1] <= seqs[len(seqs)-2] {
		t.Fatalf("补发与回执的 seq 不单调: %v", seqs)
	}
}

// TestConfigSaveRejectionCarriesReasonAndIssues 断被拒面：来源已过门槛仍单播回读数 + 原因码 + issues，
// 计数进 configSaveRejected，lastError 只带路径不带值。
func TestConfigSaveRejectionCarriesReasonAndIssues(t *testing.T) {
	fx := newFixture(t)
	fx.api.configStateFn = func() *contract.Object { return configStateFixture(0, "audio.volume") }
	fx.api.saveConfigFn = func(payload *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid",
			"issues", contract.Array(contract.ObjectValue(contract.ObjectOf(
				"path", "secrets.rooms.primary", "code", "secrets-denied",
				"message", "secrets 段不走参数配置通道", "received", "<占位会话凭据-甲>"))))
	}
	fx.add(1, "")
	fx.hello(1, "ops", nil)
	out := fx.send(1, "config.save", contract.ObjectOf("set", contract.ObjectOf("audio.volume", 1)))
	if out.OK || out.ReasonCode != "config-invalid" {
		t.Fatalf("结局 = %+v", out)
	}
	counters := fx.hub.CountersView()
	if counters.Get("configSaveRejected").Num != 1 || counters.Get("configSaveStatesSent").Num != 2 {
		t.Fatalf("被拒计数 = rejected %v sent %v",
			counters.Get("configSaveRejected").Num, counters.Get("configSaveStatesSent").Num)
	}
	if fx.senders[1].countOf("config.state") != 2 {
		t.Fatal("被拒也该单播回一条 config.state")
	}
	ack := fx.senders[1].last("config.state").Get("payload").Obj
	wantKeys(t, ack,
		"rev,ok,saved,unset,issues,applied,restartSource,restartSections,overrides,seed,effective,reasonCode")
	// 带原因码的回执里 ok 必为 false：那帧是「这帧没成」的失败回执，不是当前读数的原样转发
	// （fixture 的 ok 是 true，此处若变 true 说明 hub 把失败面洗白了）。
	if v := ack.Get("ok"); !v.IsBool() || v.Bool {
		t.Errorf("被拒回执的 ok 不是 false：%s", headForTest(contract.Encode(ack)))
	}
	issue := ack.Get("issues").Arr[0].Obj
	// 前两枚键的名与序不变（第三枚 `code` 的形制由 TestConfigStateIssuesCarryServerCode 逐字钉，
	// 本用例只管它没把 received 带上线）。`expected` / `received` 仍是丢掉的，于是「越界值 /
	// 凭据原文」这类 received 不会顺着状态帧回到线上（REQ-34）。
	// 〔DEC-118 之前的原句：`wantKeys(t, issue, "path,message")` + 「帧内不得出现 secrets-denied」——
	// 那两条把「连服务端码值都不上线」当成了形制锁，正是本批翻正的落差甲，按 provenance 保留在此〕
	if keys := issue.Keys(); len(keys) < 2 || keys[0] != "path" || keys[1] != "message" {
		t.Errorf("issue 的前两枚键名或键序变了：%v", keys)
	}
	if s := contract.Encode(ack); strings.Contains(s, "<占位会话凭据-甲>") || strings.Contains(s, "received") {
		t.Errorf("回执带了值或 received 键：%s", headForTest(s))
	}
	if err := fx.hub.LastError(); err.Get("code").Str != "config-save-config-invalid" ||
		err.Get("detail").Str != "secrets.rooms.primary" {
		t.Fatalf("lastError = %s", contract.Encode(err))
	}
}

// TestConfigSaveOriginGate 断帧种沿用 `config`：来源被拒计进与 config.apply 同一条
// configRejectedOrigin 桶，不发任何下行帧、不碰 api（DEC-92 不新增帧种）。
func TestConfigSaveOriginGate(t *testing.T) {
	fx := newFixture(t)
	configSaveAPI(fx)
	client := fx.add(1, foreignOrigin)
	if client == nil {
		t.Fatal("加连接失败")
	}
	fx.api.calls = map[string]int{}
	out := fx.send(1, "config.save", contract.ObjectOf("set", contract.ObjectOf("audio.volume", 0.8)))
	if out.OK || out.ReasonCode != "origin" || out.Kind != OutcomeConfigSave {
		t.Fatalf("结局 = %+v", out)
	}
	counters := fx.hub.CountersView()
	if counters.Get("configRejectedOrigin").Num != 1 {
		t.Fatalf("configRejectedOrigin = %v, want 1", counters.Get("configRejectedOrigin").Num)
	}
	if counters.Get("configSaveRejected").Num != 0 || counters.Get("configSaveStatesSent").Num != 0 {
		t.Fatal("来源被拒不该计写面计数或发帧")
	}
	if fx.api.count("saveConfig") != 0 || fx.api.count("configState") != 0 {
		t.Fatalf("来源被拒仍碰了 api: %v", fx.api.calls)
	}
	if fx.senders[1].countOf("config.state") != 0 {
		t.Fatal("来源被拒不该发 config.state")
	}
	if err := fx.hub.LastError(); err.Get("code").Str != "config-origin" {
		t.Fatalf("lastError = %s, want config-origin", contract.Encode(err))
	}
}

// TestConfigSaveAPIMissing 断写面未接线：计 configSaveRejected + config-api-missing，不发回执帧。
func TestConfigSaveAPIMissing(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.hub.opts.API = nil
	out := fx.send(1, "config.save", contract.ObjectOf("set", contract.ObjectOf("audio.volume", 0.8)))
	if out.OK || out.ReasonCode != "api-missing" {
		t.Fatalf("结局 = %+v", out)
	}
	if fx.hub.CountersView().Get("configSaveRejected").Num != 1 {
		t.Fatal("未接线应计 configSaveRejected")
	}
	if fx.senders[1].countOf("config.state") != 0 {
		t.Fatal("未接线不该发 config.state")
	}
	if err := fx.hub.LastError(); err.Get("code").Str != "config-api-missing" {
		t.Fatalf("lastError = %s", contract.Encode(err))
	}
}

// TestConfigStatePayloadWhitelist 断载荷是白名单投影而不是原样转发：api 侧多给的键
// （凭据形态、多余段）一律不上线，unset 每一项只留 path + status。
func TestConfigStatePayloadWhitelist(t *testing.T) {
	fx := newFixture(t)
	fx.api.configStateFn = func() *contract.Object {
		return contract.ObjectOf(
			"rev", 3,
			"ok", true,
			"saved", contract.Array(),
			"unset", contract.Array(contract.ObjectValue(contract.ObjectOf(
				"path", "audio.volume", "status", "removed", "value", "0•••8"))),
			"issues", contract.Array(),
			"applied", contract.Array(),
			"restartSource", false,
			"restartSections", contract.Array(),
			"overrides", contract.Array(contract.Str("audio.volume")),
			"seed", contract.ObjectOf("audio.volume", 0.4),
			"effective", contract.ObjectOf("audio.volume", 0.8),
			"sessdata", "<占位会话凭据-勿复述>",
			"leaked", contract.ObjectOf("anything", 1),
		)
	}
	fx.add(1, "")
	fx.hello(1, "ops", nil)
	payload := fx.senders[1].payload("config.state")
	wantKeys(t, payload,
		"rev,ok,saved,unset,issues,applied,restartSource,restartSections,overrides,seed,effective")
	if strings.Contains(contract.Encode(payload), "<占位会话凭据-勿复述>") ||
		strings.Contains(contract.Encode(payload), "leaked") {
		t.Errorf("白名单外的键上了线：%s", headForTest(contract.Encode(payload)))
	}
	unsetItem := payload.Get("unset").Arr[0].Obj
	wantKeys(t, unsetItem, "path,status")
}

// TestConfigStateAbsentOnHelloWhenUnwired 断未接 configState 时握手静默跳过：不留 lastError、
// 不动别的补发帧（与 storage / secrets 同口径）。
func TestConfigStateAbsentOnHelloWhenUnwired(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	out := fx.hello(1, "ops", nil)
	if out.Kind != OutcomeSnapshotSent {
		t.Fatalf("握手结局 = %+v", out)
	}
	if fx.senders[1].countOf("config.state") != 0 {
		t.Fatal("未接线不该发 config.state")
	}
	// 其余补发腿照常：快照必发，其它未接线的腿同样静默跳过（默认夹具都没接）
	if fx.senders[1].countOf("session.snapshot") != 1 || fx.senders[1].countOf("theme.state") != 0 {
		t.Fatalf("缺一条补发腿影响了其余补发：%v", fx.senders[1].types())
	}
	if got := fx.hub.CountersView().Get("configSaveStatesSent").Num; got != 0 {
		t.Fatalf("configSaveStatesSent = %v, want 0", got)
	}
}

func joinLabelsOf(v *contract.Value) string {
	if v == nil || !v.IsArray() {
		return ""
	}
	parts := []string{}
	for _, item := range v.Arr {
		parts = append(parts, contract.JsString(item))
	}
	return strings.Join(parts, ",")
}

// apiIssueFixture 复刻 api 侧一条 issue 的上线前形制（`runtimecfg.IssueObject` 的五键，
// 键序 path, code, message, expected, received）。code 传 nil 时**整枚键不给**（反向对照臂：
// 源里没有码值时线上也不该凭空多出 code）；传空串时给一枚空串（同样不该变成有码）。
func apiIssueFixture(path string, code *string, message, expected, received string) *contract.Value {
	obj := contract.NewObject()
	obj.Set("path", contract.Str(path))
	if code != nil {
		obj.Set("code", contract.Str(*code))
	}
	obj.Set("message", contract.Str(message))
	obj.Set("expected", contract.Str(expected))
	obj.Set("received", contract.Str(received))
	return contract.ObjectValue(obj)
}

func codeOf(v string) *string { return &v }

// TestConfigStateIssuesCarryServerCode 断 DEC-118 落差甲的兑现：`config.state` 的 issues 元素
// 带第三枚键 `code`，值 = 内部 `contract.Issue.Code` 原文，且**两条出帧腿都带**——被拒回执那条
// （`configPayloadFrom` 的 issues 入参）与握手补发 / 成功回执那条（`state.issues`）。
// 反向对照臂在同一帧里：没有码值的 issue 仍是两键，不硬塞默认码；`expected` / `received`
// 照旧上不了线（越界值 / 凭据原文不顺着状态帧回到线上，REQ-34 未动）。
func TestConfigStateIssuesCarryServerCode(t *testing.T) {
	fx := newFixture(t)
	stateWithIssues := func(rev int) *contract.Object {
		state := configStateFixture(rev, "layout.canvas")
		state.Set("issues", contract.Array(
			apiIssueFixture("layout.canvas", codeOf("const-locked"), "由契约钉死，不可改", "1920x1080", "<占位越界值-甲>"),
			apiIssueFixture("audio.volume", nil, "源里根本没有码值的一条", "", ""),
			apiIssueFixture("feed.maxItems", codeOf(""), "码值是空串的一条", "", ""),
		))
		return state
	}
	fx.api.configStateFn = func() *contract.Object { return stateWithIssues(0) }
	fx.api.saveConfigFn = func(payload *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "reasonCode", "invalid-payload",
			"issues", contract.Array(
				apiIssueFixture("secrets.rooms.primary", codeOf("secrets-denied"),
					"secrets 段不走参数配置通道", "", "<占位会话凭据-甲>"),
				apiIssueFixture("thresholds.giftCoin", codeOf("conflict"),
					"同一路径不能同时出现在 set 与 unset", "", ""),
			))
	}
	fx.add(1, "")
	fx.hello(1, "ops", nil)

	// 腿一：握手补发（issues 取自 state，没有入参那条腿）
	handshake := fx.senders[1].last("config.state").Get("payload").Obj
	assertIssueCodes(t, handshake, "握手补发", []string{"const-locked", "", ""})
	if got := keysOf(handshake.Get("issues").Arr[0].Obj); got != "path,message,code" {
		t.Errorf("带码的一条键序 = %s", got)
	}
	if got := keysOf(handshake.Get("issues").Arr[1].Obj); got != "path,message" {
		t.Errorf("源里无码的一条被撑成 %s（不许凭空补默认码）", got)
	}
	if got := keysOf(handshake.Get("issues").Arr[2].Obj); got != "path,message" {
		t.Errorf("码值是空串的一条被撑成 %s（空串不是码值）", got)
	}

	// 腿二：被拒回执（issues 走 configPayloadFrom 的入参，覆盖 state 那张）
	fx.send(1, "config.save", contract.ObjectOf("set", contract.ObjectOf("audio.volume", 0.8)))
	ack := fx.senders[1].last("config.state").Get("payload").Obj
	assertIssueCodes(t, ack, "被拒回执", []string{"secrets-denied", "conflict"})

	// 安全面：两腿都不该带 expected / received 这两枚键名，也不该带它们的原文
	for name, frame := range map[string]*contract.Object{"握手补发": handshake, "被拒回执": ack} {
		s := contract.Encode(frame)
		if strings.Contains(s, "expected") || strings.Contains(s, "received") {
			t.Errorf("%s 带了 expected / received 键：%s", name, headForTest(s))
		}
		for _, leak := range []string{"<占位越界值-甲>", "<占位会话凭据-甲>"} {
			if strings.Contains(s, leak) {
				t.Errorf("%s 漏了原文 %s：%s", name, leak, headForTest(s))
			}
		}
	}
}

// assertIssueCodes 逐条念 issues[i].code（缺键按空串读），帧名与期望序一起进失败句。
func assertIssueCodes(t *testing.T, payload *contract.Object, frameName string, want []string) {
	t.Helper()
	arr := payload.Get("issues")
	if !arr.IsArray() || len(arr.Arr) != len(want) {
		t.Fatalf("%s 的 issues 条数 = %d，want %d", frameName, len(arr.Arr), len(want))
	}
	for i, item := range arr.Arr {
		if got := item.Get("code").Str; got != want[i] {
			t.Errorf("%s 的 issues[%d].code = %q, want %q", frameName, i, got, want[i])
		}
	}
}

// TestSharedIssueProjectionStaysTwoKeys 是「只动 config.state」这句的守卫臂：theme.state /
// storage.state / secrets.state 三帧即使 api 侧把 code 一路带上，线上仍是恰两键 path,message。
// 谁把 `issueObjects` 顺手撑大（宽口径改法），这条当场红——那三帧的形制锁见 hub_test.go 的
// `…ThemeSaveBroadcastAndRejectUnicast` / `…StorageSaveUnicastAndHelloPush` / `…SecretsSetUnicastAndHelloPush`。
func TestSharedIssueProjectionStaysTwoKeys(t *testing.T) {
	fx := newFixture(t)
	withCode := func(path, code string) *contract.Value {
		return apiIssueFixture(path, codeOf(code), "同一枚越界值也不该顺着这帧回来", "", "<占位越界值-乙>")
	}
	fx.api.themeStateFn = func() *contract.Object { return themeState(9).Obj }
	fx.api.saveThemeFn = func(theme *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "reasonCode", "theme-invalid",
			"issues", contract.Array(withCode("theme.accent", "pattern")))
	}
	fx.api.storageStateFn = func() *contract.Object { return storageStateFixture(false).Obj }
	fx.api.saveStorageFn = func(payload *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "reasonCode", "invalid-payload",
			"issues", contract.Array(withCode("enabled", "type")))
	}
	fx.api.secretsStateFn = func() *contract.Object { return secretsStateFixture(false) }
	fx.api.saveSecretsFn = func(payload *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "reasonCode", "invalid-payload",
			"issues", contract.Array(withCode("room", "type")))
	}
	fx.add(1, "")
	fx.hello(1, "ops", nil)

	cases := []struct{ in, out string }{
		{"theme.save", "theme.state"},
		{"storage.save", "storage.state"},
		{"secrets.set", "secrets.state"},
	}
	for _, tc := range cases {
		if tc.in == "theme.save" {
			fx.send(1, tc.in, contract.ObjectOf("theme", contract.ObjectOf("accent", "x")))
		} else {
			fx.send(1, tc.in, contract.NewObject())
		}
		frame := fx.senders[1].last(tc.out)
		if frame == nil {
			t.Fatalf("%s 没出回执（夹具没接上）", tc.out)
		}
		ack := frame.Get("payload").Obj
		issues := ack.Get("issues")
		if !issues.IsArray() || len(issues.Arr) != 1 {
			t.Fatalf("%s 的 issues 形制变了：%s", tc.out, headForTest(contract.Encode(ack)))
		}
		if got := keysOf(issues.Arr[0].Obj); got != "path,message" {
			t.Errorf("%s 的 issues[0] 被撑成 %s（窄口径只许 config.state 带 code）", tc.out, got)
		}
		if s := contract.Encode(ack); strings.Contains(s, `"code"`) ||
			strings.Contains(s, "<占位越界值-乙>") {
			t.Errorf("%s 带了 code 键或原文：%s", tc.out, headForTest(s))
		}
	}
}

func headForTest(s string) string {
	if len(s) <= 300 {
		return s
	}
	return s[:300]
}

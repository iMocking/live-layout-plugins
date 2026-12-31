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
	// issues 走 hub 的统一投影（path + message），api 侧多带的 code / received 不上线，
	// 于是「越界值 / 凭据原文」这类 received 不会顺着状态帧回到线上（REQ-34）。
	wantKeys(t, issue, "path,message")
	if strings.Contains(contract.Encode(ack), "<占位会话凭据-甲>") ||
		strings.Contains(contract.Encode(ack), "secrets-denied") {
		t.Errorf("回执带了值或额外键：%s", headForTest(contract.Encode(ack)))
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

func headForTest(s string) string {
	if len(s) <= 300 {
		return s
	}
	return s[:300]
}

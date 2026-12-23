// 五枚上行写帧的来源门槛（REQ-47 / AC-A-54 / DEC-51 第 4 项 / DEC-37 更新段 / DEC-88）
//
// 本文件只钉两件事：
//  1. **门槛在派发之前**：被拒的帧一次都不碰 api（写通道未接线时也一样，看不出差别就失职了）；
//  2. **五枚计数分列**：`configRejectedOrigin` / `rundownRejectedOrigin` /
//     `filterRejectedOrigin` / `themeRejectedOrigin` / `storageRejectedOrigin` 互不串门，
//     共用一把尺正是 DEC-51 驳回的形制。
//
// 判定面覆盖四种来源态：名单未接线、白名单外的 Origin、白名单内的 Origin、没有 Origin 头。
package hub

import (
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/redact"
)

// withOrigins 改写白名单（夹具默认含 allowedOrigin 与 gatewayOrigin）。
func (fx *fixture) withOrigins(list ...string) {
	fx.t.Helper()
	owned := list
	fx.origins = &owned
}

// withoutOrigins 摘掉名单注入：TS 侧 `getConfigOrigins` 是必填项，Go 侧这条腿只有非 TS
// 调用方（脚本 / 未来的第二个入口）走得通，因此它必须给**独立原因码**而不是静默放行。
func (fx *fixture) withoutOrigins() {
	fx.t.Helper()
	fx.hub.opts.GetConfigOrigins = nil
}

type writeFrameCase struct {
	kind      string
	typeName  string
	payload   *contract.Object
	originKey string
	okKey     string
	apiMethod string
	// wantReasonCode 是非 config 帧被来源拒时的结局原因码（config 帧的结局只有 ok:false）。
	wantReasonCode string
}

func writeFrames() []writeFrameCase {
	return []writeFrameCase{
		{
			kind: FrameConfig, typeName: "config.apply",
			payload:   contract.ObjectOf("patch", contract.ObjectOf("source", contract.ObjectOf("seed", 3))),
			originKey: "configRejectedOrigin", okKey: "configApplied", apiMethod: "applyConfig",
		},
		{
			kind: FrameRundown, typeName: "rundown.save",
			payload:   contract.ObjectOf("rev", 0, "items", contract.Array()),
			originKey: "rundownRejectedOrigin", okKey: "rundownSaved", apiMethod: "saveRundown",
			wantReasonCode: "origin",
		},
		{
			kind: FrameFilter, typeName: "filter.append",
			payload:   contract.ObjectOf("line", "示例词"),
			originKey: "filterRejectedOrigin", okKey: "filterAppended", apiMethod: "appendFilterLine",
			wantReasonCode: "origin",
		},
		{
			kind: FrameTheme, typeName: "theme.save",
			payload:   contract.ObjectOf("theme", contract.ObjectOf("accent", "#0af")),
			originKey: "themeRejectedOrigin", okKey: "themeSaved", apiMethod: "saveTheme",
			wantReasonCode: "origin",
		},
		{
			kind: FrameStorage, typeName: "storage.save",
			payload:   contract.ObjectOf("enabled", true),
			originKey: "storageRejectedOrigin", okKey: "storageSaved", apiMethod: "saveStorage",
			wantReasonCode: "origin",
		},
	}
}

func originCountersOf(view *contract.Object) map[string]float64 {
	out := map[string]float64{}
	for _, c := range writeFrames() {
		out[c.originKey] = view.Get(c.originKey).Num
	}
	return out
}

// 四种来源态 × 五枚帧种：只有「白名单内」与「没有 Origin 头」两档放行。
func TestWriteOriginGateMatrix(t *testing.T) {
	for _, c := range writeFrames() {
		for _, state := range []struct {
			name     string
			header   string
			allow    bool
			unwired  bool
			wantCode string
		}{
			{"名单未接线", allowedOrigin, false, true, c.kind + "-origin-unwired"},
			{"白名单外的 Origin", foreignOrigin, false, false, c.kind + "-origin"},
			{"白名单内的 Origin", allowedOrigin, true, false, ""},
			{"没有 Origin 头", "", true, false, ""},
		} {
			t.Run(c.kind+"/"+state.name, func(t *testing.T) {
				fx := newFixture(t)
				client := fx.add(1, state.header)
				if state.unwired {
					fx.withoutOrigins()
				} else {
					fx.withOrigins(allowedOrigin, gatewayOrigin)
				}
				fx.api.calls = map[string]int{}
				before := fx.hub.CountersView()

				out := fx.send(1, c.typeName, c.payload)
				counters := fx.hub.CountersView()
				apiCalls := fx.api.count(c.apiMethod)

				if state.allow {
					if !out.OK {
						t.Fatalf("放行的来源态被判拒: %+v", out)
					}
					if apiCalls != 1 {
						t.Fatalf("%s 调用次数 = %d, want 1", c.apiMethod, apiCalls)
					}
					if counters.Get(c.okKey).Num != before.Get(c.okKey).Num+1 {
						t.Fatalf("%s = %v, want +1", c.okKey, counters.Get(c.okKey).Num)
					}
					if counters.Get(c.originKey).Num != before.Get(c.originKey).Num {
						t.Fatalf("放行的帧不该抬 %s", c.originKey)
					}
					if fx.hub.LastError() != nil {
						t.Fatal("放行的帧不该留 lastError")
					}
					return
				}

				if out.OK {
					t.Fatalf("被拒的来源态判成了成功: %+v", out)
				}
				if c.wantReasonCode != "" && out.ReasonCode != c.wantReasonCode {
					t.Fatalf("结局原因码 = %q, want %q", out.ReasonCode, c.wantReasonCode)
				}
				// 门槛在派发之前：api 一次都没被碰
				if apiCalls != 0 {
					t.Fatalf("被来源拒的帧还是碰了 %s（%d 次）", c.apiMethod, apiCalls)
				}
				if counters.Get(c.originKey).Num != before.Get(c.originKey).Num+1 {
					t.Fatalf("%s = %v, want +1", c.originKey, counters.Get(c.originKey).Num)
				}
				if counters.Get(c.okKey).Num != before.Get(c.okKey).Num {
					t.Fatalf("被拒的帧抬了成功计数 %s", c.okKey)
				}
				err := fx.hub.LastError()
				if err == nil || err.Get("code").Str != state.wantCode {
					t.Fatalf("lastError = %s, want code=%s", contract.Encode(err), state.wantCode)
				}
				if state.unwired {
					want := "来源名单未接线：构造 Hub 时没给 getConfigOrigins"
					if err.Get("detail").Str != want {
						t.Fatalf("unwired 的 detail = %q, want %q", err.Get("detail").Str, want)
					}
				} else {
					if err.Get("detail").Str != foreignOrigin {
						t.Fatalf("detail = %q, want 原样回显 Origin", err.Get("detail").Str)
					}
				}
				// 拒帧不动连接：连接照旧可用，仍收广播（DEC-51 驳回「握手期直拒」的理由）
				fx.chat("拒帧之后的一条")
				if client.Closed() {
					t.Fatal("被来源拒之后连接被判关闭")
				}
				if fx.senders[1].countOf("chat.cmd") != 1 {
					t.Fatal("被来源拒之后连接收不到广播")
				}
			})
		}
	}
}

// 五枚帧种各配一条已声明视图的连接（视图预算是 1，四档视图用完后再加一条未声明连接兜底）。
func originClients(fx *fixture, header string) {
	fx.t.Helper()
	for i := range writeFrames() {
		fx.add(i+1, header)
		if i < len(contract.ViewKinds) {
			if out := fx.hello(i+1, contract.ViewKinds[i], nil); out.Kind != OutcomeSnapshotSent {
				fx.t.Fatalf("夹具握手失败: %+v", out)
			}
		}
	}
}

// **分列判据**：同一 hub 上把五枚写帧各拒一次，五条 origin 计数各 +1，其余纹丝不动。
func TestOriginCountersNeverCrossContaminate(t *testing.T) {
	fx := newFixture(t)
	fx.withOrigins(allowedOrigin)
	originClients(fx, foreignOrigin)
	fx.api.calls = map[string]int{}

	for i, c := range writeFrames() {
		if out := fx.send(i+1, c.typeName, c.payload); out.OK {
			t.Fatalf("%s 帧在白名单外被判成功", c.typeName)
		}
	}
	if fx.api.count("applyConfig")+fx.api.count("saveRundown")+
		fx.api.count("appendFilterLine")+fx.api.count("saveTheme")+
		fx.api.count("saveStorage") != 0 {
		t.Fatal("五枚写帧全被来源拒，api 却被动了")
	}

	counters := fx.hub.CountersView()
	want := map[string]float64{
		"configRejectedOrigin": 1, "rundownRejectedOrigin": 1,
		"filterRejectedOrigin": 1, "themeRejectedOrigin": 1,
		"storageRejectedOrigin": 1,
	}
	for key, value := range originCountersOf(counters) {
		if value != want[key] {
			t.Fatalf("%s = %v, want %v（四条计数串门了）", key, value, want[key])
		}
	}
	for _, c := range writeFrames() {
		if counters.Get(c.okKey).Num != 0 {
			t.Fatalf("全被拒 yet %s = %v", c.okKey, counters.Get(c.okKey).Num)
		}
	}
	// 空名单只放行「没有 Origin 头」的连接（本机脚本面，DEC-37 更新段的边界）
	fx.withOrigins()
	if out := fx.send(1, "config.apply",
		contract.ObjectOf("patch", contract.ObjectOf("source", contract.ObjectOf("seed", 3)))); out.OK {
		t.Fatal("空名单下带 Origin 头的写帧不该放行")
	}
	if got := fx.hub.CountersView().Get("configRejectedOrigin").Num; got != 2 {
		t.Fatalf("configRejectedOrigin = %v, want 2（空名单那次也计它）", got)
	}
	if got := fx.hub.CountersView().Get("rundownRejectedOrigin").Num; got != 1 {
		t.Fatalf("rundownRejectedOrigin = %v, want 1（别把 config 的拒挪过来）", got)
	}
	fx.add(6, "")
	if out := fx.send(6, "theme.save", writeFrames()[3].payload); !out.OK {
		t.Fatalf("空名单下无 Origin 头的写帧被拒: %+v", out)
	}
	if got := fx.hub.CountersView().Get("themeRejectedOrigin").Num; got != 1 {
		t.Fatalf("themeRejectedOrigin = %v, want 1（放行的那次不该抬它）", got)
	}
}

// 未接线的那档与「白名单为空」是两回事：前者给 `<kind>-origin-unwired` 独立原因码。
func TestUnwiredOriginsRejectAllFiveFrames(t *testing.T) {
	fx := newFixture(t)
	fx.withoutOrigins()
	originClients(fx, "")
	fx.api.calls = map[string]int{}
	for i, c := range writeFrames() {
		out := fx.send(i+1, c.typeName, c.payload)
		if out.OK {
			t.Fatalf("%s 在名单未接线时被判成功", c.typeName)
		}
		if c.wantReasonCode != "" && out.ReasonCode != c.wantReasonCode {
			t.Fatalf("%s 结局原因码 = %q", c.typeName, out.ReasonCode)
		}
	}
	if got := fx.api.count("applyConfig") + fx.api.count("saveRundown") +
		fx.api.count("appendFilterLine") + fx.api.count("saveTheme") +
		fx.api.count("saveStorage"); got != 0 {
		t.Fatalf("api 调用总数 = %d, want 0", got)
	}
	counters := fx.hub.CountersView()
	for _, c := range writeFrames() {
		if counters.Get(c.originKey).Num != 1 {
			t.Fatalf("%s = %v, want 1", c.originKey, counters.Get(c.originKey).Num)
		}
	}
	// 五条 lastError 的原因码各不相同（unwired 与被白名单拒不能混成一码）；最后一条是 storage
	if err := fx.hub.LastError(); err.Get("code").Str != "storage-origin-unwired" {
		t.Fatalf("最后一条 lastError.code = %s, want storage-origin-unwired", err.Get("code").Str)
	}
}

// 被拒 Origin 的正文进状态面前先脱敏再截断（顺序反了会把凭据形态切成合法残片）。
func TestRejectedOriginIsScrubbedThenTruncated(t *testing.T) {
	fx := newFixture(t)
	fx.withOrigins(allowedOrigin)
	// 探针本身必须真的带泄漏形态（否则这条用例是空转）：整体长度也刻意超过 80，逼出截断。
	probe := "https://example.invalid/open?token=" + strings.Repeat("a1", 24) +
		"&tail=" + strings.Repeat("z", 30)
	if redact.IsClean(probe) {
		t.Fatal("探针不带泄漏形态，用例空转")
	}
	fx.add(1, probe)
	out := fx.send(1, "config.apply",
		contract.ObjectOf("patch", contract.ObjectOf("source", contract.ObjectOf("seed", 3))))
	if out.OK {
		t.Fatal("白名单外的 Origin 该被拒")
	}
	detail := fx.hub.LastError().Get("detail").Str
	if contract.JsLen(detail) > originDetailMaxChars {
		t.Fatalf("detail 长度 = %d, 上限 %d", contract.JsLen(detail), originDetailMaxChars)
	}
	if !redact.IsClean(detail) {
		t.Fatalf("detail 里还留着凭据形态: %s", detail)
	}
}

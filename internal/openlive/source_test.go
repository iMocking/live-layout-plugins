// Start 的就绪门槛与「失败后不换手」的机检（T-3.6，用户裁决 2）。
//
// 这一档断言的形状由三条纪律决定：
//  1. **显式失败**：三道门（access_key/secret → app_id → 身份码）任一不过，只发一条
//     `unconfigured` 状态，**一次拨号都不发、一个 HTTP 都不发**——「先试一下再说」会把
//     未配置写成网络故障，运维就会去查防火墙而不是填配置；
//  2. **不回落**：本通道失败后仍只报 `kind=open`，源侧没有任何「换一条通道」的出口
//     （注册表也只被 `Use` 改，见 internal/transport/openlive_test.go 的对照臂）；
//  3. **凭据不外显**：access_key / access_secret / 身份码 / game_id / open_id / 房间号
//     在状态面与日志面都只以 `missing | placeholder | set(len=N)` 形制出现（REQ-21 / REQ-34）。
//
// 全程离线：门槛态本来就不出网；会出网的那几条腿用的是 harness 的环回假服务。
package openlive

import (
	"strings"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

// freshContext 造一枚四格齐备的上下文（与 newHarness 内部那份同形制，供二次 Start 用）。
func freshContext() source.Context {
	ctx := source.Context{RoomID: "23854", Now: func() float64 { return float64(time.Now().UnixMilli()) }}
	ctx.Open.CredentialRef = "default"
	ctx.Open.AccessKeyID = testID
	ctx.Open.AccessKeySecret = testSecret
	ctx.Open.AppID = 4242
	ctx.Open.AuthCode = "sample-open-code"
	return ctx
}

/* ------------------------------ 门槛与首面 ------------------------------ */

// TestFreshSourceReportsUnconfiguredBeforeStart 锁 New 之后的那张脸：网关可能在上屏之前
// 就读 /status，未 Start 的实例必须给出可读的「还没配」而不是 nil / panic。
func TestFreshSourceReportsUnconfiguredBeforeStart(t *testing.T) {
	s := New(Options{Now: func() float64 { return 1_700_000_000_000 }})
	if s.Available() {
		t.Errorf("未 Start 的实例 Available = true, want false")
	}
	st := s.LastStatus()
	if got := st.Get("state").StringOr(""); got != stateUnconfigured {
		t.Errorf("首面 state = %q, want %q", got, stateUnconfigured)
	}
	if got := st.Get("reasonCode").StringOr(""); got != reasonCredUnset {
		t.Errorf("首面 reasonCode = %q, want %q", got, reasonCredUnset)
	}
	if got := s.Kind(); got != Kind {
		t.Errorf("Kind = %q, want %q", got, Kind)
	}
	if got := s.Implementation(); got != Implementation {
		t.Errorf("Implementation = %q, want %q", got, Implementation)
	}
	// Snapshot 在 Start 前也要可读：指标表是 nil 的话，panic 会落在 HTTP 处理协程里。
	snap := s.Snapshot()
	for _, key := range contract.MetricKeys {
		if !snap.Has(key) {
			t.Errorf("Start 前的 Snapshot 缺指标键 %s", key)
		}
	}
	// 未 Start 的 Stop 必须静音：否则「切换前先停一下」会写出一条假的 disconnected 终态。
	n := 0
	s.OnStatus(func(*contract.Object) { n++ })
	s.Stop()
	s.Stop()
	if n != 0 {
		t.Errorf("未 Start 的 Stop 发了 %d 条状态, want 0（幂等且静默）", n)
	}
}

// TestStartGatesFailExplicitlyWithoutEgress 是用户裁决 2 的主断言：
// 每道门都给出**自己那枚**理由码，并且零拨号、零 HTTP、零事件。
func TestStartGatesFailExplicitlyWithoutEgress(t *testing.T) {
	cases := []struct {
		name      string
		ho        harnessOptions
		reason    string
		available bool
	}{
		// 缺身份码那档 Available 仍是 true：它是短期凭据、不长期在盘（source.go 的注释点名了
		// 这条不对称），「这台机器起不来」与「这次没码」在 ops 上必须是两句话。
		{"缺应用凭据", harnessOptions{noCredential: true}, reasonCredUnset, false},
		{"缺 app_id", harnessOptions{noAppID: true}, reasonAppIDUnset, false},
		{"缺身份码", harnessOptions{noAuthCode: true}, reasonAuthCodeUnset, true},
		// 门槛次序锁：三样都缺时报最早那档。ops 只念一枚理由码，念错会让人去改没坏的那格。
		{"三样都缺取最早", harnessOptions{noCredential: true, noAppID: true, noAuthCode: true}, reasonCredUnset, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, tc.ho)
			st := h.src.LastStatus()
			if got := st.Get("state").StringOr(""); got != stateUnconfigured {
				t.Errorf("state = %q, want %q（末位读数=%s）", got, stateUnconfigured, h.lastStatusText())
			}
			if got := st.Get("reasonCode").StringOr(""); got != tc.reason {
				t.Errorf("reasonCode = %q, want %q", got, tc.reason)
			}
			if st.Get("degraded").Bool {
				t.Errorf("未配置不是退化，degraded 必须 false: %s", contract.Encode(st))
			}
			if got := h.src.Available(); got != tc.available {
				t.Errorf("Available = %v, want %v", got, tc.available)
			}
			// Start 同步派发一条；门槛不过就没有监督协程，之后不该再多发。
			if n := len(h.statusList()); n != 1 {
				t.Errorf("状态条数 = %d, want 1", n)
			}
			settle(60 * time.Millisecond)
			if n := len(h.statusList()); n != 1 {
				t.Errorf("静置后状态条数涨到 %d, want 1（有协程在门槛后仍跑）", n)
			}
			if got := h.dial.count(); got != 0 {
				t.Errorf("拨号次数 = %d, want 0（未配置不得出网）", got)
			}
			for _, ep := range []string{"start", "heartbeat", "end"} {
				if got := h.api.hitsOf(ep); got != 0 {
					t.Errorf("/v2/app/%s 调用数 = %d, want 0", ep, got)
				}
			}
			if n := len(h.eventList()); n != 0 {
				t.Errorf("门槛失败却产出了 %d 条事件", n)
			}
			// 不回落的源侧表述：失败后这张脸仍只报自己的通道名。
			if got := st.Get("kind").StringOr(""); got != Kind {
				t.Errorf("状态面 kind = %q, want %q", got, Kind)
			}
		})
	}
}

// TestGateStatusFaceKeySet 锁 ops 面板的读数契约：常驻键一枚不少、条件键一枚不多。
// 写了 0 的 conditional 键会把「根本没跑到那一步」念成「跑到了但计数归零」，
// 这两件事的处置动作完全不同（前者查配置，后者查上游）。
func TestGateStatusFaceKeySet(t *testing.T) {
	h := newHarness(t, harnessOptions{noAppID: true})
	st := h.src.LastStatus()
	for _, key := range []string{
		"kind", "state", "degraded", "reasonCode", "sinceTs",
		"links", "linkIndex", "connBudget", "openConns",
		"heartbeats", "linkHBs", "hbFails", "heartbeatAgeMs",
		"frames", "packets", "events", "credential", "room",
	} {
		if !st.Has(key) {
			t.Errorf("常驻键 %s 缺席: %s", key, contract.Encode(st))
		}
	}
	for _, key := range []string{
		"lastEventTs", "startCode", "reinitPeriod", "rounds",
		"unparsed", "malformed", "dupes", "control",
		"staleEnds", "endNoGame", "budgetDrops",
	} {
		if st.Has(key) {
			t.Errorf("条件键 %s 在门槛态出现了（值 %v）", key, st.Get(key))
		}
	}
	// credential 只念**键名**（DEC-95 §2.3 同口径）：运营要能核对用的是哪条凭据，而键名本来不是秘密。
	if got := st.Get("credential").StringOr(""); got != "default" {
		t.Errorf("credential = %q, want 条目名 default", got)
	}
	// room 常驻但门槛态是 mask 词，不是空串：界面那一格要能说出「还不知道房间」而不是「房间被删了」。
	if got := st.Get("room").StringOr(""); got != contract.RefMissing {
		t.Errorf("门槛态 room = %q, want %q", got, contract.RefMissing)
	}
	// 未发过心跳时 heartbeatAgeMs 从本轮起点算，绝不显示 0（T-3.4 点名的那档）。
	if got, ok := st.Get("heartbeatAgeMs").Number(); !ok || got < 0 {
		t.Errorf("heartbeatAgeMs 不可读或为负: %v", st.Get("heartbeatAgeMs"))
	}
}

/* ---------------------------- 重开一轮不留旧腿 ---------------------------- */

// TestRestartDropsThePreviousRound 锁 source.Source 的「Start 幂等重启」约定在官方通道的落地：
// 第二次 Start 必须真等旧监督协程退出、旧连接被关闭，且旧连接上再推的数据不能进新一轮的事件面。
// 这条如果破了，一次「改配置重拨」就会让同一条弹幕在两个会话里各算一次（去重环随 Start 新建，挡不住）。
func TestRestartDropsThePreviousRound(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	old := h.connect(t, 1)
	old.pushMessage(danmuFixture)
	h.waitFor(t, 2*time.Second, "首轮拿到事件", func() bool { return len(h.eventList()) >= 1 })
	before := len(h.statusList())

	h.src.Start(freshContext())

	// 旧连接已被 Close：写它应当立刻报错（fakeConn 的 Close 语义，见 harness_test.go）。
	if err := old.WriteMessage(OpcodeBinary, []byte("x")); err == nil {
		t.Errorf("重开后旧连接仍可写（旧协程没收尾）")
	}
	// 旧连接上再推一条**不同 msg_id** 的弹幕：若旧读协程还活着，它会带着新去重环重新上屏。
	old.pushMessage(`{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{` +
		`"msg_id":"s-9","open_id":"o-7","uid":99887,"uname":"小张","text":"旧腿"}}`)
	settle(80 * time.Millisecond)
	if got := len(h.eventList()); got != 1 {
		t.Errorf("旧连接仍产出了事件：事件数 = %d, want 1", got)
	}
	// Start 的第一步是 Stop()，它先发一条 `open-source-stopped` 终态；新一轮的首条在它之后。
	list := h.statusList()
	if len(list) <= before+1 {
		t.Fatalf("重开后没有新状态: %s", h.lastStatusText())
	}
	if got := list[before].Get("reasonCode").StringOr(""); got != reasonSourceStopped {
		t.Errorf("重开的第一步不是收尾旧会话: reasonCode = %q, want %q", got, reasonSourceStopped)
	}
	fresh := list[before+1]
	if got := fresh.Get("reasonCode").StringOr(""); got != reasonConnecting {
		t.Errorf("重开首条 reasonCode = %q, want %q", got, reasonConnecting)
	}
	for _, key := range []string{"frames", "packets", "events", "heartbeats", "linkHBs", "hbFails"} {
		if got := fresh.Get(key).Num; got != 0 {
			t.Errorf("重开后 %s = %v, want 0（上一轮计数没清）", key, got)
		}
	}
	// 场次簿记是**条件写入**键：缺席本身就是「上一场的 game_id / 轮次 / 认证码都没带过来」的表述。
	for _, key := range []string{"reinitPeriod", "rounds", "startCode", "lastEventTs"} {
		if fresh.Has(key) {
			t.Errorf("重开后仍带着上一场的 %s = %v", key, fresh.Get(key))
		}
	}
	h.waitDial(t, 2)
}

/* ------------------------------ 凭据不外显 ------------------------------ */

// TestRawCredentialNeverReachesStatusOrLog 是本通道最硬的一条纪律：把六枚原文扫过
// **全部**状态行与日志行。夹具值刻意取可区分的串（game_id 用 g-secret-1 而不是 g-1），
// 以免断言被子串巧合满足。
func TestRawCredentialNeverReachesStatusOrLog(t *testing.T) {
	h := newHarness(t, harnessOptions{gameID: "g-secret-1"})
	conn := h.connect(t, 1)
	conn.pushMessage(danmuFixture)
	h.waitFor(t, 2*time.Second, "业务事件上屏", func() bool { return len(h.eventList()) >= 1 })
	conn.pushHeartbeatReply()
	h.src.Stop() // 关场日志（game_id 在此处最容易漏原文）

	var b strings.Builder
	for _, st := range h.statusList() {
		b.WriteString(contract.Encode(st))
		b.WriteString("\n")
	}
	b.WriteString(h.noteText())
	joined := b.String()

	for _, raw := range []string{testID, testSecret, "sample-open-code", "g-secret-1", "open-owner", "23854"} {
		if strings.Contains(joined, raw) {
			t.Errorf("原文 %q 出现在状态面或日志面（外显只许 mask）", raw)
		}
	}
	// 反向锁「该念的仍要念出来」：只留 mask 会让 ops 无法区分没配与配错。
	st := h.src.LastStatus()
	if got := st.Get("credential").StringOr(""); got != "default" {
		t.Errorf("credential 没念出条目名: %q", got)
	}
	if got := st.Get("room").StringOr(""); got == "" || !strings.Contains(got, "len=") {
		t.Errorf("房间号外显形制不是 mask: %q", got)
	}
}

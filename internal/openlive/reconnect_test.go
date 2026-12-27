// 重连 / 场次复用 / 双心跳 / 连接预算的机检（T-3.4 与 T-3.5），外加 start 失败的可读归因。
//
// 这一组刻意用**拨号失败**来制造多轮：`dialErr` 让每轮都停在「备齐场次 → 轮转取址 → 拨号失败」，
// 于是场次复用、reinit 窗口、地址轮转、预算归还都能在毫秒级被观察到，而不需要真断线。
//
// 默认不触网（见 harness_test.go 头注）。
package openlive

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

/* ------------------------- 场次复用与地址轮转 ------------------------- */

// TestLinkRotationAndSessionReuse 锁协议的两条重连规矩：
//  1. wss_link 按 `rounds % len` 轮转（不是随机）；
//  2. reinit_period = max(3, len) 之内**不重开场次**（官方对 start 有频控，auth_body 又是按场次发的）。
func TestLinkRotationAndSessionReuse(t *testing.T) {
	links := []string{"wss://a.example/ws", "wss://b.example/ws"}
	h := newHarness(t, harnessOptions{links: links, dialErr: errors.New("dial refused")})

	h.waitFor(t, 2*time.Second, "跑到第 6 轮拨号", func() bool { return h.dial.count() >= 6 })
	// 轮转计数是**场次内**的 retry_count：窗口到期重开场次时它跟着归零，
	// 所以第 4 轮又回到首枚地址（上游把 retry_count 与 reinit 计数绑在一起，本实现照此形制）。
	want := []string{"a", "b", "a", "a", "b", "a"}
	for i, name := range want {
		if got := h.dial.targetsSeen()[i]; got != "wss://"+name+".example/ws" {
			t.Errorf("第 %d 轮地址 = %q, want %s", i+1, got, name)
		}
	}
	// 6 轮只开 2 次场次：第 2、3 轮复用第 1 场（reinit 窗口内），第 4 轮窗口到期重开。
	if got := h.api.hitsOf("start"); got != 2 {
		t.Errorf("start 调用数 = %d, want 2（2 枚地址 ⇒ reinit_period=3）", got)
	}
	st := h.src.LastStatus()
	if got := st.Get("reinitPeriod").Num; got != 3 {
		t.Errorf("状态面 reinitPeriod = %v, want 3", got)
	}
	if got := st.Get("links").Num; got != 2 {
		t.Errorf("状态面 links = %v, want 2", got)
	}
	if got := st.Get("rounds").Num; got < 1 {
		t.Errorf("状态面 rounds = %v, want >= 1", got)
	}
}

// TestReinitPeriodIsMaxOfThreeAndLinkCount 补形制另一半：地址多于 3 枚时窗口跟着涨。
func TestReinitPeriodIsMaxOfThreeAndLinkCount(t *testing.T) {
	links := []string{"wss://1.example/ws", "wss://2.example/ws", "wss://3.example/ws", "wss://4.example/ws"}
	h := newHarness(t, harnessOptions{links: links, dialErr: errors.New("dial refused")})
	h.waitFor(t, 2*time.Second, "首轮结束", func() bool { return h.sawReason(reasonDialFailed) })
	if got := h.src.LastStatus().Get("reinitPeriod").Num; got != 4 {
		t.Errorf("4 枚地址的 reinitPeriod = %v, want 4", got)
	}
	if got := h.api.hitsOf("start"); got != 1 {
		t.Errorf("窗口内 start 调用数 = %d, want 1", got)
	}
}

/* --------------------------- INTERACTION_END --------------------------- */

// interactionEndBody 造一枚停推信号（game_id 可为空 / 可为别人的场次）。
func interactionEndBody(game string) string {
	if game == "" {
		return `{"cmd":"LIVE_OPEN_PLATFORM_INTERACTION_END","data":{}}`
	}
	return `{"cmd":"LIVE_OPEN_PLATFORM_INTERACTION_END","data":{"game_id":"` + game + `"}}`
}

// TestInteractionEndSameGameRestartsSession 是注入红证的第 3 靶：比对 game_id 之后才重开。
// 去掉那条比对（无条件重开），本测试的后半段（停推信号到第二轮重开之间只该有一次 start）就红了。
func TestInteractionEndSameGameRestartsSession(t *testing.T) {
	h := newHarness(t, harnessOptions{gameID: "g-1"})
	conn := h.connect(t, 1)
	h.api.resetHits()

	conn.pushMessage(interactionEndBody("g-1"))
	h.waitFor(t, 2*time.Second, "本场停推信号结束本轮", func() bool {
		return h.sawReason(reasonInteractionEnd)
	})
	// 控制信号计数（不当事件）：这条状态是在计数之后发的，所以面可见。
	if got := h.statusCount(t, "control"); got < 1 {
		t.Errorf("control = %v, want >= 1", got)
	}
	if got := len(h.eventList()); got != 0 {
		t.Errorf("停推信号被当成事件派发了 %d 条", got)
	}
	// 场次已作废 ⇒ 下一轮必须重新 start 才能拿到新 auth_body（计数已在 resetHits 清零）。
	h.waitFor(t, 2*time.Second, "停推后重开场次", func() bool { return h.api.hitsOf("start") >= 1 })
	bodies := h.api.bodiesOf("start")
	last := bodies[len(bodies)-1]
	if !strings.Contains(last, `"code":"sample-open-code"`) || !strings.Contains(last, `"app_id":4242`) {
		t.Errorf("重开场次的 start 请求体形制变了: %s", last)
	}
}

// TestInteractionEndOtherGameKeepsSession 锁对照臂：**别人的**停推信号不能关掉自己的场次。
func TestInteractionEndOtherGameKeepsSession(t *testing.T) {
	h := newHarness(t, harnessOptions{
		gameID: "g-1",
		tweak:  func(o *Options) { o.IdleTimeout = 60 * time.Millisecond },
	})
	conn := h.connect(t, 1)
	h.api.resetHits()

	conn.pushMessage(interactionEndBody("other-game"))
	h.waitFor(t, 2*time.Second, "本轮由空闲结束（停推信号没把它换掉）", func() bool {
		return h.sawReason(reasonReadTimeout)
	})
	if h.sawReason(reasonInteractionEnd) {
		t.Errorf("别人的 game_id 触发了本场重开")
	}
	if got := h.statusCount(t, "staleEnds"); got != 1 {
		t.Errorf("staleEnds = %v, want 1", got)
	}
	if got := h.statusCount(t, "endNoGame"); got != 0 {
		t.Errorf("endNoGame = %v, want 0（信号里有 game_id，归因应是「不匹配」）", got)
	}
	// 场次仍在（start 没被再调）。取数点必须紧跟状态面读数：reinit 窗口到点后本来也会重开，
	// 那是「窗口到期」而不是「被别人的信号打断」，两者靠这段毫秒级时间差分开。
	if got := h.api.hitsOf("start"); got != 0 {
		t.Errorf("复用的场次被别人的停推信号打断了（start 又调了 %d 次）", got)
	}
}

// TestInteractionEndWithoutGameIDIsNotAttributed 锁第三态：信号成立但比不了对 ⇒ 只计数、不动作。
// 「无归因的动作不做」正是这条的取舍：宁可留着这条连接，也不拿一枚说不清谁的信号去关自己的场。
func TestInteractionEndWithoutGameIDIsNotAttributed(t *testing.T) {
	h := newHarness(t, harnessOptions{
		gameID: "g-1",
		tweak:  func(o *Options) { o.IdleTimeout = 60 * time.Millisecond },
	})
	conn := h.connect(t, 1)
	conn.pushMessage(interactionEndBody(""))
	h.waitFor(t, 2*time.Second, "本轮由空闲结束", func() bool { return h.sawReason(reasonReadTimeout) })

	if got := h.statusCount(t, "endNoGame"); got != 1 {
		t.Errorf("endNoGame = %v, want 1", got)
	}
	if got := h.statusCount(t, "staleEnds"); got != 0 {
		t.Errorf("staleEnds = %v, want 0（没有 game_id 就谈不上匹配）", got)
	}
	if h.sawReason(reasonInteractionEnd) {
		t.Errorf("无 game_id 的停推信号触发了重开")
	}
}

/* --------------------------- start 失败的可读归因 --------------------------- */

// TestAuthCodeExpiredStopsRetrying 是注入红证的第 4 靶：身份码无效（7007）必须**停手**，
// 不能退避着重打 start（每次都签一次名、烧一次配额）。删掉那条 reason 短路，start 调用数就 > 1。
func TestAuthCodeExpiredStopsRetrying(t *testing.T) {
	h := newHarness(t, harnessOptions{
		startReply: func(int) (int, string) { return httpStatusOK, denyBody(7007) },
	})
	h.waitFor(t, 2*time.Second, "身份码过期判为停手", func() bool {
		return h.sawReason(reasonAuthCodeExpired)
	})
	settle(120 * time.Millisecond) // 退避档是毫秒级，这段时间足够再打十几次 start
	if got := h.api.hitsOf("start"); got != 1 {
		t.Errorf("过期后 start 调用数 = %d, want 1（应停手而非退避重试）", got)
	}
	if got := h.dial.count(); got != 0 {
		t.Errorf("场次没建成却拨了 %d 次号", got)
	}
	if got := h.lastState(); got != stateDisconnected {
		t.Errorf("停手后 state = %q, want %q", got, stateDisconnected)
	}
	if got := h.lastReason(); got != reasonAuthCodeExpired {
		t.Errorf("停手后 reasonCode = %q, want %q", got, reasonAuthCodeExpired)
	}
	// Start 同步派发的那条 degraded/open-connecting 早于过期判定，不能算违规；
	// 要看的是判定之后**再无**退避重连的 degraded 面。
	list := h.statusList()
	at := -1
	for i, st := range list {
		if st.Get("reasonCode").StringOr("") == reasonAuthCodeExpired {
			at = i
			break
		}
	}
	if at < 0 {
		t.Fatalf("状态面里找不到停手记录: %s", h.lastStatusText())
	}
	for _, st := range list[at:] {
		if st.Get("state").StringOr("") != stateDisconnected || st.Get("degraded").Bool {
			t.Errorf("停手后仍出现了退避重连的状态: %s", contract.Encode(st))
		}
	}
	if got := h.src.LastStatus().Get("startCode").Num; got != authCodeExpiredCode {
		t.Errorf("状态面 startCode = %v, want %v", got, authCodeExpiredCode)
	}
	// ops 要有可读的中文指引，且只出现一次（重复刷同一句会把日志冲走）。
	if got := h.countNote("官方通道已停手：主播身份码无效或已过期，需在运营面重新填入"); got != 1 {
		t.Errorf("停手日志条数 = %d, want 1", got)
	}
}

// TestDeniedCodeKeepsRetrying 对照臂：别的业务码（这里取 7006）是可重试的失败，
// 必须继续退避重连——把「过期」短路写宽，本测试立刻红。
func TestDeniedCodeKeepsRetrying(t *testing.T) {
	h := newHarness(t, harnessOptions{
		startReply: func(int) (int, string) { return httpStatusOK, denyBody(7006) },
	})
	h.waitFor(t, 2*time.Second, "非过期码落成 start-denied", func() bool {
		return h.sawReason(reasonStartDenied)
	})
	h.waitFor(t, 2*time.Second, "非过期码继续重试 start", func() bool {
		return h.api.hitsOf("start") >= 2
	})
	if h.sawReason(reasonAuthCodeExpired) {
		t.Errorf("7006 被误判成身份码过期（会停手）")
	}
}

// TestStartEnvelopeShapeFailure 锁「没收到」与「被拒」的第三种分法：回执不是约定信封
// （code 非数字）⇒ open-start-invalid-reply，且状态面上**不出现** startCode（缺省不能被读成 code=0）。
func TestStartEnvelopeShapeFailure(t *testing.T) {
	h := newHarness(t, harnessOptions{
		startReply: func(int) (int, string) { return httpStatusOK, `{"code":"x","message":"nope"}` },
	})
	h.waitFor(t, 2*time.Second, "信封形制不符落成 start-invalid-reply", func() bool {
		return h.sawReason(reasonStartInvalid)
	})
	for _, st := range h.statusList() {
		if st.Get("reasonCode").StringOr("") != reasonStartInvalid {
			continue
		}
		if st.Get("startCode").Kind != contract.KindMissing {
			t.Errorf("无码值的失败却写了 startCode: %s", contract.Encode(st))
		}
	}
}

// TestStartHTTPFailureCarriesZeroCode 锁另一档：HTTP 非 200 是「被拒」（有信封语义缺失的码位），
// 与上一测试的「回执读不懂」分开——用户裁决 3 要的是能把 start 失败念成不同 reasonCode。
func TestStartHTTPFailureCarriesZeroCode(t *testing.T) {
	h := newHarness(t, harnessOptions{
		startReply: func(int) (int, string) { return 500, "upstream boom" },
	})
	h.waitFor(t, 2*time.Second, "HTTP 5xx 落成 start-denied", func() bool {
		return h.sawReason(reasonStartDenied)
	})
	found := false
	for _, st := range h.statusList() {
		if st.Get("reasonCode").StringOr("") == reasonStartDenied && st.Get("startCode").IsNumber() {
			found = true
		}
	}
	if !found {
		t.Errorf("状态面没出现带 startCode 的 start-denied: %s", h.lastStatusText())
	}
}

// TestSignatureLayerFailureReason 锁签名层那一档（1.0→7007 之外的 4002/4003/4005/4006/127_002）：
// 它说明**签名本身**没被放行，与「身份码过期」是两种处置，ops 上必须分得开。
func TestSignatureLayerFailureReason(t *testing.T) {
	h := newHarness(t, harnessOptions{
		startReply: func(int) (int, string) { return httpStatusOK, denyBody(4003) },
	})
	h.waitFor(t, 2*time.Second, "签名层失败落成 open-signature-layer", func() bool {
		return h.sawReason(reasonSignatureLayer)
	})
	if h.sawReason(reasonAuthCodeExpired) {
		t.Errorf("签名层失败被误判成身份码过期")
	}
}

/* ------------------------------ 拨号失败归因 ------------------------------ */

// TestDialGuardrailReasonIsNotNetworkFailure 是「非 wss 不入清单」护栏在会话层的另一半天：
// 护栏触发（ErrNotSecure / ErrBadEndpoint / ErrEgressDenied）念 open-insecure-link-denied，
// 真网络失败念 open-dial-failed。混成一码就把「本机主动拒」报成了「连不上」。
func TestDialGuardrailReasonIsNotNetworkFailure(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"明文端点", fmt.Errorf("wrapper: %w", ErrNotSecure), reasonInsecureLink},
		{"端点不可解析", ErrBadEndpoint, reasonInsecureLink},
		{"出网白名单拒绝", fmt.Errorf("%w: a.example", ErrEgressDenied), reasonInsecureLink},
		{"真网络失败", errors.New("connection refused"), reasonDialFailed},
		{"TLS 握手失败", fmt.Errorf("handshake: %w", ErrRejected), reasonDialFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, harnessOptions{dialErr: tc.err})
			h.waitFor(t, 2*time.Second, "落成 "+tc.want, func() bool { return h.sawReason(tc.want) })
			if h.dial.count() == 0 {
				t.Errorf("未拨号就出理由码")
			}
			// 场次已经建成：失败发生在拨号层，不在 start 层。
			if got := h.api.hitsOf("start"); got < 1 {
				t.Errorf("拨号层失败前应该已经开过场次, start=%d", got)
			}
		})
	}
}

/* -------------------------------- 双心跳 -------------------------------- */

// TestProjectHeartbeatSessionGoneRestartsSession 锁 7000/7003：场次已被服务端收走 ⇒
// 记 hbFails、作废场次、下一轮重新 start（不重开就拿不到新 auth_body）。
func TestProjectHeartbeatSessionGoneRestartsSession(t *testing.T) {
	h := newHarness(t, harnessOptions{
		hbReply: func(int) (int, string) { return httpStatusOK, denyBody(7000) },
		tweak: func(o *Options) {
			o.ProjectHeartbeat = 10 * time.Millisecond
			o.IdleTimeout = 5 * time.Second
			o.AuthReply = 5 * time.Second
		},
	})
	h.waitFor(t, 2*time.Second, "心跳回执场次已关", func() bool {
		return h.sawReason(reasonSessionGone)
	})
	if got := h.statusCount(t, "heartbeats"); got != 0 {
		t.Errorf("heartbeats = %v, want 0（被拒不进成功计数）", got)
	}
	if got := h.statusCount(t, "hbFails"); got < 1 {
		t.Errorf("hbFails = %v, want >= 1", got)
	}
	h.waitFor(t, 2*time.Second, "已关卡死后重开场次", func() bool { return h.api.hitsOf("start") >= 2 })
}

// TestProjectHeartbeatSingleFailureKeepsRound 对照臂：一次 5xx 不该重开项目
// ——还有 180s 死线兜着，而一次抖动就重开会白白断掉还在收的流。
func TestProjectHeartbeatSingleFailureKeepsRound(t *testing.T) {
	h := newHarness(t, harnessOptions{
		hbReply: func(int) (int, string) { return 503, "temporarily unavailable" },
		tweak: func(o *Options) {
			o.ProjectHeartbeat = 10 * time.Millisecond
			o.HeartbeatLimit = 5 * time.Second
			o.IdleTimeout = 5 * time.Second
			o.AuthReply = 5 * time.Second
		},
	})
	conn := h.connect(t, 1)
	// 状态面上的计数只在下一次派发时可见，所以「心跳确实在发」先看 HTTP 命中数；
	// 断「本轮没被换掉」看拨号数——两者都比等一条状态来得确定。
	h.waitFor(t, 2*time.Second, "项目心跳按节拍打出去", func() bool {
		return h.api.hitsOf("heartbeat") >= 2
	})
	if h.sawReason(reasonSessionGone) {
		t.Errorf("单次心跳失败被判成场次已关")
	}
	if got := h.dial.count(); got != 1 {
		t.Errorf("心跳抖动换了连接: dials=%d", got)
	}
	if got := conn.countOp(OpAuth); got != 1 {
		t.Errorf("同一条连接上 AUTH 帧 = %d, want 1", got)
	}

	// 结束本轮，换取带计数的状态面读数。
	h.api.resetHits()
	conn.pushErr(ErrConnClosed)
	h.waitFor(t, 2*time.Second, "本轮由断流结束（不是心跳判定）", func() bool {
		return h.sawReason(reasonLinkDrop)
	})
	if got := h.statusCount(t, "hbFails"); got < 1 {
		t.Errorf("hbFails = %v, want >= 1（失败的尝试也要记账，否则 ops 只看得到 0）", got)
	}
	if got := h.statusCount(t, "heartbeats"); got != 0 {
		t.Errorf("heartbeats = %v, want 0（被拒的心跳不进成功计数）", got)
	}
}

// TestHeartbeatOverdueEndsRound 锁那条 180s 死线的可注入版本：长时间发不出心跳 ⇒
// 这一场在平台侧已经不在，继续挂着只会收一条静默死流。
func TestHeartbeatOverdueEndsRound(t *testing.T) {
	h := newHarness(t, harnessOptions{
		tweak: func(o *Options) {
			o.ProjectHeartbeat = 5 * time.Second // 故意不发心跳
			o.HeartbeatLimit = 40 * time.Millisecond
			o.IdleTimeout = 5 * time.Second
			o.AuthReply = 5 * time.Second
		},
	})
	h.connect(t, 1)
	h.waitFor(t, 2*time.Second, "未发心跳越线结束本轮", func() bool {
		return h.sawReason(reasonHeartbeatOverdue)
	})
	if got := h.statusCount(t, "heartbeats"); got != 0 {
		t.Errorf("heartbeats = %v, want 0", got)
	}
	if got := h.src.LastStatus().Get("heartbeatAgeMs").Num; got < 40 {
		t.Errorf("heartbeatAgeMs = %v, want >= 40（没发过要从本轮起点算，不能显示 0）", got)
	}
	h.waitFor(t, 2*time.Second, "越线后重开场次", func() bool { return h.api.hitsOf("start") >= 2 })
}

// TestLinkHeartbeatSentOncePerConnection 锁 WS 心跳与项目心跳是两件事：
// 前者按 LinkHeartbeat 在线上发 op=2（正文 `{}`），后者走 HTTP；同一条连接上 AUTH 只发一次。
func TestLinkHeartbeatSentOncePerConnection(t *testing.T) {
	h := newHarness(t, harnessOptions{
		tweak: func(o *Options) {
			o.LinkHeartbeat = 8 * time.Millisecond
			o.ProjectHeartbeat = 5 * time.Second
			o.IdleTimeout = 5 * time.Second
			o.AuthReply = 5 * time.Second
		},
	})
	conn := h.connect(t, 1)
	h.waitFor(t, 2*time.Second, "线上出现 op=2 心跳", func() bool { return conn.countOp(OpHeartbeat) >= 2 })

	ops := conn.ops()
	if ops[0] != OpAuth {
		t.Errorf("首帧不是 AUTH: %v", ops)
	}
	if got := conn.countOp(OpAuth); got != 1 {
		t.Errorf("AUTH 帧 = %d, want 1", got)
	}
	if got := conn.bodyOf(1); got != heartbeatBodyText {
		t.Errorf("心跳正文 = %q, want %q（官方要字面 {}）", got, heartbeatBodyText)
	}
	// 项目心跳一次都没发（LinkHeartbeat ≠ ProjectHeartbeat 的证据）。
	if got := h.api.hitsOf("heartbeat"); got != 0 {
		t.Errorf("HTTP 项目心跳被 LinkHeartbeat 节拍带出去了: %d 次", got)
	}

	// 结束本轮，换取带 linkHBs 的状态面读数。
	h.api.resetHits()
	conn.pushErr(ErrConnClosed)
	h.waitFor(t, 2*time.Second, "本轮结束", func() bool { return h.sawReason(reasonLinkDrop) })
	if got := h.statusCount(t, "linkHBs"); got < 2 {
		t.Errorf("状态面 linkHBs = %v, want >= 2", got)
	}
	if got := h.api.hitsOf("heartbeat"); got != 0 {
		t.Errorf("断流后补发了项目心跳: %d 次", got)
	}
}

/* ------------------------------ 连接预算 ------------------------------ */

// TestConnectionBudgetGuard 是注入红证的第 5 靶：预算闸（5 枚里给重连留 2）。
// 删掉 acquireConn 里那条 `openConns >= connBudget` 判定，超发就无声了。
func TestConnectionBudgetGuard(t *testing.T) {
	s := New(Options{MaxConnections: 3, ReserveForReconnect: 2})
	if s.connBudget != 1 {
		t.Fatalf("connBudget = %d, want 1", s.connBudget)
	}
	if !s.acquireConn() {
		t.Fatal("预算内的第一次取连接被拒")
	}
	if s.acquireConn() {
		t.Errorf("超预算的取连接成功了（护栏失效）")
	}
	if s.budgetDrops != 1 {
		t.Errorf("budgetDrops = %d, want 1（超发必须外显计数）", s.budgetDrops)
	}
	s.releaseConn()
	if !s.acquireConn() {
		t.Errorf("归还后取连接仍被拒")
	}
	// 归还到底不能变负（负数会让预算闸永远放行）。
	s.releaseConn()
	s.releaseConn()
	if s.openConns != 0 {
		t.Errorf("openConns = %d, want 0", s.openConns)
	}
}

// TestDefaultBudgetReservesTwoForReconnect 锁 T-3.5 的默认档：单插件最多 5 连接，留 2 作重连窗口。
func TestDefaultBudgetReservesTwoForReconnect(t *testing.T) {
	if got := New(Options{}).connBudget; got != maxConnections-reservedForReconnect {
		t.Errorf("默认 connBudget = %d, want %d", got, maxConnections-reservedForReconnect)
	}
	// 预留吃满预算是配置错误，不是策略：退化成只留 1 枚，且状态面上的 connBudget 念可用数。
	if got := New(Options{MaxConnections: 2, ReserveForReconnect: 9}).connBudget; got != 1 {
		t.Errorf("预留饱和时 connBudget = %d, want 1", got)
	}
	if got := New(Options{MaxConnections: -3}).connBudget; got != maxConnections-reservedForReconnect {
		t.Errorf("非法 MaxConnections 未回默认档: %d", got)
	}
}

// TestConnReleasedBeforeNextDial 锁「旧连接先释放再取新连接」：预算 1 时若漏了 releaseConn，
// 第二轮就取不到连接（念 open-conn-budget-exceeded 且只拨一次号）。
func TestConnReleasedBeforeNextDial(t *testing.T) {
	h := newHarness(t, harnessOptions{
		dialErr: errors.New("dial refused"),
		tweak:   func(o *Options) { o.MaxConnections = 3; o.ReserveForReconnect = 2 },
	})
	h.waitFor(t, 2*time.Second, "跑到第 3 轮拨号", func() bool { return h.dial.count() >= 3 })
	if h.sawReason(reasonConnBudget) {
		t.Errorf("预算 1 的连接没被按时归还（轮次被自己堵死）")
	}
	for _, st := range h.statusList() {
		if got := st.Get("openConns").Num; got > 1 {
			t.Errorf("状态面出现 openConns=%v，超出可用预算", got)
		}
	}
	if got := h.statusCount(t, "budgetDrops"); got != 0 {
		t.Errorf("budgetDrops = %v, want 0", got)
	}
}

// TestBudgetSaturationIsVisibleOnStatusFace 锁「悄悄少连一条」在 ops 上必须看得见：
// 饱和态的状态面同时念出可用预算、在册连接数与丢弃计数三档——少任何一档，运维都无法区分
// 「对端连不上」与「本机把连接挡住了」。这里直接装配簿记而不走会话循环，是为了避开
// 「测试侧抢占预算 vs 监督协程正在取连接」的竞态：那种类竞态夹具只会产出偶发绿。
func TestBudgetSaturationIsVisibleOnStatusFace(t *testing.T) {
	s := New(Options{MaxConnections: 3, ReserveForReconnect: 2})
	s.budgetDrops = 4
	s.openConns = s.connBudget
	s.mu.Lock()
	st := s.buildStatusLocked(stateDegraded, true, reasonConnBudget, 1)
	s.mu.Unlock()

	if got := st.Get("reasonCode").StringOr(""); got != reasonConnBudget {
		t.Errorf("reasonCode = %q, want %q", got, reasonConnBudget)
	}
	if got := st.Get("connBudget").Num; got != 1 {
		t.Errorf("connBudget = %v, want 1", got)
	}
	if got := st.Get("openConns").Num; got != 1 {
		t.Errorf("openConns = %v, want 1", got)
	}
	if got := st.Get("budgetDrops").Num; got != 4 {
		t.Errorf("budgetDrops = %v, want 4", got)
	}
	if !st.Get("degraded").Bool {
		t.Errorf("撞闸状态必须 degraded=true: %s", contract.Encode(st))
	}
}

// 编译期锁：本文件用到的契约 API 都在真实签名上。
var _ = contract.Encode

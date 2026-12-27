// 一轮会话的生命周期机检（T-3.3 / T-3.4 的「连上」定义与断流归因）。
//
// 这一组测试守的是同一条判据的三个方向：**「有连接」不等于「收到内容」**。
// 用户裁决 3 要求把「没收到」与「连上了」在 reasonCode 上分得开，于是
// AUTH 回执（op=8, code=0）是唯一能写下 connected 的证据，而心跳回执 / 裸帧 / 静默
// 都只能停在 degraded，并各自留下一枚可归因的理由码。
//
// 默认不触网：HTTP 走环回假服务，wss 走注入 Dialer（见 harness_test.go 头注）。
package openlive

import (
	"strings"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// danmuFixture 是一枚形制完整的官方弹幕（open_id 必需，见 mapping_test.go 的退化禁令）。
const danmuFixture = `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{` +
	`"msg_id":"s-1","open_id":"o-7","uid":99887,"uname":"小张","text":"你好"}}`

/* ---------------------------- 「连上」的定义 ---------------------------- */

// TestConnectedRequiresAuthReply 锁 connected 的唯一来源：收到 code=0 的 op=8。
// 拨号成功本身只能到 degraded/open-connecting——这正是「不能把没收到当成连上了」的正向半边。
func TestConnectedRequiresAuthReply(t *testing.T) {
	h := newHarness(t, harnessOptions{})

	if got := h.lastState(); got != stateDegraded {
		t.Errorf("Start 同步派发首条状态应为 degraded, got %q", got)
	}
	if got := h.lastReason(); got != reasonConnecting {
		t.Errorf("首条 reasonCode = %q, want %q", got, reasonConnecting)
	}
	conn := h.waitDial(t, 1)
	if h.sawState(stateConnected) {
		t.Fatalf("仅凭拨号成功就进了 connected（状态面：%s）", h.lastStatusText())
	}

	conn.pushAuthOK()
	h.waitFor(t, 2*time.Second, "状态进入 connected", func() bool { return h.lastState() == stateConnected })
	if got := h.lastReason(); got != reasonLinkUp {
		t.Errorf("connected 的 reasonCode = %q, want %q", got, reasonLinkUp)
	}
	st := h.src.LastStatus()
	if st.Get("degraded").Bool {
		t.Errorf("connected 状态不该再带 degraded=true: %s", contract.Encode(st))
	}
	// AUTH 帧正文必须是 start 回执的 auth_body 原文（协议明文：不解析不改写）。
	if got := conn.bodyOf(0); got != `{"token":"a"}` {
		t.Errorf("首帧正文 = %q, want start 回执的 auth_body 原文", got)
	}
}

// TestHeartbeatReplyDoesNotCountAsConnected 锁两条：op=3 心跳回执不写 connected，
// 且**认证窗口不因收到帧而顺延**——否则「一直有心跳、就是没有 AUTH_REPLY」会永远停在 degraded。
func TestHeartbeatReplyDoesNotCountAsConnected(t *testing.T) {
	h := newHarness(t, harnessOptions{
		tweak: func(o *Options) { o.AuthReply = 60 * time.Millisecond },
	})
	conn := h.waitDial(t, 1)
	for i := 0; i < 3; i++ {
		conn.pushHeartbeatReply()
		time.Sleep(5 * time.Millisecond) // 让每帧都在窗口内落进读循环
	}

	h.waitFor(t, 2*time.Second, "认证窗口到点后结束本轮", func() bool {
		return h.sawReason(reasonAuthRejected)
	})
	if h.sawState(stateConnected) {
		t.Errorf("只收到心跳回执却进了 connected")
	}
	// 帧确实被处理过（不是因为什么都没收到才超时）——frames 计数在那条 degraded 状态上可见。
	if got := h.statusNum(t, "frames"); got < 3 {
		t.Errorf("frames = %v, want >= 3（回执未被计入说明读循环没跑）", got)
	}
	if got := h.statusNum(t, "packets"); got != 0 {
		t.Errorf("packets = %v, want 0（op=3 不该被当业务包计数）", got)
	}
}

// TestAuthReplyNonZeroRejectsRound 锁「回执到了但未放行」：code≠0 直接结束本轮并退避重连，
// 且不得写 connected（收到回执 ≠ 被放行）。
func TestAuthReplyNonZeroRejectsRound(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	conn := h.waitDial(t, 1)
	conn.pushAuthReply(1001)

	h.waitFor(t, 2*time.Second, "AUTH 回执非 0 判为拒绝", func() bool {
		return h.sawReason(reasonAuthRejected)
	})
	if h.sawState(stateConnected) {
		t.Errorf("code≠0 的回执把状态推到了 connected")
	}
	// 拒掉之后仍要重连（这不是配置错，退避是合法的）——第二轮会再拨一次。
	h.waitFor(t, 2*time.Second, "拒绝后进入第二轮拨号", func() bool { return h.dial.count() >= 2 })
	if got := conn.countOp(OpAuth); got != 1 {
		t.Errorf("单条连接上 AUTH 帧 = %d, want 1（重连不得在同一条连接上重复认证）", got)
	}
}

// TestAuthWindowExpiresWithoutFrames 是用户裁决 3 点名的形制：握手成功、一条帧都没下发。
// 它必须落成 open-auth-rejected（可读），而不是停在 open-connecting 装作还在努力。
func TestAuthWindowExpiresWithoutFrames(t *testing.T) {
	h := newHarness(t, harnessOptions{
		tweak: func(o *Options) { o.AuthReply = 40 * time.Millisecond },
	})
	conn := h.waitDial(t, 1)
	h.waitFor(t, 2*time.Second, "认证窗口空转到期", func() bool {
		return h.sawReason(reasonAuthRejected)
	})
	if h.sawState(stateConnected) {
		t.Errorf("零帧静默却进了 connected")
	}
	if got := conn.countOp(OpAuth); got != 1 {
		t.Errorf("AUTH 帧 = %d, want 1", got)
	}
	// 空转到期不产生任何包/事件计数。
	for _, st := range h.statusList() {
		if st.Get("reasonCode").StringOr("") != reasonAuthRejected {
			continue
		}
		if st.Get("packets").StringOr("") == "0" && st.Get("events").IsNumber() && st.Get("events").Num != 0 {
			t.Errorf("认证被拒的状态上 events 不为 0: %s", contract.Encode(st))
		}
	}
}

/* ------------------------------ 事件派发 ------------------------------ */

// TestBusinessEventReachesSubscriber 端到端（假链路）验一条弹幕走完「解帧 → 映射 → 契约自校验
// → envelope 派发 → 状态面计数」，这是官方通道存在的唯一理由，必须有一整条链的断言。
func TestBusinessEventReachesSubscriber(t *testing.T) {
	// 状态面上的计数只在下一次派发时可见（「锁内换、锁外发」的代价），所以这里用空闲超时
	// 结束本轮来换取一条带计数的状态——顺带也验了「收过事件后 lastEventTs 会上面」。
	h := newHarness(t, harnessOptions{
		tweak: func(o *Options) { o.IdleTimeout = 60 * time.Millisecond },
	})
	conn := h.connect(t, 1)
	conn.pushMessage(danmuFixture)

	h.waitFor(t, 2*time.Second, "订阅方收到事件", func() bool { return len(h.eventList()) >= 1 })
	env := h.eventList()[0]
	if got := env.Get("source").StringOr(""); got != Kind {
		t.Errorf("envelope.source = %q, want %q", got, Kind)
	}
	if got := env.Get("type").StringOr(""); got != "chat.raw" {
		t.Errorf("envelope.type = %q, want chat.raw", got)
	}
	if got := env.Get("seq").Num; got != 1 {
		t.Errorf("envelope.seq = %v, want 1", got)
	}
	payload := env.Get("payload")
	if got := payload.Get("text").StringOr(""); got != "你好" {
		t.Errorf("payload.text = %q", got)
	}
	if got := payload.Get("actor").Get("openId").StringOr(""); got != "bilibili:open:o-7" {
		t.Errorf("payload.actor.openId = %q", got)
	}
	h.waitFor(t, 2*time.Second, "本轮以空闲结束（换取带计数的状态）", func() bool {
		return h.sawReason(reasonReadTimeout)
	})
	if got := h.statusNum(t, "events"); got != 1 {
		t.Errorf("状态面 events = %v, want 1", got)
	}
	if got := h.statusNum(t, "packets"); got != 1 {
		t.Errorf("状态面 packets = %v, want 1", got)
	}
	if got := h.statusCount(t, "malformed"); got != 0 {
		t.Errorf("正常弹幕被计了 malformed: %v", got)
	}
	if !h.src.LastStatus().Get("lastEventTs").IsNumber() {
		t.Errorf("收过事件后状态面应带 lastEventTs: %s", h.lastStatusText())
	}
	// 身份码原文不得出现在任何外显面上（凭据纪律；状态面 + 日志面一起扫）。
	if strings.Contains(h.noteText(), "sample-open-code") || strings.Contains(h.lastStatusText(), "sample-open-code") {
		t.Errorf("身份码原文进了外显面")
	}
}

// TestContractRejectedEventIsCountedNotSent 锁那条「自校验」：过不了 ParseNormalized 的载荷
// 不发（否则 hub 会按 malformed 静默丢掉，排障时看不见是本包造的形制不对）。
// 夹具取 LIKE 缺 count_cumulative 的形制——映射层放行、契约层拒绝。
func TestContractRejectedEventIsCountedNotSent(t *testing.T) {
	h := newHarness(t, harnessOptions{
		tweak: func(o *Options) { o.IdleTimeout = 50 * time.Millisecond },
	})
	conn := h.connect(t, 1)
	// 能过映射（open_id 在）但事件载荷缺契约必填键的形制。
	conn.pushMessage(`{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-8"}}`)
	h.waitFor(t, 2*time.Second, "本轮以空闲超时结束（说明帧被处理）", func() bool {
		return h.sawReason(reasonReadTimeout)
	})
	for _, ev := range h.eventList() {
		if ev.Get("payload").Get("text").IsString() {
			t.Fatalf("缺 text 的弹幕被发出去了：%s", contract.Encode(ev))
		}
	}
	if got := h.statusCount(t, "malformed"); got < 1 {
		t.Errorf("malformed = %v, want >= 1（契约拒绝必须计数而不是静默丢）", got)
	}
	if got := h.statusNum(t, "events"); got != 0 {
		t.Errorf("events = %v, want 0", got)
	}
}

/* ------------------------------ 断流归因 ------------------------------ */

// TestServerDisconnectOpEndsRound 锁 op=6：服务端说这条连接不用了 ⇒ 单独一枚理由码，
// 不与普通掉线混成 open-link-drop（ops 上「服务端主动断」与「链路抖」的处置动作不同）。
func TestServerDisconnectOpEndsRound(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	conn := h.connect(t, 1)
	conn.frames(buildPacket(VerPlain, OpUserDisconnect, []byte(`{"code":0}`)))

	h.waitFor(t, 2*time.Second, "op=6 结束本轮", func() bool {
		return h.sawReason(reasonServerDisconnect)
	})
	if h.sawReason(reasonLinkDrop) {
		t.Errorf("op=6 被误归成普通掉线")
	}
	// 已认证过的轮结束走退避（不是停手），所以后面还会有第二轮。
	h.waitFor(t, 2*time.Second, "op=6 之后重连", func() bool { return h.dial.count() >= 2 })
}

// TestRemoteCloseFrameEndsRound 锁 close 帧先于读错误判定（wsConn 会把 close 同时上抛成
// ErrConnClosed，若先看 err 就把「对端明确关闭」误报成掉线）。
func TestRemoteCloseFrameEndsRound(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	conn := h.connect(t, 1)
	conn.push(OpcodeClose, closeFrame(CloseNormal, "bye"))

	h.waitFor(t, 2*time.Second, "close 帧结束本轮", func() bool {
		return h.sawReason(reasonRemoteClose)
	})
	if h.sawReason(reasonLinkDrop) {
		t.Errorf("close 帧被误归成 open-link-drop")
	}
}

// TestReadErrorClassification 锁读路径的两分法：协议/尺寸垃圾 vs 链路断开。
// 对照臂（普通错误）必需——否则「全部读错误都映射成 frame-error」也能让本测试绿。
func TestReadErrorClassification(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"协议垃圾", ErrProtocol, reasonFrameError},
		{"超尺寸", ErrMaxMessage, reasonFrameError},
		{"连接关闭", ErrConnClosed, reasonLinkDrop},
		{"io 断流", errStubRead, reasonLinkDrop},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := readReason(tc.err); got != tc.want {
				t.Errorf("readReason(%v) = %q, want %q", tc.err, got, tc.want)
			}
			h := newHarness(t, harnessOptions{})
			conn := h.waitDial(t, 1)
			conn.pushErr(tc.err)
			h.waitFor(t, 2*time.Second, "读错误落成 "+tc.want, func() bool {
				return h.sawReason(tc.want)
			})
		})
	}
}

// TestIdleTimeoutEndsRound 锁 idle 档：有心跳回执但无业务帧时**不顺延**（idle 只被帧顺延）。
func TestIdleTimeoutEndsRound(t *testing.T) {
	h := newHarness(t, harnessOptions{
		tweak: func(o *Options) {
			o.IdleTimeout = 40 * time.Millisecond
			o.AuthReply = 10 * time.Second // 排除认证窗口的干扰
		},
	})
	conn := h.connect(t, 1)
	h.waitFor(t, 2*time.Second, "空闲超时结束本轮", func() bool {
		return h.sawReason(reasonReadTimeout)
	})
	if h.sawReason(reasonLinkDrop) {
		t.Errorf("空闲超时被误归成链路断开")
	}
	if got := conn.countOp(OpAuth); got != 1 {
		t.Errorf("AUTH 帧 = %d, want 1", got)
	}
}

// TestBombFrameEndsRound 是「解压上限」护栏在会话层的落点：炸弹类解码错误必须换连接，
// 不能只丢一帧了事（丢一帧等于让对端继续用超量包打本机内存）。
// 靶：ver=9 的未知版本包 ⇒ ErrUnknownVersion ⇒ isBombError ⇒ open-packet-error。
func TestBombFrameEndsRound(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	conn := h.connect(t, 1)
	conn.push(OpcodeBinary, buildPacket(9, OpMessage, []byte(`{"cmd":"x"}`)))

	h.waitFor(t, 2*time.Second, "未知版本帧判为包错误", func() bool {
		return h.sawReason(reasonPacketError)
	})
	if h.sawReason(reasonLinkDrop) || h.sawReason(reasonFrameError) {
		t.Errorf("炸弹闸落成了普通断流（应为 %q）", reasonPacketError)
	}
	// 解码失败同时计 malformed（状态面上可见，因为这条 degraded 状态是在计数之后发的）。
	if got := h.statusCount(t, "malformed"); got < 1 {
		t.Errorf("malformed = %v, want >= 1", got)
	}
}

// TestUnparsableFrameKeepsRound 对照臂：普通垃圾（能解包但正文不是 JSON）只计数、不断连。
// 没有这条，「所有解码问题都重连」也能让上一测试绿。
func TestUnparsableFrameKeepsRound(t *testing.T) {
	h := newHarness(t, harnessOptions{
		tweak: func(o *Options) { o.IdleTimeout = 60 * time.Millisecond },
	})
	conn := h.connect(t, 1)
	conn.pushMessage(`{not json at all`)
	conn.pushMessage(danmuFixture)

	h.waitFor(t, 2*time.Second, "垃圾帧之后仍派发正常弹幕（轮没被换掉）", func() bool {
		return len(h.eventList()) >= 1
	})
	if h.sawReason(reasonPacketError) {
		t.Errorf("普通垃圾正文触发了换连接（应只计 malformed）")
	}
	h.waitFor(t, 2*time.Second, "本轮以空闲结束", func() bool { return h.sawReason(reasonReadTimeout) })
	if got := h.statusCount(t, "malformed"); got < 1 {
		t.Errorf("malformed = %v, want >= 1", got)
	}
}

/* -------------------------------- Stop -------------------------------- */

// TestStopEndsSessionWithGameID 锁收尾三件事：发 close 帧、状态 disconnected/open-source-stopped、
// 调一次 /v2/app/end 并把 game_id 传过去（不调它就要等 180s 心跳超时被服务端收场）。
func TestStopEndsSessionWithGameID(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	conn := h.connect(t, 1)
	h.api.resetHits()

	h.src.Stop()

	if got := h.lastState(); got != stateDisconnected {
		t.Errorf("Stop 后 state = %q, want %q", got, stateDisconnected)
	}
	if got := h.lastReason(); got != reasonSourceStopped {
		t.Errorf("Stop 后 reasonCode = %q, want %q", got, reasonSourceStopped)
	}
	if got := h.api.hitsOf("end"); got != 1 {
		t.Errorf("/v2/app/end 调用数 = %d, want 1", got)
	}
	bodies := h.api.bodiesOf("end")
	if len(bodies) != 1 || !strings.Contains(bodies[0], `"game_id":"g-1"`) {
		t.Errorf("end 请求体没带 game_id: %v", bodies)
	}
	if !strings.Contains(bodies[0], `"app_id":4242`) {
		t.Errorf("end 请求体没带 app_id: %v", bodies)
	}
	sawClose := false
	for _, w := range conn.sent() {
		if w.opcode == OpcodeClose {
			sawClose = true
		}
	}
	if !sawClose {
		t.Errorf("Stop 没在连接上写 close 帧（对端要等超时才回收）")
	}
	// 幂等：再 Stop 一次不该重复交回场次。
	h.src.Stop()
	if got := h.api.hitsOf("end"); got != 1 {
		t.Errorf("二次 Stop 后端调用数 = %d, want 1（幂等）", got)
	}
}

// TestStopWithoutSessionSkipsEnd 锁另一侧：场次没建成就不该打 end（拿着空 game_id 去打
// 只会换回一枚 7001，把日志搅浑）。
func TestStopWithoutSessionSkipsEnd(t *testing.T) {
	h := newHarness(t, harnessOptions{
		startReply: func(int) (int, string) { return httpStatusOK, denyBody(7006) },
	})
	h.waitFor(t, 2*time.Second, "start 被拒", func() bool { return h.sawReason(reasonStartDenied) })
	h.api.resetHits()
	h.src.Stop()
	if got := h.api.hitsOf("end"); got != 0 {
		t.Errorf("未建成场次仍调了 /v2/app/end %d 次", got)
	}
}

// httpStatusOK 显式命名，避免测试里出现裸 200 与被断言的业务码混读。
const httpStatusOK = 200

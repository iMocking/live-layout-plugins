// 官方通道的会话循环（T-3.3 收包 / T-3.4 双心跳与 180s 死线 / T-3.5 重连与连接预算）。
//
// 一轮 = 一个场次（`/v2/app/start` 的产物）上的一次拨号尝试：
//
//	supervise ──> runRound ──> ensureSession（reinit_period 内复用场次，否则重开）
//	                    ├──> nextLink（wss_link 按 rounds % len 轮转）
//	                    ├──> acquireConn（预算闸：5 枚里给重连留 2 ⇒ 常规最多 3）
//	                    └──> runConn（AUTH 一次 → 收包 / 双心跳 / 停推比对 → 交回连接）
//
// 三条来自协议的纪律在这里落地：
//  1. **旧连接先释放再取新连接**（Conn.Close 在 runConn 的 defer 里，acquire 在其外层），
//     否则 5 枚预算会被重连自己吃满（T-3.5）；
//  2. **两枚心跳都在同一个协程里发**：WS 心跳与项目心跳的 ticker 只在 runConn 这一条协程跳，
//     不另起 goroutine 发心跳——分两处发就会出现「一条连接上心跳频率是配置的两倍」这种难查形制；
//  3. **INTERACTION_END 先比 game_id 再重开**：不比对就可能拿别人的停推信号关掉自己的场次，
//     或者反过来对自己的场次已死毫无察觉（用户裁决 3「不能把没收到当成连上了」的另一半）。
package openlive

import (
	"context"
	"errors"
	"math/rand"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// frameJob 是读协程交给会话循环的一帧。
type frameJob struct {
	opcode int
	data   []byte
	err    error
}

// supervise 是唯一的长驻协程：一轮 → 退避 → 新一轮。永不抛（REQ-24）；退出由 ctx（Stop）
// 或「身份码无效」这条不可重试的判定决定。
func (s *Source) supervise(ctx context.Context) {
	defer s.wg.Done()
	floor := s.dur(s.opts.BackoffMin, defaultBackoffMin)
	ceil := s.dur(s.opts.BackoffMax, defaultBackoffMax)
	backoff := floor
	for ctx.Err() == nil {
		connected, reason := s.runRound(ctx)
		if ctx.Err() != nil {
			return // Stop 已经发过 disconnected，这里不再补一条
		}
		if reason == reasonAuthCodeExpired {
			// 停手而不是退避重试：同一枚过期身份码再打 100 次也是 7007，
			// 而每次都要签一个请求、烧一次 start 配额。运营面填新码会触发重拨（secrets.set）。
			s.publish(stateDisconnected, reason, false)
			s.note("error", "官方通道已停手：主播身份码无效或已过期，需在运营面重新填入",
				contract.ObjectOf("reasonCode", reason))
			return
		}
		if connected {
			backoff = floor // 认证成过 ⇒ 本轮失败是链路抖动，不是配置错
		} else {
			backoff = doubled(floor, backoff, ceil)
		}
		s.publish(stateDegraded, reason, true)
		delay := s.jitter(backoff)
		s.note("warn", "官方通道本轮结束，退避后重连", contract.ObjectOf(
			"reasonCode", reason,
			"backoffMs", float64(delay.Milliseconds()),
		))
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// runRound 跑一轮「备齐场次 → 拨号 → 收包」，返回（是否认证成功过, 结束原因）。
func (s *Source) runRound(ctx context.Context) (bool, string) {
	info, reason := s.ensureSession(ctx)
	if info == nil {
		return false, reason
	}
	link := s.nextLink(info)
	if link == "" {
		// 场次里一枚可用地址都没有：client.go 已在入清单前挡过非 wss，这里为空只可能是回执形制变了。
		return false, reasonStartInvalid
	}
	if !s.acquireConn() {
		return false, reasonConnBudget
	}
	// 预算在这里交回：runConn 返回即「旧连接已关且已记账」，下一轮才允许取新连接（T-3.5）。
	defer s.releaseConn()

	dialCtx, cancelDial := context.WithTimeout(ctx, s.dur(s.opts.DialTimeout, defaultDialTimeout))
	conn, err := s.dialer.Dial(dialCtx, link)
	cancelDial()
	if err != nil {
		s.note("warn", "官方通道 wss 握手失败", contract.ObjectOf(
			"detail", errText(err),
			"linkIndex", s.linkIndexValue(),
		))
		// 护栏触发与网络失败要分开念：前者说明本机的出网纪律起作用了（正常不该响），
		// 后者是远端问题。混成一枚 open-dial-failed 会把「我们主动拒」误报成「连不上」。
		if errors.Is(err, ErrNotSecure) || errors.Is(err, ErrBadEndpoint) ||
			errors.Is(err, ErrEgressDenied) {
			return false, reasonInsecureLink
		}
		return false, reasonDialFailed
	}
	return s.runConn(ctx, conn, info)
}

// ensureSession 取当前可复用的场次；不在 reinit_period 窗口内就重新 start。
//
// 为什么不在每轮都 start：官方侧对 start 有频控，且 auth_body 是按场次发的——上游的做法是
// 「一个场次用 reinit_period 个重连周期」，本包照此实现（协议事实段：reinit_period = max(3, len)）。
func (s *Source) ensureSession(ctx context.Context) (*StartInfo, string) {
	s.mu.Lock()
	info, reuse := s.info, s.info != nil && s.info.GameID != "" && s.rounds < s.reinitPeriod
	client, appID, code := s.client, s.appID, s.authCode
	s.mu.Unlock()
	if reuse {
		return info, ""
	}
	if client == nil {
		return nil, reasonCredUnset
	}
	if code == "" {
		return nil, reasonAuthCodeUnset
	}
	if appID <= 0 {
		return nil, reasonAppIDUnset
	}
	callCtx, cancel := context.WithTimeout(ctx, s.dur(s.opts.HTTPTimeout, defaultHTTPTimeout))
	started, err := client.Start(callCtx, code, appID)
	cancel()
	if err != nil {
		return nil, s.noteStartFailure(err)
	}
	period := len(started.WSSLinks)
	if period < minReinitPeriod {
		period = minReinitPeriod
	}
	s.mu.Lock()
	s.info, s.rounds, s.reinitPeriod, s.links = started, 0, period, len(started.WSSLinks)
	if started.RoomID != "" {
		s.roomMask = maskText(started.RoomID)
	}
	s.mu.Unlock()
	// game_id 属于连接凭据（拿着它就能顶这一场），因此与身份码同一档位：只念脱敏表述。
	s.note("info", "官方通道已开新场次", contract.ObjectOf(
		"gameIdMask", maskText(started.GameID),
		"links", len(started.WSSLinks),
		"reinit", period,
		"insecure", started.InsecureLinks,
		"openIdMask", maskText(started.OpenID),
	))
	return started, ""
}

// noteStartFailure 把 start / heartbeat 的失败压成原因码，并把业务码记进状态面
// （ops 只有拿到码值才能自证是「房间没开播」还是「身份码错了」）。
func (s *Source) noteStartFailure(err error) string {
	code, hasCode := apiCode(err)
	reason := reasonStartInvalid
	switch {
	case IsSignatureLayer(err):
		reason = reasonSignatureLayer
	case hasCode && code == authCodeExpiredCode:
		reason = reasonAuthCodeExpired
	case hasCode:
		reason = reasonStartDenied
	}
	s.mu.Lock()
	s.startCode, s.hasStartCod = code, hasCode
	s.mu.Unlock()
	s.note("warn", "官方通道请求被拒", contract.ObjectOf(
		"reasonCode", reason,
		"startCode", code,
		"hasCode", hasCode,
		"detail", errText(err),
	))
	return reason
}

// nextLink 按 `rounds % len(wss_link)` 轮转取候选地址（协议的重连姿势：轮转而非随机，
// 随机会让「第一台永远坏」这种情况收敛不到可用节点）。取完即把轮数加一（它同时是 reinit 的计数）。
func (s *Source) nextLink(info *StartInfo) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if info == nil || len(info.WSSLinks) == 0 {
		return ""
	}
	idx := s.rounds % len(info.WSSLinks)
	s.rounds++
	s.linkIndex = idx
	return info.WSSLinks[idx]
}

// acquireConn 是连接预算闸（T-3.5）：预算 = MaxConnections - ReserveForReconnect。
// 超出即拒绝并计数外显，不排队、不静默丢——「悄悄少连一条」在 ops 上完全看不出来。
func (s *Source) acquireConn() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.openConns >= s.connBudget {
		s.budgetDrops++
		return false
	}
	s.openConns++
	return true
}

func (s *Source) releaseConn() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.openConns > 0 {
		s.openConns--
	}
}

// dropSession 作废在场场次（服务端已关 / 已停推 / 死线已过 ⇒ 下一轮必须重新 start）。
func (s *Source) dropSession() {
	s.mu.Lock()
	s.info, s.rounds, s.reinitPeriod = nil, 0, 0
	s.mu.Unlock()
}

// runConn 在一条已拨通的连接上跑完整生命周期：AUTH 一次 → 收包直到断线。
//
// 写路径（AUTH / WS 心跳 / 项目心跳 / close 帧）**只跑在本函数所在的一个协程**里；
// 读单独一个协程，因为 Conn.ReadMessage 是阻塞的。派发一律走 s.emit / s.publish（自拿锁、锁外发）。
func (s *Source) runConn(ctx context.Context, conn Conn, info *StartInfo) (bool, string) {
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()

	s.mu.Lock()
	s.roundStart = s.clockLocked()
	s.lastHB, s.hasLastHB = s.roundStart, false
	s.linkHBs = 0
	s.mu.Unlock()

	// AUTH：正文是 start 回执的 auth_body 原文（协议明文：不解析、不改写）。
	if err := conn.WriteMessage(OpcodeBinary, authBody(info.AuthBody)); err != nil {
		return false, reasonLinkDrop
	}

	incoming := make(chan frameJob, 16)
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		for {
			opcode, data, err := conn.ReadMessage()
			select {
			case incoming <- frameJob{opcode: opcode, data: data, err: err}:
			case <-sctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()
	defer func() {
		// 读协程只堵在 ReadMessage 里：光 cancel() 解不开它，必须**先关掉这层连接**，
		// 否则本函数永远等不到 readerDone —— 定时器/ ctx 到期的退出路径会卡死，Stop 也收不了尾。
		cancel()
		_ = conn.Close()
		<-readerDone
	}()

	linkHB := time.NewTicker(s.dur(s.opts.LinkHeartbeat, defaultLinkHeartbeat))
	defer linkHB.Stop()
	projHB := time.NewTicker(s.dur(s.opts.ProjectHeartbeat, defaultProjectHeartbeat))
	defer projHB.Stop()
	watch := time.NewTicker(s.watchTick())
	defer watch.Stop()
	idle := time.NewTimer(s.dur(s.opts.IdleTimeout, defaultIdleTimeout))
	defer idle.Stop()
	// 认证窗口**不因收到帧而顺延**：顺延等于让「一直有心跳回执、就是没有 AUTH_REPLY」
	// 这种形制永远停在 degraded——而它正是用户裁决 3 要点名的一种「连上了但没下发」。
	authTimer := time.NewTimer(s.dur(s.opts.AuthReply, defaultAuthReply))
	defer authTimer.Stop()

	connected := false
	fd := s.currentFeed()
	for {
		select {
		case <-ctx.Done():
			_ = conn.WriteMessage(OpcodeClose, closeFrame(CloseGoingAway, "gateway-stop"))
			return connected, reasonSourceStopped

		case job := <-incoming:
			// close 帧先判：wsConn 把它同时作为 ErrConnClosed 上抛，若先看 err 就会把
			// 「对端明确关闭」误归成普通掉线（open-remote-close 这枚码也就永远出不来）。
			if job.opcode == OpcodeClose {
				return connected, reasonRemoteClose
			}
			if job.err != nil {
				return connected, readReason(job.err)
			}
			s.countFrame()
			rearm(idle, s.dur(s.opts.IdleTimeout, defaultIdleTimeout))
			if job.opcode != OpcodeText && job.opcode != OpcodeBinary {
				continue // ping 的 pong 由 wsConn 自动回；continuation 已在 ReadMessage 里重组
			}
			authReply, drop := s.handleFrames(fd, job.data, info)
			if authReply && !connected {
				connected = true
				authTimer.Stop()
				s.publish(stateConnected, reasonLinkUp, false)
			}
			if drop != "" {
				return connected, drop
			}

		case <-linkHB.C:
			// WS 心跳：op=2 + 正文 `{}`。它与项目心跳是**两件事**——
			// 前者保连接不被 idle 关，后者保服务端不认为项目已离场（180s）。
			if err := conn.WriteMessage(OpcodeBinary, heartbeatFrame()); err != nil {
				return connected, reasonLinkDrop
			}
			s.mu.Lock()
			s.linkHBs++
			s.mu.Unlock()

		case <-projHB.C:
			if reason := s.projectHeartbeat(sctx, info); reason != "" {
				return connected, reason
			}

		case <-watch.C:
			// 未发心跳时长越过服务端的关场死线：这一场在平台侧已经不在了，
			// 继续挂着只会收一条静默的死流 ⇒ 主动收场并在下一轮重新 start。
			if s.heartbeatOverdue() {
				s.dropSession()
				return connected, reasonHeartbeatOverdue
			}

		case <-idle.C:
			return connected, reasonReadTimeout

		case <-authTimer.C:
			if !connected {
				return false, reasonAuthRejected
			}
		}
	}
}

// projectHeartbeat 发一次 `/v2/app/heartbeat`（body 只有 game_id）。
// 返回非空即本轮该结束。单次失败**不**判死：还有 watch 那枚 180s 死线兜着，
// 而一次 5xx 就重开项目会把还在收的流白白断掉。
func (s *Source) projectHeartbeat(ctx context.Context, info *StartInfo) string {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return reasonCredUnset
	}
	hctx, cancel := context.WithTimeout(ctx, s.dur(s.opts.HTTPTimeout, defaultHTTPTimeout))
	err := client.Heartbeat(hctx, info.GameID)
	cancel()

	now := s.nowValue()
	s.mu.Lock()
	s.lastHB, s.hasLastHB = now, true // 记的是**发送尝试**：外显的「未发心跳时长」按这个算
	if err != nil {
		s.hbFails++
	} else {
		s.heartbeats++
	}
	s.mu.Unlock()
	if err == nil {
		return ""
	}
	s.note("warn", "官方通道项目心跳失败", contract.ObjectOf(
		"detail", errText(err),
		"fails", s.hbFailsValue(),
	))
	if IsSessionGone(err) {
		// 7000 / 7003 = 场次已关（心跳超时被服务端收走是最常见成因）⇒ 重开项目才有新 auth_body。
		s.dropSession()
		return reasonSessionGone
	}
	if IsSignatureLayer(err) {
		// 签名层问题在心跳上同样成立（同一套头），念出来比「心跳失败 N 次」可归因得多。
		// 复用 noteStartFailure 只为把码值也记进状态面，原因码以本函数返回值为准。
		s.noteStartFailure(err)
		return reasonSignatureLayer
	}
	return ""
}

// handleFrames 解一帧（可含多包）并逐包处置，返回（收到有效 AUTH_REPLY, 终止原因）。
func (s *Source) handleFrames(fd *feed, data []byte, info *StartInfo) (bool, string) {
	packets, derr := DecodeFramesWith(data, s.limits)
	if derr != nil {
		s.countNote(noteBad)
		s.note("warn", "官方通道包帧解码失败，丢弃本帧", contract.ObjectOf(
			"detail", derr.Error(),
			"bytes", len(data),
		))
		if isBombError(derr) {
			// 炸弹闸说明对端在打本机内存：换连接，不能只丢一帧了事。
			return false, reasonPacketError
		}
		return false, ""
	}
	gotAuth := false
	for _, p := range packets {
		switch p.Op {
		case OpAuthReply:
			// op=8 正文是官方信封。code 非 0 即认证被拒——**不能**因为「回执到了」就算连上，
			// 那正是用户裁决 3 要防的形制：连上了、永远没数据。
			code, ok := authReplyCode(p.Body)
			if !ok || code != 0 {
				s.note("warn", "官方通道 AUTH 回执未放行", contract.ObjectOf(
					"authCode", code,
					"hasCode", ok,
				))
				return false, reasonAuthRejected
			}
			gotAuth = true
		case OpHeartbeatReply:
			// 只作活性证据：这一枚在官方通道不含在线人数语义，绝不写进任何指标键（DEC-10 同一口径）。
		case OpUserDisconnect:
			return gotAuth, reasonServerDisconnect
		case OpAuthFailed:
			s.note("warn", "官方通道认证服务异常", contract.ObjectOf("op", p.Op))
			return false, reasonAuthRejected
		case OpMessage:
			s.countPacket()
			m, ok := parseMessage(p.Body)
			if !ok {
				s.countNote(noteBad)
				continue
			}
			if game, ended := m.interactionEndGame(); ended {
				s.countNote(noteControl)
				switch {
				case game == "":
					// 信号成立但比不了对：单独计数，**不**因此重开自己的场次（无归因的动作不做）。
					s.countEndNoGame()
				case info != nil && game == info.GameID:
					s.dropSession()
					return gotAuth, reasonInteractionEnd
				default:
					s.countStaleEnd()
				}
				continue
			}
			event, note := fd.Map(m)
			s.countNote(note)
			if event == nil {
				continue
			}
			// 自校验：过不了 ParseNormalized 的载荷不发。否则 hub 会按 malformed 静默丢掉，
			// 排障时看不见「是本包造的形制不对」这一层。
			res := contract.ParseNormalized(contract.ObjectValue(event))
			if !res.OK() {
				s.countNote(noteBad)
				s.note("warn", "官方通道事件被契约拒绝", contract.ObjectOf(
					"type", event.Get("t").StringOr(""),
					"ignored", res.Ignored,
					"detail", res.Detail,
				))
				continue
			}
			s.emit(event, s.nowValue())
		}
	}
	return gotAuth, ""
}

/* ------------------------------- 簿记小方法 ------------------------------- */

// currentFeed 取本轮的去重窗口（按连接建，重连后重新开始；不会有两轮并行，
// 因为 supervise 串行且 Start 先 Stop 并等 wg）。
func (s *Source) currentFeed() *feed {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fd == nil {
		s.fd = newFeed(s.opts.DedupCapacity)
	}
	return s.fd
}

func (s *Source) nowValue() float64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.clockLocked()
}

func (s *Source) countFrame() {
	s.mu.Lock()
	s.frames++
	s.mu.Unlock()
}

func (s *Source) countPacket() {
	s.mu.Lock()
	s.packets++
	s.mu.Unlock()
}

func (s *Source) countEndNoGame() {
	s.mu.Lock()
	s.endNoGame++
	s.mu.Unlock()
}

func (s *Source) countStaleEnd() {
	s.mu.Lock()
	s.staleEnds++
	s.mu.Unlock()
}

func (s *Source) hbFailsValue() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hbFails
}

func (s *Source) linkIndexValue() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.linkIndex
}

// countNote 把 mapping.go 的分档并进状态面计数（§5 的「未识别 cmd」）。
func (s *Source) countNote(note string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch note {
	case noteOther:
		s.unparsed++
	case noteBad:
		s.malformed++
	case noteDup:
		s.dupes++
	case noteControl:
		s.control++
	}
}

// heartbeatOverdue 判「本轮未发心跳时长」是否已越过服务端的关场死线。
// 没发过就从本轮起点算——「一次都没发出去」正是这枚闸要抓的形制，不能当 0 放过。
func (s *Source) heartbeatOverdue() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	limit := s.dur(s.opts.HeartbeatLimit, defaultHeartbeatLimit)
	base := s.roundStart
	if s.hasLastHB {
		base = s.lastHB
	}
	return s.clockLocked()-base >= float64(limit.Milliseconds())
}

// watchTick 是死线检查的节拍（每 HeartbeatLimit/4 一次，下限 1ms 以免测试档位为 0 时空转）。
func (s *Source) watchTick() time.Duration {
	limit := s.dur(s.opts.HeartbeatLimit, defaultHeartbeatLimit)
	tick := limit / heartbeatWatchTickDiv
	if tick <= 0 {
		tick = time.Millisecond
	}
	return tick
}

/* --------------------------------- 小工具 --------------------------------- */

// dur 把 Options 的零值档回落到默认（0 在时限与计数上都不是合法取值）。
func (s *Source) dur(given, fallback time.Duration) time.Duration {
	if given <= 0 {
		return fallback
	}
	return given
}

// jitter 在退避上加 ±25% 抖动（纪律：一次网络抖动不该把全部重连对齐到同一时刻）。
// Options.Rand 注入定值可复算。
func (s *Source) jitter(d time.Duration) time.Duration {
	if d <= 0 {
		return d
	}
	span := float64(d) * 0.5
	pick := rand.Float64()
	if s.opts.Rand != nil {
		pick = s.opts.Rand()
	}
	return time.Duration(float64(d) - span/2 + pick*span)
}

func doubled(floor, d, ceil time.Duration) time.Duration {
	next := d * 2
	if next > ceil {
		return ceil
	}
	if next < floor {
		return floor
	}
	return next
}

func rearm(t *time.Timer, d time.Duration) {
	if t == nil {
		return
	}
	t.Reset(d)
}

// maskText 是本包外显文本的唯一切换点：身份码 / game_id / open_id / 房间号都只以
// `missing | placeholder | set(len=N)` 形制出现（凭据纪律；与 enhancer 的 MaskSecret 同档）。
func maskText(v string) string {
	return contract.MaskSecret(contract.Str(v))
}

// apiCode 取官方信封里的业务码。非 APIError（网络层错误）没有码 ⇒ false，
// 于是状态面的 `startCode` 位**不出现**，免得 ops 把缺省读成「被 code=0 拒了」。
func apiCode(err error) (float64, bool) {
	var api *APIError
	if !errors.As(err, &api) {
		return 0, false
	}
	return float64(api.Code), true
}

// isBombError 认「解压炸弹」类闸（超量 / 超深 / 超包数 / 未知版本）。
// 未知版本也归进来：它说明对端形制已变，继续收只会解出垃圾包头。
func isBombError(err error) bool {
	return errors.Is(err, ErrTooDeep) || errors.Is(err, ErrDecompressLimit) ||
		errors.Is(err, ErrTooManyPackets) || errors.Is(err, ErrUnknownVersion)
}

// readReason 把读路径的错误分成「协议/尺寸垃圾」与「链路断开」两类（都只报类别，不带远端原文）。
func readReason(err error) string {
	if errors.Is(err, ErrProtocol) || errors.Is(err, ErrMaxMessage) {
		return reasonFrameError
	}
	return reasonLinkDrop
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

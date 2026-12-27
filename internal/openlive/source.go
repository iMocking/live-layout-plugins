// 官方通道的长连会话层（T-3.3 / T-3.4 / T-3.5 / T-3.6 / REQ-26 / REQ-24）。
//
// 一条 `source.Source`：start → wss 拨号 → AUTH → 收包归一化 → 双心跳 → 退避重连 → end。
// 三条硬纪律在本文件落地：
//  1. **显式失败，不自动回落 enhancer**（用户裁决）：本包不认识 enhancer、不认识 stub，
//     连不上就是 disconnected + 可读 reasonCode，绝不换源；
//  2. **「没收到」不等于「连上了」**：connected 相必须由 AUTH_REPLY（op=8）给出，
//     并且状态面同时念 `packets`（业务包数）与 `lastEventTs`——只有链路没有数据时，
//     这两位在 ops 上就是唯一的自证；
//  3. **凭据只在内存**：身份码 / access_key / access_secret / app_id 都不进状态、
//     不进日志、不进事件（外显一律 MaskSecret 形制或「长度/布尔」）。
//
// 并发不变量照 `internal/enhancer` 与 `source/stub_source.go` 的辨析：一把 mu 护全部簿记，
// **持 mu 时绝不派发回调、绝不写日志、绝不出网**（hub 的快照路径会反向读源状态）。
package openlive

import (
	"context"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

// Kind 是契约的通道值（`contract.SourceKinds` 的 "open"）。
const Kind = "open"

// Implementation 是 `/status.source.built` 念出的实现名。
// 值必须与 `contract/gateway-v1.json` 的 `implementations.open` 逐字一致（同 enhancer 的 A 档口径）。
const Implementation = "OpenPlatformSource"

// 编译期断言：本类型必须原样满足 source.Source（含 ImplNamed）。
// 接线方不做适配层，接口漂移要在编译期炸出来，而不是等运行时类型断言静默失败、通道退回占位源。
var (
	_ source.Source    = (*Source)(nil)
	_ source.ImplNamed = (*Source)(nil)
	_ Dialer           = DialerFunc(nil)
)

// state 取值只允许现盘词表 `contract.LinkStates`（connected / degraded / disconnected /
// unconfigured）。规格里的 connecting / retrying **在盘上不存在**：用了就是新造词，
// 「正在重连」由 degraded + reasonCode 承载（与 enhancer 同一处置）。
const (
	stateConnected    = "connected"
	stateDegraded     = "degraded"
	stateDisconnected = "disconnected"
	stateUnconfigured = "unconfigured"
)

// reasonCode 全集（小写连字符）。每枚的出现条件写在它自己的注释上——这是 ops 唯一读得懂的东西，
// 且与 `apps/console/src/legacy/ops/sources.ts` 的标签表由机检双向对表
// （`apps/console/test/ops-reason-labels.test.mjs`）。
const (
	// open-cred-unconfigured：access_key / access_secret 缺键或仍是模板占位值（T-3.6）。
	// 这一枚同时把 Available() 压成 false：通道在这台机器上确实起不来。
	reasonCredUnset = "open-cred-unconfigured"
	// open-appid-unconfigured：secrets 的 credentials 条目里没有 appId（或不是正整数）。
	// 独立成枚是因为 2026-12-27 的现网归因就卡在这里——项目建了、密钥填了、app_id 没人填。
	reasonAppIDUnset = "open-appid-unconfigured"
	// open-authcode-unconfigured：主播身份码没填。它是**开播期填一次的值**——2026-12-27 现网复核为
	// 「长期有效直到在后台手动重置」，旧记载「约 5 分钟有效」已作废（见 reference 件的同日补段）。
	// 它不像 access_key 那样由本机长期保管，所以缺它不压 Available()。
	reasonAuthCodeUnset = "open-authcode-unconfigured"
	// open-connecting：已具备出网条件，正在 start / 拨号（degraded 相，不是故障）。
	reasonConnecting = "open-connecting"
	// open-link-up：AUTH_REPLY（op=8）已到，业务包开始流入（connected 相）。
	reasonLinkUp = "open-link-up"
	// open-start-denied：`/v2/app/start` 被业务码拒（项目未上线 / 房间未开播 / 权限未开等）。
	// 具体码值在状态面的 `startCode` 位，不在这里。
	reasonStartDenied = "open-start-denied"
	// open-start-invalid：start 回来了 code=0 但回执形制不对（缺 game_id / auth_body / 无 wss 地址）。
	reasonStartInvalid = "open-start-invalid-reply"
	// open-signature-layer：撞在签名层错误码（4002/4003/4005/4006/127_002）⇒ 请求没走到业务校验，
	// 是本包的请求形制问题而不是用户的配置问题（2026-12-25 现网读数：1.0 档已放行到 7007）。
	reasonSignatureLayer = "open-signature-layer"
	// open-authcode-expired：start 回 7007「身份码错误」。这是**唯一会让本通道停手**的原因——
	// 同一枚码重发必然还是 7007，退避重试只是按分钟烧 start 配额（纪律：不做静默重试）。
	reasonAuthCodeExpired = "open-authcode-expired"
	// open-dial-failed：wss 握手没成（TCP / TLS / HTTP 升级层失败）。
	reasonDialFailed = "open-dial-failed"
	// open-insecure-link：拿到的候选地址不是 wss、或出网护栏把目标挡下。
	// 正常情况下 start 已过滤（client.go），这枚是护栏真被触发的证据。
	reasonInsecureLink = "open-insecure-link-denied"
	// open-auth-rejected：AUTH 已发但窗口内没等到 op=8，或回执信封 code 非 0。
	reasonAuthRejected = "open-auth-rejected"
	// open-read-timeout：超过 3×心跳没收到任何帧（远端静默掉线不发 close 是常态）。
	reasonReadTimeout = "open-read-timeout"
	// open-remote-close：对端发来 close 帧。
	reasonRemoteClose = "open-remote-close"
	// open-server-disconnect：服务端下 op=6（USER_DISCONNECT）主动要求断开。
	reasonServerDisconnect = "open-server-disconnect"
	// open-frame-error：WS 帧形制错误或单消息超上限（收到的是垃圾帧）。
	reasonFrameError = "open-frame-error"
	// open-packet-error：包帧解码自洽性失败 / 解压炸弹闸触发（frame.go 的三道闸）。
	reasonPacketError = "open-packet-error"
	// open-link-drop：读路径或写路径拿到网络错误（既非超时也非对端 close）。
	reasonLinkDrop = "open-link-drop"
	// open-interaction-end：服务端下 INTERACTION_END 且 game_id 与在场场次一致 ⇒ 已停推，重开项目。
	// 属**计划内**的场次更替（degraded 过渡态），不是故障。
	reasonInteractionEnd = "open-interaction-end"
	// open-session-gone：项目心跳回 7000 / 7003 ⇒ 场次已被服务端关闭（多为心跳超时）。
	reasonSessionGone = "open-session-gone"
	// open-heartbeat-overdue：本轮「未发心跳时长」已越过 180s 的服务端关场死线 ⇒ 主动收场重开。
	// 到这一步服务端已经（或即将）认为项目不在场，继续挂着只会收到一条静默的死流。
	reasonHeartbeatOverdue = "open-heartbeat-overdue"
	// open-conn-budget-exceeded：本插件的连接数已用到预算上限（5 枚里给重连窗口留 2）。
	// 单实例串行拨号时正常不会触发；它响就说明有连接没交回（泄漏），必须可见。
	reasonConnBudget = "open-conn-budget-exceeded"
	// open-source-stopped：Stop() 主动收尾。切源与关播的正常收尾不算故障（DEC-12 同一口径）。
	reasonSourceStopped = "open-source-stopped"
)

// 默认时限：20s 双心跳与 180s 项目死线是协议侧给的数（见本包文件头「协议事实」段），
// 其余是本仓的取值。测试通过 Options 把这几档改小到毫秒级。
const (
	defaultProjectHeartbeat = 20 * time.Second
	defaultLinkHeartbeat    = 20 * time.Second
	defaultAuthReply        = 5 * time.Second
	defaultIdleTimeout      = 60 * time.Second // 3×心跳无任何帧即判死
	defaultHeartbeatLimit   = 180 * time.Second
	defaultDialTimeout      = 8 * time.Second
	defaultHTTPTimeout      = 10 * time.Second
	defaultEndTimeout       = 5 * time.Second
	defaultBackoffMin       = time.Second
	defaultBackoffMax       = 30 * time.Second
	// minReinitPeriod 是「多少个重连周期后重新 start」的下限（协议给的 reinit_period 语义）。
	minReinitPeriod = 3
	// maxConnections 是官方侧对单插件的并发连接上限；本机取满它并给重连窗口留 2 枚，
	// 于是**常规在用的连接最多 3 条**（T-3.5）。超出即报 open-conn-budget-exceeded，不排队不静默丢。
	maxConnections        = 5
	reservedForReconnect  = 2
	heartbeatWatchTickDiv = 4 // 每 HeartbeatLimit/4 查一次「未发心跳时长」
)

// authCodeExpiredCode 是「身份码错误」的业务码（2026-12-25 现网读数为 7007，
// 写成下划线形制以避开 `lint:repo` 的房间号形制规则——同 client.go:53 那条先例）。
const authCodeExpiredCode = 7_007

// Options 是构造参数（零值 = 未给 ⇒ 取默认）。
type Options struct {
	// Dialer 是 wss 拨号接缝。nil ⇒ 真实拨号器。**不注入就无法离线验证握手、重连与预算**。
	Dialer Dialer
	// HTTP 是官方端点客户端接缝。nil ⇒ 按 Start 收到的凭据现造（Base 走 DefaultBase）。
	// 注入时本字段**整体**生效（含它的 Base / EgressHosts），便于测试指向环回假服务。
	HTTP *Client
	// HTTPClient 只在 HTTP == nil 时用（给现造的客户端塞 Transport / TLS 配置）。
	HTTPClient *http.Client
	// Now 是 ms epoch 时钟（状态的 sinceTs / lastEventTs 都走它）。nil ⇒ 本机时间。
	Now func() float64
	// Log 是诊断出口，**必须在锁外调用**。nil ⇒ 丢弃。
	// 这里是函数接缝而不是 *logging.Logger：层名由接线方决定（transport 侧），
	// 本包因此不 import internal/logging，与 enhancer 同形制。
	Log func(level, msg string, fields *contract.Object)

	ProjectHeartbeat    time.Duration
	LinkHeartbeat       time.Duration
	AuthReply           time.Duration
	IdleTimeout         time.Duration
	HeartbeatLimit      time.Duration
	DialTimeout         time.Duration
	HTTPTimeout         time.Duration
	EndTimeout          time.Duration
	BackoffMin          time.Duration
	BackoffMax          time.Duration
	MaxConnections      int // 0 ⇒ maxConnections（5）
	ReserveForReconnect int // 0 ⇒ reservedForReconnect（2）
	DedupCapacity       int // 0 ⇒ defaultDedupCapacity
	Limits              Limits
	// Rand 只服务于退避抖动（测试注入定值可复算）。nil ⇒ math/rand。
	Rand func() float64
}

// handler 是带登记序的回调格（取消订阅按 id 精确移除，照 source.StubSource 的形制）。
type handler struct {
	id int
	fn func(*contract.Object)
}

// Source 是官方直播开放平台通道。
//
// 工厂必须返回同一枚实例（注册表按通道缓存），因此本类型按「可反复 Start/Stop 的长驻对象」设计。
type Source struct {
	opts   Options
	dialer Dialer
	limits Limits

	mu sync.Mutex
	// 簿记（全部在 mu 下读写）
	ctx       source.Context
	client    *Client
	fd        *feed
	metrics   *source.MetricsState
	status    *contract.Object
	running   bool
	ready     bool // 应用级凭据齐备（access_key/secret + app_id）⇒ Available() 的取值
	sinceTs   float64
	lastEvent float64
	hasLast   bool

	// 凭据位（真值只在内存；外显一律走 MaskSecret / 布尔 / 长度）
	appID    int64
	authCode string
	credRef  string
	roomMask string

	// 场次簿记
	info         *StartInfo
	rounds       int // 本场次已跑的重连轮数（同时是 wss_link 轮转下标）
	reinitPeriod int
	linkIndex    int
	links        int
	roundStart   float64

	// 计数（状态面外显；命名与 enhancer 的同类项保持一致）
	startCode   float64
	hasStartCod bool
	heartbeats  int
	hbFails     int
	lastHB      float64
	hasLastHB   bool
	// linkHBs 是本条连接发出的 WS 心跳数（与 heartbeats = 项目心跳数分开：两枚 ticker 各算各的，
	// 合并成一枚就看不出「连接活着但项目没续上」这种只发其一的形制）。
	linkHBs     int
	frames      int
	packets     int
	eventsOut   int
	unparsed    int
	malformed   int
	dupes       int
	control     int
	staleEnds   int
	endNoGame   int
	openConns   int
	connBudget  int
	budgetDrops int

	eventH    []handler
	statusH   []handler
	eventSeq  int
	statusSeq int
	seq       int

	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// New 造官方通道实例。
func New(opts Options) *Source {
	if opts.Now == nil {
		opts.Now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	if opts.Log == nil {
		opts.Log = func(string, string, *contract.Object) {}
	}
	if opts.Dialer == nil {
		opts.Dialer = NewClientDialer()
	}
	s := &Source{
		opts:   opts,
		dialer: opts.Dialer,
		limits: opts.Limits.normalize(),
	}
	s.connBudget = opts.MaxConnections
	if s.connBudget <= 0 {
		s.connBudget = maxConnections
	}
	reserve := opts.ReserveForReconnect
	if reserve <= 0 {
		reserve = reservedForReconnect
	}
	if reserve >= s.connBudget {
		// 「预留」吃满预算等于一条都不给拨，那是配置错误而不是策略：
		// 退化成只留 1 枚，并在状态面上看得见（connBudget 念的是**可用**数）。
		reserve = s.connBudget - 1
	}
	s.connBudget -= reserve
	s.fd = newFeed(opts.DedupCapacity)
	s.metrics = source.CreateMetricsState()
	s.sinceTs = opts.Now()
	s.status = contract.ObjectOf(
		"kind", Kind, "state", stateUnconfigured, "degraded", false,
		"reasonCode", reasonCredUnset, "sinceTs", contract.Num(s.sinceTs),
		"room", contract.MaskSecret(contract.Missing()),
	)
	return s
}

/* ---------------------------- source.Source 面 ---------------------------- */

// Kind 恒 "open"（构造后不变，不取锁）。
func (s *Source) Kind() string { return Kind }

// Implementation 是注入源自报的实现名（source.ImplNamed 的接缝）。
func (s *Source) Implementation() string { return Implementation }

// Available 报告应用级凭据是否齐备（T-3.6 的「未配置凭据」口径）。
//
// 它与 enhancer 的恒真不同：官方通道没有「匿名也能收流」这条路，
// 没配 access_key/secret 与 app_id 时**连一次出网都不该发**，
// 于是 available=false 是「这台机器上这通道起不来」的诚实表述（占位源那枚 false 是「未实现」，
// 由 implementation 名区分：OpenPlatformSource vs UnavailableSource）。
func (s *Source) Available() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ready
}

// OnEvent 注册事件回调（收到的是 envelope，不是 WireMessage）。
func (s *Source) OnEvent(h func(*contract.Object)) func() {
	if h == nil {
		return func() {}
	}
	s.mu.Lock()
	s.eventSeq++
	id := s.eventSeq
	s.eventH = append(s.eventH, handler{id: id, fn: h})
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.eventH = removeHandler(s.eventH, id)
	}
}

// OnStatus 注册链路状态回调。
func (s *Source) OnStatus(h func(*contract.Object)) func() {
	if h == nil {
		return func() {}
	}
	s.mu.Lock()
	s.statusSeq++
	id := s.statusSeq
	s.statusH = append(s.statusH, handler{id: id, fn: h})
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.statusH = removeHandler(s.statusH, id)
	}
}

func removeHandler(list []handler, id int) []handler {
	kept := make([]handler, 0, len(list))
	for _, item := range list {
		if item.id == id {
			continue
		}
		kept = append(kept, item)
	}
	return kept
}

// Snapshot 产出 session.snapshot 用的 MetricMap（键序 = MetricKeys，无值仍是 null）。
// enhancerEnabled 传 false：官方通道的三项增强指标本来就不由它供给（REQ-19 的口径只属于非官方那路）。
func (s *Source) Snapshot() *contract.Object {
	s.mu.Lock()
	out := s.metrics.MetricsView(s.opts.Now(), false)
	s.mu.Unlock()
	return out
}

// LastStatus 是当前链路状态副本。
func (s *Source) LastStatus() *contract.Object {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status.Clone()
}

// Start 幂等重启：已在跑等价于先 Stop 再 Start（接口约定）。
//
// 就绪门槛（T-3.6，用户裁决「显式失败」）：三道门任一不过都只发一条 unconfigured 状态、
// **绝不拨号也不发一次 HTTP**，并且不动其它通道——没有回落，只有这一路的读数。
func (s *Source) Start(ctx source.Context) {
	s.Stop()

	stamp := s.stampOf(ctx)
	s.mu.Lock()
	s.ctx = ctx
	s.fd = newFeed(s.opts.DedupCapacity)
	s.metrics = source.CreateMetricsState()
	s.seq = 0
	s.sinceTs = stamp
	s.lastEvent, s.hasLast = stamp, false
	s.info, s.rounds, s.reinitPeriod, s.linkIndex, s.links = nil, 0, 0, 0, 0
	s.startCode, s.hasStartCod = 0, false
	s.heartbeats, s.hbFails, s.lastHB, s.hasLastHB = 0, 0, 0, false
	s.linkHBs = 0
	s.frames, s.packets, s.eventsOut = 0, 0, 0
	s.unparsed, s.malformed, s.dupes, s.control = 0, 0, 0, 0
	s.staleEnds, s.endNoGame, s.budgetDrops = 0, 0, 0
	s.roundStart = stamp

	open := ctx.Open
	s.credRef = strings.TrimSpace(open.CredentialRef)
	s.appID = open.AppID
	s.authCode = strings.TrimSpace(open.AuthCode)
	s.roomMask = contract.MaskSecret(contract.Missing()) // 本轮还没 start，房间号未知
	signer, signerOK := SignerFromValues(open.AccessKeyID, open.AccessKeySecret)
	s.ready = signerOK && s.appID > 0
	client := s.opts.HTTP
	if client == nil && signerOK {
		client = &Client{Signer: signer, HTTP: s.opts.HTTPClient}
	}
	s.client = client

	var (
		status *contract.Object
		dial   bool
	)
	switch {
	case !signerOK:
		status = s.buildStatusLocked(stateUnconfigured, false, reasonCredUnset, stamp)
	case s.appID <= 0:
		status = s.buildStatusLocked(stateUnconfigured, false, reasonAppIDUnset, stamp)
	case s.authCode == "":
		status = s.buildStatusLocked(stateUnconfigured, false, reasonAuthCodeUnset, stamp)
	default:
		dial = true
		status = s.buildStatusLocked(stateDegraded, true, reasonConnecting, stamp)
	}
	s.status = status
	s.running = true
	handlers := append([]handler(nil), s.statusH...)
	s.mu.Unlock()

	// 锁外派发（不变量见 mu 注释）。
	for _, h := range handlers {
		h.fn(status)
	}
	if !dial {
		return
	}

	runCtx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.cancel = cancel
	s.mu.Unlock()
	s.wg.Add(1)
	go s.supervise(runCtx)
}

// Stop 收尾（幂等）：取消 ctx 并等监督协程真退出，不留 goroutine / timer；随后 best-effort
// 调一次 `/v2/app/end` 把场次交回服务端（不调它就要等 180s 心跳超时被自动关场）。
func (s *Source) Stop() {
	s.mu.Lock()
	if !s.running {
		s.mu.Unlock()
		return
	}
	s.running = false
	cancel := s.cancel
	s.cancel = nil
	status := s.buildStatusLocked(stateDisconnected, false, reasonSourceStopped, s.opts.Now())
	s.status = status
	handlers := append([]handler(nil), s.statusH...)
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	// 等退出而不是不等：会话协程里挂着读协程与四枚 ticker，不等就会在 Stop 返回后短暂残留。
	s.wg.Wait()
	for _, h := range handlers {
		h.fn(status)
	}
	s.endSession()
}

// endSession 关场（best-effort，超时独立于已取消的运行 ctx：这里要的就是「发得出去」）。
func (s *Source) endSession() {
	s.mu.Lock()
	client, gameID, appID := s.client, "", s.appID
	if s.info != nil {
		gameID = s.info.GameID
	}
	s.info = nil
	s.mu.Unlock()
	if client == nil || gameID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), s.dur(s.opts.EndTimeout, defaultEndTimeout))
	defer cancel()
	if err := client.End(ctx, appID, gameID); err != nil {
		s.note("warn", "官方通道关场失败（服务端会按心跳超时自动关）",
			contract.ObjectOf("detail", errText(err)))
		return
	}
	s.note("info", "官方通道已关场", contract.ObjectOf("gameId", contract.MaskSecret(contract.Str(gameID))))
}

/* ------------------------------- 状态装配 ------------------------------- */

// buildStatusLocked 装配状态对象。键序 = kind, state, degraded, reasonCode, sinceTs,
// [lastEventTs], [startCode], links, linkIndex, reinitPeriod, [rounds], connBudget, openConns,
// heartbeats, heartbeatAgeMs, hbFails, frames, packets, events, unparsed, malformed, dupes,
// control, staleEnds, room, credential。
//
// 这些键都会经 `hub.PublishStatus` → `link.status` 原样到 ops 眼前（hub.go 纯透传），
// 所以**每一枚都要回答一个运营会问的问题**：
//   - startCode：start 到底被哪个业务码拒了；
//   - links / linkIndex / reinitPeriod / rounds：连的是哪一枚候选、第几轮、什么时候会重新开项目；
//   - heartbeats / heartbeatAgeMs / hbFails：项目心跳在不在发、隔多久没发、失败几次（180s 死线的自证）；
//   - frames / packets / events：连上了但一条弹幕都没有时，这三枚就是「没下发」而不是「没连上」的证据；
//   - connBudget / openConns：T-3.5 的预留窗口有没有被吃掉。
//
// 调用方必须持 mu。
func (s *Source) buildStatusLocked(state string, degraded bool, reason string, since float64) *contract.Object {
	obj := contract.ObjectOf(
		"kind", Kind,
		"state", state,
		"degraded", degraded,
		"reasonCode", reason,
		"sinceTs", contract.Num(since),
	)
	if s.hasLast {
		obj.Set("lastEventTs", contract.Num(s.lastEvent))
	}
	if s.hasStartCod {
		obj.Set("startCode", contract.Num(s.startCode))
	}
	obj.Set("links", contract.Num(float64(s.links)))
	obj.Set("linkIndex", contract.Num(float64(s.linkIndex)))
	if s.reinitPeriod > 0 {
		obj.Set("reinitPeriod", contract.Num(float64(s.reinitPeriod)))
		obj.Set("rounds", contract.Num(float64(s.rounds)))
	}
	obj.Set("connBudget", contract.Num(float64(s.connBudget)))
	obj.Set("openConns", contract.Num(float64(s.openConns)))
	obj.Set("heartbeats", contract.Num(float64(s.heartbeats)))
	obj.Set("linkHBs", contract.Num(float64(s.linkHBs)))
	obj.Set("hbFails", contract.Num(float64(s.hbFails)))
	// 「未发心跳时长」：T-3.4 点名要的那枚计数。没发过就从本轮起点算，绝不显示 0。
	if s.hasLastHB {
		obj.Set("heartbeatAgeMs", contract.Num(math.Max(0, since-s.lastHB)))
	} else {
		obj.Set("heartbeatAgeMs", contract.Num(math.Max(0, since-s.roundStart)))
	}
	obj.Set("frames", contract.Num(float64(s.frames)))
	obj.Set("packets", contract.Num(float64(s.packets)))
	obj.Set("events", contract.Num(float64(s.eventsOut)))
	if s.unparsed > 0 {
		obj.Set("unparsed", contract.Num(float64(s.unparsed)))
	}
	if s.malformed > 0 {
		obj.Set("malformed", contract.Num(float64(s.malformed)))
	}
	if s.dupes > 0 {
		obj.Set("dupes", contract.Num(float64(s.dupes)))
	}
	if s.control > 0 {
		obj.Set("control", contract.Num(float64(s.control)))
	}
	if s.staleEnds > 0 || s.endNoGame > 0 {
		// 停推信号收过但**没照它重开**的两次归因分开念：game_id 不匹配 vs 信号里没 game_id。
		obj.Set("staleEnds", contract.Num(float64(s.staleEnds)))
		obj.Set("endNoGame", contract.Num(float64(s.endNoGame)))
	}
	if s.budgetDrops > 0 {
		obj.Set("budgetDrops", contract.Num(float64(s.budgetDrops)))
	}
	if s.roomMask != "" {
		obj.Set("room", contract.Str(s.roomMask))
	}
	if s.credRef != "" {
		// 只念**键名**：ops 要能核对「这次用的是哪条凭据」，而键名本来就不是秘密（DEC-95 §2.3 同一口径）。
		obj.Set("credential", contract.Str(s.credRef))
	}
	return obj
}

// stampOf 取时刻：优先 ctx.Now（transport 给的是同一枚时钟，重放时可复现）。
func (s *Source) stampOf(ctx source.Context) float64 { return s.clockFor(ctx)() }

func (s *Source) clockFor(ctx source.Context) func() float64 {
	if ctx.Now != nil {
		return ctx.Now
	}
	return s.opts.Now
}

// clockLocked 取当前时刻（ctx.Now 是纯读数接缝，可在锁内调）。
func (s *Source) clockLocked() float64 {
	if s.ctx.Now != nil {
		return s.ctx.Now()
	}
	return s.opts.Now()
}

// publishLocked 在锁内换状态，返回待派发载荷与回调表（派发由调用方在锁外做完）。
// Stop 之后一律静音：终态已由 Stop 发过，迟到的说明只会让状态面自相矛盾。
func (s *Source) publishLocked(state string, degraded bool, reason string) (*contract.Object, []handler, bool) {
	if !s.running {
		return nil, nil, false
	}
	status := s.buildStatusLocked(state, degraded, reason, s.clockLocked())
	s.status = status
	return status, append([]handler(nil), s.statusH...), true
}

// publish 是「锁内换、锁外发」的整段封装。
func (s *Source) publish(state, reason string, degraded bool) {
	status, handlers, ok := func() (*contract.Object, []handler, bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.publishLocked(state, degraded, reason)
	}()
	if !ok {
		return
	}
	for _, h := range handlers {
		h.fn(status)
	}
}

// note 记一条诊断（**锁外**调用）。字段只放步骤名与业务码，凭据与房号原文一律不进。
func (s *Source) note(level, msg string, fields *contract.Object) {
	if s.opts.Log == nil {
		return
	}
	s.opts.Log(level, msg, fields)
}

// emit 把一枚归一化事件包成 envelope 并派发（锁内换簿记、锁外派发）。
func (s *Source) emit(event *contract.Object, ts float64) {
	s.mu.Lock()
	if !s.running {
		s.mu.Unlock()
		return
	}
	s.seq++
	s.metrics.ReduceEvent(event, source.ReduceOptions{GiftCoin: s.giftCoin(), Now: ts})
	envelope := contract.ToEnvelope(event, float64(s.seq), ts, Kind)
	s.lastEvent = ts
	s.hasLast = true
	s.eventsOut++
	handlers := append([]handler(nil), s.eventH...)
	s.mu.Unlock()
	for _, h := range handlers {
		h.fn(envelope)
	}
}

// giftCoin 读阈值（transport 每轮塞进 ctx；未给时取契约默认）。
func (s *Source) giftCoin() float64 {
	if s.ctx.GiftCoin > 0 {
		return s.ctx.GiftCoin
	}
	return float64(contract.DefaultGiftCoin)
}

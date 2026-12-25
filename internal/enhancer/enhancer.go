// Package enhancer 是 B站「非官方增强链路」的通道本体（T-3.7 / DEC-96，REQ-19 / REQ-21）。
//
// 本文件是会话层：把 api.go（取端点与 token）、wsclient.go（自写 WS 客户端子集）、
// packet.go（包帧编解码）、mapping.go（cmd → 归一化事件）装成一枚 `source.Source`，
// 交给 `internal/source` 的注册表按 `RegistryOptions.EnhancerFactory` 注入。
//
// 可摘除性 = A 档（DEC-96 Q1 已裁）：本包**只**被 `internal/transport` 里带
// `//go:build !lh_no_enhancer` 的文件引用，`internal/source` 永远不许 import 本包。
//
// 禁边（DEC-96 §3）：只 import 标准库 + andybalholm/brotli + internal/contract / internal/source。
// 不碰 internal/transport、internal/hub、internal/persist、internal/runtimecfg、internal/paths
// （本包不知道自己的落盘位置，也不写任何产物）。
//
// 承重的三条协议纪律（都出自 §2 的一手抓包，落码位置各一处）：
//  1. **先取到 token 再拨号**（runRound）：服务端在 open 后 5s 内没收到 AUTH 就关连接
//     （实测 5083ms 且期间零包），所以在 WS 回调里回头发 HTTP 等于必然失败。
//  2. **一条连接只允许一次 AUTH**（authGuard）：换房号 / 重连一律新建连接并重取 token，
//     差分测试证伪了「一连接订多房」，同房二次 AUTH 的处置是直接关闭。
//  3. **UA 单源**（bizClient.ua == 握手头 UA）：两处不一致时服务端直接断，故只允许一枚常量。
//
// 真值流向（§5 / REQ-21 / 纪律 11）：房间号与 SESSDATA 只从 source.Context 进来，只在内存里
// 流向「HTTP cookie + WS 握手头 + AUTH 载荷」三处消费者；绝不进状态对象、事件、快照与日志。
package enhancer

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math/rand"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

// Kind 是本通道的 source 种类（`contract.SourceKinds` 的第三枚）。
const Kind = "enhancer"

// 编译期断言：本类型必须原样满足 source.Source（含 ImplNamed）。
// 接线方（transport 的 EnhancerFactory）不做适配层，接口漂移要在编译期炸出来，
// 而不是等运行时类型断言静默失败、通道退回占位占位源。
var (
	_ source.Source    = (*Enhancer)(nil)
	_ source.ImplNamed = (*Enhancer)(nil)
	_ Dialer           = DialerFunc(nil)
)

// Implementation 是 `/status.source.built` 念出的实现名。
// 值必须与 `contract/gateway-v1.json` 的 `implementations.enhancer` 逐字一致（A 档口径）。
const Implementation = "UnofficialEnhancer"

// protover 是本批裁定的压缩档位（§2.1：全集只有 0～3，本批走 3 = brotli，用户已裁）。
const protover = VerBrotli

// heartbeatBody 是上行心跳体——协议里最反直觉的一处。
//
// 现网 web 端把 `{}` 过了一遍 `String(obj)`，于是心跳正文是字面量 `[object Object]` 的
// 15 个字节。服务端只看 op=2、不看正文，但抓包对账时这一枚必须逐字节相同，
// 否则本通道的流量与浏览器那一路不同形（排障时最先被怀疑的就是它）。
const heartbeatBody = "[object Object]"

// state 取值只允许现盘词表：`contract.LinkStates` = connected / degraded / disconnected /
// unconfigured（`packages/shared/src/common.ts` 的 LinkState 同一套，控制台的 STATE_LABELS
// 也只有这四档）。规格候选表里的 connecting / retrying **在盘上不存在**，用了就是新造词，
// 于是「正在重连」这件事由 degraded + reasonCode 承载。
const (
	stateConnected    = "connected"
	stateDegraded     = "degraded"
	stateDisconnected = "disconnected"
	stateUnconfigured = "unconfigured"
)

// reasonCode 全集（小写连字符，对齐现盘的 `stub-link-up` / `source-disabled` 用词风格）。
// 每枚的出现条件写在它自己的注释上——这是 ops 唯一读得懂的东西。
const (
	// enhancer-disabled：REQ-19 双闸未同时为真（enabled 与 ackRisk 缺一即零拨号）。
	reasonDisabled = "enhancer-disabled"
	// room-unconfigured：ctx.RoomID 为空 = 本机还没把房间号记进 secrets（§11 的 C1 未满足）。
	// 这枚不加 enhancer- 前缀：它是现盘已有的口径（凭据未配 ≠ 本通道的问题）。
	reasonRoomUnset = "room-unconfigured"
	// enhancer-room-invalid：ctx.RoomID 不是十进制整数，端点解析与 AUTH 的 roomid 都做不了。
	reasonRoomInvalid = "enhancer-room-invalid"
	// enhancer-connecting：双闸已开、正在跑降级链与拨号（degraded 相，不是故障）。
	reasonConnecting = "enhancer-connecting"
	// enhancer-link-up：AUTH_REPLY（op=8）已到，业务包开始流入（connected 相）。
	reasonLinkUp = "enhancer-link-up"
	// enhancer-buvid-unavailable：`x/frontend/finger/spi` 没给 b_3。
	// §2.6 明令「失败要报独立原因码，不得静默退回无 buvid 的请求」⇒ 报完继续跑：
	// buvid 在 AUTH 里是可选字段（§2.2 实测不传也收得到全量包），不该因它断整条链路。
	reasonBuvidUnavailable = "enhancer-buvid-unavailable"
	// enhancer-token-denied：三级降级链跑完仍未拿到 token（含各档的业务码失败）。
	reasonTokenDenied = "enhancer-token-denied"
	// enhancer-dial-failed：所有候选端点都没握上手（TCP / TLS / HTTP 升级层失败）。
	reasonDialFailed = "enhancer-dial-failed"
	// enhancer-auth-rejected：AUTH 已发但窗口内没等到 op=8（多半是 token 或 UA 出了问题）。
	reasonAuthRejected = "enhancer-auth-rejected"
	// enhancer-read-timeout：超过 3×心跳没收到任何帧（远端静默掉线不发 close 是常态）。
	reasonReadTimeout = "enhancer-read-timeout"
	// enhancer-remote-close：对端发来 close 帧（被服务端判定重复 AUTH / token 失效）。
	reasonRemoteClose = "enhancer-remote-close"
	// enhancer-frame-error：WS 协议错误或单消息超上限（帧垃圾，不是网络断）。
	reasonFrameError = "enhancer-frame-error"
	// enhancer-packet-error：包帧解码自洽性失败 / 解压炸弹闸触发（§2.1 的三道闸）。
	reasonPacketError = "enhancer-packet-error"
	// enhancer-link-drop：读路径拿到网络错误（非超时、非对端 close）。
	reasonLinkDrop = "enhancer-link-drop"
	// enhancer-source-stopped：Stop() 主动收尾。正常关播后的收尾不算故障（DEC-12 的同一口径）。
	reasonSourceStopped = "enhancer-source-stopped"
	// enhancer-egress-denied：拨号目标或 HTTP 主机不在出网白名单（纪律 12 的兜底拒绝）。
	reasonEgressDenied = "enhancer-egress-denied"
)

// 默认时限（§2.2 / §2.3 的实测裁决；测试通过 Options 把这几档改小到毫秒级）。
const (
	defaultHeartbeat   = 30 * time.Second
	defaultAuthReply   = 5 * time.Second  // 等 op=8 的上限（与服务端死线同值）
	defaultIdleTimeout = 90 * time.Second // 3×心跳无任何帧即判死
	defaultBackoffMin  = time.Second
	defaultBackoffMax  = 30 * time.Second
	defaultDialTimeout = 8 * time.Second
	defaultHTTPTimeout = 10 * time.Second
	// defaultFansPoll 是 fans 的 HTTP 轮询周期；Options.FansPoll < 0 关闭轮询。
	// 默认开是因为 §2.7 判定 `ROOM_REAL_TIME_MESSAGE_UPDATE` 现网 0 次下发——
	// WS 那一一路指望不上，而快照的 fans 键必须有来源，否则永远画 em dash。
	defaultFansPoll = 60 * time.Second
)

// Options 是构造参数（零值 = 未给 ⇒ 取默认；数值档的 0 都不是合法取值，故用值类型即可）。
type Options struct {
	// Dialer 是 WS 拨号接缝（§6 硬要求：不注入就无法离线验证握手与重连）。nil ⇒ 真实拨号器。
	Dialer Dialer
	// HTTPClient 是出网 HTTP 接缝。nil ⇒ 带 defaultHTTPTimeout 的默认客户端。
	// 测试塞假 RoundTripper 即可覆盖整条降级链而零真实网络。
	HTTPClient *http.Client
	// Now 是 ms epoch 时钟（wbi 的 wts、状态的 sinceTs 都走它）。nil ⇒ 本机时间。
	Now func() float64
	// Log 是诊断出口，**必须在锁外调用**（nil ⇒ 丢弃）。
	//
	// 这里是函数接缝而不是 *logging.Logger：`logging.LogLayers` 的 12 枚层名里没有
	// `source.enhancer`（logging.go:41），而本批不许改 internal/logging ⇒
	// 由接线方决定落到哪一层（transport 侧建议 "gateway"）。字段永不含凭据原文。
	Log func(level, msg string, fields *contract.Object)
	// UserAgent 留空即 DefaultUserAgent——取 token 与 WS 握手共用同一枚（纪律 3），
	// 覆盖它等于让两处 UA 有机会不一致，正常接线不该用。
	UserAgent string

	Heartbeat     time.Duration
	AuthReply     time.Duration // 等 AUTH_REPLY 的上限（0 ⇒ defaultAuthReply）
	IdleTimeout   time.Duration
	BackoffMin    time.Duration
	BackoffMax    time.Duration
	DialTimeout   time.Duration
	FansPoll      time.Duration // 0 ⇒ defaultFansPoll；负值 ⇒ 关闭 fans 轮询
	DedupCapacity int           // 0 ⇒ defaultDedupCapacity
	Limits        Limits        // 包帧解压的三道闸（零值 ⇒ defaultLimits()）
}

// handler 是带登记序的回调格（取消订阅按 id 精确移除，照 source.StubSource 的形制）。
type handler struct {
	id int
	fn func(*contract.Object)
}

// Enhancer 是非官方增强通道。
//
// 方法集逐字对齐 `source.Source`（sources.go:15）+ `source.ImplNamed`，因此 transport
// 直接 `registry.EnhancerFactory = func() source.Source { return enhancer.New(...) }`
// 即可，本包不需要被 source 包认识。
//
// 并发不变量照 `stub_source.go` 头部那段辨析：一把 mu 护全部簿记，
// **持 mu 时绝不派发回调、绝不写日志**——hub 的快照路径会反向读源状态
// （hub.mu → registry → 本包.mu），把派发关进锁里就是自锁。
type Enhancer struct {
	opts   Options
	dialer Dialer
	limits Limits

	mu sync.Mutex
	// 簿记（全部在 mu 下读写）
	ctx        source.Context
	biz        *bizClient // 每轮 Start 重建：凭据随 Context 进来，换代即作废全部缓存
	fd         *feed      // 去重窗口按连接建，重连后重新开始
	metrics    *source.MetricsState
	status     *contract.Object
	roomID     string // 真值只在内存（纪律 11），外显一律走 MaskSecret 形制
	roomMask   string
	running    bool
	permitted  bool
	ackRisk    bool
	giftCoin   float64
	sinceTs    float64
	lastEvent  float64
	hasLast    bool
	route      string
	denials    int
	unparsed   int
	malformed  int
	dupes      int
	fansSource string
	eventH     []handler
	statusH    []handler
	eventSeq   int
	statusSeq  int
	seq        int

	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// New 造一条增强链路通道。
// 工厂必须返回同一枚实例（注册表按通道缓存，见 sources.go 的 EnhancerFactory 注释），
// 因此本类型按「可反复 Start/Stop 的长驻对象」设计。
func New(opts Options) *Enhancer {
	if opts.Now == nil {
		opts.Now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	if opts.Log == nil {
		opts.Log = func(string, string, *contract.Object) {}
	}
	if opts.UserAgent == "" {
		opts.UserAgent = DefaultUserAgent
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: defaultHTTPTimeout}
	}
	if opts.Dialer == nil {
		opts.Dialer = NewClientDialer()
	}
	e := &Enhancer{
		opts:     opts,
		dialer:   opts.Dialer,
		limits:   opts.Limits.normalize(),
		fd:       newFeed(opts.DedupCapacity),
		metrics:  source.CreateMetricsState(),
		giftCoin: float64(contract.DefaultGiftCoin),
	}
	e.sinceTs = opts.Now()
	e.status = contract.ObjectOf(
		"kind", Kind, "state", stateUnconfigured, "degraded", false,
		"reasonCode", reasonDisabled, "sinceTs", contract.Num(e.sinceTs),
		"room", contract.Str(contract.MaskSecret(contract.Missing())),
	)
	return e
}

/* ---------------------------- source.Source 面 ---------------------------- */

// Kind 恒 "enhancer"（构造后不变，不取锁）。
func (e *Enhancer) Kind() string { return Kind }

// Implementation 是注入源自报的实现名（source.ImplNamed 的接缝）。
func (e *Enhancer) Implementation() string { return Implementation }

// Available 恒 true：通道已交付。
//
// 「没配凭据」是**状态**（unconfigured + room-unconfigured），不是不可用——
// 与占位源 `UnavailableSource` 的 available=false 区分开，否则控制台会把它显示成「通道未实现」，
// 而 ops 需要的是「这一路实现了、但本机还没填房号」。
func (e *Enhancer) Available() bool { return true }

// OnEvent 注册事件回调（收到的是 envelope，不是 WireMessage）。
func (e *Enhancer) OnEvent(h func(*contract.Object)) func() {
	if h == nil {
		return func() {}
	}
	e.mu.Lock()
	e.eventSeq++
	id := e.eventSeq
	e.eventH = append(e.eventH, handler{id: id, fn: h})
	e.mu.Unlock()
	return func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.eventH = removeHandler(e.eventH, id)
	}
}

// OnStatus 注册链路状态回调。
func (e *Enhancer) OnStatus(h func(*contract.Object)) func() {
	if h == nil {
		return func() {}
	}
	e.mu.Lock()
	e.statusSeq++
	id := e.statusSeq
	e.statusH = append(e.statusH, handler{id: id, fn: h})
	e.mu.Unlock()
	return func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.statusH = removeHandler(e.statusH, id)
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
//
// 与桩源同一投影：只取一次 mu 做浅拷贝、不做任何网络动作 ⇒ 能在任意时刻返回，
// 不会把网络线程卡住（hub 在广播路径上调它）。
// enhancerEnabled 传的是**本通道自己的许可位**：双闸关闭时三项 extended 指标显式回 null
// 而不是残留旧值（REQ-19「默认关」的快照口径）。
func (e *Enhancer) Snapshot() *contract.Object {
	e.mu.Lock()
	out := e.metrics.MetricsView(e.opts.Now(), e.permitted)
	e.mu.Unlock()
	return out
}

// LastStatus 是当前链路状态副本。
func (e *Enhancer) LastStatus() *contract.Object {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.status.Clone()
}

// Start 幂等重启：已在跑等价于先 Stop 再 Start（接口约定）。
//
// 双闸（REQ-19）：`ctx.Enhancer.Enabled && ctx.Enhancer.AckRisk` **两者都为 true** 才允许出网；
// 否则只发布一条 unconfigured 状态、就绪完成、**绝不拨号**（REQ-26：不可用是状态不是错误）。
func (e *Enhancer) Start(ctx source.Context) {
	e.Stop()

	stamp := e.stampOf(ctx)
	e.mu.Lock()
	e.ctx = ctx
	e.roomID = strings.TrimSpace(ctx.RoomID)
	e.fd = newFeed(e.opts.DedupCapacity)
	e.metrics = source.CreateMetricsState()
	e.seq = 0
	e.sinceTs = stamp
	e.lastEvent, e.hasLast = stamp, false
	e.route, e.denials, e.unparsed, e.malformed, e.dupes = "", 0, 0, 0, 0
	e.fansSource = ""
	e.permitted = ctx.Enhancer.Enabled && ctx.Enhancer.AckRisk
	e.ackRisk = ctx.Enhancer.AckRisk
	if e.roomID != "" {
		e.roomMask = contract.MaskSecret(contract.Str(e.roomID))
	} else {
		e.roomMask = contract.MaskSecret(contract.Missing())
	}
	e.biz = &bizClient{
		hc:       e.opts.HTTPClient,
		ua:       e.opts.UserAgent,
		now:      e.clockFor(ctx),
		sessData: strings.TrimSpace(ctx.SessData),
	}

	var (
		status *contract.Object
		dial   bool
	)
	switch {
	case !e.permitted:
		status = e.buildStatusLocked(stateUnconfigured, false, reasonDisabled, stamp)
	case e.roomID == "":
		status = e.buildStatusLocked(stateUnconfigured, false, reasonRoomUnset, stamp)
	case !isDecimal(e.roomID):
		// 房号形制不对：连上去也只会拿到 -404 / 空 token，别浪费一次出网。
		status = e.buildStatusLocked(stateUnconfigured, false, reasonRoomInvalid, stamp)
	default:
		dial = true
		status = e.buildStatusLocked(stateDegraded, true, reasonConnecting, stamp)
	}
	e.status = status
	e.running = true
	handlers := append([]handler(nil), e.statusH...)
	e.mu.Unlock()

	// 锁外派发（不变量见 mu 注释）。
	for _, h := range handlers {
		h.fn(status)
	}
	if !dial {
		return
	}

	runCtx, cancel := context.WithCancel(context.Background())
	e.mu.Lock()
	e.cancel = cancel
	e.mu.Unlock()
	e.wg.Add(1)
	go e.supervise(runCtx)
}

// Stop 收尾（幂等）：取消 ctx 并等监督协程真退出，不留 goroutine / timer。
func (e *Enhancer) Stop() {
	e.mu.Lock()
	if !e.running {
		e.mu.Unlock()
		return
	}
	e.running = false
	cancel := e.cancel
	e.cancel = nil
	status := e.buildStatusLocked(stateDisconnected, false, reasonSourceStopped, e.opts.Now())
	e.status = status
	handlers := append([]handler(nil), e.statusH...)
	e.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	// 等退出而不是不等：会话协程里挂着读协程与两三枚 ticker，
	// 不等就会在 Stop 返回后短暂残留（§测试要求的「无 goroutine 残留」断的就是这个）。
	e.wg.Wait()
	for _, h := range handlers {
		h.fn(status)
	}
}

// SetEnhancer 认领开关热改（DEC-96 §3）：关掉许可即断连接，重新打开则按已记录的
// Context 重启——「界面上关了开关但连接还在」是一处真实的静默失效面，
// 因此这里必须动连接，而不只改快照口径。
//
// 注意它只翻 `Enabled`：`ackRisk` 由 Context 带进来，本方法无权代用户确认风险（REQ-19 双闸）。
func (e *Enhancer) SetEnhancer(enabled bool) {
	e.mu.Lock()
	changed := e.ctx.Enhancer.Enabled != enabled
	e.ctx.Enhancer.Enabled = enabled
	permitted := enabled && e.ctx.Enhancer.AckRisk
	e.permitted = permitted
	wasRunning := e.running
	given := e.ctx
	e.mu.Unlock()
	if !changed {
		return
	}
	if !permitted {
		e.Stop()
		return
	}
	if !wasRunning {
		e.Start(given)
	}
}

// SetGiftCoin 热改达标阈值（对齐 StubSource 的同名接缝）。
//
// 注册表的下推只认 *StubSource（sources.go:195 的类型断言），A 档下它不认识本包，
// 因此这一枚要生效得靠 transport 侧接线显式调用；不接线则恒用契约默认值。
// 阈值只影响快照里的 giftQualifiedCount——达标判定本身在 hub/stage 侧（DEC-96）。
func (e *Enhancer) SetGiftCoin(giftCoin float64) {
	if giftCoin <= 0 {
		giftCoin = float64(contract.DefaultGiftCoin)
	}
	e.mu.Lock()
	e.giftCoin = giftCoin
	e.mu.Unlock()
}

/* ------------------------------ 状态与事件面 ------------------------------ */

// buildStatusLocked 组状态对象。
//
// 键序逐字照 `UnavailableSource.Start` / `StubSource` 的声明序
// （kind, state, degraded, reasonCode, sinceTs[, lastEventTs]），之后才追加 §5 点名的
// 降级链读数（route / -352 计数 / 未识别计数）与房号的脱敏表述——
// hub 的 `link.status` 把整枚 status 原样转发（hub.go:389），所以这些键会到 ops 眼前，
// 而不点名它们，「一分钟前还通、现在一路 -352」在界面上就完全不可见。
// 调用方必须持 mu。
func (e *Enhancer) buildStatusLocked(state string, degraded bool, reason string, since float64) *contract.Object {
	obj := contract.ObjectOf(
		"kind", Kind,
		"state", state,
		"degraded", degraded,
		"reasonCode", reason,
		"sinceTs", contract.Num(since),
	)
	if e.hasLast {
		obj.Set("lastEventTs", contract.Num(e.lastEvent))
	}
	if e.route != "" {
		obj.Set("route", contract.Str(e.route)) // getDanmuInfo / getConf / static（§2.4 的三级链档位）
	}
	if e.denials > 0 {
		obj.Set("deny352", contract.Num(float64(e.denials)))
	}
	if e.unparsed > 0 {
		obj.Set("unparsed", contract.Num(float64(e.unparsed)))
	}
	if e.malformed > 0 {
		obj.Set("malformed", contract.Num(float64(e.malformed)))
	}
	if e.dupes > 0 {
		obj.Set("dupes", contract.Num(float64(e.dupes)))
	}
	if e.fansSource != "" {
		// 点名 fans 是 HTTP 轮询来的、不是 WS 事件（§7 Q2 要求的可辨识度）。
		obj.Set("fansSource", contract.Str(e.fansSource))
	}
	obj.Set("room", contract.Str(e.roomMask)) // 恒 set(len=N) / missing，绝无原文
	return obj
}

// stampOf 取时刻：优先 ctx.Now（transport 给的是同一枚时钟，重放时可复现）。
func (e *Enhancer) stampOf(ctx source.Context) float64 { return e.clockFor(ctx)() }

// clockFor 把 ctx.Now 与 Options.Now 归成一枚函数（ctx 没给就用注入的）。
func (e *Enhancer) clockFor(ctx source.Context) func() float64 {
	if ctx.Now != nil {
		return ctx.Now
	}
	return e.opts.Now
}

// clockLocked 取当前时刻。ctx.Now 是纯读数接缝、不会回读源状态，
// 因此可以在锁内调（同 stub_source.go 里对 `Now` 的那条辨析）。
func (e *Enhancer) clockLocked() float64 {
	if e.ctx.Now != nil {
		return e.ctx.Now()
	}
	return e.opts.Now()
}

// publishLocked 在锁内换状态，返回待派发载荷与回调表（派发由调用方在锁外做完）。
// Stop 之后一律静音：终态已由 Stop 发过，迟到的降级说明只会让状态面自相矛盾。
func (e *Enhancer) publishLocked(state string, degraded bool, reason string) (*contract.Object, []handler, bool) {
	if !e.running {
		return nil, nil, false
	}
	status := e.buildStatusLocked(state, degraded, reason, e.clockLocked())
	e.status = status
	return status, append([]handler(nil), e.statusH...), true
}

// publish 是「锁内换、锁外发」的整段封装。
func (e *Enhancer) publish(state string, degraded bool, reason string) {
	status, handlers, ok := func() (*contract.Object, []handler, bool) {
		e.mu.Lock()
		defer e.mu.Unlock()
		return e.publishLocked(state, degraded, reason)
	}()
	if !ok {
		return
	}
	for _, h := range handlers {
		h.fn(status)
	}
}

// note 记一条诊断（**锁外**调用）。
// 字段只放步骤名与业务码：URL 里的 token、cookie 原文、房号一律不进（纪律 11）。
func (e *Enhancer) note(level, msg string, fields *contract.Object) {
	if e.log() == nil {
		return
	}
	e.log()(level, msg, fields)
}

func (e *Enhancer) log() func(string, string, *contract.Object) { return e.opts.Log }

// emit 把一枚归一化事件包成 envelope（键序 = ToEnvelope 的输出）并派发。
func (e *Enhancer) emit(event *contract.Object, ts float64) {
	e.mu.Lock()
	if !e.running {
		e.mu.Unlock()
		return
	}
	e.seq++
	e.metrics.ReduceEvent(event, source.ReduceOptions{GiftCoin: e.giftCoin, Now: ts})
	envelope := contract.ToEnvelope(event, float64(e.seq), ts, Kind)
	e.lastEvent = ts
	e.hasLast = true
	handlers := append([]handler(nil), e.eventH...)
	e.mu.Unlock()
	for _, h := range handlers {
		h.fn(envelope)
	}
}

/* -------------------------------- 生命周期 -------------------------------- */

// supervise 是唯一的长驻协程：一轮 → 退避 → 新一轮（每轮都新建连接并重取 token，纪律 1）。
// 永不抛（REQ-24）；退出只由 ctx（Stop）决定。
func (e *Enhancer) supervise(ctx context.Context) {
	defer e.wg.Done()
	floor := e.dur(e.opts.BackoffMin, defaultBackoffMin)
	ceil := e.dur(e.opts.BackoffMax, defaultBackoffMax)
	backoff := floor
	for ctx.Err() == nil {
		connected, reason := e.runRound(ctx)
		if ctx.Err() != nil {
			return // Stop 已经发过 disconnected，这里不再补一条
		}
		if connected {
			backoff = floor // 认证成过 ⇒ 上一轮的失败是链路抖动，不是配置错
		} else {
			backoff = doubled(floor, backoff, ceil)
		}
		e.publish(stateDegraded, true, reason)
		delay := jitter(backoff)
		e.note("warn", "增强链路本轮结束，退避后重连", contract.ObjectOf(
			"reasonCode", reason, "backoffMs", contract.Num(float64(delay.Milliseconds()))))
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// runRound 跑一轮「备齐凭据 → 拨号 → 收包」，返回（是否认证成功过, 结束原因）。
func (e *Enhancer) runRound(ctx context.Context) (bool, string) {
	client, roomID := e.bizRoom()
	if client == nil || roomID == "" {
		return false, reasonRoomUnset
	}
	// 纪律 2（§2.2 的 5 秒死线）：**先**把 token / 端点 / UA / buvid 全备齐再拨号。
	// 反过来的话 WS 一开就得回头发 HTTP，实测 open 后 5083ms 被关且期间一个包都收不到。
	longRoom := roomID
	if resolved, err := client.resolveRoom(ctx, roomID); err == nil && resolved != "" {
		longRoom = resolved
	} else if err != nil {
		// 换算失败不致命：短号在很多房间就是长号，继续走降级链（失败会在下一枚原因码外显）。
		e.note("warn", "房号换算失败，按原值继续", contract.ObjectOf(
			"step", "room_init", "detail", errText(err)))
	}
	buvidErr := client.ensureBuvid(ctx)
	if buvidErr != nil {
		// 独立原因码 + 继续（buvid 在 AUTH 里可选），绝不静默退回「不带 buvid 的请求」。
		e.note("warn", "buvid 获取失败，本轮 AUTH 不带 buvid", contract.ObjectOf(
			"step", "spi", "detail", errText(buvidErr)))
		e.publish(stateDegraded, true, reasonBuvidUnavailable)
	}

	plan, planErr := client.resolveChat(ctx, longRoom)
	if plan == nil {
		return false, e.denialReason(planErr)
	}
	e.recordRoute(plan.Route, plan.Denials)
	if planErr != nil || plan.Token == "" {
		// 静态兜底也没有 token：连上去只会 auth-rejected，白费一次出网 ⇒ 直接退避。
		e.note("warn", "降级链未取到 token", contract.ObjectOf(
			"route", plan.Route, "detail", errText(planErr)))
		return false, e.denialReason(planErr)
	}
	// uid / buvid 从 bizClient 现取（nav 在登录态给的 mid 可能比 plan 里的新）。
	plan.UID = client.loginUID()
	plan.Buvid = client.buvid3Value() // spi 拿到的 b_3；失败时为空 ⇒ AUTH 不塞 buvid 键

	for _, cand := range plan.Hosts {
		if ctx.Err() != nil {
			return false, reasonSourceStopped
		}
		dialCtx, cancelDial := context.WithTimeout(ctx, e.dur(e.opts.DialTimeout, defaultDialTimeout))
		opened := time.Now()
		conn, err := e.dialer.Dial(dialCtx, cand.endpoint(), client.wsHeader())
		cancelDial()
		if err != nil {
			// 只报步骤与错误类型（endpoint 里的 host 不是凭据，但仍不进日志）。
			e.note("warn", "候选端点握手失败，换下一枚", contract.ObjectOf(
				"route", plan.Route, "detail", errText(err)))
			if errors.Is(err, ErrHostForbidden) {
				return false, reasonEgressDenied
			}
			continue
		}
		connected, reason := e.runConn(ctx, conn, plan, longRoom, client, buvidErr == nil, opened)
		_ = conn.Close()
		// 一条连接跑完就交回外层：重连必须换连接**并重取 token**（纪律 1 的后半句），
		// 所以在同一轮里继续试下一个候选没有意义（token 已是同一枚）。
		return connected, reason
	}
	return false, reasonDialFailed
}

// runConn 在一条已拨通的连接上跑完整生命周期：AUTH 一次 → 收包直到断线。
//
// 写路径（AUTH / 心跳 / close 帧）**只跑在本函数所在的一个协程**里，
// 于是 authGuard 的「一次 AUTH」不需要靠额外锁去抢；读单独一个协程，
// 因为 Conn.ReadMessage 是阻塞的。派发一律走 e.emit / e.publish（它们自己拿锁、锁外发）。
func (e *Enhancer) runConn(ctx context.Context, conn Conn, plan *chatPlan, longRoom string,
	client *bizClient, hasBuvid bool, opened time.Time) (bool, string) {
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()

	guard := &authGuard{}
	packet, err := e.authPacket(plan, hasBuvid, longRoom)
	if err != nil {
		return false, reasonRoomInvalid
	}
	if err := guard.send(conn, packet); err != nil {
		if errors.Is(err, ErrAuthTwice) {
			return false, reasonAuthRejected
		}
		return false, reasonLinkDrop
	}
	// 死线可观测：这一枚毫秒数超过 5000 就说明「先取 token 再拨号」的顺序被破坏了。
	e.note("info", "AUTH 已发出", contract.ObjectOf(
		"msAfterOpen", contract.Num(float64(time.Since(opened).Milliseconds())),
		"route", plan.Route))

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
		// 读协程只堵在 ReadMessage 里：光 cancel() 解不开它，必须**先关掉这层连接**
		// （Conn.Close 幂等），否则本函数永远等不到 readerDone —— 定时器/ ctx 到期的
		// 退出路径会卡死，Stop 也收不了尾。
		cancel()
		_ = conn.Close()
		<-readerDone
	}()

	heartbeat := time.NewTicker(e.dur(e.opts.Heartbeat, defaultHeartbeat))
	defer heartbeat.Stop()
	idle := time.NewTimer(e.dur(e.opts.IdleTimeout, defaultIdleTimeout))
	defer idle.Stop()
	authTimer := time.NewTimer(e.dur(e.opts.AuthReply, defaultAuthReply))
	defer authTimer.Stop()

	var fansPoll *time.Ticker // 负值 = 关闭轮询（默认 60s 一次，§7 Q2）
	if e.opts.FansPoll >= 0 {
		fansPoll = time.NewTicker(e.dur(e.opts.FansPoll, defaultFansPoll))
		defer fansPoll.Stop()
	}

	var pending sync.WaitGroup
	defer pending.Wait() // 轮询协程随本轮收口

	connected := false
	fd := e.currentFeed()
	for {
		select {
		case <-ctx.Done():
			_ = conn.WriteMessage(OpcodeClose, closeBody(CloseGoingAway, "gateway-stop"))
			return connected, reasonSourceStopped

		case job := <-incoming:
			if job.err != nil {
				return connected, readReason(job.err)
			}
			rearm(idle, e.dur(e.opts.IdleTimeout, defaultIdleTimeout))
			if !connected {
				rearm(authTimer, e.dur(e.opts.AuthReply, defaultAuthReply))
			}
			switch job.opcode {
			case OpcodeClose:
				return connected, reasonRemoteClose
			case OpcodePing, OpcodePong, OpcodeContinuation:
				continue // ping 的 pong 由 wsConn 自动回；continuation 已在 ReadMessage 里重组
			}
			packets, derr := DecodePacketsWith(job.data, e.limits)
			if derr != nil {
				e.note("warn", "包帧解码失败，丢弃本帧", contract.ObjectOf("detail", derr.Error()))
				if isBombError(derr) {
					return connected, reasonPacketError
				}
				continue
			}
			authReply, drop := e.handlePackets(packets, fd)
			if authReply && !connected {
				connected = true
				authTimer.Stop()
				e.publish(stateConnected, false, reasonLinkUp)
			}
			if drop != "" {
				return connected, drop
			}

		case <-heartbeat.C:
			// 纪律 9：op=2 + 字面量正文（见 heartbeatBody 的注释）。
			if err := conn.WriteMessage(OpcodeBinary,
				EncodePacket(OpHeartbeat, []byte(heartbeatBody))); err != nil {
				return connected, reasonLinkDrop
			}

		case <-idle.C:
			// §2.3：3×心跳没任何帧即判死（远端静默掉线不发 close 是常态）。
			return connected, reasonReadTimeout

		case <-authTimer.C:
			if !connected {
				return false, reasonAuthRejected
			}

		case <-tickerChan(fansPoll):
			pending.Add(1)
			go func() {
				defer pending.Done()
				value, ferr := client.fans(sctx, longRoom)
				if ferr != nil {
					// 轮询失败不影响弹幕面（它只是三个扩展指标里的一枚）。
					e.note("warn", "fans 轮询失败", contract.ObjectOf(
						"step", "get_info", "detail", errText(ferr)))
					return
				}
				e.markFansSource()
				e.emit(contract.ObjectOf(
					"t", "metric.extended",
					"key", "fans",
					"value", contract.Num(value),
				), e.nowValue())
			}()
		}
	}
}

// handlePackets 走完一帧里的全部叶子包，返回（收到 AUTH_REPLY, 终止原因）。
func (e *Enhancer) handlePackets(packets []Packet, fd *feed) (bool, string) {
	authReply := false
	for _, p := range packets {
		switch p.Op {
		case OpAuthReply:
			// op=8 的载荷含 {code, message, token}，token 是旧版心跳用的、本批不用它——
			// **绝不**把它的原文写进任何外显面（纪律 11），这里只看它到没到。
			authReply = true
		case OpHeartbeatReply:
			// 纪律 9：这个 uint32 对匿名连接**恒为 1**（§2.3 实测），它是「心跳活着」的
			// 回声而不是在线人数 ⇒ 只确认可解码，绝不写进任何指标键（DEC-10 的不可凭空造数）。
			if _, ok := HeartbeatOnline(p.Body); !ok {
				e.note("debug", "心跳回执正文不可读，忽略", contract.ObjectOf("bytes",
					contract.Num(float64(len(p.Body)))))
			}
		case OpMessage:
			ts := e.nowValue()
			event, note := fd.Map(p.Body)
			e.countNote(note)
			if event == nil {
				continue
			}
			// 自校验：过不了 ParseNormalized 的载荷不发。
			// 否则 hub 会按 malformed 静默丢掉，排障时看不见「是本包造的形制不对」这一层。
			if res := contract.ParseNormalized(contract.ObjectValue(event)); !res.OK() {
				e.countNote(noteMalformed)
				e.note("warn", "事件被契约拒绝", contract.ObjectOf(
					"type", event.Get("t"), "ignored", res.Ignored, "detail", res.Detail))
				continue
			}
			e.emit(event, ts)
		}
	}
	return authReply, ""
}

// authPacket 造 AUTH 载荷（§2.2 实测的 7 键；buvid 为空时**不塞**这个键）。
//
// roomid 用 room_init 换来的**长号**，与取 token 用的是同一枚：短号塞进去，服务端按
// 「token 对应的房间 ≠ roomid」处置（实测是 auth 后零包，不是报错），排障时最难归因。
// 换算失败时（长号 == 短号）退回用户填的值——很多房间两者本来就相同。
func (e *Enhancer) authPacket(plan *chatPlan, hasBuvid bool, longRoom string) ([]byte, error) {
	given := longRoom
	if given == "" {
		given = e.roomIDValue()
	}
	roomID, err := strconv.ParseInt(given, 10, 64)
	if err != nil {
		return nil, ErrRoomIDShape
	}
	body := contract.ObjectOf(
		"uid", contract.Num(float64(plan.UID)),
		"roomid", contract.Num(float64(roomID)),
		"protover", protover,
		"platform", "web",
		"type", 2,
	)
	if hasBuvid && plan.Buvid != "" {
		body.Set("buvid", contract.Str(plan.Buvid))
	}
	body.Set("key", contract.Str(plan.Token))
	return EncodePacket(OpAuth, []byte(contract.Encode(body))), nil
}

/* ------------------------------- 簿记小方法 ------------------------------- */

// bizRoom 一次取齐出网需要的两样内存态（凭据不进状态对象，只在会话内用）。
func (e *Enhancer) bizRoom() (*bizClient, string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.biz, e.roomID
}

func (e *Enhancer) roomIDValue() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.roomID
}

// currentFeed 取本轮的去重窗口（按连接建，所以重连后重新开始；一不会有两轮并行，
// 因为 supervise 串行且 Start 先 Stop 并等 wg）。
func (e *Enhancer) currentFeed() *feed {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.fd == nil {
		e.fd = newFeed(e.opts.DedupCapacity)
	}
	return e.fd
}

func (e *Enhancer) nowValue() float64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.clockLocked()
}

func (e *Enhancer) recordRoute(route string, denials int) {
	e.mu.Lock()
	e.route = route
	e.denials += denials
	e.mu.Unlock()
}

func (e *Enhancer) markFansSource() {
	e.mu.Lock()
	e.fansSource = "poll(get_info)"
	e.mu.Unlock()
}

// countNote 把 mapping.go 的分档并进状态面计数（§5 的「未识别 cmd」）。
func (e *Enhancer) countNote(note string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	switch note {
	case noteUnparsed:
		e.unparsed++
	case noteMalformed:
		e.malformed++
	case noteDuplicate:
		e.dupes++
	}
}

// denialReason 把「拿不到 token / 端点」的错误压成原因码（错误文本里只有步骤名与业务码）。
func (e *Enhancer) denialReason(err error) string {
	if err == nil {
		return reasonTokenDenied
	}
	if errors.Is(err, ErrHTTPHostForbidden) || errors.Is(err, ErrHostForbidden) {
		return reasonEgressDenied
	}
	return reasonTokenDenied
}

// dur 把 Options 的零值档回落到默认（0 在时限上都不是合法取值）。
func (e *Enhancer) dur(given, fallback time.Duration) time.Duration {
	if given <= 0 {
		return fallback
	}
	return given
}

// isBombError 认「解压炸弹」闸（§2.1 的三道闸：超量 / 超深 / 超包数）。
// 这类帧不能只丢一帧了事：它说明对端在打本机内存，必须换连接。
func isBombError(err error) bool {
	return errors.Is(err, ErrTooDeep) || errors.Is(err, ErrDecompressLimit) ||
		errors.Is(err, ErrTooManyPackets)
}

// readReason 把读路径的错误分成「网络断 / 帧垃圾」两类（都只报类别，不带远端原文）。
func readReason(err error) string {
	switch {
	case errors.Is(err, io.EOF):
		return reasonLinkDrop
	case errors.Is(err, net.ErrClosed), errors.Is(err, ErrConnClosed):
		return reasonLinkDrop
	case errors.Is(err, ErrProtocol):
		return reasonFrameError
	case errors.Is(err, ErrMaxMessage):
		return reasonFrameError
	default:
		return reasonLinkDrop
	}
}

func isDecimal(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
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

// jitter 在退避上加 ±25% 抖动（纪律 10：一次网络抖动不该把全部重连对齐到同一时刻）。
func jitter(d time.Duration) time.Duration {
	if d <= 0 {
		return d
	}
	span := float64(d) * 0.5
	return time.Duration(float64(d) - span/2 + rand.Float64()*span)
}

func rearm(t *time.Timer, d time.Duration) {
	if t == nil {
		return
	}
	t.Reset(d)
}

// tickerChan 让 nil ticker 的通道永不触发（select 里 nil 通道即永久阻塞，正是所需语义）。
func tickerChan(t *time.Ticker) <-chan time.Time {
	if t == nil {
		return nil
	}
	return t.C
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// closeBody 造 close 帧载荷（2 字节状态码 + 原因串；原因串里永不含凭据）。
func closeBody(code int, reason string) []byte {
	body := make([]byte, 2+len(reason))
	binary.BigEndian.PutUint16(body[:2], uint16(code))
	copy(body[2:], reason)
	return body
}

// frameJob 是读协程交给会话循环的一帧。
type frameJob struct {
	opcode int
	data   []byte
	err    error
}

var ErrAuthTwice = errors.New("enhancer: 同一条连接上的第二次 AUTH 被拒绝")

// authGuard 落实纪律 1「一条连接只允许一次 AUTH」（§2.2 的差分测试：同房二次 AUTH 即被关闭）。
//
// 它是本包写 AUTH 的**唯一**入口：绕过它直接 WriteMessage 就是实现缺陷，
// 因为服务端的处置是关连接而不是回一个错误码——漏到线上就变成无限重连循环。
type authGuard struct {
	mu   sync.Mutex
	sent bool
}

func (g *authGuard) send(conn Conn, packet []byte) error {
	g.mu.Lock()
	if g.sent {
		g.mu.Unlock()
		return ErrAuthTwice
	}
	// 先置位再写：写失败也**不**允许在同一条连接上重试 AUTH（那正是服务端要关的那件事）。
	g.sent = true
	g.mu.Unlock()
	return conn.WriteMessage(OpcodeBinary, packet)
}

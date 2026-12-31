// 网关装配层（承接退役前的 apps/gateway/src/server.ts 的 startGateway，T-1.2 / §4.1 / §4.2）
//
// 本包是「唯一碰 net/http 的地方」（规格 §1.2 禁边 3 的正面对：hub 只吃注入的 Sender）。
// 三条从 TS 原样搬过来的不变量：
//  1. **永不抛**：绑定被拒 / 端口占用都以 StartFailure 返回，不 panic、不调用 os.Exit（REQ-27）。
//  2. **只绑环回**：listen 之前过 EvaluateBind；HTTP 与 upgrade 两处各再查一次对端地址（AC-A-23）。
//  3. **出口只有一份事实**：事件由 Hub 同一份环形缓冲广播，overlay / ops 的差异只在渲染层（REQ-25）。
//
// 依赖方向：transport → { hub, contract, runtimecfg, persist, logging, paths, source, webfs }。
// `transport → source` 是 TS 组合根自带的一条（`new SourceRegistry` 就在 server.ts 里），且沿
// cmd → transport → hub → source 单向向下，不构成环（规格 §1.2 的 transport 清单漏列这一条）。
package transport

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/hub"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/persist"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
	"github.com/iMocking/live-layout-plugins/internal/source"
	"github.com/iMocking/live-layout-plugins/internal/webfs"
)

// 启动失败的三枚原因码（对应 TS 的 StartFailureCode 联合）。
const (
	CodeBindRejected = "bind-rejected"
	CodePortInUse    = "port-in-use"
	CodeListenFailed = "listen-failed"
)

// 关停与断连的原因字面（TS 在 server.ts 里写的是裸串，这里收成常量便于逐条对齐）。
const (
	closeGoingAway      = 1001
	reasonShutdown      = "gateway-shutdown"
	reasonBudget        = "connection-budget"
	reasonHeartbeat     = "heartbeat-timeout"
	reasonMaxPayload    = "max-payload"
	reasonProtocolError = "protocol-error"
	unannouncedView     = "unannounced"
	sseMinIntervalMs    = 1000
)

// closeFallbackWait 是给保活连接（SSE）的兜底：TS 侧同一个 200ms，别把调用方挂在这。
const closeFallbackWait = 200 * time.Millisecond

// clientSeq 是跨服务实例唯一的连接号发生器（TS 的模块级 `let nextClientId`）。
var clientSeq int64

// Options 是 Start 的注入面（对应 GatewayServerOptions）。
// 指针字段区分「未给」与「给了零值」，与 TS 的 `options.x ?? default` 同形制。
type Options struct {
	Host          *string
	Port          *int
	StrictPort    *bool
	HeartbeatMs   *float64
	PongTimeoutMs *float64
	MaxPayload    *int
	Paths         *paths.Paths
	Logger        *logging.Logger
	Now           func() float64
	Scheduler     source.Scheduler
	PaceScale     *float64
	Seed          *float64
	Source        *string
	AutoStart     *bool
	Bootstrap     *runtimecfg.Bootstrap
	// EventSink / EventQuery 是落库注入面（默认 nil = disabled，不加载驱动、不建目录）。
	EventSink  EventSink
	EventQuery EventQuery
	// Bundle 是内嵌前端产物面（默认 nil = 不发静态页）。四枚既有入口都不注入，
	// 因此 `/` 的横幅、404 正文与 KnownPaths() 逐字节不变；只有 cmd/lh-app 传真产物树。
	Bundle *webfs.Bundle
}

// StartFailure 是启动失败的可读结果（不是异常）。
type StartFailure struct {
	Code   string
	Reason string
	Host   string
	Port   int
}

// Bound 是对外地址集。注意 WSUrl **已含** `/ws`（TS 的 handle.bound 同形制），
// 而 /status 的 bind.wsUrl 不含路径 —— 两处拼法差异原样保留，见 statusPayload 注释。
type Bound struct {
	Host      string
	Port      int
	WSUrl     string
	StatusUrl string
}

type clientRec struct {
	client *hub.Client
	conn   *Conn
}

// Server 是已监听的网关。
type Server struct {
	now       func() float64
	log       *logging.Logger
	paths     paths.Paths
	bootstrap runtimecfg.Bootstrap
	registry  *source.SourceRegistry
	scheduler source.Scheduler
	hub       *hub.Hub
	sink      EventSink
	query     EventQuery
	bundle    *webfs.Bundle

	mu sync.Mutex
	// configWriteMu 串行化四条本机配置读改写路径（AppendFilterLine / SaveTheme / SaveStorage / SaveConfig）：
	// 锁序是 configWriteMu 在外、mu 在内；持有 mu 时绝不获取 configWriteMu。
	configWriteMu sync.Mutex
	effective     *runtimecfg.Effective
	filterMu      sync.Mutex // 只护 filter 一枚：名单判定在 hub 锁内跑，不得回头抢 s.mu（DEC-96 E0）
	filter        runtimecfg.FilterLoad
	configDoc     *contract.Object
	// configRev 是参数配置的写次计数（DEC-92）：只随 config.save 成功递增，不落盘，
	// 进 config.state 的 rev 位让界面把回执对到自己发起的那一次保存上。
	configRev     int
	themeState    *contract.Object
	clients       map[int]*clientRec
	order         []int
	lastBeatTs    *contract.Value
	terminated    int
	closed        bool
	bound         Bound
	wsBase        string // 不带 /ws（/status 的 bind.wsUrl 口径）
	statusURL     string
	requestedPort int
	servedHost    string
	servedPort    int
	startedAt     float64
	heartbeatMs   float64
	pongTimeout   float64

	maxPayload int
	strictPort bool

	httpSrv  *http.Server
	listener net.Listener
	done     chan struct{}
	ticker   *time.Ticker
	wg       sync.WaitGroup
	detachFn func()
}

/* =============================== 启动 =============================== */

// Start 起网关。永不抛：失败以 *StartFailure 返回（REQ-27 的不变量）。
func Start(o Options) (*Server, *StartFailure) {
	now := o.Now
	if now == nil {
		now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	p := o.Paths
	if p == nil {
		computed := paths.GatewayPaths(paths.Overrides{})
		p = &computed
	}
	boot := o.Bootstrap
	if boot == nil {
		loaded := runtimecfg.LoadBootstrap(*p)
		boot = &loaded
	}
	logger := o.Logger
	if logger == nil {
		logger = logging.New(logging.Options{Now: now})
	}

	configured := BindFromGatewayURL(gatewayURLOf(boot.Config))
	host := derefStr(o.Host, configured.Host)
	port := derefInt(o.Port, configured.Port)

	decision := EvaluateBind(BindTarget{Host: host, Port: port})
	if !decision.OK {
		logger.Error("bind", "绑定被拒绝，网关未启动",
			logging.Fields("host", host, "port", port, "detail", decision.Reason))
		return nil, &StartFailure{
			Code: CodeBindRejected, Reason: decision.Reason, Host: host, Port: port,
		}
	}

	scheduler := o.Scheduler
	if scheduler == nil {
		scheduler = source.NewRealScheduler()
	}
	effective := runtimecfg.EffectiveFromConfig(boot.Config)
	if o.Seed != nil {
		effective.Seed = *o.Seed
	}
	if o.Source != nil {
		effective.Active = *o.Source
	}

	s := &Server{
		now:         now,
		log:         logger,
		paths:       *p,
		bootstrap:   *boot,
		scheduler:   scheduler,
		effective:   effective,
		clients:     map[int]*clientRec{},
		lastBeatTs:  contract.Null(),
		startedAt:   now(),
		heartbeatMs: derefFloat(o.HeartbeatMs, float64(DefaultHeartbeatMs)),
		pongTimeout: derefFloat(o.PongTimeoutMs, float64(DefaultPongTimeoutMs)),
		maxPayload:  derefInt(o.MaxPayload, DefaultMaxPayload),
		strictPort:  derefBool(o.StrictPort, true),
		servedHost:  decision.Host,
		servedPort:  decision.Port,
		sink:        o.EventSink,
		query:       o.EventQuery,
		bundle:      o.Bundle,
		done:        make(chan struct{}),
	}
	if s.query == nil && s.sink != nil {
		if q, ok := s.sink.(EventQuery); ok {
			s.query = q
		}
	}

	gift := effective.GiftCoin
	s.registry = source.NewSourceRegistry(&source.RegistryOptions{
		GiftCoin:  &gift,
		Scheduler: scheduler,
		PaceScale: o.PaceScale,
		Note: func(role string, fields *contract.Object) {
			logger.Debug("source.stub", "时间线步骤 "+role, fields)
		},
		// enhancer 通道本体（DEC-96 Q1 = A 档）：只有带 !lh_no_enhancer 的那个文件认识 internal/enhancer，
		// 摘除构建里这里是 nil ⇒ 注册表继续给占位源，`/status` 的 source.built 念 unavailability。
		EnhancerFactory: enhancerFactory(logger, now),
		// open 通道本体（REQ-26）：无条件接线（合规主路，没有反向构建门），
		// 凭据齐不齐由源自己在 Start 里判 ⇒ 未配置时状态是 unconfigured + 可读理由码，
		// 而不是退回占位源（那会把「没配凭据」显示成「本仓没实现」）。
		OpenFactory: openliveFactory(logger, now),
	})
	s.setFilter(runtimecfg.LoadFilterList(filterRulesOf(boot.Config), runtimecfg.FilterLoadOptions{
		Now: now,
	}))
	s.configDoc = cloneObject(boot.Config)
	s.themeState = initialThemeState(boot.Config)

	s.hub = hub.New(hub.Options{
		Now: now,
		Log: logger,
		GetEffective: func() *contract.Object {
			s.mu.Lock()
			defer s.mu.Unlock()
			return runtimecfg.EffectiveView(s.effective)
		},
		GetConfigOrigins: func() []string {
			s.mu.Lock()
			defer s.mu.Unlock()
			return ConfigWriteOrigins(s.servedPort, s.servedHost)
		},
		GetSourceStatus:  func() *contract.Object { return s.currentSource().LastStatus() },
		GetSourceMetrics: func() *contract.Object { return s.currentSource().Snapshot() },
		API:              inboundAPI{s: s},
		// 名单强制点（REQ-17 / DEC-96 E0）：nil 谓词 = 完全不裁，与「无名单」同形制。
		OverlayTextBlocked: s.overlayTextBlocked,
	})

	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleHTTP)
	s.httpSrv = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}

	hostLiteral := bracketHost(decision.Host)
	// 三处出口按 TS 的两种口径分开存：`bind.wsUrl` 不带路径（状态端点口径），
	// `handle.bound.wsUrl` 带路径（横幅与索引页口径）—— runner 的 parseGatewayBanner 逐字抄后者。
	s.wsBase = "ws://" + hostLiteral + ":" + strconv.Itoa(decision.Port)
	s.statusURL = "http://" + hostLiteral + ":" + strconv.Itoa(decision.Port) + StatusPath
	s.requestedPort = decision.Port
	s.bound = Bound{
		Host:      decision.Host,
		Port:      decision.Port,
		WSUrl:     s.wsBase + WSPath,
		StatusUrl: s.statusURL,
	}

	ln, err := net.Listen("tcp", net.JoinHostPort(decision.Host, strconv.Itoa(decision.Port)))
	if err != nil {
		reason := listenErrorReason(err, decision.Port)
		code := CodeListenFailed
		if isAddrInUse(err) {
			code = CodePortInUse
		}
		logger.Error("bind", "网关未监听，启动结束",
			logging.Fields("host", decision.Host, "port", decision.Port, "detail", reason))
		return nil, &StartFailure{
			Code: code, Reason: reason, Host: decision.Host, Port: decision.Port,
		}
	}
	s.listener = ln

	// 来源白名单按**实际**端口算（`--loose-port` 下请求值可能不是落点）
	realPort := actualPort(ln, decision.Port)
	s.mu.Lock()
	s.servedPort = realPort
	s.bound.Port = realPort
	wsURL := s.bound.WSUrl
	s.mu.Unlock()
	if realPort != decision.Port && s.strictPort {
		// 显式端口不该顺延：真发生就说明有第二个网关（TS 留的防御枝，同形制保留）
		logger.Warn("bind", "实际端口与请求端口不一致",
			logging.Fields("requested", decision.Port, "actual", realPort))
	}

	if derefBool(o.AutoStart, true) {
		// 首次挂载也必须按在盘配置选通道：`source.active` 只在 restartSource 里读一次的话，
		// 配置写着 enhancer、进程起来却是 stub——用户端的表现正是「三项配置全绿、界面显示链接成功，
		// 观众可见层一条弹幕都收不到」，而状态面的 kind=stub 是这件事唯一的自证（DEC-96 §10.5 E4）。
		// 这里刻意不走 restartSource：首挂载没有旧源可收尾，也不该多建一条持久化会话行。
		want := s.effective.Active
		src, _ := s.registry.Use(want)
		s.attachSource(src)
	}

	if s.heartbeatMs > 0 {
		s.ticker = time.NewTicker(time.Duration(s.heartbeatMs) * time.Millisecond)
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			for {
				select {
				case <-s.done:
					return
				case <-s.ticker.C:
					s.Beat()
				}
			}
		}()
	}

	logger.Info("gateway", "网关已监听", logging.Fields(
		"host", s.bound.Host, "port", realPort, "ws", wsURL, "status", s.bound.StatusUrl,
		"bootstrap", string(s.bootstrap.State), "heartbeatMs", s.heartbeatMs,
	))
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		if serveErr := s.httpSrv.Serve(s.listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			s.log.Warn("transport.http", "HTTP 服务提前结束", logging.Fields("detail", serveErr.Error()))
		}
	}()
	return s, nil
}

// actualPort 读监听落点端口（对应 server.address().port）。
func actualPort(ln net.Listener, fallback int) int {
	if tcp, ok := ln.Addr().(*net.TCPAddr); ok && tcp.Port > 0 {
		return tcp.Port
	}
	return fallback
}

func bracketHost(host string) string {
	if strings.Contains(host, ":") {
		return "[" + host + "]"
	}
	return host
}

// listenErrorReason 是两句中文拒因 + 兜底（逐字对齐 TS 的模板串）。
func listenErrorReason(err error, port int) string {
	portText := strconv.Itoa(port)
	if isAddrInUse(err) {
		return "端口 " + portText + " 已被占用。若已有网关在跑，用 http://" +
			contract.LoopbackHost + ":" + portText + StatusPath +
			" 看它的状态，或改 config/config.local.yaml 的 transport.gateway（DEC-21：不要「再取一条」）。"
	}
	if isAccessDenied(err) {
		return "端口 " + portText + " 需要更高权限（<1024 是系统端口）。"
	}
	return "监听失败：" + errnoText(err) + " " + err.Error()
}

// errnoOf 从 net.OpError 链里取出底层 errno（Windows 上同样带 EADDRINUSE / EACCES）。
func errnoOf(err error) (syscall.Errno, bool) {
	var no syscall.Errno
	found := false
	walkErr(err, func(e error) {
		if candidate, ok := e.(syscall.Errno); ok {
			no, found = candidate, true
		}
	})
	return no, found
}

// walkErr 沿 Unwrap 链（含 net.OpError 的双层）逐层回调。
func walkErr(err error, visit func(error)) {
	for err != nil {
		visit(err)
		switch typed := err.(type) {
		case *net.OpError:
			err = typed.Err
		case interface{ Unwrap() error }:
			err = typed.Unwrap()
		default:
			err = nil
		}
	}
}

// Windows 的 bind() 回的是 WSA 原始码（0x2740 / 0x272D），而 Go 的 syscall.EADDRINUSE /
// EACCES 在 Windows 端口是 WSAError 形制（0x2000_0002 / 0x2000_0000+13），两者互不相等：
// 只认 Go 常量会让端口占用在 Windows 上落到「监听失败」兜底支，拒因与失败码都退化成通用文案。
// 非 Windows 平台上那两枚 WSA 常量不会被命中，等价于只比 syscall 常量。
var (
	errnoWSAAddrInUse = syscall.Errno(0x2740) // WSAEADDRINUSE
	errnoWSAAccess    = syscall.Errno(0x272D) // WSAEACCES
)

func matchErrno(err error, candidates ...syscall.Errno) bool {
	no, ok := errnoOf(err)
	if !ok {
		return false
	}
	for _, want := range candidates {
		if no == want {
			return true
		}
	}
	return false
}

func isAddrInUse(err error) bool {
	if matchErrno(err, syscall.EADDRINUSE, errnoWSAAddrInUse) {
		return true
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "eaddrinuse") || strings.Contains(text, "already in use") ||
		strings.Contains(text, "only one usage of each socket address")
}

func isAccessDenied(err error) bool {
	if matchErrno(err, syscall.EACCES, errnoWSAAccess) {
		return true
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "eacces") || strings.Contains(text, "permission denied") ||
		strings.Contains(text, "access permissions")
}

func errnoText(err error) string {
	if no, ok := errnoOf(err); ok {
		return no.Error()
	}
	return ""
}

/* =============================== 数据源 =============================== */

func (s *Server) currentSource() source.Source { return s.registry.Current() }

// attachSource 接线并启动一条源（先解旧订阅，避免换代后双份广播）。
func (s *Server) attachSource(src source.Source) {
	s.mu.Lock()
	old := s.detachFn
	s.mu.Unlock()
	if old != nil {
		old()
	}
	offEvent := src.OnEvent(func(envelope *contract.Object) {
		s.hub.BroadcastEvent(envelope)
		if s.sink != nil {
			s.sink.Enqueue(envelope)
		}
	})
	offStatus := src.OnStatus(func(status *contract.Object) { s.hub.PublishStatus(status) })

	s.mu.Lock()
	s.detachFn = func() { offEvent(); offStatus() }
	seed := s.effective.Seed
	enh := s.effective.Enhancer
	// 阈值取**生效值**而不是注册表构造时那份指针：注册表的 GiftCoin 指针自装载起就不再更新，
	// 拿它喂注入源会把「热改过的礼物折算阈值」冻在启动值上。
	gift := s.effective.GiftCoin
	s.mu.Unlock()

	// 房间引用只在本机内存里；未装载到房间时退化成 "unset"（TS 的 `bootstrap.room?.idRef ?? "unset"`，
	// Room 为 nil 是常态：未配置、或 secrets 里没有 room 段）
	idRef, codeRef := "unset", "unset"
	if room := s.bootstrap.Room; room != nil {
		if room.HasRoomID && room.IDRef != "" {
			idRef = room.IDRef
		}
		if room.HasCode && room.CodeRef != "" {
			codeRef = room.CodeRef
		}
	}

	ctx := source.Context{
		RoomRef: idRef,
		CodeRef: codeRef,
		Seed:    seed,
		Now:     s.now,
	}
	// 真值只在这条内存通道里走（REQ-21 / REQ-34）：enhancer 拿它们做 HTTP cookie 与 AUTH 载荷，
	// 状态面与事件面一律念不到原文。`Code` 这一枚自 DEC-95 起承载 SESSDATA 引用名的目标值。
	if room := s.bootstrap.Room; room != nil {
		ctx.RoomID = room.RoomID
		ctx.SessData = room.Code
	}
	ctx.Enhancer.Enabled = enh.Enabled
	ctx.Enhancer.AckRisk = enh.AckRisk
	ctx.GiftCoin = gift
	// 官方通道那一格（REQ-26）：两条通道**互斥消费**——enhancer 不看 ctx.Open，openlive 不看
	// ctx.SessData / ctx.Enhancer，因此这里可以一次性把两格都填上而不用分支。
	s.attachOpenContext(&ctx)

	kind := src.Kind()
	available := src.Available()
	func() {
		// 源起不来也只是状态：连接照常服务、状态端点报 lastError（REQ-26 / REQ-27）
		defer func() {
			if r := recover(); r != nil {
				s.log.Error("gateway", "数据源启动失败，网关继续运行",
					logging.Fields("kind", kind, "detail", fmt.Sprint(r)))
			}
		}()
		src.Start(ctx)
	}()
	s.log.Info("gateway", "数据源已启动", logging.Fields(
		"kind", kind, "available", available, "seed", seed))
}

// restartSource 换源或换种子后的重放（REQ-11 的「即时生效」= 重启数据源而不是重启进程）。
func (s *Server) restartSource(reason string) {
	previous := s.currentSource()
	if previous != nil {
		func() {
			defer func() {
				if r := recover(); r != nil {
					s.log.Warn("gateway", "旧数据源收尾失败（忽略）", logging.Fields("detail", fmt.Sprint(r)))
				}
			}()
			previous.Stop()
		}()
	}
	s.mu.Lock()
	want := s.effective.Active
	seed := s.effective.Seed
	s.mu.Unlock()
	src, _ := s.registry.Use(want)
	// 源重启会从 seq=1 重放：先轮换持久化会话，避免撞 uq_events_session_seq 被静默丢光。
	// 这条是窄可选接口，不要求所有 EventSink 实现；首次挂载（Start）不走这里，不多建 session 行。
	if rotator, ok := s.sink.(interface{ RotateSession(string) }); ok {
		rotator.RotateSession(src.Kind())
	}
	s.log.Info("gateway", "数据源已切换，时间线重放", logging.Fields(
		"reason", reason, "kind", src.Kind(), "giftCoin", s.registry.GiftCoin(), "seed", seed))
	s.attachSource(src)
}

/* =============================== 入站 API =============================== */

// inboundAPI 把 hub.InboundAPI 的九条腿接到 runtimecfg / persist / 主题状态 / 落库配置上。
// 写盘目标只来自 paths 与当前生效值，不接受请求体给路径（DEC-51）。
type inboundAPI struct{ s *Server }

func (a inboundAPI) ApplyConfig(patch *contract.Value) *contract.Object {
	s := a.s
	result := runtimecfg.ApplyPatch(s.snapshotEffective(), patch, s.paths.ConfigDir)
	if !result.OK {
		return contract.ObjectOf("ok", false, "issues", issuesValue(result.IssueObjects()))
	}
	wantsReload := filterReloadRequested(patch)
	var reloadedFilter runtimecfg.FilterLoad
	var reloadedConfig *contract.Object
	if wantsReload {
		// filter.reload=true：先从盘上重读模板 + 本机覆盖并校验，失败整帧拒、旧生效值与旧名单都不动
		boot := runtimecfg.LoadBootstrap(s.paths)
		if boot.Config == nil {
			issues := boot.Issues
			if len(issues) == 0 {
				issues = []contract.Issue{{
					Path: "(file)", Code: "type", Message: boot.Message,
					Expected: "config", Received: string(boot.State),
				}}
			}
			s.log.Warn("config", "名单重读失败：在盘配置不可用", logging.Fields(
				"state", string(boot.State), "issues", joinIssuePaths(issues)))
			return contract.ObjectOf("ok", false, "issues", issuesValue(runtimecfg.IssueObjects(issues)))
		}
		reloadedFilter = runtimecfg.LoadFilterList(filterRulesOf(boot.Config), runtimecfg.FilterLoadOptions{Now: s.now})
		reloadedConfig = cloneObject(boot.Config)
	}
	s.mu.Lock()
	prevEnhancer := s.effective.Enhancer
	s.effective = result.Effective
	if wantsReload {
		s.setFilter(reloadedFilter)
		s.configDoc = reloadedConfig
	}
	kind := s.registry.Kind()
	s.mu.Unlock()
	s.registry.SetGiftCoin(result.Effective.GiftCoin)
	s.registry.SetEnhancer(result.Effective.Enhancer.Enabled)
	if wantsReload {
		filter := reloadedFilter
		s.log.Info("config", "不上屏名单已重读", logging.Fields(
			"exists", filter.Exists,
			"rules", len(filter.Terms),
			"skipped", len(filter.ParseErrors),
		))
	}
	// 增强通道的许可位是承重位：`enabled` / `ackRisk` 缺一就不拨号，改完不重拨就等于
	// 「界面已开但链路没起」。stub 通道的 REQ-19 口径（只改快照、不重放时间线）因此原样保留，
	// 这条额外重拨只在当前通道是 enhancer 时发生。
	enhancerTouched := kind == "enhancer" && (prevEnhancer.Enabled != result.Effective.Enhancer.Enabled ||
		prevEnhancer.AckRisk != result.Effective.Enhancer.AckRisk)
	if result.RestartSource || enhancerTouched {
		reason := strings.Join(result.Changed, ",")
		if enhancerTouched {
			reason += "（增强通道许可已改，需重拨）"
		}
		s.restartSource(reason)
	}
	return contract.ObjectOf(
		"ok", true,
		"changed", stringsValue(result.Changed),
		"restartSource", result.RestartSource || enhancerTouched,
	)
}

func (a inboundAPI) Pin(refID string) *contract.Object { return a.s.hub.BuildPin(refID) }

func (a inboundAPI) RundownDoc() *contract.Object {
	s := a.s
	read := persist.ReadRundownDoc(s.paths.RundownFile)
	if read.Invalid != "" {
		// 「在盘但不可用」与「不在盘」在 /status 上同形（AC-A-53），差别只进日志
		s.log.Warn("rundown", "在盘清单不可用，按空清单服务", logging.Fields("detail", read.Invalid))
		return contract.ObjectOf(
			"ok", false, "doc", docValue(read.Doc),
			"reasonCode", "doc-invalid", "detail", read.Invalid,
		)
	}
	return contract.ObjectOf("ok", true, "doc", docValue(read.Doc))
}

func (a inboundAPI) SaveRundown(rev, items *contract.Value) *contract.Object {
	s := a.s
	payload := contract.ObjectOf("rev", rev, "items", items)
	result := persist.SaveRundown(s.paths.RundownFile, payload, s.now)
	if !result.OK {
		s.log.Warn("rundown", "清单保存被拒绝（"+result.ReasonCode+"）",
			logging.Fields("detail", result.Detail))
		return contract.ObjectOf(
			"ok", false, "doc", docValue(result.Doc),
			"reasonCode", result.ReasonCode, "detail", result.Detail,
		)
	}
	s.log.Info("rundown", "当日计划已原子写入", logging.Fields(
		"rev", result.Doc.Rev,
		"items", len(result.Doc.Items),
		"bytes", result.Bytes,
		"keptBackup", result.Backup != "",
	))
	return contract.ObjectOf("ok", true, "doc", docValue(result.Doc))
}

func (a inboundAPI) AppendFilterLine(line *contract.Value) *contract.Object {
	s := a.s
	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()
	plan := persist.PlanFilterAppend(s.effectiveFilterRules(), line)
	if !plan.OK {
		s.log.Warn("filter", "名单追加被拒绝（"+plan.ReasonCode+"）",
			logging.Fields("detail", plan.Detail))
		return contract.ObjectOf("ok", false, "reasonCode", plan.ReasonCode, "detail", plan.Detail)
	}
	s.mu.Lock()
	base := s.paths.ConfigBaseFile
	localFile := s.paths.ConfigLocalFile
	s.mu.Unlock()
	baseRead := paths.ReadYAMLFile(base)
	if !baseRead.OK {
		detail := "入库配置不可用（" + baseRead.Reason + "）"
		s.log.Warn("filter", "名单追加被拒绝（read-failed）", logging.Fields("detail", detail))
		return appendFailure(persist.FilterReadFailed(detail))
	}
	if baseRead.Value == nil || baseRead.Value.Kind != contract.KindObject || baseRead.Value.Obj == nil {
		detail := "入库配置不可用（invalid-fields）"
		s.log.Warn("filter", "名单追加被拒绝（read-failed）", logging.Fields("detail", detail))
		return appendFailure(persist.FilterReadFailed(detail))
	}

	created := !paths.FileExists(localFile)
	var doc *yaml.Node
	data, err := os.ReadFile(localFile)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
			detail := "本机覆盖配置无法读取（" + paths.ReasonUnreadable + "）"
			s.log.Warn("filter", "名单追加被拒绝（read-failed）", logging.Fields("detail", detail))
			return appendFailure(persist.FilterReadFailed(detail))
		}
		doc = newLocalConfigDocForFilter(plan.NextRules)
	} else {
		parsed, _, parseErr := paths.ParseYAMLNode(data)
		if parseErr != nil || ensureYAMLDocumentMapping(parsed) != nil || setYAMLFilterRules(parsed, plan.NextRules) != nil {
			detail := "本机覆盖配置无法读取（" + paths.ReasonInvalidYAML + "）"
			s.log.Warn("filter", "名单追加被拒绝（read-failed）", logging.Fields("detail", detail))
			return appendFailure(persist.FilterReadFailed(detail))
		}
		doc = parsed
	}
	localValue, err := paths.YAMLNodeValue(doc)
	if err != nil {
		detail := "本机覆盖配置无法读取（" + paths.ReasonInvalidYAML + "）"
		s.log.Warn("filter", "名单追加被拒绝（read-failed）", logging.Fields("detail", detail))
		return appendFailure(persist.FilterReadFailed(detail))
	}
	merged := runtimecfg.DeepMerge(baseRead.Value, localValue)
	if merged == nil || merged.Kind != contract.KindObject || merged.Obj == nil {
		detail := "合并后配置不可用（invalid-fields）"
		s.log.Warn("filter", "名单追加被拒绝（read-failed）", logging.Fields("detail", detail))
		return appendFailure(persist.FilterReadFailed(detail))
	}
	merged.Obj.Delete("secrets")
	verdict := contract.ValidateOverlayConfig(merged)
	if !verdict.OK {
		detail := "合并后配置字段非法：" + joinIssuePaths(verdict.Issues)
		s.log.Warn("filter", "名单追加被拒绝（read-failed）", logging.Fields("detail", detail))
		return appendFailure(persist.FilterReadFailed(detail))
	}
	yamlBytes, err := encodeYAMLDoc(doc)
	if err != nil {
		detail := "本机覆盖配置无法编码"
		s.log.Warn("filter", "名单追加被拒绝（read-failed）", logging.Fields("detail", detail))
		return appendFailure(persist.FilterReadFailed(detail))
	}
	wrote := persist.WriteAtomic(localFile, string(yamlBytes))
	if !wrote.OK {
		s.log.Warn("filter", "名单追加写盘失败（"+wrote.ReasonCode+"）",
			logging.Fields("detail", wrote.Detail))
		return contract.ObjectOf("ok", false, "reasonCode", wrote.ReasonCode, "detail", wrote.Detail)
	}
	// 写完走**既有装载路径**：追加成功即等于生效，因此不需要回执帧（DEC-51 / DEC-85）
	boot := runtimecfg.LoadBootstrap(s.paths)
	if boot.Config == nil {
		detail := "本机配置不可用，追加已写盘但未重读"
		s.log.Warn("filter", "名单追加后重读失败（read-failed）", logging.Fields("detail", detail))
		return appendFailure(persist.FilterReadFailed(detail))
	}
	filter := runtimecfg.LoadFilterList(filterRulesOf(boot.Config), runtimecfg.FilterLoadOptions{Now: s.now})
	s.mu.Lock()
	s.setFilter(filter)
	s.configDoc = cloneObject(boot.Config)
	s.mu.Unlock()
	s.log.Info("filter", "名单已追加并重读", logging.Fields(
		"rules", len(filter.Terms),
		"skipped", len(filter.ParseErrors),
		"created", created,
		"bytes", wrote.Bytes,
	))
	return contract.ObjectOf("ok", true)
}

// appendFailure 把 persist 的拒绝结果落成线上回执（ok/reasonCode/detail 三键）。
func appendFailure(result persist.AppendResult) *contract.Object {
	return contract.ObjectOf("ok", false, "reasonCode", result.ReasonCode, "detail", result.Detail)
}

func (a inboundAPI) ThemeState() *contract.Object {
	s := a.s
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.themeState.Clone()
}

// SaveTheme 是主题唯一写盘入口（DEC-61～DEC-64 / DEC-84）：校验 → 在盘模板 + 覆盖合并 → 只改
// config/config.local.yaml 的 theme 键（保留其它覆盖键、secrets 与尽量多的注释/键序）→ 落盘 → 新状态。
// 入库模板 config/config.yaml 缺失 / 不可读 / 非法时整帧拒（config-invalid），不静默用默认值顶替。
func (a inboundAPI) SaveTheme(theme *contract.Value) *contract.Object {
	s := a.s
	issues := contract.ValidateThemeConfig(theme, "theme")
	if len(issues) > 0 {
		s.log.Warn("theme", "主题校验未通过", logging.Fields("fields", joinIssuePaths(issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "invalid-theme", "issues", pathMessageValue(issues),
		)
	}
	normalized := contract.ToThemeConfig(theme)
	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()

	baseRead := paths.ReadYAMLFile(s.paths.ConfigBaseFile)
	if !baseRead.OK {
		s.log.Warn("theme", "在盘配置不可读，拒绝用主题写入覆盖",
			logging.Fields("reason", baseRead.Reason))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	if baseRead.Value.Kind != contract.KindObject || baseRead.Value.Obj == nil {
		checked := contract.ValidateOverlayConfig(baseRead.Value)
		s.log.Warn("theme", "在盘配置字段非法，拒绝用主题写入覆盖",
			logging.Fields("fields", joinIssuePaths(checked.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", pathMessageValue(checked.Issues),
		)
	}

	var doc *yaml.Node
	data, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
			s.log.Warn("theme", "本机覆盖配置不可读，拒绝用主题写入覆盖",
				logging.Fields("reason", paths.ReasonUnreadable))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		doc = newLocalConfigDoc(contract.ObjectValue(normalized))
	} else {
		parsed, _, parseErr := paths.ParseYAMLNode(data)
		if parseErr != nil {
			s.log.Warn("theme", "本机覆盖配置非法，拒绝用主题写入覆盖",
				logging.Fields("reason", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		if err := ensureYAMLDocumentMapping(parsed); err != nil {
			s.log.Warn("theme", "本机覆盖配置非法，拒绝用主题写入覆盖",
				logging.Fields("reason", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		if err := setYAMLTheme(parsed, contract.ObjectValue(normalized)); err != nil {
			s.log.Warn("theme", "本机覆盖配置非法，拒绝用主题写入覆盖",
				logging.Fields("reason", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		doc = parsed
	}
	localValue, err := paths.YAMLNodeValue(doc)
	if err != nil {
		s.log.Warn("theme", "本机覆盖配置非法，拒绝用主题写入覆盖",
			logging.Fields("reason", paths.ReasonInvalidYAML))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}

	merged := runtimecfg.DeepMerge(baseRead.Value, localValue)
	if merged == nil || merged.Kind != contract.KindObject || merged.Obj == nil {
		verdict := contract.ValidateOverlayConfig(merged)
		s.log.Warn("theme", "在盘配置字段非法，拒绝用主题写入覆盖",
			logging.Fields("fields", joinIssuePaths(verdict.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", pathMessageValue(verdict.Issues),
		)
	}
	merged.Obj.Delete("secrets")
	verdict := contract.ValidateOverlayConfig(merged)
	if !verdict.OK {
		s.log.Warn("theme", "在盘配置字段非法，拒绝用主题写入覆盖",
			logging.Fields("fields", joinIssuePaths(verdict.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", pathMessageValue(verdict.Issues),
		)
	}
	yamlBytes, err := encodeYAMLDoc(doc)
	if err != nil {
		s.log.Warn("theme", "主题写盘失败",
			logging.Fields("reasonCode", "config-invalid", "detail", err.Error()))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	wrote := persist.WriteAtomic(s.paths.ConfigLocalFile, string(yamlBytes))
	if !wrote.OK {
		s.log.Warn("theme", "主题写盘失败",
			logging.Fields("reasonCode", wrote.ReasonCode, "detail", wrote.Detail))
		return contract.ObjectOf("ok", false, "reasonCode", wrote.ReasonCode)
	}
	s.mu.Lock()
	s.configDoc = merged.Obj.Clone()
	rev := 0
	if v := s.themeState.Get("rev"); v.IsFiniteNumber() {
		rev = int(v.Num)
	}
	s.themeState = contract.ObjectOf(
		"rev", rev+1,
		"theme", contract.ObjectValue(contract.ResolveTheme(contract.ObjectValue(normalized))),
		"config", contract.ObjectValue(normalized),
	)
	state := s.themeState.Clone()
	s.mu.Unlock()
	s.log.Info("theme", "主题已写入本机配置", logging.Fields(
		"rev", rev+1,
		"template", normalized.Get("template"),
		"style", normalized.Get("style"),
		"bytes", wrote.Bytes,
	))
	return contract.ObjectOf("ok", true, "state", state)
}

// StorageState 返回配置目标值（configDoc 的 persist.enabled）+ 运行期快照（/status.storage）
// + 恒 true 的 restartRequired（DEC-88：写配置不热启停存储）。
func (a inboundAPI) StorageState() *contract.Object {
	s := a.s
	s.mu.Lock()
	enabled := false
	if s.configDoc != nil {
		if v := s.configDoc.Get("persist").Get("enabled"); v.IsBool() && v.Bool {
			enabled = true
		}
	}
	s.mu.Unlock()
	return contract.ObjectOf(
		"enabled", enabled,
		"storage", contract.ObjectValue(s.storageStatus()),
		"restartRequired", true,
	)
}

// SaveStorage 只写 config/config.local.yaml 的 persist.enabled（DEC-88）：严格校验载荷 →
// 与 SaveTheme 同一条模板/覆盖合并校验链 → 仅改该键（保留其它覆盖键、secrets、键序与注释）
// → 原子写 → 更新内存配置。不热启停 DB，重启网关后生效。
func (a inboundAPI) SaveStorage(payload *contract.Value) *contract.Object {
	s := a.s
	issues := []contract.Issue{}
	if payload == nil || !payload.IsObjectLike() || payload.IsArray() || payload.Obj == nil {
		issues = append(issues, contract.Issue{
			Path: "enabled", Code: "type", Message: "enabled 必须是布尔值",
		})
	} else {
		for _, key := range payload.Obj.Keys() {
			if key != "enabled" {
				issues = append(issues, contract.Issue{
					Path: key, Code: "unknown-key", Message: "未知字段 " + key,
				})
				continue
			}
			if !payload.Obj.Get(key).IsBool() {
				issues = append(issues, contract.Issue{
					Path: "enabled", Code: "type", Message: "enabled 必须是布尔值",
				})
			}
		}
		if !payload.Obj.Has("enabled") {
			issues = append(issues, contract.Issue{
				Path: "enabled", Code: "missing", Message: "缺少 enabled",
			})
		}
	}
	if len(issues) > 0 {
		s.log.Warn("storage", "落库开关载荷校验未通过", logging.Fields("fields", joinIssuePaths(issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "invalid-payload", "issues", pathMessageValue(issues),
		)
	}
	enabled := payload.Obj.Get("enabled").Bool
	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()

	baseRead := paths.ReadYAMLFile(s.paths.ConfigBaseFile)
	if !baseRead.OK {
		s.log.Warn("storage", "在盘配置不可读，拒绝用落库开关写入覆盖",
			logging.Fields("reason", baseRead.Reason))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	if baseRead.Value == nil || baseRead.Value.Kind != contract.KindObject || baseRead.Value.Obj == nil {
		checked := contract.ValidateOverlayConfig(baseRead.Value)
		s.log.Warn("storage", "在盘配置字段非法，拒绝用落库开关写入覆盖",
			logging.Fields("fields", joinIssuePaths(checked.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", pathMessageValue(checked.Issues),
		)
	}

	var doc *yaml.Node
	data, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
			s.log.Warn("storage", "本机覆盖配置不可读，拒绝用落库开关写入覆盖",
				logging.Fields("reason", paths.ReasonUnreadable))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		doc = newLocalConfigDocForStorage(enabled)
	} else {
		parsed, _, parseErr := paths.ParseYAMLNode(data)
		if parseErr != nil {
			s.log.Warn("storage", "本机覆盖配置非法，拒绝用落库开关写入覆盖",
				logging.Fields("reason", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		if err := ensureYAMLDocumentMapping(parsed); err != nil {
			s.log.Warn("storage", "本机覆盖配置非法，拒绝用落库开关写入覆盖",
				logging.Fields("reason", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		if err := setYAMLStorageEnabled(parsed, enabled); err != nil {
			s.log.Warn("storage", "本机覆盖配置非法，拒绝用落库开关写入覆盖",
				logging.Fields("reason", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		doc = parsed
	}
	localValue, err := paths.YAMLNodeValue(doc)
	if err != nil {
		s.log.Warn("storage", "本机覆盖配置非法，拒绝用落库开关写入覆盖",
			logging.Fields("reason", paths.ReasonInvalidYAML))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}

	merged := runtimecfg.DeepMerge(baseRead.Value, localValue)
	if merged == nil || merged.Kind != contract.KindObject || merged.Obj == nil {
		verdict := contract.ValidateOverlayConfig(merged)
		s.log.Warn("storage", "在盘配置字段非法，拒绝用落库开关写入覆盖",
			logging.Fields("fields", joinIssuePaths(verdict.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", pathMessageValue(verdict.Issues),
		)
	}
	merged.Obj.Delete("secrets")
	verdict := contract.ValidateOverlayConfig(merged)
	if !verdict.OK {
		s.log.Warn("storage", "在盘配置字段非法，拒绝用落库开关写入覆盖",
			logging.Fields("fields", joinIssuePaths(verdict.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", pathMessageValue(verdict.Issues),
		)
	}
	yamlBytes, err := encodeYAMLDoc(doc)
	if err != nil {
		s.log.Warn("storage", "落库开关写盘失败",
			logging.Fields("reasonCode", "config-invalid", "detail", err.Error()))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	wrote := persist.WriteAtomic(s.paths.ConfigLocalFile, string(yamlBytes))
	if !wrote.OK {
		s.log.Warn("storage", "落库开关写盘失败",
			logging.Fields("reasonCode", wrote.ReasonCode, "detail", wrote.Detail))
		return contract.ObjectOf("ok", false, "reasonCode", wrote.ReasonCode)
	}
	s.mu.Lock()
	s.configDoc = merged.Obj.Clone()
	s.mu.Unlock()
	state := a.StorageState()
	s.log.Info("storage", "落库开关已写入本机配置（重启生效）", logging.Fields(
		"enabled", enabled,
		"bytes", wrote.Bytes,
	))
	return contract.ObjectOf("ok", true, "state", state)
}

/* =============================== HTTP =============================== */

// StatusPayload 是 /status 的载荷（§4.1.3 的十六段键序，逐键手写而不是反射拼）。
// bind 段的 wsUrl **不带** `/ws`，而 Bound() 给的 wsUrl 带 —— 这处不对称是现盘事实：
// 状态端点与横幅各有出口，二者的地址关系由本包 server_test.go 的同源断言锁着
// （该断言自退役前的 test/gateway-server.test.mjs 迁入，DEC-89 已删）。
func (s *Server) StatusPayload() *contract.Object {
	src := s.currentSource()
	// 现读磁盘，不留投影（DEC-51）：读失败 / 形状不对一律退化为空文档，绝不抛
	doc := persist.ReadRundownDoc(s.paths.RundownFile).Doc
	stats := s.hub.Stats()
	audit := s.log.Audit()
	heartbeats := s.hub.Counters().HeartbeatsSent

	s.mu.Lock()
	effective := s.effective
	filter := s.filterSnapshot()
	origins := ConfigWriteOrigins(s.servedPort, s.servedHost)
	connections := len(s.clients)
	terminated := s.terminated
	lastBeat := s.lastBeatTs
	bound := s.bound
	s.mu.Unlock()

	savedDetail := "本机层尚未保存可用的当日计划"
	if doc.SavedTs.IsNumber() {
		savedDetail = "已保存 " + strconv.Itoa(len(doc.Items)) + " 条（修订 " +
			strconv.Itoa(doc.Rev) + "）"
	}

	// 本机覆盖的键路径集现读盘给出（DEC-92 S2）：判定只有 `configOverridePaths` 一处，
	// config.state 的 overrides 走的是同一个函数，横幅与 lh-doctor 因此不会与回执各说一套。
	// 这一段只外显**路径**（不含值、不含 secrets 段），落盘的取值仍只在 config.state 的表内成员上出现。
	configView := contract.ObjectValue(runtimecfg.EffectiveView(effective))
	configView.Obj.Set("overrides", configOverridesView(s.readConfigLayers().overrides))

	return contract.ObjectOf(
		"ok", true,
		"ts", contract.Num(s.now()),
		"uptimeMs", contract.Num(max(0, s.now()-s.startedAt)),
		"contract", contract.ObjectOf(
			"envelopeVersion", contract.EnvelopeVersion,
			"note", "未知 type / 未知版本一律忽略并保持连接可用（REQ-24）",
		),
		"bind", contract.ObjectOf(
			"host", bound.Host,
			// 状态端点报**请求端口**（TS 的 `bound` 常量），来源白名单才按实际端口算
			"port", s.requestedPort,
			"wsUrl", s.wsBase,
			"statusUrl", s.statusURL,
			"loopbackOnly", true,
			"note", LoopbackOnlyNote,
		),
		"source", contract.ObjectOf(
			"kind", src.Kind(),
			"available", src.Available(),
			"implementation", implementationOf(src),
			"built", issuesValue(s.registry.Built()),
			"link", contract.ObjectValue(src.LastStatus()),
			"metrics", contract.ObjectValue(src.Snapshot()),
		),
		"transport", contract.ObjectOf(
			"connections", connections,
			"perView", hub.MaxConnectionsPerView,
			"undeclaredBudget", hub.MaxUndeclaredConnections,
			"configOrigins", stringsValue(origins),
			"clients", issuesValue(s.hub.ClientSummaries()),
		),
		"heartbeat", contract.ObjectOf(
			"intervalMs", s.heartbeatMs,
			"pongTimeoutMs", s.pongTimeout,
			"lastBeatTs", lastBeat,
			"heartbeatsSent", heartbeats,
			"terminatedStale", terminated,
		),
		"hub", contract.ObjectValue(stats),
		// config 段仍是 runtimecfg.EffectiveView 的落盘读数（source / thresholds / audio / feed 四组），
		// `overrides` 是 DEC-92 追加的**唯一新键**：本机被覆盖的键路径清单，只到路径不到值。
		"config", configView,
		"bootstrap", contract.ObjectValue(runtimecfg.RedactedStatus(s.bootstrap)),
		"filter", contract.ObjectOf(
			"exists", filter.Exists,
			"rules", len(filter.Terms),
			"skipped", len(filter.ParseErrors),
			"parseErrors", objectsValue(filter.ErrorObjects()),
			"loadedTs", filter.LoadedTs,
			"detail", filter.Detail,
			// 名单**内容**不进状态端点：规则文本可能包含观众昵称（REQ-34）
		),
		"rundown", contract.ObjectOf(
			"items", len(doc.Items),
			"rev", doc.Rev,
			"savedTs", doc.SavedTs,
			"detail", savedDetail,
		),
		"logs", s.log.Describe(),
		"redaction", contract.ObjectOf(
			"checked", audit.Checked,
			"leaks", len(audit.Leaks),
			"note", "内存日志自检：只报命中数量与形态，不报原文（AC-A-28）",
		),
		"storage", contract.ObjectValue(s.storageStatus()),
	)
}

// Bound 取对外地址集（横幅按它抄，WSUrl 已含 /ws）。
func (s *Server) Bound() Bound {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bound
}

// Connections 是当前在册连接数（对应 handle.connections()）。
func (s *Server) Connections() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.clients)
}

// Hub 暴露总线（入口与测试读计数）。
func (s *Server) Hub() *hub.Hub { return s.hub }

// Logger 暴露日志器。
func (s *Server) Logger() *logging.Logger { return s.log }

// Registry 暴露源注册表。
func (s *Server) Registry() *source.SourceRegistry { return s.registry }

// Bootstrap 是装载快照（横幅现读它的 state / message）。
func (s *Server) Bootstrap() runtimecfg.Bootstrap { return s.bootstrap }

// Effective 是当前生效值副本。
func (s *Server) Effective() *runtimecfg.Effective { return s.snapshotEffective().Clone() }

// Filter 是当前名单装载结果。
func (s *Server) Filter() runtimecfg.FilterLoad { return s.filterSnapshot() }

// Inbound 让测试直接投一条入站帧（对应 handle.inbound）。
func (s *Server) Inbound(clientID int, raw string) hub.Outcome {
	return s.hub.HandleInbound(clientID, raw, inboundAPI{s: s})
}

func (s *Server) handleHTTP(w http.ResponseWriter, r *http.Request) {
	if isUpgradeRequest(r) {
		s.handleUpgrade(w, r)
		return
	}
	url := r.URL.Path
	if url == "" {
		url = "/"
	}
	if isAPIPath(url) {
		if s.denyNonLoopback(w, r, url) {
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			s.writeJSON(w, 405, contract.ObjectOf(
				"ok", false, "error", "method-not-allowed", "message", "只支持 GET"))
			return
		}
		s.handleAPI(w, r, url)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		if s.denyNonLoopback(w, r, url) {
			return
		}
		s.writeJSON(w, 405, contract.ObjectOf(
			"ok", false, "error", "method-not-allowed", "message", "只支持 GET"))
		return
	}
	if s.denyNonLoopback(w, r, url) {
		return
	}

	switch url {
	case StatusPath:
		s.writeJSON(w, 200, s.StatusPayload())
		return
	case LogExportPath:
		lines := s.log.Lines()
		body := strings.Join(lines, "\n")
		if len(lines) > 0 {
			body += "\n"
		}
		s.writeText(w, 200, body)
		return
	case StatusStreamPath:
		s.serveStatusStream(w, r)
		return
	case "/", "/index.html":
		src := s.currentSource()
		wsLine := s.wsURL()
		s.mu.Lock()
		statusLine := s.bound.StatusUrl
		s.mu.Unlock()
		lines := []string{
			"live-layout gateway · 运行中",
			"  ws: " + wsLine,
			"  status: " + statusLine,
			"  source: " + src.Kind() + " (" + availabilityWord(src.Available()) + ") state=" +
				valueText(src.LastStatus().Get("state")),
			"  connections: " + strconv.Itoa(s.Connections()),
			"  " + LoopbackOnlyNote,
		}
		// 内嵌前端在位时把入口地址列出来（单文件双击后用户唯一能看到的导航）。
		// bundle 为 nil 的入口不增这两行，横幅逐字节不变。
		if s.bundle != nil {
			origin := s.staticOrigin()
			for _, kind := range webfs.Kinds() {
				lines = append(lines, "  "+kind+": "+origin+"/"+kind+"/")
			}
		}
		s.writeText(w, 200, strings.Join(append(lines, ""), "\n"))
		return
	}
	if s.serveStatic(w, r, url) {
		return
	}
	notFound := []any{
		"ok", false, "error", "not-found", "message", "未知路径 " + url,
		"known", stringsValue(KnownPaths()),
	}
	// static 键只在静态面在场时出现：KnownPaths() 是契约件对账面（transport.http.notFoundKnown），
	// 四枚不发静态页的入口不能宣称自己认得 /live/。
	if s.bundle != nil {
		notFound = append(notFound, "static", stringsValue(StaticPrefixes()))
	}
	s.writeJSON(w, 404, contract.ObjectOf(notFound...))
}

func availabilityWord(available bool) string {
	if available {
		return "available"
	}
	return "unavailable"
}

// writeJSON 的线上正文与 TS 的**可观测**结果一致：Node 按声明的 content-length 截断，
// 于是 `res.end(text + "\n")` 那枚尾换行从不到达客户端（本轮探针实测：BODY 无尾换行、
// 且客户端不报错）。Go 写超声明长度会被 net/http 判错，故正文只到 text。
func (s *Server) writeJSON(w http.ResponseWriter, code int, body any) {
	text := contract.EncodeIndent(body)
	head := w.Header()
	head.Set("Content-Type", "application/json; charset=utf-8")
	head.Set("Content-Length", strconv.Itoa(len(text)))
	head.Set("Cache-Control", "no-store")
	head.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(code)
	_, _ = w.Write([]byte(text))
}

func (s *Server) writeText(w http.ResponseWriter, code int, body string) {
	head := w.Header()
	head.Set("Content-Type", "text/plain; charset=utf-8")
	head.Set("Content-Length", strconv.Itoa(len(body)))
	head.Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_, _ = w.Write([]byte(body))
}

// denyNonLoopback 不把对端地址原样回显进响应，避免状态端点成为地址枚举器。
func (s *Server) denyNonLoopback(w http.ResponseWriter, r *http.Request, url string) bool {
	if StatusAllowed(peerAddress(r)) {
		return false
	}
	s.log.Warn("transport.http", "非环回对端被拒绝", logging.Fields("path", url))
	s.writeJSON(w, 403, contract.ObjectOf(
		"ok", false, "error", "loopback-only",
		"message", "状态端点只允许环回对端读取（REQ-34 / AC-A-23）",
	))
	return true
}

func peerAddress(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// serveStatusStream 是 SSE：间隔 `max(1000, heartbeatMs)`，关停时补一帧再收（TS 同形制）。
func (s *Server) serveStatusStream(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		s.writeText(w, 500, "streaming unsupported\n")
		return
	}
	head := w.Header()
	head.Set("Content-Type", "text/event-stream; charset=utf-8")
	head.Set("Cache-Control", "no-store")
	head.Set("Connection", "keep-alive")
	w.WriteHeader(200)
	writeEvent(w, flusher, s)

	interval := time.Duration(max(sseMinIntervalMs, int(s.heartbeatMs))) * time.Millisecond
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.done:
			writeEvent(w, flusher, s)
			return
		case <-ticker.C:
			writeEvent(w, flusher, s)
		}
	}
}

func writeEvent(w http.ResponseWriter, flusher http.Flusher, s *Server) {
	_, _ = fmt.Fprint(w, "event: status\ndata: "+contract.Encode(s.StatusPayload())+"\n\n")
	flusher.Flush()
}

/* =============================== 升级与读循环 =============================== */

func isUpgradeRequest(r *http.Request) bool {
	upgrade := strings.ToLower(strings.TrimSpace(r.Header.Get("Upgrade")))
	connection := strings.ToLower(r.Header.Get("Connection"))
	return upgrade == "websocket" && strings.Contains(connection, "upgrade")
}

// handleUpgrade 复刻 TS 的 `server.on("upgrade")`：环回门与路径门都写在裸响应上，
// 非环回 403、路径不对 404，都不进 HTTP 分发（AC-A-23 的纵深防御第二处）。
func (s *Server) handleUpgrade(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if !StatusAllowed(peerAddress(r)) {
		s.log.Warn("transport.ws", "非环回对端尝试升级，已拒绝", logging.Fields("path", orDefault(path, "/")))
		writeRawStatus(w, 403)
		return
	}
	if path != WSPath {
		s.log.Warn("transport.ws", "未知升级路径，已拒绝", logging.Fields("path", orDefault(path, "/")))
		writeRawStatus(w, 404)
		return
	}
	key, err := HandshakeKey(r)
	if err != nil {
		s.log.Warn("transport.ws", "升级握手不合法，已拒绝",
			logging.Fields("detail", contract.JsSlice(err.Error(), 0, 80)))
		writeRawStatus(w, 400)
		return
	}
	tcp, brw, err := hijack(w)
	if err != nil {
		s.log.Warn("transport.ws", "劫持连接失败", logging.Fields("detail", err.Error()))
		return
	}
	if err := WriteHandshake(brw.Writer, key); err != nil {
		_ = tcp.Close()
		return
	}
	if err := brw.Flush(); err != nil {
		_ = tcp.Close()
		return
	}
	s.acceptConn(tcp, brw.Reader, r)
}

func hijack(w http.ResponseWriter) (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("响应写入器不支持劫持连接")
	}
	return hj.Hijack()
}

// writeRawStatus 写一行裸状态并断开（对应 TS 的 socket.write + destroy）。
func writeRawStatus(w http.ResponseWriter, code int) {
	tcp, _, err := hijack(w)
	if err != nil {
		// 劫持不了就退化成普通响应，状态码语义不变
		w.Header().Set("Connection", "close")
		w.WriteHeader(code)
		return
	}
	reason := "Forbidden"
	switch code {
	case 404:
		reason = "Not Found"
	case 400:
		reason = "Bad Request"
	case 500:
		reason = "Internal Server Error"
	}
	_, _ = tcp.Write([]byte("HTTP/1.1 " + strconv.Itoa(code) + " " + reason +
		"\r\nconnection: close\r\n\r\n"))
	_ = tcp.Close()
}

// acceptConn 登记一条已握手的连接并按 hub 的预算门放行。
func (s *Server) acceptConn(tcp net.Conn, br *bufio.Reader, r *http.Request) {
	id := int(atomic.AddInt64(&clientSeq, 1)) - 1
	// Origin 只在帧级用于配置写准入（REQ-47 / AC-A-54）：**不**因为来源而拒绝连接
	values, hasOrigin := r.Header["Origin"]
	origin := ""
	if hasOrigin {
		// Node 对重复头用 ", " 拼接，Go 保留首值会让同一请求两端判定不同
		origin = strings.Join(values, ", ")
	}
	conn := NewConn(tcp, br, s.maxPayload)
	client := hub.NewClient(id, orDefault(peerAddress(r), "unknown"), origin, hasOrigin, s.now(), wsSender{conn})

	admitted := s.hub.AddClient(client)
	if !admitted.OK {
		s.log.Warn("transport.ws", "连接预算已满，拒绝新连接",
			logging.Fields("clientId", id, "detail", admitted.Reason))
		_ = conn.WriteClose(ClosePolicy, reasonBudget)
		_ = conn.Close()
		return
	}
	s.mu.Lock()
	s.clients[id] = &clientRec{client: client, conn: conn}
	s.order = append(s.order, id)
	s.mu.Unlock()
	// Go 侧写出是同步的：一帧落地即无积压，等价于 TS 发送后 bufferedAmount 归零
	client.SetBytesQueued(0)

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.readLoop(id, client, conn)
	}()
}

// wsSender 是 hub 唯一的写帧面（规格 §1.2 禁边 3 的替代面）。
type wsSender struct{ c *Conn }

func (w wsSender) SendText(text string) error { return w.c.WriteText(text) }

func (w wsSender) CloseCode(code int, reason string) {
	_ = w.c.WriteClose(code, reason)
	_ = w.c.Close()
}

func (s *Server) readLoop(id int, client *hub.Client, conn *Conn) {
	for {
		frame, err := conn.Read()
		if err != nil {
			// 帧级协议错先发关闭帧再摘除：TS 用 `ws`，其 receiver 在「超单帧上限 / 协议错」时走
			// `websocket.close(err.statusCode)`，即**只带状态码、不带原因**的关闭帧（1009 / 1002）。
			// 只 destroy 会让浏览器一律报 1006，把「帧太大」与「网络掉了」混成一类。
			switch {
			case errors.Is(err, ErrMaxPayload):
				_ = conn.WriteClose(CloseTooLarge, "")
			case errors.Is(err, ErrProtocol):
				_ = conn.WriteClose(CloseProtocolError, "")
			}
			s.finishConn(id, client, conn, readFailureWhy(err))
			return
		}
		switch frame.Opcode {
		case OpPing:
			// 客户端 ping 同样证明活着（TS 的 socket.on("ping") 里也置 alive）
			client.MarkAlive(s.now())
			_ = conn.WritePong(frame.Payload)
			continue
		case OpPong:
			client.MarkAlive(s.now())
			continue
		case OpClose:
			info := conn.RemoteClosed()
			why := "close"
			if info != nil {
				why = "close:" + strconv.Itoa(info.Code) + ":" + contract.JsSlice(info.Reason, 0, 40)
			}
			s.finishConn(id, client, conn, why)
			return
		}
		client.MarkSeen(s.now())
		if frame.Opcode == OpBinary {
			// 契约是 JSON 文本；二进制帧忽略但不断线（REQ-24）
			s.hub.Counters().InboundMalformedJson++
			s.log.Warn("transport.ws", "收到二进制帧，已忽略",
				logging.Fields("clientId", id, "bytes", len(frame.Payload)))
			continue
		}
		outcome := s.hub.HandleInbound(id, frame.Text(), inboundAPI{s: s})
		if outcome.Kind == hub.OutcomeHello || outcome.Kind == hub.OutcomeSnapshotSent {
			s.log.Info("transport.ws", "握手处理完成",
				logging.Fields("clientId", id, "view", s.declaredView(id)))
		}
	}
}

// declaredView 取 hub 侧的视图声明（未声明写成 "unannounced"，与 TS 同词）。
func (s *Server) declaredView(id int) string {
	for _, summary := range s.hub.ClientSummaries() {
		v := summary.Get("id")
		if !v.IsNumber() || int(v.Num) != id {
			continue
		}
		if view := summary.Get("view"); view.IsString() {
			return view.Str
		}
		return unannouncedView
	}
	return unannouncedView
}

func readFailureWhy(err error) string {
	switch {
	case errors.Is(err, ErrMaxPayload):
		return reasonMaxPayload
	case errors.Is(err, ErrProtocol):
		return reasonProtocolError
	case errors.Is(err, ErrClosed):
		return "closed"
	case errors.Is(err, io.EOF):
		return "eof"
	default:
		return "error:" + contract.JsSlice(err.Error(), 0, 60)
	}
}

// finishConn 摘除一条连接（写盘与广播都不在这条路上）。
func (s *Server) finishConn(id int, client *hub.Client, conn *Conn, why string) {
	s.mu.Lock()
	_, live := s.clients[id]
	delete(s.clients, id)
	s.dropOrderLocked(id)
	s.mu.Unlock()
	if live {
		s.hub.RemoveClient(id, why)
	}
	client.MarkClosed()
	_ = conn.Close()
}

/* =============================== 心跳 =============================== */

// Beat 手动推一次心跳（测试不挂计时器也能验证超时逻辑，对应 handle.beat）。
// 陈旧判定逐字照现盘谓词：`!alive && at - (lastPongTs ?? lastSeenTs) >= pongTimeoutMs`。
func (s *Server) Beat() {
	at := s.now()
	s.mu.Lock()
	s.lastBeatTs = contract.Num(at)
	recs := make([]*clientRec, 0, len(s.order))
	for _, id := range s.order {
		if rec, ok := s.clients[id]; ok {
			recs = append(recs, rec)
		}
	}
	s.mu.Unlock()

	for _, rec := range recs {
		client := rec.client
		if client.Closed() {
			s.mu.Lock()
			delete(s.clients, client.ID)
			s.dropOrderLocked(client.ID)
			s.mu.Unlock()
			continue
		}
		silenceFrom := client.LastSeenTs()
		if pong, ok := client.LastPongTs(); ok {
			silenceFrom = pong
		}
		stale := !client.Alive() && at-silenceFrom >= s.pongTimeout
		if stale {
			s.mu.Lock()
			s.terminated++
			delete(s.clients, client.ID)
			s.dropOrderLocked(client.ID)
			s.mu.Unlock()
			view := unannouncedView
			if client.HasView() {
				view = client.View()
			}
			s.log.Warn("transport.ws", "心跳超时，主动断开", logging.Fields(
				"clientId", client.ID, "view", view, "silenceMs", at-silenceFrom))
			s.hub.RemoveClient(client.ID, reasonHeartbeat)
			client.MarkClosed()
			// TS 用 terminate()：直接断，不发关闭帧
			_ = rec.conn.Close()
			continue
		}
		client.MarkStale()
		s.hub.Counters().HeartbeatsSent++
		if err := rec.conn.WritePing(nil); err != nil {
			s.log.Warn("transport.ws", "ping 失败",
				logging.Fields("clientId", client.ID, "detail", err.Error()))
		}
	}
}

func (s *Server) dropOrderLocked(id int) {
	for i, other := range s.order {
		if other == id {
			s.order = append(s.order[:i], s.order[i+1:]...)
			return
		}
	}
}

/* =============================== 关停 =============================== */

// Close 收尾：关停帧、停源、关监听（对应 handle.close，永不抛）。
func (s *Server) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	recs := make([]*clientRec, 0, len(s.order))
	for _, id := range s.order {
		if rec, ok := s.clients[id]; ok {
			recs = append(recs, rec)
		}
	}
	s.clients = map[int]*clientRec{}
	s.order = nil
	detach := s.detachFn
	port := s.bound.Port
	s.mu.Unlock()

	close(s.done)
	if s.ticker != nil {
		s.ticker.Stop()
	}
	for _, rec := range recs {
		rec.client.MarkClosed()
		_ = rec.conn.WriteClose(closeGoingAway, reasonShutdown)
		_ = rec.conn.Close()
	}
	if src := s.currentSource(); src != nil {
		func() {
			defer func() { _ = recover() }()
			src.Stop()
		}()
	}
	if detach != nil {
		detach()
	}
	if s.sink != nil {
		sinkCtx, sinkCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = s.sink.Close(sinkCtx)
		sinkCancel()
	}

	ctx, cancel := context.WithTimeout(context.Background(), closeFallbackWait)
	defer cancel()
	_ = s.httpSrv.Shutdown(ctx)
	_ = s.httpSrv.Close()
	if s.listener != nil {
		_ = s.listener.Close()
	}
	s.wg.Wait()
	s.log.Info("gateway", "网关已关闭", logging.Fields("port", port))
}

// IsClosed 报告是否已收尾（读循环与 SSE 按它退出）。
func (s *Server) IsClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

/* =============================== 小工具 =============================== */

func (s *Server) snapshotEffective() *runtimecfg.Effective {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.effective
}

// filterSnapshot 是名单的现值副本。刻意只用 filterMu：本函数会在 hub 的 fanout 锁内被
// 谓词调到（overlayTextBlocked），若再抢 s.mu 就和「持 s.mu 调 hub」那条路构成锁序环。
func (s *Server) filterSnapshot() runtimecfg.FilterLoad {
	s.filterMu.Lock()
	defer s.filterMu.Unlock()
	return s.filter
}

// setFilter 是唯一写入口（装载/热改/凭据重装载三处都走它）。
func (s *Server) setFilter(load runtimecfg.FilterLoad) {
	s.filterMu.Lock()
	s.filter = load
	s.filterMu.Unlock()
}

// overlayTextBlocked 是 REQ-17 名单的唯一强制点（DEC-96 §10.2 的 E0）：命中名单的事件不投给
// 观众可见层连接，本机层（ops / editor）照旧收全量。非上屏类不判定——它们本来就进不了 overlay，
// 白跑一趟只会让「命中数」变成没法解释的数（overlaySuppressed 计数由 hub 负责）。
func (s *Server) overlayTextBlocked(sub hub.OverlaySubject) bool {
	if !contract.IsOverlayEventType(sub.Type) {
		return false
	}
	return s.filterSnapshot().Matches(runtimecfg.FilterSubject{
		Text: sub.Text, OpenID: sub.OpenID, Nickname: sub.Nickname,
		UID: sub.UID, HasUID: sub.HasUID,
	})
}

// effectiveFilterRules 返回当前生效的 filter.rules 正文（来自合并后的 configDoc）。
func (s *Server) effectiveFilterRules() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return filterRulesOf(s.configDoc)
}

// filterRulesOf 从合并后的配置取 filter.rules 正文；缺键或非字符串一律按空串。
func filterRulesOf(config *contract.Object) string {
	if config == nil {
		return ""
	}
	if v := config.Get("filter").Get("rules"); v.IsString() {
		return v.Str
	}
	return ""
}

// filterReloadRequested 只认 filter.reload === true（DEC-85）：缺失 / false / 其它形状都不触发重读。
func filterReloadRequested(patch *contract.Value) bool {
	if patch == nil || patch.Kind != contract.KindObject || patch.Obj == nil {
		return false
	}
	filterPatch := patch.Obj.Get("filter").ObjOrNil()
	if filterPatch == nil {
		return false
	}
	reload := filterPatch.Get("reload")
	return reload != nil && reload.IsBool() && reload.Bool
}

func gatewayURLOf(config *contract.Object) string {
	if config == nil {
		return ""
	}
	if v := config.Get("transport").Get("gateway"); v.IsString() {
		return v.Str
	}
	return ""
}

func cloneObject(o *contract.Object) *contract.Object {
	if o == nil {
		return nil
	}
	return o.Clone()
}

// initialThemeState 对应 TS 的 themeState 初值：rev 0 + resolveTheme + 归一化配置。
func initialThemeState(config *contract.Object) *contract.Object {
	var themeVal *contract.Value = contract.Missing()
	if config != nil {
		themeVal = config.Get("theme")
	}
	return contract.ObjectOf(
		"rev", 0,
		"theme", contract.ObjectValue(contract.ResolveTheme(themeVal)),
		"config", contract.ObjectValue(contract.ToThemeConfig(themeVal)),
	)
}

func implementationOf(src source.Source) string {
	switch src.(type) {
	case *source.StubSource:
		return "StubSource"
	case *source.UnavailableSource:
		return "UnavailableSource"
	}
	if named, ok := src.(source.ImplNamed); ok {
		return named.Implementation()
	}
	return "InjectedSource"
}

func docValue(doc persist.RundownDoc) *contract.Value {
	return contract.ObjectValue(doc.Object())
}

func objectsValue(items []*contract.Object) *contract.Value {
	vals := make([]*contract.Value, 0, len(items))
	for _, item := range items {
		vals = append(vals, contract.ObjectValue(item))
	}
	return contract.Array(vals...)
}

// issuesValue 与 objectsValue 同物（名字沿用 hub 侧对 []*Object 的叫法，避免重复实现）。
func issuesValue(items []*contract.Object) *contract.Value { return objectsValue(items) }

func stringsValue(items []string) *contract.Value {
	vals := make([]*contract.Value, 0, len(items))
	for _, item := range items {
		vals = append(vals, contract.Str(item))
	}
	return contract.Array(vals...)
}

// pathMessageValue 是主题回执的 issue 形制（TS 在 server.ts 里逐条 map 成两个键）。
func pathMessageValue(issues []contract.Issue) *contract.Value {
	out := make([]*contract.Value, 0, len(issues))
	for _, issue := range issues {
		out = append(out, contract.ObjectValue(
			contract.ObjectOf("path", issue.Path, "message", issue.Message),
		))
	}
	return contract.Array(out...)
}

func joinIssuePaths(issues []contract.Issue) string {
	parts := make([]string, 0, len(issues))
	for _, issue := range issues {
		parts = append(parts, issue.Path)
	}
	return strings.Join(parts, ",")
}

func valueText(v *contract.Value) string {
	if v == nil || v.Kind == contract.KindMissing {
		return "undefined"
	}
	return contract.JsString(v)
}

func orDefault(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func derefStr(v *string, fallback string) string {
	if v == nil {
		return fallback
	}
	return *v
}

func derefInt(v *int, fallback int) int {
	if v == nil {
		return fallback
	}
	return *v
}

func derefFloat(v *float64, fallback float64) float64 {
	if v == nil {
		return fallback
	}
	return *v
}

func derefBool(v *bool, fallback bool) bool {
	if v == nil {
		return fallback
	}
	return *v
}

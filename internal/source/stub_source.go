// 桩数据源与调度器（对应 apps/gateway/src/stub-source.ts，T-1.1 / docs/02 §3.4、§4.3 / REQ-20 / REQ-25 / DEC-7）
//
// 实现 Source 接口：把 BuildStubTimeline 的步骤按 atMs 排出去，事件走 onEvent（envelope），
// 断链窗口走 onStatus（LinkStatus）。桩自己**不发 link.status** —— 那是链路层的消息。
//
// seq：这里盖的是**源内**单调序号；网关在广播时按连接重编（§4.2）。
package source

import (
	"math"
	"sync"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// Scheduler 是定时器抽象：测试用 ManualScheduler，运行期用真实定时器（不引任何依赖）。
type Scheduler interface {
	SetTimeout(fn func(), ms float64) int
	ClearTimeout(handle int)
}

// RealScheduler 是生产用调度器（桩源不独自把进程吊住：不持有 WaitGroup）。
type RealScheduler struct {
	mu      sync.Mutex
	next    int
	handles map[int]*time.Timer
}

// NewRealScheduler 构造真实调度器。
func NewRealScheduler() *RealScheduler {
	return &RealScheduler{handles: map[int]*time.Timer{}}
}

// SetTimeout 登记一次延迟回调（ms 取整、负数按 0）。
func (s *RealScheduler) SetTimeout(fn func(), ms float64) int {
	s.mu.Lock()
	s.next++
	id := s.next
	s.mu.Unlock()
	delay := time.Duration(math.Max(0, jsRound(ms))) * time.Millisecond
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		s.mu.Lock()
		delete(s.handles, id)
		s.mu.Unlock()
		fn()
	})
	s.mu.Lock()
	s.handles[id] = timer
	s.mu.Unlock()
	return id
}

// ClearTimeout 取消一次登记。
func (s *RealScheduler) ClearTimeout(handle int) {
	s.mu.Lock()
	timer := s.handles[handle]
	delete(s.handles, handle)
	s.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
}

func jsRound(f float64) float64 {
	if f >= 0 {
		return math.Floor(f + 0.5)
	}
	return math.Ceil(f - 0.5)
}

// Manual 是虚拟调度器：没有任何真实等待，advance / runAll 决定何时投递
// （因此测试既能在毫秒尺度上断言节奏，又不需要 sleep）。
type Manual struct {
	mu    sync.Mutex
	next  int
	due   map[int]manualTask
	Now   float64
	order []int
}

type manualTask struct {
	fn func()
	at float64
}

// NewManual 构造虚拟调度器。
func NewManual() *Manual {
	return &Manual{due: map[int]manualTask{}}
}

// SetTimeout 登记到虚拟时钟。
func (m *Manual) SetTimeout(fn func(), ms float64) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.next++
	id := m.next
	delay := ms
	if delay < 0 {
		delay = 0
	}
	m.due[id] = manualTask{fn: fn, at: m.Now + delay}
	m.order = append(m.order, id)
	return id
}

// ClearTimeout 撤销登记。
func (m *Manual) ClearTimeout(handle int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.due, handle)
	kept := m.order[:0]
	for _, id := range m.order {
		if id != handle {
			kept = append(kept, id)
		}
	}
	m.order = kept
}

// Pending 是待执行数。
func (m *Manual) Pending() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.due)
}

// Advance 把虚拟时钟往前推，按到期顺序执行（同刻按登记顺序，保证确定性）。
func (m *Manual) Advance(ms float64) int {
	if ms < 0 {
		ms = 0
	}
	return m.runUntil(m.Now + ms)
}

// RunAll 执行所有已登记的回调（忽略剩余等待时间）。
func (m *Manual) RunAll() int {
	m.mu.Lock()
	last := m.Now
	for _, task := range m.due {
		if task.at > last {
			last = task.at
		}
	}
	m.mu.Unlock()
	return m.runUntil(last)
}

func (m *Manual) runUntil(target float64) int {
	ran := 0
	for {
		m.mu.Lock()
		type entry struct {
			id   int
			task manualTask
		}
		entries := []entry{}
		for _, id := range m.order {
			task, ok := m.due[id]
			if !ok || task.at > target {
				continue
			}
			entries = append(entries, entry{id: id, task: task})
		}
		// 到期序 = at 升序，同 at 按登记序（order 已是登记序）
		for i := 1; i < len(entries); i++ {
			for j := i; j > 0 && entries[j].task.at < entries[j-1].task.at; j-- {
				entries[j], entries[j-1] = entries[j-1], entries[j]
			}
		}
		if len(entries) == 0 {
			break
		}
		first := entries[0]
		delete(m.due, first.id)
		kept := m.order[:0]
		for _, id := range m.order {
			if id != first.id {
				kept = append(kept, id)
			}
		}
		m.order = kept
		if first.task.at > m.Now {
			m.Now = first.task.at
		}
		fn := first.task.fn
		m.mu.Unlock()
		fn()
		ran++
	}
	m.mu.Lock()
	if target > m.Now {
		m.Now = target
	}
	m.mu.Unlock()
	return ran
}

// handler 是带登记序的回调（取消订阅按 id 精确移除，对应 TS 里 Set 的 add/delete）。
type handler struct {
	id int
	fn func(*contract.Object)
}

// Context 是传给 Start 的上下文（只带引用名与开关，不带任何密钥原文，REQ-21）。
type Context struct {
	RoomRef  string
	CodeRef  string
	Seed     float64
	Enhancer struct {
		Enabled bool
		AckRisk bool
	}
	Now func() float64
}

// Emission 是一次已发出的 envelope（测试与状态端点读）。
type Emission struct {
	AtMs     int
	Role     string
	Envelope *contract.Object
}

// StubSourceOptions 是构造参数（指针字段区分「未给」与「给了 0」，对齐 TS 的 `??`）。
type StubSourceOptions struct {
	GiftCoin  *float64
	Scheduler Scheduler
	PaceScale *float64
	Note      func(role string, fields *contract.Object)
}

// StubSource 是种子驱动的确定性桩源：
// 同一个 (seed, giftCoin) + 同一个注入时钟 ⇒ 逐条一致的 envelope 序列。
type StubSource struct {
	kind      string
	available bool

	opts        StubSourceOptions
	scheduler   Scheduler
	paceScale   float64
	note        func(role string, fields *contract.Object)
	giftCoin    float64
	enhancerOn  bool
	ctx         *Context
	timeline    *Timeline
	eventH      []handler
	statusH     []handler
	eventSeq    int
	statusSeq   int
	timers      map[int]bool
	sourceSeq   int
	originTs    float64
	running     bool
	everStarted bool
	sessionEnd  bool
	emitted     []Emission
	metrics     *MetricsState
	status      *contract.Object
	skipped     int
	consumed    int
}

// NewStubSource 构造桩源（giftCoin / paceScale 缺省取契约默认值与 1）。
func NewStubSource(opts StubSourceOptions) *StubSource {
	gift := float64(contract.DefaultGiftCoin)
	if opts.GiftCoin != nil {
		gift = *opts.GiftCoin
	}
	pace := 1.0
	if opts.PaceScale != nil {
		pace = *opts.PaceScale
	}
	if opts.Scheduler == nil {
		opts.Scheduler = NewRealScheduler()
	}
	note := opts.Note
	if note == nil {
		note = func(string, *contract.Object) {}
	}
	return &StubSource{
		kind: "stub", available: true, opts: opts, scheduler: opts.Scheduler,
		paceScale: pace, note: note, giftCoin: gift,
		timers:  map[int]bool{},
		metrics: CreateMetricsState(),
		status: contract.ObjectOf(
			"kind", "stub", "state", "disconnected", "degraded", false,
			"reasonCode", "stub-not-started",
		),
	}
}

// Kind 是源种类。
func (s *StubSource) Kind() string { return s.kind }

// Available 报告通道是否可用（stub 恒真）。
func (s *StubSource) Available() bool { return s.available }

// Running 报告是否在播。
func (s *StubSource) Running() bool { return s.running }

// Seq 是源内单调序号。
func (s *StubSource) Seq() int { return s.sourceSeq }

// SessionEndSeen 报告本场是否已走到 LIVE_END。
func (s *StubSource) SessionEndSeen() bool { return s.sessionEnd }

// SkippedSteps 是停源后被跳过的步骤数（「排空计数」）。
func (s *StubSource) SkippedSteps() int { return s.skipped }

// EverStarted 报告是否至少成功启动过一次（「未配置」态与「启动失败」要能区分）。
func (s *StubSource) EverStarted() bool { return s.everStarted }

// GiftCoin 读当前阈值。
func (s *StubSource) GiftCoin() float64 { return s.giftCoin }

// SetGiftCoin 热改阈值（下限 1、截断取整）。
func (s *StubSource) SetGiftCoin(giftCoin float64) {
	if giftCoin < 1 {
		giftCoin = 1
	}
	s.giftCoin = math.Trunc(giftCoin)
}

// SetEnhancer 热改 enhancer 开关：不改时间线，只改快照口径（REQ-19）。
func (s *StubSource) SetEnhancer(enabled bool) { s.enhancerOn = enabled }

// CurrentTimeline 是当前时间线（未 Start 过时为 nil）。
func (s *StubSource) CurrentTimeline() *Timeline { return s.timeline }

// Emissions 是已发出的 envelope 副本。
func (s *StubSource) Emissions() []Emission {
	out := make([]Emission, len(s.emitted))
	copy(out, s.emitted)
	return out
}

// LastStatus 是当前链路状态副本（网关侧扩展读口，见 sources.ts 的契约缺口注释）。
func (s *StubSource) LastStatus() *contract.Object { return s.status.Clone() }

// PendingSteps 是时间线里还没走的步骤数。
func (s *StubSource) PendingSteps() int { return len(s.timers) }

// OnEvent 注册事件回调，返回取消函数（按登记序移除，与 TS 的 Set 语义等价）。
func (s *StubSource) OnEvent(h func(*contract.Object)) func() {
	s.eventSeq++
	id := s.eventSeq
	s.eventH = append(s.eventH, handler{id: id, fn: h})
	return func() {
		kept := make([]handler, 0, len(s.eventH))
		for _, item := range s.eventH {
			if item.id == id {
				continue
			}
			kept = append(kept, item)
		}
		s.eventH = kept
	}
}

// OnStatus 注册链路状态回调，返回取消函数。
func (s *StubSource) OnStatus(h func(*contract.Object)) func() {
	s.statusSeq++
	id := s.statusSeq
	s.statusH = append(s.statusH, handler{id: id, fn: h})
	return func() {
		kept := make([]handler, 0, len(s.statusH))
		for _, item := range s.statusH {
			if item.id == id {
				continue
			}
			kept = append(kept, item)
		}
		s.statusH = kept
	}
}

// Snapshot 产出 session.snapshot 用的 MetricMap（键序 = MetricKeys）。
func (s *StubSource) Snapshot() *contract.Object {
	now := s.originTs
	if s.ctx != nil && s.ctx.Now != nil {
		now = s.ctx.Now()
	}
	return s.metrics.MetricsView(now, s.enhancerOn)
}

// Start 启动（幂等：重复 start 视为重启，先收尾再排程，不抛）。
func (s *StubSource) Start(ctx Context) {
	if s.running {
		s.Stop()
	}
	given := ctx
	s.ctx = &given
	s.enhancerOn = given.Enhancer.Enabled
	s.SetGiftCoin(s.giftCoin)
	s.timeline = BuildStubTimeline(given.Seed, s.giftCoin)
	for handle := range s.timers {
		s.scheduler.ClearTimeout(handle)
	}
	s.timers = map[int]bool{}
	s.originTs = 0
	if given.Now != nil {
		s.originTs = given.Now()
	}
	s.sourceSeq = 0
	s.emitted = nil
	s.metrics = CreateMetricsState()
	s.sessionEnd = false
	s.skipped = 0
	s.running = true
	s.everStarted = true
	s.publishStatus(contract.ObjectOf(
		"kind", "stub", "state", "connected", "degraded", false,
		"reasonCode", "stub-link-up",
		"sinceTs", s.originTs, "lastEventTs", s.originTs,
	))
	s.schedule(s.timeline)
}

// Stop 主动收尾（幂等）。正常关播后的收尾不算故障；中途停掉才是降级（DEC-12）。
func (s *StubSource) Stop() {
	left := s.PendingSteps()
	for handle := range s.timers {
		s.scheduler.ClearTimeout(handle)
	}
	s.timers = map[int]bool{}
	if !s.running {
		return
	}
	s.running = false
	if left > 0 {
		s.skipped += left
	}
	now := 0.0
	if s.ctx != nil && s.ctx.Now != nil {
		now = s.ctx.Now()
	} else {
		now = s.originTs
	}
	status := contract.ObjectOf(
		"kind", "stub",
		"state", "disconnected",
		"degraded", !s.sessionEnd,
		"reasonCode", reasonCodeOf(s.sessionEnd),
		"sinceTs", now,
	)
	if s.metrics.HasLastEvent {
		status.Set("lastEventTs", contract.Num(s.metrics.LastEventTs))
	}
	s.publishStatus(status)
}

func reasonCodeOf(sessionEnded bool) string {
	if sessionEnded {
		return "stub-session-ended"
	}
	return "stub-source-stopped"
}

// Flush 立即把剩余步骤全部走完（不等待）：测试与「一键演示整场」都靠它，
// 且顺序与真实调度一致。
func (s *StubSource) Flush() int {
	if s.timeline == nil || !s.running {
		return 0
	}
	ran := 0
	for _, step := range s.timeline.Steps[s.consumed:] {
		s.consumed++
		s.runStep(step)
		ran++
	}
	for handle := range s.timers {
		s.scheduler.ClearTimeout(handle)
	}
	s.timers = map[int]bool{}
	return ran
}

func (s *StubSource) schedule(timeline *Timeline) {
	s.consumed = 0
	for index, step := range timeline.Steps {
		idx := index
		st := step
		var handle int
		handle = s.scheduler.SetTimeout(func() {
			delete(s.timers, handle)
			if idx+1 > s.consumed {
				s.consumed = idx + 1
			}
			s.runStep(st)
		}, float64(st.AtMs)*s.paceScale)
		s.timers[handle] = true
	}
}

func (s *StubSource) runStep(step Step) {
	if !s.running {
		s.skipped++
		return
	}
	at := s.originTs + float64(step.AtMs)
	if step.Kind == "status" {
		status := step.Status.Clone()
		status.Set("sinceTs", contract.Num(at))
		if s.metrics.HasLastEvent {
			status.Set("lastEventTs", contract.Num(s.metrics.LastEventTs))
		} else {
			status.Set("lastEventTs", contract.Num(at))
		}
		s.publishStatus(status)
		s.note(step.Role, contract.ObjectOf("atMs", step.AtMs))
		return
	}
	s.sourceSeq++
	envelope := contract.ToEnvelope(step.Message, float64(s.sourceSeq), at, s.kind)
	s.metrics.ReduceEvent(step.Message, ReduceOptions{GiftCoin: s.giftCoin, Now: at})
	if step.Message.Get("t").Str == "metric.live" && step.Message.Get("state").Str == "ended" {
		s.sessionEnd = true
	}
	s.emitted = append(s.emitted, Emission{AtMs: step.AtMs, Role: step.Role, Envelope: envelope})
	s.note(step.Role, contract.ObjectOf("atMs", step.AtMs, "seq", s.sourceSeq))
	handlers := make([]handler, len(s.eventH))
	copy(handlers, s.eventH)
	for _, h := range handlers {
		h.fn(envelope)
	}
}

func (s *StubSource) publishStatus(status *contract.Object) {
	s.status = status
	handlers := make([]handler, len(s.statusH))
	copy(handlers, s.statusH)
	for _, h := range handlers {
		h.fn(status)
	}
}

// Metrics 暴露状态（hub 的 lastEventTs 与快照重算要用）。
func (s *StubSource) Metrics() *MetricsState { return s.metrics }

// ScriptedEvents 只用于断言：本场次时间线的事件投影（未 Start 过时为空）。
func (s *StubSource) ScriptedEvents() []*contract.Object {
	if s.timeline == nil {
		return []*contract.Object{}
	}
	return s.timeline.TimelineEvents()
}

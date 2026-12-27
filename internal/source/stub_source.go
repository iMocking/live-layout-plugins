// 桩数据源与调度器（承接退役前的 apps/gateway/src/stub-source.ts，T-1.1 / docs/02 §3.4、§4.3 / REQ-20 / REQ-25 / DEC-7）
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
//
// RoomID / SessData 是**例外**：它们是 DEC-95 卡 A 写进本机 gitignored 文件的真值，
// 只在进程内存里流到增强链路这一处消费者（桩源不看）。二者绝不允许进 envelope、快照、
// `/status` 与日志——写盘的正是「真值不进任何外显面」这条纪律（REQ-34 / AC-A-34）。
//
// Open 是同一条例外的第二个消费者（官方通道，REQ-26）：应用级密钥、app_id 与主播身份码
// 同样只从 gitignored 的本机文件流到这一条链路，且比 SessData 更敏感（身份码可直接换一整场推流）。
// 因此接线方必须遵守：Enhancer 与 Open **互斥填充**（各源只读本自己的那一格），
// 且二者都不得被写进 envelope / 快照 / 日志（openlive 的外显一律 MaskSecret 形制）。
// GiftCoin 是礼物折算阈值（DEC-31 的 `metrics.giftCoin`），transport 每轮从生效配置塞进来；
// 零值表示「未给」，消费者按契约默认回落——不给它，注入源就只能自带一份会漂移的阈值副本。
type Context struct {
	RoomRef  string
	CodeRef  string
	RoomID   string
	SessData string
	Seed     float64
	GiftCoin float64
	Enhancer struct {
		Enabled bool
		AckRisk bool
	}
	// Open 是官方通道（`Kind == "open"`）专用格；其余通道必须当它不存在。
	Open struct {
		// CredentialRef 是 secrets 里的条目**名**（不是值）——状态面可以念它，用于核对用了哪条凭据。
		CredentialRef string
		// AppID 是开放平台项目 ID（后台「我的项目」里那枚）。它是标识符不是密钥，
		// 但按「不进跟踪件」的本机纪律处理：只从 config.local.yaml 读，绝不写进代码与文档。
		AppID int64
		// AuthCode 是主播身份码原文（2026-12-27 现网复核：长期有效直到在后台手动重置；
		// 旧记载「约 5 分钟有效」已作废）。
		AuthCode string
		// AccessKeyID / AccessKeySecret 是应用级密钥原文。
		AccessKeyID     string
		AccessKeySecret string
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

	// mu 护下面全部可变簿记（timers / consumed / emitted / metrics / status / 回调表 …）。
	//
	// 为什么必须有：RealScheduler 用 time.AfterFunc 投递，回调跑在 runtime 的定时器线程上；
	// Start / Stop / Flush / 换种又来自 HTTP 处理线程。TS 时代两者同处一枚事件循环，永不交错，
	// 移植后这层隐含前提没了——单文件形态的 auto-start 第一个撞上来：时间线首步 AtMs=0，
	// 它的 delete 与登记循环的 write 同时命中 s.timers，`fatal error: concurrent map writes`
	// 直接打死进程，且 recover 拦不住（那是 runtime throw，不是 panic）。
	//
	// 不变量：**持 mu 时绝不派发回调、绝不写日志（note）**。hub 的快照路径会反过来读源状态
	// （hub.mu → source.mu），把派发关进锁里就是自锁。
	mu sync.Mutex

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

// timerSlot 是「一次登记」与「它的回调」之间的那点共享状态。
//
// 不能只在回调里 `delete(s.timers, handle)`：0ms 步骤可能在 handle 落位之前就投递，
// 那时删的是不存在的键，登记随后又把真句柄写回去 ⇒ 幽灵驻留，PendingSteps 虚高、
// 收尾时 ClearTimeout 打空。改成两向认领：谁先跑到锁内，谁就决定这一步归谁记。
type timerSlot struct {
	handle     int
	registered bool
	fired      bool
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

// Kind 是源种类（构造后不变，不取锁）。
func (s *StubSource) Kind() string { return s.kind }

// Available 报告通道是否可用（stub 恒真，构造后不变）。
func (s *StubSource) Available() bool { return s.available }

// Running 报告是否在播。
func (s *StubSource) Running() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.running
}

// Seq 是源内单调序号。
func (s *StubSource) Seq() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sourceSeq
}

// SessionEndSeen 报告本场是否已走到 LIVE_END。
func (s *StubSource) SessionEndSeen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sessionEnd
}

// SkippedSteps 是停源后被跳过的步骤数（「排空计数」）。
func (s *StubSource) SkippedSteps() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.skipped
}

// EverStarted 报告是否至少成功启动过一次（「未配置」态与「启动失败」要能区分）。
func (s *StubSource) EverStarted() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.everStarted
}

// GiftCoin 读当前阈值。
func (s *StubSource) GiftCoin() float64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.giftCoin
}

// SetGiftCoin 热改阈值（下限 1、截断取整）。
func (s *StubSource) SetGiftCoin(giftCoin float64) {
	if giftCoin < 1 {
		giftCoin = 1
	}
	giftCoin = math.Trunc(giftCoin)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.giftCoin = giftCoin
}

// SetEnhancer 热改 enhancer 开关：不改时间线，只改快照口径（REQ-19）。
func (s *StubSource) SetEnhancer(enabled bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.enhancerOn = enabled
}

// CurrentTimeline 是当前时间线（未 Start 过时为 nil）。
func (s *StubSource) CurrentTimeline() *Timeline {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.timeline
}

// Emissions 是已发出的 envelope 副本。
func (s *StubSource) Emissions() []Emission {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Emission, len(s.emitted))
	copy(out, s.emitted)
	return out
}

// LastStatus 是当前链路状态副本（网关侧扩展读口，见 sources.ts 的契约缺口注释）。
func (s *StubSource) LastStatus() *contract.Object {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status.Clone()
}

// PendingSteps 是时间线里还没走的步骤数。
func (s *StubSource) PendingSteps() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.timers)
}

// OnEvent 注册事件回调，返回取消函数（按登记序移除，与 TS 的 Set 语义等价）。
func (s *StubSource) OnEvent(h func(*contract.Object)) func() {
	s.mu.Lock()
	s.eventSeq++
	id := s.eventSeq
	s.eventH = append(s.eventH, handler{id: id, fn: h})
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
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
	s.mu.Lock()
	s.statusSeq++
	id := s.statusSeq
	s.statusH = append(s.statusH, handler{id: id, fn: h})
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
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
//
// ctx.Now 在锁**外**取：它是网关注入的时钟接缝，将来可能落到带自己那把锁的读数面，
// 把外部调用夹在 source.mu 里就等于新造一条锁序。
func (s *StubSource) Snapshot() *contract.Object {
	s.mu.Lock()
	originTs, enhancerOn, metrics := s.originTs, s.enhancerOn, s.metrics
	clock := (*Context)(nil)
	if s.ctx != nil {
		clone := *s.ctx
		clock = &clone
	}
	s.mu.Unlock()
	now := originTs
	if clock != nil && clock.Now != nil {
		now = clock.Now()
	}
	return metrics.MetricsView(now, enhancerOn)
}

// Start 启动（幂等：重复 start 视为重启，先收尾再排程，不抛）。
func (s *StubSource) Start(ctx Context) {
	if s.Running() {
		s.Stop()
	}
	given := ctx

	s.mu.Lock()
	s.ctx = &given
	s.enhancerOn = given.Enhancer.Enabled
	// 原实现这里是 s.SetGiftCoin(s.giftCoin)：同一套夹紧 + 取整，但持锁时不可再调公开方法。
	if s.giftCoin < 1 {
		s.giftCoin = 1
	}
	s.giftCoin = math.Trunc(s.giftCoin)
	s.timeline = BuildStubTimeline(given.Seed, s.giftCoin)
	handles := make([]int, 0, len(s.timers))
	for handle := range s.timers {
		handles = append(handles, handle)
	}
	s.timers = map[int]bool{}
	originTs := 0.0
	if given.Now != nil {
		originTs = given.Now()
	}
	s.originTs = originTs
	s.sourceSeq = 0
	s.emitted = nil
	s.metrics = CreateMetricsState()
	s.sessionEnd = false
	s.skipped = 0
	s.running = true
	s.everStarted = true
	status := contract.ObjectOf(
		"kind", "stub", "state", "connected", "degraded", false,
		"reasonCode", "stub-link-up",
		"sinceTs", s.originTs, "lastEventTs", s.originTs,
	)
	s.status = status
	handlers := append([]handler(nil), s.statusH...)
	timeline := s.timeline
	s.mu.Unlock()

	// 锁外两件事：取消旧定时器（调度器另有自己的锁）、派发回调（不变量见 mu 注释）。
	for _, handle := range handles {
		s.scheduler.ClearTimeout(handle)
	}
	for _, h := range handlers {
		h.fn(status)
	}
	s.schedule(timeline)
}

// Stop 主动收尾（幂等）。正常关播后的收尾不算故障；中途停掉才是降级（DEC-12）。
func (s *StubSource) Stop() {
	s.mu.Lock()
	left := len(s.timers)
	handles := make([]int, 0, left)
	for handle := range s.timers {
		handles = append(handles, handle)
	}
	s.timers = map[int]bool{}
	// 时钟读数留在锁内：ctx.Now 是纯取值接缝（transport 注入的 time 读数），不会回读源状态，
	// 与「回调/note 一律锁外」那条不变量不同轴——那条防的是 hub 反向拿 source.mu。
	clock := s.ctx
	originTs := s.originTs
	if !s.running {
		s.mu.Unlock()
		for _, handle := range handles {
			s.scheduler.ClearTimeout(handle)
		}
		return
	}
	s.running = false
	if left > 0 {
		s.skipped += left
	}
	now := originTs
	if clock != nil && clock.Now != nil {
		now = clock.Now()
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
	s.status = status
	handlers := append([]handler(nil), s.statusH...)
	s.mu.Unlock()

	for _, handle := range handles {
		s.scheduler.ClearTimeout(handle)
	}
	for _, h := range handlers {
		h.fn(status)
	}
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
	s.mu.Lock()
	if s.timeline == nil || !s.running {
		s.mu.Unlock()
		return 0
	}
	steps := s.timeline.Steps
	s.mu.Unlock()

	ran := 0
	for {
		s.mu.Lock()
		if !s.running || s.consumed >= len(steps) {
			handles := make([]int, 0, len(s.timers))
			for handle := range s.timers {
				handles = append(handles, handle)
			}
			s.timers = map[int]bool{}
			s.mu.Unlock()
			for _, handle := range handles {
				s.scheduler.ClearTimeout(handle)
			}
			return ran
		}
		step := steps[s.consumed]
		s.consumed++
		s.mu.Unlock()
		// 逐步出锁：runStep 自己取锁，且要在锁外派发——整场持锁会让 hub 的快照路径自锁。
		s.runStep(step)
		ran++
	}
}

func (s *StubSource) schedule(timeline *Timeline) {
	s.mu.Lock()
	s.consumed = 0
	s.mu.Unlock()
	for index, step := range timeline.Steps {
		idx, st := index, step
		slot := &timerSlot{}
		handle := s.scheduler.SetTimeout(func() {
			s.onScheduledStep(slot, idx, st)
		}, float64(st.AtMs)*s.paceScale)
		s.mu.Lock()
		if !slot.fired {
			slot.handle = handle
			slot.registered = true
			s.timers[handle] = true
		}
		s.mu.Unlock()
	}
}

// onScheduledStep 是定时器线程上的入口：簿记在锁内改完，派发留到锁外。
func (s *StubSource) onScheduledStep(slot *timerSlot, idx int, st Step) {
	s.mu.Lock()
	slot.fired = true
	if slot.registered {
		delete(s.timers, slot.handle)
	}
	if idx+1 > s.consumed {
		s.consumed = idx + 1
	}
	s.mu.Unlock()
	s.runStep(st)
}

// stepDispatch 是一次步骤的状态迁移结果：字段已在锁内改完，剩下的派发都在锁外。
type stepDispatch struct {
	handlers []handler
	payload  *contract.Object
	role     string
	note     *contract.Object
	status   bool
}

// applyStep 在锁内走完一步的状态迁移；ok=false 表示源已停（只累加 skipped）。
func (s *StubSource) applyStep(step Step) (stepDispatch, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.running {
		s.skipped++
		return stepDispatch{}, false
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
		s.status = status
		return stepDispatch{
			handlers: append([]handler(nil), s.statusH...),
			payload:  status,
			role:     step.Role,
			note:     contract.ObjectOf("atMs", step.AtMs),
			status:   true,
		}, true
	}
	s.sourceSeq++
	envelope := contract.ToEnvelope(step.Message, float64(s.sourceSeq), at, s.kind)
	s.metrics.ReduceEvent(step.Message, ReduceOptions{GiftCoin: s.giftCoin, Now: at})
	if step.Message.Get("t").Str == "metric.live" && step.Message.Get("state").Str == "ended" {
		s.sessionEnd = true
	}
	s.emitted = append(s.emitted, Emission{AtMs: step.AtMs, Role: step.Role, Envelope: envelope})
	return stepDispatch{
		handlers: append([]handler(nil), s.eventH...),
		payload:  envelope,
		role:     step.Role,
		note:     contract.ObjectOf("atMs", step.AtMs, "seq", s.sourceSeq),
	}, true
}

func (s *StubSource) runStep(step Step) {
	d, ok := s.applyStep(step)
	if !ok {
		return
	}
	// 两个分支的先后照旧：状态步先回调后记日志，事件步先记日志后回调。
	if d.status {
		for _, h := range d.handlers {
			h.fn(d.payload)
		}
		s.note(d.role, d.note)
		return
	}
	s.note(d.role, d.note)
	for _, h := range d.handlers {
		h.fn(d.payload)
	}
}

// Metrics 暴露状态（hub 的 lastEventTs 与快照重算要用）。
//
// 返回的是指针，Start 会整枚换掉它：跨线程长期持有者应改走 Snapshot()。
func (s *StubSource) Metrics() *MetricsState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.metrics
}

// ScriptedEvents 只用于断言：本场次时间线的事件投影（未 Start 过时为空）。
func (s *StubSource) ScriptedEvents() []*contract.Object {
	s.mu.Lock()
	timeline := s.timeline
	s.mu.Unlock()
	if timeline == nil {
		return []*contract.Object{}
	}
	return timeline.TimelineEvents()
}

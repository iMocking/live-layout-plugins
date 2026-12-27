// 数据源注册表（承接退役前的 apps/gateway/src/sources.ts，T-1.2 / T-3.1 / docs/02 §3.4 / REQ-20 / REQ-26 / DEC-7）
//
// 本批只有 stub 是真实现。open / enhancer 返回**占位源**：满足接口全部签名，
// 但 available === false 且一发不出事件，于是「切到尚未交付的通道」表现为可读状态而不是崩溃。
//
// Source 接口 = RoomEventSource + lastStatus()（契约缺口：共享包只有 snapshot()，
// 而状态端点与 session.snapshot 都必须能报告链路；TS 侧在网关层加扩展，Go 侧照搬该决定）。
package source

import (
	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// Source 是网关用的数据源接口（带 lastStatus 的扩展面）。
type Source interface {
	Kind() string
	Available() bool
	Start(ctx Context)
	Stop()
	OnEvent(h func(*contract.Object)) func()
	OnStatus(h func(*contract.Object)) func()
	Snapshot() *contract.Object
	LastStatus() *contract.Object
}

// ImplNamed 是注入源自报实现名的窄可选接口（DEC-96 Q1 = A 档：注册表只认接缝，
// 不认识 enhancer 是谁，因此实现名由注入方自己念出来给 `/status` 的 source.built 面）。
type ImplNamed interface{ Implementation() string }

// UnavailableSource 是占位源：available=false 是状态，不是错误（REQ-26 / T-3.6）。
type UnavailableSource struct {
	kind       string
	reasonCode string
	detail     string

	handlers   []handler
	handlerSeq int
	stopped    bool
	status     *contract.Object
}

// NewUnavailableSource 构造占位源（初始即 unconfigured，非降级）。
func NewUnavailableSource(kind, reasonCode, detail string) *UnavailableSource {
	return &UnavailableSource{
		kind: kind, reasonCode: reasonCode, detail: detail, stopped: true,
		status: contract.ObjectOf(
			"kind", kind, "state", "unconfigured", "degraded", false,
			"reasonCode", reasonCode,
		),
	}
}

// Kind 是通道种类。
func (s *UnavailableSource) Kind() string { return s.kind }

// Available 恒假（这是状态而不是错误）。
func (s *UnavailableSource) Available() bool { return false }

// Detail 是可读原因（状态端点与 ops 界面显示用，不进 envelope）。
func (s *UnavailableSource) Detail() string { return s.detail }

// ReasonCode 是不就绪理由码。
func (s *UnavailableSource) ReasonCode() string { return s.reasonCode }

// Start 只把状态补上时刻，不改口径（通道仍未就绪）。
func (s *UnavailableSource) Start(ctx Context) {
	s.stopped = false
	now := 0.0
	if ctx.Now != nil {
		now = ctx.Now()
	}
	s.publish(contract.ObjectOf(
		"kind", s.kind, "state", "unconfigured", "degraded", false,
		"reasonCode", s.reasonCode, "sinceTs", contract.Num(now),
	))
}

// Stop 收尾（幂等）：已停过就直接返回，不再发第二条状态。
func (s *UnavailableSource) Stop() {
	if s.stopped {
		return
	}
	s.stopped = true
	status := s.status.Clone()
	status.Set("state", contract.Str("disconnected"))
	status.Set("degraded", contract.Bool(true))
	s.publish(status)
}

// OnEvent 占位源没有事件：注册即空操作。
func (s *UnavailableSource) OnEvent(_ func(*contract.Object)) func() { return func() {} }

// OnStatus 注册链路状态回调。
func (s *UnavailableSource) OnStatus(h func(*contract.Object)) func() {
	s.handlerSeq++
	id := s.handlerSeq
	s.handlers = append(s.handlers, handler{id: id, fn: h})
	return func() {
		kept := make([]handler, 0, len(s.handlers))
		for _, item := range s.handlers {
			if item.id == id {
				continue
			}
			kept = append(kept, item)
		}
		s.handlers = kept
	}
}

// Snapshot 是空指标图（键序仍是契约序，值全为 null）。
func (s *UnavailableSource) Snapshot() *contract.Object { return contract.EmptyMetricMap() }

// LastStatus 是当前链路状态副本。
func (s *UnavailableSource) LastStatus() *contract.Object { return s.status.Clone() }

func (s *UnavailableSource) publish(status *contract.Object) {
	s.status = status
	handlers := make([]handler, len(s.handlers))
	copy(handlers, s.handlers)
	for _, h := range handlers {
		h.fn(status)
	}
}

// PlaceholderFor 是通道未就绪时的可读原因。**它只在工厂没接线时出现**（注册表被别的构造方
// 建起来、或该通道被构建门摘除），不是「通道正常但没连上」——后者由真实源的 disconnected /
// degraded 状态表达，两者在 ops 上必须是两种念法。
func PlaceholderFor(kind string) *UnavailableSource {
	if kind == "open" {
		return NewUnavailableSource(
			"open",
			"source-not-ready",
			"官方通道未接线（注册表没有 OpenFactory）；已接线的实现是 internal/openlive，需 access_key/access_secret 与已建项目（REQ-26）",
		)
	}
	return NewUnavailableSource(
		"enhancer",
		"source-disabled",
		"非官方增强在 M3（T-3.7）交付，且出厂默认关闭：需 enabled 与 ackRisk 同时为 true（REQ-19 / DEC-11）",
	)
}

// RegistryOptions 是注册表参数（GiftCoin 每轮热改都要生效，故存指针）。
type RegistryOptions struct {
	GiftCoin  *float64
	Scheduler Scheduler
	PaceScale *float64
	Note      func(role string, fields *contract.Object)
	// EnhancerFactory 造非官方增强通道的实例（DEC-96 Q1 = A 档：本包**不认识** enhancer 是谁，
	// 只认这个接缝）。nil ⇒ enhancer 仍走占位源，于是删掉 internal/enhancer 后注册表照旧编译。
	// 每次调用要返回同一实例（注册表按通道缓存），因此工厂本身应当是闭包持有的单例。
	EnhancerFactory func() Source
	// OpenFactory 造官方直播开放平台通道的实例（T-3.3～T-3.6 接线点）。与 EnhancerFactory
	// 同形制：本包**不认识** openlive 是谁，只认这个接缝，于是删掉 internal/openlive 后
	// 注册表仍编译、仍给 `open` 通道返回占位源（source-not-ready）。
	// 每次调用要返回同一实例（注册表按通道缓存），因此工厂本身应当是闭包持有的单例。
	OpenFactory func() Source
}

// SourceRegistry 按通道惰性建实例，并保证阈值热改覆盖到已建实例。
type SourceRegistry struct {
	opts      *RegistryOptions
	scheduler Scheduler
	cache     map[string]Source
	order     []string
	current   string
}

// NewSourceRegistry 构造注册表（缺省：阈值取契约默认、调度器取真实定时器）。
func NewSourceRegistry(opts *RegistryOptions) *SourceRegistry {
	if opts == nil {
		opts = &RegistryOptions{}
	}
	sched := opts.Scheduler
	if sched == nil {
		sched = NewRealScheduler()
	}
	return &SourceRegistry{
		opts: opts, scheduler: sched,
		cache: map[string]Source{}, current: "stub",
	}
}

// GiftCoin 读当前阈值（未给时取契约默认）。
func (r *SourceRegistry) GiftCoin() float64 {
	if r.opts.GiftCoin != nil {
		return *r.opts.GiftCoin
	}
	return float64(contract.DefaultGiftCoin)
}

// Kind 是当前通道。
func (r *SourceRegistry) Kind() string { return r.current }

// Current 是当前源的实例。
func (r *SourceRegistry) Current() Source { return r.Get(r.current) }

// SetGiftCoin 热改阈值：更新口径并下推到已建的桩源实例。
func (r *SourceRegistry) SetGiftCoin(giftCoin float64) {
	r.opts.GiftCoin = &giftCoin
	for _, src := range r.cache {
		if stub, ok := src.(*StubSource); ok {
			stub.SetGiftCoin(giftCoin)
		}
	}
}

// SetEnhancer 热改 enhancer 开关：不重放时间线，只改快照口径（REQ-19）。
func (r *SourceRegistry) SetEnhancer(enabled bool) {
	for _, src := range r.cache {
		if stub, ok := src.(*StubSource); ok {
			stub.SetEnhancer(enabled)
		}
	}
}

// factoryFor 按通道取注入的工厂（未接线 ⇒ nil，于是该通道落回占位源）。
// stub 不在这里：它由本包自己实现，没有「换一份实现」的形态。
func (r *SourceRegistry) factoryFor(kind string) func() Source {
	switch kind {
	case "enhancer":
		return r.opts.EnhancerFactory
	case "open":
		return r.opts.OpenFactory
	default:
		return nil
	}
}

// Get 取（并惰性建）某通道的实现。命中缓存时仍要把阈值同步进去，
// 否则热改之后再取旧实例会带着旧口径。
func (r *SourceRegistry) Get(kind string) Source {
	if hit, ok := r.cache[kind]; ok {
		if stub, ok := hit.(*StubSource); ok {
			stub.SetGiftCoin(r.GiftCoin())
		}
		return hit
	}
	var made Source
	if kind == "stub" {
		gift := r.GiftCoin()
		made = NewStubSource(StubSourceOptions{
			GiftCoin:  &gift,
			Scheduler: r.scheduler,
			PaceScale: r.opts.PaceScale,
			Note:      r.opts.Note,
		})
	} else if factory := r.factoryFor(kind); factory != nil {
		made = factory()
		if made == nil {
			made = PlaceholderFor(kind)
		}
	} else {
		made = PlaceholderFor(kind)
	}
	r.cache[kind] = made
	r.order = append(r.order, kind)
	return made
}

// Use 切换当前源：先优雅收尾旧源（未建过则 previous 为 nil），调用方负责 start。
func (r *SourceRegistry) Use(kind string) (Source, Source) {
	var previous Source
	if r.current != kind {
		if hit, ok := r.cache[r.current]; ok {
			previous = hit
		}
	}
	if previous != nil {
		previous.Stop()
	}
	r.current = kind
	return r.Get(kind), previous
}

// Built 是已建实例的清单（状态端点用；不暴露 handler 集合，按登记序返回）。
func (r *SourceRegistry) Built() []*contract.Object {
	out := []*contract.Object{}
	for _, kind := range r.order {
		src := r.cache[kind]
		impl := "UnavailableSource"
		switch src.(type) {
		case *StubSource:
			impl = "StubSource"
		case *UnavailableSource:
			impl = "UnavailableSource"
		default:
			if named, ok := src.(ImplNamed); ok {
				impl = named.Implementation()
			} else {
				impl = "InjectedSource"
			}
		}
		out = append(out, contract.ObjectOf(
			"kind", src.Kind(),
			"available", src.Available(),
			"implementation", impl,
		))
	}
	return out
}

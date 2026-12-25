// 网关侧指标累加器（承接退役前的 apps/gateway/src/metrics-view.ts，T-1.1 / T-1.2 / REQ-9 / REQ-11 / REQ-14）
//
// contract.ApplyEventToMetrics 覆盖了点赞、上舰、新关注、Super Chat、翻牌文本，
// 但**不覆盖** giftQualifiedCount（需要阈值）与 liveDuration（需要时钟）——
// 这两项在这里补，其余一律委托给契约层，不复制判定逻辑。
//
// 无值一律是 null（渲染层据此画 em dash，REQ-14），**绝不写 0 占位**。
package source

import (
	"math"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// MetricsState 是指标累加状态。
type MetricsState struct {
	Map           *contract.Object
	StartedTs     float64
	HasStartedTs  bool
	EndedTs       float64
	HasEndedTs    bool
	LastEventTs   float64
	HasLastEvent  bool
	QualifiedGift int
	GiftTotal     int
}

// CreateMetricsState 是空状态（map 的键序 = MetricKeys 契约序，十项全在场、值全为 null）。
func CreateMetricsState() *MetricsState {
	return &MetricsState{Map: contract.EmptyMetricMap()}
}

// ReduceOptions 是 reduce 的注入参数（阈值 + 时刻）。
type ReduceOptions struct {
	GiftCoin float64
	Now      float64
}

// ReduceEvent 把一条事件并进状态（就地更新，与 TS 同形制）。
func (s *MetricsState) ReduceEvent(event *contract.Object, opts ReduceOptions) {
	s.Map = contract.ApplyEventToMetrics(s.Map, event)
	s.LastEventTs = opts.Now
	s.HasLastEvent = true
	switch event.Get("t").Str {
	case "event.gift":
		s.GiftTotal++
		if contract.IsGiftQualified(event, opts.GiftCoin) {
			s.QualifiedGift++
		}
	case "metric.live":
		if event.Get("state").Str == "started" {
			s.StartedTs = opts.Now
			s.HasStartedTs = true
			s.HasEndedTs = false
		} else {
			s.EndedTs = opts.Now
			s.HasEndedTs = true
		}
	}
}

// LiveDurationSeconds 是场次进行秒数：未开播 → null（不是 0），关播后冻结在关播时刻。
func (s *MetricsState) LiveDurationSeconds(now float64) (float64, bool) {
	if !s.HasStartedTs {
		return 0, false
	}
	end := now
	if s.HasEndedTs {
		end = s.EndedTs
	}
	seconds := math.Floor((end - s.StartedTs) / 1000)
	if seconds < 0 {
		seconds = 0
	}
	return seconds, true
}

// MetricsView 产出快照用的 MetricMap（键序沿用状态里的 map，缺省补 null）。
//
// enhancerEnabled 缺省为 false（REQ-19 的「默认关」）：桩源照样发 metric.extended，
// 但它进不进快照由这个开关决定；关闭时三项显式回 null 而不是残留旧值。
func (s *MetricsState) MetricsView(now float64, enhancerEnabled bool) *contract.Object {
	out := s.Map.Clone()
	out.Set("giftQualifiedCount", contract.Int(s.QualifiedGift))
	if seconds, ok := s.LiveDurationSeconds(now); ok {
		out.Set("liveDuration", contract.Num(seconds))
	} else {
		out.Set("liveDuration", contract.Null())
	}
	if !enhancerEnabled {
		for _, key := range contract.EnhancerOnlyKeys() {
			out.Set(key, contract.Null())
		}
	}
	return out
}

// RebuildMetrics 从一组事件重建指标（重放 / 阈值热改后重算用）。
func RebuildMetrics(items []struct {
	Event *contract.Object
	AtMs  float64
}, giftCoin, originTs, now float64) *MetricsState {
	state := CreateMetricsState()
	for _, item := range items {
		state.ReduceEvent(item.Event, ReduceOptions{GiftCoin: giftCoin, Now: originTs + item.AtMs})
	}
	return state
}

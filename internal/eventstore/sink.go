// 写入路径（§5.7）：有界队列 + 永不阻塞 Enqueue + 批写 worker
package eventstore

import (
	"math"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// Enqueue 接收一条事件信封：永不阻塞（队列满即丢并计数）。
// 非事件型、类别开关关闭的事件静默忽略（不算 dropped）。
func (s *Store) Enqueue(envelope *contract.Object) {
	if s == nil || envelope == nil || !s.accepting.Load() {
		return
	}
	typVal := envelope.Get("type")
	if !typVal.IsString() || !contract.IsEventType(typVal.Str) {
		return
	}
	if !s.cfg.Categories.Allows(typVal.Str) {
		return
	}
	row := rowFromEnvelope(envelope, typVal.Str, s.now())
	if row == nil {
		return
	}
	row.SessionID = s.currentSessionID()

	s.queueMu.RLock()
	if s.queueClosed || s.queue == nil {
		s.queueMu.RUnlock()
		return
	}
	select {
	case s.queue <- *row:
	default:
		n := s.dropped.Add(1)
		if n == 1 || n%100 == 0 {
			s.warnDrop(n)
		}
	}
	s.queueMu.RUnlock()
}

func rowFromEnvelope(envelope *contract.Object, typ string, receivedAt int64) *Event {
	payloadVal := envelope.Get("payload")
	payloadObj := payloadVal.ObjOrNil()
	if payloadObj == nil {
		return nil
	}
	payload := payloadVal
	row := &Event{
		Seq:        int64FromValue(envelope.Get("seq")),
		Ts:         int64FromValue(envelope.Get("ts")),
		ReceivedAt: receivedAt,
		Type:       typ,
		Payload:    contract.Encode(payload),
		Text:       textFor(typ, payloadObj),
	}
	if actor := payloadObj.Get("actor").ObjOrNil(); actor != nil {
		if v := actor.Get("openId"); v.IsString() {
			row.ActorOpenID = v.Str
		}
		if v := actor.Get("uid"); v.IsFiniteNumber() {
			uid := int64FromValue(v)
			row.ActorUID = &uid
		}
		if v := actor.Get("nickname"); v.IsString() {
			row.ActorNickname = v.Str
		}
	}
	return row
}

func int64FromValue(v *contract.Value) int64 {
	if v == nil || !v.IsFiniteNumber() {
		return 0
	}
	if math.IsNaN(v.Num) || math.IsInf(v.Num, 0) {
		return 0
	}
	return int64(v.Num)
}

// textFor 实现统一规则：payload.text 非空字符串取它；否则 event.guard 取 tier；其余 ""。
func textFor(typ string, payload *contract.Object) string {
	if v := payload.Get("text"); v.IsString() && v.Str != "" {
		return v.Str
	}
	if typ == "event.guard" {
		if v := payload.Get("tier"); v.IsString() {
			return v.Str
		}
	}
	return ""
}

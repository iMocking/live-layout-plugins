// 归一化事件、控制类消息与事件校验（对应 packages/shared/src/events.ts）
//
// 归属：两端各有一份需同源。上屏分档是**许可名单**（5 枚，DEC-96 甲 之后含 chat.raw）；
// 那份非上屏表只是 TS 契约测试
// 的断言名单，二者之和 10 ≠ 11，差的是 `event.sc`（规格 §3.3 末）⇒ Go 侧不得把 6 项表
// 当禁集反向使用，否则 `event.sc` 会静默进观众可见层。
package contract

import "regexp"

// EventTypes 是十一型归一化事件的名单（顺序 = 契约顺序）。
var EventTypes = []string{
	"event.guard",
	"event.gift",
	"event.follow",
	"event.sc",
	"chat.raw",
	"chat.cmd",
	"enter.note",
	"metric.like",
	"metric.live",
	"metric.extended",
	"pin.ask",
}

// OverlayEventTypes 是观众可见层事件流允许的五类（REQ-10 / DEC-3 / DEC-96 甲）——唯一的上屏判据。
// 第五枚 `chat.raw` 是 2026-12-25 的改判：增强链路要能把普通弹幕滚进观众画面，代价是上屏面
// 自此承载未经人工审核的观众内容，REQ-17 的名单因此必须有真实强制点（DEC-96 §10.2 的 E0）。
var OverlayEventTypes = []string{
	"event.guard",
	"event.gift",
	"event.follow",
	"pin.ask",
	"chat.raw",
}

// NonOverlayEventTypes 是 TS 契约测试用作断言的五枚（**不是**运行期禁集，见文件头）。
var NonOverlayEventTypes = []string{
	"chat.cmd",
	"enter.note",
	"metric.like",
	"metric.live",
	"metric.extended",
}

// ControlTypes 是十七型控制类消息（docs/02 §3.1 + DEC-51 三型 + DEC-64 两型 + DEC-88 两型 + DEC-95 两型 + DEC-92 两型）。
var ControlTypes = []string{
	"session.hello",
	"session.snapshot",
	"session.end",
	"link.status",
	"config.apply",
	"action.pin",
	"rundown.save",
	"rundown.state",
	"filter.append",
	"theme.save",
	"theme.state",
	"storage.save",
	"storage.state",
	"secrets.set",
	"secrets.state",
	"config.save",
	"config.state",
}

// WireTypes 是线上 type 全集（事件 + 控制 = 28）；未知 type 必须被静默忽略（REQ-13 / REQ-24）。
var WireTypes = append(append([]string{}, EventTypes...), ControlTypes...)

// IsKnownWireType 判定 type 是否在线上全集内。
func IsKnownWireType(v *Value) bool { return v.IsString() && ContainsAny(WireTypes, v.Str) }

// IsOverlayEventType 是 REQ-10 的单一上屏判定点（许可名单）。
func IsOverlayEventType(t string) bool { return ContainsAny(OverlayEventTypes, t) }

// IsControlType 判定控制类。
func IsControlType(t string) bool { return ContainsAny(ControlTypes, t) }

// IsEventType 判定事件类。
func IsEventType(t string) bool { return ContainsAny(EventTypes, t) }

// ExtendedMetricKeys 是 metric.extended 允许的 key（REQ-19）。
var ExtendedMetricKeys = []string{"watched", "online", "fans"}

// IsExtendedMetricKey 判定扩展指标键。
func IsExtendedMetricKey(v *Value) bool {
	return v.IsString() && ContainsAny(ExtendedMetricKeys, v.Str)
}

// DefaultGiftCoin 是 REQ-11 的礼物阈值默认值；TS 侧唯一声明处在 events.ts（观众可见层也要读）。
const DefaultGiftCoin = 5000

// RundownTimePatternSource 是 `RundownTimePattern` 的源码串（契约件里记的就是这一枚字面）。
const RundownTimePatternSource = `^([01]\d|2[0-3]):[0-5]\d$`

// RundownTimeHint 是形制提示文案（逐字）。
const RundownTimeHint = "时间须写成 HH:MM（24 小时制，两位小时），例如 20:30"

var rundownTimeRe = regexp.MustCompile(RundownTimePatternSource)

// IsRundownTime 是校验点与界面侧输入约束共用的同一个谓词。
func IsRundownTime(value string) bool { return rundownTimeRe.MatchString(value) }

// 解析被拒时的原因码全集（四枚，规格 §3.3）。
const (
	IgnoreUnknownType = "unknown-type"
	IgnoreMalformed   = "malformed"
	IgnoreBadActor    = "bad-actor"
	IgnoreBadMetric   = "bad-metric-key"
)

// ParseActor 宽松解析 Actor：openId 必填，uid / nickname / face 可缺省，多余键整体丢弃（REQ-35）。
// 返回 (actor, "") 表示成功；失败时第二个返回值是逐字文案（对应 TS 的 result.error）。
func ParseActor(raw *Value) (*Object, string) {
	if raw == nil || (!raw.IsObjectLike()) {
		return nil, "actor 必须是对象"
	}
	obj := raw.Obj
	openID, ok := obj.Get("openId").Text()
	if !ok || openID == "" {
		return nil, "actor.openId 必填（规范字段）"
	}
	actor := NewObject()
	actor.Set("openId", Str(openID))
	if v := obj.Get("uid"); v.IsFiniteNumber() {
		actor.Set("uid", Num(v.Num))
	}
	if v := obj.Get("nickname"); v.IsString() {
		actor.Set("nickname", Str(v.Str))
	}
	if v := obj.Get("face"); v.IsString() {
		actor.Set("face", Str(v.Str))
	}
	return actor, ""
}

// EventParseResult 是 ParseNormalized 的返回形制（对应 NormalizedParseResult）。
type EventParseResult struct {
	Event   *Object
	Ignored string
	Detail  string
}

// OK 报告是否解析成功。
func (r EventParseResult) OK() bool { return r.Event != nil }

// ParseNormalized 校验一条归一化事件；未知 t 与结构不完整都返回被拒原因，绝不抛错
// （REQ-24 / DEC-12 的「忽略并保持可用」）。返回的事件对象键序 = TS 字面量声明序。
func ParseNormalized(raw *Value) EventParseResult {
	if raw == nil || (!raw.IsObjectLike()) || raw.IsArray() {
		return EventParseResult{Ignored: IgnoreMalformed, Detail: "事件必须是对象"}
	}
	obj := raw.Obj
	tVal := obj.Get("t")
	t, tOK := tVal.Text()
	if !tOK || JsLen(t) == 0 || !ContainsAny(EventTypes, t) {
		return EventParseResult{Ignored: IgnoreUnknownType, Detail: "未知事件类型 " + JsString(tVal)}
	}

	requireActor := t == "event.guard" || t == "event.follow" || t == "event.sc" ||
		t == "pin.ask" || t == "enter.note" || t == "chat.raw" || t == "chat.cmd"
	var actor *Object
	if requireActor {
		parsed, errMsg := ParseActor(obj.Get("actor"))
		if errMsg != "" {
			return EventParseResult{Ignored: IgnoreBadActor, Detail: errMsg}
		}
		actor = parsed
	}

	fail := func(code, detail string) EventParseResult {
		return EventParseResult{Ignored: code, Detail: detail}
	}

	switch t {
	case "event.guard":
		tierVal := obj.Get("tier")
		if !tierVal.IsNonEmptyString() {
			return fail(IgnoreMalformed, "tier")
		}
		ev := NewObject().Set("t", Str(t)).Set("actor", ObjectValue(actor)).Set("tier", Str(tierVal.Str))
		if v := obj.Get("months"); v.IsNumber() {
			ev.Set("months", Num(v.Num))
		}
		if v := obj.Get("text"); v.IsString() {
			ev.Set("text", Str(v.Str))
		}
		return EventParseResult{Event: ev}
	case "event.gift":
		giftName := obj.Get("giftName")
		if !giftName.IsNonEmptyString() {
			return fail(IgnoreMalformed, "giftName")
		}
		coin, coinOK := obj.Get("coinValue").Number()
		count, countOK := obj.Get("count").Number()
		if !coinOK || !countOK {
			return fail(IgnoreMalformed, "coinValue/count")
		}
		// TS 的 requireActor **不含** event.gift ⇒ 那里 `actor` 是 undefined，
		// 对象字面量把键写出来了但值是 undefined，JSON.stringify 之后线上不可见。
		// Go 侧因此**不写这个键**（写了就成了 `"actor":{}` / `"actor":null`，与契约不同形制）。
		ev := NewObject().
			Set("t", Str(t)).
			Set("giftName", Str(giftName.Str)).
			Set("coinValue", Num(coin)).
			Set("count", Num(count))
		return EventParseResult{Event: ev}
	case "event.follow":
		return EventParseResult{Event: NewObject().Set("t", Str(t)).Set("actor", ObjectValue(actor))}
	case "event.sc":
		amount, amountOK := obj.Get("amount").Number()
		text, textOK := obj.Get("text").Text()
		if !amountOK || !textOK {
			return fail(IgnoreMalformed, "amount/text")
		}
		return EventParseResult{Event: NewObject().
			Set("t", Str(t)).
			Set("actor", ObjectValue(actor)).
			Set("amount", Num(amount)).
			Set("text", Str(text))}
	case "chat.raw":
		text, textOK := obj.Get("text").Text()
		if !textOK {
			return fail(IgnoreMalformed, "text")
		}
		origin := "open"
		if v := obj.Get("origin"); v.IsString() && v.Str == "unofficial" {
			origin = "unofficial"
		}
		return EventParseResult{Event: NewObject().
			Set("t", Str(t)).
			Set("actor", ObjectValue(actor)).
			Set("text", Str(text)).
			Set("origin", Str(origin))}
	case "chat.cmd":
		text, textOK := obj.Get("text").Text()
		if !textOK {
			return fail(IgnoreMalformed, "text")
		}
		return EventParseResult{Event: NewObject().
			Set("t", Str(t)).
			Set("actor", ObjectValue(actor)).
			Set("text", Str(text))}
	case "enter.note":
		return EventParseResult{Event: NewObject().Set("t", Str(t)).Set("actor", ObjectValue(actor))}
	case "metric.like":
		total, ok := obj.Get("total").Number()
		if !ok {
			return fail(IgnoreMalformed, "total")
		}
		return EventParseResult{Event: NewObject().Set("t", Str(t)).Set("total", Num(total))}
	case "metric.live":
		state := obj.Get("state")
		if !state.IsString() || (state.Str != "started" && state.Str != "ended") {
			return fail(IgnoreMalformed, "state")
		}
		return EventParseResult{Event: NewObject().Set("t", Str(t)).Set("state", Str(state.Str))}
	case "metric.extended":
		key := obj.Get("key")
		if !IsExtendedMetricKey(key) {
			return fail(IgnoreBadMetric, "extended key "+JsString(key))
		}
		value, ok := obj.Get("value").Number()
		if !ok {
			return fail(IgnoreMalformed, "value")
		}
		return EventParseResult{Event: NewObject().
			Set("t", Str(t)).
			Set("key", Str(key.Str)).
			Set("value", Num(value))}
	case "pin.ask":
		refID := obj.Get("refId")
		text, textOK := obj.Get("text").Text()
		if !refID.IsNonEmptyString() || !textOK {
			return fail(IgnoreMalformed, "refId/text")
		}
		return EventParseResult{Event: NewObject().
			Set("t", Str(t)).
			Set("actor", ObjectValue(actor)).
			Set("text", Str(text)).
			Set("refId", Str(refID.Str))}
	default:
		return EventParseResult{Ignored: IgnoreUnknownType}
	}
}

// GiftQualifiedValue 是礼物的批量总价值（单件价 × 连击数）。
func GiftQualifiedValue(event *Object) float64 {
	coin, _ := event.Get("coinValue").Number()
	count, _ := event.Get("count").Number()
	return coin * count
}

// IsGiftQualified 是达标判定（≥ 阈值才算达标，不是 >）。
func IsGiftQualified(event *Object, giftCoin float64) bool {
	return GiftQualifiedValue(event) >= giftCoin
}

// ApplyEventToMetrics 由事件流更新指标映射（只碰白名单键；键序沿用传入的映射）。
func ApplyEventToMetrics(metricMap *Object, event *Object) *Object {
	next := NewMetricMap(metricMap)
	t := event.Get("t")
	str, _ := t.Text()
	bump := func(key string) {
		current := float64(0)
		if v := next.Get(key); v.IsNumber() {
			current = v.Num
		}
		next.Set(key, Num(current+1))
	}
	switch str {
	case "metric.like":
		if v := event.Get("total"); v.IsNumber() {
			next.Set("likeTotal", Num(v.Num))
		}
	case "event.guard":
		bump("guardCount")
	case "event.follow":
		bump("followCount")
	case "event.sc":
		bump("superChatCount")
	case "metric.extended":
		if IsMetricKey(event.Get("key")) {
			next.Set(event.Get("key").Str, event.Get("value"))
		}
	case "pin.ask":
		next.Set("pinText", event.Get("text"))
	default:
	}
	return next
}

// EventField 取事件的一个字段（便于上层读载荷）。
func EventField(event *Object, key string) *Value { return event.Get(key) }

// EventActor 取事件的 actor 对象。
func EventActor(event *Object) *Object {
	v := event.Get("actor")
	if v == nil || !v.IsObjectLike() {
		return nil
	}
	return v.Obj
}

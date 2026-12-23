// 契约面 parity 黄金表（§3 的判定顺序与逐字文案）
//
// 这份表由 TS 侧 oracle 生成：node 直读 node_modules/@soforge/live-layout-shared/dist/{envelope,events}.js
// 对同一批输入跑 classifyEnvelope / parseNormalized / isOverlayEventType，把读数按行落盘后逐行嵌进来。
// 于是这里断的不是「我以为的文案」，而是**共享包当时实际产出的文案**（规格 §6.2 的「一份 oracle 对两份实现」）。
package contract

import (
	"strings"
	"testing"
)

// classifyGolden 是 classifyEnvelope 的 37 条读数（形如 `CL <input> => accepted=… reason=… detail=…`）。
var classifyGolden = []string{
	"CL null => accepted=false reason=malformed detail=envelope 必须是对象 envelope=",
	"CL undefined => accepted=false reason=malformed detail=envelope 必须是对象 envelope=",
	"CL 0 => accepted=false reason=malformed detail=envelope 必须是对象 envelope=",
	"CL \"x\" => accepted=false reason=malformed detail=envelope 必须是对象 envelope=",
	"CL [] => accepted=false reason=malformed detail=envelope 必须是对象 envelope=",
	"CL {} => accepted=false reason=malformed detail=seq 必须是数字 envelope=",
	"CL {\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=unsupported-version detail=v=undefined 不在支持版本 1 内 envelope=",
	"CL {\"v\":0,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=unsupported-version detail=v=0 不在支持版本 1 内 envelope=",
	"CL {\"v\":2,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=unsupported-version detail=v=2 不在支持版本 1 内 envelope=",
	"CL {\"v\":1.5,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=unsupported-version detail=v=1.5 不在支持版本 1 内 envelope=",
	"CL {\"v\":\"1\",\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=unsupported-version detail=v=1 不在支持版本 1 内 envelope=",
	"CL {\"v\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=seq 必须是数字 envelope=",
	"CL {\"v\":1,\"seq\":null,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=seq 必须是数字 envelope=",
	"CL {\"v\":1,\"seq\":null,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=seq 必须是数字 envelope=",
	"CL {\"v\":1,\"seq\":\"1\",\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=seq 必须是数字 envelope=",
	"CL {\"v\":1,\"seq\":1,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=ts 必须是数字 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":null,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=ts 必须是数字 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=source 非法 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"gateway\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=unknown-type detail=actor 必须是对象 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"nope\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=source 非法 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=malformed detail=type 必须是字符串 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=unknown-type detail=未知 type= envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"unknown.type\",\"payload\":{\"text\":\"x\"}} => accepted=false reason=unknown-type detail=未知 type=unknown.type envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\"} => accepted=false reason=malformed detail=payload 必须是对象 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":null} => accepted=false reason=malformed detail=payload 必须是对象 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":1} => accepted=false reason=malformed detail=payload 必须是对象 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"t\":\"chat.raw\",\"text\":\"dup\"}} => accepted=false reason=unknown-type detail=actor 必须是对象 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1700000000000,\"source\":\"stub\",\"type\":\"chat.raw\",\"payload\":{\"text\":\"x\"},\"extra\":1} => accepted=false reason=unknown-type detail=actor 必须是对象 envelope=",
	"CL {\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"stub\",\"type\":\"metric.like\",\"payload\":{\"total\":5}} => accepted=true reason= detail= envelope={\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"stub\",\"type\":\"metric.like\",\"payload\":{\"total\":5}}",
	"CL {\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.hello\",\"payload\":{}} => accepted=true reason= detail= envelope={\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.hello\",\"payload\":{}}",
	"CL {\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.snapshot\",\"payload\":{}} => accepted=true reason= detail= envelope={\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.snapshot\",\"payload\":{}}",
	"CL {\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"link.status\",\"payload\":{}} => accepted=true reason= detail= envelope={\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"link.status\",\"payload\":{}}",
	"CL {\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.end\",\"payload\":{\"reason\":\"LIVE_END\"}} => accepted=true reason= detail= envelope={\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.end\",\"payload\":{\"reason\":\"LIVE_END\"}}",
	"CL {\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.hello\",\"payload\":{\"view\":\"overlay\",\"v\":1,\"client\":\"t\"}} => accepted=true reason= detail= envelope={\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.hello\",\"payload\":{\"view\":\"overlay\",\"v\":1,\"client\":\"t\"}}",
	"CL {\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.hello\",\"payload\":{\"view\":\"bogus\"}} => accepted=true reason= detail= envelope={\"v\":1,\"seq\":1,\"ts\":1,\"source\":\"gateway\",\"type\":\"session.hello\",\"payload\":{\"view\":\"bogus\"}}",
}

// parseGolden 是 parseNormalized 的 31 条读数。
var parseGolden = []string{
	"PN null => ok=false ignored=malformed detail=事件必须是对象 event=",
	"PN undefined => ok=false ignored=malformed detail=事件必须是对象 event=",
	"PN 0 => ok=false ignored=malformed detail=事件必须是对象 event=",
	"PN \"x\" => ok=false ignored=malformed detail=事件必须是对象 event=",
	"PN [] => ok=false ignored=malformed detail=事件必须是对象 event=",
	"PN {} => ok=false ignored=unknown-type detail=未知事件类型 undefined event=",
	"PN {} => ok=false ignored=unknown-type detail=未知事件类型 undefined event=",
	"PN {\"t\":\"nope\"} => ok=false ignored=unknown-type detail=未知事件类型 nope event=",
	"PN {\"t\":\"chat.raw\"} => ok=false ignored=bad-actor detail=actor 必须是对象 event=",
	"PN {\"t\":\"chat.raw\",\"actor\":{\"openId\":\"\"},\"text\":\"x\"} => ok=false ignored=bad-actor detail=actor.openId 必填（规范字段） event=",
	"PN {\"t\":\"chat.raw\",\"actor\":{\"openId\":\"o\"},\"text\":\"\"} => ok=true ignored= detail= event={\"t\":\"chat.raw\",\"actor\":{\"openId\":\"o\"},\"text\":\"\",\"origin\":\"open\"}",
	"PN {\"t\":\"chat.raw\",\"actor\":{\"openId\":\"o\",\"uid\":\"x\",\"nickname\":\"n\",\"face\":\"f\",\"junk\":1},\"text\":\"x\",\"origin\":\"unofficial\"} => ok=true ignored= detail= event={\"t\":\"chat.raw\",\"actor\":{\"openId\":\"o\",\"nickname\":\"n\",\"face\":\"f\"},\"text\":\"x\",\"origin\":\"unofficial\"}",
	"PN {\"t\":\"chat.raw\",\"actor\":{\"openId\":\"o\"},\"text\":\"x\"} => ok=true ignored= detail= event={\"t\":\"chat.raw\",\"actor\":{\"openId\":\"o\"},\"text\":\"x\",\"origin\":\"open\"}",
	"PN {\"t\":\"chat.cmd\",\"actor\":{\"openId\":\"o\"},\"text\":\"求讲解\"} => ok=true ignored= detail= event={\"t\":\"chat.cmd\",\"actor\":{\"openId\":\"o\"},\"text\":\"求讲解\"}",
	"PN {\"t\":\"chat.cmd\"} => ok=false ignored=bad-actor detail=actor 必须是对象 event=",
	"PN {\"t\":\"event.gift\",\"actor\":{\"openId\":\"o\"},\"giftName\":\"小心心\",\"coinValue\":5000,\"count\":2} => ok=true ignored= detail= event={\"t\":\"event.gift\",\"giftName\":\"小心心\",\"coinValue\":5000,\"count\":2}",
	"PN {\"t\":\"event.gift\",\"actor\":{\"openId\":\"o\"},\"giftName\":\"x\",\"coinValue\":\"y\"} => ok=false ignored=malformed detail=coinValue/count event=",
	"PN {\"t\":\"event.guard\",\"actor\":{\"openId\":\"o\"},\"tier\":\"舰长\",\"months\":3,\"text\":\"hi\"} => ok=true ignored= detail= event={\"t\":\"event.guard\",\"actor\":{\"openId\":\"o\"},\"tier\":\"舰长\",\"months\":3,\"text\":\"hi\"}",
	"PN {\"t\":\"event.guard\",\"actor\":{\"openId\":\"o\"},\"tier\":\"x\",\"months\":0} => ok=true ignored= detail= event={\"t\":\"event.guard\",\"actor\":{\"openId\":\"o\"},\"tier\":\"x\",\"months\":0}",
	"PN {\"t\":\"event.follow\",\"actor\":{\"openId\":\"o\"}} => ok=true ignored= detail= event={\"t\":\"event.follow\",\"actor\":{\"openId\":\"o\"}}",
	"PN {\"t\":\"event.follow\",\"actor\":{\"uid\":1}} => ok=false ignored=bad-actor detail=actor.openId 必填（规范字段） event=",
	"PN {\"t\":\"event.sc\",\"actor\":{\"openId\":\"o\"},\"amount\":100,\"text\":\"t\"} => ok=true ignored= detail= event={\"t\":\"event.sc\",\"actor\":{\"openId\":\"o\"},\"amount\":100,\"text\":\"t\"}",
	"PN {\"t\":\"event.sc\",\"actor\":{\"openId\":\"o\"},\"amount\":-1} => ok=false ignored=malformed detail=amount/text event=",
	"PN {\"t\":\"metric.like\",\"total\":12} => ok=true ignored= detail= event={\"t\":\"metric.like\",\"total\":12}",
	"PN {\"t\":\"metric.like\",\"total\":\"x\"} => ok=false ignored=malformed detail=total event=",
	"PN {\"t\":\"metric.live\",\"state\":\"started\"} => ok=true ignored= detail= event={\"t\":\"metric.live\",\"state\":\"started\"}",
	"PN {\"t\":\"metric.live\",\"state\":\"nope\"} => ok=false ignored=malformed detail=state event=",
	"PN {\"t\":\"metric.extended\",\"key\":\"watched\",\"value\":10} => ok=true ignored= detail= event={\"t\":\"metric.extended\",\"key\":\"watched\",\"value\":10}",
	"PN {\"t\":\"metric.extended\",\"key\":\"nope\",\"value\":10} => ok=false ignored=bad-metric-key detail=extended key nope event=",
	"PN {\"t\":\"enter.note\",\"actor\":{\"openId\":\"o\"}} => ok=true ignored= detail= event={\"t\":\"enter.note\",\"actor\":{\"openId\":\"o\"}}",
	"PN {\"t\":\"pin.ask\",\"actor\":{\"openId\":\"o\"},\"text\":\"x\",\"refId\":\"ask-raw-1\"} => ok=true ignored= detail= event={\"t\":\"pin.ask\",\"actor\":{\"openId\":\"o\"},\"text\":\"x\",\"refId\":\"ask-raw-1\"}",
	"PN {\"t\":\"pin.ask\",\"actor\":{\"openId\":\"o\"},\"text\":\"x\"} => ok=false ignored=malformed detail=refId/text event=",
	"PN {\"t\":\"gift.note\",\"actor\":{\"openId\":\"o\"},\"giftName\":\"g\",\"coinValue\":1,\"count\":1} => ok=false ignored=unknown-type detail=未知事件类型 gift.note event=",
}

// overlayGolden 是 isOverlayEventType 的 12 条读数（上屏判据是**许可名单**，不是排除名单）。
var overlayGolden = []string{
	"OV chat.raw false",
	"OV chat.cmd false",
	"OV event.guard true",
	"OV event.sc false",
	"OV event.gift true",
	"OV event.follow true",
	"OV enter.note false",
	"OV metric.like false",
	"OV pin.ask true",
	"OV gift.note false",
	"OV metric.live false",
	"OV metric.extended false",
}

func TestClassifyEnvelopeGolden(t *testing.T) {
	if len(classifyGolden) != 35 {
		t.Fatalf("classify 黄金条数 = %d，应为 35", len(classifyGolden))
	}
	for _, want := range classifyGolden {
		body := strings.TrimPrefix(want, "CL ")
		in, out, ok := strings.Cut(body, " => ")
		if !ok {
			t.Fatalf("黄金行缺 => 分隔：%s", want)
		}
		if in == "undefined" {
			if got := classifyLine(nil); got != out {
				t.Errorf("classifyEnvelope(undefined)\n got  %s\n want %s", got, out)
			}
			continue
		}
		raw, err := Parse(in)
		if err != nil {
			t.Fatalf("黄金输入不可解析 %q: %v", in, err)
		}
		got := classifyLine(raw)
		if got != out {
			t.Errorf("classifyEnvelope(%s)\n got  %s\n want %s", in, got, out)
		}
	}
}

func TestParseNormalizedGolden(t *testing.T) {
	if len(parseGolden) != 33 {
		t.Fatalf("parse 黄金条数 = %d，应为 33", len(parseGolden))
	}
	for _, want := range parseGolden {
		body := strings.TrimPrefix(want, "PN ")
		in, out, ok := strings.Cut(body, " => ")
		if !ok {
			t.Fatalf("黄金行缺 => 分隔：%s", want)
		}
		if in == "undefined" {
			if got := parseLine(nil); got != out {
				t.Errorf("parseNormalized(undefined)\n got  %s\n want %s", got, out)
			}
			continue
		}
		raw, err := Parse(in)
		if err != nil {
			t.Fatalf("黄金输入不可解析 %q: %v", in, err)
		}
		got := parseLine(raw)
		if got != out {
			t.Errorf("parseNormalized(%s)\n got  %s\n want %s", in, got, out)
		}
	}
}

func TestOverlayAllowlistGolden(t *testing.T) {
	if len(overlayGolden) != 12 {
		t.Fatalf("overlay 黄金条数 = %d，应为 12", len(overlayGolden))
	}
	for _, want := range overlayGolden {
		fields := strings.Fields(want)
		if len(fields) != 3 {
			t.Fatalf("黄金行形制不对：%s", want)
		}
		got := "false"
		if IsOverlayEventType(fields[1]) {
			got = "true"
		}
		if got != fields[2] {
			t.Errorf("isOverlayEventType(%s) = %s，应为 %s", fields[1], got, fields[2])
		}
	}
}

// classifyLine / parseLine 把两端读数写成同一形制（缺省一律空串，与 TS 转储里的 ?? "" 同规）。
func classifyLine(raw *Value) string {
	v := ClassifyEnvelope(raw)
	accepted := "false"
	tail := " envelope="
	if v.Accepted {
		accepted = "true"
		tail = " envelope=" + Encode(v.Envelope)
	}
	return "accepted=" + accepted + " reason=" + v.Reason + " detail=" + v.Detail + tail
}

func parseLine(raw *Value) string {
	r := ParseNormalized(raw)
	ok := "false"
	tail := " event="
	if r.Event != nil {
		ok = "true"
		tail = " event=" + Encode(r.Event)
	}
	return "ok=" + ok + " ignored=" + r.Ignored + " detail=" + r.Detail + tail
}

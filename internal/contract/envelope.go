// envelope 契约（对应 packages/shared/src/envelope.ts，REQ-24 / DEC-18）
//
// 归属：两端各有一份需同源，且**判定顺序本身是契约**（规格 §3.2）：
// 畸形判定整体先于版本判定，控制类白名单先于事件类解析。顺序不同会让同一帧脏消息
// 得出不同的 reason，§6 的契约件对账用例直接红。
package contract

// EnvelopeVersion 是本机构建的界面所支持的契约主版本。
const EnvelopeVersion = 1

// SupportedEnvelopeVersions 是支持版本清单（高于此表一律忽略）。
var SupportedEnvelopeVersions = []float64{EnvelopeVersion}

// EnvelopeFields 是 envelope 的字段名有序表（顺序即契约顺序）。
var EnvelopeFields = []string{"v", "seq", "ts", "source", "type", "payload"}

// 三档忽略原因（IgnoreReason 全集只有这三枚；新增即契约变更）。
const (
	ReasonUnknownType        = "unknown-type"
	ReasonUnsupportedVersion = "unsupported-version"
	ReasonMalformed          = "malformed"
)

// Verdict 是 classifyEnvelope 的结果。
type Verdict struct {
	Accepted bool
	// Envelope 是 accepted 时的 envelope（键序 = EnvelopeFields）。
	Envelope *Object
	Reason   string
	Detail   string
}

// ToEnvelope 由 WireMessage 构造 envelope：t 落到 type，其余字段落到 payload。
// payload 里永不出现 `t` 键（规格 §3.1 的回环不变量）。
func ToEnvelope(message *Object, seq, ts float64, source string) *Object {
	return ToEnvelopeVersioned(message, seq, ts, source, EnvelopeVersion)
}

// ToEnvelopeVersioned 允许显式给 v（TS 侧 meta.v ?? ENVELOPE_VERSION）。
func ToEnvelopeVersioned(message *Object, seq, ts float64, source string, v int) *Object {
	payload := message.Clone()
	payload.Delete("t")
	return ObjectOf(
		"v", v,
		"seq", seq,
		"ts", ts,
		"source", source,
		"type", message.Get("t"),
		"payload", ObjectValue(payload),
	)
}

// FromEnvelope 反解回 WireMessage：`{ t: type, ...payload }`。
func FromEnvelope(envelope *Object) *Object {
	out := NewObject()
	out.Set("t", envelope.Get("type"))
	if payload := envelope.Get("payload"); payload.IsObjectLike() {
		for _, key := range payload.Obj.Keys() {
			out.Set(key, payload.Obj.Get(key))
		}
	}
	return out
}

// IsSupportedVersion 复刻 isSupportedVersion（整数且 ∈ 支持表）。
func IsSupportedVersion(v *Value) bool {
	if !v.IsInteger() {
		return false
	}
	for _, allowed := range SupportedEnvelopeVersions {
		if v.Num == allowed {
			return true
		}
	}
	return false
}

// ClassifyEnvelope 是契约判定入口。三种忽略路径都必须是「静默忽略 + 状态计数」，
// 不得抛错：未知 type / 版本高于支持表 / 结构畸形（REQ-24 / DEC-12）。
func ClassifyEnvelope(raw *Value) Verdict {
	reject := func(reason, detail string) Verdict {
		return Verdict{Accepted: false, Reason: reason, Detail: detail}
	}

	if raw == nil || (!raw.IsObjectLike()) || raw.IsArray() {
		return reject(ReasonMalformed, "envelope 必须是对象")
	}
	obj := raw.Obj

	for _, field := range []string{"seq", "ts"} {
		if !obj.Get(field).IsFiniteNumber() {
			return reject(ReasonMalformed, field+" 必须是数字")
		}
	}
	if !IsEnvelopeSource(obj.Get("source")) {
		return reject(ReasonMalformed, "source 非法")
	}
	if !obj.Get("type").IsString() {
		return reject(ReasonMalformed, "type 必须是字符串")
	}
	payload := obj.Get("payload")
	if !payload.IsPlainObject() || payload.IsNull() {
		return reject(ReasonMalformed, "payload 必须是对象")
	}

	// 版本高于支持表 → 忽略并保持可用（REQ-24）
	if !IsSupportedVersion(obj.Get("v")) {
		return reject(ReasonUnsupportedVersion,
			"v="+JsString(obj.Get("v"))+" 不在支持版本 "+joinComma(SupportedEnvelopeVersions)+" 内")
	}

	typ, _ := obj.Get("type").Text()
	envelope := ObjectOf(
		"v", obj.Get("v"),
		"seq", obj.Get("seq"),
		"ts", obj.Get("ts"),
		"source", obj.Get("source"),
		"type", Str(typ),
		"payload", payload,
	)

	// 控制类消息走同一连接但不属于事件（docs/02 §3.1）：整体放行，不再过 payload 结构校验
	if IsControlType(typ) {
		return Verdict{Accepted: true, Envelope: envelope}
	}
	if !IsEventType(typ) {
		return reject(ReasonUnknownType, "未知 type="+typ)
	}
	parsed := ParseNormalized(ObjectValue(FromEnvelope(envelope)))
	if !parsed.OK() {
		detail := parsed.Detail
		if detail == "" {
			detail = "载荷不符合 " + typ + " 的契约"
		}
		// 注意 reason 是 unknown-type 而不是 malformed（现盘语义，规格 §3.2 第 10 行）
		return reject(ReasonUnknownType, detail)
	}
	return Verdict{Accepted: true, Envelope: envelope}
}

func joinComma(values []float64) string {
	out := ""
	for i, v := range values {
		if i > 0 {
			out += ", "
		}
		out += FormatNumber(v)
	}
	return out
}

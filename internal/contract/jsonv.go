// Package contract 是 Go 侧的契约叶子层：envelope 判定、Normalized 解析、指标白名单、
// 配置字段表、密钥引用、端口、槽位几何与主题校验。
//
// 禁边（docs/design/go-gateway-migration.md §1.2）：本包**只** import 标准库。
// 它是 §6 契约件对账用的 oracle 一侧，一旦引用别的 internal 包就失去意义。
//
// 与 TS 定义面（packages/shared/src）的关系是「各持一份实现、共享同一批判定」：
// 判定条件、判定顺序、逐条文案、键序都按 TS 现盘逐字复刻，因为线上帧的键序与
// 拒绝时的 detail 串本身就是契约。
package contract

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
)

// Kind 是 JSON 值在 JS 视角下的形态档；KindMissing 表示「键不存在」（JS 的 undefined）。
type Kind uint8

const (
	KindMissing Kind = iota
	KindNull
	KindBool
	KindNumber
	KindString
	KindArray
	KindObject
)

func (k Kind) String() string {
	switch k {
	case KindNull:
		return "null"
	case KindBool:
		return "boolean"
	case KindNumber:
		return "number"
	case KindString:
		return "string"
	case KindArray:
		return "array"
	case KindObject:
		return "object"
	default:
		return "undefined"
	}
}

// Value 是一个 JSON 值。对象用 *Object 承载以保住插入序（= 线上键序）。
type Value struct {
	Kind Kind
	Num  float64
	Str  string
	Bool bool
	Arr  []*Value
	Obj  *Object
}

var missingValue = &Value{Kind: KindMissing}

// Missing 返回代表 JS `undefined` 的哨兵值（键不存在，与显式 null 不同）。
func Missing() *Value { return missingValue }

func Null() *Value                 { return &Value{Kind: KindNull} }
func Num(v float64) *Value         { return &Value{Kind: KindNumber, Num: v} }
func Int(v int) *Value             { return &Value{Kind: KindNumber, Num: float64(v)} }
func Str(v string) *Value          { return &Value{Kind: KindString, Str: v} }
func Bool(v bool) *Value           { return &Value{Kind: KindBool, Bool: v} }
func Array(items ...*Value) *Value { return &Value{Kind: KindArray, Arr: items} }
func ObjectValue(o *Object) *Value { return &Value{Kind: KindObject, Obj: o} }

func (v *Value) isMissing() bool { return v == nil || v.Kind == KindMissing }
func (v *Value) IsNull() bool    { return v != nil && v.Kind == KindNull }
func (v *Value) IsString() bool  { return v != nil && v.Kind == KindString }
func (v *Value) IsNumber() bool  { return v != nil && v.Kind == KindNumber }
func (v *Value) IsBool() bool    { return v != nil && v.Kind == KindBool }
func (v *Value) IsArray() bool   { return v != nil && v.Kind == KindArray }

// IsObjectLike 对应 `v !== null && typeof v === "object" && !Array.isArray(v)`。
// 注意 envelope 层**不**拒数组（现盘只在 raw 层判数组），调用方按 TS 原形选择用哪个。
func (v *Value) IsObjectLike() bool { return v != nil && v.Kind == KindObject }

// IsPlainObject 对应 `v !== null && typeof v === "object"`（数组也算，现盘 payload 判定即如此）。
func (v *Value) IsPlainObject() bool {
	return v != nil && (v.Kind == KindObject || v.Kind == KindArray)
}

// IsFiniteNumber 对应 `typeof v === "number" && Number.isFinite(v)`；JSON 里出现的数恒有限。
func (v *Value) IsFiniteNumber() bool {
	return v.IsNumber() && !math.IsNaN(v.Num) && !math.IsInf(v.Num, 0)
}

// IsInteger 对应 `Number.isInteger(v)`。
func (v *Value) IsInteger() bool {
	return v.IsFiniteNumber() && v.Num == math.Trunc(v.Num) && math.Abs(v.Num) < 1e15
}

// IsNonEmptyString 对应 `typeof v === "string" && v.length > 0`（按 UTF-16 计数）。
func (v *Value) IsNonEmptyString() bool { return v.IsString() && JsLen(v.Str) > 0 }

// Text 取字符串值，非字符串返回 ok=false。
func (v *Value) Text() (string, bool) {
	if v == nil || v.Kind != KindString {
		return "", false
	}
	return v.Str, true
}

// Number 取数值，非数字返回 ok=false。
func (v *Value) Number() (float64, bool) {
	if v == nil || v.Kind != KindNumber {
		return 0, false
	}
	return v.Num, true
}

// Get 按对象字段取值；接收方不是对象时返回 Missing。
func (v *Value) Get(key string) *Value {
	if v == nil || v.Kind != KindObject || v.Obj == nil {
		return missingValue
	}
	return v.Obj.Get(key)
}

// StringOr 取字符串字段，缺省或非字符串时回落到 fallback。
func (v *Value) StringOr(fallback string) string {
	if v.IsString() {
		return v.Str
	}
	return fallback
}

// ObjOrNil 取对象字段；不是对象返回 nil。
func (v *Value) ObjOrNil() *Object {
	if v == nil || !v.IsObjectLike() || v.IsArray() {
		return nil
	}
	return v.Obj
}

// ObjOrEmpty 取对象字段；不是对象返回空对象（读字段不判空的场合）。
func (v *Value) ObjOrEmpty() *Object {
	if o := v.ObjOrNil(); o != nil {
		return o
	}
	return NewObject()
}

// Index 按数组下标取值。
func (v *Value) Index(i int) *Value {
	if v == nil || v.Kind != KindArray || i < 0 || i >= len(v.Arr) {
		return missingValue
	}
	return v.Arr[i]
}

// String 返回对象句柄（便于日志），不参与序列化。
func (v *Value) String() string { return Describe(v) }

// Describe 复刻 TS 侧的 `describe(v)`：undefined / null / array / typeof。
func Describe(v *Value) string {
	if v == nil {
		return "undefined"
	}
	return v.Kind.String()
}

// JsString 复刻 JS 的 `String(value)` 在契约文案里可能用到的形制。
func JsString(v *Value) string {
	if v == nil || v.Kind == KindMissing {
		return "undefined"
	}
	switch v.Kind {
	case KindNull:
		return "null"
	case KindBool:
		if v.Bool {
			return "true"
		}
		return "false"
	case KindNumber:
		return FormatNumber(v.Num)
	case KindString:
		return v.Str
	case KindArray:
		parts := make([]string, 0, len(v.Arr))
		for _, item := range v.Arr {
			parts = append(parts, JsString(item))
		}
		return strings.Join(parts, ",")
	default:
		// JS 里对象经 String() 得到 "[object Object]"
		return "[object Object]"
	}
}

// FormatNumber 近似 JS 的 `String(number)`：整值不带小数点。
func FormatNumber(f float64) string {
	if math.IsNaN(f) {
		return "NaN"
	}
	if math.IsInf(f, 1) {
		return "Infinity"
	}
	if math.IsInf(f, -1) {
		return "-Infinity"
	}
	if f == math.Trunc(f) && math.Abs(f) < 1e21 {
		return strconv.FormatInt(int64(f), 10)
	}
	return strconv.FormatFloat(f, 'g', -1, 64)
}

// FormatInt 给文案里的整数插值用（JS 模板串把 1e9 写成 1_000_000_000（十个裸数字，形同房间号））。
func FormatInt(f float64) string { return FormatNumber(f) }

// ---------------------------------------------------------------------------
// 有序对象
// ---------------------------------------------------------------------------

// Object 是保序的 JSON 对象。TS 侧靠属性插入序决定线上键序，Go 的 map 无序，
// 因此这里显式记 keys。
type Object struct {
	keys []string
	vals map[string]*Value
}

func NewObject() *Object { return &Object{vals: map[string]*Value{}} }

func (o *Object) ensure() {
	if o.vals == nil {
		o.vals = map[string]*Value{}
	}
}

// Set 写入键值；已存在的键保持原位置（与 JS 属性赋值同形制）。
func (o *Object) Set(key string, v *Value) *Object {
	o.ensure()
	if v == nil {
		v = missingValue
	}
	if _, ok := o.vals[key]; !ok {
		o.keys = append(o.keys, key)
	}
	o.vals[key] = v
	return o
}

// SetIf 只在值存在（非 missing）时写入，对应 TS 的 `...(cond ? {k: v} : {})`。
func (o *Object) SetIf(key string, v *Value) *Object {
	if v == nil || v.Kind == KindMissing {
		return o
	}
	return o.Set(key, v)
}

func (o *Object) Get(key string) *Value {
	if o == nil || o.vals == nil {
		return missingValue
	}
	if v, ok := o.vals[key]; ok {
		return v
	}
	return missingValue
}

func (o *Object) Has(key string) bool {
	if o == nil {
		return false
	}
	v := o.Get(key)
	return v != nil && v.Kind != KindMissing
}

func (o *Object) Delete(key string) {
	if o == nil {
		return
	}
	if _, ok := o.vals[key]; !ok {
		return
	}
	delete(o.vals, key)
	for i, k := range o.keys {
		if k == key {
			o.keys = append(o.keys[:i], o.keys[i+1:]...)
			break
		}
	}
}

func (o *Object) Keys() []string {
	if o == nil {
		return nil
	}
	out := make([]string, len(o.keys))
	copy(out, o.keys)
	return out
}

func (o *Object) Len() int {
	if o == nil {
		return 0
	}
	return len(o.keys)
}

// Clone 浅拷贝（键序与值指针都保留），对应 TS 的 `{ ...obj }`。
func (o *Object) Clone() *Object {
	out := NewObject()
	if o == nil {
		return out
	}
	for _, k := range o.keys {
		out.Set(k, o.vals[k])
	}
	return out
}

// DeepClone 递归拷贝，对应 `structuredClone`。
func (v *Value) DeepClone() *Value {
	if v == nil {
		return missingValue
	}
	switch v.Kind {
	case KindArray:
		items := make([]*Value, 0, len(v.Arr))
		for _, item := range v.Arr {
			items = append(items, item.DeepClone())
		}
		return Array(items...)
	case KindObject:
		return ObjectValue(v.Obj.DeepClone())
	default:
		return &Value{Kind: v.Kind, Num: v.Num, Str: v.Str, Bool: v.Bool}
	}
}

// DeepClone 见上。
func (o *Object) DeepClone() *Object {
	out := NewObject()
	if o == nil {
		return out
	}
	for _, k := range o.keys {
		out.Set(k, o.vals[k].DeepClone())
	}
	return out
}

// MarshalJSON 按 keys 顺序产出，且不转义 HTML 字符（见 Encode）。
func (o *Object) MarshalJSON() ([]byte, error) {
	var b strings.Builder
	b.WriteByte('{')
	for i, k := range o.keys {
		if i > 0 {
			b.WriteByte(',')
		}
		key, err := encodeRaw(k)
		if err != nil {
			return nil, err
		}
		b.WriteString(key)
		b.WriteByte(':')
		val, err := encodeRaw(o.vals[k])
		if err != nil {
			return nil, err
		}
		b.WriteString(val)
	}
	b.WriteByte('}')
	return []byte(b.String()), nil
}

// MarshalJSON 实现 json.Marshaler。
func (v *Value) MarshalJSON() ([]byte, error) {
	switch v.Kind {
	case KindMissing:
		return []byte("null"), nil
	case KindNull:
		return []byte("null"), nil
	case KindBool:
		return []byte(strconv.FormatBool(v.Bool)), nil
	case KindNumber:
		if math.IsNaN(v.Num) || math.IsInf(v.Num, 0) {
			return []byte("null"), nil
		}
		return []byte(FormatNumber(v.Num)), nil
	case KindString:
		raw, err := encodeRaw(v.Str)
		return []byte(raw), err
	case KindArray:
		var b strings.Builder
		b.WriteByte('[')
		for i, item := range v.Arr {
			if i > 0 {
				b.WriteByte(',')
			}
			raw, err := encodeRaw(item)
			if err != nil {
				return nil, err
			}
			b.WriteString(raw)
		}
		b.WriteByte(']')
		return []byte(b.String()), nil
	default:
		if v.Obj == nil {
			return []byte("{}"), nil
		}
		return v.Obj.MarshalJSON()
	}
}

func encodeRaw(v any) (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return "", err
	}
	return strings.TrimRight(buf.String(), "\n"), nil
}

// Encode 序列化（线上帧与落盘都用它）：不转义 HTML 字符，与 JSON.stringify 同形制。
func Encode(v any) string {
	text, err := encodeRaw(v)
	if err != nil {
		return "null"
	}
	return text
}

// EncodeIndent 对应 `JSON.stringify(value, null, 2)`。
func EncodeIndent(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return ""
	}
	return strings.TrimRight(buf.String(), "\n")
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

// Parse 解析 JSON 文本并保住对象键序。语法错误返回 error（调用方按「畸形」计数，不 panic）。
func Parse(text string) (*Value, error) {
	dec := json.NewDecoder(strings.NewReader(text))
	dec.UseNumber()
	val, err := decodeValue(dec)
	if err != nil {
		return nil, err
	}
	if dec.More() {
		return nil, fmt.Errorf("json: 多余内容")
	}
	return val, nil
}

// ParseBytes 是 Parse 的 []byte 入口。
func ParseBytes(data []byte) (*Value, error) { return Parse(string(data)) }

func decodeValue(dec *json.Decoder) (*Value, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	return decodeFromToken(dec, tok)
}

func decodeFromToken(dec *json.Decoder, tok json.Token) (*Value, error) {
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			obj := NewObject()
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := kt.(string)
				if !ok {
					return nil, fmt.Errorf("json: 对象键不是字符串")
				}
				child, err := decodeValue(dec)
				if err != nil {
					return nil, err
				}
				obj.Set(key, child)
			}
			if _, err := dec.Token(); err != nil { // 吃掉 '}'
				return nil, err
			}
			return ObjectValue(obj), nil
		case '[':
			items := []*Value{}
			for dec.More() {
				child, err := decodeValue(dec)
				if err != nil {
					return nil, err
				}
				items = append(items, child)
			}
			if _, err := dec.Token(); err != nil { // 吃掉 ']'
				return nil, err
			}
			return Array(items...), nil
		default:
			return nil, fmt.Errorf("json: 意外的定界符 %v", t)
		}
	case nil:
		return Null(), nil
	case bool:
		return Bool(t), nil
	case string:
		return Str(t), nil
	case json.Number:
		f, err := t.Float64()
		if err != nil {
			return nil, err
		}
		return Num(f), nil
	default:
		return nil, fmt.Errorf("json: 意外的 token %T", tok)
	}
}

// ObjectOf 把若干键值对按给定顺序组成对象字面量。
func ObjectOf(pairs ...any) *Object {
	obj := NewObject()
	for i := 0; i+1 < len(pairs); i += 2 {
		key, ok := pairs[i].(string)
		if !ok {
			panic(fmt.Sprintf("contract.ObjectOf: 键必须是字符串，收到 %T", pairs[i]))
		}
		obj.Set(key, asValue(pairs[i+1]))
	}
	return obj
}

func asValue(v any) *Value {
	switch t := v.(type) {
	case *Value:
		return t
	case *Object:
		return ObjectValue(t)
	case string:
		return Str(t)
	case float64:
		return Num(t)
	case int:
		return Int(t)
	case int64:
		return Num(float64(t))
	case bool:
		return Bool(t)
	case nil:
		return Null()
	default:
		return Str(fmt.Sprint(t))
	}
}

// ---------------------------------------------------------------------------
// JS 语义小工具
// ---------------------------------------------------------------------------

// JsLen 返回 UTF-16 码元数（JS 的 `string.length`），用于所有按字符上限的判定。
func JsLen(s string) int { return len(utf16.Encode([]rune(s))) }

// JsSlice 按 UTF-16 码元区间切片，复刻 `s.slice(a, b)`；越界与负索引按 JS 宽松处理。
func JsSlice(s string, a, b int) string {
	units := utf16.Encode([]rune(s))
	n := len(units)
	if a < 0 {
		a += n
		if a < 0 {
			a = 0
		}
	}
	if a > n {
		a = n
	}
	if b < 0 {
		b += n
	}
	if b < 0 {
		b = 0
	}
	if b > n {
		b = n
	}
	if b <= a {
		return ""
	}
	return string(utf16.Decode(units[a:b]))
}

// JsTrim 复刻 `String.prototype.trim()`：Go 的 unicode.IsSpace 已覆盖 JS White_Space 集，
// 只补 U+FEFF（JS 视作空白、Unicode 的 White_Space 属性里没有它）。
func JsTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool { return unicode.IsSpace(r) || r == 0xFEFF })
}

// ContainsAny 报告 s 是否含 sub 集合中任一枚（替 TS 的 `.some(re.test)` 的朴素形制）。
func ContainsAny(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

// JoinOr 用 " | " 连接（字段表文案里的枚举展示形制）。
func JoinOr(items []string) string { return strings.Join(items, " | ") }

// JoinSlash 用 " / " 连接（槽名 / 属性名文案）。
func JoinSlash(items []string) string { return strings.Join(items, " / ") }

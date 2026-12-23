// 日志字段拼装（对应 TS 里那些 `{clientId, view: ..., detail: ...}` 对象字面量）
//
// 为什么不用 contract.ObjectOf 直接拼：TS 的日志记录最终过 `JSON.stringify`，
// **值为 undefined 的键会整体消失**（现盘多处依赖这一点，例如 `rev: result.doc.rev`
// 在文档残缺时不该在状态面留下一个 null 形状）。Go 侧的 `contract.KindMissing` 若直接
// 序列化会落 `null`，因此在进日志器之前就把这类键丢掉，保持与线上记录同形。
//
// 键序 = 调用序 = TS 字面量序（logging.Logger 会原序写出，业务字段先铺在固定键之后）。
package hub

import (
	"github.com/iMocking/live-layout-plugins/internal/contract"
)

func logFields(pairs ...any) *contract.Object {
	out := contract.NewObject()
	for i := 0; i+1 < len(pairs); i += 2 {
		key, ok := pairs[i].(string)
		if !ok {
			panic("hub.logFields: 键必须是字符串")
		}
		v := lv(pairs[i+1])
		if v.Kind == contract.KindMissing {
			continue
		}
		out.Set(key, v)
	}
	return out
}

// lv 把 Go 值折成 contract.Value；nil 与 (*float64)(nil) 折成 KindMissing（= JS undefined）。
func lv(v any) *contract.Value {
	switch t := v.(type) {
	case nil:
		return contract.Missing()
	case *contract.Value:
		if t == nil {
			return contract.Missing()
		}
		return t
	case *contract.Object:
		if t == nil {
			return contract.ObjectValue(contract.NewObject())
		}
		return contract.ObjectValue(t)
	case *float64:
		if t == nil {
			return contract.Missing()
		}
		return contract.Num(*t)
	case string:
		return contract.Str(t)
	case bool:
		return contract.Bool(t)
	case int:
		return contract.Int(t)
	case int64:
		return contract.Num(float64(t))
	case float64:
		return contract.Num(t)
	case []string:
		items := make([]*contract.Value, 0, len(t))
		for _, item := range t {
			items = append(items, contract.Str(item))
		}
		return contract.Array(items...)
	case []*contract.Object:
		items := make([]*contract.Value, 0, len(t))
		for _, item := range t {
			items = append(items, contract.ObjectValue(item))
		}
		return contract.Array(items...)
	default:
		return contract.Missing()
	}
}

// nullableText 对应 TS 日志里的 `view: client.view ?? "unannounced"` 一类回落：
// 只有 undefined / null 才换占位词，空串照原样写出。
func nullableText(v *contract.Value, fallback string) *contract.Value {
	if v == nil || v.Kind == contract.KindMissing || v.IsNull() {
		return contract.Str(fallback)
	}
	return v
}

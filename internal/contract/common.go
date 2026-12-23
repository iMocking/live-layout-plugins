// 词表与占位符（对应 packages/shared/src/common.ts，docs/02 §3）
//
// 归属：两端各有一份需同源（规格 §2 项 8）。TS 侧 LinkState 只是类型别名、
// 没有运行期名单，Go 侧需要它做入参判定，因此这里把四档词表实体化。
package contract

// SourceKinds 是数据源种类（docs/02 §3.1 的 envelope.source 前三档）。
var SourceKinds = []string{"stub", "open", "enhancer"}

// ViewKinds 是 session.hello 允许声明的四档视图（DEC-2 / DEC-61）。
var ViewKinds = []string{"overlay", "ops", "preview", "editor"}

// LinkStates 是链路状态词表（docs/02 §3.4）。
var LinkStates = []string{"connected", "degraded", "disconnected", "unconfigured"}

// EmptyValuePlaceholder 是无值占位形态：em dash，不是 0、不是空白（REQ-14）。
const EmptyValuePlaceholder = "—"

// EnvelopeSourceKind 是 envelope.source 允许的第四档（自产帧）。
const EnvelopeSourceKind = "gateway"

// IsSourceKind 复刻 common.ts 的同名谓词。
func IsSourceKind(v *Value) bool { return v.IsString() && ContainsAny(SourceKinds, v.Str) }

// IsViewKind 判定 view 字面。
func IsViewKind(v *Value) bool { return v.IsString() && ContainsAny(ViewKinds, v.Str) }

// IsEnvelopeSource 判定 envelope.source（SOURCE_KINDS ∪ {gateway}）。
func IsEnvelopeSource(v *Value) bool {
	return IsSourceKind(v) || (v.IsString() && v.Str == EnvelopeSourceKind)
}

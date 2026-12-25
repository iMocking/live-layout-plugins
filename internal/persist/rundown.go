// 当日计划（rundown）的读盘 / 校验 / 整表替换（承接退役前的 apps/gateway/src/persist.ts 的 rundown 段）
package persist

import (
	"fmt"
	"os"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

// itemsOutcome 是 `normalizeItems` 的两态返回（TS 用判别联合，Go 侧一个结构体够表达）。
//
// 条目形状与上界判定（读盘与入站共用一份规则，避免「写得进但读回被丢」）。
// 整表载荷本身不合法时给的码（是 `RundownRefusal` 的子集）：
// items-shape / too-many-items / item-shape / time-format。
type itemsOutcome struct {
	ok         bool
	items      []*contract.Object
	reasonCode string
	detail     string
}

// normalizeItems 逐条复刻 TS：判定顺序就是契约，一个都不能挪。
func normalizeItems(raw *contract.Value) itemsOutcome {
	if raw == nil || !raw.IsArray() {
		return itemsOutcome{reasonCode: "items-shape",
			detail: "items 不是数组（收到 " + jsTypeOf(raw) + "）"}
	}
	if len(raw.Arr) > PersistLimits.RundownMaxItems {
		return itemsOutcome{reasonCode: "too-many-items",
			detail: fmt.Sprintf("条目 %d 条，上限 %d 条", len(raw.Arr), PersistLimits.RundownMaxItems)}
	}
	max := PersistLimits.RundownTextMaxChars
	items := []*contract.Object{}
	for index, entry := range raw.Arr {
		if entry == nil || !entry.IsObjectLike() {
			// null / 非对象 / 数组都算「不是对象」（TS 的三条并列判据：null、typeof、isArray）
			return itemsOutcome{reasonCode: "item-shape",
				detail: fmt.Sprintf("第 %d 条不是对象", index+1)}
		}
		bad := func(field string) itemsOutcome {
			return itemsOutcome{reasonCode: "item-shape",
				detail: fmt.Sprintf("第 %d 条的 %s 不是 1–%d 字符的字符串", index+1, field, max)}
		}
		timeVal := entry.Obj.Get("time")
		timeText, timeIsString := timeVal.Text()
		if !timeIsString ||
			contract.JsLen(contract.JsTrim(timeText)) == 0 ||
			contract.JsLen(timeText) > max {
			return bad("time")
		}
		// REQ-15 的「按当前时间高亮进行中」要求 time 能与当前时间比对：整帧拒、给独立原因码，
		// 既不静默丢那条（等于悄悄改掉操作者的当日计划），也不就地补零（把 7:30 猜成 07:30）
		if !contract.IsRundownTime(contract.JsTrim(timeText)) {
			return itemsOutcome{reasonCode: "time-format",
				detail: fmt.Sprintf("第 %d 条：%s", index+1, contract.RundownTimeHint)}
		}
		titleVal := entry.Obj.Get("title")
		titleText, titleIsString := titleVal.Text()
		if !titleIsString ||
			contract.JsLen(contract.JsTrim(titleText)) == 0 ||
			contract.JsLen(titleText) > max {
			return bad("title")
		}
		// note 可以是「缺字段 / null / 字符串」，其余一律整帧拒；字符串按原样留（不 trim）
		noteVal := entry.Obj.Get("note")
		noteIsSet := isUnset(noteVal) && !noteVal.IsNull()
		if noteIsSet && (!noteVal.IsString() || contract.JsLen(noteVal.Str) > max) {
			return bad("note")
		}
		noteText := ""
		if noteVal.IsString() {
			noteText = noteVal.Str
		}
		// done 只放行 undefined 与布尔值：显式 null 是形状错，不是「没勾」
		doneVal := entry.Obj.Get("done")
		if isUnset(doneVal) && !doneVal.IsBool() {
			return bad("done")
		}
		// 出盘字段：time / title 去首尾空白，note 缺省补空串，done 缺省补 false
		items = append(items, contract.ObjectOf(
			"time", contract.JsTrim(timeText),
			"title", contract.JsTrim(titleText),
			"note", noteText,
			"done", doneVal.IsBool() && doneVal.Bool,
		))
	}
	return itemsOutcome{ok: true, items: items}
}

// isUnset 对应 TS 的 `x !== undefined`：键不存在才是 undefined，显式 null 不算。
func isUnset(v *contract.Value) bool {
	return v != nil && v.Kind != contract.KindMissing
}

// jsTypeOf 复刻 detail 里的 `typeof raw`（缺失键在 TS 里是 undefined，null 的 typeof 是 object）。
func jsTypeOf(v *contract.Value) string {
	if v == nil || v.Kind == contract.KindMissing {
		return "undefined"
	}
	switch v.Kind {
	case contract.KindNull:
		return "object"
	case contract.KindBool:
		return "boolean"
	case contract.KindNumber:
		return "number"
	case contract.KindString:
		return "string"
	default: // 数组与普通对象在 JS 里都是 object
		return "object"
	}
}

// renderRundownDoc 是整份文档的序列化（键序固定，读回与 diff 都稳定）。
// 键序是契约：文档 `{rev, savedTs, items}`，条目 `{time, title, note, done}`。
func renderRundownDoc(doc RundownDoc) string {
	return contract.EncodeIndent(doc.Object()) + "\n"
}

// Object 把文档投影回有序对象（落盘与 hub 的单播载荷共用同一份键序）。
func (d RundownDoc) Object() *contract.Object {
	items := make([]*contract.Value, 0, len(d.Items))
	for _, item := range d.Items {
		items = append(items, contract.ObjectValue(item))
	}
	return contract.ObjectOf("rev", d.Rev, "savedTs", d.SavedTs, "items", contract.Array(items...))
}

// ReadResult 是读盘结果。
type ReadResult struct {
	Doc RundownDoc
	// Invalid 非空串 = 文件在盘但按契约不可用（缺文件不算，那是「未使用」态）
	Invalid string
}

// ReadRundownDoc 读清单文件：不存在 / 坏 JSON / 形状不合 / 超上界，一律退到空文档并给一个 `invalid` 码。
//
// 退到空文档而不是抛错，是让「手改坏了文件」表现为「清单暂时为空 + 一次可覆写的保存」，
// 不是让网关起不来（REQ-27）。原文件不会被删除；下一次成功保存会先把它复制成 `.local.bak`。
func ReadRundownDoc(file string) ReadResult {
	if !paths.FileExists(file) {
		return ReadResult{Doc: EmptyRundownDoc()}
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return ReadResult{Doc: EmptyRundownDoc(), Invalid: "read-failed: " + errShort(err)}
	}
	byteLen := len(data)
	if byteLen > PersistLimits.RundownMaxBytes {
		return ReadResult{Doc: EmptyRundownDoc(),
			Invalid: fmt.Sprintf("doc-too-large: 文件 %d 字节，上限 %d",
				byteLen, PersistLimits.RundownMaxBytes)}
	}
	parsed, err := contract.Parse(string(data))
	if err != nil {
		// 只给码，不给错误原文：JSON 语法错误消息会带上出错处附近的**原文片段**，
		// 而这份文件的内容是本机层正文（环节名 / 备注），不该经 lastError 落到状态端点
		return ReadResult{Doc: EmptyRundownDoc(), Invalid: "invalid-json"}
	}
	if parsed == nil || !parsed.IsObjectLike() {
		return ReadResult{Doc: EmptyRundownDoc(), Invalid: "doc-shape: 顶层不是对象"}
	}
	doc := parsed.Obj
	revVal := doc.Get("rev")
	if !revVal.IsInteger() || revVal.Num < 0 {
		return ReadResult{Doc: EmptyRundownDoc(), Invalid: "doc-shape: rev 不是非负整数"}
	}
	normalized := normalizeItems(doc.Get("items"))
	if !normalized.ok {
		return ReadResult{Doc: EmptyRundownDoc(), Invalid: normalized.reasonCode}
	}
	savedVal := doc.Get("savedTs")
	if !savedVal.IsNull() && !savedVal.IsFiniteNumber() {
		return ReadResult{Doc: EmptyRundownDoc(), Invalid: "doc-shape: savedTs 不是有限数或 null"}
	}
	savedTs := contract.Null()
	if savedVal.IsNumber() {
		savedTs = contract.Num(savedVal.Num)
	}
	return ReadResult{Doc: RundownDoc{Rev: int(revVal.Num), Items: normalized.items, SavedTs: savedTs}}
}

// SaveResult 是保存结果（对应 TS 的 `RundownSaveResult`：失败也带回**在盘**文档，
// 让调用方据此单播权威 `rundown.state`，而不是让页面自己猜）。
type SaveResult struct {
	OK         bool
	Doc        RundownDoc
	Bytes      int
	Backup     string
	ReasonCode string
	Detail     string
}

// SaveRundown 是整表替换 + `rev` 乐观并发（DEC-51 第 2 项）。
//
// 磁盘是唯一真相：每次保存都重读文件算当前 `rev`，于是运维在界面外手改文件也不会被静默覆盖 ——
// `rev` 不符就是**被拒**并回一份权威文档（调用方据此单播 `rundown.state`）。
// 成功时的新文档 `rev` 递增、`savedTs` 取注入时钟；失败时一个字节都不写。
//
// `payload` 是上行的 `{rev, items}` 那帧（可能缺字段 / 畸形）；`now` 为 nil 时退到墙上时钟
// （TS 的默认实参 `() => Date.now()`）。
func SaveRundown(file string, payload *contract.Object, now func() float64) SaveResult {
	current := ReadRundownDoc(file)
	base := current.Doc
	revVal := payload.Get("rev")
	if !revVal.IsInteger() || revVal.Num < 0 {
		return SaveResult{ReasonCode: "rev-shape",
			Detail: "rev 必须是非负整数（收到 " + revWord(revVal) + "）", Doc: base}
	}
	normalized := normalizeItems(payload.Get("items"))
	if !normalized.ok {
		return SaveResult{ReasonCode: normalized.reasonCode, Detail: normalized.detail, Doc: base}
	}
	rev := int(revVal.Num)
	if rev != base.Rev {
		return SaveResult{ReasonCode: "rev-conflict",
			Detail: fmt.Sprintf("请求 rev=%d，在盘 rev=%d（清单已被别的连接或手改推进）", rev, base.Rev),
			Doc:    base}
	}
	savedTs := float64(time.Now().UnixMilli())
	if now != nil {
		savedTs = now()
	}
	doc := RundownDoc{Rev: base.Rev + 1, Items: normalized.items, SavedTs: contract.Num(savedTs)}
	text := renderRundownDoc(doc)
	bytes := jsByteLength(text)
	if bytes > PersistLimits.RundownMaxBytes {
		return SaveResult{ReasonCode: "doc-too-large",
			Detail: fmt.Sprintf("整表 %d 字节，上限 %d", bytes, PersistLimits.RundownMaxBytes), Doc: base}
	}
	wrote := WriteAtomic(file, text)
	if !wrote.OK {
		return SaveResult{ReasonCode: wrote.ReasonCode, Detail: wrote.Detail, Doc: base}
	}
	return SaveResult{OK: true, Doc: doc, Bytes: wrote.Bytes, Backup: wrote.Backup}
}

// revWord 对应 TS 的 `typeof rev === "number" ? String(rev) : typeof rev`。
func revWord(v *contract.Value) string {
	if v.IsNumber() {
		return contract.FormatNumber(v.Num)
	}
	return jsTypeOf(v)
}

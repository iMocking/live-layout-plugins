// 名单追加的计划段（DEC-51 第 3 项 / DEC-85）：校验入站行、拼出新的 filter.rules 正文并
// 检查整份规则文本的字节上界；YAML 节点读写与原子写由 transport 层编排。
package persist

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// 与 `parseFilterList()` 同一类禁字符（制表符按既有装载放行）。
// 注意 `\t`（09）不在集合里、`\x7F`（DEL）也不在 —— 装载侧放行，写侧同一条尺。
var filterLineForbiddenRe = regexp.MustCompile("[\x00-\x08\x0B\x0C\x0E-\x1F]")

// AppendResult 是追加结果（对应 TS 的 `FilterAppendResult`：这一族没有回执帧，
// 成败就看这条 + `/status` 的 filter 读数；`Backup` 空串 = TS 的 null）。
type AppendResult struct {
	OK         bool
	File       string
	Bytes      int
	Created    bool
	Backup     string
	ReasonCode string // line-shape / line-empty / line-chars / line-too-long / read-failed / rules-too-large + 写盘四枚
	Detail     string
}

// FilterAppendPlan 是「校验行 + 物化新规则正文 + 字节上界」的结果。
type FilterAppendPlan struct {
	OK         bool
	Line       string
	NextRules  string
	Bytes      int
	ReasonCode string
	Detail     string
}

// FilterReadFailed 把写回前的本地覆盖配置读/解析失败落成 read-failed 结果（detail 由调用方给短句）。
func FilterReadFailed(detail string) AppendResult {
	return AppendResult{ReasonCode: "read-failed", Detail: detail}
}

// PlanFilterAppend 校验入站行，并把**当前生效**规则正文整体物化为「旧规则 + 新行」：
// 深合并里字符串是整体替换，不物化就会把模板/旧覆盖里的规则一起丢掉（DEC-85）。
//
// 拒绝只报数值（长度 / 字节），永不回显行内容 —— 行内容就是弹幕关键词，常常是观众昵称。
func PlanFilterAppend(effectiveRules string, raw *contract.Value) FilterAppendPlan {
	if raw == nil || !raw.IsString() {
		return FilterAppendPlan{ReasonCode: "line-shape",
			Detail: "line 不是字符串（收到 " + jsTypeOf(raw) + "）"}
	}
	// 换行要先于其它判定：一行里塞 `\n` 等于让一次追加写进两条规则，绕过单条上界
	if strings.ContainsRune(raw.Str, '\n') || strings.ContainsRune(raw.Str, '\r') ||
		filterLineForbiddenRe.MatchString(raw.Str) {
		return FilterAppendPlan{ReasonCode: "line-chars", Detail: "行内含换行或控制字符"}
	}
	line := contract.JsTrim(raw.Str)
	if contract.JsLen(line) == 0 {
		return FilterAppendPlan{ReasonCode: "line-empty", Detail: "整行空白"}
	}
	if contract.JsLen(line) > PersistLimits.FilterLineMaxChars {
		return FilterAppendPlan{ReasonCode: "line-too-long",
			Detail: fmt.Sprintf("行长 %d 字符，上限 %d",
				contract.JsLen(line), PersistLimits.FilterLineMaxChars)}
	}
	next := effectiveRules
	if next != "" && !strings.HasSuffix(next, "\n") {
		next += "\n"
	}
	next += line + "\n"
	bytes := jsByteLength(next)
	if bytes > PersistLimits.FilterRulesMaxBytes {
		return FilterAppendPlan{ReasonCode: "rules-too-large",
			Detail: fmt.Sprintf("追加后 %d 字节，上限 %d", bytes, PersistLimits.FilterRulesMaxBytes)}
	}
	return FilterAppendPlan{OK: true, Line: line, NextRules: next, Bytes: bytes}
}

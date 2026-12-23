// 名单追加（对应 apps/gateway/src/persist.ts 的 appendFilterLine，DEC-51 第 3 项）
package persist

import (
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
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
	ReasonCode string // line-shape / line-empty / line-chars / line-too-long / path-outside / read-failed / file-too-large + 写盘四枚
	Detail     string
}

// AppendFilterLine 往**当前生效**的名单文件追加一行。载荷只有行内容，没有路径参数（DEC-51 第 3 项）：
// 目标由调用方给（`effective.filterPath`），这里仍现算一遍限域 —— 初始值来自配置文件
// 而不是热改补丁，那条路没经过 `validatePatch`，不重算就是「写盘侧比读盘侧宽松」。
//
// 拒绝只报数值（长度 / 字节），永不回显行内容 —— 行内容就是弹幕关键词，常常是观众昵称。
func AppendFilterLine(path string, raw *contract.Value, configDir string) AppendResult {
	if raw == nil || !raw.IsString() {
		return AppendResult{ReasonCode: "line-shape",
			Detail: "line 不是字符串（收到 " + jsTypeOf(raw) + "）"}
	}
	// 换行要先于其它判定：一行里塞 `\n` 等于让一次追加写进两条规则，绕过单条上界
	if strings.ContainsRune(raw.Str, '\n') || strings.ContainsRune(raw.Str, '\r') ||
		filterLineForbiddenRe.MatchString(raw.Str) {
		return AppendResult{ReasonCode: "line-chars", Detail: "行内含换行或控制字符"}
	}
	line := contract.JsTrim(raw.Str)
	if contract.JsLen(line) == 0 {
		return AppendResult{ReasonCode: "line-empty", Detail: "整行空白"}
	}
	if contract.JsLen(line) > PersistLimits.FilterLineMaxChars {
		return AppendResult{ReasonCode: "line-too-long",
			Detail: fmt.Sprintf("行长 %d 字符，上限 %d",
				contract.JsLen(line), PersistLimits.FilterLineMaxChars)}
	}
	confined := paths.ConfineFilterPath(path, configDir)
	if !confined.OK || confined.Resolved == "" {
		// 不回显路径，也不区分「不存在」与「被限域」——装载侧同一条文案（AC-A-53）
		refusal := confined.Refusal
		if refusal == "" {
			refusal = "no-anchor"
		}
		return AppendResult{ReasonCode: "path-outside",
			Detail: "目标名单路径未通过限域判定（" + refusal + "）"}
	}
	target := confined.Resolved
	text := ""
	created := false
	if paths.FileExists(target) {
		data, err := os.ReadFile(target)
		if err != nil {
			return AppendResult{ReasonCode: "read-failed", Detail: errShort(err)}
		}
		text = string(data)
	} else {
		created = true
	}
	// `created` 只作回报字段：「无名单」是合法态，文件不在就按空表起头，
	// 目录由 `writeAtomic` 的 `mkdirSync(recursive)` 顺带建出（首行追加 = 建文件）
	newline := "\n"
	if strings.Contains(text, "\r\n") {
		newline = "\r\n"
	}
	next := text
	if contract.JsLen(text) > 0 && !strings.HasSuffix(text, "\n") {
		next += newline
	}
	next += line + newline
	bytes := jsByteLength(next)
	if bytes > PersistLimits.FilterFileMaxBytes {
		return AppendResult{ReasonCode: "file-too-large",
			Detail: fmt.Sprintf("追加后 %d 字节，上限 %d", bytes, PersistLimits.FilterFileMaxBytes)}
	}
	wrote := WriteAtomic(target, next)
	if !wrote.OK {
		return AppendResult{ReasonCode: wrote.ReasonCode, Detail: wrote.Detail}
	}
	return AppendResult{OK: true, File: target, Bytes: wrote.Bytes, Created: created, Backup: wrote.Backup}
}

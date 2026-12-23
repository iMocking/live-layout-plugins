// 不上屏名单（REQ-17）：每行一条规则、`#` 注释、空行容忍。
//
// 网关只负责装载与状态呈现；**上屏判定在 overlay 侧**（T-1.5），因为两侧要看到同一事实
// （REQ-25），过滤不能发生在广播之前。
//
// 限域判定不在本文件：见 internal/paths/confine.go 的 ConfineFilterPath（归属理由见 runtimecfg.go 头注释）。
package runtimecfg

import (
	"errors"
	"io/fs"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

// linePattern 是单条规则的禁字符：控制字符，但放行制表符（\x09）、换行（\x0A）与回车（\x0D），
// 与 TS 的 /[\x00-\x08\u000B\u000C\x0E-\x1F]/ 同一把尺（DEC-51 两侧同源）。
var linePattern = regexp.MustCompile("[\x00-\x08\x0b\x0c\x0e-\x1f]")

// FilterParseError 只记行号与原因，不把规则原文写进状态（REQ-34）。
type FilterParseError struct {
	Line   int
	Reason string
}

// FilterParse 是 parseFilterList 的返回（terms / parseErrors / lines）。
type FilterParse struct {
	Terms       []string
	ParseErrors []FilterParseError
	Lines       int
}

// ErrorObjects 给出线上形制（键序 line/reason = TS 字面量序）。
func (p FilterParse) ErrorObjects() []*contract.Object {
	return parseErrorObjects(p.ParseErrors)
}

func parseErrorObjects(errors []FilterParseError) []*contract.Object {
	out := make([]*contract.Object, 0, len(errors))
	for _, item := range errors {
		out = append(out, contract.ObjectOf("line", contract.Int(item.Line), "reason", item.Reason))
	}
	return out
}

// ParseFilterList 逐行判定：空行容忍 → 注释 → 控制字符 → 超长 → 收下。
//
// firstLine 对应 TS 的默认参 `firstLine = 1`（Go 无默认参：传 0 视作未给，取 1），
// 便于上层把多份来源拼进同一份文本后仍能报准全局行号。
// 长度上限按 UTF-16 码元计（contract.JsLen），与 JS 的 string.length 同口径。
func ParseFilterList(text string, firstLine int) FilterParse {
	if firstLine <= 0 {
		firstLine = 1
	}
	terms := []string{}
	parseErrors := []FilterParseError{}
	lines := splitLines(text)
	for index, line := range lines {
		no := index + firstLine
		trimmed := contract.JsTrim(line)
		if trimmed == "" {
			continue // 空行容忍
		}
		if strings.HasPrefix(trimmed, "#") {
			continue // 注释
		}
		// 控制字符查的是**未 trim 的整行**（行尾夹一个 \x01 也要跳行）
		if linePattern.MatchString(line) {
			parseErrors = append(parseErrors, FilterParseError{Line: no, Reason: "含控制字符"})
			continue
		}
		if contract.JsLen(trimmed) > FilterRuleMaxChars {
			parseErrors = append(parseErrors, FilterParseError{
				Line:   no,
				Reason: "单条规则超过 " + contract.FormatNumber(float64(FilterRuleMaxChars)) + " 字符",
			})
			continue
		}
		terms = append(terms, trimmed)
	}
	return FilterParse{Terms: terms, ParseErrors: parseErrors, Lines: len(lines)}
}

// splitLines 复刻 `text.split(/\r?\n/)`：只在换行前出现回车时吃掉那个回车。
func splitLines(text string) []string {
	parts := strings.Split(text, "\n")
	for i, part := range parts {
		if i == len(parts)-1 {
			break
		}
		if strings.HasSuffix(part, "\r") {
			parts[i] = strings.TrimSuffix(part, "\r")
		}
	}
	return parts
}

// FilterLoad 是名单装载结果（字段与 TS 的 FilterLoadResult 一一对应）。
type FilterLoad struct {
	Path string
	// Exists 是「读到内容」；被限域挡下与读不到都是 false（AC-A-53 的不可区分要求）。
	Exists bool
	// Terms 是生效规则（已去注释与空行）。
	Terms []string
	// ParseErrors 只记行号与原因，不把规则原文写进状态（REQ-34）。
	ParseErrors []FilterParseError
	LoadedTs    float64
	Lines       int
	Detail      string
	// Refused 是限域拒绝原因码（REQ-46）。状态端点**不列这个字段**（形状是逐字段手写的），
	// 它是给装载方与测试用的可诊断位；面向运维的拒绝文案走 ValidatePatch。
	Refused string
}

// ErrorObjects 给出坏行的线上形制（键序 line/reason）。
func (l FilterLoad) ErrorObjects() []*contract.Object { return parseErrorObjects(l.ParseErrors) }

// FilterLoadOptions 对应 TS 的 `{ now?, configDir? }`。
type FilterLoadOptions struct {
	// Now 是可注入时钟（毫秒），nil 时用本机时间。
	Now func() float64
	// ConfigDir 是限域锚点；空串对应 TS 的未传（只做词法判定）。
	ConfigDir string
}

// 名单装载的两句 detail：「读不到」与「被限域挡下」共用前一句，两种情形在可见输出上不可区分（AC-A-53）。
const (
	filterAbsentDetail = "名单文件不存在：按「无名单」运行"
	filterUnreadable   = "名单不可读："
)

// LoadFilterList 读名单：读不到文件是「无名单」状态，不是错误（REQ-27 的同一条不变量）。
func LoadFilterList(path string, opts FilterLoadOptions) FilterLoad {
	now := float64(time.Now().UnixMilli())
	if opts.Now != nil {
		now = opts.Now()
	}
	confined := paths.ConfineFilterPath(path, opts.ConfigDir)
	// 被拒时仍给出与「缺失」同形的结果对象：exists / terms / parseErrors / lines / detail 全部
	// 与 ENOENT 分支一致；Path 用词法解析结果（不 realpath、不进 detail、不带拒绝原因文案）。
	resolved := confined.Resolved
	if resolved == "" {
		resolved = confined.Lexical
	}
	if !confined.OK {
		return FilterLoad{
			Path: resolved, Exists: false, Terms: []string{}, ParseErrors: []FilterParseError{},
			LoadedTs: now, Lines: 0, Detail: filterAbsentDetail, Refused: confined.Refusal,
		}
	}
	text, readErr := os.ReadFile(resolved)
	if readErr != nil {
		code := readErrnoCode(resolved, readErr)
		detail := filterAbsentDetail
		if code != "ENOENT" {
			detail = filterUnreadable + code
		}
		return FilterLoad{
			Path: resolved, Exists: false, Terms: []string{}, ParseErrors: []FilterParseError{},
			LoadedTs: now, Lines: 0, Detail: detail,
		}
	}
	parsed := ParseFilterList(string(text), 1)
	detail := "载入 " + contract.FormatNumber(float64(len(parsed.Terms))) + " 条规则"
	if len(parsed.ParseErrors) > 0 {
		detail = "载入 " + contract.FormatNumber(float64(len(parsed.Terms))) + " 条规则，" +
			contract.FormatNumber(float64(len(parsed.ParseErrors))) + " 行被跳过"
	}
	return FilterLoad{
		Path: resolved, Exists: true, Terms: parsed.Terms, ParseErrors: parsed.ParseErrors,
		LoadedTs: now, Lines: parsed.Lines, Detail: detail,
	}
}

// readErrnoCode 把 Go 的读盘错误折成 Node 的 errno 名（detail 文案要用它，且只用于人读）。
//
// 已知口径差（已在交付说明登记）：Go 的 fs.ErrNotExist 同时覆盖 ENOENT 与 ENOTDIR，
// 于是「路径段是文件」这类形制在 Go 侧走「无名单」、在 Node 侧走 `名单不可读：ENOTDIR`；
// 其余无法判定的错误折成 ERR（Node 会给出具体码名）。
func readErrnoCode(resolved string, err error) string {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "ENOENT"
	case errors.Is(err, fs.ErrPermission):
		return "EACCES"
	case errors.Is(err, fs.ErrInvalid):
		return "EBADF"
	}
	if st, statErr := os.Stat(resolved); statErr == nil && st.IsDir() {
		return "EISDIR"
	}
	return "ERR"
}

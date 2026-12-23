// 不上屏名单（REQ-17）：每行一条规则、`#` 注释、空行容忍。
//
// 名单正文内联在本机覆盖配置 config.local.yaml 的 filter.rules（DEC-85）；
// 网关只负责装载与状态呈现；**上屏判定在 overlay 侧**（T-1.5），因为两侧要看到同一事实
// （REQ-25），过滤不能发生在广播之前。
package runtimecfg

import (
	"regexp"
	"strings"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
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
	// Exists 是「规则正文非空」（仅空白不计；只有注释也算文本）。
	Exists bool
	// Terms 是生效规则（已去注释与空行）。
	Terms []string
	// ParseErrors 只记行号与原因，不把规则原文写进状态（REQ-34）。
	ParseErrors []FilterParseError
	LoadedTs    float64
	Lines       int
	Detail      string
}

// ErrorObjects 给出坏行的线上形制（键序 line/reason）。
func (l FilterLoad) ErrorObjects() []*contract.Object { return parseErrorObjects(l.ParseErrors) }

// FilterLoadOptions 对应 TS 的 `{ now? }`。
type FilterLoadOptions struct {
	// Now 是可注入时钟（毫秒），nil 时用本机时间。
	Now func() float64
}

// filterAbsentDetail 是空规则正文的说明（不出现任何文件路径，DEC-85）。
const filterAbsentDetail = "无名单：按「无名单」运行"

// LoadFilterList 从 filter.rules 正文装载规则：空白正文是「无名单」状态，不是错误。
func LoadFilterList(rules string, opts FilterLoadOptions) FilterLoad {
	now := float64(time.Now().UnixMilli())
	if opts.Now != nil {
		now = opts.Now()
	}
	if contract.JsTrim(rules) == "" {
		return FilterLoad{
			Exists: false, Terms: []string{}, ParseErrors: []FilterParseError{},
			LoadedTs: now, Lines: 0, Detail: filterAbsentDetail,
		}
	}
	parsed := ParseFilterList(rules, 1)
	detail := "已载入 " + contract.FormatNumber(float64(len(parsed.Terms))) + " 条规则"
	if len(parsed.ParseErrors) > 0 {
		detail += "；" + contract.FormatNumber(float64(len(parsed.ParseErrors))) + " 行被跳过"
	}
	return FilterLoad{
		Exists: true, Terms: parsed.Terms, ParseErrors: parsed.ParseErrors,
		LoadedTs: now, Lines: parsed.Lines, Detail: detail,
	}
}

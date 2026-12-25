// 不上屏名单（REQ-17）：每行一条规则、`#` 注释、空行容忍。
//
// 名单正文内联在本机覆盖配置 config.local.yaml 的 filter.rules（DEC-85）；网关装载、判定并
// 在广播处执行裁剪。**判定落点由 DEC-96 §10.2 的 E0 改到服务端**（`hub.fanoutLocked` 与快照
// 窗口各按连接视图裁剪），代价是对 REQ-25「同一事实喂两个视图」开一处具名例外：本机层拿到的
// 仍是未裁剪的事实，只有观众可见层被剪掉命中项——这既是 REQ-17 的原文语义（「命中名单的消息
// 不进入观众可见层事件流，但仍在本机层可见」），也是播出面产物装不下一条匹配逻辑的结果
// （DEC-96 §10.3 实测余量 292 字节）。
package runtimecfg

import (
	"regexp"
	"strconv"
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

/* ============================ 命中判定（DEC-96 E0） ============================ */

// FilterSubject 是一条候选消息里能被名单命中的四个面。
// 带 UID 是因为 REQ-17 说的是「用户标识或关键词」：只给正文等于把名单悄悄实现成关键词表。
type FilterSubject struct {
	Text     string
	OpenID   string
	Nickname string
	UID      float64
	HasUID   bool
}

// Matches 判定候选是否命中已生效的规则（`Terms` 已是 parse 后去注释、去空行的形制）：
//   - 正文走**大小写不敏感的子串**——这是「关键词」那一半；
//   - 标识走**大小写不敏感的全等**（openId / nickname / uid 的十进制形制）——这是「用户标识」
//     那一半。标识刻意不用子串：名单里一条两位数的规则会静默吞掉一大批人，而静默正是本条
//     验收最难发现的那类失效（DEC-96 §10.2 点名过「假绿」）。
//
// 空正文不参与正文判定（否则一条空规则能命中一切）；装载失败（Exists=false）时 Terms 为空，
// 于是「无名单」= 全不命中，与 REQ-27 的静默降级口径一致。
func (l FilterLoad) Matches(sub FilterSubject) bool {
	if len(l.Terms) == 0 {
		return false
	}
	uid := ""
	if sub.HasUID {
		uid = strconv.FormatFloat(sub.UID, 'f', -1, 64)
	}
	for _, term := range l.Terms {
		if term == "" {
			continue
		}
		if sub.Text != "" && strings.Contains(strings.ToLower(sub.Text), strings.ToLower(term)) {
			return true
		}
		if strings.EqualFold(sub.OpenID, term) || strings.EqualFold(sub.Nickname, term) {
			return true
		}
		if uid != "" && uid == term {
			return true
		}
	}
	return false
}

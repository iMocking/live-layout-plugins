// Package redact 是日志与状态脱敏（承接退役前的 apps/gateway/src/redact.ts，T-1.2 / DEC-26 / REQ-34 / REQ-21）。
//
// 两层：
//  1. 按键名脱敏（结构化字段）：字段名长得像凭据就把值换成掩码，不看内容。
//  2. 按值形态脱敏（自由文本 / URL / 请求头）：`sessdata=…`、`Cookie: …`、高熵长串、
//     以及没有安全标签前缀的 6~10 位裸数字（房间号形态）。
//
// 判定形态与仓库扫描规则同口径：源码里禁止出现的字面量形态，等于日志里禁止出现的值形态。
//
// RE2 没有环视（JS 的 `(?<![\w.-])` 等），因此裸数字族与高熵族用手写扫描复刻，
// 判定条件与现盘谓词逐条对应（见 scanBareDigits 的注释）。
package redact

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// RedactedMark 是脱敏标记字面。
const RedactedMark = "[redacted]"

// sensitiveExact 是「整名即凭据」的集合（官方 /v2/app/start 的身份码参数就叫 code）。
// codeRef / reasonCode 这类「引用名 / 原因码」不在其中 —— 它们不是真值。
var sensitiveExact = map[string]bool{
	"code": true, "codevalue": true, "roomid": true, "room_id": true, "room_no": true,
	"secret": true, "token": true, "cookie": true, "sessdata": true, "buvid": true,
	"buvid3": true, "buvid4": true, "bili_jct": true, "dsid": true, "password": true,
	"passwd": true, "pwd": true, "authorization": true, "auth": true, "signature": true,
	"wbi": true,
}

// sensitivePartial 是「名字里含这些片段就按凭据处理」的判定族（逐条搬自 SENSITIVE_PARTIAL）。
// JS 用一条 alternation 正则；RE2 逐条 test 与整体 test 在布尔结果上等价。
var sensitivePartial = []string{
	`identity_?code`, `identitycode`, `房间号`, `身份码`, `access_?key`, `accesskey`,
	`access_?secret`, `accesssecret`, `app_?key`, `appkey`, `app_?secret`, `client_?secret`,
	`api_?key`, `private_?key`, `session_?(id|key|token)`, `sec_?(u_?id|u_?id)`,
	`refresh_?token`, `csrf`, `xsrf`, `set_?cookie`, `cookie_?(value|data)`,
	`user_?(info)?_?data`, `nickname_?(cipher|encrypted)`, `face_?url_?token`, `sign_?key`,
	`_token$`, `^token_`, `_secret$`, `^secret_`, `passwo?rd`, `credential`, ` bearer`,
}

var sensitivePartialRe = compileAll(sensitivePartial)

func compileAll(patterns []string) []*regexp.Regexp {
	out := make([]*regexp.Regexp, 0, len(patterns))
	for _, p := range patterns {
		out = append(out, regexp.MustCompile("(?i)"+p))
	}
	return out
}

var leadingTrailingUnderscore = regexp.MustCompile(`^[_-]+|[_-]+$`)

// IsSecretKeyName 判定键名是否按凭据处理（先转小写并剥掉首尾的 _ / -）。
func IsSecretKeyName(key string) bool {
	lower := leadingTrailingUnderscore.ReplaceAllString(strings.ToLower(key), "")
	if lower == "" {
		return false
	}
	if sensitiveExact[lower] {
		return true
	}
	for _, re := range sensitivePartialRe {
		if re.MatchString(lower) {
			return true
		}
	}
	return false
}

// maskedValueRe 是「掩码后的值形态」：审计时不算泄露（这正是脱敏层该产出的东西）。
var maskedValueRe = regexp.MustCompile(`(?i)^(?:set\(len=[0-9]+\)|placeholder|missing|redacted|\[redacted\]|\[masked\])$`)

// benignNumberKeys 是明确安全的短值键：它们的数字值不是房间号（时长 / 种子 / 端口 / 计数）。
var benignNumberKeys = map[string]bool{
	"seed": true, "port": true, "statusport": true, "wsport": true, "httpport": true,
	"v": true, "view": true, "version": true, "envelopeversion": true, "seq": true,
	"busseq": true, "ordinal": true, "index": true, "count": true, "n": true, "len": true,
	"length": true, "rules": true, "rulecount": true, "portused": true,
}

// benignNumberSuffix 是「以这些后缀结尾的键，其数字值按度量理解」。
var benignNumberSuffix = regexp.MustCompile(`(?i)(ms|secs?|seconds|minutes|bytes|kb|mb|counts?|nums?|totals?|ports?|seqs?|tss?|sizes?|indices?|indexes?|versions?|ids?refs?|refs?|steps|events|frames|ticks|pings)$`)

func isBenignNumberKey(key string, present bool) bool {
	if !present {
		return false
	}
	lower := strings.ToLower(key)
	return benignNumberKeys[lower] || benignNumberSuffix.MatchString(lower)
}

// ---------------------------------------------------------------------------
// 掩码表述（与 contract.MaskSecret 同规则；两份实现的同一性由契约件对账负责）
// ---------------------------------------------------------------------------

// jsSpaceClass 是 JS `\s` 的字符集（RE2 的 \s 少了 \v 与不换行空格等，故显式列出）。
// Go 的 RE2 不认 \uXXXX（那是 JS 的写法），一律换成 \x{…}；否则本包 init 即 panic，
// 网关在第一条日志之前就被自己拖死。字符集与 TS 的 jsSpaceClass 逐码点相同。
const jsSpaceInner = `\t\n\v\f\r \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`
const jsSpaceClass = `[` + jsSpaceInner + `]`

func isPlaceholder(value string) bool {
	trimmed := contract.JsTrim(value)
	for _, re := range placeholderRe {
		if re.MatchString(trimmed) {
			return true
		}
	}
	lower := strings.ToLower(trimmed)
	for _, word := range placeholderWords {
		if strings.Contains(lower, word) {
			return true
		}
	}
	return false
}

var placeholderRe = []*regexp.Regexp{
	regexp.MustCompile(`^$`),
	regexp.MustCompile(`(?s)^<.*>$`),
	regexp.MustCompile(`(?s)^\{\{.*\}\}$`),
	regexp.MustCompile(`(?i)^REPLACE_?ME$`),
	regexp.MustCompile(`(?i)^YOUR[_-].*`),
	regexp.MustCompile(`^(x|X){4,}$`),
	regexp.MustCompile(`^0+$`),
	regexp.MustCompile(`^\.\.\.$`),
}

var placeholderWords = []string{"example", "placeholder", "replace", "dummy", "fake", "todo", "changeme"}

// MaskSecret 是脱敏表述：只说在不在、多长，绝不回显原文（REQ-34）。
// defined=false 对应 JS 的 `undefined`（与空串不同形制）。
func MaskSecret(value string, defined bool) string {
	if !defined {
		return "missing"
	}
	if isPlaceholder(value) {
		return "placeholder"
	}
	return "set(len=" + strconv.Itoa(contract.JsLen(value)) + ")"
}

// describeValue 是掩码后的值摘要（只报在不在、多长）。
func describeValue(v *contract.Value) string {
	if v == nil || v.Kind == contract.KindMissing || v.Kind == contract.KindNull {
		return "missing"
	}
	switch v.Kind {
	case contract.KindString:
		return MaskSecret(v.Str, true)
	case contract.KindNumber, contract.KindBool:
		return "set(len=" + strconv.Itoa(contract.JsLen(contract.JsString(v))) + ")"
	default:
		return "set(len=" + strconv.Itoa(contract.JsLen(contract.Encode(v))) + ")"
	}
}

func isMaskedOrEmpty(value string) bool {
	trimmed := contract.JsTrim(value)
	if len(trimmed) > 0 && (trimmed[0] == '"' || trimmed[0] == '\'') {
		trimmed = trimmed[1:]
	}
	return maskedValueRe.MatchString(trimmed) || trimmed == ""
}

// ---------------------------------------------------------------------------
// 自由文本清洗
// ---------------------------------------------------------------------------

var cookieHeaderRe = regexp.MustCompile(`(?i)(?:^|` + jsSpaceClass + `|[,;])(cookie|set-cookie|authorization|x-bilibili-[^:` + jsSpaceInner + `]*)` + jsSpaceClass + `*[=:]` + jsSpaceClass + `*[^\r\n]*`)

// 行内赋值覆盖 `键=值` / `键: 值`（cookie 片段、query string、JSON 残片）。
// 键名与分隔符之间允许一个引号：不认它就无法审计自己刚写出的 NDJSON 行。
// 首组是 (?<![\w.-]) 的等价正形（RE2 无环视），回填时原样保留。
var inlineAssignmentRe = regexp.MustCompile(
	`(^|[^0-9A-Za-z_.\-])([A-Za-z_\x{4e00}-\x{9fa5}][0-9A-Za-z_\x{4e00}-\x{9fa5}]{1,31})(["']?)` +
		jsSpaceClass + `*([=:])` + jsSpaceClass +
		`*("([^"\n]{1,200})"|'([^'\n]{1,200})'|([^` + jsSpaceInner + `,;"'&}\]\[{]{1,200}))`)

var highEntropyClass = "ABCDEFGHIJKLMNOPQRSTUVWXYZ" + "abcdefghijklmnopqrstuvwxyz" +
	"01234" + "56789+/=_-"

func inHighEntropyClass(b byte) bool { return strings.IndexByte(highEntropyClass, b) >= 0 }

func hasDigitAndDigitLetter(run string) bool {
	digit, letter := false, false
	for i := 0; i < len(run); i++ {
		c := run[i]
		switch {
		case c >= '0' && c <= '9':
			digit = true
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'):
			letter = true
		}
	}
	return digit && letter
}

func isWordByte(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isJsSpaceByte(s string, i int) bool {
	switch s[i] {
	case ' ', '\t', '\n', '\v', '\f', '\r':
		return true
	}
	return false
}

func isDigitByte(b byte) bool { return b >= '0' && b <= '9' }

// boundaryOK 复刻 (?<![\w.-])：前一个字符不得是 ASCII 单词字符、点或连字符。
// JS 的 \w 只含 ASCII，因此非 ASCII 前缀（中文等）算放行。
func boundaryOK(s string, i int) bool {
	if i <= 0 {
		return true
	}
	prev := s[i-1]
	if prev == '.' || prev == '-' {
		return false
	}
	if prev >= 0x80 {
		return true
	}
	return !isWordByte(prev)
}

// bareDigitHit 是一次「6~10 位纯数字」命中；hasKey 区分 JS 的 undefined 与空串。
type bareDigitHit struct {
	start, end int
	key        string
	hasKey     bool
}

// scanBareDigits 复刻 BARE_DIGITS：
// 分支一 = 可选键名 + `[=:]` + 6~10 位数字（前缀需过 (?<![\w.-])，数字后不得再接数字）；
// 分支二 = 裸的 6~10 位数字，前缀不得是 [0-9=:/.A-Za-z_]。
// 超过 10 位的数字串在两条分支上都匹配不上（现盘如此：毫秒时间戳不会被命中）。
func scanBareDigits(s string) []bareDigitHit {
	hits := []bareDigitHit{}
	cursor := 0
	for cursor < len(s) {
		ds := -1
		for i := cursor; i < len(s); i++ {
			if isDigitByte(s[i]) {
				ds = i
				break
			}
		}
		if ds < 0 {
			break
		}
		de := ds
		for de < len(s) && isDigitByte(s[de]) {
			de++
		}
		if de-ds >= 6 && de-ds <= 10 {
			if hit, ok := labelledOrBare(s, ds, de); ok && hit.end > cursor {
				if hit.start < cursor {
					continue
				}
				hits = append(hits, hit)
				cursor = hit.end
				continue
			}
		}
		cursor = de
	}
	return hits
}

// labelledOrBare 判定数字串 [ds,de) 处构成哪一条分支，返回命中起点。
func labelledOrBare(s string, ds, de int) (bareDigitHit, bool) {
	p := ds
	for p > 0 && isJsSpaceByte(s, p-1) {
		p--
	}
	if p > 0 && (s[p-1] == '=' || s[p-1] == ':') {
		sep := p - 1
		q := sep
		for q > 0 && isJsSpaceByte(s, q-1) {
			q--
		}
		// 带键分支：键名止于 q（JS 先试这一支，因为它的最左起点更早）
		if key, keyStart, ok := keyEndingAt(s, q); ok && boundaryOK(s, keyStart) {
			return bareDigitHit{start: keyStart, end: de, key: key, hasKey: true}, true
		}
		// 无键分支：可选组不匹配，起点即 q
		if boundaryOK(s, q) {
			return bareDigitHit{start: q, end: de, hasKey: false}, true
		}
	}
	// 裸数字分支
	if ds > 0 {
		prev := s[ds-1]
		if isDigitByte(prev) || prev == '=' || prev == ':' || prev == '/' || prev == '.' ||
			prev == '_' || (prev >= 'a' && prev <= 'z') || (prev >= 'A' && prev <= 'Z') {
			return bareDigitHit{}, false
		}
	}
	return bareDigitHit{start: ds, end: de, hasKey: false}, true
}

// keyEndingAt 取以 q 结尾的最长键名（形制 [A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_]{0,31}）。
func keyEndingAt(s string, q int) (string, int, bool) {
	i := q
	for i > 0 && keyChar(s, i-1) {
		i--
	}
	if i >= q {
		return "", 0, false
	}
	// 上限 32 个码点：超出的部分按最左可容位置截（JS 的 {0,31} 是"最多 32 字符"）
	for contract.JsLen(s[i:q]) > 32 {
		i += runeLenAt(s, i)
	}
	// 首字符必须是字母 / 下划线 / CJK（数字开头的是值而不是键）
	for i < q && !keyFirstChar(s, i) {
		i += runeLenAt(s, i)
	}
	if i >= q {
		return "", 0, false
	}
	return s[i:q], i, true
}

func keyChar(s string, i int) bool {
	c := s[i]
	if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' {
		return true
	}
	if c >= 0x80 {
		return isCJK(runeAt(s, i))
	}
	return false
}

func keyFirstChar(s string, i int) bool {
	c := s[i]
	if isASCIIAlphaByte(c) || c == '_' {
		return true
	}
	if c >= 0x80 {
		return isCJK(runeAt(s, i))
	}
	return false
}

func runeAt(s string, i int) rune {
	for _, r := range s[i:] {
		return r
	}
	return 0
}

func runeLenAt(s string, i int) int {
	r := runeAt(s, i)
	n := len(string(r))
	if n == 0 {
		return 1
	}
	return n
}

func isCJK(r rune) bool { return r >= 0x4e00 && r <= 0x9fa5 }

func isASCIIAlphaByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// ScrubText 清洗自由文本：返回的串里不会再留有上述四类形态的原文。
//
// 顺序是 Cookie 头 → 行内赋值 → 高熵串 → 裸数字（与 TS 逐条一致）。
func ScrubText(text string) string {
	headers := replaceCookieHeader(text)
	assigned := replaceInlineAssignment(headers)
	entropy := replaceHighEntropy(assigned)
	return replaceBareDigits(entropy)
}

// TruncateScrubbed 是「先 scrub 后截断」的成对操作（顺序反过来会把密钥截成合法片段而漏检）。
func TruncateScrubbed(text string, max int) string {
	return contract.JsSlice(ScrubText(text), 0, max)
}

func replaceCookieHeader(text string) string {
	indexes := cookieHeaderRe.FindAllStringSubmatchIndex(text, -1)
	if indexes == nil {
		return text
	}
	var b strings.Builder
	last := 0
	for _, idx := range indexes {
		if idx[0] < last {
			continue
		}
		match := text[idx[0]:idx[1]]
		at := strings.IndexAny(match, "=:")
		name := contract.JsTrim(match[:at])
		b.WriteString(text[last:idx[0]])
		b.WriteString(name)
		b.WriteString("=")
		b.WriteString(RedactedMark)
		last = idx[1]
	}
	b.WriteString(text[last:])
	return b.String()
}

func replaceInlineAssignment(text string) string {
	indexes := inlineAssignmentRe.FindAllStringSubmatchIndex(text, -1)
	if indexes == nil {
		return text
	}
	var b strings.Builder
	last := 0
	for _, idx := range indexes {
		if idx[0] < last {
			continue
		}
		b.WriteString(text[last:idx[0]])
		whole := text[idx[0]:idx[1]]
		boundary := groupText(text, idx, 1)
		key := groupText(text, idx, 2)
		keyQuote := groupText(text, idx, 3)
		sep := groupText(text, idx, 4)
		dq := groupOptional(text, idx, 6)
		sq := groupOptional(text, idx, 7)
		bare := groupOptional(text, idx, 8)
		quote, value := "", ""
		switch {
		case dq.set:
			quote, value = `"`, dq.text
		case sq.set:
			quote, value = "'", sq.text
		default:
			value = bare.text
		}
		if !IsSecretKeyName(key) || isMaskedOrEmpty(contract.JsTrim(value)) {
			b.WriteString(whole)
		} else {
			// 保留键名引号 / 分隔符 / 值引号：`{"code":"…"}` 清洗后仍是合法 JSON
			b.WriteString(boundary)
			b.WriteString(key)
			b.WriteString(keyQuote)
			b.WriteString(sep)
			b.WriteString(quote)
			b.WriteString(describeValue(contract.Str(contract.JsTrim(value))))
			b.WriteString(quote)
		}
		last = idx[1]
	}
	b.WriteString(text[last:])
	return b.String()
}

type group struct {
	text string
	set  bool
}

func groupText(s string, idx []int, n int) string {
	if 2*n+1 < len(idx) && idx[2*n] >= 0 {
		return s[idx[2*n]:idx[2*n+1]]
	}
	return ""
}

func groupOptional(s string, idx []int, n int) group {
	if 2*n+1 < len(idx) && idx[2*n] >= 0 {
		return group{text: s[idx[2*n]:idx[2*n+1]], set: true}
	}
	return group{}
}

func replaceHighEntropy(text string) string {
	var b strings.Builder
	i := 0
	for i < len(text) {
		if !inHighEntropyClass(text[i]) {
			b.WriteByte(text[i])
			i++
			continue
		}
		j := i
		for j < len(text) && inHighEntropyClass(text[j]) {
			j++
		}
		run := text[i:j]
		if contract.JsLen(run) >= 28 && hasDigitAndDigitLetter(run) {
			b.WriteString(RedactedMark)
		} else {
			b.WriteString(run)
		}
		i = j
	}
	return b.String()
}

func replaceBareDigits(text string) string {
	hits := scanBareDigits(text)
	if len(hits) == 0 {
		return text
	}
	var b strings.Builder
	last := 0
	for _, hit := range hits {
		if hit.start < last {
			continue
		}
		if isBenignNumberKey(hit.key, hit.hasKey) {
			continue
		}
		numeric := digitTailLength(text, hit.end)
		labelled := ""
		if hit.hasKey {
			labelled = hit.key + "="
		}
		b.WriteString(text[last:hit.start])
		if hit.hasKey {
			b.WriteString(labelled)
		}
		b.WriteString(RedactedMark)
		b.WriteString(":")
		b.WriteString(strconv.Itoa(numeric))
		b.WriteString("位数字")
		last = hit.end
	}
	b.WriteString(text[last:])
	return b.String()
}

// digitTailLength 对应现盘的 `/[0-9]{6,10}$/.exec(match)?.[0].length`。
func digitTailLength(s string, end int) int {
	i := end
	for i > 0 && isDigitByte(s[i-1]) {
		i--
	}
	n := end - i
	if n > 10 {
		return 10
	}
	return n
}

// RedactValue 深拷贝并按键名脱敏（数组同样处理）；不改入参 —— 日志层不得污染运行期状态。
func RedactValue(v *contract.Value, depth int) *contract.Value {
	if depth > 6 {
		return contract.Str(RedactedMark)
	}
	if v == nil {
		return contract.Missing()
	}
	switch v.Kind {
	case contract.KindString:
		return contract.Str(ScrubText(v.Str))
	case contract.KindArray:
		items := make([]*contract.Value, 0, len(v.Arr))
		for _, item := range v.Arr {
			items = append(items, RedactValue(item, depth+1))
		}
		return contract.Array(items...)
	case contract.KindObject:
		out := contract.NewObject()
		for _, key := range v.Obj.Keys() {
			item := v.Obj.Get(key)
			if IsSecretKeyName(key) {
				out.Set(key, contract.Str(describeValue(item)))
			} else {
				out.Set(key, RedactValue(item, depth+1))
			}
		}
		return contract.ObjectValue(out)
	default:
		return v
	}
}

// LeakKind 四类命中形态（值与 TS 的 LeakKind 逐字一致）。
const (
	LeakSecretKey   = "secret-key"
	LeakHighEntropy = "high-entropy"
	LeakRoomIDShape = "room-id-shape"
	LeakCookieHdr   = "cookie-header"
)

// LeakHit 是命中片段的**形态**（键名 + 长度），不含原文：把原文再写进日志就是二次泄露。
type LeakHit struct {
	Kind  string
	Shape string
}

// FindLeaks 是审计器：报告「这段文本里还有敏感形态吗」（REQ-34 的可执行部分）。
func FindLeaks(text string) []LeakHit {
	hits := []LeakHit{}
	for _, idx := range cookieHeaderRe.FindAllStringSubmatchIndex(text, -1) {
		match := text[idx[0]:idx[1]]
		at := strings.IndexAny(match, "=:")
		value := contract.JsTrim(match[at+1:])
		name := groupText(text, idx, 1)
		if name == "" {
			name = "cookie"
		}
		if !isMaskedOrEmpty(value) && value != "" {
			hits = append(hits, LeakHit{Kind: LeakCookieHdr,
				Shape: strings.ToLower(name) + "=<len " + strconv.Itoa(contract.JsLen(value)) + ">"})
		}
	}
	for _, idx := range inlineAssignmentRe.FindAllStringSubmatchIndex(text, -1) {
		key := groupText(text, idx, 2)
		value := unquoteGroup(text, idx)
		if IsSecretKeyName(key) && !isMaskedOrEmpty(value) {
			hits = append(hits, LeakHit{Kind: LeakSecretKey,
				Shape: key + "=<len " + strconv.Itoa(contract.JsLen(value)) + ">"})
		}
	}
	i := 0
	for i < len(text) {
		if !inHighEntropyClass(text[i]) {
			i++
			continue
		}
		j := i
		for j < len(text) && inHighEntropyClass(text[j]) {
			j++
		}
		run := text[i:j]
		if contract.JsLen(run) >= 28 && hasDigitAndDigitLetter(run) {
			hits = append(hits, LeakHit{Kind: LeakHighEntropy,
				Shape: "<len " + strconv.Itoa(contract.JsLen(run)) + ">"})
		}
		i = j
	}
	for _, hit := range scanBareDigits(text) {
		if hit.hasKey && benignNumberKeys[strings.ToLower(hit.key)] {
			continue
		}
		tail := digitTailLength(text, hit.end)
		labelled := ""
		if hit.hasKey {
			labelled = hit.key + "="
		}
		hits = append(hits, LeakHit{Kind: LeakRoomIDShape,
			Shape: labelled + "<" + strconv.Itoa(tail) + " 位数字>"})
	}
	return hits
}

func unquoteGroup(s string, idx []int) string {
	for _, n := range []int{6, 7, 8} {
		if g := groupOptional(s, idx, n); g.set {
			return g.text
		}
	}
	return ""
}

// IsClean 报告一段文本是否干净。
func IsClean(text string) bool { return len(FindLeaks(text)) == 0 }

// AuditResult 是状态端点用的审计读数（只回计数与形态，不回原文）。
type AuditResult struct {
	Checked int
	Leaks   []LeakHit
}

// AuditLines 审计一批日志行（用于 /status 的 redaction 块）。
func AuditLines(lines []string) AuditResult {
	leaks := []LeakHit{}
	for _, line := range lines {
		leaks = append(leaks, FindLeaks(line)...)
	}
	return AuditResult{Checked: len(lines), Leaks: leaks}
}

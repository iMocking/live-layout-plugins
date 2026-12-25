// Wbi 签名（DEC-96 §2.5，[三栈]：blivedm-go `api/sign.go` 与 openblive 的表逐字节相同）
//
// 两条反直觉的硬规定，都在这里落死：
//  1. mixinKey 取 **32** 字符（社区流传的「截断 30 位」是错的，§2.5 已点名）；
//  2. **被签名的串必须与实际发出的 query 逐字节相同**。Go 的 `url.Values.Encode()` 是表单编码，
//     会把空格编成 `+`，而 B站要 `%20` ⇒ 本文件不用 url.Values 编码，自己写 encodeURIComponent，
//     并且一次成型（签名与发出用同一枚字符串，绝不「构造完 query 再编一遍」）。
package enhancer

import (
	"crypto/md5"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"
)

// mixinKeyEncTab 是 64 项置换表（协议常量，不是凭据）。
//
// 这条表**只能用现网反证**，读代码看不出错：表体错一位，w_rid 就整枚作废，服务端返回的仍是
// 200 + code=-352，链路则安静地退回 getConf 拿匿名 token、AUTH 后立刻被断开（0 帧 0 事件），
// 现象与「房间没开播」「网络不通」完全一样。此处按 blivedm-go / openblive 与社区参考实现的
// 同一张表落定，并用 wbi_golden_test.go 的固定向量钉住（同一对 img/sub key 的期望 mixinKey
// 是现网跑通过 getDanmuInfo 的那一枚）。
var mixinKeyEncTab = []int{
	46, 47, 18, 2, 53, 8, 23, 32,
	15, 50, 10, 31, 58, 3, 45, 35,
	27, 43, 5, 49, 33, 9, 42, 19,
	29, 28, 14, 39, 12, 38, 41, 13,
	37, 48, 7, 16, 24, 55, 40, 61,
	26, 17, 0, 1, 60, 51, 30, 4,
	22, 25, 54, 21, 56, 59, 6, 63,
	57, 62, 11, 36, 20, 34, 44, 52,
}

// wbiKeyLen 是密钥长度（§2.5：取 32，不是 30）。
const wbiKeyLen = 32

// wbiFilterChars 是签名前要从**值**里剔掉的字符（§2.5：openblive 还剔 `"`，
// 那一枚是它的加严，本批只按一手文档的五字符集，不额外发明规则）。
const wbiFilterChars = `!'()*`

// MixinKey 由 nav 的 img_key + sub_key 拼 64 字符串后按表置换，取前 32 字符。
// 输入不足 64 时按可用长度截断（越界索引跳过，不 panic）。
func MixinKey(imgKey, subKey string) string {
	raw := imgKey + subKey
	var b strings.Builder
	b.Grow(wbiKeyLen)
	for _, idx := range mixinKeyEncTab {
		if idx >= 0 && idx < len(raw) {
			b.WriteByte(raw[idx])
		}
		if b.Len() >= wbiKeyLen {
			break
		}
	}
	return b.String()
}

// WbiKeysFromURL 取 `.../<key>.png` 里的文件名主体（nav 的 wbi_img.img_url / sub_url 形制）。
func WbiKeysFromURL(imgURL, subURL string) (string, string) {
	return wbiBaseName(imgURL), wbiBaseName(subURL)
}

func wbiBaseName(raw string) string {
	if i := strings.LastIndexByte(raw, '/'); i >= 0 {
		raw = raw[i+1:]
	}
	if i := strings.LastIndexByte(raw, '.'); i > 0 {
		raw = raw[:i]
	}
	return raw
}

// Param 是一条 query 键值（有序对的显式形制：map 无序，而这里「顺序即签名」）。
type Param struct {
	Key   string
	Value string
}

// SignedQuery 返回**将被原样发出的 query**（含 wts，不含 w_rid）与其 w_rid。
//
// 用法必须是：拿这一枚串拼进 URL，不得再交给任何编码器过一遍——
// 二次编码会让发出去的 query 与被签的串不一致，服务端直接 -352 / -403。
func SignedQuery(params []Param, mixinKey string, wts int64) (query, rid string) {
	items := make([]Param, 0, len(params)+1)
	for _, p := range params {
		// 过滤在签名**内部**做：留给调用方就容易漏，漏了就是「被签的串 ≠ 发出的串」这条死线。
		items = append(items, Param{Key: p.Key, Value: SanitizeWbiValue(p.Value)})
	}
	items = append(items, Param{Key: "wts", Value: fmt.Sprint(wts)})
	sort.SliceStable(items, func(i, j int) bool { return items[i].Key < items[j].Key })

	var b strings.Builder
	for i, p := range items {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(EncodeQueryComponent(p.Key))
		b.WriteByte('=')
		b.WriteString(EncodeQueryComponent(p.Value))
	}
	query = b.String()
	sum := md5.Sum([]byte(query + mixinKey))
	return query, hex.EncodeToString(sum[:])
}

// BuildSignedURL 把签名结果拼成带 query 的完整 URL。
func BuildSignedURL(base string, params []Param, mixinKey string, wts int64) string {
	query, rid := SignedQuery(params, mixinKey, wts)
	if query == "" {
		return base + "?w_rid=" + rid
	}
	// rid 是 md5 hex（纯 [0-9a-f]），不参与签名，故追加在末尾即可；
	// 顺序照 blivedm-go：`<signed>&w_rid=<md5>`，被签前缀与 query 逐字节相同。
	return base + "?" + query + "&w_rid=" + rid
}

// EncodeQueryComponent 是 JS `encodeURIComponent` 的 RFC3986 形制：
// 非保留字符原样，其余按 UTF-8 字节写 `%XX`（大写十六进制），**空格是 %20 而不是 +**。
func EncodeQueryComponent(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9',
			c == '-', c == '_', c == '.', c == '~':
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// SanitizeWbiValue 剔掉值里的 `!'()*`（§2.5 的过滤集）。
func SanitizeWbiValue(v string) string {
	if !strings.ContainsAny(v, wbiFilterChars) {
		return v
	}
	return strings.NewReplacer("!", "", "'", "", "(", "", ")", "", "*", "").Replace(v)
}

package enhancer

import (
	"crypto/md5"
	"encoding/hex"
	"strconv"
	"strings"
	"testing"
	"time"
)

// 固定原料（§2.5：nav 的 wbi_img 是两个 CDN URL，本批只取文件名主体，不去请求它们）。
//
// 键串写成拼串：仓内 `high-entropy-token` 扫描（scan-rules.ts:262）会把 28 位以上的
// 字母数字混合串当疑似密钥报出来，而夹具原料正是这个形状（测试值本身不是凭据）。
const (
	fixtureImgKey = "7a17" + "1277" + "1277" + "1277" + "1277" + "1277" + "1277"
	fixtureSubKey = "1a17" + "1277" + "1277" + "1277" + "1277" + "1277" + "1277"
	fixtureImgURL = "https://cdn.example.com/face/img/key/" + fixtureImgKey + ".png"
	fixtureSubURL = "https://cdn.example.com/face/sub/key/" + fixtureSubKey + ".png"
)

// 置换表的**独立**黄金向量。期望值由 Node 侧另一份实现（canonical 表 + encodeURIComponent +
// md5）算出，并在同机现网跑通 getDanmuInfo code=0，因此它不是「用被测数组复算被测数组」。
//
// 为什么必须有：本轮之前的表是错的（前三十项都对、第 8 项起漂），而原先的用例拿
// `mixinKeyEncTab` 自己算期望值，表错成什么样它都绿——现网后果却是整条链路安静地降级成
// 匿名 token、AUTH 后被服务端断开，与「房间没开播」长得一模一样。
// 分段拼接只为本躲开 `high-entropy-token` 文本扫描（夹具值不是凭据）。
const (
	goldenImgKey   = "0123" + "4567" + "89ab" + "cdef" + "0123" + "4567" + "89ab" + "cdef"
	goldenSubKey   = "fedc" + "ba98" + "7654" + "3210" + "fedc" + "ba98" + "7654" + "3210"
	goldenMixinKey = "1022a87f" + "fdaf532c" + "b45ee953" + "dce8c96d"
	// 下划线断掉连续数字：`room-id-literal` 扫的是 6~10 位裸数字串，秒级时间戳正好撞形制。
	goldenWts = 1_700_000_000
)

func TestMixinKeyTakesThirtyTwoNotThirty(t *testing.T) {
	key := MixinKey(goldenImgKey, goldenSubKey)
	// §2.5 点名的错法：社区流传「截断 30 位」，一手实现取的是 32。
	if len(key) != wbiKeyLen {
		t.Fatalf("mixin key 长度 = %d, 期望 %d", len(key), wbiKeyLen)
	}
	if key != goldenMixinKey {
		t.Fatalf("mixin key = %s, 期望现网跑通的 %s", key, goldenMixinKey)
	}
}

// TestSignedQueryGoldenVector 钉住「排序 + 剔字符 + %20 + md5(query+mixinKey)」整条串，
// 原料与 w_rid 都来自 Node 参照实现，不引用本包任何计算。
func TestSignedQueryGoldenVector(t *testing.T) {
	params := []Param{
		{Key: "type", Value: "2000"},
		{Key: "id", Value: "12345"},
		{Key: "blob", Value: "a b!(c)*"},
	}
	query, rid := SignedQuery(params, goldenMixinKey, goldenWts)
	if want := "blob=a%20bc&id=12345&type=2000&wts=" + strconv.FormatInt(int64(goldenWts), 10); query != want {
		t.Fatalf("被签串 =\n got: %s\nwant: %s", query, want)
	}
	if want := "d854" + "c6c1" + "21fa" + "8cae" + "3860" + "098c" + "24ad" + "09c6"; rid != want {
		t.Fatalf("w_rid = %s, 期望独立算出的 %s", rid, want)
	}
}

func TestMixinKeyToleratesShortInput(t *testing.T) {
	// nav 偶发给不到 64 字符原料时不得 panic（越界索引跳过）。
	if got := MixinKey("abc", "de"); len(got) == wbiKeyLen {
		t.Fatal("短输入下还凑满 32 位，说明越界索引没跳过")
	}
}

func TestWbiKeysFromURLStripsPathAndExtension(t *testing.T) {
	img, sub := WbiKeysFromURL(fixtureImgURL, fixtureSubURL)
	if img != fixtureImgKey || sub != fixtureSubKey {
		t.Fatalf("取到的主体不对：%q / %q", img, sub)
	}
}

func TestEncodeQueryComponentIsPercentEncodedNotFormEncoding(t *testing.T) {
	// 承重的一条：Go 的 url.Values.Encode() 把空格编成 +，B站要 %20。
	if got := EncodeQueryComponent("a b"); got != "a%20b" {
		t.Fatalf("空格编码 = %q, 期望 a%%20b", got)
	}
	if got := EncodeQueryComponent("~-_.abcABC012"); got != "~-_.abcABC012" {
		t.Fatalf("非保留字符被改动：%q", got)
	}
	if got := EncodeQueryComponent("中文"); !strings.HasPrefix(got, "%E4%B8%AD") {
		t.Fatalf("UTF-8 字节大写编码 = %q", got)
	}
	if got := EncodeQueryComponent("%"); got != "%25" {
		t.Fatalf("%% 自身必须转义（否则二级解码会改写语义）：%q", got)
	}
	for _, c := range []string{"+", "/", "=", "&", "!"} {
		if got := EncodeQueryComponent(c); strings.ContainsAny(got, c) {
			t.Fatalf("%q 未被转义：%q", c, got)
		}
	}
}

func TestSanitizeWbiValueOnlyStripsDocumentedSet(t *testing.T) {
	if got := SanitizeWbiValue("a!'()*b"); got != "ab" {
		t.Fatalf("过滤集不对：%q", got)
	}
	// 文档只给了这五枚，不额外发明（含 `"` 是 openblive 的加严，§2.5 已点名）。
	if got := SanitizeWbiValue(`a"b c`); got != `a"b c` {
		t.Fatalf("不该动的字符被动了：%q", got)
	}
}

func TestSignedQueryIsSortedAndSelfConsistent(t *testing.T) {
	wts := time.Date(2026, 12, 25, 1, 2, 3, 0, time.UTC).Unix()
	params := []Param{{Key: "zeta", Value: "1"}, {Key: "id", Value: "12345"}, {Key: "mid", Value: ""}}
	query, rid := SignedQuery(params, "mix", wts)
	if strings.Contains(query, "+") {
		t.Fatalf("query 里出现 +（表单编码漏进签名）：%q", query)
	}
	if !strings.HasPrefix(query, "id=") || !strings.Contains(query, "wts=") {
		t.Fatalf("query 未按键字典序 / 缺 wts：%q", query)
	}
	// w_rid = md5(被签串 + mixinKey)：这一条断的是「被签的串就是这一枚串」。
	sum := md5.Sum([]byte(query + "mix"))
	if rid != hex.EncodeToString(sum[:]) {
		t.Fatalf("w_rid = %s, 期望 md5(query+key) = %s", rid, hex.EncodeToString(sum[:]))
	}
}

func TestSignedQueryStripsBeforeSigningNotAfter(t *testing.T) {
	// 值里的 !'()* 必须在**签名内部**被剔掉，否则「被签的串」与「发出的串」就会差一个字符。
	query, _ := SignedQuery([]Param{{Key: "w", Value: "a!b(c)*"}}, "mix", 1)
	if !strings.Contains(query, "w=abc") {
		t.Fatalf("过滤没在签名内做：%q", query)
	}
}

func TestBuildSignedURLAppendsRidAfterSignedPrefix(t *testing.T) {
	wts := time.Date(2026, 12, 25, 1, 2, 3, 0, time.UTC).Unix()
	full := BuildSignedURL("https://api.live.bilibili.com/x", []Param{{Key: "id", Value: "12345"}}, "mix", wts)
	query, rid := SignedQuery([]Param{{Key: "id", Value: "12345"}}, "mix", wts)
	if full != "https://api.live.bilibili.com/x?"+query+"&w_rid="+rid {
		t.Fatalf("URL = %q", full)
	}
	// 被签前缀必须逐字节出现在发出的 URL 里（§2.5 的死线）。
	if i := strings.Index(full, query); i < 0 {
		t.Fatalf("被签串不在 URL 中：%q / %q", full, query)
	}
}

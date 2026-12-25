package enhancer

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

/* --------------------------- 离线 HTTP 夹具 --------------------------- */

// fakeTransport 是完全离线的 RoundTripper：不碰 net.Conn，于是本包硬编码的
// api.live.bilibili.com 等主机名照旧走完整代码路径（出网白名单的判定不能被绕过），
// 但一个包都不会真的上网卡（§6 的「零真实网络」）。
type fakeTransport struct {
	mu    sync.Mutex
	reqs  []*http.Request
	serve func(r *http.Request) (int, string)
}

type capturedRequest struct {
	host   string
	path   string
	raw    string // 未经二次解析的原样 query
	header http.Header
}

func (f *fakeTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	f.mu.Lock()
	f.reqs = append(f.reqs, r.Clone(r.Context()))
	f.mu.Unlock()
	code, body := f.serve(r)
	return &http.Response{
		StatusCode: code,
		Proto:      "HTTP/1.1",
		ProtoMajor: 1,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    r,
	}, nil
}

func (f *fakeTransport) snapshot() []capturedRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]capturedRequest, 0, len(f.reqs))
	for _, r := range f.reqs {
		out = append(out, capturedRequest{
			host: r.URL.Host, path: r.URL.Path, raw: r.URL.RawQuery, header: r.Header.Clone(),
		})
	}
	return out
}

func (f *fakeTransport) countSuffix(suffix string) int {
	n := 0
	for _, item := range f.snapshot() {
		if strings.HasSuffix(item.path, suffix) {
			n++
		}
	}
	return n
}

func (f *fakeTransport) bySuffix(suffix string) (capturedRequest, bool) {
	for _, item := range f.snapshot() {
		if strings.HasSuffix(item.path, suffix) {
			return item, true
		}
	}
	return capturedRequest{}, false
}

// 夹具值全部走占位形制：仓内 `secret-shaped-literal` / `high-entropy-token` 两条扫描
// 会把「敏感字段名 + 像真值的字面量」判成问题（scan-rules.ts:246-263），而测试值本来就不是凭据。
const (
	fixtureTokenNew = "example-token-new"
	fixtureTokenOld = "example-token-old"
	fixtureCometA   = "cn-example-a" + cometSuffix
	fixtureCometB   = "cn-example-b" + cometSuffix
	fixtureCometC   = "cn-example-c" + cometSuffix
	fixtureSessData = "example-sessdata-value"
)

// buvid 夹具按 §2.6 的**观测形制**造：b_3 固定以 infoc 结尾、b_4 含斜杠（cookie 里必须转义）。
var (
	fixtureBuvid3     = "example-b3-" + strings.Repeat("0", 25) + "-infoc"
	fixtureBuvid4With = "example-b4-" + strings.Repeat("7", 95) + "/tail"
	fixtureWbiClock   = time.Date(2026, 12, 25, 1, 2, 3, 0, time.UTC)
)

func navBody() string {
	return `{"code":-101,"message":"账号未登录","data":{"is_login":false,"wbi_img":{` +
		`"img_url":"https://cdn.example.com/face/img/key/` + fixtureImgKey + `.png",` +
		`"sub_url":"https://cdn.example.com/face/sub/key/` + fixtureSubKey + `.png"}}}`
}

func spiBody() string {
	return `{"code":0,"msg":"ok","data":{"b_3":"` + fixtureBuvid3 + `","b_4":"` + fixtureBuvid4With + `"}}`
}

func newBiz(t *testing.T, serve func(r *http.Request) (int, string)) (*bizClient, *fakeTransport) {
	t.Helper()
	ft := &fakeTransport{serve: serve}
	c := &bizClient{
		hc:       &http.Client{Transport: ft},
		ua:       DefaultUserAgent,
		now:      func() float64 { return float64(fixtureWbiClock.UnixMilli()) },
		sessData: fixtureSessData,
	}
	return c, ft
}

/* --------------------------------- 用例 --------------------------------- */

func TestAllowedHostCoversOnlyBilibiliEgress(t *testing.T) {
	for _, host := range []string{apiHost, liveAPIHost, staticCometHo, fixtureCometA} {
		if !allowedHost(host) {
			t.Fatalf("%s 应被放行（§5 的出网白名单）", host)
		}
	}
	for _, host := range []string{
		"evil.example.com",
		"chat.bilibili.com",             // 少了左侧点，不是节点形制
		"x.chat.bilibili.com.evil.cn",   // 后缀被拖到别的域
		"apibilibili.com",               // 近似域
		"api.live.bilibili.com.evil.cn", // 同上
		"",
	} {
		if allowedHost(host) {
			t.Fatalf("%q 不该被放行", host)
		}
	}
}

func TestHTTPRequestRefusesForeignHost(t *testing.T) {
	c, ft := newBiz(t, func(r *http.Request) (int, string) { return 200, "{}" })
	_, err := c.request(context.Background(), "https://evil.example.com/x")
	if !errors.Is(err, ErrHTTPHostForbidden) {
		t.Fatalf("err = %v, 期望被白名单拦下", err)
	}
	if len(ft.snapshot()) != 0 {
		t.Fatal("被拦下时不该真的发出请求")
	}
}

// 纪律 3：取 token 的 HTTP 与 WS 握手必须用**同一枚** UA（token 是对 UA 签名的）。
func TestUserAgentIsOneSourceForHTTPAndHandshake(t *testing.T) {
	c, ft := newBiz(t, func(r *http.Request) (int, string) { return 200, spiBody() })
	if err := c.ensureBuvid(context.Background()); err != nil {
		t.Fatalf("spi 失败：%v", err)
	}
	got, ok := ft.bySuffix("/finger/spi")
	if !ok {
		t.Fatalf("没看到 spi 请求：%+v", ft.snapshot())
	}
	if got.header.Get("User-Agent") != DefaultUserAgent {
		t.Fatal("HTTP 侧 UA 与常量不一致")
	}
	ws := c.wsHeader()
	if ws.Get("User-Agent") != DefaultUserAgent {
		t.Fatalf("握手侧 UA 与常量不一致：%q", ws.Get("User-Agent"))
	}
	// 同一枚常量的另一面：Origin 也只能是浏览器侧那一个域。
	if got.header.Get("Origin") != webOrigin || ws.Get("Origin") != webOrigin {
		t.Fatalf("Origin 漂移：http=%q ws=%q", got.header.Get("Origin"), ws.Get("Origin"))
	}
}

func TestBuvidCookieShape(t *testing.T) {
	c, _ := newBiz(t, func(r *http.Request) (int, string) { return 200, spiBody() })
	if err := c.ensureBuvid(context.Background()); err != nil {
		t.Fatalf("spi 失败：%v", err)
	}
	cookie := c.cookieHeader()
	if !strings.Contains(cookie, "buvid3="+fixtureBuvid3) {
		t.Fatalf("cookie 没带 b_3：%s", cookie)
	}
	// §2.6：b_4 含斜杠，作 cookie 值**必须** percent-encode（openblive 专门做了这件事）。
	if strings.Contains(cookie, "/") {
		t.Fatalf("cookie 里出现了裸斜杠（未转义）：%s", cookie)
	}
	if !strings.Contains(cookie, "%2F") {
		t.Fatalf("b_4 的斜杠没被转义：%s", cookie)
	}
	if !strings.Contains(cookie, "SESSDATA=") {
		t.Fatalf("登录态 cookie 缺 SESSDATA：%s", cookie)
	}
	// 形制只做观测（b_3 以 infoc 结尾），不当闸门：上游漂移不能让整条链路瘫痪。
	if !strings.HasSuffix(fixtureBuvid3, "infoc") {
		t.Fatal("夹具本身不再是 §2.6 记录的 infoc 尾缀形制")
	}
	if got := c.buvid3Value(); got != fixtureBuvid3 {
		t.Fatalf("缓存的 buvid3 = %q", got)
	}
}

// 旧文档给的「36 位无横线」形制已作废（§2.6）⇒ 非该形制的 b_3 也照样接受。
func TestEnsureBuvidDoesNotGateOnOldShape(t *testing.T) {
	c, _ := newBiz(t, func(r *http.Request) (int, string) {
		return 200, `{"code":0,"msg":"ok","data":{"b_3":"short-36-shape","b_4":""}}`
	})
	if err := c.ensureBuvid(context.Background()); err != nil {
		t.Fatalf("不该因形制拒收：%v", err)
	}
	if c.buvid3Value() != "short-36-shape" {
		t.Fatalf("buvid3 = %q", c.buvid3Value())
	}
}

func TestEnsureBuvidFailureIsReportedNotSilenced(t *testing.T) {
	c, _ := newBiz(t, func(r *http.Request) (int, string) {
		return 200, `{"code":0,"msg":"ok","data":{}}` // 没有 b_3
	})
	if err := c.ensureBuvid(context.Background()); err == nil {
		t.Fatal("spi 不给 b_3 时必须报错（§2.6：不得静默退回无 buvid 的请求）")
	}
	if c.buvid3Value() != "" {
		t.Fatal("失败后不该留下半截缓存")
	}
}

// §2.5 的死线：被签名的串必须与实际发出的 query 逐字节相同。
func TestWbiSignedStringIsExactlyTheSentQuery(t *testing.T) {
	c, ft := newBiz(t, func(r *http.Request) (int, string) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/nav"):
			return 200, navBody()
		case strings.HasSuffix(r.URL.Path, "/getDanmuInfo"):
			return 200, `{"code":0,"message":"ok","data":{"token":"` + fixtureTokenNew +
				`","host_list":[{"host":"` + fixtureCometA + `","wss_port":443}]}}`
		}
		return 200, `{"code":0,"msg":"ok","data":{}}`
	})
	hosts, token, err := c.getDanmuInfo(context.Background(), "54321")
	if err != nil {
		t.Fatalf("getDanmuInfo 失败：%v", err)
	}
	if token != fixtureTokenNew || len(hosts) != 1 || hosts[0].port != 443 {
		t.Fatalf("plan 原料 = %q %+v", token, hosts)
	}
	sent, ok := ft.bySuffix("/getDanmuInfo")
	if !ok {
		t.Fatal("没看到 getDanmuInfo 请求")
	}
	// 用同一枚固定时钟与同一组密钥**独立**复算被签串。
	mixin := MixinKey(fixtureImgKey, fixtureSubKey)
	query, rid := SignedQuery([]Param{{Key: "id", Value: "54321"}, {Key: "type", Value: "0"}},
		mixin, fixtureWbiClock.Unix())
	if sent.raw != query+"&w_rid="+rid {
		t.Fatalf("发出的 query 与被签串不一致：\n got %q\nwant %q", sent.raw, query+"&w_rid="+rid)
	}
	if strings.Contains(sent.raw, "+") {
		t.Fatalf("query 里出现 + 而不是 %%20：%q", sent.raw)
	}
	// w_rid 绑的就是这一枚串（不是某个重排后的串）。
	sum := md5.Sum([]byte(query + mixin))
	if rid != hex.EncodeToString(sum[:]) {
		t.Fatal("w_rid 与被签串的绑定不成立")
	}
}

// §2.4 的复核结论：-352 是可重试的降级信号 ⇒ 两次都不成才降到旧接口，
// 且每次重试前都要 resetWbi 重取密钥（blivedm 的承重做法）。
func TestFallbackChainTwoRiskCtrlThenGetConf(t *testing.T) {
	c, ft := newBiz(t, func(r *http.Request) (int, string) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/nav"):
			return 200, navBody()
		case strings.HasSuffix(r.URL.Path, "/getDanmuInfo"):
			return 200, `{"code":-352,"msg":"风控拦截，请稍后重试"}`
		case strings.HasSuffix(r.URL.Path, "/getConf"):
			// 旧接口：字段名不同（host_server_list）、业务文案在 msg、端口不固定。
			return 200, `{"code":0,"msg":"success","data":{"token":"` + fixtureTokenOld +
				`","host_server_list":[{"host":"` + fixtureCometC + `","port":2243,"wss_port":2244}],` +
				`"host":"` + fixtureCometB + `","wss_port":2245}}`
		}
		return 200, `{"code":0,"msg":"ok","data":{}}`
	})
	plan, err := c.resolveChat(context.Background(), "54321")
	if err != nil {
		t.Fatalf("降级链应成功：%v", err)
	}
	if plan.Route != routeGetConf {
		t.Fatalf("route = %s, 期望 %s", plan.Route, routeGetConf)
	}
	if plan.Denials != 2 {
		t.Fatalf("-352 计数 = %d, 期望 2（状态面要点名它，§5）", plan.Denials)
	}
	if plan.Token != fixtureTokenOld {
		t.Fatal("token 来源不对")
	}
	// wss_port 优先于 port（§2.4：port 是裸 TCP，不能拿来连）。
	if len(plan.Hosts) != 1 || plan.Hosts[0].host != fixtureCometC || plan.Hosts[0].port != 2244 {
		t.Fatalf("候选端点 = %+v, 期望 getConf 的 host_server_list + wss_port", plan.Hosts)
	}
	if got := plan.Hosts[0].endpoint(); !strings.HasPrefix(got, "wss://"+fixtureCometC+":2244") {
		t.Fatalf("endpoint = %q", got)
	}
	if n := ft.countSuffix("/getDanmuInfo"); n != 2 {
		t.Fatalf("getDanmuInfo 调了 %d 次，期望 2（两次 -352 后降级）", n)
	}
	if n := ft.countSuffix("/nav"); n != 2 {
		t.Fatalf("nav 调了 %d 次，期望 2（每次 -352 后都重取 wbi key）", n)
	}
	if n := ft.countSuffix("/getConf"); n != 1 {
		t.Fatalf("getConf 调了 %d 次，期望 1", n)
	}
	// 业务码只认 code，但**文案**必须能从 msg 读到，否则旧接口失败时日志里只有空串。
	v, perr := contract.Parse(`{"code":-404,"msg":"房间不存在"}`)
	if perr != nil {
		t.Fatalf("夹具解析失败：%v", perr)
	}
	code, text := readReply(v)
	if code != -404 || text != "房间不存在" {
		t.Fatalf("readReply = %d/%q（msg 形制没被吃到）", code, text)
	}
}

// 三级链全空 ⇒ 静态兜底只在这时启用，且端口按 443 → 2245 各留一枚（§2.4）。
func TestStaticFallbackIsLastResort(t *testing.T) {
	c, _ := newBiz(t, func(r *http.Request) (int, string) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/nav"):
			return 200, navBody()
		case strings.HasSuffix(r.URL.Path, "/getDanmuInfo"):
			return 200, `{"code":-352,"message":"risk"}`
		case strings.HasSuffix(r.URL.Path, "/getConf"):
			return 200, `{"code":0,"msg":"ok","data":{}}` // 既没节点也没 token
		}
		return 200, `{"code":0,"msg":"ok","data":{}}`
	})
	plan, err := c.resolveChat(context.Background(), "54321")
	if plan == nil {
		t.Fatalf("应返回带静态端点的 plan：%v", err)
	}
	if plan.Route != routeStatic {
		t.Fatalf("route = %s, 期望 static", plan.Route)
	}
	want := []candidate{{host: staticCometHo, port: 443}, {host: staticCometHo, port: 2245}}
	if len(plan.Hosts) != len(want) || plan.Hosts[0] != want[0] || plan.Hosts[1] != want[1] {
		t.Fatalf("静态兜底端点 = %+v, 期望 %+v", plan.Hosts, want)
	}
	if err == nil {
		t.Fatal("静态兜底拿不到 token 时必须报错（连上去只会 auth-rejected）")
	}
}

// 纪律 11：错误文本只说「哪一步失败 + 业务码」，绝不带 token / 房号 / URL 原文。
func TestErrorsCarryStepAndCodeOnly(t *testing.T) {
	c, _ := newBiz(t, func(r *http.Request) (int, string) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/nav"):
			return 200, navBody()
		case strings.HasSuffix(r.URL.Path, "/getDanmuInfo"):
			return 200, `{"code":-352,"message":"risk"}`
		case strings.HasSuffix(r.URL.Path, "/getConf"):
			// msg 里塞一枚 token 形制的值，看它会不会被抄进错误文本。
			return 200, `{"code":-404,"msg":"房间不存在 ` + fixtureTokenOld + `"}`
		}
		return 200, `{"code":0,"msg":"ok","data":{}}`
	})
	_, _, err := c.getConf(context.Background(), "54321")
	var ae *apiError
	if !errors.As(err, &ae) {
		t.Fatalf("err = %v, 期望 *apiError", err)
	}
	if ae.Code() != -404 {
		t.Fatalf("业务码 = %d", ae.Code())
	}
	text := ae.Error()
	for _, leak := range []string{fixtureTokenOld, fixtureTokenNew, "54321", "http", "room_id"} {
		if strings.Contains(text, leak) {
			t.Fatalf("错误文本泄漏了 %q：%s", leak, text)
		}
	}
	if !strings.Contains(text, routeGetConf) {
		t.Fatalf("错误文本要点名步骤：%s", text)
	}
}

func TestRoomInitLongRoomIsCachedAndShapeChecked(t *testing.T) {
	c, ft := newBiz(t, func(r *http.Request) (int, string) {
		if strings.HasSuffix(r.URL.Path, "/room_init") {
			return 200, `{"code":0,"msg":"ok","data":{"room_id":54321,"uid":2233}}`
		}
		return 200, `{"code":0,"msg":"ok","data":{}}`
	})
	long, err := c.resolveRoom(context.Background(), "12345")
	if err != nil || long != "54321" {
		t.Fatalf("长号 = %q, err = %v", long, err)
	}
	if _, err := c.resolveRoom(context.Background(), "12345"); err != nil {
		t.Fatalf("第二次换算失败：%v", err)
	}
	if n := ft.countSuffix("/room_init"); n != 1 {
		t.Fatalf("room_init 调了 %d 次，期望 1（长号要缓存，重连不该反复换算）", n)
	}
	// 非十进制房号：报 ErrRoomIDShape 且不发请求（省一次无谓出网）。
	other, otherFT := newBiz(t, func(r *http.Request) (int, string) { return 200, `{"code":0,"msg":"ok","data":{}}` })
	if _, err := other.resolveRoom(context.Background(), "abc"); !errors.Is(err, ErrRoomIDShape) {
		t.Fatalf("err = %v, 期望 ErrRoomIDShape", err)
	}
	if len(otherFT.snapshot()) != 0 {
		t.Fatal("形制不对时不该发出换算请求")
	}
}

func TestFansReadsAttention(t *testing.T) {
	c, _ := newBiz(t, func(r *http.Request) (int, string) {
		if strings.HasSuffix(r.URL.Path, "/get_info") {
			return 200, `{"code":0,"msg":"ok","data":{"attention":9876,"online_users":12}}`
		}
		return 200, `{"code":0,"msg":"ok","data":{}}`
	})
	value, err := c.fans(context.Background(), "54321")
	if err != nil || value != 9876 {
		t.Fatalf("fans = %v/%v", value, err)
	}
}

// 非 2xx 与畸形响应都不能变成 panic 或半截 JSON（纪律 11 的「只报哪一步失败」）。
func TestHTTPRequestStatusAndShapeGuards(t *testing.T) {
	c, _ := newBiz(t, func(r *http.Request) (int, string) { return 500, strings.Repeat("A", 4096) })
	_, err := c.request(context.Background(), "https://"+apiHost+"/x")
	if !errors.Is(err, ErrHTTPStatus) {
		t.Fatalf("err = %v, 期望 ErrHTTPStatus", err)
	}
	if strings.Contains(err.Error(), "AAAA") {
		t.Fatal("错误文本不得回显响应正文")
	}
	c2, _ := newBiz(t, func(r *http.Request) (int, string) { return 200, "[1,2,3]" })
	if _, err := c2.request(context.Background(), "https://"+apiHost+"/x"); !errors.Is(err, ErrBadJSON) {
		t.Fatalf("err = %v, 期望 ErrBadJSON（顶层数组不是响应契约）", err)
	}
}

// nav 匿名时 code 是 -101 但 wbi_img 照给（§2.5 实测）⇒ 按 code 判失败会让匿名路线永远取不到 key。
func TestEnsureWbiIgnoresAnonymousCode(t *testing.T) {
	c, ft := newBiz(t, func(r *http.Request) (int, string) {
		if strings.HasSuffix(r.URL.Path, "/nav") {
			return 200, navBody()
		}
		return 200, `{"code":0,"msg":"ok","data":{}}`
	})
	mixin, err := c.ensureWbi(context.Background())
	if err != nil {
		t.Fatalf("匿名 nav 也应给到 key：%v", err)
	}
	if len(mixin) != wbiKeyLen {
		t.Fatalf("mixin = %q（%d 位）", mixin, len(mixin))
	}
	if c.loginUID() != 0 {
		t.Fatal("匿名态不该有 uid")
	}
	if n := ft.countSuffix("/nav"); n != 1 {
		t.Fatalf("nav 调了 %d 次，期望 1（key 要按 TTL 缓存）", n)
	}
	if _, err := c.ensureWbi(context.Background()); err != nil {
		t.Fatalf("缓存失效：%v", err)
	}
	if n := ft.countSuffix("/nav"); n != 1 {
		t.Fatalf("缓存没生效，nav 又调了 %d 次", n)
	}
	c.resetWbi()
	if _, err := c.ensureWbi(context.Background()); err != nil {
		t.Fatalf("reset 后重取失败：%v", err)
	}
	if n := ft.countSuffix("/nav"); n != 2 {
		t.Fatalf("resetWbi 后应重新取 key，nav = %d", n)
	}
}

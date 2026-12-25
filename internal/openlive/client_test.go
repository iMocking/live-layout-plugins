// 官方通道 HTTP 面的机检（T-3.2 验收方法第一条的 Go 侧对应物）。
//
// 假服务用 `httptest.NewTLSServer`：本通道硬要求 https，http 的假服务连不上，
// 而那道要求本身就是要断言的行为之一。
package openlive

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

const (
	testID     = "test-access-key-id"
	testSecret = "test-access-secret"
	// 回执里的 room_id / uid 刻意取五位数：长数字串会撞 `lint:repo` 的房间号形制规则。
	startOK = `{"code":0,"message":"ok","request_id":"req-1","data":{` +
		`"game_info":{"game_id":"game-abc"},` +
		`"websocket_info":{"auth_body":"{\"token\":\"t-1\"}","wss_link":["wss://a.example/ws","wss://b.example/ws"]},` +
		`"anchor_info":{"room_id":23854,"uid":99887,"open_id":"open-owner"}}}}`
)

// recorder 记下服务端**实际收到**的东西——「签的字节 == 发的字节」只能从收端验。
type recorder struct {
	mu      sync.Mutex
	hits    int
	paths   []string
	bodies  []string
	headers []http.Header
}

func (r *recorder) serve(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		r.mu.Lock()
		r.hits++
		r.paths = append(r.paths, req.URL.Path)
		r.bodies = append(r.bodies, string(body))
		r.headers = append(r.headers, req.Header.Clone())
		r.mu.Unlock()
		handler(w, req)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func (r *recorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.hits
}

func (r *recorder) last(t *testing.T) (string, string, http.Header) {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.hits == 0 {
		t.Fatal("服务端没收到请求")
	}
	i := r.hits - 1
	return r.paths[i], r.bodies[i], r.headers[i]
}

// servePlain 起一台**明文**假服务：护栏在位时请求发不出去（hits 恒 0），
// 撤掉护栏它就是真能应答的服务（hits 变 1）——用 TLS 端口冒充是测不出这一轴的，
// 那边「客户端报错」和「本地拒绝」在断言里长得一样。
func (r *recorder) servePlain(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		r.mu.Lock()
		r.hits++
		r.paths = append(r.paths, req.URL.Path)
		r.bodies = append(r.bodies, string(body))
		r.headers = append(r.headers, req.Header.Clone())
		r.mu.Unlock()
		handler(w, req)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func jsonHandler(body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, body)
	}
}

// newTestClient 把客户端指到假服务，并把那台主机列入出网白名单。
// testHost 是假服务的主机名。白名单比的是 Hostname()（不带端口），
// 所以列 127.0.0.1 而不是 Addr.String()。
const testHost = "127.0.0.1"

func newTestClient(t *testing.T, srv *httptest.Server) *Client {
	t.Helper()
	return &Client{
		Base:        srv.URL,
		Signer:      &Signer{AccessKeyID: testID, AccessKeySecret: testSecret},
		HTTP:        srv.Client(),
		EgressHosts: []string{testHost},
	}
}

// TestStartParsesOfficialEnvelope 逐字段断言 start 的回码映射与请求形制。
func TestStartParsesOfficialEnvelope(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(startOK))
	info, err := newTestClient(t, srv).Start(context.Background(), "AUTH-CODE", 42)
	if err != nil {
		t.Fatalf("Start 失败：%v", err)
	}
	if rec.count() != 1 {
		t.Errorf("出网次数 = %d, want 1", rec.count())
	}
	path, body, head := rec.last(t)
	if path != pathStart {
		t.Errorf("path = %s, want %s", path, pathStart)
	}
	// 键序与字段集：多写一枚字段就改变签名覆盖的字节，上游按 {code, app_id} 两枚收。
	if want := `{"code":"AUTH-CODE","app_id":42}`; body != want {
		t.Errorf("请求体 = %s, want %s", body, want)
	}
	if info.GameID != "game-abc" || info.AuthBody != `{"token":"t-1"}` {
		t.Errorf("game_id/auth_body = %q / %q", info.GameID, info.AuthBody)
	}
	if strings.Join(info.WSSLinks, ",") != "wss://a.example/ws,wss://b.example/ws" {
		t.Errorf("wss_link = %v", info.WSSLinks)
	}
	if info.RoomID != "23854" || info.UID != "99887" || info.OpenID != "open-owner" {
		t.Errorf("anchor_info = %s / %s / %s", info.RoomID, info.UID, info.OpenID)
	}
	if ct := head.Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json（不是它撞 4007）", ct)
	}
}

// TestSignatureCoversTheBytesActuallySent 是本文件最要紧的一条：
// 服务端按**它收到的**字节重算 md5 与 Authorization，两者都对上才证明
// 「签的那批字节」与「发出去的那批字节」是同一批——差一个字节即 4008。
func TestSignatureCoversTheBytesActuallySent(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(startOK))
	if _, err := newTestClient(t, srv).Start(context.Background(), "AUTH-CODE", 42); err != nil {
		t.Fatal(err)
	}
	_, body, head := rec.last(t)

	sum := md5.Sum([]byte(body))
	if got, want := head.Get("x-bili-content-md5"), hex.EncodeToString(sum[:]); got != want {
		t.Errorf("x-bili-content-md5 = %s, want 收端算出的 %s", got, want)
	}
	signed := map[string]string{}
	for _, k := range []string{
		headerAccessKeyID, headerContentMD5, headerSignatureMethod,
		headerSignatureNonce, headerSignatureVer, headerTimestamp,
	} {
		v := head.Get(k)
		if v == "" {
			t.Fatalf("签名头 %s 没发出去", k)
		}
		signed[k] = v
	}
	if got, want := head.Get("Authorization"), sign(SignString(signed), testSecret); got != want {
		t.Errorf("Authorization 与收端重算不符\n got: %s\nwant: %s", got, want)
	}
}

// TestHeartbeatBodyIsGameIDOnly 锁住那条容易被「顺手加个 app_id」破坏的形制：
// 上游 heartbeat 的 body 只有 game_id 一枚。
func TestHeartbeatBodyIsGameIDOnly(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(`{"code":0,"message":"ok","data":{}}`))
	if err := newTestClient(t, srv).Heartbeat(context.Background(), "game-abc"); err != nil {
		t.Fatal(err)
	}
	path, body, _ := rec.last(t)
	if want := `{"game_id":"game-abc"}`; body != want {
		t.Errorf("heartbeat 请求体 = %s, want %s", body, want)
	}
	if path != pathHeartbeat {
		t.Errorf("path = %s, want %s", path, pathHeartbeat)
	}
}

func TestEndBodyAndPath(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(`{"code":0,"message":"ok","data":{}}`))
	if err := newTestClient(t, srv).End(context.Background(), 42, "game-abc"); err != nil {
		t.Fatal(err)
	}
	path, body, _ := rec.last(t)
	if want := `{"app_id":42,"game_id":"game-abc"}`; body != want {
		t.Errorf("end 请求体 = %s, want %s", body, want)
	}
	if path != pathEnd {
		t.Errorf("path = %s, want %s", path, pathEnd)
	}
}

// TestBusinessCodeBecomesAPIError 断言信封里的 code/message/request_id 都进了错误对象，
// 并按 2026-12-25 的现网读数分类：7007 属业务层（签名已放行），4002 才是签名层。
func TestBusinessCodeBecomesAPIError(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(`{"code":7007,"message":"身份码错误","request_id":"req-9","data":null}`))
	_, err := newTestClient(t, srv).Start(context.Background(), "BAD-CODE", 42)
	var api *APIError
	if !errors.As(err, &api) {
		t.Fatalf("未拿到 APIError：%v", err)
	}
	if api.Code != 7007 || api.Message != "身份码错误" || api.RequestID != "req-9" || api.Op != "start" {
		t.Errorf("APIError = %+v", api)
	}
	if IsSignatureLayer(err) {
		t.Error("7007 被判成签名层错误（现网读数：它属业务层）")
	}
	if !strings.Contains(err.Error(), "request_id=req-9") {
		t.Errorf("错误文案没带 request_id：%v", err)
	}

	rec2 := &recorder{}
	srv2 := rec2.serve(t, jsonHandler(`{"code":4002,"message":"签名异常","data":null}`))
	err = newTestClient(t, srv2).Heartbeat(context.Background(), "game-abc")
	if !IsSignatureLayer(err) {
		t.Errorf("4002 未判成签名层：%v", err)
	}
}

// TestEndTreatsSessionGoneAsSuccess 锁「场次已关闭也算收尾成功」，并锁同一码在
// heartbeat / start 上**不被吞掉**——那里的含义是「项目异常关闭，要重开」而不是「收尾完成」。
func TestEndTreatsSessionGoneAsSuccess(t *testing.T) {
	for _, tc := range []struct {
		op   string
		code int
	}{
		{"start", 7000}, {"start", 7003}, {"heartbeat", 7000}, {"heartbeat", 7003},
	} {
		rec := &recorder{}
		srv := rec.serve(t, jsonHandler(
			`{"code":`+strconv.Itoa(tc.code)+`,"message":"已关闭","data":null}`))
		c := newTestClient(t, srv)
		var err error
		switch tc.op {
		case "start":
			_, err = c.Start(context.Background(), "CODE", 42)
		case "heartbeat":
			err = c.Heartbeat(context.Background(), "game-abc")
		}
		if err == nil {
			t.Errorf("%s 收到 code=%d 竟然成功", tc.op, tc.code)
			continue
		}
		if !IsSessionGone(err) {
			t.Errorf("%s 的 code=%d 未被 IsSessionGone 认出：%v", tc.op, tc.code, err)
		}
	}
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(`{"code":7003,"message":"项目已关闭","data":null}`))
	if err := newTestClient(t, srv).End(context.Background(), 42, "game-abc"); err != nil {
		t.Errorf("end 收到 7003 应算成功，实得 %v", err)
	}
	// 反向臂：end 只吞「已关闭」那一类码。写成「end 一律成功」的话上面那行照样绿。
	rec2 := &recorder{}
	srv2 := rec2.serve(t, jsonHandler(`{"code":4003,"message":"鉴权失败","data":null}`))
	if err := newTestClient(t, srv2).End(context.Background(), 42, "game-abc"); err == nil {
		t.Error("end 把 4003 也吞掉了")
	}
}

// TestLocalValidationSendsNothing 断言五道本地校验都在出网之前：
// 带签名的外呼一旦白打线上，既耗配额又暴露 access_key_id。
func TestLocalValidationSendsNothing(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(startOK))
	cases := []struct {
		name   string
		client *Client
		call   func(*Client) error
	}{
		{"身份码空白", newTestClient(t, srv),
			func(c *Client) error { _, err := c.Start(context.Background(), "  ", 42); return err }},
		{"app_id 非正", newTestClient(t, srv),
			func(c *Client) error { _, err := c.Start(context.Background(), "CODE", 0); return err }},
		{"没有签名器", &Client{Base: srv.URL, HTTP: srv.Client(),
			EgressHosts: []string{testHost}},
			func(c *Client) error { return c.Heartbeat(context.Background(), "game-abc") }},
		{"game_id 为空", newTestClient(t, srv),
			func(c *Client) error { return c.End(context.Background(), 42, "") }},
	}
	for _, tc := range cases {
		if err := tc.call(tc.client); err == nil {
			t.Errorf("%s：竟然发出了请求", tc.name)
		}
		if got := rec.count(); got != 0 {
			t.Errorf("%s：出网次数 = %d, want 0", tc.name, got)
		}
	}
}

// TestPlainHTTPBaseIsRejected 锁「不在明文链路上签名」：明文假服务是能应答的，
// 因此「没出网」这一读数只可能来自本地那道 scheme 校验。
func TestPlainHTTPBaseIsRejected(t *testing.T) {
	rec := &recorder{}
	srv := rec.servePlain(t, jsonHandler(`{"code":0,"data":{}}`))
	c := &Client{
		Base:        srv.URL,
		Signer:      &Signer{AccessKeyID: testID, AccessKeySecret: testSecret},
		EgressHosts: []string{testHost},
	}
	err := c.Heartbeat(context.Background(), "game-abc")
	if err == nil || !strings.Contains(err.Error(), "https") {
		t.Errorf("明文基点应被本地拒绝，实得 %v", err)
	}
	if got := rec.count(); got != 0 {
		t.Errorf("出网次数 = %d, want 0（明文链路上带签名头等于把 access_key_id 送出去）", got)
	}
}

// TestEgressAllowlistBlocksUnlistedHost 是密钥外泄面的一条锁：
// 白名单外的主机连一次请求都收不到，也就拿不到签名头。
func TestEgressAllowlistBlocksUnlistedHost(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(startOK))
	c := &Client{
		Base:   srv.URL,
		Signer: &Signer{AccessKeyID: testID, AccessKeySecret: testSecret},
		HTTP:   srv.Client(),
	}
	if _, err := c.Start(context.Background(), "CODE", 42); !errors.Is(err, ErrEgressDenied) {
		t.Errorf("未列入白名单的主机竟然放行：%v", err)
	}
	if rec.count() != 0 {
		t.Errorf("出网次数 = %d, want 0", rec.count())
	}
	// 控制臂：同一台主机列入白名单后就通——证明上面那条红是白名单挡的，不是地址写错。
	if _, err := newTestClient(t, srv).Start(context.Background(), "CODE", 42); err != nil {
		t.Errorf("列入白名单后应放行：%v", err)
	}
}

// TestRedirectIsNotFollowed 锁「3xx 不跟随」：跟一跳就能把 Authorization 送到第二台主机。
func TestRedirectIsNotFollowed(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(http.StatusFound)
	})
	err := newTestClient(t, srv).Heartbeat(context.Background(), "game-abc")
	var api *APIError
	if !errors.As(err, &api) || api.HTTP != http.StatusFound {
		t.Fatalf("302 应作为 http 层失败报出，实得 %v", err)
	}
	if got := rec.count(); got != 1 {
		t.Errorf("请求次数 = %d, want 1（跟随重定向会变成 2）", got)
	}
}

// TestUnexpectedResponseShapesAreRejected 覆盖「非 JSON」「顶层非对象」「空正文」「缺 code」四形制：
// 信封不合就报错，不放行成「成功但 data 为空」。
func TestUnexpectedResponseShapesAreRejected(t *testing.T) {
	cases := []struct{ name, body string }{
		{"HTML 错误页", `<!doctype html><html><body>gate 502</body></html>`},
		{"顶层是数组", `[{"code":0}]`},
		{"空正文", ``},
		{"缺 code", `{"message":"ok","data":{}}`},
		{"code 是串", `{"code":"0","data":{}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := &recorder{}
			srv := rec.serve(t, jsonHandler(tc.body))
			if err := newTestClient(t, srv).Heartbeat(context.Background(), "game-abc"); err == nil {
				t.Fatal("畸形响应应报错")
			}
			if rec.count() != 1 {
				t.Errorf("出网次数 = %d, want 1", rec.count())
			}
		})
	}
}

// TestStartDropsInsecureLinks 锁「非 wss 地址不上长连」：auth_body 里含令牌。
func TestStartDropsInsecureLinks(t *testing.T) {
	rec := &recorder{}
	srv := rec.serve(t, jsonHandler(`{"code":0,"data":{
		"game_info":{"game_id":"g1"},
		"websocket_info":{"auth_body":"AUTH","wss_link":["wss://a.example/ws","ws://b.example/ws",""]},
		"anchor_info":{}}}`))
	info, err := newTestClient(t, srv).Start(context.Background(), "CODE", 42)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(info.WSSLinks, ",") != "wss://a.example/ws" {
		t.Errorf("WSSLinks = %v, want 只剩那枚 wss", info.WSSLinks)
	}
	if info.InsecureLinks != 2 {
		t.Errorf("InsecureLinks = %d, want 2", info.InsecureLinks)
	}
	if info.RoomID != "" || info.UID != "" || info.OpenID != "" {
		t.Errorf("anchor_info 缺失时应留空串，实得 %q / %q / %q", info.RoomID, info.UID, info.OpenID)
	}

	rec2 := &recorder{}
	srv2 := rec2.serve(t, jsonHandler(`{"code":0,"data":{
		"game_info":{"game_id":"g1"},
		"websocket_info":{"auth_body":"AUTH","wss_link":["ws://only.example/ws"]}}}`))
	if _, err := newTestClient(t, srv2).Start(context.Background(), "CODE", 42); err == nil {
		t.Error("一枚可用长连地址都没有时不该成功")
	}
}

// TestSignerFromCredentialRejectsPlaceholder 锁 T-3.6 的入口：模板占位不能变成一次真外呼。
func TestSignerFromCredentialRejectsPlaceholder(t *testing.T) {
	good := contract.ObjectOf("accessKey", "abc123", "accessSecret", "def456")
	s, ok := SignerFromCredential(good)
	if !ok || s.AccessKeyID != "abc123" || s.AccessKeySecret != "def456" {
		t.Fatalf("可用凭据未换成签名器：%+v %v", s, ok)
	}
	for _, tc := range []struct {
		name  string
		entry *contract.Object
	}{
		{"缺 accessSecret", contract.ObjectOf("accessKey", "abc123")},
		{"空串", contract.ObjectOf("accessKey", "abc123", "accessSecret", "")},
		{"占位形制", contract.ObjectOf("accessKey", "{{ACCESS_KEY}}", "accessSecret", "def456")},
	} {
		if _, ok := SignerFromCredential(tc.entry); ok {
			t.Errorf("%s：竟然给出了签名器", tc.name)
		}
	}
	if _, ok := SignerFromCredential(nil); ok {
		t.Error("nil 条目应回 false")
	}
}

// 会话层测试的共用替身：假连接、假官方端点、把三样装进一枚 Source 的 harness。
//
// 两条纪律决定了这里的形式：
//  1. **默认 `go test ./...` 绝不触网**——HTTP 走 `httptest.NewTLSServer`（本通道硬要求 https，
//     明文假服务连不上，见 client_test.go 的 servePlain 注释），wss 走注入的 Dialer；
//     真网腿全部关在 `lh_live` 门后（live_probe_test.go）。
//  2. **时限一律调小到毫秒级**——20s 双心跳 / 180s 死线 / 5s 认证窗口是协议数，
//     但断言等不起；Options 存在的意义就是让这四档可注入（见 source.go 的 Options 注释）。
package openlive

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

/* -------------------------------- 假连接 -------------------------------- */

// inbound 是一条待交付的下行消息（帧字节，尚未解 WS 包头）。
type inbound struct {
	opcode int
	data   []byte
	err    error
}

// fakeConn 满足 Conn：读从脚本队列取，写全部留痕供断言。
//
// Close 必须能解开阻塞中的 ReadMessage——真实现的 runConn 靠「先关连接再等读协程」收尾
// （session.go 的 defer 注释点名了这条），假连接若只是 close(chan) 会把测试挂死。
type fakeConn struct {
	in       chan inbound
	dead     chan struct{}
	deadOnce sync.Once

	mu     sync.Mutex
	writes []written
}

type written struct {
	opcode int
	data   []byte
}

func newFakeConn() *fakeConn {
	return &fakeConn{in: make(chan inbound, 32), dead: make(chan struct{})}
}

func (c *fakeConn) ReadMessage() (int, []byte, error) {
	select {
	case msg, ok := <-c.in:
		if !ok {
			return 0, nil, ErrConnClosed
		}
		if msg.err != nil {
			return msg.opcode, nil, msg.err
		}
		return msg.opcode, msg.data, nil
	case <-c.dead:
		return 0, nil, ErrConnClosed
	}
}

func (c *fakeConn) WriteMessage(opcode int, data []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	select {
	case <-c.dead:
		return ErrConnClosed
	default:
	}
	c.writes = append(c.writes, written{opcode: opcode, data: append([]byte(nil), data...)})
	return nil
}

func (c *fakeConn) Close() error {
	c.deadOnce.Do(func() { close(c.dead) })
	return nil
}

// push 投一条下行消息（测试侧驱动）。
func (c *fakeConn) push(opcode int, data []byte) { c.in <- inbound{opcode: opcode, data: data} }

// pushErr 投一条读错误（模拟对端断流 / 协议垃圾）。
func (c *fakeConn) pushErr(err error) { c.in <- inbound{err: err} }

// frames 把若干线上包拼成一帧下行数据（op=5/8 一帧多包是常态）。
func (c *fakeConn) frames(packs ...[]byte) { c.push(OpcodeBinary, joinPackets(packs...)) }

// pushMessage 投一枚 op=5 的业务帧（正文是 JSON）。
func (c *fakeConn) pushMessage(body string) {
	c.frames(buildPacket(VerPlain, OpMessage, []byte(body)))
}

// pushAuthReply 投一枚 op=8 的认证回执（code 非 0 即未放行）。
func (c *fakeConn) pushAuthReply(code int) {
	c.frames(buildPacket(VerPlain, OpAuthReply,
		[]byte(fmt.Sprintf(`{"code":%d,"message":"reply"}`, code))))
}

// pushAuthOK / pushHeartbeatReply 是常用回执的形状糖。
func (c *fakeConn) pushAuthOK() { c.pushAuthReply(0) }

func (c *fakeConn) pushHeartbeatReply() {
	c.frames(buildPacket(VerPlain, OpHeartbeatReply, []byte(`{"online":1}`)))
}

// sent 返回已写出的帧（拷贝，避免与写协程抢）。
func (c *fakeConn) sent() []written {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]written(nil), c.writes...)
}

// ops 把已写出的帧解回上行包，只取操作码序列（AUTH / 心跳 / close 的次序断言用）。
// 解不出包（例如 close 帧）记 -1，仍留在序列里以保持次序。
func (c *fakeConn) ops() []int {
	var out []int
	for _, w := range c.sent() {
		packs, err := DecodeFrames(w.data)
		if err != nil || len(packs) == 0 {
			out = append(out, -1)
			continue
		}
		out = append(out, packs[0].Op)
	}
	return out
}

// countOp 数某一类上行帧（例如 OpAuth 必须恰好 1）。
func (c *fakeConn) countOp(op int) int {
	n := 0
	for _, got := range c.ops() {
		if got == op {
			n++
		}
	}
	return n
}

// bodyOf 取第 n 条已写出帧的正文（越界返回空串）。
func (c *fakeConn) bodyOf(n int) string {
	writes := c.sent()
	if n < 0 || n >= len(writes) {
		return ""
	}
	packs, err := DecodeFrames(writes[n].data)
	if err != nil || len(packs) == 0 {
		return ""
	}
	return string(packs[0].Body)
}

/* ------------------------------ 假官方端点 ------------------------------ */

// apiStub 是 /v2/app/{start,heartbeat,end} 的环回假服务（TLS：本通道只吃 https）。
type apiStub struct {
	srv *httptest.Server

	mu       sync.Mutex
	hits     map[string]int
	bodies   map[string][]string
	startOne func(attempt int) (int, string)
	hbOne    func(attempt int) (int, string)
	endOne   func(attempt int) (int, string)
}

func newAPIStub(t *testing.T, links []string, gameID string) *apiStub {
	t.Helper()
	a := &apiStub{hits: map[string]int{}, bodies: map[string][]string{}}
	a.startOne = func(int) (int, string) { return http.StatusOK, startBody(links, gameID) }
	a.hbOne = func(int) (int, string) { return http.StatusOK, `{"code":0,"message":"ok","data":{}}` }
	a.endOne = func(int) (int, string) { return http.StatusOK, `{"code":0,"message":"ok","data":{}}` }
	a.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		raw, _ := io.ReadAll(req.Body)
		_ = req.Body.Close()
		name := strings.TrimPrefix(req.URL.Path, "/v2/app/")
		a.mu.Lock()
		a.hits[name]++
		attempt := a.hits[name]
		a.bodies[name] = append(a.bodies[name], string(raw))
		var reply func(int) (int, string)
		switch name {
		case "start":
			reply = a.startOne
		case "heartbeat":
			reply = a.hbOne
		case "end":
			reply = a.endOne
		}
		a.mu.Unlock()
		if reply == nil {
			http.Error(w, `{"code":404,"message":"no such path"}`, http.StatusNotFound)
			return
		}
		status, body := reply(attempt)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(a.srv.Close)
	return a
}

// startBody 造一枚正常回执。room_id / uid 取五位数以内（房间号形制规则，同 client_test.go:26）。
func startBody(links []string, gameID string) string {
	quoted := make([]string, len(links))
	for i, link := range links {
		quoted[i] = `"` + link + `"`
	}
	return `{"code":0,"message":"ok","request_id":"r-1","data":{` +
		`"game_info":{"game_id":"` + gameID + `"},` +
		`"websocket_info":{"auth_body":"{\"token\":\"a\"}","wss_link":[` + strings.Join(quoted, ",") + `]},` +
		`"anchor_info":{"room_id":23854,"uid":99887,"open_id":"open-owner"}}}}`
}

// denyBody 造一枚被业务码拒掉的回执。
func denyBody(code int) string {
	return fmt.Sprintf(`{"code":%d,"message":"denied","request_id":"r-2","data":{}}`, code)
}

// hitsOf 读某端点的请求数；bodiesOf 读它收到的请求体（断 game_id 有没有传错）。
func (a *apiStub) hitsOf(name string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.hits[name]
}

func (a *apiStub) bodiesOf(name string) []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.bodies[name]...)
}

func (a *apiStub) resetHits() {
	a.mu.Lock()
	a.hits = map[string]int{}
	a.bodies = map[string][]string{}
	a.mu.Unlock()
}

// forceStart / forceHeartbeat / forceEnd 换掉某端点的应答（注入形制变化）。
func (a *apiStub) forceStart(fn func(attempt int) (int, string)) {
	a.mu.Lock()
	a.startOne = fn
	a.mu.Unlock()
}

func (a *apiStub) forceHeartbeat(fn func(attempt int) (int, string)) {
	a.mu.Lock()
	a.hbOne = fn
	a.mu.Unlock()
}

func (a *apiStub) forceEnd(fn func(attempt int) (int, string)) {
	a.mu.Lock()
	a.endOne = fn
	a.mu.Unlock()
}

// client 用假服务地址装一枚 Client（EgressHosts 必须显式给环回，否则出网白名单会挡下它）。
func (a *apiStub) client() *Client {
	signer, ok := SignerFromValues(testID, testSecret)
	if !ok {
		panic("夹具签名器构造失败")
	}
	return &Client{
		Base:        a.srv.URL,
		Signer:      signer,
		HTTP:        a.srv.Client(),
		EgressHosts: []string{"127.0.0.1"},
	}
}

/* -------------------------------- harness -------------------------------- */

// dialHub 记录每次拨号的端点与产出的假连接（重连轮次因此可数）。
type dialHub struct {
	mu      sync.Mutex
	conns   []*fakeConn
	targets []string
	err     error
}

func (h *dialHub) Dial(_ context.Context, endpoint string) (Conn, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.targets = append(h.targets, endpoint)
	if h.err != nil {
		return nil, h.err
	}
	conn := newFakeConn()
	h.conns = append(h.conns, conn)
	return conn, nil
}

func (h *dialHub) setErr(err error) {
	h.mu.Lock()
	h.err = err
	h.mu.Unlock()
}

func (h *dialHub) count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.targets)
}

func (h *dialHub) last() *fakeConn {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.conns) == 0 {
		return nil
	}
	return h.conns[len(h.conns)-1]
}

func (h *dialHub) nth(n int) *fakeConn {
	h.mu.Lock()
	defer h.mu.Unlock()
	if n < 0 || n >= len(h.conns) {
		return nil
	}
	return h.conns[n]
}

func (h *dialHub) all() []*fakeConn {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]*fakeConn(nil), h.conns...)
}

func (h *dialHub) targetsSeen() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.targets...)
}

// harness 是一台装好全部接缝的官方通道：假端点、假连接、留痕的回调与日志。
type harness struct {
	src  *Source
	api  *apiStub
	dial *dialHub

	mu       sync.Mutex
	events   []*contract.Object
	statuses []*contract.Object
	notes    []loggedNote
}

type loggedNote struct {
	level string
	msg   string
	text  string
}

// harnessOptions 是给单个测试的旋钮（零值 = 快档默认）。
type harnessOptions struct {
	links      []string
	gameID     string
	tweak      func(o *Options)
	startReply func(attempt int) (int, string)
	hbReply    func(attempt int) (int, string)
	dialErr    error
	// 三面门槛旋钮：任一置位即让 Start 停在对应理由码上（零值 = 凭据齐备、会真出网）。
	noCredential bool  // ⇒ 不给 access_key/secret
	noAppID      bool  // ⇒ app_id 保持 0
	noAuthCode   bool  // ⇒ 身份码留空
	appID        int64 // <=0 且 noAppID=false ⇒ 填一枚占位正值（不是真项目号）
	authCode     string
}

// newHarness 装一台 harness 并 Start。Start 只同步派发首条状态，会话循环在协程里跑，
// 因此本函数**不等**任何网络事件——需要「已拨通」的测试自行 waitFor。
func newHarness(t *testing.T, ho harnessOptions) *harness {
	t.Helper()
	links := ho.links
	if links == nil {
		links = []string{"wss://a.example/ws", "wss://b.example/ws"}
	}
	if ho.gameID == "" {
		ho.gameID = "g-1"
	}
	api := newAPIStub(t, links, ho.gameID)
	if ho.startReply != nil {
		api.forceStart(ho.startReply)
	}
	if ho.hbReply != nil {
		api.forceHeartbeat(ho.hbReply)
	}
	hub := &dialHub{err: ho.dialErr}

	now := func() float64 { return float64(time.Now().UnixMilli()) }
	opts := Options{
		Dialer:           hub,
		HTTP:             api.client(),
		Now:              now,
		Rand:             func() float64 { return 0.5 }, // 抖动取中值 ⇒ 退避可复算
		LinkHeartbeat:    10 * time.Second,              // 默认关到测试等不到的长度，需要它时用 tweak 打开
		ProjectHeartbeat: 10 * time.Second,
		AuthReply:        10 * time.Second,
		IdleTimeout:      10 * time.Second,
		HeartbeatLimit:   10 * time.Second,
		DialTimeout:      2 * time.Second,
		HTTPTimeout:      3 * time.Second,
		EndTimeout:       2 * time.Second,
		BackoffMin:       2 * time.Millisecond,
		BackoffMax:       8 * time.Millisecond,
	}
	if ho.tweak != nil {
		ho.tweak(&opts)
	}
	h := &harness{src: New(opts), api: api, dial: hub}

	h.src.OnEvent(func(env *contract.Object) {
		h.mu.Lock()
		h.events = append(h.events, env)
		h.mu.Unlock()
	})
	h.src.OnStatus(func(st *contract.Object) {
		h.mu.Lock()
		h.statuses = append(h.statuses, st.Clone())
		h.mu.Unlock()
	})
	// New 已把 nil 换成丢弃器，这里补装留痕版（Start 之前装，不与其它协程争）。
	h.src.opts.Log = func(level, msg string, fields *contract.Object) {
		text := ""
		if fields != nil {
			text = contract.Encode(fields)
		}
		h.mu.Lock()
		h.notes = append(h.notes, loggedNote{level: level, msg: msg, text: text})
		h.mu.Unlock()
	}

	ctx := source.Context{RoomID: "23854", Now: opts.Now}
	ctx.Open.CredentialRef = "default"
	if !ho.noCredential {
		ctx.Open.AccessKeyID = testID
		ctx.Open.AccessKeySecret = testSecret
	}
	if !ho.noAppID {
		ctx.Open.AppID = ho.appID
		if ctx.Open.AppID <= 0 {
			ctx.Open.AppID = 4242
		}
	}
	if !ho.noAuthCode {
		ctx.Open.AuthCode = ho.authCode
		if ctx.Open.AuthCode == "" {
			ctx.Open.AuthCode = "sample-open-code"
		}
	}
	h.src.Start(ctx)
	t.Cleanup(func() { h.src.Stop() })
	return h
}

/* -------------------------------- 断言小工具 -------------------------------- */

// waitFor 轮询到条件成立（超时即 Fatal，并附上最后一条状态读数）。
func (h *harness) waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("等待超时：%s；最后状态=%s；事件 %d 条；日志 %d 条",
		what, h.lastStatusText(), len(h.eventList()), len(h.noteList()))
}

// waitDial 等第 n 次拨号发生并返回那条假连接（n 从 1 起）。
func (h *harness) waitDial(t *testing.T, n int) *fakeConn {
	t.Helper()
	h.waitFor(t, 2*time.Second, fmt.Sprintf("第 %d 次拨号", n), func() bool {
		return h.dial.count() >= n
	})
	conn := h.dial.nth(n - 1)
	if conn == nil {
		t.Fatalf("拨号计数到了 %d 但连接未登记", n)
	}
	return conn
}

// connect 拨通第 n 条连接并送上 code=0 的 AUTH 回执，等到状态面出现 connected。
func (h *harness) connect(t *testing.T, n int) *fakeConn {
	t.Helper()
	conn := h.waitDial(t, n)
	conn.pushAuthOK()
	h.waitFor(t, 2*time.Second, "状态进入 connected", func() bool { return h.lastState() == stateConnected })
	return conn
}

func (h *harness) lastStatusText() string {
	st := h.src.LastStatus()
	if st == nil {
		return "(无)"
	}
	return contract.Encode(st)
}

func (h *harness) eventList() []*contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]*contract.Object(nil), h.events...)
}

func (h *harness) noteList() []loggedNote {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]loggedNote(nil), h.notes...)
}

func (h *harness) statusList() []*contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]*contract.Object(nil), h.statuses...)
}

// lastReason 读状态面最新一条的 reasonCode。
func (h *harness) lastReason() string { return h.src.LastStatus().Get("reasonCode").StringOr("") }

// lastState 读状态面最新一条的 state。
func (h *harness) lastState() string { return h.src.LastStatus().Get("state").StringOr("") }

// sawReason 报告是否**出现过**某枚理由码（退避重连会把旧码盖掉，只读末位会漏）。
func (h *harness) sawReason(code string) bool {
	for _, st := range h.statusList() {
		if st.Get("reasonCode").StringOr("") == code {
			return true
		}
	}
	return false
}

// sawState 报告某状态是否出现过。
func (h *harness) sawState(state string) bool {
	for _, st := range h.statusList() {
		if st.Get("state").StringOr("") == state {
			return true
		}
	}
	return false
}

// reasonAfter 报告在「第 n 条状态之后」是否出现过某理由码（多轮场景里排除上一轮的旧码）。
func (h *harness) reasonAfter(n int, code string) bool {
	list := h.statusList()
	for i := n; i < len(list); i++ {
		if list[i].Get("reasonCode").StringOr("") == code {
			return true
		}
	}
	return false
}

// statusNum 读当前状态面上的一个计数（键必须存在，否则 Fatal）。
func (h *harness) statusNum(t *testing.T, key string) float64 {
	t.Helper()
	v := h.src.LastStatus().Get(key)
	n, ok := v.Number()
	if !ok {
		t.Fatalf("状态面键 %s 不可读为数字: %v（键名拼错或该键是条件写入）", key, v)
	}
	return n
}

// statusCount 读**条件写入**的那批计数键（buildStatusLocked 里 0 就不写的档位）：缺省即 0。
func (h *harness) statusCount(t *testing.T, key string) float64 {
	t.Helper()
	v := h.src.LastStatus().Get(key)
	if v.Kind == contract.KindMissing {
		return 0
	}
	n, ok := v.Number()
	if !ok {
		t.Fatalf("状态面键 %s 不是数字: %v", key, v)
	}
	return n
}

// noteText 把全部日志行拼起来（凭据外显那条断言要扫的是整段输出）。
func (h *harness) noteText() string {
	var b strings.Builder
	for _, n := range h.noteList() {
		b.WriteString(n.level)
		b.WriteString(" ")
		b.WriteString(n.msg)
		b.WriteString(" ")
		b.WriteString(n.text)
		b.WriteString("\n")
	}
	return b.String()
}

// countNote 数某句日志出现了几次（「只重试一次」这类断言按句数比按内容更稳）。
func (h *harness) countNote(msg string) int {
	n := 0
	for _, got := range h.noteList() {
		if got.msg == msg {
			n++
		}
	}
	return n
}

// settle 给后台协程一小段真实时间（用于「不该发生」类断言：等过了再数）。
func settle(d time.Duration) { time.Sleep(d) }

// 假连接的默认失败面（读错误映射的对照臂用）。
var errStubRead = errors.New("openlive-test: 读流断开")

// 生命周期与网络纪律的离线测试（§测试要求 3 / 6 / 8）：
// 双闸零出网、一连接一次 AUTH、心跳字面量、状态序列、超时判死、干净 Stop 不留协程。
//
// HTTP 走 api_test.go 的 fakeTransport（假 RoundTripper 而非假主机名，出网白名单判定不被绕过），
// WS 走注入的 Dialer + 内存假连接，全部零真实网络。
package enhancer

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

/* ------------------------------ 断言小辅助 ------------------------------ */

// lcText 读一枚字符串字段（缺字段给空串）。
func lcText(obj *contract.Object, key string) string { return obj.Get(key).StringOr("") }

// lcFlag 读一枚布尔字段（不是布尔就当 false）。
func lcFlag(obj *contract.Object, key string) bool {
	v := obj.Get(key)
	return v != nil && v.Kind == contract.KindBool && v.Bool
}

// lcNum 读一枚数值字段——状态面的计数全是数字，StringOr 对它们一律返回兜底，别混用。
func lcNum(t *testing.T, obj *contract.Object, key string) float64 {
	t.Helper()
	v := obj.Get(key)
	if n, ok := v.Number(); ok {
		return n
	}
	t.Fatalf("字段 %s 不是数值（%s）：%s", key, v.String(), contract.Encode(obj))
	return 0
}

/* -------------------------------- 假连接 -------------------------------- */

type lcWrite struct {
	opcode int
	data   []byte
}

// lcConn 是一枚内存假连接：下行由测试侧 push，上行原样留在 writes。
type lcConn struct {
	mu     sync.Mutex
	writes []lcWrite
	inbox  chan []byte
	done   chan struct{}
	once   sync.Once
	closes int
}

func newLCConn() *lcConn {
	return &lcConn{inbox: make(chan []byte, 64), done: make(chan struct{})}
}

func (c *lcConn) push(frame []byte) {
	select {
	case c.inbox <- frame:
	case <-c.done:
	}
}

// pushCmd 推一枚业务包（op=5，正文是一段 JSON）。
func (c *lcConn) pushCmd(t *testing.T, body []byte) {
	t.Helper()
	c.push(buildPacket(t, 16, VerPlain, OpMessage, 1, body))
}

// pushAuthReply 推 op=8。它的载荷含 token——本包只确认它到了，绝不外显（纪律 11）。
func (c *lcConn) pushAuthReply(t *testing.T) {
	t.Helper()
	c.push(buildPacket(t, 16, VerPlain, OpAuthReply, 1,
		[]byte(`{"code":0,"message":"ok","token":"`+fixtureTokenOld+`"}`)))
}

// halt 模拟远端收口：让读路径立刻拿到错误。
func (c *lcConn) halt() { c.once.Do(func() { close(c.done) }) }

func (c *lcConn) ReadMessage() (int, []byte, error) {
	select {
	case data := <-c.inbox:
		return OpcodeBinary, data, nil
	case <-c.done:
		return 0, nil, ErrConnClosed
	}
}

func (c *lcConn) WriteMessage(opcode int, data []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	select {
	case <-c.done:
		return ErrConnClosed
	default:
	}
	c.writes = append(c.writes, lcWrite{opcode: opcode, data: append([]byte(nil), data...)})
	return nil
}

func (c *lcConn) Close() error {
	c.mu.Lock()
	c.closes++
	c.mu.Unlock()
	c.halt()
	return nil
}

func (c *lcConn) sent() []lcWrite {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]lcWrite(nil), c.writes...)
}

func (c *lcConn) closeCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closes
}

// uplink 把第 idx 枚上行帧解回包序列（上行一帧一枚包）。
func (c *lcConn) uplink(t *testing.T, idx int) Packet {
	t.Helper()
	sent := c.sent()
	if idx >= len(sent) {
		t.Fatalf("上行只有 %d 帧", len(sent))
	}
	packets, err := DecodePackets(sent[idx].data)
	if err != nil || len(packets) != 1 {
		t.Fatalf("解上行第 %d 帧：%v（%d 枚包）", idx, err, len(packets))
	}
	return packets[0]
}

// countOp 数上行里某一枚 op 出现了几次。
func (c *lcConn) countOp(op int) int {
	n := 0
	for _, w := range c.sent() {
		packets, err := DecodePackets(w.data)
		if err != nil {
			continue
		}
		for _, p := range packets {
			if p.Op == op {
				n++
			}
		}
	}
	return n
}

// authAt 解第 idx 枚上行的 AUTH 载荷（顺带证明它是 op=7）。
func (c *lcConn) authAt(t *testing.T, idx int) *contract.Object {
	t.Helper()
	p := c.uplink(t, idx)
	if p.Op != OpAuth {
		t.Fatalf("上行第 %d 帧 op = %d, 期望 %d", idx, p.Op, OpAuth)
	}
	v, err := contract.ParseBytes(p.Body)
	if err != nil || v == nil || v.Kind != contract.KindObject {
		t.Fatalf("AUTH 正文不是对象：%v", err)
	}
	return v.Obj
}

/* -------------------------------- 夹具台 -------------------------------- */

type lcRig struct {
	e  *Enhancer
	ft *fakeTransport

	mu        sync.Mutex
	conns     []*lcConn
	endpoints []string
	headers   []http.Header
	statuses  []*contract.Object
	events    []*contract.Object
	dials     int
}

// lcServe 是「降级链第一档就成了」的健康后端。
func lcServe(r *http.Request) (int, string) {
	switch {
	case strings.HasSuffix(r.URL.Path, "/nav"):
		return 200, navBody()
	case strings.HasSuffix(r.URL.Path, "/finger/spi"):
		return 200, spiBody()
	case strings.HasSuffix(r.URL.Path, "/room_init"):
		return 200, `{"code":0,"msg":"ok","data":{"room_id":54321,"uid":2233}}`
	case strings.HasSuffix(r.URL.Path, "/getDanmuInfo"):
		return 200, `{"code":0,"msg":"ok","data":{"token":"` + fixtureTokenNew +
			`","host_list":[{"host":"` + fixtureCometA + `","wss_port":2244}]}}`
	case strings.HasSuffix(r.URL.Path, "/get_info"):
		return 200, `{"code":0,"msg":"ok","data":{"attention":777}}`
	}
	return 200, `{"code":0,"msg":"ok","data":{}}`
}

// newLCRig 造一枚「时限全压到毫秒级」的通道；默认关掉 fans 轮询，免得每个用例多打一次 HTTP。
func newLCRig(t *testing.T, mutate func(*Options)) *lcRig {
	t.Helper()
	rig := &lcRig{}
	ft := &fakeTransport{serve: lcServe}
	rig.ft = ft
	opts := Options{
		HTTPClient:  &http.Client{Transport: ft},
		Now:         func() float64 { return float64(fixtureWbiClock.UnixMilli()) },
		Heartbeat:   20 * time.Millisecond,
		AuthReply:   60 * time.Millisecond,
		IdleTimeout: 200 * time.Millisecond,
		BackoffMin:  5 * time.Millisecond,
		BackoffMax:  20 * time.Millisecond,
		DialTimeout: time.Second,
		FansPoll:    -1,
	}
	if mutate != nil {
		mutate(&opts)
	}
	if opts.Dialer == nil {
		opts.Dialer = DialerFunc(func(ctx context.Context, endpoint string, header http.Header) (Conn, error) {
			conn := newLCConn()
			rig.mu.Lock()
			rig.dials++
			rig.conns = append(rig.conns, conn)
			rig.endpoints = append(rig.endpoints, endpoint)
			rig.headers = append(rig.headers, header.Clone())
			rig.mu.Unlock()
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			return conn, nil
		})
	}
	rig.e = New(opts)
	rig.e.OnEvent(func(env *contract.Object) {
		rig.mu.Lock()
		rig.events = append(rig.events, env)
		rig.mu.Unlock()
	})
	rig.e.OnStatus(func(st *contract.Object) {
		rig.mu.Lock()
		rig.statuses = append(rig.statuses, st)
		rig.mu.Unlock()
	})
	t.Cleanup(rig.e.Stop)
	return rig
}

func (r *lcRig) context(room string, enabled, ack bool) source.Context {
	ctx := source.Context{RoomID: room, SessData: fixtureSessData,
		Now: func() float64 { return float64(fixtureWbiClock.UnixMilli()) }}
	ctx.Enhancer.Enabled = enabled
	ctx.Enhancer.AckRisk = ack
	return ctx
}

func (r *lcRig) dialCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.dials
}

func (r *lcRig) conn(i int) *lcConn {
	r.mu.Lock()
	defer r.mu.Unlock()
	if i >= len(r.conns) {
		return nil
	}
	return r.conns[i]
}

func (r *lcRig) endpoint(i int) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if i >= len(r.endpoints) {
		return ""
	}
	return r.endpoints[i]
}

func (r *lcRig) header(i int) http.Header {
	r.mu.Lock()
	defer r.mu.Unlock()
	if i >= len(r.headers) {
		return nil
	}
	return r.headers[i]
}

func (r *lcRig) statusList() []*contract.Object {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]*contract.Object(nil), r.statuses...)
}

func (r *lcRig) eventList() []*contract.Object {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]*contract.Object(nil), r.events...)
}

// counters 读包内簿记：emit 不刷状态面（否则每条评论都要推一次 link.status），
// 所以「计数有没有生效」只能直接看这三位，状态面的外显另用一次发布验证。
func (r *lcRig) counters() (unparsed, malformed, dupes int) {
	r.e.mu.Lock()
	defer r.e.mu.Unlock()
	return r.e.unparsed, r.e.malformed, r.e.dupes
}

// settle 轮询等条件成立（真时钟；用例里的时限都压到毫秒级，等得起）。
func settle(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("等不到：%s", what)
}

func (r *lcRig) waitDials(t *testing.T, n int) {
	t.Helper()
	settle(t, "拨号次数到 "+strconv.Itoa(n), func() bool { return r.dialCount() >= n })
}

// waitReason 等到某枚 reasonCode 出现（状态按登记序追加，故可断整段序列）。
func (r *lcRig) waitReason(t *testing.T, reason string) *contract.Object {
	t.Helper()
	var hit *contract.Object
	settle(t, "状态 reasonCode="+reason, func() bool {
		for _, st := range r.statusList() {
			if lcText(st, "reasonCode") == reason {
				hit = st
				return true
			}
		}
		return false
	})
	return hit
}

func (r *lcRig) waitEvents(t *testing.T, n int) []*contract.Object {
	t.Helper()
	settle(t, "事件数到 "+strconv.Itoa(n), func() bool { return len(r.eventList()) >= n })
	return r.eventList()
}

// reasons 把状态序列压成一串，便于失败时一眼看出卡在哪一相。
func reasons(list []*contract.Object) string {
	parts := make([]string, 0, len(list))
	for _, st := range list {
		parts = append(parts, lcText(st, "state")+"/"+lcText(st, "reasonCode"))
	}
	return strings.Join(parts, " → ")
}

/* --------------------------------- 用例 --------------------------------- */

// REQ-19 双闸：enabled 与 ackRisk 缺一即零出网——「勾了一个就以为开了」是最危险的静默失效面。
func TestDualGateLetsNothingOutOfTheProcess(t *testing.T) {
	for _, tc := range []struct{ enabled, ack bool }{
		{false, false}, {true, false}, {false, true},
	} {
		rig := newLCRig(t, nil)
		rig.e.Start(rig.context("12345", tc.enabled, tc.ack))
		status := rig.e.LastStatus()
		if got := lcText(status, "state"); got != stateUnconfigured {
			t.Fatalf("enabled=%v ack=%v state = %s", tc.enabled, tc.ack, got)
		}
		if got := lcText(status, "reasonCode"); got != reasonDisabled {
			t.Fatalf("enabled=%v ack=%v reasonCode = %s", tc.enabled, tc.ack, got)
		}
		if lcFlag(status, "degraded") {
			t.Fatal("未开闸不该判 degraded")
		}
		if !rig.e.Available() {
			t.Fatal("没配凭据是状态不是不可用（Available 必须恒 true）")
		}
		if rig.dialCount() != 0 {
			t.Fatalf("拨了 %d 次", rig.dialCount())
		}
		if n := len(rig.ft.snapshot()); n != 0 {
			t.Fatalf("发了 %d 次 HTTP", n)
		}
		if strings.Contains(contract.Encode(status), "12345") {
			t.Fatalf("状态泄漏房号：%s", contract.Encode(status))
		}
	}
}

// 房号缺失 / 形制不对：都是「还没配好」，不是故障，且都不该浪费一次出网。
func TestRoomGatesShortCircuitBeforeAnyEgress(t *testing.T) {
	for _, tc := range []struct {
		room   string
		reason string
	}{
		{"", reasonRoomUnset},
		{"   ", reasonRoomUnset},
		{"abc", reasonRoomInvalid},
		{"12a45", reasonRoomInvalid},
	} {
		rig := newLCRig(t, nil)
		rig.e.Start(rig.context(tc.room, true, true))
		status := rig.e.LastStatus()
		if got := lcText(status, "reasonCode"); got != tc.reason {
			t.Fatalf("room=%q reasonCode = %s, 期望 %s", tc.room, got, tc.reason)
		}
		if got := lcText(status, "state"); got != stateUnconfigured {
			t.Fatalf("room=%q state = %s", tc.room, got)
		}
		if rig.dialCount() != 0 || len(rig.ft.snapshot()) != 0 {
			t.Fatalf("room=%q 却出了网（dials=%d http=%d）", tc.room, rig.dialCount(), len(rig.ft.snapshot()))
		}
	}
}

// 纪律 1：一条连接一次 AUTH，重连换连接。
func TestAuthOncePerConnectionAndReconnectUsesFreshConn(t *testing.T) {
	rig := newLCRig(t, nil)
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	first := rig.conn(0)
	settle(t, "首枚连接发出 AUTH", func() bool { return first.countOp(OpAuth) > 0 })
	first.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)

	// 同一条连接上继续跑业务包——不该看到第二枚 AUTH。
	first.pushCmd(t, simpleCmdBody("SOMETHING_ELSE", contract.NewObject()))
	settle(t, "业务帧被处理", func() bool {
		unparsed, _, _ := rig.counters()
		return unparsed == 1
	})
	if n := first.countOp(OpAuth); n != 1 {
		t.Fatalf("AUTH 发了 %d 次——同房二次 AUTH 服务端直接关连接（§2.2 差分测试）", n)
	}

	// 断线 → 重连必须是新连接，且重新走一次取 token（纪律 1 后半句）。
	first.halt()
	rig.waitDials(t, 2)
	second := rig.conn(1)
	if second == first {
		t.Fatal("重连复用了同一条连接")
	}
	settle(t, "新连接发出自己的 AUTH", func() bool { return second.countOp(OpAuth) == 1 })
	if n := first.countOp(OpAuth); n != 1 {
		t.Fatalf("旧连接 AUTH = %d", n)
	}
}

// AUTH 载荷形制：protover=3、roomid 是 room_init 的长号、key 是本轮 token、buvid 来自 spi。
func TestAuthPayloadShape(t *testing.T) {
	rig := newLCRig(t, nil)
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	settle(t, "AUTH 上行", func() bool { return conn.countOp(OpAuth) == 1 })
	body := conn.authAt(t, 0)
	if got := lcNum(t, body, "protover"); got != protover {
		t.Fatalf("protover = %v, 期望 %d（本批裁定 brotli 档）", got, protover)
	}
	// roomid 用换到的长号，不是用户填的短号。
	if got := lcNum(t, body, "roomid"); got != 54321 {
		t.Fatalf("roomid = %v, 期望 room_init 的长号", got)
	}
	if got := lcText(body, "key"); got != fixtureTokenNew {
		t.Fatalf("key = %q, 期望本轮取到的 token", got)
	}
	if got := lcText(body, "platform"); got != "web" {
		t.Fatalf("platform = %q", got)
	}
	if got := lcNum(t, body, "type"); got != 2 {
		t.Fatalf("type = %v", got)
	}
	if got := lcText(body, "buvid"); got != fixtureBuvid3 {
		t.Fatalf("buvid = %q, 期望 spi 给的 b_3", got)
	}
	// 上行帧形制：ver=1 / seq=1 / 头长 16 的单源包（§2.1）。
	up := conn.uplink(t, 0)
	if up.Ver != VerUplink || up.Seq != 1 || up.HeaderLen != 16 {
		t.Fatalf("上行包头 = %+v", up)
	}
}

// 纪律 9：心跳正文是字面量 `[object Object]` 的 15 个字节，不是 `{}`；
// 而 HEARTBEAT_REPLY 的那个 uint32 绝不进指标（§2.3：匿名连接恒为 1，不是在线人数）。
func TestHeartbeatFrameIsLiteralObjectObject(t *testing.T) {
	rig := newLCRig(t, func(o *Options) { o.Heartbeat = 15 * time.Millisecond })
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)
	settle(t, "两枚心跳帧", func() bool { return conn.countOp(OpHeartbeat) >= 2 })
	beat := conn.uplink(t, len(conn.sent())-1)
	if beat.Op != OpHeartbeat {
		// 最后一枚可能是别的（本用例没有别的路径），退回逐枚找。
		for i := range conn.sent() {
			if p := conn.uplink(t, i); p.Op == OpHeartbeat {
				beat = p
				break
			}
		}
	}
	if string(beat.Body) != heartbeatBody {
		t.Fatalf("心跳正文 = %q（%d 字节），期望字面量 %q", beat.Body, len(beat.Body), heartbeatBody)
	}
	if beat.Ver != VerUplink {
		t.Fatalf("心跳包头 ver = %d", beat.Ver)
	}
	conn.push(buildPacket(t, 16, VerPlain, OpHeartbeatReply, 1, []byte{0, 0, 0, 9}))
	settle(t, "回执之后仍在心跳", func() bool { return conn.countOp(OpHeartbeat) >= 3 })
	if v := rig.e.Snapshot().Get("online"); v.IsNumber() {
		t.Fatalf("心跳回执被当成在线人数用了：online = %v", v.Num)
	}
}

// 状态序列：Start 即 degraded/connecting，AUTH_REPLY 到 → connected/link-up；
// 状态点名降级链档位，且整段不外泄任何凭据原文。
func TestStatusSequenceCarriesRouteAndNeverLeaksSecrets(t *testing.T) {
	rig := newLCRig(t, nil)
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	up := rig.waitReason(t, reasonLinkUp)
	list := rig.statusList()
	if len(list) < 2 {
		t.Fatalf("状态序列太短：%s", reasons(list))
	}
	head := list[0]
	if lcText(head, "reasonCode") != reasonConnecting || lcText(head, "state") != stateDegraded {
		t.Fatalf("首条状态 = %s，期望 degraded/enhancer-connecting", reasons([]*contract.Object{head}))
	}
	if !lcFlag(head, "degraded") {
		t.Fatal("connecting 相必须 degraded=true（词表里没有 connecting 这一档）")
	}
	if lcFlag(up, "degraded") {
		t.Fatal("link-up 必须回到 degraded=false")
	}
	assertKeys(t, up, "kind,state,degraded,reasonCode,sinceTs,route,room")
	if got := lcText(up, "route"); got != routeDanmuInfo {
		t.Fatalf("route = %s, 期望 %s", got, routeDanmuInfo)
	}
	if got := lcText(up, "kind"); got != Kind {
		t.Fatalf("kind = %s", got)
	}
	if got := lcText(up, "room"); got != "set(len=5)" {
		t.Fatalf("room 表述 = %q, 期望 set(len=5)", got)
	}
	// 端点必须来自接口返回的 host + wss_port（纪律 6），不是硬编码域名。
	if ep := rig.endpoint(0); ep != "wss://"+fixtureCometA+":2244/sub" {
		t.Fatalf("拨号端点 = %s", ep)
	}
	// 握手头与 HTTP 共用同一枚 UA（纪律 3）。
	h := rig.header(0)
	if h.Get("User-Agent") != DefaultUserAgent {
		t.Fatal("WS 握手 UA 与取 token 的 UA 不同源")
	}
	if !strings.Contains(h.Get("Cookie"), "buvid3=") {
		t.Fatal("握手没带 buvid3 cookie")
	}
	for _, st := range list {
		text := contract.Encode(st)
		for _, leak := range []string{"12345", fixtureTokenNew, fixtureTokenOld, fixtureSessData, fixtureBuvid3} {
			if strings.Contains(text, leak) {
				t.Fatalf("状态泄漏了 %q：%s", leak, text)
			}
		}
	}
}

// 降级链读数（route / -352 计数）要可见，且拿不到 token 时不白费一次出网。
func TestFallbackChainFailuresSkipDialling(t *testing.T) {
	var logs sync.Map
	rig := newLCRig(t, func(o *Options) {
		o.Log = func(level, msg string, fields *contract.Object) {
			logs.Store(level+"|"+msg+contract.Encode(fields), true)
		}
	})
	rig.ft.serve = func(r *http.Request) (int, string) {
		if strings.HasSuffix(r.URL.Path, "/getDanmuInfo") {
			return 200, `{"code":-352,"message":"risk"}`
		}
		return lcServe(r)
	}
	rig.e.Start(rig.context("12345", true, true))
	st := rig.waitReason(t, reasonTokenDenied)
	if got := lcText(st, "route"); got != routeStatic {
		t.Fatalf("route = %s, 期望三级链落到 %s", got, routeStatic)
	}
	if got := lcNum(t, st, "deny352"); got != 2 {
		t.Fatalf("deny352 = %v, 期望 2（§2.4：连续两次才降级）", got)
	}
	if rig.dialCount() != 0 {
		t.Fatalf("没拿到 token 还拨了 %d 次号", rig.dialCount())
	}
	if !rig.e.Available() {
		t.Fatal("通道可用性不受降级链成败影响")
	}
	// 纪律 11：诊断文本只有步骤名与业务码，绝无 token / cookie / 房号 / URL 原文。
	joined := ""
	logs.Range(func(k, _ any) bool {
		joined += k.(string) + "\n"
		return true
	})
	for _, leak := range []string{fixtureTokenNew, fixtureTokenOld, fixtureSessData, fixtureBuvid4With, "12345", "54321", "https://"} {
		if strings.Contains(joined, leak) {
			t.Fatalf("日志泄漏了 %q：\n%s", leak, joined)
		}
	}
}

// buvid 取不到：独立原因码 + 继续跑，且 AUTH 里不塞 buvid 键（§2.6 / §2.2）。
func TestBuvidFailureIsReportedAndAuthStaysAlive(t *testing.T) {
	rig := newLCRig(t, nil)
	base := lcServe
	rig.ft.serve = func(r *http.Request) (int, string) {
		if strings.HasSuffix(r.URL.Path, "/finger/spi") {
			return 200, `{"code":0,"msg":"ok","data":{}}`
		}
		return base(r)
	}
	rig.e.Start(rig.context("12345", true, true))
	rig.waitReason(t, reasonBuvidUnavailable)
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	settle(t, "AUTH 上行", func() bool { return conn.countOp(OpAuth) == 1 })
	if body := conn.authAt(t, 0); body.Has("buvid") {
		t.Fatalf("buvid 失败却塞了键：%s", contract.Encode(body))
	}
	conn.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)
}

// AUTH 窗口内没等到 op=8 ⇒ enhancer-auth-rejected（多半是 token / UA 出了问题）。
func TestAuthReplyDeadlineReportsRejected(t *testing.T) {
	rig := newLCRig(t, func(o *Options) {
		o.AuthReply = 40 * time.Millisecond
		o.IdleTimeout = 5 * time.Second // 让它只能由 AUTH 死线结束
	})
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	rejected := rig.waitReason(t, reasonAuthRejected)
	if lcText(rejected, "state") != stateDegraded {
		t.Fatalf("auth-rejected 的 state = %s", lcText(rejected, "state"))
	}
	// 一轮零帧 ⇒ 事件面必须干净。
	if len(rig.eventList()) != 0 {
		t.Fatalf("没认证成功却出了事件：%s", reasons(rig.statusList()))
	}
}

// 纪律 7：远端静默掉线（不发 close）也要在 3×心跳后判死，并且把连接关掉解协程。
func TestIdleTimeoutKicksQuietConnection(t *testing.T) {
	rig := newLCRig(t, func(o *Options) {
		o.Heartbeat = 10 * time.Millisecond
		o.AuthReply = 40 * time.Millisecond
		o.IdleTimeout = 120 * time.Millisecond
	})
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)
	rig.waitReason(t, reasonReadTimeout)
	if n := conn.closeCount(); n == 0 {
		t.Fatal("超时判死后没关连接（读协程会一直堵着）")
	}
}

// 解压炸弹闸触发要换连接，而不是丢一帧继续（§2.1 的三道闸）。
func TestPacketBombGateEndsTheConnection(t *testing.T) {
	rig := newLCRig(t, func(o *Options) {
		o.Limits = Limits{MaxPackets: 1, MaxDepth: 2, MaxDecompressed: 4096}
		o.IdleTimeout = 5 * time.Second
	})
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)
	// 一帧塞两枚包：超过本用例的闸 ⇒ 只能整条重来。
	conn.push(joinFrame(
		buildPacket(t, 16, VerPlain, OpMessage, 1, simpleCmdBody("A_ONE", contract.NewObject())),
		buildPacket(t, 16, VerPlain, OpMessage, 1, simpleCmdBody("A_TWO", contract.NewObject())),
	))
	rig.waitReason(t, reasonPacketError)
}

// 事件面：归一化载荷原样过 ParseNormalized + envelope 形制 + 按 id_str 去重 + 计数外显。
func TestEventsReachBusAsEnvelopesAndDedupeByIDStr(t *testing.T) {
	rig := newLCRig(t, func(o *Options) { o.IdleTimeout = 5 * time.Second })
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)
	body := danmuBody(2233, "夜里好", "第一次来", "7350123456789012")
	conn.pushCmd(t, body)
	conn.pushCmd(t, body) // 同一 id_str ⇒ 去重
	conn.pushCmd(t, simpleCmdBody("SOMETHING_ELSE", contract.NewObject()))
	rig.waitEvents(t, 1)
	if events := rig.eventList(); len(events) != 1 {
		t.Fatalf("事件数 = %d, 期望 1（同 id_str 的二次下发要去重）：%s",
			len(events), reasons(rig.statusList()))
	}
	env := rig.eventList()[0]
	assertKeys(t, env, "v,seq,ts,source,type,payload")
	if got := lcText(env, "source"); got != Kind {
		t.Fatalf("envelope.source = %s", got)
	}
	if got := lcText(env, "type"); got != "chat.raw" {
		t.Fatalf("envelope.type = %s", got)
	}
	if got := lcNum(t, env, "seq"); got != 1 {
		t.Fatalf("envelope.seq = %v, 期望从 1 起", got)
	}
	if got := lcNum(t, env, "ts"); got != float64(fixtureWbiClock.UnixMilli()) {
		t.Fatalf("envelope.ts = %v, 期望走注入时钟", got)
	}
	payload := env.Get("payload").ObjOrEmpty()
	assertKeys(t, payload, "actor,text,origin")
	if got := lcText(payload, "text"); got != "第一次来" {
		t.Fatalf("payload.text = %q", got)
	}
	if got := lcText(payload, "origin"); got != "unofficial" {
		t.Fatalf("payload.origin = %q", got)
	}
	if got := lcText(payload.Get("actor").ObjOrEmpty(), "openId"); got != "bilibili:2233" {
		t.Fatalf("actor.openId = %q", got)
	}
	// 计数先落在簿记里（emit 不刷状态面，否则每条评论都要推一次 link.status）。
	settle(t, "去重与未知 cmd 各计一次", func() bool {
		unparsed, _, dupes := rig.counters()
		return unparsed == 1 && dupes == 1
	})
	// 断线重连 ⇒ 下一枚状态对象把上一轮的计数带出来（§5 要的降级链读数）。
	conn.halt()
	rig.waitReason(t, reasonLinkDrop)
	status := rig.e.LastStatus()
	if got := lcNum(t, status, "dupes"); got != 1 {
		t.Fatalf("dupes = %v", got)
	}
	if got := lcNum(t, status, "unparsed"); got != 1 {
		t.Fatalf("unparsed = %v", got)
	}
	if !status.Has("lastEventTs") {
		t.Fatal("出过事件后状态要点名 lastEventTs")
	}
	// 事件要同时喂进指标面：白名单里与上舰同源的那一格（guardCount）是最直接的证据。
	rig.waitDials(t, 2)
	next := rig.conn(1)
	next.pushAuthReply(t)
	next.pushCmd(t, guardBody(2233, "夜里好", 3, 1, "第一次上舰"))
	settle(t, "快照计入上舰数", func() bool {
		v := rig.e.Snapshot().Get("guardCount")
		return v.IsNumber() && v.Num == 1
	})
	events := rig.eventList()
	if got := lcText(events[len(events)-1], "type"); got != "event.guard" {
		t.Fatalf("最后一条事件 = %s, 期望 event.guard", got)
	}
	if got := lcNum(t, events[len(events)-1], "seq"); got != 2 {
		t.Fatalf("seq 要在整场会话里连续递增，got %v", got)
	}
}

// 指标事件走同一扇门：看过进 metric.extended，键名只取契约白名单。
func TestMetricEventsLandInSnapshot(t *testing.T) {
	rig := newLCRig(t, nil)
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)
	conn.pushCmd(t, simpleCmdBody(cmdWatched, contract.ObjectOf("num", contract.Num(88))))
	events := rig.waitEvents(t, 1)
	if got := lcText(events[0], "type"); got != "metric.extended" {
		t.Fatalf("type = %s", got)
	}
	if got := lcText(events[0].Get("payload").ObjOrEmpty(), "key"); got != "watched" {
		t.Fatalf("metric key = %s", got)
	}
	settle(t, "快照出现 watched 读数", func() bool {
		v := rig.e.Snapshot().Get("watched")
		return v.IsNumber() && v.Num == 88
	})
}

// fans 走 HTTP 轮询（§2.7：那枚 WS cmd 现网 0 次下发），状态要点名来源。
func TestFansPollEmitsExtendedMetricAndMarksSource(t *testing.T) {
	rig := newLCRig(t, func(o *Options) {
		o.FansPoll = 15 * time.Millisecond
		o.IdleTimeout = 5 * time.Second
	})
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	settle(t, "fans 事件", func() bool {
		for _, env := range rig.eventList() {
			p := env.Get("payload").ObjOrEmpty()
			if lcText(env, "type") == "metric.extended" && lcText(p, "key") == "fans" {
				return lcNum(t, p, "value") == 777
			}
		}
		return false
	})
	// fansSource 是状态面的附加读数，随下一次发布外显（emit 不推 link.status）。
	conn.halt()
	rig.waitReason(t, reasonLinkDrop)
	settle(t, "状态点名 fans 来源", func() bool {
		return lcText(rig.e.LastStatus(), "fansSource") == "poll(get_info)"
	})
	if n := rig.ft.countSuffix("/get_info"); n == 0 {
		t.Fatal("轮询没发 HTTP")
	}
}

// Stop 的收尾：连接发 close 帧、状态 disconnected、后续一律静音、幂等。
func TestStopClosesFrameAndSilencesLaterEvents(t *testing.T) {
	rig := newLCRig(t, func(o *Options) { o.IdleTimeout = 5 * time.Second })
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)
	rig.e.Stop()
	stop := rig.waitReason(t, reasonSourceStopped)
	if lcText(stop, "state") != stateDisconnected {
		t.Fatalf("Stop 后 state = %s", lcText(stop, "state"))
	}
	sawClose := false
	for _, w := range conn.sent() {
		if w.opcode == OpcodeClose {
			sawClose = true
		}
	}
	if !sawClose {
		t.Fatal("Stop 没发 close 帧（对端要等到自己的空超时才知道我走了）")
	}
	// runConn 收尾与 runRound 交回各关一次（真实实现 Close 幂等，见 wsclient_test）。
	if n := conn.closeCount(); n == 0 {
		t.Fatal("Stop 没关连接")
	}
	before := len(rig.statusList())
	conn.pushCmd(t, danmuBody(2233, "夜里好", "迟到", "late-9000-01"))
	time.Sleep(80 * time.Millisecond)
	if len(rig.eventList()) != 0 {
		t.Fatal("Stop 之后还在派发事件")
	}
	rig.e.Stop() // 幂等
	if len(rig.statusList()) != before {
		t.Fatalf("Stop 之后状态还在动：%s", reasons(rig.statusList()[before-1:]))
	}
}

// Start 幂等重启（内部先 Stop）+ 反复开关不留 goroutine / timer（纪律 10）。
func TestRepeatedStartStopLeaksNoGoroutines(t *testing.T) {
	rig := newLCRig(t, func(o *Options) {
		o.Heartbeat = 10 * time.Millisecond
		o.IdleTimeout = 5 * time.Second // 只有 Stop 能结束一轮
	})
	before := runtime.NumGoroutine()
	for i := 0; i < 5; i++ {
		rig.e.Start(rig.context("12345", true, true)) // Start 内部先 Stop，等价于「热重启」
		settle(t, "第 "+strconv.Itoa(i)+" 轮拨号", func() bool { return rig.dialCount() > i })
		conn := rig.conn(rig.dialCount() - 1)
		conn.pushAuthReply(t)
		conn.pushCmd(t, danmuBody(2233, "夜里好", "第"+strconv.Itoa(i)+"轮", "round-"+strconv.Itoa(i)))
		// 等这一轮的事件落地再重启——不然测的是「抢在派发前掐死」而不是重启本身。
		settle(t, "第 "+strconv.Itoa(i)+" 轮出事件", func() bool { return len(rig.eventList()) >= i+1 })
	}
	rig.e.Stop()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && runtime.NumGoroutine() > before+1 {
		time.Sleep(5 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > before+1 {
		t.Fatalf("Stop 后协程从 %d 涨到 %d——有 goroutine 没随轮次收口", before, after)
	}
	// 每轮都换了新连接，且每轮只一枚 AUTH。
	if rig.dialCount() < 5 {
		t.Fatalf("只拨了 %d 次，重启没真跑起来", rig.dialCount())
	}
	for i := 0; i < rig.dialCount(); i++ {
		if n := rig.conn(i).countOp(OpAuth); n != 1 {
			t.Fatalf("第 %d 枚连接 AUTH = %d", i, n)
		}
	}
	// 重启会重置本轮簿记：seq 从 1 重新数。
	if got := lcNum(t, rig.eventList()[0], "seq"); got != 1 {
		t.Fatalf("首轮 seq = %v", got)
	}
}

// 双闸热改：关掉许可必须真断连接（「界面上关了开关但连接还在」是静默失效面）。
func TestSetEnhancerHotToggleDropsTheConnection(t *testing.T) {
	rig := newLCRig(t, func(o *Options) { o.IdleTimeout = 5 * time.Second })
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	rig.waitReason(t, reasonLinkUp)
	rig.e.SetEnhancer(false)
	settle(t, "旧连接被关", func() bool { return conn.closeCount() > 0 })
	if got := lcText(rig.e.LastStatus(), "reasonCode"); got != reasonSourceStopped {
		t.Fatalf("关掉后 reasonCode = %s", got)
	}
	// 重新打开按已记录的 Context 自动重启（接线方不必再调 Start）。
	rig.e.SetEnhancer(true)
	rig.waitDials(t, 2)
	if rig.conn(1) == conn {
		t.Fatal("重开复用了旧连接")
	}
}

// Snapshot / LastStatus 任意时刻可调、不卡在网络线程上（hub 在广播路径上读它们）。
func TestSnapshotAndStatusAreNeverBlocked(t *testing.T) {
	blocked := newLCConn() // 一条永远不返帧、也不报错的连接
	rig := newLCRig(t, func(o *Options) {
		o.Dialer = DialerFunc(func(ctx context.Context, endpoint string, header http.Header) (Conn, error) {
			return blocked, nil
		})
		o.IdleTimeout = 5 * time.Second
	})
	rig.e.SetGiftCoin(100)
	rig.e.Start(rig.context("12345", true, true))
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 300; i++ {
			_ = rig.e.Snapshot()
			_ = rig.e.LastStatus()
			_ = rig.e.Kind()
			_ = rig.e.Implementation()
			_ = rig.e.Available()
		}
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Snapshot/LastStatus 被网络路径挡住了（把派发关进锁里就会这样）")
	}
	// 契约常量：kind 与实现名要逐字对上 gateway-v1。
	if rig.e.Kind() != "enhancer" || rig.e.Implementation() != "UnofficialEnhancer" {
		t.Fatalf("kind/implementation = %s / %s", rig.e.Kind(), rig.e.Implementation())
	}
	blocked.halt()
	rig.e.Stop()
}

// 退避不是忙等：连续失败期间拨号次数受上界约束（jitter + ceil 起作用）。
func TestBackoffCapsWhileDialKeepsFailing(t *testing.T) {
	var mu sync.Mutex
	fails := 0
	rig := newLCRig(t, func(o *Options) {
		o.BackoffMin = 5 * time.Millisecond
		o.BackoffMax = 15 * time.Millisecond
		o.DialTimeout = 50 * time.Millisecond
		o.Dialer = DialerFunc(func(ctx context.Context, endpoint string, header http.Header) (Conn, error) {
			mu.Lock()
			fails++
			mu.Unlock()
			return nil, io.ErrUnexpectedEOF
		})
	})
	rig.e.Start(rig.context("12345", true, true))
	rig.waitReason(t, reasonDialFailed)
	time.Sleep(60 * time.Millisecond)
	rig.e.Stop()
	mu.Lock()
	defer mu.Unlock()
	if fails == 0 {
		t.Fatal("一轮都没跑")
	}
	// 观察窗 ~60ms、退避上界 15ms ⇒ 出现几十次以上就是忙循环。
	if fails > 40 {
		t.Fatalf("60ms 内拨了 %d 次——退避/jitter 没起作用", fails)
	}
}

// 拨号被白名单拒了要报独立原因码（纪律 12 的兜底拒绝，不能混进 dial-failed）。
func TestEgressDenialFromDialerIsReportedSeparately(t *testing.T) {
	rig := newLCRig(t, func(o *Options) {
		o.Dialer = DialerFunc(func(ctx context.Context, endpoint string, header http.Header) (Conn, error) {
			return nil, fmt.Errorf("%w: %s", ErrHostForbidden, fixtureCometA)
		})
	})
	rig.e.Start(rig.context("12345", true, true))
	rig.waitReason(t, reasonEgressDenied)
}

// 一帧里的多个叶子包要全部处理（comet 节点重启时会一次灌几百条）。
func TestMultiPacketFrameIsFullyDrained(t *testing.T) {
	rig := newLCRig(t, nil)
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.push(joinFrame(
		buildPacket(t, 16, VerPlain, OpAuthReply, 1, []byte(`{"code":0,"message":"ok"}`)),
		buildPacket(t, 16, VerPlain, OpMessage, 1, danmuBody(2233, "夜里好", "第一条", "multi-9000-11")),
		buildPacket(t, 16, VerPlain, OpMessage, 1, danmuBody(2233, "夜里好", "第二条", "multi-9000-12")),
	))
	events := rig.waitEvents(t, 2)
	var texts []string
	for _, env := range events {
		texts = append(texts, lcText(env.Get("payload").ObjOrEmpty(), "text"))
	}
	if !strings.Contains(strings.Join(texts, "|"), "第二条") {
		t.Fatalf("多包帧没吃完：%v", texts)
	}
	rig.waitReason(t, reasonLinkUp)
}

// brotli 帧（本批裁定的 ver=3）在会话层同样要能落地。
func TestBrotliFrameFlowsThroughTheSession(t *testing.T) {
	inner := buildPacket(t, 16, VerPlain, OpMessage, 1, danmuBody(2233, "夜里好", "压缩正文", "br-9000-01"))
	rig := newLCRig(t, nil)
	rig.e.Start(rig.context("12345", true, true))
	rig.waitDials(t, 1)
	conn := rig.conn(0)
	conn.pushAuthReply(t)
	conn.push(buildPacket(t, 16, VerBrotli, OpMessage, 1, brotliFixture(t, inner)))
	events := rig.waitEvents(t, 1)
	if got := lcText(events[0].Get("payload").ObjOrEmpty(), "text"); got != "压缩正文" {
		t.Fatalf("brotli 帧正文 = %q", got)
	}
}

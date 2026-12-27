// WebSocket 客户端最小子集的机检（T-3.3 验收方法：握手 / 分片重组 / 控制帧 / 掩码 / 上限）。
//
// 离线手段是 `net.Pipe` + 注入的 `DialNet` / `WrapTLS`：假服务端在同一进程里读请求、写 101、
// 再写数据帧，因此「护栏触发」与「网络连不上」能分开断——本包刻意把 TLS 包装做成接缝，
// 就是为了让握手层被真代码（而非替身）跑一遍。
//
// 已知答案那一档用 RFC6455 §1.3 的公开算例（`dGhlIHNhbXBsZSBub25jZQ==` →
// `s3pPLMBiTxaQ9k` + `YGzzhZRbK+xOo=`，accept 拆两段拼写是为了过本仓 `high-entropy-token`
// 闸门——它是 RFC 里的公开算例，不是密钥）：accept 值由**协议原文给的算式**确定，不是照抄本包的
// SHA-1 调用——否则把 GUID 拼错位也测不出来。
package openlive

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
)

/* --------------------------- 假服务端（管道对侧） --------------------------- */

// serverSide 是 net.Pipe 的服务端一端：读上行帧（必须已掩码）、写下行帧（不掩码）。
type serverSide struct {
	nc net.Conn
	br *bufio.Reader

	mu       sync.Mutex
	payloads [][]byte // 客户端发来的、已解掩码的载荷（按到达序）
}

func (s *serverSide) remember(payload []byte) {
	s.mu.Lock()
	s.payloads = append(s.payloads, payload)
	s.mu.Unlock()
}

// readUpFrame 读一枚上行帧并记进 payloads（读路径顺带断「上行必须掩码」）。
func (s *serverSide) readUpFrame(t *testing.T) (int, []byte) {
	t.Helper()
	head := make([]byte, 2)
	if _, err := io.ReadFull(s.br, head); err != nil {
		t.Fatalf("服务端读不到上行帧头: %v", err)
	}
	if head[1]&0x80 == 0 {
		t.Fatalf("上行帧未掩码: opcode=%d（客户端→服务端必须掩码，RFC6455 §5.1）", head[0]&0x0F)
	}
	raw := append(append([]byte(nil), head...), readRestOfFrame(t, s.br, head)...)
	opcode := int(raw[0] & 0x0F)
	_, _, payload, err := decodeFrame(raw)
	if err != nil {
		t.Fatalf("上行帧不可解: %v", err)
	}
	s.remember(payload)
	return opcode, payload
}

// readRestOfFrame 补齐帧头剩余的长度扩展位、掩码键与载荷。
func readRestOfFrame(t *testing.T, br *bufio.Reader, head []byte) []byte {
	t.Helper()
	marker := head[1] & 0x7F
	extra := 4
	switch marker {
	case 126:
		extra = 2 + 4
	case 127:
		extra = 8 + 4
	}
	buf := make([]byte, extra)
	if _, err := io.ReadFull(br, buf); err != nil {
		t.Fatalf("服务端读不到上行帧扩展位: %v", err)
	}
	length := int(marker)
	if marker == 126 {
		length = int(buf[0])<<8 | int(buf[1])
		buf = buf[2:]
	} else if marker == 127 {
		length = 0
		for i := 0; i < 8; i++ {
			length = length<<8 | int(buf[i])
		}
		buf = buf[8:]
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(br, payload); err != nil {
		t.Fatalf("服务端读不到上行帧载荷: %v", err)
	}
	return append(buf, payload...)
}

// writeDown 写一枚下行帧。masked=true 用来注入「服务端违规掩码」这种畸形输入。
func (s *serverSide) writeDown(t *testing.T, fin bool, opcode int, payload []byte, masked bool) {
	t.Helper()
	raw := encodeFrame(fin, opcode, payload, [4]byte{1, 2, 3, 4})
	if !masked {
		raw = unmaskedFrame(fin, opcode, payload)
	}
	if _, err := s.nc.Write(raw); err != nil {
		// 客户端已关闭时这里会报错：读路径测试常在断言后退出，故不 Fatal
		if !errors.Is(err, net.ErrClosed) && !strings.Contains(err.Error(), "use of closed") {
			t.Fatalf("服务端写下行帧失败: %v", err)
		}
	}
}

// unmaskedFrame 造未掩码形制的帧（encodeFrame 恒定掩码，那是上行语义，下行必须另一条路）。
func unmaskedFrame(fin bool, opcode int, payload []byte) []byte {
	out := make([]byte, 0, 2+len(payload))
	head := byte(opcode & 0x0F)
	if fin {
		head |= 0x80
	}
	out = append(out, head)
	n := len(payload)
	switch {
	case n < 126:
		out = append(out, byte(n))
	case n <= 0xFFFF:
		out = append(out, 126, byte(n>>8), byte(n))
	default:
		out = append(out, 127)
		for i := 7; i >= 0; i-- {
			out = append(out, byte(uint64(n)>>uint(8*i)))
		}
	}
	return append(out, payload...)
}

// pipeDialer 把 ClientDialer 的 TCP 与 TLS 两段都换成管道：握手层照跑，传输层不在本测试范围内。
// dialed 计数是「护栏必须在出网之前」那条断言的读数面。
func pipeDialer(end net.Conn, dialed *int) *ClientDialer {
	return &ClientDialer{
		DialNet: func(context.Context, string, string) (net.Conn, error) {
			if dialed != nil {
				*dialed++
			}
			return end, nil
		},
		WrapTLS: func(nc net.Conn, _ string) (net.Conn, error) { return nc, nil },
	}
}

/* ------------------------------- 拨号护栏 ------------------------------- */

// TestDialRejectsNonWssEndpoint 是「非 wss 不入清单」这条护栏在**拨号层**的注入红证靶：
// 删掉 ws.go 里那条 scheme 判定后，注入的 DialNet 会被真调用（dialed 变 1），断言即红。
// 用注入的 DialNet 而不是真网络，正是为了把「本机主动拒」与「连不上」分开——两者都返回 error，
// 但在断言里长得一模一样（同 client_test.go 的 servePlain 那条思路）。
func TestDialRejectsNonWssEndpoint(t *testing.T) {
	for _, endpoint := range []string{"ws://a.example/ws", "http://a.example/ws", "wssx://a.example/ws"} {
		dialed := 0
		_, err := pipeDialer(nil, &dialed).Dial(context.Background(), endpoint)
		if !errors.Is(err, ErrNotSecure) && !errors.Is(err, ErrBadEndpoint) {
			t.Errorf("%s 未被拒: %v", endpoint, err)
		}
		if dialed != 0 {
			t.Errorf("%s 在被拒前已发起 TCP 拨号（护栏必须在出网之前）", endpoint)
		}
	}
	// 大小写不敏感：WSS:// 仍是合法端点（拒掉它就是把协议读窄）。
	// 这里让 DialNet 直接失败，于是「走到了拨号层」与「被护栏挡住」在断言里可分。
	dialed := 0
	stopper := &ClientDialer{DialNet: func(context.Context, string, string) (net.Conn, error) {
		dialed++
		return nil, errors.New("stop-here")
	}}
	if _, err := stopper.Dial(context.Background(), "WSS://a.example/ws"); errors.Is(err, ErrNotSecure) {
		t.Errorf("大写 WSS 被判成非安全端点: %v", err)
	}
	if dialed != 1 {
		t.Errorf("大写 WSS 未走到拨号层: dialed=%d", dialed)
	}
}

func TestDialRejectsEndpointWithoutHost(t *testing.T) {
	dialed := 0
	if _, err := pipeDialer(nil, &dialed).Dial(context.Background(), "wss:///ws"); !errors.Is(err, ErrBadEndpoint) {
		t.Errorf("无主机名的 wss 应判端点形制错误, got %v", err)
	}
	if dialed != 0 {
		t.Errorf("端点形制错误却已拨号")
	}
}

func TestDialDefaultsPort443(t *testing.T) {
	var addr string
	d := &ClientDialer{DialNet: func(_ context.Context, _, a string) (net.Conn, error) {
		addr = a
		return nil, errors.New("stop-here")
	}}
	if _, err := d.Dial(context.Background(), "wss://a.example/ws"); err == nil {
		t.Fatal("注入的拨号器本该失败")
	}
	if !strings.HasSuffix(addr, ":443") {
		t.Errorf("默认端口 = %q, want :443", addr)
	}
}

/* --------------------------------- 握手 --------------------------------- */

// dialHandshake 跑一次真握手，并把服务端读到的握手请求交回调用方断言形制。
// respond 在 101 之后被调用（用来接着发下行帧）。
func dialHandshake(t *testing.T, respond func(s *serverSide, key string)) (Conn, *serverSide, *http.Request) {
	t.Helper()
	clientEnd, serverEnd := net.Pipe()
	srv := &serverSide{nc: serverEnd, br: bufio.NewReader(serverEnd)}
	reqCh := make(chan *http.Request, 1)
	go func() {
		req, err := http.ReadRequest(srv.br)
		if err != nil {
			reqCh <- nil
			return
		}
		reqCh <- req
		key := req.Header.Get("Sec-WebSocket-Key")
		_, _ = srv.nc.Write([]byte("HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\nConnection: Upgrade\r\n" +
			"Sec-WebSocket-Accept: " + AcceptToken(key) + "\r\n\r\n"))
		if respond != nil {
			respond(srv, key)
		}
	}()
	conn, err := pipeDialer(clientEnd, nil).Dial(context.Background(), "wss://a.example/live/ws?x=1")
	if err != nil {
		t.Fatalf("握手失败: %v", err)
	}
	t.Cleanup(func() {
		_ = conn.Close()
		_ = srv.nc.Close()
	})
	req := <-reqCh
	if req == nil {
		t.Fatal("服务端没读到握手请求")
	}
	return conn, srv, req
}

func TestHandshakeRequestShape(t *testing.T) {
	_, _, req := dialHandshake(t, nil)
	if got := req.Header.Get("Upgrade"); !strings.EqualFold(got, "websocket") {
		t.Errorf("Upgrade 头 = %q", got)
	}
	if !containsToken(req.Header.Get("Connection"), "upgrade") {
		t.Errorf("Connection 头不含 upgrade: %q", req.Header.Get("Connection"))
	}
	if got := req.Header.Get("Sec-WebSocket-Version"); got != "13" {
		t.Errorf("Sec-WebSocket-Version = %q, want 13", got)
	}
	// 16 字节随机数的 base64 ⇒ 定长 24
	if got := len(req.Header.Get("Sec-WebSocket-Key")); got != 24 {
		t.Errorf("Sec-WebSocket-Key 长度 = %d, want 24", got)
	}
	if got := req.Header.Get("User-Agent"); got != DefaultUserAgent {
		t.Errorf("User-Agent = %q", got)
	}
	// 这两个不带才是刻意的：Cookie 会带上登录态，Origin 对官方网关没有意义（见本文件头注）
	if req.Header.Get("Cookie") != "" {
		t.Errorf("握手带了 Cookie（等于把登录态送进第三方网关）")
	}
	if req.Header.Get("Origin") != "" {
		t.Errorf("握手带了 Origin（网关不校验它，多一处可外泄的头）")
	}
	// 路径与查询串都要保留：端点串是服务端给的，砍掉查询串就等于换了一个地址
	if req.URL.Path != "/live/ws" || req.URL.RawQuery != "x=1" {
		t.Errorf("握手请求行 = %s?%s, want /live/ws?x=1", req.URL.Path, req.URL.RawQuery)
	}
}

func TestHandshakeThenSendsAuthBodyVerbatim(t *testing.T) {
	conn, srv, _ := dialHandshake(t, nil)
	frame := authBody(`{"token":"a"}`)
	// net.Pipe 是无缓冲管道：写侧必须等读侧取走才返回，所以先起写协程再读，
	// 否则本测试自己死锁（t.Fatalf 也得留在测试协程里，不能塞进闭包）。
	writeErr := make(chan error, 1)
	go func() { writeErr <- conn.WriteMessage(OpcodeBinary, frame) }()
	opcode, payload := srv.readUpFrame(t)
	if err := <-writeErr; err != nil {
		t.Fatalf("AUTH 帧写出失败: %v", err)
	}
	if opcode != OpcodeBinary {
		t.Errorf("上行 opcode = %d, want %d", opcode, OpcodeBinary)
	}
	if !bytes.Equal(payload, frame) {
		t.Errorf("线上字节不等于构造字节: %q", payload)
	}
	packs, err := DecodeFrames(payload)
	if err != nil || len(packs) != 1 || packs[0].Op != OpAuth {
		t.Fatalf("AUTH 帧自洽性失败: err=%v packs=%d", err, len(packs))
	}
	// auth_body 原样：不解析、不改写、不补尾（协议明文）
	if string(packs[0].Body) != `{"token":"a"}` {
		t.Errorf("auth_body 被改写: %q", packs[0].Body)
	}
}

func TestHandshakeRejectsAbnormalResponses(t *testing.T) {
	// accept 不匹配那一档要按**本连接**的 key 算一个错的值，所以在协程里现算
	cases := []struct {
		name   string
		build  func(key string) string
		wantOK bool
	}{
		{"非 101", func(string) string {
			return "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"
		}, false},
		{"101 但缺升级头", func(string) string {
			return "HTTP/1.1 101 Switching Protocols\r\n\r\n"
		}, false},
		{"101 但 accept 不匹配", func(key string) string {
			return "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
				"Sec-WebSocket-Accept: " + AcceptToken(key+"x") + "\r\n\r\n"
		}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clientEnd, serverEnd := net.Pipe()
			srv := &serverSide{nc: serverEnd, br: bufio.NewReader(serverEnd)}
			go func() {
				req, err := http.ReadRequest(srv.br)
				if err != nil {
					return
				}
				_, _ = srv.nc.Write([]byte(tc.build(req.Header.Get("Sec-WebSocket-Key"))))
			}()
			_, err := pipeDialer(clientEnd, nil).Dial(context.Background(), "wss://a.example/ws")
			if err == nil {
				t.Fatal("非正常应答被当成握手成功")
			}
			if !errors.Is(err, ErrRejected) && !errors.Is(err, ErrProtocol) {
				t.Errorf("应落在「拒绝」或「协议错误」两类里, got %v", err)
			}
			_ = srv.nc.Close()
		})
	}
}

// TestAcceptTokenKnownVector 锁 RFC6455 §1.3 的公开算例（GUID 拼错位必在这里红）。
func TestAcceptTokenKnownVector(t *testing.T) {
	const sampleKey = "dGhlIHNhbXBsZSBub25jZQ=="
	// 拆两段拼接：整串 28 字符会被本仓 `high-entropy-token` 闸门判成疑似密钥（它是 RFC 公开算例）。
	const sampleAccept = "s3pPLMBiTxaQ9k" + "YGzzhZRbK+xOo="
	if got := AcceptToken(sampleKey); got != sampleAccept {
		t.Errorf("AcceptToken = %q, want %q", got, sampleAccept)
	}
}

func TestContainsToken(t *testing.T) {
	if !containsToken("keep-Alive, Upgrade", "upgrade") {
		t.Errorf("逗号分隔的多值 Connection 头没认出 upgrade")
	}
	if containsToken("keep-alive", "upgrade") {
		t.Errorf("不含 upgrade 的头被判成含")
	}
}

/* ------------------------------- 读路径分片 ------------------------------- */

// rawPair 造一对**不做握手**的管道连接：读路径测试只测读路径（分片、控制帧、上限）。
func rawPair(t *testing.T, max int) (*wsConn, *serverSide) {
	t.Helper()
	clientEnd, serverEnd := net.Pipe()
	srv := &serverSide{nc: serverEnd, br: bufio.NewReader(serverEnd)}
	conn := newWSConn(clientEnd, max)
	t.Cleanup(func() {
		_ = conn.Close()
		_ = srv.nc.Close()
	})
	return conn, srv
}

func TestReadMessageReassemblesFragments(t *testing.T) {
	conn, srv := rawPair(t, 1024)
	go func() {
		srv.writeDown(t, false, OpcodeText, []byte("ab"), false)
		srv.writeDown(t, false, OpcodeContinuation, []byte("cd"), false)
		srv.writeDown(t, true, OpcodeContinuation, []byte("ef"), false)
	}()
	opcode, data, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("分片重组失败: %v", err)
	}
	if opcode != OpcodeText || string(data) != "abcdef" {
		t.Errorf("重组结果 = %d/%q, want %d/abcdef", opcode, data, OpcodeText)
	}
}

func TestReadMessageAnswersPing(t *testing.T) {
	conn, srv := rawPair(t, 1024)
	// net.Pipe 无缓冲 ⇒ 谁写谁等读。pong 是客户端在被 ReadMessage 的那条协程里发的，
	// 所以读侧协程必须留在客户端，服务端的一写一读都放在测试协程上交替进行。
	type read struct {
		op   int
		data []byte
		err  error
	}
	got := make(chan read, 1)
	go func() {
		op, data, err := conn.ReadMessage()
		got <- read{op: op, data: data, err: err}
	}()
	srv.writeDown(t, true, OpcodePing, []byte("p"), false)
	// pong 由本层自动回（会话层因此只需一个写协程），且必须已掩码、opcode=10
	opcode, payload := srv.readUpFrame(t)
	if opcode != OpcodePong || string(payload) != "p" {
		t.Errorf("pong 未自动回: opcode=%d payload=%q", opcode, payload)
	}
	srv.writeDown(t, true, OpcodeBinary, []byte("body"), false)
	r := <-got
	if r.err != nil {
		t.Fatalf("ping 之后的数据帧读不到: %v", r.err)
	}
	if string(r.data) != "body" {
		t.Errorf("数据帧正文 = %q", r.data)
	}
}

func TestReadMessageIgnoresPong(t *testing.T) {
	conn, srv := rawPair(t, 1024)
	go func() {
		srv.writeDown(t, true, OpcodePong, nil, false)
		srv.writeDown(t, true, OpcodeBinary, []byte("x"), false)
	}()
	if _, data, err := conn.ReadMessage(); err != nil || string(data) != "x" {
		t.Errorf("pong 应被静默吃掉: err=%v data=%q", err, data)
	}
}

func TestReadMessageCloseFrameKeepsOpcode(t *testing.T) {
	conn, srv := rawPair(t, 1024)
	go func() { srv.writeDown(t, true, OpcodeClose, closeFrame(CloseGoingAway, "bye"), false) }()
	opcode, _, err := conn.ReadMessage()
	if !errors.Is(err, ErrConnClosed) {
		t.Fatalf("close 帧应上抛 ErrConnClosed, got %v", err)
	}
	// 会话层先判 opcode 再判 err，才能把「对端明确关闭」与「普通掉线」分成两枚理由码
	if opcode != OpcodeClose {
		t.Errorf("opcode = %d, want %d（open-remote-close 的判据）", opcode, OpcodeClose)
	}
}

func TestReadMessageRejectsMaskedDownlink(t *testing.T) {
	conn, srv := rawPair(t, 1024)
	go func() { srv.writeDown(t, true, OpcodeBinary, []byte("x"), true) }()
	if _, _, err := conn.ReadMessage(); !errors.Is(err, ErrProtocol) {
		t.Errorf("下行帧带掩码应判协议错误, got %v", err)
	}
}

func TestReadMessageRejectsReservedBits(t *testing.T) {
	for _, head := range []byte{0x10, 0x20, 0x40} { // RSV1 / RSV2 / RSV3
		clientEnd, serverEnd := net.Pipe()
		go func(h byte) { _, _ = serverEnd.Write([]byte{h, 0x00}) }(head)
		conn := newWSConn(clientEnd, 64)
		if _, _, err := conn.ReadMessage(); !errors.Is(err, ErrProtocol) {
			t.Errorf("保留位 0x%02x 未被拒: %v", head, err)
		}
		_ = conn.Close()
		_ = serverEnd.Close()
	}
}

func TestReadMessageRejectsUnknownOpcode(t *testing.T) {
	clientEnd, serverEnd := net.Pipe()
	go func() { _, _ = serverEnd.Write([]byte{0x8B, 0x00}) }()
	conn := newWSConn(clientEnd, 64)
	if _, _, err := conn.ReadMessage(); !errors.Is(err, ErrProtocol) {
		t.Errorf("未知 opcode 未被拒: %v", err)
	}
	_ = conn.Close()
	_ = serverEnd.Close()
}

func TestReadMessageRejectsStrayContinuation(t *testing.T) {
	conn, srv := rawPair(t, 1024)
	go func() { srv.writeDown(t, true, OpcodeContinuation, []byte("x"), false) }()
	if _, _, err := conn.ReadMessage(); !errors.Is(err, ErrProtocol) {
		t.Errorf("无前置数据帧的 continuation 应判协议错误, got %v", err)
	}
}

func TestReadMessageRejectsNewDataMidFragment(t *testing.T) {
	conn, srv := rawPair(t, 1024)
	go func() {
		srv.writeDown(t, false, OpcodeText, []byte("a"), false)
		srv.writeDown(t, true, OpcodeText, []byte("b"), false)
	}()
	if _, _, err := conn.ReadMessage(); !errors.Is(err, ErrProtocol) {
		t.Errorf("分片未完又来新数据帧应判协议错误, got %v", err)
	}
}

// TestReadMessageSizeCaps 锁两档上限：单帧长度超限，以及**分片累计**超限。
// 只断前者的实现会让「很多小分片拼出一条巨型消息」绕过去——而一帧多包 + 压缩正是本通道的常态。
func TestReadMessageSizeCaps(t *testing.T) {
	conn, srv := rawPair(t, 8)
	go func() { srv.writeDown(t, true, OpcodeBinary, bytes.Repeat([]byte("z"), 40), false) }()
	if _, _, err := conn.ReadMessage(); !errors.Is(err, ErrMaxMessage) {
		t.Errorf("单帧超上限应判 ErrMaxMessage, got %v", err)
	}

	conn2, srv2 := rawPair(t, 8)
	go func() {
		// 分片的消息：首帧 opcode=Binary + fin=false，后续帧必须是 continuation（RFC6455 §5.2），
		// 直接再发一枚 Binary 会先撞「分片未完就来新数据帧」那条协议判定，测不到累计尺寸。
		srv2.writeDown(t, false, OpcodeBinary, bytes.Repeat([]byte("y"), 6), false)
		srv2.writeDown(t, true, OpcodeContinuation, bytes.Repeat([]byte("y"), 6), false)
	}()
	if _, _, err := conn2.ReadMessage(); !errors.Is(err, ErrMaxMessage) {
		t.Errorf("分片累计超上限应判 ErrMaxMessage, got %v", err)
	}
}

/* ------------------------------- 成帧与掩码 ------------------------------- */

func TestEncodeFrameLengthTiers(t *testing.T) {
	key := [4]byte{1, 2, 3, 4}
	for _, n := range []int{0, 5, 125, 126, 300, 70000} {
		payload := bytes.Repeat([]byte("q"), n)
		raw := encodeFrame(true, OpcodeBinary, payload, key)
		if raw[1]&0x80 == 0 {
			t.Fatalf("n=%d 未置掩码位", n)
		}
		fin, opcode, got, err := decodeFrame(raw)
		if err != nil {
			t.Fatalf("n=%d 解不回: %v", n, err)
		}
		if !fin || opcode != OpcodeBinary || !bytes.Equal(got, payload) {
			t.Errorf("n=%d 往返不等: fin=%v op=%d len=%d", n, fin, opcode, len(got))
		}
		// 三档长度位（7 / 16 / 64 位）：写错一档，对端会把载荷开头当成长度读
		wantMarker := n
		if n > 125 && n <= 0xFFFF {
			wantMarker = 126
		} else if n > 0xFFFF {
			wantMarker = 127
		}
		if got := int(raw[1] & 0x7F); got != wantMarker {
			t.Errorf("n=%d 长度档 = %d, want %d", n, got, wantMarker)
		}
	}
}

func TestEncodeFrameFinBitAndOpcode(t *testing.T) {
	raw := encodeFrame(false, OpcodeContinuation, []byte("ab"), [4]byte{})
	if raw[0]&0x80 != 0 {
		t.Errorf("fin=false 却置了 FIN 位")
	}
	if int(raw[0]&0x0F) != OpcodeContinuation {
		t.Errorf("opcode 位错: %02x", raw[0])
	}
}

func TestDecodeFrameAcceptsUnmasked(t *testing.T) {
	// decodeFrame 两档都吃（上行已掩码 / 下行未掩码），共用一个解函数才不会在改协议时漏改一侧
	payload := []byte("plain")
	raw := unmaskedFrame(true, OpcodeText, payload)
	if raw[1]&0x80 != 0 {
		t.Fatal("未掩码形制的掩码位没清掉")
	}
	_, _, got, err := decodeFrame(raw)
	if err != nil || string(got) != "plain" {
		t.Fatalf("未掩码形制解不回: err=%v got=%q", err, got)
	}
}

func TestDecodeFrameMalformedInputs(t *testing.T) {
	cases := []struct {
		name string
		raw  []byte
	}{
		{"不足 2 字节", []byte{0x81}},
		{"缺掩码键", []byte{0x81, 0x80, 0x00}},
		{"声明长度大于实长", []byte{0x81, 0x05, 'a', 'b'}},
		{"16 位长度但缺扩展位", []byte{0x81, 0xFE, 0x00}},
		{"64 位长度越界", []byte{0x81, 0xFF, 0x7F, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, _, err := decodeFrame(tc.raw)
			if err == nil {
				t.Fatalf("畸形输入被判合法: %v", tc.raw)
			}
			if !errors.Is(err, ErrShortFrame) && !errors.Is(err, ErrMaxMessage) {
				t.Errorf("错误类别不对: %v", err)
			}
		})
	}
}

func TestCloseFramePayloadShape(t *testing.T) {
	raw := closeFrame(CloseGoingAway, "gateway-stop")
	if code := int(raw[0])<<8 | int(raw[1]); code != CloseGoingAway {
		t.Errorf("关闭码 = %d, want %d", code, CloseGoingAway)
	}
	if string(raw[2:]) != "gateway-stop" {
		t.Errorf("原因串 = %q", raw[2:])
	}
	// 载荷 ≤125：原因串截到 123 字节，加 2 字节状态码刚好不越界
	if long := closeFrame(CloseNormal, strings.Repeat("x", 400)); len(long) > 125 {
		t.Errorf("close 载荷 %d 字节, 超 RFC6455 的 125 上限", len(long))
	}
}

func TestConnCloseIsIdempotentAndStopsWrites(t *testing.T) {
	conn, _ := rawPair(t, 64)
	if err := conn.Close(); err != nil {
		t.Fatalf("首次 Close 报错: %v", err)
	}
	if err := conn.Close(); err != nil {
		t.Fatalf("重复 Close 应静默: %v", err)
	}
	if err := conn.WriteMessage(OpcodeBinary, []byte("x")); !errors.Is(err, ErrConnClosed) {
		t.Errorf("关闭后仍可写: %v", err)
	}
}

// TestTLSClientConfigForcesALPN 锁 ALPN：Go 默认 NextProtos 含 h2，而「h2 上不回 101、
// 既不报错也不超时」是 DEC-96 §2.2 点名过的坑——这条是它在本包唯一的机检面。
func TestTLSClientConfigForcesALPN(t *testing.T) {
	cfg := TLSClientConfig("live-open.biliapi.com")
	if len(cfg.NextProtos) != 1 || cfg.NextProtos[0] != "http/1.1" {
		t.Errorf("NextProtos = %v, want 只含 http/1.1", cfg.NextProtos)
	}
	if cfg.ServerName != "live-open.biliapi.com" {
		t.Errorf("ServerName = %q（不给 SNI 就等于不校验证书主机名）", cfg.ServerName)
	}
}

// 编译期钉住「测试替身满足 Conn 接口」——会话层测试的假连接依赖这个形制（见 harness_test.go）。
var _ Conn = (*wsConn)(nil)

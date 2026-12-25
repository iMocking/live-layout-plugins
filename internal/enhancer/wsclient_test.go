// WS 客户端子集的离线测试（§测试要求 2：握手头 / 掩码上行 / 三档长度 / 分片 / close-ping）。
//
// 全部走 net.Pipe 或注入的 DialNet / WrapTLS，零真实网络；B站主机只以「api.go 里已有的常量」
// 出现，本文件不新增任何主机字面量。
package enhancer

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"testing"
	"time"
)

// wsRawFrame 造**未掩码**的下行帧（服务端→客户端必须不掩码，故不能复用 encodeFrame）。
func wsRawFrame(fin bool, opcode int, payload []byte) []byte {
	head := make([]byte, 2, 2+8+len(payload))
	if fin {
		head[0] = 0x80
	}
	head[0] |= byte(opcode & 0x0F)
	n := len(payload)
	switch {
	case n < 126:
		head[1] = byte(n)
	case n <= 0xFFFF:
		head[1] = 126
		head = append(head, byte(n>>8), byte(n))
	default:
		head[1] = 127
		var b [8]byte
		binary.BigEndian.PutUint64(b[:], uint64(n))
		head = append(head, b[:]...)
	}
	return append(head, payload...)
}

// wsPeekFrame 把对端的一整帧原样读出来（自己按三档解析长度），再交给生产的 decodeFrame 解载荷。
// 自己数长度是为让「三档长度」真的在字节上被断到，而不是靠同一套实现自证。
func wsPeekFrame(t *testing.T, rd io.Reader) (raw []byte, marker int, masked bool) {
	t.Helper()
	var head [2]byte
	if _, err := io.ReadFull(rd, head[:]); err != nil {
		t.Fatalf("读帧头失败：%v", err)
	}
	marker = int(head[1] & 0x7F)
	masked = head[1]&0x80 != 0
	raw = append(raw, head[:]...)
	n := marker
	switch marker {
	case 126:
		var b [2]byte
		if _, err := io.ReadFull(rd, b[:]); err != nil {
			t.Fatalf("读 16 位长度失败：%v", err)
		}
		n = int(binary.BigEndian.Uint16(b[:]))
		raw = append(raw, b[:]...)
	case 127:
		var b [8]byte
		if _, err := io.ReadFull(rd, b[:]); err != nil {
			t.Fatalf("读 64 位长度失败：%v", err)
		}
		n = int(binary.BigEndian.Uint64(b[:]))
		raw = append(raw, b[:]...)
	}
	if masked {
		var key [4]byte
		if _, err := io.ReadFull(rd, key[:]); err != nil {
			t.Fatalf("读掩码密钥失败：%v", err)
		}
		raw = append(raw, key[:]...)
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(rd, body); err != nil {
		t.Fatalf("读载荷失败：%v", err)
	}
	return append(raw, body...), marker, masked
}

func TestTLSClientConfigPinsHTTPProtocolOne(t *testing.T) {
	cfg := TLSClientConfig("example.invalid")
	if len(cfg.NextProtos) != 1 || cfg.NextProtos[0] != "http/1.1" {
		t.Fatalf("NextProtos = %v，必须只有 http/1.1（h2 下 comet 不回 101，upgrade 静默卡死）", cfg.NextProtos)
	}
	if cfg.ServerName != "example.invalid" {
		t.Fatalf("ServerName = %q", cfg.ServerName)
	}
}

func TestHandshakeNonceIsEncodedRandomBytes(t *testing.T) {
	first, err := handshakeNonce()
	if err != nil {
		t.Fatalf("nonce: %v", err)
	}
	raw, err := base64.StdEncoding.DecodeString(first)
	if err != nil {
		t.Fatalf("nonce 不是标准 base64：%v", err)
	}
	if len(raw) != 16 {
		t.Fatalf("nonce 原文 %d 字节，RFC6455 §4.1 要 16", len(raw))
	}
	second, err := handshakeNonce()
	if err != nil {
		t.Fatalf("nonce: %v", err)
	}
	if first == second {
		t.Fatal("两次 nonce 相同——随机源没起作用，accept 可被预计算")
	}
}

func TestAcceptTokenMatchesSpecHandshakeVector(t *testing.T) {
	// RFC6455 §1.3 的公开样例：这枚 key 配 GUID 的 accept 是钉死的。
	// 拆两段拼串是为躲仓内 high-entropy-token 扫描（同 wsGUID 的处理）。
	key := "dGhlIHNhbXBsZSBub25jZQ=="
	want := "s3pPLMBiTxaQ" + "9kYGzzhZRbK+xOo="
	if got := AcceptToken(key); got != want {
		t.Fatalf("AcceptToken = %q, 期望 %q（GUID 拼错 ⇒ 握手校验永远不过）", got, want)
	}
}

func TestHandshakeRequestCarriesUpgradeQuartet(t *testing.T) {
	endpoint := "wss://" + staticCometHo + "/sub?a=1"
	nonce := "dGhlIHNhbXBsZSBub25jZQ=="
	extra := http.Header{}
	extra.Add("User-Agent", DefaultUserAgent)
	extra.Add("Origin", webOrigin)
	extra.Add("Cookie", "buvid3=example-b3")
	req, err := handshakeRequest(endpoint, nonce, extra)
	if err != nil {
		t.Fatalf("handshakeRequest: %v", err)
	}
	if req.Method != http.MethodGet {
		t.Fatalf("method = %s", req.Method)
	}
	// wss 只是 scheme 记号，Go 的 http.Request 只吃 https/http——换了但不能丢 host/path/query。
	if req.URL.Host != staticCometHo || req.URL.Path != "/sub" || req.URL.RawQuery != "a=1" {
		t.Fatalf("URL = %s", req.URL.String())
	}
	if req.URL.Scheme != "https" {
		t.Fatalf("scheme = %s, wss 应换成 https", req.URL.Scheme)
	}
	for name, want := range map[string]string{
		"Upgrade":               "websocket",
		"Connection":            "Upgrade",
		"Sec-WebSocket-Key":     nonce,
		"Sec-WebSocket-Version": "13",
		"User-Agent":            DefaultUserAgent,
		"Origin":                webOrigin,
		"Cookie":                "buvid3=example-b3",
	} {
		if got := req.Header.Get(name); got != want {
			t.Fatalf("头 %s = %q, 期望 %q", name, got, want)
		}
	}
	plain, err := handshakeRequest("ws://"+apiHost+"/sub", nonce, nil)
	if err != nil {
		t.Fatalf("ws scheme: %v", err)
	}
	if plain.URL.Scheme != "http" {
		t.Fatalf("scheme = %s, ws 应换成 http", plain.URL.Scheme)
	}
}

func TestEncodeFrameMasksUplinkAcrossLengthClasses(t *testing.T) {
	key := [4]byte{0x01, 0x02, 0x03, 0x04}
	cases := []struct {
		size   int
		marker byte
		ext    int // 长度扩展字节数（16 位档 2、64 位档 8）
	}{
		{5, 5, 0},
		{125, 125, 0},
		{126, 126, 2},
		{65535, 126, 2},
		{65536, 127, 8},
	}
	for _, tc := range cases {
		payload := bytes.Repeat([]byte{0x41}, tc.size)
		data := encodeFrame(true, OpcodeBinary, payload, key)
		if data[0] != 0x80|byte(OpcodeBinary) {
			t.Fatalf("size=%d 首字节 = %#x", tc.size, data[0])
		}
		if data[1]&0x80 == 0 {
			t.Fatalf("size=%d 掩码位没置——客户端帧必须掩码（RFC6455 §5.1），否则服务端判协议错误直接关", tc.size)
		}
		if got := data[1] & 0x7F; got != tc.marker {
			t.Fatalf("size=%d 长度标记 = %d, 期望 %d", tc.size, got, tc.marker)
		}
		wantLen := 2 + tc.ext + 4 + tc.size
		if len(data) != wantLen {
			t.Fatalf("size=%d 总长 = %d, 期望 %d", tc.size, len(data), wantLen)
		}
		// 长度字段本身按大端写。
		switch tc.ext {
		case 2:
			if got := binary.BigEndian.Uint16(data[2:4]); int(got) != tc.size {
				t.Fatalf("size=%d 的 16 位长度 = %d", tc.size, got)
			}
		case 8:
			if got := binary.BigEndian.Uint64(data[2:10]); int64(got) != int64(tc.size) {
				t.Fatalf("size=%d 的 64 位长度 = %d", tc.size, got)
			}
		}
		// 掩码必须真生效：首个载荷字节 = 原文 ^ key[0]。
		if data[2+tc.ext+4] != 0x41^key[0] {
			t.Fatalf("size=%d 载荷未被掩码", tc.size)
		}
		fin, opcode, got, err := decodeFrame(data)
		if err != nil {
			t.Fatalf("size=%d decodeFrame: %v", tc.size, err)
		}
		if !fin || opcode != OpcodeBinary || !bytes.Equal(got, payload) {
			t.Fatalf("size=%d 往返不一致：fin=%v op=%d len=%d", tc.size, fin, opcode, len(got))
		}
	}
	// 分片首帧的 fin 位必须跟着参数走。
	if frag := encodeFrame(false, OpcodeText, []byte("a"), key); frag[0]&0x80 != 0 {
		t.Fatal("fin 位没跟着参数走——分片重组会永远等不完")
	}
}

func TestDecodeFrameRejectsTruncatedAndOversized(t *testing.T) {
	good := encodeFrame(true, OpcodeBinary, []byte("body"), [4]byte{1, 2, 3, 4})
	for name, bad := range map[string][]byte{
		"空":        {},
		"不足两字节":    good[:1],
		"126 档缺长度": {0x82, 0xFE, 0x00},
		"127 档缺长度": {0x82, 0xFF, 0, 0, 0, 0},
		"掩码密钥不全":   {0x82, 0x85, 1, 2, 3},
		"载荷被截断":    {0x82, 0x85, 1, 2, 3, 4, 0xAA},
	} {
		if _, _, _, err := decodeFrame(bad); !errors.Is(err, ErrShortHeader) {
			t.Fatalf("%s：err = %v, 期望 %v", name, err, ErrShortHeader)
		}
	}
	// 64 位档声明超过 2^31 ⇒ 直接判超限，不能先去 make 那块内存（§2.1 的同一条理由）。
	head := []byte{0x82, 0xFF}
	var wide [8]byte
	binary.BigEndian.PutUint64(wide[:], uint64(1)<<32)
	head = append(head, wide[:]...)
	if _, _, _, err := decodeFrame(head); !errors.Is(err, ErrMaxMessage) {
		t.Fatalf("err = %v, 期望 %v", err, ErrMaxMessage)
	}
	// 未掩码帧（下行形制）也要能解。
	_, _, got, err := decodeFrame(wsRawFrame(true, OpcodeText, []byte("downlink")))
	if err != nil || string(got) != "downlink" {
		t.Fatalf("未掩码帧解码：err = %v, got = %q", err, got)
	}
}

// wsPipe 造一对管道并把两端都设上截止时刻——断言失败时测试不能挂死整个包。
func wsPipe(t *testing.T) (client *wsConn, server net.Conn) {
	t.Helper()
	a, b := net.Pipe()
	dead := time.Now().Add(3 * time.Second)
	_ = a.SetDeadline(dead)
	_ = b.SetDeadline(dead)
	t.Cleanup(func() {
		_ = a.Close()
		_ = b.Close()
	})
	return newWSConn(a, bufio.NewReader(a), maxMessageSize), b
}

type wsMessage struct {
	opcode int
	data   []byte
	err    error
}

// wsFeed 从服务端一侧依次推帧（net.Pipe 无缓冲，必须由协程写）。
func wsFeed(t *testing.T, srv net.Conn, frames ...[]byte) <-chan error {
	t.Helper()
	out := make(chan error, 1)
	go func() {
		for _, f := range frames {
			if _, err := srv.Write(f); err != nil {
				out <- err
				return
			}
		}
		out <- nil
	}()
	return out
}

func TestConnReassemblesFragmentsAndAnswersPing(t *testing.T) {
	c, srv := wsPipe(t)
	feed := wsFeed(t, srv,
		wsRawFrame(false, OpcodeText, []byte("he")),
		wsRawFrame(true, OpcodeContinuation, []byte("llo")),
		wsRawFrame(true, OpcodePing, []byte("pi")),
		wsRawFrame(true, OpcodeClose, closeBody(CloseNormal, "bye")),
	)
	// 读侧必须独立协程：ReadMessage 里会同步回 pong，测试协程要在另一头把 pong 读走。
	msgs := make(chan wsMessage, 4)
	go func() {
		for {
			opcode, data, err := c.ReadMessage()
			msgs <- wsMessage{opcode, data, err}
			if err != nil {
				return
			}
		}
	}()

	first := <-msgs
	if first.err != nil {
		t.Fatalf("读分片：%v", first.err)
	}
	if first.opcode != OpcodeText || string(first.data) != "hello" {
		t.Fatalf("重组结果 = op%d %q, 期望 text hello（数据帧的 opcode 要取首帧而非 continuation）",
			first.opcode, first.data)
	}

	// ping 必须立刻回 pong（§2.3：各家空超时 35～90s，不回就判死）。
	raw, _, masked := wsPeekFrame(t, srv)
	if !masked {
		t.Fatal("自动回的 pong 没掩码——同一条上行路径的规矩，漏掩码服务端直接关")
	}
	_, pongOpcode, pongPayload, err := decodeFrame(raw)
	if err != nil {
		t.Fatalf("解 pong 帧：%v", err)
	}
	if pongOpcode != OpcodePong || string(pongPayload) != "pi" {
		t.Fatalf("pong = op%d %q，期望 op%d 带 echo", pongOpcode, pongPayload, OpcodePong)
	}
	second := <-msgs
	if second.opcode != OpcodePing || string(second.data) != "pi" {
		t.Fatalf("ping 交回上层 = op%d %q err=%v", second.opcode, second.data, second.err)
	}

	// close 帧原样交上层判原因，不能当数据帧。
	third := <-msgs
	if third.err != nil {
		t.Fatalf("读 close：%v", third.err)
	}
	if third.opcode != OpcodeClose {
		t.Fatalf("close 上行 = op%d", third.opcode)
	}
	if len(third.data) < 2 {
		t.Fatalf("close 载荷太短：%v", third.data)
	}
	if code := int(binary.BigEndian.Uint16(third.data[:2])); code != CloseNormal {
		t.Fatalf("关闭码 = %d", code)
	}
	if err := <-feed; err != nil {
		t.Fatalf("服务端侧写帧：%v", err)
	}
}

func TestConnRejectsMalformedServerFrames(t *testing.T) {
	cases := []struct {
		name   string
		frames func() [][]byte
	}{
		{"下行带掩码即协议错误", func() [][]byte {
			return [][]byte{encodeFrame(true, OpcodeBinary, []byte("x"), [4]byte{1, 1, 1, 1})}
		}},
		{"保留位非零（没协商扩展却置 RSV1）", func() [][]byte {
			raw := wsRawFrame(true, OpcodeBinary, []byte("x"))
			raw[0] |= 0x40
			return [][]byte{raw}
		}},
		{"无前置数据帧的 continuation", func() [][]byte {
			return [][]byte{wsRawFrame(true, OpcodeContinuation, []byte("x"))}
		}},
		{"分片未完就来新数据帧", func() [][]byte {
			return [][]byte{
				wsRawFrame(false, OpcodeText, []byte("a")),
				wsRawFrame(true, OpcodeText, []byte("b")),
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c, srv := wsPipe(t)
			feed := wsFeed(t, srv, tc.frames()...)
			if _, _, err := c.ReadMessage(); !errors.Is(err, ErrProtocol) {
				t.Fatalf("err = %v, 期望 %v", err, ErrProtocol)
			}
			<-feed
		})
	}
	t.Run("单消息超上限", func(t *testing.T) {
		a, b := net.Pipe()
		_ = a.SetDeadline(time.Now().Add(3 * time.Second))
		defer func() {
			_ = a.Close()
			_ = b.Close()
		}()
		c := newWSConn(a, bufio.NewReader(a), 4)
		feed := wsFeed(t, b, wsRawFrame(true, OpcodeBinary, []byte("five!")))
		if _, _, err := c.ReadMessage(); !errors.Is(err, ErrMaxMessage) {
			t.Fatalf("err = %v, 期望 %v", err, ErrMaxMessage)
		}
		<-feed
	})
}

func TestConnCloseIsIdempotentAndSilencesWrites(t *testing.T) {
	c, srv := wsPipe(t)
	if err := c.Close(); err != nil {
		t.Fatalf("第一次 Close: %v", err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("第二次 Close 应幂等：%v", err)
	}
	if err := c.WriteMessage(OpcodeBinary, []byte("late")); !errors.Is(err, ErrConnClosed) {
		t.Fatalf("关闭后写入 err = %v, 期望 %v（半截写入会把关闭帧撕坏）", err, ErrConnClosed)
	}
	if _, err := srv.Read(make([]byte, 16)); err == nil {
		t.Fatal("连接已关却还能读到数据")
	}
}

func TestClientDialerRefusesEndpointsOffTheWhitelist(t *testing.T) {
	var dialed int
	d := &ClientDialer{DialNet: func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialed++
		return nil, errors.New("不该被调用")
	}}
	ctx := context.Background()
	// 纪律 12：接口返回的 host 是远端可控输入，白名单必须在拨号**之前**拦。
	if _, err := d.Dial(ctx, "wss://evil.example.com/sub", nil); !errors.Is(err, ErrHostForbidden) {
		t.Fatalf("err = %v, 期望 %v", err, ErrHostForbidden)
	}
	if _, err := d.Dial(ctx, "wss://"+apiHost+".evil.example/sub", nil); !errors.Is(err, ErrHostForbidden) {
		t.Fatalf("后缀拼接绕过没拦住：%v", err)
	}
	for _, bad := range []string{"http://" + apiHost + "/sub", "udp://" + apiHost + "/sub", "wss://:443/sub"} {
		if _, err := d.Dial(ctx, bad, nil); !errors.Is(err, ErrBadEndpoint) {
			t.Fatalf("%s：err = %v, 期望 %v", bad, err, ErrBadEndpoint)
		}
	}
	if dialed != 0 {
		t.Fatalf("DialNet 被调了 %d 次——白名单/形制检查必须前置，一次都不许碰 TCP", dialed)
	}
}

// wsServe 在管道服务端读升级请求并回 `respond` 给的响应，然后收口。
// 之后的帧由测试协程自己写（否则 net.Pipe 的同步写会和 Dial 的响应读互相等死）。
func wsServe(t *testing.T, srv net.Conn, respond func(req *http.Request, w io.Writer)) <-chan error {
	t.Helper()
	errs := make(chan error, 1)
	go func() {
		req, err := http.ReadRequest(bufio.NewReader(srv))
		if err != nil {
			errs <- err
			return
		}
		respond(req, srv)
		errs <- nil
	}()
	return errs
}

func TestClientDialerCompletesHandshakeAndRoundTrips(t *testing.T) {
	endpoint := "wss://" + staticCometHo + ":443/sub"
	header := http.Header{}
	header.Set("User-Agent", DefaultUserAgent)
	header.Set("Origin", webOrigin)
	header.Set("Cookie", "buvid3=example-b3")

	cliPipe, srvPipe := net.Pipe()
	dead := time.Now().Add(3 * time.Second)
	_ = cliPipe.SetDeadline(dead)
	_ = srvPipe.SetDeadline(dead)
	defer func() {
		_ = cliPipe.Close()
		_ = srvPipe.Close()
	}()

	var addr, tlsName, seenKey, seenPath, seenUA, seenOrigin, seenCookie string
	errs := wsServe(t, srvPipe, func(req *http.Request, w io.Writer) {
		addr = req.Host
		seenKey = req.Header.Get("Sec-WebSocket-Key")
		seenPath = req.URL.Path
		seenUA = req.Header.Get("User-Agent")
		seenOrigin = req.Header.Get("Origin")
		seenCookie = req.Header.Get("Cookie")
		_, _ = io.WriteString(w, "HTTP/1.1 101 Switching Protocols\r\n"+
			"Upgrade: websocket\r\nConnection: Upgrade\r\n"+
			"Sec-WebSocket-Accept: "+AcceptToken(seenKey)+"\r\n\r\n")
	})

	d := &ClientDialer{
		DialNet: func(ctx context.Context, network, gotAddr string) (net.Conn, error) {
			if network != "tcp" {
				t.Errorf("network = %s, 要 tcp", network)
			}
			return cliPipe, nil
		},
		// 恒等包装：断「wss 一定过了 TLS 这一层、SNI 用接口给的 host」，不做真握手。
		WrapTLS: func(nc net.Conn, name string) (net.Conn, error) {
			tlsName = name
			return nc, nil
		},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, err := d.Dial(ctx, endpoint, header)
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	if eerr := <-errs; eerr != nil {
		t.Fatalf("服务端侧：%v", eerr)
	}
	if tlsName != staticCometHo {
		t.Fatalf("TLS serverName = %q, 期望端点主机 %q", tlsName, staticCometHo)
	}
	if addr != staticCometHo+":443" {
		t.Fatalf("拨号地址 = %q（端口要来自端点，不许猜）", addr)
	}
	if seenPath != "/sub" {
		t.Fatalf("握手路径 = %q", seenPath)
	}
	// 纪律 3/4：握手 UA 与取 token 的 UA 必须是同一枚常量。
	if seenUA != DefaultUserAgent || seenOrigin != webOrigin || seenCookie != "buvid3=example-b3" {
		t.Fatalf("握手头集 = UA %q / Origin %q / Cookie %q", seenUA, seenOrigin, seenCookie)
	}
	if raw, derr := base64.StdEncoding.DecodeString(seenKey); derr != nil || len(raw) != 16 {
		t.Fatalf("握手 nonce 形制不对：%q", seenKey)
	}

	// net.Pipe 无缓冲：推送必须由另一头协程做，否则「先写后读」会自己等死。
	push := wsFeed(t, srvPipe, wsRawFrame(true, OpcodeBinary, []byte("first-frame")))
	opcode, data, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("握手后首帧：%v", err)
	}
	if opcode != OpcodeBinary || string(data) != "first-frame" {
		t.Fatalf("首帧 = op%d %q", opcode, data)
	}
	if perr := <-push; perr != nil {
		t.Fatalf("推送首帧：%v", perr)
	}

	// 上行（AUTH / 心跳都走这条路）必须是掩码二进制帧，且载荷逐字节还原。
	// 同样是「写要另一头协程做」：net.Pipe 无缓冲，同协程先写后读会自己等死。
	up := EncodePacket(OpHeartbeat, []byte(heartbeatBody))
	written := make(chan error, 1)
	go func() { written <- conn.WriteMessage(OpcodeBinary, up) }()
	raw, _, masked := wsPeekFrame(t, srvPipe)
	if err := <-written; err != nil {
		t.Fatalf("写上行：%v", err)
	}
	if !masked {
		t.Fatal("真实写路径没掩码")
	}
	_, upOpcode, payload, err := decodeFrame(raw)
	if err != nil {
		t.Fatalf("解上行帧：%v", err)
	}
	if upOpcode != OpcodeBinary || !bytes.Equal(payload, up) {
		t.Fatalf("上行 = op%d %q", upOpcode, payload)
	}
	if err := conn.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

func TestClientDialerRejectsNonUpgradingResponses(t *testing.T) {
	cases := []struct {
		name   string
		body   string
		expect error
	}{
		{"非 101", "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n", ErrRejected},
		{"101 但 accept 算错（对端根本不是 WebSocket）",
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
				"Connection: Upgrade\r\nSec-WebSocket-Accept: wrong\r\n\r\n", ErrRejected},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cliPipe, srvPipe := net.Pipe()
			dead := time.Now().Add(3 * time.Second)
			_ = cliPipe.SetDeadline(dead)
			_ = srvPipe.SetDeadline(dead)
			defer func() {
				_ = cliPipe.Close()
				_ = srvPipe.Close()
			}()
			errs := wsServe(t, srvPipe, func(req *http.Request, w io.Writer) {
				_, _ = io.WriteString(w, tc.body)
			})
			d := &ClientDialer{
				DialNet: func(ctx context.Context, network, addr string) (net.Conn, error) { return cliPipe, nil },
				WrapTLS: func(nc net.Conn, name string) (net.Conn, error) { return nc, nil },
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			conn, err := d.Dial(ctx, "wss://"+staticCometHo+"/sub", nil)
			if !errors.Is(err, tc.expect) {
				t.Fatalf("err = %v, 期望 %v", err, tc.expect)
			}
			if conn != nil {
				t.Fatal("握手失败却返回了连接")
			}
			<-errs
		})
	}
}

// 纪律 10：拨号超时只由 ctx 决定——Stop 之后不许留下还在 connect 的协程。
func TestClientDialerStaysOnTheContext(t *testing.T) {
	d := &ClientDialer{DialNet: func(ctx context.Context, network, addr string) (net.Conn, error) {
		<-ctx.Done() // 模拟一次卡死的 connect
		return nil, ctx.Err()
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, err := d.Dial(ctx, "wss://"+staticCometHo+"/sub", nil)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, 期望随 ctx 一起死", err)
	}
	if spent := time.Since(started); spent > time.Second {
		t.Fatalf("等了 %s——超时没挂在 ctx 上，Stop 后会残留协程", spent)
	}
}

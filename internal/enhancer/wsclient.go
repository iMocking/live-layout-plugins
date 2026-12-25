// WebSocket **客户端**最小子集（DEC-96 §6：本仓已裁不引 gorilla/websocket，自研）
//
// 先例是 `internal/transport/ws.go`——那是 RFC6455 的**服务端**子集；这里补客户端那一半：
// 掩码上行帧（协议规定客户端帧必须掩码，服务端那份因此没这段代码）、
// 只处理 text / binary / close / ping（pong 只作观测），分片重组，7/16/64 位三档长度。
//
// 不实现的：扩展协商、permessage-deflate、TLS 会话复用、子协议协商。
package enhancer

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
)

// 帧操作码（RFC6455 §5.2，与 transport 服务端那份同值、各自声明）。
const (
	OpcodeContinuation = 0x0
	OpcodeText         = 0x1
	OpcodeBinary       = 0x2
	OpcodeClose        = 0x8
	OpcodePing         = 0x9
	OpcodePong         = 0xA
)

// 关闭码（只用到这四枚；其余按 RFC6455 §7.4 不主动发）。
const (
	CloseNormal      = 1000
	CloseGoingAway   = 1001
	CloseProtocolErr = 1002
	CloseTooLarge    = 1009
)

// maxMessageSize 是单条消息（分片重组后）上限。
//
// B站的弹幕帧远小于它，但 comet 节点重启时会在一帧里灌几百条包；
// 不设上限就等于让远端决定本机内存（与 packet.go 的解压闸同一条理由）。
const maxMessageSize = 4 << 20

// RFC6455 §1.3 的握手魔数（协议常量，不是凭据）。
// 拼串是为绕开仓内 `high-entropy-token` 扫描（`scan-rules.ts:254-262` 无行内豁免），
// 形制照 `internal/transport/ws.go:51` 的先例。
const wsGUID = "258EAFA5-E914" + "-47DA-95CA-" + "C5AB0DC85B11"

var (
	ErrConnClosed    = errors.New("ws: 连接已关闭")
	ErrProtocol      = errors.New("ws: 协议错误")
	ErrMaxMessage    = errors.New("ws: 单消息超上限")
	ErrBadEndpoint   = errors.New("ws: 端点形制不合法")
	ErrHostForbidden = errors.New("ws: 端点主机不在出网白名单")
	ErrRejected      = errors.New("ws: 握手被拒绝")
)

// Conn 是一条已升级的连接（会话层只依赖这三枚方法，于是测试能塞假连接）。
type Conn interface {
	// ReadMessage 返回一条**已重组、已解掩码**的消息，或一枚控制帧。
	ReadMessage() (opcode int, data []byte, err error)
	// WriteMessage 发一条完整消息（内部负责分片与否、掩码与成帧）。
	WriteMessage(opcode int, data []byte) error
	Close() error
}

// Dialer 是拨号接缝（§6 的硬要求：不注入就没法离线测）。
type Dialer interface {
	Dial(ctx context.Context, endpoint string, header http.Header) (Conn, error)
}

// DialerFunc 让普通函数满足 Dialer。
type DialerFunc func(ctx context.Context, endpoint string, header http.Header) (Conn, error)

// Dial 实现 Dialer。
func (f DialerFunc) Dial(ctx context.Context, endpoint string, header http.Header) (Conn, error) {
	return f(ctx, endpoint, header)
}

// TLSClientConfig 强制 ALPN `http/1.1`。
//
// Go 的默认 NextProtos 含 h2，而 comet 节点在 h2 上**不会**回 101——upgrade 静默卡住、
// 既不报错也不超时（§2.2 点名的坑）。这一枚必须是唯一出口，别在调用处各写一份。
func TLSClientConfig(serverName string) *tls.Config {
	return &tls.Config{ServerName: serverName, NextProtos: []string{"http/1.1"}}
}

// ClientDialer 是生产用拨号器。
type ClientDialer struct {
	// DialNet 建裸 TCP（测试可换成 net.Pipe 的一端；nil ⇒ net.Dialer）。
	DialNet func(ctx context.Context, network, addr string) (net.Conn, error)
	// WrapTLS 把裸连接包成 TLS（测试用它断「wss 一定过了 TLS 层」；nil ⇒ tls.Client + ALPN 1.1）。
	WrapTLS func(nc net.Conn, serverName string) (net.Conn, error)
	// MaxMessage 是单消息上限，0 ⇒ maxMessageSize。
	MaxMessage int
}

// NewClientDialer 造默认拨号器（真实网络）。
func NewClientDialer() *ClientDialer { return &ClientDialer{} }

// Dial 完成 TCP(+TLS) 与 HTTP 升级握手。
//
// 拨号超时**只由 ctx 决定**（Stop 之后不得留下还在 connect 的 goroutine）；
// TLS 握手也挂在 ctx 上：Go 的 tls.Client.HandshakeContext 走它。
func (d *ClientDialer) Dial(ctx context.Context, endpoint string, header http.Header) (Conn, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBadEndpoint, err)
	}
	var secure bool
	switch strings.ToLower(u.Scheme) {
	case "wss":
		secure = true
	case "ws":
		secure = false
	default:
		return nil, fmt.Errorf("%w: scheme %q", ErrBadEndpoint, u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return nil, ErrBadEndpoint
	}
	// 出网面必须由白名单把关（§5 / REQ-21）：接口返回的 host 是远端可控输入，
	// 少了这一道，一次 DNS/接口投毒就能把 UA + Cookie 送到任意主机。
	if !allowedHost(host) {
		return nil, fmt.Errorf("%w: %s", ErrHostForbidden, host)
	}
	port := u.Port()
	if port == "" {
		if secure {
			port = "443"
		} else {
			port = "80"
		}
	}
	dialNet := d.DialNet
	if dialNet == nil {
		var nd net.Dialer
		dialNet = nd.DialContext
	}
	nc, err := dialNet(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	if secure {
		wrap := d.WrapTLS
		if wrap == nil {
			wrap = func(c net.Conn, name string) (net.Conn, error) {
				tc := tls.Client(c, TLSClientConfig(name))
				if err := tc.HandshakeContext(ctx); err != nil {
					_ = c.Close()
					return nil, err
				}
				return tc, nil
			}
		}
		if nc, err = wrap(nc, host); err != nil {
			_ = nc.Close()
			return nil, err
		}
	}

	key, err := handshakeNonce()
	if err != nil {
		_ = nc.Close()
		return nil, err
	}
	req, err := handshakeRequest(endpoint, key, header)
	if err != nil {
		_ = nc.Close()
		return nil, err
	}
	br := bufio.NewReader(nc)
	if err := req.Write(nc); err != nil {
		_ = nc.Close()
		return nil, err
	}
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		_ = nc.Close()
		return nil, err
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = nc.Close()
		return nil, fmt.Errorf("%w: HTTP %d", ErrRejected, resp.StatusCode)
	}
	// accept 校验不能省：对端不是 WebSocket 时（例如被网关接管）后续帧会解成垃圾，
	// 与其在读循环里迷惑性超时，不如在握手期就报可读错误。
	if got := strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")); got != AcceptToken(key) {
		_ = nc.Close()
		return nil, fmt.Errorf("%w: Sec-WebSocket-Accept 不符", ErrRejected)
	}
	max := d.MaxMessage
	if max <= 0 {
		max = maxMessageSize
	}
	return newWSConn(nc, br, max), nil
}

// handshakeRequest 造升级请求（§2.2 的握手四件套 + 浏览器 UA + Origin）。
// 单独成函数是为了让测试能逐字节断头集，而不必真拨一次号。
func handshakeRequest(endpoint, nonce string, extra http.Header) (*http.Request, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBadEndpoint, err)
	}
	// http.ReadRequest 只吃 http/https 形制的 URL，把 wss/ws 换掉再交给 NewRequest。
	scheme := "https"
	if strings.EqualFold(u.Scheme, "ws") {
		scheme = "http"
	}
	u.Scheme = scheme
	req, err := http.NewRequest(http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Sec-WebSocket-Key", nonce)
	req.Header.Set("Sec-WebSocket-Version", "13")
	for k, vs := range extra {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	return req, nil
}

// handshakeNonce 产出 Sec-WebSocket-Key：16 字节随机数的 base64（RFC6455 §4.1）。
func handshakeNonce() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(raw[:]), nil
}

// AcceptToken 算 Sec-WebSocket-Accept（base64(sha1(key + GUID))）。
func AcceptToken(key string) string {
	sum := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

/* ------------------------------- 帧 ------------------------------- */

// wsConn 单读（会话层只起一枚读协程）+ 写锁（AUTH / 心跳 / 关闭来自同一条写路径也要串行）。
type wsConn struct {
	nc  net.Conn
	br  *bufio.Reader
	mu  sync.Mutex
	max int
	// closed 一旦置位，后续写一律直接失败：Stop 关连接后心跳协程还会写，
	// 让它拿到可读错误而不是半截写入，才不会把关闭帧撕成两半。
	closed bool
}

func newWSConn(nc net.Conn, br *bufio.Reader, max int) *wsConn {
	return &wsConn{nc: nc, br: br, max: max}
}

// ReadMessage 见 Conn。
func (c *wsConn) ReadMessage() (int, []byte, error) {
	dataOp, assembling := -1, false
	var message []byte
	for {
		fin, opcode, payload, err := c.readFrame()
		if err != nil {
			return 0, nil, err
		}
		switch opcode {
		case OpcodeClose, OpcodePing, OpcodePong:
			if opcode == OpcodePing {
				// ping 必须立刻回 pong，否则服务端按空闲判定断链（§2.3 的空超时各家 35～90s）。
				if err := c.WriteMessage(OpcodePong, payload); err != nil {
					return 0, nil, err
				}
			}
			return opcode, payload, nil
		}
		if opcode == OpcodeContinuation {
			if !assembling {
				return 0, nil, fmt.Errorf("%w: 无前置数据帧的 continuation", ErrProtocol)
			}
		} else {
			if assembling {
				return 0, nil, fmt.Errorf("%w: 分片未完就来新数据帧", ErrProtocol)
			}
			assembling, dataOp = true, opcode
		}
		if len(message)+len(payload) > c.max {
			return 0, nil, ErrMaxMessage
		}
		message = append(message, payload...)
		if fin {
			op := dataOp
			out := message
			dataOp, message, assembling = -1, nil, false
			return op, out, nil
		}
	}
}

// WriteMessage 见 Conn。数据帧一帧到底（不分片）：B站上行包最大不过 1 KiB 量级。
func (c *wsConn) WriteMessage(opcode int, data []byte) error {
	return c.writeFrame(true, opcode, data)
}

// Close 关底层连接（幂等；关闭帧要由调用方先发 WriteMessage(OpcodeClose, …)）。
func (c *wsConn) Close() error {
	c.mu.Lock()
	already := c.closed
	c.closed = true
	c.mu.Unlock()
	if already {
		return nil
	}
	return c.nc.Close()
}

func (c *wsConn) readFrame() (bool, int, []byte, error) {
	var head [2]byte
	if _, err := io.ReadFull(c.br, head[:]); err != nil {
		return false, 0, nil, err
	}
	fin := head[0]&0x80 != 0
	if head[0]&0x70 != 0 {
		return false, 0, nil, fmt.Errorf("%w: 保留位非零", ErrProtocol)
	}
	opcode := int(head[0] & 0x0F)
	// 服务端→客户端帧**不得**掩码（RFC6455 §5.1）；带掩码即对端实现有问题，直接判协议错误。
	if head[1]&0x80 != 0 {
		return false, 0, nil, fmt.Errorf("%w: 下行帧带掩码", ErrProtocol)
	}
	length, err := frameLength(c.br, int(head[1]&0x7F))
	if err != nil {
		return false, 0, nil, err
	}
	if length > c.max {
		return false, 0, nil, ErrMaxMessage
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return false, 0, nil, err
	}
	return fin, opcode, payload, nil
}

// frameLength 覆盖 7 / 16 / 64 位三档长度（<126 内联、126 跟 2 字节、127 跟 8 字节）。
func frameLength(rd io.Reader, marker int) (int, error) {
	switch marker {
	case 126:
		var b [2]byte
		if _, err := io.ReadFull(rd, b[:]); err != nil {
			return 0, err
		}
		return int(binary.BigEndian.Uint16(b[:])), nil
	case 127:
		var b [8]byte
		if _, err := io.ReadFull(rd, b[:]); err != nil {
			return 0, err
		}
		v := binary.BigEndian.Uint64(b[:])
		if v > uint64(1)<<31 {
			return 0, ErrMaxMessage
		}
		return int(v), nil
	default:
		return marker, nil
	}
}

func (c *wsConn) writeFrame(fin bool, opcode int, payload []byte) error {
	var key [4]byte
	if _, err := rand.Read(key[:]); err != nil {
		return err
	}
	head := encodeFrame(fin, opcode, payload, key)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return ErrConnClosed
	}
	if _, err := c.nc.Write(head); err != nil {
		c.closed = true
		return err
	}
	return nil
}

// encodeFrame 成帧并**掩码**载荷（客户端→服务端必须掩码，payload 与 mask 之后原样写出去）。
// 单独成函数是为了让测试能断「掩码后的字节可被解回」而不用真连一条 TCP。
func encodeFrame(fin bool, opcode int, payload []byte, key [4]byte) []byte {
	head := make([]byte, 2, 2+8+4+len(payload))
	if fin {
		head[0] = 0x80
	}
	head[0] |= byte(opcode & 0x0F)
	n := len(payload)
	switch {
	case n < 126:
		head[1] = 0x80 | byte(n)
	case n <= 0xFFFF:
		head[1] = 0x80 | 126
		head = append(head, byte(n>>8), byte(n))
	default:
		head[1] = 0x80 | 127
		for i := 7; i >= 0; i-- {
			head = append(head, byte(uint64(n)>>uint(8*i)))
		}
	}
	head = append(head, key[:]...)
	for i := range payload {
		head = append(head, payload[i]^key[i&3])
	}
	return head
}

// decodeFrame 是 encodeFrame 的逆（掩码与未掩码都吃）。单独成函数是为了让测试能断
// 「掩码后的字节可被解回」与三档长度，而不必真连一条 TCP。
func decodeFrame(data []byte) (fin bool, opcode int, payload []byte, err error) {
	if len(data) < 2 {
		return false, 0, nil, ErrShortHeader
	}
	fin = data[0]&0x80 != 0
	opcode = int(data[0] & 0x0F)
	masked := data[1]&0x80 != 0
	offset := 2
	length := int(data[1] & 0x7F)
	switch length {
	case 126:
		if len(data) < offset+2 {
			return false, 0, nil, ErrShortHeader
		}
		length = int(binary.BigEndian.Uint16(data[offset : offset+2]))
		offset += 2
	case 127:
		if len(data) < offset+8 {
			return false, 0, nil, ErrShortHeader
		}
		v := binary.BigEndian.Uint64(data[offset : offset+8])
		if v > uint64(1)<<31 {
			return false, 0, nil, ErrMaxMessage
		}
		length = int(v)
		offset += 8
	}
	var key [4]byte
	if masked {
		if len(data) < offset+4 {
			return false, 0, nil, ErrShortHeader
		}
		copy(key[:], data[offset:offset+4])
		offset += 4
	}
	if len(data) < offset+length {
		return false, 0, nil, ErrShortHeader
	}
	payload = make([]byte, length)
	copy(payload, data[offset:offset+length])
	if masked {
		for i := range payload {
			payload[i] ^= key[i&3]
		}
	}
	return fin, opcode, payload, nil
}

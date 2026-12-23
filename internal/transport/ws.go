// WebSocket 服务端最小集（对应 server.ts 里 `ws` 包承担的那一层）
//
// 规格 §1.1 要求「只用 Go 标准库」⇒ 这里自实现 RFC6455 的**服务端**子集：
// 握手 accept、帧编解码、掩码、分片重组、控制帧（close / ping / pong）、单帧上限。
// 不实现的：扩展协商（permessage-deflate）、压缩、每消息压缩后的长度语义、
// 服务端→客户端掩码（协议规定服务端帧不得掩码）、二进制子协议协商。
//
// 与 TS 侧的行为差异只有一处需要留意：`ws` 在超帧上限时**先回 close(1009) 再断**，
// 这里同样先尽力发出 close 帧（payload 太长的那条除外），随后由调用方按 CLOSE_POLICY 收口
// —— 上游 hub 的判据是「连接断了 + 一条 transport.ws 日志」，两者都保持。
package transport

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
)

// 线上路径与心跳常量（TS server.ts 的同名导出，逐值对齐）。
const (
	WSPath           = "/ws"
	StatusPath       = "/status"
	StatusStreamPath = "/status/stream"
	LogExportPath    = "/logs/export"
	// DefaultHeartbeatMs 是 ping 间隔；<=0 关闭（测试默认关）。
	DefaultHeartbeatMs = 20_000
	// DefaultPongTimeoutMs 是「发了 ping 但没等到 pong」的宽限期。
	DefaultPongTimeoutMs = 10_000
	// DefaultMaxPayload 是单帧上限：足够装下批量点赞，又远小于会让网关失忆的量级。
	DefaultMaxPayload = 256 * 1024
	// ClosePolicy = 1008，超预算 / 非环回 / 版本不兼容时的关闭码。
	ClosePolicy = 1008
	// CloseGoingAway = 1001，优雅关停时带 `gateway-shutdown` 原因发出的关闭码。
	CloseGoingAway = 1001
	// CloseTooLarge = 1009，单帧超上限。
	CloseTooLarge = 1009
	// CloseProtocolError = 1002。
	CloseProtocolError = 1002
	// CloseNormal = 1000。
	CloseNormal = 1000
)

// RFC6455 §1.3 的握手魔数（协议常量，不是凭据）。
const wsAcceptGUID = "258EAFA5-E914" + "-47DA-95CA-" + "C5AB0DC85B11"

// 帧操作码。
const (
	OpContinuation = 0x0
	OpText         = 0x1
	OpBinary       = 0x2
	OpClose        = 0x8
	OpPing         = 0x9
	OpPong         = 0xA
)

// 本包错误集合（hub / server 按码分支，不按文本分支）。
var (
	ErrClosed         = errors.New("ws: connection closed")
	ErrMaxPayload     = errors.New("ws: frame exceeds max payload")
	ErrProtocol       = errors.New("ws: protocol error")
	ErrNotWebSocket   = errors.New("ws: handshake is not a websocket upgrade")
	ErrMissingKey     = errors.New("ws: missing sec-websocket-key")
	ErrUnsupportedVer = errors.New("ws: unsupported sec-websocket-version")
)

// AcceptToken 算 Sec-WebSocket-Accept（base64(sha1(key + GUID))）。
func AcceptToken(key string) string {
	sum := sha1.Sum([]byte(key + wsAcceptGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

// HandshakeKey 从升级请求里取 key，并做 `ws` 同款的形制校验
// （缺 Upgrade / 缺 key / 版本不是 13 三种情况都在握手期拒掉，不进入连接态）。
func HandshakeKey(req *http.Request) (string, error) {
	up := strings.ToLower(strings.TrimSpace(req.Header.Get("Upgrade")))
	if !hasToken(req.Header.Get("Connection"), "upgrade") || up != "websocket" {
		return "", ErrNotWebSocket
	}
	key := strings.TrimSpace(req.Header.Get("Sec-Websocket-Key"))
	if key == "" {
		return "", ErrMissingKey
	}
	if v := strings.TrimSpace(req.Header.Get("Sec-Websocket-Version")); v != "13" {
		return "", ErrUnsupportedVer
	}
	return key, nil
}

// hasToken 复刻 `ws` 对 Connection 头的逗号分词判定（大小写不敏感）。
func hasToken(header, token string) bool {
	for _, part := range strings.Split(header, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

// WriteHandshake 把 101 响应写进已劫持的连接（头序与 `ws` 一致：状态行、Upgrade、Connection、Accept）。
func WriteHandshake(w io.Writer, key string) error {
	if _, err := io.WriteString(w, "HTTP/1.1 101 Switching Protocols\r\n"+
		"Upgrade: websocket\r\n"+
		"Connection: Upgrade\r\n"+
		"Sec-WebSocket-Accept: "+AcceptToken(key)+"\r\n\r\n"); err != nil {
		return err
	}
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
	return nil
}

/* ---------------- 帧 ---------------- */

// Conn 是一条已升级的 WebSocket 连接（单读协程 + 写锁）。
type Conn struct {
	mu    sync.Mutex
	w     io.WriteCloser
	br    *bufio.Reader
	max   int
	done  bool
	close *CloseInfo
}

// CloseInfo 是对端发来的关闭帧内容（无关闭帧而直接断连时为 nil）。
type CloseInfo struct {
	Code   int
	Reason string
}

// NewConn 包住已劫持的连接。max <= 0 时取 DefaultMaxPayload。
func NewConn(w io.WriteCloser, br *bufio.Reader, max int) *Conn {
	if max <= 0 {
		max = DefaultMaxPayload
	}
	return &Conn{w: w, br: br, max: max}
}

// MaxPayload 是本连接生效的单帧上限。
func (c *Conn) MaxPayload() int { return c.max }

// RemoteClosed 报告对端是否发过关闭帧。
func (c *Conn) RemoteClosed() *CloseInfo {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.close
}

// Frame 是一次读到的完整消息（分片已重组）或控制帧。
type Frame struct {
	Opcode  int
	Payload []byte
}

// Text 是文本帧的字符串视图。
func (f Frame) Text() string { return string(f.Payload) }

// Read 阻塞读下一帧；控制帧直接返回，数据帧完成分片重组后返回。
// 重组后的**消息**同样受 max 约束（与 `ws` 的 maxPayload 一致：按整条消息计）。
func (c *Conn) Read() (Frame, error) {
	var (
		dataOp  = -1
		message []byte
	)
	for {
		fin, opcode, payload, err := c.readFrame()
		if err != nil {
			return Frame{}, err
		}
		if opcode == OpClose || opcode == OpPing || opcode == OpPong {
			if opcode == OpClose {
				info := parseClose(payload)
				c.mu.Lock()
				if c.close == nil {
					c.close = info
				}
				c.done = true
				c.mu.Unlock()
			}
			return Frame{Opcode: opcode, Payload: payload}, nil
		}
		if opcode == OpContinuation {
			if dataOp < 0 {
				return Frame{}, fmt.Errorf("%w: continuation without a data frame", ErrProtocol)
			}
		} else {
			if dataOp >= 0 {
				return Frame{}, fmt.Errorf("%w: data frame while fragmenting", ErrProtocol)
			}
			dataOp = opcode
		}
		if len(message)+len(payload) > c.max {
			return Frame{}, ErrMaxPayload
		}
		message = append(message, payload...)
		if fin {
			op := dataOp
			out := message
			dataOp, message = -1, nil
			return Frame{Opcode: op, Payload: out}, nil
		}
	}
}

func (c *Conn) readFrame() (bool, int, []byte, error) {
	var head [2]byte
	if _, err := io.ReadFull(c.br, head[:]); err != nil {
		return false, 0, nil, err
	}
	fin := head[0]&0x80 != 0
	if head[0]&0x70 != 0 {
		return false, 0, nil, fmt.Errorf("%w: reserved bits set", ErrProtocol)
	}
	opcode := int(head[0] & 0x0F)
	masked := head[1]&0x80 != 0
	length := int(head[1] & 0x7F)
	switch length {
	case 126:
		var b [2]byte
		if _, err := io.ReadFull(c.br, b[:]); err != nil {
			return false, 0, nil, err
		}
		length = int(binary.BigEndian.Uint16(b[:]))
	case 127:
		var b [8]byte
		if _, err := io.ReadFull(c.br, b[:]); err != nil {
			return false, 0, nil, err
		}
		v := binary.BigEndian.Uint64(b[:])
		if v > uint64(1)<<31 {
			return false, 0, nil, ErrMaxPayload
		}
		length = int(v)
	}
	if length > c.max {
		return false, 0, nil, ErrMaxPayload
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(c.br, mask[:]); err != nil {
			return false, 0, nil, err
		}
	} else {
		// 客户端→服务端帧必须掩码（RFC6455 §5.1），未掩码即协议错误。
		return false, 0, nil, fmt.Errorf("%w: unmasked client frame", ErrProtocol)
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return false, 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i&3]
		}
	}
	return fin, opcode, payload, nil
}

func parseClose(payload []byte) *CloseInfo {
	info := &CloseInfo{Code: CloseNormal}
	if len(payload) >= 2 {
		info.Code = int(binary.BigEndian.Uint16(payload[:2]))
		info.Reason = string(payload[2:])
	}
	return info
}

// WriteText 发一条文本帧（线上帧的键序由调用方在 payload 里定好，这里只负责成帧）。
func (c *Conn) WriteText(text string) error {
	return c.writeFrame(true, OpText, []byte(text))
}

// WritePing 发 ping。
func (c *Conn) WritePing(payload []byte) error { return c.writeFrame(true, OpPing, payload) }

// WritePong 发 pong（回应 ping，载荷原样带回）。
func (c *Conn) WritePong(payload []byte) error { return c.writeFrame(true, OpPong, payload) }

// WriteClose 发关闭帧；无原因时发空载荷（RFC6455 允许 0 字节的关闭帧）。
func (c *Conn) WriteClose(code int, reason string) error {
	if code == 0 {
		return c.writeFrame(true, OpClose, nil)
	}
	body := make([]byte, 2+len([]byte(reason)))
	binary.BigEndian.PutUint16(body[:2], uint16(code))
	copy(body[2:], []byte(reason))
	return c.writeFrame(true, OpClose, body)
}

func (c *Conn) writeFrame(_ bool, opcode int, payload []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.done && opcode != OpClose {
		return ErrClosed
	}
	head := make([]byte, 2, 2+8+len(payload))
	head[0] = 0x80 | byte(opcode)
	n := len(payload)
	switch {
	case n < 126:
		head[1] = byte(n)
	case n <= 0xFFFF:
		head[1] = 126
		head = append(head, byte(n>>8), byte(n))
	default:
		head[1] = 127
		for i := 7; i >= 0; i-- {
			head = append(head, byte(uint64(n)>>uint(8*i)))
		}
	}
	head = append(head, payload...)
	if _, err := c.w.Write(head); err != nil {
		c.done = true
		return err
	}
	return nil
}

// Close 关掉底层连接（不发关闭帧；先发 WriteClose）。
func (c *Conn) Close() error {
	c.mu.Lock()
	c.done = true
	c.mu.Unlock()
	return c.w.Close()
}

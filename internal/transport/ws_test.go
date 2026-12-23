// 握手与帧编解码的对齐用例（RFC6455 给定值 + 两端同形制的往返）
package transport

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"io"
	"net/http"
	"strings"
	"testing"
)

// TestAcceptTokenRFC 用 RFC6455 §1.3 的示例 nonce 验 accept 算法（给定值，不是自证）。
func TestAcceptTokenRFC(t *testing.T) {
	got := AcceptToken("dGhlIHNhbXBsZSBub25jZQ==")
	if want := "s3pPLMBiTxaQ9kYG" + "zzhZRbK+xOo="; got != want {
		t.Fatalf("AcceptToken = %s，应为 %s", got, want)
	}
}

func TestHandshakeKeyShape(t *testing.T) {
	mk := func(h map[string]string) *http.Request {
		req, _ := http.NewRequest("GET", "http://127.0.0.1:5310/ws", nil)
		for k, v := range h {
			req.Header.Set(k, v)
		}
		return req
	}
	if _, err := HandshakeKey(mk(map[string]string{"Connection": "keep-alive",
		"Upgrade": "websocket", "Sec-Websocket-Key": "k", "Sec-Websocket-Version": "13"})); err != ErrNotWebSocket {
		t.Errorf("Connection 不含 websocket 应拒，得到 %v", err)
	}
	key, err := HandshakeKey(mk(map[string]string{"Connection": "keepAlive, Upgrade",
		"Upgrade": "WebSocket", "Sec-Websocket-Key": "k", "Sec-Websocket-Version": "13"}))
	if err != nil || key != "k" {
		t.Errorf("逗号分词 + 大小写不敏感应放行，得到 key=%q err=%v", key, err)
	}
	if _, err := HandshakeKey(mk(map[string]string{"Connection": "Upgrade",
		"Upgrade": "websocket", "Sec-Websocket-Version": "13"})); err != ErrMissingKey {
		t.Errorf("缺 key 应报 missing，得到 %v", err)
	}
	// `ws` 只接受版本 13；写成 8 的历史客户端不得静默升级
	if _, err := HandshakeKey(mk(map[string]string{"Connection": "Upgrade",
		"Upgrade": "websocket", "Sec-Websocket-Key": "k", "Sec-Websocket-Version": "8"})); err != ErrUnsupportedVer {
		t.Errorf("版本 8 应拒，得到 %v", err)
	}
}

// TestHandshakeResponseFrame 验 101 响应的头序与 accept 值（浏览器只认这三行头）。
func TestHandshakeResponseFrame(t *testing.T) {
	var buf bytes.Buffer
	if err := WriteHandshake(&buf, "dGhlIHNhbXBsZSBub25jZQ=="); err != nil {
		t.Fatalf("WriteHandshake: %v", err)
	}
	want := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYG" + "zzhZRbK+xOo=\r\n\r\n"
	if buf.String() != want {
		t.Fatalf("101 响应不符\ngot  %q\nwant %q", buf.String(), want)
	}
}

// TestServerFramesAreUnmasked 验服务端出帧形制：FIN|opcode、长度段按 7/16/64 位分档、无掩码位。
func TestServerFramesAreUnmasked(t *testing.T) {
	var buf bytes.Buffer
	c := NewConn(nopCloser{&buf}, bufio.NewReader(&buf), DefaultMaxPayload)
	if err := c.WriteText(strings.Repeat("a", 130)); err != nil {
		t.Fatalf("WriteText: %v", err)
	}
	out := buf.Bytes()
	if out[0] != 0x81 {
		t.Errorf("首字节 = %08b，应为 0x81 即 1000_0001（FIN + text，且不得带掩码位）", out[0])
	}
	if out[1] != 126 {
		t.Errorf("第二字节 = %d，130 字节应走 16 位长度扩展（126）", out[1])
	}
	if got := binary.BigEndian.Uint16(out[2:4]); got != 130 {
		t.Errorf("扩展长度 = %d，应为 130", got)
	}
	buf.Reset()
	if err := c.WriteText("x"); err != nil {
		t.Fatalf("WriteText: %v", err)
	}
	if buf.Bytes()[1] != 1 {
		t.Errorf("短帧长度段 = %d，应为 1", buf.Bytes()[1])
	}
	buf.Reset()
	if err := c.WriteText(strings.Repeat("b", 70000)); err != nil {
		t.Fatalf("WriteText: %v", err)
	}
	if buf.Bytes()[1] != 127 {
		t.Errorf("跨 64 位长度档失败，第二字节 = %d", buf.Bytes()[1])
	}
	if got := binary.BigEndian.Uint64(buf.Bytes()[2:10]); got != 70000 {
		t.Errorf("64 位长度 = %d，应为 70000", got)
	}
}

type nopCloser struct{ io.Writer }

func (nopCloser) Close() error { return nil }

// TestReadMaskedClientFrame 走真实形制：客户端帧必须掩码，长度 126 扩展，文本载荷。
func TestReadMaskedClientFrame(t *testing.T) {
	payload := []byte(`{"v":1}`)
	var raw bytes.Buffer
	raw.Write([]byte{0x81, byte(0x80 | len(payload))})
	raw.Write([]byte{0x12, 0x34, 0x56, 0x78})
	for i, b := range payload {
		raw.WriteByte(b ^ []byte{0x12, 0x34, 0x56, 0x78}[i%4])
	}
	c := NewConn(nopCloser{&raw}, bufio.NewReader(&raw), DefaultMaxPayload)
	f, err := c.Read()
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if f.Opcode != OpText || f.Text() != string(payload) {
		t.Fatalf("解帧结果 = %d/%q，应为 %d/%q", f.Opcode, f.Text(), OpText, payload)
	}
}

// TestReadRejectsUnmaskedClientFrame 是 §5.1 的强制点：未掩码即协议错误
// （放行它等于让「看起来像浏览器」的非浏览器流量混进 hub）。
func TestReadRejectsUnmaskedClientFrame(t *testing.T) {
	raw := append([]byte{0x81, 0x01}, 'x')
	c := NewConn(nopCloser{io.Discard}, bufio.NewReader(bytes.NewReader(raw)), DefaultMaxPayload)
	if _, err := c.Read(); err == nil || !strings.Contains(err.Error(), "unmasked") {
		t.Fatalf("未掩码帧应报错，得到 %v", err)
	}
}

// TestReadMaxPayloadBothSides 验单帧上限在两个位置生效：
// 长度段直报超限，与分片累计超限（后者是「批量点赞拆成多片塞进来」的形状）。
func TestReadMaxPayloadBothSides(t *testing.T) {
	var once bytes.Buffer
	once.Write([]byte{0x81, 126, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00}) // 1024 字节，掩码 key 全 0
	c := NewConn(nopCloser{&once}, bufio.NewReader(&once), 900)
	if _, err := c.Read(); err != ErrMaxPayload {
		t.Fatalf("长度段超限应报 max payload，得到 %v", err)
	}

	var frag bytes.Buffer
	// 两片各 5 字节的文本消息，上限 8 ⇒ 第二片完成时累计超限
	body := bytes.Repeat([]byte{'a'}, 5)
	frag.Write(append([]byte{0x01, 0x85, 0, 0, 0, 0}, body...))
	frag.Write(append([]byte{0x80, 0x85, 0, 0, 0, 0}, body...))
	c2 := NewConn(nopCloser{&frag}, bufio.NewReader(&frag), 8)
	if _, err := c2.Read(); err != ErrMaxPayload {
		t.Fatalf("分片累计超限应报 max payload，得到 %v", err)
	}
}

// TestCloseFrameRoundTrip 验关闭码是大端 + 原因随码，以及「空载荷退成 1000」。
func TestCloseFrameRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	c := NewConn(nopCloser{&buf}, bufio.NewReader(&buf), DefaultMaxPayload)
	if err := c.WriteClose(ClosePolicy, "connection-budget"); err != nil {
		t.Fatalf("WriteClose: %v", err)
	}
	raw := buf.Bytes()
	if raw[0] != 0x88 {
		t.Errorf("首字节 = %02x，应为 88（FIN + close）", raw[0])
	}
	if got := binary.BigEndian.Uint16(raw[2:4]); got != ClosePolicy {
		t.Errorf("关闭码 = %d，应为 %d（大端）", got, ClosePolicy)
	}
	if string(raw[4:]) != "connection-budget" {
		t.Errorf("关闭原因 = %q", string(raw[4:]))
	}
	// 读回
	var again bytes.Buffer
	again.Write(maskedCopy(raw))
	c2 := NewConn(nopCloser{&again}, bufio.NewReader(&again), DefaultMaxPayload)
	f, err := c2.Read()
	if err != nil {
		t.Fatalf("Read close: %v", err)
	}
	if f.Opcode != OpClose {
		t.Fatalf("opcode = %d，应为 close", f.Opcode)
	}
	info := c2.RemoteClosed()
	if info == nil || info.Code != ClosePolicy || info.Reason != "connection-budget" {
		t.Fatalf("RemoteClosed = %+v", info)
	}
	// 空载荷
	var empty bytes.Buffer
	empty.Write([]byte{0x88, 0x80, 1, 2, 3, 4})
	c3 := NewConn(nopCloser{&empty}, bufio.NewReader(&empty), DefaultMaxPayload)
	if _, err := c3.Read(); err != nil {
		t.Fatalf("Read empty close: %v", err)
	}
	if info := c3.RemoteClosed(); info == nil || info.Code != CloseNormal {
		t.Fatalf("无码的关闭帧应退成 1000，得到 %+v", info)
	}
}

// maskedCopy 把服务端形制的帧改成客户端形制（补掩码位与 4 字节全零掩码 key，载荷不变）。
func maskedCopy(frame []byte) []byte {
	out := make([]byte, 0, len(frame)+4)
	out = append(out, frame[0], frame[1]|0x80)
	out = append(out, 0, 0, 0, 0)
	return append(out, frame[2:]...)
}

// TestPingPongOpcodes 验控制帧 opcode（心跳链路靠这两枚，写错就永远等不到 pong）。
func TestPingPongOpcodes(t *testing.T) {
	var buf bytes.Buffer
	c := NewConn(nopCloser{&buf}, bufio.NewReader(&buf), DefaultMaxPayload)
	if err := c.WritePing(nil); err != nil {
		t.Fatalf("WritePing: %v", err)
	}
	if buf.Bytes()[0] != 0x89 {
		t.Errorf("ping 首字节 = %02x，应为 89", buf.Bytes()[0])
	}
	buf.Reset()
	if err := c.WritePong([]byte{7}); err != nil {
		t.Fatalf("WritePong: %v", err)
	}
	if buf.Bytes()[0] != 0x8A || buf.Bytes()[1] != 1 {
		t.Errorf("pong 首两字节 = %02x/%02x，应为 8a/01", buf.Bytes()[0], buf.Bytes()[1])
	}
}

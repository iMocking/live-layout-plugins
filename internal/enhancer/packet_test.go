package enhancer

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"strings"
	"testing"

	"github.com/andybalholm/brotli"
)

// buildPacket 手工造一枚包（与 EncodePacket 的区别：这里能指定任意 ver / header_len，
// 用来断包头字段的**大端**读法与「header_len > 16」这类线上变体）。
func buildPacket(t *testing.T, headLen, ver, op, seq int, body []byte) []byte {
	t.Helper()
	if headLen < headerSize {
		t.Fatalf("夹具的 header_len 不能小于 %d", headerSize)
	}
	buf := make([]byte, headLen+len(body))
	binary.BigEndian.PutUint32(buf[0:4], uint32(len(buf)))
	binary.BigEndian.PutUint16(buf[4:6], uint16(headLen))
	binary.BigEndian.PutUint16(buf[6:8], uint16(ver))
	binary.BigEndian.PutUint32(buf[8:12], uint32(op))
	binary.BigEndian.PutUint32(buf[12:16], uint32(seq))
	copy(buf[headLen:], body)
	return buf
}

func brotliFixture(t *testing.T, in []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	w := brotli.NewWriter(&out)
	if _, err := w.Write(in); err != nil {
		t.Fatalf("brotli 夹具压缩失败：%v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("brotli 夹具收尾失败：%v", err)
	}
	return out.Bytes()
}

func gzipFixture(t *testing.T, in []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	w := gzip.NewWriter(&out)
	_, _ = w.Write(in)
	_ = w.Close()
	return out.Bytes()
}

func zlibFixture(t *testing.T, in []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	w := zlib.NewWriter(&out)
	_, _ = w.Write(in)
	_ = w.Close()
	return out.Bytes()
}

// joinFrame 把多枚包串成一帧（一帧多包是常态，§2.1）。
func joinFrame(parts ...[]byte) []byte {
	var out []byte
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

func TestEncodePacketUplinkShape(t *testing.T) {
	frame := EncodePacket(OpAuth, []byte("ab"))
	if got := binary.BigEndian.Uint32(frame[0:4]); int(got) != len(frame) {
		t.Fatalf("pack_len = %d, 期望 %d", got, len(frame))
	}
	if got := binary.BigEndian.Uint16(frame[4:6]); int(got) != headerSize {
		t.Fatalf("header_len = %d, 期望 %d", got, headerSize)
	}
	// §2.1：上行恒定 ver=1、seq=1（只有这一枚常量源，AUTH 与心跳不得各写一套包头）。
	if got := binary.BigEndian.Uint16(frame[6:8]); int(got) != VerUplink {
		t.Fatalf("上行 ver = %d, 期望 %d", got, VerUplink)
	}
	if got := binary.BigEndian.Uint32(frame[8:12]); int(got) != OpAuth {
		t.Fatalf("op = %d, 期望 %d", got, OpAuth)
	}
	if got := binary.BigEndian.Uint32(frame[12:16]); int(got) != 1 {
		t.Fatalf("seq = %d, 期望 1", got)
	}
	if body := string(frame[headerSize:]); body != "ab" {
		t.Fatalf("body = %q", body)
	}
}

// TestEncodePacketHeaderGoldenBytes 把上行包头的 16 个字节按**逐字节字面**钉死。
//
// 存在的理由：上面的逐字段断言都从同一组偏移读，偏移写窄了（op 当 uint16）它照样全绿，
// 而现网的表现是「AUTH 发出后 20 ms 断连、零帧」——只有逐字节向量能同时钉住偏移与宽度。
// 期望是手写的心算值：pack_len=18、header_len=16、ver=1、op=7、seq=1，正文 "ab"。
// 用字节切片而不是十六进制串：后者会写出 6～10 位的连续数字串，正好是 `room-id-literal` 的形制。
func TestEncodePacketHeaderGoldenBytes(t *testing.T) {
	want := []byte{0, 0, 0, 18, 0, 16, 0, 1, 0, 0, 0, 7, 0, 0, 0, 1}
	frame := EncodePacket(OpAuth, []byte("ab"))
	if !bytes.Equal(frame[:headerSize], want) {
		t.Fatalf("上行包头 16 字节 =\n got: %s\nwant: %s",
			hex.EncodeToString(frame[:headerSize]), hex.EncodeToString(want))
	}
}

// TestDecodePacketsOperationFieldIsFourBytes 是那条偏移歧义的**反向臂**：
// op 字段若被读窄（[8:10]），下面两枚夹具的读数会互换，本用例即红。
func TestDecodePacketsOperationFieldIsFourBytes(t *testing.T) {
	body := []byte(`{"cmd":"DANMU_MSG"}`)

	// 正形制：operation 宽字段低位是 OpMessage。
	wide := buildPacket(t, headerSize, VerPlain, OpMessage, 1, body)
	packets, err := DecodePackets(wide)
	if err != nil || len(packets) != 1 {
		t.Fatalf("宽字段夹具解码异常：%v / %d 包", err, len(packets))
	}
	if packets[0].Op != OpMessage || packets[0].Seq != 1 {
		t.Fatalf("宽字段读数 = op %d seq %d, 期望 op %d seq 1", packets[0].Op, packets[0].Seq, OpMessage)
	}

	// 窄读法会把它当成 op=5 的那一枚：把 5 放到高半字（等价于左移 16 位再并上 seq 的 1）。
	// 这不是线上形制，但它把「只读高两字节」的解法逼成一个远大于 5 的数，而 seq 会被吞成 0。
	narrow := make([]byte, len(wide))
	copy(narrow, wide)
	binary.BigEndian.PutUint32(narrow[8:12], uint32(OpMessage)<<16|1)
	packets, err = DecodePackets(narrow)
	if err != nil || len(packets) != 1 {
		t.Fatalf("位移夹具解码异常：%v / %d 包", err, len(packets))
	}
	if packets[0].Op == OpMessage {
		t.Fatalf("operation 被读窄了：%+v 不应解析成 op=%d", packets[0], OpMessage)
	}
	if packets[0].Seq != 1 {
		t.Fatalf("sequence = %d, 期望 1（读窄时 seq 会吞掉 operation 的低字节）", packets[0].Seq)
	}
}

func TestDecodePacketsBigEndianHeaderFields(t *testing.T) {
	body := []byte(`{"cmd":"DANMU_MSG"}`)
	// header_len 取 20（线上只保证 >=16），正文必须从 header_len 起算而不是 16。
	frame := buildPacket(t, 20, VerPlain, OpMessage, 7, body)
	packets, err := DecodePackets(frame)
	if err != nil {
		t.Fatalf("解码失败：%v", err)
	}
	if len(packets) != 1 {
		t.Fatalf("包数 = %d, 期望 1", len(packets))
	}
	got := packets[0]
	if got.HeaderLen != 20 || got.Ver != VerPlain || got.Op != OpMessage || got.Seq != 7 {
		t.Fatalf("包头字段 = %+v", got)
	}
	if !bytes.Equal(got.Body, body) {
		t.Fatalf("正文 = %q, 期望 %q", got.Body, body)
	}
}

func TestDecodePacketsMultiPacketFrame(t *testing.T) {
	a := buildPacket(t, headerSize, VerPlain, OpMessage, 1, []byte(`{"cmd":"A"}`))
	b := buildPacket(t, headerSize, VerPlain, OpHeartbeatReply, 2, []byte{0, 0, 0, 1})
	packets, err := DecodePackets(joinFrame(a, b, a))
	if err != nil {
		t.Fatalf("解码失败：%v", err)
	}
	if len(packets) != 3 {
		t.Fatalf("包数 = %d, 期望 3", len(packets))
	}
	if packets[1].Op != OpHeartbeatReply || packets[1].Seq != 2 {
		t.Fatalf("第二枚包字段 = %+v", packets[1])
	}
}

// §2.1 点名的那个坑：ver=3 解压出来的**还是带包头的包流**，必须再解一遍包头。
// 把 brotli 正文直接当包头会解出 ver=14882 这类垃圾值。
func TestDecodePacketsBrotliRecursesIntoInnerPackets(t *testing.T) {
	inner := joinFrame(
		buildPacket(t, headerSize, VerPlain, OpMessage, 1, []byte(`{"cmd":"INNER_A"}`)),
		buildPacket(t, headerSize, VerPlain, OpMessage, 2, []byte(`{"cmd":"INNER_B"}`)),
	)
	outer := buildPacket(t, headerSize, VerBrotli, OpMessage, 1, brotliFixture(t, inner))
	packets, err := DecodePackets(outer)
	if err != nil {
		t.Fatalf("解码失败：%v", err)
	}
	if len(packets) != 2 {
		t.Fatalf("包数 = %d, 期望 2（内层包流要展开）", len(packets))
	}
	for i, want := range []string{`{"cmd":"INNER_A"}`, `{"cmd":"INNER_B"}`} {
		if string(packets[i].Body) != want {
			t.Fatalf("第 %d 枚正文 = %s, 期望 %s", i, packets[i].Body, want)
		}
		if packets[i].Ver != VerPlain {
			t.Fatalf("第 %d 枚展开后 ver = %d, 期望 %d", i, packets[i].Ver, VerPlain)
		}
	}
}

// 部分节点在 op=5 里直发单条裸 JSON（§2.1 的两种形态都要吃）。
func TestDecodePacketsBrotliWrappingBareJSON(t *testing.T) {
	raw := []byte(`{"cmd":"DANMU_MSG","data":{"info":[[1],"hi",[2,"用户"]]}}`)
	outer := buildPacket(t, headerSize, VerBrotli, OpMessage, 1, brotliFixture(t, raw))
	packets, err := DecodePackets(outer)
	if err != nil {
		t.Fatalf("解码失败：%v", err)
	}
	if len(packets) != 1 {
		t.Fatalf("包数 = %d, 期望 1", len(packets))
	}
	if !bytes.Equal(packets[0].Body, raw) {
		t.Fatalf("正文 = %s, 期望原样裸 JSON", packets[0].Body)
	}
	if packets[0].Ver != VerPlain {
		t.Fatalf("展开后 ver = %d, 期望 0", packets[0].Ver)
	}
}

func TestDecodePacketsVerTwoSniffsGzipAndZlib(t *testing.T) {
	inner := buildPacket(t, headerSize, VerPlain, OpMessage, 1, []byte(`{"cmd":"GZ"}`))
	for _, tc := range []struct {
		name string
		body []byte
	}{
		{"gzip", gzipFixture(t, inner)},
		{"zlib", zlibFixture(t, inner)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			packets, err := DecodePackets(buildPacket(t, headerSize, VerCompressed, OpMessage, 1, tc.body))
			if err != nil {
				t.Fatalf("解码失败：%v", err)
			}
			if len(packets) != 1 || string(packets[0].Body) != `{"cmd":"GZ"}` {
				t.Fatalf("包 = %+v", packets)
			}
		})
	}
}

// 内层「包流」里出现 ver=4 时不得递归进去（§2.1：ver 全集只有 0～3，没有 4）。
func TestDecodePacketsRejectsVerFourAsStream(t *testing.T) {
	fake := buildPacket(t, headerSize, VerBrotli+1, OpMessage, 1, []byte(`{"cmd":"NOPE"}`))
	outer := buildPacket(t, headerSize, VerBrotli, OpMessage, 1, brotliFixture(t, fake))
	packets, err := DecodePackets(outer)
	if err != nil {
		t.Fatalf("解码失败：%v", err)
	}
	if len(packets) != 1 {
		t.Fatalf("包数 = %d, 期望 1（ver=4 的假包流按裸 JSON 收下，不展开）", len(packets))
	}
	if !bytes.Equal(packets[0].Body, fake) {
		t.Fatalf("正文被错误展开：%s", packets[0].Body)
	}
}

func TestDecodePacketsDefenseGates(t *testing.T) {
	three := joinFrame(
		buildPacket(t, headerSize, VerPlain, OpMessage, 1, []byte(`{}`)),
		buildPacket(t, headerSize, VerPlain, OpMessage, 2, []byte(`{}`)),
		buildPacket(t, headerSize, VerPlain, OpMessage, 3, []byte(`{}`)),
	)
	t.Run("包数闸", func(t *testing.T) {
		if _, err := DecodePacketsWith(three, Limits{MaxPackets: 2}); !errors.Is(err, ErrTooManyPackets) {
			t.Fatalf("err = %v, 期望 ErrTooManyPackets", err)
		}
	})
	t.Run("嵌套深度闸", func(t *testing.T) {
		oneLevel := brotliFixture(t, buildPacket(t, headerSize, VerBrotli, OpMessage, 1,
			brotliFixture(t, buildPacket(t, headerSize, VerPlain, OpMessage, 1, []byte(`{}`)))))
		if _, err := DecodePacketsWith(buildPacket(t, headerSize, VerBrotli, OpMessage, 1, oneLevel),
			Limits{MaxDepth: 1}); !errors.Is(err, ErrTooDeep) {
			t.Fatalf("err = %v, 期望 ErrTooDeep", err)
		}
	})
	t.Run("解压长度闸", func(t *testing.T) {
		// §2.1 的 16 MiB 闸：造不出那么大，就把上限调小来验证闸门本身。
		payload := []byte(strings.Repeat("A", 4096))
		packed := brotliFixture(t, payload)
		_, err := DecodePacketsWith(buildPacket(t, headerSize, VerBrotli, OpMessage, 1, packed),
			Limits{MaxDecompressed: 64})
		if !errors.Is(err, ErrDecompressLimit) {
			t.Fatalf("err = %v, 期望 ErrDecompressLimit", err)
		}
	})
}

func TestDecodePacketsBadHeaders(t *testing.T) {
	t.Run("不足包头", func(t *testing.T) {
		if _, err := DecodePackets([]byte{0, 0, 1}); !errors.Is(err, ErrShortHeader) {
			t.Fatalf("err = %v, 期望 ErrShortHeader", err)
		}
	})
	t.Run("pack_len 为零会死循环", func(t *testing.T) {
		buf := make([]byte, 16)
		binary.BigEndian.PutUint32(buf[0:4], 0) // 远端可控：不拦就是无限循环
		binary.BigEndian.PutUint16(buf[4:6], headerSize)
		if _, err := DecodePackets(buf); !errors.Is(err, ErrBadHeader) {
			t.Fatalf("err = %v, 期望 ErrBadHeader", err)
		}
	})
	t.Run("pack_len 越过剩余流", func(t *testing.T) {
		buf := make([]byte, 16)
		binary.BigEndian.PutUint32(buf[0:4], 9999)
		binary.BigEndian.PutUint16(buf[4:6], headerSize)
		if _, err := DecodePackets(buf); !errors.Is(err, ErrBadHeader) {
			t.Fatalf("err = %v, 期望 ErrBadHeader", err)
		}
	})
}

func TestHeartbeatOnlineNeverUsedAsMetric(t *testing.T) {
	// §2.3：正文只保证前 4 字节是 uint32（文档说后面还回显心跳体，实测恰好 4 字节）。
	if n, ok := HeartbeatOnline([]byte{0, 0, 0, 1}); !ok || n != 1 {
		t.Fatalf("HEARTBEAT_REPLY = %d/%v, 期望 1/true（匿名连接恒 1，**不是**在线人数）", n, ok)
	}
	if _, ok := HeartbeatOnline([]byte{0, 0}); ok {
		t.Fatal("不足 4 字节必须报 false")
	}
	if n, ok := HeartbeatOnline([]byte{0, 0, 1, 2, 3, 4}); !ok || n != 258 {
		t.Fatalf("带尾部回显时 = %d/%v, 期望 258/true", n, ok)
	}
}

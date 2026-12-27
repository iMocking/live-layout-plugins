// 官方通道帧形制的机检（T-3.3 验收方法：一帧多包 / 三种压缩档 / 三道防御闸）。
//
// 夹具全部由**本文件自己的构造器**产出，不用线上抓包：抓包里那些 6～10 位数字会撞
// `lint:repo` 的房间号形制规则（同 client_test.go:26 那条先例），而这里要证的是本包的
// 自洽性与上限行为，不是上游真的发过什么。
//
// 三道闸（解压上限 / 嵌套深度 / 单帧包数）都按**注入小上限**测，不造 16 MiB 夹具：
// 前者让默认值与判定逻辑一起被证（`TestDefaultLimitsAreTheSafetyValues`），
// 后者让断言能在毫秒级跑完。上限的**数值**另有锁，改小它必须同时改那条断言。
package openlive

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/binary"
	"errors"
	"testing"

	"github.com/andybalholm/brotli"
)

// buildPacket 造一枚线上包：包头 16 字节大端 `>I2H2I`（pack_len / header_len / ver / op / seq）。
// 与 EncodeFrame 分开的理由：上行恒定 ver=1，而这里要造 ver=2/3 的**下行**压缩包。
func buildPacket(ver, op int, body []byte) []byte {
	return buildPacketHead(headerSize, ver, op, 1, body)
}

func buildPacketHead(headLen, ver, op, seq int, body []byte) []byte {
	buf := make([]byte, headLen+len(body))
	binary.BigEndian.PutUint32(buf[0:4], uint32(len(buf)))
	binary.BigEndian.PutUint16(buf[4:6], uint16(headLen))
	binary.BigEndian.PutUint16(buf[6:8], uint16(ver))
	binary.BigEndian.PutUint32(buf[8:12], uint32(op))
	binary.BigEndian.PutUint32(buf[12:16], uint32(seq))
	copy(buf[headLen:], body)
	return buf
}

func joinPackets(packs ...[]byte) []byte {
	var out []byte
	for _, p := range packs {
		out = append(out, p...)
	}
	return out
}

func zlibBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zlib.NewWriter(&buf)
	if _, err := w.Write(raw); err != nil {
		t.Fatalf("zlib 夹具写入失败: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("zlib 夹具收尾失败: %v", err)
	}
	return buf.Bytes()
}

func gzipBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	if _, err := w.Write(raw); err != nil {
		t.Fatalf("gzip 夹具写入失败: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("gzip 夹具收尾失败: %v", err)
	}
	return buf.Bytes()
}

func brotliBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := brotli.NewWriter(&buf)
	if _, err := w.Write(raw); err != nil {
		t.Fatalf("brotli 夹具写入失败: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("brotli 夹具收尾失败: %v", err)
	}
	return buf.Bytes()
}

// decodeErr 跑一次解码并只回错误（多数断言只关心失败面，包数另有正例断言）。
func decodeErr(t *testing.T, data []byte, lim Limits) error {
	t.Helper()
	_, err := DecodeFramesWith(data, lim)
	return err
}

/* ------------------------------------------------------------------ *
 * 1. 形制自洽：构造 ↔ 解析
 * ------------------------------------------------------------------ */

func TestEncodeDecodeRoundTrip(t *testing.T) {
	body := []byte(`{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-1","text":"你好"}}`)
	frame := EncodeFrame(OpMessage, body)

	if got := binary.BigEndian.Uint32(frame[0:4]); int(got) != len(frame) {
		t.Errorf("pack_len = %d, want 帧总长 %d", got, len(frame))
	}
	if got := binary.BigEndian.Uint16(frame[4:6]); int(got) != headerSize {
		t.Errorf("header_len = %d, want %d", got, headerSize)
	}
	// 上行 ver 恒 1（协议明文：官方通道的不压缩档是 ver=1，不是弹幕那路的 ver=0）
	if got := binary.BigEndian.Uint16(frame[6:8]); int(got) != VerPlain {
		t.Errorf("上行 ver = %d, want %d（写 0 会被服务端按未知版本处理）", got, VerPlain)
	}
	if got := binary.BigEndian.Uint32(frame[12:16]); int(got) != 1 {
		t.Errorf("上行 seq_id = %d, want 1（协议：一连接一次 AUTH，序号不参与匹配）", got)
	}

	packs, err := DecodeFrames(frame)
	if err != nil {
		t.Fatalf("自家编码的帧解不开: %v", err)
	}
	if len(packs) != 1 {
		t.Fatalf("包数 = %d, want 1", len(packs))
	}
	if packs[0].Op != OpMessage || !bytes.Equal(packs[0].Body, body) {
		t.Errorf("回解不等: op=%d body=%q", packs[0].Op, packs[0].Body)
	}
}

func TestHeartbeatAndAuthFrameBodies(t *testing.T) {
	hb := heartbeatFrame()
	packs, err := DecodeFrames(hb)
	if err != nil || len(packs) != 1 {
		t.Fatalf("心跳帧不可解: err=%v packs=%d", err, len(packs))
	}
	// 心跳正文是字面量 `{}`（enhancer 那路是 `[object Object]`，两通道不同形制）
	if string(packs[0].Body) != heartbeatBodyText || packs[0].Op != OpHeartbeat {
		t.Errorf("心跳帧 = op %d body %q, want op %d body %q",
			packs[0].Op, packs[0].Body, OpHeartbeat, heartbeatBodyText)
	}

	// auth_body 原样上送：不解析、不改写、不补尾
	auth := `{"token":"t-1","host":"wss://a.example"}`
	packs, err = DecodeFrames(authBody(auth))
	if err != nil || len(packs) != 1 {
		t.Fatalf("AUTH 帧不可解: err=%v", err)
	}
	if packs[0].Op != OpAuth || string(packs[0].Body) != auth {
		t.Errorf("AUTH 帧被改写: op=%d body=%q", packs[0].Op, packs[0].Body)
	}
}

// TestDecodeMultiPacketFrame 锁「一帧多包按 pack_len 累加偏移循环」这条协议事实：
// 只解第一枚的实现会把后面的业务包静默丢掉，表现为「连上了但少一半弹幕」。
func TestDecodeMultiPacketFrame(t *testing.T) {
	frame := joinPackets(
		buildPacket(VerPlain, OpHeartbeatReply, []byte(`{"online":1}`)),
		buildPacket(VerPlain, OpMessage, []byte(`{"cmd":"LIVE_OPEN_PLATFORM_DM"}`)),
		buildPacket(VerPlain, OpMessage, []byte(`{"cmd":"LIVE_OPEN_PLATFORM_LIKE"}`)),
	)
	packs, err := DecodeFrames(frame)
	if err != nil {
		t.Fatalf("多包帧解码失败: %v", err)
	}
	if len(packs) != 3 {
		t.Fatalf("包数 = %d, want 3", len(packs))
	}
	wantOps := []int{OpHeartbeatReply, OpMessage, OpMessage}
	for i, want := range wantOps {
		if packs[i].Op != want {
			t.Errorf("packs[%d].Op = %d, want %d", i, packs[i].Op, want)
		}
	}
}

// TestDecodeLargerHeaderLen 锁「正文从 header_len 起算」而不是从常量 16 起算。
func TestDecodeLargerHeaderLen(t *testing.T) {
	body := []byte(`{"cmd":"x"}`)
	frame := buildPacketHead(headerSize+8, VerPlain, OpMessage, 7, body)
	packs, err := DecodeFrames(frame)
	if err != nil || len(packs) != 1 {
		t.Fatalf("宽包头帧不可解: err=%v packs=%d", err, len(packs))
	}
	if packs[0].HeaderLen != headerSize+8 || string(packs[0].Body) != string(body) {
		t.Errorf("宽包头读数错: headLen=%d body=%q", packs[0].HeaderLen, packs[0].Body)
	}
	if packs[0].Seq != 7 {
		t.Errorf("seq = %d, want 7", packs[0].Seq)
	}
}

func TestDecodeEmptyIsNoPackets(t *testing.T) {
	packs, err := DecodeFrames(nil)
	if err != nil || len(packs) != 0 {
		t.Errorf("空输入应得 0 包无错误, got packs=%d err=%v", len(packs), err)
	}
}

/* ------------------------------------------------------------------ *
 * 2. 自洽性拒绝（远端可控输入）
 * ------------------------------------------------------------------ */

func TestDecodeRejectsSelfInconsistentHeaders(t *testing.T) {
	cases := []struct {
		name string
		data []byte
		want error
	}{
		{"包头不足", []byte{0, 0, 0, 8, 0, 16, 0, 1}, ErrShortHeader},
		{"pack_len 小于 header_len", rawHead(8, headerSize, VerPlain, OpMessage, 1), ErrBadHeader},
		// 尾部多出 3 字节：第一枚正常，剩下的凑不满包头 ⇒ 断的是「不静默吞掉残段」
		{"pack_len 与实长不符", append(buildPacket(VerPlain, OpMessage, []byte(`{}`)), 1, 2, 3), ErrShortHeader},
		{"header_len 小于 16", rawHead(24, 8, VerPlain, OpMessage, 1), ErrBadHeader},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := DecodeFrames(tc.data)
			if err == nil {
				t.Fatalf("自洽性失败的包头被吃了")
			}
			if tc.want != nil && !errors.Is(err, tc.want) {
				t.Errorf("err = %v, want %v", err, tc.want)
			}
		})
	}
}

// rawHead 造一枚只带头包的帧（pack_len 与实长故意不一致时用）。
func rawHead(packLen, headLen, ver, op, seq int) []byte {
	buf := make([]byte, headerSize)
	binary.BigEndian.PutUint32(buf[0:4], uint32(packLen))
	binary.BigEndian.PutUint16(buf[4:6], uint16(headLen))
	binary.BigEndian.PutUint16(buf[6:8], uint16(ver))
	binary.BigEndian.PutUint32(buf[8:12], uint32(op))
	binary.BigEndian.PutUint32(buf[12:16], uint32(seq))
	return buf
}

// TestDecodePackLenZeroTerminates pack_len=0 会让偏移永远不前进：
// 上限在这里的作用是**终止**，不是性能。死循环在测试里表现为超时，所以另断错误值。
func TestDecodePackLenZeroTerminates(t *testing.T) {
	_, err := DecodeFrames(rawHead(0, headerSize, VerPlain, OpMessage, 1))
	if !errors.Is(err, ErrBadHeader) {
		t.Errorf("pack_len=0 应判包不自洽, got %v", err)
	}
}

// TestDecodeRejectsUnknownVersion：ver>3 一律拒（继续解会把后面的字节当包头读成垃圾）。
func TestDecodeRejectsUnknownVersion(t *testing.T) {
	for _, ver := range []int{VerBrotli + 1, 7, 99} {
		if err := decodeErr(t, buildPacket(ver, OpMessage, []byte(`{}`)), Limits{}); !errors.Is(err, ErrUnknownVersion) {
			t.Errorf("ver=%d 未被拒绝, got %v", ver, err)
		}
	}
	// ver=0 与 ver=1 都算「不压缩」：上行写 1、个别回执写 0，两档都吃（见本文件常量段注释）
	for _, ver := range []int{VerPlainJSON, VerPlain} {
		if err := decodeErr(t, buildPacket(ver, OpMessage, []byte(`{}`)), Limits{}); err != nil {
			t.Errorf("ver=%d 不该被拒: %v", ver, err)
		}
	}
}

/* ------------------------------------------------------------------ *
 * 3. 压缩三档（ver=2 zlib / ver=2 gzip / ver=3 brotli）
 * ------------------------------------------------------------------ */

// compressedInner 造「压缩包里再装一枚包流」的常态形制。
func compressedInner(t *testing.T, ver int, body []byte) []byte {
	t.Helper()
	inner := buildPacket(VerPlain, OpMessage, body)
	switch ver {
	case VerDeflate:
		return buildPacket(VerDeflate, OpMessage, zlibBytes(t, inner))
	case VerBrotli:
		return buildPacket(VerBrotli, OpMessage, brotliBytes(t, inner))
	default:
		t.Fatalf("夹具只造压缩包, got ver=%d", ver)
		return nil
	}
}

func TestCompressedLayersUnwrapToLeafPackets(t *testing.T) {
	body := []byte(`{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT"}`)
	for _, ver := range []int{VerDeflate, VerBrotli} {
		packs, err := DecodeFrames(compressedInner(t, ver, body))
		if err != nil {
			t.Fatalf("ver=%d 解压失败: %v", ver, err)
		}
		if len(packs) != 1 || packs[0].Ver != VerPlain || string(packs[0].Body) != string(body) {
			t.Errorf("ver=%d 展开结果错: %+v", ver, packs)
		}
	}
}

// TestVerDeflateAcceptsBothGzipAndZlib：ver=2 的实形制未做真机联调 ⇒ 按魔数嗅探两档都吃。
// 只支持其中一种的实现在联调首轮就会把整帧判成垃圾。
func TestVerDeflateAcceptsBothGzipAndZlib(t *testing.T) {
	inner := buildPacket(VerPlain, OpMessage, []byte(`{"cmd":"x"}`))
	for name, blob := range map[string][]byte{"zlib": zlibBytes(t, inner), "gzip": gzipBytes(t, inner)} {
		packs, err := DecodeFrames(buildPacket(VerDeflate, OpMessage, blob))
		if err != nil || len(packs) != 1 {
			t.Errorf("%s 档解不开: err=%v packs=%d", name, err, len(packs))
		}
	}
}

// TestCompressedBodyMayBeBareJSON：解压产物不是包流时按单条正文处理（ver 归一到 VerPlain）。
// 判据只用自洽性，所以裸 JSON 不会被误认成包头——这条锁的就是那个判据。
func TestCompressedBodyMayBeBareJSON(t *testing.T) {
	raw := []byte(`{"code":0,"message":"ok"}`)
	packs, err := DecodeFrames(buildPacket(VerDeflate, OpAuthReply, zlibBytes(t, raw)))
	if err != nil || len(packs) != 1 {
		t.Fatalf("裸 JSON 正文解不开: err=%v packs=%d", err, len(packs))
	}
	if !bytes.Equal(packs[0].Body, raw) || packs[0].Ver != VerPlain || packs[0].Op != OpAuthReply {
		t.Errorf("裸 JSON 正文被当成包流处理了: %+v", packs[0])
	}
}

func TestCorruptCompressedBodyFails(t *testing.T) {
	if err := decodeErr(t, buildPacket(VerDeflate, OpMessage, []byte("not a zlib stream at all")), Limits{}); !errors.Is(err, ErrDecompress) {
		t.Errorf("坏压缩包应判解压失败, got %v", err)
	}
}

/* ------------------------------------------------------------------ *
 * 4. 三道防御闸（解压炸弹）
 * ------------------------------------------------------------------ */

// TestDecompressLimitIsEnforced 是「解压上限」那条护栏的**注入红证靶**：
// 把 io.LimitReader 的上限档位删掉或写成 -1，本测试立刻红（错误从 ErrDecompressLimit 变成 nil）。
func TestDecompressLimitIsEnforced(t *testing.T) {
	// 高度可压：1 MiB 的重复字节压缩后只有几百字节 ⇒ 放大倍数足以在真机上打爆内存
	boom := bytes.Repeat([]byte("a"), 1<<20)
	frame := buildPacket(VerDeflate, OpMessage, zlibBytes(t, boom))

	const cap = 4096
	if err := decodeErr(t, frame, Limits{MaxDecompressed: cap}); !errors.Is(err, ErrDecompressLimit) {
		t.Fatalf("解压上限未被执行（这是安全项，不是性能项）: err=%v", err)
	}
	// 同一份输入放过上限就该正常展开为裸 JSON 正文
	packs, err := DecodeFramesWith(frame, Limits{MaxDecompressed: len(boom) + 16})
	if err != nil {
		t.Fatalf("未超限时不该失败: %v", err)
	}
	if len(packs) != 1 || len(packs[0].Body) != len(boom) {
		t.Fatalf("未超限时正文长度错: packs=%d len=%d", len(packs), len(packs[0].Body))
	}
}

// TestDecompressLimitAppliesToBrotliToo：上限在 decompressBody 的公共出口，
// 只对 zlib 生效的实现会在 brotli 档漏闸。
func TestDecompressLimitAppliesToBrotliToo(t *testing.T) {
	boom := bytes.Repeat([]byte("live-layout-plugins"), 4000)
	frame := buildPacket(VerBrotli, OpMessage, brotliBytes(t, boom))
	if err := decodeErr(t, frame, Limits{MaxDecompressed: 1024}); !errors.Is(err, ErrDecompressLimit) {
		t.Errorf("brotli 档未受解压上限约束: err=%v", err)
	}
}

func TestNestDepthLimit(t *testing.T) {
	leaf := buildPacket(VerPlain, OpMessage, []byte(`{"cmd":"x"}`))
	one := buildPacket(VerDeflate, OpMessage, zlibBytes(t, leaf))
	two := buildPacket(VerDeflate, OpMessage, zlibBytes(t, one))

	// 默认档（4 层）吃得下两层嵌套
	if _, err := DecodeFrames(two); err != nil {
		t.Fatalf("默认深度下两层嵌套应可解: %v", err)
	}
	// MaxDepth=1 ⇒ 允许解一层，第二层就判超深
	if err := decodeErr(t, two, Limits{MaxDepth: 1}); !errors.Is(err, ErrTooDeep) {
		t.Errorf("嵌套深度上限未被执行: err=%v", err)
	}
}

func TestPacketsPerFrameLimit(t *testing.T) {
	var packs [][]byte
	for i := 0; i < 6; i++ {
		packs = append(packs, buildPacket(VerPlain, OpMessage, []byte(`{}`)))
	}
	frame := joinPackets(packs...)
	if _, err := DecodeFrames(frame); err != nil {
		t.Fatalf("默认上限下 6 包应可解: %v", err)
	}
	if err := decodeErr(t, frame, Limits{MaxPackets: 2}); !errors.Is(err, ErrTooManyPackets) {
		t.Errorf("单帧包数上限未被执行: err=%v", err)
	}
}

// TestDefaultLimitsAreTheSafetyValues 锁三道闸的**默认数值**：
// 上限调大就等于把护栏关掉，而前四条测试在调大后照样绿（它们注入的是自己的小上限）。
func TestDefaultLimitsAreTheSafetyValues(t *testing.T) {
	d := defaultLimits()
	// 与 internal/enhancer 的 16 MiB 同值是刻意的（两通道互不依赖，见 frame.go 文件头）
	if maxDecompressed != 16<<20 {
		t.Errorf("解压上限常量 = %d, want 16 MiB", maxDecompressed)
	}
	if d.MaxDecompressed != maxDecompressed {
		t.Errorf("解压上限默认值 = %d, want %d", d.MaxDecompressed, maxDecompressed)
	}
	if d.MaxDepth != maxNestDepth {
		t.Errorf("嵌套深度默认值 = %d, want %d", d.MaxDepth, maxNestDepth)
	}
	if d.MaxPackets != maxPacketsPerFrame {
		t.Errorf("单帧包数默认值 = %d, want %d", d.MaxPackets, maxPacketsPerFrame)
	}
	// 零值档回落（0 在上限语义里不是合法取值）
	if got := (Limits{}).normalize(); got != d {
		t.Errorf("零值 Limits 未回落到默认: %+v", got)
	}
	// 负数同样回落：负上限会让 io.LimitReader 读到 0 字节，表现为「所有压缩包都解压失败」
	if got := (Limits{MaxDecompressed: -1, MaxDepth: -2, MaxPackets: -3}).normalize(); got != d {
		t.Errorf("负值 Limits 未回落到默认: %+v", got)
	}
}

// TestIsPacketStreamIsNonRecursive 锁判据本身：它只看自洽性，不递归、不解压。
func TestIsPacketStreamIsNonRecursive(t *testing.T) {
	lim := defaultLimits()
	if isPacketStream([]byte(`{"cmd":"LIVE_OPEN_PLATFORM_DM"}`), lim) {
		t.Errorf("裸 JSON 被判成包流（会以包头解释正文）")
	}
	if !isPacketStream(buildPacket(VerPlain, OpMessage, []byte(`{}`)), lim) {
		t.Errorf("自洽包流被判成非包流")
	}
	// 尾部多出 3 字节 ⇒ pack_len 越过剩余流，不是包流
	bad := append(buildPacket(VerPlain, OpMessage, []byte(`{}`)), 1, 2, 3)
	if isPacketStream(bad, lim) {
		t.Errorf("越界包流被判成合法")
	}
	// 包数超上限时 false，让调用方走单条正文而不是递归炸开
	many := joinPackets(
		buildPacket(VerPlain, OpMessage, []byte(`{}`)),
		buildPacket(VerPlain, OpMessage, []byte(`{}`)),
	)
	if isPacketStream(many, Limits{MaxPackets: 1}) {
		t.Errorf("超过包数上限仍被判成包流")
	}
}

// TestDecodeKeepsPacketsBeforeError：错误时已解出的包仍在返回值里（会话层据此可计「解开了几枚」）。
func TestDecodeKeepsPacketsBeforeError(t *testing.T) {
	frame := joinPackets(
		buildPacket(VerPlain, OpMessage, []byte(`{"cmd":"a"}`)),
		rawHead(0, headerSize, VerPlain, OpMessage, 1),
	)
	packs, err := DecodeFramesWith(frame, Limits{MaxPackets: 8})
	if !errors.Is(err, ErrBadHeader) {
		t.Fatalf("want ErrBadHeader, got %v", err)
	}
	if len(packs) != 1 {
		t.Errorf("错误前的包应保留: got %d", len(packs))
	}
}

// TestDecompressBodyUnknownVer 锁 default 分支（ver=0/1 不该进这里，进来了必须报错而不是原样返回）。
func TestDecompressBodyUnknownVer(t *testing.T) {
	if _, err := decompressBody(VerPlain, []byte("x"), 1024); !errors.Is(err, ErrDecompress) {
		t.Errorf("未压缩档进 decompressBody 应报错, got %v", err)
	}
}

// TestDecodeLimitsZeroReaderGuard：io.LimitReader 的 maxLen+1 读法在恰好等于上限时必须放行
// （差一错误会把「正好 16 MiB」的正常大包判成炸弹）。
func TestDecodeExactLimitPasses(t *testing.T) {
	raw := []byte("abcdefghij")
	frame := buildPacket(VerDeflate, OpMessage, zlibBytes(t, raw))
	if err := decodeErr(t, frame, Limits{MaxDecompressed: len(raw)}); err != nil {
		t.Errorf("解压产物长度恰等于上限时应放行: %v", err)
	}
	if err := decodeErr(t, frame, Limits{MaxDecompressed: len(raw) - 1}); !errors.Is(err, ErrDecompressLimit) {
		t.Errorf("超上限 1 字节时应判超限: %v", err)
	}
}

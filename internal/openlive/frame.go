// 官方通道长连的帧形制（T-3.3 / REQ-26）。
//
// 包头 16 字节大端，Python 形制 `>I2H2I`（对齐上游可运行实现 blivedm `clients/open_live.py`）：
//
//	[0:4]  pack_len   [4:6]  header_len(=16)  [6:8]  ver
//	[8:12] op (uint32)        [12:16] seq_id (uint32)
//
// 与非官方通道 `internal/enhancer/packet.go` 是**同一形制、两份实现**，不是复制粘贴的巧合：
// 本包是 v1 的合规主路，enhancer 要能被 `-tags lh_no_enhancer` 整体摘除（DEC-96 Q1 = A 档），
// 因此两者刻意互不依赖。改这里的偏移必须同时改那边，否则摘除构建里两条链路会解出不同东西。
//
// 与本包 HTTP 面（client.go）的分工：那边只产 `auth_body` / `wss_link` / `game_id`，
// 一帧字节都不碰；所有线上字节进出都收口在本文件。
package openlive

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/binary"
	"errors"
	"io"

	"github.com/andybalholm/brotli"
)

// 包版本。与弹幕流那一档的差别只有一处：**官方通道的不压缩下行是 ver=1**，
// 而 `internal/enhancer` 的裸 JSON 是 ver=0。这里两档都认（0 与 1 都不解压），
// 因为上行按协议必须写 1，而个别节点回执里 ver 位并不稳定；写死一种会在联调首轮就判成垃圾帧。
const (
	VerPlainJSON = 0 // 裸 JSON（本通道不预期，宽松吃入）
	VerPlain     = 1 // 不压缩（上行恒定，下行常见）
	VerDeflate   = 2 // zlib / gzip（按魔数嗅探，见 decompressBody）
	VerBrotli    = 3 // brotli
)

// 操作码全集按上游 `OpenLiveWsOp` 取值（不是本包自选）：
// 下行只吃 5 与 8，其余各有明确处置；6 与 10 是**服务端主动收场**的两枚，
// 不接就会把「服务端已停推」显示成「链路还在」。
const (
	OpHeartbeat      = 2  // 上行心跳，body 为 `{}`
	OpHeartbeatReply = 3  // 心跳回执（本通道不带在线人数语义，只作活性证据）
	OpMessage        = 5  // 下行业务消息，一帧可含多包
	OpUserDisconnect = 6  // 服务端要求断开（上游只记日志，本包据此结束本轮）
	OpAuth           = 7  // 上行认证，body 为 start 回执的 auth_body 原文
	OpAuthReply      = 8  // 下行认证回执
	OpAuthFailed     = 10 // 认证服务异常（上游 AUTH_SERVICE_FAILED）
)

const (
	// headerSize 是固定包头长度；线上 header_len 更大时正文从 header_len 起算。
	headerSize = 16

	// maxDecompressed 是解压炸弹闸。上限与 `internal/enhancer` 取同值（16 MiB）：
	// 这是**安全项**而不是性能项——无上限等于让一条远端包打爆本机内存。
	maxDecompressed = 16 << 20

	// maxNestDepth 闸掉「压缩包套压缩包」的递归放大。
	maxNestDepth = 4

	// maxPacketsPerFrame 闸掉 pack_len == header_len 的空包刷满一帧这类退化流。
	maxPacketsPerFrame = 1024
)

// 帧解码的失败面（调用方按哨兵分支，不按错误文本分支）。
var (
	ErrShortHeader     = errors.New("openlive: 包头不足 16 字节")
	ErrBadHeader       = errors.New("openlive: 包头自洽性失败")
	ErrTooManyPackets  = errors.New("openlive: 单帧包数超上限")
	ErrTooDeep         = errors.New("openlive: 压缩包嵌套深度超上限")
	ErrDecompressLimit = errors.New("openlive: 解压后长度超上限")
	ErrDecompress      = errors.New("openlive: 解压失败")
	ErrUnknownVersion  = errors.New("openlive: 包版本不在 0～3 内")
)

// Packet 是一枚叶子包：ver=2/3 的压缩包在 DecodeFrames 里就地展开，不保留外层壳。
type Packet struct {
	HeaderLen int
	Ver       int
	Op        int
	Seq       int
	Body      []byte
}

// Limits 是三道防御闸（测试用它把上限调小，避免造 16 MiB 夹具）。
type Limits struct {
	MaxDecompressed int
	MaxDepth        int
	MaxPackets      int
}

func defaultLimits() Limits {
	return Limits{
		MaxDecompressed: maxDecompressed,
		MaxDepth:        maxNestDepth,
		MaxPackets:      maxPacketsPerFrame,
	}
}

// normalize 把零值档回落到默认（0 = 未给）。
func (l Limits) normalize() Limits {
	d := defaultLimits()
	if l.MaxDecompressed <= 0 {
		l.MaxDecompressed = d.MaxDecompressed
	}
	if l.MaxDepth <= 0 {
		l.MaxDepth = d.MaxDepth
	}
	if l.MaxPackets <= 0 {
		l.MaxPackets = d.MaxPackets
	}
	return l
}

// DecodeFrames 把一条 WS 消息的字节解成叶子包序列（一帧多包是常态，按 pack_len 累加偏移循环）。
func DecodeFrames(data []byte) ([]Packet, error) {
	return DecodeFramesWith(data, Limits{})
}

// DecodeFramesWith 是带闸上限的入口（测试与未来的配置面）。
func DecodeFramesWith(data []byte, lim Limits) ([]Packet, error) {
	return decodeFrames(data, 0, lim.normalize())
}

func decodeFrames(data []byte, depth int, lim Limits) ([]Packet, error) {
	if depth > lim.MaxDepth {
		return nil, ErrTooDeep
	}
	out := make([]Packet, 0, 8)
	for len(data) > 0 {
		if len(data) < headerSize {
			return out, ErrShortHeader
		}
		packLen := int(binary.BigEndian.Uint32(data[0:4]))
		headLen := int(binary.BigEndian.Uint16(data[4:6]))
		ver := int(binary.BigEndian.Uint16(data[6:8]))
		op := int(binary.BigEndian.Uint32(data[8:12]))
		seq := int(binary.BigEndian.Uint32(data[12:16]))
		// 自洽性三条：包头至少 16、正文不越过本包、本包不越过剩余流。
		// 不校验就会在 pack_len=0 时死循环（远端可控），上限是为它准备的。
		if headLen < headerSize || packLen < headLen || packLen > len(data) {
			return out, ErrBadHeader
		}
		if ver > VerBrotli {
			return out, ErrUnknownVersion
		}
		if len(out) >= lim.MaxPackets {
			return out, ErrTooManyPackets
		}
		p := Packet{HeaderLen: headLen, Ver: ver, Op: op, Seq: seq, Body: data[headLen:packLen]}
		data = data[packLen:]

		if p.Ver == VerBrotli || p.Ver == VerDeflate {
			raw, err := decompressBody(p.Ver, p.Body, lim.MaxDecompressed)
			if err != nil {
				return out, err
			}
			// 解压产物**可能**又是包流（常态），也**可能是裸 JSON**。判据只用自洽性，
			// 不按 ver 猜：按 ver 猜就会在「压缩里再套压缩」时静默解出垃圾包头。
			if ok := isPacketStream(raw, lim); ok {
				inner, err := decodeFrames(raw, depth+1, lim)
				if err != nil {
					return out, err
				}
				out = append(out, inner...)
				continue
			}
			p.Body = raw
			p.Ver = VerPlain
		}
		out = append(out, p)
	}
	return out, nil
}

// isPacketStream 只判「这一段是不是自洽的包流」（不递归、不解压），因此它不会把
// 解压产物里的裸 JSON 误判成包；判定失败即 false，由调用方改走单条正文。
func isPacketStream(data []byte, lim Limits) bool {
	count := 0
	for len(data) > 0 {
		if len(data) < headerSize {
			return false
		}
		packLen := int(binary.BigEndian.Uint32(data[0:4]))
		headLen := int(binary.BigEndian.Uint16(data[4:6]))
		ver := int(binary.BigEndian.Uint16(data[6:8]))
		if headLen < headerSize || packLen < headLen || packLen > len(data) {
			return false
		}
		if ver > VerBrotli {
			return false
		}
		count++
		if count > lim.MaxPackets {
			return false
		}
		data = data[packLen:]
	}
	return count > 0
}

// decompressBody 按 ver 解压，受 maxLen 硬闸（读到 maxLen+1 字节即判定超限）。
func decompressBody(ver int, body []byte, maxLen int) ([]byte, error) {
	var rd io.Reader
	switch ver {
	case VerBrotli:
		rd = brotli.NewReader(bytes.NewReader(body))
	case VerDeflate:
		// ver=2 的实形制未做真机联调 ⇒ 按 gzip 魔数嗅探，两种都吃比按说法挑一种安全：
		// 嗅探失败时 zlib 会给出明确错误，不会静默解出垃圾。
		if len(body) >= 2 && body[0] == 0x1f && body[1] == 0x8b {
			z, err := gzip.NewReader(bytes.NewReader(body))
			if err != nil {
				return nil, ErrDecompress
			}
			defer z.Close()
			rd = z
		} else {
			z, err := zlib.NewReader(bytes.NewReader(body))
			if err != nil {
				return nil, ErrDecompress
			}
			defer z.Close()
			rd = z
		}
	default:
		return nil, ErrDecompress
	}
	raw, err := io.ReadAll(io.LimitReader(rd, int64(maxLen)+1))
	if err != nil {
		return nil, ErrDecompress
	}
	if len(raw) > maxLen {
		return nil, ErrDecompressLimit
	}
	return raw, nil
}

// EncodeFrame 造一枚上行包（协议：上行 ver=1、seq_id=1 恒定）。
// AUTH 与心跳共用这一枚构造函数，避免两处各写一遍包头而漂移成两种形制。
func EncodeFrame(op int, body []byte) []byte {
	buf := make([]byte, headerSize+len(body))
	binary.BigEndian.PutUint32(buf[0:4], uint32(len(buf)))
	binary.BigEndian.PutUint16(buf[4:6], headerSize)
	binary.BigEndian.PutUint16(buf[6:8], VerPlain)
	binary.BigEndian.PutUint32(buf[8:12], uint32(op))
	binary.BigEndian.PutUint32(buf[12:16], 1)
	copy(buf[headerSize:], body)
	return buf
}

// authBody 是 AUTH 帧的完整线上字节：start 回执的 auth_body **原样**作正文（协议明文要求，
// 不解析、不改写、不补尾）。
func authBody(auth string) []byte {
	return EncodeFrame(OpAuth, []byte(auth))
}

// heartbeatFrame 是上行心跳：正文是字面量 `{}`（不是 enhancer 那条 `[object Object]`，
// 两通道的心跳正文形制不同，混用会让服务端按空 body 解析）。
func heartbeatFrame() []byte {
	return EncodeFrame(OpHeartbeat, []byte(heartbeatBodyText))
}

// heartbeatBodyText 是本通道心跳正文的唯一字面源。
const heartbeatBodyText = "{}"

// authReplyCode 读 AUTH_REPLY 正文里的 `code`（官方信封的 JSON），非 0 即认证被拒。
// 回执正文只有一枚信封，不做包流展开。定义在 mapping.go（那层已 import contract）。

// 弹幕流帧形制（DEC-96 §2.1，[三栈] 证据：blivedm / blivedm-go / openblive + 本盘探针）
//
// 包头 16 字节大端，字段宽度是 4/2/2/**4**/**4**：
//
//	[0:4]  pack_len   [4:6]  header_len(=16)  [6:8]  ver
//	[8:12] op (uint32)        [12:16] seq (uint32)
//
// `op` 与 `seq` 各四字节的后果是「写窄了就自洽、上线即死」：把 op 当 uint16 落在 [8:10]、
// seq 落在 [10:14]，解包侧读自己写的偏移仍然全绿，而服务端把 operation 读成 `7 << 16`，
// 于是 AUTH 发出后约 20 ms 直接断连、**一帧都收不到**（本盘 live 探针实测）。一帧多包是常态，
// 按 pack_len 累加偏移循环解。ver=3 是 brotli，**解压后必须再解一遍包头**（内层还是带包头的
// 普通包）——把 brotli 正文直接当包头会解出 `ver=14882` 这类垃圾值，§2.1 点名过这个坑。
package enhancer

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/binary"
	"errors"
	"io"

	"github.com/andybalholm/brotli"
)

// 包版本：§2.1 明写全集只有 0～3、**没有 4**（docs/03 原来的「protover 含 4」已在 §8 更正）。
const (
	VerPlain      = 0 // 裸 JSON，无压缩
	VerUplink     = 1 // 上行恒定（§2.1：上行 ver=1、seq=1 恒定）
	VerCompressed = 2 // 压缩（现网未证 zlib 还是 gzip ⇒ 按魔数嗅探，见 decompress）
	VerBrotli     = 3 // brotli：本批用户已裁的压缩路线（DEC-96 Q3 = 甲 / 压缩 = protover 3）
)

// 操作码（§2.1 的 op 表；只列现网证实会出现的五枚，其余不猜）。
const (
	OpHeartbeat      = 2
	OpHeartbeatReply = 3
	OpMessage        = 5
	OpAuth           = 7
	OpAuthReply      = 8
)

const (
	// headerSize 是固定包头长度；线上 header_len 若大于它，正文从 header_len 起算。
	headerSize = 16

	// maxDecompressed 是解压炸弹闸（§2.1 抄 blivedm-go 的 DefaultMaxDecompressedSize = 16<<20）。
	// **无上限等于一条远端包就能把本机内存打爆**——这是安全项，不是性能项。
	maxDecompressed = 16 << 20

	// maxNestDepth 取旁证文档给的「嵌套深度上限 4」。
	maxNestDepth = 4

	// maxPacketsPerFrame 闸掉「pack_len 恰好等于 header_len 的空包刷满一帧」这类退化流。
	maxPacketsPerFrame = 1024
)

// 帧解码的失败面（调用方按哨兵分支，不按文本分支）。
var (
	ErrShortHeader     = errors.New("packet: 包头不足 16 字节")
	ErrBadHeader       = errors.New("packet: 包头自洽性失败")
	ErrTooManyPackets  = errors.New("packet: 单帧包数超上限")
	ErrTooDeep         = errors.New("packet: 压缩包嵌套深度超上限")
	ErrDecompressLimit = errors.New("packet: 解压后长度超上限")
	ErrDecompress      = errors.New("packet: 解压失败")
)

// Packet 是一枚叶子包：ver=2/3 的压缩包在 DecodePackets 里就地展开，不保留外层壳。
type Packet struct {
	HeaderLen int
	Ver       int
	Op        int
	Seq       int
	Body      []byte
}

// Limits 是三重防御闸（测试用它把上限调小，避免造 16 MiB 夹具）。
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

// normalize 把零值档回落到默认（0 = 未给，对齐 StubSourceOptions 的「指针区分」口径）。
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

// DecodePackets 把一帧（可能含多个包）的字节流解成叶子包序列。
func DecodePackets(data []byte) ([]Packet, error) {
	return DecodePacketsWith(data, Limits{})
}

// DecodePacketsWith 是带闸上限的入口（测试与未来的配置面）。
func DecodePacketsWith(data []byte, lim Limits) ([]Packet, error) {
	return decodePackets(data, 0, lim.normalize())
}

func decodePackets(data []byte, depth int, lim Limits) ([]Packet, error) {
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
		// 自洽性：包头至少 16、正文不能越过本包、本包不能越过剩余流。
		// 不校验就会在 pack_len=0 时死循环（远端可控），§2.1 的防御上限正是为它准备的。
		if headLen < headerSize || packLen < headLen || packLen > len(data) {
			return out, ErrBadHeader
		}
		if len(out) >= lim.MaxPackets {
			return out, ErrTooManyPackets
		}
		p := Packet{HeaderLen: headLen, Ver: ver, Op: op, Seq: seq, Body: data[headLen:packLen]}
		data = data[packLen:]

		if p.Op == OpMessage && (p.Ver == VerBrotli || p.Ver == VerCompressed) {
			raw, err := decompressBody(p.Ver, p.Body, lim.MaxDecompressed)
			if err != nil {
				return out, err
			}
			// 解压产物**可能**又是包流（常态），也**可能**是裸 JSON（部分节点在 op=5 直发单条）。
			// 判据只用自洽性，不看 ver 猜：splitPackets 全段对齐才算包流。
			if _, ok := splitPackets(raw, lim); ok {
				inner, err := decodePackets(raw, depth+1, lim)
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

// splitPackets 只做「这一段是不是自洽的包流」的判定（不递归、不解压），
// 因此它不会把 brotli 正文误读成包头——判定失败即返回 ok=false，由调用方改走裸 JSON。
func splitPackets(data []byte, lim Limits) ([]Packet, bool) {
	count := 0
	for len(data) > 0 {
		if len(data) < headerSize {
			return nil, false
		}
		packLen := int(binary.BigEndian.Uint32(data[0:4]))
		headLen := int(binary.BigEndian.Uint16(data[4:6]))
		ver := int(binary.BigEndian.Uint16(data[6:8]))
		if headLen < headerSize || packLen < headLen || packLen > len(data) {
			return nil, false
		}
		// §2.1：ver 全集只有 0～3。这一枚判定只在「裸 JSON 还是包流」的歧义处用，
		// 顶层包不用它（顶层不合法直接 ErrBadHeader，不静默丢）。
		if ver > VerBrotli {
			return nil, false
		}
		count++
		if count > lim.MaxPackets {
			return nil, false
		}
		data = data[packLen:]
	}
	return nil, count > 0
}

// decompressBody 按 ver 解压，并受 maxLen 硬闸（读了 maxLen+1 字节即判定超限）。
func decompressBody(ver int, body []byte, maxLen int) ([]byte, error) {
	var rd io.Reader
	switch ver {
	case VerBrotli:
		rd = brotli.NewReader(bytes.NewReader(body))
	case VerCompressed:
		// 现网 ver=2 的实形制未证（§2.1「web 端未见 zlib」）⇒ 按 gzip 魔数嗅探，
		// 两种都吃比按说法挑一种安全：嗅探失败时 zlib 仍会给出明确错误，不会静默解出垃圾。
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

// EncodePacket 造一枚上行包（§2.1：上行 ver=1、seq=1 恒定；只有这一枚常量源，
// 免得 AUTH 与心跳各写一遍包头而漂移成两种形制）。
func EncodePacket(op int, body []byte) []byte {
	buf := make([]byte, headerSize+len(body))
	binary.BigEndian.PutUint32(buf[0:4], uint32(len(buf)))
	binary.BigEndian.PutUint16(buf[4:6], headerSize)
	binary.BigEndian.PutUint16(buf[6:8], VerUplink)
	binary.BigEndian.PutUint32(buf[8:12], uint32(op))
	binary.BigEndian.PutUint32(buf[12:16], 1)
	copy(buf[headerSize:], body)
	return buf
}

// HeartbeatOnline 读 HEARTBEAT_REPLY 的前 4 字节 uint32。
//
// §2.3：文档说后面还会回显心跳正文，实测恰好只有 4 字节 ⇒ 只取前 4 字节、容忍尾部。
// **这个数对匿名连接恒为 1**，绝不允许当在线人数写进指标（DEC-10 的三项走具名 cmd）。
func HeartbeatOnline(body []byte) (int, bool) {
	if len(body) < 4 {
		return 0, false
	}
	return int(binary.BigEndian.Uint32(body[0:4])), true
}

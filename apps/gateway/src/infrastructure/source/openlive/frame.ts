/**
 * 官方通道长连的帧形制（Node 载体移植；判据出处 T-3.3 / REQ-26，对位 Go 件
 * `internal/openlive/frame.go`）
 *
 * 包头 16 字节大端，Python 形制 `>I2H2I`（对齐上游可运行实现 blivedm `clients/open_live.py`）：
 *
 *   [0:4] pack_len  [4:6] header_len(=16)  [6:8] ver
 *   [8:12] op(uint32)  [12:16] seq_id(uint32)
 *
 * Go 侧与非官方通道 `internal/enhancer/packet.go` 是「同一形制、两份实现」，本移植沿用同样的
 * 姿态：不与 enhancer 的移植件共享代码（那边可被整体摘除，官方通道是 v1 的合规主路）。
 *
 * 与 `client.ts` 的分工照旧：那边只产 `auth_body` / `wss_link` / `game_id`，一帧字节都不碰；
 * 所有线上字节进出收口在本文件。
 *
 * 解压用 `node:zlib`（gzip / zlib / brotli 三档 Node 都自带），**不新增依赖**——
 * 这是 Go 侧需要 `github.com/andybalholm/brotli` 而本侧不需要的那处差异。
 */
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

/**
 * 包版本。**官方通道的不压缩下行是 ver=1**，与非官方通道的裸 JSON（ver=0）差一档。
 * 0 与 1 都不解压：上行按协议必须写 1，而个别节点回执里 ver 位并不稳定，
 * 写死一种会在联调首轮把正常帧判成垃圾帧。
 */
export const VER_PLAIN_JSON = 0;
export const VER_PLAIN = 1;
/** zlib / gzip（按魔数嗅探，见 `decompressBody`） */
export const VER_DEFLATE = 2;
export const VER_BROTLI = 3;
export const VER_MAX = 3;

/** 操作码全集按上游 `OpenLiveWsOp` 取值（不是本包自选） */
export const OP_HEARTBEAT = 2;
export const OP_HEARTBEAT_REPLY = 3;
/** 下行业务消息，一帧可含多包 */
export const OP_MESSAGE = 5;
/** 服务端要求断开（上游只记日志，本侧据此结束本轮） */
export const OP_USER_DISCONNECT = 6;
/** 上行认证，body 为 start 回执的 `auth_body` 原文 */
export const OP_AUTH = 7;
export const OP_AUTH_REPLY = 8;
/** 认证服务异常（上游 AUTH_SERVICE_FAILED） */
export const OP_AUTH_FAILED = 10;

/** 固定包头长度；线上 `header_len` 更大时正文从 `header_len` 起算 */
export const HEADER_SIZE = 16;

/**
 * 解压炸弹闸。上限与 enhancer 取同值（16 MiB）：这是**安全项**而不是性能项——
 * 无上限等于让一条远端包打爆本机内存。
 */
export const MAX_DECOMPRESSED = 16 << 20;
/** 闸掉「压缩包套压缩包」的递归放大 */
export const MAX_NEST_DEPTH = 4;
/** 闸掉 `pack_len === header_len` 的空包刷满一帧这类退化流 */
export const MAX_PACKETS_PER_FRAME = 1024;

/** 心跳正文的唯一字面源（不是 enhancer 那条 `[object Object]`，两通道形制不同，混用即空 body） */
export const HEARTBEAT_BODY_TEXT = "{}";

/** 帧解码的失败面（调用方按码分支，不按错误文本分支） */
export type FrameErrorCode =
  | "short-header"
  | "bad-header"
  | "too-many-packets"
  | "too-deep"
  | "decompress-limit"
  | "decompress-failed"
  | "unknown-version";

/** 与 Go 的 sentinel error 等价：抛出即带码，调用方读 `.code` */
export class FrameError extends Error {
  readonly code: FrameErrorCode;
  /** 失败前已解出的叶子包（Go 侧同样返回 out，调用方据此计 malformed） */
  readonly partial: number;

  constructor(code: FrameErrorCode, partial: number) {
    super(`openlive: ${code}`);
    this.name = "FrameError";
    this.code = code;
    this.partial = partial;
  }
}

/** 一枚叶子包：ver=2/3 的压缩包在 `decodeFrames` 里就地展开，不保留外层壳 */
export interface Packet {
  headerLen: number;
  ver: number;
  op: number;
  seq: number;
  body: Buffer;
}

/** 三道防御闸（测试用它把上限调小，避免造 16 MiB 夹具） */
export interface FrameLimits {
  maxDecompressed?: number;
  maxDepth?: number;
  maxPackets?: number;
}

export interface ResolvedFrameLimits {
  maxDecompressed: number;
  maxDepth: number;
  maxPackets: number;
}

/** 把零值/缺省档回落到默认（与 Go 的 `Limits.normalize()` 同语义：`<=0` 即未给） */
export function normalizeLimits(lim: FrameLimits = {}): ResolvedFrameLimits {
  return {
    maxDecompressed:
      typeof lim.maxDecompressed === "number" && lim.maxDecompressed > 0
        ? lim.maxDecompressed
        : MAX_DECOMPRESSED,
    maxDepth: typeof lim.maxDepth === "number" && lim.maxDepth > 0 ? lim.maxDepth : MAX_NEST_DEPTH,
    maxPackets:
      typeof lim.maxPackets === "number" && lim.maxPackets > 0
        ? lim.maxPackets
        : MAX_PACKETS_PER_FRAME,
  };
}

/** 包头的三条自洽性：包头至少 16、正文不越过本包、本包不越过剩余流。 */
function headerLensOk(packLen: number, headLen: number, avail: number): boolean {
  return headLen >= HEADER_SIZE && packLen >= headLen && packLen <= avail;
}

/**
 * 只判「这一段是不是自洽的包流」（不递归、不解压），因此不会把解压产物里的裸 JSON
 * 误判成包；判定失败即 false，由调用方改走单条正文。
 */
export function isPacketStream(data: Buffer, lim: ResolvedFrameLimits): boolean {
  let count = 0;
  let offset = 0;
  while (offset < data.length) {
    const rest = data.length - offset;
    if (rest < HEADER_SIZE) return false;
    const packLen = data.readUInt32BE(offset);
    const headLen = data.readUInt16BE(offset + 4);
    const ver = data.readUInt16BE(offset + 6);
    if (!headerLensOk(packLen, headLen, rest) || ver > VER_MAX) return false;
    count += 1;
    if (count > lim.maxPackets) return false;
    offset += packLen;
  }
  return count > 0;
}

/** 按 ver 解压，受 `maxLen` 硬闸（Node 的 sync 接口没有流式上限，先解再判长度） */
function decompressBody(ver: number, body: Buffer, maxLen: number): Buffer {
  let raw: Buffer;
  try {
    if (ver === VER_BROTLI) {
      raw = brotliDecompressSync(body);
    } else if (ver === VER_DEFLATE) {
      // ver=2 的实形制未做真机联调 ⇒ 按 gzip 魔数嗅探，两种都吃比按说法挑一种安全：
      // 嗅探失败时 zlib 会给出明确错误，不会静默解出垃圾。
      raw =
        body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b
          ? gunzipSync(body)
          : inflateSync(body);
    } else {
      throw new FrameError("decompress-failed", 0);
    }
  } catch (err) {
    if (err instanceof FrameError) throw err;
    throw new FrameError("decompress-failed", 0);
  }
  if (raw.length > maxLen) throw new FrameError("decompress-limit", 0);
  return raw;
}

/** 把一条 WS 消息的字节解成叶子包序列（一帧多包是常态，按 `pack_len` 累加偏移循环） */
export function decodeFrames(data: Buffer, limits: FrameLimits = {}): Packet[] {
  return decode(data, 0, normalizeLimits(limits));
}

function decode(data: Buffer, depth: number, lim: ResolvedFrameLimits): Packet[] {
  if (depth > lim.maxDepth) throw new FrameError("too-deep", 0);
  const out: Packet[] = [];
  let offset = 0;
  while (offset < data.length) {
    const rest = data.length - offset;
    if (rest < HEADER_SIZE) throw new FrameError("short-header", out.length);
    const packLen = data.readUInt32BE(offset);
    const headLen = data.readUInt16BE(offset + 4);
    const ver = data.readUInt16BE(offset + 6);
    const op = data.readUInt32BE(offset + 8);
    const seq = data.readUInt32BE(offset + 12);
    // 不校验就会在 pack_len=0 时死循环（远端可控），上限是为它准备的。
    // 两条检查**分开**且顺序照 Go：包头不成形先判 bad-header，
    // 版本越界才判 unknown-version（合并判定会让同时越界的两条给出不同码，注入红臂就假绿）。
    if (!headerLensOk(packLen, headLen, rest)) throw new FrameError("bad-header", out.length);
    if (ver > VER_MAX) throw new FrameError("unknown-version", out.length);
    if (out.length >= lim.maxPackets) throw new FrameError("too-many-packets", out.length);
    const slice = data.subarray(offset + headLen, offset + packLen);
    let body: Buffer;
    let packetVer = ver;
    if (ver === VER_BROTLI || ver === VER_DEFLATE) {
      body = decompressBody(ver, slice, lim.maxDecompressed);
      // 解压产物**可能**又是包流（常态），也**可能是裸 JSON**。判据只用自洽性，
      // 不按 ver 猜：按 ver 猜就会在「压缩里再套压缩」时静默解出垃圾包头。
      if (isPacketStream(body, lim)) {
        offset += packLen;
        out.push(...decode(body, depth + 1, lim));
        continue;
      }
      // 展开后的叶子包按「不压缩」记账，与 Go 侧一致（外层壳不保留）。
      packetVer = VER_PLAIN;
    } else {
      body = data.subarray(offset + headLen, offset + packLen);
    }
    offset += packLen;
    out.push({ headerLen: headLen, ver: packetVer, op, seq, body });
  }
  return out;
}

/** 造一枚上行包（协议：上行 ver=1、seq_id=1 恒定；AUTH 与心跳共用这一枚构造函数） */
export function encodeFrame(op: number, body: Buffer | string): Buffer {
  const payload = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const buf = Buffer.alloc(HEADER_SIZE + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.writeUInt16BE(HEADER_SIZE, 4);
  buf.writeUInt16BE(VER_PLAIN, 6);
  buf.writeUInt32BE(op >>> 0, 8);
  buf.writeUInt32BE(1, 12);
  payload.copy(buf, HEADER_SIZE);
  return buf;
}

/** AUTH 帧的完整线上字节：start 回执的 `auth_body` **原样**作正文（不解析、不改写、不补尾） */
export function authFrame(authBody: string): Buffer {
  return encodeFrame(OP_AUTH, authBody);
}

export function heartbeatFrame(): Buffer {
  return encodeFrame(OP_HEARTBEAT, HEARTBEAT_BODY_TEXT);
}

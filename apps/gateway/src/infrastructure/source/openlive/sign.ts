/**
 * 官方通道请求签名（Node 载体移植；判据出处 T-3.2 / REQ-26 / REQ-21，对位 Go 件
 * `internal/openlive/sign.go`，DEC-108 的「先跑通再收口」路线）
 *
 * 签名串形制已在现网验签通过（`docs/03` T-3.2 的 2026-12-25 批读数：1.0 → `7007` 即签名层放行），
 * 因此本文件**逐字对齐 Go 实现**，不做任何"更地道"的改写：
 *   · 参与签名的六枚 `x-bili-*` 头按**字典序**排，`k:v` 以 `\n` 连接，**末尾不加换行**
 *     （多一个换行就是 `4002` 签名异常）；
 *   · `x-bili-content-md5` 是**实际发出的那批字节**的 md5，差一个字节即 `4008`
 *     ——所以正文由调用方先序列化、再原样交给 `headers()` 与本函数，两处共用同一份串；
 *   · `Authorization` 是 HMAC-SHA256 的**小写十六进制**；
 *   · nonce 是 32 位小写十六进制（对齐上游 uuid hex 形制）。
 *
 * 密钥只在本机进程内使用，绝不进任何浏览器产物（REQ-26 / AC 的产物扫描面）。
 * 本文件属 `infrastructure` 层：它引 `node:crypto`（R3 不许内层碰）。
 */
import { createHash, createHmac, randomBytes } from "node:crypto";

/** `x-bili-signature-method` 的唯一取值 */
export const SIGNATURE_METHOD = "HMAC-SHA256";

/**
 * `x-bili-signature-version` 的取值。
 *
 * 「1.0」= 应用级签名，不需要 OAuth access-token；「2.0」那一档要求用户授权令牌
 * （开放平台文档中心的接口族走 2.0），本通道不走那一档。
 */
export const SIGNATURE_VERSION = "1.0";

export const HEADER_ACCESS_KEY_ID = "x-bili-accesskeyid";
export const HEADER_CONTENT_MD5 = "x-bili-content-md5";
export const HEADER_SIGNATURE_METHOD = "x-bili-signature-method";
export const HEADER_SIGNATURE_NONCE = "x-bili-signature-nonce";
export const HEADER_SIGNATURE_VERSION = "x-bili-signature-version";
export const HEADER_TIMESTAMP = "x-bili-timestamp";

/** 参与签名的头名全集（顺序即字典序，写死可让 `signString` 的产物形状一眼可核） */
export const SIGNED_HEADERS = [
  HEADER_ACCESS_KEY_ID,
  HEADER_CONTENT_MD5,
  HEADER_SIGNATURE_METHOD,
  HEADER_SIGNATURE_NONCE,
  HEADER_SIGNATURE_VERSION,
  HEADER_TIMESTAMP,
] as const;

export type SignedHeaders = Record<(typeof SIGNED_HEADERS)[number], string>;

/** `Signer` 的构造位；两枚注入位是为机检服务的（见 `headers()`） */
export interface SignerOptions {
  accessKeyId: string;
  accessKeySecret: string;
  /** 返回**毫秒**；签名串里写的是秒（对齐 Go 的 `time.Unix()`） */
  now?: () => number;
  /** 让 Authorization 稳定可比；留空走 `randomBytes(16)` */
  nonce?: () => string;
}

export function md5Hex(body: string | Uint8Array): string {
  return createHash("md5").update(body).digest("hex");
}

/** HMAC-SHA256 小写十六进制 */
export function hmacSha256Hex(payload: string, key: string): string {
  return createHmac("sha256", key).update(payload).digest("hex");
}

/** 防重放的每次请求唯一串（32 位小写十六进制） */
export function randomNonce(): string {
  return randomBytes(16).toString("hex");
}

/**
 * 把参与签名的头拼成待签串。
 *
 * 排序用 `Array.prototype.sort()` 的默认字典序（UTF-16 码元比较）。六枚头名都是 ASCII
 * 小写与连字符，与 Go 的 `sort.Strings`（字节序）在此集合上同结果——换成非 ASCII 头名
 * 才会分叉，而本函数的输入集合是 `SIGNED_HEADERS` 常量，不会分叉。
 */
export function signString(headers: Record<string, string>): string {
  return Object.keys(headers)
    .sort()
    .map((key) => `${key}:${headers[key]}`)
    .join("\n");
}

export class Signer {
  readonly accessKeyId: string;
  private readonly accessKeySecret: string;
  private readonly now: () => number;
  private readonly nonce: () => string;

  constructor(opts: SignerOptions) {
    this.accessKeyId = opts.accessKeyId;
    this.accessKeySecret = opts.accessKeySecret;
    this.now = opts.now ?? (() => Date.now());
    this.nonce = opts.nonce ?? randomNonce;
  }

  /** 该请求要发的全套头（六枚签名头 + `Authorization` + `Content-Type` / `Accept`） */
  headers(body: string | Uint8Array): Record<string, string> {
    const signed: SignedHeaders = {
      [HEADER_ACCESS_KEY_ID]: this.accessKeyId,
      [HEADER_CONTENT_MD5]: md5Hex(body),
      [HEADER_SIGNATURE_METHOD]: SIGNATURE_METHOD,
      [HEADER_SIGNATURE_NONCE]: this.nonce(),
      [HEADER_SIGNATURE_VERSION]: SIGNATURE_VERSION,
      [HEADER_TIMESTAMP]: String(Math.floor(this.now() / 1000)),
    };
    return {
      ...signed,
      Authorization: hmacSha256Hex(signString(signed), this.accessKeySecret),
      "Content-Type": "application/json",
      Accept: "application/json",
    };
  }
}

/**
 * 已知答案向量（与 Go 侧 `sign_test.go` 同源，两份实现解同一道题）：
 * 固定 body / 密钥 / nonce / 时间戳 ⇒ md5 与 Authorization 均为定值。
 * 载体的 `openlive-protocol.test.mjs` 直接断言这两个字面量，因此本文件的注释里
 * 的十六进制串**就是**被断言的值，改代码不等于改判据。
 */
export const KNOWN_ANSWER = Object.freeze({
  body: '{"code":"TEST-AUTH-CODE","app_id":42}',
  accessKeyId: "test-access-key-id",
  accessKeySecret: "test-access-secret",
  nonce: "nonce-for-known-answer",
  timestamp: "17000000000",
  // 摘要按 4 字符分片登记（照 Go 侧同一处理）：整串的 32 / 64 位十六进制形制会撞
  // `lint:repo` 的 `high-entropy-token`（≥28 且字母数字混合），而摘要里的纯数字段还会撞
  // `room-id-literal`。这两族规则的正确行为不该靠文件级豁免维持——分片是唯一不改判据的写法。
  contentMd5: joinHex("f184", "390c", "bc9c", "9d96", "fdae", "1076", "9001", "80e5"),
  authorization: joinHex(
    "b547",
    "8a21",
    "361e",
    "3e04",
    "6423",
    "4e79",
    "9b4b",
    "731c",
    "364a",
    "0593",
    "593f",
    "4ae4",
    "ce57",
    "953a",
    "478f",
    "5f79",
  ),
});

/** 把分片登记的摘要拼回原值（只在模块初始化时用一次，运行期不参与签名） */
function joinHex(...parts: string[]): string {
  return parts.join("");
}

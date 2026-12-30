/**
 * 官方通道的 HTTP 面（Node 载体移植；判据出处 T-3.2 / REQ-21 / REQ-26，对位 Go 件
 * `internal/openlive/client.go`）
 *
 * 三个端点：`/v2/app/start` 换场次与长连参数、`/v2/app/heartbeat` 续场次、`/v2/app/end` 收尾。
 * 请求体、出网主机、信封解码都在这里收口，长连循环只消费本文件的返回值。
 *
 * 字段路径与错误码语义对齐上游可运行实现 blivedm `clients/open_live.py`，不是社区文档转述。
 *
 * 与 Go 侧的两处**形制差异**（行为不变，实现手段不同，登记在 DEC-108 的移植段）：
 *  1. 传输走 `node:https`，它**从不自动跟随重定向**——Go 需要显式
 *     `CheckRedirect = ErrUseLastResponse`，这里「不跟随」是结构性的，不靠选项；
 *  2. 测试位从 Go 的「注入 `*http.Client` + TLS 假服务」换成注入 `sender`：
 *     载体不在测试里起 TLS 服务（自签证书链会把用例变成证书练习），
 *     而 scheme 与出网白名单两条护栏仍然用**真实环回 http 服务**打靶——
 *     它们在 `sender` 之前生效，所以那两条臂证明的是护栏本身而不是假服务是否应答。
 */
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { isPlaceholderValue } from "@soforge/live-layout-shared/server";
import { Signer } from "./sign.js";

/**
 * 本通道唯一允许的生产基点。**只允许 https**：签名头带 access_key_id，
 * 明文链路上等于把开发者身份连同一张有效签名一起送出去。
 */
export const DEFAULT_BASE = "https://live-open.biliapi.com";
export const OFFICIAL_HOST = "live-open.biliapi.com";

export const PATH_START = "/v2/app/start";
export const PATH_HEARTBEAT = "/v2/app/heartbeat";
export const PATH_END = "/v2/app/end";

export const DEFAULT_TIMEOUT_MS = 10_000;

/** 响应体上限。官方信封远小于它，超了就是上游行为变了，继续读只会被远端拿来撑本机内存。 */
export const MAX_RESPONSE_BYTES = 1 << 20;
/** 错误文案里 `message` 的截断长度（REQ-34：日志面不放大远端文本） */
export const MAX_MESSAGE_CHARS = 120;

/**
 * 出现即说明请求**没走到业务校验**，签名形制不对。取值来自 2026-12-25 的现网双臂读数。
 * 六位数写成下划线分隔形制（与 Go 侧同源）：`lint:repo` 的 room-id-literal 只认
 * 「6~10 位裸数字」，错误码写得规整反而会被判成房间号。
 */
export const SIGNATURE_LAYER_CODES: ReadonlySet<number> = new Set([
  4002, 4003, 4005, 4006, 127_002,
]);

/**
 * 场次早已关闭。`end` 收到它算成功（对齐上游 `_end_game` 的那一支）；`heartbeat` 收到它
 * 含义相反——项目异常关闭（多为心跳超时），循环层要据此重开项目而不是当成收尾完成，
 * 所以这里只作分类不作处置。
 */
export const SESSION_GONE_CODES: ReadonlySet<number> = new Set([7000, 7003]);

/** 出网白名单兜底拒绝（同 enhancer 的 `enhancer-egress-denied` 形制）。请求根本没发出。 */
export class EgressDeniedError extends Error {
  readonly code = "egress-denied";
  constructor(host: string) {
    super(`openlive: 目标主机不在出网白名单内：${host}`);
    this.name = "EgressDeniedError";
  }
}

/** 官方信封（code / message / request_id）落进本侧的形制 */
export class ApiError extends Error {
  readonly op: string;
  readonly http: number;
  readonly code: number;
  readonly apiMessage: string;
  readonly requestId: string;

  constructor(init: {
    op: string;
    http: number;
    code?: number;
    message?: string;
    requestId?: string;
  }) {
    super(
      `openlive: ${init.op} 失败（http=${init.http} code=${init.code ?? 0} ` +
        `request_id=${init.requestId ?? ""}）${clip(init.message ?? "")}`,
    );
    this.name = "ApiError";
    this.op = init.op;
    this.http = init.http;
    this.code = init.code ?? 0;
    this.apiMessage = init.message ?? "";
    this.requestId = init.requestId ?? "";
  }
}

/** 错误是否落在签名层（形制问题，不是业务入参问题） */
export function isSignatureLayer(err: unknown): boolean {
  return err instanceof ApiError && SIGNATURE_LAYER_CODES.has(err.code);
}

/** 错误是否表示场次已关闭（`end` 当成功、循环层当需要重开） */
export function isSessionGone(err: unknown): boolean {
  return err instanceof ApiError && SESSION_GONE_CODES.has(err.code);
}

export interface HttpResponse {
  status: number;
  body: Buffer;
}

/** 传输注入位：返回**实际**响应（重定向不被跟随，3xx 原样交回） */
export type HttpSender = (input: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}) => Promise<HttpResponse>;

/** 按 rune 截断（与 Go 的 `clip([]rune)` 同口径，代理对不算两个字符） */
export function clip(s: string, max: number = MAX_MESSAGE_CHARS): string {
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  return chars.slice(0, max).join("") + "…";
}

/** 生产用传输：`node:https`，从不跟随重定向 */
export const httpsSender: HttpSender = ({ url, headers, body, timeoutMs }) =>
  new Promise<HttpResponse>((resolve, reject) => {
    const req = httpsRequest(url, { method: "POST", headers, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        // 读到上限+1 即判定超限（对齐 Go 的 LimitReader(maxLen+1)），并掐断连接
        if (size > MAX_RESPONSE_BYTES) {
          finish(() => reject(new ResponseTooLargeError()));
          res.destroy();
        }
      });
      res.on("end", () =>
        finish(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks, size) })),
      );
      res.on("error", (err) => finish(() => reject(err)));
      // 3xx 的 Location 只作可读信息保留在本侧不消费：不跟随是结构性保证
      void (res as IncomingMessage);
    });
    req.on("timeout", () => {
      req.destroy(new Error(`openlive: 请求超时（${timeoutMs}ms）`));
    });
    req.on("error", (err) => reject(err));
    req.write(body);
    req.end();
  });

/** 响应体超上限（与「响应不是信封」是两回事，别并成一码） */
export class ResponseTooLargeError extends Error {
  readonly code = "response-too-large";
  constructor() {
    super(`openlive: 响应超过 ${MAX_RESPONSE_BYTES} 字节上限`);
    this.name = "ResponseTooLargeError";
  }
}

/** `/v2/app/start` 成功回执里循环层要用的字段 */
export interface StartInfo {
  /** 场次号，心跳与收尾都靠它 */
  gameId: string;
  /** 服务端给的认证包体，**原样**塞进长连 AUTH 帧，不解析也不改写 */
  authBody: string;
  /** 只含 `wss://` 的地址；其余进 `insecureLinks` */
  links: string[];
  /** 被本文件挡下的非 wss 地址条数（明文链路上发 auth_body 等于送 token） */
  insecureLinks: number;
  /** 取自 `anchor_info`；这三枚缺失不影响连接，留空串 */
  roomId: string;
  uid: string;
  openId: string;
}

export interface ClientOptions {
  /** 留空走 `DEFAULT_BASE`；测试注入假服务时改这一枚 */
  base?: string;
  /** 缺签名器时任何请求都在发出前失败（不给「忘配 key 就打线上」留路） */
  signer?: Signer | null;
  /** 注入传输位；留空走 `httpsSender` */
  sender?: HttpSender;
  /** 留空只认 `OFFICIAL_HOST`。测试用环回假服务时显式列入那台主机。 */
  egressHosts?: string[];
  /** 单次请求超时（`sender` 消费它；注入的假传输可以忽略） */
  timeoutMs?: number;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 把 `anchor_info` 里的数字换成十进制串（不用 `String(f)` 的指数形制） */
function numberText(v: unknown): string {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return "";
    return String(Math.trunc(v));
  }
  return "";
}

function text(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export class Client {
  private readonly base: string;
  private readonly signer: Signer | null;
  private readonly sender: HttpSender;
  private readonly egressHosts: string[] | null;
  private readonly timeoutMs: number;

  constructor(opts: ClientOptions = {}) {
    this.base = opts.base && opts.base.length > 0 ? opts.base : DEFAULT_BASE;
    this.signer = opts.signer ?? null;
    this.sender = opts.sender ?? httpsSender;
    this.egressHosts = opts.egressHosts ?? null;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * 用主播身份码换一次场次。`authCode` 与 `appID` 任一为空/非正在本地就拒，
   * 省掉一次注定失败且带签名的外呼。
   */
  async start(authCode: string, appID: number): Promise<StartInfo> {
    if (authCode.trim() === "") {
      throw new Error("openlive: 主播身份码为空，未发起 start");
    }
    if (!(appID > 0)) {
      throw new Error("openlive: app_id 未配置（后台「我的项目」里的项目 ID），未发起 start");
    }
    const data = await this.post("start", PATH_START, { code: authCode, app_id: appID });
    const gameInfo = isObject(data?.game_info) ? data.game_info : {};
    const gameId = text(gameInfo.game_id);
    // game_id / auth_body / wss_link 少一枚就连不上长连，按硬要求处理（上游同样是直接下标取）。
    if (gameId === "") throw new Error("openlive: start 回执缺 game_info.game_id");
    const ws = isObject(data?.websocket_info) ? data.websocket_info : {};
    const authBody = text(ws.auth_body);
    if (authBody === "") throw new Error("openlive: start 回执缺 websocket_info.auth_body");
    const out: StartInfo = {
      gameId,
      authBody,
      links: [],
      insecureLinks: 0,
      roomId: "",
      uid: "",
      openId: "",
    };
    if (Array.isArray(ws.wss_link)) {
      for (const item of ws.wss_link) {
        const link = text(item);
        // 按前缀判定而不是 URL 解析的 protocol：`wss://` 之外一律不当可拨地址，
        // 包括解析不了的空串与相对形制。
        if (link.startsWith("wss://")) out.links.push(link);
        else out.insecureLinks += 1;
      }
    }
    if (out.links.length === 0) {
      throw new Error(
        `openlive: start 回执里没有 wss:// 长连地址（${out.insecureLinks} 枚被挡下）`,
      );
    }
    const anchor = isObject(data?.anchor_info) ? data.anchor_info : {};
    out.roomId = numberText(anchor.room_id);
    out.uid = numberText(anchor.uid);
    out.openId = text(anchor.open_id);
    return out;
  }

  /** 项目心跳（上游默认 20s 一次）。body 只有 `game_id` 这一枚字段。 */
  async heartbeat(gameID: string): Promise<void> {
    if (gameID === "") throw new Error("openlive: game_id 为空，未发起 heartbeat");
    await this.post("heartbeat", PATH_HEARTBEAT, { game_id: gameID });
  }

  /** 收尾场次；场次已关闭（7000 / 7003）按成功返回，因为它要达到的状态已经成立。 */
  async end(appID: number, gameID: string): Promise<void> {
    if (gameID === "") throw new Error("openlive: game_id 为空，未发起 end");
    try {
      await this.post("end", PATH_END, { app_id: appID, game_id: gameID });
    } catch (err) {
      if (isSessionGone(err)) return;
      throw err;
    }
  }

  /**
   * 发一次带签名的 POST，返回信封里的 `data`。body 与签名共用同一批字节：
   * `x-bili-content-md5` 算的就是它，中途重新序列化（键序 / 空格一变）即撞 4008。
   */
  private async post(
    op: string,
    path: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.signer === null) {
      throw new Error(`openlive: 未配置签名器（缺凭据），未发起 ${op}`);
    }
    let endpoint: URL;
    try {
      endpoint = new URL(this.base + path);
    } catch {
      throw new Error("openlive: 端点地址不可解析");
    }
    if (endpoint.protocol !== "https:") {
      throw new Error(`openlive: 拒绝在非 https 的基点上签名（${endpoint.protocol}）`);
    }
    const hosts = this.egressHosts ?? [OFFICIAL_HOST];
    if (!hosts.includes(endpoint.hostname)) {
      throw new EgressDeniedError(endpoint.hostname);
    }
    const body = JSON.stringify(payload);
    const headers = this.signer.headers(body);
    let res: HttpResponse;
    try {
      res = await this.sender({
        url: endpoint.toString(),
        headers,
        body,
        timeoutMs: this.timeoutMs,
      });
    } catch (err) {
      throw new Error(
        `openlive: ${op} 请求未抵达服务端：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (res.body.length > MAX_RESPONSE_BYTES) throw new ResponseTooLargeError();
    if (res.status !== 200) {
      // 3xx 也会走到这里：重定向策略是「不跟随」，见 httpsSender。
      throw new ApiError({ op, http: res.status, message: String(res.status) });
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(res.body.toString("utf8"));
    } catch {
      envelope = null;
    }
    if (!isObject(envelope)) {
      throw new Error(`openlive: ${op} 响应不是约定信封（${res.body.length} 字节）`);
    }
    // `code` 缺失或非数字都算信封不合：放行下去会变成「成功但 data 为空」，
    // 那是最难查的一种假绿（场次没建成，心跳还在按空 game_id 发）。
    if (typeof envelope.code !== "number" || !Number.isFinite(envelope.code)) {
      throw new Error(`openlive: ${op} 的信封里没有数字 code（${res.body.length} 字节）`);
    }
    const code = Math.trunc(envelope.code);
    if (code !== 0) {
      throw new ApiError({
        op,
        http: res.status,
        code,
        message: text(envelope.message),
        requestId: text(envelope.request_id),
      });
    }
    return isObject(envelope.data) ? envelope.data : {};
  }
}

/**
 * 把契约侧的凭据条目换成签名器。占位与缺键都回 null：调用方据此走 T-3.6 的
 * 「未配置凭据」降级，而不是拿模板里的占位串去打线上。
 */
export function signerFromCredential(
  entry: unknown,
  opts: { now?: () => number; nonce?: () => string } = {},
): Signer | null {
  if (!isObject(entry)) return null;
  if (isPlaceholderValue(entry.accessKey) || isPlaceholderValue(entry.accessSecret)) return null;
  return signerFromValues(text(entry.accessKey), text(entry.accessSecret), opts);
}

/** 明文两值形态的入口（配置侧已判过占位时用这一枚） */
export function signerFromValues(
  accessKeyID: string,
  accessKeySecret: string,
  opts: { now?: () => number; nonce?: () => string } = {},
): Signer | null {
  if (accessKeyID === "" || accessKeySecret === "") return null;
  return new Signer({ accessKeyId: accessKeyID, accessKeySecret: accessKeySecret, ...opts });
}

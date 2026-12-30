/**
 * 官方通道长连的拨号面（Node 载体移植；判据出处 T-3.3 / T-3.5 / REQ-26，对位 Go 件
 * `internal/openlive/ws.go`）
 *
 * **这里有两处刻意偏离 Go 实现**，须在收口时一并回看：
 * Go 侧手写 RFC6455 帧编解码（本仓不引 gorilla/websocket，见该文件头），
 * 本侧直接用已在依赖里的 `ws` 包（`apps/gateway/package.json` 的 `ws ^8.23.2`）。
 * 偏离的理由不是省事：载体的目的是**快速跑通并与现网对齐**，而握手细节里最容易出错
 * 的正是掩码键与分片重组；把这部分交给已在用的客户端实现，可让本移植的可核对面
 * 只剩「发什么帧」而不是「帧怎么编」。收口回 Go 时这一枚件整体删掉，不产生反向移植债。
 * 第二处偏离是 `CLOSE_TERMINATE_GRACE_MS` 那条（`close()` 到点强拆 socket），写在那枚常量上。
 *
 * 三条从 Go 侧原样保住的线上约束（它们决定现网能不能握手成功，不是风格问题）：
 *  1. **不带 Cookie、不带 Origin**：`ws` 客户端默认两者都不发，本文件也不给它们入口——
 *     官方通道靠 `auth_body` 认证，带上会话 Cookie 反而把 SESSDATA 送进了另一条链路（REQ-26）；
 *  2. **ALPN 固定 `http/1.1`**：与 Go 的 `NextProtos` 同义，Node 默认也是这一档，
 *     写出来是为了让"服务端只支持 h1"这条事实有落点；
 *  3. **单帧上限 4 MiB**（`maxPayload`）：超限由 `ws` 直接断连，等价于 Go 的 `maxMessageSize`。
 *
 * 不跟随重定向：`followRedirects` 默认关闭，且开启它需要显式传参——本文件不提供该参数。
 */
import { WebSocket } from "ws";

/**
 * 上游可运行实现用的 UA（blivedm 形制）。官方通道对 UA 不敏感，但保持一致
 * 可让「现网读数不一致时先排 UA」这条排查路径有效。
 */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) live-layout-plugins/openlive";

/** 拨号默认超时（T-3.5 的 dial 档） */
export const DEFAULT_DIAL_TIMEOUT_MS = 8_000;

/**
 * 单帧上限（线上密文帧）。Go 侧同名常量是 `maxMessageSize = 4<<20`，本侧沿用同值；
 * 它比 `frame.ts` 的解压后上限（16 MiB）小一档，两闸分别拦「一条消息太大」与「解出来太大」，
 * 不是同一件事的两份写法。
 */
export const MAX_MESSAGE_BYTES = 4 << 20;

/**
 * `close()` 之后强拆 socket 的宽限（毫秒）。
 *
 * 这是第二处**刻意偏离 Go 实现**（第一处是本文件头写的「用 `ws` 而不是手写 RFC6455」）：
 * Go 侧的 `wsConn.Close()` 直接 `c.nc.Close()`（`internal/openlive/ws.go:326-335`），
 * TCP 立刻断，读协程随即返回错误 ⇒ 本轮结束、连接预算交回。而 `ws` 的 `close()` 只发起
 * 关闭握手，**要等服务端回 close 帧**才真正断线——官方通道这一路不会回（2026-12-30 现网实测：
 * 一次换源重启之后本机仍有一条到 443 的 `ESTABLISHED` 长连挂着，而状态面已念成新一轮），
 * 于是 `stop()` 只能靠 wakeups 兜住运行体，socket 本身留在进程里慢慢腐烂。
 * 这里给关闭握手一档短宽限（让对端有机会收到 close 帧），到点直接 `terminate()` 拆 socket，
 * 效果与 Go 的 `nc.Close()` 同档。宽限不是判据，取 250ms 只为「先礼后兵」有落点。
 */
export const CLOSE_TERMINATE_GRACE_MS = 250;

/**
 * 拨号位挡下非 wss 地址。`code` 必须是 `insecure-link`：会话层按它把这一轮归到
 * `open-insecure-link-denied`（与 start 回执里非 wss 地址那一档同一个码），
 * 而不是含糊的「连接失败」——运营面要靠这条区分「服务端给了明文地址」与「网络不通」。
 */
export class InsecureLinkError extends Error {
  readonly code = "insecure-link";
  constructor(url: string) {
    super(`openlive: 拒绝在非 wss 的长连地址上发认证包（${clipScheme(url)}）`);
    this.name = "InsecureLinkError";
  }
}

/** 错误文案里不带完整地址：wss URL 上的 query 可能含会话参数，只留 scheme 够归因 */
function clipScheme(url: string): string {
  const at = url.indexOf("://");
  return at > 0 ? url.slice(0, at) : "无 scheme";
}

export interface WsConn {
  /** 发送一帧**二进制**消息（官方通道的上行帧都是二进制包头） */
  send(data: Buffer): void;
  /** 主动收尾；`code` 缺省走 1000（正常关闭） */
  close(code?: number, reason?: string): void;
  /** 连接是否已不可写（`send` 之前先看它，免得在已断的 socket 上排队） */
  readonly closed: boolean;
}

export interface DialHandlers {
  /** 一条完整 WS 消息的字节（分片由实现负责重组） */
  onMessage(data: Buffer): void;
  /** 对端或本端关闭；`code` 是 WS 关闭码，非 1000 都算异常收尾 */
  onClose(info: { code: number; reason: string }): void;
  /** 握手后错误（含超限、协议错）；随后通常还有 onClose */
  onError(err: Error): void;
}

export interface DialOptions extends DialHandlers {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxPayload?: number;
}

/**
 * 拨号注入位：解析出的连接交给会话层。
 * 测试注入假连接，因此会话循环的重连/预算/心跳臂不需要真实 socket（DEC-108 的离线验收①）。
 */
export type Dialer = (url: string, opts: DialOptions) => Promise<WsConn>;

/** 生产用拨号器：`ws` 客户端 */
export const wsDialer: Dialer = (url, opts) =>
  new Promise<WsConn>((resolve, reject) => {
    if (!url.startsWith("wss://")) {
      // 明文链路上发 auth_body 等于送 token；`client.ts` 已在 start 侧挡过一层，
      // 这里是第二层（拨号位可被注入假服务，不能依赖上一层的判定）。
      reject(new InsecureLinkError(url));
      return;
    }
    // 第二参数是子协议列表（官方通道不用子协议，留 undefined 才能把选项传到第三参数）。
    // 不带 Cookie / Origin：`ws` 客户端默认两者都不发，本调用也不给它们入口（文件头约束 ①）。
    //
    // 写成局部变量而不是内联字面量，只为躲开「新鲜对象字面量的多余属性检查」：
    // `@types/ws` 的 `ClientOptions extends tls.SecureContextOptions`，而 ALPN 在
    // `CommonConnectionOptions` 上（`ALPNProtocols`），所以类型面看不到它；
    // 运行时 `ws` 把这张表原样交给 `tls.connect(options)`
    // （`node_modules/ws/lib/websocket.js:1148`），**这枚约束是生效的**。
    // 因此这里补形制而不是删约束：与 Go 侧 `tls.Config.NextProtos = ["http/1.1"]` 同档，
    // 不 advertise ALPN 时协商结果由服务端默认值决定，那正是「现网偶发握手失败」最难归因的一类。
    const dialOptions = {
      headers: { "User-Agent": DEFAULT_USER_AGENT, ...(opts.headers ?? {}) },
      handshakeTimeout: opts.timeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS,
      maxPayload: opts.maxPayload ?? MAX_MESSAGE_BYTES,
      perMessageDeflate: false,
      ALPNProtocols: ["http/1.1"],
    };
    const socket = new WebSocket(url, undefined, dialOptions);
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const onPreError = (err: Error) => fail(err);
    const onPreClose = (code: number, reason: Buffer) => {
      if (settled) return;
      settled = true;
      // 握手后没 open 就断了：给会话层一条关闭，免得它只等到超时
      opts.onClose({ code, reason: reason.toString("utf8") });
    };
    socket.once("open", () => {
      if (settled) return;
      settled = true;
      // open 之后由 `wrapClientSocket` 自己挂 close / error，这里摘掉预解析期的那两条，
      // 否则同一次断线会被念两遍（会话层的计数与日志都会翻倍）。
      socket.removeListener("error", onPreError);
      socket.removeListener("close", onPreClose);
      resolve(wrapClientSocket(socket, opts));
    });
    socket.on("error", onPreError);
    socket.on("close", onPreClose);
  });

/**
 * 把一枚已握手的客户端 socket 包成会话层的 `WsConn`。
 *
 * 抽出来只为一件事：让「收尾语义」可以在假 socket 上被机检锁住（`closed` 何时为真、
 * 宽限到点有没有 `terminate()`、对端先断之后本端不再重复发 close）。本仓不给拨号位开
 * 明文或跳过证书校验的口子（那正是 `wss://` 守卫要防的事），所以真 socket 路径
 * 只能靠现网取证，而这两条判定不该因此留在「未证」里。
 */
export function wrapClientSocket(socket: ClientSocket, opts: DialHandlers): WsConn {
  let gone = false;
  socket.on("close", (code: number, reason: Buffer) => {
    gone = true;
    opts.onClose({ code, reason: reason.toString("utf8") });
  });
  socket.on("error", (err: Error) => {
    gone = true;
    opts.onError(err);
  });
  socket.on("message", (raw: Buffer | ArrayBuffer) => {
    // 文本帧也按字节交回：官方通道下行是二进制包流，出现纯文本帧本身就是形制信号
    opts.onMessage(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
  });
  const conn: WsConn = {
    send: (data: Buffer) => {
      if (gone || socket.readyState !== socket.OPEN) return;
      socket.send(data, { binary: true }, (err?: Error) => {
        if (err) opts.onError(err);
      });
    },
    close: (code?: number, reason?: string) => {
      if (gone) return;
      // 与 Go 同序：先记账再动手（`c.closed = true` 在 `nc.Close()` 之前）。
      // `closed` 必须是「我问过收尾」而不是「对端回了 close 帧」，否则会话层
      // 「发心跳前先看连接还在不在」那一步永远放行，重试会挂在死 socket 上。
      gone = true;
      try {
        socket.close(code ?? 1000, reason);
      } catch {
        /* 已关闭的 socket 再关一次不是错误 */
      }
      const timer = setTimeout(() => {
        try {
          socket.terminate();
        } catch {
          /* 已经拆掉了 */
        }
      }, CLOSE_TERMINATE_GRACE_MS);
      // 宽限定时器不该留住进程（载体退出时它可能还挂着，unref 与 Go 的「不额外起 goroutine」同义）
      timer.unref?.();
    },
    get closed(): boolean {
      return gone;
    },
  };
  return conn;
}

/** `wrapClientSocket` 需要的最小 socket 形制（`ws` 的 `WebSocket` 结构上满足它） */
export interface ClientSocket {
  readonly OPEN: number;
  readonly readyState: number;
  send(data: Buffer, opts: { binary: boolean }, cb?: (err?: Error) => void): void;
  close(code?: number, data?: string): void;
  terminate(): void;
  on(event: string, listener: (...args: never[]) => void): void;
  removeListener(event: string, listener: (...args: never[]) => void): void;
}

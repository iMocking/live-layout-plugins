/**
 * 环回绑定闸门（T-1.2 / DEC-18 / DEC-26 / REQ-21 / REQ-30 / AC-A-23）
 *
 * 本文件管两道**本机准入**，同一口径的两个面：
 *   - 地址面：`evaluateBind()` / `statusAllowed()` —— 谁能连上来（只允许环回）。
 *   - 来源面：`CONFIG_WRITE_ORIGINS` / `configWriteAllowed()` —— 连上来之后，
 *     哪个页面来源被允许写配置（REQ-47 / AC-A-54，帧级判定，不在握手上打死连接）。
 *
 * 网关持密钥、持本机控制权，因此**只允许绑环回地址**：
 *   - `127.0.0.1`（IPv4 环回，唯一默认值）
 *   - `::1`（IPv6 环回字面量）
 * 明确拒绝：`0.0.0.0`、`::`（全网卡）、任何局域网/公网地址、以及 `localhost`
 * 这种「取决于 hosts 文件」的名字 —— 直播现场要的是可复现的绑定，不是 DNS 运气。
 *
 * 这里的判定是纯函数，能被单测直接证伪；`interfaces/gateway/gateway.ts` 在真正 `listen()`
 * 之前调用它，并由帧面在每个入站连接上再检查一次 `socket.remoteAddress`（纵深防御）。
 */
import {
  DEFAULT_PORTS,
  devServerUrl,
  consoleUrl,
  LOOPBACK_HOST,
} from "@soforge/live-layout-shared/server";

export interface BindTarget {
  host: string;
  port: number;
}

export interface BindRejection {
  ok: false;
  /** 可读原因，直接进状态端点与日志（REQ-34） */
  reason: string;
  field: "host" | "port";
}

export type BindDecision = ({ ok: true } & BindTarget) | BindRejection;

/** 点分四段且首段为 127 → IPv4 环回整段（127.0.0.0/8） */
export function isLoopbackIpv4(host: string): boolean {
  const m = /^127\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/.exec(host);
  if (!m) return false;
  return [m[1], m[2], m[3]].every((part) => Number(part) <= 255);
}

/**
 * socket 上看到的地址。Node 会给出 `127.0.0.1` / `::ffff:127.0.0.1` / `::1` / `[::1]` /
 * `v6:::1` 好几种形态（双栈监听时 IPv4 对端带 `::ffff:` 前缀），全部归一到裸主机名再判：
 * 闸门漏认任何一种，就等于把那一类对端当成本机放过。
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (typeof address !== "string" || address.length === 0) return false;
  const host = address
    .trim()
    .replace(/^v[0-9]:/i, "")
    .replace(/^\[/, "")
    .replace(/\]$/, "");
  const mapped = /^::ffff:(.+)$/i.exec(host)?.[1] ?? host;
  if (mapped === "::1") return true;
  return isLoopbackIpv4(mapped);
}

/** 主机名形态：只接受环回字面量，不接受 `localhost` 这类需要解析的名字 */
export function isLoopbackHost(host: string): boolean {
  const value = host.trim().replace(/^\[|\]$/g, "");
  if (value.length === 0) return false;
  return isLoopbackIpv4(value) || value === "::1";
}

export function isValidBindPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 判定一个绑定请求。失败时给出**为什么不行 + 应该填什么**，不抛异常。
 * （「未配置」与「配错了」都必须是可读状态，见 infrastructure/config/bootstrap.ts 的同名不变量。）
 */
export function evaluateBind(target: BindTarget): BindDecision {
  if (!isLoopbackHost(target.host)) {
    return {
      ok: false,
      field: "host",
      reason:
        `只允许绑定环回地址（127.0.0.1 或 ::1），收到 ${target.host || "(空)"}。` +
        "网关持密钥与本机控制权，绝不暴露到局域网或公网（REQ-21 / DEC-18）。",
    };
  }
  if (!isValidBindPort(target.port)) {
    return {
      ok: false,
      field: "port",
      reason: `端口必须是 1–65535 的整数，收到 ${String(target.port)}`,
    };
  }
  return { ok: true, host: target.host, port: target.port };
}

/** 断言版本：给测试与内部调用点用，不合法直接抛（抛的是可读信息，不是裸错误） */
export function assertLoopbackBind(target: BindTarget): void {
  const decision = evaluateBind(target);
  if (!decision.ok) throw new Error(decision.reason);
}

/**
 * 从 `transport.gateway`（形如 `ws://127.0.0.1:5310`，docs/02 §6）解析绑定目标。
 * 端口来自配置而不是代码常量（REQ-30 的意图），缺省时取 `DEFAULT_PORTS.gateway`。
 */
export function bindFromGatewayUrl(url: string | undefined): BindTarget {
  const fallback: BindTarget = { host: LOOPBACK_HOST, port: DEFAULT_PORTS.gateway };
  if (typeof url !== "string" || url.length === 0) return fallback;
  const m = /^wss?:\/\/([^:/[\]]+|\[[0-9a-fA-F:]+\]):([0-9]{1,5})\/?$/.exec(url.trim());
  if (!m) return fallback;
  const host = (m[1] ?? "").replace(/^\[|\]$/g, "");
  const port = Number(m[2]);
  if (!isLoopbackHost(host) || !isValidBindPort(port)) return fallback;
  return { host, port };
}

/**
 * 状态端点是否允许该对端读取（REQ-34：只本机可访问）。
 * 环回之外一律 403 —— 家庭网络里的其他设备不该读到直播间运营信息。
 */
export function statusAllowed(remoteAddress: string | undefined): boolean {
  return isLoopbackAddress(remoteAddress);
}

export const LOOPBACK_ONLY_NOTE =
  "本端点只绑 127.0.0.1；非环回对端一律拒绝（docs/04 AC-A-23 / AC-A-28）";

/* ---------------- 配置写入的来源准入（REQ-47 / DEC-37 / AC-A-54） ---------------- */

/**
 * 允许发 `config.apply` 的**浏览器来源**白名单 —— 增删成员只在这里做。
 *
 * 为什么环回绑定挡不住这件事：DEC-18 只保证「不在本机之外」，挡不住「在同一台机器上的
 * 另一个页面」。浏览器发起 WebSocket 握手时**一定**带 `Origin`（且页面无法伪造），所以
 * 同机任意网页原本都能往网关打热改补丁。本名单把写权限收窄到本机自己的页面来源。
 *
 * 判定发生在**帧级**（`application/session/hub.ts` 里六条写帧各自那一支），不在握手/升级阶段打死连接 ——
 * 「握手期直拒」会把 REQ-23 的三档视图与 `MAX_UNDECLARED_CONNECTIONS` 那套既有判据一起
 * 改动，用户 2026-12-15 已驳回该备选（docs/04 AC-A-54 记着两条被驳的形制）。
 *
 * **静态成员两枚，顺序即对账顺序**（DEC-86 修订 DEC-44：ops / editor / preview 随 console 迁到
 * 下一枚端口，本名单漏第二员会让配置台页面在网关上**一条写帧都发不动**，且表现得像「页面坏了」）。
 * 本载体回捞时名单里只有 live 那枚，DEC-112 补上 console 那枚并在 `gateway-loopback.test.mjs`
 * 用契约件的 `transport.origin` 段（`staticOrigins` + `vectors`）钉住成员与序 —— 补齐前后的差别是
 * 一次真进程实测撞出来的：`storage.save` 从 console 源发出 ⇒ `storageRejectedOrigin` +1、
 * `lastError.code` 为 `storage-origin`、盘一个字节不动。
 *
 * 与 DEC-18 同一口径：只认环回字面量。`http://localhost:5173` 这种要看 hosts 文件的拼法
 * **不在名单内**（`isLoopbackHost()` 同样拒 `localhost`），本机页面一律按 127.0.0.1 打开。
 *
 * ⚠ **清单已知不全**：直播姬内嵌页那个 Origin 尚未实测（A-2 / A-12 一族）。实测到之后往
 * 这个数组里加一条即可，别在别处再抄一份字面量；在它进名单之前 AC-A-54 记「形制对但清单
 * 不全」，按未闭合处理。
 */
export const CONFIG_WRITE_ORIGINS: readonly string[] = Object.freeze([
  /** 本机 Vite 开发服务器（live）：调试页与配置台预览都从这里起（docs/02 §1，端口取自 shared/ports.ts 的 `devServerUrl()`） */
  devServerUrl(),
  /** 本机 console 的 Vite 源（DEC-86）：运营页与参数配置页实际发出的 Origin */
  consoleUrl(),
]);

/**
 * 网关自己托管的那页面（`/` 索引页与探针，见 `interfaces/http/http-face.ts`）与实际服务端口同源，
 * 所以按端口算而不是写死默认值 —— `--port` / `--loose-port` 换了落点，名单要跟着走。
 *
 * `host` 允许是**绑定形制**（`::1` 或 `[::1]`）：`isLoopbackHost()` 先剥括号才判定，
 * `evaluateBind()` 又原样带出，于是 `served.host` 可能带着方括号进来。这里必须先剥再按需
 * 补 —— 浏览器发的 IPv6 源是 `http://[::1]:5310`，二次包裹会得到 `http://[[::1]]:5310`
 * 这串任何浏览器都发不出的成员，结果同源页面的 `config.apply` 被自己写的名单**全拒**，
 * 而 `/status` 显示的还是那枚畸形源。不变量：**同一地址的两种写法产出同一个源**。
 */
export function gatewayConfigOrigin(port: number, host: string = LOOPBACK_HOST): string {
  const bare = host.trim().replace(/^\[|\]$/g, "");
  return `http://${bare.includes(":") ? `[${bare}]` : bare}:${port}`;
}

/** 白名单全集 = 静态成员 + 本进程的网关源（一处装配，帧级判定与 `/status` 共用同一份） */
export function configWriteOrigins(port: number, host?: string): readonly string[] {
  return Object.freeze([...CONFIG_WRITE_ORIGINS, gatewayConfigOrigin(port, host)]);
}

/**
 * 帧级来源判定。没有 `Origin` 头 = **不是浏览器**（`ws` 客户端、测试脚本、本机 CLI 都不带
 * 这个头）→ 放行。这不是留口子：Origin 对非浏览器客户端毫无防伪性，本机任何进程都能自称
 * 白名单里的源，而本机进程本来就有本机权限。这条闸门挡的是「同机的另一个网页」，
 * 那里的 `Origin` 由浏览器强制带上、页面改不了。
 */
export function configWriteAllowed(
  origin: string | null | undefined,
  origins: readonly string[] = CONFIG_WRITE_ORIGINS,
): boolean {
  if (origin === null || origin === undefined) return true;
  return origins.includes(origin);
}

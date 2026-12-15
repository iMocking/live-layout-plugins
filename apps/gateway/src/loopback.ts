/**
 * 环回绑定闸门（T-1.2 / DEC-18 / DEC-26 / REQ-21 / REQ-30 / AC-A-23）
 *
 * 网关持密钥、持本机控制权，因此**只允许绑环回地址**：
 *   - `127.0.0.1`（IPv4 环回，唯一默认值）
 *   - `::1`（IPv6 环回字面量）
 * 明确拒绝：`0.0.0.0`、`::`（全网卡）、任何局域网/公网地址、以及 `localhost`
 * 这种「取决于 hosts 文件」的名字 —— 直播现场要的是可复现的绑定，不是 DNS 运气。
 *
 * 这里的判定是纯函数，能被单测直接证伪；`server.ts` 在真正 `listen()` 之前调用它，
 * 并在每个入站连接上再检查一次 `socket.remoteAddress`（纵深防御）。
 */
import { DEFAULT_PORTS, LOOPBACK_HOST } from "@live-layout/shared/server";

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
 * （「未配置」与「配错了」都必须是可读状态，见 bootstrap.ts 的同名不变量。）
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

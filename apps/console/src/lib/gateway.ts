/**
 * 网关 HTTP 侧的小工具（v2 补全）：把 `/status` 与 `/api/*` 只读端点接到本机层页面。
 *
 * - 地址从同一条端点解析链来（`?gw=` > `window.__LH_GATEWAY__`），与 WS 客户端同源：
 *   ws://host:port/ws → http://host:port；解析不到时退回同源 origin（网关静态托管 console 的情形）。
 * - 只做 GET；不建第二条 WS、不设定时器（REQ-8 同口径）。调用方自己决定何时刷新。
 * - 失败一律抛带原因码的 Error，由调用方渲染成页面上的「读取失败」而不是伪造读数。
 */
import { resolveGatewayUrl } from "@soforge/live-layout-stage/link/endpoint.ts";

/** 网关 HTTP 根地址（不带尾斜杠）；拿不到时返回 null（页面显示未连接） */
export function gatewayHttpBase(): string | null {
  const ws = resolveGatewayUrl(window.location.search, window.__LH_GATEWAY__);
  if (ws !== null) return ws.replace(/^ws/i, "http").replace(/\/ws$/, "");
  const origin = window.location.origin;
  if (/^https?:\/\//.test(origin) && origin !== "null") return origin;
  return null;
}

export interface GatewayError extends Error {
  code: string;
}

function gatewayError(code: string, message: string): GatewayError {
  const err = new Error(message) as GatewayError;
  err.code = code;
  return err;
}

/** GET 一个 JSON 端点；非 2xx 抛带 `code` 的错误（取响应体里的 error / message） */
export async function gatewayJson<T>(path: string): Promise<T> {
  const base = gatewayHttpBase();
  if (base === null) throw gatewayError("unconfigured", "未配置网关端点（缺少 ?gw= 或注入位）");
  let res: Response;
  try {
    res = await fetch(base + path, { headers: { Accept: "application/json" } });
  } catch {
    throw gatewayError("network", "连不上网关（请求未发出或连接被拒）");
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const rec = (body ?? {}) as Record<string, unknown>;
    const code = typeof rec["error"] === "string" ? rec["error"] : `http-${String(res.status)}`;
    const message = typeof rec["message"] === "string" ? rec["message"] : "";
    throw gatewayError(code, message === "" ? code : `${code}：${message}`);
  }
  return body as T;
}

/** `/status` 里本机层用得到的部分（其余键保持未知，调用方按需窄化） */
export interface GatewayStatus {
  source?: {
    kind?: string;
    available?: boolean;
    link?: { state?: string; kind?: string; degraded?: boolean; reasonCode?: string | null };
  };
  storage?: {
    enabled?: boolean;
    state?: string;
    driver?: string;
    written?: number;
    dropped?: number;
    writeErrors?: number;
  };
  rundown?: { items?: number; rev?: number; savedTs?: number | null };
  filter?: {
    exists?: boolean;
    rules?: number;
    skipped?: number;
    loadedTs?: number | null;
    detail?: string;
  };
  hub?: Record<string, unknown>;
}

export function fetchStatus(): Promise<GatewayStatus> {
  return gatewayJson<GatewayStatus>("/status");
}

export interface GatewayEventRow {
  id: number;
  sessionId: string;
  seq: number;
  ts: number;
  receivedAt: number;
  type: string;
  actor?: { openId?: string; uid?: number; nickname?: string };
  text?: string;
  payload?: Record<string, unknown>;
}

export interface GatewayEventsPage {
  ok: boolean;
  items?: GatewayEventRow[];
  nextCursor?: string | null;
}

export interface GatewayEventsCount {
  ok: boolean;
  total?: number;
  byType?: Record<string, number>;
}

export interface GatewaySessionRow {
  id: string;
  startedAt: number;
  endedAt: number | null;
  source: string;
}

export interface GatewaySessionsPage {
  ok: boolean;
  items?: GatewaySessionRow[];
}

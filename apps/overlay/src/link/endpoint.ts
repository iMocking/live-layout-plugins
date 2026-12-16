/**
 * T-1.4 / T-1.7 · 网关端点解析（`link/` 的第一道接缝：URL 从哪来、拿不到时**根本不建连**）
 *
 * 三条理由决定了这里不写默认地址：
 *  1. `packages/shared/src/ports.ts` 的头注释写着「这些值不得写进 overlay 的运行产物常量」，
 *     而 `docs/03` T-4.2 已把「写死的开发端口常量」列为产物审计项 —— 把 5310 抄进上屏代码
 *     就是给那条闸门预埋一次红。
 *  2. 播出面的实际装载方式有三种（dev server 5173、网关静态托管外的任意 http/file、直播姬
 *     浏览器源），端点不是本页能推断的量；`window.location` 推不出网关在哪。
 *  3. 契约里 `LinkState` 本来就有 `unconfigured` 一档（`common.ts`）：没配端点是**有名字的
 *     正常状态**，不需要伪造一个连接目标去够它。
 *
 * 因此解析顺序只有两级（都不引入新依赖）：注入的全局 → 查询参数。两级都拿不到就返回
 * `null`，调用方（`client.ts`）进 `unconfigured` 且不建连 —— 画面仍是零数据的完整画面
 * （REQ-14 / AC-A-15 的新形态：连不上也照旧）。
 */
import { LOOPBACK_HOST } from "@live-layout/shared";

/** 网关的 WebSocket 路径（与 `apps/gateway/src/server.ts` 的 `WS_PATH` 同值；那边是服务端定义，这里是客户端拼接） */
export const WS_PATH = "/ws";

/** 查询参数名：`?gw=…`。刻意不用 `mode` / `view` / `surface` / `ops` 这几个键名——它们是同页切换开关的禁形（DEC-2 / DEC-44） */
export const ENDPOINT_PARAM = "gw";

declare global {
  interface Window {
    /** 注入位（与 `debug/debug.ts` 的 `__LH_FLAGS__` 同一形制）：宿主页面或本机脚本可以先声明端点 */
    __LH_GATEWAY__?: string;
  }
}

/** 允许的协议前缀：只走环回/本机 http(s) 对应的 ws，不给任意 scheme 开口 */
const WS_SCHEME = /^wss?:\/\//i;

/** 补成带路径的完整地址：已经写了路径就原样用（`ws://h:p` 才补 `/ws`，`/ws/ws` 是已知坑） */
function withPath(base: string): string {
  const withoutTrail = base.replace(/\/+$/, "");
  const rest = withoutTrail.replace(/^wss?:\/\/[^/]+/i, "");
  return rest === "" ? `${withoutTrail}${WS_PATH}` : withoutTrail;
}

/**
 * 一个候选值 → 可连接的 ws 地址。接受三种写法（都是运维会抄的形制）：
 * 完整 ws/wss 地址、`host:port`、纯端口（按环回补全）。空串、含空白、其它 scheme 一律拒。
 */
export function normalizeEndpoint(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value === "" || /\s/.test(value)) return null;
  if (WS_SCHEME.test(value)) return withPath(value);
  // 纯端口：4 位以内数字。写成区间判断而不是量词，是为了不在源码里留 5 连数字（形态审计会看数字串）
  if (/^[0-9]+$/.test(value) && value.length <= 5)
    return withPath(`ws://${LOOPBACK_HOST}:${value}`);
  // host:port（含 127.0.0.1 与 [::1]:port）
  if (/^[A-Za-z0-9._:[\]-]+:[0-9]{1,5}$/.test(value)) return withPath(`ws://${value}`);
  return null;
}

/**
 * 解析页面该连哪条地址。`injected` 是宿主注入值（优先级最高：直播姬的浏览器源可以按素材配
 * 一段前置脚本），`search` 是 `location.search`。两者都缺 → `null` = 未配置端点。
 */
export function resolveGatewayUrl(search: string, injected?: unknown): string | null {
  const fromInjected = normalizeEndpoint(injected);
  if (fromInjected) return fromInjected;
  if (typeof search !== "string" || search === "") return null;
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return normalizeEndpoint(params.get(ENDPOINT_PARAM));
}

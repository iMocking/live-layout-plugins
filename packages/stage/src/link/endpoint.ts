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
 * 默认端点不来自本文件：宿主在 HTML 上写注入位（`apps/live/vite.config.ts` +
 * `gateway-inject.ts`，端口取自 `packages/shared/src/ports.ts`），这里只消费 `window.__LH_GATEWAY__`。
 * 因此解析顺序是两级，且**查询参数在前**（都不引入新依赖）：`?gw=` → 宿主注入的全局 → `null`。
 * 查询参数压过注入位是这条链的可用性判据：宿主一旦注入了默认端点（`apps/live/vite.config.ts`
 * 的注入位），「手写了 `?gw=` 却被静默忽略」就成了一个看不见的错连——运营以为在看 A 的数，
 * 画面连的是默认那台。反过来，注入位缺失时页面仍回到 `unconfigured`，本文件不编任何地址。
 * 拿不到可用端点就返回 `null`，调用方（`client.ts`）进 `unconfigured` 且不建连 —— 画面仍是
 * 零数据的完整画面（REQ-14 / AC-A-15 的新形态：连不上也照旧）。
 */
import { LOOPBACK_HOST } from "@soforge/live-layout-shared";

/** 网关的 WebSocket 路径（与 `internal/transport/ws.go` 的 `WSPath` 同值；那边是服务端定义，这里是客户端拼接，漂移由 `packages/stage/test/gateway-inject.test.mjs` 的 D2 按源文本对表） */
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

/**
 * 端口域检查：0 与 65535 以上都不是能连上的端口。形制与 `apps/live/gateway-inject.ts` 的
 * `gatewayPortFromEnv` 一致（那边是构建期回落默认端口，这里是运行期判「没配端点」）。
 */
function portInDomain(raw: string): boolean {
  const port = Number(raw);
  return port >= 1 && port <= 65535;
}

/** 补成带路径的完整地址：已经写了路径就原样用（`ws://h:p` 才补 `/ws`，`/ws/ws` 是已知坑） */
function withPath(base: string): string {
  const withoutTrail = base.replace(/\/+$/, "");
  const rest = withoutTrail.replace(/^wss?:\/\/[^/]+/i, "");
  return rest === "" ? `${withoutTrail}${WS_PATH}` : withoutTrail;
}

/**
 * 一个候选值 → 可连接的 ws 地址。接受三种写法（都是运维会抄的形制）：
 * 完整 ws/wss 地址、`host:port`、纯端口（按环回补全，且在端口域内）。
 * 空串、含空白、其它 scheme、越界端口一律拒（拒 = 返回 null = 不建连）。
 */
export function normalizeEndpoint(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value === "" || /\s/.test(value)) return null;
  if (WS_SCHEME.test(value)) return withPath(value);
  // 纯端口：1～5 位数字且落在端口域。写成区间判断而不是量词，是为了不在源码里留 5 连数字
  // （形态审计会看数字串）。域检查是这条谓词的第二半：`0` / `00` / `65536` 曾被按长度放行，
  // 于是脏值变成「连一条必然失败的地址」而不是「不连」——画面停在 unconfigured 才对（REQ-14）。
  if (/^[0-9]{1,5}$/.test(value) && portInDomain(value))
    return withPath(`ws://${LOOPBACK_HOST}:${value}`);
  // host:port（含 127.0.0.1 与 [::1]:port）
  if (/^[A-Za-z0-9._:[\]-]+:[0-9]{1,5}$/.test(value)) return withPath(`ws://${value}`);
  return null;
}

/**
 * 解析页面该连哪条地址。`search` 是 `location.search`，`injected` 是宿主注入值（默认端点）。
 * 优先级：查询参数 > 注入位 > `null`（未配置）。
 * 键 `gw` 一旦出现在查询串里就以它为准：值不可用也返回 `null`，**不**回落到注入位——
 * 写错的覆盖地址若静默连上默认那台，页面显示的读数就来自运营没打算看的网关，这比不连更坏。
 * 两者都缺 → `null` = 未配置端点（`client.ts` 不建连，画面停在零数据形态）。
 */
export function resolveGatewayUrl(search: string, injected?: unknown): string | null {
  if (typeof search === "string" && search !== "") {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    if (params.has(ENDPOINT_PARAM)) return normalizeEndpoint(params.get(ENDPOINT_PARAM));
  }
  return normalizeEndpoint(injected);
}

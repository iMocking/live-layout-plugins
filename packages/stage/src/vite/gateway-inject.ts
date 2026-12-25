/**
 * 第三棒 · 网关端点注入（**vite 配置侧**的纯函数，不进任何运行产物）
 *
 * 页面自己推不出网关在哪（`src/link/endpoint.ts` 文件头那三条理由），但**装页面的这台机器**知道：
 * `npm run dev` 与 `npm run build:live` 都在本机跑，端口表在 `packages/shared/src/ports.ts`
 * 已经有一份。所以这里由宿主（vite）在 HTML 上写注入位，运行时代码仍然一个端口字面都不写 ——
 * `packages/stage/test/link.test.mjs` 那条「overlay 运行面不含写死的开发端口常量」扫的是
 * `src/` 剥注释后的字面，本文件在 `src/` 之外，且端口取自共享表。
 *
 * 注入的是**完整地址**（含 `/ws`），与网关横幅 `ws:` 那一格逐字节同形制（`internal/transport/server.go`
 * 的 `Bound.WSUrl` 已含路径）：用户照横幅抄进直播姬浏览器源的串，和页面自己拿去建连的串，必须是同一个。
 * `/ws` 词尾与 `src/link/endpoint.ts` 的 `WS_PATH` 同值（那边运行期补全，这里配置期写全），
 * 漂移由 `packages/stage/test/gateway-inject.test.mjs` 那条「注入位与运行期解析闭环」按源文本
 * 对表机检（四处字面：Go 的 `internal/transport/ws.go` `WSPath` ↔ 契约件 `transport.paths.ws`
 * ↔ `endpoint.ts` ↔ 本文件；自 DEC-89 起网关侧真相只有 Go 一份）。
 *
 * 优先级不在这里定：注入位是**默认值**，运维手写的 `?gw=` 在 `resolveGatewayUrl` 里压过它。
 */
import { DEFAULT_PORTS, gatewayWsUrl } from "@soforge/live-layout-shared";

/** 注入位的全局名：与 `src/link/endpoint.ts` 的 `declare global` 同名，改名要两处一起改 */
export const GATEWAY_GLOBAL = "__LH_GATEWAY__";

/** 端口覆盖的通道：`npm run dev -- --gateway-port <n>` 由 `cmd/lh-dev` 转发到这个环境变量（键名经契约件 `launchers.envKeys` 对账） */
export const GATEWAY_PORT_ENV = "LH_GATEWAY_PORT";

/** 网关 WebSocket 路径（与 `internal/transport/ws.go` 的 `WSPath` 同值，理由见文件头） */
export const GATEWAY_WS_PATH = "/ws";

/**
 * 环境变量里的端口覆盖：只认纯数字且落在 1–65535。
 * 脏值回落到共享表而不是抛 —— 构建期为一枚写错的 env 炸掉整条 `npm run build`，
 * 代价大于「注入的是默认端口」；页面仍可靠 `?gw=` 覆盖，注入位从来不是唯一出口。
 */
export function gatewayPortFromEnv(env: Record<string, string | undefined>): number {
  const raw = env[GATEWAY_PORT_ENV];
  if (typeof raw !== "string") return DEFAULT_PORTS.gateway;
  const value = raw.trim();
  if (!/^[0-9]+$/.test(value)) return DEFAULT_PORTS.gateway;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : DEFAULT_PORTS.gateway;
}

export interface GatewayInjection {
  port: number;
  /** 注入的完整地址（含路径），与网关横幅 `ws:` 同形制 */
  endpoint: string;
  /** 要写进 HTML 的那一行：经典脚本、单行、不含换行 */
  tag: string;
}

/**
 * 组装注入行。各 HTML 入口共用同一个值（主页 / 探针 / 本机层 / 主题预览 / 编辑器连的是同一个网关）。
 * 值经 `JSON.stringify` 转义：这里只有本机端口，但注入语句的形制应当与「将来值可能来自外部」一致。
 */
export function gatewayInjection(env: Record<string, string | undefined>): GatewayInjection {
  const port = gatewayPortFromEnv(env);
  const endpoint = `${gatewayWsUrl(port)}${GATEWAY_WS_PATH}`;
  const tag = `<script>window.${GATEWAY_GLOBAL}=${JSON.stringify(endpoint)};</script>`;
  return { port, endpoint, tag };
}

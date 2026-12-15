/**
 * 本机端点与端口（docs/02 §6 `transport`）
 *
 * 端口只在这里声明一次，配置、doctor、dev 脚本都从本表取值。
 * 注意：这些值不得写进 overlay 的运行产物常量（T-4.2 的纯净性扫描关心这一点）。
 */
export const DEFAULT_PORTS = Object.freeze({
  /** 网关本地 WebSocket（DEC-18：只绑环回地址） */
  gateway: 5310,
  /** Vite 开发服务器：直播姬「素材 → 浏览器」填这个地址（docs/02 §1 图） */
  devServer: 5173,
});

export const LOOPBACK_HOST = "127.0.0.1";

export function gatewayWsUrl(port: number = DEFAULT_PORTS.gateway): string {
  return `ws://${LOOPBACK_HOST}:${port}`;
}

export function devServerUrl(port: number = DEFAULT_PORTS.devServer): string {
  return `http://${LOOPBACK_HOST}:${port}`;
}

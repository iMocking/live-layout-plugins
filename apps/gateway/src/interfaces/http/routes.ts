/**
 * 路由字面量（DDD 分层批自 `apps/gateway/src/server.ts` 拆出，逐值原样）
 *
 * 四条路径是**同一份来源**：HTTP 面（`/status`、`/status/stream`、`/logs/export`、索引页与
 * 404 的 `known` 列表）与 WS 面（upgrade 只认 `/ws`）都从这里取值，装配层的 `handle.bound.wsUrl`
 * 与 `main.ts` 的横幅也用同一枚 `WS_PATH`——原来它们同处一个文件，拆开后必须留下单一来源，
 * 否则「横幅少拼一段路径」那类缺陷（`main.ts` 的 `serveBanner` 注释记过一次）会重新有生长空间。
 */

/** WebSocket 端点（overlay / ops 都连这一条） */
export const WS_PATH = "/ws";
export const STATUS_PATH = "/status";
export const STATUS_STREAM_PATH = "/status/stream";
export const LOG_EXPORT_PATH = "/logs/export";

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

/**
 * 只读查询面（§5.9 / DEC-87 / DEC-111）。三枚常量的**顺序**即契约 `storage.api.paths` 的顺序，
 * 也是 404 响应里 `known` 的追加序——Go 侧 `APIPaths()` 是同一份来源，两侧靠顺序对账。
 */
export const EVENTS_PATH = "/api/events";
export const EVENTS_COUNT_PATH = "/api/events/count";
export const SESSIONS_PATH = "/api/sessions";
export const API_PATHS = [EVENTS_PATH, EVENTS_COUNT_PATH, SESSIONS_PATH] as const;

/**
 * `/api` 前缀的判定（对位 Go `isAPIPath`：`path == "/api" || strings.HasPrefix(path, "/api/")`）。
 *
 * 这条判定在路由里**排在** 404 之前：命中前缀就整枝交给 `events-api.ts`，落不到三枚路径才兜底
 * 404——`/api/events/`（多一个斜杠）因此与 Go 同样落进兜底而不是被当成子路径。
 *
 * 与 Go 的一处**顺序**差异是刻意保留的（DEC-111 登记）：Go 把 `/api/*` 单独提到通用检查前面，
 * 在那一支里先查环回、后查方法；本侧方法检查在前、环回检查在后，两支共用。四种结果仍逐字一致：
 * 非环回一律 403 `loopback-only`（405 分支里也先跑一遍 `denyNonLoopback`），非 GET 一律 405，
 * 库未就绪一律 503 —— 所以不必为了形制相同而把两支拆成两套判定。
 */
export function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

/** 404 的 `known` 清单（与契约 `transport.http.notFoundKnown` 同序：四条既有 + 索引页 + WS + 三枚 /api/*） */
export const NOT_FOUND_KNOWN: string[] = [
  "/",
  STATUS_PATH,
  STATUS_STREAM_PATH,
  LOG_EXPORT_PATH,
  `${WS_PATH} (websocket)`,
  ...API_PATHS,
];

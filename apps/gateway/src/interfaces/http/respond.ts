/**
 * HTTP 响应写出（DDD 分层批自 `interfaces/http/http-face.ts` 原样挪出这两个函数）
 *
 * 挪出的唯一理由是**依赖方向**：`/api/*` 的查询面（`events-api.ts`）与状态面都要回 JSON，
 * 若继续从 `http-face.ts` 取 `writeJson`，`http-face` 引 `events-api`（分派）而 `events-api`
 * 引 `http-face`（写响应）就构成一条环，`scripts/lint.mjs` 的 `gateway-ddd-layers` R4 当场判红。
 * 把「怎么回」抽成一份、两边各自引它，比在两侧各写一遍 `writeHead` 更省事，也不产生新方向。
 *
 * 两条不变量随函数一起搬过来，逐字未改：
 *  1. JSON 体一律 `null, 2` 缩进并以换行收尾（本机 curl 可读是第一目的，Go 侧同形制）；
 *  2. `content-length` 按 **utf-8 字节数**算，不按 JS 字符数——中文消息按字符数会短一截，
 *     客户端据此截断响应。
 */
import type { ServerResponse } from "node:http";

export function writeJson(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text, "utf8"),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(`${text}\n`);
}

export function writeText(res: ServerResponse, code: number, body: string): void {
  res.writeHead(code, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
    "cache-control": "no-store",
  });
  res.end(body);
}

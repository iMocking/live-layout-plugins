/**
 * 只读查询形制（Node 载体移植；判据 §5.9，对位 Go 件 `internal/eventstore/api.go`
 * 的 `applyFilters` / `QueryEvents` / `CountEvents` / `ListSessions` / `eventItem`）
 *
 * 本件只做「SQL + 响应形状」，**不做参数校验**（那是 `interfaces/http/events-api.ts` 的事），
 * 也不做准入判定。分层的理由是判据本身：Go 侧 `transport` 通过 `EventQuery` 窄接口
 * 调本层，两侧因此可以对同一份 sqlite 文件给出逐字相同的响应体——下面每处「照抄」的
 * 位置都写明了对应的 Go 行，任何一处改序都会让两侧读同一份库时给出不同答案。
 *
 * 三处容易被写错、且写错后测试仍可能绿的形制：
 *  1. `before` 是 **`id < ?`**（游标分页），不是 `ts < ?`——写错后「翻第二页」在时间序上
 *     仍然像在工作，只有同一毫秒写入多行时才漏行或重复；
 *  2. `nextCursor` 只在**整页满**（`rows.length === limit && limit > 0`）时给值，否则是
 *     JSON `null`（**不是**省略键，也不是空串——Go 是 `contract.Null()`）；
 *  3. `byType` 的 11 枚键在 GROUP BY **之前**就全部置 0，所以「0 也写」，
 *     而 `total` 取分组行的求和（库里若有历史脏类型，它进 `total` 但不进 `byType`，与 Go 同档）。
 */
import type { DatabaseSync } from "node:sqlite";
import { EVENT_TYPES } from "@soforge/live-layout-shared/server";

/** events 两个端点的共同过滤条件（`limit` / `before` 只在 `queryEvents` 生效，与 Go 同） */
export interface EventFilters {
  session?: string;
  /** `null` = 不带 `type` 参数（不筛类型）；`[]` 在本层同样等价于不筛 */
  types?: string[] | null;
  actor?: string;
  since?: number | null;
  until?: number | null;
}

interface Where {
  sql: string;
  args: (number | string)[];
}

/** 对位 Go `applyFilters`（顺序即拼 WHERE 的顺序，全部 AND 连接） */
function filterWhere(filters: EventFilters): Where {
  const parts: string[] = [];
  const args: (number | string)[] = [];
  const types = filters.types ?? [];
  if (filters.session) {
    parts.push("session_id = ?");
    args.push(filters.session);
  }
  if (types.length > 0) {
    parts.push(`type IN (${types.map(() => "?").join(",")})`);
    args.push(...types);
  }
  if (filters.actor) {
    parts.push("actor_open_id = ?");
    args.push(filters.actor);
  }
  if (filters.since !== null && filters.since !== undefined) {
    parts.push("ts >= ?");
    args.push(filters.since);
  }
  if (filters.until !== null && filters.until !== undefined) {
    parts.push("ts <= ?");
    args.push(filters.until);
  }
  return { sql: parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "", args };
}

const EVENT_COLUMNS = `"id", "session_id", "seq", "ts", "received_at", "type", "actor_open_id", "actor_uid", "actor_nickname", "text", "payload"`;

/** sqlite 回来的行（`node:sqlite` 给的是无原型对象，故这里只按列名取值再重塑） */
type EventRecord = Record<string, unknown>;

/**
 * 一行 → 响应项（键序 = Go `eventItem` 的 `contract.ObjectOf` 写入序）。
 *
 * `actor.uid` / `actor.nickname` 是**条件键**：无 uid 的行不写这枚键（`null` 也不行——
 * 前端据此区分「匿名事件」与「有身份但昵称未知」）。`payload` 存的是 JSON 文本，
 * 出网前解析回对象；解析失败退化为空对象（Go 同档，`contract.Parse` 报错即 `NewObject()`）。
 */
export function eventItem(row: EventRecord): Record<string, unknown> {
  const actor: Record<string, unknown> = { openId: String(row.actor_open_id ?? "") };
  const uid = row.actor_uid;
  if (typeof uid === "number" && Number.isFinite(uid)) actor.uid = uid;
  const nickname = row.actor_nickname;
  if (typeof nickname === "string" && nickname !== "") actor.nickname = nickname;
  let payload: unknown = {};
  try {
    const parsed = JSON.parse(String(row.payload ?? "{}"));
    if (parsed !== null && parsed !== undefined) payload = parsed;
  } catch {
    payload = {};
  }
  return {
    id: Number(row.id),
    sessionId: String(row.session_id ?? ""),
    seq: Number(row.seq),
    ts: Number(row.ts),
    receivedAt: Number(row.received_at),
    type: String(row.type ?? ""),
    actor,
    text: String(row.text ?? ""),
    payload,
  };
}

/** 一页事件（`ORDER BY id DESC`；对位 Go `QueryEvents`） */
export function queryEvents(
  db: DatabaseSync,
  limit: number,
  before: number | null,
  filters: EventFilters,
): { ok: true; items: Record<string, unknown>[]; nextCursor: string | null } {
  const where = filterWhere(filters);
  let sql = `SELECT ${EVENT_COLUMNS} FROM events${where.sql}`;
  const args = [...where.args];
  if (before !== null && before !== undefined) {
    sql += `${where.sql ? " AND" : " WHERE"} id < ?`;
    args.push(before);
  }
  sql += " ORDER BY id DESC LIMIT ?";
  args.push(limit);
  const rows = db.prepare(sql).all(...args) as EventRecord[];
  const items = rows.map(eventItem);
  const last = rows[rows.length - 1];
  const nextCursor =
    rows.length === limit && rows.length > 0 && last ? String(Number(last.id)) : null;
  return { ok: true, items, nextCursor };
}

/** 同过滤条件下的总数与 11 型分布（对位 Go `CountEvents`，不含 `before`） */
export function countEvents(
  db: DatabaseSync,
  filters: EventFilters,
): { ok: true; total: number; byType: Record<string, number> } {
  const byType: Record<string, number> = {};
  for (const type of EVENT_TYPES as readonly string[]) byType[type] = 0;
  const where = filterWhere(filters);
  const rows = db
    .prepare(`SELECT "type" AS type, COUNT(*) AS count FROM events${where.sql} GROUP BY "type"`)
    .all(...where.args) as { type: string; count: number }[];
  let total = 0;
  for (const row of rows) {
    byType[String(row.type)] = Number(row.count);
    total += Number(row.count);
  }
  return { ok: true, total, byType };
}

/** 最近会话（`ORDER BY started_at DESC, id DESC`；对位 Go `ListSessions`） */
export function listSessions(
  db: DatabaseSync,
  limit: number,
): { ok: true; items: Record<string, unknown>[] } {
  const rows = db
    .prepare(
      `SELECT "id", "started_at", "ended_at", "source" FROM sessions ORDER BY started_at DESC, id DESC LIMIT ?`,
    )
    .all(limit) as EventRecord[];
  return {
    ok: true,
    items: rows.map((row) => ({
      id: String(row.id ?? ""),
      startedAt: Number(row.started_at),
      endedAt: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
      source: String(row.source ?? ""),
    })),
  };
}

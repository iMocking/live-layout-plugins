/**
 * `/api/*` 只读查询面（Node 载体移植；判据 §5.9 / §5.10 / DEC-87，对位 Go 件
 * `internal/transport/api.go` 的 `handleAPI` / `admitAPIOrigin` / `apiStorageReady` /
 * 四枚 `parse*` 与三枚 `handle*API`）
 *
 * 三条**判据级**的形制，逐条是从 Go 源码抄下来的，改任何一条都会让两侧对同一请求给不同答案：
 *  1. **顺序**：来源准入 → 路径分派 → 存储就绪闸门 → 参数集校验（未知 / 重复）→ 逐参数校验 → 查询。
 *     所以「落库没开」时非法参数报的是 503 而不是 400，「未知参数」永远先于「limit 越界」；
 *     这条顺序在本文件里是唯一可读的判据，三枚 handler 因此长得一样但**不合并**。
 *  2. **失败闭源**（§5.10）：带 `Origin` 就必须命中白名单，否则 403 且**不回显任何库内数据**；
 *     没有 `Origin` 头 = 不是浏览器 → 放行（同 `configWriteAllowed` 的理由，见 loopback.ts）；
 *     放行只回 `Access-Control-Allow-Origin` + `Vary: Origin`，**不发** `Allow-Credentials`。
 *  3. **错误体逐字**：`bad-params` 带 `param` 与中文 `message`，`query-failed` 只带 `error`
 *     （库内部错误细节**不进响应体**，只进日志——SQL 失败信息可能带着表名列名）。
 *
 * 本层不写 SQL：响应形状在 `infrastructure/persistence/eventstore-query.ts`。
 * 存储是否可用只读 `store.status()` 的 `state`——`degraded` 与 `ready` 同样放行，
 * 因为「写过一些行、后来写失败」的库仍然读得出那批行。
 *
 * 下面四枚 `parse*` 的返回值约定：**`undefined` = 校验失败（响应已写完，调用方直接 return）**，
 * **`null` = 参数缺席**；`parseLimit` 没有缺席态（缺席即取默认值），故只返回 `number | undefined`。
 * 用 `undefined` 而不是抛异常，是因为 Go 侧那套 `(v, ok)` 返回在 TS 里没有多返回值可用。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { EVENT_TYPES } from "@soforge/live-layout-shared/server";
import type { GatewayContext } from "../../application/gateway/gateway-state.js";
import { configWriteOrigins } from "../../domain/policy/loopback.js";
import type { EventStore, StorageStatus } from "../../infrastructure/persistence/eventstore.js";
import { disabledStorageStatus } from "../../infrastructure/persistence/eventstore.js";
import type { EventFilters } from "../../infrastructure/persistence/eventstore-query.js";
import { writeJson } from "./respond.js";
import { EVENTS_COUNT_PATH, EVENTS_PATH, NOT_FOUND_KNOWN, SESSIONS_PATH } from "./routes.js";

/** 分页限额（契约 `storage.api.limits` 的单一来源；Go 侧同名常量在 api.go:38-45） */
export const EVENTS_LIMIT_DEFAULT = 50;
export const EVENTS_LIMIT_MIN = 1;
export const EVENTS_LIMIT_MAX = 200;
export const SESSIONS_LIMIT_DEFAULT = 20;
export const SESSIONS_LIMIT_MIN = 1;
export const SESSIONS_LIMIT_MAX = 100;

/** 三端点的允许参数集（对位各 `handle*API` 传给 `parseQueryParams` 的那份；顺序不参与判定） */
const EVENTS_PARAMS = ["limit", "before", "session", "type", "actor", "since", "until"] as const;
const COUNT_PARAMS = ["session", "type", "actor", "since", "until"] as const;
const SESSIONS_PARAMS = ["limit"] as const;

/**
 * `/status.storage` 与就绪闸门共用的快照。
 *
 * 未接库（`persist.enabled=false`，组合根因此不调构造）与「接了但配置关闭」在这里同形制，
 * 与 Go 的 `disabledStorageStatus()` 一致——状态面的消费方不需要区分这两件事（§5.8）。
 */
export function storageStatus(ctx: GatewayContext): StorageStatus {
  const store = ctx.store;
  if (store) {
    const status = store.status();
    if (status) return status;
  }
  return disabledStorageStatus();
}

/** 对位 Go `admitAPIOrigin`：返回 false 时响应已写完，调用方必须立刻返回 */
function admitApiOrigin(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): boolean {
  const header = req.headers.origin;
  if (header === undefined) return true; // 无 Origin = 非浏览器客户端（本机脚本 / 测试直连）
  // 同名头出现多次时 Node 会把两值并成一个字符串（或数组）；两种形状都命中不了白名单，
  // 于是与 Go 一样 fail closed（Go 只在 `len(vals) == 1` 时取值，否则按空串拒）
  const origin = typeof header === "string" ? header : "";
  const allowed =
    origin !== "" && configWriteOrigins(ctx.served.port, ctx.served.host).includes(origin);
  if (!allowed) {
    ctx.logger.warn("transport.http", "API 来源不在白名单，已拒绝", { path: req.url ?? "" });
    writeJson(res, 403, {
      ok: false,
      error: "origin-not-allowed",
      message: "来源不在允许的白名单内（CORS 只放行本机 console 与网关源）",
    });
    return false;
  }
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.appendHeader("Vary", "Origin");
  return true;
}

/** 对位 Go `apiStorageReady`：`disabled` / `unavailable` 两态各自 503，键序逐字对齐 */
function apiStorageReady(ctx: GatewayContext, res: ServerResponse): boolean {
  const status = storageStatus(ctx);
  if (status.state === "disabled") {
    writeJson(res, 503, {
      ok: false,
      error: "storage-disabled",
      message: "数据落库未开启（config/config.local.yaml 的 persist.enabled）",
    });
    return false;
  }
  if (status.state === "unavailable") {
    writeJson(res, 503, {
      ok: false,
      error: "storage-unavailable",
      reasonCode: status.reasonCode ?? null,
    });
    return false;
  }
  return true;
}

function badParams(res: ServerResponse, param: string, message: string): void {
  writeJson(res, 400, { ok: false, error: "bad-params", param, message });
}

/**
 * 取查询串原文：对位 Go 的 `r.URL.RawQuery`——第一个 `?` 之后的**全部**内容。
 *
 * 不用 `split("?")[1]`：那样会把 `/api/events?actor=1?2` 里 `?` 之后的部分**丢掉**，
 * 而 Go 那边它属于 `actor` 的值（`?` 在查询串里是合法字符）。少一个 `?` 就是一段
 * 悄悄蒸发的过滤条件，读出来的行数与调用方以为的要差一笔。
 */
function rawQuery(req: IncomingMessage): string {
  const url = req.url ?? "";
  const at = url.indexOf("?");
  return at < 0 ? "" : url.slice(at + 1);
}

/**
 * 查询串解析（对位 Go `url.ParseQuery` 的三条行为，不是 `URLSearchParams` 的宽松近似）：
 *  1. **任何**裸 `;` 都报错（Go 1.17 起 `invalid semicolon separator in query`；Go 只在
 *     **未解码**的分量上查它，所以值里的 `%3B` 照常接受）；
 *  2. 百分号转义非法即报错——`URLSearchParams` 会把 `%zz` 原样留下，于是两侧对同一请求
 *     会给出「400 查询串无法解析」与「按未知参数处理」两种不同答案；
 *  3. 同名多次出现留成数组，供下面的「参数重复」判定使用。
 *
 * 空键按 Go 的处理：`=?` 这种键为空的成员，Go 会收下（键是空串），随后在
 * `parseQueryParams` 里被判「未知参数」；本侧同样不提前丢弃，以免少报一次 400。
 * 只有**整段为空**的分量（`a=1&&b=2` 中间那段）与 Go 一样跳过。
 *
 * 一处**已知差异**（不改，登记在 DEC-111）：Go 遍历的是 `map[string][]string`，
 * 「未知参数」与「参数重复」同时存在时先报哪一枚是**随机**的；本侧用 `Map` 保持查询串
 * 出现序，于是同名冲突（重复）先于后出现的陌生键（未知）。同一条请求两侧因此可能给出
 * 不同的 `param`，但状态码同为 400、且都拒绝执行查询——不影响 §5.10 的失败闭源语义。
 */
type QueryValues = Map<string, string[]>;

function unescapeComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

function parseQuery(raw: string): QueryValues | null {
  const values: QueryValues = new Map();
  if (raw === "") return values;
  if (raw.includes(";")) return null;
  for (const part of raw.split("&")) {
    if (part === "") continue;
    const at = part.indexOf("=");
    const key = unescapeComponent(at < 0 ? part : part.slice(0, at));
    const value = unescapeComponent(at < 0 ? "" : part.slice(at + 1));
    if (key === null || value === null) return null;
    const bucket = values.get(key);
    if (bucket) bucket.push(value);
    else values.set(key, [value]);
  }
  return values;
}

/** 对位 Go `parseQueryParams`：未知参数与重复参数都是 400，且 `param` 带上参数名 */
function parseAllowedParams(
  res: ServerResponse,
  raw: string,
  allowed: readonly string[],
): QueryValues | undefined {
  const values = parseQuery(raw);
  if (values === null) {
    badParams(res, "", "查询串无法解析");
    return undefined;
  }
  for (const [name, vals] of values) {
    if (!allowed.includes(name)) {
      badParams(res, name, `未知参数 ${name}`);
      return undefined;
    }
    if (vals.length !== 1) {
      badParams(res, name, `参数重复 ${name}`);
      return undefined;
    }
  }
  return values;
}

const INT_RE = /^-?\d+$/;
const UINT_RE = /^\d+$/;

const first = (values: QueryValues, name: string): string | undefined => values.get(name)?.[0];

/** 对位 Go `parseLimit`（`strconv.Atoi` 的接受集：可选负号 + 纯数字，不接受 "50.0" / "+5"） */
function parseLimit(
  res: ServerResponse,
  values: QueryValues,
  def: number,
  min: number,
  max: number,
): number | undefined {
  const raw = first(values, "limit");
  if (raw === undefined) return def;
  const n = INT_RE.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    badParams(res, "limit", `limit 必须是 ${min}..${max} 的整数`);
    return undefined;
  }
  return n;
}

/**
 * 对位 Go `parseBefore`（`ParseUint` + 拒绝 0）。游标筛的是 **`id <`**，不是时间。
 *
 * 一处**刻意收窄**：Go 收 uint64，本侧超过 `Number.MAX_SAFE_INTEGER` 的值按上限处理。
 * `events.id` 是 sqlite 的 INTEGER 自增主键，两侧都长不到 2^53，这条差异因此不可达；
 * 写出来是为了让「为什么这里多一行 clamp」在评审时不用猜。
 */
function parseBefore(res: ServerResponse, values: QueryValues): number | null | undefined {
  const raw = first(values, "before");
  if (raw === undefined) return null;
  const n = UINT_RE.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n === 0) {
    badParams(res, "before", "before 必须是正整数游标（上一页最后一条 id）");
    return undefined;
  }
  return Math.min(Math.trunc(n), Number.MAX_SAFE_INTEGER);
}

/** 对位 Go `parseMs`：非负整数毫秒（`since` / `until` 共用一枚，错误文案带参数名） */
function parseMs(
  res: ServerResponse,
  values: QueryValues,
  name: string,
): number | null | undefined {
  const raw = first(values, name);
  if (raw === undefined) return null;
  const n = INT_RE.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    badParams(res, name, `${name} 必须是非负整数毫秒时间戳`);
    return undefined;
  }
  return n;
}

/**
 * 对位 Go `parseTypes`：逗号分隔的 11 型子集。空串即错——`type=` 与「不带 `type`」
 * 是两件事（前者是「只要没有类型的事件」这种无意义请求，后者才是不筛类型）。
 */
function parseTypes(res: ServerResponse, values: QueryValues): string[] | null | undefined {
  const raw = first(values, "type");
  if (raw === undefined) return null;
  if (raw === "") {
    badParams(res, "type", "type 必须是 11 型事件的逗号分隔子集");
    return undefined;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    if (!(EVENT_TYPES as readonly string[]).includes(part)) {
      badParams(res, "type", `未知事件类型 ${part}`);
      return undefined;
    }
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

/** 对位 Go `eventFilters`（`session` / `actor` 原样取用——它们是精确匹配值，不做形状校验） */
function eventFilters(res: ServerResponse, values: QueryValues): EventFilters | undefined {
  const types = parseTypes(res, values);
  if (types === undefined) return undefined;
  const since = parseMs(res, values, "since");
  if (since === undefined) return undefined;
  const until = parseMs(res, values, "until");
  if (until === undefined) return undefined;
  return {
    session: first(values, "session") ?? "",
    types,
    actor: first(values, "actor") ?? "",
    since,
    until,
  };
}

/** 库内部错误：只回 `query-failed`，细节进日志（对位 Go 的 `err != nil` 分支） */
function queryFailed(ctx: GatewayContext, res: ServerResponse, path: string, error: unknown): void {
  ctx.logger.warn("transport.http", "事件查询失败", {
    path,
    detail: error instanceof Error ? error.message : String(error),
  });
  writeJson(res, 500, { ok: false, error: "query-failed" });
}

/**
 * 执行一次查询并回 200。
 *
 * `store === null` 的分支正常不可达（没接库时 `apiStorageReady` 已经 503 掉了），留着是
 * 对位 Go 的 `if s.query == nil { 500 }`：那侧的 sink 与 query 是两个独立注入位，
 * 只注其一是可能的装配错误，本侧同源注入但同样不该静默返回空页。
 */
function execute<T>(
  ctx: GatewayContext,
  res: ServerResponse,
  path: string,
  run: (store: EventStore) => T,
): void {
  const store = ctx.store;
  if (!store) {
    queryFailed(ctx, res, path, new Error("query interface not attached"));
    return;
  }
  try {
    writeJson(res, 200, run(store));
  } catch (error) {
    queryFailed(ctx, res, path, error);
  }
}

function handleEvents(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): void {
  if (!apiStorageReady(ctx, res)) return;
  const values = parseAllowedParams(res, rawQuery(req), EVENTS_PARAMS);
  if (values === undefined) return;
  const limit = parseLimit(res, values, EVENTS_LIMIT_DEFAULT, EVENTS_LIMIT_MIN, EVENTS_LIMIT_MAX);
  if (limit === undefined) return;
  const before = parseBefore(res, values);
  if (before === undefined) return;
  const filters = eventFilters(res, values);
  if (filters === undefined) return;
  execute(ctx, res, EVENTS_PATH, (store) => store.queryEvents(limit, before, filters));
}

function handleEventsCount(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): void {
  if (!apiStorageReady(ctx, res)) return;
  const values = parseAllowedParams(res, rawQuery(req), COUNT_PARAMS);
  if (values === undefined) return;
  const filters = eventFilters(res, values);
  if (filters === undefined) return;
  execute(ctx, res, EVENTS_COUNT_PATH, (store) => store.countEvents(filters));
}

function handleSessions(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): void {
  if (!apiStorageReady(ctx, res)) return;
  const values = parseAllowedParams(res, rawQuery(req), SESSIONS_PARAMS);
  if (values === undefined) return;
  const limit = parseLimit(
    res,
    values,
    SESSIONS_LIMIT_DEFAULT,
    SESSIONS_LIMIT_MIN,
    SESSIONS_LIMIT_MAX,
  );
  if (limit === undefined) return;
  execute(ctx, res, SESSIONS_PATH, (store) => store.listSessions(limit));
}

/** 对位 Go `handleAPI` 的分派 + 兜底 404（`/api/events/` 这类子路径落进兜底，与 Go 同档） */
export function handleApiRequest(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  if (!admitApiOrigin(ctx, req, res)) return;
  if (path === EVENTS_PATH) return handleEvents(ctx, req, res);
  if (path === EVENTS_COUNT_PATH) return handleEventsCount(ctx, req, res);
  if (path === SESSIONS_PATH) return handleSessions(ctx, req, res);
  writeJson(res, 404, {
    ok: false,
    error: "not-found",
    message: `未知路径 ${path}`,
    known: [...NOT_FOUND_KNOWN],
  });
}

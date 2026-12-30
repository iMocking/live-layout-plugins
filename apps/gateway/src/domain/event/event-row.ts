/**
 * 事件信封 → events 表的一行（Node 载体移植；判据 DEC-87 / REQ-57 / §5.7，
 * 对位 Go 件 `internal/eventstore/sink.go` 的 `rowFromEnvelope` 与 `models.go` 的行形制）
 *
 * 本件**无 IO**，因此按 DEC-109 的分层落在 domain：它是「一条契约事件如何变成本机行」
 * 的纯判定，`infrastructure/persistence/eventstore.ts` 只负责把行写进 sqlite。
 *
 * 三条与 Go 逐字对齐的形制（改任何一条都会让两侧读同一份库时给出不同答案）：
 *  1. 时间一律整数毫秒（`ts` 来自信封、`receivedAt` 来自注入时钟，两者不同源，
 *     这是 §5.4 用来回答「延迟多久」的那一对）；
 *  2. `payload` 存**信封载荷原文的 JSON 文本**，不是行的其它列拼出来的近似值；
 *  3. `text` 的统一规则是「`payload.text` 非空字符串取它，否则 `event.guard` 取 `tier`，
 *     其余空串」——第三档不是遗漏，弹幕之外的类型本来就没有一个「文本」字段。
 */
import type { Envelope } from "@soforge/live-layout-shared/server";
import { EVENT_TYPES } from "@soforge/live-layout-shared/server";

/** events 表的一行（列名 = 本字段名的 snake_case 形，见 `eventstore.ts` 的 DDL 注释） */
export interface EventRow {
  /** 自增主键；写入时留空，读回时带上（`nextCursor` 用它） */
  id?: number;
  sessionId: string;
  seq: number;
  ts: number;
  receivedAt: number;
  type: string;
  actorOpenId: string;
  /** 无 uid 时为 null（**不是** 0——0 是一个合法的旧值，会让匿名事件与真 uid 0 混淆） */
  actorUid: number | null;
  actorNickname: string;
  text: string;
  payload: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * 数值安全转整数：非有限数（NaN / Infinity）、非数值一律 0。
 * 对位 Go 的 `int64FromValue`——它同样不报错，因为「信封里 seq 是字符串」这种
 * 上游畸形属于**记账**问题而不是拒绝理由（行还是要落，否则丢的是整条事件）。
 */
export function safeInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0;
}

/** 事件型是否属于契约的 11 型（非事件型一律不落库） */
export function isPersistEventType(type: string): boolean {
  return (EVENT_TYPES as readonly string[]).includes(type);
}

/** `text` 的统一规则（见文件头第 3 条） */
export function textFor(type: string, payload: Record<string, unknown>): string {
  const text = payload.text;
  if (typeof text === "string" && text !== "") return text;
  if (type === "event.guard") {
    const tier = payload.tier;
    if (typeof tier === "string") return tier;
  }
  return "";
}

/**
 * 把一条事件信封拍成行；载荷不是对象时返回 null（调用方**静默忽略**，不计 `dropped`——
 * 与 Go 同档：`dropped` 只回答「队列背压丢了多少」，混进畸形会让那枚读数失去意义）。
 *
 * `sessionId` 不在这里盖：它由存储层在入队时刻现取当前会话（换会话与入队并发，
 * 盖早了会把旧会话的行写进新会话）。
 */
export function rowFromEnvelope(
  envelope: Envelope | Record<string, unknown> | null | undefined,
  receivedAt: number,
): Omit<EventRow, "sessionId"> | null {
  if (!isRecord(envelope)) return null;
  const type = envelope.type;
  if (typeof type !== "string" || !isPersistEventType(type)) return null;
  const payload = envelope.payload;
  if (!isRecord(payload)) return null;
  const row: Omit<EventRow, "sessionId"> = {
    seq: safeInt(envelope.seq),
    ts: safeInt(envelope.ts),
    receivedAt,
    type,
    actorOpenId: "",
    actorUid: null,
    actorNickname: "",
    text: textFor(type, payload),
    payload: JSON.stringify(payload),
  };
  const actor = payload.actor;
  if (isRecord(actor)) {
    if (typeof actor.openId === "string") row.actorOpenId = actor.openId;
    if (typeof actor.uid === "number" && Number.isFinite(actor.uid)) {
      row.actorUid = Math.trunc(actor.uid);
    }
    if (typeof actor.nickname === "string") row.actorNickname = actor.nickname;
  }
  return row;
}

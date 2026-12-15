/**
 * 归一化事件与主体标识（docs/02 §3.2 / §3.1 控制类消息，REQ-9 / REQ-19 / REQ-35 / DEC-18 / DEC-25）
 *
 * `Normalized` 联合与 docs/02 §3.2 逐条对应（含 `chat.cmd`、`metric.extended`）。
 * docs/02 §3.1 把 `session.*` / `link.status` / `config.apply` / `action.pin` 定义为
 * 「控制类消息（不属于事件，但走同一连接）」，因此它们在这里是并列的 `ControlMessage` 联合，
 * 两者共同构成线上消息全集 `WireMessage`。
 */
import { isSourceKind, type LinkStatus, type SourceKind, type ViewKind } from "./common.js";
import { isMetricKey, type MetricMap, type MetricValue } from "./metrics.js";

/**
 * 主体标识：`openId` 为规范字段，`uid` 为可选兼容位（REQ-35 / DEC-25）。
 * 名单匹配与去重优先用 `openId`，不得因为缺 `uid` 而失败。
 */
export interface Actor {
  openId: string;
  uid?: number;
  nickname?: string;
  face?: string;
}

/** docs/02 §3.2 的归一化事件联合类型 */
export type Normalized =
  | { t: "event.guard"; actor: Actor; tier: string; months?: number; text?: string }
  | { t: "event.gift"; actor: Actor; giftName: string; coinValue: number; count: number }
  | { t: "event.follow"; actor: Actor }
  | { t: "event.sc"; actor: Actor; amount: number; text: string }
  | { t: "chat.raw"; actor: Actor; text: string; origin: "open" | "unofficial" }
  | { t: "chat.cmd"; actor: Actor; text: string }
  | { t: "enter.note"; actor: Actor }
  | { t: "metric.like"; total: number }
  | { t: "metric.live"; state: "started" | "ended" }
  | { t: "metric.extended"; key: "watched" | "online" | "fans"; value: number }
  | { t: "pin.ask"; actor: Actor; text: string; refId: string };

export const EVENT_TYPES = [
  "event.guard",
  "event.gift",
  "event.follow",
  "event.sc",
  "chat.raw",
  "chat.cmd",
  "enter.note",
  "metric.like",
  "metric.live",
  "metric.extended",
  "pin.ask",
] as const satisfies readonly Normalized["t"][];

export type EventType = (typeof EVENT_TYPES)[number];

/** 观众可见层事件流允许的四类（REQ-10 / DEC-3） */
export const OVERLAY_EVENT_TYPES = [
  "event.guard",
  "event.gift",
  "event.follow",
  "pin.ask",
] as const satisfies readonly EventType[];

/** 永不进入观众可见层事件流（本机层全量可见，REQ-10 / REQ-16） */
export const NON_OVERLAY_EVENT_TYPES = [
  "chat.raw",
  "chat.cmd",
  "enter.note",
  "metric.like",
  "metric.live",
  "metric.extended",
] as const satisfies readonly EventType[];

/** 控制类消息（docs/02 §3.1 表格） */
export type ControlMessage =
  | { t: "session.hello"; view: ViewKind; v: number }
  | { t: "session.snapshot"; seq: number; metrics: MetricMap; events: Normalized[] }
  | { t: "session.end"; reason?: string }
  | { t: "link.status"; degraded: boolean; reasonCode?: string; status?: LinkStatus }
  | { t: "config.apply"; patch: ConfigPatch }
  | { t: "action.pin"; refId: string };

export const CONTROL_TYPES = [
  "session.hello",
  "session.snapshot",
  "session.end",
  "link.status",
  "config.apply",
  "action.pin",
] as const;

export type ControlType = (typeof CONTROL_TYPES)[number];

export type WireMessage = Normalized | ControlMessage;

/** 线上 type 全集（事件 + 控制）；未知 type 必须被静默忽略（REQ-13 / REQ-24） */
export const WIRE_TYPES: readonly string[] = Object.freeze([...EVENT_TYPES, ...CONTROL_TYPES]);

export function isKnownWireType(value: unknown): value is string {
  return typeof value === "string" && WIRE_TYPES.includes(value);
}

/** 可在配置里热改的字段（config.apply 的载荷，docs/03 T-1.2） */
export interface ConfigPatch {
  thresholds?: { giftCoin?: number };
  audio?: { volume?: number; enabled?: boolean };
  feed?: { maxItems?: number; opsBuffer?: number };
  source?: {
    active?: SourceKind;
    seed?: number;
    enhancer?: { enabled?: boolean; ackRisk?: boolean };
  };
}

/** `metric.extended` 的 key 必须落在 enhancer 三项里（REQ-19） */
export const EXTENDED_METRIC_KEYS = ["watched", "online", "fans"] as const;
export type ExtendedMetricKey = (typeof EXTENDED_METRIC_KEYS)[number];

export function isExtendedMetricKey(value: unknown): value is ExtendedMetricKey {
  return typeof value === "string" && (EXTENDED_METRIC_KEYS as readonly string[]).includes(value);
}

export type ParseActorResult =
  { ok: true; actor: Actor } | { ok: false; error: string; field: string };

/**
 * 宽松解析 Actor：`openId` 必填，`uid` / `nickname` / `face` 可缺省（REQ-35）。
 * 这是契约测试「缺 uid 的 Actor 可解析」的执行入口，也是网关对上游报文的最低要求。
 */
export function parseActor(raw: unknown): ParseActorResult {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "actor 必须是对象", field: "actor" };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.openId !== "string" || obj.openId.length === 0) {
    return { ok: false, error: "actor.openId 必填（规范字段）", field: "actor.openId" };
  }
  const actor: Actor = { openId: obj.openId };
  if (typeof obj.uid === "number" && Number.isFinite(obj.uid)) actor.uid = obj.uid;
  if (typeof obj.nickname === "string") actor.nickname = obj.nickname;
  if (typeof obj.face === "string") actor.face = obj.face;
  return { ok: true, actor };
}

export interface NormalizedParseResult {
  ok: boolean;
  event?: Normalized;
  /** 无法识别时给出原因，供状态计数（REQ-13「未知 type 静默忽略并计入状态计数」） */
  ignored?: "unknown-type" | "malformed" | "bad-actor" | "bad-metric-key";
  detail?: string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/** 判定事件是否属于观众可见层四类（REQ-10 的单一判定点） */
export function isOverlayEventType(t: string): boolean {
  return (OVERLAY_EVENT_TYPES as readonly string[]).includes(t);
}

/**
 * 校验一条归一化事件。未知 `t` 与结构不完整都返回 ignored，
 * 调用方据此「忽略并保持可用」，不得抛错（REQ-24 / DEC-12）。
 */
export function parseNormalized(raw: unknown): NormalizedParseResult {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, ignored: "malformed", detail: "事件必须是对象" };
  }
  const obj = raw as Record<string, unknown>;
  const t = obj.t;
  if (!isNonEmptyString(t) || !(EVENT_TYPES as readonly string[]).includes(t)) {
    return { ok: false, ignored: "unknown-type", detail: `未知事件类型 ${String(t)}` };
  }

  const requireActor =
    t === "event.guard" ||
    t === "event.follow" ||
    t === "event.sc" ||
    t === "pin.ask" ||
    t === "enter.note" ||
    t === "chat.raw" ||
    t === "chat.cmd";
  let actor: Actor | undefined;
  if (requireActor) {
    const parsed = parseActor(obj.actor);
    if (!parsed.ok) return { ok: false, ignored: "bad-actor", detail: parsed.error };
    actor = parsed.actor;
  }

  switch (t) {
    case "event.guard":
      if (!isNonEmptyString(obj.tier)) return { ok: false, ignored: "malformed", detail: "tier" };
      return {
        ok: true,
        event: {
          t,
          actor: actor as Actor,
          tier: obj.tier,
          ...(typeof obj.months === "number" ? { months: obj.months } : {}),
          ...(typeof obj.text === "string" ? { text: obj.text } : {}),
        },
      };
    case "event.gift": {
      if (!isNonEmptyString(obj.giftName))
        return { ok: false, ignored: "malformed", detail: "giftName" };
      if (typeof obj.coinValue !== "number" || typeof obj.count !== "number") {
        return { ok: false, ignored: "malformed", detail: "coinValue/count" };
      }
      return {
        ok: true,
        event: {
          t,
          actor: actor as Actor,
          giftName: obj.giftName,
          coinValue: obj.coinValue,
          count: obj.count,
        },
      };
    }
    case "event.follow":
      return { ok: true, event: { t, actor: actor as Actor } };
    case "event.sc": {
      if (typeof obj.amount !== "number" || typeof obj.text !== "string") {
        return { ok: false, ignored: "malformed", detail: "amount/text" };
      }
      return { ok: true, event: { t, actor: actor as Actor, amount: obj.amount, text: obj.text } };
    }
    case "chat.raw": {
      if (typeof obj.text !== "string") return { ok: false, ignored: "malformed", detail: "text" };
      const origin = obj.origin === "unofficial" ? "unofficial" : "open";
      return { ok: true, event: { t, actor: actor as Actor, text: obj.text, origin } };
    }
    case "chat.cmd": {
      if (typeof obj.text !== "string") return { ok: false, ignored: "malformed", detail: "text" };
      return { ok: true, event: { t, actor: actor as Actor, text: obj.text } };
    }
    case "enter.note":
      return { ok: true, event: { t, actor: actor as Actor } };
    case "metric.like": {
      if (typeof obj.total !== "number")
        return { ok: false, ignored: "malformed", detail: "total" };
      return { ok: true, event: { t, total: obj.total } };
    }
    case "metric.live": {
      if (obj.state !== "started" && obj.state !== "ended") {
        return { ok: false, ignored: "malformed", detail: "state" };
      }
      return { ok: true, event: { t, state: obj.state } };
    }
    case "metric.extended": {
      if (!isExtendedMetricKey(obj.key)) {
        return { ok: false, ignored: "bad-metric-key", detail: `extended key ${String(obj.key)}` };
      }
      if (typeof obj.value !== "number")
        return { ok: false, ignored: "malformed", detail: "value" };
      return { ok: true, event: { t, key: obj.key, value: obj.value } };
    }
    case "pin.ask": {
      if (!isNonEmptyString(obj.refId) || typeof obj.text !== "string") {
        return { ok: false, ignored: "malformed", detail: "refId/text" };
      }
      return { ok: true, event: { t, actor: actor as Actor, text: obj.text, refId: obj.refId } };
    }
    default:
      return { ok: false, ignored: "unknown-type" };
  }
}

/** 由事件流更新指标映射（供 snapshot 复用；只碰白名单键） */
export function applyEventToMetrics(map: MetricMap, event: Normalized): MetricMap {
  const next: Record<string, MetricValue> = { ...map };
  const bump = (key: string) => {
    const current = typeof next[key] === "number" ? (next[key] as number) : 0;
    next[key] = current + 1;
  };
  switch (event.t) {
    case "metric.like":
      next.likeTotal = event.total;
      break;
    case "event.guard":
      bump("guardCount");
      break;
    case "event.follow":
      bump("followCount");
      break;
    case "event.sc":
      bump("superChatCount");
      break;
    case "metric.extended":
      if (isMetricKey(event.key)) next[event.key] = event.value;
      break;
    case "pin.ask":
      next.pinText = event.text;
      break;
    default:
      break;
  }
  return next as MetricMap;
}

export function isSourceKindValue(value: unknown): value is SourceKind {
  return isSourceKind(value);
}

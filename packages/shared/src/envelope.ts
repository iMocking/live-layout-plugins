/**
 * envelope 契约（docs/02 §3.1，REQ-24 / DEC-18）
 *
 * 网关与两个界面之间的唯一消息格式。接收方在版本不受支持或类型未知时
 * 「忽略并保持可用」，不得断开或白屏（REQ-24 / DEC-12）。
 */
import { isSourceKind, type SourceKind } from "./common.js";
import {
  CONTROL_TYPES,
  EVENT_TYPES,
  parseNormalized,
  type ControlMessage,
  type ControlType,
  type EventType,
  type Normalized,
  type WireMessage,
} from "./events.js";

/** 本机构建的界面所支持的契约主版本 */
export const ENVELOPE_VERSION = 1;

/** 支持版本清单（高于此表的 envelope 一律忽略） */
export const SUPPORTED_ENVELOPE_VERSIONS: readonly number[] = Object.freeze([ENVELOPE_VERSION]);

export const ENVELOPE_FIELDS = ["v", "seq", "ts", "source", "type", "payload"] as const;
export type EnvelopeField = (typeof ENVELOPE_FIELDS)[number];

export type EnvelopeSource = SourceKind | "gateway";

export interface Envelope<T extends string = string, P = unknown> {
  v: number;
  seq: number;
  ts: number;
  source: EnvelopeSource;
  type: T;
  payload: P;
}

export type EventEnvelope = {
  [K in EventType]: Envelope<K, Omit<Extract<Normalized, { t: K }>, "t">>;
}[EventType];

export type ControlEnvelope = {
  [K in ControlType]: Envelope<K, Omit<Extract<ControlMessage, { t: K }>, "t">>;
}[ControlType];

export type AnyEnvelope = EventEnvelope | ControlEnvelope;

export type IgnoreReason = "unknown-type" | "unsupported-version" | "malformed";

export type EnvelopeVerdict =
  | { accepted: true; envelope: AnyEnvelope }
  | { accepted: false; reason: IgnoreReason; detail: string };

/** 由 WireMessage 构造 envelope：t 落到 type，其余字段落到 payload */
export function toEnvelope(
  message: WireMessage,
  meta: { seq: number; ts: number; source: EnvelopeSource; v?: number },
): Envelope {
  const { t, ...payload } = message as { t: string } & Record<string, unknown>;
  return {
    v: meta.v ?? ENVELOPE_VERSION,
    seq: meta.seq,
    ts: meta.ts,
    source: meta.source,
    type: t,
    payload,
  };
}

/** 反解回 WireMessage（含控制类消息），用于界面侧应用事件 */
export function fromEnvelope(envelope: Envelope): WireMessage {
  return { t: envelope.type, ...(envelope.payload as object) } as WireMessage;
}

export function isSupportedVersion(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && SUPPORTED_ENVELOPE_VERSIONS.includes(v);
}

/**
 * 契约判定入口。三种忽略路径都必须是「静默忽略 + 状态计数」，不得抛错：
 * 未知 type / 版本高于支持表 / 结构畸形。
 */
export function classifyEnvelope(raw: unknown): EnvelopeVerdict {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { accepted: false, reason: "malformed", detail: "envelope 必须是对象" };
  }
  const obj = raw as Record<string, unknown>;

  for (const field of ["seq", "ts"] as const) {
    if (typeof obj[field] !== "number" || !Number.isFinite(obj[field])) {
      return { accepted: false, reason: "malformed", detail: `${field} 必须是数字` };
    }
  }
  if (!isSourceKind(obj.source) && obj.source !== "gateway") {
    return { accepted: false, reason: "malformed", detail: "source 非法" };
  }
  if (typeof obj.type !== "string") {
    return { accepted: false, reason: "malformed", detail: "type 必须是字符串" };
  }
  const payloadIsObject = obj.payload !== null && typeof obj.payload === "object";
  if (!payloadIsObject) {
    return { accepted: false, reason: "malformed", detail: "payload 必须是对象" };
  }

  // 版本高于支持表 → 忽略并保持可用（REQ-24）
  if (!isSupportedVersion(obj.v)) {
    return {
      accepted: false,
      reason: "unsupported-version",
      detail: `v=${String(obj.v)} 不在支持版本 ${SUPPORTED_ENVELOPE_VERSIONS.join(", ")} 内`,
    };
  }

  const type = obj.type;
  const payload = obj.payload as Record<string, unknown>;
  const envelope = {
    v: obj.v as number,
    seq: obj.seq as number,
    ts: obj.ts as number,
    source: obj.source as EnvelopeSource,
    type,
    payload,
  } as unknown as AnyEnvelope;

  // 控制类消息走同一连接但不属于事件（docs/02 §3.1）
  if ((CONTROL_TYPES as readonly string[]).includes(type)) {
    return { accepted: true, envelope };
  }

  if (!(EVENT_TYPES as readonly string[]).includes(type)) {
    return { accepted: false, reason: "unknown-type", detail: `未知 type=${type}` };
  }

  const parsed = parseNormalized({ t: type, ...payload });
  if (!parsed.ok || !parsed.event) {
    return {
      accepted: false,
      reason: "unknown-type",
      detail: parsed.detail ?? `载荷不符合 ${type} 的契约`,
    };
  }

  return { accepted: true, envelope };
}

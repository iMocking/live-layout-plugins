/**
 * 数据源适配接口（docs/02 §3.4，REQ-20 / DEC-7）
 *
 * 只有接口与类型在共享包；三个实现（StubSource / OpenPlatformSource / UnofficialEnhancer）
 * 属于 M1 与 M3，不在 M0 范围内。
 */
import type { Envelope } from "./envelope.js";
import type { MetricKey, MetricMap } from "./metrics.js";
import type { LinkStatus, SourceKind } from "./common.js";

export type { LinkStatus, MetricMap, SourceKind };
export type Unsubscribe = () => void;

/** 传给 `start()` 的上下文；只带引用名与开关，不带任何密钥原文（REQ-21） */
export interface SourceContext {
  /** 房间标识的引用名，例如 "primary"；实现在本机密钥文件中查表 */
  roomRef: string;
  /** 身份码引用名，例如 "host" */
  codeRef: string;
  /** 桩源种子；确定性重放用（REQ-25） */
  seed: number;
  /** enhancer 的双开关（REQ-19 / DEC-11） */
  enhancer: { enabled: boolean; ackRisk: boolean };
  /** 可注入时钟，便于测试确定性（REQ-25） */
  now: () => number;
}

/**
 * 接口签名与 docs/02 §3.4 一致。
 * `available === false` 表示缺凭据或被禁用，属于状态而非错误（T-3.1 / REQ-26）。
 */
export interface RoomEventSource {
  readonly kind: SourceKind;
  readonly available: boolean;
  /** 建立连接，开始 emit */
  start(ctx: SourceContext): Promise<void>;
  /** 主动收尾，幂等 */
  stop(): Promise<void>;
  onEvent(h: (e: Envelope) => void): Unsubscribe;
  onStatus(h: (s: LinkStatus) => void): Unsubscribe;
  /** 供 session.snapshot 使用 */
  snapshot(): MetricMap;
}

/** 实现清单可枚举（REQ-20 验收口径：接口的实现清单在共享包中可枚举） */
export const SOURCE_IMPLEMENTATIONS = [
  "StubSource",
  "OpenPlatformSource",
  "UnofficialEnhancer",
] as const;

export type SourceImplementationName = (typeof SOURCE_IMPLEMENTATIONS)[number];

/** kind → 实现名，M1 装配源注册表时使用 */
export const SOURCE_KIND_TO_IMPLEMENTATION: Readonly<Record<SourceKind, SourceImplementationName>> =
  Object.freeze({
    stub: "StubSource",
    open: "OpenPlatformSource",
    enhancer: "UnofficialEnhancer",
  });

export type { MetricKey };

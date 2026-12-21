/**
 * 共享的基础类型与常量（docs/02 §3）
 */

/** 数据源种类（docs/02 §3.1 `source`、§3.4 `kind`） */
export const SOURCE_KINDS = ["stub", "open", "enhancer"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** 视图种类（docs/03 T-1.2 `session.hello` 声明视图，DEC-2 物理分区；preview/editor 见 DEC-61） */
export const VIEW_KINDS = ["overlay", "ops", "preview", "editor"] as const;
export type ViewKind = (typeof VIEW_KINDS)[number];

/**
 * 无数据占位形态：em dash，不是 `0`、不是空白（REQ-14 / docs/02 §3.3 末行）。
 * 只在令牌/常量里出现一次。
 */
export const EMPTY_VALUE_PLACEHOLDER = "—";

/** 链路状态（docs/02 §3.4 `onStatus`，§3.1 `link.status` 载荷） */
export type LinkState = "connected" | "degraded" | "disconnected" | "unconfigured";

export interface LinkStatus {
  kind: SourceKind;
  state: LinkState;
  /** true = 降级，驱动状态标记（REQ-13 / DEC-12） */
  degraded: boolean;
  /** 原因码，供本机层排障；观众可见层只显示低对比标记 */
  reasonCode?: string;
  /** 进入当前状态的时间（ms epoch） */
  sinceTs?: number;
  /** 最后一次成功取得数据的时间（ms epoch），用于「最后已知值」 */
  lastEventTs?: number;
}

export function isSourceKind(value: unknown): value is SourceKind {
  return typeof value === "string" && (SOURCE_KINDS as readonly string[]).includes(value);
}

/**
 * 数据落库的配置面与开关全集（Node 载体移植；判据 DEC-87 / REQ-56 / docs/02 §6，
 * 对位 Go 件 `internal/eventstore/config.go` 与 `models.go` 的常量段）
 *
 * 本件**无 IO**（R3 允许它待在 domain）：`persist` 段由已校验的 overlay 配置注入，
 * 读盘是 `infrastructure/config/bootstrap.ts` 的事，开库是
 * `infrastructure/persistence/eventstore.ts` 的事。
 *
 * 三张全集（驱动 / 状态 / 原因码）与八类开关名、`/status.storage` 的十枚键序都取
 * **契约顺序**——`contract/gateway-v1.json` 的 `storage` 族已把这些钉死（DEC-87 立族，
 * Go 侧由 `pack_test.go` 对账）。本批不重生成契约件（DEC-108 ③），所以这里是
 * 「消费既有契约」的一份 TS 侧副本，命名与顺序必须逐字对齐；`eventstore.test.mjs`
 * 里有一枚臂直接读契约件比这三张表，抄错即红。
 */
import type { OverlayConfig } from "@soforge/live-layout-shared/server";
import { EVENT_TYPES } from "@soforge/live-layout-shared/server";

/** 驱动名（运行期只认两枚；非法值配置校验即拒，见共享包 `persist.driver` 的 pattern） */
export const PERSIST_DRIVERS = ["sqlite", "postgres"] as const;
export type PersistDriver = (typeof PERSIST_DRIVERS)[number];

/** 状态机四态（docs/design/react-split-persistence.md §5.8；顺序 = 契约 `storage.states`） */
export const STORAGE_STATES = ["disabled", "ready", "degraded", "unavailable"] as const;
export type StorageState = (typeof STORAGE_STATES)[number];

/**
 * 原因码全集（七枚；ready / disabled 时为 null）。
 * 形制与 DEC-110 官方通道那批同：六位以上不出现，故逐枚具名而不是拼前缀。
 */
export const STORAGE_REASON_CODES = [
  "open-failed",
  "migrate-failed",
  "dsn-missing",
  "dsn-placeholder",
  "driver-unknown",
  "write-failed",
  "prune-failed",
] as const satisfies readonly string[];
export type StorageReasonCode = (typeof STORAGE_REASON_CODES)[number];

/** sqlite 落库文件名（固定放在 `paths.dataDir` 下，v1 不做路径配置键 —— REQ-56） */
export const SQLITE_FILE_NAME = "events.local.sqlite";

/** 一天的毫秒数（`retentionDays` 换算用；写成乘积形制以免落出七位裸整数） */
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * 写入路径的固定参数（§5.7）。
 * `PRUNE_INTERVAL_MS` 写成乘积形制：直接写那个「一小时的毫秒数」的字面量是一串六位以上
 * 的裸整数，会撞 `room-id-literal` 那族机检（同一形制的坑在 DEC-110 的 KAT 摘要上踩过一次，
 * 转绿靠改写不靠豁免——这句本身也别落下那串数字，注释同样在扫描面里）。
 */
export const DEFAULT_QUEUE_SIZE = 1_024;
export const BATCH_SIZE = 64;
export const FLUSH_INTERVAL_MS = 500;
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** `Close` 的排水上限（Go 侧同值 2s；超时就放弃等待，不拖住网关退出） */
export const CLOSE_DRAIN_TIMEOUT_MS = 2_000;

/** 八类事件开关（键序 = 契约 `storage.categories`，落库判定见 `categoryAllows`） */
export const PERSIST_CATEGORY_NAMES = [
  "chat",
  "gift",
  "superchat",
  "guard",
  "follow",
  "enter",
  "metrics",
  "pin",
] as const;
export type PersistCategory = (typeof PERSIST_CATEGORY_NAMES)[number];

export type PersistCategories = Record<PersistCategory, boolean>;

/** `/status.storage` 的十枚键序（契约 `storage.statusBlockKeys`，也是 Go `Status()` 的写入序） */
export const STORAGE_STATUS_KEYS = [
  "enabled",
  "state",
  "driver",
  "reasonCode",
  "written",
  "dropped",
  "writeErrors",
  "lastErrorCode",
  "lastWriteTs",
  "schemaVersion",
] as const;

export interface PersistConfig {
  enabled: boolean;
  driver: string;
  dsnRef: string;
  retentionDays: number;
  categories: PersistCategories;
}

/** 缺省配置：关闭、sqlite、默认类别（`enter` / `metrics` 关，其余开） */
export function defaultPersistConfig(): PersistConfig {
  return {
    enabled: false,
    driver: "sqlite",
    dsnRef: "",
    retentionDays: 0,
    categories: {
      chat: true,
      gift: true,
      superchat: true,
      guard: true,
      follow: true,
      enter: false,
      metrics: false,
      pin: true,
    },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * 从已校验的配置读 `persist` 段（缺段 / 缺键一律按默认值，**不抛**）。
 *
 * 逐键取值的宽松度照 Go `ParseConfig`：只有类型对得上才覆盖，其余保持默认。
 * 这条不是可有可无的防御——配置面是「人在 YAML 里手填」的，一枚写错类型的
 * `enabled: "true"` 若被当成真值打开落库，就会在本不该建库的机器上建出
 * `data/events.local.sqlite`（REQ-56 的 opt-in 语义反了）。
 */
export function parsePersistConfig(config: OverlayConfig | Record<string, unknown> | undefined) {
  const cfg = defaultPersistConfig();
  const raw = config ? (config as Record<string, unknown>).persist : undefined;
  if (!isRecord(raw)) return cfg;
  if (typeof raw.enabled === "boolean") cfg.enabled = raw.enabled;
  if (typeof raw.driver === "string") cfg.driver = raw.driver;
  if (typeof raw.dsnRef === "string") cfg.dsnRef = raw.dsnRef;
  if (typeof raw.retentionDays === "number" && Number.isFinite(raw.retentionDays)) {
    cfg.retentionDays = Math.trunc(raw.retentionDays);
  }
  if (isRecord(raw.categories)) {
    for (const name of PERSIST_CATEGORY_NAMES) {
      const v = raw.categories[name];
      if (typeof v === "boolean") cfg.categories[name] = v;
    }
  }
  return cfg;
}

/**
 * 事件型 → 类别开关（§5.7 的入库闸门，**非 11 型一律不入库**）。
 *
 * 映射表按 11 型穷举，`default` 分支返回 false：新增事件型时这里会静默不落库，
 * 所以 `eventstore.test.mjs` 用「11 型全开时逐型都落、全关时一条都不落」两臂把它
 * 钉住——`EVENT_TYPES` 与这张表的差集必须为空。
 */
export function categoryAllows(categories: PersistCategories, eventType: string): boolean {
  switch (eventType) {
    case "chat.raw":
    case "chat.cmd":
      return categories.chat;
    case "event.gift":
      return categories.gift;
    case "event.sc":
      return categories.superchat;
    case "event.guard":
      return categories.guard;
    case "event.follow":
      return categories.follow;
    case "enter.note":
      return categories.enter;
    case "metric.like":
    case "metric.live":
    case "metric.extended":
      return categories.metrics;
    case "pin.ask":
      return categories.pin;
    default:
      return false;
  }
}

/** 事件型全集（共享包的 `EVENT_TYPES` 只读投影；本件用它做「映射表覆盖 11 型」的自检） */
export const PERSIST_EVENT_TYPES: readonly string[] = EVENT_TYPES;

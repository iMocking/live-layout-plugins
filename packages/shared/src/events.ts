/**
 * 归一化事件与主体标识（docs/02 §3.2 / §3.1 控制类消息，REQ-9 / REQ-19 / REQ-35 / DEC-18 / DEC-25）
 *
 * `Normalized` 联合与 docs/02 §3.2 逐条对应（含 `chat.cmd`、`metric.extended`）。
 * docs/02 §3.1 把 `session.*` / `link.status` / `config.apply` / `action.pin` 定义为
 * 「控制类消息（不属于事件，但走同一连接）」，因此它们在这里是并列的 `ControlMessage` 联合，
 * 两者共同构成线上消息全集 `WireMessage`。`rundown.*` 与 `filter.append` 是 DEC-51 新增的
 * 三型（当日计划的本机持久化与名单追加），同样属控制类而不属事件；`theme.*` 是 DEC-64 两型；
 * `storage.*` 是 DEC-88 两型（console 落库开关，只写配置、重启生效）；`secrets.*` 是 DEC-95
 * 卡 A 两型（本机凭据写盘 + 三态脱敏回执）；`config.save` / `config.state` 是 DEC-92 两型
 * （点分路径写本机覆盖 + 单播回执）。型集与 Go 的 `internal/contract/events.go` → `ControlTypes`
 * **逐字同序**（现读两侧各 17 枚 / `WireTypes` 28 枚）：这枚顺序是跨语言对账的一部分，
 * 不是风格；DEC-115 那批只动 Go 侧时两侧差过两枚，浏览器按「未知 type 静默忽略」把回执丢掉了。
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

/**
 * 观众可见层事件流允许的五类（REQ-10 / DEC-3 / DEC-96 甲路线）。
 *
 * 第五枚 `chat.raw` 是 2026-12-25 裁定的改判（DEC-96 §7 Q3 = 甲）：增强链路要能把普通弹幕
 * 滚进观众画面。**代价按实登记**：上屏面自此承载未经人工审核的观众内容，因此 REQ-17 的
 * 不上屏名单必须有真实强制点（DEC-96 §10.2 的 E0），否则这条改判不成立。
 */
export const OVERLAY_EVENT_TYPES = [
  "event.guard",
  "event.gift",
  "event.follow",
  "pin.ask",
  "chat.raw",
] as const satisfies readonly EventType[];

/** 永不进入观众可见层事件流（本机层全量可见，REQ-10 / REQ-16 / DEC-96 甲） */
export const NON_OVERLAY_EVENT_TYPES = [
  "chat.cmd",
  "enter.note",
  "metric.like",
  "metric.live",
  "metric.extended",
] as const satisfies readonly EventType[];

/**
 * 当日计划（rundown）的一条条目（REQ-15 / DEC-51 定稿）。
 *
 * 四个字段就是 REQ-15 列的四件事：时间 / 环节名 / 备注 / 完成态。`time` 收成 `HH:MM`
 * （`RUNDOWN_TIME_PATTERN`），因为「按当前时间高亮进行中」要求它**能与当前时间比对**；
 * 把可解析性留到界面侧，手改进程里写下的 `24:00` / `7:30` 就只在渲染那一刻才炸。
 * 校验点在网关写盘侧（`internal/persist/rundown.go` 的 `normalizeItems`）：整帧拒绝并给独立
 * 原因码 `time-format`，既不静默丢条目、也不就地纠正。代价按实登记：一份被手改成非 `HH:MM`
 * 的在盘文件会整体按「不可用」服务（读侧同一条 `invalid` 通路），而不是跳过那一条。
 */
export interface RundownItem {
  time: string;
  title: string;
  note?: string;
  done?: boolean;
}

/**
 * `RundownItem.time` 的形制（DEC-51 定稿第 2 项附带的收口）：24 小时制、两位小时、两位分钟。
 * `24:00` 与 `7:30` 都不在内 —— 前者不是合法钟点，后者缺前导零，与当前时间做字符串比对时
 * 会静默失配。存 RegExp 而不是模式源码串：本仓没有任何 JSON Schema 消费者，两处校验点
 * （网关写盘侧与 ops 界面的输入约束）都直接跑 `.test()`，共用同一个已编译对象。
 */
export const RUNDOWN_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
export const RUNDOWN_TIME_HINT = "时间须写成 HH:MM（24 小时制，两位小时），例如 20:30";

/** 校验点与界面侧输入约束共用同一个谓词，别在两侧各写一遍正则 */
export function isRundownTime(value: string): boolean {
  return RUNDOWN_TIME_PATTERN.test(value);
}

/** 下行 `rundown.state` 的载荷：磁盘上那份清单的权威投影（DEC-51） */
export interface RundownStatePayload {
  /** 单调递增的修订号；空清单为 0 */
  rev: number;
  items: RundownItem[];
  /** 落盘时刻；文件不存在 / 从未保存为 null */
  savedTs: number | null;
  /**
   * 失败原因码（仅在**同一次** `rundown.save` 被拒时出现）。沿用仓库既有词汇 `reasonCode`
   * （`LinkStatus` / `noteError` 同一形制），不新增 `refused` 一类的状态键（DEC-51 第 5 项）。
   */
  reasonCode?: string;
}

/** 下行 `storage.state` 的载荷：配置目标值（enabled）+ 运行期快照（storage）+ 重启提示（DEC-88） */
export interface StorageStatePayload {
  /** 配置面 `persist.enabled` 的目标值；是否已在运行取决于下方 storage.state */
  enabled: boolean;
  /** 运行期 `/status.storage` 的同形制十键快照 */
  storage: unknown;
  /** 恒为 true：写配置不热启停存储，需重启网关后生效 */
  restartRequired: boolean;
  /** 仅在本次 storage.save 被拒（或回推被拒）时出现 */
  reasonCode?: string;
  issues?: { path: string; message?: string }[];
}

/**
 * 下行 `secrets.state` 的载荷：本机凭据的**脱敏**回执（DEC-95 卡 A / DEC-96 C1 / REQ-26）。
 *
 * 载荷里任何字段都不是原文：房间号、SESSDATA 与官方通道三枚串只以 `missing | placeholder | set(len=N)`
 * 出现（`maskSecret` 同形制），`appId` 是数字所以只出三态（present / missing / placeholder）——
 * 因此这一帧可以进广播面而不违反 REQ-34。引用名由网关侧生效配置给出并在回执里念出来——
 * 「写去哪条」必须能在页面上核对（DEC-95 §2.2）。
 */
export interface SecretsStatePayload {
  /** 房间号写进的键名（生效配置 `room.idRef`） */
  idRef: string;
  /** SESSDATA 挂在哪条通道凭据下（生效配置 `room.codeRef`，非用户填写） */
  sessdataRef: string;
  room: string;
  sessdata: string;
  /**
   * 官方通道用的凭据**条目名**（`secrets.credentials.<credentialRef>`，REQ-26）。
   * 条目名不是秘密：运营要靠它核对「界面写的和源读的是同一条」。
   */
  credentialRef: string;
  accessKey: string;
  accessSecret: string;
  /** 主播身份码的脱敏位（写进 `credentials.<ref>.authCode`，与 `codes.<codeRef>` 不同格） */
  authCode: string;
  /** app_id 只出三态不出长度：它是标识符不是秘密，但按「不进跟踪件」的纪律处理 */
  appId: "present" | "missing" | "placeholder";
  /** 真值已在盘上且本进程已重装载（DEC-95 §2.4 的「无需重启」由此位外显） */
  reloadRequired: boolean;
  /** 仅在本次 secrets.set 被拒时出现 */
  reasonCode?: string;
  issues?: { path: string; message?: string }[];
}

/**
 * 上行 `config.save` 的载荷：把**点分路径**的取值写进本机覆盖 `config/config.local.yaml`（DEC-92 §4）。
 *
 * 两键可同帧 = 一次「保存并还原」，且网关按「一帧一次原子写」处理，不存在部分落盘。值刻意留成
 * `unknown`：路径与值的合法性都在网关侧按契约 `configFields` 逐段判（首段 `secrets`、D 档 `const`、
 * E 档无消费者三类整条硬拒），TS 侧不再抄第二份字段表、也不建第二套校验。
 */
export interface ConfigSavePayload {
  set?: Record<string, unknown>;
  unset?: string[];
}

/**
 * 下行 `config.state` 的载荷：`config.save` 的回执 + ops / editor 握手补发（DEC-92 §4 / DEC-115）。
 *
 * **成员声明序 = 线上键序**：Go 的 `internal/transport/config_save.go` → `configState` 与
 * `internal/hub/inbound.go` → `configPayloadFrom` 按同一序拼帧，改动这里要同批改 Go 侧（跨语言对齐，
 * 不是风格问题）。两处形制要点来自读码而不是设计稿：
 *  - `seed` / `effective` 是**以点分路径为键的平铺映射**（Go 的 `Object.Set("a.b", v)` 不拆段），
 *    且只含被本机覆盖、且在契约 `configFields` 表内的键；
 *  - `unset` 的每一项只有 `{path, status}`，形制里没有值的位置；
 *  - 带 `reasonCode` 的回执里 `ok` 恒为 `false`（那帧虽是刚重读的当前读数，也不把「这帧没成」洗白）；
 *  - `secrets` 段不进 `overrides` / `seed` / `effective` 任何一张投影（REQ-34）。
 */
export interface ConfigStatePayload {
  /** 配置修订号：写盘成功才 +1；握手补发读的是当前值 */
  rev: number;
  ok: boolean;
  /** 这一帧真正写进本机覆盖的键路径（点分，文档序） */
  saved: string[];
  /** 逐条还原结果；`absent` = 盘上本来没有这一格，不谎报删了东西（DEC-92 §5） */
  unset: { path: string; status: "removed" | "absent" }[];
  /**
   * 逐条失败说明。上线的键集自 DEC-118 起是 `path` / `message` / `code`（Go 侧 `configIssueObjects`
   * 的白名单投影，键序即此三枚）：`code` 只在服务端给了非空码时才出现，没给就整个键缺席，界面不得补假码。
   * api 侧多带的 `received` 仍不上线，且 `theme.state` / `storage.state` / `secrets.state` 的 `issues`
   * 仍是两枚键（`path` / `message`）——只有这一条通道带 `code`。
   */
  issues: { path: string; message?: string; code?: string }[];
  /** 命中热改表、已顺手 `ApplyConfig` 生效的键路径 */
  applied: string[];
  /** 热改那一步走过「需要重连数据源」的分支：改了 `source.*` 一类要重连才用上新值 */
  restartSource: boolean;
  /** 需要重启网关才生效的段名（首段、去重）——界面 C 档那一条目（「要重启网关」+ 段名）的读数源：
   *  页面念的是**段名**，不是「N 项」计数（2027-01-01 真浏览器现读，判据见 `docs/04` AC-A-86） */
  restartSections: string[];
  /** 被本机覆盖的键路径全集（点分，文档序；与 `/status.config.overrides` 同源，不抄第二份判定） */
  overrides: string[];
  /** 逐键「还原到模板值后回落什么值」 */
  seed: Record<string, unknown>;
  /** 盘上合并后的落盘值 */
  effective: Record<string, unknown>;
  /** 仅在本次 config.save 被拒时出现，且此时 `ok` 必为 false */
  reasonCode?: string;
}

/** 控制类消息（docs/02 §3.1 表格） */
export type ControlMessage =
  | { t: "session.hello"; view: ViewKind; v: number }
  | { t: "session.snapshot"; seq: number; metrics: MetricMap; events: Normalized[] }
  | { t: "session.end"; reason?: string }
  | { t: "link.status"; degraded: boolean; reasonCode?: string; status?: LinkStatus }
  | { t: "config.apply"; patch: ConfigPatch }
  | { t: "action.pin"; refId: string }
  /** ops → 网关：整表替换当日计划，`rev` 是发起方以为的当前修订号（乐观并发） */
  | { t: "rundown.save"; rev: number; items: RundownItem[] }
  /** 网关 → 发起 hello / save 的那**一条** ops 连接：权威清单投影（绝不广播，DEC-51） */
  | ({ t: "rundown.state" } & RundownStatePayload)
  /** ops → 网关：往**当前生效**的名单文件追加一行（无路径参数、无回执帧，DEC-51） */
  | { t: "filter.append"; line: string }
  /** editor → 网关：整份主题（模板 + 风格 + 覆盖）落盘并广播；成功/失败均由网关回 `theme.state` */
  | { t: "theme.save"; theme: unknown }
  /** 网关 → 连接：当前生效主题（解析后的 ResolvedTheme）与主题配置；带 reasonCode 表示上次保存被拒 */
  | {
      t: "theme.state";
      rev: number;
      theme: unknown;
      config?: unknown;
      reasonCode?: string;
      issues?: { path: string; message?: string }[];
    }
  /** ops/editor → 网关：只写本机覆盖的 persist.enabled（不热启停 DB，DEC-88） */
  | { t: "storage.save"; enabled: boolean }
  /** 网关 → 连接：配置目标值与运行期落库快照；带 reasonCode 表示上次保存被拒 */
  | ({
      t: "storage.state";
    } & StorageStatePayload)
  /**
   * ops → 网关：把房间号 / SESSDATA / 官方通道身份码写进本机 gitignored 覆盖文件的
   * secrets 段（DEC-95 卡 A；authCode 一枚是 REQ-26 加的，落点见 SecretsStatePayload.credentialRef）
   */
  | { t: "secrets.set"; room?: string; sessdata?: string; authCode?: string }
  /** 网关 → 发起 secrets.set / 握手过的 ops 连接：三态脱敏回执，永不含原文 */
  | ({
      t: "secrets.state";
    } & SecretsStatePayload)
  /**
   * ops → 网关：把**点分路径**的取值写进本机 gitignored 覆盖文件（DEC-92 S1；载荷两键可同帧，
   * 一帧一次原子写）。与 `config.apply` 共用 `config` 帧种与同一条帧级来源门槛，不新增帧种。
   */
  | ({
      t: "config.save";
    } & ConfigSavePayload)
  /**
   * 网关 → **发起这条保存的**连接（单播、不广播、不进环形缓冲）：写盘回执与握手补发共用同一次
   * 计算，故「握手看到的」与「保存后看到的」不会各算一遍（DEC-92 §4 / DEC-115）
   */
  | ({
      t: "config.state";
    } & ConfigStatePayload);

export const CONTROL_TYPES = [
  "session.hello",
  "session.snapshot",
  "session.end",
  "link.status",
  "config.apply",
  "action.pin",
  "rundown.save",
  "rundown.state",
  "filter.append",
  "theme.save",
  "theme.state",
  "storage.save",
  "storage.state",
  "secrets.set",
  "secrets.state",
  // 末两枚 = DEC-92 的参数配置写盘通道，**声明序照 Go 的 `internal/contract/events.go` →
  // `ControlTypes`**（DEC-117 把这两枚收进型集：此前浏览器侧 `classifyEnvelope` 按「未知 type 静默
  // 忽略」丢掉 `config.state` 回执，于是「点了保存、页面永远不给结果」）。
  "config.save",
  "config.state",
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

/** 判定事件是否属于观众可见层五类（REQ-10 的单一判定点，DEC-96 甲 之后含 `chat.raw`） */
export function isOverlayEventType(t: string): boolean {
  return (OVERLAY_EVENT_TYPES as readonly string[]).includes(t);
}

/**
 * REQ-11 的礼物阈值默认值。声明处从 `config.ts` 挪到本文件，理由是**观众可见层也要读它**：
 * 上屏事件流按 ≥ 阈值筛礼物（T-1.5），而 `config.ts` 是 Node 侧入口（`身份码` /
 * `access_secret` 这些词必须写在其中，进了上屏产物就破 REQ-21 / DEC-14 被拒③）。
 * 配置校验侧仍由 `config.ts` 具名再导出，全仓只有这一处 `= 5000`。
 */
export const DEFAULT_GIFT_COIN = 5000;

/**
 * 礼物的**批量总价值**（REQ-11 的比较量）：单件价 × 连击数。
 * 原实现在 `apps/gateway/src/timeline.ts`，本棒挪来是因为阈值判定在两侧都要跑（网关计
 * `giftQualifiedCount`、上屏筛事件流条目），一份式子写两遍会漂（一次连击是否达标必须同判）。
 */
export function giftQualifiedValue(event: Extract<Normalized, { t: "event.gift" }>): number {
  return event.coinValue * event.count;
}

/** 达标判定（≥ 阈值才算达标；边界值礼物由桩时间线专门构造，见 docs/02 §4.3） */
export function isGiftQualified(
  event: Extract<Normalized, { t: "event.gift" }>,
  giftCoin: number,
): boolean {
  return giftQualifiedValue(event) >= giftCoin;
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

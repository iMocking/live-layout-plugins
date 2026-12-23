/**
 * 指标白名单（docs/02 §3.3，REQ-9 / REQ-14 / REQ-19 / DEC-10 / DEC-20）
 *
 * 写死在共享包且**可枚举**：T-0.3 的验收方法要求「白名单常量可枚举，且看过/在线/粉丝数
 * 三项被标注为仅非官方来源且默认关闭」。M1 的 HUD 渲染断言（AC-A-10）直接枚举这张表比对。
 */
import { EMPTY_VALUE_PLACEHOLDER } from "./common.js";

export const METRIC_KEYS = [
  "likeTotal",
  "guardCount",
  "giftQualifiedCount",
  "superChatCount",
  "liveDuration",
  "pinText",
  "followCount",
  "watched",
  "online",
  "fans",
] as const;

export type MetricKey = (typeof METRIC_KEYS)[number];

/**
 * 观众可见层**允许**出现的指标键（REQ-19 的类型面，DEC-79）。
 *
 * 单列一张 `as const` 表是为了让「把 ops 层键传进播出面渲染」在**编译期**就红，
 * 而不是靠运行期过滤（运行期过滤要往 on-air chunk 里加代码，余量只有几十字节）。
 * 它与 `METRIC_WHITELIST` 的 `layer` 字段必须逐项一致 —— 由 shared 测试对账，改一边就红。
 */
export const OVERLAY_METRIC_KEYS = [
  "likeTotal",
  "guardCount",
  "giftQualifiedCount",
  "superChatCount",
  "liveDuration",
  "pinText",
  "followCount",
] as const satisfies readonly MetricKey[];
export type OverlayMetricKey = (typeof OVERLAY_METRIC_KEYS)[number];

export type MetricValue = number | string | null;

/** 官方长连消息类型名（docs/02 §4.1，仅作映射标注，不代表已联调） */
export const OFFICIAL_MESSAGE_TYPES = [
  "LIVE_OPEN_PLATFORM_DM",
  "SEND_GIFT",
  "GUARD",
  "SUPER_CHAT",
  "LIKE",
  "LIVE_ROOM_ENTER",
  "LIVE_START",
  "LIVE_END",
] as const;

/** 非官方通道事件名（docs/02 §4.2；enhancer 专用，默认关） */
export const ENHANCER_EVENT_TYPES = [
  "WATCHED_CHANGE",
  "ONLINE_RANK_COUNT",
  "ROOM_REAL_TIME_MESSAGE_UPDATE",
] as const;

export interface MetricDefinition {
  key: MetricKey;
  /** 展示名（本机层与调试态用） */
  label: string;
  /** 官方长连来源；null = 官方清单中无对应类型（DEC-20） */
  officialType: string | null;
  /** 非官方来源事件名；null = 无 */
  enhancerType: string | null;
  /** true = 只能来自非官方通道（REQ-19） */
  enhancerOnly: boolean;
  /** 出厂默认是否渲染 */
  defaultOn: boolean;
  /** 渲染层：overlay = 观众可见层；ops = 只允许出现在本机层（REQ-19） */
  layer: "overlay" | "ops";
  /** 无值时的显示形态（REQ-14：em dash） */
  emptyForm: string;
  /** 来源标注（追溯用，不是可选字段） */
  note: string;
}

const def = (d: MetricDefinition): MetricDefinition => Object.freeze(d);

/** 白名单本体：顺序即 HUD 展示顺序 */
export const METRIC_WHITELIST: readonly MetricDefinition[] = Object.freeze([
  def({
    key: "likeTotal",
    label: "点赞累计",
    officialType: "LIKE",
    enhancerType: null,
    enhancerOnly: false,
    defaultOn: true,
    layer: "overlay",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "官方长连累计值（REQ-9）",
  }),
  def({
    key: "guardCount",
    label: "上舰事件数",
    officialType: "GUARD",
    enhancerType: null,
    enhancerOnly: false,
    defaultOn: true,
    layer: "overlay",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "按事件计数",
  }),
  def({
    key: "giftQualifiedCount",
    label: "达标礼物数",
    officialType: "SEND_GIFT",
    enhancerType: null,
    enhancerOnly: false,
    defaultOn: true,
    layer: "overlay",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "按 thresholds.giftCoin 以 ≥ 过滤后计数（REQ-11）",
  }),
  def({
    key: "superChatCount",
    label: "Super Chat 数",
    officialType: "SUPER_CHAT",
    enhancerType: null,
    enhancerOnly: false,
    defaultOn: true,
    layer: "overlay",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "按事件计数",
  }),
  def({
    key: "liveDuration",
    label: "直播进行时长",
    officialType: "LIVE_START / LIVE_END",
    enhancerType: null,
    enhancerOnly: false,
    defaultOn: true,
    layer: "overlay",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "由 metric.live 状态推进（docs/02 §3.2）",
  }),
  def({
    key: "pinText",
    label: "翻牌提问文本",
    officialType: "LIVE_OPEN_PLATFORM_DM",
    enhancerType: null,
    enhancerOnly: false,
    defaultOn: false,
    layer: "overlay",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "默认关闭（DEC-65：HUD 只留六格图标指标）；置顶事件仍走 feed 的 pin 行；候选来源随模式而变，受限原因见 DEC-19",
  }),
  def({
    key: "followCount",
    label: "新关注",
    officialType: null,
    enhancerType: "ROOM_REAL_TIME_MESSAGE_UPDATE",
    enhancerOnly: false,
    defaultOn: true,
    layer: "overlay",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "官方类型清单中无关注事件；真实运行时 enhancer 关闭则该类型不产生（DEC-20）",
  }),
  def({
    key: "watched",
    label: "看过",
    officialType: null,
    enhancerType: "WATCHED_CHANGE",
    enhancerOnly: true,
    defaultOn: false,
    layer: "ops",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "仅非官方来源，默认关闭，且开启后也只在本机层显示（REQ-19）",
  }),
  def({
    key: "online",
    label: "在线",
    officialType: null,
    enhancerType: "ONLINE_RANK_COUNT",
    enhancerOnly: true,
    defaultOn: false,
    layer: "ops",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "有上限截断，即便开启也不是真在线数（DEC-10）",
  }),
  def({
    key: "fans",
    label: "粉丝数",
    officialType: null,
    enhancerType: "ROOM_REAL_TIME_MESSAGE_UPDATE",
    enhancerOnly: true,
    defaultOn: false,
    layer: "ops",
    emptyForm: EMPTY_VALUE_PLACEHOLDER,
    note: "仅非官方来源，默认关闭（REQ-19）",
  }),
]);

/** enhancer 专属且默认关闭的三项（T-0.3 验收断言的目标） */
export const ENHANCER_ONLY_KEYS: readonly MetricKey[] = Object.freeze(
  METRIC_WHITELIST.filter((m) => m.enhancerOnly).map((m) => m.key),
);

export function metricByKey(key: string): MetricDefinition | undefined {
  return METRIC_WHITELIST.find((m) => m.key === key);
}

export function isMetricKey(value: unknown): value is MetricKey {
  return typeof value === "string" && (METRIC_KEYS as readonly string[]).includes(value);
}

/** 默认配置下观众可见层应当渲染的指标项（AC-A-10 的比对基准）；键序即渲染顺序 */
export function overlayDefaultMetricKeys(): OverlayMetricKey[] {
  return METRIC_WHITELIST.filter((m) => m.layer === "overlay" && m.defaultOn).map(
    (m) => m.key,
  ) as OverlayMetricKey[];
}

/** 任何情况下都不允许进入观众可见层的指标项（REQ-19） */
export function overlayForbiddenMetricKeys(): MetricKey[] {
  return METRIC_WHITELIST.filter((m) => m.layer !== "overlay").map((m) => m.key);
}

export type MetricMap = Partial<Record<MetricKey, MetricValue>>;

export function emptyMetricMap(): MetricMap {
  return Object.fromEntries(METRIC_KEYS.map((k) => [k, null])) as MetricMap;
}

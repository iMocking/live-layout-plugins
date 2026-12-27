/**
 * T-1.5 / T-1.6 · 上屏事件流的模型与标记（纯函数，Node 侧可直接调用）
 *
 * 三条口径都在这里，不在 DOM 里：
 *  1. **五类**（REQ-10 / DEC-3 / DEC-96 甲）：判定复用共享包的 `isOverlayEventType`，本文件不再写一遍
 *     类型清单 —— 观众可见层允许什么事件，只有一个判定点。第五枚 `chat.raw`（普通弹幕）是
 *     DEC-96 §7 Q3 裁甲 之后进来的；它承载未经人工审核的观众内容，因此 REQ-17 的名单强制点
 *     是这条改判的前置（DEC-96 §10.2），上屏面自身不做任何名单判定。
 *  2. **阈值**（REQ-11）：复用同一条 `isGiftQualified`（网关计 `giftQualifiedCount` 用的也是
 *     它）。阈值取值走 `FeedPolicy.giftCoin` 注入，本文件不写 5000。
 *  3. **滚动窗口**（REQ-10 的容量面）：只留最后 N 条，超出丢最旧 —— 上限是节点数，
 *     不是计时器。这里没有「几秒后淡出」那类常驻调度（REQ-8 / AC-A-09）。
 *     弹幕**与其余四类共用同一个窗口**（DEC-96 甲 的既定取舍，不单独开档、不做配额）：
 *     代价是真房里高频率的弹幕会把上舰 / 关注挤出去，这是画面取舍而非缺陷。
 *
 * 输出是 markup 字符串（与 `hud/hud.ts` 的 `renderCells` 同一形制）：条目由 `link/bind.ts`
 * 一次性写进 `.lh-feed` 容器的 `innerHTML`，而槽位本身的几何始终来自 `--lh-slot-feed-*`。
 * 上屏文本一律过 `escapeText`：昵称与弹幕是外部数据，不能让一条 `</span>` 改掉画面结构。
 */
import {
  EMPTY_VALUE_PLACEHOLDER,
  isGiftQualified,
  isOverlayEventType,
  type Normalized,
} from "@soforge/live-layout-shared";

/**
 * 观众可见层的滚动窗口条数。与 `packages/shared/src/config.ts` 里 `feed.maxItems` 的示例值
 * 同数（那边是配置表、不可从浏览器入口取，DEC-35 也禁止上屏侧读快照的配置投影）；
 * 一致性由 `packages/stage/test/feed.test.mjs` 现读配置表文本比对，改一处就会红。
 */
export const FEED_WINDOW = 8;

/** 五类事件的展示档（类名与标签都挂在它上面，不给每种线上 type 单独开一档） */
export type FeedKind = "guard" | "gift" | "follow" | "pin" | "chat";

/** 线上 type → 展示档；判定与 `OVERLAY_EVENT_TYPES` 同源，五类之外的都拿不到档位 */
const FEED_KIND_BY_TYPE: Readonly<Record<string, FeedKind>> = Object.freeze({
  "event.guard": "guard",
  "event.gift": "gift",
  "event.follow": "follow",
  "pin.ask": "pin",
  "chat.raw": "chat",
});

/** 展示标签（图形化留给后续皮肤；这里只有文本档，且不带任何色值） */
export const FEED_LABELS: Readonly<Record<FeedKind, string>> = Object.freeze({
  guard: "上舰",
  gift: "礼物",
  follow: "新关注",
  pin: "翻牌",
  chat: "弹幕",
});

export interface FeedEntry {
  /** DOM 稳定键：连接内序号 + 类型，重排时用来判断「哪一条是新的」 */
  id: string;
  kind: FeedKind;
  label: string;
  /** 已拼好的一行正文（不含标签），上屏前已按外部数据转义 */
  text: string;
  ts: number;
}

export interface FeedPolicy {
  /** 礼物阈值（REQ-11）；`null` = 本机尚未取得阈值，礼物条目一律不上屏（见 `feedEntryFor`） */
  giftCoin: number | null;
}

/** HTML 文本转义：外部数据（昵称 / 弹幕 / 礼物名）进 markup 的唯一通道 */
export function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 主体名：昵称缺失时回落空占位（REQ-14 的「无值不是空白」同样适用于事件流） */
function actorName(event: Normalized & { actor?: { nickname?: string } }): string {
  const name = event.actor?.nickname?.trim() ?? "";
  return name === "" ? EMPTY_VALUE_PLACEHOLDER : escapeText(name);
}

/** 展示档判定：非五类事件（指令弹幕、进场提示、Super Chat…）在这里就被挡掉 */
export function feedKindOf(type: string): FeedKind | null {
  if (!isOverlayEventType(type)) return null;
  return FEED_KIND_BY_TYPE[type] ?? null;
}

/**
 * 一条归一化事件 → 事件流条目。返回 `null` 的三种情况都必须**静默**：
 * 非五类事件（REQ-10）、低于阈值的礼物（REQ-11）、拿不到阈值的礼物。
 *
 * 阈值未知（`giftCoin: null`）时礼物条目一律不上屏：宁可少画一类，也不把未达标的礼物
 * 推到观众面前 —— REQ-11 是上屏面的收口判据，宽松回落会让它失效。
 *
 * `meta` 是这条事件在链路上的坐标（连接内序号 + 时刻）：快照里的历史事件与实时帧共用
 * 一个构造函数，序号只用来做 DOM 稳定键与「哪一条最新」的判定。
 */
export function feedEntryFor(
  event: Normalized,
  meta: { seq: number; ts: number },
  policy: FeedPolicy,
): FeedEntry | null {
  const kind = feedKindOf(event.t);
  if (!kind) return null;
  const base = {
    id: `${meta.seq}-${event.t}`,
    ts: meta.ts,
    kind,
    label: FEED_LABELS[kind],
  };

  if (event.t === "event.gift") {
    if (policy.giftCoin === null) return null;
    if (!isGiftQualified(event, policy.giftCoin)) return null;
    return {
      ...base,
      text: `${actorName(event)} 送出 ${escapeText(event.giftName)} ×${String(event.count)}`,
    };
  }
  if (event.t === "event.guard") {
    const months = typeof event.months === "number" ? ` · ${String(event.months)} 个月` : "";
    return { ...base, text: `${actorName(event)} 上舰 ${escapeText(event.tier)}${months}` };
  }
  if (event.t === "event.follow") {
    return { ...base, text: `${actorName(event)} 关注了直播间` };
  }
  // `origin`（open / unofficial）不进画面：观众不需要知道这条弹幕走的哪条链路，
  // 该口径由网关侧与本机层承担（DEC-96 甲）
  if (event.t === "chat.raw") {
    return { ...base, text: `${actorName(event)}: ${escapeText(event.text)}` };
  }
  if (event.t === "pin.ask") {
    return { ...base, text: escapeText(event.text) };
  }
  return null;
}

/** 滚动窗口：留最新 N 条（尾部），并保证 N ≥ 1 —— 上限是节点数，不需要计时器 */
export function clipFeed(entries: readonly FeedEntry[], max: number = FEED_WINDOW): FeedEntry[] {
  const limit = Math.max(1, Math.floor(max));
  return entries.length <= limit ? [...entries] : entries.slice(entries.length - limit);
}

/** 最新一条才带脉冲类（一次事件一次脉冲，回基线由 CSS 的有限次动画负责） */
export function isFreshest(entries: readonly FeedEntry[], entry: FeedEntry): boolean {
  const last = entries[entries.length - 1];
  return last !== undefined && last.id === entry.id;
}

function itemMarkup(entry: FeedEntry, fresh: boolean): string {
  const state = fresh ? " lh-feed-item--new" : "";
  return (
    `      <div class="lh-feed-item lh-feed-item--${entry.kind}${state}" data-feed="${entry.kind}"` +
    ` data-feed-id="${escapeText(entry.id)}">` +
    `<span class="lh-feed-label">${entry.label}</span>` +
    `<span class="lh-feed-text">${entry.text}</span>` +
    `</div>`
  );
}

/** 事件流条目序列 → markup（空序列返回空串：容器在 `hud.ts` 里已经挂好，不靠这里补骨架） */
export function renderFeed(entries: readonly FeedEntry[]): string {
  return entries.map((entry) => itemMarkup(entry, isFreshest(entries, entry))).join("\n");
}

/**
 * 事件流空态的两档文案（DEC-104 档①）：「没有数据源」与「有数据源但没过阈值」是两件事，
 * 挤进同一句话就对主播撒了谎——用户实测「配了房号仍无弹幕」最难归因的正是这一句
 * （docs/design/danmaku-ledger-and-room-credentials.md §9 末条与 §0.10 末条）。
 *
 * - "events"：通道在跑，事件被阈值 / 筛选 / 名单挡在门外（REQ-14 的原句口径）；
 * - "channel"：网关报数据通道未就绪（`link.status` 内层 `state === "unconfigured"`）。
 *
 * 只出这一句低对比文案，**不外显理由码**：`LinkStatus.reasonCode` 的既有分工是「供本机层排障，
 * 观众可见层只显示低对比标记」（packages/shared/src/common.ts），归因面在 ops 的链路读数与
 * DEC-101 那套中文理由标签。
 */
export const EMPTY_FEED_TEXT = Object.freeze({
  events: "暂无达标事件",
  channel: "数据通道未接入",
} as { events: string; channel: string });

/** 空态档位（由 `link.status` 的通道位选出，见 bind.ts 的 computePatch） */
export type EmptyFeedKind = keyof typeof EMPTY_FEED_TEXT;

/** 空态：一条 em dash 行，与指标格的无值形态同一词汇（REQ-14） */
export function renderEmptyFeed(kind: EmptyFeedKind = "events"): string {
  return '      <div class="lh-feed-empty" data-feed="empty">' + EMPTY_FEED_TEXT[kind] + "</div>";
}

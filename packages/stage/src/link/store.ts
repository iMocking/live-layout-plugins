/**
 * T-1.4 / T-1.7 · 入站帧的内存态（上屏与本机共用同一套模型，画法各自在 `bind.ts` / 后续面板）
 *
 * 这一层是**模型**，不认识 DOM，也不 import 任何渲染模块（`hud/` 不在依赖里）：
 * ops 侧要复用同一套消费逻辑，而 `ops-entry.test.mjs` 禁止本机层引用上屏渲染模块。
 * 指标值 → 单元格文本的换算在 `hud/hud.ts` 的 `metricCellValues()`，只有上屏入口把它接起来。
 *
 * 四条口径：
 *  1. **快照只取核心字段**（DEC-35 / AC-A-52）：`session.snapshot` 的载荷里，网关注入了
 *     配置投影 / 链路状态 / 会话内部读数三项扩展，本文件**一处都不读** —— 全部快照访问都走
 *     `SNAPSHOT_CORE_FIELDS` 那枚白名单与 `readSnapshotCore()`，所以「上屏面不消费扩展字段」
 *     是一个收口点而不是一句注释。本机层要读扩展（T-2.7 的诊断面）请在
 *     `src/ops/collect.ts` 那条路上加，它不在观众可见层的模块图里。
 *  2. **事件驱动，无常驻计时器**（REQ-8 / DEC-6 / browser-resident-loop）：直播时长不是
 *     自走的钟，而是「快照给出锚点 + 每来一帧数据按锚点推算」。断链时它停在最后已知值，
 *     重连收到新快照时被对齐 —— 这正是 REQ-13 要求的语义，不是它的副作用。
 *  3. **礼物阈值是注入的**（REQ-11）：`giftCoin` 来自本机配置（默认值 `DEFAULT_GIFT_COIN`），
 *     **不**从快照的 config 投影里取（第 1 条）。拿不到阈值（`null`）时礼物条目一律不上屏。
 *  4. **`session.end` 清空事件键**（docs/02 §3.1）：指标回到空占位、事件流回到空态行，
 *     槽位几何与边框一概不动 —— 清的是数据，不是画面。
 *  5. **主题是网关下发的权威投影**（DEC-61～DEC-64）：`theme.state` 只把解析后的主题对象
 *     原样存下，本文件不做主题校验、不 import `theme.ts` 的运行时 —— 那套判定只属于本机层
 *     与网关，观众可见层的产物里不该多出一份校验器。
 *
 * 未知 / 畸形 / 高版本帧在这里**不会出现**：`link/client.ts` 已经把过 `classifyEnvelope`，
 * 三条忽略路径只加传输计数。本层的 `ignored` 只表示「已接受但上屏面无动作」。
 */
import {
  DEFAULT_GIFT_COIN,
  applyEventToMetrics,
  emptyMetricMap,
  isGiftQualified,
  type Envelope,
  type LinkState,
  type MetricMap,
  type Normalized,
} from "@soforge/live-layout-shared";
import type { ResolvedTheme, ThemeConfig } from "@soforge/live-layout-shared/theme";
import { clipFeed, feedEntryFor, FEED_WINDOW, type FeedEntry } from "../feed/feed.ts";

/** `session.snapshot` 允许被消费的核心字段（DEC-35 / AC-A-52 的收口点，扩展三项不在其中） */
export const SNAPSHOT_CORE_FIELDS = ["seq", "metrics", "events"] as const;

/** 快照核心读形：其它字段（含网关注入的三项扩展）一律不进这个对象 */
export interface SnapshotCore {
  seq: number | null;
  metrics: MetricMap;
  events: Normalized[];
}

/**
 * 一条已接受的 envelope → 快照核心。
 *
 * 只按 `SNAPSHOT_CORE_FIELDS` 取键，扩展字段即便在载荷里存在也被丢掉（不复制、不引用）。
 * 类型一律现校：载荷来自外部链路，`metrics` / `events` 的形状由网关保证但不由编译器保证。
 */
export function readSnapshotCore(payload: Record<string, unknown>): SnapshotCore {
  const metrics = payload["metrics"];
  const events = payload["events"];
  const seq = payload["seq"];
  return {
    seq: typeof seq === "number" && Number.isFinite(seq) ? seq : null,
    metrics: metrics && typeof metrics === "object" ? (metrics as MetricMap) : emptyMetricMap(),
    events: Array.isArray(events) ? (events as Normalized[]) : [],
  };
}

/** 本层对一帧的处置（测试与诊断读口都用它，别用返回值猜类型） */
export type ApplyKind = "snapshot" | "event" | "control" | "ignored";

/** 链路标记的外显形态：状态档 + 已拼好的低对比文本 + 最后已知时刻 */
export interface StatusView {
  /** 契约四档（`LinkState`）：网关 `link.status` 的 degraded 会盖在 connected 之上 */
  state: LinkState;
  /** 上屏文本（REQ-13：链路态 + 最后已知时刻）；无数据时是空占位，不是空白 */
  text: string;
  /** 最后一个**携带数据**的帧的本地时刻；null = 从未收到 */
  lastKnownTs: number | null;
  /**
   * 网关 `link.status` 内层报回来的**数据通道**态（DEC-104）；null = 这一场还没收到过该帧。
   *
   * 它与 `state` 是两条轴，别合并：`state` 是这条页面与网关之间的 WS 相位，
   * `channel` 是网关与真实数据源之间的通道态。`connected + unconfigured` 是合法组合
   * （页面连上了网关、通道没就绪），而它正是「配了房号却没弹幕」在画面上唯一能落地的证据。
   * 本批只把它交给事件流空态分流，不参与 `state` 推导——那条（档②）要动链路语义与既有
   * AC 读数，代价明显更大，仍待裁（docs/design/danmaku-ledger-and-room-credentials.md §9 末条）。
   *
   * 2027-01-01 追注（DEC-91 §7 项 3「只改角落词」）：上面那句「仍待裁」的档②**仍未落**——
   * 通道位依旧不参与 `state` 推导，`status().state` 的取值域还是 `LinkState` 四档，本字段也仍
   * 是独立的第二条轴。裁下来的是角落词这一半：`phase` 给到 `connected` 而通道位是
   * `unconfigured` 时，角落词不再取 `STATUS_WORDS.connected`（「实时」），改取
   * `CHANNEL_UNCONFIGURED_CORNER_WORD`，分流点只在 `status()` 的 `text` 组装处。同批被明确裁掉
   * 的相反面是「服务端把 `degraded` 置 true 判红」，本层因此**不**动 `gatewayDegraded`。
   */
  channel: LinkState | null;
}

export interface StoreCounters {
  /** 被消费的快照数（重连对齐的证据） */
  snapshots: number;
  /** 被消费的事件帧数（含被五类判定筛掉的：它们仍算「看过」） */
  events: number;
  /** 进入事件流窗口的条目数（五类 + 阈值达标） */
  feedApplied: number;
  /** 链路状态帧数 */
  linkStatus: number;
  /** `session.end` 处置次数 */
  sessionEnds: number;
  /** 已接受但上屏面无动作的帧（config.apply / action.pin…） */
  ignored: number;
}

export interface StoreOptions {
  /** 礼物阈值（REQ-11）；`null` = 未知 ⇒ 礼物条目与达标计数都不动 */
  giftCoin?: number | null;
  /** 事件流窗口条数，默认与 `FEED_WINDOW` 同源 */
  maxFeed?: number;
  /** 本地时钟：测试注入，页面用默认 `Date.now` */
  now?: () => number;
}

export interface LinkStore {
  /** 应用一条已接受的 envelope */
  applyEnvelope(envelope: Envelope): ApplyKind;
  /** 传输层相位（`client.ts` 的 onPhase 打进来；原因码留在客户端计数面上，不复制一份） */
  setPhase(phase: LinkState): void;
  metrics(): MetricMap;
  feed(): FeedEntry[];
  status(): StatusView;
  counters(): StoreCounters;
  /** 当前解析后的主题（`theme.state` 一次都没收到时为 null，画法层用默认令牌） */
  theme(): ResolvedTheme | null;
  /** 当前持久化口径的主题配置（预设 + 覆盖），编辑器回显用 */
  themeConfig(): ThemeConfig | null;
  /** 主题修订号（网关每次成功保存 +1；还没收到主题帧时为 null） */
  themeRev(): number | null;
  /** 数据面变化订阅：返回退订函数。链路只在这里通知画法层，不自建循环 */
  subscribe(listener: () => void): () => void;
}

/** 状态词（只在链路标记里出现；与指标格的 em dash 是两套词汇——后者是「无值」，前者是「无链路」） */
export const STATUS_WORDS: Readonly<Record<LinkState, string>> = Object.freeze({
  connected: "实时",
  degraded: "链路降级",
  disconnected: "已断链",
  unconfigured: "未配置网关",
});

/**
 * 通道位为 `unconfigured` 时角落位改念的词（DEC-91 §7 项 3「只改角落词」，2027-01-01 追注）。
 *
 * 这是一枚**显示层常量**，不是第五枚 `LinkState`：`status().state` 的取值域仍是契约四档，
 * 分流只发生在 `text` 的组装处（见 `status()`），通道位依旧不折进档位（档② 不落）。
 * 措辞与事件流空态那侧的 `EMPTY_FEED_TEXT.channel`（「数据通道未接入」，`feed/feed.ts`）同轴
 * 而不逐字重复：角落要短——播出面的自有面有字节预算（`test/bundle-purity.test.mjs` 的
 * `ON_AIR_LIMIT` / `ON_AIR_BASELINE` / `ON_AIR_GROWTH` 三臂），本词 UTF-8 现数 15 字节，
 * 比被它顶掉的「实时」多 9 字节、比正文那句「数据通道未接入」少 6 字节。
 */
export const CHANNEL_UNCONFIGURED_CORNER_WORD = "通道未就绪";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 最后已知时刻的外显（本地时、秒级精度；`EMPTY_VALUE_PLACEHOLDER` 由调用侧负责） */
export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 事件派生的指标键（`session.end` 要清的那一片；边框与槽位不动） */
const EVENT_METRIC_KEYS = [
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
] as const satisfies readonly (keyof MetricMap)[];

/** 一次性通知所有监听者：监听者自己坏掉不能拖垮链路，所以逐个 try/catch */
function notify(listeners: readonly (() => void)[]): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // 画法层坏 ≠ 链路坏（与 client.ts 的 applyFailures 同一处置）
    }
  }
}

/**
 * 造一个内存态存储。上屏入口与 ops 入口各持一个实例（两条连接、两份状态，DEC-21 的
 * 「每视图一条连接」在模型侧的对应物）。
 */
export function createStore(opts: StoreOptions = {}): LinkStore {
  const giftCoin = opts.giftCoin === undefined ? DEFAULT_GIFT_COIN : opts.giftCoin;
  const maxFeed = opts.maxFeed ?? FEED_WINDOW;
  const now = opts.now ?? (() => Date.now());

  let metrics: MetricMap = emptyMetricMap();
  let feed: FeedEntry[] = [];
  let phase: LinkState = "unconfigured";
  /** 网关 `link.status` 的降级位；null = 这一场还没收到过该帧 */
  let gatewayDegraded: boolean | null = null;
  /** 网关报的数据通道态（DEC-104）；null = 还没收到该帧，此时按「不知道」画 */
  let channelState: LinkState | null = null;
  let lastKnownTs: number | null = null;
  /** 时长锚点：`atTs` 时刻的时长是 `seconds`；`live` 结束后 anchor 关闭、数值冻结 */
  let liveAnchor: { seconds: number; atTs: number } | null = null;
  let liveEnded = false;
  /** 事件序号：快照与实时帧共用一条序号流，只用于 DOM 稳定键与「哪条最新」 */
  let seq = 0;
  let resolvedTheme: ResolvedTheme | null = null;
  let persistedTheme: ThemeConfig | null = null;
  let themeRev: number | null = null;
  const counters: StoreCounters = {
    snapshots: 0,
    events: 0,
    feedApplied: 0,
    linkStatus: 0,
    sessionEnds: 0,
    ignored: 0,
  };
  const listeners = new Set<() => void>();

  function touch(): void {
    notify([...listeners]);
  }

  /** 时长是「按锚点推算」的派生值，不是一条自走的钟（见文件头第 2 条） */
  function syncLiveDuration(): void {
    if (liveAnchor === null || liveEnded) return;
    const elapsed = Math.max(0, Math.floor((now() - liveAnchor.atTs) / 1000));
    metrics = { ...metrics, liveDuration: liveAnchor.seconds + elapsed };
  }

  /** 一帧携带数据：刷新最后已知时刻（REQ-13 的「最后已知值时间」） */
  function markData(ts: number): void {
    lastKnownTs = ts;
  }

  function pushFeed(event: Normalized): void {
    seq += 1;
    const entry = feedEntryFor(event, { seq, ts: now() }, { giftCoin });
    if (!entry) return;
    counters.feedApplied += 1;
    feed = clipFeed([...feed, entry], maxFeed);
  }

  function applyEvent(event: Normalized): ApplyKind {
    counters.events += 1;
    markData(now());
    metrics = applyEventToMetrics(metrics, event);
    if (event.t === "event.gift" && giftCoin !== null && isGiftQualified(event, giftCoin)) {
      const current =
        typeof metrics.giftQualifiedCount === "number" ? metrics.giftQualifiedCount : 0;
      metrics = { ...metrics, giftQualifiedCount: current + 1 };
    }
    if (event.t === "metric.live") {
      if (event.state === "started") {
        liveEnded = false;
        liveAnchor = { seconds: 0, atTs: now() };
        metrics = { ...metrics, liveDuration: 0 };
      } else {
        liveEnded = true;
        syncLiveDuration();
      }
    }
    pushFeed(event);
    touch();
    return "event";
  }

  function applySnapshot(env: Envelope): ApplyKind {
    const core = readSnapshotCore((env.payload ?? {}) as Record<string, unknown>);
    counters.snapshots += 1;
    markData(now());
    // 快照是权威投影：整表替换而不是并集，重连后已被网关清零的键不会复活
    metrics = { ...emptyMetricMap(), ...core.metrics };
    const seconds = metrics.liveDuration;
    liveAnchor =
      typeof seconds === "number" && Number.isFinite(seconds) && !liveEnded
        ? { seconds, atTs: now() }
        : null;
    seq = core.seq ?? 0;
    // 历史事件按序重建窗口：与实时帧同一个构造函数，所以五类判定与阈值只有一处口径。
    // 序号在循环里推进，实时帧才不会再用到快照已经用过的号（DOM 稳定键要唯一）。
    const rebuilt: FeedEntry[] = [];
    for (const event of core.events) {
      seq += 1;
      const entry = feedEntryFor(event, { seq, ts: env.ts }, { giftCoin });
      if (entry) rebuilt.push(entry);
    }
    feed = clipFeed(rebuilt, maxFeed);
    counters.feedApplied += rebuilt.length;
    touch();
    return "snapshot";
  }

  function applyThemeState(payload: Record<string, unknown>): ApplyKind {
    const { theme, config, rev } = payload;
    if (theme && typeof theme === "object") resolvedTheme = theme as ResolvedTheme;
    if (config && typeof config === "object") persistedTheme = config as ThemeConfig;
    if (typeof rev === "number" && Number.isFinite(rev)) themeRev = rev;
    touch();
    return "control";
  }

  function applyLinkStatus(payload: Record<string, unknown>): ApplyKind {
    counters.linkStatus += 1;
    gatewayDegraded = payload["degraded"] === true;
    // 载荷真实形制是顶层 degraded / reasonCode + 内层 status{kind,state,…}（internal/hub/hub.go
    // 的 PublishStatus）。认档用 STATUS_WORDS 的键集而不是再抄一份四枚字面：本层对外显的
    // 不变量正是「每一档都有词」，漏一档会在角落标记上现形。
    const inner = payload["status"] as Record<string, unknown> | undefined;
    const state = inner && typeof inner === "object" ? inner["state"] : undefined;
    channelState = typeof state === "string" && state in STATUS_WORDS ? (state as LinkState) : null;
    touch();
    return "control";
  }

  function applySessionEnd(): ApplyKind {
    counters.sessionEnds += 1;
    markData(now());
    // docs/02 §3.1「清空事件键但保留边框」：只清数据面的那一片，几何与槽位一概不动
    const cleared: Record<string, unknown> = { ...metrics };
    for (const key of EVENT_METRIC_KEYS) cleared[key] = null;
    metrics = cleared as MetricMap;
    feed = [];
    liveAnchor = null;
    liveEnded = true;
    gatewayDegraded = null;
    touch();
    return "control";
  }

  return {
    applyEnvelope(envelope) {
      const payload = (envelope.payload ?? {}) as Record<string, unknown>;
      switch (envelope.type) {
        case "session.snapshot":
          return applySnapshot(envelope);
        case "link.status":
          return applyLinkStatus(payload);
        case "theme.state":
          return applyThemeState(payload);
        case "session.end":
          return applySessionEnd();
        case "session.hello":
        case "config.apply":
        case "action.pin":
        case "rundown.save":
        case "rundown.state":
        case "filter.append":
        case "theme.save":
          // 已接受但上屏面无动作：控制帧不改画面，本机层的消费面在 ops/collect.ts
          counters.ignored += 1;
          return "ignored";
        default:
          // 能到这里的一定是 EVENT_TYPES 之一（classifyEnvelope 已经拦下未知类型）
          return applyEvent({ t: envelope.type, ...payload } as Normalized);
      }
    },
    setPhase(next) {
      phase = next;
      // 传输层自己说断链时，网关那一位不能压住它：复位成「未收到降级帧」而不是「不降级」
      if (next !== "connected") gatewayDegraded = null;
      touch();
    },
    metrics() {
      syncLiveDuration();
      return { ...metrics };
    },
    feed() {
      return [...feed];
    },
    status() {
      syncLiveDuration();
      const state: LinkState =
        phase === "connected" && gatewayDegraded === true ? "degraded" : phase;
      // DEC-91 §7 项 3「只改角落词」（2027-01-01）：页面连着网关、网关却报数据通道未接入时，
      // 角落不能再念「实时」——「实时」宣称的是这条链路正在取数，而通道位说的是它没在取数。
      // 裁的就是这一处词：`state` 的算法一字未动（通道位不折进档位，档② 不落），
      // degraded / disconnected / 通道已接入的 connected 三档文案逐字不变。
      const word =
        state === "connected" && channelState === "unconfigured"
          ? CHANNEL_UNCONFIGURED_CORNER_WORD
          : STATUS_WORDS[state];
      const text = lastKnownTs === null ? word : `${word} · 最后已知 ${formatClock(lastKnownTs)}`;
      return { state, text, lastKnownTs, channel: channelState };
    },
    counters() {
      return { ...counters };
    },
    theme() {
      return resolvedTheme;
    },
    themeConfig() {
      return persistedTheme;
    },
    themeRev() {
      return themeRev;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

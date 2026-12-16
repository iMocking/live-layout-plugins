/**
 * T-1.7 · 本机层（ops）的收帧侧——**只收不画**（docs/03 T-1.7 / DEC-35 / DEC-51）
 *
 * 工单给这一棒的边界是「ops 侧只到能收帧」：同一套 link 客户端以 `view:"ops"` 建连，把入站帧
 * 交给下面这份内存态，供 T-2.2 ～ T-2.8 的面板消费。这里没有任何 DOM 写入，也不 import
 * 上屏渲染模块（`ops-entry.test.mjs` 那条「本机层不引用观众可见层渲染模块」正在盯这一点）。
 *
 * 与上屏面的三处刻意不同：
 *  1. **快照的三项网关扩展在这里读**（DEC-35 只把它们限定给本机层）：`config` / `link` /
 *     `session` 原样留在 `extensions()`，谁也不把它们折进上屏画面 —— 上屏那条路在
 *     `link/store.ts`，那里对这三项的引用命中为 0（AC-A-52）。
 *  2. **事件全量入缓冲**（REQ-16）：普通弹幕、进场提示、Super Chat 在本机可见；窗口是
 *     节点数上界 `OPS_EVENT_WINDOW`，溢出丢最旧，无常驻计时器。
 *  3. **`rundown.state` 是单播帧**（DEC-51）：只有发起过 hello / save 的那条 ops 连接收得到，
 *     这里就是它的唯一落点；`reasonCode` 只在被拒那一次出现（不新增状态键）。
 *
 * 顶栏两枚 chip（脏计数 / 被拒来源）**没有接**：现读没有可消费的计数源 —— 脏计数要等面板
 * 编辑态（T-2.2 ～ T-2.8 的界面层尚未落码），被拒来源只活在网关 `/status`（DEC-51 明确
 * 被拒不发回执帧），那是 T-2.7 的只读端点面。宁可留空，不伪造读数。
 */
import {
  applyEventToMetrics,
  emptyMetricMap,
  type Envelope,
  type LinkState,
  type MetricMap,
  type Normalized,
  type RundownItem,
} from "@live-layout/shared";

/**
 * 本机事件缓冲的条数上界（写在这一处，理由：ops 面板的滚动区一屏约十行，50 条够回看一段
 * 而不会让内存态跟着场次长度长；与网关侧 `opsBuffer` 是两件事——那是重连快照的取材窗口）。
 */
export const OPS_EVENT_WINDOW = 50;

/** 一条入站帧的本机记录（帧型与时刻是面板与诊断面的共同坐标） */
export interface OpsEventRecord {
  seq: number;
  type: string;
  ts: number;
  /** 已按契约解析过的事件载荷；控制类帧为 null */
  event: Normalized | null;
  payload: Record<string, unknown>;
}

/** 最近一次快照带来的三项网关扩展（本机层专用，DEC-35） */
export interface SnapshotExtensions {
  config: unknown;
  link: unknown;
  session: unknown;
}

/** 当日计划的权威投影（`rundown.state` 原样 + 本机收到的时刻） */
export interface RundownView {
  rev: number;
  items: RundownItem[];
  savedTs: number | null;
  reasonCode?: string;
  receivedTs: number;
}

export interface OpsCounters {
  frames: number;
  snapshots: number;
  events: number;
  /** 丢弃的最旧条目数（窗口溢出，与网关侧的缓冲丢弃分列） */
  dropped: number;
  rundownStates: number;
  linkStatuses: number;
  sessionEnds: number;
  /** 已接受但本机这层没动作的帧（config.apply 的回显由 T-2.4 消费） */
  unhandled: number;
  phase: LinkState;
}

export interface OpsCollector {
  applyEnvelope(envelope: Envelope): void;
  setPhase(phase: LinkState): void;
  metrics(): MetricMap;
  events(): OpsEventRecord[];
  extensions(): SnapshotExtensions | null;
  rundown(): RundownView | null;
  counters(): OpsCounters;
  subscribe(listener: () => void): () => void;
}

export interface OpsCollectorOptions {
  /** 本地时钟：测试注入 */
  now?: () => number;
  /** 事件缓冲上界，默认 `OPS_EVENT_WINDOW` */
  window?: number;
}

/** 控制类帧型（与 `CONTROL_TYPES` 同族；这里只用来分轨，不做二次校验） */
const CONTROL_FRAME_TYPES: readonly string[] = Object.freeze([
  "session.hello",
  "session.snapshot",
  "session.end",
  "link.status",
  "config.apply",
  "action.pin",
  "rundown.save",
  "rundown.state",
  "filter.append",
]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/**
 * 造本机层的收帧器。与上屏 `createStore()` 各一份实例：两条连接、两份状态（DEC-21）。
 * 载荷一律现校——链路给的是外部数据，坏帧在 `classifyEnvelope` 之前已被丢掉，
 * 但类型正确而内容奇怪的帧（`events` 不是数组）仍要在这里挡住，否则面板拿到就炸。
 */
export function createOpsCollector(opts: OpsCollectorOptions = {}): OpsCollector {
  const now = opts.now ?? (() => Date.now());
  const limit = Math.max(1, Math.floor(opts.window ?? OPS_EVENT_WINDOW));

  let metrics: MetricMap = emptyMetricMap();
  let events: OpsEventRecord[] = [];
  /**
   * 记录序号：单调递增，**不**从 `events.length` 推导——窗口溢出丢最旧之后长度会回缩，
   * 拿它当序号会让新条目复用到已发过的号（面板按 seq 回看时会串行）。
   * 快照对齐时以载荷的 `seq` 为基准续号，与上屏 `link/store.ts` 同一口径。
   */
  let seqCursor = 0;
  let extensions: SnapshotExtensions | null = null;
  let rundown: RundownView | null = null;
  let phase: LinkState = "unconfigured";
  const counters: OpsCounters = {
    frames: 0,
    snapshots: 0,
    events: 0,
    dropped: 0,
    rundownStates: 0,
    linkStatuses: 0,
    sessionEnds: 0,
    unhandled: 0,
    phase,
  };
  const listeners = new Set<() => void>();

  function touch(): void {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // 面板坏 ≠ 链路坏
      }
    }
  }

  function push(record: Omit<OpsEventRecord, "seq">): void {
    seqCursor += 1;
    events = [...events, { ...record, seq: seqCursor }];
    if (events.length > limit) {
      const overflow = events.length - limit;
      events = events.slice(overflow);
      counters.dropped += overflow;
    }
  }

  return {
    applyEnvelope(envelope) {
      counters.frames += 1;
      const payload = asRecord(envelope.payload);
      const ts = typeof envelope.ts === "number" ? envelope.ts : now();

      if (envelope.type === "session.snapshot") {
        counters.snapshots += 1;
        const raw = payload["metrics"];
        metrics = { ...emptyMetricMap(), ...(raw && typeof raw === "object" ? raw : {}) };
        const list = payload["events"];
        const incoming = Array.isArray(list) ? (list as Normalized[]) : [];
        // 序号基准取快照自带的 seq：重连对齐后本机续号才不会与历史条目重复
        const from = typeof payload["seq"] === "number" ? payload["seq"] : 0;
        events = incoming.map((event, i) => ({
          seq: from + i + 1,
          type: event.t,
          ts,
          event,
          payload: event as unknown as Record<string, unknown>,
        }));
        seqCursor = from + incoming.length;
        if (events.length > limit) {
          counters.dropped += events.length - limit;
          events = events.slice(events.length - limit);
        }
        extensions = {
          config: payload["config"],
          link: payload["link"],
          session: payload["session"],
        };
        touch();
        return;
      }

      if (envelope.type === "rundown.state") {
        counters.rundownStates += 1;
        const items = Array.isArray(payload["items"]) ? (payload["items"] as RundownItem[]) : [];
        const reason = payload["reasonCode"];
        rundown = {
          rev: typeof payload["rev"] === "number" ? payload["rev"] : 0,
          items,
          savedTs: typeof payload["savedTs"] === "number" ? payload["savedTs"] : null,
          ...(typeof reason === "string" ? { reasonCode: reason } : {}),
          receivedTs: now(),
        };
        touch();
        return;
      }

      if (envelope.type === "link.status") {
        counters.linkStatuses += 1;
        touch();
        return;
      }

      if (envelope.type === "session.end") {
        counters.sessionEnds += 1;
        events = [];
        rundown = null;
        touch();
        return;
      }

      if (CONTROL_FRAME_TYPES.includes(envelope.type)) {
        counters.unhandled += 1;
        touch();
        return;
      }

      // 其余是 EVENT_TYPES：本机层全量入缓冲（REQ-16），指标按共享谓词推进
      counters.events += 1;
      const event = { t: envelope.type, ...payload } as Normalized;
      metrics = applyEventToMetrics(metrics, event);
      push({ type: envelope.type, ts, event, payload });
      touch();
    },
    setPhase(next) {
      phase = next;
      counters.phase = next;
      touch();
    },
    metrics() {
      return { ...metrics };
    },
    events() {
      return [...events];
    },
    extensions() {
      return extensions;
    },
    rundown() {
      return rundown === null ? null : { ...rundown };
    },
    counters() {
      return { ...counters };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * 桩数据源（T-1.1 / docs/02 §3.4、§4.3 / REQ-20 / REQ-25 / DEC-7）
 *
 * 实现 `RoomEventSource`：把 `buildStubTimeline()` 的步骤按 `atMs` 排出去，
 * 事件走 `onEvent`（envelope），断链窗口走 `onStatus`（`LinkStatus`）。
 * 网关把 `LinkStatus` 翻译成 §3.1 的 `link.status` 控制类 envelope，
 * 所以**桩自己不发 link.status** —— 那是链路层的消息，不是数据源的消息。
 *
 * `seq`：这里盖的是**源内**单调序号。§3.1 写的 `seq` 语义是「单连接内单调递增」，
 * 所以网关在广播时会按连接重编；源内 seq 只用于源自己的日志与调试。
 *
 * 时间来源只有两个：`ctx.now()`（在 `start()` 时取一次作为场次原点）与
 * 时间线的相对偏移。两者都不引入 `Math.random()` 或环境噪声，因此
 * 「同种子 → 逐条一致」在注入固定时钟时成立（REQ-25）。
 */
import {
  toEnvelope,
  type Envelope,
  type LinkStatus,
  type MetricMap,
  type RoomEventSource,
  type SourceContext,
  type Unsubscribe,
} from "@soforge/live-layout-shared/server";
import {
  buildStubTimeline,
  type StubStep,
  type StubTimeline,
  timelineEvents,
} from "../../domain/event/timeline.js";
import {
  createMetricsState,
  metricsView,
  reduceEvent,
  type MetricsState,
} from "../../domain/event/metrics-view.js";
import { DEFAULT_GIFT_COIN } from "@soforge/live-layout-shared/server";

/** 定时器抽象：测试用 ManualScheduler，运行期用真实定时器（不引任何依赖） */
export interface Scheduler {
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(handle: number): void;
}

let timerSeq = 0;
const liveHandles = new Map<number, ReturnType<typeof setTimeout>>();

/** 生产用调度器 */
export const realScheduler: Scheduler = Object.freeze({
  setTimeout: (fn: () => void, ms: number): number => {
    const id = ++timerSeq;
    const handle = setTimeout(
      () => {
        liveHandles.delete(id);
        fn();
      },
      Math.max(0, Math.round(ms)),
    );
    // 桩源不该独自把进程吊住（网关退出时由信号处理收尾）
    if (typeof handle === "object" && handle && "unref" in handle) handle.unref();
    liveHandles.set(id, handle);
    return id;
  },
  clearTimeout: (handle: number): void => {
    const real = liveHandles.get(handle);
    if (real === undefined) return;
    liveHandles.delete(handle);
    clearTimeout(real);
  },
});

/**
 * 虚拟调度器：没有任何真实等待。
 * `advance(ms)` / `runAll()` 决定何时投递，因此测试既能在毫秒尺度上断言节奏，
 * 又完全不需要 sleep（避免时序抖动导致的假绿/假红）。
 */
export class ManualScheduler implements Scheduler {
  private next = 0;
  private readonly due = new Map<number, { fn: () => void; at: number }>();
  now = 0;

  setTimeout(fn: () => void, ms: number): number {
    const id = ++this.next;
    this.due.set(id, { fn, at: this.now + Math.max(0, ms) });
    return id;
  }

  clearTimeout(handle: number): void {
    this.due.delete(handle);
  }

  pending(): number {
    return this.due.size;
  }

  /** 把虚拟时钟往前推，按到期顺序执行（同刻按登记顺序，保证确定性） */
  advance(ms: number): number {
    const target = this.now + Math.max(0, ms);
    return this.runUntil(target);
  }

  /** 执行所有已登记的回调（忽略剩余等待时间） */
  runAll(): number {
    const last = Math.max(this.now, ...[...this.due.values()].map((t) => t.at));
    return this.runUntil(last);
  }

  private runUntil(target: number): number {
    let ran = 0;
    for (;;) {
      const entries = [...this.due.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      if (entries.length === 0) break;
      const [id, task] = entries[0] as [number, { fn: () => void; at: number }];
      this.due.delete(id);
      this.now = Math.max(this.now, task.at);
      task.fn();
      ran += 1;
    }
    this.now = Math.max(this.now, target);
    return ran;
  }
}

export interface StubSourceOptions {
  /** 礼物阈值（REQ-11）；边界值礼物围绕它构造 */
  giftCoin?: number;
  scheduler?: Scheduler;
  /** atMs → 实际延迟倍率：1 = 原速，0 = 立即（仍按顺序） */
  paceScale?: number;
  /** 可注入日志（REQ-34：只记角色与计数，不记任何标识原文） */
  note?: (role: string, fields?: Record<string, unknown>) => void;
}

export interface StubEmission {
  atMs: number;
  role: StubStep["role"];
  envelope: Envelope;
}

/**
 * 种子驱动的确定性桩源。
 * 同一个 `(seed, giftCoin)` + 同一个注入时钟 ⇒ 逐条一致的 envelope 序列。
 */
export class StubSource implements RoomEventSource {
  readonly kind = "stub" as const;
  readonly available = true;
  /**
   * `/status` 念的实现名。自 DEC-110 起由**源自报**而不是由接线方按型别猜：
   * Go 侧用 `source.ImplNamed` 接口达成同一效果（`internal/source/sources.go` 的
   * `Built()` 与 `internal/transport/server.go` 的 `implementationOf` 都按型别分支回落到
   * 这三个名字），移植到 TS 就落成同名字段。取值与那两处逐字相同。
   */
  readonly implementation = "StubSource";

  private ctx: SourceContext | null = null;
  private timeline: StubTimeline | null = null;
  private readonly scheduler: Scheduler;
  private readonly paceScale: number;
  private readonly note: (role: string, fields?: Record<string, unknown>) => void;
  private giftCoinValue: number;
  /**
   * enhancer 开关（REQ-19）。`start()` 从 ctx 取，热改时由 `setEnhancer()` 更新——
   * 它只影响**快照的呈现口径**，不影响桩是否发 `metric.extended`（数据前提要一直在，AC-A-26）。
   */
  private enhancerEnabled = false;

  private readonly eventHandlers = new Set<(e: Envelope) => void>();
  private readonly statusHandlers = new Set<(s: LinkStatus) => void>();
  private readonly timers = new Set<number>();

  private sourceSeq = 0;
  private originTs = 0;
  private runningFlag = false;
  private startedAtLeastOnce = false;
  private sessionEnded = false;
  private readonly emitted: StubEmission[] = [];
  private metrics: MetricsState = createMetricsState();
  private status: LinkStatus = {
    kind: "stub",
    state: "disconnected",
    degraded: false,
    reasonCode: "stub-not-started",
  };
  /** 排空计数：状态端点用它区分「还没播到」与「卡住了」 */
  private skippedAfterStop = 0;

  constructor(opts: StubSourceOptions = {}) {
    this.giftCoinValue = opts.giftCoin ?? DEFAULT_GIFT_COIN;
    this.scheduler = opts.scheduler ?? realScheduler;
    this.paceScale = opts.paceScale ?? 1;
    this.note = opts.note ?? (() => {});
  }

  get running(): boolean {
    return this.runningFlag;
  }

  /** 源内 seq（网关会按连接重编，见文件头） */
  get seq(): number {
    return this.sourceSeq;
  }

  get sessionEndSeen(): boolean {
    return this.sessionEnded;
  }

  get skippedSteps(): number {
    return this.skippedAfterStop;
  }

  setGiftCoin(giftCoin: number): void {
    this.giftCoinValue = Math.max(1, Math.trunc(giftCoin));
  }

  get giftCoin(): number {
    return this.giftCoinValue;
  }

  /** enhancer 开关热改（T-1.2 的 config.apply）：不改时间线，只改快照口径 */
  setEnhancer(enabled: boolean): void {
    this.enhancerEnabled = enabled === true;
  }

  /** 当前时间线（未 start 过时为 null） */
  currentTimeline(): StubTimeline | null {
    return this.timeline;
  }

  /** 已发出的 envelope 副本（测试与状态端点用） */
  emissions(): StubEmission[] {
    return [...this.emitted];
  }

  lastStatus(): LinkStatus {
    return { ...this.status };
  }

  async start(ctx: SourceContext): Promise<void> {
    // 幂等：重复 start 视为重启（先收尾再排程），不抛
    if (this.runningFlag) await this.stop();
    this.ctx = ctx;
    // ctx.enhancer 由契约保证必存（packages/shared/src/source.ts 的 SourceContext.enhancer，
    // 双开关是 REQ-19 / DEC-11 的形状；生产侧唯一组装点是 `attachSource()`（拆层后在
    // `application/gateway/gateway-services.ts`）里那句 `const context: SourceContext`，
    // 它从 effective.enhancer 逐字段填，不存在缺字段这条路径。
    // 这里不再写 `=== true`：那层比较把一个类型为 boolean 的字段当成「可能缺字段」来兜底，
    // 等于在实现里私设一条契约外的宽松口径（缺字段应当当场报错，而不是静默按关闭跑）。
    this.enhancerEnabled = ctx.enhancer.enabled;
    this.giftCoinValue = Math.max(1, Math.trunc(this.giftCoinValue));
    this.timeline = buildStubTimeline({ seed: ctx.seed, giftCoin: this.giftCoinValue });
    for (const handle of [...this.timers]) this.scheduler.clearTimeout(handle);
    this.timers.clear();
    this.originTs = ctx.now();
    this.sourceSeq = 0;
    this.emitted.length = 0;
    this.metrics = createMetricsState();
    this.sessionEnded = false;
    this.skippedAfterStop = 0;
    this.runningFlag = true;
    this.startedAtLeastOnce = true;
    this.publishStatus({
      kind: "stub",
      state: "connected",
      degraded: false,
      reasonCode: "stub-link-up",
      sinceTs: this.originTs,
      lastEventTs: this.originTs,
    });
    this.schedule(this.timeline);
  }

  async stop(): Promise<void> {
    const left = this.pendingSteps();
    for (const handle of [...this.timers]) this.scheduler.clearTimeout(handle);
    this.timers.clear();
    if (!this.runningFlag) return;
    this.runningFlag = false;
    if (left > 0) this.skippedAfterStop += left;
    // 正常关播后的收尾不算故障；中途停掉才是降级（DEC-12 的语义区分）
    this.publishStatus({
      kind: "stub",
      state: "disconnected",
      degraded: !this.sessionEnded,
      reasonCode: this.sessionEnded ? "stub-session-ended" : "stub-source-stopped",
      sinceTs: this.ctx?.now() ?? this.originTs,
      lastEventTs: this.metrics.lastEventTs ?? undefined,
    });
  }

  onEvent(h: (e: Envelope) => void): Unsubscribe {
    this.eventHandlers.add(h);
    return () => this.eventHandlers.delete(h);
  }

  onStatus(h: (s: LinkStatus) => void): Unsubscribe {
    this.statusHandlers.add(h);
    return () => this.statusHandlers.delete(h);
  }

  snapshot(): MetricMap {
    const now = this.ctx?.now() ?? this.originTs;
    return metricsView(this.metrics, now, { enhancerEnabled: this.enhancerEnabled });
  }

  /** 时间线里还没走的步骤数 */
  pendingSteps(): number {
    return this.timers.size;
  }

  /** 只用于断言：本场次时间线的事件投影 */
  scriptedEvents(): ReturnType<typeof timelineEvents> {
    return this.timeline ? timelineEvents(this.timeline) : [];
  }

  /** 是否至少成功启动过一次（「未配置」态与「启动失败」要能区分） */
  get everStarted(): boolean {
    return this.startedAtLeastOnce;
  }

  /**
   * 立即把剩余步骤全部走完（不等待）。
   * 测试与「一键演示整场」都靠它，且顺序与真实调度一致。
   */
  flush(): number {
    const timeline = this.timeline;
    if (!timeline || !this.runningFlag) return 0;
    const remaining = timeline.steps.slice(this.consumed);
    let ran = 0;
    for (const step of remaining) {
      this.consumed += 1;
      this.runStep(step);
      ran += 1;
    }
    for (const handle of [...this.timers]) this.scheduler.clearTimeout(handle);
    this.timers.clear();
    return ran;
  }

  private consumed = 0;

  private schedule(timeline: StubTimeline): void {
    this.consumed = 0;
    timeline.steps.forEach((step, index) => {
      const handle = this.scheduler.setTimeout(() => {
        this.timers.delete(handle);
        this.consumed = Math.max(this.consumed, index + 1);
        this.runStep(step);
      }, step.atMs * this.paceScale);
      this.timers.add(handle);
    });
  }

  private runStep(step: StubStep): void {
    if (!this.runningFlag) {
      this.skippedAfterStop += 1;
      return;
    }
    const at = this.originTs + step.atMs;
    if (step.kind === "status") {
      this.publishStatus({
        ...step.status,
        sinceTs: at,
        lastEventTs: this.metrics.lastEventTs ?? at,
      });
      this.note(step.role, { atMs: step.atMs });
      return;
    }
    this.sourceSeq += 1;
    const envelope = toEnvelope(step.message, { seq: this.sourceSeq, ts: at, source: this.kind });
    reduceEvent(this.metrics, step.message, { giftCoin: this.giftCoinValue, now: at });
    if (step.message.t === "metric.live" && step.message.state === "ended")
      this.sessionEnded = true;
    this.emitted.push({ atMs: step.atMs, role: step.role, envelope });
    this.note(step.role, { atMs: step.atMs, seq: this.sourceSeq });
    for (const h of [...this.eventHandlers]) h(envelope);
  }

  private publishStatus(status: LinkStatus): void {
    this.status = status;
    for (const h of [...this.statusHandlers]) h(status);
  }
}

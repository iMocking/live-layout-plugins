/**
 * 数据源注册表（T-1.2 的「数据源切换」+ T-3.1 的接缝 / docs/02 §3.4 / REQ-20 / REQ-26 / DEC-7）
 *
 * M1 只有 `StubSource` 是真的。`open` / `enhancer` 返回 **占位实现**：
 * 它满足 `RoomEventSource` 的全部签名，但 `available === false` 且一发不出事件，
 * 于是「切换到尚未交付的通道」表现为可读状态而不是崩溃（docs/04 AC-A-22 的口径）。
 * M3 的 T-3.2/T-3.7 只需把这两个分支换成真实现，其余代码不动。
 */
import type {
  Envelope,
  LinkStatus,
  MetricMap,
  RoomEventSource,
  SourceContext,
  SourceKind,
  Unsubscribe,
} from "@soforge/live-layout-shared/server";
import { emptyMetricMap } from "@soforge/live-layout-shared/server";
import {
  StubSource,
  realScheduler,
  type Scheduler,
} from "../../infrastructure/source/stub-source.js";

export interface SourceBuildOptions {
  giftCoin: number;
  scheduler?: Scheduler;
  paceScale?: number;
  note?: (role: string, fields?: Record<string, unknown>) => void;
}

/**
 * **契约缺口（已登记）**：`RoomEventSource`（docs/02 §3.4）只有 `snapshot()`，
 * 没有「当前链路状态」的读口，而状态端点与 `session.snapshot` 都必须能报告链路。
 * 所有权规则不允许我改共享包，因此在网关侧加这个扩展接口：
 * 三个实现（含 M3 的 T-3.2 / T-3.7）都应当提供 `lastStatus()`。
 */
export interface GatewaySource extends RoomEventSource {
  lastStatus(): LinkStatus;
}

/** 占位源：available=false 是状态，不是错误（REQ-26 / T-3.6） */
export class UnavailableSource implements RoomEventSource {
  readonly available = false;
  private status: LinkStatus;
  private readonly handlers = new Set<(s: LinkStatus) => void>();
  private stopped = true;

  constructor(
    readonly kind: SourceKind,
    readonly reasonCode: string,
    readonly detail: string,
  ) {
    this.status = {
      kind,
      state: "unconfigured",
      degraded: false,
      reasonCode,
    };
  }

  async start(_ctx: SourceContext): Promise<void> {
    this.stopped = false;
    this.publish({
      kind: this.kind,
      state: "unconfigured",
      degraded: false,
      reasonCode: this.reasonCode,
      sinceTs: _ctx.now(),
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.publish({ ...this.status, state: "disconnected", degraded: true });
  }

  onEvent(_h: (e: Envelope) => void): Unsubscribe {
    return () => {};
  }

  onStatus(h: (s: LinkStatus) => void): Unsubscribe {
    this.handlers.add(h);
    return () => this.handlers.delete(h);
  }

  snapshot(): MetricMap {
    return emptyMetricMap();
  }

  lastStatus(): LinkStatus {
    return { ...this.status };
  }

  private publish(status: LinkStatus): void {
    this.status = status;
    for (const h of [...this.handlers]) h(status);
  }
}

/**
 * 通道未就绪时的可读原因（M3 会替换掉 open / enhancer 两个分支）。
 */
export function placeholderFor(kind: SourceKind): UnavailableSource {
  if (kind === "open") {
    return new UnavailableSource(
      "open",
      "source-not-ready",
      "官方通道在 M3（T-3.2/T-3.3）交付；当前需要 access_key/access_secret 与已审核项目（REQ-26）",
    );
  }
  return new UnavailableSource(
    "enhancer",
    "source-disabled",
    "非官方增强在 M3（T-3.7）交付，且出厂默认关闭：需 enabled 与 ackRisk 同时为 true（REQ-19 / DEC-11）",
  );
}

export class SourceRegistry {
  private readonly cache = new Map<SourceKind, GatewaySource>();
  private currentKind: SourceKind = "stub";
  private readonly scheduler: Scheduler;

  constructor(private readonly opts: SourceBuildOptions) {
    this.scheduler = opts.scheduler ?? realScheduler;
  }

  get kind(): SourceKind {
    return this.currentKind;
  }

  current(): GatewaySource {
    return this.get(this.currentKind);
  }

  setGiftCoin(giftCoin: number): void {
    this.opts.giftCoin = giftCoin;
    for (const source of this.cache.values()) {
      if (source instanceof StubSource) source.setGiftCoin(giftCoin);
    }
  }

  /**
   * enhancer 开关热改（T-1.2 的 config.apply）：不重放时间线，只改快照口径（REQ-19）。
   * 只影响已建实例；换通道时 `attachSource()` 会把 ctx.enhancer 一并传给 `start()`。
   */
  setEnhancer(enabled: boolean): void {
    for (const source of this.cache.values()) {
      if (source instanceof StubSource) source.setEnhancer(enabled);
    }
  }

  /** 取（并惰性建）某通道的实现 */
  get(kind: SourceKind): GatewaySource {
    const hit = this.cache.get(kind);
    if (hit) {
      if (hit instanceof StubSource) hit.setGiftCoin(this.opts.giftCoin);
      return hit;
    }
    const made: GatewaySource =
      kind === "stub"
        ? new StubSource({
            giftCoin: this.opts.giftCoin,
            scheduler: this.scheduler,
            paceScale: this.opts.paceScale,
            note: this.opts.note,
          })
        : placeholderFor(kind);
    this.cache.set(kind, made);
    return made;
  }

  /** 切换当前源：先优雅收尾旧源，再返回新源（调用方负责 start） */
  async use(kind: SourceKind): Promise<{ source: GatewaySource; previous: GatewaySource | null }> {
    const previous = this.currentKind === kind ? null : (this.cache.get(this.currentKind) ?? null);
    if (previous) await previous.stop();
    this.currentKind = kind;
    return { source: this.get(kind), previous };
  }

  /** 已建实例的清单（状态端点用；不暴露 handler 集合） */
  built(): { kind: SourceKind; available: boolean; implementation: string }[] {
    return [...this.cache.values()].map((s) => ({
      kind: s.kind,
      available: s.available,
      implementation: s instanceof StubSource ? "StubSource" : "UnavailableSource",
    }));
  }
}

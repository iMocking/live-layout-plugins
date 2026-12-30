/**
 * 数据源注册表（T-1.2 的「数据源切换」+ T-3.1 的接缝 / docs/02 §3.4 / REQ-20 / REQ-26 / DEC-7）
 *
 * `stub` 与 `open` 都是真实现：后者是 Go `internal/openlive` 的 Node 载体移植（DEC-110），
 * 但**未配置凭据时它自己就是一条可读状态**（`available === false` +
 * `open-cred-unconfigured`），于是「切换到尚未配置的通道」仍表现为状态而不是崩溃
 * （docs/04 AC-A-22 的口径没变，变的是谁来念这条状态）。
 * `enhancer` 仍是**占位实现**：满足 `RoomEventSource` 全部签名、`available === false`
 * 且一发不出事件（T-3.7 未移植）。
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
import {
  OpenPlatformSource,
  type OpenLog,
  type OpenSourceOptions,
} from "../../infrastructure/source/openlive/source.js";

export interface SourceBuildOptions {
  giftCoin: number;
  scheduler?: Scheduler;
  paceScale?: number;
  note?: (role: string, fields?: Record<string, unknown>) => void;
  /**
   * 官方通道的凭据读取位（每次 `start()` 现读一次）。
   *
   * 为什么走构造位而不是给 `SourceContext` 加凭据字段：那是共享契约件的字段面，
   * DEC-108 ③ 明令本批不重生成 `contract/gateway-v1.json`，加一枚字段要连带
   * 契约件、校验表与六语文案。凭据本来就是**装配期**才知道的东西（读
   * `Bootstrap.secrets`，而 `SourceContext` 里没有它），交给接线方给 thunk
   * 与 Go 侧 `transport.openliveFactory(log, now)` 的注入形制等价。
   */
  openCredentials?: OpenSourceOptions["credentials"];
  /** 官方通道的诊断出口（层名 `source.open`，原文字段由 logger 的脱敏层负责） */
  openLog?: OpenLog;
  /** 官方通道的时间位；留空走 `Date.now`（与 Go 侧 `now func() float64` 同义） */
  now?: () => number;
}

/**
 * **契约缺口（已登记）**：`RoomEventSource`（docs/02 §3.4）只有 `snapshot()`，
 * 没有「当前链路状态」的读口，而状态端点与 `session.snapshot` 都必须能报告链路；
 * 它也没有 `implementation`，而 `/status` 要能区分「同一条 unconfigured 是占位源给的、
 * 还是真实现缺凭据给的」（DEC-95 §2.3 的那条归因需求）。
 * 所有权规则不允许我改共享包，因此在网关侧加这个扩展接口：
 * 三枚实现（`StubSource` / `OpenPlatformSource` / `UnavailableSource`）都提供这两个成员。
 */
export interface GatewaySource extends RoomEventSource {
  lastStatus(): LinkStatus;
  readonly implementation: string;
}

/** 占位源：available=false 是状态，不是错误（REQ-26 / T-3.6） */
export class UnavailableSource implements RoomEventSource {
  readonly available = false;
  readonly implementation = "UnavailableSource";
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
 * 通道未移植时的可读原因。
 *
 * `open` **不在这里**：它自 DEC-110 起是真实现（`OpenPlatformSource`），未配置凭据时
 * 由那条源自己念 `open-cred-unconfigured` / `open-appid-unconfigured` /
 * `open-authcode-unconfigured`——三档缺项分别对应运营面三条不同的下一步动作，
 * 占位源给不出这种区分。`source-not-ready` 因此只剩本函数这一枚生产者，而 enhancer
 * 用的是 `source-disabled`，所以注册表这条路今天起不再发 `source-not-ready`
 * （Go 树仍发它，`internal/source/sources.go`，console 侧的标签与 C2 判据照旧有效）。
 */
export function placeholderFor(kind: Exclude<SourceKind, "stub" | "open">): UnavailableSource {
  return new UnavailableSource(
    kind,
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
      if (source instanceof StubSource || source instanceof OpenPlatformSource) {
        source.setGiftCoin(giftCoin);
      }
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
      // 两枚真实现都吃热改后的阈值；占位源没有这个方法（它不发事件，谈不上达标线）
      if (hit instanceof StubSource || hit instanceof OpenPlatformSource) {
        hit.setGiftCoin(this.opts.giftCoin);
      }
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
        : kind === "open"
          ? new OpenPlatformSource({
              giftCoin: this.opts.giftCoin,
              scheduler: this.scheduler,
              now: this.opts.now,
              log: this.opts.openLog,
              credentials: this.opts.openCredentials,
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
      implementation: s.implementation,
    }));
  }
}

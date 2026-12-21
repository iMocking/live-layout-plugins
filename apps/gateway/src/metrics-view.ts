/**
 * 网关侧指标累加器（T-1.1 / T-1.2 / docs/02 §3.3、REQ-9 / REQ-11 / REQ-14）
 *
 * `applyEventToMetrics()`（共享包）覆盖了点赞、上舰、新关注、Super Chat、翻牌文本，
 * 但**不覆盖** `giftQualifiedCount`（它需要阈值，而阈值是网关运行期状态）与
 * `liveDuration`（它需要时钟）。这两项在这里补，其余一律委托给共享包，不复制判定逻辑。
 *
 * 无值一律是 `null`（渲染层据此画 em dash，REQ-14），**绝不写 0 占位**。
 */
import {
  applyEventToMetrics,
  emptyMetricMap,
  ENHANCER_ONLY_KEYS,
  type MetricMap,
  type Normalized,
} from "@soforge/live-layout-shared/server";
import { isGiftQualified } from "./timeline.js";

export interface MetricsState {
  map: MetricMap;
  /** LIVE_START 的时刻（ms）；未开播为 null */
  startedTs: number | null;
  /** LIVE_END 的时刻（ms）；未关播为 null */
  endedTs: number | null;
  /** 最后一次成功取得数据（事件）的时刻 */
  lastEventTs: number | null;
  /** 达标礼物数（≥ 阈值，REQ-11）——阈值改动后按当前阈值重算 */
  qualifiedGifts: number;
  /** 见过的礼物总数（不含判定） */
  giftTotal: number;
}

export interface ReduceOptions {
  giftCoin: number;
  now: number;
}

export function createMetricsState(): MetricsState {
  return {
    map: emptyMetricMap(),
    startedTs: null,
    endedTs: null,
    lastEventTs: null,
    qualifiedGifts: 0,
    giftTotal: 0,
  };
}

export function reduceEvent(state: MetricsState, event: Normalized, opts: ReduceOptions): void {
  state.map = applyEventToMetrics(state.map, event);
  state.lastEventTs = opts.now;
  switch (event.t) {
    case "event.gift":
      state.giftTotal += 1;
      if (isGiftQualified(event, opts.giftCoin)) state.qualifiedGifts += 1;
      break;
    case "metric.live":
      if (event.state === "started") {
        state.startedTs = opts.now;
        state.endedTs = null;
      } else {
        state.endedTs = opts.now;
      }
      break;
    default:
      break;
  }
}

/** 场次进行秒数；未开播 → null（不是 0），关播后冻结在关播时刻 */
export function liveDurationSeconds(state: MetricsState, now: number): number | null {
  if (state.startedTs === null) return null;
  const end = state.endedTs ?? now;
  return Math.max(0, Math.floor((end - state.startedTs) / 1000));
}

/**
 * 产出快照用的 MetricMap。`giftQualifiedCount` 与 `liveDuration` 在这里落，
 * 因为两者都依赖运行期状态（阈值 / 时钟），共享包给不了。
 *
 * `enhancerEnabled` 缺省为 **false**（REQ-19 的「默认关」）：桩源照样发 `metric.extended`
 * （演示的数据前提，AC-A-26），但它进不进快照由这个开关决定。关闭时三项显式回 `null`
 * 而不是残留旧值 —— 快照是对外契约，渲染层据 null 画 em dash（REQ-14），绝不画 0。
 */
export interface MetricsViewOptions {
  enhancerEnabled?: boolean;
}

export function metricsView(
  state: MetricsState,
  now: number,
  opts: MetricsViewOptions = {},
): MetricMap {
  const out: MetricMap = { ...state.map };
  out.giftQualifiedCount = state.qualifiedGifts;
  out.liveDuration = liveDurationSeconds(state, now);
  if (opts.enhancerEnabled !== true) {
    for (const key of ENHANCER_ONLY_KEYS) out[key] = null;
  }
  return out;
}

/**
 * 从一组事件重建指标（重放 / 阈值热改后重算用）。
 * `atMsFor` 把事件映射回它的时刻，保证 liveDuration 与真实时间线一致。
 */
export function rebuildMetrics(
  events: readonly { event: Normalized; atMs: number }[],
  opts: { giftCoin: number; originTs: number; now: number },
): MetricsState {
  const state = createMetricsState();
  for (const item of events) {
    reduceEvent(state, item.event, {
      giftCoin: opts.giftCoin,
      now: opts.originTs + item.atMs,
    });
  }
  return state;
}

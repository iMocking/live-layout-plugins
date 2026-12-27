/**
 * T-1.4 / T-1.7 · 内存态 → DOM 的写法层（**只许改文本、类名、与 `data-empty`**）
 *
 * 硬约束与它的位置（工单原话：link 只能更新文本与类名，不得改动几何 / 包围盒）：
 * - 槽位几何只来自 `--lh-slot-*` 与 section 的 `data-bbox`（见 hud/hud.css 头注释），
 *   本文件**不碰** `style`、不碰 `data-bbox`、不增删 section，只在既有锚点位上写内容；
 * - 指标值替换走 `.lh-cell-value` 的 `textContent`（AC-A-15 的「接数据不移位」就是这条）；
 * - 事件流容器（`[data-lh-feed="window"]`，DEC-73 起只有右侧竖栏一处；底部滚动条
 *   已解耦为静态配置文案）整体重写 `innerHTML`，
 *   但只在条目序列变化时重写（见 `feedSignature`）：
 *   无变化的重写会重建节点、把「一次事件一次脉冲」变成「每次刷新都脉冲」；
 * - 链路标记只换 `.lh-status` 的状态类与 `.lh-status-text` 的文本；
 * - `start()` 只订阅 store 的通知，**不建计时器、不建循环**：写画面的驱动是帧到达（REQ-8）。
 *
 * DOM 形状被写成两个最小接口（`ElementLike` / `RootLike`），是为了让这条接线能在 Node 里被
 * 假件驱动着断言 —— 本仓的 DOM 判据一律跑在模块层 / 产物层，没有真浏览器可用（缺口按实登记）。
 */
import {
  EMPTY_VALUE_PLACEHOLDER,
  type LinkState,
  type MetricKey,
  type MetricMap,
  type OverlayMetricKey,
} from "@soforge/live-layout-shared";
import { renderEmptyFeed, renderFeed, type EmptyFeedKind } from "../feed/feed.ts";
import { metricCellValues, withMetricValues } from "../hud/hud.ts";
import type { FeedEntry } from "../feed/feed.ts";
import type { LinkStore, StatusView } from "../link/store.ts";

/**
 * 写法层实际触碰的锚点。字面量集中在这里，`packages/stage/test/link.test.mjs` 拿它们去 hud 的
 * 渲染结果里数命中：锚点漂移 = 接线接的是空容器，那条用例必须响（而不是静默什么都不画）。
 */
export const BIND_ANCHORS = Object.freeze({
  cell: ".lh-cell[data-metric]",
  cellValue: ".lh-cell-value",
  feed: '[data-lh-feed="window"]',
  status: '[data-lh-status="link"]',
  statusText: '[data-lh-status="text"]',
});

/** 链路状态的类名族（基类由 hud.ts 的 markup 写好，这里只加 / 撤状态档） */
export const STATUS_BASE_CLASS = "lh-status";
export const STATUS_STATE_CLASS = `${STATUS_BASE_CLASS}--`;

/** 本层认得的元素最小子集（真 DOM 元素天然满足；假件只需实现被触碰到的成员） */
export interface ElementLike {
  /** 与 DOM 库同形（`string | null`），否则入口要为一枚可空位整个转换一遍 */
  textContent: string | null;
  innerHTML: string;
  dataset: Record<string, string | undefined>;
  classList: { add(name: string): void; remove(name: string): void };
  querySelector?(selector: string): ElementLike | null;
}

/** 容器根（页面传 `document`，测试传按选择器分派的假件） */
export interface RootLike {
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
}

/** 一格的写入意图（纯数据：「喂进去的数出来了」在 Node 层就能断） */
export interface CellPatch {
  key: MetricKey;
  value: string;
  /** 与 hud.ts 的 `data-empty` 同一判据：空占位不是 0、不是空白（REQ-14） */
  empty: boolean;
}

export interface FeedPatch {
  markup: string;
  signature: string;
}

export interface StatusPatch {
  state: LinkState;
  className: string;
  text: string;
}

/** 一次刷新要写的三件事（纯函数，无 DOM：脉冲与落点判据都能在这一层读） */
export interface RenderPatch {
  cells: CellPatch[];
  feed: FeedPatch;
  status: StatusPatch;
}

/**
 * 条目序列的指纹（`[id, text]` 的 JSON）。用 JSON 而不是拼接：昵称与弹幕是外部数据，
 * 任何可见标点都可能出现在文本里，靠标点分隔会把「序列没变」判成「变了」从而复播脉冲。
 */
export function feedSignature(entries: readonly FeedEntry[]): string {
  return JSON.stringify(entries.map((e) => [e.id, e.text]));
}

/**
 * 事件流容器的内容：空序列回到零数据形态的空态行（REQ-14），不是留白。
 * `emptyKind` 只在**空序列**时生效：有事件时文案不参与，首屏静态骨架走缺省 `events`（那时
 * 还没收过 `link.status`，按「不知道」画）。
 */
export function feedMarkup(
  entries: readonly FeedEntry[],
  emptyKind: EmptyFeedKind = "events",
): string {
  return entries.length === 0 ? renderEmptyFeed(emptyKind) : renderFeed(entries);
}

/**
 * 指标格补丁：不传 `keys` 时键集与顺序仍由 `defaultMetricCells()` 决定（白名单同源），
 * 所以 `layer:"ops"` 的三项在这里同样没有入口（REQ-19 / DEC-10，与零数据同一道门）。
 * `keys` 是 T-2b.1 的接缝（DEC-79）：接配置时由调用方给生效键序，这里不复制取数写法。
 */
export function cellPatches(metrics: MetricMap, keys?: readonly OverlayMetricKey[]): CellPatch[] {
  return withMetricValues(metricCellValues(metrics, keys), keys).map((cell) => ({
    key: cell.key,
    value: cell.value,
    empty: cell.value === EMPTY_VALUE_PLACEHOLDER,
  }));
}

export function statusPatch(view: StatusView): StatusPatch {
  return {
    state: view.state,
    className: `${STATUS_STATE_CLASS}${view.state}`,
    text: view.text,
  };
}

export function computePatch(store: LinkStore): RenderPatch {
  const entries = store.feed();
  const view = store.status();
  // 空态分档（DEC-104 档①）：通道未就绪时要说「数据通道未接入」——
  // 说「暂无达标事件」等于把「没有数据源」报成「没人说话」。
  const emptyKind: EmptyFeedKind = view.channel === "unconfigured" ? "channel" : "events";
  // 指纹只在空态那一段带通道位：有序列时通道翻转不该复播脉冲（feedSignature 语义一字未动）。
  const signature =
    entries.length === 0 ? emptyKind + "#" + feedSignature(entries) : feedSignature(entries);
  return {
    cells: cellPatches(store.metrics()),
    feed: { markup: feedMarkup(entries, emptyKind), signature },
    status: statusPatch(view),
  };
}

export interface BinderCounts {
  /** 写过的指标文本次数（只数**真的变了**的那一次，一格一次） */
  cellText: number;
  /** 事件流容器被重写的次数（序列不变的刷新不计） */
  feedRewrites: number;
  /** 链路状态类名换档次数 */
  statusClassSwaps: number;
  /** 一个字节都没改的刷新次数（脉冲不被复播的证据） */
  skippedFlushes: number;
}

export interface Binder {
  /** 把当前内存态写进 DOM（首帧与订阅回调都走这一条） */
  flush(): void;
  /** 订阅 store：返回退订函数。这里没有计时器，只有帧到达才写 */
  start(): () => void;
  counts(): BinderCounts;
  patch(): RenderPatch;
}

interface CellBinding {
  key: string;
  value: ElementLike | null;
}

/** 单锚点取第一个（链路状态每枚锚点只有一处；feed 锚点可有多处，由 createBinder 全量同步） */
function firstMatch(root: RootLike, selector: string): ElementLike | null {
  const list = root.querySelectorAll(selector);
  return list.length > 0 ? (list[0] ?? null) : null;
}

/**
 * 接线。锚点缺失时不抛：零数据画面本就完整，缺锚只是那一片没接上，读数留在 counts 里排障。
 * 页面入口自己取 DOM（`main.ts` 调 `createBinder(document, store)`），本文件因此不含任何
 * `document` / `window` 引用——假件才能直接驱动这条接线做断言。
 */
export function createBinder(root: RootLike, store: LinkStore): Binder {
  const counts: BinderCounts = {
    cellText: 0,
    feedRewrites: 0,
    statusClassSwaps: 0,
    skippedFlushes: 0,
  };
  const cells: CellBinding[] = Array.from(root.querySelectorAll(BIND_ANCHORS.cell), (el) => ({
    key: el.dataset["metric"] ?? "",
    value: el.querySelector?.(BIND_ANCHORS.cellValue) ?? null,
  }));
  const feedNodes = Array.from(root.querySelectorAll(BIND_ANCHORS.feed));
  const statusNode = firstMatch(root, BIND_ANCHORS.status);
  const statusTextNode = firstMatch(root, BIND_ANCHORS.statusText);

  let lastFeedSig: string | null = null;
  let lastStatusClass: string | null = null;

  function flush(): void {
    const patch = computePatch(store);
    let wrote = false;
    for (const cell of patch.cells) {
      const target = cells.find((c) => c.key === cell.key)?.value;
      if (!target) continue;
      const emptyFlag = String(cell.empty);
      // 值没变就不写：一次快照会通知一整轮订阅者，重复写同一串文本会把
      // 「一格一次脉冲」变成「每帧都重画」，也让 counts 的读数失去意义。
      if (target.textContent === cell.value && target.dataset["empty"] === emptyFlag) continue;
      target.textContent = cell.value;
      target.dataset["empty"] = emptyFlag;
      counts.cellText += 1;
      wrote = true;
    }
    if (feedNodes.length > 0 && patch.feed.signature !== lastFeedSig) {
      for (const node of feedNodes) node.innerHTML = patch.feed.markup;
      lastFeedSig = patch.feed.signature;
      counts.feedRewrites += 1;
      wrote = true;
    }
    if (statusNode && patch.status.className !== lastStatusClass) {
      if (lastStatusClass !== null) statusNode.classList.remove(lastStatusClass);
      statusNode.classList.add(patch.status.className);
      lastStatusClass = patch.status.className;
      counts.statusClassSwaps += 1;
      wrote = true;
    }
    if (statusTextNode && statusTextNode.textContent !== patch.status.text) {
      statusTextNode.textContent = patch.status.text;
      wrote = true;
    }
    if (!wrote) counts.skippedFlushes += 1;
  }

  return {
    flush,
    start() {
      flush();
      return store.subscribe(flush);
    },
    counts() {
      return { ...counts };
    },
    patch() {
      return computePatch(store);
    },
  };
}

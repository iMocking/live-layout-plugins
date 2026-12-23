/**
 * T-1.3 · HUD 槽位层（docs/02 §2 `hud/`、§5「槽位」、REQ-5 / REQ-14 / DEC-12 / DEC-65 / DEC-71 / DEC-73）
 *
 * 结构保证「接数据不移位」（AC-A-15 / DEC-12 被拒②）：
 * - 每个槽位是一个 `data-slot` + `data-bbox` 的 section，几何只由生成的 `--lh-slot-*`
 *   自定义属性驱动（见 hud.css），与 `HUD_SLOTS` 表同源。
 * - DEC-71：cyber 的底部 `metrics` 槽不再画六格指标，改作消息滚动条（`.lh-ticker`）；
 *   槽键与几何保留（主视窗 `MAIN_RECT` 仍由 title/metrics 槽推导，DEC-67）。
 * - DEC-73：滚动条改为无限左移跑马灯，文案取自主题配置 `texts.tickerMessages`，
 *   与右侧事件流（`[data-lh-feed="window"]`）解耦，不再消费直播事件。
 * - 六格指标只在 classic 模板的 3×2 网格里出现（`defaultMetricCells()` / `renderCells()`）：
 *   固定 1fr 网格、图标标签带钉成 `var(--lh-font-xl)`、值走 `.lh-cell-value` textContent，
 *   换内容不移位；「求讲解」（pinText）默认不进指标条。
 * - 零数据形态下值一律是 em dash（`EMPTY_VALUE_PLACEHOLDER`），不是 `0`、不是空白（REQ-14）。
 * - 看过/在线/粉丝数在观众可见层永不渲染（REQ-19 / DEC-10）：这里只枚举
 *   `overlayDefaultMetricKeys()`，`layer:"ops"` 的键没有入口。
 */
import {
  EMPTY_VALUE_PLACEHOLDER,
  metricByKey,
  overlayDefaultMetricKeys,
  overlayForbiddenMetricKeys,
} from "@soforge/live-layout-shared";
import type {
  MetricKey,
  MetricMap,
  MetricValue,
  OverlayMetricKey,
} from "@soforge/live-layout-shared";
import { escapeText, renderEmptyFeed } from "../feed/feed.ts";
import { slotBboxAttr } from "../geometry.ts";
import { renderMetricIcon } from "./icons.ts";

/** 承载内容的槽位（frame 由 `frame/frame.ts` 绘制，不建 section） */
export const INFO_SLOTS = ["title", "metrics", "feed", "status"] as const;
export type InfoSlot = (typeof INFO_SLOTS)[number];

export interface HudTexts {
  welcome: string;
  welcomeSub: string;
  /** DEC-73：滚动消息列表；缺省回退欢迎两行（与 `DEFAULT_THEME_TEXTS` 出厂一致） */
  tickerMessages?: readonly string[];
}

/** 标题条出厂文案：必须与共享包 `DEFAULT_THEME_TEXTS` 的欢迎两行逐字一致（上屏包不引主题运行时） */
const DEFAULT_TEXTS: HudTexts = Object.freeze({
  welcome: "欢迎来到我的直播间",
  welcomeSub: "感谢每一位陪伴的小伙伴",
});

export interface CellView {
  key: MetricKey;
  /** 中文名：图标格降级为不渲染的 `data-label`（共享契约要求非空） */
  label: string;
  /** 显示文本；零数据 = em dash（REQ-14） */
  value: string;
}

/**
 * 零数据视图：白名单里 overlay 层默认开的项，值全部为空占位（T-1.4 只替换 value）。
 *
 * 渲染源是**生效键序**（T-2b.1 / DEC-79）：传 `keys` 就按那份键序出格（选择与顺序都随之变），
 * 不传则回退 `overlayDefaultMetricKeys()` —— 未接配置时行为与字节都不变。
 * 播出面接配置时只换这里的实参，不再复制一份取数写法。
 */
export function defaultMetricCells(
  keys: readonly OverlayMetricKey[] = overlayDefaultMetricKeys(),
): CellView[] {
  return keys.map((key) => {
    const def = metricByKey(key);
    return { key, label: def ? def.label : key, value: EMPTY_VALUE_PLACEHOLDER };
  });
}

/** T-1.4 的接缝：把值合并进默认视图；未提供的键保持 em dash。`keys` 同 `defaultMetricCells` */
export function withMetricValues(
  overrides: Partial<Record<MetricKey, string>>,
  keys?: readonly OverlayMetricKey[],
): CellView[] {
  return defaultMetricCells(keys).map((cell) =>
    overrides[cell.key] === undefined ? cell : { ...cell, value: overrides[cell.key] as string },
  );
}

/**
 * 上屏面的显示口径（T-1.4）：指标值 → 单元格文本。
 *
 * 三条形制都钉在这里，是为了让 `link/bind.ts` 只做「写 textContent」这一件事：
 * - 无值 / 非有限数 → `EMPTY_VALUE_PLACEHOLDER`（REQ-14：不是 0、不是空白）；
 * - 计数按千分位分组（与既有夹具 `9,999` 同形制；不用 `toLocaleString`，换机器就换分隔符，
 *   用例读数会不可复算）；
 * - `liveDuration` 是**秒数**（网关侧 `metricsView()` 给的就是秒），上屏写成 `H:MM:SS`。
 *   时长键单独列一张表而不是给 `MetricDefinition` 加 `format` 字段：后者要动共享白名单十项
 *   与它的枚举断言，收益不抵改动面（登记为可选清理项）。
 */
const DURATION_KEYS: readonly MetricKey[] = ["liveDuration"];

/** 秒 → `H:MM:SS`（不补零的小时位：19 小时的场次读起来是 19:05:07 而不是 05:07） */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  const s = String(seconds % 60).padStart(2, "0");
  return `${String(h)}:${m}:${s}`;
}

/** 千分位分组（只处理整数部分；小数按四舍五入丢掉——指标白名单里没有需要小数的项） */
export function groupNumber(value: number): string {
  const rounded = Math.round(value);
  const sign = rounded < 0 ? "-" : "";
  const digits = String(Math.abs(rounded));
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatMetricValue(key: MetricKey, value: MetricValue): string {
  if (value === null || value === undefined) return EMPTY_VALUE_PLACEHOLDER;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return EMPTY_VALUE_PLACEHOLDER;
    return DURATION_KEYS.includes(key) ? formatDuration(value) : groupNumber(value);
  }
  const text = String(value).trim();
  return text === "" ? EMPTY_VALUE_PLACEHOLDER : text;
}

/**
 * 快照 / 实时帧的指标映射 → 指标格文本（默认键集仍是 `overlayDefaultMetricKeys()`，
 * 所以 `layer:"ops"` 的三项在这里同样没有入口，REQ-19 / DEC-10 与零数据同源；
 * DEC-71 后六格只渲染在 classic 3×2 指标网格；`keys` 传入生效键序时按那份键集格式化，T-2b.1）
 */
export function metricCellValues(
  metrics: MetricMap,
  keys?: readonly OverlayMetricKey[],
): Partial<Record<MetricKey, string>> {
  const out: Partial<Record<MetricKey, string>> = {};
  for (const cell of defaultMetricCells(keys)) {
    out[cell.key] = formatMetricValue(cell.key, metrics[cell.key] ?? null);
  }
  return out;
}

/**
 * 单元标签（2026-12-15 签核裁决 · DEC-65 收敛为六格；DEC-71 后用于 classic 3×2 指标网格）：
 * - 图标格：`.lh-cell-label` 里放内联 SVG，中文名降级为**不渲染**的 `data-label` 属性
 *   （留属性是给皮肤 / 机判 / 无障碍工具读的，画面上不出现文字）；
 * - 图标表里没有的键（未知键）才回退为纯文本，避免空标签。
 */
function renderLabel(c: CellView): string {
  const icon = renderMetricIcon(c.key);
  if (icon === "") return `<span class="lh-cell-label">${c.label}</span>`;
  return `<span class="lh-cell-label" data-label="${c.label}">${icon}</span>`;
}

/** 一行一个单元：测试与 T-1.4 的接缝都按行定位，SVG 内部不许换行 */
export function renderCells(cells: readonly CellView[]): string {
  return cells
    .map(
      (c) =>
        `      <div class="lh-cell" data-metric="${c.key}">` +
        renderLabel(c) +
        `<span class="lh-cell-value" data-empty="${c.value === EMPTY_VALUE_PLACEHOLDER}">${c.value}</span>` +
        `</div>`,
    )
    .join("\n");
}

function slotSection(name: InfoSlot, inner: string): string {
  return [
    `<section class="lh-slot lh-slot--${name}" data-slot="${name}" data-bbox="${slotBboxAttr(name)}">`,
    inner,
    "  </section>",
  ].join("\n");
}

/** DEC-73：滚动条跑马灯（两组同内容，第二组 aria-hidden；空列表不渲染轨道，交给 CSS 空态） */
function renderTicker(messages: readonly string[]): string {
  if (messages.length === 0) {
    return '<div class="lh-ticker"></div>';
  }
  const items = messages
    .map((message) => `<span class="lh-ticker-item">${escapeText(message)}</span>`)
    .join("");
  return `<div class="lh-ticker"><div class="lh-ticker-track"><div class="lh-ticker-group">${items}</div><div class="lh-ticker-group" aria-hidden="true">${items}</div></div></div>`;
}

/**
 * 调试态的槽位名标签由 debug/debug.ts 的线框层统一绘制，这里不重复挂 DOM 节点。
 *
 * 槽位面板（标题条 / 消息滚动条 / 事件流 / 链路状态）的外观全部由 hud.css 的令牌组合绘制；
 * `link/bind.ts` 只往既有事件流与状态锚点写文本与类名。零数据形态下事件流是一条空态行、
 * 滚动条显示空态提示、状态标记是 em dash —— 都不是数据（REQ-14），而是「这里还没有内容」的外显。
 */
export function renderSlotLayer(texts: HudTexts = DEFAULT_TEXTS): string {
  const parts: string[] = [];
  for (const name of INFO_SLOTS) {
    let inner = "";
    if (name === "title") {
      inner = [
        '<header class="lh-title-bar">',
        '<span class="lh-title-live" aria-hidden="true"><i></i>LIVE</span>',
        `<h1 class="lh-title-main">${escapeText(texts.welcome)}</h1>`,
        `<span class="lh-title-sub">${escapeText(texts.welcomeSub)}</span>`,
        "</header>",
      ].join("\n");
    }
    if (name === "metrics") {
      inner = renderTicker(texts.tickerMessages ?? [texts.welcome, texts.welcomeSub]);
    }
    if (name === "feed") {
      inner = [
        '<div class="lh-feed-head" aria-hidden="true"><span class="lh-feed-spark"></span><span class="lh-feed-title">直播动态</span><span class="lh-feed-tag">LIVE FEED</span></div>',
        '<div class="lh-feed" data-lh-feed="window">',
        `${renderEmptyFeed()}`,
        "</div>",
      ].join("\n");
    }
    if (name === "status") {
      inner = [
        '<p class="lh-status" data-lh-status="link">',
        '<span class="lh-status-dot" aria-hidden="true"></span>',
        `<span class="lh-status-text" data-lh-status="text">${EMPTY_VALUE_PLACEHOLDER}</span>`,
        '<span class="lh-status-tag" aria-hidden="true">LINK</span>',
        "</p>",
      ].join("\n");
    }
    parts.push(slotSection(name, inner));
  }
  return parts.join("\n");
}

/** 断言辅助（测试用）：观众可见层绝不允许出现的 ops-only 键 */
export function forbiddenKeysInOverlay(): MetricKey[] {
  return overlayForbiddenMetricKeys();
}

/**
 * T-1.3 · HUD 槽位层（docs/02 §2 `hud/`、§5「槽位」、REQ-5 / REQ-14 / DEC-12）
 *
 * 结构保证「接数据不移位」（AC-A-15 / DEC-12 被拒②）：
 * - 每个槽位是一个 `data-slot` + `data-bbox` 的 section，几何只由生成的 `--lh-slot-*`
 *   自定义属性驱动（见 hud.css），与 `HUD_SLOTS` 表同源。
 * - 指标单元是固定 1fr 网格上的文本槽；T-1.4 的数据绑定**只允许替换
 *   `.lh-cell-value` 的 textContent**，不许动任何几何属性。
 * - 标签带（图标 / 中文两种形态）的高度由 hud.css 钉成 `var(--lh-font-xl)`，
 *   所以六格换成语义图标时数值行的落点不变（AC-A-15 的「换内容不移位」覆盖换图形）。
 * - 零数据形态下值一律是 em dash（`EMPTY_VALUE_PLACEHOLDER`），不是 `0`、不是空白（REQ-14）。
 * - 看过/在线/粉丝数在观众可见层永不渲染（REQ-19 / DEC-10）：这里只枚举
 *   `overlayDefaultMetricKeys()`，`layer:"ops"` 的键没有入口。
 */
import {
  EMPTY_VALUE_PLACEHOLDER,
  TOKENS,
  metricByKey,
  overlayDefaultMetricKeys,
  overlayForbiddenMetricKeys,
} from "@soforge/live-layout-shared";
import type { MetricKey, MetricMap, MetricValue } from "@soforge/live-layout-shared";
import { renderEmptyFeed } from "../feed/feed.ts";
import { CHROME_ARM, CHROME_CUT, DOT, fmt, slotBboxAttr, slotBox } from "../geometry.ts";
import { renderMetricIcon } from "./icons.ts";

/** 承载内容的槽位（frame 由 `frame/frame.ts` 绘制，不建 section） */
export const INFO_SLOTS = ["title", "metrics", "feed", "status"] as const;
export type InfoSlot = (typeof INFO_SLOTS)[number];

export interface CellView {
  key: MetricKey;
  /** 中文名：图标格降级为不渲染的 `data-label`，`pinText` 仍作为可见文本（共享契约要求非空） */
  label: string;
  /** 显示文本；零数据 = em dash（REQ-14） */
  value: string;
}

/** 零数据视图：白名单里 overlay 层默认开的项，值全部为空占位（T-1.4 只替换 value） */
export function defaultMetricCells(): CellView[] {
  return overlayDefaultMetricKeys().map((key) => {
    const def = metricByKey(key);
    return { key, label: def ? def.label : key, value: EMPTY_VALUE_PLACEHOLDER };
  });
}

/** T-1.4 的接缝：把值合并进默认视图；未提供的键保持 em dash */
export function withMetricValues(overrides: Partial<Record<MetricKey, string>>): CellView[] {
  return defaultMetricCells().map((cell) =>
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
 * 快照 / 实时帧的指标映射 → 七格文本（键集仍是 `overlayDefaultMetricKeys()`，
 * 所以 `layer:"ops"` 的三项在这里同样没有入口，REQ-19 / DEC-10 与零数据同源）
 */
export function metricCellValues(metrics: MetricMap): Partial<Record<MetricKey, string>> {
  const out: Partial<Record<MetricKey, string>> = {};
  for (const cell of defaultMetricCells()) {
    out[cell.key] = formatMetricValue(cell.key, metrics[cell.key] ?? null);
  }
  return out;
}

function chromeOpen(w: number, h: number): string {
  return `    <svg class="lh-chrome" viewBox="0 0 ${fmt(w)} ${fmt(h)}" width="${fmt(w)}" height="${fmt(h)}" aria-hidden="true" focusable="false">`;
}

/** 槽位外壳装饰：同宽同高的内联 SVG，形状按角色区分（REQ-5「槽位独立可调」也便于肉眼分区） */
function chromeBody(name: InfoSlot): string {
  const b = slotBox(name);
  const w = fmt(b.w);
  const h = fmt(b.h);
  const arm = CHROME_ARM;
  const cut = CHROME_CUT;
  const lines: string[] = [];
  const bracket = (ox: number, oy: number, dx: 1 | -1, dy: 1 | -1, cls: string): void => {
    const p = [
      `M ${fmt(ox + dx * arm)} ${fmt(oy)}`,
      `L ${fmt(ox + dx * cut)} ${fmt(oy)}`,
      `L ${fmt(ox)} ${fmt(oy + dy * cut)}`,
      `L ${fmt(ox)} ${fmt(oy + dy * arm)}`,
    ].join(" ");
    lines.push(`    <path class="${cls}" d="${p}" />`);
  };
  switch (name) {
    case "title": {
      // 标题条：左上/右上括号 + 底部通长细线 + 右端点状收口
      bracket(0, 0, 1, 1, "lh-ch-line");
      bracket(b.w, 0, -1, 1, "lh-ch-line");
      lines.push(`    <line class="lh-ch-line" x1="0" y1="${h}" x2="${w}" y2="${h}" />`);
      lines.push(
        `    <rect class="lh-ch-dot" x="${fmt(b.w - DOT)}" y="${fmt(b.h - DOT / 2)}" width="${fmt(DOT)}" height="${fmt(DOT)}" />`,
      );
      break;
    }
    case "metrics": {
      // 指标条：四角括号，无底板（数字直接压在画面上，保持通透）
      bracket(0, 0, 1, 1, "lh-ch-line");
      bracket(b.w, 0, -1, 1, "lh-ch-line");
      bracket(0, b.h, 1, -1, "lh-ch-line");
      bracket(b.w, b.h, -1, -1, "lh-ch-line");
      break;
    }
    case "feed": {
      // 事件流：切角底板 + 头部隔线 + 底部收口线（条目由 T-1.5 填充，这里保持空）
      const headerY = TOKENS.fontStep.md + TOKENS.radius.md;
      lines.push(
        `    <path class="lh-ch-panel" d="${octa(b.w, b.h, cut)}" />`,
        `    <line class="lh-ch-hair" x1="${fmt(cut * 2)}" y1="${fmt(headerY)}" x2="${fmt(b.w - cut * 2)}" y2="${fmt(headerY)}" />`,
        `    <line class="lh-ch-hair" x1="${fmt(cut * 2)}" y1="${fmt(b.h - 1)}" x2="${fmt(b.w - cut * 2)}" y2="${fmt(b.h - 1)}" />`,
      );
      break;
    }
    case "status": {
      // 状态标记：虚线小框（低对比，REQ-13 的容器）。左端的信号点**不在外壳里画**：
      // 它是链路态的外显，必须由 `link/bind.ts` 换类名来改色，静态 SVG 方块做不到，
      // 两处都画会叠成两个点。文本由 `link/bind.ts` 写进 .lh-status-text。
      lines.push(
        `    <rect class="lh-ch-dash" x="0.5" y="0.5" width="${fmt(b.w - 1)}" height="${fmt(b.h - 1)}" />`,
      );
      break;
    }
  }
  return lines.join("\n");
}

function octa(w: number, h: number, c: number): string {
  return [
    `M ${fmt(c)} 0`,
    `H ${fmt(w - c)}`,
    `L ${fmt(w)} ${fmt(c)}`,
    `V ${fmt(h - c)}`,
    `L ${fmt(w - c)} ${fmt(h)}`,
    `H ${fmt(c)}`,
    `L 0 ${fmt(h - c)}`,
    `V ${fmt(c)}`,
    "Z",
  ].join(" ");
}

/**
 * 单元标签（2026-12-15 签核裁决：六格语义图标 + `pinText` 特赦留中文）：
 * - 图标格：`.lh-cell-label` 里放内联 SVG，中文名降级为**不渲染**的 `data-label` 属性
 *   （留属性是给皮肤 / 机判 / 无障碍工具读的，画面上不出现文字）；
 * - `pinText`：中文标签照常渲染，不放图标（它的图形在签核里被判定为七格中最弱）；
 * - 两格以上同时出现文字与图标也不允许：图标表里没有的键才走文本分支。
 */
const TEXT_LABEL_KEYS: readonly MetricKey[] = ["pinText"];

function renderLabel(c: CellView): string {
  const icon = renderMetricIcon(c.key);
  if (icon === "" || TEXT_LABEL_KEYS.includes(c.key)) {
    return `<span class="lh-cell-label">${c.label}</span>`;
  }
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
    `  <section class="lh-slot lh-slot--${name}" data-slot="${name}" data-bbox="${slotBboxAttr(name)}">`,
    chromeOpen(slotBox(name).w, slotBox(name).h),
    chromeBody(name),
    "  </svg>",
    inner,
    "  </section>",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * 调试态的槽位名标签由 debug/debug.ts 的线框层统一绘制，这里不再重复挂 DOM 节点。
 *
 * T-1.4 之后这里多出两处**空容器**（`.lh-feed` 与 `.lh-status`）：槽位包围盒照旧只由
 * `--lh-slot-*` 决定，容器是 `position:absolute; inset:0` 的内层，`link/bind.ts` 只往里面
 * 写文本与类名。零数据形态下事件流是一条空态行、状态标记是 em dash —— 两者都不是数据
 * （REQ-14），而是「这里还没有内容」的外显。
 */
export function renderSlotLayer(): string {
  const parts: string[] = [];
  for (const name of INFO_SLOTS) {
    let inner = "";
    if (name === "metrics") {
      const n = overlayDefaultMetricKeys().length;
      inner = [
        `  <div class="lh-cells" style="grid-template-columns: repeat(${n}, 1fr)">`,
        renderCells(defaultMetricCells()),
        "  </div>",
      ].join("\n");
    }
    if (name === "feed") {
      inner = [
        '  <div class="lh-feed" data-lh-feed="window">',
        `    ${renderEmptyFeed()}`,
        "  </div>",
      ].join("\n");
    }
    if (name === "status") {
      inner = [
        '  <p class="lh-status" data-lh-status="link">',
        '    <span class="lh-status-dot" aria-hidden="true"></span>',
        `    <span class="lh-status-text" data-lh-status="text">${EMPTY_VALUE_PLACEHOLDER}</span>`,
        "  </p>",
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

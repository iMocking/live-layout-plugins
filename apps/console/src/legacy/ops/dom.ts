/**
 * T-2.2 / T-2.3 · 本机层面板的 DOM 底座 —— 最小 DOM 形状、文本转义、时刻格式化、顶栏计数 chip
 *
 * 三件事决定了这一份单独存在，而不是顺手写进面板模块：
 *  1. **转义不复用上屏面**。`escapeText` 的原件在 `packages/stage/src/feed/feed.ts`，那是观众可见层的渲染模块；
 *     本机层的分区判据只放行令牌面（见 `apps/console/test/ops-entry.test.mjs` 那条「本机层不引用
 *     观众可见层的渲染模块」），把上屏渲染模块整体拖进 ops 产物会让分区在产物层变糊。这里的副本
 *     与原件逐字相同，漂移由 `apps/console/test/ops-rundown.test.mjs` 的源文本对照钉住。
 *  2. **DOM 形状写成最小接口**。面板要读写 `value` / `checked` / `hidden`，比 `link/bind.ts` 的
 *     `ElementLike` 宽一档；只声明真正被触碰到的成员，测试用假根驱动（本仓 DOM 判据跑在模块层，
 *     真浏览器读数另记在交付报告）。
 *  3. **锚点字面量集中在这里**。顶栏脏计数 chip 的锚由 `ops.ts` 的壳产出，面板侧只认本文件的常量；
 *     锚点漂移等于接了一个空容器，用例要响而不是静默什么也不画（同 `BIND_ANCHORS` 的手法）。
 *
 * 这里没有计时器、没有循环、不碰几何：外显一律由调用方在「帧到达 / 操作发生」时驱动（REQ-8）。
 */
import { EMPTY_VALUE_PLACEHOLDER } from "@soforge/live-layout-shared";

/** 与 `packages/stage/src/feed/feed.ts` 的 `escapeText` 同一份规则（漂移锁见 apps/console/test/ops-rundown.test.mjs） */
export function escapeOpsText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 外部文本进 markup 的默认通道：空白与缺失回到空占位，不留空白格（REQ-14） */
export function opsText(value: string | undefined | null): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text === "" ? EMPTY_VALUE_PLACEHOLDER : escapeOpsText(text);
}

/**
 * 面板实际触碰的元素最小子集（真 DOM 天然满足；假件只实现被用到的成员）。
 * 滚动三枚成员只被 feed 的「跟随底部」用到：读 `scrollHeight - scrollTop - clientHeight`
 * 判断用户本来是否就在底部，是才写回 `scrollTop`——往上翻历史的人不该被新条目拽回去。
 */
export interface OpsElement {
  innerHTML: string;
  textContent: string | null;
  hidden: boolean;
  dataset: Record<string, string | undefined>;
  classList: {
    add(name: string): void;
    remove(name: string): void;
  };
  querySelector(selector: string): OpsElement | null;
  addEventListener(type: string, listener: (event: OpsUIEvent) => void): void;
  removeEventListener(type: string, listener: (event: OpsUIEvent) => void): void;
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/** 可写控件（输入框 / 复选框 / 下拉）：面板只读 `value` 与 `checked` */
export interface OpsField extends OpsElement {
  value: string;
  checked: boolean;
}

/** 委托事件里我们需要的最小事件形状（真 Event 的 target 即可） */
export interface OpsUIEvent {
  target: OpsElement | null;
}

/** 挂载根：页面传 `document`，测试传按选择器分派的假件 */
export interface OpsRoot {
  querySelector(selector: string): OpsElement | null;
}

/**
 * 本机层的锚点表。`dirty*` 两枚由 `ops.ts` 的顶栏壳产出（DEC-46 ②：脏态只在顶栏一处外显），
 * `mountFor` 是各面板的落点。改任何一枚都要与 `ops.ts` 同批改，否则下面的用例先响。
 */
export const OPS_ANCHORS = Object.freeze({
  dirtyChip: '[data-lh-ops="dirty"]',
  dirtyValue: '[data-lh-ops-value="dirty"]',
  mountFor: (id: string) => `[data-lh-ops-mount="${id}"]`,
  /** DEC-93 的一块一页：换页只改这些 `<section>` 的 `hidden`，不重写壳 */
  pageFor: (id: string) => `[data-lh-ops-page="${id}"]`,
});

/** 顶栏脏计数的写入意图（纯数据：假根与真 DOM 走同一条断言） */
export interface DirtyChipPatch {
  hidden: boolean;
  text: string;
}

/**
 * 脏计数 → chip。0 项时整枚隐藏（壳里就带着 `hidden`），非 0 才外显；
 * 数字写在内层 `<b>`，chip 的其余文本（「待提交 … 项」）由壳负责，面板不改文案。
 */
export function dirtyChipPatch(count: number): DirtyChipPatch {
  const value = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return { hidden: value === 0, text: String(value) };
}

/**
 * 把补丁写进 chip。锚点缺失时不抛也不静默假装成功：返回 false，调用方（面板）把它记进读数，
 * 于是「壳改了锚点、面板接了个空位」在本机层面板里看得见，而不是悄悄丢掉脏态提示。
 */
export function syncDirtyChip(root: OpsRoot, count: number): boolean {
  const patch = dirtyChipPatch(count);
  const chip = root.querySelector(OPS_ANCHORS.dirtyChip);
  const target = chip ? chip.querySelector(OPS_ANCHORS.dirtyValue) : null;
  if (!chip || !target) return false;
  chip.hidden = patch.hidden;
  target.textContent = patch.text;
  return true;
}

function pad2(value: number): string {
  return value < 10 ? `0${String(value)}` : String(value);
}

/** 本机钟点 `HH:MM`（进行中级比较与 chip 外显共用同一份读法；无定时器，随刷新取一次） */
export function clockText(ts: number): string {
  const at = new Date(ts);
  if (Number.isNaN(at.getTime())) return EMPTY_VALUE_PLACEHOLDER;
  return `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
}

/** 弹幕行首的时刻 `HH:MM:SS`：同一分钟内连发的弹幕要能分出先后 */
export function clockSecondsText(ts: number): string {
  const at = new Date(ts);
  if (Number.isNaN(at.getTime())) return EMPTY_VALUE_PLACEHOLDER;
  return `${clockText(ts)}:${pad2(at.getSeconds())}`;
}

/** 当天分钟数（与 `RundownItem.time` 的 `HH:MM` 同单位，比较不涉时区换算） */
export function minutesOfDay(ts: number): number {
  const at = new Date(ts);
  if (Number.isNaN(at.getTime())) return -1;
  return at.getHours() * 60 + at.getMinutes();
}

/** `HH:MM` → 当天分钟数；形制不合法给 -1（调用方按「这条不参与比较」处理） */
export function timeToMinutes(value: string): number {
  const matched = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!matched) return -1;
  return Number(matched[1]) * 60 + Number(matched[2]);
}

/** 读数区的一行（样机的 `.r / .k / .v` 形制，令牌一律走 --lh-…） */
export function readRow(label: string, valueHtml: string): string {
  return (
    `<div class="lh-ops-read-r"><span class="lh-ops-read-k">${escapeOpsText(label)}</span>` +
    `<span class="lh-ops-read-v">${valueHtml}</span></div>`
  );
}

/** 读数区整块（空数组给空占位，不留空白块） */
export function readBlock(rows: readonly (readonly [string, string])[]): string {
  if (rows.length === 0) return readRow("读数", EMPTY_VALUE_PLACEHOLDER);
  return rows.map(([label, value]) => readRow(label, value)).join("");
}

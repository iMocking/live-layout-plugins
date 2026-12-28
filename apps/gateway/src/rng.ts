/**
 * 种子随机（T-1.1 / REQ-25 / DEC-7）
 *
 * 桩源必须「同种子逐条一致、换种子序列不同」（docs/03 T-1.1、docs/04 AC-A-26）。
 * `Math.random()` 做不到，也不该引入依赖，所以这里放一个最小可复现的 PRNG：
 * mulberry32 —— 32 位状态、纯整数运算、跨 Node 版本逐位稳定（不依赖浮点平台差异，
 * 所有运算都经 `>>> 0` 回到 32 位无符号域）。
 *
 * 约束：本文件只做算术，不碰时间、不碰环境（否则确定性立刻失效）。
 */

/** 0 → 1 的确定性伪随机流 */
export type Rng = () => number;

/**
 * 32 位无符号数的取值跨度。**不写成裸十进制字面量**：6~10 位纯数字正是房间号形态，
 * 会撞上 `room-id-literal` 的字面量扫描（REQ-1 / AC-A-01 的扫描面含源码与产物）。
 */
const UINT32_SPAN = 2 ** 32;

/** 把任意整数（含负数、超 32 位）压成 32 位无符号种子 */
export function hashSeed(seed: number): number {
  const s = Number.isFinite(seed) ? Math.trunc(seed) : 0;
  // 先取模进 32 位域，再混淆，保证 seed=0 也有可用状态
  const base = ((s % UINT32_SPAN) + UINT32_SPAN) % UINT32_SPAN;
  let h = base ^ 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** mulberry32：同种子 → 同序列（REQ-25 的根） */
export function createRng(seed: number): Rng {
  let state = hashSeed(seed);
  if (state === 0) state = 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / UINT32_SPAN;
  };
}

/** [min, max] 闭区间整数 */
export function rngInt(rng: Rng, min: number, max: number): number {
  if (max < min) return min;
  return min + Math.floor(rng() * (max - min + 1));
}

/** 从表里确定性地取一项 */
export function rngPick<T>(rng: Rng, table: readonly T[]): T {
  if (table.length === 0) throw new Error("rngPick 不接受空表");
  return table[Math.floor(rng() * table.length) % table.length] as T;
}

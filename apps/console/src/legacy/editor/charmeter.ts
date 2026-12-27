/**
 * 字符计量的纯算术（DEC-107 的列表交互：每条实时计数、临近 / 超限两档状态、粘贴截断的差额）
 *
 * 单独立件只有一个理由：`main.ts` 是挂 DOM 的入口（引 CSS，node 里装不起来），而这些口径
 * 要能被 `apps/console/test/editor-list.test.mjs` 直接跑断言。
 *
 * 计数一律用 UTF-16 code unit（`string.length`），与 `packages/shared/src/theme.ts` 里
 * `isSingleLine` 的校验口径同源 —— 「计数器显示的数」与「保存时被网关拒的数」必须是同一个数，
 * 否则上限放宽到 150 之后，行内说 148、回执说超长，这类分歧比上限本身更难查。
 */

export type CharMeterState = "ok" | "near" | "max";

/** 临近档的起算比例：到 85% 就给状态，让「再打几十字就吃截断」看得见 */
export const CHAR_METER_NEAR_RATIO = 0.85;

/** 临近档的起算字数（max 的 85% 向上取整，至少 1）：24 → 21，60 → 51，150 → 128 */
export function charMeterNearAt(max: number): number {
  return Math.max(1, Math.ceil(max * CHAR_METER_NEAR_RATIO));
}

export function charMeterState(len: number, max: number): CharMeterState {
  if (len >= max) return "max";
  if (len >= charMeterNearAt(max)) return "near";
  return "ok";
}

export interface PasteMeter {
  /** 真能落进输入框的字符数 */
  kept: number;
  /** 被 `maxlength` 吃掉的字符数（0 = 没截断） */
  dropped: number;
  /** 单行输入框会丢掉的换行处数（多行拆条不在本批范围，这里只如实报数） */
  newlines: number;
}

/**
 * 粘贴落点与剩余容量的算术：先按选区扣回被替换的部分，再看超出多少。
 *
 * 必须在 `paste` 事件里算 —— `maxlength` 的截断发生在浏览器内部，之后的 `input`
 * 事件只看得到「长度没变」这一件事，静默丢字就是这么来的。
 */
export function measurePaste(args: {
  value: string;
  max: number;
  text: string;
  start: number;
  end: number;
}): PasteMeter {
  const base = args.value.length - Math.max(0, args.end - args.start);
  const room = Math.max(0, args.max - base);
  const kept = Math.min(room, args.text.length);
  return {
    kept,
    dropped: args.text.length - kept,
    // \r\n 是一处换行而不是两处：按断行位计数，回执才与用户看到的行数差一致
    newlines: (args.text.match(/\r\n|\r|\n/g) ?? []).length,
  };
}

/** 行内回执文案：短到能塞在计数器旁边，没丢东西就返回空串（调用方据此隐藏节点） */
export function pasteMeterText(meter: PasteMeter, max: number): string {
  const bits: string[] = [];
  if (meter.dropped > 0)
    bits.push(`粘贴超出 ${String(meter.dropped)} 字已截断（上限 ${String(max)}）`);
  if (meter.newlines > 0) bits.push(`丢弃 ${String(meter.newlines)} 处换行`);
  return bits.join(" · ");
}

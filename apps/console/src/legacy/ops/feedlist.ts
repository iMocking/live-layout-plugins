/**
 * T-2.3 · 普通弹幕的本机滚动面板 —— 缓冲读数的视图层（纯函数 + 最小状态，不碰 DOM）
 *
 * 位置与边界（docs/03 T-2.3 / docs/01 REQ-16 / REQ-20 / DEC-51）：
 *  - **容量只有一份**：滚动区的条数上界是 `collect.ts` 的 `windowState().limit`（快照带来的
 *    `feed.opsBuffer`，夹钳后生效）。这里不再算第二个数，也不写 200 / 50 这类字面量——面板与
 *    内存态共用同一个读数，「面板显示 200 而缓冲只有 64」这种分叉就不可能出现。
 *  - **溢出与丢弃归内存态**：丢最旧由 `collect.ts` 负责，面板只把它的外显读数（`counters().dropped`）
 *    念出来。面板再裁一遍会让「丢弃 N 条」与屏上少掉的行数对不上。
 *  - **暂停 = 冻结视图**，不是停止收帧：链路照收、缓冲照滚（丢弃计数照涨），面板停在上一次快照的
 *    那批行；继续时回到当前缓冲。这与「暂停期间 overlay 条数不变」是同一件事的两面——本机层的
 *    任何操作都不走上屏那条连接（DEC-2 物理分区）。
 *  - 普通弹幕 = `chat.raw` / `chat.cmd` 两型（REQ-16 本机全量可见；上屏侧它们在
 *    `NON_OVERLAY_EVENT_TYPES` 一侧，一条都不会进观众可见层事件流）。
 *  - `chat.cmd` 的载荷契约里**没有** `origin` 字段（`packages/shared/src/events.ts` 的联合类型），
 *    所以那一格对它退化成帧型；不编造来源值，也不把它塞进 `open` / `unofficial` 任一档。
 *
 * 外部数据一律现校：链路只担保帧型，不担保载荷字段。缺文本 / 缺昵称的行照样列出（本机层要看见
 * 坏数据），但正文与昵称走空占位与转义，一条 `</span>` 改不掉面板结构。
 */
import { EMPTY_VALUE_PLACEHOLDER, type Normalized } from "@soforge/live-layout-shared";
import type { OpsCollector, OpsEventRecord, OpsWindowState } from "./collect.ts";
import { clockSecondsText, escapeOpsText, opsText, readBlock } from "./dom.ts";
// 通道与帧标注是两件事，但读数是同一份：面板不 fetch，所以走 sources.ts 的现校投影
import { SOURCE_KIND_LABELS, linkReadOf, sourceConfigOf } from "./sources.ts";

/** 面板认得的帧型（普通弹幕两型；其余帧在这里就被滤掉，不进滚动区） */
export const CHAT_FRAME_TYPES = ["chat.raw", "chat.cmd"] as const;

export type ChatFrameType = (typeof CHAT_FRAME_TYPES)[number];

/**
 * 帧标注筛选档（DEC-94 改的是口径，不是档位）：`origin` 是源给**每一条**弹幕打的标注
 * （`internal/source/timeline.go:190-193`：默认 enhancer 关闭，所以普通弹幕标 `open`，
 * 最后一条留给 `unofficial` 演示标注本身）。它说的是「这一条从哪条通道进来」，**不是**本机层
 * 能选的通道——现跑的通道是 `source.active`，读数和切换都在「直播数据源」页（DEC-91 P3）。
 * 旧文案把那两档写成「官方通道 / 非官方增强」，等于用一枚筛选器宣称本机层当前跑着哪条通道——
 * 而这一档的取值来自**每条帧的标注**，与 `source.active` 无关（两条腿同时在场时它也不该改名）。
 * `cmd` 型载荷没有该字段（契约联合类型里没有），所以它只在「全部标注」下出现。
 */
export const FEED_SOURCE_FILTERS = ["all", "open", "unofficial"] as const;
export type FeedSourceFilter = (typeof FEED_SOURCE_FILTERS)[number];

/** 一行滚动条目（已解析成面板可直接画的结构） */
export interface OpsFeedRow {
  /** DOM 稳定键：连接内序号，重排时用来判断哪一条是新的 */
  key: string;
  seq: number;
  ts: number;
  kind: ChatFrameType;
  /** 契约值 `open` / `unofficial`；`chat.cmd` 无该字段 → 空串，外显退化成帧型 */
  origin: string;
  who: string;
  text: string;
}

export interface FeedListModel {
  /** 当前该画在滚动区里的行（已按暂停态与帧标注筛选裁过） */
  rows(): OpsFeedRow[];
  /** 缓冲里的普通弹幕条数（未筛选，暂停时读数同样冻结在快照那一批） */
  buffered(): number;
  /** 生效容量：逐字取自内存态，本模块不参与计算 */
  limit(): number;
  window(): OpsWindowState;
  /** 缓冲溢出丢弃最旧的累计数（内存态的外显读数） */
  dropped(): number;
  paused(): boolean;
  /** 暂停后到现在的增量：面板要点名「你错过了 N 条」，不能让用户以为缓冲区没动 */
  missed(): number;
  togglePause(): boolean;
  source(): FeedSourceFilter;
  setSource(value: string): FeedSourceFilter;
  /** 单条复制的正文（只给正文，不带昵称与时刻——样机口径「只复制正文」） */
  copyText(key: string): string | null;
  /** 夹钳点名（生效值 ≠ 配置值就要说出来：越界被夹、非整数被取整，静默吞掉等于把配错藏进界面） */
  clampNotice(): string;
  /** 当前通道（快照 `config.source.active`）：与「帧标注」两件事，外显必须分行 */
  channelText(): string;
  /** 链路侧的通道读数（`link.status.kind` 优先，其次握手快照的 `link` 段） */
  channelLinkText(): string;
}

function isChatType(value: string): value is ChatFrameType {
  return (CHAT_FRAME_TYPES as readonly string[]).includes(value);
}

/**
 * 一条本机记录 → 滚动条目。载荷字段全部现校：`collect.ts` 只保证帧型与 `event` 的形状可用，
 * 文本与昵称是上游给的。缺项不丢行（本机层的职责是让运营看见），但退化成空占位。
 */
export function feedRowFromRecord(record: OpsEventRecord): OpsFeedRow | null {
  const event = record.event as Normalized | null;
  if (event === null || !isChatType(event.t)) return null;
  const raw = event as { text?: unknown; origin?: unknown; actor?: { nickname?: unknown } };
  const nickname = typeof raw.actor?.nickname === "string" ? raw.actor.nickname.trim() : "";
  const origin = raw.origin === "open" || raw.origin === "unofficial" ? raw.origin : "";
  return {
    key: `dm-${String(record.seq)}`,
    seq: record.seq,
    ts: record.ts,
    kind: event.t,
    origin,
    who: nickname,
    text: typeof raw.text === "string" ? raw.text : "",
  };
}

/** 缓冲里的全部普通弹幕（顺序 = 内存态顺序，即旧→新） */
export function chatRows(collector: OpsCollector): OpsFeedRow[] {
  const out: OpsFeedRow[] = [];
  for (const record of collector.events()) {
    const row = feedRowFromRecord(record);
    if (row) out.push(row);
  }
  return out;
}

function bySource(rows: readonly OpsFeedRow[], source: FeedSourceFilter): OpsFeedRow[] {
  if (source === "all") return [...rows];
  return rows.filter((row) => row.origin === source);
}

export function createFeedListModel(collector: OpsCollector): FeedListModel {
  let source: FeedSourceFilter = "all";
  let paused = false;
  /** 暂停那一刻冻结的行集（含 key，用于「错过了 N 条」的比较基准） */
  let frozen: OpsFeedRow[] | null = null;

  return {
    rows() {
      const live = chatRows(collector);
      return bySource(paused && frozen !== null ? frozen : live, source);
    },
    buffered() {
      const live = chatRows(collector);
      return (paused && frozen !== null ? frozen : live).length;
    },
    limit() {
      return collector.windowState().limit;
    },
    window() {
      return collector.windowState();
    },
    dropped() {
      return collector.counters().dropped;
    },
    paused() {
      return paused;
    },
    missed() {
      if (!paused || frozen === null) return 0;
      const held = new Set(frozen.map((row) => row.key));
      return chatRows(collector).filter((row) => !held.has(row.key)).length;
    },
    togglePause() {
      if (paused) {
        paused = false;
        frozen = null;
        return paused;
      }
      frozen = chatRows(collector);
      paused = true;
      return paused;
    },
    source() {
      return source;
    },
    setSource(value) {
      source = (FEED_SOURCE_FILTERS as readonly string[]).includes(value)
        ? (value as FeedSourceFilter)
        : "all";
      return source;
    },
    copyText(key) {
      const pool = paused && frozen !== null ? frozen : chatRows(collector);
      const hit = pool.find((row) => row.key === key);
      return hit ? hit.text : null;
    },
    channelText() {
      const cfg = sourceConfigOf(collector);
      if (!cfg.ready) return EMPTY_VALUE_PLACEHOLDER + "（尚未收到带 config 段的快照）";
      if (cfg.active === "") return EMPTY_VALUE_PLACEHOLDER + "（快照里 source.active 不是字符串）";
      const label = SOURCE_KIND_LABELS[cfg.active];
      return label === undefined ? cfg.active : `${cfg.active}（${label}）`;
    },
    channelLinkText() {
      const link = linkReadOf(collector);
      if (link.from === "none") return EMPTY_VALUE_PLACEHOLDER + "（还没有链路读数）";
      const kind = link.kind === "" ? EMPTY_VALUE_PLACEHOLDER : link.kind;
      const state = link.state === "" ? EMPTY_VALUE_PLACEHOLDER : link.state;
      return `${kind} · ${state} · 来自 ${link.from === "link.status" ? "link.status 广播" : "握手快照"}`;
    },
    clampNotice() {
      const win = collector.windowState();
      if (!win.clamped || win.configured === null) return "";
      return `配置值未原样生效，按 ${String(win.limit)} 生效（配置写的是 ${String(win.configured)}）`;
    },
  };
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

/** 面板主体（工具条 + 滚动容器 + 读数容器）：挂载时写一次，之后只换行与读数 */
export function renderFeedShell(): string {
  return [
    '<section class="lh-src-card">',
    '  <header class="lh-src-head"><div><div class="lh-src-title">本机实时缓冲</div><p class="lh-src-sub">最近收到的弹幕与事件；只在本机可见，不进推流画面。</p></div></header>',
    '  <div class="lh-ops-toolbar">',
    '    <button type="button" class="lh-ops-btn" data-lh-ops-act="pause">暂停</button>',
    '    <label class="lh-ops-lbl" for="lh-ops-feed-src">帧标注</label>',
    '    <select class="lh-ops-inp lh-ops-inp--select" id="lh-ops-feed-src" data-lh-ops-field="source">',
    '      <option value="all">全部标注</option>',
    '      <option value="open">标注 open</option>',
    '      <option value="unofficial">标注 unofficial</option>',
    "    </select>",
    '    <span class="lh-ops-spacer"></span>',
    '    <span class="lh-ops-lbl" data-lh-ops-value="feed-count">0 / 0</span>',
    '    <span class="lh-ops-lbl" data-lh-ops-value="feed-dropped">丢弃最旧 0</span>',
    "  </div>",
    '  <div class="lh-ops-scroller lh-ops-scroller--feed" data-lh-ops="feed-box"></div>',
    '  <details class="lh-src-more"><summary>缓冲读数 · 容量 / 暂停 / 复制回执</summary>',
    '    <div class="lh-ops-read lh-src-read" data-lh-ops="feed-read"></div>',
    "  </details>",
    "</section>",
  ].join("\n");
}

/** 一行弹幕（时刻 / 帧标注 / 正文 / 复制）；顺序由调用方决定，本函数不改集合 */
export function renderFeedRow(row: OpsFeedRow): string {
  const srcClass = row.origin === "" ? "cmd" : row.origin;
  const srcText = row.origin === "" ? row.kind : row.origin;
  return (
    `<div class="lh-ops-dm" tabindex="0" data-lh-ops-dm="${escapeOpsText(row.key)}">` +
    `<span class="lh-ops-dm-t">${escapeOpsText(clockSecondsText(row.ts))}</span>` +
    `<span class="lh-ops-dm-src lh-ops-dm-src--${escapeOpsText(srcClass)}">${escapeOpsText(srcText)}</span>` +
    `<span class="lh-ops-dm-txt"><span class="lh-ops-dm-who">${opsText(row.who)}▸</span> ` +
    `${opsText(row.text)}</span>` +
    `<span class="lh-ops-dm-act"><button type="button" class="lh-ops-btn lh-ops-btn--sm"` +
    ` data-lh-ops-act="copy" data-lh-ops-key="${escapeOpsText(row.key)}">复制</button></span>` +
    "</div>"
  );
}

/** 滚动区整块（空态给说明而不是留白：分不清「筛空了」还是「没数据」是运营面的常见坑） */
export function renderFeedRows(rows: readonly OpsFeedRow[], source: FeedSourceFilter): string {
  if (rows.length === 0) {
    return source === "all"
      ? '<div class="lh-ops-blank">暂无普通弹幕（本机缓冲为空，上屏面与此无关）</div>'
      : `<div class="lh-ops-blank">当前帧标注筛选（${escapeOpsText(source)}）下没有条目（缓冲里仍有条目）</div>`;
  }
  return rows.map(renderFeedRow).join("");
}

/** 行序列指纹：只有序列变了才重写容器（重复重写会重建节点、把选中状态打断） */
export function feedRowSignature(rows: readonly OpsFeedRow[]): string {
  return JSON.stringify(rows.map((row) => [row.key, row.text, row.origin]));
}

/** 滚动区读数：容量来源、丢弃、暂停语义、复制回执 */
export function renderFeedRead(model: FeedListModel, copyNote: string, phase: string): string {
  const win = model.window();
  const filter = model.source();
  const sourceText =
    win.source === "config"
      ? `快照配置 feed.opsBuffer = ${String(win.configured)}`
      : win.source === "option"
        ? "调用方显式口径（非远端可调）"
        : "本机兜底默认（尚未收到带值的快照）";
  return readBlock([
    [
      "缓冲",
      `<b>${String(model.buffered())}</b> / ${String(model.limit())} 条（来源：${escapeOpsText(sourceText)}）`,
    ],
    ["丢弃最旧", `${String(model.dropped())} 条（由内存态计，面板不再算一份）`],
    // DEC-94：通道与帧标注分两行说，否则「筛选 open」会被读成「切了通道」
    ["当前通道", escapeOpsText(model.channelText())],
    ["链路通道读数", escapeOpsText(model.channelLinkText())],
    [
      "暂停",
      model.paused()
        ? `已暂停：滚动区冻结，新条目仍进缓冲（此后又进 ${String(model.missed())} 条）`
        : "运行中：新条目追加到底",
    ],
    ...(model.clampNotice() === ""
      ? []
      : ([["配置告警", escapeOpsText(model.clampNotice())]] as (readonly [string, string])[])),
    ["复制单条", copyNote === "" ? "行内「复制」→ 只复制正文" : escapeOpsText(copyNote)],
    [
      "标注口径",
      escapeOpsText(
        `筛的是每条弹幕自带的 origin（当前档：${filter === "all" ? "全部标注" : filter}），` +
          "不改上面的通道、也不重新取数",
      ),
    ],
    ["链路", escapeOpsText(phase)],
  ]);
}

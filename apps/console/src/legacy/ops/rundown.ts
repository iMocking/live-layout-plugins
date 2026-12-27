/**
 * T-2.2 · 当日计划（rundown）的编辑态模型与清单渲染 —— 纯函数层，不碰 DOM
 *
 * 位置与边界（docs/03 T-2.2 / docs/01 REQ-15 / DEC-51）：
 *  - **写通道只有一条**：整表替换的 `rundown.save {rev, items}`，落盘与并发判定都在网关
 *    `internal/persist`。本模块只产出载荷与读数，不发帧（发帧是 `panels.ts` 经
 *    `link/client.ts` 的 `send` 做的），因此这里可以直接在 Node 里被断言。
 *  - **磁盘是唯一真相**：`rev` 是发起方以为的当前修订号（乐观并发）。权威回显到达即重定基线；
 *    `rev-conflict` 时**保留编辑、只换基线与 rev**——把操作者刚敲进去的正文丢掉比多一次保存贵得多。
 *  - **本地预校验只为少挨一次拒**：形制口径全部取自契约（`isRundownTime` / `RUNDOWN_TIME_HINT`），
 *    上界是网关侧数值的镜像，漂移由 `apps/console/test/ops-rundown.test.mjs` 按源文本钉住。
 *    网关仍是最终裁判：这里放行不等于会保存成功。
 *  - **命名模板库不在本切片**：REQ-15 的「可跨场次复用模板」需要第二份本机文件与新写通道，
 *    DEC-51 只给了单份清单的通道。这里的 `copyAsNewSession()` 做的是**草稿级复制**（把在盘那份
 *    复制成一份完成态复位的新场次草稿），缺口按实登记在交付报告，不静默省略。
 *
 * 行是**不可变值**：任何修改都换新对象，于是「复制后修改副本，原清单逐条不变」这条判据不靠
 * 调用方自觉，而是结构上做不到去改源行。`key` 是本机的 DOM 稳定键（重建行、算脏数用），
 * 出站前一律剥掉——`RundownItem` 的四个字段就是契约的全部。
 */
import { isRundownTime, RUNDOWN_TIME_HINT, type RundownItem } from "@soforge/live-layout-shared";
import type { RundownView } from "./collect.ts";
import { escapeOpsText, readBlock, timeToMinutes } from "./dom.ts";

/**
 * 条目与文本上界的**本机镜像**。唯一来源是网关侧 `PERSIST_LIMITS`（DEC-51 第 6 项），
 * 那份模块带 `node:fs`，浏览器产物不能 import，所以这里声明 + 源文本漂移锁——
 * 与 `feed.ts` 的 FEED_WINDOW↔maxItems、`collect.ts` 的 OPS_EVENT_WINDOW↔opsBuffer 同一手法。
 */
export const OPS_RUNDOWN_LIMITS = Object.freeze({
  maxItems: 200,
  textMaxChars: 200,
});

/** 场次的中文标签（表头与空态共用；列序与 docs/03 T-2.2 的「时间/环节/备注」一致） */
export const RUNDOWN_FIELDS = [
  "time",
  "title",
  "note",
] as const satisfies readonly (keyof RundownItem)[];

export type RundownField = (typeof RUNDOWN_FIELDS)[number] | "done";

/** 一条可编辑的清单行：`key` 只在本机存在，不出站 */
export interface RundownRow {
  key: string;
  time: string;
  title: string;
  note: string;
  done: boolean;
}

/** 一条本地校验问题（`row` 是 1 起的行号，与操作者看到的表格一致） */
export interface RundownIssue {
  key: string;
  row: number;
  message: string;
}

/** 保存意图：`ok=false` 时 `issues` 非空，面板不得发帧 */
export interface RundownSavePlan {
  ok: boolean;
  issues: RundownIssue[];
  rev: number;
  items: RundownItem[];
}

export interface RundownModel {
  rows(): RundownRow[];
  /** 在盘那份（最近一次权威投影）：脏计数与「原清单不变」判据的比较基准 */
  baseRows(): RundownRow[];
  rev(): number;
  savedTs(): number | null;
  /** 与基线逐条比对的差异行数（新增 + 修改 + 删除），即顶栏「待提交 N 项」 */
  dirtyCount(): number;
  issues(): RundownIssue[];
  notice(): string;
  copyCount(): number;
  add(): RundownRow;
  remove(key: string): boolean;
  setField(key: string, field: RundownField, value: string | boolean): boolean;
  /** 复制在盘那份为新场次草稿（完成态复位、行键沿用，返回值 = 源条数） */
  copyAsNewSession(): number;
  /** 权威回显（`collect.rundown()` 的原样投影）→ 重定基线 / 处理拒绝码 */
  ingest(view: RundownView | null): void;
  /** 面板在 `send` 返回 true 后调用：下一条无码回显按「本次保存已落盘」收敛 */
  markSaveSent(plan: RundownSavePlan): void;
  /** 本地校验拦下的保存：原因要看得见，否则操作者以为已经存了 */
  markSaveBlocked(issueCount: number): void;
  /** 帧没出去（链路未就绪）：与「已发出、等回显」必须是两句话 */
  markSendFailed(): void;
  savePlan(): RundownSavePlan;
  /** 进行中级：未勾选且时间 ≤ 当前分钟数的最后一条 */
  activeKey(nowMinutes: number): string | null;
  /** 编辑态与基线是否仍有未收敛的差异（含「已发出、回执未到」） */
  hasPendingSave(): boolean;
}

const REFUSAL_TEXT: Readonly<Record<string, string>> = Object.freeze({
  "rev-conflict":
    "清单已被别处推进（rev 冲突）：已按在盘版本重定基线，本机编辑仍在下方表格里；再保存会用草稿整表覆盖在盘那份",
  "rev-shape": "保存被拒：rev 形制不合法",
  "items-shape": "保存被拒：整表形状不合法",
  "item-shape": "保存被拒：有条目形状不合法",
  "time-format": `保存被拒：${RUNDOWN_TIME_HINT}`,
  "too-many-items": `保存被拒：条目数超上限 ${String(OPS_RUNDOWN_LIMITS.maxItems)} 条`,
  "doc-too-large": "保存被拒：整表字节超上限",
  "dir-unavailable": "保存失败：本机数据目录不可用",
  "backup-failed": "保存失败：未能留下上一份副本，目标文件未被覆盖",
  "write-failed": "保存失败：写入临时文件出错",
  "replace-failed": "保存失败：替换目标文件出错",
});

function refusalText(code: string): string {
  const known = REFUSAL_TEXT[code];
  return known ?? `保存被拒：${code}`;
}

/** 契约条目 → 本机行（`key` 由序号发，重建时可复现） */
function rowFromItem(index: number, item: RundownItem): RundownRow {
  return Object.freeze({
    key: `rd-${String(index)}`,
    time: typeof item.time === "string" ? item.time : "",
    title: typeof item.title === "string" ? item.title : "",
    note: typeof item.note === "string" ? item.note : "",
    done: item.done === true,
  });
}

/** 行内容（不含 key）：脏判定与「逐条比对」的比较单位 */
function content(row: RundownRow): string {
  return JSON.stringify([row.time, row.title, row.note, row.done]);
}

/** 整表投影：剥掉本机键、去首尾空白、补齐契约要求的四个字段 */
function project(rows: readonly RundownRow[]): RundownItem[] {
  return rows.map((row) => ({
    time: row.time.trim(),
    title: row.title.trim(),
    note: row.note,
    done: row.done,
  }));
}

/**
 * 逐条比对的差异行数。整表替换的写通道下「改了哪几条」只能由**行键 + 内容**算：
 * 同内容不同序（换行）在这里按「两条都变」计，不做花活——计数要说得出口径，也不能少报。
 */
function diffCount(base: readonly RundownRow[], rows: readonly RundownRow[]): number {
  const before = new Map(base.map((row) => [row.key, content(row)]));
  const after = new Map(rows.map((row) => [row.key, content(row)]));
  let changed = 0;
  for (const [key, value] of after) {
    if (!before.has(key) || before.get(key) !== value) changed += 1;
  }
  for (const key of before.keys()) {
    if (!after.has(key)) changed += 1;
  }
  return changed;
}

/**
 * 本地校验：形制取自契约，上界取自镜像值。
 * 空白的时间 / 环节名单独给「未填」话术——刚追加的空行是正常输入过程，不该念成格式错误。
 */
export function validateRundown(rows: readonly RundownRow[]): RundownIssue[] {
  const issues: RundownIssue[] = [];
  const max = OPS_RUNDOWN_LIMITS.textMaxChars;
  if (rows.length > OPS_RUNDOWN_LIMITS.maxItems) {
    issues.push({
      key: "*",
      row: rows.length,
      message: `条目 ${String(rows.length)} 条，上限 ${String(OPS_RUNDOWN_LIMITS.maxItems)} 条`,
    });
  }
  rows.forEach((row, index) => {
    const time = row.time.trim();
    if (time === "") issues.push({ key: row.key, row: index + 1, message: "时间未填" });
    else if (!isRundownTime(time))
      issues.push({
        key: row.key,
        row: index + 1,
        message: `第 ${String(index + 1)} 条：${RUNDOWN_TIME_HINT}`,
      });
    else if (time.length > max)
      issues.push({ key: row.key, row: index + 1, message: "时间列过长" });
    const title = row.title.trim();
    if (title === "") issues.push({ key: row.key, row: index + 1, message: "环节名未填" });
    else if (title.length > max)
      issues.push({
        key: row.key,
        row: index + 1,
        message: `环节名 ${String(title.length)} 字，上限 ${String(max)} 字`,
      });
    if (row.note.length > max)
      issues.push({
        key: row.key,
        row: index + 1,
        message: `备注 ${String(row.note.length)} 字，上限 ${String(max)} 字`,
      });
  });
  return issues;
}

/**
 * 进行中级：未勾选、时间形制合法、且不晚于当前分钟的最后一条。
 * 取「最后一条」而不是「第一条」：清单是按时间递增的流程表，已过点的行留在上面当履历。
 */
export function activeRundownKey(rows: readonly RundownRow[], nowMinutes: number): string | null {
  let hit: string | null = null;
  for (const row of rows) {
    if (row.done) continue;
    const at = timeToMinutes(row.time.trim());
    if (at < 0 || nowMinutes < 0) continue;
    if (at <= nowMinutes) hit = row.key;
  }
  return hit;
}

export function createRundownModel(): RundownModel {
  let base: RundownRow[] = [];
  let rows: RundownRow[] = [];
  let rev = 0;
  let savedTs: number | null = null;
  let notice = "";
  let copies = 0;
  let seq = 0;
  /** 已发出、回执未到的保存意图（决定无码回显是「落盘确认」还是「初始加载」） */
  let pending: RundownSavePlan | null = null;

  function nextKey(prefix: string): string {
    seq += 1;
    return `${prefix}${String(seq)}`;
  }

  /**
   * 采纳一份权威投影：基线换成在盘那份、`rev` 跟上；`keepDraft=false` 时草稿一起对齐。
   * 返回「采纳前草稿与旧基线是否有差异」，让调用方决定要不要为此留话。
   */
  function rebase(view: RundownView, keepDraft: boolean): boolean {
    const items = Array.isArray(view.items) ? view.items : [];
    const adopted = items.map((item, index) => rowFromItem(index, item));
    const hadEdits = diffCount(base, rows) > 0;
    base = adopted;
    if (!keepDraft || !hadEdits) rows = adopted;
    rev = view.rev;
    savedTs = view.savedTs;
    return hadEdits;
  }

  return {
    rows: () => rows,
    baseRows: () => base,
    rev: () => rev,
    savedTs: () => savedTs,
    dirtyCount: () => diffCount(base, rows),
    issues: () => validateRundown(rows),
    notice: () => notice,
    copyCount: () => copies,
    add() {
      const row = Object.freeze({
        key: nextKey("rd-new-"),
        time: "",
        title: "",
        note: "",
        done: false,
      });
      rows = [...rows, row];
      return row;
    },
    remove(key) {
      const next = rows.filter((row) => row.key !== key);
      if (next.length === rows.length) return false;
      rows = next;
      return true;
    },
    setField(key, field, value) {
      let hit = false;
      rows = rows.map((row) => {
        if (row.key !== key) return row;
        hit = true;
        if (field === "done") return Object.freeze({ ...row, done: value === true });
        if (typeof value !== "string") return row;
        return Object.freeze({ ...row, [field]: value });
      });
      return hit;
    },
    copyAsNewSession() {
      // 源 = 在盘那份（base），逐条深复制后把完成态复位；base 自身一个字节都不动。
      // 行键**沿用**在盘那份：`key` 是行身份，换键会让「待提交」把一次纯本机的重编号
      // 也数成差异（复制一份两条的清单会显示 4 项待提交），而整表替换的载荷里根本没有键。
      const cloned = base.map((row) => Object.freeze({ ...row, done: false }));
      rows = cloned;
      copies += 1;
      notice =
        base.length === 0
          ? "本机清单为空：没有可复制的源，已起一份空草稿"
          : `已按在盘清单起新场次（${String(base.length)} 条，完成态已复位）`;
      return base.length;
    },
    ingest(view) {
      if (view === null) return;
      const code = view.reasonCode;
      if (code) {
        notice = refusalText(code);
        // rev 冲突：在盘那份是新的真相。草稿保留，基线与 rev 跟上，下一次保存才带对 rev；
        // 其它拒绝码下在盘那份没动，只同步 rev / savedTs 这两个读数，不重排草稿。
        if (code === "rev-conflict") rebase(view, true);
        else {
          rev = view.rev;
          savedTs = view.savedTs;
        }
        pending = null;
        return;
      }
      if (pending) {
        // 本次保存的回显：以磁盘投影为准整表收敛（网关会 trim，草稿跟着落到同一份内容）
        pending = null;
        rebase(view, false);
        notice = "";
        return;
      }
      // 无在途保存的权威回显（握手补发那一条）：有编辑就只重定基线，不吃掉操作者刚敲进去的正文
      const hadEdits = rebase(view, true);
      if (hadEdits) notice = "已收到在盘清单：本机未提交的编辑仍保留，保存会覆盖在盘那份";
    },
    markSaveSent(plan) {
      pending = plan;
      notice = "已提交，等待在盘回显";
    },
    markSaveBlocked(issueCount) {
      notice = `保存未发出：本地校验有 ${String(issueCount)} 条问题（见「校验」行）`;
    },
    markSendFailed() {
      notice = "保存未发出：上行帧没写出去（链路未就绪），本机草稿仍在";
    },
    savePlan() {
      const issues = validateRundown(rows);
      if (issues.length > 0) return { ok: false, issues, rev, items: [] };
      return { ok: true, issues: [], rev, items: project(rows) };
    },
    activeKey: (nowMinutes) => activeRundownKey(rows, nowMinutes),
    hasPendingSave: () => pending !== null,
  };
}

/* ------------------------------------------------------------------ *
 * 渲染（markup 字符串，与 ops.ts 的壳同一手法；外部文本一律过转义）
 * ------------------------------------------------------------------ */

export interface RundownRenderOptions {
  /** 进行中级所在的行键（`null` = 无） */
  activeKey: string | null;
  /** 有本地校验问题的行键 */
  badKeys?: ReadonlySet<string>;
}

/** 行序列指纹：只有序列变了才重写表体（键 + 四字段的组合，与 `diffCount` 同一比较单位） */
export function rundownRowSignature(rows: readonly RundownRow[]): string {
  return JSON.stringify(rows.map((row) => [row.key, row.time, row.title, row.note, row.done]));
}

/** 表体：一行一条；空清单给空态行而不是留白（REQ-14 的同一条不变量） */
export function renderRundownRows(rows: readonly RundownRow[], opts: RundownRenderOptions): string {
  if (rows.length === 0) {
    return '<tr><td colspan="5" class="lh-ops-blank">清单为空（本机层空态，不进观众可见层）</td></tr>';
  }
  const bad = opts.badKeys ?? new Set<string>();
  return rows
    .map((row) => {
      const marks = ["lh-ops-rd-row"];
      if (row.done) marks.push("lh-ops-rd-row--done");
      if (row.key === opts.activeKey) marks.push("lh-ops-rd-row--now");
      if (bad.has(row.key)) marks.push("lh-ops-rd-row--bad");
      const check = row.done ? " checked" : "";
      return (
        `<tr class="${marks.join(" ")}" data-lh-ops-row="${escapeOpsText(row.key)}">` +
        `<td><input class="lh-ops-inp lh-ops-inp--time" data-lh-ops-key="${escapeOpsText(row.key)}"` +
        ` data-lh-ops-field="time" value="${escapeOpsText(row.time)}" aria-label="时间" /></td>` +
        `<td><input class="lh-ops-inp" data-lh-ops-key="${escapeOpsText(row.key)}"` +
        ` data-lh-ops-field="title" value="${escapeOpsText(row.title)}" aria-label="环节名" /></td>` +
        `<td><input class="lh-ops-inp" data-lh-ops-key="${escapeOpsText(row.key)}"` +
        ` data-lh-ops-field="note" value="${escapeOpsText(row.note)}" aria-label="备注" /></td>` +
        `<td class="lh-ops-cell-center"><input class="lh-ops-inp" type="checkbox" data-lh-ops-key="${escapeOpsText(row.key)}"` +
        ` data-lh-ops-field="done"${check} aria-label="完成" /></td>` +
        `<td class="lh-ops-cell-center"><button type="button" class="lh-ops-btn lh-ops-btn--sm` +
        ` lh-ops-btn--danger" data-lh-ops-act="remove" data-lh-ops-key="${escapeOpsText(row.key)}">删</button></td>` +
        "</tr>"
      );
    })
    .join("");
}

/** 面板主体（工具条 + 表头 + 空表体 + 读数容器）：只在挂载时写一次，之后只换表体与读数 */
export function renderRundownShell(): string {
  return [
    '<section class="lh-src-card">',
    '  <div class="lh-ops-toolbar">',
    '    <button type="button" class="lh-ops-btn" data-lh-ops-act="add">追加条目</button>',
    '    <button type="button" class="lh-ops-btn" data-lh-ops-act="copy-session">复制为新场次</button>',
    '    <span class="lh-ops-spacer"></span>',
    '    <span class="lh-ops-lbl" data-lh-ops-value="rd-clock">本机 —</span>',
    '    <span class="lh-ops-lbl">持久：仅本机 · <span data-lh-ops-value="rd-file">data/rundown.local.json</span></span>',
    '    <button type="button" class="lh-ops-btn lh-ops-btn--primary" data-lh-ops-act="save">保存到本机文件</button>',
    "  </div>",
    '  <div class="lh-ops-scroller" data-lh-ops="rd-scroll">',
    '    <table class="lh-ops-table" data-lh-ops="rundown-table">',
    "      <thead><tr>",
    '        <th class="lh-ops-th-time">时间</th><th>环节</th><th>备注</th>',
    '        <th class="lh-ops-th-check">完成</th><th class="lh-ops-th-act">操作</th>',
    "      </tr></thead>",
    '      <tbody data-lh-ops="rundown-body"></tbody>',
    "    </table>",
    "  </div>",
    '  <details class="lh-src-more"><summary>运行读数 · 待提交 / 校验 / 链路</summary>',
    '    <div class="lh-ops-read lh-src-read" data-lh-ops="rundown-read"></div>',
    "  </details>",
    "</section>",
  ].join("\n");
}

/** 读数区（进行中级 / 脏计数 / 回显 rev / 复制次数 / 校验问题 / 链路）——不含输入控件，可随时重写 */
export function renderRundownRead(
  model: RundownModel,
  opts: { nowLabel: string; activeKey: string | null; phase: string; chipMissing?: boolean },
): string {
  const rows = model.rows();
  const saved = model.savedTs();
  const at = rows.findIndex((row) => row.key === opts.activeKey);
  const issues = model.issues();
  const head = issues.slice(0, 3).map((issue) => `第 ${String(issue.row)} 条：${issue.message}`);
  const extra =
    issues.length > head.length ? `；另有 ${String(issues.length - head.length)} 条` : "";
  return readBlock([
    [
      "进行中级",
      at >= 0
        ? `第 ${String(at + 1)} 条（按本机 ${escapeOpsText(opts.nowLabel)} 与时间列比较，未勾选）`
        : "无（未到点或全部完成）",
    ],
    [
      "编辑态",
      `待提交 <b>${String(model.dirtyCount())}</b> 项 · 在盘 rev ${String(model.rev())} · 共 ${String(rows.length)} 条`,
    ],
    [
      "落盘回执",
      saved === null
        ? "本机文件尚未保存过"
        : `保存于 ${escapeOpsText(new Date(saved).toISOString())}`,
    ],
    ["复制次数", `已复制 ${String(model.copyCount())} 次；源 = 在盘那份，逐条深复制后完成态复位`],
    [
      "校验",
      issues.length === 0
        ? "通过（仍以网关判定为准）"
        : `${escapeOpsText(head.join(" / "))}${escapeOpsText(extra)}`,
    ],
    ["链路", escapeOpsText(opts.phase)],
    ...(opts.chipMissing === true
      ? ([["顶栏计数", "顶栏脏计数锚点缺失：编辑态只在本面板外显，顶栏没跟上"]] as (readonly [
          string,
          string,
        ])[])
      : []),
    ...(model.notice() === ""
      ? []
      : ([["状态", escapeOpsText(model.notice())]] as (readonly [string, string])[])),
  ]);
}

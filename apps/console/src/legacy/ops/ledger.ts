/**
 * 弹幕台账（落库归档）：`/api/events`、`/api/events/count`、`/api/sessions` 的消费方。
 *
 * - 纯模型 + markup 字符串：能在 Node 里用假 `get` 断言（`apps/console/test/ops-ledger.test.mjs`）。
 * - 只读：不写库、不删除、不导出；分页走游标（`before` = 上一页最后一条 id），上一页靠本地游标栈。
 * - 失败一律显示原因码（`storage-disabled` / `bad-params` / 连不上），不把空表冒充成「没有数据」。
 */
import { EVENT_TYPES } from "@soforge/live-layout-shared";
import { clockSecondsText, escapeOpsText, opsText } from "./dom.ts";
import type {
  GatewayEventsCount,
  GatewayEventsPage,
  GatewayEventRow,
  GatewaySessionsPage,
  GatewaySessionRow,
} from "../../lib/gateway.ts";

export interface LedgerFilters {
  session: string;
  type: string;
  actor: string;
  since: string;
  until: string;
}

export interface LedgerState {
  readonly filters: LedgerFilters;
  readonly rows: readonly GatewayEventRow[];
  readonly total: number | null;
  readonly nextCursor: string | null;
  readonly stack: readonly string[];
  readonly sessions: readonly GatewaySessionRow[];
  readonly loading: boolean;
  readonly error: string;
  readonly loaded: boolean;
  /** 第几页（从 1 起）与每页条数（固定 50，与 API 默认一致） */
  readonly page: number;
}

export interface LedgerModel {
  state(): LedgerState;
  setFilter(key: keyof LedgerFilters, value: string): void;
  apply(): Promise<void>;
  next(): Promise<void>;
  prev(): Promise<void>;
  reset(): Promise<void>;
  refreshSessions(): Promise<void>;
}

export const LEDGER_PAGE_SIZE = 50;

export const LEDGER_ANCHORS = Object.freeze({
  body: '[data-lh-ops="ledger-body"]',
  total: '[data-lh-ops-value="ledger-total"]',
  note: '[data-lh-ops-value="ledger-note"]',
  pager: '[data-lh-ops="ledger-pager"]',
  field: (key: keyof LedgerFilters) => `[data-lh-ops-ledger="${key}"]`,
});

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "读取失败";
}

function datetimeToMs(value: string): number | null {
  const raw = value.trim();
  if (raw === "") return null;
  const at = new Date(raw).getTime();
  return Number.isFinite(at) ? at : null;
}

function filterQuery(filters: LedgerFilters): string {
  const parts: string[] = [];
  if (filters.session !== "") parts.push(`session=${encodeURIComponent(filters.session)}`);
  if (filters.type !== "") parts.push(`type=${encodeURIComponent(filters.type)}`);
  if (filters.actor.trim() !== "") parts.push(`actor=${encodeURIComponent(filters.actor.trim())}`);
  const since = datetimeToMs(filters.since);
  if (since !== null) parts.push(`since=${String(since)}`);
  const until = datetimeToMs(filters.until);
  if (until !== null) parts.push(`until=${String(until)}`);
  return parts.join("&");
}

function eventsPath(filters: LedgerFilters, before: string | null): string {
  const parts = [`limit=${String(LEDGER_PAGE_SIZE)}`];
  const q = filterQuery(filters);
  if (q !== "") parts.push(q);
  if (before !== null) parts.push(`before=${encodeURIComponent(before)}`);
  return `/api/events?${parts.join("&")}`;
}

function countPath(filters: LedgerFilters): string {
  const q = filterQuery(filters);
  return q === "" ? "/api/events/count" : `/api/events/count?${q}`;
}

const EMPTY_FILTERS: LedgerFilters = Object.freeze({
  session: "",
  type: "",
  actor: "",
  since: "",
  until: "",
});

export function createLedgerModel(get: (path: string) => Promise<unknown>): LedgerModel {
  let state: LedgerState = {
    filters: { ...EMPTY_FILTERS },
    rows: [],
    total: null,
    nextCursor: null,
    stack: [],
    sessions: [],
    loading: false,
    error: "",
    loaded: false,
    page: 1,
  };

  function patch(next: Partial<LedgerState>): void {
    state = { ...state, ...next };
  }

  async function load(
    before: string | null,
    stack: readonly string[],
    page: number,
  ): Promise<void> {
    patch({ loading: true, error: "" });
    try {
      const pageRes = (await get(eventsPath(state.filters, before))) as GatewayEventsPage;
      let total: number | null = state.total;
      if (stack.length === 0 && page === 1) {
        try {
          const countRes = (await get(countPath(state.filters))) as GatewayEventsCount;
          total = typeof countRes.total === "number" ? countRes.total : null;
        } catch {
          total = null;
        }
      }
      patch({
        rows: Array.isArray(pageRes.items) ? pageRes.items : [],
        nextCursor:
          typeof pageRes.nextCursor === "string" && pageRes.nextCursor !== ""
            ? pageRes.nextCursor
            : null,
        stack,
        page,
        total,
        loading: false,
        loaded: true,
      });
    } catch (err) {
      patch({ loading: false, error: errorText(err), loaded: true, rows: [], nextCursor: null });
    }
  }

  async function refreshSessions(): Promise<void> {
    try {
      const res = (await get("/api/sessions?limit=20")) as GatewaySessionsPage;
      patch({ sessions: Array.isArray(res.items) ? res.items : [] });
    } catch {
      // 场次列表读不到不挡住台账主查询：下拉保持「全部场次」
    }
  }

  return {
    state: () => state,
    setFilter(key, value) {
      patch({ filters: { ...state.filters, [key]: value } });
    },
    async apply() {
      patch({ stack: [], nextCursor: null, page: 1, total: null });
      await load(null, [], 1);
    },
    async next() {
      if (state.nextCursor === null) return;
      const stack = [...state.stack, state.nextCursor];
      await load(state.nextCursor, stack, state.page + 1);
    },
    async prev() {
      if (state.stack.length === 0) return;
      // 栈里存的是每一页进入时用的 before 游标：弹掉最后一枚后，新的栈顶就是上一页的游标
      const stack = state.stack.slice(0, -1);
      const cursor = stack.length === 0 ? null : (stack[stack.length - 1] ?? null);
      await load(cursor, stack, Math.max(1, state.page - 1));
    },
    async reset() {
      patch({ filters: { ...EMPTY_FILTERS }, stack: [], nextCursor: null, page: 1, total: null });
      await load(null, [], 1);
    },
    refreshSessions,
  };
}

function optionsHtml(current: string): string {
  const head = `<option value=""${current === "" ? " selected" : ""}>全部类型</option>`;
  return (
    head +
    EVENT_TYPES.map(
      (t) =>
        `<option value="${escapeOpsText(t)}"${current === t ? " selected" : ""}>${escapeOpsText(t)}</option>`,
    ).join("")
  );
}

export function renderLedgerShell(): string {
  return [
    '<section class="lh-ops-ledger" data-lh-ops="ledger">',
    '  <div class="lh-ops-ledger-head">',
    '    <h3 class="lh-ops-sec">落库台账</h3>',
    '    <span class="lh-ops-lbl">共 <b data-lh-ops-value="ledger-total">—</b> 条</span>',
    '    <span class="lh-ops-spacer"></span>',
    '    <span class="lh-ops-lbl" data-lh-ops-value="ledger-note">读 /api/events · 与观众端滚动条无关</span>',
    "  </div>",
    '  <div class="lh-ops-toolbar lh-ops-ledger-filters">',
    '    <label class="lh-ops-lbl">场次<select class="lh-ops-inp lh-ops-inp--select" data-lh-ops-ledger="session"><option value="">全部场次</option></select></label>',
    `    <label class="lh-ops-lbl">类型<select class="lh-ops-inp lh-ops-inp--select" data-lh-ops-ledger="type">${optionsHtml("")}</select></label>`,
    '    <label class="lh-ops-lbl">发送者<input class="lh-ops-inp" data-lh-ops-ledger="actor" placeholder="openId 等值" /></label>',
    '    <label class="lh-ops-lbl">起<input class="lh-ops-inp lh-ops-inp--mono" type="datetime-local" data-lh-ops-ledger="since" /></label>',
    '    <label class="lh-ops-lbl">止<input class="lh-ops-inp lh-ops-inp--mono" type="datetime-local" data-lh-ops-ledger="until" /></label>',
    '    <span class="lh-ops-spacer"></span>',
    '    <button type="button" class="lh-ops-btn" data-lh-ops-act="ledger-apply">查询</button>',
    '    <button type="button" class="lh-ops-btn" data-lh-ops-act="ledger-reset">重置</button>',
    "  </div>",
    '  <div class="lh-ops-scroller lh-ops-ledger-scroll">',
    '    <table class="lh-ops-table lh-ops-ledger-table">',
    "      <thead><tr>",
    "        <th>时刻</th><th>类型</th><th>发送者</th><th>正文</th><th>场次</th><th>序号</th>",
    "      </tr></thead>",
    '      <tbody data-lh-ops="ledger-body"></tbody>',
    "    </table>",
    "  </div>",
    '  <div class="lh-ops-ledger-pager" data-lh-ops="ledger-pager"></div>',
    "</section>",
  ].join("\n");
}

function rowHtml(row: GatewayEventRow): string {
  const who = row.actor?.nickname ?? row.actor?.openId ?? "";
  const whoSub = row.actor?.openId && row.actor.nickname ? row.actor.openId : "";
  return (
    "<tr>" +
    `<td class="lh-ops-mono">${escapeOpsText(clockSecondsText(row.ts))}</td>` +
    `<td><span class="lh-ops-tag">${escapeOpsText(row.type)}</span></td>` +
    `<td><div class="lh-ops-td-2l"><span>${opsText(who)}</span>${whoSub === "" ? "" : `<em>${escapeOpsText(whoSub)}</em>`}</div></td>` +
    `<td class="lh-ops-td-txt" title="${escapeOpsText(row.text ?? "")}">${opsText(row.text ?? "")}</td>` +
    `<td class="lh-ops-mono">${escapeOpsText(row.sessionId.slice(0, 12))}${row.sessionId.length > 12 ? "…" : ""}</td>` +
    `<td class="lh-ops-mono">${String(row.id)}</td>` +
    "</tr>"
  );
}

export function renderLedgerRows(state: LedgerState): string {
  if (state.loading) {
    return '<tr><td colspan="6" class="lh-ops-ledger-empty">正在读取台账…</td></tr>';
  }
  if (state.error !== "") {
    return `<tr><td colspan="6" class="lh-ops-ledger-empty lh-ops-ledger-empty--bad">读取失败：${escapeOpsText(state.error)}</td></tr>`;
  }
  if (state.rows.length === 0) {
    return state.loaded
      ? '<tr><td colspan="6" class="lh-ops-ledger-empty">当前条件下没有落库事件（落库未开启时台账为空，请到「数据落库」确认）</td></tr>'
      : '<tr><td colspan="6" class="lh-ops-ledger-empty">尚未查询</td></tr>';
  }
  return state.rows.map(rowHtml).join("");
}

export function renderLedgerPager(state: LedgerState): string {
  const canPrev = state.stack.length > 0 && !state.loading;
  const canNext = state.nextCursor !== null && !state.loading;
  return (
    '<span class="lh-ops-lbl">第 <b>' +
    String(state.page) +
    "</b> 页</span>" +
    '<span class="lh-ops-spacer"></span>' +
    `<button type="button" class="lh-ops-btn lh-ops-btn--sm" data-lh-ops-act="ledger-prev"${canPrev ? "" : " disabled"}>‹ 上一页</button>` +
    `<button type="button" class="lh-ops-btn lh-ops-btn--sm" data-lh-ops-act="ledger-next"${canNext ? "" : " disabled"}>下一页 ›</button>`
  );
}

export function renderLedgerTotal(state: LedgerState): string {
  if (state.total === null) return "—";
  return String(state.total);
}

export function renderLedgerSessions(
  sessions: readonly GatewaySessionRow[],
  current: string,
): string {
  const head = `<option value=""${current === "" ? " selected" : ""}>全部场次</option>`;
  return (
    head +
    sessions
      .map((s) => {
        const label = `${s.id.slice(0, 8)}… · ${clockSecondsText(s.startedAt)} · ${s.source}`;
        return `<option value="${escapeOpsText(s.id)}"${current === s.id ? " selected" : ""}>${escapeOpsText(label)}</option>`;
      })
      .join("")
  );
}

export function renderLedgerNote(state: LedgerState): string {
  if (state.error !== "") return "读取失败";
  if (state.loading) return "读取中…";
  return `读 /api/events · 每页 ${String(LEDGER_PAGE_SIZE)} 条 · 游标分页`;
}

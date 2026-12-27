/**
 * 弹幕台账模型（ops/ledger.ts）：游标分页 / 筛选编码 / 失败回执 / 空态与错误态渲染。
 * 用假 `get` 驱动，不碰真网络。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LEDGER_ANCHORS,
  createLedgerModel,
  renderLedgerNote,
  renderLedgerPager,
  renderLedgerRows,
  renderLedgerSessions,
  renderLedgerShell,
  renderLedgerTotal,
} from "../src/legacy/ops/ledger.ts";

const row = (id, extra = {}) => ({
  id,
  sessionId: "9f3c1a7e04b6",
  seq: id,
  ts: 1766700000000 + id * 1000,
  receivedAt: 1766700000000 + id * 1000 + 400,
  type: "chat.raw",
  actor: { openId: "open-1", nickname: "夜航西飞" },
  text: "一条弹幕",
  ...extra,
});

function fakeApi() {
  const calls = [];
  const pages = new Map();
  const get = async (path) => {
    calls.push(path);
    if (path.startsWith("/api/events/count")) {
      return { ok: true, total: 12486, byType: { "chat.raw": 12486 } };
    }
    if (path.startsWith("/api/sessions")) {
      return {
        ok: true,
        items: [{ id: "9f3c1a7e04b6", startedAt: 1766700000000, endedAt: null, source: "open" }],
      };
    }
    const key = path.includes("before=") ? path.slice(path.indexOf("before=")) : "first";
    const page = pages.get(key) ?? { ok: true, items: [], nextCursor: null };
    return page;
  };
  return { calls, pages, get };
}

test("台账：首查同时读事件与总数，分页走 before 游标，上一页靠本地游标栈", async () => {
  const api = fakeApi();
  api.pages.set("first", { ok: true, items: [row(3117), row(3116)], nextCursor: "3116" });
  api.pages.set("before=3116", { ok: true, items: [row(3115)], nextCursor: null });
  const model = createLedgerModel(api.get);

  await model.apply();
  let st = model.state();
  assert.equal(st.page, 1);
  assert.equal(st.total, 12486);
  assert.equal(st.rows.length, 2);
  assert.equal(st.nextCursor, "3116");
  assert.equal(st.error, "");
  assert.ok(api.calls[0].startsWith("/api/events?limit=50"));
  assert.ok(api.calls[1].startsWith("/api/events/count"));

  await model.next();
  st = model.state();
  assert.equal(st.page, 2);
  assert.equal(st.rows.length, 1);
  assert.equal(st.nextCursor, null);
  assert.ok(api.calls.some((c) => c.includes("before=3116")));

  // 尾页没有 nextCursor：再调 next() 不发请求
  const before = api.calls.length;
  await model.next();
  assert.equal(api.calls.length, before, "尾页 next() 不应再请求");

  await model.prev();
  st = model.state();
  assert.equal(st.page, 1);
  assert.equal(st.stack.length, 0);
  const lastEvents = [...api.calls].reverse().find((c) => c.startsWith("/api/events?"));
  assert.equal(lastEvents, "/api/events?limit=50", "回到第一页应重查无游标的首屏");
});

test("台账：筛选条件同时进入事件与计数请求（session / type / actor / since / until）", async () => {
  const api = fakeApi();
  const model = createLedgerModel(api.get);
  model.setFilter("session", "9f3c1a7e04b6");
  model.setFilter("type", "chat.raw");
  model.setFilter("actor", "open-1");
  model.setFilter("since", "2026-12-25T21:00");
  model.setFilter("until", "2026-12-25T22:00");
  await model.apply();
  const eventsCall = api.calls.find((c) => c.startsWith("/api/events?"));
  const countCall = api.calls.find((c) => c.startsWith("/api/events/count?"));
  assert.ok(eventsCall && countCall, "缺事件或计数请求");
  for (const call of [eventsCall, countCall]) {
    assert.ok(call.includes("session=9f3c1a7e04b6"));
    assert.ok(call.includes("type=chat.raw"));
    assert.ok(call.includes("actor=open-1"));
    assert.match(call, /since=\d+/);
    assert.match(call, /until=\d+/);
  }
  await model.reset();
  const lastEvents = [...api.calls].reverse().find((c) => c.startsWith("/api/events?"));
  assert.equal(lastEvents, "/api/events?limit=50", "重置后筛选应清空");
});

test("台账：接口失败落到 error，不把空表冒充成「没有数据」", async () => {
  const model = createLedgerModel(async (path) => {
    if (path.startsWith("/api/events/count")) return { ok: true, total: 0 };
    throw new Error("storage-disabled：数据落库未开启");
  });
  await model.apply();
  const st = model.state();
  assert.equal(st.error, "storage-disabled：数据落库未开启");
  assert.equal(st.rows.length, 0);
  const html = renderLedgerRows(st);
  assert.match(html, /读取失败：storage-disabled/);
  assert.equal(renderLedgerNote(st), "读取失败");
});

test("台账渲染：壳带锚点、行带转义、空态/加载态/翻页器禁用态正确", () => {
  const shell = renderLedgerShell();
  for (const sel of [
    LEDGER_ANCHORS.body,
    LEDGER_ANCHORS.total,
    LEDGER_ANCHORS.pager,
    '[data-lh-ops-ledger="session"]',
    '[data-lh-ops-ledger="type"]',
    '[data-lh-ops-ledger="actor"]',
    '[data-lh-ops-act="ledger-apply"]',
    '[data-lh-ops-act="ledger-reset"]',
  ]) {
    assert.ok(shell.includes(sel.slice(1, -1)), `壳里缺锚点 ${sel}`);
  }
  const base = {
    filters: { session: "", type: "", actor: "", since: "", until: "" },
    rows: [],
    total: 3,
    nextCursor: null,
    stack: [],
    sessions: [],
    loading: false,
    error: "",
    loaded: true,
    page: 1,
  };
  assert.match(renderLedgerRows(base), /没有落库事件/);
  assert.match(renderLedgerRows({ ...base, loading: true }), /正在读取台账/);
  const rowsHtml = renderLedgerRows({
    ...base,
    rows: [row(7, { text: "<script>alert(1)</script>", actor: { openId: "o", nickname: "甲" } })],
  });
  assert.ok(rowsHtml.includes("&lt;script&gt;"), "正文未转义");
  assert.ok(rowsHtml.includes("甲"));
  assert.equal(renderLedgerTotal(base), "3");
  assert.equal(renderLedgerTotal({ ...base, total: null }), "—");
  assert.match(renderLedgerPager(base), /data-lh-ops-act="ledger-next" disabled/);
  assert.match(
    renderLedgerPager({ ...base, nextCursor: "10", stack: ["20"], page: 2 }),
    /ledger-prev"[^>]*>‹ 上一页/,
  );
  const sessions = renderLedgerSessions(
    [{ id: "9f3c1a7e04b6", startedAt: 1766700000000, endedAt: null, source: "open" }],
    "9f3c1a7e04b6",
  );
  assert.match(sessions, /9f3c1a7e…/);
  assert.match(sessions, /selected/);
});

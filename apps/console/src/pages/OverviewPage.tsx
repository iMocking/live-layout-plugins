/**
 * OverviewPage：v2 工作台首页（`#/overview`）。
 *
 * 汇总与指路：进入时读一次 `/status` 与 `/api/events*` 只读端点（不建第二条 WS、无常驻定时器），
 * 显示上屏链路 / 今日流程 / 落库与最近弹幕；读数读不到时如实显示原因，不伪造数字。
 */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import {
  fetchStatus,
  gatewayJson,
  type GatewayEventsCount,
  type GatewayEventsPage,
  type GatewayStatus,
} from "../lib/gateway.ts";

interface Entry {
  readonly to: string;
  readonly title: string;
  readonly desc: string;
  readonly meta: string;
  readonly primary?: boolean;
}

const ENTRIES: readonly Entry[] = Object.freeze([
  {
    to: "/editor",
    title: "主题编辑器",
    desc: "版式模板、风格预设、色彩、圆角线宽、透明度、字体、背景立绘、文案与分区显示。",
    meta: "9 个分区 · 实时预览",
    primary: true,
  },
  {
    to: "/ops/rundown",
    title: "今日流程",
    desc: "本场的时间线清单，只保存在本机文件，不会进入直播画面。",
    meta: "直播中控",
  },
  {
    to: "/ops/feed",
    title: "弹幕台账",
    desc: "已落库弹幕的归档查询，以及本机实时滚动缓冲；暂停、筛选与复制都在这一页。",
    meta: "直播中控",
  },
  {
    to: "/ops/source",
    title: "直播数据源",
    desc: "选择弹幕来源通道、维护本机凭据，并查看连接自检的五道条件。",
    meta: "直播中控",
  },
  {
    to: "/ops/storage",
    title: "数据落库",
    desc: "把弹幕与事件写进本机数据库，供台账与复盘查询；修改后需重启网关。",
    meta: "直播中控",
  },
  {
    to: "/ops/diag",
    title: "链路与诊断",
    desc: "链路相位、收帧计数、事件窗口与最近一次链路状态。",
    meta: "互动与系统",
  },
]);

const SYSTEM_LINKS: readonly { to: string; label: string }[] = Object.freeze([
  { to: "/ops/pin", label: "翻牌与上屏" },
  { to: "/ops/audio", label: "提示音与阈值" },
  { to: "/ops/filterlist", label: "不上屏名单" },
  { to: "/ops/control", label: "链路控制" },
  { to: "/ops/recovery", label: "持久化与恢复" },
  { to: "/ops/log", label: "操作与状态日志" },
]);

interface LiveData {
  status: GatewayStatus | null;
  total: number | null;
  recent: GatewayEventsPage["items"];
  /** /status 读取失败（整页读数不可用） */
  error: string;
  /** /api/events* 读取失败（只影响落库卡片与最近事件） */
  eventError: string;
  loaded: boolean;
}

function clock(ts: number): string {
  const at = new Date(ts);
  if (Number.isNaN(at.getTime())) return "—";
  const pad = (n: number) => (n < 10 ? `0${String(n)}` : String(n));
  return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

export function Component() {
  const [live, setLive] = useState<LiveData>({
    status: null,
    total: null,
    recent: [],
    error: "",
    eventError: "",
    loaded: false,
  });

  const load = useCallback(() => {
    let cancelled = false;
    const run = async (): Promise<void> => {
      try {
        const status = await fetchStatus();
        let total: number | null = null;
        let recent: GatewayEventsPage["items"] = [];
        let eventError = "";
        try {
          const count = await gatewayJson<GatewayEventsCount>("/api/events/count");
          total = typeof count.total === "number" ? count.total : null;
          const page = await gatewayJson<GatewayEventsPage>("/api/events?limit=6");
          recent = Array.isArray(page.items) ? page.items : [];
        } catch (err) {
          eventError = err instanceof Error ? err.message : "事件读取失败";
        }
        if (cancelled) return;
        setLive({ status, total, recent, error: "", eventError, loaded: true });
      } catch (err) {
        if (cancelled) return;
        setLive({
          status: null,
          total: null,
          recent: [],
          error: err instanceof Error ? err.message : "读取失败",
          eventError: "",
          loaded: true,
        });
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => load(), [load]);

  const st = live.status;
  const linkState = st?.source?.link?.state ?? (st === null ? "—" : "unknown");
  const kind = st?.source?.kind ?? "—";
  const storageState = st?.storage?.state ?? "—";
  const rundown = st?.rundown ?? null;
  const rules = st?.filter?.rules;

  return (
    <section className="lh-overview">
      <header className="lh-ov-head">
        <div>
          <h1>总览</h1>
          <p>
            从画面设计到直播中控，所有入口按任务分组。读数来自网关只读端点，进入本页时读取一次。
          </p>
        </div>
        <div className="lh-ov-actions">
          <button className="lh-btn" type="button" onClick={() => load()}>
            刷新读数
          </button>
          <a className="lh-btn" href="#/preview" target="_blank" rel="noopener noreferrer">
            打开实时预览
          </a>
          <Link className="lh-btn lh-btn--primary" to="/editor">
            打开主题编辑器
          </Link>
        </div>
      </header>

      {live.error !== "" ? (
        <p className="lh-ov-error" role="status">
          读数不可用：{live.error}
        </p>
      ) : null}

      <div className="lh-ov-live">
        <div className="lh-ov-live-card">
          <span className="lh-ov-live-k">上屏链路</span>
          <b className="lh-ov-live-v">{live.loaded ? linkState : "…"}</b>
          <span className="lh-ov-live-m">通道 {kind}</span>
        </div>
        <div className="lh-ov-live-card">
          <span className="lh-ov-live-k">今日流程</span>
          <b className="lh-ov-live-v">
            {live.loaded && rundown !== null ? `${String(rundown.items ?? 0)} 条` : "—"}
          </b>
          <span className="lh-ov-live-m">
            {rundown !== null ? `在盘 rev ${String(rundown.rev ?? 0)}` : "尚无在盘基线"}
          </span>
        </div>
        <div className="lh-ov-live-card">
          <span className="lh-ov-live-k">数据落库</span>
          <b className="lh-ov-live-v">{live.loaded ? storageState : "…"}</b>
          <span className="lh-ov-live-m">
            {live.total !== null
              ? `已落库 ${live.total.toLocaleString()} 条`
              : live.eventError !== ""
                ? live.eventError
                : "台账总数不可用"}
          </span>
        </div>
        <div className="lh-ov-live-card">
          <span className="lh-ov-live-k">不上屏名单</span>
          <b className="lh-ov-live-v">{rules === undefined ? "—" : `${String(rules)} 条`}</b>
          <span className="lh-ov-live-m">
            {st?.filter?.exists === true ? "已加载名单文件" : "未配置名单文件"}
          </span>
        </div>
      </div>

      {live.recent !== undefined && live.recent.length > 0 ? (
        <section className="lh-ov-recent">
          <h2>最近落库事件</h2>
          <ul>
            {live.recent.map((ev) => (
              <li key={ev.id}>
                <span className="lh-ov-recent-t">{clock(ev.ts)}</span>
                <span className="lh-ov-recent-type">{ev.type}</span>
                <span className="lh-ov-recent-who">
                  {ev.actor?.nickname ?? ev.actor?.openId ?? "—"}
                </span>
                <span className="lh-ov-recent-txt">{ev.text ?? ""}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="lh-ov-grid">
        {ENTRIES.map((e) => (
          <Link
            key={e.to}
            to={e.to}
            className={e.primary ? "lh-ov-card lh-ov-card--primary" : "lh-ov-card"}
          >
            <span className="lh-ov-card-top">
              <b>{e.title}</b>
              <i aria-hidden="true">→</i>
            </span>
            <span className="lh-ov-card-desc">{e.desc}</span>
            <span className="lh-ov-card-meta">{e.meta}</span>
          </Link>
        ))}
      </div>

      <section className="lh-ov-system">
        <h2>互动与系统</h2>
        <div className="lh-ov-links">
          {SYSTEM_LINKS.map((l) => (
            <Link key={l.to} to={l.to} className="lh-ov-link">
              {l.label}
              <span aria-hidden="true">→</span>
            </Link>
          ))}
        </div>
      </section>
    </section>
  );
}

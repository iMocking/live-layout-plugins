/**
 * console 布局壳（v2「直播工作台」）：品牌块 + 分组左栏 + 顶栏 + Outlet。
 *
 * - 左栏三组（直播中控 / 画面设计 / 互动与系统）派生自 routes.tsx 的 CONSOLE_GROUPS；
 *   在编辑器视图下，「画面设计」组下展开九枚分区条目（EDITOR_SECTIONS），分区仍是 URL 权威。
 * - 顶栏只有面包屑与全局入口（实时预览 / 快捷键），不放业务状态——链路与落库读数归各页。
 * - 徽标由编辑器孤岛经 rail.ts 单向广播过来（脏项数 / 错误数）。
 */
import { useEffect, useSyncExternalStore } from "react";
import {
  NavLink,
  Outlet,
  isRouteErrorResponse,
  useLocation,
  useMatches,
  useRouteError,
} from "react-router";
import { CONSOLE_GROUPS, EDITOR_SECTIONS } from "../routes.tsx";
import type { SectionId } from "../legacy/editor/sections.ts";
import { getRailBadges, subscribeRailBadges } from "../rail.ts";
import "./console.css";

interface ConsoleHandle {
  readonly title?: string;
  readonly nav?: string;
  readonly bare?: boolean;
}

function currentTitle(matches: ReturnType<typeof useMatches>): string {
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const handle = matches[i]?.handle as ConsoleHandle | undefined;
    if (typeof handle?.title === "string" && handle.title.length > 0) return handle.title;
  }
  return "控制台";
}

export function ConsoleLayout() {
  const matches = useMatches();
  const location = useLocation();
  const title = currentTitle(matches);
  const badges = useSyncExternalStore(subscribeRailBadges, getRailBadges, getRailBadges);
  useEffect(() => {
    document.title = title;
  }, [title]);
  const onEditor = location.pathname.startsWith("/editor");
  const crumb = (() => {
    if (onEditor) return "画面设计 / 主题编辑器";
    if (location.pathname.startsWith("/ops")) return "直播中控 / 运营台";
    if (location.pathname.startsWith("/overview")) return "总览";
    return title;
  })();
  return (
    <div className="lh-console">
      <aside className="lh-rail" aria-label="控制台导航">
        <div className="lh-rail-brand">
          <span className="lh-rail-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
              <path d="M8 12h8M12 8v8" strokeLinecap="round" />
            </svg>
          </span>
          <span className="lh-rail-brand-txt">
            <b>直播工作台</b>
            <em>本机控制台</em>
          </span>
        </div>
        {CONSOLE_GROUPS.map((group) => (
          <div className="lh-rail-group" key={group.id}>
            <div className="lh-rail-caption">{group.label}</div>
            {group.items.map((item) =>
              item.external ? (
                <a
                  key={item.to}
                  className="lh-rail-item"
                  href={`#${item.to}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="rail-label">{item.label}</span>
                  <span className="rail-tag">新窗口</span>
                </a>
              ) : (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  className={({ isActive }) => (isActive ? "lh-rail-item is-on" : "lh-rail-item")}
                >
                  <span className="rail-label">{item.label}</span>
                </NavLink>
              ),
            )}
            {onEditor && group.id === "design" ? (
              <div className="lh-rail-sub" aria-label="编辑器分区">
                {EDITOR_SECTIONS.map((s) => {
                  const badge = badges[s.id as SectionId];
                  const errors = badge?.errors ?? 0;
                  const dirty = badge?.dirty ?? 0;
                  const count = errors > 0 ? errors : dirty;
                  return (
                    <NavLink
                      key={s.id}
                      to={`/editor/${s.id}`}
                      className={({ isActive }) =>
                        isActive ? "lh-rail-subitem is-on" : "lh-rail-subitem"
                      }
                    >
                      <span className="rail-label">{s.label}</span>
                      {s.templateOnly ? <span className="rail-tag">经典</span> : null}
                      <span
                        className={errors > 0 ? "rail-badge rail-badge--err" : "rail-badge"}
                        hidden={count === 0}
                      >
                        {count > 0 ? String(count) : ""}
                      </span>
                    </NavLink>
                  );
                })}
              </div>
            ) : null}
          </div>
        ))}
        <div className="lh-rail-foot">
          <span>
            <kbd>Ctrl+S</kbd> 保存并广播
          </span>
          <span>
            <kbd>Ctrl+Z</kbd> 撤销
          </span>
        </div>
      </aside>
      <div className="lh-console-main">
        <header className="lh-topbar">
          <div className="lh-crumb">
            <span>本机工作台</span>
            <i aria-hidden="true">/</i>
            <b>{crumb}</b>
          </div>
          <div className="lh-topbar-right">
            <span className="lh-topbar-note">本机层 · 不进入推流画面</span>
          </div>
        </header>
        <div className="lh-console-outlet">
          <Outlet />
        </div>
      </div>
    </div>
  );
}

export function ConsoleError() {
  const error = useRouteError();
  const detail = isRouteErrorResponse(error)
    ? `${String(error.status)} ${error.statusText}`
    : error instanceof Error
      ? error.message
      : "路由加载失败";
  return (
    <div className="lh-console lh-console-error" role="alert">
      <h1 className="lh-console-title">控制台页面出错了</h1>
      <p className="lh-console-error-detail">{detail}</p>
      {/* 这条 href="#/editor" 是 onair-purity 在 dist/console 里唯一枚 #/editor 字面的出处，删它即红 */}
      <a className="lh-console-link" href="#/editor">
        返回主题编辑器
      </a>
    </div>
  );
}

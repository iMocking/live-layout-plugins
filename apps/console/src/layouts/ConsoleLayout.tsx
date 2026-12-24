/**
 * console 布局壳（DEC-91）：统一分组左栏 + Outlet，**无顶栏**。
 *
 * 退役的顶栏原本是「三枚 NavLink + 当前页 h1」，其中 h1 才是那行看起来重复的粗体「主题编辑器」；
 * 删整行等于删掉唯一的跨页导航，所以导航整体搬进左栏，标题只用于 document.title（页头归各页自己）。
 * 左栏条目派生自 routes.tsx 的 CONSOLE_GROUPS，徽标由编辑器孤岛经 rail.ts 单向广播过来。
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
import { CONSOLE_GROUPS } from "../routes.tsx";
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
  return (
    <div className="lh-console">
      <nav className="lh-rail" aria-label="控制台导航">
        {CONSOLE_GROUPS.map((group) => (
          <div className="lh-rail-group" key={group.id}>
            <div className="lh-rail-caption">{group.label}</div>
            {group.items.map((item) => {
              const badge = item.section ? badges[item.section as SectionId] : undefined;
              const errors = badge?.errors ?? 0;
              const dirty = badge?.dirty ?? 0;
              const count = errors > 0 ? errors : dirty;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  className={({ isActive }) => (isActive ? "lh-rail-item is-on" : "lh-rail-item")}
                >
                  {item.num ? <span className="rail-num">{item.num}</span> : null}
                  <span className="rail-label">{item.label}</span>
                  {item.tag ? (
                    <span className="rail-tag" title={item.tagTitle}>
                      {item.tag}
                    </span>
                  ) : null}
                  <span
                    className={
                      count > 0 && errors > 0 ? "rail-badge rail-badge--err" : "rail-badge"
                    }
                    hidden={count === 0}
                  >
                    {count > 0 ? String(count) : ""}
                  </span>
                </NavLink>
              );
            })}
          </div>
        ))}
        {onEditor ? (
          <div className="lh-rail-foot">
            <b>快捷键</b>
            <span>
              <kbd>Ctrl+S</kbd> 保存并广播
            </span>
            <span>
              <kbd>Ctrl+Z</kbd> 撤销
            </span>
            <span>
              <kbd>Ctrl+Shift+Z</kbd> 重做
            </span>
            <span className="lh-rail-note">
              <span className="lh-rail-dot" aria-hidden="true" />{" "}
              条目角标＝该组偏离预设的项数（红＝字段级错误数）
            </span>
          </div>
        ) : null}
      </nav>
      <div className="lh-console-outlet">
        <Outlet />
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

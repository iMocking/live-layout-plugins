/**
 * console 布局壳：顶栏三枚 NavLink + Outlet，当前页标题从路由表 handle 经 useMatches() 取。
 * ConsoleError 挂在根路由（errorElement），用 useRouteError() / isRouteErrorResponse() 呈现。
 */
import { useEffect } from "react";
import { NavLink, Outlet, isRouteErrorResponse, useMatches, useRouteError } from "react-router";
import { CONSOLE_NAV } from "../routes.tsx";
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
  const title = currentTitle(matches);
  useEffect(() => {
    document.title = title;
  }, [title]);
  return (
    <div className="lh-console">
      <header className="lh-console-top">
        <nav className="lh-console-nav" aria-label="控制台导航">
          {CONSOLE_NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                isActive ? "lh-console-link lh-console-link--active" : "lh-console-link"
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <h1 className="lh-console-title">{title}</h1>
      </header>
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
      <a className="lh-console-link" href="#/editor">
        返回主题编辑器
      </a>
    </div>
  );
}

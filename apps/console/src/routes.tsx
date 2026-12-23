/**
 * console 路由表（§2.3，react-router v8 数据路由 + Hash）
 *
 * 集中声明全部页面路径与 handle：
 *  - `/preview` 在布局外（bare 整屏舞台，原 preview.html 语义），被 editor 的 iframe 以 `#/preview` 内嵌；
 *  - `/` 挂 ConsoleLayout + ConsoleError，子路由 index 经 loader 重定向到 `/editor`；
 *  - `editor` / `ops` 两页按路由 lazy 拆 chunk，lazy 模块导出 `Component`；
 *  - `*` 404 落在布局内，保留顶栏；
 *  - 顶栏标签与当前页标题都从本表的 handle 取（ConsoleLayout 经 useMatches() 读），不在布局里另写一份。
 */
import { createHashRouter, redirect } from "react-router";
import { ConsoleError, ConsoleLayout } from "./layouts/ConsoleLayout.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";

const ROOT_HANDLE = { title: "控制台" } as const;
const PREVIEW_HANDLE = { title: "主题预览", bare: true } as const;
const EDITOR_HANDLE = { title: "主题编辑器", nav: "editor" } as const;
const OPS_HANDLE = { title: "运营台", nav: "ops" } as const;

export interface ConsoleNavItem {
  readonly to: string;
  readonly label: string;
  readonly nav?: "editor" | "ops";
  readonly end?: boolean;
}

/** 顶栏三枚 NavLink：控制台（根）/ 主题编辑器 / 运营台；标签取自各路由 handle 的 title */
export const CONSOLE_NAV: readonly ConsoleNavItem[] = Object.freeze([
  { to: "/", label: ROOT_HANDLE.title, end: true },
  { to: "/editor", label: EDITOR_HANDLE.title, nav: EDITOR_HANDLE.nav },
  { to: "/ops", label: OPS_HANDLE.title, nav: OPS_HANDLE.nav },
]);

export const router = createHashRouter([
  { path: "/preview", lazy: () => import("./pages/PreviewPage.tsx"), handle: PREVIEW_HANDLE },
  {
    path: "/",
    element: <ConsoleLayout />,
    errorElement: <ConsoleError />,
    handle: ROOT_HANDLE,
    children: [
      { index: true, loader: () => redirect("/editor") },
      {
        path: "editor",
        lazy: () => import("./pages/EditorPage.tsx"),
        handle: EDITOR_HANDLE,
      },
      {
        path: "ops",
        lazy: () => import("./pages/OpsPage.tsx"),
        handle: OPS_HANDLE,
      },
      { path: "*", Component: NotFoundPage },
    ],
  },
]);

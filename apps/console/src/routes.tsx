/**
 * console 路由表（§2.3，react-router v8 数据路由 + Hash；DEC-91 起左栏条目也派生自本表）
 *
 * 集中声明全部页面路径与 handle：
 *  - `/preview` 在布局外（bare 整屏舞台，原 preview.html 语义），被 editor 的 iframe 以 `#/preview` 内嵌；
 *  - `/` 挂 ConsoleLayout + ConsoleError，子路由 index 经 loader 重定向到 `/overview`（工作台首页）；
 *  - `/overview` 是 v2 新增的总览页：按主播任务汇总入口，不接数据、不提供修改动作；
 *  - `/editor` 再重定向到 `/editor/<默认分区>`：分区进 URL 才能让编辑器分区可收藏、后退键可用；
 *  - `editor/:section` / `ops/:page` 两族按路由 lazy 拆 chunk，lazy 模块导出 `Component`；
 *  - `*` 404 落在布局内；
 *  - 标题从各路由 handle 经 useMatches() 取，左栏条目从 CONSOLE_GROUPS 取，布局里不另写一份。
 */
import { createHashRouter, redirect } from "react-router";
import { ConsoleError, ConsoleLayout } from "./layouts/ConsoleLayout.tsx";
import { DEFAULT_SECTION, SECTIONS } from "./legacy/editor/sections.ts";
import { DEFAULT_OPS_PAGE, OPS_PAGES } from "./legacy/ops/pages.ts";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";

const ROOT_HANDLE = { title: "控制台" } as const;
const PREVIEW_HANDLE = { title: "主题预览", bare: true } as const;
const OVERVIEW_HANDLE = { title: "总览", nav: "overview" } as const;
const EDITOR_HANDLE = { title: "主题编辑器", nav: "editor" } as const;
const OPS_HANDLE = { title: "运营台", nav: "ops" } as const;

/** 左栏的一枚条目；`section` 有值表示它吃编辑器孤岛回传的徽标（脏项数 / 错误数） */
export interface RailItem {
  readonly to: string;
  readonly label: string;
  readonly end?: boolean;
  readonly section?: string;
  /** 新窗口打开的整屏入口（实时预览） */
  readonly external?: boolean;
}

/** 左栏的一组：`label` 画成分组小字（直播中控 / 画面设计 / 互动与系统） */
export interface RailGroup {
  readonly id: string;
  readonly label: string;
  readonly items: readonly RailItem[];
}

/** 直播中控组的四枚运营页（按任务顺序；其余运营页归「互动与系统」） */
const LIVE_OPS_IDS: readonly string[] = Object.freeze(["rundown", "feed", "source", "storage"]);

/**
 * 统一分组左栏的数据源（v2 信息架构）：按主播任务分三组，不再把 20 个页面平铺成 01–20。
 * 三组条目全部派生自两张单源清单（sections.ts / pages.ts），布局与本表里都不另写名字。
 */
export const CONSOLE_GROUPS: readonly RailGroup[] = Object.freeze([
  Object.freeze({
    id: "live",
    label: "直播中控",
    items: Object.freeze([
      Object.freeze({ to: "/overview", label: "总览", end: true }),
      ...OPS_PAGES.filter((p) => LIVE_OPS_IDS.includes(p.id)).map((p) =>
        Object.freeze({ to: `/ops/${p.id}`, label: p.label }),
      ),
    ]),
  }),
  Object.freeze({
    id: "design",
    label: "画面设计",
    items: Object.freeze([
      Object.freeze({ to: "/editor", label: "主题编辑器" }),
      Object.freeze({ to: "/preview", label: "实时预览", external: true }),
    ]),
  }),
  Object.freeze({
    id: "system",
    label: "互动与系统",
    items: Object.freeze(
      OPS_PAGES.filter((p) => !LIVE_OPS_IDS.includes(p.id)).map((p) =>
        Object.freeze({
          to: `/ops/${p.id}`,
          label: p.label,
          section: undefined,
        }),
      ),
    ),
  }),
]);

/** 编辑器分区清单（布局在「画面设计」组下展开它，避免把九枚分区塞进主导航平铺） */
export const EDITOR_SECTIONS = SECTIONS;

export const router = createHashRouter([
  { path: "/preview", lazy: () => import("./pages/PreviewPage.tsx"), handle: PREVIEW_HANDLE },
  {
    path: "/",
    element: <ConsoleLayout />,
    errorElement: <ConsoleError />,
    handle: ROOT_HANDLE,
    children: [
      { index: true, loader: () => redirect("/overview") },
      {
        path: "overview",
        lazy: () => import("./pages/OverviewPage.tsx"),
        handle: OVERVIEW_HANDLE,
      },
      { path: "editor", loader: () => redirect(`/editor/${DEFAULT_SECTION}`) },
      {
        path: "editor/:section",
        lazy: () => import("./pages/EditorPage.tsx"),
        handle: EDITOR_HANDLE,
      },
      {
        path: "ops",
        loader: () => redirect(`/ops/${DEFAULT_OPS_PAGE}`),
      },
      {
        path: "ops/:page",
        lazy: () => import("./pages/OpsPage.tsx"),
        handle: OPS_HANDLE,
      },
      { path: "*", Component: NotFoundPage },
    ],
  },
]);

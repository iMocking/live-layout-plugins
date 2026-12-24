/**
 * console 路由表（§2.3，react-router v8 数据路由 + Hash；DEC-91 起左栏条目也派生自本表）
 *
 * 集中声明全部页面路径与 handle：
 *  - `/preview` 在布局外（bare 整屏舞台，原 preview.html 语义），被 editor 的 iframe 以 `#/preview` 内嵌；
 *  - `/` 挂 ConsoleLayout + ConsoleError，子路由 index 经 loader 重定向到 `/editor`；
 *  - `/editor` 再重定向到 `/editor/<默认分区>`：分区进 URL 才能让统一左栏的九枚主题条目
 *    与页面一一对应（可收藏、后退键可用），而不是只活在孤岛闭包里；
 *  - `editor/:section` / `ops/:page` 两族按路由 lazy 拆 chunk，lazy 模块导出 `Component`；
 *    运营组的十页共用 `ops/:page` 一条路由（DEC-93）——写十条会让 `lh-dev` 横幅多出十枚可抄地址，
 *    而带 `:` 的段被两端的提取器一起丢掉了（scripts/lib/dev.mjs 与 internal/launch/launch.go）；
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
const EDITOR_HANDLE = { title: "主题编辑器", nav: "editor" } as const;
const OPS_HANDLE = { title: "运营台", nav: "ops" } as const;

/** 左栏的一枚条目；`section` 有值表示它吃编辑器孤岛回传的徽标（脏项数 / 错误数） */
export interface RailItem {
  readonly to: string;
  readonly label: string;
  readonly num?: string;
  readonly tag?: string;
  readonly end?: boolean;
  readonly section?: string;
  /** `tag` 的悬停说明：两组的小标含义不同，不在布局里写死 */
  readonly tagTitle?: string;
}

/** 左栏的一组：`label` 画成分组小字（参考件里的「概览 / 运营」） */
export interface RailGroup {
  readonly id: string;
  readonly label: string;
  readonly items: readonly RailItem[];
}

/**
 * 统一分组左栏的数据源（替代退役的顶栏导航元数据）。
 * 主题组的九枚是**同一路由族下的分区切换**，运营组的十枚同理是 `ops/:page` 下的换页——
 * 两组条目都来自各自的单源清单（sections.ts / pages.ts），布局与本表里都不另写名字。
 */
export const CONSOLE_GROUPS: readonly RailGroup[] = Object.freeze([
  Object.freeze({
    id: "theme",
    label: "主题",
    items: Object.freeze(
      SECTIONS.map((s) =>
        Object.freeze({
          to: `/editor/${s.id}`,
          label: s.label,
          num: s.num,
          tag: s.templateOnly ? "经典" : undefined,
          tagTitle: s.templateOnly ? "仅经典分区模板生效" : undefined,
          section: s.id,
        }),
      ),
    ),
  }),
  Object.freeze({
    id: "ops",
    label: "运营",
    items: Object.freeze(
      OPS_PAGES.map((p) =>
        Object.freeze({
          to: `/ops/${p.id}`,
          label: p.label,
          num: p.num,
          tag: p.landed ? undefined : "未落码",
          tagTitle: p.landed ? undefined : `${p.owner} 的界面层未落码，本页只有挂载点与说明`,
        }),
      ),
    ),
  }),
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

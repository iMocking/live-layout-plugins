/**
 * P3 · console 路由表（§2.3）与工程入口的入库面判据。
 *
 * 判据只读源码（tsx 不能在 Node 里直接 import），每条负向断言都配自证臂：
 *  - Hash 路由路径集固定为 /preview、/（children: index / editor / ops / *）；
 *  - 根 index 经 loader 重定向到 /editor；
 *  - /preview 在 ConsoleLayout 之外且 handle 标 bare（整屏舞台，不被顶栏包住）；
 *  - 标题来自各路由 handle；ConsoleLayout 经 useMatches() 取标题、useRouteError() 报错；
 *  - react-router 依赖只出现在 apps/console/package.json（live 及其他应用不得有第二份）；
 *  - main.tsx 用 createRoot + RouterProvider（react-router/dom），不用 StrictMode。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = resolve(APP, "..", "..");
const read = (rel) => readFileSync(join(APP, rel), "utf8");
const norm = (p) => p.split("\\").join("/");

const routesSrc = read("src/routes.tsx");
const layoutSrc = read("src/layouts/ConsoleLayout.tsx");
const mainSrc = read("src/main.tsx");

const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

/** 路由包里某个 handle 常量名对应的对象字面量体（找不到/多条都报红） */
function handleBody(name) {
  const re = new RegExp(`const\\s+${name}\\s*=\\s*\\{([^}]*)\\}`);
  const hits = [...routesSrc.matchAll(new RegExp(re.source, "g"))];
  assert.equal(hits.length, 1, `routes.tsx 应恰有一份 ${name}，实得 ${hits.length} 份`);
  return hits[0][1];
}

function walkFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(abs, out);
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

test('路由表：createHashRouter 路径集 = ["/preview", "/", "editor", "ops", "*"]，index 重定向 /editor', () => {
  assert.match(
    routesSrc,
    /import\s*\{[^}]*\bcreateHashRouter\b[^}]*\bredirect\b[^}]*\}\s*from\s*"react-router"/,
    "routes.tsx 没有从 react-router 取 createHashRouter / redirect",
  );
  assert.match(routesSrc, /createHashRouter\(\s*\[/, "路由表不再由 createHashRouter 构造");
  const paths = [...routesSrc.matchAll(/\bpath:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    paths,
    ["/preview", "/", "editor", "ops", "*"],
    `路由路径集变了（顺序也纳入判据，便于一眼看出 /preview 在布局对象之前）：${JSON.stringify(paths)}`,
  );
  // 根路由的 index：loader 只做一件事 —— redirect("/editor")
  assert.match(
    routesSrc,
    /\{\s*index:\s*true,\s*loader:\s*\(\)\s*=>\s*redirect\("\/editor"\),?\s*\}/,
    '根 index 路由的 loader 不是 redirect("/editor")（旧判据口头约定，现判据钉在 loader 上）',
  );
  // 自证臂：路径提取器对缺路径的夹具会少一枚（不是恒真）
  const fixture = '{ path: "/" } { path: "editor" }';
  assert.deepEqual(
    [...fixture.matchAll(/\bpath:\s*"([^"]+)"/g)].map((m) => m[1]),
    ["/", "editor"],
  );
});

test("/preview 在 ConsoleLayout 之外且标 bare：整屏舞台不被顶栏包住", () => {
  const previewAt = routesSrc.indexOf('path: "/preview"');
  const rootAt = routesSrc.indexOf('path: "/"');
  const layoutAt = routesSrc.indexOf("element: <ConsoleLayout />");
  const childrenAt = routesSrc.indexOf("children: [");
  assert.ok(previewAt >= 0 && rootAt > previewAt, "/preview 路由不在根路由之前（不在顶层）");
  assert.ok(layoutAt > rootAt, "根路由没挂 ConsoleLayout");
  assert.ok(childrenAt > layoutAt, "根路由没声明 children");
  const previewBlock = routesSrc.slice(previewAt, rootAt);
  assert.equal(
    /ConsoleLayout|children\s*:|\bOutlet\b/.test(previewBlock),
    false,
    "/preview 路由块里出现了布局/children —— 预览页被包进 ConsoleLayout 了",
  );
  assert.match(
    previewBlock,
    /\blazy:\s*\(\)\s*=>\s*import\("\.\/pages\/PreviewPage\.tsx"\)/,
    "/preview 没走 lazy 页",
  );
  assert.match(previewBlock, /\bhandle:\s*PREVIEW_HANDLE\b/, "/preview 没挂 PREVIEW_HANDLE");
  assert.match(handleBody("PREVIEW_HANDLE"), /\bbare:\s*true\b/, "PREVIEW_HANDLE 没标 bare: true");

  const rootBlock = routesSrc.slice(rootAt);
  assert.match(rootBlock, /element:\s*<ConsoleLayout\s*\/>/, "根路由 element 不是 ConsoleLayout");
  assert.match(rootBlock, /errorElement:\s*<ConsoleError\s*\/>/, "根路由没挂 ConsoleError");
  assert.match(rootBlock, /handle:\s*ROOT_HANDLE\b/, "根路由没挂 ROOT_HANDLE");
  assert.match(rootBlock, /children:\s*\[/, "根路由没有 children");
  // 自证臂：同一「块内不含布局」谓词对根路由块必须为真（谓词不恒假）
  assert.equal(/ConsoleLayout/.test(rootBlock), true);
});

test("handle 标题与导航元数据齐备；ConsoleLayout 经 useMatches()/useRouteError() 消费", () => {
  assert.match(handleBody("ROOT_HANDLE"), /\btitle:\s*"控制台"/);
  assert.match(handleBody("PREVIEW_HANDLE"), /\btitle:\s*"主题预览"/);
  assert.match(handleBody("EDITOR_HANDLE"), /\btitle:\s*"主题编辑器"/);
  assert.match(handleBody("EDITOR_HANDLE"), /\bnav:\s*"editor"/);
  assert.match(handleBody("OPS_HANDLE"), /\btitle:\s*"运营台"/);
  assert.match(handleBody("OPS_HANDLE"), /\bnav:\s*"ops"/);
  for (const [route, handle] of [
    ["editor", "EDITOR_HANDLE"],
    ["ops", "OPS_HANDLE"],
  ]) {
    const routeBlock = new RegExp(`path:\\s*"${route}",[\\s\\S]*?handle:\\s*${handle}`);
    assert.match(routesSrc, routeBlock, `${route} 路由没挂 ${handle}`);
  }
  // 顶栏标签从 handle 常量派生，不在布局里另写一份
  assert.match(routesSrc, /label:\s*ROOT_HANDLE\.title/);
  assert.match(routesSrc, /label:\s*EDITOR_HANDLE\.title/);
  assert.match(routesSrc, /label:\s*OPS_HANDLE\.title/);
  assert.match(layoutSrc, /useMatches\(\)/, "ConsoleLayout 没有用 useMatches() 取当前标题");
  assert.match(layoutSrc, /useRouteError\(\)/, "ConsoleError 没有用 useRouteError() 取错误");
  assert.match(layoutSrc, /isRouteErrorResponse\(/, "ConsoleError 没有处理 route error response");
  assert.match(layoutSrc, /<Outlet\s*\/>/, "ConsoleLayout 缺 Outlet");
  assert.match(layoutSrc, /<NavLink\b/, "ConsoleLayout 缺 NavLink 顶栏");
  assert.match(layoutSrc, /CONSOLE_NAV/, "ConsoleLayout 没消费路由表的导航元数据");
});

test("react-router 只装在 apps/console/package.json（live 与其余包不得有第二份）", () => {
  const manifests = [
    join(REPO_ROOT, "package.json"),
    ...walkFiles(join(REPO_ROOT, "apps")).filter((f) => f.endsWith("package.json")),
    ...walkFiles(join(REPO_ROOT, "packages")).filter((f) => f.endsWith("package.json")),
  ].filter((f) => !norm(relative(REPO_ROOT, f)).includes("/node_modules/"));
  const holders = [];
  for (const abs of manifests) {
    const pkg = JSON.parse(readFileSync(abs, "utf8"));
    const all = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    if (
      Object.keys(all).some((name) => name === "react-router" || name.startsWith("react-router/"))
    ) {
      holders.push(norm(relative(REPO_ROOT, abs)));
    }
  }
  assert.deepEqual(
    holders,
    ["apps/console/package.json"],
    `react-router 依赖持有者应唯一（apps/console），实得：${JSON.stringify(holders)}`,
  );
  const consolePkg = JSON.parse(readFileSync(join(APP, "package.json"), "utf8"));
  assert.match(
    consolePkg.dependencies["react-router"],
    /^\^8\./,
    `apps/console 的 react-router 版本形制不是 ^8.x：${consolePkg.dependencies["react-router"]}`,
  );
  const livePkg = JSON.parse(readFileSync(join(REPO_ROOT, "apps", "live", "package.json"), "utf8"));
  const liveDeps = { ...livePkg.dependencies, ...livePkg.devDependencies };
  assert.equal(Object.hasOwn(liveDeps, "react-router"), false, "apps/live 不应依赖 react-router");
  // 自证臂：同名依赖出现在 live 夹具里会被同一收集谓词抓住
  assert.ok(
    Object.keys({ ...liveDeps, "react-router": "^8.0.0" }).some((n) =>
      n.startsWith("react-router"),
    ),
  );
});

test("入口 main.tsx：createRoot + RouterProvider（react-router/dom），无 StrictMode；editor shell 为纯容器标记", () => {
  const code = stripComments(mainSrc);
  assert.match(code, /import\s*\{\s*createRoot\s*\}\s*from\s*"react-dom\/client"/);
  assert.match(code, /import\s*\{\s*RouterProvider\s*\}\s*from\s*"react-router\/dom"/);
  assert.match(
    code,
    /createRoot\(\s*root\s*\)\.render\(\s*<RouterProvider\s+router=\{router\}\s*\/>\s*\)/,
  );
  assert.match(code, /getElementById\("root"\)/);
  assert.equal(/\bStrictMode\b/.test(code), false, "main.tsx 不应使用 StrictMode");
  // 全 console 源码（去注释）里也不得出现 StrictMode
  const srcFiles = walkFiles(join(APP, "src"));
  for (const abs of srcFiles) {
    if (!/\.(ts|tsx)$/.test(abs)) continue;
    const body = stripComments(readFileSync(abs, "utf8"));
    assert.equal(
      /\bStrictMode\b/.test(body),
      false,
      `${norm(relative(APP, abs))} 出现了 StrictMode（P3 纪律：不用 StrictMode）`,
    );
  }
  // editor-shell.html 是原 editor.html 的 <body> 标记：不得携带 <script> 或整页骨架
  const shell = read("src/shell/editor-shell.html");
  assert.equal(
    /<script\b/i.test(shell),
    false,
    "editor-shell.html 里出现了 <script>（dangerouslySetInnerHTML 不会执行它）",
  );
  assert.equal(
    /<!doctype|<html\b|<head\b|<body\b/i.test(shell),
    false,
    "editor-shell.html 混进了整页骨架",
  );
  assert.match(read("src/pages/EditorPage.tsx"), /from\s+"\.\.\/shell\/editor-shell\.html\?raw"/);
});

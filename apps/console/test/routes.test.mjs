/**
 * P3 · console 路由表（§2.3）与工程入口的入库面判据。
 *
 * 判据只读源码（tsx 不能在 Node 里直接 import），每条负向断言都配自证臂：
 *  - Hash 路由路径集固定为 /preview、/（children: index / editor / editor/:section /
 *    ops / ops/:page / *）；
 *  - 根 index 经 loader 重定向到 /editor；
 *  - /preview 在 ConsoleLayout 之外且 handle 标 bare（整屏舞台，不被左栏外壳包住）；
 *  - 标题来自各路由 handle；ConsoleLayout 经 useMatches() 取标题、useRouteError() 报错；
 *  - 左栏两组条目各派生自一张清单（主题 sections.ts、运营 pages.ts），布局里不另写一份；
 *    序号跨两张清单连续（主题 01～09 → 运营 10 起），这条只在运行期比得出来；
 *  - react-router 依赖只出现在 apps/console/package.json（live 及其他应用不得有第二份）；
 *  - main.tsx 用 createRoot + RouterProvider（react-router/dom），不用 StrictMode。
 *
 * DEC-93 把运营组的九块 + 日志条拆成十页：走的是 `ops/:page` 一条路由而不是十条——
 * 十条会把十枚「可照抄的地址」漏进 lh-dev 横幅并打破入口表计数（带 `:` 的段被两端提取器一起丢掉）。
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
const consoleCssSrc = read("src/layouts/console.css");
const mainSrc = read("src/main.tsx");
const notfoundSrc = read("src/pages/NotFoundPage.tsx");

/** 两张清单是纯数据模块（Node 里能直接 import），跨清单的约定只能在运行期比 */
const { SECTIONS } = await import(
  new URL("../src/legacy/editor/sections.ts", import.meta.url).href
);
const { OPS_PAGES, DEFAULT_OPS_PAGE } = await import(
  new URL("../src/legacy/ops/pages.ts", import.meta.url).href
);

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

test('路由表：createHashRouter 路径集 = ["/preview", "/", "editor", "editor/:section", "ops", "ops/:page", "*"]，index 重定向 /editor', () => {
  assert.match(
    routesSrc,
    /import\s*\{[^}]*\bcreateHashRouter\b[^}]*\bredirect\b[^}]*\}\s*from\s*"react-router"/,
    "routes.tsx 没有从 react-router 取 createHashRouter / redirect",
  );
  assert.match(routesSrc, /createHashRouter\(\s*\[/, "路由表不再由 createHashRouter 构造");
  const paths = [...routesSrc.matchAll(/\bpath:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    paths,
    ["/preview", "/", "editor", "editor/:section", "ops", "ops/:page", "*"],
    `路由路径集变了（顺序也纳入判据，便于一眼看出 /preview 在布局对象之前）：${JSON.stringify(paths)}`,
  );
  // DEC-93：运营组是「一枚重定向 + 一条带参路由」，不是十枚独立路由。
  // 十条会把十枚「可照抄的地址」漏进 lh-dev 横幅，并打破入口表计数（两端提取器只丢带 `:` 的段）。
  assert.deepEqual(
    paths.filter((p) => p.startsWith("ops")),
    ["ops", "ops/:page"],
    `ops 一族的路由条目数变了：${JSON.stringify(paths.filter((p) => p.startsWith("ops")))}`,
  );
  assert.match(
    routesSrc,
    /\{\s*path:\s*"ops",\s*loader:\s*\(\)\s*=>\s*redirect\(`\/ops\/\$\{DEFAULT_OPS_PAGE\}`\),?\s*\}/,
    "#/ops 没经 loader 重定向到默认页（拆页后裸 /ops 已不是页面）",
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

test("/preview 在 ConsoleLayout 之外且标 bare：整屏舞台不被左栏外壳包住", () => {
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

test("handle 标题与左栏元数据齐备；ConsoleLayout 经 useMatches()/useRouteError() 消费", () => {
  assert.match(handleBody("ROOT_HANDLE"), /\btitle:\s*"控制台"/);
  assert.match(handleBody("PREVIEW_HANDLE"), /\btitle:\s*"主题预览"/);
  assert.match(handleBody("EDITOR_HANDLE"), /\btitle:\s*"主题编辑器"/);
  assert.match(handleBody("EDITOR_HANDLE"), /\bnav:\s*"editor"/);
  assert.match(handleBody("OPS_HANDLE"), /\btitle:\s*"运营台"/);
  assert.match(handleBody("OPS_HANDLE"), /\bnav:\s*"ops"/);
  for (const [route, handle] of [
    ["editor/:section", "EDITOR_HANDLE"],
    ["ops/:page", "OPS_HANDLE"],
  ]) {
    const routeBlock = new RegExp(`path:\\s*"${route}",[\\s\\S]*?handle:\\s*${handle}`);
    assert.match(routesSrc, routeBlock, `${route} 路由没挂 ${handle}`);
  }
  // 两组条目都派生自各自的清单（sections.ts / pages.ts）：布局或路由表里再写一份名字必然漂
  assert.match(
    routesSrc,
    /import\s*\{\s*DEFAULT_OPS_PAGE,\s*OPS_PAGES\s*\}\s*from\s*"\.\/legacy\/ops\/pages\.ts"/,
    "routes.tsx 的运营组条目不是从 pages.ts 派生",
  );
  assert.match(routesSrc, /to:\s*`\/ops\/\$\{p\.id\}`/, "运营组条目没按 OPS_PAGES 拼换页路由");
  assert.match(routesSrc, /label:\s*p\.label/, "运营组条目名不是清单里的 label");
  // 反向锁：拆页前十枚条目同名于 handle 标题，同名条目在带参路由上会一起高亮
  assert.equal(
    /label:\s*OPS_HANDLE\.title/.test(routesSrc),
    false,
    "运营组条目名仍取 handle 标题（十页会共用一枚「运营台」）",
  );
  assert.match(
    routesSrc,
    /import\s*\{\s*DEFAULT_SECTION,\s*SECTIONS\s*\}\s*from\s*"\.\/legacy\/editor\/sections\.ts"/,
    "routes.tsx 的主题组条目不是从 sections.ts 派生",
  );
  assert.match(routesSrc, /to:\s*`\/editor\/\$\{s\.id\}`/, "主题组条目没按 SECTIONS 拼分区路由");
  // 两道锁只管活代码：注释里交代「退役自 CONSOLE_NAV / lh-console-top」是合法历史，裸扫会把注释读成残留
  const live = stripComments(routesSrc + layoutSrc + consoleCssSrc);
  assert.equal(
    /CONSOLE_NAV/.test(live),
    false,
    "退役的顶栏导航元数据 CONSOLE_NAV 仍在源码里（已由 CONSOLE_GROUPS 取代）",
  );
  assert.match(layoutSrc, /useMatches\(\)/, "ConsoleLayout 没有用 useMatches() 取当前标题");
  assert.match(layoutSrc, /useRouteError\(\)/, "ConsoleError 没有用 useRouteError() 取错误");
  assert.match(layoutSrc, /isRouteErrorResponse\(/, "ConsoleError 没有处理 route error response");
  assert.match(layoutSrc, /<Outlet\s*\/>/, "ConsoleLayout 缺 Outlet");
  assert.match(layoutSrc, /<NavLink\b/, "左栏条目不再是 NavLink —— 删掉顶栏后跨页导航只剩这一条路");
  assert.match(layoutSrc, /CONSOLE_GROUPS/, "ConsoleLayout 没消费路由表的左栏元数据");
  assert.match(layoutSrc, /lh-rail-caption/, "ConsoleLayout 没画分组小字（左栏分组的可见形态）");
  // 顶栏整行已删：布局与样式里都不许再留它的档名（留了就是没删干净）
  assert.equal(
    /lh-console-top|lh-console-nav/.test(live),
    false,
    `顶栏档名仍残留在布局/样式里：${JSON.stringify([...live.matchAll(/lh-console-(top|nav)/g)].map((m) => m[0]))}`,
  );
  // 外壳上任何对用户说话的面都不许再提「顶栏」：删掉那行之后，指路文案指向的是一个不存在的板块
  const shell = stripComments(routesSrc + layoutSrc + consoleCssSrc + notfoundSrc);
  assert.equal(
    /顶栏/.test(shell),
    false,
    `外壳活代码里还在对用户说「顶栏」：${JSON.stringify(
      shell
        .split(/\n/)
        .filter((l) => l.includes("顶栏"))
        .map((l) => l.trim()),
    )}`,
  );
  // 反证（谓词不恒假）：被替掉的那句旧文案必须真的会被上面这条抓住
  assert.equal(
    /顶栏/.test('<p className="lh-console-note">请从顶栏选择「主题编辑器」。</p>'),
    true,
  );
  // onair-purity 在 dist/console 里要的 #/editor 字面，唯一出处就是这条错误页回跳链接
  assert.match(layoutSrc, /href="#\/editor"/, "ConsoleError 丢了 #/editor 回跳链接");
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

test("DEC-93 运营组拆页：清单十一枚、序号接主题组、已落码四块", () => {
  assert.equal(SECTIONS.length, 9, "主题组不再是九枚（跨清单的序号连续性判据要一起看）");
  assert.equal(OPS_PAGES.length, 11, "运营组条目数变了（一块一页，DEC-91 P3 是第十一枚）");
  assert.deepEqual(
    OPS_PAGES.map((p) => p.num),
    ["10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20"],
    `运营组序号不再是连续的 10～20：${JSON.stringify(OPS_PAGES.map((p) => p.num))}`,
  );
  // 连续性本身（写死数组之外的语义锁）：主题组末号 +1 才是运营组首号
  assert.equal(
    Number(OPS_PAGES[0].num),
    Number(SECTIONS[SECTIONS.length - 1].num) + 1,
    "运营组序号没有延续主题组（用户裁的是「延续编号，从 10 起」）",
  );
  assert.equal(
    new Set(OPS_PAGES.map((p) => p.id)).size,
    OPS_PAGES.length,
    "页面 id 有重复：同一 id 的两页会在左栏与隐藏判定上互相打架",
  );
  assert.equal(
    OPS_PAGES.some((p) => p.id === DEFAULT_OPS_PAGE),
    true,
    "#/ops 的重定向落点不在清单里（会落进孤岛回落逻辑，地址栏与内容不同源）",
  );
  // 已落码面：当日计划 / 普通弹幕 / 数据落库 / 直播数据源四块画了数据（panels.ts 的四个挂载点）
  assert.deepEqual(
    OPS_PAGES.filter((p) => p.landed).map((p) => p.id),
    ["rundown", "feed", "storage", "source"],
    "`landed` 与实际接了数据的面板不再一致（左栏的「未落码」小标就是说谎的）",
  );
  // 自证臂：把首号换成与主题组末号相同的值，连续性那条会响
  assert.equal(
    Number("09") === Number(SECTIONS[SECTIONS.length - 1].num) + 1,
    false,
    "连续性判据恒真（Number 形制或清单末号变了）",
  );
});

/**
 * 主题组排布的入库面锁（DEC-93 的第二件事）。
 *
 * 只读源码而不测像素，理由与 ops 侧同一档：本仓的布局判据跑在源码 / 产物层，真浏览器读数另记。
 * 这里钉的是「上预览、下参数带」这件事的三处耦合点——DOM 顺序、两块的 grid-row、参数带的多列轨道。
 * 上一版错乱的成因是 `.ed-main` 的三轨 + 自动落位，而 `.ed-nav` 在 externalNav 下被 `hidden`，
 * 于是两个可见子项整体左移一轨。所以除了新形制，还要反向钉住那三轨的字面不再回来。
 */
test("DEC-93 主题组两行形制：预览在上、参数带在下且多列，三轨并排已退场", () => {
  const shell = read("src/shell/editor-shell.html");
  const css = read("src/legacy/editor/editor.css");
  const stageAt = shell.indexOf('class="ed-stage-wrap"');
  const propsAt = shell.indexOf('class="ed-props"');
  assert.ok(stageAt >= 0 && propsAt >= 0, "editor-shell.html 缺预览或参数带的容器");
  assert.ok(stageAt < propsAt, "参数带排在预览之前：DOM 序即阅读序，预览是主区上排那一块");

  /** 取某条顶层规则的声明体；同名规则出现多次即红，免得判据落在被后写覆盖的那条上 */
  const ruleBody = (sel) => {
    const hits = [...css.matchAll(new RegExp(`\\${sel}\\s*\\{([^}]*)\\}`, "g"))];
    assert.equal(hits.length, 1, `${sel} 应有且只有一条规则，实得 ${hits.length} 条`);
    return stripComments(hits[0][1]);
  };

  // 两行单列：轨道按行点名，落位不再靠 DOM 顺序自动排
  const main = ruleBody(".ed-main");
  assert.match(main, /grid-template-columns:\s*minmax\(0,\s*1fr\);/, ".ed-main 不是单列");
  assert.match(
    main,
    /grid-template-rows:\s*minmax\(0,\s*1fr\)\s+var\(--ed-props-band\);/,
    ".ed-main 没按「预览吃剩余高 + 参数带定高」分行",
  );
  // 反向锁：错乱成因那三轨不许回来（注释里交代了旧形制，只扫活代码）
  assert.equal(
    /172px\s+408px/.test(stripComments(css)),
    false,
    ".ed-main 又变回靠自动落位的三轨：藏掉 .ed-nav 就会整体左移一轨",
  );
  const props = ruleBody(".ed-props");
  assert.match(props, /grid-row:\s*2;/, ".ed-props 没落在主区第二行");
  assert.equal(
    /border-right:/.test(props),
    false,
    ".ed-props 还带右边轨：它是横扁的底带，分隔线在上方",
  );
  const stage = ruleBody(".ed-stage-wrap");
  assert.match(stage, /grid-row:\s*1;/, ".ed-stage-wrap 没落在主区第一行");
  // 参数带的多列：auto-fill + 带 100% 下限的轨道，窄窗口自己塌回单列而不横向溢出
  const body = ruleBody(".prop-body");
  assert.match(body, /display:\s*grid;/, ".prop-body 不是网格，分列无从谈起");
  assert.match(
    body,
    /grid-template-columns:\s*repeat\(\s*auto-fill,\s*minmax\(\s*min\(100%,\s*460px\),\s*1fr\s*\)\);/,
    ".prop-body 不是「按宽度自动分列」的多列形制",
  );
  // 子项两条规则：整幅块占满一行、可分列的块带列间竖轨
  const colRules = [
    ...stripComments(css).matchAll(/\.prop-body\s*>\s*:is\(([^)]*)\)\s*\{([^}]*)\}/g),
  ];
  assert.equal(colRules.length, 2, `参数带的子项规则应有两条，实得 ${colRules.length} 条`);
  const wide = colRules.find((m) => /grid-column:\s*1 \/ -1;/.test(m[2]));
  const sided = colRules.find((m) => /border-inline-end:/.test(m[2]));
  // 分组小标题 / 说明段 / 卡片网格比字段行高，挤进列里会把整行列高撑歪
  assert.ok(wide, "没有整幅占满一行的规则");
  assert.ok(sided, "没有列间竖轨的规则");
  for (const cls of [
    ".group-label",
    ".foot-note",
    ".empty-card",
    ".pool-strip",
    ".tpl-grid",
    ".preset-grid",
    ".sub-group",
  ]) {
    assert.ok(wide[1].includes(cls), `${cls} 没进整幅块清单，会和字段行抢同一列`);
    assert.equal(sided[1].includes(cls), false, `${cls} 被同时列进了分列块`);
  }
  for (const cls of [".row", ".row--block", ".media-card"]) {
    assert.ok(sided[1].includes(cls), `${cls} 没进分列块清单，列间竖轨会断开`);
  }
});

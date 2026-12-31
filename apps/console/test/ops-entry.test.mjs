/**
 * T-2.1 · ops 入口骨架的分区断言（docs/03 T-2.1 / DEC-2 / DEC-44；AC 面见回报）
 *
 * 本切片交付的是「第三枚实体入口 + 分区壳」，验收要同时挡住两种失败：
 *  ① ops 的 DOM 混进上屏面（观众看到运营面板）；
 *  ② 用查询参数在同一页里切视图（`?mode=ops` 一族）—— 那会让「物理分区」退化成一个
 *     可以填错的开关，而 DEC-44 已确认同端口下这两页在网关**来源门**里不可区分，
 *     所以分区只能由入口与产物保证，来源门不是分区门。
 *
 * P3（console-react 工程 + 路由 + 三页孤岛）改写口径，每处「旧判据 → 新判据」在本文件点名：
 *  - 入口装配：旧「live 五输入表 + 三枚孤岛 HTML 仍留 apps/live」→ 新「live vite 两输入
 *    （index / probe）+ console vite 单输入 index」；三枚旧 HTML 迁入 console 路由与
 *    editor-shell.html 后从 apps/live 删除（不再有产物可读）。
 *  - 上屏 / 预览 / 编辑器入口可达图 ops 专有节点为 0：旧判据跑在 live 四枚入口的模块图上
 *    → 新判据把 live 侧归 P4 的 AC-A-44 runner（test/onair-purity.test.mjs，尚未落码），
 *    本件改断「console 的 ops 路由 lazy chunk 独立」（routes.tsx 三条 lazy 动态导入 +
 *    EditorPage / PreviewPage 页图 0 命中 ops + 产物里 ops 字面只在非入口 lazy chunk）。
 *  - 本机层不引用观众可见层渲染模块：模块图根从旧 ops.html 改为 legacy/ops/main.ts；
 *  - 分区壳挂载点齐备：opsSurfaceText() 从「ops.html 原文 + opsShell()」改为
 *    「OpsPage.tsx 容器 + opsShell() 运行期输出」（不再读 ops.html 产物）；
 *  - 同页切换开关扫描面：live 入口 source 从 apps/live 迁到 console 路由壳 + legacy 源，
 *    扫描双侧源码与 dist/live 产物；dist/console 自有资产（排除 vendor-router）照扫。
 *  - DEC-93（运营组一块一页）另加两条判据：① 壳一次写满十页、只揭当前页（`pageMarks` 只扫
 *    开标签的属性区，因为另有两枚 chip 也靠 `hidden` 藏着）；② 每页的挂载点落在自己那一页的
 *    块里（按 `PAGE_SPLIT` 切块），并锁三列九块那套容器字面不在活代码——十页同批在场是取舍，
 *    不是疏忽：面板层持有挂载点引用，换页重写壳会静默冲掉未提交的当日计划草稿。
 *
 * 判据落在**入库面**（入口 HTML + 从入口可达的模块图 + vite 的 input 声明），产物面另开一条：
 * `dist/` 在 .gitignore 里，一台没跑过构建的机器上产物是空的 —— 所以产物那条用例**先断文件数下限**
 * 再断内容，缺产物时报红而不是静默绿（口径同 test/live-dist.test.mjs）。
 *
 * 每条负向断言都配「谓词能命中」的反证（gate that cannot go red is not a gate）：
 *  - ops 标记谓词：在本机层真实文件上 ≥1 命中 + 内存炸弹命中 + 上屏真实文本 0 命中（对照臂）；
 *  - 同页开关谓词：拼串炸弹命中 + 合法的 `?safe=1` / `params.get("safe")` 不误伤；
 *  - 模块图解析：unresolved 必须为 0、各页图必须 ≥ 下限 —— 否则「0 命中」可能只是解析器
 *    什么都没跟到（谓词过期与解析器失血都会造出假绿）。
 * 文件级反向注入（往 index.html 写 ops 标记 / 写 `?mode=ops`）的红证读数在交付报告里。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** P3 后本件住在 apps/console/test：APP 是 console，live 通过 LIVE_APP 单独指 */
const APP = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = resolve(APP, "..", "..");
const LIVE_APP = join(REPO_ROOT, "apps", "live");
const DIST = join(REPO_ROOT, "dist", "live");
const DIST_CONSOLE = join(REPO_ROOT, "dist", "console");

const rel = (abs) => relative(APP, abs).split("\\").join("/");
const STAGE_SRC = join(REPO_ROOT, "packages", "stage", "src");
/** 模块图跨 console src / live src / stage src 三棵树；stage 侧归一到 `src/**` 口径 */
const srcRel = (abs) => {
  const r = rel(abs);
  if (!r.startsWith("..")) return r;
  if (abs.startsWith(STAGE_SRC)) return "src/" + relative(STAGE_SRC, abs).split("\\").join("/");
  return r;
};
const read = (abs) => readFileSync(abs, "utf8");
const norm = (p) => p.split("\\").join("/");

/** legacy/ops/ops.ts 无外部依赖（DEC-93 起只多一张纯数据清单 pages.ts），可直接在 Node 侧渲染 */
const opsModule = await import(new URL("../src/legacy/ops/ops.ts", import.meta.url).href);
const { OPS_PAGES, DEFAULT_OPS_PAGE } = await import(
  new URL("../src/legacy/ops/pages.ts", import.meta.url).href
);
const OPS_SHELL = opsModule.opsShell();

// ---------------------------------------------------------------- 谓词（本机层专有标记）

/**
 * ops 专有标记族：类名前缀 `lh-ops`（含 `data-lh-ops*`）与根标记 `data-lh-surface`。
 * 这两枚只许出现在本机层（console 的 ops 路由页 + legacy/ops）；改标记名要连
 * OpsPage.tsx / legacy/ops/ops.ts 一起改，否则下面的「本机层 ≥1 命中」自证会先响。
 */
const OPS_MARK_RE = /lh-ops|data-lh-surface/g;
const opsMarkHits = (text) => [...text.matchAll(OPS_MARK_RE)].map((m) => m[0]);

// ---------------------------------------------------------------- 谓词（同页切换开关）

/** URL 上的视图开关形制：`?mode=ops` / `&view=…` / `?surface=`（键名集与本机层同族） */
const URL_SWITCH_RE = /[?&](?:mode|view|surface|ops)\s*=/i;
/** 运行期读参数切视图：`params.get("mode")` 一族（parseFlags 读的是 safe/debug，不在射程内） */
const PARAM_READ_RE =
  /\b(?:searchParams|params|qs)\s*\.\s*get\(\s*["'](?:mode|view|surface|ops)["']/i;
/** 锚点切视图：location.hash 参与路由的写法（旧判据防同页手写 hash 切视图；console 路由的 hash 由 react-router 接管） */
const HASH_ROUTE_RE = /\blocation\.hash\b/;
const SWITCH_PREDICATES = [
  ["URL 视图开关", URL_SWITCH_RE],
  ["参数读视图", PARAM_READ_RE],
  ["锚点路由", HASH_ROUTE_RE],
];

function switchHits(text) {
  return SWITCH_PREDICATES.filter(([, re]) => re.test(text)).map(([label]) => label);
}

// ---------------------------------------------------------------- 模块图

const LOCAL_SPEC = /^\.{1,2}\//;
const STAGE_SPEC = "@soforge/live-layout-stage/";
/** 覆盖 `import "./x.css"`、`import { … } from "./x.ts"`、`export * from "./x.js"` 与 lazy 动态 import */
const SPEC_RE = /(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g;

function isFile(abs) {
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** 相对说明符 → 盘上文件；`.js` 写法的源文件在本工程是 `.ts`（模块图跟源码，不跟产物） */
function resolveLocal(fromFile, spec) {
  // P3：editor 页用 `../shell/editor-shell.html?raw` 引容器标记，查询后缀不是文件路径的一部分
  const clean = spec.split("?")[0];
  const base = resolve(dirname(fromFile), clean);
  const cands = [base];
  if (base.endsWith(".js")) cands.push(`${base.slice(0, -3)}.ts`);
  return cands.find(isFile) ?? null;
}

function entryScripts(htmlAbs, appRoot = APP) {
  const out = [];
  for (const m of read(htmlAbs).matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)) {
    const target = resolve(appRoot, m[1].replace(/^\//, ""));
    if (isFile(target)) out.push(target);
  }
  return out;
}

function walkGraph(queue, rootsLabel) {
  const seen = new Set();
  const unresolved = [];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of read(file).matchAll(SPEC_RE)) {
      const spec = m[1];
      const isLocal = LOCAL_SPEC.test(spec);
      const isStage = spec.startsWith(STAGE_SPEC);
      if (!isLocal && !isStage) continue;
      const target = isStage
        ? resolveLocal(join(STAGE_SRC, "_"), "./" + spec.slice(STAGE_SPEC.length))
        : resolveLocal(file, spec);
      if (!target) {
        unresolved.push(`${rel(file)} → ${spec}`);
        continue;
      }
      if (!seen.has(target)) queue.push(target);
    }
  }
  return { files: [...seen], unresolved, rootsLabel };
}

/**
 * 从一枚 HTML 入口出发，沿相对说明符与 `@soforge/live-layout-stage/` 包 specifier 跟到闭包；
 * 其它 bare 说明符（@soforge/live-layout-shared）不算成本地图。
 */
function moduleGraph(htmlAbs, appRoot = APP) {
  const queue = entryScripts(htmlAbs, appRoot);
  assert.ok(queue.length >= 1, `${rel(htmlAbs)} 没有可解析的 <script type="module" src>`);
  return walkGraph(queue, rel(htmlAbs));
}

/** 从给定源文件（页模块 / legacy 模块）出发跟闭包：跟随动态 import（三页孤岛的挂载） */
function moduleGraphFrom(roots) {
  for (const root of roots) assert.ok(isFile(root), `模块图根不在盘上：${rel(root)}`);
  return walkGraph([...roots], roots.map(rel).join(","));
}

/** 共享的「越界模块」收集器：命中前缀即报，用于「本机层不引用上屏渲染模块」那条 */
function forbiddenModules(files, prefixes) {
  return files.map(srcRel).filter((r) => prefixes.some((p) => r.startsWith(p)));
}

/** 入口声明：只认行首（可缩进）的 `input: { … }`，注释里提到 input 不会被当成声明 */
function declaredInputs(appRoot = APP) {
  const text = read(join(appRoot, "vite.config.ts"));
  const decls = [...text.matchAll(/^[ \t]*input:[ \t]*\{([^}]*)\}/gm)];
  assert.equal(
    decls.length,
    1,
    `vite.config.ts 应恰有一条行首 input 声明，实得 ${decls.length} 条——0 条说明声明换了形制，提取谓词已过期`,
  );
  const pairs = [...decls[0][1].matchAll(/([A-Za-z_$][\w$]*)\s*:\s*"([^"]+)"/g)];
  return Object.fromEntries(pairs.map((m) => [m[1], m[2]]));
}

// ---------------------------------------------------------------- 产物面

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(abs));
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}
const distFiles = walkFiles(DIST);
const distConsoleFiles = walkFiles(DIST_CONSOLE);
/** 一枚产物 HTML 实际引用到的 assets（脚本 + modulepreload + 样式），按引用图算，不按文件名猜 */
function referencedAssets(htmlAbs, distRoot = DIST) {
  const text = read(htmlAbs);
  const set = new Set();
  for (const m of text.matchAll(/["'(](\/?assets\/[^"')]+)["')]/g)) {
    const target = join(distRoot, m[1].replace(/^\/+/, ""));
    if (isFile(target)) set.add(target);
  }
  return [...set];
}

/**
 * 本机层装配面：OpsPage 容器标记 + 壳的**渲染结果**（不是源码字符串——面板的锚多数由
 * 模板拼出来，只读源码会测到形制而不是真 DOM；口径同 frame-static.test.mjs 直接 import 源模块）。
 * 旧判据：`[read(ops.html), OPS_SHELL]` → 新判据：ops.html 已删，入口容器在 OpsPage.tsx。
 */
function opsSurfaceText() {
  return [read(join(APP, "src", "pages", "OpsPage.tsx")), OPS_SHELL].join("\n");
}

/** 从壳文本里取挂载点锚（只认 `="id"` 的实形制，散文里提到锚名不算挂上了） */
function mountIds(text) {
  return [...text.matchAll(/data-lh-ops-mount="([^"]+)"/g)].map((m) => m[1]);
}

/**
 * DEC-93 · 页标记提取：`data-lh-ops-page="id"` 所在开标签上有没有裸 `hidden`。
 * 只扫开标签的属性区（`[^>]*`），因为壳里另有两枚 chip 也靠 `hidden` 藏着——整段文本判
 * 「有没有 hidden」会把它们算进来，得出「当前页也是藏着的」这种假红。
 */
function pageMarks(text) {
  return [...text.matchAll(/data-lh-ops-page="([^"]+)"([^>]*)>/g)].map((m) => ({
    id: m[1],
    shown: !/\bhidden\b/.test(m[2]),
  }));
}

/** 十页都在 DOM 里，页与页的分界就是那枚 section 开标签；按它切块可核「哪块挂载点属于哪一页」 */
const PAGE_SPLIT = '<section class="lh-ops-page"';

/** 扫去注释（`/* *\/` 与行尾 `//`）：退役字面在说明文字里出现过，只锁活代码 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

// ---------------------------------------------------------------- 用例

/**
 * 旧判据（DEC-83 五枚输入）：live 的 input 表必须含 index / probe / ops / preview / editor 五键，
 * 三枚旧孤岛 HTML 仍留 apps/live；新判据（P3）：live vite 只留 index / probe 两键，console vite
 * 单输入 index；旧 HTML 已按 §7.2 迁走（标记分别进 editor-shell.html / routes.tsx / OpsPage.tsx）。
 */
test("入口装配（P3 换形制）：live vite 两输入（index / probe）+ console vite 单输入（index）", () => {
  const liveInputs = declaredInputs(LIVE_APP);
  assert.deepEqual(
    Object.keys(liveInputs).sort(),
    ["index", "probe"],
    `live input 只应有 index / probe 两键（现读键=${Object.keys(liveInputs).join(",")}）`,
  );
  assert.equal(liveInputs.index, "index.html", "live index 入口没指向独立 HTML 文件");
  assert.equal(liveInputs.probe, "probe.html", "live probe 入口没指向独立 HTML 文件");
  for (const [key, file] of Object.entries(liveInputs)) {
    assert.ok(isFile(join(LIVE_APP, file)), `live input.${key} 指向的 ${file} 不在盘上`);
    assert.match(file, /\.html$/, `live input.${key} 不是 HTML 入口：${file}`);
  }

  const consoleInputs = declaredInputs(APP);
  assert.deepEqual(
    Object.keys(consoleInputs).sort(),
    ["index"],
    `console input 只应有 index 一票（现读键=${Object.keys(consoleInputs).join(",")}）`,
  );
  assert.equal(consoleInputs.index, "index.html", "console 单入口没指向 index.html");
  assert.ok(isFile(join(APP, "index.html")), "console index.html 不在盘上");
  const consoleHtml = read(join(APP, "index.html"));
  assert.match(consoleHtml, /<div id="root"><\/div>/, "console index.html 缺 #root 挂载点");
  assert.match(
    consoleHtml,
    /<script\s+type="module"\s+src="\/src\/main\.tsx"><\/script>/,
    "console index.html 缺 module 入口脚本",
  );

  // 旧 HTML 已迁走：不再留在 apps/live，也不再在 apps/console 留第二份（标记已进路由壳与 shell）
  for (const legacy of ["ops.html", "preview.html", "editor.html"]) {
    assert.ok(
      !existsSync(join(LIVE_APP, legacy)),
      `apps/live/${legacy} 应已随 P3 迁走（不能与新 console 入口并存两份）`,
    );
    assert.ok(
      !existsSync(join(APP, legacy)),
      `apps/console/${legacy} 不应存在（单入口 index.html；标记在 routes/pages/shell）`,
    );
  }
  // 三页标记的原驻留：editor shell / ops 容器 / preview 容器在新家各有一份
  assert.match(
    read(join(APP, "src", "shell", "editor-shell.html")),
    /id="editor-frame"[\s\S]*?src="#\/preview"/,
    "editor-shell.html 缺 iframe #/preview（原 editor.html 的 body 标记没搬全）",
  );
  assert.match(
    read(join(APP, "src", "pages", "OpsPage.tsx")),
    /className="lh-ops"[\s\S]*?id="ops-root"[\s\S]*?data-lh-surface="ops"/,
    "OpsPage.tsx 缺原 ops.html 的容器 trio",
  );
  assert.match(
    read(join(APP, "src", "pages", "PreviewPage.tsx")),
    /id="stage"[\s\S]*?data-layer="stage"[\s\S]*?data-viewbox="0 0 1920 1080"/,
    "PreviewPage.tsx 缺原 preview.html 的 #stage 容器",
  );

  // 反证（谓词不恒真）：同一收集器在「缺 probe」的夹具上必须报出来
  const fixture = { index: "index.html", probe: "probe.html" };
  assert.deepEqual(
    ["index", "probe"].filter((k) => !Object.hasOwn(fixture, k)),
    [],
  );
  assert.deepEqual(
    ["index", "probe"].filter((k) => !Object.hasOwn({ index: "index.html" }, k)),
    ["probe"],
  );
});

test("分区标记自检：ops 谓词在本机层有命中、对合法文本不恒真", () => {
  const marks = opsMarkHits(opsSurfaceText());
  assert.ok(
    marks.includes("lh-ops"),
    "本机层文件里找不到 lh-ops 标记族 —— 下面的「上屏面 0 命中」会因为没有对照而空转",
  );
  assert.ok(marks.includes("data-lh-surface"), "本机层根标记 data-lh-surface 不在（ops 面没打标）");
  const bomb = '<div class="lh-ops-x" data-lh-surface="ops">';
  assert.equal(opsMarkHits(bomb).length, 2, "标记谓词对炸弹形态漏判");
  const benign = '<div id="stage" data-layer="stage" data-viewbox="0 0 1920 1080">';
  assert.deepEqual(opsMarkHits(benign), [], "标记谓词把上屏主页的既有标记也判进来了（恒真）");
});

/**
 * 各 console 页模块图规模下限（现读实测，不是猜的）：editor 页挂 editor legacy 全家与主题校验器，
 * ops 页挂 legacy/ops 全家与 link 客户端，preview 页挂 stage 渲染核。下限只为「解析器别什么都没
 * 跟到」兜底，不锁文件名与 hash。旧 GRAPH_FLOOR（live index/probe/preview/editor 四键）作废：
 * 旧判据的 live 侧归 P4 AC-A-44 runner，这里换成 console 三页图（page → legacy → stage）。
 */
const CONSOLE_GRAPH_FLOOR = {
  "src/pages/EditorPage.tsx": 11,
  "src/pages/OpsPage.tsx": 13,
  "src/pages/PreviewPage.tsx": 24,
};

test("console 侧 ops 路由 lazy chunk 独立：三页各自 lazy，editor / preview 页图 0 命中 ops 标记与 legacy/ops", () => {
  const routes = read(join(APP, "src", "routes.tsx"));
  const lazyTargets = [...routes.matchAll(/lazy:\s*\(\)\s*=>\s*import\(\s*"([^"]+)"\s*\)/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(
    lazyTargets,
    [
      "./pages/PreviewPage.tsx",
      "./pages/OverviewPage.tsx",
      "./pages/EditorPage.tsx",
      "./pages/OpsPage.tsx",
    ],
    "routes.tsx 的 lazy 动态导入形制变了（ops 路由不再独立拆 chunk，或顺序/目标被改）",
  );
  for (const target of lazyTargets) {
    const abs = resolve(APP, "src", "routes.tsx", "..", target);
    assert.ok(isFile(abs), `lazy 目标不在盘上：${target}`);
    assert.match(
      read(abs),
      /export function Component/,
      `${target} 必须导出 lazy 路由契约的 Component`,
    );
  }
  // 静态 import 面：routes.tsx 只静态引 react-router、布局、两份左栏清单与 NotFoundPage，三页只能走 lazy
  // （否则会被打进入口 chunk）；旧判据只列路由表两项，新判据含 react-router 本体。
  // `./legacy/editor/sections.ts`（DEC-91 统一左栏）与 `./legacy/ops/pages.ts`（DEC-93 运营拆页）
  // 都是纯数据模块：routes 与孤岛页读同一份，避免第二份清单漂；类型面擦除后打进入口 chunk 的
  // 只有数据，不拖 main.ts 的编辑器/运营实现。
  const staticImports = [...routes.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
  assert.deepEqual(
    staticImports,
    [
      "react-router",
      "./layouts/ConsoleLayout.tsx",
      "./legacy/editor/sections.ts",
      "./legacy/ops/pages.ts",
      "./pages/NotFoundPage.tsx",
    ],
    `routes.tsx 静态依赖面变了（三页之一被静态 import 会破坏 lazy chunk 独立）：${JSON.stringify(staticImports)}`,
  );
  const sectionsSrc = read(join(APP, "src", "legacy", "editor", "sections.ts"));
  assert.equal(
    /^import(?! type\b)/m.test(sectionsSrc),
    false,
    "sections.ts 出现了值导入——它会把它 import 的实现面一起撑进 routes.tsx 所在的入口 chunk",
  );
  // 反证（谓词不恒假）：同一谓词对一条普通值导入必须为真
  assert.equal(/^import(?! type\b)/m.test('import { mountEditor } from "./main.ts";\n'), true);

  // pages.ts 走的是同一条路（routes.tsx 静态引它派生左栏），所以同一把闸要照罩它
  const pagesSrc = read(join(APP, "src", "legacy", "ops", "pages.ts"));
  assert.equal(
    /^import(?! type\b)/m.test(pagesSrc),
    false,
    "pages.ts 出现了值导入——routes.tsx 静态引它，会把 legacy/ops 的实现面拖进入口 chunk",
  );
  // 只扫活代码：pages.ts 的文件头散文里写了 `data-lh-ops-mount` 这个名字，那不是会进产物的 DOM 字面
  assert.deepEqual(
    opsMarkHits(stripComments(pagesSrc)),
    [],
    "pages.ts 的活代码带本机层专有标记字面（它随 routes 进产物）",
  );
  assert.equal(
    pagesSrc.includes("#/ops ·"),
    false,
    "pages.ts 抄了 ops 壳的顶栏字面——下面「壳字面不在 index 直接装载面」那条会因此失去判据",
  );

  const editorGraph = moduleGraphFrom([join(APP, "src", "pages", "EditorPage.tsx")]);
  const opsGraph = moduleGraphFrom([join(APP, "src", "pages", "OpsPage.tsx")]);
  const previewGraph = moduleGraphFrom([join(APP, "src", "pages", "PreviewPage.tsx")]);
  for (const graph of [editorGraph, opsGraph, previewGraph]) {
    assert.equal(
      graph.unresolved.length,
      0,
      `${graph.rootsLabel} 模块图有 ${graph.unresolved.length} 条跟不到的说明符（${JSON.stringify(
        graph.unresolved.slice(0, 4),
      )}）—— 解析器失血会让「0 命中」变成假绿`,
    );
  }
  for (const [root, floor] of Object.entries(CONSOLE_GRAPH_FLOOR)) {
    const graph = [editorGraph, opsGraph, previewGraph].find((g) => g.rootsLabel === root);
    assert.ok(graph, `缺 ${root} 的模块图`);
    assert.ok(
      graph.files.length >= floor,
      `从 ${root} 只跟到 ${graph.files.length} 个文件（下限 ${floor}），页面图不像真的被枚举了`,
    );
  }

  // 正臂：ops 页图确实走到 legacy/ops 与挂载点（ops 标记 ≥1 命中，否则下面的 0 命中无对照）
  const opsRels = opsGraph.files.map(srcRel);
  assert.ok(
    opsRels.some((r) => r.includes("src/legacy/ops/main.ts")),
    "ops 页图没走到 legacy/ops/main.ts（孤岛挂载断了）",
  );
  const opsGraphMarks = opsGraph.files.flatMap((f) =>
    opsMarkHits(read(f)).map((h) => `${rel(f)} → ${h}`),
  );
  assert.ok(opsGraphMarks.length >= 1, "ops 页图 0 命中 ops 标记 —— 对照臂失效");

  // 负臂：editor / preview 页图 0 命中 ops 标记，且不可达 legacy/ops
  for (const [label, graph] of [
    ["editor", editorGraph],
    ["preview", previewGraph],
  ]) {
    const offenders = graph.files.flatMap((f) =>
      opsMarkHits(read(f)).map((h) => `${rel(f)} → ${h}`),
    );
    assert.deepEqual(
      offenders,
      [],
      `${label} 页图出现 ops 专有节点（lazy chunk 边界漏了）：${JSON.stringify(offenders)}`,
    );
    const leak = graph.files
      .map(srcRel)
      .filter((r) => r.includes("src/legacy/ops/") || r.includes("src/pages/OpsPage.tsx"));
    assert.deepEqual(leak, [], `${label} 页图进了 ops 模块：${leak.join(",")}`);
  }
  assert.ok(
    editorGraph.files.map(srcRel).some((r) => r.includes("src/legacy/editor/main.ts")),
    "editor 页图没走到 legacy/editor/main.ts（孤岛挂载断了）",
  );
  assert.ok(
    previewGraph.files.map(srcRel).some((r) => r.includes("src/legacy/preview/main.ts")),
    "preview 页图没走到 legacy/preview/main.ts（孤岛挂载断了）",
  );

  // 产物面同一判据：ops 专有字面落在某个 JS chunk 里，且不由 index.html 直接装载
  assert.ok(
    distConsoleFiles.length >= 4,
    `dist/console 只有 ${distConsoleFiles.length} 个文件 —— 先跑 npm run build:console`,
  );
  const consoleIndex = join(DIST_CONSOLE, "index.html");
  assert.ok(isFile(consoleIndex), "dist/console/index.html 不在");
  const jsAssets = distConsoleFiles.filter((f) => f.endsWith(".js"));
  const opsLiteral = "#/ops · 控制台路由";
  const opsChunks = jsAssets.filter((f) => read(f).includes(opsLiteral));
  assert.ok(opsChunks.length >= 1, "dist/console 产物里找不到 ops 壳字面（ops chunk 没进产物）");
  const eager = referencedAssets(consoleIndex, DIST_CONSOLE);
  assert.ok(eager.length >= 2, "dist/console/index.html 直接装载的 asset 不足 2 个，引用提取失效");
  const eagerOffenders = eager.filter((f) => read(f).includes(opsLiteral));
  assert.deepEqual(
    eagerOffenders.map((f) => norm(f).slice(REPO_ROOT.length + 1)),
    [],
    "ops 壳字面被打进了 index.html 直接装载的 asset（lazy chunk 独立性不成立）",
  );
  // 旧判据（live 四入口 graph 0 命中）删除理由：preview/editor html 已删、live 仅两入口；
  // live 侧改由 P4 的 AC-A-44 runner 覆盖（本单不落，见设计 §7.2）。
});

test("本机层不引用观众可见层的渲染模块：共享令牌、不共享 DOM（DEC-2）", () => {
  // 旧判据：模块图根为 apps/live/ops.html；新判据：ops.html 已删，根为 legacy/ops/main.ts
  const graph = moduleGraphFrom([join(APP, "src", "legacy", "ops", "main.ts")]);
  assert.equal(
    graph.unresolved.length,
    0,
    `ops 模块图跟不到说明符：${JSON.stringify(graph.unresolved.slice(0, 4))}`,
  );
  assert.ok(
    graph.files.length >= 3,
    `ops 模块图只有 ${graph.files.length} 个文件，解析器不像在工作`,
  );
  const shared = graph.files.map(srcRel).filter((r) => r.startsWith("src/tokens/tokens.css"));
  assert.deepEqual(
    shared,
    ["src/tokens/tokens.css"],
    "ops 没走生成的令牌面（颜色就会找第二个来源）",
  );
  const leak = forbiddenModules(graph.files, [
    "src/main.tsx",
    "src/hud/",
    "src/frame/",
    "src/debug/",
    "src/legacy/editor/",
    "src/legacy/preview/",
  ]);
  assert.deepEqual(leak, [], `本机层引用了上屏渲染模块（DOM 不再分区）：${leak.join(",")}`);
  // 反证：同一收集器在越界夹具上必须报出来
  assert.deepEqual(forbiddenModules([join(APP, "src", "hud", "hud.ts")], ["src/hud/"]), [
    "src/hud/hud.ts",
  ]);
});

test("路由面不存在同页切换开关：?mode=ops 一族在源码与产物都 0 命中（T-2.1 判据②）", () => {
  // 旧判据：扫 live 的 index/probe/preview/editor html + ops.html + vite.config + live src；
  // 新判据（P3）：扫 console 单入口 + vite.config + console src（路由/页/legacy）+ live 双入口与源码。
  const routingFiles = [
    join(APP, "index.html"),
    join(APP, "vite.config.ts"),
    ...walkFiles(join(APP, "src")),
    join(LIVE_APP, "index.html"),
    join(LIVE_APP, "probe.html"),
    join(LIVE_APP, "vite.config.ts"),
    ...walkFiles(join(LIVE_APP, "src")),
  ];
  const bad = [];
  for (const f of routingFiles) {
    for (const label of switchHits(read(f))) bad.push(`${rel(f)} → ${label}`);
  }
  assert.ok(routingFiles.length >= 20, `路由面只扫了 ${routingFiles.length} 个文件，覆盖面不对`);
  assert.deepEqual(bad, [], `路由里出现了同页切换开关：${JSON.stringify(bad)}`);

  // 产物面同样不许有（运行时拼出来的开关也算）；缺产物时报红，不静默放行
  assert.ok(
    distFiles.length >= 4,
    `dist/live 只有 ${distFiles.length} 个文件 —— 先跑 npm run build:live`,
  );
  const badDist = [];
  for (const f of distFiles) {
    for (const label of switchHits(read(f))) badDist.push(`${rel(f)} → ${label}`);
  }
  assert.deepEqual(badDist, [], `live 产物里出现了同页切换开关：${JSON.stringify(badDist)}`);

  // console 产物照扫（旧判据「?mode=ops 在 console 上照扫」的落点）：自有产物（排除 vendor-router）
  // —— hash 路由现在由 react-router 接管，vendor-router 内部访问 location.hash 是路由机制本体，
  // 不属于「同页手写开关」；P4 的 AC-A-44 runner 会按产物字面另断 console 边界。
  assert.ok(
    distConsoleFiles.length >= 4,
    `dist/console 只有 ${distConsoleFiles.length} 个文件 —— 先跑 npm run build:console`,
  );
  const ownConsoleDist = distConsoleFiles.filter(
    (f) => !/(^|[\\/])vendor-[^\\/]*\.js$/.test(norm(f)),
  );
  assert.ok(ownConsoleDist.length >= 2, "console 自有产物不足 2 个，扫描面不对");
  const badConsole = [];
  for (const f of ownConsoleDist) {
    for (const label of switchHits(read(f)))
      badConsole.push(`${norm(f).slice(REPO_ROOT.length + 1)} → ${label}`);
  }
  assert.deepEqual(
    badConsole,
    [],
    `console 自有产物里出现了同页切换开关：${JSON.stringify(badConsole)}`,
  );

  // 反证 + 对照臂：谓词确实抓开关形制，且不误伤既有调试开关
  const modeKey = ["mo", "de"].join("");
  const viewKey = ["vi", "ew"].join("");
  const urlBomb = `/index.html?${modeKey}=ops`;
  const paramBomb = `params.get("${viewKey}")`;
  assert.ok(URL_SWITCH_RE.test(urlBomb), "URL 开关谓词漏判拼出来的炸弹");
  assert.ok(PARAM_READ_RE.test(paramBomb), "参数读取谓词漏判拼出来的炸弹");
  assert.ok(HASH_ROUTE_RE.test("if (location.hash) swap();"), "锚点谓词漏判");
  for (const benign of [
    "?safe=1",
    "?debug=1",
    'params.get("safe") ?? params.get("debug")',
    'search.startsWith("?")',
  ]) {
    assert.deepEqual(switchHits(benign), [], `合法写法被误判：${benign}`);
  }
});

test("产物分区（P3 复核）：dist/live 只有 index / probe 两枚产物，装载资源里无 ops 节点", () => {
  assert.ok(
    distFiles.length >= 4,
    `dist/live 只有 ${distFiles.length} 个文件 —— 先跑 npm run build:live`,
  );
  // 旧判据（五入口时代）：产物里断言 ops.html 单独成页、五枚 HTML 都在场。DEC-83 起 live 只构建
  // index / probe；ops / preview / editor 的入口已迁进 apps/console（P3 落路由与产物 dist/console），
  // 这里**显式断言缺席**（而不是跳过），ops 标记正臂在上面的源码/页图用例里保持。
  for (const legacy of ["ops.html", "preview.html", "editor.html"]) {
    assert.ok(!existsSync(join(DIST, legacy)), `dist/live 不应再产出 ${legacy}（归 apps/console）`);
  }
  for (const name of ["index.html", "probe.html"]) {
    const abs = join(DIST, name);
    assert.ok(isFile(abs), `产物缺 ${name}`);
    assert.deepEqual(
      opsMarkHits(read(abs)),
      [],
      `产物 ${name} 静态带着 ops 专有节点（AC 上屏面泄露本机层 DOM）`,
    );
    const refs = referencedAssets(abs);
    assert.ok(refs.length >= 2, `${name} 只引用到 ${refs.length} 个 asset，引用提取已失效`);
    const strays = [];
    for (const ref of refs) {
      strays.push(...opsMarkHits(read(ref)).map((h) => `${rel(ref)} → ${h}`));
    }
    assert.deepEqual(
      strays,
      [],
      `${name} 实际装载的 chunk 里出现 ops 标记 —— 分区在产物层不成立：${JSON.stringify(strays)}`,
    );
  }
});

/** 壳必须为后续每批留一个稳定锚：编号与挂载点同面出现，缺一条就是那一批没有落点 */
const OPS_MOUNTS = [
  "top-actions",
  "mirror",
  "rundown",
  "filterlist",
  "feed",
  "audio",
  "pin",
  "diag",
  "recovery",
  "storage",
  "control",
  "log",
  "source",
  "config",
];
const OPS_OWNERS = ["T-2.2", "T-2.3", "T-2.4", "T-2.5", "T-2.6", "T-2.7", "T-2.8"];

test("分区壳挂载点齐备：T-2.2 ～ T-2.8 各有一锚，脏计数与拒绝计数位在顶栏", () => {
  const text = opsSurfaceText();
  const ids = mountIds(text);
  assert.ok(ids.length >= OPS_MOUNTS.length, `壳里只提取到 ${ids.length} 枚挂载点锚，形制可能已改`);
  assert.deepEqual(
    OPS_MOUNTS.filter((id) => !ids.includes(id)),
    [],
    "分区壳缺挂载点（后续批次没有落点，或本切片悄悄少交了一格）",
  );
  assert.deepEqual(
    OPS_MOUNTS.filter((id) => ids.filter((x) => x === id).length > 1),
    [],
    "同一挂载点锚出现多次：后续切片会挂错地方",
  );
  for (const owner of OPS_OWNERS) {
    assert.ok(text.includes(owner), `壳上没有 ${owner} 的归属标注`);
  }
  // DEC-46 ②：脏态只在顶栏一处外显；T-2.9 的被拒来源计数也要在本机可见
  assert.match(text, /data-lh-ops="dirty"/, "顶栏没有「待提交 N 项」的脏计数位");
  assert.match(text, /data-lh-ops="rejected"/, "顶栏没有被拒来源计数位（REQ-47 的外显落点）");
  // 反证（收集器不恒真）：缺 recovery 的夹具必须报缺，散文里提到锚名不算挂上
  const stripped = text.replace(/data-lh-ops-mount="recovery"/, "data-lh-ops-mount");
  assert.deepEqual(
    OPS_MOUNTS.filter((id) => !mountIds(stripped).includes(id)),
    ["recovery"],
  );
});

/**
 * DEC-93 · 一块一页（用户裁决「全部各成一页（含未落块）」）。
 *
 * 壳一次性把每一页写进 DOM、非当前页只打 `hidden`，而不是按需重建——这条形制是有代价的取舍：
 * 面板层持有挂载点引用（rdMount / feedBox / storageMount），换页重写壳会把它们摘掉并重跑
 * `rd.ingest()`，静默冲掉未提交的当日计划草稿。所以这里的判据不是「有没有 hidden」这种
 * 整段文本级说法，而是「十页都在 + 恰好一页揭开 + 每页带着自己那一块挂载点」。
 *
 * 每条负向断言都带反证：`shown` 谓词对带/不带 hidden 的夹具分别为一真一假；未落码标记的
 * 应然值由 pages.ts 的 `landed` 决定（已落码的四块 + 未落的七块，两向都覆盖）；分块收集器在「把 storage"
 * 的挂载点复制进 rundown」的夹具上必须报第二枚。
 */
test("DEC-93 一块一页：壳写满各页、只揭当前页、每页带自己的挂载点与序号", () => {
  const ids = OPS_PAGES.map((p) => p.id);
  assert.equal(
    ids.length,
    12,
    `运营清单应是十二枚（一块一页，含界面未落块的位；DEC-92 S3 起第十二枚是「参数配置」），现读 ${ids.length} 枚——左栏条目数会跟着变`,
  );
  // 两张表对读：OPS_MOUNTS 是独立手抄的旧清单，页锚必须与 pages.ts 逐枚同名同序
  assert.deepEqual(
    OPS_MOUNTS.filter((m) => m !== "top-actions" && m !== "mirror"),
    ids,
    "挂载点清单与 pages.ts 的页集不同源（漏一页时旧判据仍会绿）",
  );

  const marks = pageMarks(OPS_SHELL);
  assert.deepEqual(
    marks.map((m) => m.id),
    ids,
    "壳里页标记的顺序/集合与 pages.ts 不一致（左栏条目与页面会对不上号）",
  );
  // 只揭默认页
  assert.deepEqual(
    marks.filter((m) => m.shown).map((m) => m.id),
    [DEFAULT_OPS_PAGE],
    "揭开的不止默认页，或默认页被藏了（换页前会看到空白正文）",
  );
  // 换一枚页码：仍是十页全在，只揭那一页——这断的是「改属性」而不是「重建壳」
  const storage = pageMarks(opsModule.opsShell("storage"));
  assert.deepEqual(
    storage.map((m) => m.id),
    ids,
    "换页时页集合变了：壳在按需重建，面板引用会断",
  );
  assert.deepEqual(
    storage.filter((m) => m.shown).map((m) => m.id),
    ["storage"],
    "换到 storage 后揭开的不止它自己",
  );
  // 抄错的地址回落默认页（routes.tsx 的 loader 之外，直接喂脏值给壳也不该白屏）
  assert.deepEqual(
    pageMarks(opsModule.opsShell("nope"))
      .filter((m) => m.shown)
      .map((m) => m.id),
    [DEFAULT_OPS_PAGE],
    "非法页码没回落默认页",
  );
  // 反证（shown 谓词不恒真也不恒假）
  assert.deepEqual(
    pageMarks('<section data-lh-ops-page="x" hidden>a').map((m) => m.shown),
    [false],
  );
  assert.deepEqual(
    pageMarks('<section data-lh-ops-page="y">a').map((m) => m.shown),
    [true],
  );

  // 每页一个挂载点，且落在自己那一页的块里：面板挂错页是「点进去看不到东西」的那类错
  const shellPages = OPS_SHELL.slice(0, OPS_SHELL.indexOf('<details class="lh-ops-about"'));
  const chunks = shellPages.split(PAGE_SPLIT).slice(1);
  assert.equal(
    chunks.length,
    ids.length,
    `按页切块只切出 ${chunks.length} 段（清单 ${ids.length} 枚），section 开标签形制变了`,
  );
  const misplaced = [];
  for (const [i, def] of OPS_PAGES.entries()) {
    const own = mountIds(chunks[i]);
    if (own.length !== 1 || own[0] !== def.id) misplaced.push(`${def.id} → ${own.join(",")}`);
  }
  assert.deepEqual(misplaced, [], `挂载点没落在同名页块里：${JSON.stringify(misplaced)}`);
  // 反证：把 storage 的挂载点抄进 rundown 块，收集器必须报两枚
  const polluted = chunks[0].replace(
    'data-lh-ops-mount="rundown"',
    'data-lh-ops-mount="rundown" data-lh-ops-mount="storage"',
  );
  assert.equal(mountIds(polluted).length, 2, "挂载点收集器对重复锚漏判");

  // v2 页头：标题 + 说明 + 可抄地址；归属退到 data-lh-ops-owner 属性（不再上屏编号与任务号）
  // 例外：source 页按用户要求收掉整块页头内容，只留可抄路由（标题/说明仍在清单位供左栏与归属使用）
  for (const [i, def] of OPS_PAGES.entries()) {
    const head = chunks[i].slice(0, chunks[i].indexOf("</header>"));
    if (def.bareHead) {
      assert.equal(head.includes(def.title), false, `${def.id} 页头标题未收掉`);
      assert.equal(head.includes(def.note), false, `${def.id} 页头说明未收掉`);
      assert.ok(head.includes(`#/ops/${def.id}`), `${def.id} 页头缺可照抄的地址`);
      continue;
    }
    assert.ok(head.includes(def.title), `${def.id} 页头标题与清单不一致`);
    assert.ok(head.includes(def.note), `${def.id} 页头缺一句话说明`);
    assert.ok(head.includes(`#/ops/${def.id}`), `${def.id} 页头缺可照抄的地址`);
    assert.equal(head.includes("界面未落码"), false, `${def.id} 页头仍在说「界面未落码」`);
    assert.ok(
      chunks[i].includes(`data-lh-ops-owner="${def.owner}"`),
      `${def.id} 缺 data-lh-ops-owner=${def.owner} 归属标注`,
    );
  }

  // 反向锁：三列九块同屏的三级容器与 OPS_COLUMNS 单源表都不在活代码里
  const opsSrc = stripComments(
    [
      read(join(APP, "src", "legacy", "ops", "ops.ts")),
      read(join(APP, "src", "legacy", "ops", "ops.css")),
    ].join("\n"),
  );
  const retired = ["lh-ops-grid", "lh-ops-col", "lh-ops-panel", "lh-ops-logbar", "OPS_COLUMNS"];
  const back = retired.filter((lit) => opsSrc.includes(lit));
  assert.deepEqual(back, [], `三列九块同屏的容器又出现：${back.join(",")}`);
  // 反证（两向）：收集器要抓到活代码里的退役字面，同时不因注释里的交代误报——
  // ops.ts 的说明文字确实写了旧形制，「扫去注释」既是它的宽松度也是它的判据所在
  const probe = "/* lh-ops-grid 已退役 */\n.lh-ops-col { display: grid; }";
  assert.deepEqual(
    retired.filter((lit) => stripComments(probe).includes(lit)),
    ["lh-ops-col"],
    "退役字面的收集器谓词失效（上面那条 0 命中就是空转）",
  );
  // 各页同批在场，样式侧得有藏页的兜底（面板 chip 也靠它）
  assert.match(
    read(join(APP, "src", "legacy", "ops", "ops.css")),
    /\[hidden\]\s*\{\s*\n\s*display:\s*none\s*!important/,
    "hidden 兜底规则没了：作者样式声明 display 后 hidden 属性照画，十页会一起摊开",
  );
});

/**
 * T-2.1 · ops 入口骨架的分区断言（docs/03 T-2.1 / DEC-2 / DEC-44；AC 面见回报）
 *
 * 本切片交付的是「第三枚实体入口 + 分区壳」，验收要同时挡住两种失败：
 *  ① ops 的 DOM 混进上屏面（观众看到运营面板）；
 *  ② 用查询参数在同一页里切视图（`?mode=ops` 一族）—— 那会让「物理分区」退化成一个
 *     可以填错的开关，而 DEC-44 已确认同端口下这两页在网关**来源门**里不可区分，
 *     所以分区只能由入口与产物保证，来源门不是分区门。
 *
 * 判据落在**入库面**（入口 HTML + 从入口可达的模块图 + vite 的 input 声明），产物面另开一条：
 * `dist/` 在 .gitignore 里，一台没跑过构建的机器上产物是空的 —— 所以产物那条用例**先断文件数下限**
 * 再断内容，缺产物时报红而不是静默绿（口径同 test/live-dist.test.mjs）。
 *
 * 每条负向断言都配「谓词能命中」的反证（gate that cannot go red is not a gate）：
 *  - ops 标记谓词：在本机层真实文件上 ≥1 命中 + 内存炸弹命中 + 上屏真实文本 0 命中（对照臂）；
 *  - 同页开关谓词：拼串炸弹命中 + 合法的 `?safe=1` / `params.get("safe")` 不误伤；
 *  - 模块图解析：unresolved 必须为 0、上屏图必须 ≥8 个文件 —— 否则「0 命中」可能只是解析器
 *    什么都没跟到（谓词过期与解析器失血都会造出假绿）。
 * 文件级反向注入（往 index.html 写 ops 标记 / 写 `?mode=ops`）的红证读数在交付报告里。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = resolve(APP, "..", "..");
const DIST = join(REPO_ROOT, "dist", "live");

/** 上屏与主题可视面入口（观众可见层主页 + B-1 探针 + 实时预览）；本机层与编辑器入口单独列 */
const VIEWER_ENTRIES = ["index.html", "probe.html", "preview.html"];
const OPS_ENTRY = "ops.html";
const EDITOR_ENTRY = "editor.html";

const rel = (abs) => relative(APP, abs).split("\\").join("/");
const STAGE_SRC = join(REPO_ROOT, "packages", "stage", "src");
/** 模块图跨 live / stage 两棵树；归一到各自的 src/** 口径（判「共享令牌、不共享 DOM」用） */
const srcRel = (abs) => {
  if (!rel(abs).startsWith("..")) return rel(abs);
  return "src/" + relative(STAGE_SRC, abs).split("\\").join("/");
};
const read = (abs) => readFileSync(abs, "utf8");

/** ops.ts 无外部依赖，可直接在 Node 侧渲染（与 frame-static.test.mjs 同一手法） */
const opsModule = await import(new URL("../src/ops/ops.ts", import.meta.url).href);
const OPS_SHELL = opsModule.opsShell();

// ---------------------------------------------------------------- 谓词（本机层专有标记）

/**
 * ops 专有标记族：类名前缀 `lh-ops`（含 `data-lh-ops*`）与根标记 `data-lh-surface`。
 * 这两枚只许出现在本机层；改标记名要连 ops.html / src/ops/ops.ts 一起改，否则下面的
 * 「本机层 ≥1 命中」自证会先响。
 */
const OPS_MARK_RE = /lh-ops|data-lh-surface/g;
const opsMarkHits = (text) => [...text.matchAll(OPS_MARK_RE)].map((m) => m[0]);

// ---------------------------------------------------------------- 谓词（同页切换开关）

/** URL 上的视图开关形制：`?mode=ops` / `&view=…` / `?surface=`（键名集与本机层同族） */
const URL_SWITCH_RE = /[?&](?:mode|view|surface|ops)\s*=/i;
/** 运行期读参数切视图：`params.get("mode")` 一族（parseFlags 读的是 safe/debug，不在射程内） */
const PARAM_READ_RE =
  /\b(?:searchParams|params|qs)\s*\.\s*get\(\s*["'](?:mode|view|surface|ops)["']/i;
/** 锚点切视图：location.hash 参与路由的写法 */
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
/** 覆盖 `import "./x.css"`、`import { … } from "./x.ts"`、`export * from "./x.js"` 三种形制 */
const SPEC_RE = /(?:\bfrom|\bimport)\s*["']([^"']+)["']/g;

function isFile(abs) {
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** 相对说明符 → 盘上文件；`.js` 写法的源文件在本工程是 `.ts`（模块图跟源码，不跟产物） */
function resolveLocal(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  const cands = [base];
  if (base.endsWith(".js")) cands.push(`${base.slice(0, -3)}.ts`);
  return cands.find(isFile) ?? null;
}

function entryScripts(htmlAbs) {
  const out = [];
  for (const m of read(htmlAbs).matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)) {
    const target = resolve(APP, m[1].replace(/^\//, ""));
    if (isFile(target)) out.push(target);
  }
  return out;
}

/**
 * 从一枚 HTML 入口出发，沿相对说明符与 `@soforge/live-layout-stage/` 包 specifier 跟到闭包；
 * 其它 bare 说明符（@soforge/live-layout-shared）不算成本地图。P1 抽包后上屏/共享渲染核
 * 分住 apps/live/src 与 packages/stage/src 两处，两支都要跟（否则模块图在入口文件处失血）。
 */
function moduleGraph(htmlAbs) {
  const seen = new Set();
  const unresolved = [];
  const queue = entryScripts(htmlAbs);
  assert.ok(queue.length >= 1, `${rel(htmlAbs)} 没有可解析的 <script type="module" src>`);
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
  return { files: [...seen], unresolved };
}

/** 共享的「越界模块」收集器：命中前缀即报，用于「本机层不引用上屏渲染模块」那条 */
function forbiddenModules(files, prefixes) {
  return files.map(srcRel).filter((r) => prefixes.some((p) => r.startsWith(p)));
}

/** 入口声明：只认行首（可缩进）的 `input: { … }`，注释里提到 input 不会被当成声明 */
function declaredInputs() {
  const text = read(join(APP, "vite.config.ts"));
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
/** 一枚产物 HTML 实际引用到的 assets（脚本 + modulepreload + 样式），按引用图算，不按文件名猜 */
function referencedAssets(htmlAbs) {
  const text = read(htmlAbs);
  const set = new Set();
  for (const m of text.matchAll(/["'(](\/?assets\/[^"')]+)["')]/g)) {
    const target = join(DIST, m[1].replace(/^\/+/, ""));
    if (isFile(target)) set.add(target);
  }
  return [...set];
}

/** 本机层装配面：入口 HTML 原文 + 壳的**渲染结果**（不是源码字符串——面板的锚多数由
 *  模板拼出来，只读源码会测到形制而不是真 DOM；口径同 frame-static.test.mjs 直接 import 源模块） */
function opsSurfaceText() {
  return [read(join(APP, OPS_ENTRY)), OPS_SHELL].join("\n");
}

/** 从壳文本里取挂载点锚（只认 `="id"` 的实形制，散文里提到锚名不算挂上了） */
function mountIds(text) {
  return [...text.matchAll(/data-lh-ops-mount="([^"]+)"/g)].map((m) => m[1]);
}

// ---------------------------------------------------------------- 用例

/**
 * 旧判据（DEC-61 五枚输入）：input 表必须含 index / probe / ops / preview / editor 五键。
 * DEC-83（P2）起 live 的 vite input 只留 index / probe 两键：ops / preview / editor 的入口与产物
 * 正臂随 console-react 批迁往 apps/console；三枚 HTML 源文件仍暂留 apps/live 盘上（本批不搬）。
 */
test("入口装配（DEC-83 换形制）：live 的 vite input 只留 index / probe 两键，ops 孤岛源仍留盘上", () => {
  const inputs = declaredInputs();
  assert.deepEqual(
    Object.keys(inputs).sort(),
    ["index", "probe"],
    `live input 只应有 index / probe 两键（现读键=${Object.keys(inputs).join(",")}）`,
  );
  assert.equal(inputs.index, "index.html", "index 入口没指向独立 HTML 文件");
  assert.equal(inputs.probe, "probe.html", "probe 入口没指向独立 HTML 文件");
  for (const [key, file] of Object.entries(inputs)) {
    assert.ok(isFile(join(APP, file)), `input.${key} 指向的 ${file} 不在盘上`);
    assert.match(file, /\.html$/, `input.${key} 不是 HTML 入口：${file}`);
  }
  for (const legacy of [OPS_ENTRY, "preview.html", EDITOR_ENTRY]) {
    assert.ok(
      isFile(join(APP, legacy)),
      `${legacy} 源文件不应在 P2 前被删（console-react 批才搬）`,
    );
  }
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
 * 各入口模块图规模下限（现读实测，不是猜的）：主页拖着 frame/hud/debug 三层的样式与模块，
 * 探针页刻意笨，预览页与编辑器各有自己的挂载面。下限只为「解析器别什么都没跟到」兜底，
 * 不锁文件名与 hash。
 */
const GRAPH_FLOOR = { "index.html": 8, "probe.html": 4, "preview.html": 8, "editor.html": 6 };

test("上屏 / 预览 / 编辑器入口与可达模块图里 ops 专有节点为 0（T-2.1 判据①）", () => {
  const offenders = [];
  for (const name of [...VIEWER_ENTRIES, EDITOR_ENTRY]) {
    const htmlAbs = join(APP, name);
    offenders.push(...opsMarkHits(read(htmlAbs)).map((h) => `${name} → ${h}`));
    const graph = moduleGraph(htmlAbs);
    assert.equal(
      graph.unresolved.length,
      0,
      `${name} 模块图有 ${graph.unresolved.length} 条跟不到的说明符（${JSON.stringify(
        graph.unresolved.slice(0, 4),
      )}）—— 解析器失血会让「0 命中」变成假绿`,
    );
    assert.ok(
      graph.files.length >= GRAPH_FLOOR[name],
      `从 ${name} 只跟到 ${graph.files.length} 个文件（下限 ${GRAPH_FLOOR[name]}），入口面不像真的被枚举了`,
    );
    for (const f of graph.files) {
      offenders.push(...opsMarkHits(read(f)).map((h) => `${rel(f)} → ${h}`));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `上屏 / 预览 / 编辑器面出现了本机层专有节点：${JSON.stringify(offenders)}`,
  );
});

test("本机层不引用观众可见层的渲染模块：共享令牌、不共享 DOM（DEC-2）", () => {
  const graph = moduleGraph(join(APP, OPS_ENTRY));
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
  ]);
  assert.deepEqual(leak, [], `本机层引用了上屏渲染模块（DOM 不再分区）：${leak.join(",")}`);
  // 反证：同一收集器在越界夹具上必须报出来
  assert.deepEqual(forbiddenModules([join(APP, "src", "hud", "hud.ts")], ["src/hud/"]), [
    "src/hud/hud.ts",
  ]);
});

test("路由面不存在同页切换开关：?mode=ops 一族在源码与产物都 0 命中（T-2.1 判据②）", () => {
  const routingFiles = [
    ...VIEWER_ENTRIES.map((n) => join(APP, n)),
    join(APP, OPS_ENTRY),
    join(APP, EDITOR_ENTRY),
    join(APP, "vite.config.ts"),
    ...walkFiles(join(APP, "src")),
  ];
  const bad = [];
  for (const f of routingFiles) {
    for (const label of switchHits(read(f))) bad.push(`${rel(f)} → ${label}`);
  }
  assert.ok(routingFiles.length >= 10, `路由面只扫了 ${routingFiles.length} 个文件，覆盖面不对`);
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
  assert.deepEqual(badDist, [], `产物里出现了同页切换开关：${JSON.stringify(badDist)}`);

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

test("产物分区（DEC-83 换形制）：dist/live 只有 index / probe 两枚产物，装载资源里无 ops 节点", () => {
  assert.ok(
    distFiles.length >= 4,
    `dist/live 只有 ${distFiles.length} 个文件 —— 先跑 npm run build:live`,
  );
  // 旧判据（五入口时代）：产物里断言 ops.html 单独成页、五枚 HTML 都在场。DEC-83 起 live 只构建
  // index / probe；ops / preview / editor 的产物正臂随 console-react 批迁往 dist/console ——
  // 本仓当前不产出它们，这里**显式断言缺席**（而不是跳过），ops 标记正臂在上一条源码用例里保持。
  for (const legacy of [OPS_ENTRY, "preview.html", EDITOR_ENTRY]) {
    assert.ok(
      !existsSync(join(DIST, legacy)),
      `dist/live 不应再产出 ${legacy}（归 apps/console，console-react 批）`,
    );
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
  "persist",
  "control",
  "log",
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
  // 反证（收集器不恒真）：缺 persist 的夹具必须报缺，散文里提到锚名不算挂上
  const stripped = text.replace(/data-lh-ops-mount="persist"/, "data-lh-ops-mount");
  assert.deepEqual(
    OPS_MOUNTS.filter((id) => !mountIds(stripped).includes(id)),
    ["persist"],
  );
});

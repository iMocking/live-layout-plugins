/**
 * Node 并行开发载体的分层机检（DEC-109 / docs/02「网关按 DDD 四层组织」）
 *
 * 只看 `apps/gateway/src/**.ts` 的**本地依赖方向**，四条规则：
 *
 *   R1 目录形制  顶层只允许 `main.ts`（组合根）、`index.ts`（门面 barrel）与四枚层目录；
 *   R2 依赖方向  允许矩阵见 `LAYER_ALLOWED`——反向（内层引外层）当场判红；
 *   R3 内层无 IO `domain/**` 与 `application/**` 不许 import `node:*` / `ws` / `yaml`，
 *              即「用例与领域不碰适配器」，读盘与监听只在 infrastructure / interfaces；
 *   R4 无循环  本地模块图不许有环（拆 `server.ts` 时最容易造出来的东西）。
 *
 * 三条**刻意没管**的面，别把这条闸门读成「DDD 已纯熟」：
 *   ① 允许 `application → infrastructure`（`application/session/hub.ts` 用 `GatewayLogger`、用例层用 `persist`），
 *      因为载体不为此引 port 抽象——Go 侧是一个 `internal/transport` 包，套上端口/适配器
 *      会让对账表失去可读性（DEC-109 的「代价」段记了这条）；
 *   ② 不管命名与类内职责（那是评审面，不是机检面）；
 *   ③ 不管 `packages/shared` 的依赖（跨包只按 `@soforge/live-layout-shared/*` 子路径引，
 *      分层与它无关）。
 *
 * 注释在匹配前剥掉：仓库扫描是纯文本匹配，`docs` 里那句「from "./x.js"」的示例不该判红。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { REPO_ROOT } from "./repo.mjs";

export const GATEWAY_SRC = join(REPO_ROOT, "apps", "gateway", "src");
export const LAYERS = ["domain", "application", "infrastructure", "interfaces"];

/** 允许方向：键 = 所在层，值 = 允许 import 的层（`"*"` = 不限，属装配层） */
const LAYER_ALLOWED = {
  domain: new Set(["domain"]),
  application: new Set(["domain", "application", "infrastructure"]),
  infrastructure: new Set(["domain", "infrastructure"]),
  interfaces: new Set(["*"]),
  root: new Set(["*"]),
};

/** 内层禁止的适配器依赖（R3） */
const INNER_IO = /^(?:node:|ws$|yaml$)/;

function listTs(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) listTs(abs, base, out);
    else if (name.endsWith(".ts")) out.push(abs);
  }
  return out;
}

/** 剥块注释与行注释（保留行结构，行号仍可报） */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ""))
    .replace(/(^|[\s;({])\/\/[^\n]*/g, "$1");
}

function specifiers(text) {
  const out = [];
  const re = /(?:\bfrom|\bimport)\s*["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(text)) !== null) out.push({ spec: m[1], at: m.index });
  return out;
}

/** 相对说明符解析成 `src` 内的 posix 相对路径（`../a/b.js` → `a/b.ts` 的键） */
function resolveLocal(fromRel, spec) {
  const merged = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  return merged.replace(/\.js$/, ".ts");
}

function layerOf(rel) {
  const top = rel.split("/")[0];
  if (LAYERS.includes(top)) return rel.split("/").length === 1 ? "root" : top;
  return rel.includes("/") ? "root" : "root";
}

export function gatewayLayerFindings(srcDir = GATEWAY_SRC) {
  const failures = [];
  if (!existsSync(srcDir)) {
    return { failures: [`目录不存在：${srcDir}（载体被搬走？闸门不能空转）`], files: 0, edges: 0 };
  }
  const files = listTs(srcDir).map((abs) => ({
    abs,
    rel: abs
      .slice(srcDir.length + 1)
      .split(sep)
      .join("/"),
  }));
  if (files.length === 0) {
    return { failures: [`${srcDir} 下一枚 .ts 都没读到，扫描面为空不可信`], files: 0, edges: 0 };
  }

  /* R1 目录形制 */
  for (const name of readdirSync(srcDir)) {
    const abs = join(srcDir, name);
    const isDir = statSync(abs).isDirectory();
    if (isDir) {
      if (!LAYERS.includes(name)) failures.push(`R1 目录形制：顶层多了目录 ${name}/`);
      continue;
    }
    if (!name.endsWith(".ts")) {
      failures.push(`R1 目录形制：顶层多了非源码文件 ${name}`);
      continue;
    }
    if (name !== "main.ts" && name !== "index.ts") {
      failures.push(
        `R1 目录形制：${name} 应在四层之一里面（组合根只留 main.ts，门面只留 index.ts）`,
      );
    }
  }

  /* R2 / R3 + 建图 */
  const graph = new Map();
  let edges = 0;
  for (const { abs, rel } of files) {
    const text = stripComments(readFileSync(abs, "utf8"));
    const fromLayer = layerOf(rel);
    const deps = [];
    for (const { spec, at } of specifiers(text)) {
      const line = text.slice(0, at).split("\n").length;
      if (!spec.startsWith(".")) {
        if ((fromLayer === "domain" || fromLayer === "application") && INNER_IO.test(spec)) {
          failures.push(
            `R3 内层引适配器：${rel}:${line} import "${spec}"（domain / application 不许碰 node / ws / yaml）`,
          );
        }
        continue;
      }
      const target = resolveLocal(rel, spec);
      const toLayer = target.startsWith("..") ? "outside" : layerOf(target);
      deps.push(target);
      edges += 1;
      if (toLayer === "outside") {
        failures.push(`R1 目录形制：${rel}:${line} 引到 src 之外（"${spec}"）`);
        continue;
      }
      if (!existsSync(join(srcDir, target))) {
        failures.push(`R1 目录形制：${rel}:${line} 指向不存在的模块 ${target}`);
        continue;
      }
      const allowed = LAYER_ALLOWED[fromLayer];
      if (!allowed.has("*") && !allowed.has(toLayer)) {
        failures.push(
          `R2 依赖方向：${rel}:${line} 由 ${fromLayer} 引 ${toLayer}（${target}）——内层不许依赖外层`,
        );
      }
    }
    graph.set(rel, deps);
  }

  /* R4 无环（DFS，报出第一个环的完整路径） */
  const state = new Map();
  const stack = [];
  const walk = (node) => {
    if (state.get(node) === "done") return;
    if (state.get(node) === "open") {
      const at = stack.indexOf(node);
      failures.push(`R4 循环依赖：${[...stack.slice(at), node].join(" → ")}`);
      return;
    }
    state.set(node, "open");
    stack.push(node);
    for (const dep of graph.get(node) ?? []) if (graph.has(dep)) walk(dep);
    stack.pop();
    state.set(node, "done");
  };
  for (const node of graph.keys()) walk(node);

  return { failures, files: files.length, edges };
}

/* ---------------- DEC-109 的 TS ↔ Go 对账表 ---------------- */

/**
 * 对账表本身也是承重面：表里写明的路径若与磁盘脱节，「按表去 Go 侧同改」这条纪律就失效。
 * 这条检查只判三件事——① DEC-109 条目存在、表体非空；② 表里第 1 列列出的每个 TS 路径
 * 在盘上真实存在，且**恰好覆盖** `apps/gateway/src` 下的全部 `.ts`（漏登记与登记了已删掉
 * 的件都判红）；③ 第 2 列里形如 `internal/x/y.go` 的 Go 路径在盘上真实存在。
 *
 * 第 2 列允许写「无对位」这类散文（Node 侧的载体专用件在 Go 里没有对应物），所以只有
 * 含 `/` 且以 `.go` / `.ts` 结尾、或以 `/` 结尾的反引号片段才当路径校验。第 3 列是判据
 * 出处的散文与符号名，整列不校验。
 */
export const MAP_HEADING = /^###\s+DEC-109\b/m;
export const DOCS_TECH = join(REPO_ROOT, "docs", "02-技术方案.md");

/** 拆 markdown 表格行（`\|` 是单元格内的字面竖线，不当分隔符） */
function tableCells(line) {
  return line
    .split(/(?<!\\)\|/)
    .slice(1, -1)
    .map((cell) => cell.trim());
}

function pathTokens(cell) {
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
}

function isPathLike(token) {
  return /(?:[/\\][^\s`]*\.(?:go|ts)$)|\/$/.test(token);
}

export function gatewayMapFindings(docsFile = DOCS_TECH, srcDir = GATEWAY_SRC) {
  const failures = [];
  if (!existsSync(docsFile)) {
    return { failures: [`对账表所在的文件不存在：${docsFile}`], rows: 0, files: 0 };
  }
  const text = readFileSync(docsFile, "utf8");
  const heading = text.match(MAP_HEADING);
  if (!heading) {
    return {
      failures: [`${docsFile.replace(REPO_ROOT + "/", "")} 里读不到「### DEC-109」条目标题`],
      rows: 0,
      files: 0,
    };
  }
  const rest = text.slice(heading.index + heading[0].length);
  const nextHeading = rest.match(/^#{2,3}\s/m);
  const block = nextHeading ? rest.slice(0, nextHeading.index) : rest;

  const listed = new Set();
  let rows = 0;
  for (const rawLine of block.split(/\r?\n/)) {
    /** 表体写在列表项里会带两格缩进，解析按去掉缩进的形状走 */
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = tableCells(line);
    if (cells.length < 2) continue;
    const tsTokens = pathTokens(cells[0]).filter((t) => t.startsWith("apps/gateway/src/"));
    if (tsTokens.length === 0) continue; // 表头与散文行
    rows += 1;
    if (tsTokens.length > 1) {
      failures.push(`对账表第 ${rows} 行的 TS 列写了 ${tsTokens.length} 枚路径，一行应当只有一枚`);
    }
    for (const ts of tsTokens) {
      listed.add(ts);
      if (!existsSync(join(REPO_ROOT, ts))) {
        failures.push(`对账表列出的 TS 路径在盘上不存在：${ts}`);
      }
    }
    for (const go of pathTokens(cells[1]).filter(isPathLike)) {
      if (!existsSync(join(REPO_ROOT, go))) {
        failures.push(`对账表第 ${rows} 行（${tsTokens[0]}）指向的 Go 路径不存在：${go}`);
      }
    }
  }
  if (rows === 0) {
    failures.push(
      `${docsFile.replace(REPO_ROOT + "/", "")} 的 DEC-109 条目里没有一行对账表（空面不可信）`,
    );
  }

  const onDisk = listTs(srcDir).map((abs) => {
    const rel = abs
      .slice(srcDir.length + 1)
      .split(sep)
      .join("/");
    return `apps/gateway/src/${rel}`;
  });
  if (onDisk.length === 0) {
    failures.push(`${srcDir} 下一枚 .ts 都没读到，对账表无法核对覆盖`);
  }
  for (const p of onDisk) {
    if (!listed.has(p)) failures.push(`对账表漏登记载体现有的件：${p}`);
  }
  if (rows > 0 && rows < onDisk.length) {
    failures.push(`对账表 ${rows} 行少于载体 ${onDisk.length} 枚件——按行登记，不要合并`);
  }
  return { failures, rows, files: onDisk.length };
}

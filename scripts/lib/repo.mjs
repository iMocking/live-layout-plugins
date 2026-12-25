/**
 * 仓库文件遍历（只给脚本与测试用）
 *
 * Windows 注意：Git Bash 的 sed/grep/cat 会把 CRLF 误读成 LF，所以字节级判定一律走 Node 的
 * readFileSync；本模块统一用 Node 读文件并把路径规范化为正斜杠。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 不进入遍历的目录 */
export const SKIP_DIRS = new Set(["node_modules", ".git", ".qoder", "coverage", ".pnpm"]);

/** 不做内容扫描的文件（锁文件里全是哈希，与「零秘密」无关，改用文件名断言） */
export const SKIP_FILES = new Set(["package-lock.json", "go.sum"]);

/**
 * 构建产物（`npm run build` / `vite build` 派生）——**负向文本扫描的事实来源不包括它们**。
 *
 * 为什么要在扫描面里显式排除：规则表与配置/密钥模块一旦被打包进 `dist/live`，
 * `scripts/lint.mjs` 就会扫到「规则自己的定义」，出现「只有删掉规则才能过闸」的自污染；
 * 产物可随 `npm run build` 任意重建，也不是可修复的作者意图。产物本身该由专门的
 * **纯净性断言**（test/bundle-purity.test.mjs 直接读 dist 的字节，禁止 token 出现）把关。
 *
 * 排除集合与 `.gitignore` / `.prettierignore` 对 `dist/` 的处理保持一致：
 *   - 根级 `dist/**`          （**2026-12-15 起的主落点**：dist/live、dist/gateway 都在这儿）
 *   - `apps/<app>/dist/**`    （旧落点，保留是为了防「谁把 outDir 改回去」时静默漏扫，不是豁免）
 *   - `packages/<pkg>/dist/**`（shared 的编译产物，原地不动：exports 目标不能写 `../`）
 *   - `node_modules/**`       （已在 SKIP_DIRS 中，遍历阶段就跳，这里保留同样的语义）
 *   - `internal/webfs/pack/**`（内嵌前端的暂存面：`dist/live` / `dist/console` 的**逐字节拷贝**，
 *     由 `node scripts/build-go.mjs` 拷入、整目录 gitignore。字节的主人始终是 vite，扫它等于
 *     把已排除的两棵产物树再扫一遍——2026-12-24 现读：拷入后按源码面扫会得到房间号形制 358 处、
 *     高熵串 15 处、常驻动画 2 处、硬编码色 131 处，全是产物的既有形状，不是可修复的作者意图。
 *     该面的纯净性仍由 test/bundle-purity.test.mjs 读 `dist/` 原树把关，暂存面与源树的件数对账
 *     在 build-go.mjs 里（`packFileCount` vs `sourceFileCount`）。包自身的源码 `internal/webfs/*.go`
 *     不在此列，照旧进扫描面。）
 *   - `build/**`              （打包暂存与反向臂仿件：`scripts/release-pack.cjs` 的 `build/pkg-stage/**`
 *     与 `build/rpack-arms/**`，`.gitignore:5` 整目录判忽略。前者是 dist 的再拷贝，后者是**刻意注坏的
 *     仿件**——两者都不是可修复的作者意图，按源码面扫会让一次 `dist:desktop` 之后的 `npm run lint` 恒红。）
 * 每一条都是**排除**，加一条不减一条；判定函数 `isBuildOutput` 未改。
 */
const BUILD_OUTPUT_PATTERNS = [
  /^apps\/[^/]+\/dist\//,
  /^packages\/[^/]+\/dist\//,
  /^dist\//,
  /^node_modules\//,
  /^internal\/webfs\/pack\//,
  // 打包暂存与反向臂仿件（`scripts/release-pack.cjs` 写 `build/pkg-stage/**`、`build/rpack-arms/**`）：
  // `.gitignore:5` 已整目录判忽略，里面是 dist 的逐字节拷贝**与刻意注坏的仿件**——按源码面扫它，
  // 一次 `dist:desktop` 之后 `npm run lint` 会恒红，而唯一「修法」是删掉打包中间件或给闸门加豁免位。
  /^build\//,
];

/** rel 为相对仓库根的正斜杠路径 */
export function isBuildOutput(rel) {
  const posix = toPosix(rel);
  return BUILD_OUTPUT_PATTERNS.some((re) => re.test(posix));
}

/**
 * 本机专用路径（`.gitignore` 里明确不入库的那几类）——**不进扫描面**。
 *
 * 真实配置 / 密钥 / 名单（内联在 config.local.yaml）/ 落盘数据 / 日志本来就是给本机用的：它们被 `.gitignore` 排除在仓库之外，
 * 却仍躺在工作树里。扫描器若把它们算进「源码面」，一份本机 `config/config.local.yaml` 就会让
 * `npm run lint:repo` 判红（命中 `room-id-literal` / `secret-shaped-literal` / `high-entropy-token`），
 * 而唯一的「修复」只能是删掉本机真实数据，或者给闸门加豁免位。所以这里按 `.gitignore` 的同一组
 * 命名规则先把它们分出去：`*.local.json|jsonc|yaml|bak`、`*.log`，以及 `data/`、`logs/`、`.vite/`、
 * `.idea/`、`.vscode/` 目录。跟踪面里误提交了真值仍会被扫红——这条排除只管本机命名的那一类。
 */
export const LOCAL_ONLY_DIRS = new Set(["data", "logs", ".vite", ".idea", ".vscode"]);
export const LOCAL_ONLY_FILE_PATTERNS = [
  /\.local\.json$/,
  /\.local\.jsonc$/,
  /\.local\.yaml$/,
  /\.local\.bak$/,
  /\.log$/,
];

/** rel 为相对仓库根的正斜杠路径 */
export function isLocalOnly(rel) {
  const parts = toPosix(rel).split("/");
  if (parts.some((part) => LOCAL_ONLY_DIRS.has(part))) return true;
  const base = parts[parts.length - 1];
  return LOCAL_ONLY_FILE_PATTERNS.some((re) => re.test(base));
}

const TEXT_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".md",
  ".css",
  ".html",
  ".txt",
  ".yaml",
  ".yml",
  // Go 网关（cmd/ 与 internal/）—— 不进这张表，「仓内不出现真房间号 / 凭据形态」这条
  // REQ-1 / REQ-21 的不变量就只管一半语言（docs/design/go-gateway-migration.md §5 项 5）。
  ".go",
]);
/**
 * `go.mod` / `go.work` 这类文件按 `listFiles` 的扩展名推导会算成 `.mod` / `.work`：
 * 把 `.mod` 整族放进来会连带吸进别的东西，所以按**文件名**收，且 `go.sum` 走上面的
 * SKIP_FILES（锁文件全是 h1: 摘要，逐条撞 high-entropy-token，与 package-lock 同处理）。
 */
const MODULE_TEXT_NAMES = new Set(["go.mod", "go.work"]);
const DOT_TEXT = new Set([".gitignore", ".editorconfig", ".prettierrc", ".prettierignore"]);

export function toPosix(p) {
  return p.split("\\").join("/");
}

export function listFiles(root = REPO_ROOT) {
  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = toPosix(relative(root, abs));
      if (SKIP_FILES.has(rel.split("/").pop())) continue;
      const dotfile = entry.name.startsWith(".") && !entry.name.slice(1).includes(".");
      const ext = entry.name.includes(".") ? `.${entry.name.split(".").pop()}` : "";
      if (
        TEXT_EXT.has(ext) ||
        MODULE_TEXT_NAMES.has(entry.name) ||
        DOT_TEXT.has(entry.name) ||
        dotfile
      )
        out.push({ rel, abs });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** 文本文件头若干字节（用于 BOM 判定） */
export function readBytes(abs) {
  return readFileSync(abs);
}

export function readText(abs) {
  return readFileSync(abs, "utf8");
}

export function isBinary(buf) {
  const n = Math.min(buf.length, 512);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

export function hasBom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

export function fileExists(rel, root = REPO_ROOT) {
  try {
    return statSync(join(root, rel)).isFile();
  } catch {
    return false;
  }
}

/**
 * 扫描执行器：把 packages/shared 里的规则表应用到仓库文件（或内存字符串）。
 *
 * 规则数据在 `@soforge/live-layout-shared/dev`（scan-rules.ts），这样 `npm run lint:repo`、
 * test/*.test.mjs 以及将来的 npm run audit:bundle（T-4.2）共用同一张表。
 * 走 `dev` 入口而不是主入口：规则表是开发工具数据，绝不能被观众可见层产物引用。
 */
import {
  GENERATED_MARKER,
  SCAN_RULES,
  lineMatches,
  matchesScope,
} from "@soforge/live-layout-shared/dev";
import {
  REPO_ROOT,
  isBuildOutput,
  isLocalOnly,
  listFiles,
  readBytes,
  isBinary,
  readText,
} from "./repo.mjs";

const MANIFESTS = new Set([
  "package.json",
  "tsconfig.json",
  "tsconfig.base.json",
  ".gitignore",
  ".editorconfig",
  ".prettierrc.json",
  ".prettierignore",
  // Go 模块清单也是依赖清单：伪版本号（v0.0.0-<日期>-<提交哈希>）会撞 high-entropy-token，
  // 与 go.sum 摘要同因；归 manifest 后仍受 room-id-literal / secret-shaped-literal 扫描。
  "go.mod",
  "go.work",
]);

/**
 * 浏览器实现面前缀（ScanScope 的 `browser` 档）。
 *
 * 为什么按「运行环境」再分一档，而不是给网关加 exemptFiles：`set` 与 `Interval` 相邻拼出的那个
 * 定时器调用形，其语义是「上屏面不许有常驻循环」，Node 侧的心跳定时器是合法实现。用豁免前缀表达等于
 * 给某个目录开口子（口子一旦埋下，服务 0 命中时它也不会响）；分档则是把规则的**适用面**
 * 写清楚：`scopes: ["browser"]` 的规则只会在下面的前缀数组上运行（apps/live/src/**、
 * apps/console/src/** 与 packages/stage/src/**；P3 起 console 三页孤岛也属浏览器实现面）。
 *
 * 刻意不含 `apps/live/test/**`、`apps/console/test/**` 与 `packages/stage/test/**`：那边的静态
 * 闸门自带反例弹药（拼串的 `set` + `Interval`），把测试目录算进浏览器面会让仓库 lint 与局部
 * 闸门互相判红。也不含 apps/live/*.html 入口：overlay 侧的 lint-scan.test.mjs 用 implFiles()
 * 把 vite input 声明的全部 HTML 入口算进自己的扫描面（入口清单从配置提取，新增入口不会漏）。
 */
export const BROWSER_SURFACE_PREFIXES = Object.freeze([
  "apps/live/src/",
  "apps/console/src/",
  "packages/stage/src/",
]);

/** rel 为相对仓库根的正斜杠路径 */
export function isBrowserSurface(rel) {
  return BROWSER_SURFACE_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

/** 文件属于哪些作用域（一个文件可能同时是 source 与 generated） */
export function scopesOf(rel, text) {
  const base = rel.split("/").pop();
  const scopes = [];
  if (rel.startsWith("docs/")) scopes.push("doc");
  else if (rel.includes("/dist/")) scopes.push("dist");
  else if (rel.startsWith("config/")) scopes.push("config");
  else if (MANIFESTS.has(base)) scopes.push("manifest");
  else scopes.push("source");
  // 附加档：不参与上面的互斥分组（浏览器实现面同样是 source）
  if (isBrowserSurface(rel)) scopes.push("browser");
  if (text.slice(0, 400).includes(GENERATED_MARKER)) scopes.push("generated");
  return scopes;
}

/**
 * 命中内容本身属于敏感形态的规则：回显只留遮蔽标记，不打印原文（REQ-34 / REQ-21）。
 * `lineMatches` 交出的捕获值对这三条来说就是疑似真值（密钥 / 长随机串 / 房间号），
 * 打印前 24 字符等于把本机刚犯的那次泄露再抄进终端与 CI 日志。
 */
const MASKED_EXCERPT_RULES = new Set([
  "room-id-literal",
  "secret-shaped-literal",
  "high-entropy-token",
]);
const EXCERPT_LIMIT = 24;

function excerptOf(ruleId, excerpt) {
  const raw = String(excerpt);
  if (MASKED_EXCERPT_RULES.has(ruleId)) return `[已遮蔽 ${raw.length} 字符]`;
  return raw.slice(0, EXCERPT_LIMIT);
}

/**
 * 扫描一段文本。rules 可过滤；返回 [{ ruleId, line, excerpt, hint, file? }]
 */
export function scanText(text, { scopes = ["source"], file = "<inline>" } = {}) {
  const hits = [];
  const lines = text.split("\n");
  for (const rule of SCAN_RULES) {
    if (!rule.scopes.some((s) => scopes.includes(s))) continue;
    if ((rule.exemptFiles ?? []).some((prefix) => file === prefix || file.startsWith(prefix)))
      continue;
    for (let i = 0; i < lines.length; i += 1) {
      const matched = lineMatches(rule, lines[i]);
      for (const excerpt of matched) {
        hits.push({
          ruleId: rule.id,
          file,
          line: i + 1,
          // 只回显有限长度，疑似密钥族还要遮蔽（REQ-34）
          excerpt: excerptOf(rule.id, excerpt),
          hint: rule.hint,
        });
      }
    }
  }
  return hits;
}

/**
 * 扫描整个仓库的文本文件。
 *
 * **文本扫描的事实来源是「作者手写的源码面」，不是构建产物。**
 * `dist/`（仓库根的 overlay / gateway 产物）与 `packages/<pkg>/dist` 是 `npm run build` 派生出来的东西，随时可重建，
 * 也不承载可修复的作者意图。把它们纳入扫描面有两个害处：
 *   1. 自污染 —— 规则表被 Vite 内联进浏览器产物后，负向规则会扫到「自己的定义」，
 *      于是这条规则只能靠删掉它自己（或删产物）才过，等于不是规则（DEFECT 1）；
 *   2. 假信号 —— 产物漂移应由「产物纯净性」断言（禁止 token）负责，不该混进源码负向扫描。
 * 所以这里**默认排除构建产物**：`isBuildOutput` 显式判定 `apps/*\/dist`、`packages/*\/dist`、
 * 根级 `dist/`；`node_modules` 与 `package-lock.json` 已在 repo.mjs 的遍历阶段跳过。
 * 产物纯净性由 test/bundle-purity.test.mjs 直接读 dist 断言（DEFECT 2）。
 *
 * `excluded` 记录被排除的构建产物，`skippedLocal` 记录被跳过的本机忽略文件（`isLocalOnly`：
 * `*.local.json|jsonc|yaml|txt|bak` / `*.log` 与 `data/`、`logs/` 等目录），`scanned` 是**真正被扫到的
 * 文件**，供调用方打印数量，让「一次静默的空扫描」无法蒙混过关。
 */
export function scanRepo({ root = REPO_ROOT, skip = () => false } = {}) {
  const findings = [];
  const scanned = [];
  const excluded = [];
  const skippedLocal = [];
  for (const { rel, abs } of listFiles(root)) {
    if (isBuildOutput(rel)) {
      excluded.push(rel);
      continue;
    }
    if (isLocalOnly(rel)) {
      skippedLocal.push(rel);
      continue;
    }
    if (skip(rel)) continue;
    const buf = readBytes(abs);
    if (isBinary(buf)) continue;
    const text = readText(abs);
    const scopes = scopesOf(rel, text);
    scanned.push({ rel, scopes, bytes: buf.length });
    for (const hit of scanText(text, { scopes, file: rel })) findings.push(hit);
  }
  return { findings, scanned, excluded, skippedLocal };
}

export function ruleById(id) {
  return SCAN_RULES.find((r) => r.id === id);
}

export function formatHit(hit) {
  return `${hit.file}:${hit.line} [${hit.ruleId}] ${hit.excerpt} → ${hit.hint}`;
}

export { matchesScope };

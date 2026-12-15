/**
 * 扫描执行器：把 packages/shared 里的规则表应用到仓库文件（或内存字符串）。
 *
 * 规则数据在 `@live-layout/shared/dev`（scan-rules.ts），这样 `npm run lint:repo`、
 * test/*.test.mjs 以及将来的 npm run audit:bundle（T-4.2）共用同一张表。
 * 走 `dev` 入口而不是主入口：规则表是开发工具数据，绝不能被观众可见层产物引用。
 */
import { GENERATED_MARKER, SCAN_RULES, lineMatches, matchesScope } from "@live-layout/shared/dev";
import { REPO_ROOT, isBuildOutput, listFiles, readBytes, isBinary, readText } from "./repo.mjs";

const MANIFESTS = new Set([
  "package.json",
  "tsconfig.json",
  "tsconfig.base.json",
  ".gitignore",
  ".editorconfig",
  ".prettierrc.json",
  ".prettierignore",
]);

/** 文件属于哪些作用域（一个文件可能同时是 source 与 generated） */
export function scopesOf(rel, text) {
  const base = rel.split("/").pop();
  const scopes = [];
  if (rel.startsWith("docs/")) scopes.push("doc");
  else if (rel.includes("/dist/")) scopes.push("dist");
  else if (rel.startsWith("config/")) scopes.push("config");
  else if (MANIFESTS.has(base)) scopes.push("manifest");
  else scopes.push("source");
  if (text.slice(0, 400).includes(GENERATED_MARKER)) scopes.push("generated");
  return scopes;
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
          // 只回显有限长度，避免把疑似密钥原文整行打印到日志里（REQ-34）
          excerpt: String(excerpt).slice(0, 24),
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
 * `apps/<app>/dist`、`packages/<pkg>/dist` 是 `npm run build` 派生出来的东西，随时可重建，
 * 也不承载可修复的作者意图。把它们纳入扫描面有两个害处：
 *   1. 自污染 —— 规则表被 Vite 内联进浏览器产物后，负向规则会扫到「自己的定义」，
 *      于是这条规则只能靠删掉它自己（或删产物）才过，等于不是规则（DEFECT 1）；
 *   2. 假信号 —— 产物漂移应由「产物纯净性」断言（禁止 token）负责，不该混进源码负向扫描。
 * 所以这里**默认排除构建产物**：`isBuildOutput` 显式判定 `apps/*\/dist`、`packages/*\/dist`、
 * 根级 `dist/`；`node_modules` 与 `package-lock.json` 已在 repo.mjs 的遍历阶段跳过。
 * 产物纯净性由 test/bundle-purity.test.mjs 直接读 dist 断言（DEFECT 2）。
 *
 * `excluded` 记录被排除的构建产物，`scanned` 是**真正被扫到的文件**，供调用方打印数量，
 * 让「一次静默的空扫描」无法蒙混过关。
 */
export function scanRepo({ root = REPO_ROOT, skip = () => false } = {}) {
  const findings = [];
  const scanned = [];
  const excluded = [];
  for (const { rel, abs } of listFiles(root)) {
    if (isBuildOutput(rel)) {
      excluded.push(rel);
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
  return { findings, scanned, excluded };
}

export function ruleById(id) {
  return SCAN_RULES.find((r) => r.id === id);
}

export function formatHit(hit) {
  return `${hit.file}:${hit.line} [${hit.ruleId}] ${hit.excerpt} → ${hit.hint}`;
}

export { matchesScope };

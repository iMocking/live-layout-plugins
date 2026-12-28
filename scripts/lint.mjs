#!/usr/bin/env node
/**
 * 仓库扫描（T-0.2 / T-0.4 的负向验收）
 *
 * 把 `@soforge/live-layout-shared/dev` 的规则表应用到仓库里所有**手写的文本源码**，逐条给出
 * 可读的 PASS / FAIL 与下一步动作。这是「颜色单一来源」「无硬编码房间号」「无常驻动画」
 * 「无竖屏实现」「安装路径不引用 pnpm」的可执行证据（docs/04 A-01 / A-08 / A-09）。
 *
 * 扫描面 = 源码面。构建产物（仓库根 `dist/`、`packages/<pkg>/dist`）由 scripts/lib/scan.mjs 的
 * scanRepo 默认排除，`.gitignore` 的本机忽略文件（`isLocalOnly`）也跳过，理由见那里的注释
 * （规则表被内联进产物会自污染；本机真实密钥 / 名单 / 数据不该让闸门判红）。
 *
 *   npm run lint          = prettier --check + 本脚本
 *   node scripts/lint.mjs 单独跑
 */
import { COLOR_LITERAL_ALLOW, SCAN_RULES, colorLiteralHits } from "@soforge/live-layout-shared/dev";
import {
  REPO_ROOT,
  isBuildOutput,
  isLocalOnly,
  listFiles,
  readBytes,
  isBinary,
  readText,
} from "./lib/repo.mjs";
import { scanRepo } from "./lib/scan.mjs";
import { gatewayLayerFindings, gatewayMapFindings } from "./lib/gateway-layers.mjs";

const MAX_EXAMPLES = 6;

/** 颜色审计只看源码与配置；产物（dist/）由 npm run gen 派生，另有漂移测试兜底 */
function colorFindings() {
  const out = [];
  for (const { rel, abs } of listFiles()) {
    if (isBuildOutput(rel) || isLocalOnly(rel)) continue;
    if (!/\.(?:ts|tsx|mjs|cjs|js|css|html|json)$/.test(rel)) continue;
    const buf = readBytes(abs);
    if (isBinary(buf)) continue;
    out.push(...colorLiteralHits(rel, readText(abs)));
  }
  return out;
}

function printFindings(lines, ruleId, findings) {
  const shown = findings.slice(0, MAX_EXAMPLES);
  for (const f of shown) lines.push(`         ${f.file}:${f.line}  ${f.excerpt}`);
  if (findings.length > shown.length) {
    lines.push(`         …另有 ${findings.length - shown.length} 处（同规则 ${ruleId}）`);
  }
}

function main() {
  const lines = [];
  let failed = 0;
  /** 检查条数**自己数**（规则表 + 本文件里手写的几块），不写死常量——写死的数会随批次过期 */
  let checks = SCAN_RULES.length;
  const { findings, scanned, excluded, skippedLocal } = scanRepo();

  lines.push("仓库扫描 scripts/lint.mjs");
  // **打印真正扫到的文件数**：一次静默的空扫描（0 文件）绝不能被误读为「全绿」。
  lines.push(
    `  源码面扫描 ${scanned.length} 个文本文件；已排除构建产物 ${excluded.length} 个（仓库根 dist/、packages/<pkg>/dist、node_modules）；跳过本机忽略文件 ${skippedLocal.length} 个`,
  );
  lines.push(`  规则 ${SCAN_RULES.length} 条`);
  if (scanned.length === 0) {
    failed += 1;
    lines.push(
      "  [FAIL] 扫描面为空 —— 规则不会有任何命中，结果不可信，检查 scripts/lib/repo.mjs 的遍历",
    );
  }
  lines.push("");

  for (const rule of SCAN_RULES) {
    const hits = findings.filter((f) => f.ruleId === rule.id);
    if (hits.length === 0) {
      lines.push(`  [PASS] ${rule.id} — ${rule.title}（${rule.trace}）`);
      continue;
    }
    failed += 1;
    lines.push(`  [FAIL] ${rule.id} — ${rule.title}：${hits.length} 处（${rule.trace}）`);
    printFindings(lines, rule.id, hits);
    lines.push(`         下一步：${rule.hint}`);
  }

  const colorHits = colorFindings();
  checks += 1;
  if (colorHits.length === 0) {
    lines.push(
      `  [PASS] color-single-source — 色值字面量只出现在 ${COLOR_LITERAL_ALLOW.join(" 与 ")}（REQ-4）`,
    );
  } else {
    failed += 1;
    lines.push(`  [FAIL] color-single-source — 第二处硬编码颜色：${colorHits.length} 处（REQ-4）`);
    printFindings(lines, "color-single-source", colorHits);
    lines.push(
      "         下一步：把该值补进 packages/shared/src/tokens.ts 的令牌，再 npm run gen 生成 CSS 变量引用。",
    );
  }

  /*
   * Node 并行开发载体的分层闸门（DEC-109）。规则与「刻意没管的面」写在 scripts/lib/
   * gateway-layers.mjs 的文件头——那里也写明了为什么允许 application 直接引
   * infrastructure 的门面（载体不为此引 port 抽象）。
   */
  const layers = gatewayLayerFindings();
  checks += 1;
  if (layers.failures.length === 0) {
    lines.push(
      `  [PASS] gateway-ddd-layers — 网关四层目录形制、依赖方向、内层无 IO、无循环（${layers.files} 件、${layers.edges} 条本地依赖边）`,
    );
  } else {
    failed += 1;
    lines.push(`  [FAIL] gateway-ddd-layers — 分层违规 ${layers.failures.length} 处（DEC-109）`);
    for (const failure of layers.failures.slice(0, MAX_EXAMPLES)) {
      lines.push(`         ${failure}`);
    }
    if (layers.failures.length > MAX_EXAMPLES) {
      lines.push(
        `         …另有 ${layers.failures.length - MAX_EXAMPLES} 处（同规则 gateway-ddd-layers）`,
      );
    }
    lines.push(
      "         下一步：把文件搬回允许的层，或按 docs/02 DEC-109 的矩阵改依赖方向；不要把闸门放宽。",
    );
  }

  /*
   * DEC-109 的 TS ↔ Go 对账表承重检查：表里写明的路径要与磁盘与件数同时对得上，否则
   * 「按表去 Go 侧同改」这条纪律会因为表过期而静默失效。判据三条写在 gateway-layers.mjs
   * 的 `gatewayMapFindings` 文件头。
   */
  const map = gatewayMapFindings();
  checks += 1;
  if (map.failures.length === 0) {
    lines.push(
      `  [PASS] gateway-ddd-map — DEC-109 对账表的 TS 路径与件数对得上现盘（${map.rows} 行 / ${map.files} 件）`,
    );
  } else {
    failed += 1;
    lines.push(`  [FAIL] gateway-ddd-map — 对账表与现盘脱节 ${map.failures.length} 处（DEC-109）`);
    for (const failure of map.failures.slice(0, MAX_EXAMPLES)) {
      lines.push(`         ${failure}`);
    }
    if (map.failures.length > MAX_EXAMPLES) {
      lines.push(
        `         …另有 ${map.failures.length - MAX_EXAMPLES} 处（同规则 gateway-ddd-map）`,
      );
    }
    lines.push(
      "         下一步：按现盘补/删 docs/02 DEC-109 表里的行；改代码结构就要同批改表，不要删表让闸门变绿。",
    );
  }

  lines.push("");
  if (failed === 0) {
    console.log(lines.join("\n"));
    console.log(`结果：全部通过（${checks} 条检查）`);
    return 0;
  }
  console.log(lines.join("\n"));
  console.log(`结果：${failed} 条检查失败。逐条按「下一步」修复后重跑 npm run lint。`);
  return 1;
}

process.exitCode = main();

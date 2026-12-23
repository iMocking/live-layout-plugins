/**
 * 派生文件生成器（T-0.2 / T-0.4）
 *
 * 令牌 → overlay 的 CSS 自定义属性；配置字段表 + 密钥占位 → 入库模板 config/config.yaml（YAML）；
 * 契约面 → 跨语言契约件（TS 与 Go 两份实现的共同 oracle，docs/design/go-gateway-migration.md §6）。
 * 单一来源都在 `packages/shared/src`（契约件的入口清单除外：它从 vite 的 input 表现读），
 * 这里的三个产物一律**不许手改**（文件头有 GENERATED 标记）。
 *
 *   node scripts/generate.mjs          写入
 *   node scripts/generate.mjs --check  只比对，漂移则退出码 1（lint/test 用它）
 *
 * 不用脚手架工具：docs/02 DEC-14 要「脚本，不是编排」。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { exampleConfigDocument, renderTokensCss } from "@soforge/live-layout-shared/server";
import { CONTRACT_REL, renderContractPack } from "./lib/contract-pack.mjs";
import { REPO_ROOT } from "./lib/repo.mjs";

/** 配置模板的 YAML 形制：固定缩进与不折行，保证跨次运行逐字节一致（DEC-84） */
function renderConfigYaml() {
  return stringifyYaml(exampleConfigDocument(), { lineWidth: 0, indent: 2 });
}

/** 产物清单：相对路径 → 生成函数 */
export const ARTIFACTS = [
  {
    rel: "packages/stage/src/tokens/tokens.css",
    label: "overlay CSS 自定义属性（令牌唯一出口，REQ-4）",
    render: () => renderTokensCss(),
  },
  {
    rel: "config/config.yaml",
    label: "入库配置模板（默认值 + _readme + _doc + secrets 占位，无真实值，T-0.4 / DEC-84）",
    render: renderConfigYaml,
  },
  {
    // 契约件走 npm run gen 而不是网关入口旗标：`lh-gateway --emit-contract` 本身就是第二份对外契约面
    rel: CONTRACT_REL,
    label: "跨语言契约件（§6.2 十一族，两侧对账的 oracle）",
    render: () => renderContractPack(),
  },
];

function current(abs) {
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

export function check() {
  const drift = [];
  for (const a of ARTIFACTS) {
    const abs = join(REPO_ROOT, a.rel);
    const want = a.render();
    const got = current(abs);
    if (got === null) drift.push({ ...a, why: "文件不存在" });
    else if (got !== want) drift.push({ ...a, why: "内容与 shared 的令牌/字段表不一致" });
  }
  return drift;
}

function main() {
  const asCheck = process.argv.includes("--check");
  if (!asCheck) {
    for (const a of ARTIFACTS) {
      const abs = join(REPO_ROOT, a.rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, a.render(), "utf8");
      console.log(`written ${a.rel}  ${a.label}`);
    }
    console.log(`\n共 ${ARTIFACTS.length} 个派生文件。改令牌或配置字段表后重新运行 npm run gen。`);
    return 0;
  }

  const drift = check();
  if (drift.length === 0) {
    console.log(`[PASS] 派生文件与 shared 的单一来源一致（${ARTIFACTS.length} 个）`);
    return 0;
  }
  for (const d of drift) console.log(`[FAIL] ${d.rel} ${d.why}`);
  console.log("\n下一步：npm run gen 重新生成；不要手改产物。");
  return 1;
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/generate.mjs")) {
  process.exitCode = main();
}

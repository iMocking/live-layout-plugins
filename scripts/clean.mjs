#!/usr/bin/env node
/**
 * 删除构建产物（各 workspace 的 dist/ 与 tsbuildinfo）。
 * 写成真实 .mjs 而不是 package.json 里的 node -e：Windows 下引号转义不可靠。
 */
import { rmSync } from "node:fs";
import { join } from "node:path";

const targets = ["dist", "tsconfig.tsbuildinfo", "packages/shared/tsconfig.tsbuildinfo"];
const root = process.cwd();

for (const t of targets) {
  const abs = join(root, t);
  try {
    rmSync(abs, { recursive: true, force: true });
    console.log(`removed ${t}`);
  } catch (e) {
    console.log(`skip ${t}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

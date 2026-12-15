#!/usr/bin/env node
/**
 * 删除构建产物。2026-12-15 起 apps 侧产物集中在仓库根 `dist/`（dist/overlay + dist/gateway），
 * 所以根 `dist` 一条就够；`packages/shared/dist` **不在这里删**——它的产物原地保留，
 * 由该包自己的 `npm run clean --workspace @live-layout/shared` 负责。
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

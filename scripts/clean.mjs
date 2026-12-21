#!/usr/bin/env node
/**
 * 删除构建产物。2026-12-15 起 apps 侧产物集中在仓库根 `dist/`（dist/overlay + dist/gateway），
 * 所以根 `dist` 一条就够；`packages/shared/dist` **不在这里删**——它的产物原地保留，
 * 由该包自己的 `npm run clean --workspace @soforge/live-layout-shared` 负责。
 * 写成真实 .mjs 而不是 package.json 里的 node -e：Windows 下引号转义不可靠。
 */
import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const targets = ["dist", "tsconfig.tsbuildinfo", "packages/shared/tsconfig.tsbuildinfo"];
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

for (const t of targets) {
  const abs = join(root, t);
  if (!existsSync(abs)) {
    console.log(`absent ${t}`);
    continue;
  }
  try {
    rmSync(abs, { recursive: true, force: true });
    console.log(`removed ${t}`);
  } catch (e) {
    console.log(`skip ${t}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

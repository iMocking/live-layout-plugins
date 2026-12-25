#!/usr/bin/env node
/**
 * npm 薄壳（docs/design/go-gateway-migration.md §9.5 形制 b）：只做四件事——
 * 解析子命令对应的 Go 入口、取产物路径（唯一持有者是 scripts/lib/go.mjs）、
 * 缺产物时指路「先跑 npm run build」并非 0 退、把其余 argv 原样交给产物。
 *
 * 职责边界（§9.5）：所有业务语义都在 cmd/ 四枚启动器里（§9.2），这里只有
 * 「子命令名 → cmd 包名」一张表，不多写第二份。测试见 test/run-go.test.mjs。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { goArtifactPath, goArtifactRel } from "./lib/go.mjs";

/** 子命令 → cmd/ 包名（四枚入口，名字来自 §9.2；产物路径与扩展名由 lib/go.mjs 算） */
const SUBCOMMANDS = {
  gateway: "lh-gateway",
  dev: "lh-dev",
  stop: "lh-stop",
  doctor: "lh-doctor",
};

const USAGE = `用法：node scripts/run-go.mjs <${Object.keys(SUBCOMMANDS).join("|")}> [参数...]
  其余参数原样交给对应的 Go 启动器（产物路径由 scripts/lib/go.mjs 给出）；缺产物时先跑 npm run build。`;

function main(argv) {
  const [sub, ...rest] = argv;
  const command = Object.prototype.hasOwnProperty.call(SUBCOMMANDS, sub) ? SUBCOMMANDS[sub] : null;
  if (!command) {
    console.error(USAGE);
    return 2;
  }
  const artifact = goArtifactPath(command);
  if (!existsSync(artifact)) {
    console.error(`✗ 找不到 Go 产物 ${goArtifactRel(command)}（${artifact}）`);
    console.error("  下一步：先跑 npm run build（或 npm run build:gateway），再重试这条命令");
    return 1;
  }
  const res = spawnSync(artifact, rest, { stdio: "inherit" });
  if (res.error) {
    if (res.error.code === "ENOENT") {
      console.error(`✗ 无法执行 Go 产物 ${goArtifactRel(command)}（${res.error.message}）`);
      console.error("  下一步：先跑 npm run build（或 npm run build:gateway），再重试这条命令");
      return 1;
    }
    console.error(`✗ 启动 ${goArtifactRel(command)} 失败：${res.error.message}`);
    return 1;
  }
  return typeof res.status === "number" ? res.status : 1;
}

process.exitCode = main(process.argv.slice(2));

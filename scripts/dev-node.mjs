#!/usr/bin/env node
/**
 * Node 并行开发载体的热更运行器（DEC-108）
 *
 * 用户裁决的开发方式：先用 Node/TS 把整条链路跑通验证，Go 树保留为交付目标（DEC-90 的
 * 单文件 exe + 托盘不动）。Go 侧改一次要重编 + 重打 + 重启，排一轮成本高；这里给 TS 侧
 * 配一条**改完就生效**的通路：
 *
 *   ① 先阻塞式编一次（`tsc -p apps/gateway/tsconfig.json --incremental`），失败就不起服务 ——
 *      拿一份**过期**的 dist 起进程，看到的永远是旧行为，比编译失败更耗时间；
 *   ② `tsc --watch` 盯着 `apps/gateway/src` 与 `packages/shared/src`（后者按 project references
 *      不参与本次编译，改 shared 要走 `npm run build:shared`，横幅会提示）；
 *   ③ `node --watch` 盯 `dist/gateway-node/**` 里**已加载**的产物，编译落盘即重启进程。
 *
 * 两段都用原生能力，不引 `concurrently` / `tsx` / `nodemon` 一类新依赖（DEC-108 的边界：
 * 并行载体不改变交付面，也不给仓里添常驻依赖）。
 *
 * 用法：`npm run dev:node`，后面的旗标原样转给网关（`--serve` 会自动补）：
 *   `npm run dev:node -- --port 5311 --source stub --seed 7`
 * 可用旗标见 `apps/gateway/src/main.ts` 的 `parseServeFlags`：`--host` / `--port` /
 * `--loose-port` / `--source` / `--seed` / `--pace` / `--heartbeat` / `--json`。
 *
 * 退出：Ctrl-C。两个子进程一起收，不留孤儿（Windows 下 `kill()` 走 TerminateProcess，
 * 对 `--watch` 的父进程够用；真正的进程树清理归 `npm run stop` 那套管道）。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TS_CONFIG = join(ROOT, "apps", "gateway", "tsconfig.json");
const TSC_BIN = join(ROOT, "node_modules", "typescript", "bin", "tsc");
const ENTRY = join(ROOT, "dist", "gateway-node", "main.js");

const argv = process.argv.slice(2).filter((a) => a !== "--");
const children = [];
let stopping = false;

function log(line) {
  process.stdout.write(`dev-node │ ${line}\n`);
}

function fail(message, hint) {
  process.stderr.write(`dev-node │ ${message}\n`);
  if (hint) process.stderr.write(`dev-node │   ${hint}\n`);
  return 1;
}

function run(label, command, args) {
  const child = spawn(command, args, {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  const write = (stream) => (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.length > 0) process.stdout.write(`${label} │ ${line}\n`);
    }
  };
  child.stdout.on("data", write(process.stdout));
  child.stderr.on("data", write(process.stderr));
  child.on("exit", (code, signal) => {
    process.stdout.write(`${label} │ 退出（code=${code ?? "null"} signal=${signal ?? "none"}）\n`);
    // 任一子进程意外退出就没法再「改完即生效」，整条通道收摊，避免留一个假装在跑的端口
    stop(code ?? 1);
  });
  children.push(child);
  return child;
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
  process.exitCode = code;
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

if (!existsSync(TSC_BIN)) {
  process.exit(fail("找不到 node_modules/typescript/bin/tsc", "先跑 npm install"));
}
if (!existsSync(TS_CONFIG)) {
  process.exit(fail(`找不到 ${TS_CONFIG}`, "Node 载体的工程文件在 apps/gateway/tsconfig.json"));
}

const first = await new Promise((done) => {
  const child = spawn(process.execPath, [TSC_BIN, "-p", TS_CONFIG, "--incremental"], {
    cwd: ROOT,
    stdio: "inherit",
  });
  child.on("exit", (code) => done(code ?? 1));
});
if (first !== 0) {
  process.exit(fail(`初次编译失败（tsc 退出码 ${first}），没有起服务`, "修掉类型错误后重跑本命令"));
}
if (!existsSync(ENTRY)) {
  process.exit(fail(`编译没产出 ${ENTRY}`, "检查 apps/gateway/tsconfig.json 的 outDir"));
}

log(`初次编译通过 · 入口 ${ENTRY}`);
log("改 apps/gateway/src/**.ts 会自动重编并重启；改 packages/*/src 要先 npm run build:shared");

run("tsc", process.execPath, [
  TSC_BIN,
  "-p",
  TS_CONFIG,
  "--watch",
  "--preserveWatchOutput",
  "--incremental",
]);
run("gw", process.execPath, ["--watch", ENTRY, "--serve", ...argv]);

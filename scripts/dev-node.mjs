#!/usr/bin/env node
/**
 * Node 并行开发载体的常驻热更运行器（DEC-108，2026-12-28 用户补充裁决改写）
 *
 * 用户裁决的开发方式：先用 Node/TS 把整条链路跑通验证，Go 树保留为交付目标（DEC-90 的
 * 单文件 exe + 托盘不动）。补充裁决是「**nodejs 服务器常驻、用 nodemon 或同类进程守护库，
 * 最大限度享受热更新实时调试的优势**」——即本脚本自己不退、服务常驻，改哪儿都在秒级生效。
 *
 * 三层热通路（改动面从大到小、代价从小到大）：
 *   ① 改 `config/*.yaml` → **不重启进程**：走 `server.reloadConfigFromDisk()`，换生效值 +
 *      给在连客户端补发快照，WS 连接、事件环形缓冲、当日清单的在途状态全留着；
 *   ② 改 `apps/gateway/src/**.ts` → `tsc --watch` 重编 → nodemon 看 `dist/gateway-node/**`
 *      变化重启进程（初次编译阻塞通过后才起服务，绝不拿过期 dist 起进程）；
 *   ③ 改 `packages/shared/src/**.ts` → 第二枚 `tsc --watch` 重编 `packages/shared/dist` →
 *      同样落到 ② 的重启（载体运行期是按 workspace 链接从 `packages/shared/dist/` 读它的）。
 *
 * 守护策略（nodemon 的默认行为不等于「常驻」，缺的那截在这里自己接上）：
 *   - 被守护进程**崩溃**时 nodemon 默认只打印 `app crashed - waiting for file changes`
 *     然后停住（实测 `node_modules/nodemon/lib/monitor/run.js:250-269`），所以听 `crash`
 *     事件按退避自己重启；连崩到上限就停手让人看现场，不做无退避的死循环；
 *   - 重启的收尾在 Windows 上落不到优雅路径：nodemon 的 `kill()` 对 `SIGTERM` 先调 `wmic`
 *     再退到 `taskkill /T /F`（`lib/monitor/run.js:343-408`），而本机 Win11 24H2 已经没有
 *     `wmic.exe`（实测报 `'wmic' 不是内部或外部命令`），所以默认 `SIGUSR2` 与 `SIGTERM` 一样
 *     都是硬杀，网关的 `server.close()` 拿不到执行机会。这就是把**配置改动单独做成进程内热改
 *     （①）**的理由：重启只留给改代码，改代码本来就该重来一次；
 *   - `rs` + 回车手动重启（nodemon 的 `restartable` 默认值；这条路上 stdin 不进 raw 模式，
 *     所以 Ctrl-C 仍是真 SIGINT，见 `lib/nodemon.js:106-152`）；Ctrl-C 整体收尾。
 *
 * nodemon 缺失或 `--native` 时退回原生 `node --watch --watch-path`（只有热重启，无守护策略）。
 *
 * 用法：`npm run dev:node`，其余旗标原样转给网关（`--serve` 自动补）：
 *   `npm run dev:node -- --port 5311 --source stub --seed 7`
 * 本脚本自己吃掉的旗标：`--native`（强制走 `node --watch`）、`--no-reload-config`（关 ①）、
 * `--inspect`（可带 `[[host:]port]`，经 nodemon 的 `nodeArgs` 交给被守护进程；起后用
 * chrome://inspect 或 `node --inspect-brk` 那套 attach）。
 * 网关可用旗标见 `apps/gateway/src/main.ts` 的 `parseServeFlags`：`--host` / `--port` /
 * `--loose-port` / `--source` / `--seed` / `--pace` / `--heartbeat` / `--json`。
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TS_CONFIG = join(ROOT, "apps", "gateway", "tsconfig.json");
const SHARED_TS_CONFIG = join(ROOT, "packages", "shared", "tsconfig.json");
const TSC_BIN = join(ROOT, "node_modules", "typescript", "bin", "tsc");
const OUT_DIR = join(ROOT, "dist", "gateway-node");
const ENTRY = join(OUT_DIR, "main.js");
const SHARED_DIST = join(ROOT, "packages", "shared", "dist");

/** 崩溃后的退避重启：第 N 次连崩等 `CRASH_BACKOFF_MS * N`，到上限收手等人 */
const CRASH_BACKOFF_MS = 800;
const CRASH_STREAK_LIMIT = 5;
/** 活过这个时长算「这次启动成功了」，连崩计数归零（否则每次重启即崩都能把预算清掉） */
const ALIVE_RESET_MS = 3000;
/** Ctrl-C 后留给被守护进程优雅收尾的上限，超了直接退出（子进程由 nodemon 的 exit 钩子带走） */
const SHUTDOWN_GRACE_MS = 8000;

const rawArgv = process.argv.slice(2).filter((a) => a !== "--");
const OWN_FLAGS = new Set(["--native", "--no-reload-config"]);
const inspectFlag = rawArgv.find((a) => a === "--inspect" || a.startsWith("--inspect="));
const forwarded = rawArgv.filter((a) => !OWN_FLAGS.has(a) && a !== inspectFlag);
const useNative = rawArgv.includes("--native");
const reloadConfig = !rawArgv.includes("--no-reload-config");

const children = [];
let stopping = false;
let watcher = null;
let restartTimer = null;

function log(line) {
  process.stdout.write(`dev-node │ ${line}\n`);
}

function fail(message, hint) {
  process.stderr.write(`dev-node │ ${message}\n`);
  if (hint) process.stderr.write(`dev-node │   ${hint}\n`);
  return 1;
}

/** 起一个被我加前缀转发的常驻子进程（两枚 tsc watcher、以及原生兜底的那枚网关用它） */
function run(label, command, args) {
  const child = spawn(command, args, {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  const write = (stream) => (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.length > 0) stream.write(`${label} │ ${line}\n`);
    }
  };
  child.stdout.on("data", write(process.stdout));
  child.stderr.on("data", write(process.stderr));
  child.on("exit", (code, signal) => {
    process.stdout.write(`${label} │ 退出（code=${code ?? "null"} signal=${signal ?? "none"}）\n`);
    // 编译侧塌了就没有「改完即生效」可言：整条通道收摊，不留一个假装在跑的端口
    if (!stopping) stop(code ?? 1);
  });
  children.push(child);
  return child;
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  // 先让 nodemon 给被守护进程发收尾信号（它 own 那个 fork 出来的网关进程）
  if (watcher) watcher.emit("quit", 0);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
  const done = () => process.exit(code);
  if (watcher) watcher.on("exit", done);
  setTimeout(done, SHUTDOWN_GRACE_MS).unref?.();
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

/** ② 与 ③：两枚 tsc watcher；shared 那枚只在工程文件在的时候起 */
run("tsc", process.execPath, [
  TSC_BIN,
  "-p",
  TS_CONFIG,
  "--watch",
  "--preserveWatchOutput",
  "--incremental",
]);
if (existsSync(SHARED_TS_CONFIG)) {
  run("shared", process.execPath, [
    TSC_BIN,
    "-p",
    SHARED_TS_CONFIG,
    "--watch",
    "--preserveWatchOutput",
  ]);
} else {
  log("没找到 packages/shared/tsconfig.json，改 shared 需手工 npm run build:shared");
}

const serveArgs = [
  "--serve",
  ...(reloadConfig && !forwarded.includes("--reload-config") ? ["--reload-config"] : []),
  ...forwarded,
];
const watchDirs = [OUT_DIR, SHARED_DIST].filter(existsSync);

if (!useNative) {
  let nodemon = null;
  let nodemonVersion = "";
  try {
    nodemon = (await import("nodemon")).default;
    nodemonVersion = JSON.parse(
      readFileSync(join(ROOT, "node_modules", "nodemon", "package.json"), "utf8"),
    ).version;
  } catch (error) {
    log(`nodemon 不可用（${error.code ?? error.message}），退回原生 node --watch`);
  }
  if (nodemon) {
    let crashStreak = 0;
    let startedAt = 0;
    let spawns = 0;
    // 我自己按退避发起的重启会照样发 `restart` 事件，不能拿它当「用户改了代码」而清掉连崩预算
    let selfRestart = false;

    watcher = nodemon({
      script: ENTRY,
      args: serveArgs,
      // 只能给 `'node'` 这个裸名：`process.execPath` 是 `C:\Program Files\nodejs\node.exe`，
      // 带空格的绝对路径会让 nodemon 走 `cmd.exe /c` 那条支路且不补引号（lib/monitor/run.js:100
      // 的 utils.stringify），实测子进程秒崩并回显 `'C:\Program' 不是内部或外部命令`。裸 `node`
      // 在无 `nodeArgs` 时还满足 `shouldFork`（同文件 :117-123）走 fork，收尾更干净；带
      // `--inspect` 时按 nodemon 的规则改走 spawn，一样能起（`node` 本身没有空格）。
      exec: "node",
      nodeArgs: inspectFlag ? [inspectFlag] : [],
      // 只盯产物：源码那侧由 tsc --watch 负责翻成产物，盯源码会在类型错误时白重启
      watch: watchDirs,
      ext: "js,cjs,mjs,json",
      // tsc 一轮增量会连着写好几个产物文件，400ms 窗口并成一次重启（delay 的用法见 lib/monitor/watch.js:210）
      delay: 400,
      // 类型声明与 source map 不进运行期，改动不值得一次重启
      ignore: ["**/*.d.ts", "**/*.d.ts.map", "**/*.js.map"],
      // 见文件头：本机 wmic 缺失，收尾实际是 taskkill 硬杀，SIGTERM 只表示「按重启处理」
      signal: "SIGTERM",
      restartable: "rs",
      stdin: true,
      verbose: false,
    });

    const restartWithBackoff = (label) => {
      if (stopping || restartTimer) return;
      crashStreak = Date.now() - startedAt > ALIVE_RESET_MS ? 1 : crashStreak + 1;
      if (crashStreak > CRASH_STREAK_LIMIT) {
        log(`连续崩溃超过 ${CRASH_STREAK_LIMIT} 次，停止自动重启（多半是端口被占或配置炸了）`);
        log("  修好后按 `rs` + 回车手动重启，或 Ctrl-C 退出本脚本");
        return;
      }
      const wait = CRASH_BACKOFF_MS * crashStreak;
      restartTimer = setTimeout(() => {
        restartTimer = null;
        log(`${label}：退避 ${wait}ms 后重启（连崩 ${crashStreak}/${CRASH_STREAK_LIMIT}）`);
        selfRestart = true;
        watcher.restart();
      }, wait);
    };

    watcher
      .on("start", () => {
        startedAt = Date.now();
        spawns += 1;
        if (spawns > 1) log(`第 ${spawns} 次拉起被守护进程`);
      })
      .on("restart", () => {
        if (restartTimer) clearTimeout(restartTimer);
        restartTimer = null;
        // 文件变化或手工 `rs` 触发的重启说明人在改东西，连崩预算重来；我发起的退避重启不算
        if (selfRestart) selfRestart = false;
        else crashStreak = 0;
      })
      .on("crash", () => restartWithBackoff("进程崩溃"))
      .on("exit", (signal) => {
        // signal 有值 = nodemon 自己发起的重启，它会接着 start，不用我插手；
        // 无 signal 的 0 退出是应用自己收摊（常驻语义下不该发生），按同一套退避拉回来
        if (signal) return;
        restartWithBackoff("进程自行退出");
      });

    log(`nodemon ${nodemonVersion} 守护 · 盯 ${watchDirs.join(" , ")} · 崩溃自动退避重启`);
    if (inspectFlag) log(`已把 ${inspectFlag} 交给被守护进程 · chrome://inspect 里 attach`);
  }
}

if (!watcher) {
  log(useNative ? "按 --native 走原生 node --watch（崩了要改文件才重启）" : "走原生 node --watch");
  run("gw", process.execPath, [
    "--watch",
    ...watchDirs.map((dir) => `--watch-path=${dir}`),
    ...(inspectFlag ? [inspectFlag] : []),
    ENTRY,
    ...serveArgs,
  ]);
}

log("热更：改 config/*.yaml 进程内生效不断连接 · 改 gateway 或 shared 的 src 自动重编重启");
if (reloadConfig) {
  log("--reload-config 是载体专用旗标（Go 侧改配置仍要重启），差异按 DEC-108 登记");
}
log("手动重启：按 `rs` + 回车 · 退出：Ctrl-C");

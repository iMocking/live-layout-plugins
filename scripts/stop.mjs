#!/usr/bin/env node
/**
 * 收尾 dev 起的进程并验证端口释放（docs/03 T-4.4 · AC-A-56 第 ⑤ 步）
 *
 * 两条纪律，都是有意为之：
 *  1. **只按账本动手**（`npm run dev` 写在系统临时目录的那份 state.json）。账本里没有的 PID，
 *     即使占着端口也**不杀**——只报「谁占着 + 怎么释放」。现盘上就有别人手起的 vite 占着
 *     默认 dev 端口，一条敢按端口乱杀的 stop 脚本会把它连带杀掉，而那是用户的进程。
 *     同一理由，杀之前还要用 CommandLine 指纹复核（PID 会被复用；账本里的 PID 可能已是别的进程）。
 *  2. **端口释放只信复测**，不信 taskkill / kill 的 rc（Windows 上 rc=0 也可能仍有短暂监听，
 *     而 Git Bash 里的 taskkill 连 rc 都不可信——见 scripts/lib/proc.mjs 文件头）。
 */
import {
  DevUsageError,
  commandMatchesFingerprint,
  devStatePath,
  occupiedWithRole,
  pidFingerprint,
} from "./lib/dev.mjs";
import {
  clearState,
  killTree,
  listeningPids,
  pidAlive,
  processCommand,
  probePorts,
  readState,
  waitPortsFree,
} from "./lib/proc.mjs";

const STATE_PATH = devStatePath();

function log(...lines) {
  process.stdout.write(`${lines.join("\n")}\n`);
}
function ok(...lines) {
  process.stdout.write(lines.map((l) => `✓ ${l}`).join("\n") + "\n");
}
function fail(...lines) {
  process.stdout.write(lines.map((l) => `✗ ${l}`).join("\n") + "\n");
}

const USAGE_LINES = [
  "用法：npm run stop",
  "  收尾 npm run dev 记在账本里的进程（网关 + overlay dev server），并复测端口是否释放。",
  "  账本外的占用进程一律不动手，只报归属；--help 打本段。",
];

/** 无账本时：把默认端口的占用者念出来，让用户自己处置（不猜、不杀） */
async function reportOrphans(shared) {
  const host = shared.LOOPBACK_HOST;
  const wanted = [
    { port: shared.DEFAULT_PORTS.devServer, host, role: "Vite dev server" },
    { port: shared.DEFAULT_PORTS.gateway, host, role: "网关 WS" },
  ];
  const busy = (await probePorts(wanted)).filter((p) => !p.free);
  if (busy.length === 0) {
    ok("默认端口本就空闲，没有 dev 账本可收尾（两条服务都没在跑）");
    return 0;
  }
  for (const p of busy) {
    fail(`端口 ${p.port} 被占（${p.role}），但不在 dev 账本里 —— 那不是本脚本起的，stop 不动手`);
    const owners = listeningPids(p.port);
    if (owners.length === 0) {
      log(`   归属未能读出；自查：netstat -ano | findstr :${p.port}`);
      continue;
    }
    for (const pid of owners) {
      const cmd = processCommand(pid);
      log(`   占用者 PID ${pid} · ${cmd ? cmd.slice(0, 150) : "CommandLine 读不到（权限或已退）"}`);
    }
    log(
      `   要释放请在 PowerShell 里 Stop-Process -Id ${owners[0]}（Git Bash 的 taskkill /PID 会被路径转换）`,
    );
  }
  log("", "按实登记：本脚本未结束任何进程，故 rc 非 0——别把它读成「已收尾」。");
  return 1;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.some((a) => a === "--help" || a === "-h")) {
    log(...USAGE_LINES);
    return 0;
  }
  const unknown = argv.filter((a) => a.startsWith("-"));
  if (unknown.length > 0) {
    const e = new DevUsageError(`stop 不认识旗标 ${unknown.join(" ")}（只支持 --help）`);
    fail(e.message);
    log("", ...USAGE_LINES);
    return 2;
  }

  let shared;
  try {
    shared = await import("@soforge/live-layout-shared");
  } catch {
    shared = null;
  }

  const state = readState(STATE_PATH);
  const recorded = (state?.procs ?? []).filter((p) => Number.isFinite(p.pid) && p.pid > 0);
  if (recorded.length === 0) {
    log(`本机收尾（npm run stop · 账本 ${STATE_PATH}）`);
    if (!shared?.DEFAULT_PORTS) {
      fail(
        "dev 账本不存在，且 @soforge/live-layout-shared 读不到，无法核对默认端口归属",
        "下一步：npm run build 后重跑 npm run stop",
      );
      return 1;
    }
    return reportOrphans(shared);
  }

  log(`本机收尾（npm run stop · 账本 ${STATE_PATH}）`);
  log(
    `· 账本记录：started ${state.startedAt}，${recorded.map((p) => `${p.kind}:${p.port}`).join(" / ")}`,
  );

  let refused = 0;
  for (const p of recorded) {
    const want = pidFingerprint(p.kind);
    if (!pidAlive(p.pid)) {
      log(`   ${p.kind} pid=${p.pid} 已不在 —— 无需结束（端口仍要复测）`);
      continue;
    }
    const cmd = processCommand(p.pid);
    if (cmd !== null && !commandMatchesFingerprint(cmd, want)) {
      refused += 1;
      fail(
        `   pid=${p.pid} 的命令行不含「${want}」—— PID 可能已被复用，stop 拒绝动手`,
        `   现命令行：${cmd.slice(0, 150)}`,
        "   请人工确认后处置该 PID，别把这条读成「已收尾」",
      );
      continue;
    }
    if (cmd === null) {
      log(
        `   ${p.kind} pid=${p.pid} 命令行读不到（权限或已退）—— 按账本仍执行结束，端口以复测为准`,
      );
    }
    const r = killTree(p.pid, { force: true });
    if (!r.ok) refused += 1;
    log(`   ${p.kind} pid=${p.pid} → ${r.ok ? "已结束" : `结束失败：${r.detail}`}`);
  }

  const ports = [...new Set(recorded.map((p) => p.port))].map((port) => ({
    port,
    host: state.host || shared?.LOOPBACK_HOST || "127.0.0.1",
  }));
  const final = await waitPortsFree(ports);
  let allFree = true;
  for (const p of final) {
    if (p.free) ok(`端口 ${p.port} 已释放`);
    else {
      allFree = false;
      const owners = listeningPids(p.port);
      fail(
        `端口 ${p.port} 仍在监听（${owners.length ? `占用 PID ${owners.join(",")}` : "归属未读出"}）`,
      );
    }
  }

  clearState(STATE_PATH);
  log(
    `· 账本已删除${allFree && refused === 0 ? "" : "；收尾未闭合，按实登记（端口未全释放或有条目拒绝动手）"}`,
  );
  if (!allFree)
    log("下一步：上面点名的 PID 不是账本里的进程，请人工处置后复跑 npm run doctor（现跑现取）");
  if (refused > 0) log(`下一步：${refused} 条目因指纹不符未结束，请按上面点名的 PID 人工处置`);
  return allFree && refused === 0 ? 0 : 1;
}

process.exitCode = await main();

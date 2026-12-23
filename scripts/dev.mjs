#!/usr/bin/env node
/**
 * 一键启动（docs/03 T-4.4 · AC-A-02 / AC-A-56 / DEC-86）
 *
 * 一条命令把「网关 + live / console 两枚 vite dev server」起起来，并把能直接抄进直播姬的地址
 * 打在面上。端点只有这些：live 的 HTML 入口（清单从 apps/live/vite.config.ts 的 input 表读）与
 * console 的 Hash 路由（apps/console/vite.config.ts 单入口 × routes.tsx），加网关的 ws 与 status。
 *
 * 三条设计取舍，都是被现盘缺陷逼出来的，别再改回去：
 *  1. **直接 spawn vite 可执行文件**（root 走 cwd），不再 `npm run dev --workspace … -- --port`。
 *     旧形制的转发是坏的（README「已知限制」段已记）：npm 把 `-- --port 5174` 吃成自己的配置，
 *     裸数字还会被 vite 当成项目 root，于是「以为换了端口」而服务仍落默认端口。`splitArgs`
 *     现在直接拒裸位置参数并给正确写法，机检在 test/dev-entrypoint.test.mjs。
 *  2. **端口被占就报错退出，绝不顺延**。`config.apply` 的来源白名单只认默认 dev 源与网关自托管
 *     源（现读 `/status` 的 `transport.configOrigins`），换个端口就等于让 ops 的合法补丁被帧级拒
 *     （AC-A-54 三臂实测）。所以这里报「谁占着（PID + CommandLine）+ 怎么释放」；
 *     只有用户显式 `--dev-port` 才换，换完必把白名单代价打在面上（originMismatchNotice）。
 *  3. **pidfile 落系统临时目录**，不落仓库：工作区状态是评审面，别的会话在同一棵树上提交，
 *     而且 PID 对本机以外没有意义。固定单文件 ⇒ 同一时刻只守一个 dev 实例；`npm run stop`
 *     只按账本里的 PID 动手，动手前用 CommandLine 指纹复核（防 PID 复用误杀别人的 node 进程）。
 *
 * 只用 Node 内置模块 + 仓库内既有依赖（vite / ws 都在 node_modules），无需全局装工具、无需 pnpm。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DevUsageError,
  devStatePath,
  gatewayServeArgs,
  occupiedWithRole,
  overlayEntriesFromConfigs,
  overlayUrls,
  originMismatchNotice,
  parseGatewayBanner,
  pidFingerprint,
  splitArgs,
  viteServeArgs,
} from "./lib/dev.mjs";
import {
  clearState,
  killTree,
  listeningPids,
  pidAlive,
  probePorts,
  processCommand,
  readState,
  writeState,
} from "./lib/proc.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OVERLAY_DIR = join(ROOT, "apps", "live");
const CONSOLE_DIR = join(ROOT, "apps", "console");
const GATEWAY_ENTRY = join(
  ROOT,
  "dist",
  "gateway",
  `lh-gateway${process.platform === "win32" ? ".exe" : ""}`,
);
const VITE_BIN = join(ROOT, "node_modules", "vite", "bin", "vite.js");
const GATEWAY_WAIT_MS = 20000;
const VITE_WAIT_MS = 40000;
const PROBE_TIMEOUT_MS = 5000;
const STATE_PATH = devStatePath();

const ROLE_BY_KEY = {
  index: "观众可见层画面",
  probe: "B-1 alpha 探针",
  editor: "主题编辑器（console #/editor）",
  ops: "运营台（console #/ops）",
  preview: "主题预览（console #/preview）",
};

const USAGE_LINES = [
  "用法：npm run dev -- [flags]",
  "  --dev-port <n>      live dev server 端口（默认 DEFAULT_PORTS.devServer）；换端口会点名白名单代价",
  "  --console-port <n>  console dev server 端口（默认 DEFAULT_PORTS.console；DEC-86 第二枚 vite）",
  "  --gateway-port <n>  网关端口（默认 DEFAULT_PORTS.gateway）",
  "  --source <s>        事件源 stub | open | enhancer，透传给网关（docs/03 T-4.4 的「仅桩」即 --source stub）",
  "  --no-gateway        只起 live / console 两枚 vite dev server（修好转发后的 npm run dev:overlay 就是这个形制）",
  "  --help              本段",
  "收尾：本终端 Ctrl-C，或另开终端 npm run stop。",
  "不接受 --host 与裸位置参数：dev 只按 docs/02 §6 的端口表绑环回（DEC-18），且裸数字会被 vite 当成项目 root。",
];

/** 记账表：退出时按这张表收尾（顺序反着杀，先 dev server 后网关） */
const procs = [];

function log(...lines) {
  process.stdout.write(`${lines.join("\n")}\n`);
}
function fail(...lines) {
  process.stdout.write(lines.map((l) => `✗ ${l}`).join("\n") + "\n");
}
function rel(abs) {
  const rootPosix = ROOT.split("\\").join("/");
  return abs
    .split("\\")
    .join("/")
    .replace(rootPosix + "/", "");
}

async function loadShared() {
  try {
    return await import("@soforge/live-layout-shared");
  } catch (e) {
    const why = e instanceof Error ? e.message.split(/\r?\n/)[0] : String(e);
    fail(
      `@soforge/live-layout-shared 导不进来（端口表与入口清单的唯一来源）：${why}`,
      "下一步：npm run build（或 npm run build:shared）",
    );
    return null;
  }
}

/**
 * 缺网关产物就自己 build 一次。AC-A-02 要「干净克隆两条命令内起起来」= `npm install` +
 * `npm run dev`，所以 dev 不能假定用户先跑过 build；但产物已在时**不重建**
 * （dev 用 vite dev server，不需要 dist/live，重建只会白等）。
 */
function ensureGatewayEntry() {
  if (existsSync(GATEWAY_ENTRY)) return true;
  log("· 网关产物缺失，先跑一次 npm run build（只此一次，后续 dev 复用现有产物）");
  const r = spawnSync("npm", ["run", "build"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: true,
    timeout: 15 * 60 * 1000,
  });
  if (r.error) {
    fail(`npm run build 起不来：${r.error.message}`, "下一步：手动跑 npm run build 看完整输出");
    return false;
  }
  if (r.status !== 0) {
    fail(
      `npm run build rc=${r.status}`,
      "下一步：按 build 的输出修——dev 不在产物红的情况下继续起服务",
    );
    return false;
  }
  if (!existsSync(GATEWAY_ENTRY)) {
    fail(
      `build rc=0 但 ${rel(GATEWAY_ENTRY)} 仍不在`,
      "下一步：查 build:gateway 的落点（AC-A-55 那条闸门管的就是它）",
    );
    return false;
  }
  return true;
}

/** 端口被占：报「谁占着 + 怎么释放」。归属查不到也要如实说查不到，不得写成「没人占」。 */
async function reportOccupied(list, { allowDevPortFlag }) {
  for (const p of list) {
    fail(
      `端口 ${p.port} 已被占用（${p.role}，绑 ${p.host}）—— dev 不顺延端口，理由见本文件头第 2 条`,
    );
    const owners = listeningPids(p.port);
    if (owners.length === 0) {
      log(
        `   归属未能读出（netstat 没给出该端口的 LISTENING 行）；自查：netstat -ano | findstr :${p.port}`,
      );
      continue;
    }
    for (const pid of owners) {
      const cmd = processCommand(pid);
      log(`   占用者 PID ${pid} · ${cmd ? cmd.slice(0, 150) : "CommandLine 读不到（权限或已退）"}`);
    }
    log("   释放：若是本仓 dev 起的 → npm run stop");
    log(
      `   否则在 PowerShell 里 Stop-Process -Id ${owners[0]}；` +
        "别在 Git Bash 里用 taskkill /PID（会被 MSYS 当路径转换，rc=1 且进程仍在）",
    );
    if (allowDevPortFlag) {
      log(
        `   或显式换端口：npm run dev -- --dev-port <n>（换了端口 ops 的 config.apply 会落在白名单外，启动面会点名）`,
      );
    }
  }
}

function spawnProc(kind, args, opts) {
  const { exe = process.execPath, ...spawnOpts } = opts;
  const child = spawn(exe, args, {
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    ...spawnOpts,
  });
  const rec = {
    kind,
    child,
    pid: child.pid,
    chunks: [],
    exit: null,
    spawnError: null,
    fingerprint: pidFingerprint(kind),
  };
  child.stdout.on("data", (b) => rec.chunks.push(b.toString("utf8")));
  child.stderr.on("data", (b) => rec.chunks.push(b.toString("utf8")));
  child.once("exit", (code, signal) => {
    rec.exit = { code, signal };
  });
  child.once("error", (e) => {
    rec.spawnError = e instanceof Error ? e.message : String(e);
  });
  procs.push(rec);
  return rec;
}

function findByKind(kind) {
  return procs.find((p) => p.kind === kind);
}

async function waitFor(predicate, timeoutMs, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await predicate();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function httpStatus(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "GET", signal: ctrl.signal });
    const text = await res.text();
    return {
      ok: res.status >= 200 && res.status < 400,
      code: res.status,
      bytes: text.length,
    };
  } catch (e) {
    return { ok: false, code: null, error: e instanceof Error ? e.name : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/** ws 握手探针：只证「抄到的那根 URL 连得上」，不代证据收帧（AC-A-56 第 ③ 步要的是收到帧） */
async function wsHandshake(url) {
  let WebSocket;
  try {
    ({ WebSocket } = await import("ws"));
  } catch (e) {
    return { ok: false, note: `ws 模块不可用：${e instanceof Error ? e.message : String(e)}` };
  }
  return new Promise((res) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => done(false, "握手超时"), PROBE_TIMEOUT_MS);
    const done = (ok, note) => {
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* 已经关了 */
      }
      res({ ok, note });
    };
    ws.once("open", () => done(true, "握手成功；未声明视图，收帧另计"));
    ws.once("error", (e) =>
      done(false, e instanceof Error ? e.message.split(/\r?\n/)[0] : String(e)),
    );
  });
}

function recordState(host, devPort, gatewayPort, consolePort) {
  const portByKind = { gateway: gatewayPort, console: consolePort };
  const payload = {
    version: 1,
    host,
    startedAt: new Date().toISOString(),
    root: ROOT.split("\\").join("/"),
    procs: procs.map((p) => ({
      kind: p.kind,
      pid: p.pid,
      port: portByKind[p.kind] ?? devPort,
      fingerprint: p.fingerprint,
    })),
  };
  try {
    writeState(STATE_PATH, payload);
    log(`· dev 账本：${STATE_PATH}（npm run stop 按它收尾；本仓不落 pidfile）`);
    return true;
  } catch (e) {
    fail(
      `dev 账本写不进 ${STATE_PATH}：${e instanceof Error ? e.message : String(e)}`,
      "后果：npm run stop 无从按账本收尾，只能在本终端 Ctrl-C",
    );
    return false;
  }
}

function shutdown(reason) {
  log(`· 收尾（${reason}）`);
  for (const p of [...procs].reverse()) {
    if (p.exit) continue;
    const r = killTree(p.pid, { force: true });
    log(`   ${p.kind} pid=${p.pid} → ${r.detail}`);
  }
  clearState(STATE_PATH);
  log("· 账本已删；要复核端口是否释放，再跑一次 npm run stop 或 npm run doctor（现跑现取）");
}

async function main() {
  let args;
  try {
    args = splitArgs(process.argv.slice(2));
  } catch (e) {
    if (e instanceof DevUsageError) {
      fail(e.message);
      log("", ...USAGE_LINES);
      return 2;
    }
    throw e;
  }
  if (args.help) {
    log(...USAGE_LINES);
    return 0;
  }

  const shared = await loadShared();
  if (!shared?.DEFAULT_PORTS || !shared?.LOOPBACK_HOST) return 1;
  const host = shared.LOOPBACK_HOST;
  const ports = shared.DEFAULT_PORTS;
  const devPort = args.devPort ?? ports.devServer;
  const gatewayPort = args.gatewayPort ?? ports.gateway;
  const consolePort = args.consolePort ?? ports.console;

  // 入口清单只从两枚 vite 的 input 表与 console 路由表读（DEC-86；T-4.4「不得各写一份」）
  let urls;
  try {
    const entries = overlayEntriesFromConfigs({
      liveViteText: readFileSync(join(OVERLAY_DIR, "vite.config.ts"), "utf8"),
      consoleViteText: readFileSync(join(CONSOLE_DIR, "vite.config.ts"), "utf8"),
      consoleRoutesText: readFileSync(join(CONSOLE_DIR, "src", "routes.tsx"), "utf8"),
    });
    urls = overlayUrls({
      host,
      ports: { live: devPort, console: consolePort },
      entries,
    });
  } catch (e) {
    fail(
      e instanceof Error ? e.message : String(e),
      "下一步：确认两枚 vite.config.ts 的 input 表与 apps/console/src/routes.tsx 路由形制未改",
    );
    return 1;
  }
  const consoleHome = urls.find((u) => u.app === "console")?.url;

  const existing = readState(STATE_PATH);
  const live = (existing?.procs ?? []).filter((p) => pidAlive(p.pid));
  if (live.length > 0) {
    fail(
      `已有一组 dev 在跑（${live.map((p) => `${p.kind} pid=${p.pid} :${p.port}`).join("、")}）`,
      "下一步：npm run stop 后再起，或直接沿用那个实例",
    );
    return 1;
  }
  if (existing) clearState(STATE_PATH);

  const wanted = [
    { port: devPort, host, role: "live dev server" },
    { port: consolePort, host, role: "console dev server" },
  ];
  if (!args.noGateway) wanted.push({ port: gatewayPort, host, role: "网关 WS" });
  const occupied = occupiedWithRole(wanted, await probePorts(wanted));
  if (occupied.length > 0) {
    await reportOccupied(occupied, { allowDevPortFlag: true });
    return 1;
  }

  if (!existsSync(VITE_BIN)) {
    fail(`找不到 ${rel(VITE_BIN)}`, "下一步：npm install（本工程只用 npm workspaces，DEC-14）");
    return 1;
  }
  if (!args.noGateway && !ensureGatewayEntry()) return 1;

  log(`本机一键启动（npm run dev · ${ROOT.split("\\").join("/")}）`);
  log(
    `· 两枚 vite 均绑 ${host}：live dev server :${devPort} / console dev server :${consolePort}（DEC-86）`,
  );

  let banner = null;
  if (!args.noGateway) {
    const g = spawnProc(
      "gateway",
      [...gatewayServeArgs({ port: gatewayPort, source: args.source })],
      {
        cwd: ROOT,
        exe: GATEWAY_ENTRY,
      },
    );
    banner = await waitFor(() => parseGatewayBanner(g.chunks.join("")), GATEWAY_WAIT_MS);
    if (!banner) {
      const tail = g.chunks.join("").split(/\r?\n/).slice(-8).join("\n");
      fail(
        g.spawnError
          ? `网关进程起不来：${g.spawnError}`
          : `网关在 ${GATEWAY_WAIT_MS / 1000}s 内没打印横幅（pid=${g.pid}，exit=${JSON.stringify(g.exit)}）`,
        "其输出尾部：",
        tail,
        "下一步：npm run doctor（端口与产物项现跑现取），或直接 npm run start:gateway 复现",
      );
      shutdown("网关未就绪");
      return 1;
    }
    log(`· 网关已就绪：${banner.ws}`);
  }

  // LH_GATEWAY_PORT 只在这里转发：vite 的注入位要跟着 `--gateway-port` 走，否则
  // `npm run dev -- --gateway-port <n>` 会把页面指回端口表里 gateway 的默认值（横幅、注入位、
  // /status 三处就该分叉成两个数）。这里不出现端口字面——T-4.4 只许有一份端口表。
  // 键名与 packages/stage/src/vite/gateway-inject.ts 的 GATEWAY_PORT_ENV 同源，漂移由用例机检。
  const viteEnv = { ...process.env, LH_GATEWAY_PORT: String(gatewayPort) };
  const v = spawnProc("overlay", [VITE_BIN, ...viteServeArgs({ host, port: devPort })], {
    cwd: OVERLAY_DIR,
    env: viteEnv,
  });
  const ready = await waitFor(async () => {
    if (v.spawnError || v.exit) return "dead";
    const r = await httpStatus(urls[0].url);
    return r.ok ? r : null;
  }, VITE_WAIT_MS);
  if (!ready || ready === "dead") {
    const tail = v.chunks.join("").split(/\r?\n/).slice(-8).join("\n");
    fail(
      v.spawnError
        ? `live dev server 起不来：${v.spawnError}`
        : `live dev server 在 ${VITE_WAIT_MS / 1000}s 内没在 ${host}:${devPort} 上应答（exit=${JSON.stringify(v.exit)}）`,
      "其输出尾部：",
      tail,
      "下一步：npm run doctor 看端口；被别的 vite 占着就 npm run dev -- --dev-port <n>（白名单代价会打在面上）",
    );
    shutdown("live dev server 未就绪");
    return 1;
  }

  const cv = spawnProc("console", [VITE_BIN, ...viteServeArgs({ host, port: consolePort })], {
    cwd: CONSOLE_DIR,
    env: viteEnv,
  });
  const consoleReady = await waitFor(async () => {
    if (cv.spawnError || cv.exit) return "dead";
    const r = await httpStatus(consoleHome);
    return r.ok ? r : null;
  }, VITE_WAIT_MS);
  if (!consoleReady || consoleReady === "dead") {
    const tail = cv.chunks.join("").split(/\r?\n/).slice(-8).join("\n");
    fail(
      cv.spawnError
        ? `console dev server 起不来：${cv.spawnError}`
        : `console dev server 在 ${VITE_WAIT_MS / 1000}s 内没在 ${host}:${consolePort} 上应答（exit=${JSON.stringify(cv.exit)}）`,
      "其输出尾部：",
      tail,
      "下一步：npm run doctor 看端口；被别的 vite 占着就 npm run dev -- --console-port <n>（白名单代价会打在面上）",
    );
    shutdown("console dev server 未就绪");
    return 1;
  }
  recordState(host, devPort, gatewayPort, consolePort);

  // 白名单现读自活进程，不在脚本里抄第二份；网关没起就没法核对，如实说
  let configOrigins = null;
  if (banner) {
    try {
      const res = await fetch(banner.status);
      configOrigins = (await res.json())?.transport?.configOrigins ?? null;
    } catch {
      configOrigins = null;
    }
  }

  log("");
  log("──── 照抄区（直播姬「素材 → 添加素材 → 浏览器」逐字抄，别手拼路径） ────");
  for (const u of urls) {
    const r = await httpStatus(u.url);
    log(
      `  ${r.ok ? "✓" : "✗"} ${u.url}   ${ROLE_BY_KEY[u.key] ?? "入口"}（${r.ok ? `${r.code} · ${r.bytes} B` : `${r.code ?? r.error}`}）`,
    );
  }
  if (banner) {
    const ws = await wsHandshake(banner.ws);
    log(
      `  ✓ ${banner.ws}   网关事件流 ws（逐字取自下方网关横幅；${ws.ok ? ws.note : `握手失败：${ws.note}`}）`,
    );
    log(
      `  ✓ ${banner.status}   状态端点（configOrigins ${configOrigins ? configOrigins.join(" / ") : "现读失败"}）`,
    );
    log("");
    log("网关自带横幅原文（ws: / status: / logs: / source: 就是照抄区的出处）：");
    process.stdout.write(findByKind("gateway").chunks.join(""));
  } else {
    log("  · 网关未起（--no-gateway）：要事件流请另开终端跑 npm run start:gateway");
  }
  if (configOrigins) {
    for (const line of originMismatchNotice({ host, port: devPort, configOrigins })) log(line);
    for (const line of originMismatchNotice({ host, port: consolePort, configOrigins })) log(line);
  } else if (!args.noGateway && (devPort !== ports.devServer || consolePort !== ports.console)) {
    log(
      "⚠ 未能核对 config.apply 来源白名单（/status 现读失败）——console 页保存被帧级拒时先查这一项",
    );
  }
  log("");
  log("· 子进程的输出会接在这里（前台常驻，Ctrl-C 收尾；另开终端可跑 npm run stop）");

  await new Promise((done) => {
    let finishing = false;
    const finish = (why) => {
      if (finishing) return;
      finishing = true;
      shutdown(why);
      done();
    };
    process.on("SIGINT", () => finish("SIGINT"));
    process.on("SIGTERM", () => finish("SIGTERM"));
    for (const p of procs) {
      p.child.once("exit", (code, signal) => {
        if (!finishing && p.pid) finish(`${p.kind} 退出 code=${code} signal=${String(signal)}`);
      });
    }
  });
  return 0;
}

process.exitCode = await main();

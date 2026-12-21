#!/usr/bin/env node
/**
 * 本机运行环境自检（T-0.5 / docs-04 P-1）
 *
 * 一条命令给出：Node 与 npm 版本、pnpm 可用性、端口占用、workspaces 与 Vite 可解析、
 * dist/ 可产出。每行都是可读的 PASS / FAIL / INFO，FAIL 必带下一步动作。
 *
 * 只用 Node 内置模块：M0 不引入任何运行时依赖（docs/02 DEC-14「脚本，不是编排」）。
 * 顺序上 doctor 排在 build 之前（docs/04 P-1 → P-2），因此这里**不静态 import**
 * `@soforge/live-layout-shared`：构建前也能跑，只是相应项降级为 INFO。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 兜底常量：仅在 shared 尚未构建时用于端口/契约展示，正常路径读 shared 导出 */
const FALLBACK = {
  ports: { gateway: 5310, devServer: 5173 },
  host: "127.0.0.1",
};

const results = [];

function record(status, label, detail, next) {
  results.push({ status, label, detail, next });
}
function pass(label, detail) {
  record("PASS", label, detail);
}
function fail(label, detail, next) {
  record("FAIL", label, detail, next);
}
function info(label, detail) {
  record("INFO", label, detail);
}

/** 点分数字版本比较：a < b 返回 -1 */
function cmpVersion(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function enginesFloor(range) {
  const m = />=\s*(\d+\.\d+\.\d+)/.exec(String(range ?? ""));
  return m?.[1] ?? null;
}

function probePort(port, host) {
  return new Promise((res) => {
    const srv = net.createServer();
    srv.once("error", (err) => res({ port, free: false, code: err?.code ?? "ERR" }));
    srv.once("listening", () => srv.close(() => res({ port, free: true })));
    srv.listen(port, host);
  });
}

function readJson(rel) {
  try {
    return JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
  } catch {
    return null;
  }
}

function toolVersion(cmd, args = []) {
  // Windows 上 npm / pnpm 都是 .cmd 垫片，必须走 shell 才解析得到。
  // 但 spawnSync(cmd, args, { shell: true }) 在 Node 22+ 会打 DEP0190 弃用告警，
  // 那两行 stderr 会混进闸门输出里，让 T-0.5 要的「全部为可读通过/失败行」失真。
  // 这里把写死的字面量拼成**一条命令字符串**交给 shell（没有外部输入，无注入面），
  // 行为不变、告警消失。
  const r = spawnSync([cmd, ...args].join(" "), { shell: true, encoding: "utf8", timeout: 30000 });
  if (r.error || r.status !== 0) {
    return { ok: false, out: String(r.error?.code ?? r.stderr ?? "").trim() };
  }
  return { ok: true, out: String(r.stdout ?? "").trim() };
}

function relPosix(abs) {
  return resolve(abs)
    .replace(/\\/g, "/")
    .replace(resolve(ROOT).replace(/\\/g, "/") + "/", "");
}

async function checkNode() {
  const pkg = readJson("package.json");
  const wanted = enginesFloor(pkg?.engines?.node);
  const cur = process.versions.node;
  if (!wanted) {
    info("Node 版本", `v${cur}（package.json engines 未声明下限）`);
    return;
  }
  if (cmpVersion(cur, wanted) >= 0) pass("Node 版本", `v${cur} ≥ engines 下限 ${wanted}`);
  else
    fail(
      "Node 版本",
      `当前 v${cur}，低于 engines 下限 ${wanted}`,
      `切到 Node ${wanted} 或更高后重跑 npm run doctor`,
    );
}

async function checkNpm() {
  const pkg = readJson("package.json");
  const wanted = enginesFloor(pkg?.engines?.npm);
  const r = toolVersion("npm", ["--version"]);
  if (!r.ok) {
    fail("npm 版本", "npm 不可执行", "确认 npm 随 Node 安装并在 PATH 中，再重跑本脚本");
    return;
  }
  const cur = r.out.split(/\r?\n/)[0]?.trim() ?? "";
  if (!wanted || cmpVersion(cur, wanted) >= 0)
    pass("npm 版本", `${cur}（engines 下限 ${wanted ?? "未声明"}）`);
  else fail("npm 版本", `当前 ${cur}，低于 engines 下限 ${wanted}`, `升级 npm 到 ${wanted}+`);
}

/**
 * pnpm 只作为**环境事实**记录：本工程安装与启动只用 npm workspaces（DEC-14），
 * 因此这里绝不输出「请安装 pnpm」之类的动作。
 */
async function checkPnpm() {
  const scripts = Object.entries(readJson("package.json")?.scripts ?? {});
  const offending = scripts.filter(([, body]) => /\bpnpm\b/.test(String(body)));
  if (offending.length > 0) {
    fail(
      "包管理器",
      `根 package.json 脚本引用了 pnpm：${offending.map(([k]) => k).join(", ")}`,
      "删掉这些脚本内容：本工程只用 npm workspaces（docs/02 DEC-14）",
    );
    return;
  }
  for (const junk of ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs"]) {
    if (existsSync(join(ROOT, junk))) {
      fail("包管理器", `仓库根存在 ${junk}`, `删除它：npm workspaces 的锁文件是 package-lock.json`);
      return;
    }
  }
  const r = toolVersion("pnpm", ["--version"]);
  info(
    "pnpm 可用性",
    `${r.ok ? `本机存在 ${r.out}` : "本机不可用"} —— 记录为环境事实，安装与启动都不需要它（A-9）`,
  );
}

async function checkPorts(shared) {
  const ports = shared?.DEFAULT_PORTS ?? FALLBACK.ports;
  const host = shared?.LOOPBACK_HOST ?? FALLBACK.host;
  for (const c of await Promise.all([
    probePort(ports.gateway, host),
    probePort(ports.devServer, host),
  ])) {
    const role = c.port === ports.gateway ? "网关 WS" : "Vite dev server";
    if (c.free) pass(`端口 ${c.port}`, `空闲（${role}，只绑 ${host}）`);
    else
      fail(
        `端口 ${c.port}`,
        `被占用（${c.code}）`,
        `查占用进程并停掉：netstat -ano | findstr :${c.port}`,
      );
  }
}

async function checkWorkspaces() {
  const declared = readJson("package.json")?.workspaces ?? [];
  if (declared.includes("apps/*") && declared.includes("packages/*"))
    pass("workspaces 声明", `${declared.join("、")}（DEC-14）`);
  else
    fail(
      "workspaces 声明",
      JSON.stringify(declared),
      "根 package.json 需声明 apps/* 与 packages/*",
    );

  const expected = {
    "@soforge/live-layout-shared": "packages/shared",
    "@soforge/live-layout-gateway": "apps/gateway",
    "@soforge/live-layout-overlay": "apps/overlay",
  };
  for (const [name, dir] of Object.entries(expected)) {
    const link = join(ROOT, "node_modules", ...name.split("/"));
    if (!existsSync(link)) {
      fail(
        `workspace ${name}`,
        "node_modules 下没有链接",
        "执行 npm install（npm workspaces 会建立 workspace 链接）",
      );
      continue;
    }
    let target = "";
    try {
      target = realpathSync(link);
    } catch {
      target = link;
    }
    if (resolve(target) === resolve(join(ROOT, dir)))
      pass(`workspace ${name}`, `→ ${dir}/（${relPosix(target)}）`);
    else
      fail(
        `workspace ${name}`,
        `链接指向 ${relPosix(target)}，与 ${dir}/ 不符`,
        "删除 node_modules 与 package-lock.json 后重新 npm install",
      );
  }
}

async function checkTooling() {
  for (const [name, note] of [
    ["typescript", "npm run build / npm run typecheck"],
    ["prettier", "npm run lint:format"],
    ["vite", "npm run build:overlay / npm run dev:overlay"],
  ]) {
    const dir = join(ROOT, "node_modules", name);
    if (!existsSync(dir)) {
      fail(
        `${name} 已安装`,
        "依赖缺失",
        "执行 npm install；本工程不使用 npm 之外的包管理器（DEC-14）",
      );
      continue;
    }
    const ver = readJson(join("node_modules", name, "package.json"))?.version ?? "?";
    pass(`${name} 可解析`, `${ver} —— ${note}`);
  }
}

async function checkDistWritable() {
  // 产物落点（2026-12-15 裁决）：apps 侧集中在仓库根 dist/，packages/shared 原地不动
  const outs = ["packages/shared/dist", "dist/gateway", "dist/overlay", "config"];
  for (const rel of outs) {
    const abs = join(ROOT, rel);
    const probe = join(abs, ".doctor-probe.txt");
    try {
      mkdirSync(abs, { recursive: true });
      writeFileSync(probe, "probe\n", "utf8");
      rmSync(probe, { force: true });
      pass(`${rel}/ 可产出`, "目录可写，构建产物能落盘");
    } catch (e) {
      fail(
        `${rel}/ 可产出`,
        `写入失败：${e instanceof Error ? e.message : String(e)}`,
        "确认目录权限与杀软白名单后重跑",
      );
    }
  }
  for (const rel of [
    "packages/shared/dist/index.js",
    "dist/gateway/main.js",
    "dist/overlay/index.html",
  ]) {
    if (existsSync(join(ROOT, rel))) info(`${rel}`, "已存在（npm run build 的产物）");
    else info(`${rel}`, "尚不存在 —— 跑 npm run build 之后应出现");
  }
}

async function loadShared() {
  try {
    return await import("@soforge/live-layout-shared");
  } catch (e) {
    record(
      "INFO",
      "@soforge/live-layout-shared 可导入",
      `导入失败：${e instanceof Error ? e.message : String(e)} —— 构建前属正常，先跑 npm run build`,
    );
    return null;
  }
}

function checkContract(shared) {
  if (!shared) return;
  pass(
    "契约常量可读",
    `envelope v${shared.ENVELOPE_VERSION}，槽位 ${Object.keys(shared.HUD_SLOTS).length} 个，` +
      `指标 ${shared.METRIC_KEYS.length} 项，画布 ${shared.TOKENS.canvas.label}，` +
      `safeInset ${shared.TOKENS.safeInset * 100}%`,
  );
}

async function main() {
  const started = Date.now();
  const shared = await loadShared();
  await checkNode();
  await checkNpm();
  await checkPnpm();
  await checkPorts(shared);
  await checkWorkspaces();
  await checkTooling();
  await checkDistWritable();
  checkContract(shared);

  console.log(`本机环境自检（npm run doctor · ${ROOT.replace(/\\/g, "/")}）`);
  console.log("");
  for (const r of results) {
    console.log(`  [${r.status}] ${r.label} — ${r.detail}`);
    if (r.next) console.log(`         下一步：${r.next}`);
  }
  const fails = results.filter((r) => r.status === "FAIL").length;
  const passes = results.filter((r) => r.status === "PASS").length;
  const infos = results.filter((r) => r.status === "INFO").length;
  console.log("");
  console.log(
    `结果：${passes} 通过 / ${fails} 失败 / ${infos} 记录，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
  if (fails > 0) {
    console.log("G0 未达成：按上面的「下一步」逐条修复后重跑 npm run doctor。");
    return 1;
  }
  console.log("G0 环境项通过（doctor 全绿）。");
  return 0;
}

process.exitCode = await main();

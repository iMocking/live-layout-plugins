/**
 * T-0.4 配置装载与「未配置」状态（docs/02 §6 / REQ-27 / REQ-26 / REQ-1 / DEC-1 / DEC-22）
 *
 * 覆盖 docs/03 T-0.4 验收方法里此前**没有任何测试覆盖**的一条：
 *   「删除真实配置后网关返回『未配置』状态而非退出」
 * （AC-A-03 / AC-A-32 同源）。
 *
 * 这里守的是 apps/gateway/src/bootstrap.ts 写在文件头的**文档化不变量**：
 *   任何 IO 失败（缺文件 / 不可读 / JSON 畸形 / 字段非法）都被吸收成状态对象，
 *   **不抛异常、不调用 process.exit**，因为 M1 的 WS 服务与状态端点要复用返回值。
 * 所以每个用例都做两件同样的事：
 *   1. 把 process.exit 换成会炸的替身 —— 一旦 bootstrap 想退出，测试立刻红；
 *   2. 断言返回的是 { state, message, missing, issues } 形状的可读状态。
 *
 * 夹具一律建在**仓库之外**的临时目录（不在扫描面里），用例结束即删除。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exampleConfigObject, isPlaceholderValue } from "@soforge/live-layout-shared/server";
import { gatewayPaths, loadBootstrap, redactedStatus } from "../../../dist/gateway/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const GATEWAY_ROOT = resolve(HERE, "..");
// 编译产物自 2026-12-15 起集中在仓库根 dist/gateway（仅产物集中，packages/shared/dist 原地不动）
const DIST_ROOT = resolve(GATEWAY_ROOT, "..", "..", "dist");

/** 房间号形态的值一律拼出来，避免在本仓库源码里落下裸数字字面量（REQ-1 的扫描面包含测试） */
const FAKE_ROOM_ID = ["ab", "c7", "d9"].join("");
const FAKE_CODE = ["co", "de1", "2x9"].join("");

const scratch = [];
function tempRepo({ withConfigDir = true } = {}) {
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-"));
  scratch.push(repoRoot);
  const paths = gatewayPaths({ repoRoot });
  // gatewayPaths 只算路径不建目录：夹具自己建，缺文件 ≠ 缺目录（两者都要能测到）
  if (withConfigDir) mkdirSync(paths.configDir, { recursive: true });
  return {
    paths,
    repoRoot,
    configDir: paths.configDir,
    configFile: paths.configFile,
    secretsFile: paths.secretsFile,
  };
}
after(() => {
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

/**
 * 核心不变量的执行器：loadBootstrap 既不许抛，也不许退出进程。
 * 用 try/finally 保证 process.exit 一定被还原。
 */
function loadWithoutExit(paths) {
  const original = process.exit;
  const originalCode = process.exitCode;
  let exitCalls = 0;
  process.exit = (code) => {
    exitCalls += 1;
    throw new Error(`loadBootstrap 不得调用 process.exit（收到 code=${String(code)}）`);
  };
  try {
    return {
      bootstrap: loadBootstrap(paths),
      exitCalls,
      exitCodeChanged: process.exitCode !== originalCode,
    };
  } finally {
    process.exit = original;
  }
}

function writeJson(abs, value) {
  writeFileSync(abs, JSON.stringify(value, null, 2), "utf8");
  return abs;
}
function validConfig(overrides = {}) {
  return { ...structuredClone(exampleConfigObject()), ...overrides };
}

/* ------------------------------------------------------------------ *
 * 1. 真实配置与密钥都不存在 —— 「未配置」，不是崩溃
 * ------------------------------------------------------------------ */

test("配置与密钥都缺失时进入未配置态，不抛错、不退出进程", () => {
  const t = tempRepo();
  assert.equal(existsSync(t.configFile), false, "夹具目录里不该有配置文件");

  const { bootstrap, exitCalls, exitCodeChanged } = loadWithoutExit(t.paths);

  assert.equal(exitCalls, 0, "T-0.4：缺配置必须返回状态，不能 process.exit");
  assert.equal(exitCodeChanged, false, "未配置态不得改动 process.exitCode");
  assert.equal(bootstrap.state, "unconfigured");
  assert.match(bootstrap.message, /未配置/);
  assert.match(bootstrap.message, /下一步/, "失败项必须给出下一步动作（docs/03 T-0.5 的口径）");
  assert.deepEqual(bootstrap.missing, [t.paths.configFile]);
  assert.deepEqual(bootstrap.issues, [], "文件缺失不是字段错误");
  assert.equal(bootstrap.config, undefined);
  assert.equal(bootstrap.room, undefined);
});

test("未配置态仍带可读摘要，且 redactedStatus 可直接给状态端点用", () => {
  const t = tempRepo();
  const { bootstrap } = loadWithoutExit(t.paths);
  const view = redactedStatus(bootstrap);

  assert.equal(view.state, "unconfigured");
  assert.equal(typeof view.message, "string");
  assert.ok(view.message.length > 0);
  assert.deepEqual(view.missing, [t.paths.configFile]);
  assert.deepEqual(view.issues, []);
  assert.equal(view.room, null);
  assert.equal(view.source, null, "没配置就没有数据源，但字段本身要在（REQ-34 的逐字段一致性）");
  // 序列化必须安全：不能因为含原文敏感值而被拒
  assert.doesNotThrow(() => JSON.stringify(view));
});

/* ------------------------------------------------------------------ *
 * 2. 配置在、密钥缺失 / 只有占位符 —— 同样是「未配置」
 * ------------------------------------------------------------------ */

test("配置合法但密钥缺失 —— 未配置，并点名缺哪个引用", () => {
  const t = tempRepo();
  writeJson(t.configFile, validConfig());
  assert.equal(existsSync(t.secretsFile), false);

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "unconfigured");
  assert.match(bootstrap.message, /未配置/);
  assert.match(bootstrap.message, /secrets\.local\.json/, "要指名缺哪个文件");
  assert.deepEqual(bootstrap.missing, ["secrets（未找到 config/secrets.local.json）"]);
  assert.match(bootstrap.message, /下一步/);
  assert.match(bootstrap.message, /secrets\.local\.json/, "要指名缺哪个文件");
  assert.equal(bootstrap.config?.source.active, "stub", "配置本身仍然合法可用");
  assert.equal(bootstrap.room.idRef, "primary");
  assert.equal(bootstrap.room.codeRef, "host");
  assert.equal(bootstrap.room.roomId, undefined, "未配置时不得凭空造出房间号");
  assert.equal(bootstrap.room.code, undefined);
  assert.equal(bootstrap.room.summary.startsWith("未配置"), true);
});

test("密钥文件在但两张表都空：未配置点名到具体引用名", () => {
  const t = tempRepo();
  writeJson(t.configFile, validConfig());
  writeJson(t.secretsFile, { rooms: {}, codes: {} });

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "unconfigured");
  assert.deepEqual([...bootstrap.missing].sort(), ["codes.host", "rooms.primary"]);
});

test("配置目录整个不存在（连 config/ 都没有）：仍是未配置而不是抛 ENOENT", () => {
  const t = tempRepo({ withConfigDir: false });
  assert.equal(existsSync(t.configDir), false);

  const { bootstrap, exitCalls, exitCodeChanged } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(exitCodeChanged, false);
  assert.equal(bootstrap.state, "unconfigured");
  assert.match(bootstrap.message, /overlay\.config\.example\.json/, "下一步要指向示例文件");
});

test("密钥只有占位符（示例值原样复制过来）仍算未配置，不是已配置", () => {
  const t = tempRepo();
  writeJson(t.configFile, validConfig());
  writeJson(t.secretsFile, {
    rooms: { primary: "<你的房间号>" },
    codes: { host: "<主播身份码>" },
  });

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "unconfigured");
  assert.ok(
    bootstrap.missing.some((m) => /占位值/.test(m)),
    JSON.stringify(bootstrap.missing),
  );
  assert.equal(isPlaceholderValue("<你的房间号>"), true);
});

test("密钥只填了一半：仍是未配置，并只点名缺的那一项", () => {
  const t = tempRepo();
  writeJson(t.configFile, validConfig());
  writeJson(t.secretsFile, { rooms: { primary: FAKE_ROOM_ID }, codes: {} });

  const { bootstrap } = loadWithoutExit(t.paths);
  assert.equal(bootstrap.state, "unconfigured");
  assert.deepEqual(bootstrap.missing, ["codes.host"]);
});

test("两个引用都齐了才进入 ready，且 summary 已脱敏", () => {
  const t = tempRepo();
  writeJson(t.configFile, validConfig());
  writeJson(t.secretsFile, { rooms: { primary: FAKE_ROOM_ID }, codes: { host: FAKE_CODE } });

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "ready");
  assert.match(bootstrap.message, /已配置/);
  assert.equal(bootstrap.room.roomId, FAKE_ROOM_ID);
  assert.deepEqual(bootstrap.room.summary.includes(FAKE_ROOM_ID), false, "摘要不得回显房间号");
  assert.match(bootstrap.room.summary, /code=set\(len=\d+\)/, "只说在不在、多长（REQ-34）");

  const view = redactedStatus(bootstrap);
  const dump = JSON.stringify(view);
  assert.equal(dump.includes(FAKE_ROOM_ID), false, "状态端点不得含房间号原文（REQ-21 / REQ-34）");
  assert.equal(dump.includes(FAKE_CODE), false, "状态端点不得含身份码原文");
  assert.equal(view.room.idRef, "primary");
  assert.equal(view.room.codeRef, "host");
});

/* ------------------------------------------------------------------ *
 * 3. 文件在但内容坏 —— invalid，且给字段级错误名，同样不抛不退出
 * ------------------------------------------------------------------ */

test("配置 JSON 语法错误：invalid 状态而不是未捕获异常", () => {
  const t = tempRepo();
  writeFileSync(t.configFile, "{ this is not json", "utf8");

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0, "畸形 JSON 也不得让网关退出");
  assert.equal(bootstrap.state, "invalid");
  assert.match(bootstrap.message, /无法读取/);
  assert.equal(bootstrap.issues.length, 1);
  assert.equal(bootstrap.issues[0].path, "(file)");
  assert.equal(bootstrap.issues[0].code, "type");
});

test("配置字段非法：invalid 状态 + 字段级错误名", () => {
  const t = tempRepo();
  const raw = validConfig();
  raw.audio.volume = 42;
  raw.source.active = "bilibili";
  writeJson(t.configFile, raw);

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "invalid");
  assert.ok(bootstrap.issues.length >= 2, JSON.stringify(bootstrap.issues));
  const named = bootstrap.issues.map((i) => `${i.code}@${i.path}`).sort();
  assert.deepEqual(named, ["enum@source.active", "max@audio.volume"]);
  assert.equal(bootstrap.config, undefined, "非法配置不得带进运行时");
  assert.match(bootstrap.message, /下一步/, "要给出修复动作");
});

test("密钥文件畸形 JSON：invalid，并且仍保留已校验通过的配置", () => {
  const t = tempRepo();
  writeJson(t.configFile, validConfig());
  writeFileSync(t.secretsFile, "nonsense", "utf8");

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "invalid");
  assert.equal(bootstrap.issues[0].path, "secrets");
  assert.equal(bootstrap.config?.room.idRef, "primary");
});

/* ------------------------------------------------------------------ *
 * 4. 纯 IO 层的契约：读不到 ≠ 报错
 * ------------------------------------------------------------------ */

test("readJsonFile 把缺文件与坏文件区分为 missing / invalid-json", async () => {
  const mod = await import("../../../dist/gateway/paths.js");
  const t = tempRepo();
  assert.deepEqual(mod.readJsonFile(t.configFile).reason, "missing");
  assert.equal(mod.readJsonFile(t.configFile).ok, false);

  writeJson(t.configFile, { a: 1 });
  const back = mod.readJsonFile(t.configFile);
  assert.equal(back.ok, true);
  assert.deepEqual(back.value, { a: 1 });

  writeFileSync(t.configFile, "[", "utf8");
  assert.equal(mod.readJsonFile(t.configFile).reason, "invalid-json");
});

test("gatewayPaths 从包内位置回溯到仓库根，不依赖固定相对深度", () => {
  const p = gatewayPaths();
  const expectedRoot = resolve(GATEWAY_ROOT, "..", "..");
  assert.equal(resolve(p.repoRoot), expectedRoot);
  assert.equal(resolve(p.configDir), join(expectedRoot, "config"));
  assert.match(p.configFile.replace(/\\/g, "/"), /config\/overlay\.config\.local\.json$/);
  assert.match(p.secretsFile.replace(/\\/g, "/"), /config\/secrets\.local\.json$/);
  assert.match(p.filterFile.replace(/\\/g, "/"), /config\/danmaku-filter\.local\.txt$/);
});

/* ------------------------------------------------------------------ *
 * 5. 入口进程级验收：真跑一次 main.js，rc 必须是 0（不是「退出码非 0 的崩溃」）
 * ------------------------------------------------------------------ */

test("npm 入口 main.js 在无配置的本机环境返回 0 并打印脱敏状态，而不是退出", () => {
  const mainJs = join(DIST_ROOT, "gateway", "main.js");
  assert.equal(existsSync(mainJs), true, "先跑 npm run build");

  const r = spawnSync(process.execPath, [mainJs, "--json"], {
    encoding: "utf8",
    cwd: GATEWAY_ROOT,
  });
  assert.equal(r.status, 0, `网关入口不得因缺配置而失败：${r.stderr}`);
  assert.equal(r.error, undefined, String(r.error));

  const view = JSON.parse(r.stdout);
  assert.equal(typeof view.state, "string");
  assert.ok(["ready", "unconfigured", "invalid"].includes(view.state), view.state);
  assert.equal(Object.hasOwn(view, "message"), true);
  assert.equal(Object.hasOwn(view, "missing"), true);

  // 真值只可能来自本机 gitignore 文件；产物与日志都不该带出去
  const dump = JSON.stringify(view);
  for (const leak of ["access_secret", "sessdata", "buvid"]) {
    assert.equal(new RegExp(`${leak}\\s*[:=]\\s*["']?[A-Za-z0-9]`).test(dump), false, leak);
  }
  assert.equal(
    readFileSync(mainJs, "utf8").includes("process.exit("),
    false,
    "入口不用 process.exit 表达状态",
  );
});

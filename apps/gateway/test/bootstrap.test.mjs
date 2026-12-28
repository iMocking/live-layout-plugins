/**
 * T-0.4 配置装载与「未配置」状态（docs/02 §6 / REQ-27 / REQ-26 / DEC-22 / DEC-84 / DEC-95 / DEC-100）
 *
 * 本文件是 Go 侧 `internal/runtimecfg/bootstrap_test.go` 的逐条对译（DEC-108 的两端同测纪律）：
 * 装载三态、两份 YAML 的深合并、secrets 段剥除、DEC-100 的「只点名必需引用」——
 * 用例名、夹具形制与断言判据都跟着那 13 条走，另加三条只属于 Node 载体的（`readYamlFile`
 * 的原因码、`gatewayPaths` 的仓库根回溯、`main.js` 在无配置环境下的退出码）。
 *
 * 覆盖 docs/03 T-0.4 验收方法里此前**没有任何测试覆盖**的一条：
 *   「删除真实配置后网关返回『未配置』状态而非退出」（AC-A-03 / AC-A-32 同源）。
 *
 * 这里守的是 apps/gateway/src/infrastructure/config/bootstrap.ts 写在文件头的**文档化不变量**：
 *   任何 IO 失败（缺文件 / 不可读 / YAML 畸形 / 字段非法）都被吸收成状态对象，
 *   **不抛异常、不调用 process.exit**，因为状态端点与 WS 服务要复用返回值。
 * 所以每个用例都做两件同样的事：
 *   1. 把 process.exit 换成会炸的替身 —— 一旦 bootstrap 想退出，测试立刻红；
 *   2. 断言返回的是 { state, message, missing, issues } 形状的可读状态。
 *
 * 夹具一律建在**仓库之外**的临时目录（不在扫描面里），用例结束即删除。
 * 房间号形态的原文一律拼出来，避免在本仓库源码里落下裸数字字面量（REQ-1 的扫描面包含测试）。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import {
  exampleConfigDocument,
  exampleConfigObject,
  isPlaceholderValue,
} from "@soforge/live-layout-shared/server";
import { gatewayPaths, loadBootstrap, redactedStatus } from "../../../dist/gateway-node/index.js";
import { readYamlFile } from "../../../dist/gateway-node/infrastructure/config/paths.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const GATEWAY_ROOT = resolve(HERE, "..");
// 编译产物在仓库根 dist/gateway-node：`dist/gateway` 那五个文件是 Go 交付物（DEC-90 单文件 exe
// 的构建落点，test/build-outdir.test.mjs 数的是它们），Node 并行开发载体不能与之共用目录（DEC-108）
const DIST_ROOT = resolve(GATEWAY_ROOT, "..", "..", "dist");

const FIXTURE_ROOM_ID = "7".repeat(8);
const FIXTURE_ROOM_CODE = ["zq", "7f", "d2"].join("");

const scratch = [];
/**
 * 造一份指向临时目录的路径集。`gatewayPaths` 只算路径不建目录：夹具自己建，
 * 缺文件 ≠ 缺目录（两者都要能测到）。
 */
function tempRepo({ withConfigDir = true } = {}) {
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-"));
  scratch.push(repoRoot);
  const paths = gatewayPaths({ repoRoot });
  if (withConfigDir) mkdirSync(paths.configDir, { recursive: true });
  return {
    paths,
    repoRoot,
    configDir: paths.configDir,
    baseFile: paths.configBaseFile,
    localFile: paths.configLocalFile,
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

/** 对译 Go 的 mustWrite：目录自己补，正文按字面写（钉住真正的 YAML 入口） */
function writeYamlText(abs, text) {
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}
function writeYaml(abs, value) {
  return writeYamlText(abs, stringify(value));
}
/** 合法但不含 secrets 的配置（Go 的 validConfigYAML 同形制） */
const validConfigText = () => stringify(exampleConfigObject());
/** 入库模板：带 `_doc` 与 secrets 占位段（Go 的 templateConfigYAML 同形制） */
const templateConfigText = () => stringify(exampleConfigDocument());

/* ------------------------------------------------------------------ *
 * 泄漏自检（与 Go 同两条尺；redact 包的 cookie 正则在 Node 侧可用，这里仍本地复刻）
 * ------------------------------------------------------------------ */
const BARE_DIGIT_RUN = /[0-9]{6,10}/;
const CREDENTIAL_ASSIGN = /(access_secret|access_key|sessdata|buvid3|bili_jct|cookie)\s*[=:]/i;

/* ------------------------------------------------------------------ *
 * 1. 模板缺失 / 目录缺失 —— 「未配置」，不是崩溃
 * ------------------------------------------------------------------ */

test("模板缺失但本机覆盖存在：进入未配置态，且不拿覆盖顶替模板", () => {
  const t = tempRepo();
  // 本机覆盖存在也不能顶替入库模板：缺 config.yaml 就是未配置态
  writeYamlText(t.localFile, "thresholds:\n  giftCoin: 123\n");
  assert.equal(existsSync(t.baseFile), false, "夹具目录里不该有入库模板");

  const { bootstrap, exitCalls, exitCodeChanged } = loadWithoutExit(t.paths);

  assert.equal(exitCalls, 0, "T-0.4：缺配置必须返回状态，不能 process.exit");
  assert.equal(exitCodeChanged, false, "未配置态不得改动 process.exitCode");
  assert.equal(bootstrap.state, "unconfigured");
  assert.match(bootstrap.message, /未配置/);
  assert.match(bootstrap.message, /下一步/, "失败项必须给出下一步动作（docs/03 T-0.5 的口径）");
  assert.match(
    bootstrap.message,
    /config\.yaml/,
    "下一步要指向从版本库恢复的入库模板（DEC-84：模板入库，不再指 example 文件）",
  );
  assert.ok(bootstrap.message.includes(t.paths.configBaseFile), "文案要给出模板的完整路径");
  assert.deepEqual(bootstrap.missing, [t.paths.configBaseFile]);
  assert.deepEqual(bootstrap.issues, [], "文件缺失不是字段错误");
  assert.equal(bootstrap.config, undefined);
  assert.equal(bootstrap.room, undefined);
  assert.equal(bootstrap.paths.configBaseFile, t.paths.configBaseFile, "装载结果要原样带回路数集");
});

test("未配置态仍带可读摘要，且 redactedStatus 可直接给状态端点用", () => {
  const t = tempRepo();
  const { bootstrap } = loadWithoutExit(t.paths);
  const view = redactedStatus(bootstrap);

  assert.equal(view.state, "unconfigured");
  assert.equal(typeof view.message, "string");
  assert.ok(view.message.length > 0);
  assert.deepEqual(view.missing, [t.paths.configBaseFile]);
  assert.deepEqual(view.issues, [], "issues 要编成空数组而不是缺键");
  assert.equal(view.room, null);
  assert.equal(view.source, null, "没配置就没有数据源，但字段本身要在（REQ-34 的逐字段一致性）");
  assert.equal(view.thresholds, null);
  assert.deepEqual(Object.keys(view), [
    "state",
    "message",
    "missing",
    "issues",
    "source",
    "thresholds",
    "room",
  ]);
  // 序列化必须安全：不能因为含原文敏感值而被拒
  assert.doesNotThrow(() => JSON.stringify(view));
});

test("配置目录整个不存在（连 config/ 都没有）：仍是未配置而不是抛 ENOENT", () => {
  const t = tempRepo({ withConfigDir: false });
  assert.equal(existsSync(t.configDir), false);

  const { bootstrap, exitCalls, exitCodeChanged } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(exitCodeChanged, false);
  assert.equal(bootstrap.state, "unconfigured");
  assert.equal(bootstrap.missing.length, 1);
  assert.match(bootstrap.message, /config\/config\.yaml/, "下一步要指向入库模板");
});

/* ------------------------------------------------------------------ *
 * 2. 文件在但内容坏 —— invalid，且给字段级错误名，同样不抛不退出
 * ------------------------------------------------------------------ */

test("模板 YAML 语法错误：invalid 状态而不是未捕获异常", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, "source: [stub\n");

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0, "畸形 YAML 也不得让网关退出");
  assert.equal(bootstrap.state, "invalid");
  assert.match(bootstrap.message, /无法读取/);
  assert.equal(bootstrap.issues.length, 1);
  assert.equal(bootstrap.issues[0].path, "(file)");
  assert.equal(bootstrap.issues[0].code, "type");
  assert.equal(bootstrap.issues[0].expected, "yaml");
  assert.equal(bootstrap.issues[0].received, "invalid-yaml");
  assert.equal(bootstrap.config, undefined, "非法配置不得带进运行时");
});

test("模板字段非法：invalid + 逐条字段级错误名", () => {
  const t = tempRepo();
  const raw = structuredClone(exampleConfigObject());
  raw.audio.volume = 42;
  raw.source.active = "bilibili";
  writeYaml(t.baseFile, raw);

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "invalid");
  assert.ok(bootstrap.issues.length >= 2, "要给逐条字段级错误名");
  const named = bootstrap.issues.map((i) => `${i.code}@${i.path}`).join(",");
  assert.equal(named, "enum@source.active,max@audio.volume");
  assert.match(bootstrap.message, /下一步/);
  assert.ok(bootstrap.message.includes(t.paths.configLocalFile), "修复动作要点名本机覆盖");
  assert.ok(bootstrap.message.includes(t.paths.configBaseFile), "修复动作要点名模板");
  assert.match(bootstrap.message, /配置字段非法：/, "messageFor 的拼法");
  assert.equal(bootstrap.config, undefined);
});

test("本机覆盖 YAML 语法错误：invalid，并指名本机覆盖那一侧", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, validConfigText());
  writeYamlText(t.localFile, "audio: [1, 2\n");

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "invalid");
  assert.match(bootstrap.message, /本机覆盖配置无法读取/);
  assert.equal(bootstrap.issues.length, 1);
  assert.equal(bootstrap.issues[0].path, "(file)");
  assert.equal(bootstrap.issues[0].expected, "yaml");
  assert.equal(bootstrap.issues[0].received, "invalid-yaml");
  assert.equal(bootstrap.config, undefined);
});

/**
 * 装载侧的脱敏臂（REQ-34 / DEC-87 / DEC-108 两侧同改）
 *
 * `yaml` 包的 `prettifyError`（node_modules/yaml/dist/errors.js:22-57）会把**出错那行的原文**
 * 连同 `^` 指示符拼进 `error.message`，指针落在行首时还要多带上一行；而本机凭据与内联名单
 * 就住在同一份 `config.local.yaml` 里（DEC-85 / DEC-95 / DEC-100）。于是运维手滑敲一个 tab
 * 缩进，房间号那行就跟着 `Bootstrap.message` 进 `/status` 的 config 块
 * （`interfaces/http/http-face.ts`）——退役前的名单是独立 `.txt`，这条泄漏面还不存在，DEC-85 内联之后它才成为问题。
 * Go 侧 `yaml.v3` 的文案本来只有 `yaml: line N: …`，不带源码摘录，两侧按同一形制对齐。
 */
test("本机覆盖的 YAML 语法错误只给码与行列，不回显出错行原文（secrets 同文件）", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, validConfigText());
  const leaky = `secrets:\n  rooms:\n    primary: "${FIXTURE_ROOM_ID}"\n\t  extra: 1\n`;
  writeYamlText(t.localFile, leaky);

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0, "畸形 YAML 也不得让网关退出");
  assert.equal(bootstrap.state, "invalid");
  assert.equal(
    bootstrap.message.includes(FIXTURE_ROOM_ID),
    false,
    "房间号随 YAML 错误文案进了 Bootstrap.message，而它外显在 /status",
  );
  assert.equal(bootstrap.issues[0].message.includes(FIXTURE_ROOM_ID), false);
  assert.match(
    bootstrap.message,
    /at line \d+, column \d+/,
    "行列定位是运维改文件的唯一线索，不能一起抹掉",
  );
  assert.equal(readFileSync(t.localFile, "utf8"), leaky, "装载是只读路径，却动了盘");

  const brief = readYamlFile(t.localFile);
  assert.equal(brief.ok, false);
  assert.equal(brief.reason, "invalid-yaml");
  assert.equal(
    brief.detail.includes(FIXTURE_ROOM_ID),
    false,
    "readYamlFile 的 detail 带出了凭据行",
  );
  assert.match(brief.detail, /（TAB_AS_INDENT） at line 4, column 1$/, "错误码与行列都要留下");
});

test("本机覆盖为空 / 只有空白 / 只有注释：按缺省处理，模板照常生效", () => {
  for (const [name, content] of [
    ["空文件", ""],
    ["只有空白", "  \n\n   \n"],
    ["只有注释", "# 本机覆盖先留空\n# 待填 secrets\n"],
  ]) {
    const t = tempRepo();
    writeYamlText(t.baseFile, validConfigText());
    writeYamlText(t.localFile, content);

    const { bootstrap } = loadWithoutExit(t.paths);
    assert.notEqual(bootstrap.state, "invalid", `${name}：空/纯注释本机覆盖不该把配置打成 invalid`);
    assert.equal(bootstrap.state, "unconfigured", `${name}：模板无密钥时应为未配置态`);
    assert.equal(bootstrap.config?.source?.active, "stub", `${name}：模板配置要保留下来`);
    assert.deepEqual(bootstrap.issues, [], `${name}：不应产生字段级 issue`);
  }
});

test("非法值来自本机覆盖：合并后才判非法，两份文件都要点名", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, validConfigText());
  writeYamlText(t.localFile, "audio:\n  volume: 42\n");

  const { bootstrap } = loadWithoutExit(t.paths);
  assert.equal(bootstrap.state, "invalid");
  assert.equal(bootstrap.issues.length, 1);
  assert.equal(bootstrap.issues[0].path, "audio.volume");
  assert.equal(bootstrap.issues[0].code, "max");
  assert.equal(bootstrap.issues[0].expected, "<= 1");
  assert.equal(bootstrap.issues[0].received, "number");
  assert.ok(bootstrap.message.includes(t.paths.configLocalFile));
  assert.ok(bootstrap.message.includes(t.paths.configBaseFile));
  assert.equal(bootstrap.config, undefined);
});

test("本机覆盖位置被目录占住（不可读）：invalid 且原因码是 unreadable", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, validConfigText());
  mkdirSync(t.localFile, { recursive: true });

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "invalid");
  assert.ok(
    bootstrap.message.includes("本机覆盖配置无法读取（unreadable）"),
    `文案要说明不可读：${bootstrap.message}`,
  );
  assert.equal(bootstrap.issues[0].received, "unreadable");
});

/* ------------------------------------------------------------------ *
 * 3. 配置合法但密钥缺失 / 占位 / 只填一半（DEC-95 内联形制 / DEC-100）
 * ------------------------------------------------------------------ */

test("模板合法但本机覆盖没有 secrets 段：未配置，点名到 config.local.yaml 的 secrets 段", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, validConfigText());
  // 本机覆盖缺省是合法的（不算错）

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "unconfigured");
  assert.deepEqual(bootstrap.missing, ["secrets（未找到 config/config.local.yaml 的 secrets 段）"]);
  assert.ok(bootstrap.message.includes(t.paths.configLocalFile), "文案要指向本机覆盖文件");
  assert.match(bootstrap.message, /secrets 段/);
  assert.match(bootstrap.message, /下一步/);
  assert.match(bootstrap.message, /secrets\.rooms\.primary/, "下一步要点名引用名（DEC-100）");
  assert.match(bootstrap.message, /secrets\.codes\.host/);
  assert.equal(bootstrap.config?.source?.active, "stub", "配置本身仍然合法可用");
  assert.equal(bootstrap.config?.secrets, undefined, "secrets 段必须在校验前剥掉");
  assert.equal(bootstrap.room?.idRef, "primary");
  assert.equal(bootstrap.room?.codeRef, "host");
  assert.equal(bootstrap.room?.roomId, undefined, "未配置时不得凭空造出房间号");
  assert.equal(bootstrap.room?.code, undefined);
  assert.match(bootstrap.room?.summary ?? "", /^未配置/);
  assert.ok(
    bootstrap.message.startsWith(`${bootstrap.room.summary}。下一步：`),
    "message 要以 room.summary 起头，不重复「未配置」前缀",
  );
});

test("入库模板自带 secrets 占位段：占位值仍算未配置，且标出「占位值」", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, templateConfigText());

  const { bootstrap } = loadWithoutExit(t.paths);
  assert.equal(bootstrap.state, "unconfigured");
  const joint = bootstrap.missing.join("|");
  assert.ok(joint.includes("rooms.primary（占位值）"), JSON.stringify(bootstrap.missing));
  assert.ok(joint.includes("codes.host（占位值）"), JSON.stringify(bootstrap.missing));
  assert.ok(bootstrap.config, "模板本身要仍然可用");
  assert.equal(bootstrap.config.secrets, undefined, "模板的 secrets 段不得进入运行时 config");
  assert.equal(isPlaceholderValue("<你的房间号>"), true);
});

test("本机覆盖只填房号：missing 只剩身份码那一条", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, templateConfigText());
  writeYamlText(t.localFile, `secrets:\n  rooms:\n    primary: "${FIXTURE_ROOM_ID}"\n`);

  const { bootstrap } = loadWithoutExit(t.paths);
  assert.equal(bootstrap.state, "unconfigured");
  assert.deepEqual(bootstrap.missing, ["codes.host（占位值）"]);
  assert.equal(bootstrap.room?.roomId, FIXTURE_ROOM_ID, "已填的 rooms 要反映在解析结果里");
  assert.equal(bootstrap.room?.code, undefined);
  assert.equal(
    bootstrap.config?.secrets,
    undefined,
    "深合并后的 secrets 同样不得进入运行时 config",
  );
});

test("两个引用都齐了才进入 ready，且 summary 与视图都不回显原文", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, templateConfigText());
  // 本机覆盖只写差异键：改一个阈值 + 填真密钥；其余字段沿用模板默认值
  writeYamlText(
    t.localFile,
    "thresholds:\n" +
      "  giftCoin: 88\n" +
      "secrets:\n" +
      `  rooms:\n    primary: "${FIXTURE_ROOM_ID}"\n` +
      `  codes:\n    host: "${FIXTURE_ROOM_CODE}"\n`,
  );

  const { bootstrap, exitCalls } = loadWithoutExit(t.paths);
  assert.equal(exitCalls, 0);
  assert.equal(bootstrap.state, "ready", bootstrap.message);
  assert.match(bootstrap.message, /^已配置：/);
  assert.deepEqual(bootstrap.issues, []);
  assert.deepEqual(bootstrap.missing, []);
  assert.equal(bootstrap.room?.roomId, FIXTURE_ROOM_ID, "房间原文只进本机内存");
  assert.equal(
    (bootstrap.room?.summary ?? "").includes(FIXTURE_ROOM_ID),
    false,
    "摘要不得回显房间号",
  );
  assert.match(bootstrap.room?.summary ?? "", /code=set\(len=\d+\)/, "只说在不在、多长（REQ-34）");
  assert.equal(bootstrap.config?.secrets, undefined, "secrets 段必须在校验前剥掉");
  assert.equal(bootstrap.config?.thresholds?.giftCoin, 88, "本机覆盖要生效");
  assert.equal(bootstrap.config?.audio?.enabled, true, "模板里未被覆盖的默认值必须保留（深合并）");
  assert.equal(bootstrap.config?.source?.active, "stub");
  const configDump = JSON.stringify(bootstrap.config);
  assert.equal(configDump.includes(FIXTURE_ROOM_ID), false, "运行时 config 不得带密钥原文");
  assert.equal(configDump.includes(FIXTURE_ROOM_CODE), false);
  assert.equal("secrets" in (bootstrap.config ?? {}), false);

  const view = redactedStatus(bootstrap);
  assert.deepEqual(Object.keys(view), [
    "state",
    "message",
    "missing",
    "issues",
    "source",
    "thresholds",
    "room",
  ]);
  assert.deepEqual(Object.keys(view.room), ["idRef", "codeRef", "summary"]);
  assert.equal(view.room.idRef, "primary");
  assert.equal(view.room.codeRef, "host");
  assert.equal(view.source.active, "stub");
  assert.equal(view.thresholds.giftCoin, 88);

  // 状态端点的脱敏判据：房间号 / 身份码原文一律不出（REQ-34 / REQ-21）
  const dump = JSON.stringify(view);
  assert.equal(dump.includes(FIXTURE_ROOM_ID), false, "状态端点不得含房间号原文");
  assert.equal(dump.includes(FIXTURE_ROOM_CODE), false, "状态端点不得含身份码原文");
  assert.equal(BARE_DIGIT_RUN.test(dump), false, `视图里仍有房间号形态的裸数字串：${dump}`);
  assert.equal(CREDENTIAL_ASSIGN.test(dump), false, `视图里仍有赋值形制的密钥：${dump}`);
});

test("未配置态的 issues / missing 是可编码的空数组，视图不带敏感形态", () => {
  const t = tempRepo({ withConfigDir: false });
  const { bootstrap } = loadWithoutExit(t.paths);
  const encoded = JSON.stringify(redactedStatus(bootstrap));
  assert.ok(encoded.includes('"issues":[]'), encoded);
  assert.ok(encoded.includes('"missing":['), encoded);
  assert.equal(encoded.includes(FIXTURE_ROOM_ID), false);
  assert.equal(encoded.includes(FIXTURE_ROOM_CODE), false);
  assert.equal(encoded.includes("access_secret="), false);
});

test("Bootstrap.secrets 只作进程内传递：DSN 不进脱敏视图（DEC-87 / REQ-34）", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, templateConfigText());
  const dsn = "postgres://dbuser@localhost:5432/dbname";
  writeYamlText(
    t.localFile,
    "secrets:\n" +
      `  rooms:\n    primary: "${FIXTURE_ROOM_ID}"\n` +
      `  codes:\n    host: "${FIXTURE_ROOM_CODE}"\n` +
      `  databases:\n    events:\n      dsn: "${dsn}"\n`,
  );

  const { bootstrap } = loadWithoutExit(t.paths);
  assert.equal(bootstrap.state, "ready", `${bootstrap.state} / ${bootstrap.message}`);
  assert.ok(bootstrap.secrets?.databases, "secrets 要带出 databases（eventstore 解析 DSN 用）");
  const view = redactedStatus(bootstrap);
  assert.equal("secrets" in view, false, "RedactedStatus 不得含 secrets 键");
  const encoded = JSON.stringify(view);
  assert.equal(encoded.includes(dsn), false, `脱敏视图泄漏了 DSN：${encoded}`);
  assert.equal(encoded.includes(FIXTURE_ROOM_ID), false);
  assert.equal(encoded.includes(FIXTURE_ROOM_CODE), false);
});

/* ------------------------------------------------------------------ *
 * 4. DEC-100 的装载面：enhancer 不为身份码判「未配置」
 * ------------------------------------------------------------------ */

test("enhancer 通道只填房号就算就绪，且下一步文案不再点名身份码（DEC-100）", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, templateConfigText());
  writeYamlText(
    t.localFile,
    "source:\n  active: enhancer\n  enhancer:\n    enabled: true\n    ackRisk: true\n" +
      `secrets:\n  rooms:\n    primary: "${FIXTURE_ROOM_ID}"\n`,
  );

  const { bootstrap } = loadWithoutExit(t.paths);
  assert.equal(bootstrap.state, "ready", `${bootstrap.state} / ${bootstrap.message}`);
  assert.equal(bootstrap.room?.needCode, false, "Room.needCode 要为假");
  assert.equal(bootstrap.message.includes("secrets.codes."), false, "就绪态文案不该点身份码的名");
  assert.equal(bootstrap.config?.source?.active, "enhancer", "本机覆盖的通道名要落进生效配置");
});

test("对照臂：同样的 secrets 换成 stub 通道，身份码就算回缺项", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, templateConfigText());
  writeYamlText(t.localFile, `secrets:\n  rooms:\n    primary: "${FIXTURE_ROOM_ID}"\n`);

  const { bootstrap } = loadWithoutExit(t.paths);
  assert.equal(bootstrap.state, "unconfigured");
  assert.deepEqual(bootstrap.missing, ["codes.host（占位值）"]);
  assert.match(bootstrap.message, /secrets\.codes\.host/);
  assert.match(bootstrap.message, /secrets\.rooms\.primary/);
});

test("enhancer 且房号也没填：缺项只剩房号，文案只指房号", () => {
  const t = tempRepo();
  writeYamlText(t.baseFile, templateConfigText());
  writeYamlText(
    t.localFile,
    "source:\n  active: enhancer\n  enhancer:\n    enabled: true\n    ackRisk: true\n",
  );

  const { bootstrap } = loadWithoutExit(t.paths);
  assert.equal(bootstrap.state, "unconfigured");
  assert.deepEqual(bootstrap.missing, ["rooms.primary（占位值）"]);
  assert.equal(bootstrap.message.includes("secrets.codes.host"), false, "免掉的键不许出现在文案里");
  assert.ok(bootstrap.message.startsWith(`${bootstrap.room.summary}。下一步：`));
});

/* ------------------------------------------------------------------ *
 * 5. 装载器自身的形制（只属于 Node 载体的三条）
 * ------------------------------------------------------------------ */

test("readYamlFile 把缺文件 / 坏语法 / 不可读区分为 missing / invalid-yaml / unreadable", () => {
  const t = tempRepo();
  assert.deepEqual(readYamlFile(t.baseFile), { ok: false, reason: "missing", detail: t.baseFile });

  writeYamlText(t.baseFile, "source: [stub\n");
  const bad = readYamlFile(t.baseFile);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "invalid-yaml");

  mkdirSync(join(t.configDir, "nested"), { recursive: true });
  const dir = readYamlFile(join(t.configDir, "nested"));
  assert.equal(dir.ok, false);
  assert.equal(dir.reason, "unreadable");

  // 空文件解析成 null：调用方要能把它和 `{}` 区分开
  writeYamlText(t.localFile, "");
  assert.deepEqual(readYamlFile(t.localFile), { ok: true, value: null });
});

test("gatewayPaths 从包内位置回溯到仓库根，不依赖固定相对深度", () => {
  const t = tempRepo();
  assert.equal(t.paths.repoRoot, t.repoRoot);
  assert.equal(t.paths.configBaseFile, join(t.repoRoot, "config", "config.yaml"));
  assert.equal(t.paths.configLocalFile, join(t.repoRoot, "config", "config.local.yaml"));
  assert.equal(t.paths.rundownFile, join(t.repoRoot, "data", "rundown.local.json"));
  // 仓库内的真实装载点：dist/gateway-node 下也要能回溯到同一仓库根
  assert.equal(gatewayPaths().repoRoot, resolve(DIST_ROOT, ".."));
});

test("npm 入口 main.js 在现盘环境下返回 0 并打印脱敏状态，而不是退出", () => {
  const mainJs = join(DIST_ROOT, "gateway-node", "main.js");
  assert.equal(existsSync(mainJs), true, "先跑 npm run build:gateway-node");

  const r = spawnSync(process.execPath, [mainJs, "--json"], {
    encoding: "utf8",
    cwd: GATEWAY_ROOT,
    timeout: 20_000,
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
    assert.equal(
      new RegExp(`${leak}\\s*[:=]\\s*["']?[A-Za-z0-9]`).test(dump),
      false,
      `入口输出含 ${leak} 的赋值形制`,
    );
  }
  assert.equal(dump.includes(FIXTURE_ROOM_CODE), false, "入口输出不得含身份码原文");
  assert.equal(
    readFileSync(mainJs, "utf8").includes("process.exit("),
    false,
    "入口不用 process.exit 表达状态",
  );
});

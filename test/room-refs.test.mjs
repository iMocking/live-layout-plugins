/**
 * T-0.4 房间号 / 身份码的引用机制（docs/02 §6 / REQ-1 / REQ-27 / REQ-21 / DEC-1 / DEC-22）
 *
 * 补上 docs/03 T-0.4 验收方法的最后一段与 AC-A-01 / AC-A-03：
 *   「对仓库做字面量扫描，房间号/身份码形态命中为 0」
 *   「真实配置与密钥与名单文件均在忽略路径内；示例文件每字段有说明且不含真实值」
 *
 * 断言的不是「看起来没有」，而是**机制本身**：
 *   配置文件里只有引用名（room.idRef / room.codeRef），
 *   真值只存在于被 gitignore 的 config/config.local.yaml 的 secrets 段里，
 *   两边靠引用名对接。把入库模板原样复制过去必须仍然停在「未配置」，
 *   否则模板就成了能直接跑起来的假凭据。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  isPlaceholderValue,
  resolveRoomRefs,
  validateOverlayConfig,
} from "@soforge/live-layout-shared/server";
import { looksLikeRealValue } from "@soforge/live-layout-shared/dev";
import { scanText } from "../scripts/lib/scan.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CONFIG_TEMPLATE = join(REPO_ROOT, "config", "config.yaml");
const GITIGNORE = join(REPO_ROOT, ".gitignore");

const configExample = parseYaml(readFileSync(CONFIG_TEMPLATE, "utf8"));
const secretsExample = configExample.secrets;
const gitignore = readFileSync(GITIGNORE, "utf8");

/** 运行时 config 在校验前已剥掉 secrets 段（装载器与 SaveTheme 同口径） */
function configWithoutSecrets() {
  const clone = structuredClone(configExample);
  delete clone.secrets;
  return clone;
}

/** 房间号形态：5 位以上的纯数字。真值只允许出现在这个形态里，所以引用名绝不能是它 */
const ROOM_NUMBER_SHAPE = /^[0-9]{5,}$/;
const REF_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** 递归摊平对象成 [路径, 标量值] 列表 */
function leaves(node, prefix = "") {
  if (node === null || typeof node !== "object") return [[prefix, node]];
  return Object.entries(node).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k));
}

/* ------------------------------------------------------------------ *
 * 1. 配置文件只有引用名
 * ------------------------------------------------------------------ */

test("示例配置的 room 段只有 idRef / codeRef 两个键，没有任何真值键", () => {
  assert.deepEqual(Object.keys(configExample.room).sort(), ["codeRef", "idRef"]);
  for (const key of [
    "id",
    "roomId",
    "room_id",
    "room_no",
    "房间号",
    "code",
    "accessKey",
    "accessSecret",
  ]) {
    assert.equal(key in configExample.room, false, `配置文件不该出现 ${key}`);
  }
});

test("idRef / codeRef 是引用名形态，不是房间号 / 身份码形态", () => {
  for (const key of ["idRef", "codeRef"]) {
    const value = configExample.room[key];
    assert.equal(typeof value, "string", `${key} 必须是字符串`);
    assert.match(value, REF_NAME, `${key} 必须是短引用名：${value}`);
    assert.equal(ROOM_NUMBER_SHAPE.test(value), false, `${key} 不能是房间号形态`);
    assert.equal(
      looksLikeRealValue(value),
      false,
      `${key} 不该长得像真值（应像 primary / host 这种标签）`,
    );
    assert.ok(isPlaceholderValue(value) === false || value.length <= 12, `${key} 是本机可改的标签`);
  }
});

test("模板全文没有任何密钥/房间号形态的字面量（扫描器口径，config 作用域）", () => {
  const text = readFileSync(CONFIG_TEMPLATE, "utf8");
  const hits = scanText(text, { scopes: ["config"], file: "config/config.yaml" });
  assert.deepEqual(hits, [], `模板配置必须扫不出东西：${JSON.stringify(hits)}`);
});

test("把真值塞进配置文件，同一把尺子必须报出来（证明上一条不是空断言）", () => {
  const tampered = structuredClone(configExample);
  // 房间号拼出来，避免在本仓库源码里落下裸数字字面量
  tampered.room.idRef = ["9", "0", "1", "2", "3", "4"].join("");
  const hits = scanText(JSON.stringify(tampered, null, 2), {
    scopes: ["config"],
    file: "config/config.yaml",
  });
  assert.ok(
    hits.some((h) => h.ruleId === "room-id-literal"),
    `植入房间号后必须命中 room-id-literal：${JSON.stringify(hits)}`,
  );

  const withSecret = `${JSON.stringify(configExample, null, 2)}\naccess_secret = "${"a1".repeat(4)}b2c3"\n`;
  assert.ok(
    scanText(withSecret, { scopes: ["config"], file: "config/x.json" }).some(
      (h) => h.ruleId === "secret-shaped-literal",
    ),
    "植入密钥赋值后必须命中 secret-shaped-literal",
  );
});

/* ------------------------------------------------------------------ *
 * 2. 真值只在密钥段那一侧，且模板里全是占位符
 * ------------------------------------------------------------------ */

test("模板 secrets 段的每一个值都是占位形态（复制过去不会变成假凭据）", () => {
  const all = leaves(secretsExample).filter(([path]) => !path.startsWith("_"));
  assert.ok(all.length >= 4, "示例密钥至少要有 rooms / codes / credentials 三类占位");
  for (const [path, value] of all) {
    assert.equal(typeof value, "string", `${path} 必须是字符串占位`);
    assert.equal(isPlaceholderValue(value), true, `${path} 的示例值 "${value}" 必须被判为占位符`);
    assert.match(value, /^<.*>$/, `${path} 用 <尖括号> 形态表达「此处填真值」`);
  }
});

test("引用机制接得上：config 的 idRef / codeRef 在 secrets 段里都有对应条目", () => {
  assert.equal(typeof secretsExample.rooms, "object");
  assert.equal(typeof secretsExample.codes, "object");
  assert.ok(
    configExample.room.idRef in secretsExample.rooms,
    `secrets.rooms 要有引用名 ${configExample.room.idRef}`,
  );
  assert.ok(
    configExample.room.codeRef in secretsExample.codes,
    `secrets.codes 要有引用名 ${configExample.room.codeRef}`,
  );
});

test("模板 secrets 段原样带占位 → 未配置；两个引用都填真值 → 才 configured", () => {
  const config = validateOverlayConfig(configWithoutSecrets());
  assert.equal(config.ok, true, JSON.stringify(config.issues));

  const asCopied = resolveRoomRefs(config.value, secretsExample);
  assert.equal(asCopied.state, "unconfigured", "带着占位符不能算已配置");
  assert.equal(asCopied.roomId, undefined);
  assert.equal(asCopied.code, undefined);
  assert.ok(asCopied.missing.length >= 2);

  const filled = structuredClone(secretsExample);
  filled.rooms[config.value.room.idRef] = ["ab", "cd", "ef"].join("");
  filled.codes[config.value.room.codeRef] = ["12", "ab", "cd"].join("");
  const resolved = resolveRoomRefs(config.value, filled);
  assert.equal(resolved.state, "configured");
  assert.equal(resolved.roomId, filled.rooms.primary);
  assert.equal(resolved.codeRef, "host");

  const noSecrets = resolveRoomRefs(config.value, null);
  assert.equal(noSecrets.state, "unconfigured");
  assert.match(noSecrets.summary, /未配置/);
});

/**
 * 必需集按通道取（DEC-100）：`secrets.codes.<codeRef>` 现盘装的是观众态 SESSDATA，enhancer 空着
 * 也能出事件（2026-12-27 现网实测 uid=0 收到 chat.raw）⇒ 不为它判「未配置」；官方通道要的是
 * credentials 段的 access_key/access_secret（REQ-26）。Go 侧同规则在 `internal/contract/secrets.go`。
 */
test("缺身份码只在 stub / open 通道算未配置；enhancer 只填房号就算就绪", () => {
  const roomOnly = structuredClone(secretsExample);
  roomOnly.rooms[configExample.room.idRef] = ["27", "13", "22", "04"].join("");
  // codes 段维持模板占位值 = 等于没填

  const forKind = (active) => {
    const cfg = structuredClone(configWithoutSecrets());
    cfg.source.active = active;
    cfg.source.enhancer = { enabled: true, ackRisk: true };
    const checked = validateOverlayConfig(cfg);
    assert.equal(checked.ok, true, `${active} 夹具本身非法：${JSON.stringify(checked.issues)}`);
    return resolveRoomRefs(checked.value, roomOnly);
  };

  const enh = forKind("enhancer");
  assert.equal(enh.state, "configured", "enhancer 只缺身份码不该判未配置");
  assert.equal(enh.needRoom, true);
  assert.equal(enh.needCode, false);
  assert.match(enh.summary, /本通道不要求身份码/);
  assert.ok(!enh.summary.includes("code=missing"), "摘要不许留一个假缺项");

  for (const kind of ["stub", "open"]) {
    const r = forKind(kind);
    assert.equal(r.state, "unconfigured", `${kind} 通道仍把身份码算进必需集`);
    assert.deepEqual(r.missing, [`codes.${configExample.room.codeRef}（占位值）`]);
    assert.equal(r.needCode, true);
    assert.match(r.summary, /^未配置：codes\./);
  }

  // 房号对任何通道都必需：enhancer 缺房号照样判未配置
  const enhCfg = structuredClone(configWithoutSecrets());
  enhCfg.source.active = "enhancer";
  enhCfg.source.enhancer = { enabled: true, ackRisk: true };
  const placeholder = resolveRoomRefs(validateOverlayConfig(enhCfg).value, secretsExample);
  assert.equal(placeholder.state, "unconfigured");
  assert.deepEqual(placeholder.missing, [`rooms.${configExample.room.idRef}（占位值）`]);
});

/* ------------------------------------------------------------------ *
 * 3. 忽略规则与逐字段说明
 * ------------------------------------------------------------------ */

test(".gitignore 覆盖真实配置、密钥与本机覆盖文件", () => {
  const patterns = gitignore
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  for (const need of ["*.local.json", "*.local.yaml", "config/config.local.yaml", "*.local.bak"]) {
    assert.ok(patterns.includes(need), `.gitignore 缺少 ${need}`);
  }
});

test("模板配置对每一个字段路径都有中文说明（T-0.4 的「含逐字段说明」）", () => {
  const doc = configExample._doc;
  assert.equal(typeof doc, "object");
  const authored = { ...configExample };
  delete authored._doc;
  delete authored._readme;
  const dataPaths = leaves(authored)
    .map(([path]) => path)
    .filter((path) => !path.startsWith("layout.slots"))
    .filter((path) => path !== "secrets" && !path.startsWith("secrets."));
  assert.ok(dataPaths.length >= 12, "摊平出的字段路径过少，说明 leaves() 或模板结构变了");
  for (const path of dataPaths) {
    assert.ok(doc[path], `_doc 缺少字段说明：${path}`);
    assert.ok(doc[path].length >= 6, `${path} 的说明过于敷衍：${doc[path]}`);
  }
  assert.match(configExample._readme, /不含任何真实/, "模板文件要在开头声明自己不含真实值");
  assert.match(configExample._readme, /config\.local\.yaml/, "要说明本机覆盖写在哪个文件");
  assert.equal("_readme" in configExample.secrets, false, "secrets 段不再单独带 _readme");
});

test("示例配置的引用名与 docs/02 §6 的约定一致（primary / host）", () => {
  assert.equal(configExample.room.idRef, "primary");
  assert.equal(configExample.room.codeRef, "host");
  assert.equal(configExample.source.active, "stub", "v1 默认与验收路径是桩源（DEC-7）");
  assert.equal(configExample.source.enhancer.enabled, false, "非官方增强默认关（REQ-19）");
  assert.equal(configExample.source.enhancer.ackRisk, false);
  assert.equal(configExample.thresholds.giftCoin, 5000, "REQ-11 的默认阈值");
  assert.equal(configExample.layout.safeInset, 0.05);
  assert.equal(configExample.layout.canvas, "1920x1080");
  assert.match(configExample.transport.gateway, /^ws:\/\/127\.0\.0\.1:/, "只绑环回（REQ-21）");
  assert.match(configExample.transport.devServer, /^http:\/\/127\.0\.0\.1:/);
});

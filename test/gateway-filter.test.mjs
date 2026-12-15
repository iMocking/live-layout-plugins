/**
 * REQ-46 / DEC-37 / AC-A-53 —— 热改名单路径复用契约 + 装载限域（T-2.9 第一部分）
 *
 * 被修的缺陷不是「规则没写」：`packages/shared/src/config.ts` 的 `filter.path` 早就声明了
 * `pattern` / `patternHint`，缺的是**热改入口没去接它**（改前只查「是字符串」+「长度 ≤120」），
 * 而装载侧对含分隔符的路径**原样交给文件读取**。两者合起来的后果是一台本机文件探测机：
 * 状态端点的 filter 块回 `exists` / 条数 / 坏行行号 / 区分「不存在 vs 不可读」的说明文本，
 * 且读不到时按「无名单」静默运行（REQ-17 / REQ-27 的不变量）——名单被远程关掉也不报错。
 *
 * 判据因此分两层，缺一层都不算闭合（本文件逐层各配红证与对照臂）：
 *  1. **形状**：热改与落盘两条入口对同一值的判定一致，且拒绝文案取自同一份 `patternHint`；
 *  2. **落点**：解析后（含符号链 / junction 的 realpath）必须落在配置目录之内。
 * 第 2 层才是关掉探测机的钥匙 —— 第 1 层单独存在时拦不住上级目录写法，因为声明自身的字符类
 * 就含 `.` 与 `/`（见「契约声明现读」那条用例；本批按裁决不收紧声明）。
 *
 * 拒绝的**可诊断性**放在 `validatePatch` 的 issues（补丁入口当场报字段级原因），不放装载结果：
 * 装载侧对被拒路径回的是与「文件不存在」逐字段同形的对象，否则「目录外的真实文件」与
 * 「不存在的文件」又在可见输出上被区分开了（AC-A-53 明确要求不可区分）。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  OVERLAY_CONFIG_FIELDS,
  exampleConfigObject,
  validateOverlayConfig,
} from "@live-layout/shared/server";
import {
  applyPatch,
  confineFilterPath,
  effectiveFromConfig,
  loadFilterList,
  validatePatch,
} from "../apps/gateway/dist/index.js";

/** 夹具根：realpath 过一次，后面所有前缀比较都拿同一个口径 */
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "llp-filter-")));
const CONFIG_DIR = join(ROOT, "config");
const OUTSIDE_DIR = join(ROOT, "outside");

mkdirSync(join(CONFIG_DIR, "sub"), { recursive: true });
mkdirSync(OUTSIDE_DIR, { recursive: true });

const NICK_A = "观众甲";
const NICK_B = "观众乙";
/** 目录内的正常名单：注释、空行、超长行都在，正向装载必须照常（REQ-34 的口径不许回退） */
writeFileSync(
  join(CONFIG_DIR, "names.local.txt"),
  `# 注释行\n${NICK_A}\n\n${NICK_B}\n${"规".repeat(130)}\n`,
  "utf8",
);
writeFileSync(join(CONFIG_DIR, "sub", "nested.local.txt"), `${NICK_A}\n`, "utf8");
/** 目录外的真实名单：三行全是有效规则 —— 能被读到才说明探测机原来真有弹药 */
const OUTSIDE_FILE = join(OUTSIDE_DIR, "leaked-rules.local.txt");
writeFileSync(OUTSIDE_FILE, `${NICK_A}\n${NICK_B}\n观众丙\n`, "utf8");
/**
 * 配置目录里指向目录外的目录链。Windows 上 junction 普通权限即可创建，且 `lstat` 把它报成
 * 目录（不是符号链）—— 纯词法的前缀比较看不出问题，只有 realpath 这一层拦得住。
 */
const LINK_DIR = join(CONFIG_DIR, "via-junction");
symlinkSync(OUTSIDE_DIR, LINK_DIR, "junction");

after(() => rmSync(ROOT, { recursive: true, force: true }));

const FIELD = OVERLAY_CONFIG_FIELDS.filter.fields.path;
const HINT = String(FIELD.patternHint);
const PATTERN = new RegExp(String(FIELD.pattern));
const base = () => effectiveFromConfig(undefined, "danmaku-filter.local.txt");
/** 状态端点 filter 块实际暴露的六个字段（server.ts 逐字段手写；`refused` / `path` 不在其中） */
const statusView = (r) => ({
  exists: r.exists,
  rules: r.terms.length,
  skipped: r.parseErrors.length,
  parseErrors: r.parseErrors,
  detail: r.detail,
});
/** 三种越界写法：上级目录段 / 目录段里藏上级 / 绝对路径起头 */
const escapeShape = ["../", "sub/../../", "/etc/"].map((p) => `${p}leaked-rules.local.txt`);
const longName = `${"x".repeat(140)}.txt`;

test("契约声明现读：正则自身放行上级目录与斜杠起头路径（所以限域才是关掉探测机的那一层）", () => {
  // 这条不测代码，只把「声明有多宽」钉成读数 —— docs 登记的这个前提若变了，本条先红。
  for (const v of [
    "names.local.txt",
    "sub/nested.local.txt",
    "./names.local.txt",
    escapeShape[0],
    escapeShape[1],
    "/etc/passwd.txt",
  ]) {
    assert.equal(PATTERN.test(v), true, `声明形状判定收紧了（本批不许收紧）：${v}`);
  }
  for (const v of ["C:\\x.txt", "..\\names.local.txt", "", "names.local", longName]) {
    assert.equal(PATTERN.test(v), false, `声明形状判定放宽了：${v}`);
  }
  // hint 说的是「相对路径」，但正则放行以 / 起头的形态 —— 声明与文案的这处落差已在回报里登记
  assert.match(HINT, /相对/);
});

test("热改形状判定取自同一份声明：非法形制报 pattern，原因逐字来自 patternHint", () => {
  for (const v of ["C:\\x.txt", "..\\names.local.txt", "", "names.local", longName]) {
    const { issues } = validatePatch({ filter: { path: v } });
    assert.equal(
      issues.length,
      1,
      `${JSON.stringify(v)} 的拒绝理由数量不符：${JSON.stringify(issues)}`,
    );
    assert.equal(issues[0].path, "filter.path");
    assert.equal(issues[0].code, "pattern");
    assert.equal(issues[0].message, HINT, "拒绝文案没引用契约声明，等于又写了一套私有理由");
    assert.equal(issues[0].received, String(v));
  }
  // 非字符串仍是 type 错（旧口径给的这条语义没在复用时丢掉）
  const typed = validatePatch({ filter: { path: 5 } });
  assert.equal(typed.issues[0].code, "type");
  assert.equal(typed.issues[0].path, "filter.path");
});

test("四类被拒形制逐一点名：哪一层拦下的要说清（形状轴 / 落点轴各三条以上）", () => {
  const cases = [
    ["/etc/passwd.txt", "落点"],
    [escapeShape[0], "落点"],
    [escapeShape[1], "落点"],
    [escapeShape[2], "落点"],
    ["C:\\Windows\\system.ini.txt", "形状"],
    ["..\\..\\names.local.txt", "形状"],
    [longName, "形状"],
    ["", "形状"],
  ];
  for (const [value, layer] of cases) {
    const anchored = validatePatch({ filter: { path: value } }, { configDir: CONFIG_DIR });
    const issue = anchored.issues.find((i) => i.path === "filter.path");
    assert.ok(issue, `${JSON.stringify(value)} 竟被接受`);
    assert.equal(issue.code, "pattern");
    const shapePasses = PATTERN.test(value);
    if (layer === "形状") {
      assert.equal(shapePasses, false, `形状轴的反例先过了正则，说明它测的是另一层：${value}`);
    } else {
      // 落点轴的反例必须**先过得了声明**，否则证明不了限域在干活（同 DEC-37 被拒项①）
      assert.equal(shapePasses, true, `落点轴反例被正则拦了，限域那条臂没被执行：${value}`);
      assert.match(issue.message, /配置目录/, issue.message);
    }
    // 无锚点口径（生产热改现状：调用方没传 configDir）同样拒，且理由可复述
    const unanchored = validatePatch({ filter: { path: value } });
    assert.ok(
      unanchored.issues.some((i) => i.path === "filter.path"),
      `${JSON.stringify(value)} 在无锚点口径下竟被接受`,
    );
  }
});

test("拒时配置不变：越界补丁整批不落，同批合法字段也不生效（DEC-22 / AC-A-53）", () => {
  const original = base();
  const snapshot = structuredClone(original);
  const r = applyPatch(
    original,
    { audio: { volume: 0.66 }, filter: { path: escapeShape[0] } },
    { configDir: CONFIG_DIR },
  );
  assert.equal(r.ok, false);
  assert.equal(r.effective, undefined, "拒绝时不得返回半成品有效值");
  assert.deepEqual(original, snapshot, "入参必须原样保留（状态端点随时在读它）");
  assert.equal(original.filterPath, "danmaku-filter.local.txt", "越界路径不得被写进有效值");
  const issue = r.issues.find((i) => i.path === "filter.path");
  assert.ok(issue);
  assert.equal(issue.received.includes(ROOT), false, "拒绝文案回显了解析后的绝对路径");
  assert.equal(issue.message.includes(HINT), true, "拒绝理由没带上契约声明");
});

test("对照臂：配置目录内的形制照常装载与热改（没被收紧成「仅文件名」）", () => {
  const bare = loadFilterList("names.local.txt", { configDir: CONFIG_DIR });
  assert.equal(bare.exists, true, bare.detail);
  assert.deepEqual(bare.terms, [NICK_A, NICK_B]);
  assert.equal(bare.parseErrors.length, 1, "超长行要只跳行，不能整份名单作废");
  assert.equal(bare.refused, undefined);

  const nested = loadFilterList("sub/nested.local.txt", { configDir: CONFIG_DIR });
  assert.equal(nested.exists, true, "配置目录内子目录仍可装载（收紧到仅文件名是破坏性变更）");
  assert.deepEqual(nested.terms, [NICK_A]);

  const dotted = loadFilterList("./names.local.txt", { configDir: CONFIG_DIR });
  assert.equal(dotted.exists, true, "`./` 同目录写法不该被当成逃逸");

  const absolute = loadFilterList(resolve(CONFIG_DIR, "names.local.txt"), {
    configDir: CONFIG_DIR,
  });
  assert.equal(absolute.exists, true, "bootstrap 给的绝对路径（paths.filterFile）必须仍可装载");

  for (const v of ["names.local.txt", "sub/nested.local.txt", "./names.local.txt"]) {
    const r = applyPatch(base(), { filter: { path: v } }, { configDir: CONFIG_DIR });
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.deepEqual(r.changed, ["filter.path"]);
    assert.equal(r.restartSource, false, "换名单不该重放整条时间线");
  }
});

test("探测机关闭：目录外的真实文件读不到，且在状态端点可见字段上与「不存在」同形", () => {
  const readable = readFileSync(OUTSIDE_FILE, "utf8").split("\n").filter(Boolean).length;
  assert.equal(readable, 3, "夹具本身必须真的可读，否则下面的断言是空的");

  const refused = loadFilterList(OUTSIDE_FILE, { configDir: CONFIG_DIR });
  const missing = loadFilterList("nope.missing.local.txt", { configDir: CONFIG_DIR });
  assert.equal(refused.exists, false);
  assert.deepEqual(refused.terms, []);
  assert.equal(refused.lines, 0);
  assert.equal(refused.refused, "outside-config-dir", "拒绝原因要有可诊断位（不进状态端点）");
  assert.equal(missing.refused, undefined);
  assert.deepEqual(
    statusView(refused),
    statusView(missing),
    "目录外真实文件与不存在文件在状态端点可见字段上必须不可区分",
  );
  for (const [name, result] of [
    ["越界被拒", refused],
    ["文件缺失", missing],
  ]) {
    assert.equal(/[A-Za-z]:[\\/]/.test(result.detail), false, `${name} 的 detail 回显了绝对路径`);
    assert.equal(result.detail.includes(ROOT), false, `${name} 的 detail 回显了夹具根`);
  }
});

test("目录链藏在配置目录里：词法看着在内，realpath 这一层才拦得住", () => {
  const lexical = resolve(CONFIG_DIR, "via-junction", "leaked-rules.local.txt");
  assert.equal(lexical.startsWith(CONFIG_DIR + sep), true, "词法前缀本该看着在内");
  assert.equal(
    readFileSync(lexical, "utf8"),
    readFileSync(OUTSIDE_FILE, "utf8"),
    "不经限域时这条链确实读得到目录外那份名单（三行有效规则 = 探测机的弹药）",
  );

  const verdict = confineFilterPath("via-junction/leaked-rules.local.txt", CONFIG_DIR);
  assert.equal(verdict.ok, false, "经目录链指到目录外没被拦下 = 探测机仍在");
  assert.equal(verdict.resolved, null, "被拒时必须给不出可读路径，装载方才无从去读");
  assert.equal(verdict.refusal, "outside-config-dir");

  const loaded = loadFilterList("via-junction/leaked-rules.local.txt", { configDir: CONFIG_DIR });
  assert.deepEqual(
    statusView(loaded),
    statusView(loadFilterList("nope.missing.local.txt", { configDir: CONFIG_DIR })),
    "链外文件与不存在文件也必须同形",
  );
});

test("两条入口对同一值的形状判定一致（落盘 schema 与热改补丁同规则，DEC-37 的正解）", () => {
  const example = exampleConfigObject();
  for (const v of [
    "names.local.txt",
    "sub/nested.local.txt",
    "./names.local.txt",
    "a.b.c.txt",
    escapeShape[0],
    "/etc/passwd.txt",
    "C:\\x.txt",
    "..\\x.txt",
    "",
    "names.local",
    longName,
    "带中文.txt",
  ]) {
    const cold = validateOverlayConfig({ ...example, filter: { ...example.filter, path: v } });
    const coldShape = cold.issues.some((i) => i.path === "filter.path" && i.code === "pattern");
    const hot = validatePatch({ filter: { path: v } }, { configDir: CONFIG_DIR });
    // 只比形状轴：热改在此之上还有落点限域（更严的那一层不该出现在这条对照里）
    const hotShape = hot.issues.some((i) => i.path === "filter.path" && i.message === HINT);
    assert.equal(hotShape, coldShape, `${JSON.stringify(v)} 两条入口的形状判定不一致`);
  }
});

test("限域函数分支直读：被拒一律给不出可读路径，锚点缺失走词法退化", () => {
  const cases = [
    ["names.local.txt", CONFIG_DIR, true, undefined],
    ["sub/nested.local.txt", CONFIG_DIR, true, undefined],
    [resolve(CONFIG_DIR, "names.local.txt"), CONFIG_DIR, true, undefined],
    [OUTSIDE_FILE, CONFIG_DIR, false, "outside-config-dir"],
    [escapeShape[0], CONFIG_DIR, false, "outside-config-dir"],
    ["/etc/passwd.txt", CONFIG_DIR, false, "outside-config-dir"],
    ["via-junction/leaked-rules.local.txt", CONFIG_DIR, false, "outside-config-dir"],
    [OUTSIDE_FILE, undefined, false, "no-anchor"],
    [escapeShape[0], undefined, false, "outside-config-dir"],
    ["names.local.txt", undefined, true, undefined],
  ];
  for (const [path, anchor, ok, refusal] of cases) {
    const verdict = confineFilterPath(path, anchor);
    assert.equal(verdict.ok, ok, `${JSON.stringify(path)}（锚点 ${String(anchor)}）判定不符`);
    assert.equal(verdict.refusal, refusal);
    assert.equal(verdict.resolved === null, !ok, "被拒时必须拿不出路径，通过时必须给路径");
    if (!ok) assert.equal(String(verdict.reason).includes(path), false, "理由句里不得回显路径");
  }
  assert.equal(
    confineFilterPath("names.local.txt", CONFIG_DIR).resolved,
    realpathSync(join(CONFIG_DIR, "names.local.txt")),
    "通过时给的是 realpath 结果（装载方按它读取，符号链已在判定里被消化）",
  );
});

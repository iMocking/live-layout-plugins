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
import { spawnSync } from "node:child_process";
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
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  OVERLAY_CONFIG_FIELDS,
  exampleConfigObject,
  validateOverlayConfig,
} from "@soforge/live-layout-shared/server";
import {
  applyPatch,
  confineFilterPath,
  effectiveFromConfig,
  loadFilterList,
  validatePatch,
} from "../dist/gateway/index.js";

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

/*
 * 锚点自己带链的两条形制（评审 F1 的靶）：锚点 = 链本身 / 锚点的某个祖先是链。
 * Windows 用 junction（普通权限可建，lstat 报成目录），POSIX 第三参被忽略、落目录符号链即可。
 * 夹具根 ROOT 已 realpath，所以这里的链全是我们自己建的那几枚。
 */
const LINK_KIND = process.platform === "win32" ? "junction" : "dir";
/** 锚点自身是链：ROOT/anchor-is-link -> ROOT/config */
const ANCHOR_LINK = join(ROOT, "anchor-is-link");
symlinkSync(CONFIG_DIR, ANCHOR_LINK, LINK_KIND);
/** 锚点的祖先是链：ROOT/parent-is-link -> ROOT/parent-real，锚点取其下的 config */
const REAL_PARENT = join(ROOT, "parent-real");
mkdirSync(join(REAL_PARENT, "config"), { recursive: true });
writeFileSync(join(REAL_PARENT, "config", "names.local.txt"), `${NICK_A}\n${NICK_B}\n`, "utf8");
/** 第二个锚点里也要有那枚「目录内链指目录外」，否则第三条逃逸形制在这里无从发生 */
symlinkSync(OUTSIDE_DIR, join(REAL_PARENT, "config", "via-junction"), LINK_KIND);
const PARENT_LINK = join(ROOT, "parent-is-link");
symlinkSync(REAL_PARENT, PARENT_LINK, LINK_KIND);
const ANCHOR_UNDER_LINK = join(PARENT_LINK, "config");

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

/* ------------------------------------------------------------------ *
 * 锚点带链（评审 F1）：限域两层必须各自同轴。
 *
 * 旧写法拿**未解析**的 lexical 去比**已解析**的锚点，于是「锚点自身是链」或「锚点的祖先是
 * 链」时两侧永不同前缀 —— 目录内的合法名单一并被判越界。`gatewayPaths()` 的词法上溯不做
 * realpath（`apps/gateway/src/paths.ts`），macOS 的 `tmpdir()` 又落在 `/var`→`/private/var`
 * 链上，所以这条形制在真实机器上就会出现，不是假想敌。
 *
 * 三条逃逸形制在下面两个锚点下仍然必须红：`..` 段 / 目录外绝对路径 / 目录内链指目录外。
 * ------------------------------------------------------------------ */

/** 带链锚点下三条逃逸形制的共同期望（每条形制各配一次红证，缺一不算闭合） */
function assertEscapesStillRefused(anchor) {
  const dot = confineFilterPath("../outside/leaked-rules.local.txt", anchor);
  assert.equal(dot.ok, false, "`..` 段在带链锚点下被放行了");
  assert.equal(dot.refusal, "outside-config-dir");
  assert.equal(dot.resolved, null);
  assert.match(dot.reason, /上级目录段/, "`..` 该由词法逃逸那一步拦，不是落点那一步");

  const abs = confineFilterPath("/etc/passwd.txt", anchor);
  assert.equal(abs.ok, false, "目录外的绝对路径在带链锚点下被放行了");
  assert.equal(abs.refusal, "outside-config-dir");
  assert.match(abs.reason, /配置目录之外/);

  const viaLink = confineFilterPath("via-junction/leaked-rules.local.txt", anchor);
  assert.equal(viaLink.ok, false, "目录内的链指向目录外在带链锚点下被放行了");
  assert.equal(viaLink.refusal, "outside-config-dir");
  assert.match(viaLink.reason, /符号链/, "链外逃逸该由 realpath 那一步拦（理由句要能区分两步）");
}

test("锚点自身是链：目录内的名单必须照常通过限域并装载得到（同夹具非链对照臂）", () => {
  const anchored = confineFilterPath("names.local.txt", ANCHOR_LINK);
  assert.equal(
    anchored.ok,
    true,
    `锚点带链被判越界（refusal=${String(anchored.refusal)} / ${String(anchored.reason)}）`,
  );
  const loaded = loadFilterList("names.local.txt", { configDir: ANCHOR_LINK });
  assert.equal(loaded.exists, true, `带链锚点下读不到名单：${loaded.detail}`);
  assert.deepEqual(loaded.terms, [NICK_A, NICK_B]);
  assert.equal(loaded.refused, undefined);

  // 同夹具的非链对照臂：换锚点拼法不该改变判定，只该改变解析出来的同一落点
  const control = confineFilterPath("names.local.txt", CONFIG_DIR);
  assert.equal(control.ok, true);
  assert.equal(control.resolved, anchored.resolved, "带链锚点与真实锚点解析到了不同落点");

  // 热改侧共用同一个函数（`applyPatch` 带链锚点），不能只在装载侧修好
  const patched = applyPatch(
    base(),
    { filter: { path: "names.local.txt" } },
    { configDir: ANCHOR_LINK },
  );
  assert.equal(patched.ok, true, JSON.stringify(patched.issues));
  assert.deepEqual(patched.changed, ["filter.path"]);

  assertEscapesStillRefused(ANCHOR_LINK);
});

test("锚点的祖先是链：同一条名单在链拼法下也必须通过（macOS tmpdir 即此形制）", () => {
  const anchored = confineFilterPath("names.local.txt", ANCHOR_UNDER_LINK);
  assert.equal(
    anchored.ok,
    true,
    `锚点祖先是链被判越界（refusal=${String(anchored.refusal)} / ${String(anchored.reason)}）`,
  );
  const loaded = loadFilterList("names.local.txt", { configDir: ANCHOR_UNDER_LINK });
  assert.equal(loaded.exists, true, `祖先带链时读不到名单：${loaded.detail}`);
  assert.deepEqual(loaded.terms, [NICK_A, NICK_B]);
  assert.equal(
    anchored.resolved,
    realpathSync(join(REAL_PARENT, "config", "names.local.txt")),
    "祖先带链时解析结果应落在真实拼法上",
  );
  // 非链对照臂：同一个锚点写成真实拼法，判定必须一致
  assert.equal(confineFilterPath("names.local.txt", join(REAL_PARENT, "config")).ok, true);

  assertEscapesStillRefused(ANCHOR_UNDER_LINK);
});

/* ------------------------------------------------------------------ *
 * 无锚点 + 相对路径的落点语义（把现状钉在案上，而不是让它悄悄飘着）
 *
 * `confineFilterPath` 在无锚点时原样返回相对串，装载那次 `readFileSync` 于是按**进程 CWD**
 * 解析。生产链路的三个调用点都在 `server.ts` 且都带锚点（`:188` 初始装载 / `:301` 热改 /
 * `:307` 名单重读），所以这条只在测试与编程调用面上生效 —— 但它确实是 CWD 语义，改口径
 * （比如改成 `no-anchor` 拒绝）会让下面这条先红，逼着改动写清影响面。
 * ------------------------------------------------------------------ */

const INDEX_URL = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "gateway", "index.js"),
).href;

/** 在指定 CWD 的子进程里跑一次无锚点装载（父进程 CWD 不许被测试动） */
function probeNoAnchor(cwd) {
  const script = [
    `const { loadFilterList, confineFilterPath } = await import(${JSON.stringify(INDEX_URL)});`,
    'const hit = loadFilterList("names.local.txt");',
    'const miss = loadFilterList("absent-under-this-cwd.local.txt");',
    'const abs = confineFilterPath("/etc/passwd.txt", undefined);',
    "process.stdout.write(JSON.stringify({",
    "  hit: { exists: hit.exists, rules: hit.terms.length, path: hit.path, refused: hit.refusal },",
    "  miss: { exists: miss.exists, detail: miss.detail },",
    "  absRefusal: abs.refusal,",
    "}));",
  ].join("\n");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, `子进程没跑起来：${run.stderr}`);
  return JSON.parse(run.stdout);
}

test("无锚点相对路径 = 按进程 CWD 解析；同一路径换个 CWD 就读不到（绝对形态仍拒）", () => {
  const here = join(ROOT, "cwd-probe");
  const elsewhere = join(ROOT, "cwd-elsewhere");
  mkdirSync(here, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(here, "names.local.txt"), `${NICK_A}\n`, "utf8");

  const inHere = probeNoAnchor(here);
  assert.equal(inHere.hit.exists, true, `无锚点相对没按 CWD 读到名单：${JSON.stringify(inHere)}`);
  assert.equal(inHere.hit.rules, 1);
  assert.equal(
    inHere.hit.path,
    "names.local.txt",
    "无锚点相对必须原样返回相对串（既不拼锚点，也不 realpath）",
  );
  assert.equal(inHere.miss.exists, false);
  assert.equal(inHere.absRefusal, "no-anchor", "绝对形态在无锚点下仍得拒，否则 CWD 就是后门");

  const inElsewhere = probeNoAnchor(elsewhere);
  assert.equal(
    inElsewhere.hit.exists,
    false,
    "同一个相对串换了 CWD 还读得到 —— 说明它并不是 CWD 语义",
  );
  assert.equal(inElsewhere.hit.path, "names.local.txt");
});

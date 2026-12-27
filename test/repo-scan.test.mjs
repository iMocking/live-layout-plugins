/**
 * T-0.5 负向扫描本身的可信度（docs/03 T-0.5 / 闸门 G0，REQ-1 / REQ-21 / AC-A-01 / AC-A-25）
 *
 * 这个文件管两件事，缺一不可：
 *
 * 1. **绿**：仓库源码面（作者手写文件）上，房间号形态与密钥形态的字面量命中必须是 0。
 * 2. **红得起来**：一次永远不会变红的扫描不是闸门。这里既在内存里为**每一条规则**植入
 *    一个样本并要求命中（规则不会被静默写坏或写空），也在仓库外的临时目录里植入
 *    假房间号 / 假密钥，用同一个 `scanRepo()` 走一遍真实文件路径，要求命中后再删除。
 *
 * 顺带把 DEFECT 1 的修法钉住：文本扫描的事实来源是源码面，构建产物被显式排除，
 * 且真正扫到的文件数必须非零 —— 否则「0 命中」可能只是「0 文件」。
 *
 * 注意：本文件自己就在 source 作用域里。所有看起来违规的样本都是**运行时拼出来的**，
 * 源码里不留任何连续的字面量（这也是本工程一贯的写法，见 scripts/lib/repo.mjs 头注释）。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  COLOR_LITERAL_ALLOW,
  CSS_NAMED_COLOR,
  SCAN_RULES,
  colorLiteralHits,
  looksLikeRealValue,
} from "@soforge/live-layout-shared/dev";
import { isBuildOutput, isLocalOnly } from "../scripts/lib/repo.mjs";
import {
  BROWSER_SURFACE_PREFIXES,
  isBrowserSurface,
  scanRepo,
  scanText,
  scopesOf,
} from "../scripts/lib/scan.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = [];

after(() => {
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

/** 6~10 位纯数字（房间号形态）——拼出来，别在本文件里留裸数字 */
const FAKE_ROOM_ID = ["7", "5", "1", "8", "0", "0", "1"].join("");
/** 密钥形态的赋值右值：字母 + 数字、长度 ≥ 6，长得像真 access_secret */
const FAKE_SECRET = ["f4", "ce", "b7", "d1", "e9"].join("");
const SECRET_KEY = ["access", "secret"].join("_");
const ROOM_KEY = ["room", "id"].join("_");
/** 28 字符以上的字母数字混合串（高熵 token 形态） */
const FAKE_HIGH_ENTROPY = ["a1b2", "c3d4", "e5f6", "a7b8", "c9d0", "e1f2", "a3b4", "c5"].join("");
/** 竖屏形态（本文件在 source 作用域里，所以一律运行时拼接） */
const FAKE_TALL = ["1080", "x", "1920"].join("");
const FAKE_WORD = ["port", "rait"].join("");
/** 竖屏那条规则的 id 本身含同一个词，所以 id 也要拼出来 —— 这就是「规则会扫到自己名字」的那个坑 */
const PORTRAIT_RULE = `${FAKE_WORD}-layout`;
/** 常驻循环动画声明 */
const FAKE_LOOP = ["animation-iteration-cou", "nt: infin", "ite"].join("");
/** 非 npm 包管理器名（DEC-14 / A-9） */
const FAKE_PM = ["pn", "pm"].join("");
/**
 * 2026-12-15 新增两条闸门的样本（同样一律运行时拼串）：
 * - `var` 回落里塞色值（外层再套一层颜色函数），本文件在 source 作用域，
 *   写全就会被自己判红；
 * - 浏览器实现面的定时器常驻循环。
 */
const VAR_FALLBACK_RULE = ["var", "color", "fallback"].join("-");
const LOOP_RULE = ["browser", "resident", "loop"].join("-");
/**
 * 拼串的两处断点都是有意的：外层函数名拆成 rgb + a(（否则 color-single-source 会把
 * 「函数名加括号」当成色值判红本文件），HEX 拆成 # 与数字段（同理，裸六位 HEX 就是色值）。
 */
const FAKE_FALLBACK = ["rgb", "a(", "var(--lh-color-ink", ", ", "#", "35E0", "F2), ", ".5)"].join(
  "",
);
const FAKE_TIMER = ["set", "Interval(tick, ", "1000)"].join("");

/** 仓库外临时夹具：本文件的所有负例都在这里，跑完即删 */
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  assert.equal(
    resolve(dir).startsWith(resolve(REPO_ROOT) + (process.platform === "win32" ? "\\" : "/")),
    false,
    "临时夹具必须落在仓库外，否则会污染扫描面",
  );
  return dir;
}

/* ------------------------------------------------------------------ *
 * 1. 源码面必须是绿的
 * ------------------------------------------------------------------ */

test("源码面扫描非空：真的扫到了文件，构建产物全部排除在外", () => {
  const { scanned, excluded, skippedLocal } = scanRepo();
  assert.ok(scanned.length >= 40, `扫描面过窄（${scanned.length} 个文件），闸门不可信`);
  assert.ok(
    scanned.every((f) => !isBuildOutput(f.rel)),
    "扫描面里不该有构建产物",
  );
  assert.ok(
    excluded.every((rel) => isBuildOutput(rel)),
    "excluded 只能包含构建产物路径",
  );
  assert.ok(
    skippedLocal.every((rel) => isLocalOnly(rel)),
    "skippedLocal 只能包含本机忽略路径",
  );
  assert.equal(
    scanned.some((f) => isLocalOnly(f.rel)),
    false,
    "本机忽略文件混进了扫描面（config/config.local.yaml 一类会让 lint 恒红）",
  );
  // 手写面的关键目录一个都不能少，否则「绿」来自漏扫
  const roots = new Set(scanned.map((f) => f.rel.split("/")[0]));
  for (const need of ["apps", "packages", "scripts", "config", "docs", "test"]) {
    assert.ok(roots.has(need), `扫描面缺少 ${need}/ —— 检查 scripts/lib/repo.mjs 的遍历`);
  }
  assert.ok(
    scanned.some((f) => f.rel === ".gitattributes"),
    "无扩展名点文件被漏扫（.gitattributes 是 LF 锁的落地件）",
  );
  const sharedSrc = scanned.filter((f) => f.rel.startsWith("packages/shared/src/"));
  assert.ok(sharedSrc.length >= 10, "packages/shared/src 没有被完整扫到");
});

test("房间号 / 密钥形态字面量在源码面命中为 0（AC-A-01）", () => {
  const { findings } = scanRepo();
  const literal = findings.filter(
    (h) => h.ruleId === "room-id-literal" || h.ruleId === "secret-shaped-literal",
  );
  assert.deepEqual(literal, [], `仓库里不应有裸房间号 / 裸密钥：${JSON.stringify(literal)}`);
  const shapes = findings.filter((h) => h.ruleId === "high-entropy-token");
  assert.deepEqual(shapes, [], `仓库里不应有疑似密钥的长随机串：${JSON.stringify(shapes)}`);
});

test("源码面全部规则零命中（G0 的完整口径，不只是字面量两条）", () => {
  const { findings } = scanRepo();
  assert.deepEqual(findings, [], `仓库扫描必须全绿：${JSON.stringify(findings.slice(0, 8))}`);
});

test("构建产物的排除是真的排除了，不是碰巧没产物", () => {
  const root = tempDir("llp-dist-");
  mkdirSync(join(root, "apps", "live", "dist", "assets"), { recursive: true });
  mkdirSync(join(root, "apps", "live", "src"), { recursive: true });
  const line = `export const stageNumber = ${FAKE_ROOM_ID};\n`;
  writeFileSync(join(root, "apps", "live", "dist", "assets", "index-x.js"), line, "utf8");
  writeFileSync(join(root, "apps", "live", "src", "main.ts"), line, "utf8");
  assert.equal(isBuildOutput("apps/live/dist/assets/index-x.js"), true);
  assert.equal(isBuildOutput("apps/live/src/main.ts"), false);
  assert.equal(isBuildOutput("packages/shared/dist/index.js"), true);
  assert.equal(isBuildOutput("packages/shared/src/index.ts"), false);

  const { findings, scanned, excluded } = scanRepo({ root });
  const rels = scanned.map((f) => f.rel);
  assert.ok(rels.includes("apps/live/src/main.ts"), "源码面要扫到");
  assert.equal(
    rels.some((r) => r.includes("/dist/")),
    false,
    "产物面不该扫到",
  );
  assert.deepEqual(excluded, ["apps/live/dist/assets/index-x.js"]);
  assert.deepEqual(
    findings.map((h) => h.file),
    ["apps/live/src/main.ts"],
    "同一段内容：源码里报、产物里不报，才说明排除生效且规则本身能红",
  );
});

/* ------------------------------------------------------------------ *
 * 1.5 产物落点集中（2026-12-15 裁决）：仓库根 dist/ 也必须是产物面
 *
 * 上面那条旧落点用例**原样保留**：`apps/<app>/dist/**` 的排除模式留着是为了防「谁把 outDir
 * 改回去」时静默漏扫，不是为了兼容。新落点的口径由下面这条锁住。
 * ------------------------------------------------------------------ */

test("根 dist 落点判为产物：dist/live 与 dist/gateway 被 scanRepo 排除，源码目录不受影响", () => {
  // 文件名不带 vite 的 content hash：那种形制连路径一起会凑出 28 个以上
  // [A-Za-z0-9+/=_-] 且含数字的一整段，正好落进本仓 high-entropy-token 的谓词——
  // 本文件属于源码面，写进来就是自己把闸门顶红（判定形制不受文件名影响，见下面的 `x.js`）。
  assert.equal(isBuildOutput("dist/live/assets/x.js"), true);
  assert.equal(isBuildOutput("dist/live/index.html"), true);
  assert.equal(isBuildOutput("dist/gateway/main.js"), true);
  assert.equal(isBuildOutput("dist/gateway/index.d.ts"), true);
  // shared 按现口径：编译产物一律算产物面（它自己的 dist 原地不动，见裁决）
  assert.equal(isBuildOutput("dist/shared/index.js"), true);
  assert.equal(isBuildOutput("packages/shared/dist/index.js"), true);
  // 反向：集中落点不许顺手把「名字里带 dist 的源码」也吞成产物（排除变宽 = 闸门变哑）
  assert.equal(isBuildOutput("apps/live/src/dist-kit.ts"), false);
  assert.equal(isBuildOutput("test/live-dist.test.mjs"), false);

  const root = tempDir("llp-rootdist-");
  mkdirSync(join(root, "dist", "live", "assets"), { recursive: true });
  mkdirSync(join(root, "dist", "gateway"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  const line = `export const stageNumber = ${FAKE_ROOM_ID};\n`;
  writeFileSync(join(root, "dist", "live", "assets", "index-x.js"), line, "utf8");
  writeFileSync(join(root, "dist", "gateway", "main.js"), line, "utf8");
  writeFileSync(join(root, "src", "main.ts"), line, "utf8");

  const { findings, scanned, excluded } = scanRepo({ root });
  assert.deepEqual(
    [...excluded].sort(),
    ["dist/gateway/main.js", "dist/live/assets/index-x.js"],
    "根 dist 的文件要进 excluded —— 排除发生在扫描之前，否则产物里的裸数字会把源码面闸门顶红",
  );
  assert.deepEqual(
    scanned.map((f) => f.rel),
    ["src/main.ts"],
    "只剩源码面该被真正扫到（excluded 不算 scanned）",
  );
  assert.deepEqual(
    findings.map((h) => h.file),
    ["src/main.ts"],
    "同一段内容：根 dist 不报、源码报，才证明新落点没有把产物混进扫描面",
  );
});

/* ------------------------------------------------------------------ *
 * 1.6 内嵌前端的暂存面（2026-12-24 / DEC-90）：`internal/webfs/pack/**` 同判产物
 *
 * go:embed 只能吃模块内的目录，所以 dist/live / dist/console 的逐字节拷贝落在源码树里。
 * 它是**第三棵产物树**，不是作者手写面——判成 source 会让四条负向闸门的唯一修法变成
 * 「删掉本机产物」或「给闸门加豁免位」，两者都不可接受（见 scripts/lib/repo.mjs 的注释）。
 * ------------------------------------------------------------------ */

test("内嵌暂存面判为产物：pack/ 下的拷贝不进扫描面，同包的源码仍然进", () => {
  // internal/webfs/pack/** 是 dist/live / dist/console 的逐字节拷贝（build-go.mjs 拷入、整目录
  // gitignore）。按源码面扫它会顶红四道闸（2026-12-24 拷入后现读：房间号形制 358 处、高熵串 15 处、
  // 常驻动画 2 处、硬编码色 131 处），而那些字节已由 dist/ 侧的纯净性断言负责——
  // 同一段内容在这里也必须是「不报」。
  assert.equal(isBuildOutput("internal/webfs/pack/live/index.html"), true);
  assert.equal(isBuildOutput("internal/webfs/pack/console/assets/x.js"), true);
  // 反向：排除只吃暂存子目录，包自己的源码与测试照旧进扫描面
  assert.equal(isBuildOutput("internal/webfs/webfs.go"), false);
  assert.equal(isBuildOutput("internal/webfs/pack_test.go"), false);

  const root = tempDir("llp-embedpack-");
  mkdirSync(join(root, "internal", "webfs", "pack", "live", "assets"), { recursive: true });
  const room = `const stageNumber = ${FAKE_ROOM_ID};\n`;
  writeFileSync(join(root, "internal", "webfs", "pack", "live", "index.html"), room, "utf8");
  writeFileSync(join(root, "internal", "webfs", "pack", "live", "assets", "x.js"), room, "utf8");
  writeFileSync(join(root, "internal", "webfs", "webfs.go"), room, "utf8");

  const { findings, scanned, excluded } = scanRepo({ root });
  assert.deepEqual(
    [...excluded].sort(),
    ["internal/webfs/pack/live/assets/x.js", "internal/webfs/pack/live/index.html"],
    "暂存面的件要进 excluded（排除发生在扫描之前）",
  );
  assert.deepEqual(
    scanned.map((f) => f.rel),
    ["internal/webfs/webfs.go"],
    "同目录的包源码必须仍被扫到，否则这条排除就成了整包豁免",
  );
  assert.deepEqual(
    findings.map((h) => h.file),
    ["internal/webfs/webfs.go"],
    "同一段内容：暂存面不报、包源码报，才证明排除的边界正好是拷贝面",
  );
});

/* ------------------------------------------------------------------ *
 * 1.7 打包暂存与仿件面（2026-12-25 / DEC-96 批）：`build/**` 同判产物
 *
 * `scripts/release-pack.cjs` 把 dist 的再拷贝铺进 `build/pkg-stage/**`，并把**刻意注坏的反向臂仿件**
 * 写进 `build/rpack-arms/**`；`.gitignore:5` 已把整目录判忽略。这两族字节都不代表可修复的作者意图，
 * 却会被按源码面扫——于是任何一次跑过 `dist:desktop` 的机器上 `npm run lint` 恒红，唯一「修法」
 * 又只剩删中间件或给闸门加豁免位。判成产物面后，源面闸门与产物纯净性断言各管各的事实来源。
 * ------------------------------------------------------------------ */

test("打包暂存与仿件面判为产物：build/ 下的件不进扫描面，同内容的源码件仍进", () => {
  // 目录段名刻意不带数字：带架构号的写法会让整条路径变成一枚含数字的长连续段，正好落进
  // 本仓 `high-entropy-token`（REQ-21）的形制——测试自己的夹具也不能顶红被测闸门。
  assert.equal(isBuildOutput("build/pkg-stage/windows/lh-gateway.exe"), true);
  assert.equal(isBuildOutput("build/rpack-arms/live/index.html"), true);
  assert.equal(isBuildOutput("build/tmp/scratch.html"), true);
  // 反向：排除只吃 build/ 目录本身，名字里带 build 的源码与脚本照旧进扫描面
  assert.equal(isBuildOutput("scripts/build-go.mjs"), false);
  assert.equal(isBuildOutput("test/build-outdir.test.mjs"), false);

  const root = tempDir("llp-buildstage-");
  mkdirSync(join(root, "build", "rpack-arms"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  const room = `const stageNumber = ${FAKE_ROOM_ID};\n`;
  writeFileSync(join(root, "build", "rpack-arms", "main.ts"), room, "utf8");
  writeFileSync(join(root, "src", "main.ts"), room, "utf8");

  const { findings, scanned, excluded } = scanRepo({ root });
  assert.deepEqual(
    [...excluded].sort(),
    ["build/rpack-arms/main.ts"],
    "暂存面的件要进 excluded（排除发生在扫描之前）",
  );
  assert.deepEqual(
    scanned.map((f) => f.rel),
    ["src/main.ts"],
    "同一段内容的源码件必须仍被扫到，否则这条排除就成了整仓豁免",
  );
  assert.deepEqual(
    findings.map((h) => h.file),
    ["src/main.ts"],
    "同一段内容：仿件面不报、源码报，才证明排除的边界正好是暂存目录",
  );
});

/* ------------------------------------------------------------------ *
 * 1.7 真实仓库面的自证：内嵌暂存面此刻在盘上时不得出现在 scanned 里
 * ------------------------------------------------------------------ */

test("真仓面自证：internal/webfs/pack 在盘时不进扫描面", () => {
  const { scanned } = scanRepo();
  const packed = scanned.filter((f) => f.rel.startsWith("internal/webfs/pack/"));
  assert.deepEqual(packed, [], `暂存拷贝混进了源码面：${packed.map((f) => f.rel).slice(0, 4)}`);
  // 对照臂：包源码在真仓面里确实被扫到（上一条的「不报」不能是「整包没被扫」）
  assert.ok(
    scanned.some((f) => f.rel === "internal/webfs/webfs.go"),
    "真仓扫描面里没有 internal/webfs/webfs.go，说明对照臂是空的",
  );
});

test("本机忽略文件不进扫描面：本地密钥 / 名单 / 数据 / 日志不误报", () => {
  const root = tempDir("llp-local-only-");
  mkdirSync(join(root, "config"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });
  mkdirSync(join(root, "logs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  const leak = `${SECRET_KEY} = "${FAKE_SECRET}"\n`;
  const room = `const stageNumber = ${FAKE_ROOM_ID};\n`;
  const localFiles = [
    "config/config.local.yaml",
    "config/extra.local.yaml",
    "config/extra.local.jsonc",
    "config/backup.local.bak",
    "data/rundown.local.json",
    "data/state.json",
    "logs/gateway.log",
    "logs/notes.json",
    "src/debug.log",
  ];
  for (const rel of localFiles) writeFileSync(join(root, rel), room + leak, "utf8");
  const control = "config/config.yaml";
  writeFileSync(join(root, control), room, "utf8");
  writeFileSync(join(root, "src/main.ts"), "export const ok = 1;\n", "utf8");

  for (const rel of localFiles) {
    assert.equal(isLocalOnly(rel), true, `${rel} 应判为本机忽略路径`);
  }
  assert.equal(isLocalOnly(control), false, "示例配置是入库文件，不得被当成本机忽略");
  assert.equal(isLocalOnly("src/local.ts"), false, "后缀不是 .local.* 的源码不受影响");
  assert.equal(isLocalOnly("data-format.ts"), false, "目录名按整段匹配，不是前缀匹配");
  assert.equal(
    isLocalOnly("config/notes.local.txt"),
    false,
    "*.local.txt 已无对应文件（DEC-85），不再享受本机忽略",
  );

  const { findings, scanned, excluded, skippedLocal } = scanRepo({ root });
  const candidateLocal = localFiles.filter((rel) => /\.(?:json|jsonc|yaml)$/.test(rel));
  assert.deepEqual([...skippedLocal].sort(), [...candidateLocal].sort());
  assert.deepEqual(
    scanned.map((f) => f.rel).sort(),
    [control, "src/main.ts"].sort(),
    "本机文件混进了 scanned",
  );
  assert.deepEqual(excluded, []);
  assert.deepEqual(
    findings.map((h) => h.file),
    [control],
  );
  assert.ok(
    findings.some((h) => h.ruleId === "room-id-literal"),
    "对照臂没命中：上面的「本机文件零命中」就没有意义",
  );
});

test("无扩展名的点文件进扫描面：.gitattributes 与 .env 形态不再被漏扫", () => {
  const root = tempDir("llp-dotfiles-");
  writeFileSync(join(root, ".gitattributes"), "* text=auto eol=lf\n", "utf8");
  writeFileSync(join(root, ".env"), `${SECRET_KEY} = "${FAKE_SECRET}"\n`, "utf8");
  const { scanned, findings } = scanRepo({ root });
  assert.deepEqual(
    scanned.map((f) => f.rel).sort(),
    [".env", ".gitattributes"],
    "无扩展名的点文件应当进扫描面",
  );
  assert.ok(
    findings.some((h) => h.file === ".env" && h.ruleId === "secret-shaped-literal"),
    ".env 里的密钥形态没被抓到",
  );
});

test("命中回显遮蔽疑似密钥原文：只给行号与遮蔽标记（REQ-34）", () => {
  const secretHit = scanText(`${SECRET_KEY} = "${FAKE_SECRET}"\n`, {
    scopes: ["config"],
    file: "config/example.json",
  }).find((h) => h.ruleId === "secret-shaped-literal");
  assert.ok(secretHit, "密钥夹具没命中，遮蔽断言空转");
  assert.equal(secretHit.excerpt.includes(FAKE_SECRET), false);
  assert.equal(secretHit.excerpt.includes(FAKE_SECRET.slice(0, 4)), false);
  assert.match(secretHit.excerpt, /已遮蔽/);

  const entropyHit = scanText(`const blob = "${FAKE_HIGH_ENTROPY}";\n`, {
    scopes: ["source"],
    file: "x.ts",
  }).find((h) => h.ruleId === "high-entropy-token");
  assert.ok(entropyHit, "高熵夹具没命中");
  assert.equal(entropyHit.excerpt.includes(FAKE_HIGH_ENTROPY.slice(0, 12)), false);
  assert.match(entropyHit.excerpt, /已遮蔽/);

  const roomHit = scanText(`const stageNumber = ${FAKE_ROOM_ID};\n`, {
    scopes: ["source"],
    file: "x.ts",
  }).find((h) => h.ruleId === "room-id-literal");
  assert.ok(roomHit, "房间号夹具没命中");
  assert.equal(roomHit.excerpt.includes(FAKE_ROOM_ID), false);
  assert.match(roomHit.excerpt, /已遮蔽/);

  // 对照臂：非敏感规则仍回显截短后的命中文本（否则排障只剩一串同形遮蔽）
  const loopHit = scanText(`.a { ${FAKE_LOOP}; }\n`, {
    scopes: ["source"],
    file: "x.css",
  }).find((h) => h.ruleId === "resident-infinite-animation");
  assert.ok(loopHit);
  assert.equal(loopHit.excerpt.includes("已遮蔽"), false);
  assert.ok(loopHit.excerpt.length > 0);
});

/* ------------------------------------------------------------------ *
 * 2. 每条规则都红得起来（内存样本）
 * ------------------------------------------------------------------ */

const SAMPLES = {
  "room-id-literal": `const stageNumber = ${FAKE_ROOM_ID};\n`,
  "secret-shaped-literal": `${SECRET_KEY} = "${FAKE_SECRET}"\n`,
  "high-entropy-token": `const blob = "${FAKE_HIGH_ENTROPY}";\n`,
  "crlf-or-bom": "first\r\nsecond",
  "resident-infinite-animation": `.a { ${FAKE_LOOP}; }\n`,
  [PORTRAIT_RULE]: `const ratio = "${FAKE_TALL}"; // ${FAKE_WORD}\n`,
  "pnpm-in-setup-path": `{ "scripts": { "i": "${FAKE_PM} install" } }\n`,
  [VAR_FALLBACK_RULE]: `.a { stroke: ${FAKE_FALLBACK}; }\n`,
  [LOOP_RULE]: `const t = ${FAKE_TIMER};\n`,
};

test("规则表结构可依赖：每条都有 id / 中文说明 / 溯源 / 作用域 / 提示", () => {
  // 台账下限 9（2026-12-15 两次收紧：6 条基础 + resident 并入 + var 回落 + 浏览器面常驻循环）。
  // 只设下限不设等号：加规则不必修这里，删规则（或悄悄改掉一条）才会红。
  assert.ok(SCAN_RULES.length >= 9, `规则条数不该变少（现读 ${SCAN_RULES.length} 条）`);
  const ids = new Set();
  for (const r of SCAN_RULES) {
    assert.match(r.id, /^[a-z][a-z0-9-]+$/, `规则 id 形态不对：${r.id}`);
    assert.equal(ids.has(r.id), false, `规则 id 重复：${r.id}`);
    ids.add(r.id);
    assert.ok(r.title.length >= 4, `${r.id} 缺标题`);
    assert.ok(r.hint.length >= 8, `${r.id} 缺可执行提示`);
    assert.match(r.trace, /REQ|AC|DEC|docs|editorconfig/, `${r.id} 没有溯源`);
    assert.ok(r.scopes.length >= 1, `${r.id} 没有任何作用域，永远不会命中`);
    assert.ok(r.pattern instanceof RegExp && r.pattern.global, `${r.id} 的 pattern 要是全局正则`);
  }
  for (const need of Object.keys(SAMPLES)) {
    assert.ok(ids.has(need), `规则缺失：${need}`);
  }
});

test("每条规则对植入样本都真的变红（扫不红的规则不是闸门）", () => {
  for (const rule of SCAN_RULES) {
    const sample = SAMPLES[rule.id];
    assert.ok(sample !== undefined, `没有为 ${rule.id} 准备反例样本，无法证明它红得起来`);
    const hits = scanText(sample, { scopes: [...rule.scopes], file: "<planted>" });
    assert.ok(
      hits.some((h) => h.ruleId === rule.id),
      `${rule.id} 对它自己的样本没反应：${JSON.stringify(hits)}`,
    );
  }
});

test("豁免只给规则表自己的源码，普通源码同样本照样红", () => {
  const sample = `const ratio = "${FAKE_TALL}"; // ${FAKE_WORD}\n`;
  assert.ok(
    scanText(sample, { scopes: ["source"], file: "apps/live/src/whatever.ts" }).some(
      (h) => h.ruleId === PORTRAIT_RULE,
    ),
    "普通源码文件要命中",
  );
  assert.deepEqual(
    scanText(sample, { scopes: ["source"], file: "packages/shared/src/scan-rules.ts" }),
    [],
    "规则表自己的源码必须豁免，否则规则只能靠删自己才过",
  );
});

/**
 * 2026-12-15 收紧：常驻动画规则从「只抓长写」扩到六种形态（并自
 * apps/live/test/lint-scan.test.mjs 的本地清单）。union 里挂一条失效分支
 * 不会让任何断言变响，所以逐形态各植一枚炸弹。
 * 关键词一律运行时拼串 —— 本文件与实现文件都在 source 作用域里。
 */
const ANIM_RULE = ["resident", "infinite", "animation"].join("-");
const INFINITE_WORD = ["inf", "inite"].join("");
/**
 * DEC-73 唯一常驻动画声明（与 packages/stage/src/hud/hud.css 逐字一致）。
 * DEC-107 起时长位是 `var(--lh-ticker-duration, calc(...))`：固定档降为回落值，
 * 真实时长由渲染层一次性写在轨道内联样式上——条带仍是整条声明逐字锁。
 */
const MARQUEE_DECL = [
  "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 48)) linear ",
  INFINITE_WORD,
  ";",
].join("");
/** DEC-107 之前的固定档形制：条带换形制后它必须重新判红，否则放行面扩成「按动画名放行」 */
const LEGACY_MARQUEE_DECL = [
  "animation: lh-ticker-marquee calc(var(--lh-pulse-ms) * 48) linear ",
  INFINITE_WORD,
  ";",
].join("");
const ANIM_FORMS = [
  ["CSS 长写", ["animation-iteration-count", ": inf", "inite"].join("")],
  ["驼峰 iterationCount", ["iterationCount", ': "inf', 'inite"'].join("")],
  ["CSS 简写 + 无限", ["animation: lh-pulse 2s ", "in", "finite;"].join("")],
  ["SMIL animate 标签", ["<ani", "mate dur=", '"1s" />'].join("")],
  ["SMIL animateTransform", ["<ani", "mateTransform /", ">"].join("")],
  ["SMIL 重复计数属性", [" repea", "tCount=", '"indef', 'inite"'].join("")],
  ["RAF 常驻循环", ["reques", "tAnimationFrame", "(loop)"].join("")],
];

test("常驻动画规则逐形态变红：union 里没有死分支（收紧不是装饰）", () => {
  const rule = SCAN_RULES.find((r) => r.id === ANIM_RULE);
  assert.ok(rule, `规则表里找不到 ${ANIM_RULE}`);
  for (const [label, bomb] of ANIM_FORMS) {
    const hits = scanText(`${bomb}\n`, { scopes: ["source"], file: "apps/live/src/anim.css" });
    assert.ok(
      hits.some((h) => h.ruleId === ANIM_RULE),
      `${label} 没被 ${ANIM_RULE} 抓到：${JSON.stringify(bomb)} → ${JSON.stringify(hits)}`,
    );
  }
});

test("收紧后的对照与铁规：合法一次性动效不误报，且这条规则没拿到豁免", () => {
  const benign = ["animation: lh-pulse var(--lh-pulse-ms) 1;", "iterationCount: 1,"].join("\n");
  assert.deepEqual(
    scanText(`${benign}\n`, { scopes: ["source"], file: "apps/live/src/hud.css" }).filter(
      (h) => h.ruleId === ANIM_RULE,
    ),
    [],
    "一次性脉冲是 REQ-8 的合法写法，收紧不能把它判红",
  );
  const rule = SCAN_RULES.find((r) => r.id === ANIM_RULE);
  assert.deepEqual(
    [...rule.exemptFiles],
    [],
    `${ANIM_RULE} 本轮只许变严：加豁免（含给某个 app 开口子）就是把闸门换成装饰`,
  );
});

test("DEC-73 精确条带放行：唯一轨道声明不红，改时长 / 改曲线 / 同行多塞一条都红", () => {
  const rule = SCAN_RULES.find((r) => r.id === ANIM_RULE);
  assert.ok(rule, `规则表里找不到 ${ANIM_RULE}`);
  assert.deepEqual(
    [...rule.exemptFiles],
    [],
    `${ANIM_RULE} 的 DEC-73 例外只许走精确声明条带，不许加豁免文件`,
  );
  const target = "packages/stage/src/hud/hud.css";
  const animHits = (text) =>
    scanText(text, { scopes: ["source"], file: target }).filter((h) => h.ruleId === ANIM_RULE);
  const allowed = `.lh-ticker-track {\n  ${MARQUEE_DECL}\n}\n`;
  assert.deepEqual(animHits(allowed), [], "DEC-73 轨道精确声明被仓库扫描判红");
  assert.ok(
    new RegExp(rule.pattern.source, rule.pattern.flags.replace("g", "")).test(MARQUEE_DECL),
    "精确声明本身应命中常驻循环谓词——放行靠条带抹除，不是谓词漏了",
  );
  // 实际入库样式面：精确声明恰好一条且整文件零命中
  const css = readFileSync(join(REPO_ROOT, target), "utf8");
  assert.equal(css.split(MARQUEE_DECL).length - 1, 1, "hud.css 里必须恰好有一条 DEC-73 精确声明");
  assert.deepEqual(animHits(css), [], "hud.css 在仓库口径下残留了常驻动画命中");

  // 反例 0（DEC-107）：被换掉的旧固定档声明必须重新判红——否则条带等于按动画名放行
  assert.ok(
    animHits(`.lh-ticker-track { ${LEGACY_MARQUEE_DECL} }\n`).length >= 1,
    "DEC-107 前的旧固定档声明仍被条带放行 = 条带没跟着换形制",
  );
  // 反例 1：只改回落档里的乘数（单轴变异），条带不再命中 ⇒ 必须红
  const mutatedDuration = [
    "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 24)) linear ",
    INFINITE_WORD,
    ";",
  ].join("");
  assert.ok(
    animHits(`.lh-ticker-track { ${mutatedDuration} }\n`).length >= 1,
    "条带放行对改过时长的声明仍为真 = 放行过宽",
  );
  // 反例 2：只改缓动曲线（单轴变异）⇒ 必须红
  const mutatedCurve = [
    "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 48)) ease ",
    INFINITE_WORD,
    ";",
  ].join("");
  assert.ok(
    animHits(`.lh-ticker-track { ${mutatedCurve} }\n`).length >= 1,
    "条带放行对改过缓动曲线的声明仍为真 = 放行过宽",
  );
  assert.ok(
    animHits(`.lh-ticker-track { ${MARQUEE_DECL} animation: lh-pulse 2s ${INFINITE_WORD}; }\n`)
      .length >= 1,
    "同行追加第二条常驻动画被条带一起抹掉了",
  );
});

/* ------------------------------------------------------------------ *
 * 2.5 2026-12-15 新增的两条闸门：各自的红证 + 合法形制对照臂
 * ------------------------------------------------------------------ */

test("var 回落色值闸门：形制变红、合法回落不误报，颜色豁免名单庇护不到它", () => {
  const rule = SCAN_RULES.find((r) => r.id === VAR_FALLBACK_RULE);
  assert.ok(rule, `规则表里找不到 ${VAR_FALLBACK_RULE}`);
  assert.deepEqual(
    [...rule.exemptFiles],
    [],
    `${VAR_FALLBACK_RULE} 本轮按零豁免落地：加豁免就是把闸门换成装饰`,
  );

  // 红证 1：普通 CSS 声明里，颜色函数套了一个带 HEX 回落的 var
  const css = scanText(`.lh-line { stroke: ${FAKE_FALLBACK}; }\n`, {
    scopes: [...rule.scopes],
    file: "packages/stage/src/frame/frame.css",
  });
  assert.ok(
    css.some((h) => h.ruleId === VAR_FALLBACK_RULE),
    `带假保险的 CSS 没被检出：${JSON.stringify(css)}`,
  );

  // 红证 2：color-single-source 的允许名单（生成的 tokens.css）挡不住这条 ——
  // 那条只管「色值出现在哪儿」，这条管「色值待在回落位上、整条声明静默失效」。
  const gen = scanText(`  --lh-frame-stroke: ${FAKE_FALLBACK};\n`, {
    scopes: ["generated", "source"],
    file: "packages/stage/src/tokens/tokens.css",
  }).filter((h) => h.ruleId === VAR_FALLBACK_RULE);
  assert.equal(gen.length, 1, `生成物里的回落形制也必须报，实测 ${gen.length} 处`);

  // 对照臂：裸 var、color-mix、数值回落、关键字回落都是合法写法（判定不是恒红）
  for (const benign of [
    ".a { stroke: var(--lh-frame-stroke); }",
    ".a { background: color-mix(in srgb, var(--lh-color-surface) 62%, transparent); }",
    ".a { top: var(--lh-line-thin, 0); }",
    ".a { display: var(--lh-unknown-token, none); }",
  ]) {
    assert.deepEqual(
      scanText(`${benign}\n`, {
        scopes: [...rule.scopes],
        file: "packages/stage/src/hud/hud.css",
      }).filter((h) => h.ruleId === VAR_FALLBACK_RULE),
      [],
      `合法写法被误判：${benign}`,
    );
  }
});

test("浏览器面常驻循环闸门：按档位生效，Node 侧脚本靠分档排除而不是豁免名单", () => {
  const rule = SCAN_RULES.find((r) => r.id === LOOP_RULE);
  assert.ok(rule, `规则表里找不到 ${LOOP_RULE}`);
  assert.deepEqual(
    [...rule.scopes],
    ["browser"],
    `${LOOP_RULE} 只该作用于 browser 档：扩到 source 就会把 Node 侧心跳判成假红`,
  );
  assert.deepEqual(
    [...rule.exemptFiles],
    [],
    `${LOOP_RULE} 不给任何目录开口子（豁免位一旦埋着，命中归零时也不会响）`,
  );

  // 分档口径：browser 是附加档，不替换 source（旧判据两项 → P3 起含 apps/console/src）
  assert.deepEqual(
    [...BROWSER_SURFACE_PREFIXES],
    ["apps/live/src/", "apps/console/src/", "packages/stage/src/"],
  );
  assert.equal(isBrowserSurface("apps/live/src/main.ts"), true);
  assert.equal(isBrowserSurface("apps/console/src/legacy/ops/main.ts"), true);
  assert.equal(isBrowserSurface("apps/console/src/pages/OpsPage.tsx"), true);
  assert.equal(isBrowserSurface("packages/stage/src/hud/hud.css"), true);
  assert.equal(isBrowserSurface("scripts/lib/dev.mjs"), false);
  assert.equal(isBrowserSurface("internal/transport/server.go"), false);
  assert.equal(isBrowserSurface("apps/live/test/lint-scan.test.mjs"), false);
  assert.equal(isBrowserSurface("apps/console/test/ops-entry.test.mjs"), false);
  assert.equal(isBrowserSurface("packages/stage/test/link.test.mjs"), false);
  const cssScopes = scopesOf("packages/stage/src/hud/hud.css", "x");
  assert.ok(
    cssScopes.includes("browser") && cssScopes.includes("source"),
    JSON.stringify(cssScopes),
  );

  // (a) Node 档不响：形制走**真实分档函数**（scopesOf + 构建期脚本路径），而不是读某个文件。
  // 载体说明（DEC-89 switch-4 退役批）：这条旧形制读 `apps/gateway/src/server.ts` 的两处心跳，
  // 断的是「Node 侧合法心跳不被浏览器面禁令误判」；TS 网关退役后运行期心跳活在 Go 侧
  // （`internal/transport/server.go` 的 ticker），仓内 JS 面已无 `setInterval` 真载体，
  // 因此保留机制臂（分档在挡、不是豁免名单在挡），撤掉那条已不成立的「现盘 ≥2 处」存在锚。
  const nodeSideRel = "scripts/lib/dev.mjs";
  const timerWord = ["set", "Interval("].join("");
  const nodeTimers = `${timerWord}tick, 200);\n${timerWord}beat, 20000);\n`;
  assert.equal(
    nodeTimers.split(timerWord).length - 1,
    2,
    "对照臂自身的定时器形制没拼上，下面的零命中就成了空断言",
  );
  assert.deepEqual(
    scanText(nodeTimers, { scopes: scopesOf(nodeSideRel, nodeTimers), file: nodeSideRel }).filter(
      (h) => h.ruleId === LOOP_RULE,
    ),
    [],
    "Node 侧的合法心跳不该被浏览器面禁令判红",
  );

  // (b) 红证：同一段形制换到浏览器面就必须响（配 (a) 才同时证活两层）
  assert.ok(
    scanText(`${FAKE_TIMER}\n`, { scopes: ["browser"], file: "apps/live/src/main.ts" }).some(
      (h) => h.ruleId === LOOP_RULE,
    ),
    `浏览器面的定时器常驻循环没被检出（${LOOP_RULE} 是装饰）`,
  );

  // 对照臂：一次性调度与清理不在禁令内
  for (const benign of [
    "setTimeout(tick, 120);",
    "clearInterval(timer);",
    "requestIdleCallback(f);",
  ]) {
    assert.deepEqual(
      scanText(`${benign}\n`, { scopes: ["browser"], file: "apps/live/src/main.ts" }).filter(
        (h) => h.ruleId === LOOP_RULE,
      ),
      [],
      `一次性写法不该被常驻循环禁令判红：${benign}`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 2.7 评审 F / G 项：var 回落的形制面、色值允许名单本身、误锚与不覆盖登记
 * ------------------------------------------------------------------ */

/**
 * 两条新红证的弹药（一律运行时拼串，理由同 FAKE_FALLBACK：本文件在 source 作用域里）。
 * - WS：`var(` 与属性名之间多打空格。2026-12-15 用户实测旧谓词 **no-hit** —— 那是真绕过。
 * - NAMED：具名色写在回落位上。旧谓词只认 HEX / 函数式，与 color-single-source 有口径差。
 */
const FAKE_FALLBACK_WS = [
  "rgb",
  "a(",
  "var(",
  "  ",
  "--lh-color-ink",
  ",",
  "  ",
  "#",
  "35E0",
  "F2",
  "))",
].join("");
const FAKE_NAMED_FALLBACK = ["fill: var(", "--lh-color-ink", ", ", "red", ")"].join("");

test("var 回落闸门补形制：带空白的 HEX 回落与具名色回落都变红，五条对照臂不翻红（评审 G 项）", () => {
  const rule = SCAN_RULES.find((r) => r.id === VAR_FALLBACK_RULE);
  assert.ok(rule, `规则表里找不到 ${VAR_FALLBACK_RULE}`);
  const caught = (text) =>
    scanText(`${text}\n`, {
      scopes: [...rule.scopes],
      file: "packages/stage/src/hud/hud.css",
    }).some((h) => h.ruleId === VAR_FALLBACK_RULE);

  // 红证 1：同一条 HEX 回落，只是括号后带空白，也必须报（旧谓词整条漏判 = 零成本绕过）
  assert.equal(caught(FAKE_FALLBACK_WS), true, `带空白的回落形制没被检出：${FAKE_FALLBACK_WS}`);
  // 红证 2：颜色函数参数位上的具名色 —— 与 HEX 同一失效模式（invalid at computed-value time）
  assert.equal(caught(FAKE_NAMED_FALLBACK), true, "具名色回落没被检出");
  // 红证 3：裸 var + 具名色（外层没有颜色函数）—— 静默失效不成立，但仍是第二处色值来源
  assert.equal(
    caught(["stroke: var(", "--lh-color-ink", ", ", "blue", ")"].join("")),
    true,
    "裸 var 的具名色回落没被检出",
  );

  // 对照臂：数值 / 关键字 / 无回落色值的合法写法一条都不许翻红（收紧 ≠ 恒红）。
  // 第三条把 rgb 与 a( 拆开拼：本文件在 color-single-source 的扫描面里，写全就会被自己判红。
  const numericFallbackInColorFn = ["rgb", "a(", "var(--lh-alpha, 0.5), 1); }"].join("");
  for (const benign of [
    ".a { top: var(--lh-slot-metrics-x, 0); }",
    ".a { display: var(--lh-unknown, none); }",
    `.a { opacity: ${numericFallbackInColorFn}`,
    ".a { color: var(--lh-color-ink, transparent); }",
    ".a { background: color-mix(in srgb, var(--lh-color-surface) 62%, transparent); }",
  ]) {
    assert.equal(caught(benign), false, `合法写法被误判：${benign}`);
  }

  // 登记 1（**刻意不扩**，不是漏网）：三元回落 —— 色值不在首位。用户实测 no-hit 属实。
  // 该写法本身不合 var() 的两参数文法，回落位摆没摆色值都会失效，属「写法错」而不是本条拦的
  // 「假保险」；要拦就得数逗号，而数逗号的谓词会把同行两个独立 var 串成一条命中 ⇒ 假红源。
  assert.equal(
    caught(["fill: var(", "--lh-color-ink", ", 1px, ", "#", "35E0", "F2", ")"].join("")),
    false,
    "三元回落今日不报是选择，不是遗漏（见 scan-rules.ts 的边界说明）；红了就说明谓词改过，请同步注释",
  );
  // 登记 2（扫描器面，不是谓词面）：`var(` 与回落色值被换行分开时不报 —— scanText 逐行匹配。
  // 修它要动扫描器的匹配窗口，超出本轮范围；此处把读数钉在案面上，免得读者以为已闭死。
  const multiline = ["fill: var(", "\n  --lh-color-ink,", "\n  ", "#", "35E0", "F2", "\n)"].join(
    "",
  );
  assert.equal(
    scanText(multiline, { scopes: [...rule.scopes], file: "packages/stage/src/hud/hud.css" }).some(
      (h) => h.ruleId === VAR_FALLBACK_RULE,
    ),
    false,
    "跨行形制今日不报（行级扫描的既有限制）；红了就说明扫描面变宽，请同步 scan-rules.ts",
  );
});

test("具名色名单同源：var 回落与 CSS 具名色用同一套词（名单分叉就是两条闸门口径不一）", () => {
  const rule = SCAN_RULES.find((r) => r.id === VAR_FALLBACK_RULE);
  /** 取谓词源码里 `(?:red|blue|…)` 那一段 —— 两条规则各自内嵌，比较字面即可 */
  const alt = (re) => (/\(\?:(red\|[^)]*)\)/.exec(re.source) ?? [])[1];
  const fromVar = alt(rule.pattern);
  const fromCss = alt(CSS_NAMED_COLOR);
  assert.equal(
    typeof fromVar === "string" && typeof fromCss === "string",
    true,
    "两条谓词里找不到具名色分组，这条同源锁已经空转",
  );
  assert.ok(fromVar.split("|").length >= 8, `具名色过少（${fromVar.split("|").length} 个）`);
  assert.equal(fromVar, fromCss, "两边名单不一致：同一处写法 color-single-source 报、var 回落不报");
});

test("色值允许名单本身被锁住：两处且只有两处（评审 F 项）", () => {
  assert.deepEqual(
    [...COLOR_LITERAL_ALLOW],
    ["packages/shared/src/tokens.ts", "packages/stage/src/tokens/tokens.css"],
    "名单是 colorLiteralHits 的**整文件**短路位：加一格等于给一个文件发免死牌，缩一格就打爆现盘",
  );
  // 短路确实按名单生效（否则上面只是在锁一个死常量）：同一行色值，名单内不报、名单外必报
  const bomb = ["stroke: ", "#", "35", "E0", "F2", ";"].join("");
  assert.deepEqual(
    colorLiteralHits("packages/shared/src/tokens.ts", bomb),
    [],
    "tokens.ts 在允许名单内（仓库口径）",
  );
  assert.ok(
    colorLiteralHits("packages/stage/src/hud/hud.css", bomb).length >= 1,
    "名单外的色值没被检出 —— 短路范围比名单大了",
  );
});

test("色值闸门：只豁免令牌 RGB 通道派生的 rgba 形态（DEC-68），裸数值与非令牌 var 照报", () => {
  const benign = [
    "  --lh-frame-stroke: rgba(var(--lh-color-primary-rgb), var(--lh-alpha-stroke));",
    ".a { border-color: rgba(var(--lh-color-secondary-rgb), 0.5); }",
    ".a { box-shadow: 0 0 8px rgba(var(--lh-k-rgb), 0.42); }",
    ".a { background: rgba(var(--lh-color-surface-rgb), calc(var(--lh-alpha-surface) * 0.72)); }",
  ];
  for (const line of benign) {
    assert.deepEqual(
      colorLiteralHits("packages/stage/src/hud/hud.css", `${line}\n`),
      [],
      `令牌通道派生的 rgba 被误判：${line}`,
    );
  }
  // 红证：裸数值通道、非令牌 var、缺 -rgb 后缀都必须照常检出（豁免只放行通道形态）
  const flagged = [
    ["background: rgb", "a(53, 224, 242, 0.5);"].join(""),
    ["background: rgb", "a(var(--other-rgb), 0.3);"].join(""),
    ["background: rgb", "a(var(--lh-color-primary), 0.3);"].join(""),
  ];
  for (const line of flagged) {
    assert.ok(
      colorLiteralHits("packages/stage/src/hud/hud.css", `${line}\n`).length >= 1,
      `非令牌通道的色值漏判：${line}`,
    );
  }
});

test("溯源与登记：常驻循环锚在 AC-A-09，已知不覆盖写在注释里而不是豁免位（评审 H 项）", () => {
  const rule = SCAN_RULES.find((r) => r.id === LOOP_RULE);
  assert.ok(rule, `规则表里找不到 ${LOOP_RULE}`);
  assert.equal(rule.trace.includes("AC-A-09"), true, "上屏零常驻循环的验收面是 AC-A-09");
  assert.equal(
    rule.trace.includes("AC-A-34"),
    false,
    "AC-A-34 是「非根路径静态托管」，与常驻循环无关 —— 误锚不许回来",
  );
  assert.deepEqual(
    [...rule.exemptFiles],
    [],
    "不覆盖只许写在注释里登记；落成 exemptFiles 就是给闸门埋静默放行口",
  );

  // 「今日不咬」的可复跑读数：规则注释登记了 5 项，这里拆成 6 枚逐条实测（queueMicrotask
  // 与 MessageChannel 各一枚）。红了不代表坏事（覆盖面变宽），但必须同步文档措辞。
  const blind = [
    ["自递归一次性定时器", "function tick(){ setTimeout(tick, 0); } tick();"],
    ["别名取用后调用", ["const f = window.", "set", "Interval;", " f(tick, 1e3);"].join("")],
    ["Worker 内循环", 'new Worker("loop.js").postMessage(1);'],
    ["for(;;) 同步死循环", "for (;;) { step(); }"],
    ["queueMicrotask 自续", "queueMicrotask(function s(){ queueMicrotask(s); });"],
    [
      "MessageChannel 回路",
      "const ch = new MessageChannel(); ch.port1.onmessage = () => ch.port2.postMessage(0);",
    ],
  ];
  const rows = [];
  for (const [label, text] of blind) {
    const hit = scanText(`${text}\n`, {
      scopes: ["browser"],
      file: "apps/live/src/main.ts",
    }).some((h) => h.ruleId === LOOP_RULE);
    rows.push(`  ${label.padEnd(22, " ")} → ${hit ? "HIT" : "MISS"}`);
    assert.equal(
      hit,
      false,
      `${label} 今日已被 ${LOOP_RULE} 咬到：登记面扩大了，请同步 docs/04 AC-A-09 与本文件头注释`,
    );
  }
  const control = scanText(`${FAKE_TIMER}\n`, {
    scopes: ["browser"],
    file: "apps/live/src/main.ts",
  }).some((h) => h.ruleId === LOOP_RULE);
  assert.equal(control, true, "对照臂失效：调用形本身都不报了，上面那一排 MISS 就没有意义");
  rows.push(`  ${"（对照）定时器调用形".padEnd(20, " ")} → ${control ? "HIT" : "MISS"}`);
  console.log(`${LOOP_RULE} 今日不咬（登记，不是豁免）:\n${rows.join("\n")}`);
});

test("requiresRealValue 的判别力：占位值放行、真值形态拦下", () => {
  assert.equal(looksLikeRealValue(`<你的${SECRET_KEY}>`), false);
  assert.equal(looksLikeRealValue("primary"), false);
  assert.equal(looksLikeRealValue(""), false);
  assert.equal(looksLikeRealValue(FAKE_SECRET), true);
  const benign = `${ROOM_KEY}: "primary",\n`;
  assert.deepEqual(
    scanText(benign, { scopes: ["source"], file: "<inline>" }).filter(
      (h) => h.ruleId === "secret-shaped-literal",
    ),
    [],
    `引用名不该被判成密钥：${benign}`,
  );
});

test("go.mod 归 manifest：依赖伪版本号不撞高熵，密钥赋值仍被咬", () => {
  const pseudo = ["v0.0.0-20240606120523", "5a60cdf6a761"].join("-");
  const mod = `module example.test/x\n\nrequire example.test/dep ${pseudo} // indirect\n`;
  const scopes = scopesOf("go.mod", mod);
  assert.deepEqual(scopes, ["manifest"]);
  assert.deepEqual(scanText(mod, { scopes, file: "go.mod" }), [], "伪版本号不该被高熵规则误判");
  const leak = `${SECRET_KEY} = "${FAKE_HIGH_ENTROPY}"\n`;
  assert.ok(
    scanText(leak, { scopes, file: "go.mod" }).some((h) => h.ruleId === "secret-shaped-literal"),
    "归 manifest 后密钥赋值仍须被抓到",
  );
});

/* ------------------------------------------------------------------ *
 * 3. 仓库外临时文件植入假值 —— 真的被抓到，然后删掉
 * ------------------------------------------------------------------ */

test("仓库外的假凭据被同一个扫描器抓到（负例走真实文件路径）", () => {
  const root = tempDir("llp-plant-");
  mkdirSync(join(root, "config"), { recursive: true });
  const planted = {
    room: { idRef: FAKE_ROOM_ID, codeRef: FAKE_SECRET },
    _doc: { "room.idRef": "这里塞的是真值，应该被扫出来" },
  };
  // 用入库模板名而不是 *.local.yaml：后者是本机忽略文件，scanRepo 按设计跳过它
  writeFileSync(join(root, "config", "config.yaml"), JSON.stringify(planted, null, 2), "utf8");
  writeFileSync(join(root, "leak.md"), `${SECRET_KEY} = "${FAKE_SECRET}"\n`, "utf8");

  assert.deepEqual(scopesOf("config/config.yaml", "{}"), ["config"]);

  const { findings, scanned } = scanRepo({ root });
  assert.equal(scanned.length, 2);
  const byRule = new Set(findings.map((h) => h.ruleId));
  assert.ok(byRule.has("room-id-literal"), `假房间号没被抓到：${JSON.stringify(findings)}`);
  assert.ok(byRule.has("secret-shaped-literal"), `假密钥没被抓到：${JSON.stringify(findings)}`);
  assert.ok(
    findings.some((h) => h.file === "config/config.yaml" && h.line > 0),
    "命中要带可定位的文件与行号",
  );
  assert.ok(
    findings.every((h) => typeof h.hint === "string" && h.hint.length > 0),
    "每条命中都要给出修复提示",
  );

  rmSync(root, { recursive: true, force: true });
  assert.equal(existsSync(root), false, "夹具用完要真的删掉，别把假凭据留在临时目录里");
  assert.equal(scratch.includes(root), true, "删之前它一直在待清理清单里（after 兜底）");
});

test("同一个夹具里的合法引用名写法不会被误判（规则不是越狠越好）", () => {
  const root = tempDir("llp-plant-ok-");
  writeFileSync(
    join(root, "clean.json"),
    JSON.stringify({ room: { idRef: "primary", codeRef: "host" }, t: "<你的房间号>" }, null, 2),
    "utf8",
  );
  const { findings } = scanRepo({ root });
  assert.deepEqual(findings, [], `合法引用名被误判：${JSON.stringify(findings)}`);
});

test("字节级判定走 Node 而不是 shell：CRLF 与 BOM 都抓得住", () => {
  const root = tempDir("llp-eol-");
  const crlfFile = join(root, "crlf.ts");
  const bomFile = join(root, "bom.ts");
  writeFileSync(crlfFile, "const a = 1;\r\nconst b = 2;\r\n");
  writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("x = 1;\n")]));

  const crlfHits = scanText(readFileSync(crlfFile, "utf8"), {
    scopes: ["source"],
    file: "crlf.ts",
  });
  assert.ok(
    crlfHits.some((h) => h.ruleId === "crlf-or-bom"),
    "CRLF 必须被抓到，否则跨平台字节判定形同虚设",
  );
  const bomHits = scanText(readFileSync(bomFile, "utf8"), { scopes: ["source"], file: "bom.ts" });
  assert.ok(
    bomHits.some((h) => h.ruleId === "crlf-or-bom"),
    "BOM 必须被抓到（Git Bash 的文本管道会把它吃掉，所以判定只能在 Node 侧做）",
  );
});

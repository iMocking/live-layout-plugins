/**
 * T-1.3 / T-1.8 · 自有源码的静态闸门（REQ-4 / REQ-14 / DEC-5 / AC-A-34 前置）
 *
 * 覆盖三件事，且每一件都配「植入反例」自证会红：
 *  1. 颜色字面量只允许出现在生成的 packages/stage/src/tokens/tokens.css
 *     （仓库 lint 与这里共用 @soforge/live-layout-shared/dev 的 colorLiteralHits）；
 *  2. 常驻循环 —— 动画侧六种形态（长写 / 驼峰 / 简写 / SMIL 两个标签 / 重复计数属性 / RAF）
 *     取自 @soforge/live-layout-shared/dev 的 resident-infinite-animation；定时器 + RAF 的**浏览器面**
 *     禁令取自同表的 browser-resident-loop（2026-12-15 并表：仓库扫描新增 browser 档后，
 *     Node 侧的网关心跳不再需要靠本地清单绕开）。本文件不再维护任何第二份清单，
 *     只把这两个共享谓词跑在 implFiles() 上（比仓库档更宽：另含 vite input 声明的 HTML 入口）；
 *  3. 竖屏表述（关键词一律运行时拼接，避免本文件被仓库竖屏规则判红）
 *     与 CRLF/BOM 字节检查。
 *
 * 扫描对象仅限实现文件（apps/live/src/** + packages/stage/src/** + apps/console/src/** +
 * 各应用 vite input 声明的 HTML 入口）；测试目录不在 implFiles() 里，否则自己的反例弹药
 * 会把自己判红 —— 与仓库 lint 对豁免的处理口径一致。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { SCAN_RULES, colorLiteralHits, lineMatches } from "@soforge/live-layout-shared/dev";

const OVERLAY = fileURLToPath(new URL("../", import.meta.url));
/** P1：共享渲染核搬进 packages/stage；P3：ops / editor / preview 孤岛迁进 apps/console */
const STAGE = join(OVERLAY, "..", "..", "packages", "stage");
const CONSOLE_APP = join(OVERLAY, "..", "..", "apps", "console");
/** 仓库颜色豁免名单里浏览器实现侧唯一的那份生成物 */
const TOKENS_REL = "packages/stage/src/tokens/tokens.css";
const TEXT_EXT = new Set([".ts", ".tsx", ".css", ".mjs", ".html", ".json"]);

/**
 * 入口清单取自各应用 vite.config.ts 的 `build.rollupOptions.input`（唯一的装配面），不再手写第二份。
 * T-2.1 加 ops.html 时暴露了手写清单的代价：新入口会**静默**逃过本文件的颜色/动画/字节检查，
 * 而那三项恰恰是新页面最容易踩的。提取形制与 test/build-outdir.test.mjs 同口径（行首 + 键 +
 * 字符串字面量），注释里提到 input 不会被算成入口；命中数有下限，0 命中一律报红而不是放行。
 * P3：live 两输入（index / probe），console 单输入（index）；两份配置各走一遍同一提取器。
 */
function entryHtmlNames(configPath, appRoot, minNames) {
  const text = readFileSync(configPath, "utf8");
  const decls = [...text.matchAll(/^[ \t]*input:[ \t]*\{([^}]*)\}/gm)];
  assert.equal(
    decls.length,
    1,
    `${configPath} 应恰有一条行首 input 声明，实得 ${decls.length} 条——0 条说明声明换了形制，提取谓词已过期`,
  );
  const names = [...decls[0][1].matchAll(/:\s*"([^"]+\.html)"/g)].map((m) => m[1]);
  assert.ok(
    names.length >= minNames,
    `从 ${configPath} 的 input 只提取到 ${names.length} 枚入口（下限 ${minNames}），实现面扫描不得靠缩面变绿：${JSON.stringify(names)}`,
  );
  for (const name of names) {
    assert.ok(existsSync(join(appRoot, name)), `${configPath} 声明的入口 ${name} 不在 ${appRoot}`);
  }
  return names;
}

/**
 * 收集实现文件：apps/live/src/**、packages/stage/src/**、apps/console/src/** 与两个应用
 * vite input 声明的全部 HTML 入口，返回 {abs, rel, text}（不扫任何 test/ 目录）。
 */
function implFiles() {
  const out = [];
  const push = (root, relPrefix, abs) =>
    out.push({
      abs,
      rel: (relPrefix + abs.slice(root.length).split("\\").join("/")).replace(/\/\//g, "/"),
      text: readFileSync(abs, "utf8"),
    });
  const walk = (root, relPrefix, dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(root, relPrefix, abs);
      else if (TEXT_EXT.has(ent.name.slice(ent.name.lastIndexOf(".")))) push(root, relPrefix, abs);
    }
  };
  walk(OVERLAY, "apps/live/", join(OVERLAY, "src"));
  walk(STAGE, "packages/stage/", join(STAGE, "src"));
  walk(CONSOLE_APP, "apps/console/", join(CONSOLE_APP, "src"));
  for (const h of entryHtmlNames(join(OVERLAY, "vite.config.ts"), OVERLAY, 2)) {
    push(OVERLAY, "apps/live/", join(OVERLAY, h));
  }
  for (const h of entryHtmlNames(join(CONSOLE_APP, "vite.config.ts"), CONSOLE_APP, 1)) {
    push(CONSOLE_APP, "apps/console/", join(CONSOLE_APP, h));
  }
  return out;
}

const files = implFiles();
assert.ok(files.length >= 40, `实现文件只有 ${files.length} 个，walk 范围不对`);

/** 复刻版 hex 检出（比仓库规则严：注释与字符串里的裸色值也算） */
const HEX = /#[0-9a-fA-F]{3,8}\b/g;
/**
 * 常驻动画：**取共享规则表里的那一条**，不再本地复刻六种形态。
 * 2026-12-15 收紧时这六种形态已并入 packages/shared/src/scan-rules.ts 的
 * resident-infinite-animation（仓库 lint 与本文件从此共用一个谓词，口径不会各走各的）。
 * 关键词一律运行时拼串：本文件在仓库扫描的 source 作用域里，写全就会被自己判红。
 */
const ANIM_RULE_ID = ["resident", "infinite", "animation"].join("-");
const ANIM_RULE = SCAN_RULES.find((r) => r.id === ANIM_RULE_ID);
assert.ok(ANIM_RULE, `共享规则表里找不到 ${ANIM_RULE_ID} —— overlay 侧静态闸门失去了依据`);
/** DEC-73 唯一放行声明与无限关键词一律拼串（本文件在仓库 source 作用域里） */
const INFINITE_WORD = ["inf", "inite"].join("");
const MARQUEE_DECL = [
  "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 48)) linear ",
  INFINITE_WORD,
  ";",
].join("");
/** DEC-107 前的固定档形制：条带按新形制逐字锁之后，旧形制必须重新判红 */
const LEGACY_MARQUEE_DECL = [
  "animation: lh-ticker-marquee calc(var(--lh-pulse-ms) * 48) linear ",
  INFINITE_WORD,
  ";",
].join("");
/** 共享正则带 g 标志（lastIndex 有状态），逐次判定要现取实例 */
function animRe() {
  return new RegExp(ANIM_RULE.pattern.source, ANIM_RULE.pattern.flags.replace("g", ""));
}
/** 与仓库扫描同形制：逐行匹配并应用 strip，返回 [{ line, excerpt }] */
function animHitsInText(text) {
  const out = [];
  text.split("\n").forEach((line, i) => {
    for (const excerpt of lineMatches(ANIM_RULE, line)) out.push({ line: i + 1, excerpt });
  });
  return out;
}
/**
 * 常驻循环：**同样取共享规则表里的那一条**（browser-resident-loop，2026-12-15 并表）。
 * 它过去是本文件唯一一份「本地私有清单」，理由是仓库级禁令会把 TS 网关的 Node 心跳
 * 判成假红（`apps/gateway` 已随 DEC-89 的 switch-4 退役批删除，运行期心跳现在活在 Go 侧）；
 * 现在仓库扫描按 **browser 档**（apps/live/src/**、apps/console/src/** 与 packages/stage/src/**，P3 起含 console）分面，网关不在射程内，
 * 于是谓词回到共享表，本文件只负责把同一谓词跑在 implFiles() 这个**更宽**的面上
 * （入口清单按上面 entryHtmlNames() 从 vite 的 input 派生），不再维护第二份清单。
 */
const LOOP_RULE_ID = ["browser", "resident", "loop"].join("-");
const LOOP_RULE = SCAN_RULES.find((r) => r.id === LOOP_RULE_ID);
assert.ok(LOOP_RULE, `共享规则表里找不到 ${LOOP_RULE_ID} —— 定时器常驻循环的仓库级禁令没接上`);
assert.deepEqual(
  [...LOOP_RULE.exemptFiles],
  [],
  `${LOOP_RULE_ID} 一旦拿到 exemptFiles，本文件的实现面扫描就失去依据`,
);
function loopRe() {
  return new RegExp(LOOP_RULE.pattern.source, LOOP_RULE.pattern.flags.replace("g", ""));
}
/** 竖屏关键词运行时拼接 */
const PORTRAIT_PATTERNS = [
  ["竖屏英文", new RegExp("\\b" + ["port", "rait"].join("") + "\\b", "i")],
  ["9 比 16 比例", new RegExp(["9", "\\s*", "[:/]", "\\s*", "16"].join(""))],
  ["高×宽倒置", new RegExp(["1080", "x", "1920"].join(""), "i")],
];

// ---------------------------------------------------------------- 颜色单一来源

test("反例：颜色闸门会红 —— 同一行色值换到豁免外的文件就必须检出", () => {
  // 运行时拼出 # + 六位十六进制，防止本文件源码带字面量
  const bomb = ["fill: ", "#", "35", "E0", "F2", ";"].join("");
  assert.deepEqual(colorLiteralHits(TOKENS_REL, bomb), [], "tokens.css 在豁免名单内（仓库口径）");
  const flagged = colorLiteralHits("packages/stage/src/styles/base.css", bomb);
  assert.ok(flagged.length >= 1, "同一行挪出豁免名单必须报 —— 闸门可红自证");
});

test("实现文件不含颜色字面量（仓库口径：colorLiteralHits 逐文件为空）", () => {
  const hits = files
    .filter((f) => f.rel !== TOKENS_REL)
    .flatMap((f) => colorLiteralHits(f.rel, f.text));
  assert.deepEqual(hits, [], `颜色只许来自令牌：${JSON.stringify(hits.slice(0, 5))}`);
});

test("生成物之外没有任何 hex 序列（复刻版更严：注释与字符串也算）", () => {
  const strays = files
    .filter((f) => f.rel !== TOKENS_REL)
    .flatMap((f) => [...f.text.matchAll(HEX)].map((m) => `${f.rel}: ${m[0]}`));
  assert.deepEqual(strays, []);
  // 反证：同样的扫描量在拼出来的炸弹上必须命中（数字分段拼，源码无 6 连数字）
  assert.equal(
    [[...["/* ", "#", "11", "22", "33", " */"].join("").matchAll(HEX)]].flat().length,
    1,
  );
});

test("tokens.css 确实由生成器产出且含色值（否则豁免就是空谈）", () => {
  const gen = files.find((f) => f.rel === TOKENS_REL);
  assert.ok(gen, "tokens.css 不在 —— 先确认 npm run gen:check 绿");
  assert.match(gen.text, /--lh-color-ink:/);
  assert.ok([...gen.text.matchAll(HEX)].length >= 8, "生成物色值过少，像是被手改/清空了");
});

// ---------------------------------------------------------------- 常驻动画

test("探针边框走专用令牌：测量基准不许引用 HUD 语义色（2026-12-15 裁决）", () => {
  const css = files.find((f) => f.rel === "apps/live/src/probe/probe.css");
  assert.ok(css, "probe.css 不在实现面里，walk 范围变了");
  const gen = files.find((f) => f.rel === TOKENS_REL);
  assert.ok(gen, "生成的 tokens.css 不在（先 npm run gen）");
  assert.match(
    gen.text,
    /--lh-color-probe-border:\s*#[0-9a-fA-F]{6};/,
    "探针专用令牌没进生成 CSS —— 引用它会得到空值，边框直接消失",
  );
  for (const sel of [".lh-probe-bar", ".lh-probe-tick"]) {
    const block = css.text.match(new RegExp(`\\${sel}\\s*\\{([^}]*)\\}`));
    assert.ok(block, `probe.css 里找不到 ${sel}`);
    assert.match(
      block[1],
      /var\(--lh-color-probe-border\)/,
      `${sel} 必须引用探针专用令牌（生成的 tokens.css 里由 npm run gen 产出）`,
    );
    assert.equal(
      block[1].includes("alert-fill"),
      false,
      `${sel} 又回退到 HUD 语义色了 —— 皮肤覆写 alert 时校准边框会跟着漂`,
    );
  }
});

test("反例：并入后的共享谓词对每种常驻形态都红（本地不再复刻清单）", () => {
  // 关键词分段拼：本文件在仓库 source 作用域里，写全字面量就会被自己判红。
  const shorthand = ["animation: lh-pulse 2s ", "in", "finite;"].join("");
  const longhand = ["animation-iteration-count", ": inf", "inite"].join("");
  const camel = ["iterationCount", ': "inf', 'inite"'].join("");
  const svgLoop = ["<ani", "mate", " repea", "tCount=", '"indef', 'inite" />'].join("");
  const svgTransform = ["<ani", "mateTransform ", "/>"].join("");
  const rafLoop = ["reques", "tAnimationFrame", "(loop)"].join("");
  const merged = [
    ["简写 + 无限", shorthand],
    ["长写 iteration-count", longhand],
    ["驼峰 iterationCount", camel],
    ["SMIL animate + 重复计数", svgLoop],
    ["SMIL animateTransform", svgTransform],
    ["RAF 常驻循环", rafLoop],
  ];
  for (const [label, bomb] of merged) {
    assert.ok(animRe().test(bomb), `共享谓词没抓到 ${label}：${JSON.stringify(bomb)}`);
  }
  // 并表后的定时器那一枪也必须响（共享谓词里少了它，这条闸门就是空口）
  const timer = ["set", "Interval(tick, ", "100)"].join("");
  assert.ok(
    loopRe().test(timer),
    `共享谓词 ${LOOP_RULE_ID} 没抓到定时器常驻循环 —— 并表只并了名字`,
  );
  assert.ok(
    loopRe().test(rafLoop),
    `共享谓词 ${LOOP_RULE_ID} 没抓到 RAF 常驻循环（浏览器面应与仓库级同判）`,
  );
  // 对照臂：一次性调度合法，且 Node 侧那种心跳写法在浏览器面之外不受本档约束
  for (const benign of ["setTimeout(tick, 120);", "clearInterval(timer);"]) {
    assert.equal(loopRe().test(benign), false, `一次性写法被 ${LOOP_RULE_ID} 误判：${benign}`);
  }
  // 对照：合法的一次性动效写法不许误报（收紧 ≠ 恒真）
  for (const benign of [
    "animation: lh-pulse var(--lh-pulse-ms) 1;",
    "animation-iteration-count: 1;",
    "requestIdleCallback(f);",
  ]) {
    assert.equal(animRe().test(benign), false, `合法写法被误判：${benign}`);
  }
});

test("DEC-73 精确条带放行：唯一轨道声明不红，改时长 / 同行再加一条都红，且没有 exemptFiles 口子", () => {
  assert.deepEqual(
    [...ANIM_RULE.exemptFiles],
    [],
    `${ANIM_RULE_ID} 只许走精确声明条带，不许用豁免文件开口子`,
  );
  const exact = `.lh-ticker-track { ${MARQUEE_DECL} }`;
  assert.deepEqual(animHitsInText(`${exact}\n`), [], "DEC-73 轨道那条精确声明被误判成常驻循环");
  assert.ok(
    animRe().test(MARQUEE_DECL),
    "精确声明本身确实命中常驻循环谓词——放行靠条带而不是谓词失灵",
  );
  // 反例 1：时长一改（只动回落档的乘数），条带不再命中 ⇒ 必须红
  const mutatedDuration = `.lh-ticker-track { ${[
    "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 24)) linear ",
    INFINITE_WORD,
    ";",
  ].join("")} }`;
  // 反例 1b（DEC-107）：旧固定档声明不再在放行面里
  assert.ok(
    animHitsInText(`.lh-ticker-track { ${LEGACY_MARQUEE_DECL} }\n`).length >= 1,
    "DEC-107 前的旧形制仍被条带放行 = 放行面按动画名而不是整条声明",
  );
  assert.ok(
    animHitsInText(`${mutatedDuration}\n`).length >= 1,
    "条带放行对改过时长的声明仍为真 = 放行过宽",
  );
  // 反例 2：同一条里再塞第二条常驻动画（抹掉精确片段后仍有残留）⇒ 必须红
  const appended = `.lh-ticker-track { ${MARQUEE_DECL} animation: lh-pulse 2s ${INFINITE_WORD}; }`;
  assert.ok(
    animHitsInText(`${appended}\n`).length >= 1,
    "同行多塞一条常驻循环动画被条带一起抹掉了",
  );
  // 反例 3：长写形态仍照常命中
  const longhand = `.lh-ticker-track { ${MARQUEE_DECL} animation-iteration-count: ${INFINITE_WORD}; }`;
  assert.ok(animHitsInText(`${longhand}\n`).length >= 1, "条带放行误伤了长写形态的禁令");
});

test("零数据静态层没有任何常驻动画 / 常驻循环（AC-A-09 / docs/02 §5）", () => {
  const bad = [];
  for (const f of files) {
    const animHits = animHitsInText(f.text);
    if (animHits.length > 0) {
      bad.push(
        `${f.rel}:${animHits[0].line} → 共享规则 ${ANIM_RULE_ID}（${animHits[0].excerpt.slice(0, 40)}）`,
      );
    }
    if (loopRe().test(f.text)) bad.push(`${f.rel} → 共享规则 ${LOOP_RULE_ID}`);
  }
  assert.deepEqual(bad, []);
});

test("CSS 不引用位图资源、不用 @import（零位图的入口侧保证，REQ-4 / DEC-5）", () => {
  const BITMAP = /\.(png|jpe?g|gif|webp|avif|bmp|ico)\b/i;
  const bad = [];
  for (const f of files.filter((x) => x.rel.endsWith(".css"))) {
    for (const m of f.text.matchAll(/url\(\s*([^)]*?)\s*\)/g)) {
      const target = m[1].replace(/^['"]|['"]$/g, "");
      if (target.startsWith("data:") || BITMAP.test(target)) bad.push(`${f.rel} → url(${target})`);
    }
    if (/@import\b/.test(f.text)) bad.push(`${f.rel} → @import（样式统一走模块图）`);
  }
  assert.deepEqual(bad, []);
  // 反证
  assert.ok(BITMAP.test(["kit", ".pn", "g"].join("")));
});

// ---------------------------------------------------------------- 横屏不变量

test("实现文件没有竖屏表述（关键词运行时拼接，DEC-14 口径）", () => {
  const bad = [];
  for (const f of files) {
    for (const [label, re] of PORTRAIT_PATTERNS)
      if (re.test(f.text)) bad.push(`${f.rel} → ${label}`);
  }
  assert.deepEqual(bad, []);
  // 反证：拼出来的关键词确实会被拼出来的正则抓到
  const bomb = [
    "this is a ",
    "port",
    "rait frame at ",
    "9",
    ":16",
    " and ",
    "1080",
    "x",
    "1920",
  ].join("");
  for (const [, re] of PORTRAIT_PATTERNS) assert.ok(re.test(bomb));
});

// ---------------------------------------------------------------- 字节卫生

/** 逐字节找 CR 或 BOM（Git Bash 文本管道会吞掉差异，必须用 Node 读字节） */
function crlfOrBom(absPath) {
  const buf = readFileSync(absPath);
  return buf.indexOf(0x0d) >= 0 || (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf);
}

test("反例：字节卫生检查对 CRLF / BOM 文件会红（写进系统临时目录，验后即删）", () => {
  const scratch = join(tmpdir(), "lld-lintscan");
  mkdirSync(scratch, { recursive: true });
  const crlfFile = join(scratch, "crlf.txt");
  const bomFile = join(scratch, "bom.txt");
  writeFileSync(crlfFile, Buffer.from("a\r\nb"));
  writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a")]));
  try {
    assert.ok(crlfOrBom(crlfFile), "CRLF 文件没被抓到，字节检查是假的");
    assert.ok(crlfOrBom(bomFile), "BOM 文件没被抓到，字节检查是假的");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("全部实现文件为 LF、无 BOM（仓库文件约定）", () => {
  const bad = files.filter((f) => crlfOrBom(f.abs)).map((f) => f.rel);
  assert.deepEqual(bad, []);
});

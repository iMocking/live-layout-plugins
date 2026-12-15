/**
 * T-1.3 / T-1.8 · 自有源码的静态闸门（REQ-4 / REQ-14 / DEC-5 / AC-A-34 前置）
 *
 * 覆盖三件事，且每一件都配「植入反例」自证会红：
 *  1. 颜色字面量只允许出现在生成的 apps/overlay/src/tokens/tokens.css
 *     （仓库 lint 与这里共用 @live-layout/shared/dev 的 colorLiteralHits）；
 *  2. 常驻无限动画的**收紧版**扫描 —— 仓库规则只抓长写形态，会漏
 *     shorthand、SVG animate / 重复计数属性、以及 RAF / 定时器常驻循环；
 *     这里全部堵上（T-1.3 静态层本就不该有任何一种）；
 *  3. 竖屏表述（关键词一律运行时拼接，避免本文件被仓库竖屏规则判红）
 *     与 CRLF/BOM 字节检查。
 *
 * 扫描对象仅限实现文件（src/** + 两个 HTML 入口）；本测试目录不在
 * implFiles() 里，否则自己的反例弹药会把自己判红 —— 与仓库 lint 对
 * 豁免的处理口径一致。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { colorLiteralHits } from "@live-layout/shared/dev";

const OVERLAY = fileURLToPath(new URL("../", import.meta.url));
/** 仓库颜色豁免名单里 overlay 侧唯一的那份生成物 */
const TOKENS_REL = "apps/overlay/src/tokens/tokens.css";
const TEXT_EXT = new Set([".ts", ".css", ".mjs", ".html", ".json"]);

/** 收集 apps/overlay 的实现文件（src/** + 两个 HTML 入口），返回 {abs, rel, text} */
function implFiles() {
  const out = [];
  const push = (abs) =>
    out.push({
      abs,
      rel: ("apps/overlay/" + abs.slice(OVERLAY.length).split("\\").join("/")).replace(
        /\/\//g,
        "/",
      ),
      text: readFileSync(abs, "utf8"),
    });
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (TEXT_EXT.has(ent.name.slice(ent.name.lastIndexOf(".")))) push(abs);
    }
  };
  walk(join(OVERLAY, "src"));
  for (const h of ["index.html", "probe.html"]) push(join(OVERLAY, h));
  return out;
}

const files = implFiles();
assert.ok(files.length >= 12, `实现文件只有 ${files.length} 个，walk 范围不对`);

/** 复刻版 hex 检出（比仓库规则严：注释与字符串里的裸色值也算） */
const HEX = /#[0-9a-fA-F]{3,8}\b/g;
/** 收紧版常驻动画：仓库长写规则漏掉的形态全部补枪 */
const ANIMATION_PATTERNS = [
  ["animation shorthand + 无限", /animation\b[^;{}]*\binfinite\b/i],
  ["iteration-count 长写", /animation-iteration-count\s*:\s*inf|iterationCount\s*:\s*["']?inf/i],
  ["SVG animate 元素", /<animate/i],
  ["SVG 重复计数属性", /repeatCount/i],
  ["RAF 常驻循环", /requestAnimationFrame\s*\(/],
  ["定时器常驻循环", /setInterval\s*\(/],
];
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
  const flagged = colorLiteralHits("apps/overlay/src/styles/base.css", bomb);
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

test("反例：收紧版能抓到长写规则漏掉的 shorthand / SVG 形态", () => {
  const shorthand = ["animation: lh-pulse 2s ", "in", "finite;"].join("");
  const longhand = ["animation-iteration-count", ": inf", "inite"].join("");
  const svgLoop = ["<ani", "mate", " repea", "tCount=", '"indef', 'inite" />'].join("");
  assert.ok(ANIMATION_PATTERNS[0][1].test(shorthand), "shorthand 必须被第 1 条抓到");
  assert.ok(ANIMATION_PATTERNS[1][1].test(longhand), "长写必须被第 2 条抓到");
  assert.ok(ANIMATION_PATTERNS[2][1].test(svgLoop), "animate 元素必须被第 3 条抓到");
  assert.ok(ANIMATION_PATTERNS[3][1].test(svgLoop), "重复计数必须被第 4 条抓到");
});

test("零数据静态层没有任何常驻动画 / 常驻循环（AC-A-34 / docs/02 §5）", () => {
  const bad = [];
  for (const f of files) {
    for (const [label, re] of ANIMATION_PATTERNS)
      if (re.test(f.text)) bad.push(`${f.rel} → ${label}`);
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
  const bomb = ["this is a ", "port", "rait frame at ", "9", ":16", " and ", "1080", "x", "1920"].join(
    "",
  );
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

/**
 * M1 · live 产物闸门（docs/03 T-1.3 验收「产物无位图」；docs/04 B-1 / AC-A-05）
 *
 * 对 `dist/live`（build:live 的 outDir，2026-12-15 起产物集中在仓库根；DEC-81/82 起由 overlay 更名 live）做逐字节检查：
 *  - 只断两枚上屏 / 探针入口的挂载点：index.html（React 壳 root）+ probe.html（B-1 探针）；ops / preview / editor 产物断言随 console-react 批迁到 dist/console；
 *  - 零位图：既按扩展名判，也按魔数判（防止被改名的位图蒙混过关）；
 *  - 无内联位图（data:image/…）；
 *  - CSS 令牌完整落地（--lh-safe-inset 5% 与槽位变量随产物走）；
 *  - 默认产物里不得出现调试层标记（REQ-6：调试线框默认关）。
 *
 * 反例照旧：同一套检查器先在系统临时目录伪造一个带假 PNG 的产物树上跑红，
 * 再对真实 dist 断言干净。Git Bash 的 grep 会吞二进制差异，全部用 Node 读字节。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIST = join(REPO_ROOT, "dist", "live");

/** dist 逐文件读字节（不存在则空表，交由具体断言报「先跑构建」） */
function walk(dir) {
  const out = [];
  if (!statSafe(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(abs));
    else out.push({ abs, bytes: readFileSync(abs) });
  }
  return out;
}
function statSafe(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
const files = walk(DIST);
const textOf = (f) => f.bytes.toString("utf8");
const bySuffix = (suffix) => files.filter((f) => f.abs.endsWith(suffix));

// ---------------------------------------------------------------- 反例弹药

test("反例：位图检测器对改名的 PNG 魔数与内联 data:image 都会红", () => {
  const scratch = join(tmpdir(), "lld-distgate");
  mkdirSync(join(scratch, "assets"), { recursive: true });
  try {
    // 被改成 .dat 的假 PNG —— 只看扩展名的检查会漏，魔数检查必须抓住
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(
      join(scratch, "assets", "texture.dat"),
      Buffer.concat([pngHeader, Buffer.alloc(64)]),
    );
    writeFileSync(join(scratch, "style.css"), "a{background:url(data:image/png;base64,iVB)}");
    const planted = walk(scratch);
    assert.equal(magicBitmapHits(planted).length, 1, "PNG 魔数必须被检出");
    assert.equal(inlineBitmapHits(planted).length, 1, "内联 data: 位图必须被检出");
    assert.equal(
      bitmapExtensionHits(planted).length,
      0,
      "（对照）扩展名检查确实会漏改名位图 —— 所以要有魔数层",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** 常见位图文件头魔数 */
function magicBitmapHits(list) {
  const sigs = [
    ["png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ["jpeg", Buffer.from([0xff, 0xd8, 0xff])],
    ["gif", Buffer.from("GIF8")],
    ["webp-riff", Buffer.from("RIFF")],
  ]; // BM 头两个字节太容易误伤文本产物，位图魔数层只留足够独特的四种
  const hits = [];
  for (const f of list) {
    for (const [name, sig] of sigs) {
      // webp 必须同时命中 RIFF....WEBP，否则会把普通 RIFF 误判
      if (name === "webp-riff") {
        if (
          f.bytes.length > 12 &&
          f.bytes.subarray(0, 4).equals(sig) &&
          textOf(f).slice(8, 12) === "WEBP"
        )
          hits.push(`${f.abs} → webp`);
      } else if (f.bytes.length >= sig.length && f.bytes.subarray(0, sig.length).equals(sig))
        hits.push(`${f.abs} → ${name}`);
    }
  }
  return hits;
}
function inlineBitmapHits(list) {
  return list.filter((f) => /data\s*:\s*image\//i.test(textOf(f))).map((f) => f.abs);
}
function bitmapExtensionHits(list) {
  return list
    .filter((f) => /\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?)\b/i.test(f.abs))
    .map((f) => f.abs);
}

// ---------------------------------------------------------------- 真实产物

test("build:live 产物存在且含 React 壳 root / 探针两枚入口的挂载点", () => {
  assert.ok(
    files.length >= 4,
    `dist/live 里只有 ${files.length} 个文件 —— 先跑 npm run build:live`,
  );
  const idx = readFileSync(join(DIST, "index.html"), "utf8");
  const probe = readFileSync(join(DIST, "probe.html"), "utf8");
  assert.match(idx, /id="root"/, "index.html 缺 React 壳 #root 挂载点");
  assert.ok(
    !/id="stage"/.test(idx),
    "index.html 不应再静态带 #stage（由 src/main.tsx 的 React 壳渲染）",
  );
  assert.match(probe, /lh-probe-stage/, "probe.html 缺探针挂载点（B-1 步骤②要求可直接加载）");
  const jsText = bySuffix(".js").map(textOf).join("\n");
  assert.match(
    jsText,
    /data-layer["']?\s*:\s*["']stage["']/,
    "产物 JS 缺 data-layer 字面锚（React 壳渲染 #stage 容器的结构锚）",
  );
});

test("产物零位图：扩展名、魔数、内联 data:image 三层全干净（T-1.3 / REQ-4 / DEC-5）", () => {
  assert.deepEqual(bitmapExtensionHits(files), []);
  assert.deepEqual(magicBitmapHits(files), []);
  assert.deepEqual(inlineBitmapHits(files), []);
});

test("产物 CSS 携带完整令牌面：安全区比例与槽位坐标随构建落地", () => {
  const css = bySuffix(".css").map(textOf).join("\n");
  assert.ok(css.length > 0, "dist/live 中没有 CSS？");
  assert.match(css, /--lh-safe-inset:\s*5%/);
  assert.match(css, /--lh-slot-frame-x:\s*2px/);
  assert.match(css, /--lh-slot-frame-w:\s*1916px/);
  assert.match(css, /--lh-slot-title-x:\s*42px/);
  assert.match(css, /--lh-slot-feed-y:\s*42px/);
  // DEC-77：右栏底部切出形象站位竖幅后，事件流减高到 384；竖幅坐标同样随构建落地
  assert.match(css, /--lh-slot-feed-h:\s*384px/);
  assert.match(css, /--lh-slot-figure-x:\s*1494px/);
  assert.match(css, /--lh-slot-figure-y:\s*450px/);
  assert.match(css, /--lh-slot-figure-w:\s*384px/);
  assert.match(css, /--lh-slot-figure-h:\s*512px/);
  assert.match(css, /--lh-slot-feed-z/);
  // 形象站位的卡片外壳只吃 figure 槽位变量（几何仍由生成物驱动，不回落成 CSS 里的硬编码数字）
  const figureRule = /\.lh-hud-decor--figure\{([^}]*)\}/.exec(css);
  assert.ok(figureRule, "产物 CSS 里没有 .lh-hud-decor--figure 规则");
  assert.equal(
    [...figureRule[1].matchAll(/--lh-slot-([a-z]+)-/g)]
      .map((m) => m[1])
      .every((n) => n === "figure"),
    true,
    "形象站位规则引用了别的槽位变量",
  );
  assert.match(figureRule[1], /width:var\(--lh-slot-figure-w\)/);
  assert.match(figureRule[1], /height:var\(--lh-slot-figure-h\)/);
});

test("默认产物不含调试线框标记（REQ-6：安全区线框只在开关下出现）", () => {
  const html = bySuffix(".html").map(textOf).join("\n");
  // 调试层的 data 标记不应以静态文本出现在产物 HTML 里（运行时注入除外，见源码测试）
  assert.ok(!/data-layer="debug-safe"/.test(html), "index.html 静态包含安全区线框层");
  // 源码侧真正的「默认关」证明在 packages/stage/test/frame-static.test.mjs
});

test("产物 JS 无直播凭据形态的密钥赋值（AC-A-09 口径在 overlay 侧的前哨）", () => {
  // 拼出 key 名，避免本测试文件自身带 room_id 字面量形态
  const key = ["ro", "om_id"].join("");
  const re = new RegExp(`\\b${key}\\b\\s*[:=]\\s*["'][A-Za-z0-9]{6,}`);
  const hits = bySuffix(".js")
    .filter((f) => re.test(textOf(f)))
    .map((f) => f.abs);
  assert.deepEqual(hits, []);
});

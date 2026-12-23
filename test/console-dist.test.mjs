/**
 * P3 · dist/console 产物存在性与分块记录（验收读数的入库面）。
 *
 * dist/ 在 .gitignore 里，缺产物时报红而不是静默绿（口径同 test/live-dist.test.mjs）：
 * 先断文件数下限，再断 index.html 的 #root 与 vendor 分块（vendor-router / vendor-react 各自在场
 * 且是两枚不同 chunk）；字节数只记录不设上限（console 是控制台面，不占播出面预算）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIST = join(REPO_ROOT, "dist", "console");
const relOf = (abs) =>
  abs
    .slice(DIST.length + 1)
    .split("\\")
    .join("/");

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(abs, out);
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

const files = walkFiles(DIST).sort();
const assets = files.map(relOf);

test("dist/console 产物：单入口 index.html 带 #root，vendor-router 与 vendor-react 各自在场", () => {
  assert.ok(
    files.length >= 6,
    `dist/console 只有 ${files.length} 个文件 —— 先跑 npm run build:console（0 产出不是绿）`,
  );
  const indexAbs = join(DIST, "index.html");
  assert.ok(existsSync(indexAbs), "dist/console/index.html 不在");
  const htmls = assets.filter((a) => a.endsWith(".html"));
  assert.deepEqual(
    htmls,
    ["index.html"],
    `console 单入口只应产出一枚 HTML，实得：${JSON.stringify(htmls)}`,
  );
  const index = readFileSync(indexAbs, "utf8");
  assert.match(index, /<div id="root"><\/div>/, "dist/console/index.html 缺 #root 挂载点");
  assert.match(
    index,
    /<script\s+type="module"[^>]*\bsrc="\/assets\/index-[^"]+\.js"/,
    "dist/console/index.html 没引用入口 chunk（index-*.js）",
  );
  const vendorRouter = assets.filter((a) => /^assets\/vendor-router-[^/]+\.js$/.test(a));
  const vendorReact = assets.filter((a) => /^assets\/vendor-react-[^/]+\.js$/.test(a));
  assert.ok(
    vendorRouter.length >= 1,
    `dist/console 缺 vendor-router-*.js（实得块：${assets.join(", ")}）`,
  );
  assert.ok(
    vendorReact.length >= 1,
    `dist/console 缺 vendor-react-*.js（实得块：${assets.join(", ")}）`,
  );
  assert.notEqual(
    vendorRouter[0],
    vendorReact[0],
    "vendor-router 与 vendor-react 必须是两枚独立 chunk",
  );
  const jsAssets = assets.filter((a) => a.endsWith(".js"));
  assert.ok(
    jsAssets.length >= 4,
    `dist/console 的 JS 块只有 ${jsAssets.length} 枚（入口 + 三页 lazy + vendor 至少 4）`,
  );
  // 自证臂：谓词对旧 live 式命名（没有 vendor-router）不会误判为在场
  assert.equal(/^assets\/vendor-router-[^/]+\.js$/.test("assets/vendor-react-abc.js"), false);
});

test("dist/console 不含 persist 字面（设计稿 §5.6），且数据落库面板已进产物", () => {
  assert.ok(
    files.length >= 6,
    `dist/console 只有 ${files.length} 个文件 —— 先跑 npm run build:console`,
  );
  const hits = [];
  for (const abs of files) {
    const text = readFileSync(abs, "utf8");
    const count = text.split("persist").length - 1;
    if (count > 0) hits.push(`${relOf(abs)} × ${count}`);
  }
  // 自证臂：谓词对带字面的夹具命中、对 Unicode 转义属性名不命中（React 空操作那枚的写法）
  assert.equal("persist:function(){}".includes("persist"), true);
  assert.equal("persis\\u0074:function(){}".includes("persist"), false);
  assert.deepEqual(hits, [], `控制台产物出现 persist 字面：${hits.join(", ")}`);
  const jsText = files
    .filter((abs) => abs.endsWith(".js"))
    .map((abs) => readFileSync(abs, "utf8"))
    .join("\n");
  assert.equal(jsText.includes("storage.save"), true, "dist/console 没有 storage.save 写帧型");
  assert.equal(jsText.includes("数据落库"), true, "dist/console 没有「数据落库」面板字面");
});

test("dist/console 各块字节记录（只记录，不设上限）", () => {
  assert.ok(
    files.length >= 6,
    `dist/console 只有 ${files.length} 个文件 —— 先跑 npm run build:console`,
  );
  const records = files.map((abs) => {
    const buf = readFileSync(abs);
    return { name: relOf(abs), bytes: buf.length, gzip: gzipSync(buf).length };
  });
  for (const r of records) {
    assert.ok(r.bytes > 0, `${r.name} 是空文件`);
    assert.ok(r.gzip > 0, `${r.name} gzip 读数为 0`);
  }
  // 记录读数（不设阈值；reporter 输出里可直接抄进回报）
  console.log(
    `[console-dist] ${records.map((r) => `${r.name} ${r.bytes} B (gzip ${r.gzip} B)`).join(" | ")}`,
  );
  // 记录面自身要覆盖全部产物文件（缺一枚就是 walk 读漏了）
  assert.deepEqual(
    records.map((r) => r.name),
    assets,
  );
  assert.equal(statSync(DIST).isDirectory(), true);
});

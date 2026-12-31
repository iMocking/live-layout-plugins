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

/* ------------------------------------------------------------------ *
 * persist 字面的派生式配对（DEC-116）
 *
 * 原判据是「产物里 `persist` 子串零命中」，它锁的性质是「**控制台产物不携带服务端持久层代码**」
 * （设计稿 §5.6 / AC-A-70），裸子串只是那个性质的代理。DEC-92 的「参数配置」页把契约里的
 * `persist.driver` / `persist.dsnRef` / … 原样列成界面字段，于是产物里出现了正当的另一义命中，
 * 裸子串代理开始假红。按仓内规矩（改写谓词，不加豁免清单）窄化成派生式配对：
 *
 *  - 键路径表**从契约件现算**（`configFields.rows` 里以 `persist.` 开头的行），不手写第二份名单；
 *  - **裸 `persist` 那一行（分组节点）不进表**：它一进表，`const persist =` 这种代码形制就会被
 *    判成合法命中，锁当场空断言；
 *  - 一处命中只有落在表内某枚路径字面里才算被解释；落不进去的（代码形制、`persist.ts` 那类模块
 *    引用、比契约深一层的臆造键）照旧变红；
 *  - 另加下限断言：产物里至少出现一枚表内路径，且派生表自身非空——否则「全部命中都被解释」会
 *    因为「根本没有命中」而空转。
 *
 * 盲区（登记，不假装仍全覆盖）：见本文件末条用例的注释与本批 DEC-116。
 * ------------------------------------------------------------------ */

const contractAbs = join(REPO_ROOT, "contract", "gateway-v1.json");
/** 契约件读不到时不炸模块加载（那会一并带走本文件其余用例），交下面的非空断言报唯一一处红。 */
const rows = existsSync(contractAbs)
  ? (JSON.parse(readFileSync(contractAbs, "utf8"))?.configFields?.rows ?? [])
  : [];
/** 派生表：契约 `configFields.rows` 里 `persist.` 子树的路径（含 `persist.categories` 这枚父节点）。 */
const PERSIST_PATHS = rows.map((row) => row.path).filter((p) => p.startsWith("persist."));

/** 从命中处起、能当作点分路径读出来的那一段（`$` 与引号天然截断它，模板串因此只剩前缀）。 */
const PATH_RUN = /^[A-Za-z0-9_.]*/;

/**
 * 产物文本里 `at` 处那枚 `persist` 是不是某枚契约字段路径的一部分。
 * 尾巴上的点（`` `persist.categories.${e}` `` 那种模板前缀）按「它是表内某枚父节点」判，
 * 于是裸 `persist.` 落不进去——正是这一点让代码形制的命中仍然变红。
 */
function fieldPathAt(text, at) {
  const run = PATH_RUN.exec(text.slice(at))[0];
  const head = run.endsWith(".") ? run.slice(0, -1) : run;
  return PERSIST_PATHS.includes(head) ? head : null;
}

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

test("dist/console 的 persist 命中只准是契约字段路径（DEC-116 派生式配对），且数据落库面板已进产物", () => {
  assert.ok(
    files.length >= 6,
    `dist/console 只有 ${files.length} 个文件 —— 先跑 npm run build:console`,
  );
  // 下限臂之一：派生表本身非空（契约件缺失或被改坏、表空了，配对就退化成空断言）
  assert.ok(
    PERSIST_PATHS.length >= 1,
    `契约件 contract/gateway-v1.json 读不到，或 configFields.rows 里没有 \`persist.\` 开头的行 —— 派生表为空，下面的配对无从谈起`,
  );
  assert.equal(
    PERSIST_PATHS.includes("persist"),
    false,
    "派生表里出现了裸组名 `persist`：代码形制的命中会被它全部放行",
  );

  const unexplained = [];
  const explained = new Set();
  for (const abs of files) {
    const text = readFileSync(abs, "utf8");
    let at = -1;
    while ((at = text.indexOf("persist", at + 1)) !== -1) {
      const hit = fieldPathAt(text, at);
      if (hit === null)
        unexplained.push(`${relOf(abs)} @${at} ${JSON.stringify(text.slice(at, at + 48))}`);
      else explained.add(hit);
    }
  }
  // 自证臂（按派生谓词重写）：对夹具里的字段路径字面命中、对代码形制不命中、对 Unicode 转义形制整枚不计数
  assert.equal(fieldPathAt('x("persist.dsnRef")', 3), "persist.dsnRef");
  assert.equal(fieldPathAt("const persist=function(){}", 6), null);
  assert.equal(fieldPathAt('x("persist.dsnRefX")', 3), null);
  assert.equal(fieldPathAt("a.persist.b", 2), null);
  assert.equal(fieldPathAt("`persist.categories.${e}`", 1), "persist.categories");
  assert.equal("persis\\u0074:function(){}".includes("persist"), false);
  assert.deepEqual(
    unexplained,
    [],
    `控制台产物出现字段表之外的 persist 字面：${unexplained.join(" | ")}`,
  );
  // 下限臂之二：字段表确实进了产物（否则「命中全被解释」只是因为压根没有命中）
  assert.ok(
    explained.size >= 1,
    `控制台产物里一枚契约 persist 字段路径都没有（派生表 ${PERSIST_PATHS.length} 枚）—— 字段表没进产物，本锁空转`,
  );
  const jsText = files
    .filter((abs) => abs.endsWith(".js"))
    .map((abs) => readFileSync(abs, "utf8"))
    .join("\n");
  assert.equal(jsText.includes("storage.save"), true, "dist/console 没有 storage.save 写帧型");
  assert.equal(jsText.includes("数据落库"), true, "dist/console 没有「数据落库」面板字面");
  console.log(
    `[console-dist] persist 命中配对：派生表 ${PERSIST_PATHS.length} 枚 / 产物内被解释的路径 ${[...explained].sort().join(", ")}`,
  );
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

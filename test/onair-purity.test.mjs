/**
 * AC-A-44 机检 runner（docs/design/react-split-persistence.md §4.6；console-react 批落码）
 *
 * 播出面产物（`dist/live/**` 的 HTML + JS + CSS）不得携带 console 路由 / 页面特征：
 *  - 页面字面（10 枚）：`#/ops` / `#/editor` / `#/preview` / `createHashRouter` /
 *    `react-router` / `data-lh-surface` / `lh-ops` / `ed-app` / `ops-root` / `id="editor-frame"`；
 *    扫描面含 vendor（现有 bundle-purity 的 router 字面前哨同口径，这里升级成完整 runner）。
 *  - 自有代码禁 token：`useSyncExternalStore`（live 壳不用）只扫非 vendor 产物 —— 它是
 *    React 公开 API，`vendor-react-*.js` 里天然带（2026-12-23 现读 live/console 两侧都有），
 *    全文件扫描会误伤无辜的 React 运行时；真正标识 console 的 router 字面已由上一组拦住。
 *  - 下限 / 反例臂：① 同一谓词在 `dist/console/**` 上必须命中（十条页面字面逐条 ≥ 1，否则
 *    谓词恒假）；② 对真实产物副本注入 `#/ops` 必须变红、撤回后原副本仍 0 命中；③ 覆盖面
 *    下限（live 至少 2 HTML + 3 JS + 3 CSS，且 vendor-react 在场）。
 * 不新增「React 产物特征串」禁 token（DEC-29 被拒②），也不新增 audit:* 脚本键：本文件在
 * `npm test` 的 `test/*.test.mjs` glob 里自动被执行。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIVE = join(ROOT, "dist", "live");
const CONSOLE = join(ROOT, "dist", "console");
const TEXT_EXT = /\.(html|js|css)$/;

/** console 路由 / 页面特征字面（含 vendor 全扫） */
const CONSOLE_PAGE_LITERALS = [
  "#/ops",
  "#/editor",
  "#/preview",
  "createHashRouter",
  "react-router",
  "data-lh-surface",
  "lh-ops",
  "ed-app",
  "ops-root",
  'id="editor-frame"',
];

/** 只扫自有（非 vendor）产物的禁 token：React 运行时合法导出，不算 console 特征 */
const OWN_CODE_TOKENS = ["useSyncExternalStore"];

const VENDOR_JS = /^assets\/vendor-[^/]+\.js$/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) walk(abs, out);
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

/** 可扫文本面：只收 HTML / JS / CSS，按字节读成 utf8 文本并带相对路径 */
function textArtifacts(dir) {
  return walk(dir)
    .filter((abs) => TEXT_EXT.test(abs))
    .map((abs) => ({
      rel: relative(dir, abs).split("\\").join("/"),
      text: readFileSync(abs, "utf8"),
    }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
}

function isVendor(artifact) {
  return VENDOR_JS.test(artifact.rel) || /\/vendor-[^/]+\.js$/.test(artifact.rel);
}

/** 同一谓词：逐文件逐 token 子串命中，返回 [rel, token] 列表 */
function purityHits(artifacts, tokens) {
  const hits = [];
  for (const artifact of artifacts) {
    for (const token of tokens) {
      if (artifact.text.includes(token)) hits.push([artifact.rel, token]);
    }
  }
  return hits;
}

test("AC-A-44：dist/live 产物 0 命中 console 路由 / 页面特征（含 vendor），自有无 useSyncExternalStore", () => {
  assert.ok(existsSync(LIVE), "dist/live 不在 —— 先跑 npm run build");
  const live = textArtifacts(LIVE);
  const count = (ext) => live.filter((a) => a.rel.endsWith(ext)).length;
  assert.ok(count(".html") >= 2, `dist/live HTML 只有 ${count(".html")} 枚，runner 扫了个空`);
  assert.ok(
    count(".js") >= 3,
    `dist/live JS 只有 ${count(".js")} 块（含 vendor），runner 扫了个空`,
  );
  assert.ok(count(".css") >= 3, `dist/live CSS 只有 ${count(".css")} 块，runner 扫了个空`);
  const vendor = live.filter(isVendor);
  assert.ok(
    vendor.some((a) => /^assets\/vendor-react-/.test(a.rel)),
    `dist/live 缺 vendor-react-*（实得 ${live.map((a) => a.rel).join(", ")}）`,
  );
  // 页面 / router 字面：全量扫（含 vendor）
  assert.deepEqual(
    purityHits(live, CONSOLE_PAGE_LITERALS),
    [],
    `dist/live 出现 console 路由 / 页面特征：${JSON.stringify(purityHits(live, CONSOLE_PAGE_LITERALS))}`,
  );
  // useSyncExternalStore：vendor-react 法定的 React API 不在此列，只扫自有产物
  const own = live.filter((a) => !isVendor(a));
  assert.ok(own.length >= 6, `dist/live 非 vendor 产物只有 ${own.length} 件，自有面扫描面不完整`);
  assert.deepEqual(
    purityHits(own, OWN_CODE_TOKENS),
    [],
    `dist/live 自有产物出现 useSyncExternalStore：${JSON.stringify(purityHits(own, OWN_CODE_TOKENS))}`,
  );
  console.log(
    `[onair-purity] 实扫 dist/live ${live.length} 件（非 vendor ${own.length} 件，含 vendor ${vendor.length} 件）`,
  );
});

test("AC-A-44 下限臂：同一谓词在 dist/console 上逐条命中页面字面，证明谓词不恒假", () => {
  assert.ok(existsSync(CONSOLE), "dist/console 不在 —— 先跑 npm run build");
  const consoleFiles = textArtifacts(CONSOLE);
  const count = (ext) => consoleFiles.filter((a) => a.rel.endsWith(ext)).length;
  assert.ok(count(".html") >= 1, "dist/console 缺 HTML，下限臂扫了个空");
  assert.ok(count(".js") >= 4, `dist/console JS 只有 ${count(".js")} 块，下限臂扫描面不完整`);
  assert.ok(count(".css") >= 1, "dist/console 缺 CSS");
  for (const literal of CONSOLE_PAGE_LITERALS) {
    const hits = purityHits(consoleFiles, [literal]);
    assert.ok(
      hits.length >= 1,
      `console 下限臂漏掉 ${JSON.stringify(literal)}（当前 dist/console 无命中，谓词或产物已脱钩）`,
    );
  }
  // useSyncExternalStore 在 console 的 vendor 运行时里命中（与 live 的 vendor-react 同源），
  // 这正是它只被限定在「自有产物」上判定的实测依据；下限至少证明 token 拼写能对上产物。
  assert.ok(
    purityHits(consoleFiles, OWN_CODE_TOKENS).length >= 1,
    "useSyncExternalStore 在 dist/console 也 0 命中，token 拼写与产物脱钩",
  );
  console.log(`[onair-purity] 下限臂实扫 dist/console ${consoleFiles.length} 件`);
});

test("AC-A-44 反例臂：真实产物副本注入 #/ops 必红，撤回后原副本仍 0 命中", () => {
  const live = textArtifacts(LIVE);
  const host = live.filter((a) => a.rel.endsWith(".js") && !isVendor(a))[0];
  assert.ok(host, "找不到可当夹具的非 vendor JS 产物");
  // 对照臂：注入前 host 本来就干净（否则「注了就红」证明不了夹具）
  assert.deepEqual(
    purityHits([host], CONSOLE_PAGE_LITERALS),
    [],
    `${host.rel} 在未注入时已有页面字面命中，上面的零命中判据此刻本就是红的`,
  );
  // 注入只发生在内存副本：真实产物字节不动
  const injected = { rel: host.rel, text: `${host.text}\nconst probe = "#/ops";` };
  const hits = purityHits([injected], CONSOLE_PAGE_LITERALS);
  assert.deepEqual(
    hits.map((h) => h[1]),
    ["#/ops"],
    `注入 #/ops 后命中集不对：${JSON.stringify(hits)}`,
  );
  // 撤回注入（回到未改副本）仍 0 命中
  assert.deepEqual(
    purityHits([{ rel: host.rel, text: host.text }], CONSOLE_PAGE_LITERALS),
    [],
    "撤回注入后原副本仍应 0 命中",
  );
});

/**
 * 构建产物落点的**形制**机检（评审 F-outDir，2026-12-16；switch-3 改判据来源）
 *
 * 要防的事故：一次 `npm run build:live` 把整个仓库根 `dist/` 连锅端。vite 的
 * `emptyOutDir: true` 清的是 `outDir` 指向的那**一整棵**子树，所以 outDir 少写一段应用名
 * 不是「产物换了个位置」，而是「构建 overlay 顺手删掉 dist/gateway」——两个应用互删产物，
 * 且现场看起来只是「另一个应用没构建」。2026-12-15 的落点集中改动（apps 侧产物迁到仓库根）
 * 把两处 outDir 写成 `../../dist/<app>`，全靠人眼看对，改前现盘**没有任何**断言守着形制
 * （只有落点字符串与产物内容两族用例，它们都不读配置源文件）。
 *
 * switch-3 起 gateway 产物由 Go 构建产出（`scripts/build-go.mjs` 的 `go build -o`），
 * 旧 TS 网关整棵 `apps/gateway` 已随 DEC-89 的 switch-4 退役批删除（此前它也不再参与 `npm run build`）——
 * 所以第二条用例
 * 改断 Go 侧落点形制：`-o` 目标只能来自唯一持有者 `scripts/lib/go.mjs` 的 `goArtifactPath()`，
 * 且对四枚启动器 × 两平台解析后都等于 `<仓库根>/dist/gateway/<name>`；`build-go.mjs` 代码里
 * `"-o"` 恰好一处、仓库根字面 `dist/gateway` 零处（0 命中/多命中都报红，见下）。
 *
 * 判据只读**配置源文件文本**，绝不读 `dist/` 产物：`dist/` 在 .gitignore 里，换一台没跑过
 * 构建的机器上产物面是空的，按产物断言会得到「找不到落点 = 全绿」的假绿。这与
 * `test/live-dist.test.mjs` 的分工是有意不对称的：那一条断**产物内容**（本就依附于
 * `npm test` 里的 `npm run build`），本条断**为什么会落到那里**，所以它在干净克隆上也得跑。
 *
 * 提取用「行首（可缩进）+ 键 + 字符串字面量」的声明形制，**不做整文件子串禁令**。理由：
 * `apps/live/vite.config.ts:11` 就是一句解释性注释，里面带着裸字面 `../../dist`
 * （原文「写 `../../dist` 会让…」）。整文件禁令会被这句注释假红，也会被将来任何解释
 * 「为什么不能少写一段」的注释踩响——而那种注释恰恰是这条闸门落地后最可能被写进来的东西。
 * 代价说清楚：若将来把 outDir 写成同一行里的对象字面量，行首锚会 0 命中，而 0 命中由
 * 「恰有一条」下限断言**主动报红**，不会静默放行。
 *
 * 结构刻意是「一个应用一条用例」：形制与清空杠杆成对都落在同一条里，这样只改 live 或只改
 * gateway 的注入各只翻红**一条**用例，红数能直接归因到被注入的那个应用。最后一条只读内存里
 * 现造的夹具、不碰仓库文件，所以两臂都不牵连它。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GO_COMMANDS,
  GO_OUTPUT_DIR,
  goArtifactPath,
  goArtifactRel,
  goBinaryName,
} from "../scripts/lib/go.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ROOT = join(REPO_ROOT, "dist");

/** 行首（可缩进）的 outDir 键 + 双引号字符串字面量：注释里提到 outDir 不会被当成声明 */
const OUTDIR_DECL = /^[ \t]*"?outDir"?[ \t]*:[ \t]*"([^"]+)"/gm;
/** 同一锚法取 emptyOutDir 的布尔字面量（vite 侧的清空杠杆；tsc 侧没有这个键） */
const EMPTY_OUTDIR_DECL = /^[ \t]*"?emptyOutDir"?[ \t]*:[ \t]*(true|false)/gm;

/**
 * 落点集中改动涉及的 live（DEC-81/82 起产物落 dist/live）。`packages/shared` 按裁决原地出
 * `packages/shared/dist`，不在本条口径内；gateway 的落点改由第二条用例按 Go `-o` 声明对账。
 */
const APPS = [
  { name: "live", config: "apps/live/vite.config.ts" },
  // P3：console SPA 单入口落 dist/console（与 live 共用同一形制口径）
  { name: "console", config: "apps/console/vite.config.ts" },
];

/** 剥掉 JS 注释（块注释 + 行注释）：docstring 里提到的 `-o` / `dist/gateway` 不是代码声明 */
function stripJsComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** 取 outDir 声明值；命中数不是 1 直接报红（0 = 键被改名/删掉/换形制，闸门不得静默恒真） */
function outDirValue(text, where) {
  const hits = [...text.matchAll(OUTDIR_DECL)];
  assert.equal(
    hits.length,
    1,
    `${where} 应恰有一条行首 outDir 声明，实得 ${hits.length} 条——` +
      "0 条说明 outDir 换了形制（提取谓词过期），多于 1 条说明落点口径不再唯一",
  );
  return hits[0][1];
}

/** 从一份配置文本读出：声明值、解析后的落点、是否落在 dist 根 / dist 外、emptyOutDir 杠杆取值 */
function readShape(text, where, configRel) {
  const declared = outDirValue(text, where);
  const flags = [...text.matchAll(EMPTY_OUTDIR_DECL)];
  assert.ok(flags.length <= 1, `${where} 里 emptyOutDir 至多一条，实得 ${flags.length} 条`);
  const resolved = resolve(dirname(join(REPO_ROOT, configRel)), declared);
  const withinDist = relative(DIST_ROOT, resolved);
  return {
    declared,
    resolved,
    withinDist,
    segmentless: withinDist === "",
    escapesDist: withinDist.startsWith(".."),
    emptyOutDir: flags.length === 1 ? flags[0][1] === "true" : null,
  };
}

/** 三条形制判定（两个应用共用同一口径），并回传读数给调用方继续断成对 */
function assertShape(app) {
  const text = readFileSync(join(REPO_ROOT, app.config), "utf8");
  const shape = readShape(text, app.config, app.config);
  assert.equal(
    shape.segmentless,
    false,
    `${app.config} 的 outDir 解析后等于仓库根 dist 本身（声明值 "${shape.declared}"）——` +
      "构建会清空整个 dist，连带删掉另一个应用的产物",
  );
  assert.equal(
    shape.escapesDist,
    false,
    `${app.config} 的 outDir 解析后落在仓库根 dist 之外：${shape.resolved}`,
  );
  assert.equal(
    shape.withinDist,
    app.name,
    `${app.config} 的 outDir 必须是 <仓库根>/dist/${app.name}（实得相对段 "${shape.withinDist}"，` +
      `声明值 "${shape.declared}"）——段名还得与该应用目录名一致`,
  );
  assert.equal(
    shape.withinDist.includes(sep),
    false,
    `dist 下不得再夹中间层目录：${shape.withinDist}`,
  );
  return shape;
}

/* ------------------------------------------------------------------ *
 * 1. live / gateway 各一条：outDir 形制（live 连带清空杠杆成对）
 * ------------------------------------------------------------------ */

test("live 的 outDir = 仓库根 dist/live，且 emptyOutDir 杠杆不得架在 dist 根上", () => {
  const shape = assertShape(APPS[0]);
  assert.equal(
    shape.emptyOutDir && shape.segmentless,
    false,
    `emptyOutDir: true 与 outDir="${shape.resolved}" 凑成了「一次构建清空整个 dist」的组合` +
      "——真正的删产物杠杆是这两条同时成立",
  );
});

test("console 的 outDir = 仓库根 dist/console（形制与 live 同口径，清空只落在自己的应用段）", () => {
  const shape = assertShape(APPS[1]);
  assert.equal(
    shape.emptyOutDir && shape.segmentless,
    false,
    `emptyOutDir: true 与 outDir="${shape.resolved}" 凑成了「一次构建清空整个 dist」的组合` +
      "——真正的删产物杠杆是这两条同时成立",
  );
  assert.equal(
    shape.emptyOutDir,
    true,
    `console vite 应显式开 emptyOutDir: true（旧构建产物不能留在 dist/console）`,
  );
});

test("gateway 的 -o 落点 = 仓库根 dist/gateway/<name>（go build 唯一 -o 声明，形制同口径）", () => {
  const buildConfig = "scripts/build-go.mjs";
  const code = stripJsComments(readFileSync(join(REPO_ROOT, buildConfig), "utf8"));
  // 「恰有一处 -o」：0 处 = 声明被挪走或换了形制；多处 = 落点有了第二份真相
  const oFlags = [...code.matchAll(/"-o"/g)];
  assert.equal(
    oFlags.length,
    1,
    `${buildConfig} 代码里应恰有一处 "-o" 声明，实得 ${oFlags.length} 处——` +
      "0 处说明形制变了，多处说明落点存在第二份声明",
  );
  assert.match(
    code,
    /args:\s*\(command\)\s*=>\s*\["build",\s*"-o",\s*goArtifactPath\(command\),\s*`\.\/cmd\/\$\{command\}`\]/,
    `${buildConfig} 的 -o 目标不再是 goArtifactPath(command)（唯一持有者 scripts/lib/go.mjs）`,
  );
  assert.equal(
    code.includes("dist/gateway"),
    false,
    `${buildConfig} 代码里写死了 dist/gateway 字面：落点又出现第二份真相（该从 scripts/lib/go.mjs 取）`,
  );
  assert.equal(
    GO_OUTPUT_DIR,
    "dist/gateway",
    `GO_OUTPUT_DIR 应为 dist/gateway，实得 ${GO_OUTPUT_DIR}`,
  );
  assert.ok(GO_COMMANDS.length >= 4, `GO_COMMANDS 应含四枚启动器，实得 ${GO_COMMANDS.join(",")}`);
  for (const command of GO_COMMANDS) {
    for (const platform of ["win32", "linux"]) {
      const name = goBinaryName(command, platform);
      const abs = goArtifactPath(command, GO_OUTPUT_DIR, platform, REPO_ROOT);
      assert.equal(
        abs,
        join(REPO_ROOT, "dist", "gateway", name),
        `-o 绝对路径形制（${command}/${platform}）`,
      );
      const withinDist = relative(DIST_ROOT, abs);
      assert.equal(withinDist.startsWith(".."), false, `-o 落点越出 dist：${abs}`);
      assert.notEqual(withinDist, "", `-o 落点就是 dist 根（会碰掉别的应用产物）：${abs}`);
      assert.equal(
        withinDist,
        `gateway${sep}${name}`,
        `-o 落点必须是 <仓库根>/dist/gateway/<name>（实得相对段 "${withinDist}"）`,
      );
      assert.equal(
        goArtifactRel(command, GO_OUTPUT_DIR, platform),
        `dist/gateway/${name}`,
        `产物相对路径形制（${command}/${platform}）`,
      );
    }
  }
  // 反证：少一段应用名（落点掉到 dist 根或别的应用段）时，上面的段名对照必须不成立
  const badWithin = relative(DIST_ROOT, join(REPO_ROOT, "dist", GO_COMMANDS[0]));
  assert.notEqual(
    badWithin,
    `gateway${sep}${goBinaryName(GO_COMMANDS[0], "win32")}`,
    "段名对照臂失效",
  );
});

/* ------------------------------------------------------------------ *
 * 2. 提取谓词与成对判定自身：不吃注释、0 命中要响、杠杆组合能翻转
 *
 * 夹具全部现造在内存里（虚拟路径 apps/x/vite.config.ts，只做字符串解析、不触盘）。
 * ------------------------------------------------------------------ */

test("提取谓词不吃解释性注释；无声明时按 0 条报红；清空杠杆组合能翻转", () => {
  const CONFIG = "apps/x/vite.config.ts";
  const trap = [
    "export default defineConfig({",
    "  build: {",
    "    // 必须带 `/live` 这一段：emptyOutDir 会把 outDir 整个清空，写 `../../dist` 会让",
    '    outDir: "../../dist/live",',
    "    emptyOutDir: true,",
    "  },",
    "});",
    "",
  ].join("\n");

  // 整文件子串禁令会被这句注释假红——夹具必须真的复刻该形制，否则本条要防的陷阱已经失效
  assert.equal(trap.includes("`../../dist`"), true, "夹具里那句陷阱注释没拼出来");
  const good = readShape(trap, "夹具（带陷阱注释）", CONFIG);
  assert.equal(good.declared, "../../dist/live", "提取到的应是声明值，不是注释里的字面");
  assert.equal(good.segmentless, false, "带应用名段的夹具不该被判成落在 dist 根");
  assert.equal(good.emptyOutDir, true, "emptyOutDir 只该被声明那行命中");

  // 少一段（臂 A 的内存等价形制）：段没了 + 杠杆在 → 组合判定必须为真
  const hazard = readShape(
    trap.replace('outDir: "../../dist/live"', 'outDir: "../../dist"'),
    "夹具（少一段）",
    CONFIG,
  );
  assert.equal(hazard.declared, "../../dist", "注入形制没落到夹具里（无操作注入）");
  assert.equal(hazard.segmentless, true, "少一段应用名的夹具必须被判成落在 dist 根");
  assert.equal(
    hazard.emptyOutDir && hazard.segmentless,
    true,
    "成对判定必须能翻转——否则用例里那条断言是恒真的摆设",
  );

  // 杠杆关掉：落点判定不变，但组合不再报危险 → 证明 emptyOutDir 真参与了判定
  const noLever = readShape(
    trap
      .replace('outDir: "../../dist/live"', 'outDir: "../../dist"')
      .replace("emptyOutDir: true", "emptyOutDir: false"),
    "夹具（杠杆关）",
    CONFIG,
  );
  assert.equal(noLever.emptyOutDir, false, "emptyOutDir 的字面量取值要读得出来");
  assert.equal(noLever.segmentless, true, "关掉杠杆不改变落点判定");
  assert.equal(noLever.emptyOutDir && noLever.segmentless, false, "杠杆关掉后不得仍报「组合危险」");

  // 0 命中下限：声明被改名/删掉时闸门必须响，而不是把「没找到」当成「没违规」
  const commentOnly = ['  // 当年 outDir: "../../dist" 是错的', "  base,", ""].join("\n");
  assert.throws(
    () => outDirValue(commentOnly, "夹具（无声明）"),
    /恰有一条行首 outDir 声明/,
    "0 命中必须报红——否则 outDir 被改名或删掉后，这条闸门就成了恒真绿",
  );
});

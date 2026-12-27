/**
 * T-4.4 · 入口切换后的 Node 侧机检（docs/design/go-gateway-migration.md §9.6 项 1）
 *
 * 裁决后 dev / stop / doctor 整枚进 `cmd/`（§9.2），npm 键降为 `scripts/run-go.mjs` 薄壳（§9.5 形制 b）。
 * 原 13 条用例的去向：**10 条搬 Go**（`internal/launch`、`internal/proc`、`cmd/lh-dev`、`cmd/lh-stop`、
 * `cmd/lh-doctor`，同名判据见各包 `_test.go`），本文件只留 **3 条 Node 侧才做得了的对账**：
 *
 *  1. **根脚本表**：六枚启动器键必须指向仓内薄壳（`node scripts/run-go.mjs <子命令>`），谓词仍命中
 *     `/^node scripts\/[a-z-]+\.mjs/`（§9.5 形制 b 保住这条）；`stub` 显式带 `--source stub`；单端两枚键带
 *     `--only live` / `--only console`，且这枚旗标与它的取值都得在契约件的 devFlags 族里
 *     （键指向启动器不认的形制时，红要落在这条上而不是「命令跑不起来」）。
 *     2026-12-25 遗留键退役批：`dev:overlay`（overlay 时代的名字）/ `start:gateway`（TS 网关时代的
 *     `start:` 前缀）/ `build:go`（switch-1 与 `build:gateway` 并存）三枚键**必须不在**脚本表里，
 *     替代形制分别是 `npm run dev -- --no-gateway`、`node scripts/run-go.mjs gateway --serve`、
 *     `npm run build:gateway`；DEC-43 的「不带 `--serve` 只打印状态」假成功面由 Go 侧锁
 *     （`cmd/lh-gateway/cmd_test.go`），不再靠一枚 npm 键承载。
 *  2. **入口清单与 launchers 族同源**：六枚入口由 `contract/gateway-v1.json` 的
 *     `launchers.overlayEntries` 承载（Go 侧 `internal/launch` 的同一提取谓词已对账），
 *     Node 侧再与两枚 `vite.config.ts` 的 input 表 + console 路由表现读对账——两边都得是现算，
 *     不得各写一份名单（DEC-86）。含 `:` 的动态段两端一起丢（`internal/launch.ParseConsoleRoutes`
 *     同形制，Go 臂在 `internal/launch/launch_test.go`）：横幅行是给人照抄的地址。
 *  3. **端口三值对账 + `.go` 扫描面**：`packages/shared/src/ports.ts`（定义面）↔ 契约件 `ports` 族 ↔
 *     `internal/contract/ports.go`（Go 侧唯一常量点）三处逐值相等；再由本用例自己 `readdirSync`
 *     枚举 `cmd/` + `internal/` 的**非测试 `.go`** 源码，除 `ports.go` 外不得出现默认端口字面
 *     （注释不计；谓词失效反空臂保留）。
 *
 * 其余 10 条的 Go 承载（逐条点名，供覆盖率复核）：
 *   账本不落仓库 → `internal/launch.TestDevStatePathOutsideRepo`；
 *   参数转发 / 反例 → `TestGatewayAndViteServeArgsFromPack` / `TestSplitArgsAcceptVectorsFromPack` /
 *     `TestSplitArgsRejectionsFromPack`；
 *   横幅逐字 → `TestParseGatewayBannerVariants`；换端口提示 → `TestOriginMismatchNoticeVariants`；
 *   占用播报 → `TestOccupiedWithRoleVariants`；指纹归一 → `TestPidFingerprintAndNormalizationFromPack`；
 *   overlay 入口提取与反证 → `TestOverlayEntriesFromViteConfigMatchPack` / `TestParseOverlayEntriesAntiThrows`；
 *   CLI 面 → `cmd/lh-dev.TestDevHelpAndRejections`；实跑起停 → `TestDevHappyPathWritesLedgerAndCopyArea` /
 *   `TestDevRealRunWithStop` + `cmd/lh-stop` 全套；归属复核 → `TestStopFingerprintMismatchRefuses` /
 *   `TestStopRefusesDecoyProcess`。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  overlayEntriesFromConfigs,
  overlayUrls,
  parseConsoleRoutes,
  splitArgs,
  startsApp,
} from "../scripts/lib/dev.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const pack = JSON.parse(readFileSync(join(ROOT, "contract", "gateway-v1.json"), "utf8"));
const runnerText = (rel) => readFileSync(join(ROOT, rel), "utf8");
const toPosix = (p) => p.split("\\").join("/");

// ---------------------------------------------------------------- ① 脚本表

test("根脚本表：六枚启动器键指向仓内薄壳（run-go.mjs），stub/--only/clean 语义在位、三枚遗留键已退役（T-4.4 / §9.6 项 1）", () => {
  const keys = Object.keys(pkg.scripts);
  assert.ok(keys.length >= 22, `根 scripts 只有 ${keys.length} 键，与 T-4.4 落码后的预期面不符`);
  const viaShell = {
    dev: /^node scripts\/run-go\.mjs dev$/,
    "dev:live": /^node scripts\/run-go\.mjs dev --only live$/,
    "dev:console": /^node scripts\/run-go\.mjs dev --only console$/,
    stub: /^node scripts\/run-go\.mjs dev --source stub$/,
    stop: /^node scripts\/run-go\.mjs stop$/,
    doctor: /^node scripts\/run-go\.mjs doctor$/,
  };
  // 单端那两枚键的旗标必须在 dev 旗标表里：表里没它 = 键指向一个启动器不认的形制
  for (const key of ["--only"]) {
    assert.ok(
      pack.launchers.devFlags.value.includes(key),
      `dev:live / dev:console 用的 ${key} 不在契约件的 devFlags.value 里（两侧旗标表分叉）`,
    );
  }
  for (const app of ["live", "console"]) {
    assert.ok(
      pack.launchers.devFlags.appValues.includes(app),
      `--only ${app} 的取值不在契约件的 devFlags.appValues 里`,
    );
  }
  for (const [k, shape] of Object.entries(viaShell)) {
    assert.ok(Object.hasOwn(pkg.scripts, k), `scripts 缺 ${k}（AC-A-02 要「两条命令内起起来」）`);
    const value = pkg.scripts[k];
    // 「必须指向仓内薄壳或 Go 产物」——不再要求指向 scripts/dev.mjs 一类旧 runner（§9.6 项 1 重写谓词）
    assert.match(value, shape, `${k} 没走薄壳形制（§9.5 形制 b）：${value}`);
    assert.match(value, /^node scripts\/[a-z-]+\.mjs/, `${k} 打破了既有仓内脚本谓词：${value}`);
    assert.equal(/\bpnpm\b/.test(value), false, `${k} 里出现了 pnpm（DEC-14 只用 npm）`);
  }
  // docs/03 T-4.4 把 `npm run stub` 写成「仅桩」：语义要**显式**落在参数上，不能靠网关的默认值
  assert.match(
    pkg.scripts.stub,
    /--source stub/,
    "stub 没显式带 --source stub（默认值不等于意图）",
  );
  assert.equal(/\b(open|enhancer)\b/.test(pkg.scripts.stub), false, "stub 里出现了真实源取值");
  /**
   * 旧转发形制的谓词：`npm run dev --workspace …` 再叠一层 npm 参数解析，`-- --port` 到不了 vite。
   * 原来只钉 `dev:overlay` 一枚键，2026-12-25 退役批改成钉整张薄壳表——键集再怎么增减都不必再改判据。
   */
  const brokenForward = /^npm run\b.*--workspace/;
  for (const [k, value] of Object.entries(viaShell)) {
    assert.equal(
      brokenForward.test(value),
      false,
      `${k} 又回到 npm→npm 转发：${value}（参数转发是坏的，见 README 已知限制）`,
    );
  }
  // 反证（谓词不恒真）：被替换掉的旧字面必须确实被上面那条判为坏
  assert.equal(brokenForward.test("npm run dev --workspace @soforge/live-layout-overlay"), true);
  // 三枚遗留键退役（2026-12-25 批）：键名一回来就说明替代形制没落到文档 / 提示文本上
  for (const gone of ["dev:overlay", "start:gateway", "build:go"]) {
    assert.equal(
      Object.hasOwn(pkg.scripts, gone),
      false,
      `${gone} 又回到根脚本表：overlay 时代的键名 / TS 网关时代的 start: 前缀 / 与 build:gateway 重复的别名`,
    );
  }
  // 退役后网关只剩一条路：薄壳的 gateway 子命令必须在表里，且 --serve 由调用方显式带上（DEC-43）
  assert.match(
    runnerText("scripts/run-go.mjs"),
    /gateway:\s*"lh-gateway"/,
    "run-go.mjs 不再认 gateway 子命令",
  );
  assert.match(
    runnerText("cmd/lh-gateway/main.go"),
    /if has\(argv, "--serve"\)/,
    "lh-gateway 的 --serve 分派被改形制 = DEC-43 的假成功面回来了（Go 侧锁见 cmd/lh-gateway/cmd_test.go）",
  );
  // §9.7 项 b：根 `clean` 键补上（docs/02 那句 `npm run clean` 从假变真）
  assert.equal(pkg.scripts.clean, "node scripts/clean.mjs", "根 clean 键回到了 scripts/clean.mjs");
});

// ---------------------------------------------------------------- ② 入口清单

test("入口清单与 launchers 族同源：六枚入口从两枚 vite input 表与 console 路由表现算（DEC-86）", () => {
  const entries = overlayEntriesFromConfigs({
    liveViteText: runnerText("apps/live/vite.config.ts"),
    consoleViteText: runnerText("apps/console/vite.config.ts"),
    consoleRoutesText: runnerText("apps/console/src/routes.tsx"),
  });
  assert.deepEqual(
    entries.map((e) => e.key),
    ["index", "probe", "editor", "ops", "overview", "preview"],
    "入口表键集变了：live 两枚 + console 四路由（DEC-86）",
  );
  // 契约件 launchers 族里的那份必须与现读逐项相等（Go 侧同一提取谓词已在 internal/launch 对账）
  assert.deepEqual(
    pack.launchers.overlayEntries,
    entries.map((e) => ({ key: e.key, file: e.file, app: e.app, urlPath: e.urlPath })),
    "契约件 launchers.overlayEntries 与两枚 vite.config.ts / routes.tsx 现读分叉——得重新跑 npm run gen，或清单源被改了一处",
  );
  assert.ok(
    pack.launchers.overlayEntries.length >= pack.launchers.entryCountFloor,
    `入口数 ${pack.launchers.overlayEntries.length} 低于下限 ${pack.launchers.entryCountFloor}`,
  );
  // 角色表逐枚覆盖入口 key（同一把尺，两处不许分叉）
  assert.deepEqual(
    pack.launchers.entryRoles.map((r) => r.key).sort(),
    entries.map((e) => e.key).sort(),
    "entryRoles 的键集与 overlayEntries 不一致（横幅角色表会漏行）",
  );
  for (const r of pack.launchers.entryRoles) {
    assert.ok(r.role && r.role.length > 0, `${r.key} 的角色名是空的`);
  }
  const urls = overlayUrls({
    host: "127.0.0.1",
    ports: { live: 5173, console: 5174 },
    entries,
  });
  assert.equal(urls.length, 6, `入口地址应为 6 条，实得 ${urls.length}`);
  for (const u of urls) {
    assert.equal(
      u.url,
      `http://127.0.0.1:${u.app === "console" ? 5174 : 5173}/${u.urlPath}`,
      `${u.key} 的地址不是「对应 vite 根 + urlPath」`,
    );
    assert.equal(
      u.url.includes("/apps/"),
      false,
      `${u.url} 带上了仓库根前缀——那是 root=仓根的错绑法，实测 404`,
    );
  }
});

test("动态段不进入口清单：含 `:` 的路径两端提取器一起丢（P1 加 editor/:section 时钉的形制）", () => {
  const fixture = [
    '{ path: "/preview", lazy: () => import("./pages/PreviewPage.tsx") }',
    '{ path: "/", element: <ConsoleLayout /> }',
    '{ path: "editor", loader: () => redirect("/editor/colors") }',
    '{ path: "editor/:section", lazy: () => import("./pages/EditorPage.tsx") }',
    '{ path: "ops", lazy: () => import("./pages/OpsPage.tsx") }',
    '{ path: "*", Component: NotFoundPage }',
  ].join("\n");
  // 丢的不只是那枚：静态 `editor`（loader 已接默认分区）留作可照抄地址，形制同 `/` 与 `*` 的排除
  assert.deepEqual(parseConsoleRoutes(fixture), ["editor", "ops", "preview"]);
  // 反证（谓词不恒真）：把动态段换成静态名，同一谓词必须把它收进来
  assert.deepEqual(parseConsoleRoutes(fixture.split("editor/:section").join("editor-fixed")), [
    "editor",
    "editor-fixed",
    "ops",
    "preview",
  ]);
  // 现盘确实有动态段，否则上面两条只是夹具自证、过滤位在真源上无事可做
  const liveRoutes = runnerText("apps/console/src/routes.tsx");
  const rawPaths = [...liveRoutes.matchAll(/\bpath:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(
    rawPaths.some((p) => p.includes(":")),
    `现盘路由表里没有含 ":" 的动态段（实得 ${JSON.stringify(rawPaths)}）——本用例该随之改写`,
  );
  assert.equal(
    parseConsoleRoutes(liveRoutes).some((r) => r.includes(":")),
    false,
    "现盘入口清单里混进了动态段——横幅那行照抄会开到 404 页",
  );
});

test("console 臂：--console-port 进放行投影，缺值 / 非数字 / 越界 / 同值全拒（DEC-86）", () => {
  const parsed = splitArgs(["--console-port", "5198"]);
  assert.equal(parsed.consolePort, 5198);
  assert.equal(parsed.devPort, undefined);
  assert.equal(parsed.gatewayPort, undefined);
  assert.equal(parsed.seen.includes("--console-port"), true);
  // pack 里所有 console 相关拒收向量必须逐条在这条臂上咬住
  const vectors = pack.launchers.rejections.filter((v) => v.argv.includes("--console-port"));
  assert.ok(vectors.length >= 4, `console 拒收向量只有 ${vectors.length} 条`);
  for (const v of vectors) {
    assert.throws(
      () => splitArgs(v.argv),
      (error) => String(error.message).includes(v.expect.messageIncludes),
      `${v.argv.join(" ")} 未按件内拒因拒收`,
    );
  }
  // 三端口两两同值都拒（dev/gateway 旧臂 + dev/console、gateway/console 新臂）
  for (const pair of [
    ["--dev-port", "5174", "--gateway-port", "5174"],
    ["--dev-port", "5174", "--console-port", "5174"],
    ["--gateway-port", "5174", "--console-port", "5174"],
  ]) {
    assert.throws(() => splitArgs(pair), /不能同值/, `${pair.join(" ")} 应因同值被拒`);
  }
  // 显式值与另一枚的默认值同值也要在旗标层拒（缺省端口同样生效）
  for (const argv of [
    ["--console-port", String(pack.ports.defaults.devServer)],
    ["--dev-port", String(pack.ports.defaults.gateway)],
    ["--gateway-port", String(pack.ports.defaults.console)],
  ]) {
    assert.throws(() => splitArgs(argv), /不能同值/, `${argv.join(" ")} 应因撞默认端口被拒`);
  }
});

test("`--only` 臂：单端放行、被排除那一端的端口旗标拒、未起的那端退出撞值比对", () => {
  assert.equal(splitArgs(["--only", "live"]).only, "live");
  const solo = splitArgs(["--only", "console", "--no-gateway"]);
  assert.equal(solo.only, "console");
  assert.equal(solo.noGateway, true);
  // startsApp 的真值表：未给 --only 两端都起，给了只起那一枚
  assert.equal(startsApp(undefined, "live"), true);
  assert.equal(startsApp("live", "live"), true);
  assert.equal(startsApp("live", "console"), false);
  // 对照臂：同一枚端口旗标单独出现是放行的——红只在它与 --only 同时出现时咬，不是把旗标本体禁了
  assert.equal(splitArgs(["--console-port", "5199"]).consolePort, 5199);
  assert.equal(splitArgs(["--dev-port", "5198"]).devPort, 5198);
  assert.throws(
    () => splitArgs(["--only", "live", "--console-port", "5199"]),
    /不参与启动/,
    "--only live 时 --console-port 应被拒（那一端根本不起）",
  );
  // 别名同轴：--port 就是 --dev-port，--only console 下同样不参与启动
  assert.throws(() => splitArgs(["--only", "console", "--port", "5198"]), /不参与启动/);
  // 未起的那端不再占端口：网关用 console 的默认端口合法（三进程 → 两进程）
  assert.equal(
    splitArgs(["--only", "live", "--gateway-port", String(pack.ports.defaults.console)])
      .gatewayPort,
    pack.ports.defaults.console,
  );
  // 但起着的两枚照旧各占一枚，否则上面那条是放宽而不是按端数收窄
  assert.throws(
    () => splitArgs(["--only", "live", "--dev-port", String(pack.ports.defaults.gateway)]),
    /不能同值/,
  );
  // pack 里所有 --only 相关拒收向量逐条咬住（Go 侧同一批向量在 internal/launch 的 rejections 臂）
  const vectors = pack.launchers.rejections.filter((v) => v.argv.includes("--only"));
  assert.ok(vectors.length >= 6, `--only 拒收向量只有 ${vectors.length} 条`);
  for (const v of vectors) {
    assert.throws(
      () => splitArgs(v.argv),
      (error) => String(error.message).includes(v.expect.messageIncludes),
      `${v.argv.join(" ")} 未按件内拒因拒收`,
    );
  }
});

// ---------------------------------------------------------------- ③ 端口三值对账

/** 递归枚举一个目录下的 `.go` 文件（相对仓库根，正斜杠） */
function goFilesUnder(dirRel) {
  const out = [];
  const walk = (absDir) => {
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      const abs = join(absDir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && ent.name.endsWith(".go")) {
        out.push(toPosix(relative(ROOT, abs)));
      }
    }
  };
  walk(join(ROOT, dirRel));
  return out.sort();
}

/**
 * 去掉 Go 注释（块注释 + 行注释），但保留字符串字面量里的 `//`：
 * 双引号与单引号（含反斜杠转义）以及反引号 raw string 都按字面量整体保留。
 * 返回按行数组，行数与原文一致（便于逐行扫端口字面）。
 */
function stripGoComments(text) {
  const src = String(text);
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      if (i < src.length) i += 2;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === "\\" && i < src.length) {
          out += src[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "`") {
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === "`") break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.split(/\r?\n/);
}

/** 去掉 JS 注释（行/块），保留单双引号字符串与模板字面量（含转义）。 */
function stripJSComments(text) {
  const src = String(text);
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      if (i < src.length) i += 2;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === "\\" && i < src.length) {
          out += src[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.split(/\r?\n/);
}

test("端口三值对账：ports.ts ↔ 契约件 ports 族 ↔ internal/contract/ports.go 逐值相等，且 .go 扫描面不写死端口", () => {
  // 值 1：定义面 packages/shared/src/ports.ts
  const portsSrc = runnerText("packages/shared/src/ports.ts");
  const block = /export const DEFAULT_PORTS = Object\.freeze\(\{([\s\S]*?)\}\)/.exec(portsSrc);
  assert.ok(block, "ports.ts 的 DEFAULT_PORTS 换了形制，三值对账的提取谓词已过期");
  const map = Object.fromEntries(
    [...block[1].matchAll(/^[ \t]*([A-Za-z][\w$]*):\s*(\d{2,5}),/gm)].map((m) => [m[1], m[2]]),
  );
  assert.ok(
    map.gateway && map.devServer && map.console,
    `DEFAULT_PORTS 现读键=${Object.keys(map).join(",")}`,
  );
  const host = /export const LOOPBACK_HOST = "([^"]+)"/.exec(portsSrc);
  assert.ok(host, "ports.ts 里找不到 LOOPBACK_HOST");
  // 值 2：契约件 ports 族
  assert.equal(
    String(pack.ports.defaults.gateway),
    map.gateway,
    "契约件 ports.gateway 与 ports.ts 分叉",
  );
  assert.equal(
    String(pack.ports.defaults.devServer),
    map.devServer,
    "契约件 ports.devServer 与 ports.ts 分叉",
  );
  assert.equal(
    String(pack.ports.defaults.console),
    map.console,
    "契约件 ports.console 与 ports.ts 分叉",
  );
  assert.equal(pack.ports.loopbackHost, host[1], "契约件 ports.loopbackHost 与 ports.ts 分叉");
  assert.equal(pack.ports.wsUrlTemplate, `ws://${host[1]}:{port}`);
  assert.equal(pack.ports.devUrlTemplate, `http://${host[1]}:{port}`);
  assert.equal(pack.ports.consoleUrlTemplate, `http://${host[1]}:{port}`);
  // 值 3：Go 侧常量（唯一持有者 internal/contract/ports.go）
  const goPorts = runnerText("internal/contract/ports.go");
  const goNum = (name) => {
    const m = new RegExp(`const ${name}\\s*=\\s*(\\d+)`).exec(goPorts);
    assert.ok(m, `ports.go 里找不到 const ${name}`);
    return m[1];
  };
  const goHost = /const LoopbackHost\s*=\s*"([^"]+)"/.exec(goPorts);
  assert.ok(goHost, "ports.go 里找不到 const LoopbackHost");
  assert.equal(
    goNum("DefaultGatewayPort"),
    map.gateway,
    "Go 常量 DefaultGatewayPort 与 ports.ts 分叉",
  );
  assert.equal(
    goNum("DefaultDevServerPort"),
    map.devServer,
    "Go 常量 DefaultDevServerPort 与 ports.ts 分叉",
  );
  assert.equal(
    goNum("DefaultConsolePort"),
    map.console,
    "Go 常量 DefaultConsolePort 与 ports.ts 分叉",
  );
  assert.equal(goHost[1], host[1], "Go 常量 LoopbackHost 与 ports.ts 分叉");

  // 扫描面：本用例自己 readdirSync 枚举 cmd/ + internal/，显式收 .go（不依赖 TEXT_EXT 闸门面）
  const allGo = [...goFilesUnder("cmd"), ...goFilesUnder("internal")];
  const scanned = allGo.filter(
    (rel) => !rel.endsWith("_test.go") && rel !== "internal/contract/ports.go",
  );
  assert.ok(scanned.includes("cmd/lh-dev/main.go"), "扫描面没枚举到 cmd/ 下的 Go 源码");
  assert.ok(scanned.includes("internal/launch/launch.go"), "扫描面没枚举到 internal/ 下的 Go 源码");
  assert.ok(scanned.length >= 10, `扫描面只有 ${scanned.length} 枚 .go 文件，readdirSync 走得不对`);
  assert.ok(
    allGo.includes("internal/contract/ports.go"),
    "ports.go 不在枚举结果里——豁免位成了空转",
  );

  // 负面：除 ports.go 的常量定义处外，源码行不得出现端口表里的值（写死 = 第二份表）
  const BARE = (value) => new RegExp(`(^|[^\\w.])${value}([^\\w.]|$)`);
  const offenders = [];
  for (const rel of scanned) {
    for (const line of stripGoComments(runnerText(rel))) {
      for (const key of Object.keys(map)) {
        if (BARE(map[key]).test(line)) offenders.push(`${rel} 写死了 ${key} 的值: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, [], offenders.join(" | "));

  // 反证：同一谓词确实抓得住「把默认端口写进 Go 源码」这种改法
  assert.equal(
    BARE(map.devServer).test(`const port = ${map.devServer};`),
    true,
    "谓词失效：写死端口也不会红",
  );
  // 反证：注释里的端口字面不算违规（否则本闸门会被说明文字假红）
  assert.equal(
    stripGoComments(`// 默认端口是 ${map.gateway}`).some((l) => BARE(map.gateway).test(l)),
    false,
    "去注释谓词失效：注释被当成源码",
  );
  // 反证：字符串里的 `//` 不是注释，端口字面必须保留下来并被 BARE 抓住（旧谓词在这里截断成假绿）
  assert.equal(
    stripGoComments(`const u = "http://127.0.0.1:${map.devServer}"`).some((l) =>
      BARE(map.devServer).test(l),
    ),
    true,
    "去注释谓词把字符串字面量里的 // 当注释截断了，会漏掉写死的端口",
  );
  assert.equal(
    stripGoComments("const u = `http://127.0.0.1:" + map.gateway + "` // 行尾说明").some((l) =>
      BARE(map.gateway).test(l),
    ),
    true,
    "去注释谓词把反引号 raw string 截断了",
  );
});

test("dev 脚本面无裸端口常量", () => {
  const map = pack.ports.defaults;
  const BARE = (value) => new RegExp(`(^|[^\\w.])${value}([^\\w.]|$)`);
  // DEC-89 退役批：旧 `scripts/dev.mjs` 随包一起删，Node 侧只剩这两件仍在 dev 脚本面上；
  // 默认端口的单一来源在 Go 侧由上面的 cmd/ + internal/ 扫描臂守（internal/contract/ports.go）。
  const targets = ["scripts/lib/dev.mjs", "scripts/run-go.mjs"];
  for (const rel of targets) {
    const raw = runnerText(rel);
    assert.ok(raw.length > 0, `${rel} 读不到内容`);
    const offenders = [];
    for (const line of stripJSComments(raw)) {
      for (const key of Object.keys(map)) {
        if (BARE(map[key]).test(line)) {
          offenders.push(`${rel} 写死了 ${key} 的值: ${line.trim()}`);
        }
      }
    }
    assert.deepEqual(offenders, [], offenders.join(" | "));
  }
  // 反证：注释里的端口值被剥掉（含本文件里真实存在的那种行首说明）
  assert.equal(
    stripJSComments(`// 默认端口是 ${map.gateway}`).some((l) => BARE(map.gateway).test(l)),
    false,
    "JS 去注释谓词失效：注释被当成源码",
  );
  // 反证：字符串 / 模板里的端口值保留并被谓词抓住
  assert.equal(
    stripJSComments(`const u = "http://127.0.0.1:${map.devServer}";`).some((l) =>
      BARE(map.devServer).test(l),
    ),
    true,
    "JS 去注释谓词把字符串字面量里的 // 截断了",
  );
  assert.equal(
    stripJSComments("const u = `http://127.0.0.1:" + map.console + "`;").some((l) =>
      BARE(map.console).test(l),
    ),
    true,
    "JS 去注释谓词把模板字面量里的 // 截断了",
  );
});

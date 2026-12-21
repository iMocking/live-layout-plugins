/**
 * 第三棒 · 网关端点注入的判据（宿主写注入位 + 端口只有一处来源）
 *
 * 这条路要挡住两种失败：
 *  ① **注入没落地**：vite 的钩子摘掉或只在 dev 生效，用户 `npm run build` 后静态打开页面仍是
 *     `unconfigured`（今天的现状就是靠手写 `?gw=` 才连得上）；
 *  ② **端口出现第二份真相**：注入串里抄死一个数字，或 `--gateway-port` 没转发过来，于是横幅、
 *     注入位、`/status` 三处给出不同地址——用户照横幅填却连不上页面连的那台。
 *
 * 判据分三面：纯函数（配置期形制）／源文本接线（钩子与转发确实在位）／产物面（三枚入口真带上）。
 * 产物那条**先断新鲜度**再看内容：`dist/` 在 .gitignore 里，比配置源旧的产物会制造假绿，
 * 那种绿不算证据（口径同 apps/overlay/test/ops-entry.test.mjs 的「先断文件数下限」）。
 * 注入串是否撞产物纯净性的禁列，已在写码前用 `test/bundle-purity.test.mjs` 的真谓词实测（读数在回报）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORTS, gatewayWsUrl } from "@soforge/live-layout-shared";

const APP = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = resolve(APP, "..", "..");
const DIST = join(REPO_ROOT, "dist", "overlay");

const inject = await import(new URL("../gateway-inject.ts", import.meta.url).href);
const endpoint = await import(new URL("../src/link/endpoint.ts", import.meta.url).href);

const CONFIG_PATH = join(APP, "vite.config.ts");
const DEV_RUNNER = join(REPO_ROOT, "scripts", "dev.mjs");
const read = (abs) => readFileSync(abs, "utf8");

/** 入口清单仍从 vite 的 input 表读（与 lint-scan.test.mjs 同口径，不在此手写第二份 HTML 名单） */
function entryHtmlNames() {
  const text = read(CONFIG_PATH);
  const decls = [...text.matchAll(/^[ \t]*input:[ \t]*\{([^}]*)\}/gm)];
  assert.equal(
    decls.length,
    1,
    `vite.config.ts 应恰有一条行首 input 声明，实得 ${decls.length} 条`,
  );
  const names = [...decls[0][1].matchAll(/:\s*"([^"]+\.html)"/g)].map((m) => m[1]);
  assert.ok(
    names.length >= 3,
    `从 input 只提取到 ${names.length} 枚入口：${JSON.stringify(names)}`,
  );
  return names;
}

test("注入行只由端口表推导：默认值、--gateway-port 覆盖、脏值回落", () => {
  const def = inject.gatewayInjection({});
  assert.equal(def.port, DEFAULT_PORTS.gateway);
  assert.equal(def.endpoint, `${gatewayWsUrl(DEFAULT_PORTS.gateway)}/ws`, "默认注入值换形制了");
  assert.equal(
    def.tag,
    `<script>window.__LH_GATEWAY__="${def.endpoint}";</script>`,
    "注入行的形制变了（经典脚本 + 双引号字面量）",
  );
  // 覆盖通道：dev 脚本把 --gateway-port 转成环境变量，注入位必须跟着走
  const moved = inject.gatewayInjection({ LH_GATEWAY_PORT: "9123" });
  assert.equal(moved.endpoint, "ws://127.0.0.1:9123/ws");
  assert.notEqual(moved.endpoint, def.endpoint, "端口覆盖没生效：横幅与注入位会分叉成两个数");
  // 脏值一律回落默认（构建期不该为一枚写错的 env 炸掉整条 build）
  for (const bad of [
    "",
    "   ",
    "abc",
    "ws://127.0.0.1:9123",
    "0",
    "65536",
    "-1",
    "9.5",
    undefined,
  ]) {
    assert.equal(
      inject.gatewayPortFromEnv({ LH_GATEWAY_PORT: bad }),
      DEFAULT_PORTS.gateway,
      `${bad}`,
    );
  }
  // 反例（对照臂）：谓词确实读得到覆盖值，不是恒回默认
  assert.equal(inject.gatewayPortFromEnv({ LH_GATEWAY_PORT: " 8080 " }), 8080);
});

test("注入位与运行期解析闭环：同一个串经 resolveGatewayUrl 原样用，路径不重复补", () => {
  const { endpoint: url, tag } = inject.gatewayInjection({});
  // 全局名与 endpoint.ts 的 declare 同源（改一处就红：注入位会变成无人读的空位）
  assert.equal(inject.GATEWAY_GLOBAL, "__LH_GATEWAY__");
  assert.equal(read(join(APP, "src/link/endpoint.ts")).includes(inject.GATEWAY_GLOBAL), true);
  // 注入的是完整地址（含 /ws），且不会被 withPath 再补一次 /ws——那是网关横幅的已知坑
  assert.equal(url.endsWith("/ws"), true);
  assert.equal(endpoint.resolveGatewayUrl("", url), url, "注入值经运行期解析后变了形");
  assert.notEqual(endpoint.resolveGatewayUrl("", url), `${url}/ws`, "路径被补了第二次");
  // 查询参数压注入位（这一条把「宿主有默认值」与「运维可覆盖」缝在一起）
  assert.equal(endpoint.resolveGatewayUrl("?gw=9100", url), "ws://127.0.0.1:9100/ws");
  // 反例：tag 里若混进换行或未转义引号，HTML 面就断了（注入行必须是单行经典脚本）
  assert.equal(/[\r\n]/.test(tag), false, "注入行含换行，产物 HTML 的行尾判据会被牵连");
  assert.equal(tag.split('"').length - 1, 2, "注入行的引号数量变了，值没被 JSON 转义");
  // D2 · `/ws` 词尾三处对齐（源文本对表）——这句才是 gateway-inject.ts 文件头声称的「按源文本机检」的本体。
  // 网关按 apps/gateway/src/server.ts 的 WS_PATH 拒升级（`if (path !== WS_PATH)`），注入位与运行期
  // 各拼一份字面；换值时六道门全绿而三枚入口集体指错路径，所以这里把三处钉成同一个串。
  const decl = (text, name, where) => {
    const hit = new RegExp(`export const ${name} = "([^"]+)";`).exec(text);
    assert.ok(hit, `${where} 里读不出 export const ${name} = "…";（声明形制变了，对表要一起改）`);
    return hit[1];
  };
  const serverPath = decl(
    readFileSync(join(REPO_ROOT, "apps", "gateway", "src", "server.ts"), "utf8"),
    "WS_PATH",
    "apps/gateway/src/server.ts",
  );
  const clientPath = decl(
    read(join(APP, "src/link/endpoint.ts")),
    "WS_PATH",
    "src/link/endpoint.ts",
  );
  assert.equal(clientPath, serverPath, "overlay 拼接的路径与网关拒升级用的路径分叉了");
  assert.equal(
    inject.GATEWAY_WS_PATH,
    serverPath,
    "注入位的路径与网关不一致：三枚入口会集体连到没人监听的词尾",
  );
  // 对照臂：上面两条是「相等」，值本身若是空串照样恒等——用形制断言堵掉这个空转
  assert.match(
    serverPath,
    /^\/[A-Za-z0-9_-]+$/,
    `网关路径不是单个词段：${JSON.stringify(serverPath)}`,
  );
  assert.equal(
    inject.gatewayInjection({}).endpoint.endsWith(serverPath),
    true,
    "注入值没用 GATEWAY_WS_PATH",
  );
});

test("vite 配置与 dev 脚本确实接线（钩子在 plugins 里、端口从 CLI 转发）", () => {
  const config = read(CONFIG_PATH);
  const needles = [
    "plugins: [injectGatewayEndpoint()]",
    "gatewayInjection(process.env)",
    "transformIndexHtml: (html: string) =>",
    "html.indexOf(HEAD_ANCHOR)",
    "throw new Error",
  ];
  for (const needle of needles) {
    assert.equal(config.includes(needle), true, `vite.config.ts 缺 ${needle}：注入这条路断了`);
  }
  // 三枚入口共用同一条钩子：函数体里不出现任何入口名（写了就是第二份入口清单，新页会静默漏注入）
  const pluginBody = config.slice(config.indexOf("function injectGatewayEndpoint"));
  assert.equal(
    /\.html/.test(pluginBody.slice(0, pluginBody.indexOf("export default"))),
    false,
    "钩子里出现了入口文件名：注入开始按页面名单挑，新增入口会静默逃过",
  );
  const runner = read(DEV_RUNNER);
  assert.equal(
    runner.includes(`env: { ...process.env, ${inject.GATEWAY_PORT_ENV}: String(gatewayPort) }`),
    true,
    `scripts/dev.mjs 没把端口转发给 vite（--gateway-port 与注入位会分叉）`,
  );
  // 反例（真夹具，替掉原先那句对字面常量空转的断言）：把钩子从配置文本里摘掉，上面那串
  // needles 必须**恰好**在这一条上读不出来——否则那个循环是恒真的，摘掉钩子也不会响。
  const mutated = config.replace(
    "transformIndexHtml: (html: string) =>",
    "disabledHook: () => undefined",
  );
  assert.notEqual(mutated, config, "反例夹具没改动到配置文本（钩子形制变了，这里要一起改）");
  assert.deepEqual(
    needles.filter((needle) => !mutated.includes(needle)),
    ["transformIndexHtml: (html: string) =>"],
    "摘掉钩子后谓词仍读得到：上面那条接线循环是空断言",
  );
  assert.equal(
    runner.includes("LH_GATEWAY_DISABLED"),
    false,
    "注入位被加了豁免开关——那条口子会让本文件的判据变成可选",
  );
});

/**
 * D4 · 端口覆盖通道的**现状**（写进判据，不留成注释里的过度声称）。
 * dev 侧由 scripts/dev.mjs 把 `--gateway-port` 转成 `LH_GATEWAY_PORT`（上面那条已锁），
 * build 侧不带：所以 env 缺省时静态托管一定指默认端口，两侧的值可以分叉且无人报错。
 */
test("env 缺省时注入指默认端口；构建脚本自己从不转发端口（覆盖只在 dev 侧）", () => {
  const absent = inject.gatewayInjection({});
  assert.equal(absent.port, DEFAULT_PORTS.gateway, "env 缺省时注入没指默认端口");
  assert.equal(
    absent.endpoint,
    `${gatewayWsUrl(DEFAULT_PORTS.gateway)}${inject.GATEWAY_WS_PATH}`,
    "缺省注入串换了形制（应与网关横幅 ws: 那一格同串）",
  );
  const devRunner = read(DEV_RUNNER);
  assert.equal(
    devRunner.includes(inject.GATEWAY_PORT_ENV),
    true,
    `scripts/dev.mjs 不再写 ${inject.GATEWAY_PORT_ENV}：dev 侧的 --gateway-port 与注入位会分叉`,
  );
  // 构建侧（root 的三条 build* + overlay 自己的 build）都不得自己转发端口：一旦有人加了，
  // 「静态托管拿默认端口」这句现状就不成立，上面的缺省判据要跟着重定。
  for (const abs of [join(REPO_ROOT, "package.json"), join(APP, "package.json")]) {
    const scripts = JSON.parse(read(abs)).scripts ?? {};
    for (const [name, cmd] of Object.entries(scripts)) {
      if (!name.startsWith("build")) continue;
      assert.equal(
        /LH_GATEWAY_PORT|--gateway-port/.test(String(cmd)),
        false,
        `${abs} 的 ${name} 开始自己转发端口：构建侧默认值判据失效（${cmd}）`,
      );
    }
  }
  // 对照臂：抓转发的谓词确实能命中真形制（否则上面那圈是空断言）
  assert.equal(/LH_GATEWAY_PORT/.test("LH_GATEWAY_PORT=9123 vite build"), true, "抓转发的谓词失效");
});

test("产物面：三枚入口 HTML 都带上注入行，且排在模块脚本之前（dev 与 build 同一条钩子）", () => {
  const missing = entryHtmlNames().filter((name) => !existsSync(join(DIST, name)));
  assert.deepEqual(
    missing,
    [],
    `dist/overlay 缺 ${missing.join(", ")}——先跑 npm run build:overlay`,
  );
  const expected = inject.gatewayInjection(process.env).tag;
  // 新鲜度的分母必须含**三枚入口源**：只比 vite.config.ts / gateway-inject.ts 时，单改
  // `ops.html` 不会让下面的「注入位次早于模块脚本」「CR=0」响——它们会拿旧产物判绿。
  const sources = [
    CONFIG_PATH,
    join(APP, "gateway-inject.ts"),
    ...entryHtmlNames().map((n) => join(APP, n)),
  ];
  const newestSource = Math.max(...sources.map((f) => statSync(f).mtimeMs));
  for (const name of entryHtmlNames()) {
    const abs = join(DIST, name);
    assert.ok(
      statSync(abs).mtimeMs >= newestSource,
      `${name} 比配置源旧（产物过期），这条判据在测旧构建——先跑 npm run build:overlay`,
    );
    const html = read(abs);
    const at = html.indexOf(expected);
    assert.ok(at >= 0, `${name} 里没有注入行：宿主没写默认端点，页面会停在 unconfigured`);
    const moduleAt = html.indexOf('<script type="module"');
    assert.ok(moduleAt >= 0, `${name} 找不到模块脚本，先后顺序无法判定`);
    assert.ok(at < moduleAt, `${name} 的注入行排在模块脚本之后：首帧会读不到注入值`);
    assert.equal(
      html.includes("\r"),
      false,
      `${name} 被注入改成 CRLF 了（HTML 入口一律 LF，产物字节卫生判据在盯）`,
    );
  }
  // 反例（谓词能命中缺失）：摘掉注入行的夹具必须读不出来
  const stripped = read(join(DIST, entryHtmlNames()[0])).replace(expected, "");
  assert.equal(stripped.includes(expected), false, "反例臂没改动到产物文本");
});

test("注入串不含任何开发端口字面的第二份抄写（端口只来自 ports.ts）", () => {
  // 配置侧两个文件都不许出现 5173/5310 这类字面：值只能取自共享表。
  // `src/` 那一面由 apps/overlay/test/link.test.mjs 的同名谓词管（那边剥注释后扫），这里不重复。
  const literals = [/\b5173\b/, /\b5174\b/, /\b5310\b/, /\b5311\b/];
  for (const rel of ["vite.config.ts", "gateway-inject.ts"]) {
    const text = read(join(APP, rel));
    for (const re of literals) {
      assert.equal(re.test(text), false, `${rel} 出现开发端口字面 ${re}：端口表被抄了第二份`);
    }
  }
  // 反例：谓词确实抓得到（否则「没有抄写」是恒真）
  assert.equal(/\b5310\b/.test('const p = "ws://127.0.0.1:5310/ws";'), true, "抓端口的谓词失效");
});

/**
 * 第三棒 · 网关端点注入的判据（宿主写注入位 + 端口只有一处来源）
 *
 * 这条路要挡住两种失败：
 *  ① **注入没落地**：vite 的钩子摘掉或只在 dev 生效，用户 `npm run build` 后静态打开页面仍是
 *     `unconfigured`（今天的现状就是靠手写 `?gw=` 才连得上）；
 *  ② **端口出现第二份真相**：注入串里抄死一个数字，或 `--gateway-port` 没转发过来，于是横幅、
 *     注入位、`/status` 三处给出不同地址——用户照横幅填却连不上页面连的那台。
 *
 * 判据分三面：纯函数（配置期形制）／接线对账（钩子、契约件 `launchers.envKeys` 与 Go 启动器）／
 * 产物面（各入口真带上）。接线面自 switch-3 起不再读 `scripts/dev.mjs`——那枚 `.mjs` 已随 DEC-89 的
 * switch-4 退役批删除、此前也已不在运行路径上，读它会得到「静默绿」（§9.6 项 2 点名的假绿）。转发通道改由
 * 「契约件 env 键名 ↔ `internal/contract.GatewayPortEnv` ↔ `lh-dev` 传给 vite 的 env」对账，
 * 运行期证据由 `cmd/lh-dev` 的 `TestDevHappyPathWritesLedgerAndCopyArea` 承担（断 vite env 含
 * `LH_GATEWAY_PORT=<gatewayPort>`）；网关路径三值对账改为「Go 常量 ↔ 契约件 ↔ 注入位 ↔ 运行时」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORTS, gatewayWsUrl } from "@soforge/live-layout-shared";

const STAGE = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = resolve(STAGE, "..", "..");
const APP = join(REPO_ROOT, "apps", "live");
const DIST = join(REPO_ROOT, "dist", "live");
const INJECT_PATH = join(STAGE, "src", "vite", "gateway-inject.ts");

const inject = await import(new URL("../src/vite/gateway-inject.ts", import.meta.url).href);
const endpoint = await import(new URL("../src/link/endpoint.ts", import.meta.url).href);

const CONFIG_PATH = join(APP, "vite.config.ts");
const read = (abs) => readFileSync(abs, "utf8");
const PACK = JSON.parse(read(join(REPO_ROOT, "contract", "gateway-v1.json")));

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
    names.length >= 2,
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
  assert.equal(
    read(join(STAGE, "src", "link", "endpoint.ts")).includes(inject.GATEWAY_GLOBAL),
    true,
  );
  // 注入的是完整地址（含 /ws），且不会被 withPath 再补一次 /ws——那是网关横幅的已知坑
  assert.equal(url.endsWith("/ws"), true);
  assert.equal(endpoint.resolveGatewayUrl("", url), url, "注入值经运行期解析后变了形");
  assert.notEqual(endpoint.resolveGatewayUrl("", url), `${url}/ws`, "路径被补了第二次");
  // 查询参数压注入位（这一条把「宿主有默认值」与「运维可覆盖」缝在一起）
  assert.equal(endpoint.resolveGatewayUrl("?gw=9100", url), "ws://127.0.0.1:9100/ws");
  // 反例：tag 里若混进换行或未转义引号，HTML 面就断了（注入行必须是单行经典脚本）
  assert.equal(/[\r\n]/.test(tag), false, "注入行含换行，产物 HTML 的行尾判据会被牵连");
  assert.equal(tag.split('"').length - 1, 2, "注入行的引号数量变了，值没被 JSON 转义");
  // D2 · `/ws` 词尾四处对齐（源文本对表）——这句才是 gateway-inject.ts 文件头声称的「按源文本机检」的本体。
  // 运行期真相自 switch-3 起在 Go（internal/transport.WSPath）；TS 网关那棵树的 server.ts 只保留一个
  // 评审周期，把这些串钉在死码上会得到「代码删了闸门才响」的假绿，所以改钉 Go 常量 + 契约件 paths.ws。
  const decl = (text, name, where, pattern = `export const ${name} = "([^"]+)";`) => {
    const hit = new RegExp(pattern).exec(text);
    assert.ok(hit, `${where} 里读不出 ${name} 的声明（形制变了，对表要一起改）`);
    return hit[1];
  };
  const goPath = decl(
    read(join(REPO_ROOT, "internal", "transport", "ws.go")),
    "WSPath",
    "internal/transport/ws.go",
    `\\bWSPath\\s*=\\s*"([^"]+)"`,
  );
  const clientPath = decl(
    read(join(STAGE, "src", "link", "endpoint.ts")),
    "WS_PATH",
    "packages/stage/src/link/endpoint.ts",
  );
  assert.equal(clientPath, goPath, "overlay 拼接的路径与 Go 网关拒升级用的路径分叉了");
  assert.equal(PACK.transport.paths.ws, goPath, "契约件 transport.paths.ws 与 Go 常量分叉");
  assert.equal(
    inject.GATEWAY_WS_PATH,
    goPath,
    "注入位的路径与网关不一致：各入口会集体连到没人监听的词尾",
  );
  // 对照臂：上面两条是「相等」，值本身若是空串照样恒等——用形制断言堵掉这个空转
  assert.match(goPath, /^\/[A-Za-z0-9_-]+$/, `网关路径不是单个词段：${JSON.stringify(goPath)}`);
  assert.equal(
    inject.gatewayInjection({}).endpoint.endsWith(goPath),
    true,
    "注入值没用 GATEWAY_WS_PATH",
  );
});

test("vite 配置与 dev 转发确实接线（钩子在 plugins 里、端口键名经契约件与 lh-dev 同源）", () => {
  const config = read(CONFIG_PATH);
  const needles = [
    // P2（DEC-81/82/83）起 live 入口是 React 壳：react() 与注入钩子同挂 plugins，顺序固定；
    // DEC-88 在两枚之间加 excludeOpsOnlyControlFrames()（live 构建剔掉 ops/editor 专用控制帧字面）
    "plugins: [react(), excludeOpsOnlyControlFrames(), injectGatewayEndpoint()]",
    "gatewayInjection(process.env)",
    "transformIndexHtml: (html: string) =>",
    "html.indexOf(HEAD_ANCHOR)",
    "throw new Error",
  ];
  for (const needle of needles) {
    assert.equal(config.includes(needle), true, `vite.config.ts 缺 ${needle}：注入这条路断了`);
  }
  // 各入口共用同一条钩子：函数体里不出现任何入口名（写了就是第二份入口清单，新页会静默漏注入）
  const pluginBody = config.slice(config.indexOf("function injectGatewayEndpoint"));
  assert.equal(
    /\.html/.test(pluginBody.slice(0, pluginBody.indexOf("export default"))),
    false,
    "钩子里出现了入口文件名：注入开始按页面名单挑，新增入口会静默逃过",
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

  // 接线面（§9.6 项 2 换靶）：不读 scripts/dev.mjs，改断「注入位 env 键名 ↔ 契约件 ↔ Go 启动器」。
  // 运行期的「--gateway-port 真被传进 vite env」由 cmd/lh-dev 的 TestDevHappyPathWritesLedgerAndCopyArea 断。
  assert.equal(
    PACK.launchers.envKeys.gatewayPort,
    inject.GATEWAY_PORT_ENV,
    "契约件 launchers.envKeys.gatewayPort 与注入位的 GATEWAY_PORT_ENV 分叉",
  );
  assert.equal(
    PACK.launchers.envKeys.gatewayGlobal,
    inject.GATEWAY_GLOBAL,
    "契约件 launchers.envKeys.gatewayGlobal 与注入位的 GATEWAY_GLOBAL 分叉",
  );
  assert.equal(
    PACK.launchers.envKeys.forbiddenSwitch.includes("LH_GATEWAY_DISABLED"),
    true,
    "契约件丢了 forbiddenSwitch 记录",
  );
  const goContract = read(join(REPO_ROOT, "internal", "contract", "launcher.go"));
  assert.equal(
    goContract.includes(`GatewayPortEnv = "${inject.GATEWAY_PORT_ENV}"`),
    true,
    "Go 侧 GatewayPortEnv 与注入位 env 键名分叉",
  );
  const goDev = read(join(REPO_ROOT, "cmd", "lh-dev", "main.go"));
  assert.equal(
    goDev.includes("contract.GatewayPortEnv"),
    true,
    "lh-dev 没把网关端口 env 传给 vite（--gateway-port 与注入位会分叉）",
  );
  assert.equal(
    goDev.includes(`contract.GatewayPortEnv+"="`),
    true,
    "lh-dev 没把契约件键名拼成 env 条目（转发形制变了，要一起改）",
  );
  // 禁止豁免开关：Go 启动器与 npm 薄壳都不得出现那条「关掉网关」的口子
  for (const rel of ["cmd/lh-dev/main.go", "cmd/lh-gateway/main.go", "scripts/run-go.mjs"]) {
    assert.equal(
      read(join(REPO_ROOT, rel)).includes("LH_GATEWAY_DISABLED"),
      false,
      `${rel} 出现了 LH_GATEWAY_DISABLED——那条口子会让本文件的判据变成可选`,
    );
  }
});

/**
 * D4 · 端口覆盖通道的**现状**（写进判据，不留成注释里的过度声称）。
 * dev 侧由 `cmd/lh-dev` 把 `--gateway-port` 转成 `LH_GATEWAY_PORT`（上面那条已锁），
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
  // dev 侧转发键名：契约件与 Go 常量三处同串（契约件 launchers.envKeys 现读自注入位源码）
  assert.equal(
    PACK.launchers.envKeys.gatewayPort,
    inject.GATEWAY_PORT_ENV,
    `契约件不再承载 ${inject.GATEWAY_PORT_ENV}：dev 侧的 --gateway-port 与注入位会分叉`,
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

test("产物面：各入口 HTML 都带上注入行，且排在模块脚本之前（dev 与 build 同一条钩子）", () => {
  const missing = entryHtmlNames().filter((name) => !existsSync(join(DIST, name)));
  assert.deepEqual(missing, [], `dist/live 缺 ${missing.join(", ")}——先跑 npm run build:live`);
  const expected = inject.gatewayInjection(process.env).tag;
  // 新鲜度的分母必须含**全部入口源**：只比 vite.config.ts / gateway-inject.ts 时，单改
  // `probe.html` 不会让下面的「注入位次早于模块脚本」「CR=0」响——它们会拿旧产物判绿。
  const sources = [CONFIG_PATH, INJECT_PATH, ...entryHtmlNames().map((n) => join(APP, n))];
  const newestSource = Math.max(...sources.map((f) => statSync(f).mtimeMs));
  for (const name of entryHtmlNames()) {
    const abs = join(DIST, name);
    assert.ok(
      statSync(abs).mtimeMs >= newestSource,
      `${name} 比配置源旧（产物过期），这条判据在测旧构建——先跑 npm run build:live`,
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
  // `src/` 那一面由 packages/stage/test/link.test.mjs 的同名谓词管（那边剥注释后扫），这里不重复。
  const literals = [/\b5173\b/, /\b5174\b/, /\b5310\b/, /\b5311\b/];
  for (const abs of [CONFIG_PATH, INJECT_PATH]) {
    const text = read(abs);
    for (const re of literals) {
      assert.equal(re.test(text), false, `${abs} 出现开发端口字面 ${re}：端口表被抄了第二份`);
    }
  }
  // 反例：谓词确实抓得到（否则「没有抄写」是恒真）
  assert.equal(/\b5310\b/.test('const p = "ws://127.0.0.1:5310/ws";'), true, "抓端口的谓词失效");
});

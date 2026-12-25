/**
 * dev 旗标与入口清单的纯函数投影面（docs/03 T-4.4 · AC-A-02 / AC-A-56）
 *
 * 角色更新（DEC-89 的 switch-4 退役批）：`scripts/dev.mjs` / `stop.mjs` / `doctor.mjs` 已删，
 * 运行路径上的一键启动是 Go `cmd/lh-dev`。本文件**不在运行路径上**，只剩两个构建期用途——
 * 契约件生成器按它派生 dev 旗标 / 入口 / 账本 / 指纹族（`scripts/lib/contract-pack.mjs`），
 * Node 侧对账套件按它复核契约件与两份 vite 配置同源（`test/dev-entrypoint.test.mjs`、
 * `test/contract-pack.test.mjs`）。之所以留在这里而不是并进生成器：这些函数**不需要任何进程**
 * 就能判，端口被占时不会退化成跳过的闸门（旧runner 时代同一理由）。
 *
 * 单一来源纪律（T-4.4 明文要求「不得各写一份」）：
 *  - 端口与主机：`packages/shared/src/ports.ts` 的 `DEFAULT_PORTS` / `LOOPBACK_HOST`
 *    （本文件**不出现任何端口字面量**，由用例 `dev 脚本面无裸端口常量` 锁住）；
 *  - 入口清单：`apps/live/vite.config.ts` 与 `apps/console/vite.config.ts` 的 `input` 表 +
 *    `apps/console/src/routes.tsx` 的页面路由（DEC-86：两枚 vite 共用一套启动器）；
 *  - 网关地址串：子进程自己那行横幅（Go `cmd/lh-gateway` 的 `ServeBanner()` 产物），本文件只做
 *    **逐字搬运**，绝不自己拼 `/ws` —— 三处出口拼法不同，见 docs/02 §10 与 AC-A-56 第 ② 步。
 */
import { tmpdir } from "node:os";
import { DEFAULT_PORTS } from "@soforge/live-layout-shared";

/** vite 的说明符 arity：带值的旗标（值必须在它后面一位） */
const VALUE_FLAGS = new Set([
  "--port",
  "--dev-port",
  "--gateway-port",
  "--console-port",
  "--source",
  "--only",
]);
/** 本脚本认的开关旗标；其余 `--*` 一律拒，不静默忽略（静默忽略正是旧缺陷的一半） */
const BOOL_FLAGS = new Set(["--no-gateway", "--help", "-h"]);

/**
 * `--only` 的取值集 = 入口表里那两枚 `app`（同一把尺，别处不再抄名单）。
 * Go 侧同名表在 `internal/launch` 的 `AppKinds`，由契约件 `launchers.devFlags.appValues` 对账。
 */
export const APP_KINDS = ["live", "console"];

/** 抛错用同一枚前缀，便于用例断「可执行报错」而不是任意异常 */
export class DevUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "DevUsageError";
  }
}

/**
 * 解析 `npm run dev -- …` 转发过来的参数。
 *
 * 四种必须响的输入：
 *  1. **裸位置参数**（含 `-- 5174` 这种「只给个端口号」）——旧缺陷就是它被 vite 当成 root，
 *     于是换端口静默失败；这里直接拒并给正确写法。
 *  2. 未知旗标 / 带值旗标缺值（`--port` 后面没有数）。
 *  3. `--host`：dev 只按共享端口表绑环回（DEC-18），要换绑法请直接用 `dist/gateway/lh-gateway`。
 *  4. `--only <live|console>` 与被它排除的那枚端口旗标同时出现（`--only live --console-port 5199`）——
 *     那一端根本不起，收下端口等于静默忽略。
 */
export function splitArgs(argv) {
  const out = {
    devPort: undefined,
    gatewayPort: undefined,
    consolePort: undefined,
    source: undefined,
    only: undefined,
    noGateway: false,
    help: false,
  };
  const seen = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (!a.startsWith("-")) {
      throw new DevUsageError(
        `dev 不接受位置参数 ${JSON.stringify(a)}（端口号会被 vite 当成项目 root，` +
          "换端口请写 --dev-port <n>，见 docs/03 T-4.4）",
      );
    }
    if (a === "--host" || a.startsWith("--host=")) {
      throw new DevUsageError(
        "dev 不接受 --host：只按 LOOPBACK_HOST 绑环回（docs/02 DEC-18）；" +
          "要换绑法请直接跑 dist/gateway/lh-gateway --serve --host <地址>",
      );
    }
    if (BOOL_FLAGS.has(a)) {
      seen.push(a);
      if (a === "--no-gateway") out.noGateway = true;
      if (a === "--help" || a === "-h") out.help = true;
      continue;
    }
    if (!VALUE_FLAGS.has(a)) {
      throw new DevUsageError(
        `dev 不认识旗标 ${a}；可用：--dev-port <n> / --console-port <n> / --gateway-port <n> / --source <stub|open|enhancer> / --only <live|console> / --no-gateway / --help`,
      );
    }
    const value = argv[i + 1];
    if (value === undefined || String(value).startsWith("-")) {
      throw new DevUsageError(`${a} 缺值（${a} 后面要跟一个值）`);
    }
    i += 1;
    seen.push(a);
    if (a === "--port" || a === "--dev-port") out.devPort = parsePort(a, value);
    if (a === "--gateway-port") out.gatewayPort = parsePort(a, value);
    if (a === "--console-port") out.consolePort = parsePort(a, value);
    if (a === "--source") {
      const s = String(value);
      if (s !== "stub" && s !== "open" && s !== "enhancer") {
        throw new DevUsageError(`--source 只认 stub / open / enhancer，实得 ${JSON.stringify(s)}`);
      }
      out.source = s;
    }
    if (a === "--only") {
      const s = String(value);
      if (!APP_KINDS.includes(s)) {
        throw new DevUsageError(`--only 只认 ${APP_KINDS.join(" / ")}，实得 ${JSON.stringify(s)}`);
      }
      out.only = s;
    }
  }
  // 不起那一端 vite 时，它的端口旗标也不接受：静默收下等于让「以为换了端口」的人继续以为换了
  if (out.only) {
    const skipped = [
      ["--dev-port", "live", out.devPort],
      ["--console-port", "console", out.consolePort],
    ].filter(([flag, app, value]) => value !== undefined && !startsApp(out.only, app));
    if (skipped.length > 0) {
      throw new DevUsageError(
        `${skipped.map(([flag]) => flag).join(" / ")} 不参与启动：` +
          `--only ${out.only} 只起那一端 vite，换端口请直接去掉这枚旗标`,
      );
    }
  }
  // 默认端口也是生效端口：只给一枚显式旗标、另一枚走缺省时同样会撞端口（未起的那端不占端口）
  const ports = [
    out.only !== "console" && ["--dev-port", out.devPort ?? DEFAULT_PORTS.devServer],
    !out.noGateway && ["--gateway-port", out.gatewayPort ?? DEFAULT_PORTS.gateway],
    out.only !== "live" && ["--console-port", out.consolePort ?? DEFAULT_PORTS.console],
  ].filter(Boolean);
  for (let i = 0; i < ports.length; i += 1) {
    for (let j = i + 1; j < ports.length; j += 1) {
      const [flagA, valueA] = ports[i];
      const [flagB, valueB] = ports[j];
      if (valueA === valueB) {
        throw new DevUsageError(
          `${flagA} 与 ${flagB} 不能同值（${valueA}）：${ports.length} 条进程要各占一枚端口`,
        );
      }
    }
  }
  return { ...out, seen };
}

/**
 * 某枚 vite 是否参与本次启动（`--only` 的投影面，cmd / npm 侧只问不判）。
 * Go 侧同名判定在 `internal/launch` 的 `StartsApp`，取值集由契约件
 * `launchers.devFlags.appValues` 与 `APP_KINDS` 对账。
 */
export function startsApp(only, app) {
  return !only || only === app;
}

/** 防 TS 侧传进来的非常规值；同时让「数组里混进非字符串」也能报错而不是静默 */
function a0(v) {
  return typeof v === "string" ? v : String(v);
}

export function parsePort(flag, raw) {
  const text = String(raw);
  if (!/^\d+$/.test(text)) {
    throw new DevUsageError(`${flag} 要的是纯数字端口，实得 ${JSON.stringify(text)}`);
  }
  const n = Number(text);
  if (n < 1 || n > 65535) {
    throw new DevUsageError(`${flag} 越界：${n} 不在 1–65535`);
  }
  return n;
}

// ---------------------------------------------------------------- 入口清单

/**
 * 从 `vite.config.ts`（live 或 console）的文本里取 HTML 入口表。
 *
 * 只认**行首（可缩进）**的 `input: { … }` 声明、只认双引号字面量：注释里提到 input
 * 不会被算成入口（形制与 test/build-outdir.test.mjs 一致）。命中 0 条一律抛错而不是
 * 返回空表——空的入口清单会让横幅静默少一行，而那正是「用户照抄抄不到」的成因。
 */
export function parseOverlayEntries(viteConfigText) {
  const decls = [...String(viteConfigText).matchAll(/^[ \t]*input:[ \t]*\{([^}]*)\}/gm)];
  if (decls.length !== 1) {
    throw new DevUsageError(
      `vite.config.ts 应恰有一条行首 input 声明，实得 ${decls.length} 条——0 条说明声明换了形制，提取谓词已过期`,
    );
  }
  const pairs = [...decls[0][1].matchAll(/([A-Za-z_$][\w$]*)\s*:\s*"([^"]+\.html)"/g)];
  if (pairs.length < 1) {
    throw new DevUsageError("input 表里提取不到任何 .html 入口，横幅会一行地址都打不出来");
  }
  return pairs.map((m) => ({ key: m[1], file: m[2] }));
}

/**
 * console 路由表里的页面路径（去掉 `/` 根、`*` 404 与含 `:` 的动态段，去前导斜杠，排序作稳定顺序）。
 * 动态段不进入口表：横幅那行是给人照抄的地址，`#/editor/:section` 打开只会落到 404 页——
 * 静态的 `editor` 那条 loader 重定向已经把默认分区接上了。
 */
export function parseConsoleRoutes(routesText) {
  const paths = [...String(routesText).matchAll(/\bpath:\s*"([^"]+)"/g)].map((m) => m[1]);
  const routes = [
    ...new Set(
      paths
        .filter((p) => p !== "/" && p !== "*")
        .map((p) => p.replace(/^\/+/, ""))
        .filter((p) => p.length > 0 && !p.includes(":")),
    ),
  ].sort();
  if (routes.length < 1) {
    throw new DevUsageError("console 路由表里提取不到任何页面路径，第二枚 vite 的地址会静默少行");
  }
  return routes;
}

/**
 * 两枚 vite 的入口表（DEC-86）：live 的 input 表 + console 的单入口 × 路由表。
 * 每项带 `app`（live|console）与 `urlPath`（文件路径或 `#/route`），`file` 仍是相对各 app root 的 HTML。
 */
export function overlayEntriesFromConfigs({ liveViteText, consoleViteText, consoleRoutesText }) {
  const live = parseOverlayEntries(liveViteText).map((e) => ({
    ...e,
    app: "live",
    urlPath: e.file,
  }));
  const consoleBase = parseOverlayEntries(consoleViteText);
  if (consoleBase.length !== 1) {
    throw new DevUsageError(
      `console vite.config.ts 应恰有一枚 HTML 入口（SPA 单页），实得 ${consoleBase.length} 枚`,
    );
  }
  const consoleFile = consoleBase[0].file;
  const consoleEntries = parseConsoleRoutes(consoleRoutesText).map((route) => ({
    key: route,
    file: consoleFile,
    app: "console",
    urlPath: `#/${route}`,
  }));
  return [...live, ...consoleEntries];
}

function entryPath(e) {
  const raw = String(e.urlPath ?? e.file);
  return raw.startsWith("#") ? `/${raw}` : `/${raw.replace(/^\/+/, "")}`;
}

/**
 * 入口 → 可直接抄的完整地址；`file` / `urlPath` 已是相对 root 的路径，前缀只加一次斜杠。
 * 两枚 vite 时传 `ports: { live, console }` 按 `entry.app` 选端口（DEC-86）。
 */
export function overlayUrls({ host, port, ports, entries }) {
  return entries.map((e) => {
    const p = ports ? (e.app === "console" ? ports.console : ports.live) : port;
    return {
      ...e,
      url: `http://${host}:${p}${entryPath(e)}`,
    };
  });
}

// ---------------------------------------------------------------- 网关横幅

/**
 * 逐字取出子进程横幅里的 `ws:` / `status:` / `logs:` / `source:` 四格。
 * 只认「行首空白 + 键 + 冒号 + 非空白值」的实形制（散文里出现 `ws:` 不会被当成横幅）。
 */
export function parseGatewayBanner(text) {
  const grab = (key) => {
    const m = new RegExp(`^[ \\t]+${key}:[ \\t]*(\\S+)[ \\t]*$`, "m").exec(String(text));
    return m ? m[1] : null;
  };
  const out = {
    ws: grab("ws"),
    status: grab("status"),
    logs: grab("logs"),
    source: grab("source"),
  };
  return out.ws === null && out.status === null ? null : out;
}

/** 子进程 argv：网关（`--serve` 常驻是 DEC-43 之后的语义，dev 不指望它自己退） */
export function gatewayServeArgs({ port, source }) {
  const out = ["--serve"];
  if (port !== undefined) out.push("--port", String(port));
  if (source !== undefined) out.push("--source", source);
  return out;
}

/** 子进程 argv：vite dev server（root 由 cwd 决定，所以这里**不传位置参数**——见 splitArgs 那条拒绝） */
export function viteServeArgs({ host, port }) {
  return ["--host", String(host), "--port", String(port), "--strictPort"];
}

// ---------------------------------------------------------------- 来源白名单提示

/**
 * 换 dev 端口的**代价**必须在面上说清：`config.apply` 的来源白名单只有环回默认源与
 * 网关自托管源（现读 `/status` 的 `transport.configOrigins`），非名单源的合法补丁会被
 * 帧级拒（AC-A-54 三臂实测）。所以白名单从**活进程**读，不在这儿抄第二份。
 */
export function originMismatchNotice({ host, port, configOrigins }) {
  const origin = `http://${host}:${port}`;
  const list = Array.isArray(configOrigins) ? configOrigins : [];
  if (list.includes(origin)) return [];
  return [
    `⚠ 当前 dev 源 ${origin} 不在网关的 config.apply 白名单里（现读 ${
      list.length === 0 ? "空" : list.join(" / ")
    }）`,
    "  后果：ops 页的合法补丁会被**帧级拒**（连接不断、计数进 configRejectedOrigin），不是保存失败于校验。",
    "  要么用默认端口起 dev，要么把该源按 docs/04 AC-A-54 的裁决加进 CONFIG_WRITE_ORIGINS 再跑。",
  ];
}

// ---------------------------------------------------------------- 占用播报

/**
 * 探测结果 × 期望角色表 → 只含占用者的清单，且**每行都带可念的角色**。
 * 这条配对之所以抽出来：`probePorts` 只回 `{port, host, free}`，角色是脚本侧的语义；忘了配对
 * 面上就打出「端口 <dev 端口> 被占（undefined）」——本批实跑 `npm run stop` 第一次就撞上了它。
 * 表外的端口给兜底名而不是留空：播报里出现 `undefined` 会让人怀疑整段输出的可信度。
 */
export function occupiedWithRole(wanted, probed) {
  const seen = new Set();
  return probed
    .filter((p) => p.free === false)
    .filter((p) => {
      if (seen.has(p.port)) return false;
      seen.add(p.port);
      return true;
    })
    .map((p) => ({ ...p, role: wanted.find((w) => w.port === p.port)?.role ?? "未命名服务" }));
}

// ---------------------------------------------------------------- 状态文件与端口

/**
 * pidfile 落**系统临时目录**而不是仓库：仓库根要保持干净（工作区状态是评审面，
 * 而且别的会话在同一棵树上提交），且 pidfile 里的 PID 对本机以外没有意义。
 * 单文件、固定名 ⇒ 同一时刻只守一个 dev 实例（多实例并发收尾会互相误杀）。
 */
export function devStatePath(tmpRoot) {
  const base = tmpRoot ?? tmpdir();
  return `${base.replace(/[\\/]+$/, "")}/live-layout-dev/state.json`;
}

/** 状态文件里的进程指纹：收尾前用它确认「这枚 PID 还是我起的那条」，防 PID 复用误杀 */
export function pidFingerprint(kind) {
  // 网关那枚是 Go 产物名（§9.6 项 2）：与 internal/launch.PidFingerprint 同源，扩展名交给归一化轴；
  // live 与 console 的两枚 vite 指纹同为 "vite"（按 pid / 端口区分，账本不靠指纹区分两枚 vite）
  return kind === "gateway" ? "dist/gateway/lh-gateway" : "vite";
}

/**
 * 指纹比对必须**分隔符无关**：Windows 的 CommandLine 回的是反斜杠路径
 * （`D:\repo\dist\gateway\lh-gateway.exe`），账本里的指纹是正斜杠字面。不归一，`stop` 会把
 * 自己刚起的网关判成「别人的进程」而拒绝收尾——这条是本批实跑臂第一次就撞上的缺陷。
 */
export function commandMatchesFingerprint(command, fingerprint) {
  if (typeof command !== "string" || command === "") return false;
  // 空指纹匹配一切：宁可判「不像我起的」也不动手，否则 stop 退化成按 PID 乱杀
  if (typeof fingerprint !== "string" || fingerprint === "") return false;
  // 段尾 .exe 也要归一：Windows 产物叫 lh-gateway.exe，账本指纹不带后缀（与 Go 侧同规则）
  const norm = (s) =>
    s
      .split("\\")
      .join("/")
      .toLowerCase()
      .replace(/\.exe([\s/]|$)/g, "$1");
  return norm(command).includes(norm(fingerprint));
}

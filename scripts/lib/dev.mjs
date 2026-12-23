/**
 * 一键启动 / 收尾的纯函数面（docs/03 T-4.4 · AC-A-02 / AC-A-56）
 *
 * 为什么把逻辑抽到这里而不是写进 scripts/dev.mjs：`dev` 要占端口、起两条常驻进程，
 * 用例里直接跑它就成了环境项（端口被占时只能跳过去，跳过的那条等于没有闸门）。
 * 本文件里的函数**不需要任何进程**就能判，所以「转发形制对不对、横幅串从哪来」
 * 这两类判据能进常规用例（见 test/dev-entrypoint.test.mjs）。
 *
 * 单一来源纪律（T-4.4 明文要求「不得各写一份」）：
 *  - 端口与主机：`packages/shared/src/ports.ts` 的 `DEFAULT_PORTS` / `LOOPBACK_HOST`
 *    （本文件**不出现任何端口字面量**，由用例 `dev 脚本面无裸端口常量` 锁住）；
 *  - 入口清单：`apps/overlay/vite.config.ts` 的 `build.rollupOptions.input` 表
 *    （提取形制与 apps/overlay/test/ops-entry.test.mjs、apps/overlay/test/lint-scan.test.mjs 同口径）；
 *  - 网关地址串：子进程自己那行横幅（`serveBanner()` 的产物），本文件只做**逐字搬运**，
 *    绝不自己拼 `/ws` —— 三处出口拼法不同，见 docs/02 §10 与 AC-A-56 第 ② 步。
 */
import { tmpdir } from "node:os";

/** vite 的说明符 arity：带值的旗标（值必须在它后面一位） */
const VALUE_FLAGS = new Set(["--port", "--dev-port", "--gateway-port", "--source"]);
/** 本脚本认的开关旗标；其余 `--*` 一律拒，不静默忽略（静默忽略正是旧缺陷的一半） */
const BOOL_FLAGS = new Set(["--no-gateway", "--help", "-h"]);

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
 * 三种必须响的输入：
 *  1. **裸位置参数**（含 `-- 5174` 这种「只给个端口号」）——旧缺陷就是它被 vite 当成 root，
 *     于是换端口静默失败；这里直接拒并给正确写法。
 *  2. 未知旗标 / 带值旗标缺值（`--port` 后面没有数）。
 *  3. `--host`：dev 只按共享端口表绑环回（DEC-18），要换绑法请直接用 `node dist/gateway/main.js`。
 */
export function splitArgs(argv) {
  const out = {
    devPort: undefined,
    gatewayPort: undefined,
    source: undefined,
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
          "要换绑法请直接跑 node dist/gateway/main.js --serve --host <地址>",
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
        `dev 不认识旗标 ${a}；可用：--dev-port <n> / --gateway-port <n> / --source <stub|open|enhancer> / --no-gateway / --help`,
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
    if (a === "--source") {
      const s = String(value);
      if (s !== "stub" && s !== "open" && s !== "enhancer") {
        throw new DevUsageError(`--source 只认 stub / open / enhancer，实得 ${JSON.stringify(s)}`);
      }
      out.source = s;
    }
  }
  if (
    out.devPort !== undefined &&
    out.gatewayPort !== undefined &&
    out.devPort === out.gatewayPort
  ) {
    throw new DevUsageError(
      `--dev-port 与 --gateway-port 不能同值（${out.devPort}）：两条进程要各占一枚端口`,
    );
  }
  return { ...out, seen };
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
 * 从 `apps/overlay/vite.config.ts` 的文本里取 HTML 入口表。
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

/** 入口 → 可直接抄的完整地址；`file` 已是相对 root 的路径，前缀只加一次斜杠 */
export function overlayUrls({ host, port, entries }) {
  return entries.map((e) => ({
    ...e,
    url: `http://${host}:${port}/${String(e.file).replace(/^\/+/, "")}`,
  }));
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
  return probed
    .filter((p) => p.free === false)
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
  // 网关那枚是 Go 产物名（§9.6 项 1）：与 internal/launch.PidFingerprint 同源，扩展名交给归一化轴
  return kind === "gateway" ? "dist/gateway/lh-gateway" : "vite";
}

/**
 * 指纹比对必须**分隔符无关**：Windows 的 CommandLine 回的是反斜杠路径
 * （`D:\repo\dist\gateway\main.js`），账本里的指纹是正斜杠字面。不归一，`stop` 会把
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

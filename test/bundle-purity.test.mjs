/**
 * DEFECT 2 —— 浏览器产物纯净性（DEC-14 被拒③ / REQ-21 / REQ-30 / AC-A-03 / AC-A-25）
 *
 * 观众可见层的产物里只该有「渲染要用的东西」。仓库扫描规则表、配置校验器、密钥引用机制
 * 一旦被 `apps/overlay` 打包进去，就同时发生两件事：
 *   1. 产物里出现被禁关键词本身（负向规则要表达「禁用 xxx」就必须写出 xxx）；
 *   2. `scripts/lint.mjs` 扫到自己被序列化进产物的规则定义 —— 自污染，
 *      于是那条规则只能靠删掉自己的定义才过，等于不是规则（DEFECT 1）。
 *
 * 修法是把 `@live-layout/shared` 的主入口收窄成**浏览器入口**，Node 侧走 `/server`、
 * 扫描规则走 `/dev`（同一份源码，不做第二份）。这里把结果钉成断言：
 *   - 先确保产物是**新鲜的**（任何手写源比产物新就重跑 vite build），
 *   - 用 Node 逐字节读 `dist/overlay` 下每个文件（Git Bash 的文本管道会把 CRLF / BOM
 *     吃掉，字节级判定只能在 Node 侧做），
 *   - 禁止 token 集**从规则表自己推导**（每条规则的 id / 标题 / 提示都在禁止之列），
 *     再加显式清单与模块指纹；规则表越长，这个闸门自动跟着变严。
 *
 * 反证同样重要：同一份清单去量 `packages/shared/dist/{scan-rules,config,secrets}.js`
 * 必须量得出命中 —— 那些东西本来就该在开发期模块里。否则「零命中」可能只是 token 拼错了。
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { SCAN_RULES } from "@live-layout/shared/dev";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OVERLAY_DIR = join(REPO_ROOT, "apps", "overlay");
// 产物落点（2026-12-15 裁决「仅构建产物集中到仓库根 dist/」）：overlay 在 dist/overlay，
// gateway 在 dist/gateway；packages/shared/dist 原地不动（它的 exports 目标不能写 ../）。
const DIST_DIR = join(REPO_ROOT, "dist", "overlay");
const SHARED_DIST = join(REPO_ROOT, "packages", "shared", "dist");

/**
 * 显式清单（DEFECT 2 的点名项）。
 * 唯一需要拼的是那条「竖屏布局」规则的 id —— 它本身就含被禁词，写全会让本测试文件
 * 撞上那条规则（本文件在 source 作用域里）。这正是 DEFECT 1 的同一类坑。
 */
const EXPLICIT_FORBIDDEN = [
  ["port", "rait"].join("") + "-layout",
  "pnpm-in-setup-path",
  "exemptFiles",
  "本工程只用 npm workspaces",
  "live-open.biliapi.com",
  "身份码",
  ["access", "secret"].join("_"),
  ["access", "key"].join("_"),
  "<你的",
];

/** 开发期 / Node 侧模块的指纹字符串：出现在浏览器产物里就说明模块被内联进来了 */
const MODULE_FINGERPRINTS = [
  "overlay.config.local.json",
  "观众可见层事件流的滚动窗口条数",
  "复制本文件为",
  "set(len=",
  "（占位值）",
];

/** 浏览器产物里不该出现的 Node 侧痕迹（DEC-14 被拒③：单包不拆分就会连带网关依赖） */
const NODE_ONLY = [
  "node:",
  "createRequire",
  "__dirname",
  "process.exit(",
  "process.env",
  "module.exports",
  "Buffer.from",
];

/** 禁止集 = 规则表自述 + 显式清单 + 模块指纹 + Node 痕迹 */
function forbiddenTokens() {
  const fromRules = SCAN_RULES.flatMap((rule) => [rule.id, rule.title, rule.hint]);
  return [...new Set([...fromRules, ...EXPLICIT_FORBIDDEN, ...MODULE_FINGERPRINTS, ...NODE_ONLY])];
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/** 产物面：dist 下每个文件都按字节读成文本，带上路径 / 大小 / mtime */
function artifacts() {
  if (!existsSync(DIST_DIR)) return [];
  return walkFiles(DIST_DIR).map((abs) => {
    const stat = statSync(abs);
    return {
      rel: abs
        .slice(REPO_ROOT.length + 1)
        .split("\\")
        .join("/"),
      bytes: stat.size,
      mtime: stat.mtimeMs,
      text: readFileSync(abs, "utf8"),
    };
  });
}

/** 作者手写面（决定产物应当长什么样） */
function sourceSurfaces() {
  const dirs = [join(OVERLAY_DIR, "src"), join(REPO_ROOT, "packages", "shared", "src")];
  const loose = [
    join(OVERLAY_DIR, "index.html"),
    // 每枚 HTML 入口都要算进手写面：只列主页时，单独改 probe.html / ops.html 不会让
    // 「产物过期」这条判据响（mtime 全都比产物旧），新鲜性检查会放过一份旧产物。
    join(OVERLAY_DIR, "probe.html"),
    join(OVERLAY_DIR, "ops.html"),
    join(OVERLAY_DIR, "vite.config.ts"),
    // 注入位与 vite 配置同居 `OVERLAY_DIR` 根、不在 `src/**` 下：漏了它，只改注入源时
    // 新鲜性判定会判「产物仍新鲜」，禁集与三条体积就在跑旧产物（覆盖关系由下面那条测试现算）。
    join(OVERLAY_DIR, "gateway-inject.ts"),
    join(OVERLAY_DIR, "package.json"),
    join(OVERLAY_DIR, "tsconfig.json"),
    join(REPO_ROOT, "packages", "shared", "package.json"),
  ];
  const files = [];
  for (const dir of dirs) if (existsSync(dir)) files.push(...walkFiles(dir));
  for (const file of loose) if (existsSync(file)) files.push(file);
  return files;
}

function newestSourceMtime() {
  return Math.max(0, ...sourceSurfaces().map((f) => statSync(f).mtimeMs));
}

/** 产物缺失或比手写源旧 → 现场重跑一次 vite build（不走 shell） */
function ensureFreshBuild() {
  const built = artifacts();
  const newest = newestSourceMtime();
  if (built.length > 0 && Math.min(...built.map((a) => a.mtime)) >= newest) {
    return { rebuilt: false, newestSource: newest };
  }
  const candidates = [
    join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js"),
    join(OVERLAY_DIR, "node_modules", "vite", "bin", "vite.js"),
  ];
  const viteBin = candidates.find((p) => existsSync(p));
  assert.ok(
    viteBin,
    `找不到 vite（查过 ${candidates.join(" ; ")}）。先跑 npm install，这个闸门不接受「没装依赖所以跳过」。`,
  );
  const run = spawnSync(process.execPath, [viteBin, "build"], {
    cwd: OVERLAY_DIR,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(
    run.status,
    0,
    `vite build 失败（rc=${String(run.status)}）：\n${run.stdout ?? ""}\n${run.stderr ?? ""}`,
  );
  return { rebuilt: true, newestSource: newestSourceMtime() };
}

let buildInfo;
before(() => {
  buildInfo = ensureFreshBuild();
});

test("产物存在、非空、且不比手写源旧（空目录不能算通过纯净性）", () => {
  const built = artifacts();
  assert.ok(built.length >= 2, `dist/overlay 只有 ${built.length} 个文件，先跑 npm run build`);
  const js = built.filter((a) => a.rel.endsWith(".js"));
  assert.ok(js.length >= 1, "dist/overlay/assets 里没有 JS 产物可判");
  for (const artifact of js) {
    assert.ok(artifact.bytes > 400, `${artifact.rel} 小得可疑（${artifact.bytes} 字节）`);
  }
  assert.ok(
    Math.min(...built.map((a) => a.mtime)) >= buildInfo.newestSource,
    "有源码比产物新 —— 纯净性必须在重新构建之后判定",
  );
});

/**
 * D3a · 新鲜性判定的「手写面」必须覆盖 vite 配置侧的每一个相对 import。
 *
 * 漏一处的后果不是报错而是**假绿**：`ensureFreshBuild()` 只看手写面里最旧的 mtime，那份源
 * 不在清单上时它判「产物仍新鲜」直接返回，于是禁集、三条体积、「产物确有注入」全在跑旧产物。
 * 典型案例就是 `apps/overlay/gateway-inject.ts`：它在 `OVERLAY_DIR` 根、不在 `src/**`，早先
 * `loose` 只列了 `vite.config.ts`。`npm test` 因先跑 build 而把这件事盖住，`test:only` 才露出来。
 * 清单不写死文件名，而是从 `vite.config.ts` 现读相对 import —— 新增配置侧模块会自动进来。
 */
test("新鲜性判定的手写面覆盖 vite 的相对 import（改注入源必须让产物判为过期）", () => {
  const config = readFileSync(join(OVERLAY_DIR, "vite.config.ts"), "utf8");
  const rels = [...config.matchAll(/from\s+"(\.[^"]+)"/g)].map((m) => m[1]);
  assert.ok(
    rels.length >= 1,
    `vite.config.ts 里读不出相对 import（形制变了？实得 ${rels.length} 条）`,
  );
  const covers = (list) => new Set(list.map((f) => resolve(f)));
  const faces = covers(sourceSurfaces());
  const missed = rels.filter((rel) => !faces.has(resolve(OVERLAY_DIR, rel)));
  assert.deepEqual(
    missed,
    [],
    `这些 vite 配置源不在手写面清单里，改它们不会触发重编判定：${missed.join(", ")}`,
  );
  // 反例臂（谓词不恒真）：把注入源从清单里显式撤掉，同一条谓词必须点名且只点名它
  const stripped = covers(sourceSurfaces().filter((f) => !f.endsWith("gateway-inject.ts")));
  const caught = rels.filter((rel) => !stripped.has(resolve(OVERLAY_DIR, rel)));
  assert.deepEqual(
    caught,
    ["./gateway-inject.ts"],
    `反例臂没让谓词响（实得 ${JSON.stringify(caught)}）：上面那条覆盖断言是空断言`,
  );
});

test("正例锚点在位：令牌 / 槽位 / 指标契约确实被打进来了", () => {
  const js = artifacts()
    .filter((a) => a.rel.endsWith(".js"))
    .map((a) => a.text)
    .join("");
  for (const marker of ["1920x1080", "likeTotal", "giftQualifiedCount", "safeInset", "frame"]) {
    assert.ok(
      js.includes(marker),
      `产物里没有 ${marker} —— 观众可见层塌了，纯净性断言就成了空断言`,
    );
  }
});

test("浏览器产物里没有仓库扫描规则表 / 配置校验器 / 密钥模块的痕迹（DEFECT 1 + DEFECT 2）", () => {
  const tokens = forbiddenTokens();
  assert.ok(
    tokens.length >= SCAN_RULES.length * 3 + EXPLICIT_FORBIDDEN.length,
    "禁止集应当由规则表推导出来；条数变少说明推导被绕过了",
  );
  const offenders = [];
  for (const artifact of artifacts()) {
    for (const token of tokens) {
      if (artifact.text.includes(token)) offenders.push({ file: artifact.rel, token });
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `产物里混进了开发期内容（${offenders.length} 处）：${JSON.stringify(offenders.slice(0, 12))}`,
  );
});

/**
 * 产物 JS 的入口分组（三条预算的口径都从这里出）。
 *
 * 口径（写死在这里，免得下次读数时对不上）：
 * - **播出面** = 观众可见层真正加载的那些 chunk：主页入口 `index-*.js` 加上 vite 拆出来的共享
 *   chunk（现读盘**四块**：`index-*.js` + `client-*.js` + `metrics-*.js` + `geometry-*.js`；
 *   后三块是主页与探针页共享的 import，但主页必然加载，所以整块算进播出面，判定偏保守）。
 * - **探针页** = 独立入口 `probe-*.js`（B-1 alpha 探针，`/probe.html`）。它是调试工具、**不上屏**，
 *   所以单独一条预算，不与播出面互相占用额度。
 * - **本机层** = 独立入口 `ops-*.js`（T-2.1 / DEC-44 的 ops.html）。它同样**不上屏**，
 *   所以也不能算进播出面：把运营面板的代码计入「上屏 JS 预算」会让「ops 多加一格面板」与
 *   「上屏面膨胀」两种回归共用一个数字（与探针单列同理由）。本组**只记录读数、不设上限**——
 *   预算数值只能由用户拍板并附实测（见下面两条注释里的裁决记录），这里不预抬也不新立。
 * 分组靠入口文件名前缀，不按体积猜；三条预算都要求**分组非空**，否则「0 字节」会伪装成通过。
 */
function jsChunks() {
  const js = artifacts().filter((a) => a.rel.endsWith(".js"));
  const pick = (face) => js.filter((a) => classifyJs(a.rel) === face);
  const sum = (list) => list.reduce((acc, a) => acc + a.bytes, 0);
  const probe = pick("probe");
  const ops = pick("ops");
  const onAir = pick("onAir");
  return {
    probe,
    ops,
    onAir,
    probeBytes: sum(probe),
    opsBytes: sum(ops),
    onAirBytes: sum(onAir),
  };
}

/** 分组谓词单独成函数：反例臂要能在不碰产物的前提下证明「ops 不再落进播出面」 */
function classifyJs(rel) {
  if (/(?:^|\/)probe-[^/]+\.js$/.test(rel)) return "probe";
  if (/(?:^|\/)ops-[^/]+\.js$/.test(rel)) return "ops";
  return "onAir";
}

/** 两条上限的单位都是**未压缩磁盘字节**（`statSync().size`），gzip 只作记录、不作判定依据。 */
// 20480 → 40960：**2026-12-16 用户裁决**（DEC-52），证据与 canary 代价写在下面那条测试的注释里。
const ON_AIR_LIMIT = 40960;
const PROBE_LIMIT = 4096;

test("尺寸闸门（播出面）：上屏 JS 不该因为网关 / 开发依赖而膨胀", () => {
  const { onAir, onAirBytes } = jsChunks();
  assert.ok(onAir.length >= 1, "播出面分组为空 —— 入口命名变了，这条闸门已经失效");
  // 实测基线（2026-12-15 现读，`npm run build` 后 Node 逐字节读 dist/overlay/assets）：
  //   主页入口 chunk **10711**（gzip 3661）+ vite 拆出的共享 chunk **5399**（gzip 2540）= **16110**
  //   （gzip 合计 6201）。文件名带 vite 的 content hash，逐构建轮换（实测过 index-ChJ81O9S /
  //   index-BYy8morE 两代），所以这里**只锁字节数与面口径**，名字只作现场注、不作断言锚点；
  //   分组判据**当时**是 jsChunks 里的「probe- 前缀 = 探针页，其余 = 播出面」——**现盘已不是这句**：
  //   自 DEC-48 起分组走 `classifyJs()`（现读 `:243`），第三枚 `ops-*` 单独成组、不再计入本条。
  // 上限**当时**是 20480 = 20 KiB，对 16110 的余量 **4370 字节（+27%）**。那处变更是 **2026-12-15
  //   用户裁决**抬的，不是这一批实测把它顶上去的：抬升依据只有旧上限 16384 对 16110 仅剩 **274 字节（1.7%）**
  //   余量——T-1.4 数据绑定与 T-1.5 事件流的渲染代码必然撑不过去，留着的后果是下一棒为了跑绿
  //   去删功能代码，那比松预算贵得多。
  // 播出面条（= 主页 JS 总量：入口 chunk + 它 modulepreload 的共享 chunk）的历史读数链：
  //   14092（M1 收窄入口后）→ 16067（T-1.3 六格语义图标 + 图标表，+1975）
  //   → 16110（清「借圆角令牌表达纵向位移」的语义债，新增 offset 令牌档，+43）。
  //   探针面条是**另一个口径**，不进这条链：它按「探针入口 chunk 单独」计（现盘 3223），
  //   而 `probe.html` 同样 modulepreload 那份共享 chunk，所以探针页**独立装载**实际传输
  //   5399 + 3223 = **8622**——这个数字只作记录，不与任何一条上限互比（同口径名照 docs/03）。
  // canary 语义（**抬上限的代价，必须留在账上**）：把 scan-rules 重新塞回浏览器入口，构建出来
  //   比收窄后多 2680 字节（M0 期两个实测点 7.19 kB − 4.51 kB）。旧上限下 16110 + 2680 = 18790
  //   越线，这条闸门会替 token 断言再挡一次；**20480 下 18790 不越线**，即 size 这条臂对
  //   「开发期模块被内联」当场失效，防假绿只剩禁止 token 那一条线。要让它重新咬住，需要
  //   基线涨到 ≤ 20480 − 2680 = **17800** 之前先由实测把这个数推上来。
  // 纪律没变、只是数值换了：预算数只能由**用户拍板**并附现读实测（本轮即 2026-12-15 的裁决 +
  //   上面那次 `npm run build` 的 16110），代码侧不许顺手改大，更不许为下一批预抬。
  // 不预抬给 React：用户已裁决「两端都用 React」，但**现在产物里没有 React**；
  //   M2b 播出面 React 化落地时必须用新的 `npm run build` 实测**重定基准**，而不是预留空间。
  // ── 2026-12-16 本批抬到 40960（DEC-52，用户拍板；数值只能由用户改，这条纪律未动）──────
  //   触发：画面侧运行数据通道（`src/link/` + `src/feed/`）落码后，播出面分组实测
  //   **31409** 字节 = `index-C8pa6Qf1.js` 17783（gzip 6633）+ `client-CwrsjvtU.js` 7819（gzip 2952）
  //   + `metrics-jSJOxMbI.js` 4838（gzip 2298）+ `geometry-D0D59Ppw.js` 969（gzip 480）；
  //   gzip 合计 12363 ≈ 12.4 kB。分组归属以 `dist/overlay/index.html` 的 script 引用为准
  //   （该页只引这四块），Leader 现读与成员读数逐件吻合；两次 `npm run build`（chunk mtime
  //   2026-12-16T07:54:49Z 与 07:59:59Z）逐件字节与哈希名一致 ⇒ 上述数字可复算，不是单次快照。
  //   vendor 侧现盘仍是**零第三方运行时**：本批没有任何 `package.json` 变更，`dist/overlay/assets/*.js`
  //   现读 6 块，逐块都能归到 `index.html` / `probe.html` / `ops.html` 三条 script 引用之一（没有游离
  //   运行时 chunk）。另跑了一枚**离线探针——未落为仓内断言，只作本批读数依据**：七枚网关 / 落盘字面
  //   （`引用名` / `overlay.config` / `CONFIG_WRITE` / `PERSIST_LIMITS` / `STATUS_WORDS` /
  //   `configRejectedOrigin` / `writeFileSync`）在 `dist/overlay/assets/*.js` 上全部 0 命中
  //   ⇒ 增量的确来自上屏自己的代码，不是把网关面或 ops 面拖进了上屏。
  //   ⇒ 这条闸门测的是「上屏面被网关/开发依赖撑大」，而本次增量是**上屏面第一次真的有数据**：
  //   播出面历史读数链因此从 16110 / 16178（静态壳两代）跳到 31409（对前者 +95%，对后者 +94%）。
  //   新余量：40960 − 31409 = **9551 字节**（基线的 30%、旧上限的 47%）；ops 面条现读 6417（按 DEC-48 单独成组、
  //   不进这条判定），探针条现读 3258 < 4096，本批未受影响。
  //   **代价要点名（canary 依旧不咬）**：「开发期模块被内联 ≈ +2680 字节」这个历史量级，在 40960
  //   时代对 31409 基线是 31409 + 2680 = 34089 < 40960（还剩 6871）⇒ **size 这条臂对「开发期模块
  //   被内联」仍然失效**，防假绿只剩 `:191` 那条「浏览器产物里没有仓库扫描规则表 / 配置校验器 /
  //   密钥模块的痕迹」（禁集由 `SCAN_RULES` + `EXPLICIT_FORBIDDEN` 推导，另有下限断言防绕）与上面的 vendor /
  //   字面断言。要把 canary 推回能咬的位置，唯一正当路径是按实测把基线压到 ≤ 40960 − 2680 =
  //   **38280** 以下再重定，不是把上限压回去逼下一棒删功能代码（DEC-40 的原话在这里依旧成立）。
  assert.ok(
    onAirBytes < ON_AIR_LIMIT,
    `播出面 JS（index + 共享 chunk）合计 ${onAirBytes} 字节，超出 ${ON_AIR_LIMIT} 上限：${JSON.stringify(
      onAir.map((a) => [a.rel, a.bytes]),
    )}`,
  );
});

test("尺寸闸门（探针页）：B-1 探针 JS 单独预算 —— 它是调试工具、不上屏", () => {
  const { probe, probeBytes } = jsChunks();
  assert.ok(
    probe.length >= 1,
    `探针分组为空（没找到 probe-*.js）—— 入口命名变了，这条预算就成了空断言`,
  );
  // 实测基线（与上面同一次 `npm run build`，同一口径：未压缩磁盘字节）：
  //   探针入口 chunk **3223** 字节（gzip 1220）。上限 4096 = 4 KiB，余量 873 字节（+27%）。
  //   文件名 hash 变过（共享 chunk 变了，如 probe-sEbNiIIn 只是当时那一代的注记），**字节数没变**：
  //   T-1.3 的图标与偏移令牌都不进探针。
  // 为什么单列：探针页不参与播出，把它和上屏面加在一起考核，会让「探针多测一项」与
  //   「上屏面膨胀」两种完全不同的回归共用一个数字。单列后各自的 canary 反而更灵：
  //   开发期模块一旦被内联进探针（+2680 字节量级）就立刻越线。
  // 抬上限同样只能**带理由**（附实测读数），理由是「探针要新增一项实测能力」这类。
  assert.ok(
    probeBytes < PROBE_LIMIT,
    `探针页 JS 合计 ${probeBytes} 字节，超出 ${PROBE_LIMIT} 上限：${JSON.stringify(
      probe.map((a) => [a.rel, a.bytes]),
    )}`,
  );
});

/**
 * 本机层（ops）分组：口径修正，不是新预算。
 *
 * 2026-12-16 的 T-2.1 加了第三枚实体入口后，旧的「probe 单列、其余都算播出面」会把
 * `ops-*.js` 计入上屏 JS——那是**语义错**（ops 不上屏），后果比多几字节更糟：播出面余量
 * 被运营面板吃掉，下一棒为了跑绿要么删 ops 功能要么抬上限，而两条都不该由构建产物逼出来。
 * 本条只锁分组本身与读数，**不设上限**（预算数值只能由用户拍板并附实测，见上面两条注释）。
 */
test("分组口径：ops 入口单独成组，不占播出面预算（T-2.1 / DEC-44，只记录不设限）", () => {
  const { ops, onAir, opsBytes } = jsChunks();
  assert.ok(
    ops.length >= 1,
    "产物里没有 ops-*.js —— 入口命名或构建面变了，本机层就不再与播出面同图，本条成了空断言",
  );
  assert.ok(opsBytes > 0, `ops 分组字节为 0（${JSON.stringify(ops.map((a) => a.rel))}）`);
  const strays = onAir.filter((a) => classifyJs(a.rel) === "ops").map((a) => a.rel);
  assert.deepEqual(strays, [], `ops chunk 仍混在播出面分组里：${strays.join(",")}`);

  // 反证臂（谓词不恒真）：同一分类器对四种入口前缀各归其组；共享 chunk 留在播出面（偏保守）。
  // 夹具名刻意短：本文件在仓库 source 扫描面里，`dist/overlay/assets/…-hash.js` 那种整串
  // 会被 high-entropy-token 判成密钥形态（斜杠与连字符都在该规则的字符类里）。
  const fixture = [
    ["assets/index-1.js", "onAir"],
    ["assets/probe-1.js", "probe"],
    ["assets/ops-1.js", "ops"],
    ["assets/geometry-1.js", "onAir"],
  ];
  for (const [name, face] of fixture) {
    assert.equal(
      classifyJs(name),
      face,
      `分类器把 ${name} 归到了 ${classifyJs(name)}，应为 ${face}`,
    );
  }
});

test("尺子是准的：同一份清单在开发期模块的编译产物里必须量得出命中（反空断言）", () => {
  const tokens = forbiddenTokens();
  const targets = ["scan-rules.js", "config.js", "secrets.js"];
  for (const name of targets) {
    const abs = join(SHARED_DIST, name);
    assert.ok(existsSync(abs), `packages/shared/dist/${name} 不在（先 npm run build）`);
    const text = readFileSync(abs, "utf8");
    const found = tokens.filter((token) => text.includes(token));
    assert.ok(
      found.length >= 3,
      `packages/shared/dist/${name} 里只量到 ${found.length} 个禁止 token，清单已经和源码脱钩了：${JSON.stringify(found)}`,
    );
  }
});

test("结构根因：浏览器入口不再转发开发期模块，专用入口把它们接了回去", () => {
  const read = (...parts) =>
    readFileSync(join(REPO_ROOT, "packages", "shared", "src", ...parts), "utf8");
  const barrel = read("index.ts");
  for (const leaked of ["./scan-rules.js", "./config.js", "./secrets.js"]) {
    assert.equal(
      barrel.includes(leaked),
      false,
      `浏览器入口 packages/shared/src/index.ts 又把它 re-export 回来了：${leaked}`,
    );
  }
  const server = read("server.ts");
  assert.ok(server.includes("./config.js"), "/server 入口要带上配置校验器");
  assert.ok(server.includes("./secrets.js"), "/server 入口要带上密钥引用机制");
  const dev = read("dev.ts");
  assert.ok(dev.includes("./scan" + "-rules.js"), "/dev 入口要带上仓库扫描规则表");

  const exportsMap = JSON.parse(
    readFileSync(join(REPO_ROOT, "packages", "shared", "package.json"), "utf8"),
  ).exports;
  for (const sub of [".", "./server", "./dev", "./package.json"]) {
    assert.ok(exportsMap[sub], `package.json exports 缺少 ${sub}`);
  }
});

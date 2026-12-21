/**
 * T-4.4 · 一键启动与收尾的机检（docs/03 T-4.4 / AC-A-02 / AC-A-56）
 *
 * 这一批交付的是「一条命令把项目起起来 + 横幅能照抄 + 一条命令收干净」。最容易糊过去的
 * 三处都配了能响的判据：
 *  ① **参数转发**：旧 `dev:overlay` 走 `npm run dev --workspace … -- --port <n>`，npm 把
 *     `--port` 吃成自己的配置、裸数字被 vite 当成项目 root（README「已知限制」段实测），
 *     于是「以为换了端口」而服务仍落默认端口。现在 runner 直接 spawn vite 可执行文件，
 *     且 `splitArgs` 拒裸位置参数——两条都有反证臂。
 *  ② **横幅逐字相等**：照抄区的 ws 串必须与子进程自己那行 `ws:` **字面相同**（AC-A-56 第 ② 步
 *     的动作是「抄」，不是「算」）。实跑臂把两段都从同一次输出里取出来比。
 *  ③ **端口不顺延**：占用时报「谁占着 + 怎么释放」；换端口必点名 `config.apply` 白名单代价
 *     （AC-A-54 实测：非名单源的合法补丁被帧级拒）。
 *
 * 判据分两层：纯函数层（不起进程，跑得动、必红必绿）与一层实跑（真起网关 + dev server，
 * 用**系统分配的空闲端口**，不碰 5173/5310 —— 现盘那两枚端口上有别人的进程，抢它就把环境项
 * 写成了回归）。实跑臂自带收尾，失败路径也清账本。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DevUsageError,
  commandMatchesFingerprint,
  devStatePath,
  gatewayServeArgs,
  occupiedWithRole,
  overlayUrls,
  originMismatchNotice,
  parseGatewayBanner,
  parseOverlayEntries,
  pidFingerprint,
  splitArgs,
  viteServeArgs,
} from "../scripts/lib/dev.mjs";
import { clearState, killTree, probePort, writeState } from "../scripts/lib/proc.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_POSIX = ROOT.split("\\").join("/");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const runnerText = (rel) => readFileSync(join(ROOT, rel), "utf8");

/** 系统分配的空闲端口：实跑臂不抢 5173 / 5310（那两枚上可能挂着别人的常驻进程） */
function freePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.once("error", rej);
    srv.once("listening", () => {
      const addr = srv.address();
      srv.close(() => res(addr.port));
    });
    srv.listen(0, "127.0.0.1");
  });
}

async function waitFor(predicate, timeoutMs, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await predicate();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

// ---------------------------------------------------------------- 脚本表

test("根脚本表：dev / stub / stop 就位，dev:overlay 不再是 npm→npm 转发（T-4.4）", () => {
  const keys = Object.keys(pkg.scripts);
  assert.ok(keys.length >= 22, `根 scripts 只有 ${keys.length} 键，与 T-4.4 落码后的预期面不符`);
  for (const k of ["dev", "stub", "stop"]) {
    assert.ok(Object.hasOwn(pkg.scripts, k), `scripts 缺 ${k}（AC-A-02 要「两条命令内起起来」）`);
    assert.match(
      pkg.scripts[k],
      /^node scripts\/[a-z-]+\.mjs/,
      `${k} 必须指向仓库内 runner，实得 ${pkg.scripts[k]}`,
    );
    assert.equal(/\bpnpm\b/.test(pkg.scripts[k]), false, `${k} 里出现了 pnpm（DEC-14 只用 npm）`);
  }
  // docs/03 T-4.4 把 `npm run stub` 写成「仅桩」：语义要**显式**落在参数上，
  // 不能靠网关的默认值——默认哪天翻了，`npm run stub` 就会静默接上真实源。
  assert.match(
    pkg.scripts.stub,
    /--source stub/,
    "stub 没显式带 --source stub（默认值不等于意图）",
  );
  assert.equal(/\b(open|enhancer)\b/.test(pkg.scripts.stub), false, "stub 里出现了真实源取值");
  /**
   * 旧转发形制的谓词：`npm run dev --workspace …` 再叠一层 npm 参数解析，`-- --port` 到不了 vite。
   * 这条断言把坏形制钉死在案面上——**改回去就会红**，而不是等下一个人在错的端口上排查半小时。
   */
  const brokenForward = /^npm run dev\b.*--workspace/;
  assert.equal(
    brokenForward.test(pkg.scripts["dev:overlay"]),
    false,
    `dev:overlay 又回到 npm→npm 转发：${pkg.scripts["dev:overlay"]}（参数转发是坏的，见 README 已知限制）`,
  );
  // 反证（谓词不恒真）：被替换掉的旧字面必须确实被上面那条判为坏
  assert.equal(brokenForward.test("npm run dev --workspace @soforge/live-layout-overlay"), true);
  // 网关入口的现语义（DEC-43）：start:gateway 必须带 --serve，否则「起起来了」是假成功
  assert.match(
    pkg.scripts["start:gateway"],
    /--serve/,
    "start:gateway 丢了 --serve = 回到只打印状态的假成功",
  );
});

test("dev 账本不落仓库：pidfile 路径必须在系统临时目录外（工作区洁净纪律）", () => {
  const p = devStatePath("/tmp/x").replace(/\\/g, "/");
  assert.equal(p, "/tmp/x/live-layout-dev/state.json", "账本路径形制变了，stop 会找不到账本");
  const real = devStatePath().replace(/\\/g, "/");
  assert.equal(
    real.startsWith(REPO_POSIX + "/"),
    false,
    `dev 账本写进了仓库 ${real}：会脏工作区，且别的会话在同一棵树上提交`,
  );
  assert.match(real, /state\.json$/);
  // 反证：同一谓词在仓库内路径上必须判为越界
  assert.equal(`${REPO_POSIX}/dev-state.json`.startsWith(REPO_POSIX + "/"), true);
});

// ---------------------------------------------------------------- 参数转发

test("参数转发：--dev-port / --gateway-port / --source 逐字抵达子进程 argv", () => {
  const a = splitArgs(["--dev-port", "5174", "--gateway-port", "5311", "--source", "stub"]);
  assert.equal(a.devPort, 5174);
  assert.equal(a.gatewayPort, 5311);
  assert.equal(a.source, "stub");
  assert.deepEqual(viteServeArgs({ host: "127.0.0.1", port: 5174 }), [
    "--host",
    "127.0.0.1",
    "--port",
    "5174",
    "--strictPort",
  ]);
  assert.deepEqual(gatewayServeArgs({ port: 5311, source: "stub" }), [
    "--serve",
    "--port",
    "5311",
    "--source",
    "stub",
  ]);
  // argv 首位必须是旗标：vite 的位置参数是**项目 root**，把路径或端口塞在首位就是旧缺陷的形制
  assert.ok(
    viteServeArgs({ host: "127.0.0.1", port: 5174 })[0].startsWith("-"),
    "argv 首位不是旗标",
  );
  assert.equal(
    viteServeArgs({ host: "127.0.0.1", port: 5174 }).some((x) => /apps|overlay/.test(x)),
    false,
    "argv 里混进了项目路径——root 应由 cwd 决定，写成位置参数正是「端口被当成 root」的同一形制",
  );
  assert.deepEqual(
    gatewayServeArgs({}),
    ["--serve"],
    "没给覆盖值时要沿用配置里的端口，不能塞 --port undefined",
  );
});

test("参数转发反例：裸位置参数、缺值、未知旗标、--host 一律响（旧缺陷的三种绕过）", () => {
  const throwsDevUsage = (argv, why) =>
    assert.throws(
      () => splitArgs(argv),
      (e) => e instanceof DevUsageError,
      why,
    );
  // ① 裸数字：旧行为是 vite 拿它当 root，服务仍落默认端口——静默失败
  throwsDevUsage(["5174"], "裸位置参数没被拒：它会被 vite 当成项目 root");
  throwsDevUsage(["--dev-port", "5174", "5311"], "尾部裸数字没被拒");
  // ② 缺值 / 未知旗标：静默忽略等于用户以为传了
  throwsDevUsage(["--port"], "--port 缺值没被拒");
  throwsDevUsage(["--nope", "1"], "未知旗标被静默忽略了");
  // ③ --host：dev 只按共享端口表绑环回（DEC-18），放开就等于把网关的非环回拒变成静默换绑
  throwsDevUsage(["--host", "0.0.0.0"], "--host 没被拒：dev 必须只绑 LOOPBACK_HOST（DEC-18）");
  throwsDevUsage(["--source", "weird"], "--source 的取值集合没生效");
  // 端口值本身也要拦（字符串 0 / 越界 / 非数字都不能变成子进程 argv）
  throwsDevUsage(["--dev-port", "0"], "端口 0 没被拒");
  throwsDevUsage(["--dev-port", "70000"], "端口越界没被拒");
  throwsDevUsage(["--dev-port", "abc"], "非数字端口没被拒");
  throwsDevUsage(["--dev-port", "5174", "--gateway-port", "5174"], "dev 与网关同端口没被拒");
  // 对照臂：合法输入不误伤，且 --no-gateway / --help 走的是开关支路
  const ok = splitArgs([]);
  assert.deepEqual(
    {
      devPort: ok.devPort,
      gatewayPort: ok.gatewayPort,
      source: ok.source,
      noGateway: ok.noGateway,
    },
    { devPort: undefined, gatewayPort: undefined, source: undefined, noGateway: false },
  );
  assert.equal(splitArgs(["--no-gateway"]).noGateway, true);
  assert.equal(
    splitArgs(["--port", "5174"]).devPort,
    5174,
    "--port 应当等价于 --dev-port（文档用的就是这个写法）",
  );
});

// ---------------------------------------------------------------- 横幅地址同源

test("横幅地址与 vite input 表同源：五枚入口、不带 /apps/overlay 前缀（T-4.4 / DEC-44 / DEC-61）", () => {
  const entries = parseOverlayEntries(runnerText("apps/overlay/vite.config.ts"));
  assert.deepEqual(
    entries.map((e) => e.key),
    ["index", "probe", "ops", "preview", "editor"],
    "入口表键集变了：横幅会少一行，用户照抄就抄不到（ops 是第三枚实体入口，DEC-44；preview/editor 是 DEC-61 的主题预览与编辑器）",
  );
  const urls = overlayUrls({ host: "127.0.0.1", port: 5173, entries });
  assert.ok(urls.length >= 5, `只算出 ${urls.length} 条入口地址`);
  for (const u of urls) {
    assert.equal(
      u.url,
      `http://127.0.0.1:5173/${u.file}`,
      `${u.key} 的地址不是「dev server 根 + 入口文件名」`,
    );
    assert.equal(
      u.url.includes("/apps/overlay/"),
      false,
      `${u.url} 带上了仓库根前缀——那是 root=仓根的错绑法，实测 404`,
    );
  }
  // 反证：提取谓词对换了形制的声明必须报，而不是回空表让横幅静默少行
  assert.throws(
    () => parseOverlayEntries('        rollupOptions: { input: { index: "index.html" } },'),
    (e) => e instanceof DevUsageError,
    "同行内联对象应当判为形制过期（谓词只认行首的 input 声明），不该静默给出「少一枚入口」的横幅",
  );
  assert.throws(
    () => parseOverlayEntries("export default {}"),
    (e) => e instanceof DevUsageError,
    "提取不到 input 却静默返回空表",
  );
  assert.throws(
    () => parseOverlayEntries('  input: { index: "index.txt", probe: "probe.txt" }'),
    (e) => e instanceof DevUsageError,
    "input 里没有任何 .html 入口时应报，不该产出一条打不开的地址",
  );
});

test("runner 不写死端口表的值：端口只能来自 ports.ts（T-4.4「不得各写一份」）", () => {
  // 端口集现读自 packages/shared/src/ports.ts（源文件在，任何机器都跑得动；不依赖 dist）
  const portsSrc = readFileSync(join(ROOT, "packages/shared", "src", "ports.ts"), "utf8");
  const map = Object.fromEntries(
    [...portsSrc.matchAll(/^[ \t]*([A-Za-z][\w$]*):\s*(\d{2,5}),/gm)].map((m) => [m[1], m[2]]),
  );
  assert.ok(
    map.gateway && map.devServer,
    `ports.ts 的 DEFAULT_PORTS 换了形制，现读键=${Object.keys(map).join(",")}`,
  );
  // 正面：起服务的两枚 runner 必须引用共享端口表（丢了它，横幅地址就成了另一份来源）
  for (const rel of ["scripts/dev.mjs", "scripts/lib/dev.mjs"]) {
    assert.match(runnerText(rel), /DEFAULT_PORTS|LOOPBACK_HOST/, `${rel} 不再引用共享端口表`);
  }
  // 负面：runner 面上不得出现端口表里的值（写死就等于第二份表；只禁这些值，超时数一类不误伤）
  const scanned = [
    "scripts/dev.mjs",
    "scripts/stop.mjs",
    "scripts/lib/dev.mjs",
    "scripts/lib/proc.mjs",
  ];
  const BARE = (value) => new RegExp(`(^|[^\\w.])${value}([^\\w.]|$)`);
  const offenders = [];
  for (const rel of scanned) {
    runnerText(rel)
      .split(/\r?\n/)
      .forEach((line, i) => {
        for (const key of Object.keys(map)) {
          if (BARE(map[key]).test(line)) offenders.push(`${rel}:${i + 1} 写死了 ${key} 的值`);
        }
      });
  }
  assert.deepEqual(offenders, [], offenders.join(" | "));
  // 反证：同一谓词确实抓得住「把默认端口写进 runner」这种改法
  assert.equal(
    BARE(map.devServer).test(`const port = ${map.devServer};`),
    true,
    "谓词失效：写死端口也不会红",
  );
  // 夹具说明：本文件里的端口号是**夹具**，不在扫描面内——把夹具也禁掉就测不出「横幅串从哪来」，
  // 而 T-4.4 明文要拦的正是第二份端口表；非端口数字（如超时 5000）同样不受此闸约束。
});

// ---------------------------------------------------------------- 网关横幅逐字搬运

test("网关横幅逐字取用：ws 只有一个 /ws 尾段，散文里的 ws: 不算横幅（AC-A-56 第 ② 步）", () => {
  const host = "127.0.0.1";
  const port = 5310;
  const wsUrl = `ws://${host}:${port}/ws`;
  const real = [
    "gateway · 已启动",
    `  ws:     ${wsUrl}`,
    `  status: http://${host}:${port}/status`,
    `  logs:   http://${host}:${port}/logs/export`,
    `  source: stub`,
  ].join("\n");
  const got = parseGatewayBanner(real);
  assert.ok(got, "真横幅形制提取不到，dev 的照抄区就会是空的");
  assert.equal(got.ws, wsUrl, "ws 值被改写或截断，照抄必然连不上");
  assert.equal(
    (got.ws.match(/\/ws/g) ?? []).length,
    1,
    "ws 串里有两枚 /ws —— 那就是横幅自己又拼了一次路径",
  );
  assert.match(got.status, /\/status$/);
  // 反证 ①：双拼形制必须被同一条尾段计数判红
  assert.equal((`${wsUrl}/ws`.match(/\/ws/g) ?? []).length, 2);
  // 反证 ②：散文里出现键名不算横幅（行首锚）
  assert.equal(
    parseGatewayBanner("见 ws: 说明与 status: 约定"),
    null,
    "散文被当成了横幅，照抄区会打出编造地址",
  );
  // 反证 ③：只有键名没有值（横幅被换行截断的产物）不该产出半截地址
  assert.equal(parseGatewayBanner("  ws:   \n  status:   "), null, "空值被当成了横幅值");
});

// ---------------------------------------------------------------- 换端口的代价提示

test("换端口不许静默：非白名单源必须点名 config.apply 帧级拒（AC-A-54 实测的形制）", () => {
  const origins = ["http://127.0.0.1:5173", "http://127.0.0.1:5310"];
  assert.deepEqual(
    originMismatchNotice({ host: "127.0.0.1", port: 5173, configOrigins: origins }),
    [],
    "默认源不该啰嗦——恒真的提示会让人忽略它",
  );
  const warn = originMismatchNotice({ host: "127.0.0.1", port: 5174, configOrigins: origins }).join(
    "\n",
  );
  assert.match(warn, /白名单/, "换端口没点名来源白名单");
  assert.match(warn, /帧级拒/, "没写清后果：非名单源是帧级拒且连接不断，不是校验失败");
  assert.match(warn, /5174/, "提示里没有当前实际端口，用户无从对照");
  // /status 现读失败（空清单）也不能静默放行
  const empty = originMismatchNotice({ host: "127.0.0.1", port: 5174, configOrigins: [] }).join(
    "\n",
  );
  assert.ok(empty.length > 0, "白名单读成空就当作没问题——那是最坏的一种静默");
  assert.match(empty, /空/);
});

// ---------------------------------------------------------------- 占用播报配对

/**
 * 本批实跑 `npm run stop` 第一次就打出「端口 5173 被占（**undefined**）」：`probePorts` 只回
 * `{port, host, free}`，角色是脚本侧语义，配对漏了就静默打在面上。占用播报是这条命令唯一的产出，
 * 出现 `undefined` 等于让用户怀疑整段读数，所以配对抽成纯函数并钉住三条：只留占用者、表内带角色、
 * 表外给兜底名。
 */
test("占用播报带角色：只留占用者、表内取角色、表外兜底，面上不得出现 undefined", () => {
  const wanted = [
    { port: 5173, host: "127.0.0.1", role: "Vite dev server" },
    { port: 5310, host: "127.0.0.1", role: "网关 WS" },
  ];
  const occ = occupiedWithRole(wanted, [
    { port: 5173, host: "127.0.0.1", free: false },
    { port: 5310, host: "127.0.0.1", free: true },
    { port: 6379, host: "127.0.0.1", free: false },
  ]);
  assert.deepEqual(
    occ.map((o) => o.port),
    [5173, 6379],
    "空闲端口进了占用清单，或占用端口被吞了（那 dev 会以为端口空着就起服务）",
  );
  assert.equal(occ[0].role, "Vite dev server");
  assert.equal(occ[1].role, "未命名服务", "角色表外的端口要兜底名，不能打成 undefined");
  assert.equal(
    occ.some((o) => /undefined|null/.test(String(o.role))),
    false,
    `播报里出现了占位符：${occ.map((o) => o.role).join(",")}`,
  );
  // 反证：谓词不恒真——全空闲时必须是空清单（否则 dev 会在空闲端口上报「被占」）
  assert.deepEqual(
    occupiedWithRole(
      wanted,
      wanted.map((w) => ({ ...w, free: true })),
    ),
    [],
  );
});

// ---------------------------------------------------------------- 收尾指纹比对

/**
 * 这条判据是被**实跑臂第一次就撞出来**的：Windows 上 `Win3_Process.CommandLine` 回的是反斜杠
 * 路径（`D:\repo\dist\gateway\main.js`），账本里的指纹却是正斜杠字面。旧写法 `cmd.includes(指纹)`
 * 于是把自己刚起的网关读成「别人的进程」，stop 拒绝收尾——那正是本棒要防的误杀纪律**过头**成了
 * 漏收尾。所以判据两侧都钉：分隔符归一必须生效（否则红），无关命令行必须仍不匹配（否则归一
 * 被写成恒真也红）。
 */
test("stop 的指纹比对分隔符无关：反斜杠 CommandLine 匹配正斜杠指纹，无关命令行仍不匹配", () => {
  const gw = pidFingerprint("gateway");
  const ov = pidFingerprint("overlay");
  assert.equal(gw, "dist/gateway/main.js", "网关指纹形制变了——账本与复核会各按一份");
  const winCmd = `"C:\\Program Files\\nodejs\\node.exe" D:\\repo\\dist\\gateway\\main.js --serve --port 49381`;
  assert.equal(
    commandMatchesFingerprint(winCmd, gw),
    true,
    "Windows 反斜杠命令行没匹配上正斜杠指纹：stop 会拒绝收尾自己起的网关",
  );
  assert.equal(
    commandMatchesFingerprint(winCmd.toLowerCase(), gw),
    true,
    "大小写差异不该让指纹失效",
  );
  assert.equal(
    commandMatchesFingerprint(`node D:/repo/${gw} --serve`, gw),
    true,
    "正斜杠形制本该直接匹配",
  );
  // 反证（谓词不恒真）：归一之后仍要拒掉无关进程——那才是「防 PID 复用误杀」的本职
  assert.equal(
    commandMatchesFingerprint("C:\\Windows\\System32\\svchost.exe -k netsvcs", gw),
    false,
    "无关命令行被当成了本仓网关",
  );
  assert.equal(
    commandMatchesFingerprint(`"node.exe" D:\\repo\\node_modules\\vite\\bin\\vite.js`, gw),
    false,
    "dev server 被当成了网关",
  );
  assert.equal(
    commandMatchesFingerprint("D:\\repo\\node_modules\\vite\\bin\\vite.js --host 127.0.0.1", ov),
    true,
  );
  // 退化输入一律不匹配，不能让空串「包含」在任何指纹里
  assert.equal(commandMatchesFingerprint("", gw), false);
  assert.equal(commandMatchesFingerprint(null, gw), false);
  assert.equal(
    commandMatchesFingerprint(winCmd, ""),
    false,
    "空指纹应当判不匹配，否则任何进程都能被收尾",
  );
  // 反证：旧写法在**同一对输入**上必红——这条就是本批修掉的缺陷
  assert.equal(winCmd.includes(gw), false, "旧谓词已不成立，说明归一臂失去意义");
});

// ---------------------------------------------------------------- 实跑：CLI 面（不起服务）

test("dev 的 CLI 面：--help 退 0，裸位置参数退非 0 且给可执行建议", () => {
  const help = spawnSync(process.execPath, [join(ROOT, "scripts/dev.mjs"), "--help"], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(
    help.status,
    0,
    `--help 应 rc=0，实得 ${help.status}：${help.stderr?.slice(0, 200)}`,
  );
  assert.match(help.stdout, /--dev-port/);
  assert.match(help.stdout, /npm run stop/);
  const bad = spawnSync(process.execPath, [join(ROOT, "scripts/dev.mjs"), "5174"], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.notEqual(bad.status, 0, "裸位置参数竟然被接受了（旧缺陷复活）");
  assert.match(bad.stdout, /位置参数/);
  assert.match(bad.stdout, /--dev-port/, "报错没给正确写法，就不算可执行报错");
  assert.equal(bad.stdout.includes("照抄区"), false, "参数没通过却已经起了服务——预检顺序被改坏了");
});

// ---------------------------------------------------------------- 实跑：起服务 + 照抄 + 收尾

test("实跑：一条 dev 起两条进程，照抄区每串都可达，ws 与网关横幅字面相同，stop 释放端口", async () => {
  const devPort = await freePort();
  const gatewayPort = await freePort();
  const statePath = devStatePath();
  clearState(statePath);
  const host = "127.0.0.1";
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "scripts/dev.mjs"),
      "--dev-port",
      String(devPort),
      "--gateway-port",
      String(gatewayPort),
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  child.stdout.on("data", (b) => {
    out += b.toString("utf8");
  });
  child.stderr.on("data", (b) => {
    out += b.toString("utf8");
  });
  let stopRun = null;
  try {
    const ready = await waitFor(
      () =>
        out.includes("两条进程的输出会接在这里") ? true : child.exitCode !== null ? "dead" : null,
      90000,
      300,
    );
    assert.notEqual(ready, "dead", `dev 提前退出 rc=${child.exitCode}\n${out.slice(-1500)}`);
    assert.ok(ready, `90s 内没打完照抄区\n${out.slice(-1500)}`);
    assert.ok(existsSync(statePath), "dev 起来了却没写账本 —— stop 就无从按账本收尾");

    // 照抄区里的每一条可抄串都当场量一次：横幅不许出现「打不开的地址」。
    // 只量**本端口对**上的地址——/status 现读的白名单源里带着默认端口，那枚端口上本机可能
    // 另有别人的服务，拿它当被测量会把环境项读成回归。
    const copyLines = out.split(/\r?\n/).filter((l) => /[✓✗]/.test(l) && /:\/\//.test(l));
    assert.ok(
      copyLines.length >= 5,
      `照抄区只有 ${copyLines.length} 行可抄地址，少于三入口 + ws + status`,
    );
    const portAlt = `${devPort}|${gatewayPort}`;
    // 终止符必须含引号：网关的 pino JSON 行也接在这片输出里，只断空白会把 `"status":"http://…",`
    // 后面的字段一起吃进来（实跑臂第一次就栽在这里，量出一枚不存在的地址）
    const STOP = "[^\\s）)\"'，,]";
    const httpUrls = [
      ...new Set(
        out.match(new RegExp(`https?://127\\.0\\.0\\.1:(?:${portAlt})/${STOP}*`, "g")) ?? [],
      ),
    ];
    const wsUrls = [
      ...new Set(out.match(new RegExp(`ws://127\\.0\\.0\\.1:${gatewayPort}/${STOP}*`, "g")) ?? []),
    ];
    assert.ok(
      httpUrls.length >= 4,
      `只提取到 ${httpUrls.length} 枚本端口对上的 http 地址，覆盖面不对`,
    );
    for (const u of httpUrls) {
      const res = await fetch(u);
      assert.ok(
        res.status >= 200 && res.status < 400,
        `横幅里的 ${u} 实际返回 ${res.status} —— 照抄会抄到打不开的地址`,
      );
    }
    // 「照抄」而非「另算」：dev 会把网关自带横幅原文也接在同一段输出尾部，只比全文会被横幅**自己**
    // 满足（注入 `${banner.ws}/ws` 后仍绿），所以两条都要：抄落点有一枚 ws，且整段输出的 ws 只有这一形制。
    const bannerWs = parseGatewayBanner(out);
    assert.ok(bannerWs?.ws, "输出里没有网关自带横幅的 ws: 行，无从比对逐字相等");
    const copyWs = [
      ...new Set(
        copyLines.flatMap(
          (l) => l.match(new RegExp(`ws://127\\.0\\.0\\.1:${gatewayPort}/${STOP}*`, "g")) ?? [],
        ),
      ),
    ];
    assert.ok(copyWs.length >= 1, "照抄区里没有 ws 地址，AC-A-56 第 ② 步无从抄起");
    assert.deepEqual(
      copyWs,
      [bannerWs.ws],
      `照抄区的 ws 与网关横幅的 ws: 不逐字相同（另拼了一份路径尾段？）：${copyWs.join(" / ")}`,
    );
    assert.deepEqual(
      wsUrls,
      [bannerWs.ws],
      `输出里出现了别形的 ws 地址，照抄者无从判断抄哪一枚：${wsUrls.join(" / ")}`,
    );
    assert.equal((bannerWs.ws.match(/\/ws/g) ?? []).length, 1, "ws 串里出现了两枚 /ws 尾段");
    assert.match(out, /白名单|来源/, "换端口时没点名 config.apply 来源白名单的代价");

    // 收尾交给 stop（另起终端的同一条命令），dev 自己应当随子进程退出
    stopRun = spawnSync(process.execPath, [join(ROOT, "scripts/stop.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000,
    });
    assert.equal(
      stopRun.status,
      0,
      `stop 应 rc=0，实得 ${stopRun.status}\n${stopRun.stdout?.slice(-1200)}`,
    );
    assert.match(stopRun.stdout, /已释放/);
    assert.equal(
      existsSync(statePath),
      false,
      "stop 跑完账本还在：下一次 dev 会被「已有一组 dev 在跑」挡住",
    );
    for (const p of await Promise.all([probePort(devPort, host), probePort(gatewayPort, host)])) {
      assert.ok(p.free, `端口 ${p.port} 收尾后仍在监听（stop 说释放了，实测没有）`);
    }
  } finally {
    if (child.exitCode === null) killTree(child.pid, { force: true });
    clearState(statePath);
  }
});

test("stop 的归属复核：账本里指纹不符的 PID 一律不动手（防 PID 复用误杀别人的进程）", async () => {
  // 造一枚「活着但命令行不含 vite」的进程，按 dev 账本的形制登记成 overlay 条目
  const decoy = spawn(process.execPath, ["-e", "setTimeout(function(){}, 2 * 60 * 1000);"], {
    cwd: ROOT,
    stdio: "ignore",
  });
  const idlePort = await freePort();
  const statePath = devStatePath();
  try {
    writeState(statePath, {
      version: 1,
      host: "127.0.0.1",
      startedAt: "fixture",
      procs: [
        { kind: "overlay", pid: decoy.pid, port: idlePort, fingerprint: pidFingerprint("overlay") },
      ],
    });
    const r = spawnSync(process.execPath, [join(ROOT, "scripts/stop.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60000,
    });
    assert.match(
      r.stdout,
      /拒绝动手|命令行不含/,
      `指纹不符却仍然执行了结束：${r.stdout.slice(0, 400)}`,
    );
    assert.equal(r.stdout.includes("→ 已结束"), false, "对指纹不符的 PID 下手了");
    assert.notEqual(r.status, 0, "没结束任何进程却 rc=0 —— 会被读成「已收尾」");
    // 对照臂：该进程此刻仍活着，才证明是 stop 收手而不是它自己没了
    const alive = spawnSync(
      process.execPath,
      ["-e", "process.kill(process.argv[1], 0); console.log('alive');", String(decoy.pid)],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(
      alive.stdout.trim(),
      "alive",
      "对照臂的进程在 stop 之前就已经没了，这条判据没成立",
    );
  } finally {
    if (decoy.exitCode === null) killTree(decoy.pid, { force: true });
    clearState(statePath);
  }
});

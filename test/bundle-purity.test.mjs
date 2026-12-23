/**
 * DEFECT 2 —— 浏览器产物纯净性（DEC-14 被拒③ / REQ-21 / REQ-30 / AC-A-03 / AC-A-25）
 *
 * 观众可见层的产物里只该有「渲染要用的东西」。仓库扫描规则表、配置校验器、密钥引用机制
 * 一旦被 `apps/live` 打包进去，就同时发生两件事：
 *   1. 产物里出现被禁关键词本身（负向规则要表达「禁用 xxx」就必须写出 xxx）；
 *   2. `scripts/lint.mjs` 扫到自己被序列化进产物的规则定义 —— 自污染，
 *      于是那条规则只能靠删掉自己的定义才过，等于不是规则（DEFECT 1）。
 *
 * 修法是把 `@soforge/live-layout-shared` 的主入口收窄成**浏览器入口**，Node 侧走 `/server`、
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
import { SCAN_RULES, lineMatches, looksLikeRealValue } from "@soforge/live-layout-shared/dev";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OVERLAY_DIR = join(REPO_ROOT, "apps", "live");
const STAGE_DIR = join(REPO_ROOT, "packages", "stage");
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
  const dirs = [
    join(OVERLAY_DIR, "src"),
    join(STAGE_DIR, "src"),
    join(REPO_ROOT, "packages", "shared", "src"),
  ];
  const loose = [
    join(OVERLAY_DIR, "index.html"),
    // 每枚 HTML 入口都要算进手写面：只列主页时，单独改 probe.html / ops.html / preview.html /
    // editor.html 不会让「产物过期」这条判据响（mtime 全都比产物旧），新鲜性检查会放过一份旧产物。
    join(OVERLAY_DIR, "probe.html"),
    join(OVERLAY_DIR, "ops.html"),
    join(OVERLAY_DIR, "preview.html"),
    join(OVERLAY_DIR, "editor.html"),
    join(OVERLAY_DIR, "vite.config.ts"),
    join(STAGE_DIR, "package.json"),
    join(STAGE_DIR, "tsconfig.json"),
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
 * 典型案例就是注入位：P1 起它住在 `packages/stage/src/vite/gateway-inject.ts`，vite 配置经
 * `@soforge/live-layout-stage/` 包 specifier 引用（P0 之前它在 `OVERLAY_DIR` 根、是相对 import）。
 * 清单不写死文件名，而是从 `vite.config.ts` 现读相对 import 与 stage 包 specifier ——
 * 新增配置侧模块会自动进来。
 * 判据改写（旧 → 新）：旧版只认 `from "./…"`；P1 起 vite 配置改走包 specifier，谓词同步认
 * `@soforge/live-layout-stage/<src 相对路径>`，反例臂随之从 `["./gateway-inject.ts"]` 改为
 * `["@soforge/live-layout-stage/vite/gateway-inject.ts"]`。
 */
test("新鲜性判定的手写面覆盖 vite 的源码 import（相对 + stage 包 specifier，改注入源必须判过期）", () => {
  const config = readFileSync(join(OVERLAY_DIR, "vite.config.ts"), "utf8");
  const STAGE_SPEC = "@soforge/live-layout-stage/";
  const specs = [...config.matchAll(/from\s+"([^"]+)"/g)]
    .map((m) => m[1])
    .filter((s) => s.startsWith(".") || s.startsWith(STAGE_SPEC));
  assert.ok(
    specs.length >= 1,
    `vite.config.ts 里读不出源码 import（形制变了？实得 ${specs.length} 条）`,
  );
  const resolveSpec = (spec) =>
    spec.startsWith(STAGE_SPEC)
      ? resolve(STAGE_DIR, "src", spec.slice(STAGE_SPEC.length))
      : resolve(OVERLAY_DIR, spec);
  const covers = (list) => new Set(list.map((f) => resolve(f)));
  const faces = covers(sourceSurfaces());
  const missed = specs.filter((spec) => !faces.has(resolveSpec(spec)));
  assert.deepEqual(
    missed,
    [],
    `这些 vite 配置源不在手写面清单里，改它们不会触发重编判定：${missed.join(", ")}`,
  );
  // 反例臂（谓词不恒真）：把注入源从清单里显式撤掉，同一条谓词必须点名且只点名它
  const stripped = covers(sourceSurfaces().filter((f) => !f.endsWith("gateway-inject.ts")));
  const caught = specs.filter((spec) => !stripped.has(resolveSpec(spec)));
  assert.deepEqual(
    caught,
    ["@soforge/live-layout-stage/vite/gateway-inject.ts"],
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
 * F-2 · **值形制**审计（房间号 / 密钥字段 / 高熵串三族）——把源面那套形制判据搬到产物字节上。
 *
 * 补的正是上面那条禁集判据读不到的那一维：它按**具名 token** 扫产物，形制值一句都咬不住——往
 * `dist/overlay` 注一枚七位数字或一串 32 字符的随机串，本文件其余判据全绿、`node scripts/lint.mjs`
 * 10 条检查也全过。成因不在 lint 的谓词，而在扫描面：`scripts/lib/repo.mjs` 的 `isBuildOutput`
 * 把 `dist/` 整片排除在规则面外（那是防「规则扫到自己被内联进产物」的自污染，不是给产物开的口子），
 * 于是即便 `room-id-literal` / `secret-shaped-literal` 声明了 `dist` 档，仓库级 lint 也跑不到产物；
 * `high-entropy-token` 连 `dist` 档都没声明。而 docs/04 的 AC-A-01 方法行写的是「对全仓（含
 * `dist/`）扫描房间号与身份码形态的字面量」，T-4.2 的产出也含产物侧的密钥 / 房间号字面量审计
 * ⇒ **这是要求未落，不是设计豁免**。
 *
 * 三条纪律：
 *  1. **谓词一个字符都不改**：规则对象与 `looksLikeRealValue` / `lineMatches` 全取自
 *     `@soforge/live-layout-shared/dev`（同一张 `SCAN_RULES`）。掩码扫描取到的值还要与 `lineMatches`
 *     逐条对表，分叉即红——防止这里偷偷换一套更宽的判据，把「闸门加严」写成「闸门搬家」。
 *  2. 三族按 **rule id** 现取，不按 `scopes.includes("dist")` 取：`high-entropy-token` 没声明
 *     dist 档（那处缺口正是本判据要堵的），按档取会静默少一族；改名 / 删条由 `valueShapeRules()`
 *     的对表拦住，不让审计面悄悄变空。
 *  3. 偏移用**等长掩码**算：`strip` 掉的色值按同长度填空格，报出来的偏移才等于产物里的真实偏移
 *     （源面 `lineMatches` 替换成一个空格、只取文本不取位置，所以两者取值必须一致——见第 1 条）。
 *
 * 覆盖边界（现读，别把这条审计读成「产物面都扫到了」）：本审计只扫根 `dist/overlay`。AC-A-01 要求
 * 的产物面有**三处**（另有 `dist/gateway`、`packages/shared/dist` 原地未搬），那两面今日未接进来——
 * 接的时候要把 `.map` 摘出去：2026-12-16 现读同一套谓词跑 `dist/gateway` 64 件 / `packages/shared/dist`
 * 60 件都是 0 命中，但那 60 件里有 30 份 source map，其 `mappings` 是长串 base64 VLQ，字符类与
 * `high-entropy-token` 重叠（形制上迟早会误报）。本文件扫的 overlay 产物 `sourcemap: false`，没有这一维。
 */
const VALUE_SHAPE_RULE_IDS = ["room-id-literal", "secret-shaped-literal", "high-entropy-token"];

/** 规则表改名 / 删条会让这条审计静默变成空扫，先按 id 与 SCAN_RULES 对表 */
function valueShapeRules() {
  const missing = VALUE_SHAPE_RULE_IDS.filter((id) => !SCAN_RULES.some((r) => r.id === id));
  assert.deepEqual(
    missing,
    [],
    `这些值形制规则已不在 SCAN_RULES 里（产物审计会被静默缩小）：${missing.join(", ")}`,
  );
  return VALUE_SHAPE_RULE_IDS.map((id) => SCAN_RULES.find((r) => r.id === id));
}

/**
 * 单文件扫描，返回 [{ ruleId, rel, at, valueAt, line, col, value }]。
 * `at` = 整条命中起点、`valueAt` = 命中值起点，口径都是**该文件 utf8 解码后的字符偏移**
 * （minified 产物基本是一行，故同时给 line / col 以便跳位置）。
 */
function shapeHitsInText(rule, text, rel) {
  const re = new RegExp(rule.pattern.source, rule.pattern.flags);
  const strip = rule.strip ? new RegExp(rule.strip.source, "g") : null;
  const out = [];
  let lineStart = 0;
  text.split("\n").forEach((line, index) => {
    const masked = strip ? line.replace(strip, (m) => " ".repeat(m.length)) : line;
    for (const m of masked.matchAll(re)) {
      const value = m[1] ?? m[2] ?? m[3] ?? m[0];
      if (rule.requiresRealValue && !looksLikeRealValue(value)) continue;
      const valueAt = masked.indexOf(value, m.index);
      out.push({
        ruleId: rule.id,
        rel,
        at: lineStart + m.index,
        valueAt: valueAt < 0 ? null : lineStart + valueAt,
        line: index + 1,
        col: m.index + 1,
        value,
      });
    }
    lineStart += line.length + 1;
  });
  return out;
}

function shapeHits(list) {
  const rules = valueShapeRules();
  const hits = [];
  for (const artifact of list) {
    for (const rule of rules) hits.push(...shapeHitsInText(rule, artifact.text, artifact.rel));
  }
  return hits;
}

test("产物面按值形制扫描三族（房间号 / 密钥字段 / 高熵串）：现盘零命中，覆盖面与新鲜度带下限", () => {
  const built = artifacts();
  const count = (re) => built.filter((a) => re.test(a.rel)).length;
  // 「产物缺失 / 空目录不算绿」沿用上面那条下限手法：五枚 HTML 入口与 assets 的 JS / CSS 都要在场。
  // 数目掉下来是审计面被换掉，不是产物变干净了。
  assert.ok(
    count(/\.html$/) >= 5,
    `dist/overlay 只有 ${count(/\.html$/)} 枚 HTML 入口，先跑 npm run build`,
  );
  // JS / CSS 的下限取**结构最小值**（五枚入口各一块），不取现盘读数 9 / 5：vite 怎么拆 chunk
  // 是构建图细节，把它钉成下限会让一次合法的 chunk 合并变成假红。现盘是 9 块 JS + 5 块 CSS +
  // 5 枚 HTML（2026-12-22 现读，共 19 件、无 .map），总量由下面的字节下限兜住。
  assert.ok(count(/\.js$/) >= 5, `产物 JS 只有 ${count(/\.js$/)} 块，少于五枚入口`);
  assert.ok(
    count(/\.css$/) >= 3,
    `产物 CSS 只有 ${count(/\.css$/)} 块：色值面（strip 的输入）没进审计，零命中就没有意义`,
  );
  const bytes = built.reduce((n, a) => n + a.bytes, 0);
  assert.ok(bytes >= 20000, `产物总量 ${bytes} 字节，不像一次完整构建`);
  assert.ok(
    Math.min(...built.map((a) => a.mtime)) >= buildInfo.newestSource,
    "有源码比产物新 —— 值形制审计必须在重新构建之后判定",
  );
  // 同源锁：掩码扫描取到的值必须与源面谓词逐条相等（两侧都跑，分叉就红）
  for (const rule of valueShapeRules()) {
    for (const artifact of built) {
      const viaLine = [];
      for (const line of artifact.text.split("\n")) viaLine.push(...lineMatches(rule, line));
      assert.deepEqual(
        shapeHitsInText(rule, artifact.text, artifact.rel).map((h) => h.value),
        viaLine,
        `${rule.id} 在 ${artifact.rel} 上与 lineMatches 取值分叉：这条产物审计自己换了判据`,
      );
    }
  }
  const hits = shapeHits(built);
  assert.deepEqual(
    hits.map((h) => [h.ruleId, h.rel, h.valueAt ?? h.at, h.value]),
    [],
    `产物里量到 ${hits.length} 处值形制命中（[规则, 产物, 偏移, 命中串]）：${JSON.stringify(
      hits.slice(0, 8),
    )}`,
  );
});

test("值形制审计的尺子是准的：三族各注一枚形制值都咬得住，红句指得到产物与偏移", () => {
  const host = artifacts()
    .filter((a) => a.rel.endsWith(".js"))
    .sort((x, y) => y.bytes - x.bytes)[0];
  assert.ok(host && host.bytes > 1000, "找不到可当夹具的 JS 产物，这条判据就成了空断言");
  // 夹具值一律拼接：本文件在仓库 source 扫描面里，写死的六位以上数字会撞自家 room-id-literal，
  // 写全的长随机串会撞 high-entropy-token（下面那条分组夹具的注释是同一个理由）。
  const needles = {
    "room-id-literal": "7".repeat(7),
    "secret-shaped-literal": ["room", "Id"].join("") + "=" + "9".repeat(7),
    "high-entropy-token": ["a1B2", "C3d4"].join("").repeat(4),
  };
  // 切口落在**分号之后**：minified 产物里可能有 11 位以上的数字串（时间戳形制），把切口塞进
  // 那种串中间会劈出新的六位段，测到的就是夹具而不是谓词。
  const cut = host.text.indexOf(";", Math.floor(host.text.length / 2));
  assert.ok(cut > 0, `${host.rel} 里找不到分号切口，夹具无法安全落地`);
  for (const rule of valueShapeRules()) {
    const needle = needles[rule.id];
    assert.ok(needle, `${rule.id} 没有夹具值，反例臂是空跑`);
    // 对照臂（未注入必须零命中）：否则「注一枚就红」说明底下本来就是红的
    assert.deepEqual(
      shapeHitsInText(rule, host.text, host.rel),
      [],
      `${rule.id} 在未注入的产物上已有命中，上面那条零命中判据此刻本就是红的`,
    );
    const mutated = host.text.slice(0, cut + 1) + needle + ";" + host.text.slice(cut + 1);
    const hits = shapeHitsInText(rule, mutated, host.rel);
    assert.equal(
      hits.length,
      1,
      `${rule.id} 注入 ${JSON.stringify(needle)} 后量到 ${hits.length} 处（应为恰 1 处）：谓词或夹具失效`,
    );
    const at = hits[0].valueAt ?? hits[0].at;
    assert.equal(
      mutated.slice(at, at + hits[0].value.length),
      hits[0].value,
      `${rule.id} 报出的偏移 ${at} 指不到命中值`,
    );
    assert.equal(hits[0].rel, host.rel, "命中没带产物文件名，红句无法定位");
  }
});

/**
 * 产物 JS 的入口分组（三条预算的口径都从这里出）。
 *
 * 自 DEC-61 起产物有**五枚** HTML 入口（index / probe / ops / preview / editor），vite 的拆包
 * 也不再是「一个入口一块同名 chunk」：共享 chunk 会被多枚入口同时引用。因此分组按**产物引用图**
 * 算，不按文件名猜 —— 文件名既有 content hash 轮换，前缀也可能撞名（比如一块被主页引用的 chunk
 * 恰好叫 ops-*），按前缀归类会静默错账。
 *
 * 口径（写死在这里，免得下次读数时对不上）：
 * - 从 `dist/overlay/*.html` 现读每枚入口实际引用的 `/assets/*.js`（script 标签引用）；
 * - **播出面（onAir）** = 出现在主页 `index.html` 引用集里的一切 JS：主页入口 chunk 加上它必然
 *   加载的共享 chunk（现读盘**五块**：`index` + `client` + `metrics` + `geometry` + `letterbox`）。
 *   哪怕某块也被别的入口引用，只要主页加载就整块计入播出面，判定偏保守；
 * - **探针页（probe）** = 被 `probe.html` 引用且不在主页引用集里的 chunk（现读盘只有其入口
 *   `probe-*.js`）。它是调试工具、**不上屏**，单独一条预算（4096），不与播出面互相占用额度；
 * - **本机层（ops）** = 只被 `ops.html` 引用的 chunk（现读盘 `ops-*.js` 一块）。同样**不上屏**、
 *   不占播出面预算（T-2.1 / DEC-44）；本组**只记录读数、不设上限**——预算数值只能由用户拍板
 *   并附实测（见下面两条注释里的裁决记录），这里不预抬也不新立；
 * - **预览页（preview）与编辑器（editor）** = 各自只被其 HTML 引用的 chunk。预览 iframe 与编辑器
 *   同属本机工具面、不上屏（DEC-61），同样只记录不设上限；它们与上屏面共用的 chunk 已按第 2 条
 *   归入播出面；
 * - 被多枚非主页入口共同引用且主页不引用的 chunk 记 `sharedOffscreen`，没有入口引用的记
 *   `orphan` —— 两者都要求现盘为空（出现就说明拆包口径变了，要重新定分组）。
 * 分组谓词 `classifyJs` 单独成函数，反例臂在夹具引用图上逐条验证；三组预算都要求**分组非空**，
 * 否则「0 字节」会伪装成通过。
 */
const ENTRY_FACES = {
  index: "onAir",
  probe: "probe",
  ops: "ops",
  preview: "preview",
  editor: "editor",
};
const ENTRY_NAMES = Object.keys(ENTRY_FACES);

function artifactName(a) {
  return a.rel.slice(a.rel.lastIndexOf("/") + 1);
}

/** 从产物 HTML 现读「入口名 → 该页实际引用的 JS 文件名集」 */
function entryRefs(list = artifacts()) {
  const jsNames = new Set(list.filter((a) => a.rel.endsWith(".js")).map(artifactName));
  const refs = {};
  for (const entry of ENTRY_NAMES) {
    const html = list.find((a) => artifactName(a) === `${entry}.html`);
    refs[entry] = new Set();
    if (!html) continue;
    for (const m of html.text.matchAll(/\/assets\/([A-Za-z0-9_.-]+\.js)\b/g)) {
      if (jsNames.has(m[1])) refs[entry].add(m[1]);
    }
  }
  return refs;
}

/** 分组谓词单独成函数：反例臂要能在不碰产物的前提下证明「归属跟着引用图走」 */
function classifyJs(rel, refs) {
  const name = artifactName({ rel });
  const owners = ENTRY_NAMES.filter((entry) => refs[entry]?.has(name));
  if (owners.includes("index")) return "onAir";
  if (owners.length === 1) return ENTRY_FACES[owners[0]];
  if (owners.length === 0) return "orphan";
  return "sharedOffscreen";
}

function jsChunks() {
  const list = artifacts();
  const refs = entryRefs(list);
  const js = list.filter((a) => a.rel.endsWith(".js"));
  const groups = {
    onAir: [],
    probe: [],
    ops: [],
    preview: [],
    editor: [],
    sharedOffscreen: [],
    orphan: [],
  };
  for (const chunk of js) {
    groups[classifyJs(chunk.rel, refs)].push(chunk);
  }
  const sum = (items) => items.reduce((acc, a) => acc + a.bytes, 0);
  return {
    refs,
    ...groups,
    onAirBytes: sum(groups.onAir),
    probeBytes: sum(groups.probe),
    opsBytes: sum(groups.ops),
    previewBytes: sum(groups.preview),
    editorBytes: sum(groups.editor),
    sharedOffscreenBytes: sum(groups.sharedOffscreen),
    orphanBytes: sum(groups.orphan),
  };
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
  //   自 DEC-48 起非播出入口单独成组、不再计入本条；自 DEC-61 起分组改按产物引用图
  //   （`classifyJs(rel, refs)`，见上方口径注释），五枚入口各归其组、共享 chunk 留在播出面。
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
  //   被内联」仍然失效**，防假绿只剩上面那条「浏览器产物里没有仓库扫描规则表 / 配置校验器 /
  //   密钥模块的痕迹」（禁集由 `SCAN_RULES` + `EXPLICIT_FORBIDDEN` 推导，另有下限断言防绕）与上面的 vendor /
  //   字面断言。要把 canary 推回能咬的位置，唯一正当路径是按实测把基线压到 ≤ 40960 − 2680 =
  //   **38280** 以下再重定，不是把上限压回去逼下一棒删功能代码（DEC-40 的原话在这里依旧成立）。
  // ── 2026-12-22 DEC-61 主题编辑器 / 经典分区模板 / 实时预览落地后的现读（同一口径，未抬上限）──
  //   播出面 **39337** 字节 = `index-*.js` 878（gzip 522）+ `metrics-*.js` 8385（gzip 3224）+
  //   `client-*.js` 8152（gzip 3145）+ `geometry-*.js` 969（gzip 480）+ `letterbox-*.js` 20953
  //   （gzip 7511）；gzip 合计 14882。分组归属以 `dist/overlay/index.html` 的 script 引用为准
  //   （该页只引这五块）—— 五枚入口的引用图见 `entryRefs()`；`preview.html` 引的是同一组共享
  //   chunk（同归播出面，偏保守），编辑器自带的校验器（`editor-*.js`）只被 `editor.html` 引用、
  //   不进播出面。新余量：40960 − 39337 = **1623 字节**（3.96%，严格小于上限）。
  //   **canary 重新咬住**：基线 39337 已高于 38280（= 40960 − 2680），把开发期模块 reintroduce
  //   回浏览器入口的量级（+2680 字节）会让 39337 + 2680 = 42017 越线 —— size 这条臂恢复了对
  //   「开发期模块被内联」的拦截能力，不再只靠禁止 token 一条线。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-65 视觉重制后的读数（DEC-66 补齐整屏底景前；现读见下条）──
  //   播出面 **38589** 字节 = `index-*.js` 878（gzip 522）+ `metrics-*.js` 8482（gzip 3305）+
  //   `client-*.js` 8152（gzip 3146）+ `geometry-*.js` 957（gzip 500）+ `letterbox-*.js` 20120
  //   （gzip 7469）；gzip 合计 14942。较 DEC-61 读数的 39337 少 748 字节（hud.ts 撤下旧 chrome
  //   SVG 拼装）；余量 40960 − 38589 = **2371 字节**（5.79%，严格小于上限）。
  //   **canary 仍咬住**：基线 38589 高于 38280（= 40960 − 2680），+2680 ⇒ 41269 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-66 cyber 整屏底景补齐后的现读（同一口径，未抬上限）──
  //   播出面 **39142** 字节 = `index-*.js` 878（gzip 521）+ `metrics-*.js` 8482（gzip 3305）+
  //   `client-*.js` 8152（gzip 3146）+ `geometry-*.js` 957（gzip 500）+ `letterbox-*.js` 20673
  //   （gzip 7592）；gzip 合计 15064。较 DEC-65 读数多 553 字节（compose.ts 底景 / 立绘组装 +
  //   stage.ts 结构键扩宽，增量全在 `letterbox-*.js` 共享 chunk）；余量 40960 − 39142 = **1818 字节**
  //   （4.44%，严格小于上限）。CSS 5 件共 45848（`letterbox-*.css` 25140 → 27304，+.lh-hud-bg /
  //   .lh-hud-decor 场景样式；其余四件不变），不影响本条上限判定（只计 JS）。
  //   **canary 仍咬住**：基线 39142 高于 38280（= 40960 − 2680），+2680 ⇒ 41822 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-67 cyber 主视窗透明镂空与边框后的现读（同一口径，未抬上限）──
  //   播出面 **40365** 字节 = `index-*.js` 878（gzip 522）+ `metrics-*.js` 8482（gzip 3305）+
  //   `client-*.js` 8152（gzip 3146）+ `geometry-*.js` 1116（gzip 576）+ `letterbox-*.js` 21737
  //   （gzip 7901）；gzip 合计 15450。较 DEC-66 读数多 1223 字节（geometry +159、letterbox +1064：
  //   主视窗几何 / clipPath / 边框组装 / `.lh-hud-scene`）；余量 40960 − 40365 = **595 字节**
  //   （1.45%，严格小于上限）。CSS 5 件共 46478（`letterbox-*.css` 27304 → 27934，+630；
  //   `.lh-hud-scene` 裁切与 `.lh-main-*` 样式，未新增 color-mix，仍 143 处），不影响本条上限判定（只计 JS）。
  //   **canary 仍咬住**：基线 40365 高于 38280（= 40960 − 2680），+2680 ⇒ 43045 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-68 切角收小 + 令牌 RGB 通道底景兼容后的现读（同一口径，未抬上限）──
  //   播出面 **40781** 字节 = `index-*.js` 878（gzip 524）+ `metrics-*.js` 8789（gzip 3492）+
  //   `client-*.js` 8152（gzip 3145）+ `geometry-*.js` 1164（gzip 602）+ `letterbox-*.js` 21798
  //   （gzip 7926）；gzip 合计 15689。较 DEC-67 读数多 416 字节（geometry +48、metrics +307、
  //   letterbox +61，client 不变）；余量 40960 − 40781 =
  //   **179 字节**（0.44%，严格小于上限）。CSS 5 件共 43786（editor 7226 / letterbox 25048 /
  //   metrics 2926 / ops 7418 / probe 1168；产物 `color-mix(` **0 处**，令牌通道
  //   `var(--lh-…-rgb)` 包装的 rgba **120 处**），不影响本条上限判定（只计 JS）。
  //   **canary 仍咬住**：基线 40781 高于 38280（= 40960 − 2680），+2680 ⇒ 43461 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-69 HUD 外框内距统一 40px 后的现读（同一口径，未抬上限）──
  //   播出面 **40887** 字节 = `index-*.js` 878（gzip 526）+ `metrics-*.js` 8869（gzip 3536）+
  //   `client-*.js` 8152（gzip 3146）+ `geometry-*.js` 1168（gzip 601）+ `letterbox-*.js` 21820
  //   （gzip 7945）；gzip 合计 15754。较 DEC-68 读数多 106 字节（metrics +80、geometry +4、
  //   letterbox +22，index / client 不变）；余量 40960 − 40887 = **73 字节**（0.18%，严格小于上限）。
  //   CSS 5 件共 43785（editor 7226 / letterbox 25048 / metrics 2925 / ops 7418 / probe 1168；
  //   产物 `color-mix(` **0 处**，令牌通道 `var(--lh-…-rgb)` 包装的 rgba **120 处**），
  //   不影响本条上限判定（只计 JS）。
  //   **canary 仍咬住**：基线 40887 高于 38280（= 40960 − 2680），+2680 ⇒ 43567 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-70 弹幕板块与标题条同顶对齐后的现读（同一口径，未抬上限）──
  //   播出面 **40881** 字节 = `index-*.js` 878（gzip 521）+ `metrics-*.js` 8863（gzip 3526）+
  //   `client-*.js` 8152（gzip 3145）+ `geometry-*.js` 1168（gzip 599）+ `letterbox-*.js` 21820
  //   （gzip 7938）；gzip 合计 15729。较 DEC-69 读数少 6 字节（metrics −6，其余不变）；
  //   余量 40960 − 40881 = **79 字节**（0.19%，严格小于上限）。
  //   CSS 5 件共 43784（editor 7226 / letterbox 25048 / metrics 2924 / ops 7418 / probe 1168；
  //   产物 `color-mix(` **0 处**，令牌通道 `var(--lh-…-rgb)` 包装的 rgba **120 处**），
  //   不影响本条上限判定（只计 JS）。
  //   **canary 仍咬住**：基线 40881 高于 38280（= 40960 − 2680），+2680 ⇒ 43561 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-71 底部 metrics 槽改消息滚动条后的现读（同一口径，未抬上限）──
  //   播出面 **40904** 字节 = `index-*.js` 878（gzip 524）+ `metrics-*.js` 8863（gzip 3526）+
  //   `client-*.js` 8152（gzip 3145）+ `geometry-*.js` 1168（gzip 599）+ `letterbox-*.js` 21843
  //   （gzip 7940）；gzip 合计 15734。较 DEC-70 读数多 23 字节（index +2、letterbox +23，其余不变）；
  //   余量 40960 − 40904 = **56 字节**（0.14%，严格小于上限）。
  //   CSS 5 件共 46007（editor 7226 / letterbox 27271 / metrics 2924 / ops 7418 / probe 1168；
  //   产物 `color-mix(` **0 处**，令牌通道 `var(--lh-…-rgb)` 包装的 rgba **129 处**），
  //   不影响本条上限判定（只计 JS）。
  //   **canary 仍咬住**：基线 40904 高于 38280（= 40960 − 2680），+2680 ⇒ 43584 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-72 外框外间距收至 2px、内容包络等比四边外扩后的现读（同一口径，未抬上限）──
  //   播出面 **40891** 字节 = `index-*.js` 878（gzip 522）+ `metrics-*.js` 8838（gzip 3521）+
  //   `client-*.js` 8152（gzip 3145）+ `geometry-*.js` 1168（gzip 598）+ `letterbox-*.js` 21855
  //   （gzip 7951）；gzip 合计 15737（Node `zlib.gzipSync` 默认档）。较 DEC-71 读数少 13 字节
  //   （metrics −25、letterbox +12，index / client / geometry 不变）；
  //   余量 40960 − 40891 = **69 字节**（0.17%，严格小于上限）。
  //   CSS 5 件共 46005（editor 7226 / letterbox 27271 / metrics 2922 / ops 7418 / probe 1168；
  //   产物 `color-mix(` **0 处**，令牌通道 `var(--lh-…-rgb)` 包装的 rgba **129 处**），
  //   不影响本条上限判定（只计 JS）。
  //   **canary 仍咬住**：基线 40891 高于 38280（= 40960 − 2680），+2680 ⇒ 43571 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-73 底部消息滚动条改主题可配置无限向左跑马灯后的现读（同一口径，未抬上限）──
  //   播出面 **40890** 字节 = `index-*.js` 878（gzip 524）+ `metrics-*.js` 8838（gzip 3521）+
  //   `client-*.js` 8152（gzip 3145）+ `geometry-*.js` 1168（gzip 598）+ `letterbox-*.js` 21854
  //   （gzip 8031）；gzip 合计 15819（Node `zlib.gzipSync` 默认档）。较 DEC-72 读数少 1 字节
  //   （letterbox −1，index / metrics / client / geometry 不变；为压回上限内，compose / frame
  //   去掉模板内部缩进与换行）；
  //   余量 40960 − 40890 = **70 字节**（0.17%，严格小于上限）。
  //   CSS 5 件共 45886（editor 7226 / letterbox 27152 / metrics 2922 / ops 7418 / probe 1168）；
  //   产物 `color-mix(` **0 处**，令牌通道 `var(--lh-…-rgb)` 包装的 rgba **129 处**），
  //   不影响本条上限判定（只计 JS）。不上屏：editor JS 27062（gzip 9771；DEC-72 为 24916 / 9400，
  //   增 2146 字节——主题契约与滚动消息编辑进编辑器组、不占播出面）、ops 24190、preview 1140、
  //   probe 3258 与 DEC-72 口径相同。
  //   **canary 仍咬住**：基线 40890 高于 38280（= 40960 − 2680），+2680 ⇒ 43570 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-74 底部滚动条高度收到 74px、事件栏收窄到 384px 后的现读（同一口径，未抬上限）──
  //   播出面 **40898** 字节 = `index-*.js` 878（gzip 523）+ `metrics-*.js` 8846（gzip 3523）+
  //   `client-*.js` 8152（gzip 3145）+ `geometry-*.js` 1168（gzip 599）+ `letterbox-*.js` 21854
  //   （gzip 8026）；gzip 合计 15816（Node `zlib.gzipSync` 默认档）。较 DEC-73 多 8 字节：全在
  //   metrics chunk（共享 `computeHudSlots` 的新高度公式 `fontStep.xl+radius.lg+radius.sm` 比旧式
  //   `fontStep.xl*2+radius.md*2` 的压缩前表达式恰长 8 字节；其余 4 件字节不变），
  //   余量 40960 − 40898 = **62 字节**（0.15%，严格小于上限）。
  //   CSS 5 件共 45885（editor 7226 / letterbox 27152 / metrics 2921 / ops 7418 / probe 1168；
  //   产物 `color-mix(` **0 处**，令牌通道 `var(--lh-…-rgb)` 包装的 rgba **129 处**），
  //   不影响本条上限判定（只计 JS）。不上屏：editor JS 27062（gzip 9770）、ops 24190（gzip 9934）、
  //   preview 1140（gzip 638）、probe 3258（gzip 1237）与 DEC-73 字节数相同（gzip 随共享内容微动）。
  //   **canary 仍咬住**：基线 40898 高于 38280（= 40960 − 2680），+2680 ⇒ 43578 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-22 DEC-75 编辑器三栏工作台（实时预览 iframe + 分区叠加层 + 草稿撤销）后的现读 ──
  //   播出面 **40906** 字节 = `index-*.js` 878（gzip 524）+ `metrics-*.js` 8846（gzip 3523）+
  //   `client-*.js` 8152（gzip 3145）+ `geometry-*.js` 1168（gzip 599）+ `letterbox-*.js` 21862
  //   （gzip 8029）；gzip 合计 15820（Node `zlib.gzipSync` 默认档）。较上条 DEC-74 几何读数多
  //   8 字节，全在 letterbox（预览入口改为随 `ready` 回告 `CLASSIC_LAYOUT`，共享 chunk 多导出这枚
  //   绑定）；余量 40960 − 40906 = **54 字节**（0.13%，严格小于上限）。
  //   拆包口径注意：编辑器**不直接 import classic.ts** —— 初版这么写时 classic.ts 同时被 editor
  //   与上屏入口引用，vite 拆出额外的 `classic-*.js` 共享 chunk（被 index.html 引用 ⇒ 计入播出面），
  //   播出面涨到 41171 越线；改为预览页 ready 消息带几何后共享块收回五枚，多出的字节只落在不上屏的
  //   preview 入口 chunk（现读 preview JS 1156 / gzip 650；上条 DEC-74 读数时 1140）。
  //   CSS 5 件共 63675（editor 25016 / letterbox 27152 / metrics 2921 / ops 7418 / probe 1168；
  //   产物 `color-mix(` **0 处**，令牌通道 `var(--lh-…-rgb)` 包装的 rgba **202 处**——editor.css
  //   全量重写为令牌派生，旧读 7226 → 25016），不影响本条上限判定（只计 JS）。不上屏：editor JS
  //   56254（gzip 19682；三栏工作台外壳 + 九个分组面板）、ops 24190（gzip 9934）与 DEC-72 持平、
  //   probe 3258（gzip 1237）与 DEC-72 持平。
  //   **canary 仍咬住**：基线 40906 高于 38280（= 40960 − 2680），+2680 ⇒ 43586 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
  // ── 2026-12-23 DEC-77 右栏底部形象站位（第四张位图槽）后的现读（同一口径，未抬上限）──
  //   播出面 **40876** 字节 = `index-*.js` 878（gzip 524）+ `metrics-*.js` 8914（gzip 3553）+
  //   `client-*.js` 8152（gzip 3146）+ `geometry-*.js` 1168（gzip 598）+ `letterbox-*.js` 21764
  //   （gzip 8056）；gzip 合计 15877（Node `zlib.gzipSync` 默认档）。较 DEC-75 读数少 30 字节：
  //   metrics +68（共享 `computeHudSlots` 多出 figureHeight / figureTop 两条派生），
  //   letterbox −98（`compose.ts` 的 `HudBackdrop` 三字段收拢成一个 `decor` 对象 + 场景层改按
  //   键序循环，`stage.ts` 的 cyber 结构键改吃整份 `theme.decor`；两处压缩后的字节省幅盖过
  //   新增的第四张贴图）。余量 40960 − 40876 = **84 字节**（0.21%，严格小于上限）。
  //   CSS 5 件共 64368（editor 25016 / letterbox 27718 / metrics 3048 / ops 7418 / probe 1168；
  //   letterbox +566 = `.lh-hud-decor--figure` 卡片外壳、metrics +127 = 五枚 figure 槽位变量；
  //   产物 `color-mix(` **0 处**，令牌通道 `var(--lh-…-rgb)` 包装的 rgba **205 处**，较 DEC-75 的
  //   202 多 3 处即新规则里的 primary / surface / glow 三个 rgb 通道），不影响本条判定（只计 JS）。
  //   不上屏：editor JS 56586（gzip 19809；形象站位上传卡）、ops 24190（gzip 9936）、
  //   preview 1156（gzip 651）、probe 3258（gzip 1238）。
  //   **canary 仍咬住**：基线 40876 高于 38280（= 40960 − 2680），+2680 ⇒ 43556 > 40960。
  //   未抬上限：40960 仍是 2026-12-16 用户裁决（DEC-52）的数，本批只按实测翻正基线读数。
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
  //   探针入口 chunk **3258** 字节（gzip 1235）。上限 4096 = 4 KiB，余量 838 字节（20.5%）。
  //   文件名 hash 变过（共享 chunk 变了，如 probe-sEbNiIIn 只是当时那一代的注记），字节数随
  //   源码小改动变动（现读 3258）：T-1.3 的图标与偏移令牌都不进探针。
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

test("产物 CSS 不依赖 color-mix，半透明色统一走令牌 RGB 通道（DEC-68）", () => {
  const css = artifacts().filter((a) => a.rel.endsWith(".css"));
  assert.ok(css.length >= 3, `产物 CSS 只有 ${css.length} 块`);
  const all = css.map((a) => a.text).join("\n");
  const mixes = [...all.matchAll(/color-mix\(/g)];
  assert.equal(
    mixes.length,
    0,
    `直播姬旧内核不执行 color-mix（DEC-68）：产物 CSS 仍有 ${mixes.length} 处`,
  );
  const tokenRgba = [...all.matchAll(/rgba\(var\(--lh-[a-z0-9-]+-rgb\)/g)];
  assert.ok(
    tokenRgba.length >= 20,
    `令牌通道 rgba 只量到 ${tokenRgba.length} 处 —— 判据可能被绕过或产物不全`,
  );
  // 反例：同一谓词对拼出来的样本必须咬得住（防判据写空）
  const sample = `a{background:${["color", "-mix(in srgb, var(--lh-color-surface) 50%, transparent)"].join("")}}`;
  assert.equal([...sample.matchAll(/color-mix\(/g)].length, 1, "color-mix 谓词失效");
});

/**
 * 非播出入口分组：口径修正，不是新预算。
 *
 * 2026-12-16 的 T-2.1 加了第三枚实体入口后，旧的「probe 单列、其余都算播出面」会把
 * `ops-*.js` 计入上屏 JS——那是**语义错**（ops 不上屏），后果比多几字节更糟：播出面余量
 * 被运营面板吃掉，下一棒为了跑绿要么删 ops 功能要么抬上限，而两条都不该由构建产物逼出来。
 * DEC-61 又加了 `preview.html`（实时预览）与 `editor.html`（主题编辑器）两枚不上屏入口；
 * 它们的入口 chunk 同样单列、只记录不设上限（预算数值只能由用户拍板并附实测，见上面注释）。
 *
 * 本条的判据分两层：产物的**真实引用图**（五枚入口都有引用、分组两两不相交、无游离 chunk）
 * 与**分类器夹具**（引用图定归属，文件名前缀不参与判定）。
 */
test("分组口径：不上屏入口（probe / ops / preview / editor）单独成组、不占播出面预算", () => {
  const {
    refs,
    onAir,
    probe,
    ops,
    preview,
    editor,
    sharedOffscreen,
    orphan,
    opsBytes,
    previewBytes,
    editorBytes,
  } = jsChunks();
  for (const entry of ENTRY_NAMES) {
    assert.ok(
      refs[entry] && refs[entry].size >= 1,
      `产物 ${entry}.html 没有引用任何 JS chunk —— 入口或引用提取失效（分组口径会静默变空）`,
    );
  }
  assert.ok(onAir.length >= 1, "播出面分组为空 —— 入口引用图变了，闸门已失效");
  assert.ok(probe.length >= 1, "产物里没有只被 probe.html 引用的 chunk —— probe 分组变成了空断言");
  assert.ok(ops.length >= 1, "产物里没有只被 ops.html 引用的 chunk —— 本机层不再与播出面同图");
  assert.ok(preview.length >= 1, "产物里没有只被 preview.html 引用的 chunk —— 预览入口失联");
  assert.ok(editor.length >= 1, "产物里没有只被 editor.html 引用的 chunk —— 编辑器入口失联");
  assert.ok(opsBytes > 0, `ops 分组字节为 0（${JSON.stringify(ops.map((a) => a.rel))}）`);
  assert.ok(
    previewBytes > 0,
    `preview 分组字节为 0（${JSON.stringify(preview.map((a) => a.rel))}）`,
  );
  assert.ok(editorBytes > 0, `editor 分组字节为 0（${JSON.stringify(editor.map((a) => a.rel))}）`);
  assert.deepEqual(
    orphan.map((a) => a.rel),
    [],
    `产物里有没被任何 HTML 引用的游离 JS chunk：${JSON.stringify(orphan.map((a) => a.rel))}`,
  );
  assert.deepEqual(
    sharedOffscreen.map((a) => a.rel),
    [],
    `出现被多枚非主页入口共享、主页不引用的 chunk（要重新定分组口径）：${JSON.stringify(
      sharedOffscreen.map((a) => a.rel),
    )}`,
  );
  // 两两不相交：同一块 chunk 不会同时落在播出面与任一不上屏组（按构造即真，仍锁住口径）
  const onAirNames = new Set(onAir.map(artifactName));
  for (const [label, list] of [
    ["probe", probe],
    ["ops", ops],
    ["preview", preview],
    ["editor", editor],
  ]) {
    const overlap = list.map(artifactName).filter((name) => onAirNames.has(name));
    assert.deepEqual(overlap, [], `${label} 分组与播出面重叠：${overlap.join(",")}`);
  }

  // 反证臂（谓词不恒真）：引用图夹具逐条喂给分类器。名字刻意短（原因同前：本文件在仓库
  // source 扫描面里，长 hash 名会撞 high-entropy-token）。
  // 关键一条是 `assets/ops-1.js` 被 index.html 引用 ⇒ 必须归播出面：归属跟着引用图走，
  // 文件名前缀（ops-/probe-/editor-）不参与判定。
  const fixture = {
    index: new Set(["shared.js", "ops-1.js", "entry-1.js"]),
    probe: new Set(["shared.js", "probe-1.js"]),
    ops: new Set(["shared.js", "ops-2.js"]),
    preview: new Set(["shared.js", "preview-1.js", "common-1.js"]),
    editor: new Set(["shared.js", "editor-1.js", "common-1.js"]),
  };
  const cases = [
    ["assets/shared.js", "onAir"],
    ["assets/ops-1.js", "onAir"],
    ["assets/probe-1.js", "probe"],
    ["assets/ops-2.js", "ops"],
    ["assets/preview-1.js", "preview"],
    ["assets/editor-1.js", "editor"],
    ["assets/common-1.js", "sharedOffscreen"],
    ["assets/stray-1.js", "orphan"],
  ];
  for (const [name, face] of cases) {
    assert.equal(
      classifyJs(name, fixture),
      face,
      `分类器把 ${name} 归到了 ${classifyJs(name, fixture)}，应为 ${face}`,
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
  // theme.ts（主题校验器与全部默认文案）与开发期模块同理：它自带大量说明字符串，只许
  // 走专用子入口 `@soforge/live-layout-shared/theme`（客户端 / 网关各自按需要导入），
  // 不许经浏览器主入口 barrel 漏进播出面。
  for (const leaked of ["./scan-rules.js", "./config.js", "./secrets.js", "./theme.js"]) {
    assert.equal(
      barrel.includes(leaked),
      false,
      `浏览器入口 packages/shared/src/index.ts 又把它 re-export 回来了：${leaked}`,
    );
  }
  const server = read("server.ts");
  assert.ok(server.includes("./config.js"), "/server 入口要带上配置校验器");
  assert.ok(server.includes("./secrets.js"), "/server 入口要带上密钥引用机制");
  assert.ok(server.includes("./theme.js"), "/server 入口要带上主题校验器（theme.save 落盘要过它）");
  const dev = read("dev.ts");
  assert.ok(dev.includes("./scan" + "-rules.js"), "/dev 入口要带上仓库扫描规则表");

  const exportsMap = JSON.parse(
    readFileSync(join(REPO_ROOT, "packages", "shared", "package.json"), "utf8"),
  ).exports;
  for (const sub of [".", "./server", "./dev", "./theme", "./package.json"]) {
    assert.ok(exportsMap[sub], `package.json exports 缺少 ${sub}`);
  }
});

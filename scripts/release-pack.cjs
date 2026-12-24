#!/usr/bin/env node
// 发布包范式参考实现（Qoder skill: release-packaging）—— server / client / desktop 三条轨共用一套命名与记账。
// 零依赖：只用 fs/path/child_process/crypto/zlib。
//
// 命名范式（写死在本文件，不进配置）：
//   <track>_<domain>_<os>_<arch>_<flavor>[_v<version>].<ext>   落 dist/<track>/
//   track ＝ 配置里的轨名（server／client／desktop），同时是产物前缀和目录名——没有 binPrefix 这类改名开关。
//   flavor → ext 由本文件的 EXT 表推导；配置只能选表内组合。配置能改命名，就等于没有范式。
//
// 两条引擎（每轨一条）：
//   go      —— 本脚本交叉编译（CGO_ENABLED=0），产物按「包内两件」重打包成 zip：后端／CLI 发布包。
//   collect —— 上游工具链（gradlew / hvigorw / xcodebuild / electron-builder / tauri）已经产出安装包，
//              本脚本只做：定位 → 形制核验 → 按范式改名 → 记账（RUN.txt／SHA256SUMS.txt／manifest.json）。
//              collect 永不重打包：APK／AAB／IPA／DMG 一旦被重新封装，上游签名即失效。
//
// 用法：
//   node pack.cjs [server|client|desktop|all ...] [--repo <目录>] [--config <文件>]
//                 [--no-build] [--names] [--json] [--out dist]
//     配置缺省按 config/packaging.{yml,yaml,json} → configs/packaging.{yml,yaml,json} 顺序探查：
//     两个目录等价（谁在场用谁，不新增第二处）；两处都有则拒跑而不是猜；--config 显式指定时跳过探查。
//     --names   只打印派生出的产物名与配置读数后退出（不编译、不读盘、不写盘）——核对命名的快路径
//     --no-build go 轨不交叉编译，只校验规范名产物是否在位；collect 轨只校验目标在位且不覆盖重拷
//     --out     产物根目录，缺省 dist（试跑可指到别处，避免动到交付面）
const fs = require("fs");
const path = require("path");
const cp = require("child_process");
const crypto = require("crypto");
const zlib = require("zlib");

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : null;
};
const ROOT = path.resolve(opt("--repo") || process.cwd());
const NO_BUILD = flag("--no-build");
const NAMES_ONLY = flag("--names");
const JSONOUT = flag("--json");
const OUT_ROOT = path.resolve(opt("--out") || path.join(ROOT, "dist"));
const ONLY = argv.filter(
  (x, i) =>
    !x.startsWith("--") &&
    argv[i - 1] !== "--repo" &&
    argv[i - 1] !== "--config" &&
    argv[i - 1] !== "--out",
);
const TRACK_FILTER = new Set(ONLY.flatMap((a) => (a === "all" ? [] : a.split(","))));

const die = (msg) => {
  process.stderr.write("PACKAGING_FAIL: " + msg + "\n");
  process.exit(1);
};
const warn = (msg) => {
  process.stderr.write("PACKAGING_NOTE: " + msg + "\n");
};
const rel = (p) => (p ? path.relative(ROOT, p).split(path.sep).join("/") || "." : "—");
const sha1 = (f) => crypto.createHash("sha1").update(fs.readFileSync(f)).digest("hex").slice(0, 12);
const sha256 = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
// 本仓的文本闸门禁 6~10 位裸数字字面量（room-id-literal），MiB 常量按算式给。
const MIB = 1024 * 1024;
const bytes = (n) => (n >= MIB ? (n / MIB).toFixed(2) + " MiB" : (n / 1024).toFixed(1) + " KiB");

// ---------- 配置落点：复用工程既有配置目录，格式优先 YAML ----------
// `config` 与 `configs` 等价（都叫「工程配置目录」）：谁在场用谁，绝不为了范式再新增第二处目录。
// 两个目录各自都有一份 descriptor 时不猜——那通常是「迁了没删」，必须让人点名留哪一枚。
const CFG_DIRS = ["config", "configs"];
const CFG_STEM = "packaging";
const CFG_EXTS = [".yml", ".yaml", ".json"];
function resolveCfgFile() {
  const explicit = opt("--config");
  if (explicit) {
    const f = path.resolve(ROOT, explicit);
    if (!fs.existsSync(f)) die("--config 指向的文件不存在：" + rel(f));
    return f;
  }
  const hits = [];
  for (const d of CFG_DIRS) {
    for (const e of CFG_EXTS) {
      const f = path.join(ROOT, d, CFG_STEM + e);
      if (fs.existsSync(f))
        hits.push(
          path
            .join(d, CFG_STEM + e)
            .split(path.sep)
            .join("/"),
        );
    }
  }
  if (!hits.length) {
    die(
      "找不到发布包配置（探查过 " +
        CFG_DIRS.map((d) => CFG_EXTS.map((e) => d + "/" + CFG_STEM + e).join("／")).join("／") +
        "）。用 --config <文件> 指到别处，或先跑 init.cjs 在既有配置目录里落一份 packaging.yml",
    );
  }
  const dirs = [...new Set(hits.map((h) => h.split("/")[0]))];
  if (dirs.length > 1) {
    die(
      "配置目录歧义：" +
        hits.join("／") +
        " 分处 " +
        dirs.join("／") +
        " 两个配置目录。二者等价，范式只该有一处 descriptor——请删掉或改名其中一枚后重跑（也可用 --config 显式指定）",
    );
  }
  if (hits.length > 1) {
    const pref = CFG_EXTS.find((e) => hits.some((h) => h.endsWith(e)));
    const use = hits.find((h) => h.endsWith(pref));
    warn(
      "同一目录有多份 descriptor：" +
        hits.join("／") +
        "；按格式优先读 " +
        use +
        "，请退役其余以免两副本漂移",
    );
    return path.join(ROOT, use);
  }
  return path.join(ROOT, hits[0]);
}
const CFG_FILE = resolveCfgFile();
const LEGACY_JSON = /\.json$/i.test(CFG_FILE);
const cfgFormat = () => (LEGACY_JSON ? "json" : "yml");

// ---------- 零依赖 YAML 子集读取（不引第三方） ----------
// 支持：块映射、块序列（序列项可为映射）、流式序列 [a, b]、# 注释、单／双引号标量、单个前置 ---。
// 拒：锚点／别名／标签、块标量 | >、流式映射 {a: b}、多文档、制表符缩进、同级缩进不齐。
// 理由：静默吞掉这些构造会让「配置里写的」与「脚本读到的」不一致，而产物名是发布面上的公开宣称。
function yamlDie(why, ln) {
  die(rel(CFG_FILE) + (ln ? " 第 " + ln + " 行：" : "：") + why);
}
function stripComment(s) {
  let q = null,
    out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      out += c;
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      out += c;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) break;
    out += c;
  }
  return out.replace(/\s+$/, "");
}
function unquote(t, ln) {
  const q = t[0];
  if ((q !== '"' && q !== "'") || t.length < 2 || !t.endsWith(q)) return t;
  const inner = t.slice(1, -1);
  return q === "'"
    ? inner.replace(/''/g, "'")
    : inner.replace(/\\(["\\/bfnrt])/g, (m, c) =>
        c === "n"
          ? "\n"
          : c === "t"
            ? "\t"
            : c === "b"
              ? "\b"
              : c === "r"
                ? "\r"
                : c === "f"
                  ? "\f"
                  : c,
      );
}
function yamlScalar(raw, ln) {
  const t = String(raw).trim();
  if (t === "") return "";
  if (t === "true" || t === "false") return t === "true";
  if (t === "null" || t === "~") return null;
  if (/^[|>][+-]?$/.test(t)) yamlDie("不支持块标量（" + t + "）；本配置没有多行文本字段", ln);
  if (/^[{]/.test(t)) yamlDie("不支持流式映射 {…}；映射写成缩进块", ln);
  if (/^&[A-Za-z_]/.test(t) || /^![A-Za-z_]/.test(t)) yamlDie("不支持锚点／标签", ln);
  if (/^\*[A-Za-z_][A-Za-z0-9_]*$/.test(t)) yamlDie("不支持别名引用（*ref）", ln);
  if (t[0] === "[") {
    if (!t.endsWith("]")) yamlDie("流式序列没有收尾的 ]", ln);
    const inner = t.slice(1, -1).trim();
    if (!inner) return [];
    return splitTop(inner, ln).map((x) => yamlScalar(x, ln));
  }
  if ((t[0] === '"' || t[0] === "'") && (t.length < 2 || !t.endsWith(t[0])))
    yamlDie("引号未闭合：" + t, ln);
  return unquote(t, ln);
}
function splitTop(s, ln) {
  const out = [];
  let q = null,
    depth = 0,
    cur = "";
  for (const c of s) {
    if (q) {
      cur += c;
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    if (c === "[") {
      depth++;
      cur += c;
      continue;
    }
    if (c === "]") {
      depth--;
      cur += c;
      continue;
    }
    if (c === "," && !depth) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (q) yamlDie("引号未闭合", ln);
  if (cur.trim()) out.push(cur.trim());
  return out;
}
const KEY_RE = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^:\s][^:]*?)\s*:(?:\s+(.*)|)$/;
function readYamlSubset(text) {
  const rows = [];
  let docs = 0;
  text.split(/\r?\n/).forEach((line, i) => {
    const no = i + 1;
    if (line.trim() && /^[ ]*\t/.test(line)) yamlDie("缩进用了制表符；块缩进必须是空格", no);
    const cut = stripComment(line);
    if (!cut.trim()) return;
    const body = cut.replace(/^ +/, "");
    const ind = cut.length - body.length;
    if (body === "---") {
      if (rows.length) yamlDie("不支持多文档（第二个 ---）", no);
      if (++docs > 1) yamlDie("不支持多文档（--- 出现两次）", no);
      return;
    }
    if (body === "...") yamlDie("不支持文档结束符 ...", no);
    rows.push({ no, ind, body });
  });
  if (!rows.length) die(rel(CFG_FILE) + " 里没有任何有效内容（全是注释或空行）");
  let p = 0;
  const peekSeq = (ind) =>
    p < rows.length &&
    rows[p].ind === ind &&
    (rows[p].body === "-" || rows[p].body.startsWith("- "));
  function parseChild(parentInd) {
    if (p >= rows.length || rows[p].ind <= parentInd) return "";
    const ind = rows[p].ind;
    return peekSeq(ind) ? parseSeq(ind) : parseMap(ind);
  }
  function parseMap(baseInd, loose) {
    const map = {};
    while (p < rows.length && rows[p].ind === baseInd) {
      const r = rows[p];
      if (r.body === "-" || r.body.startsWith("- "))
        yamlDie("序列项出现在映射层：这里需要 key: value", r.no);
      const m = KEY_RE.exec(r.body);
      if (!m) yamlDie("既不是 key: value 也不是序列项：" + JSON.stringify(r.body), r.no);
      const key = String(unquote(m[1], r.no)).trim();
      if (!key) yamlDie("键为空", r.no);
      if (Object.prototype.hasOwnProperty.call(map, key))
        yamlDie("键 " + key + " 在同一层重复", r.no);
      const rest = (m[2] || "").trim();
      p++;
      map[key] = rest === "" ? parseChild(baseInd) : yamlScalar(rest, r.no);
    }
    if (p < rows.length && rows[p].ind > baseInd)
      yamlDie("缩进比所属键更深却没有落在任何键之下", rows[p].no);
    return map;
  }
  function parseSeq(baseInd) {
    const arr = [];
    while (
      p < rows.length &&
      rows[p].ind === baseInd &&
      (rows[p].body === "-" || rows[p].body.startsWith("- "))
    ) {
      const r = rows[p];
      const after = r.body.slice(1);
      const rest = after.trim();
      if (rest === "") {
        p++;
        arr.push(parseChild(baseInd));
        continue;
      }
      const keyInd = baseInd + 1 + (after.length - after.replace(/^ +/, "").length);
      if (KEY_RE.test(rest) && !/^["']/.test(rest)) {
        rows[p] = { no: r.no, ind: keyInd, body: rest }; // 序列项是映射：首键挪到同级，交给 parseMap
        const item = parseMap(keyInd);
        // 首键所在列就是该项其余键的所在列；错位要点名，不能让第二个键悄悄归到上一项或外层。
        if (
          p < rows.length &&
          rows[p].ind > baseInd &&
          rows[p].ind !== keyInd &&
          rows[p].body !== "-" &&
          !rows[p].body.startsWith("- ")
        ) {
          yamlDie(
            "序列项里键的缩进不齐：" +
              JSON.stringify(rows[p].body) +
              " 落在 " +
              rows[p].ind +
              " 格，本项首键在 " +
              keyInd +
              " 格",
            rows[p].no,
          );
        }
        arr.push(item);
      } else {
        p++;
        arr.push(yamlScalar(rest, r.no));
      }
    }
    return arr;
  }
  if (rows[0].body === "-" || rows[0].body.startsWith("- "))
    yamlDie("顶层要是映射（domain／tracks）", rows[0].no);
  const root = parseMap(rows[0].ind);
  if (p < rows.length)
    yamlDie("解析未覆盖整份文件（第 " + rows[p].no + " 行起的内容读不进去）", rows[p].no);
  return root;
}
function readCfgRaw() {
  let text;
  try {
    text = fs.readFileSync(CFG_FILE, "utf8");
  } catch (e) {
    die("读不到 " + rel(CFG_FILE) + "：" + e.message);
  }
  if (LEGACY_JSON) {
    warn(rel(CFG_FILE) + " 是 JSON descriptor（旧形制）；范式现用 packaging.yml，转换后请退役它");
    try {
      return JSON.parse(text);
    } catch (e) {
      die("解析不了 " + rel(CFG_FILE) + "（JSON）：" + e.message);
    }
  }
  return readYamlSubset(text);
}

// ---------- 形制表（范式本体，不可配） ----------
const OSES = ["linux", "windows", "macos", "android", "ios", "harmony"];
const ARCH_ALIAS = {
  "arm64-v8a": "arm64",
  armv7a: "armv7",
  "armeabi-v7a": "armv7",
  armv7: "armv7",
  aarch64: "arm64",
  x86_64: "amd64",
  x64: "amd64",
  amd64: "amd64",
  i386: "x86",
  x86: "x86",
  all: "universal",
  universal: "universal",
  iphoneos: "arm64",
};
// 每轨允许的档位：表外的 (os, arch) 直接拒——arm64-v8a 会被归一，但 ios/x86 这种不存在组合不会静默放过。
const OS_ARCH = {
  "server/linux": ["amd64", "arm64", "x86"],
  "server/windows": ["amd64", "arm64", "x86"],
  "server/macos": ["amd64", "arm64"],
  "client/android": ["arm64", "armv7", "x86", "universal"],
  "client/ios": ["arm64"],
  "client/harmony": ["arm64", "universal"],
  "desktop/windows": ["amd64", "arm64"],
  "desktop/macos": ["amd64", "arm64"],
  "desktop/linux": ["amd64", "arm64"],
};
// (track/os/flavor) → 容器扩展名。flavor 是分发形态，ext 是容器；表里没的组合就是非法组合。
const EXT = {
  "server/linux/setup": "zip",
  "server/windows/setup": "zip",
  "server/macos/setup": "zip",
  "client/android/setup": "apk",
  "client/android/debug": "apk",
  "client/android/bundle": "aab",
  "client/ios/setup": "ipa",
  "client/harmony/setup": "hap",
  "client/harmony/debug": "hap",
  "client/harmony/bundle": "app",
  "desktop/windows/setup": "exe",
  "desktop/windows/portable": "exe",
  "desktop/windows/installer": "msi",
  "desktop/macos/setup": "dmg",
  "desktop/macos/portable": "zip",
  "desktop/linux/setup": "deb",
  "desktop/linux/portable": "AppImage",
  "desktop/linux/installer": "rpm",
};
const ANDROID_ABI = { arm64: "arm64-v8a", armv7: "armeabi-v7a", x86: "x86", amd64: "x86_64" };
const GOOS_OK = ["linux", "windows", "macos"];
const GOARCH_OK = ["amd64", "arm64", "x86"];
// collect 轨永不重打包，但要把「这枚文件确实是它自称的那种容器」验掉。
// 本机有实物的只有 APK（apps/phone 的 gradle 产物）；其余规则按上游工具链的公开形制写，缺实物验证的在 notes 里点名。
const NO_LOCAL_PROOF = new Set(["aab", "ipa", "hap", "app", "dmg", "deb", "rpm", "msi"]);

// ---------- 配置：domain 是全仓一枚，轨道各自定档位 ----------
function loadCfg() {
  // descriptor 可读 ≠ descriptor 合法：解析（YAML 子集／遗留 JSON）在 readCfgRaw，形制闸在下面。
  const raw = readCfgRaw();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) die(rel(CFG_FILE) + " 顶层不是映射");
  const tracks = raw.tracks && typeof raw.tracks === "object" ? raw.tracks : null;
  // 旧形制（单轨收在 server 段里）继续可读，但要报明：多轨范式下 domain 属于仓，不属于某条轨。
  const legacy = !tracks && raw.server && typeof raw.server === "object" ? raw.server : null;
  const src = legacy || raw;
  // 缺字段必须落空串再被形制闸拦下：String(undefined) 是 "undefined"，恰好过 /^[a-z][a-z0-9]*$/，会静默打出 _undefined 的包名。
  const domain = String(src.domain ?? "");
  if (!/^[a-z][a-z0-9]*$/.test(domain)) {
    die(
      "domain 形制不合法（它直接进产物名，只能是以小写字母开头的单个短词，不含分隔符与路径）：" +
        JSON.stringify(src.domain),
    );
  }
  if (typeof src.versionInPackage !== "boolean") {
    die(
      "versionInPackage 必须是 true／false——版本号进不进产物名会改变同档可覆盖性，必须显式拍板：" +
        JSON.stringify(src.versionInPackage),
    );
  }
  let version = "";
  if (src.versionInPackage) {
    version = src.version === undefined ? rootVersion() : String(src.version);
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(version)) {
      die(
        "version 不是 semver 形制（要能安全拼进文件名，不得带路径分隔符）：" +
          JSON.stringify(version),
      );
    }
  }
  const defs = tracks || { server: Object.assign({}, legacy) };
  // 顶层字段闭集：范式外的键（package／binPrefix／exeSuffix…）今天会被静默忽略，
  // 等于给同一份档位表留了两套说法——直接拒，别让它躺在文件里骗下一个人。
  const topAllow = ["domain", "versionInPackage", "version", "tracks"];
  const trackKeys = new Set(Object.keys(defs));
  const topExtra = Object.keys(raw).filter(
    (k) => !k.startsWith("$") && !topAllow.includes(k) && !trackKeys.has(k),
  );
  if (topExtra.length) {
    die(
      rel(CFG_FILE) +
        " 顶层有范式外的字段：" +
        topExtra.join("／") +
        "（命名骨架、闭合表、RUN.txt／SHA256SUMS.txt 名、「配置与凭据是否进包」都不在这里配——能配命名就等于没有范式）" +
        (legacy && topExtra.some((k) => typeof raw[k] === "object" && raw[k])
          ? "；旧单轨形制下的第二枚轨段要收进 tracks 里"
          : ""),
    );
  }
  const out = [];
  for (const name of Object.keys(defs)) {
    if (!/^[a-z][a-z0-9]*$/.test(name))
      die("轨名形制不合法（会作产物前缀与 dist/ 下的目录名）：" + name);
    const tc = defs[name];
    if (!tc || typeof tc !== "object") die("轨 " + name + " 的配置段不是对象");
    const engine = tc.engine || (name === "server" ? "go" : "collect");
    if (engine !== "go" && engine !== "collect")
      die("轨 " + name + " 的 engine 只认 go／collect：" + JSON.stringify(tc.engine));
    // 旧形制（单轨 + domain 在 server 段内）容忍；多轨形制下 domain 属仓不属轨，写在轨里就是分叉前兆。
    const allow = ["engine", "targets", "mainPkg", "outDir", "module"].concat(
      legacy ? ["domain", "versionInPackage", "version"] : [],
    );
    const extra = Object.keys(tc).filter((k) => !k.startsWith("$") && !allow.includes(k));
    if (extra.length)
      die(
        "轨 " +
          name +
          " 有范式外的字段：" +
          extra.join("／") +
          "（命名与容器不可配，只有档位与来源可配；domain 是全仓一枚，写在顶层）",
      );
    const targets = tc.targets;
    if (!Array.isArray(targets) || !targets.length) {
      if (engine === "go" && targets === undefined) {
        out.push(mkTrack(name, engine, tc, defaultGoTargets(), domain, version, !!legacy));
        continue;
      }
      die(
        "轨 " +
          name +
          " 的 targets 必须是非空数组（collect 轨没有“缺省档位”可猜）：" +
          JSON.stringify(targets),
      );
    }
    out.push(mkTrack(name, engine, tc, targets, domain, version, !!legacy));
  }
  if (!out.length) die(rel(CFG_FILE) + " 一条轨都没有");
  // 轨对象要自带 versionInPackage：crossCheckMeta 按 tr 读它，缺字段会让版本源闸门静默放行。
  out.forEach((tr) => {
    tr.versionInPackage = src.versionInPackage;
  });
  return { domain, versionInPackage: src.versionInPackage, version, tracks: out, legacy: !!legacy };
}

function defaultGoTargets() {
  return [
    { os: "linux", arch: "amd64", flavor: "setup" },
    { os: "linux", arch: "arm64", flavor: "setup" },
    { os: "windows", arch: "amd64", flavor: "setup" },
    { os: "windows", arch: "arm64", flavor: "setup" },
  ];
}

function mkTrack(name, engine, tc, targets, domain, version, legacy) {
  const binPrefix = name;
  const seen = new Set();
  const ts = targets.map((t) => {
    if (!t || typeof t !== "object")
      die("轨 " + name + " 的 targets 项不是对象：" + JSON.stringify(t));
    const tExtra = Object.keys(t).filter(
      (k) => !k.startsWith("$") && !["os", "arch", "flavor", "from", "meta"].includes(k),
    );
    if (tExtra.length)
      die(
        "轨 " +
          name +
          " 的档位项有范式外的字段：" +
          tExtra.join("／") +
          "（可配的只有 os／arch／flavor／from／meta；容器由表推导）",
      );
    const os = String(t.os || "");
    if (!OSES.includes(os)) die("轨 " + name + " 档位 os 不在范式表内：" + JSON.stringify(t.os));
    const archRaw = String(t.arch || "");
    const arch = ARCH_ALIAS[archRaw] || archRaw;
    if (!Object.keys(OS_ARCH).includes(binPrefix + "/" + os)) {
      die("轨 " + name + " 不承载 " + os + " 档（范式表里的轨/系统组合见 SKILL.md）");
    }
    if (!OS_ARCH[binPrefix + "/" + os].includes(arch)) {
      die(
        "轨 " +
          name +
          " 的 " +
          os +
          " 档不认 arch=" +
          arch +
          (arch !== archRaw ? "（由 " + archRaw + " 归一）" : "") +
          "，允许：" +
          OS_ARCH[binPrefix + "/" + os].join("／"),
      );
    }
    const flavor = String(t.flavor || (engine === "go" ? "setup" : ""));
    const ext = EXT[binPrefix + "/" + os + "/" + flavor];
    if (!ext) {
      die(
        "轨 " +
          name +
          " 的 " +
          os +
          " 档没有 flavor=" +
          JSON.stringify(t.flavor) +
          " 这种分发形态；表内可选：" +
          Object.keys(EXT)
            .filter((k) => k.startsWith(binPrefix + "/" + os + "/"))
            .map((k) => k.split("/")[2])
            .join("／"),
      );
    }
    if (engine === "go" && (!GOOS_OK.includes(os) || !GOARCH_OK.includes(arch))) {
      die("轨 " + name + " 是 go 引擎，档位必须落得进 GOOS×GOARCH：" + os + "/" + t.arch);
    }
    let from = null;
    let meta = null;
    if (engine === "collect") {
      from = String(t.from || "");
      if (!from || from.includes("..") || /^([a-zA-Z]:|[\\/])/.test(from)) {
        die(
          "轨 " +
            name +
            " 的 " +
            os +
            "/" +
            flavor +
            " 档需要仓内相对路径 from（可含 * 与 **，不得越出工程根）：" +
            JSON.stringify(t.from),
        );
      }
      // from 以 ** 收尾会匹配到目录本身，globFiles 拿回来的就不是文件；末段必须是文件名或 *。
      if (/(^|\/)\*\*$/.test(from)) die("轨 " + name + " 的 from 不得以 ** 结尾：" + from);
      if (t.meta !== undefined) {
        meta = String(t.meta);
        if (!meta || meta.includes("..") || /^([a-zA-Z]:|[\\/])/.test(meta))
          die("轨 " + name + " 的 meta 必须是仓内相对路径：" + JSON.stringify(t.meta));
      }
    }
    const key = os + "/" + arch + "/" + flavor;
    if (seen.has(key)) die("轨 " + name + " 档位重复：" + key);
    seen.add(key);
    return {
      os,
      arch,
      archRaw,
      flavor,
      ext,
      from: from ? rel(path.join(ROOT, from)) : null,
      meta: meta || null,
    };
  });
  const outDir = tc.outDir === undefined ? path.posix.join("dist", binPrefix) : String(tc.outDir);
  if (!outDir.startsWith("dist/") || outDir.includes(".."))
    die("轨 " + name + " 的 outDir 必须是 dist/ 下的仓内相对路径：" + tc.outDir);
  return {
    name,
    engine,
    domain,
    bin: binPrefix + "_" + domain,
    version,
    targets: ts,
    outDir,
    mainPkg: tc.mainPkg || "./cmd/" + binPrefix,
    readme: "RUN.txt",
    sums: "SHA256SUMS.txt",
  };
}

function rootVersion() {
  const f = path.join(ROOT, "package.json");
  let v;
  try {
    v = JSON.parse(fs.readFileSync(f, "utf8")).version;
  } catch (e) {
    die("versionInPackage 为 true 但没给 version，且读不到 " + rel(f) + "：" + e.message);
  }
  return String(v);
}

const CFG = loadCfg();
// <track>_<domain>_<os>_<arch>_<flavor>[_v<version>].<ext> —— 范式唯一落点，两条轨共用同一枚函数。
const artifactName = (tr, t) =>
  tr.bin +
  "_" +
  t.os +
  "_" +
  t.arch +
  "_" +
  t.flavor +
  (tr.version ? "_v" + tr.version : "") +
  "." +
  t.ext;
// go 引擎的包内可执行件名（容器是 zip，本体在 windows 档要带 .exe）
const goBinName = (tr, t) => tr.bin + (t.os === "windows" ? ".exe" : "");

if (NAMES_ONLY) {
  const out = CFG.tracks
    .filter((tr) => !TRACK_FILTER.size || TRACK_FILTER.has(tr.name))
    .map((tr) => ({
      track: tr.name,
      engine: tr.engine,
      outDir: tr.outDir,
      mainPkg: tr.engine === "go" ? tr.mainPkg : null,
      entries: tr.targets.map((t) => ({
        target: tr.name + "/" + t.os + "/" + t.arch + "/" + t.flavor,
        artifact: tr.outDir + "/" + artifactName(tr, t),
        inner: tr.engine === "go" ? goBinName(tr, t) : null,
        from: t.from,
      })),
    }));
  console.log(
    JSON.stringify(
      {
        config: rel(CFG_FILE),
        configDir: path.posix.dirname(rel(CFG_FILE)),
        configFormat: cfgFormat(),
        legacyJsonDescriptor: LEGACY_JSON,
        domain: CFG.domain,
        versionInPackage: CFG.versionInPackage,
        version: CFG.version || null,
        legacySingleTrackShape: CFG.legacy,
        tracks: out,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

// ---------- 零依赖 zip 读取（自检用，不依赖外部 tar／unzip） ----------
function zipList(buf) {
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  let eocd = -1;
  const from = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= from; i--)
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  if (eocd < 0) return { ok: false, why: "找不到 EOCD（不是 zip 容器）" };
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOff === 0xffffffff)
    return { ok: false, why: "zip64 容器，本脚本只读 32 位字段" };
  const names = [];
  let modes = [];
  let madeBy = [];
  let p = cdOff;
  for (let n = 0; n < total; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50)
      return { ok: false, why: "中央目录第 " + (n + 1) + " 项签名不符" };
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    names.push(buf.toString("utf8", p + 46, p + 46 + nameLen));
    modes.push(buf.readUInt32LE(p + 38) >>> 16);
    madeBy.push(buf.readUInt16LE(p + 4) >> 8);
    p += 46 + nameLen + extraLen + cmtLen;
    if (p > cdOff + cdSize) return { ok: false, why: "中央目录越界" };
  }
  return { ok: true, names, modes, madeBy, eocd };
}
// APK Signing Block 魔数在 EOCD 之前；minSdk≥24 的包常无 v1（META-INF/*.RSA），故只认这块。
function apkSigned(buf, eocd) {
  const from = Math.max(0, eocd - (1 << 20));
  return buf.includes(Buffer.from("APK Sig Block 42"), from, eocd + 22);
}

// ---------- 容器形制核验 ----------
const ELF_MACHINE = { 0x3e: "amd64", 0xb7: "arm64", 0x03: "x86" };
const PE_MACHINE = { 0x8664: "amd64", 0xaa64: "arm64", 0x014c: "x86" };
const MACHO_CPU = { 7: "amd64", 0x0100_000c: "arm64" };

// 只读头部取 PE machine——electron-builder 的 win-unpacked 主程序 exe 可达 250 MB，不整件进内存。
function peMachineOf(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const mz = Buffer.alloc(64);
    if (fs.readSync(fd, mz, 0, 64, 0) < 64 || mz[0] !== 0x4d || mz[1] !== 0x5a) return "";
    const pe = mz.readUInt32LE(0x3c);
    const sig = Buffer.alloc(6);
    if (fs.readSync(fd, sig, 0, 6, pe) < 6 || sig.readUInt32LE(0) !== 0x4550) return "";
    return PE_MACHINE[sig.readUInt16LE(4)] || "0x" + sig.readUInt16LE(4).toString(16);
  } catch (e) {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
// NSIS 安装器的外层 PE 恒是 32 位 stub（不管载荷是 amd64 还是 arm64），档位里的 arch 说的是载荷。
// electron-builder 把 win-unpacked/ 落在安装包同目录；--no-build 只验在位时按 from 的目录再找一次。
function payloadExeArchs(t, file) {
  const dirs = [path.join(path.dirname(file), "win-unpacked")];
  if (t.from) dirs.push(path.join(ROOT, path.dirname(t.from), "win-unpacked"));
  for (const d of dirs) {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
    const ms = fs
      .readdirSync(d)
      .filter((n) => /\.exe$/i.test(n))
      .map((n) => ({ name: n, arch: peMachineOf(path.join(d, n)) }))
      .filter((x) => x.arch);
    if (ms.length) return { dir: rel(d), ms };
  }
  return null;
}

function inspect(file, tr, t) {
  const st0 = fs.statSync(file);
  // 本实现把整件读进内存做核验（zip 中央目录、签名块、凭据扫描都要随机读）。超大件交给流式核验，别在这里 OOM。
  if (st0.size > 1 << 30)
    return {
      bad: "整件 >1 GiB：核验按内存读实现，请改流式核验或按上游校验清单验收",
      notes: [],
      size: st0.size,
      buf: null,
    };
  const buf = fs.readFileSync(file);
  const notes = [];
  let bad = "";
  const need = (cond, msg) => {
    if (!bad && !cond) bad = msg;
  };
  const info = (msg) => notes.push(msg);
  const zipOnly = ["zip", "apk", "aab", "ipa", "hap", "app"].includes(t.ext);
  if (zipOnly) {
    need(
      buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04,
      "不是 zip 容器（缺 PK\\x03\\x04 本地头签名）",
    );
    const z = zipList(buf);
    need(z.ok, z.why || "中央目录读不出");
    if (z.ok) {
      info("zip 条目 " + z.names.length);
      if (t.ext === "apk") {
        ["AndroidManifest.xml", "resources.arsc", "classes.dex"].forEach((n) =>
          need(z.names.includes(n), "APK 缺关键条目 " + n),
        );
        need(
          apkSigned(buf, z.eocd),
          "未见 APK Signing Block（42），这枚包没被 v2／v3 签名过，不能进发布轨",
        );
      }
      // 架构轴要落到包内证据：非 universal 的安卓档必须真有该 ABI 的 lib/ 目录，否则名字就在说谎。
      if ((t.ext === "apk" || t.ext === "aab") && t.arch !== "universal") {
        const abi = ANDROID_ABI[t.arch];
        const pre = (t.ext === "aab" ? "Base/" : "") + "lib/" + abi + "/";
        const present = z.names.some((n) => n.startsWith(pre));
        need(
          present,
          "档位说 arch=" +
            t.arch +
            (t.archRaw !== t.arch ? "（由 " + t.archRaw + " 归一）" : "") +
            "，包内却没有 " +
            pre,
        );
        if (!bad) info("包内 " + pre + " 在位");
      } else if (
        (t.ext === "apk" || t.ext === "aab") &&
        !z.names.some((n) => n.includes("/lib/") || n.startsWith("lib/"))
      ) {
        info("包内无 lib/ 原生库，架构轴对本件只是声明");
      }
      if (t.ext === "aab")
        need(
          z.names.some((n) => n.startsWith("Base/manifest/")),
          "AAB 缺 Base/manifest/（不是 gradle bundle 产物）",
        );
      if (t.ext === "ipa") {
        need(
          z.names.some((n) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(n)),
          "IPA 缺 Payload/*.app/Info.plist",
        );
        info(
          z.names.some((n) => n.endsWith(".mobileprovision"))
            ? "含描述文件"
            : "无 .mobileprovision（可能是未签或重签工件）",
        );
      }
      if (t.ext === "hap")
        info(
          z.names.some((n) => /^(config|module)\.json$/.test(n))
            ? "含模块清单"
            : "形制证据止于 zip 层（未命中 config/module.json）",
        );
      if (t.ext === "app")
        info(z.names.filter((n) => n.endsWith(".hap")).length + " 枚 .hap 内嵌件");
    }
  } else if (t.ext === "exe") {
    need(buf.length >= 64 && buf[0] === 0x4d && buf[1] === 0x5a, "不是 PE（缺 MZ 头）");
    if (!bad) {
      const pe = buf.readUInt32LE(0x3c);
      need(
        buf.length > pe + 6 && buf.readUInt32LE(pe) === 0x4550,
        "MZ 在但 PE\\0\\0 签名不在 e_lfanew=" + pe,
      );
      if (!bad) {
        const m = buf.readUInt16LE(pe + 4);
        const want = t.arch === "universal" ? null : t.arch;
        need(PE_MACHINE[m], "PE machine 0x" + m.toString(16) + " 不在表内");
        if (!bad) {
          if (!want || PE_MACHINE[m] === want) info("PE machine → " + PE_MACHINE[m]);
          else if (t.os === "windows") {
            const pay = payloadExeArchs(t, file);
            const hit = pay ? pay.ms.filter((x) => x.arch === want) : [];
            need(
              hit.length > 0,
              "外层 PE " +
                PE_MACHINE[m] +
                " 与档位 " +
                want +
                " 不符，且" +
                (pay
                  ? "载荷 " +
                    pay.dir +
                    " 里没有 " +
                    want +
                    " 架构件（读数：" +
                    pay.ms.map((x) => x.name + "=" + x.arch).join("／") +
                    "）"
                  : "取不到 win-unpacked 载荷件——架构轴无实物支撑"),
            );
            if (!bad)
              info(
                "NSIS 外层 stub " +
                  PE_MACHINE[m] +
                  "；载荷架构 " +
                  want +
                  " ← " +
                  hit.map((x) => x.name).join("／") +
                  "（" +
                  pay.dir +
                  "）",
              );
          } else need(false, "PE 架构 " + PE_MACHINE[m] + " 与档位 " + want + " 不符");
        }
      }
    }
  } else if (t.ext === "msi") {
    need(
      buf.length >= 8 && buf.readUInt32BE(0) === 0xd0cf11e0 && buf.readUInt32BE(4) === 0xa1b11ae1,
      "不是 OLE 复合文档（msi 头签名不符）",
    );
    if (!bad) info("msi 只验容器头，内部目录不在零依赖范围");
  } else if (t.ext === "deb") {
    need(buf.slice(0, 8).toString("latin1") === "!<arch>\n", "不是 ar 归档（deb 头应为 !<arch>）");
    if (!bad)
      need(
        buf.slice(0, 8192).includes("debian-binary"),
        "ar 头对但前 8 KiB 内没有 debian-binary 成员",
      );
  } else if (t.ext === "rpm") {
    need(
      buf.length >= 4 && buf[0] === 0xed && buf[1] === 0xab && buf[2] === 0xee && buf[3] === 0xdb,
      "不是 rpm（魔数 ed ab ee db 不符）",
    );
  } else if (t.ext === "dmg") {
    const tail = buf.subarray(Math.max(0, buf.length - 512));
    need(
      tail.includes(Buffer.from("koly")),
      "UDIF 尾部 512 字节内没有 koly 签名（不是 macOS dmg）",
    );
  } else if (t.ext === "AppImage") {
    need(
      buf.length >= 20 && buf[0] === 0x7f && buf.toString("latin1", 1, 4) === "ELF",
      "AppImage 的 ELF 头不符",
    );
    if (!bad) {
      const m = buf.readUInt16LE(18);
      need(ELF_MACHINE[m], "ELF e_machine 0x" + m.toString(16) + " 不在表内");
      if (!bad && t.arch !== "universal")
        need(
          ELF_MACHINE[m] === t.arch,
          "ELF 架构 " + ELF_MACHINE[m] + " 与档位 " + t.arch + " 不符",
        );
      else if (!bad)
        info(
          "ELF e_machine → " +
            ELF_MACHINE[m] +
            "；APRS 段" +
            (buf.subarray(0, 1 << 16).includes(Buffer.from("APRS"))
              ? "命中（type2）"
              : "未命中（type1 或非 AppImage 段）"),
        );
    }
  }
  if (NO_LOCAL_PROOF.has(t.ext))
    info("本机无 " + t.ext + " 实物，该容器的条目/内部结构规则按上游工具链公开形制断言");
  if (t.arch === "universal" && ["deb", "rpm", "msi", "dmg"].includes(t.ext))
    info("universal 档不验内部架构，容器内是啥就发啥");
  return { bad, notes, size: buf.length, buf };
}

// 上游元数据交叉核对：Gradle 的 output-metadata.json、electron-builder 的 *.json 都带版本与形态。
// 版本号是范式里最容易说谎的一枚——包名里的版本与程序自报版本不同源，就是发布面上的假陈述。
function crossCheckMeta(tr, t, file) {
  // 无 meta 旁件时版本与变体不可证——留一条读数，而不是让 notes 空着被读成「核过了」。
  if (!t.meta) return { bad: "", notes: ["未交叉核对：该档无 meta 旁件（版本与变体不可证）"] };
  const mf = path.join(ROOT, t.meta);
  if (!fs.existsSync(mf)) return { bad: "meta 文件不在位：" + rel(mf), notes: [] };
  let m;
  try {
    m = JSON.parse(fs.readFileSync(mf, "utf8"));
  } catch (e) {
    return { bad: "meta 不是合法 JSON：" + rel(mf) + " " + e.message, notes: [] };
  }
  const notes = [];
  let bad = "";
  const el = (m.elements && m.elements[0]) || m;
  const v = el.versionName || el.version || m.version;
  if (v !== undefined) {
    if (tr.versionInPackage) {
      const core = String(v).replace(/^v/, "");
      if (core !== tr.version.replace(/^v/, ""))
        bad =
          "版本源不闭合：名里用 " + tr.version + "，上游元数据写 " + core + "（" + rel(mf) + "）";
      else notes.push("版本源一致：" + core + " ← " + rel(mf));
    } else {
      notes.push("上游版本 " + core(v) + "，本批未拼进名（versionInPackage=false）");
    }
  }
  if (m.applicationId) notes.push("applicationId " + m.applicationId);
  const variant = m.variantName || el.variantName || el.flavor;
  if (variant) {
    if (t.flavor === "setup" && /debug/i.test(String(variant)))
      bad = bad || "把 debug 构建（variant=" + variant + "）登记成 setup 发布件，拒绝";
    if (t.flavor === "debug" && !/debug/i.test(String(variant)))
      bad = bad || "flavor=debug 但上游 variant=" + variant;
    notes.push("variant " + variant);
  }
  if (Array.isArray(m.filters) && m.filters.length)
    notes.push("上游 filters " + JSON.stringify(m.filters));
  return { bad, notes };
}
const core = (v) => String(v).replace(/^v/, "");

// 发布面凭据自查：collect 轨搬的是上游成品，配置与密钥可能已被打进包里，扫得到就拦。
// 诚实口径：deflate 条目扫不到，这条只覆盖未压缩字节与 store 条目，不等于「包内无凭据」。
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bghp_[0-9A-Za-z]{36}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  /\bLTAI[0-9A-Za-z]{12,22}\b/,
  /\bsk-[0-9A-Za-z]{32,}\b/,
];
function secretScan(buf) {
  // 超大件只扫首 64 MiB ＋ 尾 8 MiB；这条本就是「扫得到就拦」的自查，不是无凭据证明。
  const s =
    buf.length > 72 * MIB
      ? buf.subarray(0, 64 * MIB).toString("latin1") +
        buf.subarray(buf.length - 8 * MIB).toString("latin1")
      : buf.toString("latin1");
  const hit = SECRET_PATTERNS.filter((re) => re.test(s)).length;
  return hit ? hit + " 类凭据形制命中" : "";
}

// ---------- 零依赖 zip 写入（go 引擎的包内两件） ----------
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function dosStamp(d) {
  return {
    t: ((d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)) & 0xffff,
    d: (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff,
  };
}
// entries: [{ name, data, mode }]。32 位字段够用（单件上限 4 GiB）；made-by 写 0x031e（unix + zip 3.0），
// 否则解出来的权限位不可信。
function writeZip(outFile, entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const deflated = zlib.deflateRawSync(e.data, { level: 9 });
    const stored = deflated.length >= e.data.length;
    const body = stored ? e.data : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(e.data);
    const { t, d } = dosStamp(new Date());
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(t, 10);
    lh.writeUInt16LE(d, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x031e, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(t, 12);
    ch.writeUInt16LE(d, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE((e.mode << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([ch, name]));
    offset += lh.length + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.writeFileSync(outFile, Buffer.concat(parts.concat([cd, eocd])));
}

// ---------- 说明件 ----------
const launchLine = (cmd, note) => "  " + cmd + " ".repeat(Math.max(2, 50 - cmd.length)) + note;
function goRunTxt(tr, t) {
  const win = t.os === "windows";
  const bin = goBinName(tr, t);
  const run = win ? bin : "./" + bin;
  return [
    bin +
      " — " +
      t.os +
      "/" +
      t.arch +
      "/" +
      t.flavor +
      (tr.version ? "，版本 " + tr.version : "") +
      "，由 release-packaging 范式打包",
    "",
    "包里只有本二进制与这份说明，故意不带配置文件：凭据不随发布面扩散（这条不是开关）。",
    "部署时把配置目录放在运行目录能按相对路径找到的位置，或让程序从环境变量读绝对路径。",
    "",
    "启动：",
    launchLine(run, "按默认配置启动"),
    "",
  ]
    .concat(
      win
        ? []
        : [
            "包内已带 0755；用不认权限位的解压工具（如 Windows 资源管理器）解出来需自行 chmod +x。",
            "",
          ],
    )
    .join("\n");
}
function trackRunTxt(tr, rows, landed) {
  // 「本批产物」只列真落地的件；把 MISSING 也算进产物清单就是在文档里写假话。
  const okRows = rows.filter((r) => r.state === "OK");
  const missRows = rows.filter((r) => r.state !== "OK");
  const lines = [
    tr.name + " 发布包 — 由 release-packaging 范式生成（engine=" + tr.engine + "）",
    "",
    "命名范式：`<track>_<domain>_<os>_<arch>_<flavor>" +
      (CFG.versionInPackage ? "_v<version>" : "") +
      ".<ext>`，" +
      "track=" +
      tr.name +
      "、domain=" +
      CFG.domain +
      "、versionInPackage=" +
      CFG.versionInPackage +
      (tr.version ? "（本批版本 " + tr.version + "）" : "（本批包名不含版本）") +
      "；规范在脚本里，配置只定档位。",
    "本目录：" + landed + "（--out 改写时这里是真实落点，不是一律写 dist）",
    "flavor→容器对照（本轨本批用到的）：" +
      [...new Set(tr.targets.map((t) => t.os + "/" + t.flavor + "→" + t.ext))].join("、"),
    "本批落地产物：" + (okRows.length ? okRows.map((r) => r.name).join("、") : "（无）"),
    missRows.length
      ? "未落地档位：" + missRows.map((r) => r.name + "（" + r.state + "）").join("、")
      : "未落地档位：无",
    "",
  ];
  if (tr.engine === "go") {
    lines.push(
      "包内两件：" +
        tr.bin +
        "[.exe] ＋ 该档自己的 " +
        tr.readme +
        "；不重打别人的包，发布面不含配置与凭据。",
      "",
    );
  } else {
    lines.push(
      "本轨产物由上游工具链生成，本脚本不重打包：重新封装 APK／AAB／IPA／DMG 会让上游签名失效。",
      "改名只动文件名，字节不动；逐件 sha256 见 " +
        tr.sums +
        "（校验：sha256sum -c " +
        tr.sums +
        "）。",
      "形制核验覆盖容器头与关键条目；deflate 压缩体内的凭据扫不到，凭据面仍要按项目自查。",
      "发布面不放 descriptor：它只留在工程配置目录（config／configs 之一）。上游若把整个配置目录塞进安装包，须按上游工具链的排除面点名处理。",
      "",
    );
  }
  lines.push("档位读数：");
  rows.forEach((r) => lines.push(launchLine(r.name, r.state + (r.note ? " — " + r.note : ""))));
  lines.push("");
  return lines.join("\n");
}

// ---------- 主流程 ----------
const rows = [];
let bad = 0;
const rec = (target, from, to, state, note) => {
  rows.push({ target, from, to, state, note: note || "" });
  if (state === "FAILED") bad++;
};

function globFiles(pattern) {
  const segs = pattern.split("/");
  let cur = [ROOT];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const next = [];
    const last = i === segs.length - 1;
    for (const d of cur) {
      if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
      if (seg === "**") {
        const walk = (p) => {
          next.push(p);
          for (const e of fs.readdirSync(p, { withFileTypes: true }))
            if (e.isDirectory()) walk(path.join(p, e.name));
        };
        walk(d);
        continue;
      }
      if (seg.includes("*")) {
        const re = new RegExp(
          "^" + seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$",
        );
        for (const e of fs.readdirSync(d))
          if (re.test(e)) {
            const f = path.join(d, e);
            if (last && fs.statSync(f).isFile()) next.push(f);
            else if (!last && fs.statSync(f).isDirectory()) next.push(f);
          }
        continue;
      }
      const f = path.join(d, seg);
      if (last) {
        if (fs.existsSync(f) && fs.statSync(f).isFile()) next.push(f);
      } else if (fs.existsSync(f) && fs.statSync(f).isDirectory()) next.push(f);
    }
    cur = next;
  }
  return cur;
}

function packTrack(tr) {
  const sub = tr.outDir.startsWith("dist/") ? tr.outDir.slice(5) : path.posix.basename(tr.outDir);
  const dest = path.join(OUT_ROOT, sub);
  fs.mkdirSync(dest, { recursive: true });
  const trackRows = [];
  for (const t of tr.targets) {
    const tag = tr.name + "/" + t.os + "/" + t.arch + "/" + t.flavor;
    const name = artifactName(tr, t);
    const outFile = path.join(dest, name);
    const to = rel(outFile);
    if (tr.engine === "go") {
      if (NO_BUILD) {
        if (!fs.existsSync(outFile)) {
          rec(tag, tr.mainPkg, to, "FAILED", "--no-build 不交叉编译，且规范名产物不在位");
          trackRows.push({ name, state: "MISSING", note: "现包不在位" });
          continue;
        }
        const s = fs.statSync(outFile);
        rec(tag, tr.mainPkg, to, "OK", "未重建，现包 " + bytes(s.size) + " sha1:" + sha1(outFile));
        trackRows.push({ name, state: "OK", note: bytes(s.size) + " sha1:" + sha1(outFile) });
        continue;
      }
      const stage = path.join(ROOT, "build", "pkg-stage", tr.name, t.os + "_" + t.arch);
      fs.rmSync(stage, { recursive: true, force: true });
      fs.mkdirSync(stage, { recursive: true });
      const bin = path.join(stage, goBinName(tr, t));
      process.stdout.write(
        ":: GOOS=" +
          t.os +
          " GOARCH=" +
          t.arch +
          " CGO_ENABLED=0 go build -o " +
          rel(bin) +
          " " +
          tr.mainPkg +
          "\n",
      );
      const r = cp.spawnSync("go", ["build", "-o", bin, tr.mainPkg], {
        cwd: ROOT,
        stdio: "inherit",
        shell: process.platform === "win32",
        env: Object.assign({}, process.env, { GOOS: t.os, GOARCH: t.arch, CGO_ENABLED: "0" }),
      });
      if (r.status !== 0 || !fs.existsSync(bin)) {
        rec(tag, tr.mainPkg, "—", "FAILED", "go build 非零退出或产物缺席");
        fs.rmSync(stage, { recursive: true, force: true });
        continue;
      }
      const buf = fs.readFileSync(bin);
      const leak = secretScan(buf);
      writeZip(outFile, [
        { name: goBinName(tr, t), data: buf, mode: 0o100_755 },
        { name: tr.readme, data: Buffer.from(goRunTxt(tr, t), "utf8"), mode: 0o100_644 },
      ]);
      // 自检：读回自己写的 zip，验两件、验 0755、验 made-by=unix（外部解压器读得到的，这里先从字节层读到）
      const z = zipList(fs.readFileSync(outFile));
      const selfBad = !z.ok
        ? z.why
        : z.names.length !== 2 || z.names[0] !== goBinName(tr, t) || z.names[1] !== tr.readme
          ? "包内条目不是两件：" + z.names.join("、")
          : (z.modes[0] & 0o777) !== 0o755
            ? "二进制权限位不是 0755：" + (z.modes[0] & 0o777).toString(8)
            : z.madeBy[0] !== 0x03
              ? "made-by 高位不是 unix（0x03）：" + z.madeBy[0]
              : "";
      fs.rmSync(stage, { recursive: true, force: true });
      if (selfBad) {
        rec(tag, tr.mainPkg, to, "FAILED", "zip 自检不过：" + selfBad);
        continue;
      }
      if (leak) {
        rec(tag, tr.mainPkg, to, "FAILED", "发布面凭据自查命中：" + leak + "（二进制层）");
        continue;
      }
      rec(
        tag,
        tr.mainPkg,
        to,
        "OK",
        bytes(fs.statSync(outFile).size) +
          " ← 本体 " +
          bytes(buf.length) +
          "，包内两件，0755，unix made-by，sha1:" +
          sha1(outFile),
      );
      trackRows.push({
        name,
        state: "OK",
        note: bytes(fs.statSync(outFile).size) + " sha1:" + sha1(outFile),
      });
      continue;
    }
    // collect：定位上游产物 → 核验 → 改名落地（永不重封装）
    if (NO_BUILD) {
      if (!fs.existsSync(outFile)) {
        rec(tag, t.from, to, "FAILED", "--no-build 只校验规范名产物在位，不在位");
        trackRows.push({ name, state: "MISSING", note: "现件不在位" });
        continue;
      }
      const chk = inspect(outFile, tr, t);
      const meta = crossCheckMeta(tr, t, outFile);
      const why = chk.bad || meta.bad;
      rec(
        tag,
        t.from,
        to,
        why ? "FAILED" : "OK",
        why ||
          "未搬迁，在位件核验通过 " +
            bytes(chk.size) +
            " sha1:" +
            sha1(outFile) +
            (chk.notes.length ? "；" + chk.notes.join("；") : "") +
            (meta.notes.length ? "；" + meta.notes.join("；") : ""),
      );
      trackRows.push({ name, state: why ? "FAILED" : "OK", note: why || "核验通过" });
      continue;
    }
    const cands = globFiles(t.from);
    if (!cands.length) {
      rec(
        tag,
        t.from,
        "—",
        "FAILED",
        "上游产物未找到（先跑该轨的构建，或修 from 指向）：" + t.from,
      );
      trackRows.push({ name, state: "MISSING", note: "来源缺席" });
      continue;
    }
    cands.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (cands.length > 1)
      process.stdout.write(
        ":: " + tag + " 来源命中 " + cands.length + " 件，取 mtime 最新：" + rel(cands[0]) + "\n",
      );
    const src = cands[0];
    const chk = inspect(src, tr, t);
    const meta = crossCheckMeta(tr, t, src);
    const leak = chk.buf ? secretScan(chk.buf) : "";
    const why = chk.bad || meta.bad || leak;
    if (why) {
      rec(
        tag,
        rel(src),
        "—",
        "FAILED",
        why + (chk.notes.length ? "（" + chk.notes.join("；") + "）" : ""),
      );
      trackRows.push({ name, state: "FAILED", note: why });
      continue;
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.copyFileSync(src, outFile);
    const st = fs.statSync(src);
    fs.utimesSync(outFile, st.atime, st.mtime);
    // 字节不动是本轨的唯一承诺：拷完立刻用大小＋sha256 对一次，改名不能改内容
    const same = fs.statSync(outFile).size === st.size && sha256(outFile) === sha256(src);
    if (!same) {
      rec(tag, rel(src), to, "FAILED", "改名后字节与来源不一致（copy 面异常）");
      trackRows.push({ name, state: "FAILED", note: "字节不等" });
      continue;
    }
    rec(
      tag,
      rel(src),
      to,
      "OK",
      bytes(st.size) +
        " sha256:" +
        sha256(outFile).slice(0, 12) +
        "；逐字节同源于 " +
        st.size +
        " B" +
        (chk.notes.length ? "；" + chk.notes.join("；") : "") +
        (meta.notes.length ? "；" + meta.notes.join("；") : ""),
    );
    trackRows.push({ name, state: "OK", note: bytes(st.size) + " sha1:" + sha1(outFile) });
  }
  // 记账面：索引说明件 + 校验清单（collect 轨逐件 sha256，go 轨同样列出，sha256sum -c 直接可用）
  fs.writeFileSync(path.join(dest, tr.readme), trackRunTxt(tr, trackRows, rel(dest)));
  const ok = trackRows.filter((r) => r.state === "OK");
  fs.writeFileSync(
    path.join(dest, tr.sums),
    ok.length
      ? // GNU 校验清单的二进制形制是「哈希 空格 *文件名」：写成两个空格再加星号，文件名会被当成字面量 `*x.apk`。
        ok.map((r) => sha256(path.join(dest, r.name)) + " *" + r.name).join("\n") + "\n"
      : "# 本批无通过档位，故无校验行\n",
  );
  return ok.length;
}

const active = CFG.tracks.filter((tr) => !TRACK_FILTER.size || TRACK_FILTER.has(tr.name));
if (!active.length)
  die(
    "轨名过滤后没有可跑的轨；配置里的轨：" +
      CFG.tracks.map((t) => t.name).join("／") +
      "，过滤参数：" +
      ONLY.join(" "),
  );
if (!NO_BUILD && active.some((tr) => tr.engine === "go")) {
  const probe = cp.spawnSync("go", ["version"], { cwd: ROOT, encoding: "utf8" });
  if (probe.status !== 0)
    die("go 命令不可用，go 轨交叉编译无从谈起：" + (probe.stderr || "").trim());
  process.stdout.write(":: " + (probe.stdout || "").trim() + "\n");
}
let artifacts = 0;
for (const tr of active) artifacts += packTrack(tr);

fs.mkdirSync(OUT_ROOT, { recursive: true });
const manifest = {
  generatedAt: new Date().toISOString(),
  root: rel(OUT_ROOT),
  config: rel(CFG_FILE),
  naming:
    "<track>_<domain>_<os>_<arch>_<flavor>" +
    (CFG.versionInPackage ? "_v<version>" : "") +
    ".<ext>",
  domain: CFG.domain,
  entries: rows,
};
fs.writeFileSync(path.join(OUT_ROOT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

if (JSONOUT) {
  console.log(JSON.stringify(manifest, null, 2));
} else {
  const w = Math.max(...rows.map((r) => (r.target + " " + r.state).length), 14);
  console.log("\n=== 发布包汇总（" + active.map((t) => t.name).join("／") + "）===");
  rows.forEach((r) =>
    console.log(
      "  " +
        (r.target + " " + r.state).padEnd(w) +
        "  " +
        r.to +
        (r.note ? "   [" + r.note + "]" : ""),
    ),
  );
  console.log(
    "  entries " +
      rows.length +
      " | 非绿 " +
      bad +
      " | 产物 " +
      artifacts +
      " 件 | 记账面 " +
      active
        .map((t) =>
          rel(
            path.join(
              OUT_ROOT,
              t.outDir.startsWith("dist/") ? t.outDir.slice(5) : path.posix.basename(t.outDir),
            ),
          ),
        )
        .join("／"),
  );
}
process.exit(bad ? 1 : 0);

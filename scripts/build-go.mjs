#!/usr/bin/env node
/**
 * Go 侧三条命令的唯一入口（docs/design/go-gateway-migration.md §6.4 甲形制 / §5.5）
 *
 *   node scripts/build-go.mjs           go build -o <dist/gateway/lh-gateway[.exe]> ./cmd/lh-gateway
 *   node scripts/build-go.mjs --vet     go vet ./...
 *   node scripts/build-go.mjs --test    go test ./...
 *
 * 三条命令之前都先跑一次**内嵌暂存面**同步（`internal/webfs/pack/` ← `dist/live` / `dist/console`，
 * docs/design/single-binary-tray.md §6）：build 模式缺产物判红且不合成占位页，vet/test 模式
 * 在产物缺席时合成占位页只证编译面。`//go:embed all:pack` 对空目录是编译失败，不填它就会把
 * 「没先跑前端构建」说成代码错误。
 *
 * 写成真实 .mjs 而不是把 `go build -o dist/gateway/lh-gateway.exe ./cmd/lh-gateway` 塞进
 * package.json：那会把 `-o` 落点与 `.exe` 形制变成第二份真相（DEC-43 的「声明位置」判据），
 * 而且 Windows 下的引号转义本来就不可靠（同 `scripts/clean.mjs` 头注那句）。
 * 落点、入口名单、缺工具链时说什么，三件事都只在 `scripts/lib/go.mjs` 里各存在一次。
 *
 * 缺 Go 工具链时判红而不是跳过（规格 §6.4 甲的代价项，写在话术里而不是静默）：本脚本必须给出
 * 「下一步」，与原 `scripts/dev.mjs`（已随 DEC-89 的 switch-4 删除）里 `loadShared()` 失败那句同形制——报 `go: command not found`
 * 等于把一个可自解的环境问题说成代码问题。
 */
import { cpSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GO_BUILD_TARGETS,
  WEBFS_PACK_DIR,
  WEBFS_TREES,
  goArtifactPath,
  goArtifactRel,
  goLinkFlags,
  probeGoToolchain,
  runGo,
  tailLines,
} from "./lib/go.mjs";
import { REPO_ROOT } from "./lib/repo.mjs";

const MODES = {
  build: {
    args: (command) => {
      // 链接开关只在 GO_LINK_FLAGS 登记过的入口 + 平台组合上出现（Windows 的 lh-app 不弹黑窗）。
      const ldflags = goLinkFlags(command);
      return [
        "build",
        ...(ldflags ? ["-ldflags", ldflags] : []),
        "-o",
        goArtifactPath(command),
        `./cmd/${command}`,
      ];
    },
    label: "go build",
    script: "npm run build:gateway",
  },
  vet: { args: () => ["vet", "./..."], label: "go vet", script: "npm run vet:go" },
  test: { args: () => ["test", "./..."], label: "go test", script: "npm run test:go" },
};

/** 只认 --vet / --test：别的旗标说清楚再按默认走，不静默改语义 */
function resolveMode(argv) {
  if (argv.includes("--vet")) return "vet";
  if (argv.includes("--test")) return "test";
  for (const flag of argv) {
    if (flag.startsWith("-") && flag !== "--") {
      console.log(`未知旗标 ${flag}（本脚本只认 --vet / --test）；按默认 go build 执行`);
    }
  }
  return "build";
}

/** 失败详情：Go 把成因打在输出尾部，全量打印会淹掉闸门报告（同 go.mjs `tailLines` 的取向） */
function printTail(out, n = 40) {
  const nonEmpty = out.split("\n").filter((l) => l.trim() !== "").length;
  const lines = tailLines(out, n);
  const dropped = nonEmpty - lines.length;
  if (dropped > 0) console.log(`  …（省略前 ${dropped} 行，完整输出手跑同一条命令可见）`);
  for (const l of lines) console.log(`  ${l}`);
}

/** 占位页里的标记串 —— 与 `internal/webfs` 的 `PlaceholderSentinel` 同值，漂移由 webfs_test.go 断 */
const PLACEHOLDER_SENTINEL = "LH_WEBFS_PLACEHOLDER";

/**
 * 合成一枚「这不是产物」的 index.html。
 *
 * 只在 `--vet` / `--test` 且 dist 缺席时用：那两种模式要的是编译面，而 `//go:embed` 对空目录直接
 * 编译失败，会把「没先跑前端构建」说成代码错误。build 模式绝不走这条路 —— 静默出一枚
 * 没有页面的 exe 才是真事故（§8 P0 的第一条红证打的就是这里）。
 */
function placeholderHtml(kind) {
  return `<!doctype html>
<!-- ${PLACEHOLDER_SENTINEL}：内嵌暂存面的合成占位页，非 vite 产物。
     填真产物：npm run build:live && npm run build:console，再 npm run build:gateway -->
<html lang="zh-CN"><head><meta charset="utf-8"><title>${kind} · 未打包</title></head>
<body><p>${PLACEHOLDER_SENTINEL}</p></body></html>
`;
}

/** 两棵树 `assets/` 的 basename 交集 —— 形制 (a) 共用一枚 /assets 命名空间的重名对账（§3.1 代价 ①）。 */
function assetCollisions() {
  const seen = new Map();
  const clashes = [];
  for (const { kind, from } of WEBFS_TREES) {
    const dir = join(REPO_ROOT, from, "assets");
    let names = [];
    try {
      names = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const name of names) {
      const owner = seen.get(name);
      if (owner && owner !== kind) clashes.push(`${name}（${owner} / ${kind}）`);
      seen.set(name, kind);
    }
  }
  return clashes;
}

/**
 * 把两棵 vite 产物拷进 embed 暂存面。返回 `{ filled, synthesized, errors }`：
 * `errors` 非空时调用方判红（build 模式），`synthesized` 只在 vet/test 模式出现并打印读数。
 */
function syncEmbedPack({ strict }) {
  const errors = [];
  let filled = 0;
  let synthesized = 0;
  for (const { kind, from } of WEBFS_TREES) {
    const src = join(REPO_ROOT, from);
    const dest = join(REPO_ROOT, WEBFS_PACK_DIR, kind);
    let hasSource = false;
    try {
      hasSource = statSync(join(src, "index.html")).isFile();
    } catch {
      hasSource = false;
    }
    if (!hasSource) {
      if (strict) {
        errors.push(`${kind}：${from}/index.html 不在`);
        continue;
      }
      rmSync(dest, { recursive: true, force: true });
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, "index.html"), placeholderHtml(kind));
      synthesized += 1;
      continue;
    }
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    cpSync(src, dest, { recursive: true });
    filled += 1;
  }
  return { filled, synthesized, errors, collisions: assetCollisions() };
}

/** 暂存面读回后的自检：件数与源一致，防「拷了一半」这种最难从现象倒推的状态 */
function packFileCount(kind) {
  const dir = join(REPO_ROOT, WEBFS_PACK_DIR, kind);
  let n = 0;
  const walk = (p) => {
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(p, entry.name));
      else n += 1;
    }
  };
  try {
    walk(dir);
  } catch {
    return -1;
  }
  return n;
}

function sourceFileCount(from) {
  let n = 0;
  const walk = (p) => {
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(p, entry.name));
      else n += 1;
    }
  };
  try {
    walk(join(REPO_ROOT, from));
  } catch {
    return -1;
  }
  return n;
}

function main() {
  const mode = resolveMode(process.argv.slice(2));
  const spec = MODES[mode];

  const toolchain = probeGoToolchain();
  if (!toolchain.ok) {
    console.log(`[FAIL] ${toolchain.message}`);
    for (const step of toolchain.nextSteps) console.log(`  ${step}`);
    return 1;
  }
  console.log(`工具链 ${toolchain.version} · ${spec.label}`);

  const pack = syncEmbedPack({ strict: mode === "build" });
  if (pack.errors.length > 0) {
    console.log(`[FAIL] 内嵌暂存面未填：${pack.errors.join("；")}`);
    console.log(
      "  下一步：先跑 npm run build:live && npm run build:console（embed 拷贝步在 go build 之前）",
    );
    console.log("  说明：build 模式刻意不合成占位页 —— 静默发布一枚没有页面的 exe 比编译红更难查");
    return 1;
  }
  if (pack.collisions.length > 0) {
    console.log(`[FAIL] 两棵产物树的 assets/ basename 重名：${pack.collisions.join("、")}`);
    console.log("  下一步：形制 (a) 下 /assets 是两棵树共用的命名空间，重名即无法判定谁在应答");
    console.log(
      "  说明：改 vite 侧的 assetsDir / hash 形制，或整批改走形制 (b)（docs/design/single-binary-tray.md §3.2）",
    );
    return 1;
  }
  for (const { kind, from } of WEBFS_TREES) {
    const packed = packFileCount(kind);
    const source = sourceFileCount(from);
    console.log(`embed ${WEBFS_PACK_DIR}/${kind}  ${packed} 件（源 ${source} 件）`);
    if (packed !== source) {
      console.log(`[FAIL] 暂存面与源件数不符（${kind}）：${packed} vs ${source}`);
      console.log("  下一步：手跑一次 npm run build:gateway 看是否被文件锁（编辑器占用）拦了一半");
      return 1;
    }
  }
  if (pack.synthesized > 0) {
    console.log(
      `  注：${pack.synthesized} 棵树是合成占位态（dist 产物不在）—— 只证编译面，运行面按未验证读`,
    );
  }

  const commands = mode === "build" ? GO_BUILD_TARGETS : [null];
  for (const command of commands) {
    const args = spec.args(command);
    const run = runGo(args);
    if (run.missing) {
      console.log(`[FAIL] 探针给出 ${toolchain.version}，执行 ${spec.label} 时仍报 ENOENT`);
      console.log("  下一步：在同一个终端手跑 " + args[0] + " version 与 " + args.join(" "));
      return 1;
    }
    if (run.timedOut) {
      console.log(`[FAIL] ${spec.label} 超时（600s）：${args.join(" ")}`);
      console.log("  下一步：手跑同一条命令看是否卡在下载或测试挂起（本脚本不等后台）");
      return 1;
    }
    if (!run.ok) {
      console.log(`[FAIL] ${args.join(" ")} 退出码 ${run.code}`);
      printTail(run.out);
      console.log(
        `  下一步：修掉上面这条失败——${spec.script} 已接进六道门，缺工具链与代码不通过都判红`,
      );
      return 1;
    }
    if (mode === "build") {
      const size = statSync(goArtifactPath(command)).size;
      const ld = goLinkFlags(command);
      console.log(`built ${goArtifactRel(command)}  ${size} 字节${ld ? `  -ldflags ${ld}` : ""}`);
    } else {
      printTail(run.out, 20);
    }
  }
  console.log(`[PASS] ${spec.label}`);
  return 0;
}

process.exitCode = main();

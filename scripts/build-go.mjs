#!/usr/bin/env node
/**
 * Go 侧三条命令的唯一入口（docs/design/go-gateway-migration.md §6.4 甲形制 / §5.5）
 *
 *   node scripts/build-go.mjs           go build -o <dist/gateway/lh-gateway[.exe]> ./cmd/lh-gateway
 *   node scripts/build-go.mjs --vet     go vet ./...
 *   node scripts/build-go.mjs --test    go test ./...
 *
 * 写成真实 .mjs 而不是把 `go build -o dist/gateway/lh-gateway.exe ./cmd/lh-gateway` 塞进
 * package.json：那会把 `-o` 落点与 `.exe` 形制变成第二份真相（DEC-43 的「声明位置」判据），
 * 而且 Windows 下的引号转义本来就不可靠（同 `scripts/clean.mjs` 头注那句）。
 * 落点、入口名单、缺工具链时说什么，三件事都只在 `scripts/lib/go.mjs` 里各存在一次。
 *
 * 缺 Go 工具链时判红而不是跳过（规格 §6.4 甲的代价项，写在话术里而不是静默）：本脚本必须给出
 * 「下一步」，与 `scripts/dev.mjs` 里 `loadShared()` 失败那句同形制——报 `go: command not found`
 * 等于把一个可自解的环境问题说成代码问题。
 */
import { statSync } from "node:fs";
import {
  GO_BUILD_TARGETS,
  goArtifactPath,
  goArtifactRel,
  probeGoToolchain,
  runGo,
  tailLines,
} from "./lib/go.mjs";

const MODES = {
  build: {
    args: (command) => ["build", "-o", goArtifactPath(command), `./cmd/${command}`],
    label: "go build",
    script: "npm run build:go",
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
      console.log(`built ${goArtifactRel(command)}  ${size} 字节`);
    } else {
      printTail(run.out, 20);
    }
  }
  console.log(`[PASS] ${spec.label}`);
  return 0;
}

process.exitCode = main();

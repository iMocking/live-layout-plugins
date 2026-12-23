/**
 * Go 工具链与产物路径的唯一持有者（docs/design/go-gateway-migration.md §6.4 / §9.2）
 *
 * 为什么要有这一个文件：`-o` 的目标路径、Windows 的 `.exe` 形制、以及「没有 go 命令时该说什么」
 * 这三件事，一旦分散就会分叉——`package.json` 里写一份、`scripts/*.mjs` 里写一份、文档里再写一份，
 * 换平台或换落点时必然漏一处。所以本模块是**唯一**持有者，`scripts/build-go.mjs`（三条命令的
 * 唯一入口）与 `scripts/lib/contract-pack.mjs`（契约件的 `launchers` 族）都从这里取。
 *
 * 「缺工具链」必须给**下一步**而不是只把 `go: command not found` 抛给用户（与 `scripts/dev.mjs`
 * 里 `loadShared()` 失败那写法同形制）：这三条命令是 `npm run build` / `typecheck` / `test` 的一环，
 * 报「命令不存在」等于把一个可自解的环境问题说成代码问题。
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./repo.mjs";

/** Go 产物的落点目录（相对仓库根，正斜杠） */
export const GO_OUTPUT_DIR = "dist/gateway";

/** 本仓的四个入口（§9.2）；包路径 = `cmd/<name>` */
export const GO_COMMANDS = ["lh-gateway", "lh-dev", "lh-stop", "lh-doctor"];

/** 四枚构建目标（switch-2 起四枚入口齐备；缺的 cmd 目录会在 build 阶段直接报错） */
export const GO_BUILD_TARGETS = [...GO_COMMANDS];

/** Windows 的可执行文件必须带 `.exe`，其它平台不带扩展名 */
export function goBinaryName(command = "lh-gateway", platform = process.platform) {
  if (!GO_COMMANDS.includes(command)) {
    throw new Error(`未知 Go 入口 ${command}，已知：${GO_COMMANDS.join(" / ")}`);
  }
  return platform === "win32" ? `${command}.exe` : command;
}

/** 产物绝对路径（`-o` 唯一形制） */
export function goArtifactPath(
  command = "lh-gateway",
  dir = GO_OUTPUT_DIR,
  platform = process.platform,
  root = REPO_ROOT,
) {
  return join(root, dir, goBinaryName(command, platform));
}

/** 产物相对路径（写进日志与契约件的那一枚，正斜杠） */
export function goArtifactRel(
  command = "lh-gateway",
  dir = GO_OUTPUT_DIR,
  platform = process.platform,
) {
  return `${dir}/${goBinaryName(command, platform)}`;
}

/**
 * `go.mod` 里的 `go` 行是版本要求的唯一来源（现读 `go 1.27`）。
 * 缺工具链的提示语要引它，而不是在脚本里再抄一个数：抄来的数会随 `go.mod` 变脏，
 * 而读者正是拿这句话去装版本的。读不到就不报数（宁可少说一句，不可说错一句）。
 */
export function requiredGoVersion(root = REPO_ROOT) {
  try {
    const m = /^go\s+(\d+\.\d+)/m.exec(readFileSync(join(root, "go.mod"), "utf8"));
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * 工具链探针。返回 `{ ok, version, message, nextSteps }`，`ok=false` 时 `message` 已含下一步。
 * 只用一次 `go version` 判定：不用 `go env` 之类，因为缺工具链时两者同样失败，而 `version`
 * 顺带给出口令行的读数（排查 PATH 与多版本时用得着）。
 */
export function probeGoToolchain(root = REPO_ROOT) {
  const run = spawnSync("go", ["version"], { cwd: root, encoding: "utf8" });
  if (run.error && run.error.code === "ENOENT") {
    const want = requiredGoVersion(root);
    return {
      ok: false,
      version: null,
      message: "未找到 `go` 命令（PATH 里没有 Go 工具链）",
      nextSteps: [
        `下一步：装 Go ${want ?? "（版本要求见 go.mod 的 go 行）"} 或以上（winget install GoLang.Go 或 https://go.dev/dl/）`,
        "下一步：装好后**重开终端**让 PATH 生效，再跑 npm run build:go",
        "说明：本仓的 npm run build / typecheck / test 三条链各含一枚 Go 门（§6.4 甲），缺工具链一律判红而不是跳过",
      ],
    };
  }
  if (run.status !== 0) {
    const why = String(run.stderr || run.stdout || `exit ${run.status}`).split(/\r?\n/)[0];
    return {
      ok: false,
      version: null,
      message: `\`go version\` 失败：${why}`,
      nextSteps: ["下一步：修好 Go 安装（同一终端里手跑 go version 应给出版本号）"],
    };
  }
  return {
    ok: true,
    version: String(run.stdout || "").trim(),
    message: "",
    nextSteps: [],
  };
}

/**
 * 跑一条 go 命令。不抛：把成败与输出交回调用方决定是判红还是打印。
 * `missing` 单独成位，是为了让调用方能把「环境缺工具链」与「代码不通过」两种红分开说。
 */
export function runGo(args, { root = REPO_ROOT, timeout = 600_000 } = {}) {
  const run = spawnSync("go", args, { cwd: root, encoding: "utf8", timeout });
  const missing = Boolean(run.error && run.error.code === "ENOENT");
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  return {
    args: [...args],
    missing,
    ok: !missing && run.status === 0,
    code: missing ? -1 : run.status,
    out: out.replace(/\r\n/g, "\n"),
    timedOut: run.signal === "SIGTERM" || run.error?.code === "ETIMEDOUT",
  };
}

/** 输出尾部 N 行（Go 的失败详情在后半段，全量打印会淹掉闸门报告） */
export function tailLines(text, n = 12) {
  const lines = String(text)
    .replace(/\s+$/, "")
    .split(/\n/)
    .filter((l) => l.trim() !== "");
  return lines.slice(Math.max(0, lines.length - n));
}

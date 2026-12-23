/**
 * Go 薄壳 scripts/run-go.mjs 的契约（docs/design/go-gateway-migration.md §9.5 形制 b）
 *
 * 要防的两类事故：
 *   1. 壳子开始「懂业务」——替产物解析旗标、补默认值、答 --help，于是与 cmd/ 里的旗标表
 *      出现两套并存（§9.2 明确旗标语义只在 Go 启动器里）。
 *   2. argv 没逐字透传——被壳子吞掉、改写或按空格劈开，而 §9.6 项 1 的 Go 侧用例是按
 *      「收到的 argv 原样」断的，壳子这边出错只会表现为「用户参数莫名失效」。
 *
 * 判据用**真产物**（dist/gateway/lh-doctor，先跑 npm run build），不造假的替身二进制：
 * 替身只能证明壳子会 spawn，证不出 Go 侧真的按原 argv 读。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { goArtifactRel } from "../scripts/lib/go.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUN_GO = join(REPO_ROOT, "scripts", "run-go.mjs");

function runShell(args) {
  return spawnSync(process.execPath, [RUN_GO, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

test("run-go.mjs 把子命令之后的 argv 逐字交给 Go 产物，并原样回传退出码", () => {
  // lh-doctor 不接受任何参数：收到就 2 退并把实得 argv join(" ") 回显。
  // 中间的双空格只存在于此**单个** argv 元素内部：若壳子按空格劈开或做 split/join 归一，
  // 回显里就只剩单空格——这条是「逐字」的唯一可观测面（与 cmd/lh-doctor 参数拒绝用例配对）。
  const res = runShell(["doctor", "--a", "x  y", "--help"]);
  const out = `${res.stdout}${res.stderr}`;
  assert.equal(res.status, 2, `退出码应原样回传 Go 产物的 2，实得 ${res.status}；输出=${out}`);
  assert.match(out, /实得 --a x  y --help/, `argv 未被逐字转交（或 --help 被壳子截走）：${out}`);
  assert.ok(
    !out.includes("用法：node scripts/run-go.mjs"),
    "壳子不该自己答 --help——旗标语义归 cmd/ 里的 Go 启动器",
  );
});

test("run-go.mjs 对未知子命令给用法并 2 退", () => {
  const res = runShell(["nope"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /用法：node scripts\/run-go\.mjs/);
});

test("run-go.mjs 缺产物时指路「先跑 npm run build」并非 0 退（不执行任何替身）", () => {
  // 在临时目录里复刻 scripts/ 布局：REPO_ROOT 由 lib/repo.mjs 按模块位置算，于是 dist 是空的
  const dir = mkdtempSync(join(tmpdir(), "lh-run-go-"));
  try {
    cpSync(join(REPO_ROOT, "scripts", "run-go.mjs"), join(dir, "scripts", "run-go.mjs"));
    cpSync(join(REPO_ROOT, "scripts", "lib", "go.mjs"), join(dir, "scripts", "lib", "go.mjs"));
    cpSync(join(REPO_ROOT, "scripts", "lib", "repo.mjs"), join(dir, "scripts", "lib", "repo.mjs"));
    const res = spawnSync(process.execPath, [join(dir, "scripts", "run-go.mjs"), "stop"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0, "缺产物不得 0 退（否则 npm run stop 会假装成功）");
    assert.match(res.stderr, /先跑 npm run build/, `缺产物提示要给出下一步：${res.stderr}`);
    assert.ok(
      res.stderr.includes(goArtifactRel("lh-stop")),
      `提示里要点名缺的是哪一枚产物（${goArtifactRel("lh-stop")}）：${res.stderr}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run-go.mjs 是薄壳：不含端口 / 旗标语义 / 横幅 / 账本，产物路径只从 lib/go.mjs 取", () => {
  const src = readFileSync(RUN_GO, "utf8");
  const forbidden = [
    ["端口/环回字面", /LH_GATEWAY|127\.0\.0\.1|\b5174\b|\b5310\b/],
    ["旗标表", /--serve|--no-gateway|--source|--dev-port|--gateway-port|--port\b/],
    ["账本/指纹", /state\.json|ledger|指纹|fingerprint/i],
    ["进程管理", /spawnProc|taskkill|kill\(/],
    ["硬编码产物路径", /dist[\\/]gateway/],
  ];
  for (const [name, re] of forbidden) {
    assert.ok(
      !re.test(src),
      `薄壳里出现了${name}（${re}）——这些语义归 cmd/ 的 Go 启动器或 lib/go.mjs`,
    );
  }
  assert.match(
    src,
    /from "\.\/lib\/go\.mjs"/,
    "产物路径必须从 scripts/lib/go.mjs 取（唯一持有者）",
  );
});

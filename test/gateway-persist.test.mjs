/**
 * 落库禁用态黑盒（docs/design/react-split-persistence.md §7.3 / DEC-87 / REQ-56）。
 *
 * 真产物 `lh-gateway --serve` 在**仓库外的临时根**里起（临时根只铺 package.json 的
 * workspaces 标记 + 入库模板 config/config.yaml）：隔离靠 `--config-dir` 显式钉住临时根的配置目录，
 * **不靠 `cwd`**——目录解析锚在 exe 所在目录（DEC-90），只换 cwd 会照样读回本仓的 config.local.yaml：
 *   - 默认配置 `persist.enabled=false`：`/status.storage.state === "disabled"`；
 *   - `/api/events`、`/api/events/count`、`/api/sessions` 三路径 503 storage-disabled；
 *   - 不创建 `data/`、不落 sqlite 文件（禁用态零运行时开销的第一层外显）。
 *
 * 开启态集成全在 Go 侧（internal/eventstore 真 sqlite + internal/transport 真 socket），
 * 本文件只守禁用态不回归；夹具在临时目录，用例结束即杀进程并清理。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { goArtifactPath } from "../scripts/lib/go.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForStatus(base, child, getLog) {
  const deadline = Date.now() + 15000;
  let lastErr = "尚无响应";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`网关提前退出（code=${child.exitCode}）：${getLog()}`);
    }
    try {
      const resp = await fetch(`${base}/status`);
      if (resp.ok) return { resp, status: await resp.json() };
      lastErr = `HTTP ${resp.status}`;
    } catch (err) {
      lastErr = String(err && err.message ? err.message : err);
    }
    await sleep(50);
  }
  throw new Error(`等待网关 /status 超时（${lastErr}）：${getLog()}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
      resolveStop();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
    try {
      child.kill();
    } catch {
      clearTimeout(timer);
      resolveStop();
    }
  });
}

test("默认配置起真网关：/status.storage=disabled、/api/* 503、data/ 不生成", async () => {
  const root = mkdtempSync(join(tmpdir(), "llp-persist-disabled-"));
  mkdirSync(join(root, "config"), { recursive: true });
  // 临时根只认 workspaces 标记（FindRepoRoot）与入库模板；不铺 config.local.yaml
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "llp-persist-disabled", private: true, workspaces: ["packages/*"] }),
    "utf8",
  );
  copyFileSync(join(REPO_ROOT, "config", "config.yaml"), join(root, "config", "config.yaml"));

  const port = await freePort();
  let stdout = "";
  let stderr = "";
  const child = spawn(
    goArtifactPath("lh-gateway"),
    [
      "--serve",
      // 目录锚在 **exe 所在目录**（DEC-90：发行件的配置跟着 exe 走），所以 `cwd: root` 定不了它——
      // 不显式给 `--config-dir`，本用例会读到本机 `config/config.local.yaml`（主播把 persist 打开就红），
      // 那测的是这台机器的状态而不是「默认配置」的语义。
      "--config-dir",
      join(root, "config"),
      "--source",
      "stub",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--heartbeat",
      "0",
    ],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const log = () => `stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
  const base = `http://127.0.0.1:${port}`;
  try {
    const { status } = await waitForStatus(base, child, log);
    assert.equal(
      status.storage.state,
      "disabled",
      `默认配置应 disabled：${JSON.stringify(status.storage)}`,
    );
    assert.equal(status.storage.enabled, false);
    assert.equal(status.storage.driver, "");
    assert.equal(status.storage.reasonCode, null);
    assert.equal(status.storage.written, 0);
    assert.equal(status.storage.dropped, 0);
    assert.equal(status.storage.writeErrors, 0);
    assert.equal(status.storage.schemaVersion, 0);

    for (const [target, error] of [
      ["/api/events", "storage-disabled"],
      ["/api/events/count", "storage-disabled"],
      ["/api/sessions", "storage-disabled"],
      ["/api/events?limit=0", "storage-disabled"],
    ]) {
      const resp = await fetch(`${base}${target}`);
      assert.equal(resp.status, 503, `${target} 禁用态应 503，实得 ${resp.status}`);
      const body = await resp.json();
      assert.equal(body.error, error, `${target} error=${body.error}`);
    }

    const dataDir = join(root, "data");
    const entries = existsSync(dataDir) ? readdirSync(dataDir) : [];
    assert.deepEqual(entries, [], `禁用态不得在 data/ 下产生文件：${JSON.stringify(entries)}`);
    assert.equal(existsSync(join(root, "data", "events.local.sqlite")), false);
    assert.equal(stdout.includes("storage"), false, "禁用态横幅不该多出 storage 行");
  } finally {
    await stopChild(child);
    rmSync(root, { recursive: true, force: true });
  }
});

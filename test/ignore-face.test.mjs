/**
 * 忽略面机制锁（docs/02 §6 / REQ-1 / REQ-21 / REQ-27 / DEC-22 / DEC-84 / DEC-89）
 *
 * 判据来自退役前的 `apps/gateway/test/persist.test.mjs` 的 D7 臂（DEC-89 的 switch-4 退役批迁入），
 * 迁到 `test/` 的理由是仓库级：`git check-ignore` 这条尺子只问 git 本身，与被测语言无关，
 * 而 TS 网关树退出运行路径后没有任何地方再承载它——全仓当时再无第二处 `check-ignore` 调用。
 *
 * 断言的不是「.gitignore 里写了这行字」，而是 **git 真的这么判**：
 *   字面对表能被一条取反规则就地撤销（把 `config.local.yaml` 写进 .gitignore 再加 `!config/config.local.yaml`
 *   仍能让别的套件的字面锁全绿，而一次落盘就把本机数据摆进 `git status`）。
 * 只问名字、不建文件：本件全程不碰工作树，也不依赖测试进程的 cwd（显式 `-C` 到仓库根）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GITIGNORE = join(REPO_ROOT, ".gitignore");

/** 问 git：这个仓库内相对路径算不算已忽略（rc 0 = 忽略，rc 1 = 不忽略） */
function checkIgnore(rel) {
  return spawnSync("git", ["-C", REPO_ROOT, "check-ignore", "-q", "--", rel], {
    encoding: "utf8",
    windowsHide: true,
  }).status;
}

/**
 * 本机面：网关落盘的真实路径形制，一个都不能进版本库。
 * 逐条写全而不是 glob，因为 `.gitignore` 的 `data/` 与 `*.local.bak` 是两条独立规则，
 * 撤掉任一条都该只让对应的行红。
 */
const LOCAL_FACES = [
  "config/config.local.yaml",
  "config/config.local.bak",
  "data/rundown.local.json",
  "data/events.local.sqlite",
  "data/events.local.sqlite-wal",
  "data/events.local.sqlite-shm",
  "logs/gateway.log",
  "dist/live/index.html",
  "node_modules/yaml/index.js",
];

/**
 * 入库面：干净克隆起起来（AC-A-02）依赖的这些文件必须**不被忽略**。
 * 这条臂同时是上面那圈的尺子——若 `check-ignore` 恒报 0，这里当场红。
 */
const TRACKED_FACES = [
  "config/config.yaml",
  "config/packaging.yml",
  "contract/gateway-v1.json",
  "cmd/lh-gateway/main.go",
  "internal/redact/redact.go",
  "packages/shared/src/ports.ts",
];

test("本机落盘面逐条被 git 判为已忽略（不是照抄 .gitignore 的字面）", () => {
  const leaks = LOCAL_FACES.filter((rel) => checkIgnore(rel) !== 0);
  assert.deepEqual(
    leaks,
    [],
    `${leaks.length} 条本机路径 git 没判为已忽略：一次写盘就可能把真配置 / 密钥 / 场次数据摆进 git status —— ${leaks.join(", ")}`,
  );
});

test("入库面逐条不被忽略：模板、契约件、Go 源码、共享端口定义", () => {
  const swallowed = TRACKED_FACES.filter((rel) => checkIgnore(rel) === 0);
  assert.deepEqual(
    swallowed,
    [],
    `${swallowed.length} 条应入库的路径被 .gitignore 吞了，干净克隆会缺件 —— ${swallowed.join(", ")}`,
  );
});

test("尺子对照臂：不匹配任何规则的裸名字必须判为未忽略", () => {
  assert.notEqual(
    checkIgnore("notes.md.bak"),
    0,
    "git check-ignore 连不匹配的名字都判为已忽略：上面两圈 rc 断言都是空断言",
  );
});

test(".gitignore 不含取反规则，否则字面对表类锁会失去意义", () => {
  const text = readFileSync(GITIGNORE, "utf8");
  const negations = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("!"));
  assert.deepEqual(
    negations,
    [],
    `.gitignore 出现了 ${negations.length} 条取反规则：本件之外的「字面对表」断言（room-refs / 配置锁）` +
      "不再等于 git 真会忽略，加这条规则的人必须连带改那些锁并说明理由 —— " +
      negations.join(" / "),
  );
});

test("本机覆盖文件被忽略，但同名模板必须入库（YAML 化的两份文件不能一起消失）", () => {
  assert.equal(
    checkIgnore("config/config.local.yaml"),
    0,
    "config.local.yaml 没被忽略：内联的 secrets 与名单有入库风险（DEC-84 / DEC-85）",
  );
  assert.notEqual(
    checkIgnore("config/config.yaml"),
    0,
    "config/config.yaml 被忽略了：模板缺失时网关进入「未配置」而非默认值兜底，AC-A-02 的「两条命令起起来」不成立",
  );
});

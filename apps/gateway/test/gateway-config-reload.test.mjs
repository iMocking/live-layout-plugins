/**
 * 配置盘重读与文件监视（`application/gateway/gateway-services.ts` 的 `reloadConfigFromDisk()` + `infrastructure/config/config-watch.ts`；DEC-109 前两者都在 `server.ts` / src 根）
 *
 * 锁的是 DEC-108 补充轮那条「改 YAML 不重启进程」的通路：开发载体上人手改
 * `config/config.local.yaml` 要秒级生效（2026-12-27 的排障就绕在「改完必须重启网关」上），
 * 而这条通路一旦把旧会话冲掉、或者把脏文件里的值采纳进来，就比不热更更糟。所以判据集中在三件：
 *   1. **生效面**：改动的契约路径确实换值，`/status`、返回值、补发的快照三处同源；
 *   2. **失败面**：装载或校验不过时**整份不动**（旧值、旧名单、旧主题 rev 一个都不改）；
 *   3. **不外显**：`changed` 只有路径名，脏文件里的凭据形态不从 `detail` / `issues` 漏出去（REQ-34）。
 *
 * 交付面没有这条通路（Go 侧仍是重启才生效），因此这里的用例只约束 TS 载体的行为（DEC-108）。
 * `--source` 压盘的那一行与 `--seed` 同形制，本文件只按 `--seed` 立证。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { stringify } from "yaml";
import { ENVELOPE_VERSION, exampleConfigObject } from "@soforge/live-layout-shared/server";
import {
  GatewayLogger,
  ManualScheduler,
  WATCHED_CONFIG_FILES,
  WS_PATH,
  gatewayPaths,
  startGateway,
  watchConfigFiles,
} from "../../../dist/gateway-node/index.js";

const UP = "gateway";
/** 假值一律拼接：源码扫描面（REQ-1）不该看到成形的凭据或房号形态 */
const FAKE_SESSDATA = ["S7", "Kd9", "2AbC"].join("");
const FAKE_NICK = ["ning", "meng-zhen", "07"].join("-");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const live = [];
const peers = [];
const scratch = [];
const stops = [];

after(async () => {
  for (const stop of stops) {
    try {
      stop();
    } catch {
      /* 监视器已经失效时不用再管 */
    }
  }
  for (const rec of peers) {
    try {
      rec.socket.close();
    } catch {
      /* 网关已断的连接不用再关 */
    }
  }
  for (const entry of live) {
    try {
      await entry.gw.close();
    } catch {
      /* 关闭失败不影响清理 */
    }
  }
  while (live.length > 0) rmSync(live.pop().repoRoot, { recursive: true, force: true });
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

function freePort(host) {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once("error", rejectPort);
    probe.listen(0, host, () => {
      const addr = probe.address();
      probe.close(() => resolvePort(addr.port));
    });
  });
}

/**
 * 起一个网关并把两份 YAML 落进临时仓库根：`baseConfig` 进 `config.yaml`，
 * `local` 进 `config.local.yaml`（对象走 `stringify`，字符串原样落盘——坏 YAML 那条臂要的就是原样）。
 * 日志行进内存数组，重放与拒绝的证据都从那里取，不看 stdout。
 */
async function bootGw({ baseConfig, local, ...gwOptions } = {}) {
  const port = await freePort("127.0.0.1");
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-reload-"));
  const paths = gatewayPaths({ repoRoot });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(paths.configBaseFile, stringify(baseConfig ?? exampleConfigObject()), "utf8");
  if (local !== undefined) {
    writeFileSync(
      paths.configLocalFile,
      typeof local === "string" ? local : stringify(local),
      "utf8",
    );
  }
  const clock = { at: 1_700_000_000_000 };
  const logs = [];
  const logger = new GatewayLogger({
    sink: (line) => logs.push(line),
    now: () => clock.at,
  });
  const started = await startGateway({
    host: "127.0.0.1",
    port,
    paths,
    logger,
    now: () => clock.at,
    scheduler: new ManualScheduler(),
    autoStartSource: false,
    heartbeatMs: 0,
    seed: 7,
    ...gwOptions,
  });
  assert.equal(started.ok, true, started.ok ? "" : started.reason);
  live.push({ gw: started.server, repoRoot });
  return { gw: started.server, paths, port, logs };
}

/** 把本机覆盖层重写一遍（等价于编辑器保存：整文件覆盖，不是追加） */
function writeLocal(paths, doc) {
  writeFileSync(paths.configLocalFile, stringify(doc), "utf8");
}

function connect(port) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`);
  const rec = { socket, frames: [], closed: null };
  socket.on("message", (data) => rec.frames.push(JSON.parse(data.toString("utf8"))));
  socket.on("close", (code) => {
    rec.closed = code;
  });
  rec.send = (message) => socket.send(JSON.stringify(message));
  rec.waitOpen = () =>
    new Promise((resolve, reject) => {
      if (socket.readyState === WebSocket.OPEN) return resolve();
      socket.once("open", resolve);
      socket.once("error", () => reject(new Error("握手失败")));
    });
  peers.push(rec);
  return rec;
}

async function waitFrames(rec, type, count, what, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hits = rec.frames.filter((f) => f.type === type);
    if (hits.length >= count) return hits;
    if (Date.now() > deadline) {
      assert.fail(`没等到 ${count} 条 ${type}（${what}；已收到 ${hits.length} 条）`);
    }
    await sleep(10);
  }
}

async function handshaked(port) {
  const rec = connect(port);
  await rec.waitOpen();
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 0,
    ts: Date.now(),
    source: UP,
    type: "session.hello",
    payload: { view: "overlay", v: ENVELOPE_VERSION },
  });
  const [snapshot] = await waitFrames(rec, "session.snapshot", 1, "握手回执");
  return { rec, snapshot };
}

test("盘重读：audio / feed 段改完即生效，返回值、/status 与生效值三处同源", async () => {
  const { gw, paths } = await bootGw();
  assert.equal(gw.statusPayload().config.audio.volume, 0.4, "夹具起点是模板的 0.4");

  writeLocal(paths, { audio: { volume: 0.9 }, feed: { maxItems: 3 } });
  const outcome = await gw.reloadConfigFromDisk("test");

  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(outcome.changed.slice().sort(), ["audio.volume", "feed.maxItems"]);
  assert.equal(outcome.restartSource, false, "音量与条数不该重放数据源");
  const view = gw.statusPayload().config;
  assert.equal(view.audio.volume, 0.9);
  assert.equal(view.feed.maxItems, 3);
  // 未改动的键不能被一次重读顺手改写（深合并只覆盖出现的那几枚）
  assert.equal(view.audio.enabled, true);
  assert.equal(view.feed.opsBuffer, 200);
});

test("盘重读：--seed / --source 调试旗标压过在盘值，一次保存不会把它们顶掉", async () => {
  // 盘上 seed=0（模板）而 CLI 给了 7；另一枚臂把 --source 设成 enhancer 而盘上是 stub
  const { gw, paths } = await bootGw({ source: "enhancer" });
  assert.equal(gw.statusPayload().config.source.active, "enhancer");

  writeLocal(paths, { source: { seed: 99, active: "stub" }, audio: { volume: 0.8 } });
  const outcome = await gw.reloadConfigFromDisk("test");

  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(outcome.changed, ["audio.volume"], "被旗标压住的键不该出现在 changed 里");
  const view = gw.statusPayload().config;
  assert.equal(view.source.seed, 7, "--seed 仍是 7");
  assert.equal(view.source.active, "enhancer", "--source 仍是 enhancer");
});

test("盘重读：filter.rules 改完计数翻正，且名单原文不进 /status 也不进返回值", async () => {
  const { gw, paths } = await bootGw();
  assert.equal(gw.statusPayload().filter.rules, 0);

  writeLocal(paths, { filter: { rules: `${FAKE_NICK}\n# 注释行\n` } });
  const outcome = await gw.reloadConfigFromDisk("test");

  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(outcome.changed, ["filter.rules"]);
  assert.equal(gw.statusPayload().filter.rules, 1, "注释行不计入，规则行计入");
  assert.equal(JSON.stringify(outcome).includes(FAKE_NICK), false, "返回值不回显名单正文");
  assert.equal(
    JSON.stringify(gw.statusPayload()).includes(FAKE_NICK),
    false,
    "状态端点不回显名单正文",
  );
});

test("盘重读：本机覆盖层是坏 YAML 时整份不动，出错行原文不外显", async () => {
  const { gw, paths } = await bootGw();
  const before = gw.statusPayload().config;

  // 未闭合的引号让解析器把整行原文拼进 message（yaml 的 prettifyError），行里带上凭据形态
  const broken = `secrets:\n  sessdata: "${FAKE_SESSDATA}\naudio:\n  volume: 0.95\n`;
  writeFileSync(paths.configLocalFile, broken, "utf8");
  const outcome = await gw.reloadConfigFromDisk("test");

  assert.equal(outcome.ok, false);
  assert.equal(outcome.reasonCode, "invalid");
  assert.deepEqual(outcome.changed, []);
  assert.equal(outcome.clientsNotified, 0);
  assert.equal(gw.statusPayload().config.audio.volume, before.audio.volume, "旧生效值原样留着");
  const leak = `${outcome.detail}${JSON.stringify(outcome.issues ?? [])}${JSON.stringify(gw.statusPayload())}`;
  assert.equal(leak.includes(FAKE_SESSDATA), false, "被拒的重读不得把脏文件正文搬出来");
});

test("盘重读：越界值按启动期同一张校验表拒掉，旧值与主题 rev 都不动", async () => {
  const { gw, paths } = await bootGw();
  const revBefore = gw.statusPayload().config;

  writeLocal(paths, { audio: { volume: 2 } });
  const outcome = await gw.reloadConfigFromDisk("test");

  assert.equal(outcome.ok, false, "audio.volume=2 该被拒");
  assert.equal(outcome.reasonCode, "invalid");
  const paths_ = (outcome.issues ?? []).map((i) => i.path).join(",");
  assert.ok(paths_.includes("audio.volume"), `issues 应点名越界键，实得 ${paths_}`);
  assert.equal(gw.statusPayload().config.audio.volume, revBefore.audio.volume);
});

test("盘重读：与盘面无差异时是静默 no-op（自己写盘不会造成一次可见重载）", async () => {
  const { gw, port, logs } = await bootGw();
  const { rec } = await handshaked(port);
  const framesBefore = rec.frames.length;
  const revBefore = gw.statusPayload();

  const outcome = await gw.reloadConfigFromDisk("test");

  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.changed, []);
  assert.equal(outcome.restartSource, false);
  assert.equal(outcome.clientsNotified, 0);
  assert.match(outcome.detail, /一致/);
  await sleep(120);
  assert.equal(rec.frames.length, framesBefore, "no-op 不该给客户端补任何帧");
  assert.equal(
    logs.some((l) => l.includes("配置已从盘重读并生效")),
    false,
    "无差异不该留一条重载info",
  );
  assert.deepEqual(gw.statusPayload().config, revBefore.config);
});

test("盘重读：在连客户端收到补发的 session.snapshot，seq 紧接该连接上一帧且带新值", async () => {
  const { gw, paths, port } = await bootGw();
  const { rec } = await handshaked(port);
  await waitFrames(rec, "theme.state", 1, "握手补的主题帧");
  // 握手一次就发了两条（快照 + 主题），所以「紧接上一帧」不能拿快照的 seq 算
  const lastSeq = Math.max(...rec.frames.map((f) => f.seq ?? 0));

  writeLocal(paths, { audio: { volume: 0.75 } });
  const outcome = await gw.reloadConfigFromDisk("test");
  assert.equal(outcome.clientsNotified, 1);

  const snapshots = await waitFrames(rec, "session.snapshot", 2, "补发的那一条");
  const [second] = snapshots.slice(1);
  assert.equal(second.seq, lastSeq + 1, "补发帧的 seq 紧接同一条连接的上一帧");
  assert.equal(second.payload.config.audio.volume, 0.75, "快照里的生效值已是新值");
  assert.equal(rec.closed, null, "热改不断连接");
});

test("盘重读：只有 theme 段变化才推 rev 并补一帧 theme.state，改音量不推", async () => {
  const { gw, paths, port } = await bootGw({
    baseConfig: { ...exampleConfigObject(), theme: { template: "cyber", style: "cyber" } },
  });
  const { rec } = await handshaked(port);
  const [theme0] = await waitFrames(rec, "theme.state", 1, "握手补的主题帧");
  /** 本机覆盖层是整文件覆盖，夹具要一路带着已改过的键，否则上一次的改动会被这次写盘抹掉 */
  const local = { audio: { volume: 0.6 } };

  writeLocal(paths, local);
  const onlyAudio = await gw.reloadConfigFromDisk("audio");
  assert.deepEqual(onlyAudio.changed, ["audio.volume"]);
  await sleep(120);
  assert.equal(
    rec.frames.filter((f) => f.type === "theme.state").length,
    1,
    "只改音量不该再发主题帧（rev 未前移）",
  );

  local.theme = { template: "classic", style: "warm" };
  writeLocal(paths, local);
  const withTheme = await gw.reloadConfigFromDisk("theme");
  assert.deepEqual(withTheme.changed, [], "theme 不在契约路径里，走 themeChanged 那条臂");
  assert.match(withTheme.detail, /主题/);

  const themes = await waitFrames(rec, "theme.state", 2, "主题变化后补发的那一帧");
  const [second] = themes.slice(1);
  assert.equal(second.payload.rev, theme0.payload.rev + 1);
  assert.equal(second.payload.theme.style, "warm");
  assert.equal(gw.statusPayload().config.audio.volume, 0.6, "上一次的音量改动仍生效");
});

test("盘重读：thresholds.giftCoin 走数据源重放，与 applyPatch 同一组重启谓词", async () => {
  const { gw, paths, logs } = await bootGw();

  writeLocal(paths, { thresholds: { giftCoin: 9000 } });
  const outcome = await gw.reloadConfigFromDisk("file-watch");

  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(outcome.changed, ["thresholds.giftCoin"]);
  assert.equal(outcome.restartSource, true, "礼物币阈值变化要重放时间线");
  assert.equal(gw.statusPayload().config.thresholds.giftCoin, 9000);
  const replay = logs.find((l) => l.includes("数据源已切换，时间线重放"));
  assert.ok(replay, "重放要留下与换源同一条日志");
  assert.match(replay, /配置盘重读（file-watch）/);
});

/* ------- infrastructure/config/config-watch.ts：什么时候该重读 ------- */

function scratchDir() {
  const dir = mkdtempSync(join(tmpdir(), "llp-cfg-watch-"));
  scratch.push(dir);
  return dir;
}

/**
 * 一次 `writeFileSync` 在 Windows 上会发 2～3 个事件（`change` 与 `rename` 成对），
 * 所以这几条臂一律用去抖窗口取「一次保存 = 一次重读」这个口径，不断逐事件次数。
 */
function watched(dir, options = {}) {
  const hits = [];
  const stop = watchConfigFiles(dir, (file) => hits.push(file), {
    debounceMs: 150,
    ...options,
    onChange: undefined,
  });
  stops.push(stop);
  return { hits, stop };
}

test("文件监视：只有那两枚配置文件的名字触发，无关文件静默", async () => {
  const dir = scratchDir();
  const { hits } = watched(dir);

  writeFileSync(join(dir, "packaging.yml"), "a: 1\n", "utf8");
  await sleep(400);
  assert.deepEqual(hits, [], "config/ 下的非网关文件不该触发重读");

  writeFileSync(join(dir, "config.yaml"), "a: 2\n", "utf8");
  await sleep(400);
  assert.deepEqual(hits, ["config.yaml"]);

  writeFileSync(join(dir, "config.local.yaml"), "b: 3\n", "utf8");
  await sleep(400);
  assert.deepEqual(hits, ["config.yaml", "config.local.yaml"]);
  assert.equal(
    [...WATCHED_CONFIG_FILES].join(","),
    ["config.yaml", "config.local.yaml"].join(","),
    "监视名单就是那两枚装载文件",
  );
});

test("文件监视：去抖窗口把一次保存的连续事件并成一次重读", async () => {
  const dir = scratchDir();
  const { hits } = watched(dir);

  for (let i = 0; i < 4; i += 1) {
    writeFileSync(join(dir, "config.yaml"), `n: ${i}\n`, "utf8");
    await sleep(20);
  }
  assert.ok(hits.length <= 1, `连写应被并成一次（实得 ${hits.length}）`);
  await sleep(400);
  assert.equal(hits.length, 1);
});

test("文件监视：目录不存在只回 onError，停止函数可重复调用", async () => {
  const missing = join(scratchDir(), "nope");
  const errors = [];
  let hits = 0;
  const stop = watchConfigFiles(missing, () => (hits += 1), {
    onError: (detail) => errors.push(detail),
  });
  stops.push(stop);
  assert.equal(errors.length, 1, `监视器不可用要给可读结果：${errors.join("/") || "无"}`);
  assert.match(errors[0], /nope/);
  assert.equal(hits, 0);
  stop();
  stop();
});

test("文件监视：停止之后不再触发回调", async () => {
  const dir = scratchDir();
  const { hits, stop } = watched(dir);
  writeFileSync(join(dir, "config.yaml"), "a: 1\n", "utf8");
  await sleep(400);
  assert.equal(hits.length, 1);
  stop();
  writeFileSync(join(dir, "config.yaml"), "a: 2\n", "utf8");
  await sleep(400);
  assert.equal(hits.length, 1, "停止函数要真的把监视器关掉");
});

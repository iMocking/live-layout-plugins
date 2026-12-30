/**
 * T-1.2 真 socket 通路（docs/03 T-1.2 / docs/02 §3.1 / REQ-12 / REQ-13 / REQ-19 / REQ-21 /
 * REQ-24 / REQ-25 / REQ-34 / REQ-47 / DEC-21 / DEC-37 / AC-A-23 / AC-A-26 / AC-A-28 / AC-A-54）
 *
 * 这一组跑的是**真的网关 + 真的 `ws` 客户端**：握手、快照补历史、热加载、翻牌广播、
 * 心跳 ping/pong、状态端点的脱敏自检，都必须在网络通路上成立，而不只在 Hub 的假连接里成立。
 *
 * 三条防空转的规矩，每条用例都照着写：
 *   1. **对照组**：负向断言（「没收到」「被断开」「不泄露」）都配一个正向断言
 *      （另一条连接照常收到、健康连接照常活着、自检确实数到了行数），
 *      否则「什么都没发生」也能让用例变绿。
 *   2. **观测落在状态端点上**：契约里没有 config 的回执帧，所以热改的效果一律
 *      从 `/status` 读回来证明它真生效了（而不是我改了个内存对象）。
 *   3. **可证伪**：`ping` 由客户端自己计数、`close` 由客户端自己记码 ——
 *      网关单侧计数不能证明对端收到了心跳。
 *
 * 时间线用 `ManualScheduler` 驱动：不靠 sleep，事件在哪一刻发出完全由本用例决定。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { WebSocket } from "ws";
import { stringify } from "yaml";
import {
  ENVELOPE_VERSION,
  exampleConfigObject,
  resolveTheme,
  toEnvelope,
} from "@soforge/live-layout-shared/server";
import {
  CLOSE_POLICY,
  CONFIG_WRITE_ORIGINS,
  GatewayLogger,
  LOG_EXPORT_PATH,
  ManualScheduler,
  STATUS_PATH,
  WS_PATH,
  configWriteAllowed,
  configWriteOrigins,
  findLeaks,
  gatewayConfigOrigin,
  gatewayPaths,
  startGateway,
} from "../../../dist/gateway-node/index.js";
import { serveBanner } from "../../../dist/gateway-node/main.js";

/**
 * 上行 envelope 的 `source`：`classifyEnvelope()` 只认 `stub | open | enhancer | gateway`，
 * docs/02 §3.1 没有「页面」这一档 —— 已作为契约缺口登记（写 `overlay` 会被判 malformed）。
 */
const UP = "gateway";
/** 一眼假的凭据形态，运行时拼接（源码里不留可扫的完整形态，见 REQ-1 扫描面） */
const FAKE_CODE = ["co", "de1", "2x9"].join("");
const FAKE_SESSDATA = ["S7", "Kd9", "2AbC"].join("");
const FAKE_ROOM_ID = ["123", "4567"].join("");
/** 名单里的假昵称：用来证明名单内容不会从状态端点漏出去 */
const FAKE_NICK = ["ning", "meng-zhen", "07"].join("-");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const live = [];
const peers = [];

after(async () => {
  for (const rec of peers) {
    try {
      rec.socket.close();
    } catch {
      /* 已经被网关关掉的连接不用再关一次 */
    }
  }
  for (const entry of live) {
    try {
      await entry.gw.close();
    } catch {
      /* 关闭失败不影响后续清理 */
    }
  }
  while (live.length > 0) {
    const entry = live.pop();
    rmSync(entry.repoRoot, { recursive: true, force: true });
  }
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

/** 起一个网关：虚拟时钟 + 手动调度器，事件与时间线都由用例推 */
/**
 * `overrides` 里除 `baseConfig` / `localText` 之外的键直进 `startGateway`。
 * 两枚夹具键是 DEC-85 之后才需要的：`config.apply {filter:{reload}}` 与写通道都要
 * **读得到入库模板**（本机覆盖层只含被改的那一枚键），所以热加载类的臂得先落两份 YAML。
 */
async function boot(overrides = {}) {
  const { baseConfig, localText, ...gwOptions } = overrides;
  const port = await freePort("127.0.0.1");
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-ws-"));
  const paths = gatewayPaths({ repoRoot });
  mkdirSync(paths.configDir, { recursive: true });
  if (baseConfig) writeFileSync(paths.configBaseFile, stringify(baseConfig), "utf8");
  if (localText !== undefined) writeFileSync(paths.configLocalFile, localText, "utf8");
  const clock = { at: 1_700_000_000_000 };
  const manual = new ManualScheduler();
  const logger = new GatewayLogger({ sink: () => {}, now: () => clock.at });
  const started = await startGateway({
    host: "127.0.0.1",
    port,
    paths,
    logger,
    now: () => clock.at,
    scheduler: manual,
    autoStartSource: false,
    heartbeatMs: 0,
    seed: 7,
    ...gwOptions,
  });
  assert.equal(started.ok, true, started.ok ? "" : started.reason);
  live.push({ gw: started.server, repoRoot, port });
  return { gw: started.server, clock, manual, paths, port };
}

/** 一条真连接：自己记帧、记 ping、记关闭码 —— 网关侧计数不能替代对端视角 */
function connect(port, opts = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`, opts);
  const rec = { socket, frames: [], pings: 0, closed: null, failure: null };
  socket.on("message", (data) => rec.frames.push(JSON.parse(data.toString("utf8"))));
  socket.on("ping", () => {
    rec.pings += 1;
  });
  socket.on("close", (code) => {
    rec.closed = code;
  });
  socket.on("error", (error) => {
    rec.failure = error.message;
  });
  rec.waitOpen = () =>
    new Promise((resolve, reject) => {
      if (socket.readyState === WebSocket.OPEN) return resolve();
      socket.once("open", resolve);
      socket.once("error", () => reject(new Error(`握手失败：${rec.failure ?? "unknown"}`)));
    });
  rec.send = (message) => socket.send(JSON.stringify(message));
  peers.push(rec);
  return rec;
}

const helloFrame = (view, extra = {}) => ({
  v: ENVELOPE_VERSION,
  seq: 0,
  ts: Date.now(),
  source: UP,
  type: "session.hello",
  payload: { view, v: ENVELOPE_VERSION, ...extra },
});

/** 握手并返回快照帧（快照是 hello 的唯一回执，缺它就说明握手没走通） */
async function handshaked(port, view, opts = {}) {
  const rec = connect(port, opts);
  await rec.waitOpen();
  rec.send(helloFrame(view));
  const snapshot = await waitFrame(rec, "session.snapshot");
  return { rec, snapshot };
}

async function waitFrame(rec, type, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = rec.frames.find((f) => f.type === type);
    if (hit) return hit;
    if (Date.now() > deadline)
      assert.fail(
        `真 socket 上没等到 ${type}（已收到 ${rec.frames.map((f) => f.type).join(",") || "无"}）`,
      );
    await sleep(10);
  }
}

async function waitFrames(rec, match, count, what, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hits = rec.frames.filter(match);
    if (hits.length >= count) return hits;
    if (Date.now() > deadline) assert.fail(`${what}：期待至少 ${count} 帧，实际 ${hits.length}`);
    await sleep(10);
  }
}

async function waitClose(rec, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (rec.closed !== null) return rec.closed;
    if (Date.now() > deadline) assert.fail("连接没有被关闭");
    await sleep(10);
  }
}

async function status(port) {
  const res = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`);
  assert.equal(res.status, 200);
  return res.json();
}

/** 轮询状态端点：热改是异步的（要重放时间线），不能假定一次就到位 */
async function waitStatus(port, pick, what, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const body = await status(port);
    const value = pick(body);
    if (value !== undefined && value !== null) return value;
    if (Date.now() > deadline) assert.fail(`状态端点期限内没有「${what}」`);
    await sleep(20);
  }
}

const chatMessage = (text, tag) =>
  toEnvelope(
    { t: "chat.cmd", actor: { openId: `stub-openid-${tag}`, nickname: "示例观众甲" }, text },
    { seq: 0, ts: Date.now(), source: "stub" },
  );

/* ------------------------------------------------------------------ *
 * 1. 握手 / 快照对齐（重连补历史）
 * ------------------------------------------------------------------ */

test("真 socket：hello 谈定视图、补发快照与主题，下一条实时事件的 seq 紧接主题帧之后", async () => {
  const { gw, port } = await boot();
  gw.hub.broadcastEvent(chatMessage("握手前的弹幕", "before"));

  const { rec, snapshot } = await handshaked(port, "overlay");
  assert.equal(snapshot.source, "gateway");
  assert.equal(snapshot.seq, 1, "新连接的连接内 seq 从 1 开始");
  assert.equal(snapshot.payload.seq, snapshot.seq, "payload.seq 自证与 envelope 序号一致");
  assert.deepEqual(
    snapshot.payload.events.map((e) => e.t),
    ["chat.cmd"],
    "握手之前的事件要在快照里补回来（重连对齐）",
  );
  assert.equal(snapshot.payload.events[0].text, "握手前的弹幕");
  assert.equal(typeof snapshot.payload.metrics, "object");
  assert.equal(
    typeof snapshot.payload.config.thresholds.giftCoin,
    "number",
    "快照要带当前有效配置（嵌套形态即 §6 的配置面）",
  );
  assert.equal(typeof snapshot.payload.link.state, "string", "快照要带链路状态");

  // 握手回执里第二条是 theme.state（DEC-61）：上屏面渲染前要先拿到当前主题
  const themeFrame = await waitFrame(rec, "theme.state");
  assert.equal(themeFrame.seq, snapshot.seq + 1, "主题帧紧接快照之后");
  assert.equal(themeFrame.payload.rev, 0);
  assert.equal(themeFrame.payload.theme.template, "cyber");
  assert.equal(themeFrame.payload.theme.style, "cyber");
  assert.equal(themeFrame.payload.theme.colors.primary, resolveTheme().colors.primary);
  assert.deepEqual(themeFrame.payload.config, { template: "cyber", style: "cyber" });

  gw.hub.broadcastEvent(chatMessage("握手后的弹幕", "after"));
  const liveFrame = await waitFrame(rec, "chat.cmd");
  assert.equal(liveFrame.seq, themeFrame.seq + 1, "客户端据此判定「没漏帧」");
  assert.equal(liveFrame.payload.text, "握手后的弹幕");

  const body = await status(port);
  assert.equal(body.transport.connections, 1);
  assert.deepEqual(
    body.transport.clients.map((c) => c.view),
    ["overlay"],
  );
  assert.equal(body.transport.clients[0].hello, true);
  assert.equal(gw.hub.stats().counters.helloMissing, 0, "view 合法就不该记缺握手");
});

/* ------------------------------------------------------------------ *
 * 2. DEC-21 连接预算（真 socket 能看到关闭码）
 * ------------------------------------------------------------------ */

test("真 socket：第二条 overlay 握手关掉旧连接（1000），ops 不受影响", async () => {
  const { gw, port } = await boot();
  const first = await handshaked(port, "overlay");
  const ops = await handshaked(port, "ops");

  const second = await handshaked(port, "overlay");
  assert.equal(await waitClose(first.rec), 1000, "刷新页面是优雅替换，不是策略断开");
  assert.notEqual(first.rec.closed, CLOSE_POLICY, "1008 只留给违规（预算/非环回）");
  assert.equal(second.rec.socket.readyState, WebSocket.OPEN);
  assert.equal(ops.rec.closed, null, "另一视图不受同视图替换影响");

  const body = await status(port);
  assert.equal(body.transport.connections, 2);
  assert.deepEqual(
    body.transport.clients.map((c) => c.view).sort(),
    ["ops", "overlay"],
    "每视图只保留最新一条",
  );
  assert.equal(body.hub.counters.connectionsReplaced, 1);
  assert.equal(body.transport.perView, 1);

  // 对照组：活着的两条连接照常收帧（否则「替换」可能只是把连接全弄死了）
  gw.hub.broadcastEvent(chatMessage("替换之后的一条", "post"));
  const forOps = await waitFrame(ops.rec, "chat.cmd");
  assert.equal(forOps.payload.text, "替换之后的一条");
});

test("真 socket：未声明 hello 的连接受预算约束，第 3 条以 1008 被拒；错路径的升级被 404 挡掉", async () => {
  const { port } = await boot();
  const a = connect(port);
  await a.waitOpen();
  const b = connect(port);
  await b.waitOpen();
  const body1 = await status(port);
  assert.equal(body1.transport.connections, 2);
  assert.deepEqual(
    body1.transport.clients.map((c) => c.view),
    ["unannounced", "unannounced"],
  );

  const c = connect(port);
  assert.equal(await waitClose(c), CLOSE_POLICY, "超预算是策略违规，用 1008");
  const body2 = await status(port);
  assert.equal(body2.transport.connections, 2, "被拒的连接不得占位");
  assert.equal(body2.hub.counters.connectionsRejectedBudget, 1);
  assert.equal(body2.transport.undeclaredBudget, 2);
  assert.deepEqual(c.frames, [], "被拒的连接一帧都不该收到");

  // 非 WS_PATH 的升级：在 wss.handleUpgrade 之前就被拒，且不消耗预算
  const stray = new WebSocket(`ws://127.0.0.1:${port}/nope-ws`);
  const code = await new Promise((resolve) => {
    stray.once("error", (error) => resolve(error.message));
    stray.once("open", () => resolve("open"));
  });
  assert.match(code, /404/, "升级路径不对要显式失败，不能静默挂着");
  assert.equal((await status(port)).transport.connections, 2, "被拒的升级不该进连接表");
});

/* ------------------------------------------------------------------ *
 * 3. config.apply 的热改面（五类）
 * ------------------------------------------------------------------ */

test("真 socket：config.apply 的音量 / 阈值 / 名单 / enhancer / 换源都能在状态端点上自证", async () => {
  // 名单臂走「手改本机覆盖层 + reload」，所以夹具要落一份入库模板（reload 重读的是两份 YAML 的合并结果）
  const { gw, port, manual, paths } = await boot({
    autoStartSource: true,
    baseConfig: exampleConfigObject(),
  });
  const { rec } = await handshaked(port, "ops");

  // 音量：不触发重放
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 1,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { audio: { volume: 0.9 } } },
  });
  assert.equal(
    await waitStatus(port, (b) => (b.config.audio.volume === 0.9 ? 0.9 : null), "audio.volume=0.9"),
    0.9,
  );
  assert.equal(gw.getEffective().volume, 0.9);

  // 阈值：REQ-11 的「即时生效」= 重放时间线，因此调度器里要重新出现待跑的步骤
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 2,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { thresholds: { giftCoin: 6001 } } },
  });
  assert.equal(
    await waitStatus(
      port,
      (b) => (b.config.thresholds.giftCoin === 6001 ? 6001 : null),
      "thresholds.giftCoin=6001",
    ),
    6001,
  );
  assert.equal(manual.pending() > 0, true, "换阈值要重排时间线，而不是只改一个数");

  // 不上屏名单（DEC-85 内联形制）：正文写在 config.local.yaml 的 filter.rules，热改补丁只发
  // `reload` 这一个动作 —— 网关重读**在盘配置**，坏行照旧只跳过不致命。
  const longRule = "规".repeat(130);
  writeFileSync(
    paths.configLocalFile,
    stringify({ filter: { rules: `# 注释行\n${FAKE_NICK}\n${longRule}\n` } }),
    "utf8",
  );
  assert.equal(gw.getEffective().filterRules, "", "reload 之前生效名单该是空的");
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 3,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { filter: { reload: true } } },
  });
  const filterView = await waitStatus(
    port,
    (b) => (b.filter.exists === true && b.filter.rules === 1 ? b.filter : null),
    "名单载入 1 条、跳过 1 行",
  );
  assert.equal(filterView.skipped, 1, "超长行要计成跳过，不能整份名单作废");
  assert.equal(gw.hub.stats().counters.filterReloaded >= 1, true);
  assert.equal(gw.getEffective().filterRules.includes(FAKE_NICK), true, "生效正文没跟上重读");
  // 名单正文既不进 `/status` 的 filter 块，也不进 `config` 投影（REQ-34：规则文本可能就是观众昵称）
  const afterReload = JSON.stringify(await status(port));
  assert.equal(afterReload.includes(FAKE_NICK), false, "名单原文经状态端点外显");
  assert.equal(
    afterReload.includes(longRule.slice(0, 20)),
    false,
    "被跳过的坏行原文经状态端点外显",
  );

  // 反向臂：补丁携带 `filter.path` 整帧被拒 —— 读取路径这个输入面随 DEC-85 消失，
  // 热改侧不留任何能指定文件的路径（退役前的 realpath 限域机器也就无从谈起）。
  const rejectedBefore = gw.hub.stats().counters.configRejected;
  const reloadedBefore = gw.hub.stats().counters.filterReloaded;
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 3,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { filter: { path: "names.evil.local.txt" } } },
  });
  const afterPathPatch = await waitStatus(
    port,
    (b) => (b.hub.counters.configRejected === rejectedBefore + 1 ? b : null),
    "带 filter.path 的补丁被拒并计一次",
  );
  assert.equal(afterPathPatch.hub.lastError.code, "config-apply");
  assert.equal(
    afterPathPatch.hub.lastError.detail.includes("filter.path"),
    true,
    `拒因没点名到字段：${JSON.stringify(afterPathPatch.hub.lastError)}`,
  );
  assert.equal(afterPathPatch.filter.rules, 1, "被拒的补丁改了名单读数");
  assert.equal(
    existsSync(join(paths.configDir, "names.evil.local.txt")),
    false,
    "被拒的补丁写出了一份名单",
  );
  // 被拒的补丁带了 `filter` 段，因此不能混进重读计数（计数按生效结果记，不按入站形状记）
  assert.equal(
    gw.hub.stats().counters.filterReloaded,
    reloadedBefore,
    "被拒补丁计成了一次名单重读",
  );

  // enhancer 开关：只改快照口径，不重放（REQ-19）
  const bufferedBefore = gw.hub.stats().buffered;
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 4,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { source: { enhancer: { enabled: true } } } },
  });
  assert.equal(
    await waitStatus(
      port,
      (b) => (b.config.source.enhancer.enabled === true ? true : null),
      "enhancer.enabled=true",
    ),
    true,
  );
  manual.runAll();
  const withEnhancer = await waitStatus(
    port,
    (b) => (typeof b.source.metrics.watched === "number" ? b.source.metrics : null),
    "开启后 watched 变成数字",
  );
  for (const key of ["watched", "online", "fans"]) {
    assert.equal(typeof withEnhancer[key], "number", `${key} 应在开启后出现在快照里`);
  }
  assert.equal(gw.hub.stats().buffered > bufferedBefore, true, "对照：这段时间线事件确实上屏了");

  const bufferedAtOff = gw.hub.stats().buffered;
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 5,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { source: { enhancer: { enabled: false } } } },
  });
  const afterOff = await waitStatus(
    port,
    (b) => (b.source.metrics.watched === null ? b.source.metrics : null),
    "关闭后三项回到无数据占位",
  );
  for (const key of ["watched", "online", "fans"]) {
    assert.equal(afterOff[key], null, `${key} 关闭后是占位而不是 0（REQ-14）`);
  }
  assert.equal(
    gw.hub.stats().buffered,
    bufferedAtOff,
    "开关只改快照口径：不得重放时间线、不得制造新事件（REQ-19 的代价面）",
  );

  // 换源：open 通道在本机没有凭据 → 真实现自报「未配置」，且不影响传输面（DEC-110 起
  // 这一档由 OpenPlatformSource 自己念，不再是注册表的占位源；理由码从 source-not-ready
  // 变成 open-cred-unconfigured，运营面据此才能分流「缺密钥」与「缺 app_id」）
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 6,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { source: { active: "open" } } },
  });
  const switched = await waitStatus(
    port,
    (b) => (b.source.implementation === "OpenPlatformSource" ? b.source : null),
    "切到 open 后由真实现接管（缺凭据 → unconfigured）",
  );
  assert.equal(switched.kind, "open");
  assert.equal(switched.available, false);
  assert.equal(switched.link.state, "unconfigured");
  assert.equal(switched.link.degraded, false);
  assert.equal(switched.link.reasonCode, "open-cred-unconfigured");
  assert.equal(rec.closed, null, "换源不得把运维页面踢下线");

  // 同一枚实例会被缓存复用：切回 stub 时它先被 stop（状态改写成
  // disconnected/degraded），再次切到 open 时 start 必须发新鲜的未配置态，不能把 stop 残态带回来
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 7,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { source: { active: "stub" } } },
  });
  await waitStatus(
    port,
    (b) => (b.source.implementation === "StubSource" ? true : null),
    "切回 stub",
  );
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 8,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { source: { active: "open" } } },
  });
  const reSwitched = await waitStatus(
    port,
    (b) =>
      b.source.implementation === "OpenPlatformSource" && b.source.link.state === "unconfigured"
        ? b.source
        : null,
    "再次切到 open 后状态回到未配置（不带 stop 残态）",
  );
  assert.equal(reSwitched.kind, "open");
  assert.equal(reSwitched.link.state, "unconfigured");
  assert.equal(reSwitched.link.degraded, false, "重新启动的通道带着 stop 时的 degraded 残态");
  assert.equal(reSwitched.link.reasonCode, "open-cred-unconfigured");
  assert.equal(reSwitched.link.sinceTs, 1700000000000);
  assert.equal(rec.closed, null, "再次换源仍不得把运维页面踢下线");
});

test("首挂载按在盘配置选通道：source.active=open 不需要先收一帧 config.apply（DEC-110）", async () => {
  // 这条臂锁的是装配层那处修正：`SourceRegistry.currentKind` 初值是 `stub`，若首挂载直接
  // `currentSource(ctx)`，则 `source.active: open` 与 `--source open` 都要等一次 restartSource
  // 才生效——状态面 `kind=stub` 是「三项配置全绿却一条弹幕都没有」的唯一自证。
  // Go 侧同处早已修过（`internal/transport/server.go:325-334`，DEC-96 §10.5 E4）。
  const { port } = await boot({
    autoStartSource: true,
    // 校验表对 `source` 块是逐键必填（`source.seed` / `source.enhancer` 缺一项就整份 invalid），
    // 所以这里克隆示例配置只换 `active` 一枚，不给臂留一份注定被判无效的配置。
    baseConfig: {
      ...exampleConfigObject(),
      source: { ...exampleConfigObject().source, active: "open" },
    },
  });
  const opened = await waitStatus(
    port,
    (b) => (b.source.kind === "open" ? b.source : null),
    "首挂载即由官方通道接管（无入站帧）",
  );
  assert.equal(opened.implementation, "OpenPlatformSource");
  // 临时仓库根里没有 secrets 文件 → 真实现自报「未配置」，且不发一次网络请求（T-3.6 的门）
  assert.equal(opened.available, false, "缺凭据时 available 是状态而不是错误");
  assert.equal(opened.link.state, "unconfigured");
  assert.equal(opened.link.reasonCode, "open-cred-unconfigured");

  // 控制臂：不写 `source.active` 时首挂载仍是 stub——修正不得把默认值一起改掉
  const { port: defaultPort } = await boot({ autoStartSource: true });
  const defaulted = await waitStatus(
    defaultPort,
    (b) => (b.source.implementation === "StubSource" ? b.source : null),
    "缺省仍是 stub 通道",
  );
  assert.equal(defaulted.kind, "stub");
});

test("脏补丁：越界值、未知键、坏 filter 形状都只被拒绝，配置不动、连接保留", async () => {
  const { gw, port } = await boot();
  const { rec, snapshot } = await handshaked(port, "ops");
  const clientId = (await status(port)).transport.clients.find((c) => c.view === "ops").id;
  const giftCoinBefore = snapshot.payload.config.thresholds.giftCoin;

  const dirty = [
    { thresholds: { giftCoin: -5 } },
    { thresholds: { giftCoin: 1.5 } },
    { feed: { nope: 1 } },
    { filter: { bogus: 1 } },
    { audio: { volume: "loud" } },
  ];
  for (const [i, patch] of dirty.entries()) {
    const outcome = await gw.inbound(
      clientId,
      JSON.stringify({
        v: ENVELOPE_VERSION,
        seq: 10 + i,
        ts: Date.now(),
        source: UP,
        type: "config.apply",
        payload: { patch },
      }),
    );
    assert.deepEqual(outcome, { kind: "config", ok: false }, `${JSON.stringify(patch)} 竟被接受`);
  }
  const body = await status(port);
  assert.equal(body.config.thresholds.giftCoin, giftCoinBefore, "被拒的补丁不得部分生效");
  assert.equal(body.hub.counters.configApplied, 0);
  assert.equal(body.hub.counters.configRejected, dirty.length);
  assert.equal(body.hub.lastError.code, "config-apply");
  assert.equal(rec.closed, null);
  assert.equal(rec.socket.readyState, WebSocket.OPEN, "校验失败不是策略违规，不断线");

  // 对照组：同一连接随后仍能把合法补丁打进去（证明它没被弄成半死状态）
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 20,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { feed: { maxItems: 5 } } },
  });
  assert.equal(
    await waitStatus(port, (b) => (b.config.feed.maxItems === 5 ? 5 : null), "feed.maxItems=5"),
    5,
  );
});

/**
 * REQ-46 / AC-A-53 —— 历史登记（**本节的两条形制都随 DEC-85 退役**，留下只说明判据来历）：
 * 退役前名单是一个路径输入，越界路径要在**真通路**上也被拒（不是只在单元层成立）——
 * 当时的生产调用点写的是 `applyPatch(effective, patch)`，没传 `configDir`，所以热改侧走的是
 * 限域函数的**词法退化口径**（含 `..` 段一律拒、绝对路径无从判定落点也拒）；realpath 那一层
 * 由装载侧 `loadFilterList(…, { configDir })` 兜住。`..` 开头**过得了契约声明**
 * （`PATH_PATTERN` 的字符类含 `.` 与 `/`），只有落点层拦得住；Windows 盘符与反斜杠形式则由
 * 形状层先拦下。
 *
 * 现役形制：名单正文内联进 `config/config.local.yaml` 的 `filter.rules`，读取路径这个输入面
 * 不存在了；`applyPatch` 与 `validatePatch` 仍收 `configDir` 形参，但它**不参与任何判定**，
 * 保留只为与 Go `runtimecfg.ValidatePatch` 的调用面对齐（见
 * `apps/gateway/src/domain/config/runtime-config.ts` 里那两句注释）。
 */
/**
 * 名单热改面（DEC-85 内联形制 / DEC-108 两侧同改）
 *
 * 退役前的这里有两条形制：`filter.path` 的越界臂（`../` 逃逸、目录链藏在配置目录里）与
 * 「热改侧必须把 `paths.configDir` 当锚点传给 applyPatch」的接线锁。名单正文内联进
 * `config/config.local.yaml` 的 `filter.rules` 之后，**读取路径这个输入面不存在了**：
 * 补丁里出现 `path` 或 `rules` 都在形状层就按未知键整帧拒，realpath 机器没有作用对象。
 *
 * 换上来钉的是现役承重的那条接线：`filter.reload` 必须**重读在盘的两份 YAML**，
 * 而不是沿用进程里那份旧底稿 —— 运维手改文件后点一次「重读」就该生效（DEC-51 第 3 项的
 * 「写盘即生效」同源），而这条臂只有在 boot 之后再改文件、并只靠 reload 让读数翻动时才成立。
 */
test("真 socket：filter 补丁只剩 reload——路径/正文形制整帧拒且 filter 块逐字段不动，手改在盘正文后 reload 才翻读数", async () => {
  const { gw, port, paths } = await boot({ baseConfig: exampleConfigObject() });
  const { rec } = await handshaked(port, "ops");
  const clientId = (await status(port)).transport.clients.find((c) => c.view === "ops").id;

  // 弹药自证：目录外那份名单本身是读得到的（2 条有效规则），否则「读不到」是空断言
  const outside = join(paths.repoRoot, "leaked.local.txt");
  writeFileSync(outside, `${FAKE_NICK}\n观众乙\n`, "utf8");
  assert.equal(readFileSync(outside, "utf8").trim().split("\n").length, 2, "夹具不可读 = 本条作废");

  const before = await status(port);
  assert.equal(before.filter.exists, false, "boot 时没有名单，后面的同形比较才有内容");
  assert.equal(before.hub.counters.configRejected, 0);

  const escapes = [
    { path: "../leaked.local.txt" },
    { path: "sub/../../leaked.local.txt" },
    { path: resolve(paths.repoRoot, "leaked.local.txt") },
    { rules: `${FAKE_NICK}\n` },
    { path: "names.e2e.local.txt", rules: "甲" },
  ];
  for (const [i, filterPatch] of escapes.entries()) {
    const outcome = await gw.inbound(
      clientId,
      JSON.stringify({
        v: ENVELOPE_VERSION,
        seq: 30 + i,
        ts: Date.now(),
        source: UP,
        type: "config.apply",
        payload: { patch: { filter: filterPatch } },
      }),
    );
    assert.deepEqual(
      outcome,
      { kind: "config", ok: false },
      `${JSON.stringify(filterPatch)} 竟被接受`,
    );
  }

  const rejected = await status(port);
  assert.deepEqual(rejected.filter, before.filter, "被拒的补丁不得让 filter 块任何字段动一下");
  assert.equal(Object.hasOwn(rejected.filter, "refused"), false, "内部拒绝位不进状态端点");
  assert.equal(
    JSON.stringify(rejected.filter).includes("leaked"),
    false,
    "被拒路径的文件名或内容出现在状态端点的 filter 块里",
  );
  assert.equal(JSON.stringify(rejected).includes(FAKE_NICK), false, "名单内容不得从状态端点漏出");
  assert.equal(rejected.hub.counters.configApplied, 0, "被拒的补丁计成了已应用");
  assert.equal(rejected.hub.counters.configRejected, escapes.length);
  assert.equal(rejected.hub.lastError.code, "config-apply");
  assert.equal(
    rec.socket.readyState,
    WebSocket.OPEN,
    "形状不符是校验失败，不是策略违规（不该断线）",
  );
  // 被拒的补丁既没建出名单文件，也没碰本机覆盖层（写通道只有 filter.append 与 theme.save）
  assert.equal(
    existsSync(join(paths.configDir, "names.e2e.local.txt")),
    false,
    "被拒补丁写出了一份名单",
  );
  assert.equal(existsSync(paths.configLocalFile), false, "被拒补丁写出了本机覆盖层");

  // 对照臂（接线锁）：boot 之后手写在盘的本机覆盖层，只有 `filter.reload` 能让它生效
  writeFileSync(paths.configLocalFile, stringify({ filter: { rules: `${FAKE_NICK}\n` } }), "utf8");
  assert.equal(
    (await status(port)).filter.exists,
    false,
    "reload 之前读数就翻了 —— 说明热改侧读的是入站载荷而不是在盘配置",
  );
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 40,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { filter: { reload: true } } },
  });
  const okView = await waitStatus(
    port,
    (b) => (b.filter.exists === true && b.filter.rules === 1 ? b.filter : null),
    "在盘名单经 reload 载入 1 条",
  );
  assert.equal(okView.skipped, 0);
  assert.deepEqual(okView.parseErrors, []);
  assert.equal((await status(port)).hub.counters.configApplied, 1);
  assert.equal(gw.getEffective().filterRules, `${FAKE_NICK}\n`, "生效正文没跟在盘对齐");
});

/* ------------------------------------------------------------------ *
 * 4. 时间线端到端 + 翻牌
 * ------------------------------------------------------------------ */

test("真 socket：整条桩时间线上屏，两个视图收到同一序列；翻牌结果同时喂两视图", async () => {
  const { gw, port, manual } = await boot({ autoStartSource: true });
  const overlay = await handshaked(port, "overlay");
  const ops = await handshaked(port, "ops");

  const ran = manual.runAll();
  assert.equal(ran > 0, true, "手动调度器要把整条时间线跑完");
  // ws 的投递是异步的：runAll 同步返回时帧还在内核里，必须等两条连接都把收尾帧收到
  await waitFrame(overlay.rec, "session.end");
  await waitFrame(ops.rec, "session.end");

  // `session.snapshot` / `theme.state` 是握手期的独立回执；`rundown.state` 是**只单播给本机层**
  // 的权威投影（DEC-51 定稿），`storage.state` / `secrets.state` 同理（DEC-112：落库开关与
  // 本机凭据只回 ops/editor，overlay 与 preview 永不接收），三者都不属于「同一事实喂两视图」
  // 的那条流，比较前先各自摘掉。
  // 摘掉的口径不是放宽：下面立刻用「ops 恰一条 rundown.state / overlay 零条」与
  // 「两视图各恰一条同内容的 theme.state」把这两类差异单独钉死。
  const stream = (rec) =>
    rec.frames.filter(
      (f) =>
        f.type !== "session.snapshot" &&
        f.type !== "rundown.state" &&
        f.type !== "theme.state" &&
        f.type !== "storage.state" &&
        f.type !== "secrets.state",
    );
  const overlayTypes = stream(overlay.rec).map((f) => f.type);
  assert.deepEqual(
    stream(ops.rec).map((f) => f.type),
    overlayTypes,
    "同一事实喂两个视图，顺序与条数都必须一致（REQ-25）",
  );
  const themeFrames = (rec) => rec.frames.filter((f) => f.type === "theme.state");
  assert.equal(themeFrames(overlay.rec).length, 1, "overlay 握手补一条当前主题");
  assert.equal(themeFrames(ops.rec).length, 1, "ops 握手同样补一条当前主题");
  assert.deepEqual(
    themeFrames(ops.rec)[0].payload,
    themeFrames(overlay.rec)[0].payload,
    "两视图拿到的是同一份主题投影",
  );
  const stateFrames = (rec) => rec.frames.filter((f) => f.type === "rundown.state");
  assert.equal(
    stateFrames(overlay.rec).length,
    0,
    "清单正文不进观众可见层：overlay 一条 rundown.state 都不能有",
  );
  assert.equal(
    stateFrames(ops.rec).length,
    1,
    "ops 握手补一条权威清单投影，且只在握手补一次（此后只有 save 回执）",
  );
  // DEC-112 的两张本机数据面：与清单同口径——只在握手补一次、只给 ops。
  // overlay 的「零条」单独钉死，是因为这两帧的载荷来自**本机在盘配置**，观众可见层一旦拿到
  // 就等于把落库驱动与凭据引用名念给了推流面（REQ-34 / DEC-95 §2.2）。
  const localFaces = (rec, type) => rec.frames.filter((f) => f.type === type);
  assert.equal(
    localFaces(ops.rec, "storage.state").length,
    1,
    "ops 握手补一条落库状态，且此后只有 save 回执才会再来",
  );
  assert.equal(localFaces(ops.rec, "secrets.state").length, 1, "ops 握手补一条脱敏凭据状态");
  assert.equal(localFaces(overlay.rec, "storage.state").length, 0, "落库状态不进观众可见层");
  assert.equal(localFaces(overlay.rec, "secrets.state").length, 0, "凭据状态不进观众可见层");
  const secretsFace = localFaces(ops.rec, "secrets.state")[0].payload;
  // 逐键白名单投影（`secretsPayloadFrom`）的形制断言：声明序 = `SecretsStatePayload` 的字段序，
  // 多一键少一键都说明投影面被改动，键序漂了说明载荷不再是「先声明的先上线」。
  assert.deepEqual(
    Object.keys(secretsFace),
    [
      "idRef",
      "sessdataRef",
      "room",
      "sessdata",
      "credentialRef",
      "accessKey",
      "accessSecret",
      "authCode",
      "appId",
      "reloadRequired",
    ],
    "secrets.state 只出白名单投影出的那十枚键，且按契约声明序",
  );
  for (const key of ["room", "sessdata", "accessKey", "accessSecret", "authCode"]) {
    assert.match(
      secretsFace[key],
      /^(?:missing|placeholder|set\(len=\d+\))$/,
      `${key} 必须是 maskSecret 的三态表述，不能是原文`,
    );
  }
  assert.match(
    secretsFace.appId,
    /^(?:present|missing|placeholder)$/,
    "appId 只出三态：它是标识符不是秘密，但按不进跟踪件的纪律处理",
  );

  for (const need of [
    "metric.live",
    "chat.raw",
    "chat.cmd",
    "event.gift",
    "event.guard",
    "enter.note",
    "metric.like",
    "link.status",
    "session.end",
  ]) {
    assert.equal(overlayTypes.includes(need), true, `§4.3 的编排里 ${need} 要能从真 socket 上看到`);
  }
  assert.deepEqual(
    stream(overlay.rec).map((f) => f.seq),
    stream(overlay.rec).map((_, i) => i + 3),
    "快照(1)与主题(2)之后的每帧按连接内连续 seq 送达（客户端据此判漏帧）",
  );
  assert.equal(
    overlayTypes.filter((t) => t === "link.status").length >= 2,
    true,
    "§4.3 的降级窗口要有一进一出两条 link.status",
  );
  assert.equal(
    overlayTypes.indexOf("session.end") > overlayTypes.lastIndexOf("link.status"),
    true,
    "LIVE_END 在恢复之后（§4.3 的收尾次序）",
  );

  const body = await status(port);
  assert.equal(body.source.kind, "stub");
  assert.equal(body.source.implementation, "StubSource");
  assert.equal(typeof body.source.metrics.giftQualifiedCount, "number");
  for (const key of ["watched", "online", "fans"]) {
    assert.equal(body.source.metrics[key], null, "enhancer 未开启时三项是占位（REQ-19）");
  }

  // 翻牌：从 ops 发起，两视图都看到同一条 pin.ask（REQ-12 / DEC-19）
  const refId = gw.hub.candidateIds()[0];
  assert.equal(typeof refId, "string", "时间线里的提问要进候选集合");
  const seenBefore = (rec) =>
    rec.frames.filter((f) => f.type === "pin.ask" && f.payload?.refId === refId).length;
  const before = seenBefore(overlay.rec);
  ops.rec.send({
    v: ENVELOPE_VERSION,
    seq: 30,
    ts: Date.now(),
    source: UP,
    type: "action.pin",
    payload: { refId },
  });
  const asked = (
    await waitFrames(
      overlay.rec,
      (f) => f.type === "pin.ask" && f.payload?.refId === refId,
      before + 1,
      "翻牌上屏",
    )
  )[before];
  assert.equal(seenBefore(ops.rec), before + 1, "ops 视图也要看到自己发起的翻牌");
  assert.equal(asked.payload.refId, refId);
  assert.equal(typeof asked.payload.text, "string");
  assert.equal(typeof asked.payload.actor.openId, "string");
  assert.equal(typeof asked.ts, "number");

  // 未知引用：只计数，不多发帧，不断线
  const pinsApplied = (await status(port)).hub.counters.pinsApplied;
  const framesBefore = ops.rec.frames.length;
  ops.rec.send({
    v: ENVELOPE_VERSION,
    seq: 31,
    ts: Date.now(),
    source: UP,
    type: "action.pin",
    payload: { refId: "ask-cmd-99" },
  });
  await sleep(60);
  assert.equal(ops.rec.frames.length, framesBefore, "未知引用不得广播任何东西");
  assert.equal((await status(port)).hub.counters.pinsApplied, pinsApplied);
  assert.equal((await status(port)).hub.counters.pinsUnknownRef >= 1, true);
  assert.equal(ops.rec.closed, null);
});

/* ------------------------------------------------------------------ *
 * 5. 心跳
 * ------------------------------------------------------------------ */

test("真 socket：beat 发 ping；不回 pong 的连接在下一次 beat 被判陈旧断开，健康连接存活", async () => {
  const { gw, clock, port } = await boot({ pongTimeoutMs: 1_000 });
  const good = await handshaked(port, "overlay");
  const deaf = await handshaked(port, "ops", { autoPong: false });
  assert.equal(gw.connections(), 2);

  gw.beat();
  const body = await status(port);
  assert.equal(body.heartbeat.terminatedStale, 0, "第一轮谁都还活着");
  assert.equal(good.rec.pings >= 1, true, "对端真收到了 ping 帧（不是只涨了网关侧计数）");
  assert.equal(deaf.rec.pings >= 1, true);
  assert.equal(body.hub.counters.heartbeatsSent, 2);

  // 健康连接回了 pong → 陈旧判定不得命中它；不回 pong 的那条要被抓出来
  await waitStatus(
    port,
    (b) => (b.transport.clients.find((c) => c.view === "overlay")?.alive === true ? true : null),
    "健康连接因 pong 恢复 alive",
  );
  clock.at += 5_000;
  gw.beat();
  await waitStatus(port, (b) => (b.transport.connections === 1 ? 1 : null), "陈旧连接被摘掉");
  const after = await status(port);
  assert.equal(after.heartbeat.terminatedStale, 1);
  assert.equal(after.transport.clients.length, 1);
  assert.deepEqual(
    after.transport.clients.map((c) => c.view),
    ["overlay"],
  );
  assert.equal(await waitClose(deaf.rec), 1006, "terminate() 之后对端看到的是异常关闭");
  assert.equal(good.rec.closed, null, "对照组：健康连接没被心跳逻辑误杀");

  // 再推一轮：健康连接依然存活（pong 一直在回）
  clock.at += 5_000;
  gw.beat();
  await sleep(50);
  assert.equal((await status(port)).transport.connections, 1);
  assert.equal(good.rec.socket.readyState, WebSocket.OPEN);
  assert.equal(good.rec.pings >= 3, true);
});

/* ------------------------------------------------------------------ *
 * 6. 状态端点的脱敏与局部性
 * ------------------------------------------------------------------ */

test("真 socket：状态端点自检覆盖每一行内存日志、零泄露，且不把名单内容与凭据漏出去", async () => {
  const { gw, port, paths } = await boot({ baseConfig: exampleConfigObject() });
  gw.logger.warn("transport.ws", `房间 ${FAKE_ROOM_ID} 的上游鉴权失败 token=${FAKE_CODE}`, {
    code: FAKE_CODE,
    cookie: FAKE_SESSDATA,
    access_secret: FAKE_CODE,
  });
  gw.hub.broadcastEvent(chatMessage("正常弹幕", "clean"));

  const res = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`);
  const text = await res.text();
  const body = JSON.parse(text);
  for (const secret of [FAKE_CODE, FAKE_SESSDATA, FAKE_ROOM_ID]) {
    assert.equal(
      text.includes(secret),
      false,
      `状态端点整份响应里出现了 ${secret.length} 位假凭据原文`,
    );
  }
  assert.equal(body.redaction.leaks, 0, "AC-A-28：内存日志自检零泄露");
  assert.equal(body.redaction.checked >= 1, true, "自检没看过任何一行等于没有自检");
  assert.equal(
    body.redaction.checked,
    body.logs.keptInMemory,
    "自检范围必须等于保留行数，不能只挑几行",
  );
  assert.equal(body.logs.format, "ndjson");
  assert.equal(body.ok, true);
  assert.equal(body.bind.loopbackOnly, true);
  assert.equal(body.contract.envelopeVersion, ENVELOPE_VERSION);

  const exported = await (await fetch(`http://127.0.0.1:${port}${LOG_EXPORT_PATH}`)).text();
  assert.equal(exported.includes(FAKE_CODE), false, "导出面与 /status 必须是同一份脱敏结果");
  assert.match(exported, /transport\.ws/);

  // 名单内容不进状态端点（规则文本可能是观众昵称，REQ-34）：正文落本机覆盖层，热改只发 reload
  writeFileSync(paths.configLocalFile, stringify({ filter: { rules: `${FAKE_NICK}\n` } }), "utf8");
  const { rec } = await handshaked(port, "ops");
  rec.send({
    v: ENVELOPE_VERSION,
    seq: 1,
    ts: Date.now(),
    source: UP,
    type: "config.apply",
    payload: { patch: { filter: { reload: true } } },
  });
  const loaded = await waitStatus(
    port,
    (b) => (b.filter.rules === 1 ? b.filter : null),
    "名单载入 1 条",
  );
  assert.equal(loaded.exists, true);
  const after = await (await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`)).text();
  assert.equal(after.includes(FAKE_NICK), false, "状态端点只报条数，不报名单内容");
  assert.equal(
    JSON.parse(after).config.filter,
    undefined,
    "config 投影也不该带 filter 段（REQ-34）",
  );
});

/* ------------------------------------------------------------------ *
 * 7. 启动横幅的地址拼法
 *
 * 同一份 ws 地址在这个进程里有三处出口：`main.ts` 的横幅、`/status` 的 `bind.wsUrl`、
 * `GET /` 索引页那行。横幅曾把已含 `WS_PATH` 的 `bound.wsUrl` 再拼一次，打出
 * `ws://127.0.0.1:5310/ws/ws` —— 用户照横幅抄地址填浏览器源必然连不上，而 `/status` 那边
 * 是好的，所以肉眼对一遍就放过去了。这条锁同时钉住「尾段一枚」与「三处同源」。
 * ------------------------------------------------------------------ */

test("横幅的 ws 行只有一个 /ws 尾段，且与 /status、`/` 索引页同源", async () => {
  const { gw, port } = await boot();
  const lines = serveBanner(gw);
  const wsLine = lines.find((l) => l.trimStart().startsWith("ws:"));
  assert.ok(wsLine, `横幅里没有 ws 行：${JSON.stringify(lines)}`);
  const printed = wsLine.slice(wsLine.indexOf("ws:") + 3).trim();

  assert.equal(printed.endsWith(WS_PATH), true, `横幅的 ws 行没带路径：${printed}`);
  assert.equal(/\/ws\/ws$/.test(printed), false, `横幅把 WS_PATH 拼了两次：${printed}`);
  assert.equal(printed.match(/\/ws/g).length, 1, `横幅里出现了多枚 /ws：${printed}`);
  assert.equal(printed, gw.bound.wsUrl, "横幅不得在 bound.wsUrl 之外再自己拼路径");

  // /status 给的是**不含路径**的基址：同源 = 基址 + WS_PATH，不是同一个串
  const body = await status(port);
  assert.equal(body.bind.wsUrl.endsWith(WS_PATH), false, "/status 的 bind.wsUrl 口径变了");
  assert.equal(`${body.bind.wsUrl}${WS_PATH}`, printed, "横幅与 /status 的 ws 地址分叉成两套拼法");

  // 第三处出口：`GET /` 索引页那行
  const index = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  const pageIndex = index.split(/\r?\n/).find((l) => l.trimStart().startsWith("ws:"));
  assert.ok(pageIndex, `索引页没有 ws 行：${index}`);
  assert.equal(
    pageIndex.slice(pageIndex.indexOf("ws:") + 3).trim(),
    printed,
    "索引页与横幅的 ws 地址不同源",
  );
});

/* ------------------------------------------------------------------ *
 * 8. 配置写权限的来源门槛（REQ-47 / DEC-37 / AC-A-54）
 *
 * 网关只绑环回（DEC-18），但**同机的另一个网页**照样能连上来改配置：浏览器发起 WS 握手
 * 必带 `Origin`，而这条腿原本不看它。形制按用户 2026-12-15 的裁决：**Origin 白名单 +
 * `config.apply` 帧级拒 + 计数进 `/status`**，不在握手/升级阶段打死连接（那条被驳回，
 * 因为它会连带改动 REQ-23 的三档视图与 `MAX_UNDECLARED_CONNECTIONS` 预算语义）。
 *
 * 白名单成员一律从 `domain/policy/loopback.ts` 的符号取，测试里不抄字面量 —— 抄了就意味着这条用例
 * 会在名单增员时假红，而真正该红的是行为。
 * ------------------------------------------------------------------ */

const configFrame = (patch, seq) => ({
  v: ENVELOPE_VERSION,
  seq,
  ts: Date.now(),
  source: UP,
  type: "config.apply",
  payload: { patch },
});

/** 形状完全合法的一条补丁（含名单热加载）——两臂打的是**同一个对象** */
const LEGAL_PATCH = {
  feed: { maxItems: 6 },
  // DEC-85：热改补丁只发「重读在盘配置」这个动作，名单正文在本机覆盖层的 filter.rules 里
  filter: { reload: true },
};

test("跨源 Origin 的 config.apply 被帧级拒：计数进 /status、配置与名单不动、连接保留，同源对照臂同一条补丁照常生效", async () => {
  const { port, paths } = await boot({ baseConfig: exampleConfigObject() });
  const selfOrigin = gatewayConfigOrigin(port);
  /** 同机另一个页面的来源：环回、但不是本项目任何一个源 */
  const FOREIGN = "http://127.0.0.1:60606";

  // 弹药自证：反例真在名单外、对照臂真在名单内，否则下面的红绿都无意义
  assert.equal(configWriteAllowed(FOREIGN, configWriteOrigins(port)), false, "反例形制失效");
  assert.equal(configWriteAllowed(selfOrigin, configWriteOrigins(port)), true, "对照臂形制失效");

  // 在盘正文先写好：跨源那条补丁过不了来源门槛，因此 reload 只可能由同源那次执行
  writeFileSync(paths.configLocalFile, stringify({ filter: { rules: `${FAKE_NICK}\n` } }), "utf8");

  const before = await status(port);
  assert.deepEqual(
    before.transport.configOrigins,
    [...CONFIG_WRITE_ORIGINS, selfOrigin],
    "/status 外显的白名单与代码里的成员不同源",
  );
  assert.equal(before.hub.counters.configRejectedOrigin, 0, "起点计数不为 0，后面的增量无从归因");

  const foreign = await handshaked(port, "overlay", { headers: { Origin: FOREIGN } });
  foreign.rec.send(configFrame(LEGAL_PATCH, 11));
  const rejected = await waitStatus(
    port,
    (b) => (b.hub.counters.configRejectedOrigin === 1 ? b : null),
    "跨源补丁被来源门槛拦下（计数 +1）",
  );

  assert.equal(
    rejected.config.feed.maxItems,
    before.config.feed.maxItems,
    "跨源补丁竟改到了生效值",
  );
  assert.deepEqual(rejected.filter, before.filter, "跨源补丁竟动到了名单装载结果");
  assert.equal(rejected.config.filter, undefined, "config 投影不该带 filter 段（REQ-34）");
  // 归因要分得开：这条是**来源**拒，不是形状拒（形状层根本没被调用）
  assert.equal(rejected.hub.counters.configApplied, 0);
  assert.equal(rejected.hub.counters.configRejected, 0, "来源拒串进了形状拒的计数");
  assert.equal(rejected.hub.lastError.code, "config-origin");
  // 这条锁的是「**被拒的来源可达状态端点**」（外显形制），不是「原文必须逐字进状态」：
  // 该值出 `application/session/hub.ts` 前已过 `scrubText`，只是这枚 Origin 不含敏感形态、清洗后原样保留。
  // 将来若要给它加掩码（例如统一只留 host），改这一条断言即可，别把它当成不可动的契约。
  assert.equal(rejected.hub.lastError.detail, FOREIGN);
  // 帧级 ≠ 策略违规：连接留着、还在收帧，视图占用也没被记成本机视图
  assert.equal(foreign.rec.closed, null, "跨源写配置不得断线");
  assert.equal(foreign.rec.socket.readyState, WebSocket.OPEN);
  const seen = (await status(port)).transport.clients.find((c) => c.view === "overlay");
  assert.ok(seen, "被拦的连接不该从状态端点的客户端清单里消失");
  assert.equal(seen.alive, true, "被拦的连接在状态里应当仍是活的");
  assert.ok(seen.framesSent > 0, "连接留着但不再收帧 = 实际已被打死");

  // 对照臂：同一条补丁、同一个网关，换一个白名单内的来源就必须成功（防恒红闸门）
  const local = await handshaked(port, "ops", { headers: { Origin: selfOrigin } });
  local.rec.send(configFrame(LEGAL_PATCH, 12));
  const applied = await waitStatus(
    port,
    (b) =>
      b.config.feed.maxItems === 6 && b.filter.exists === true && b.filter.rules === 1 ? b : null,
    "同源同一条补丁应当生效并载入 1 条名单",
  );
  assert.equal(applied.hub.counters.configApplied, 1);
  assert.equal(applied.hub.counters.configRejected, 0);
  assert.equal(applied.hub.counters.configRejectedOrigin, 1, "同源那条不该再进来源拒的数");
  assert.equal(applied.hub.counters.filterReloaded, 1);
  assert.equal(local.rec.closed, null);
});

test("来源门槛只在帧级起作用：无 Origin 头的本机客户端照旧写得上，跨源只读连接照常收快照不被断线", async () => {
  const { port } = await boot();

  // 无 Origin 头 = 非浏览器客户端（本机脚本 / 测试面）：照旧放行，且不进来源拒的数
  const headless = await handshaked(port, "overlay");
  headless.rec.send(configFrame({ feed: { maxItems: 5 } }, 21));
  const after = await waitStatus(
    port,
    (b) => (b.config.feed.maxItems === 5 ? b : null),
    "无 Origin 头的本机客户端应当写得进配置",
  );
  assert.equal(after.hub.counters.configApplied, 1);
  assert.equal(after.hub.counters.configRejectedOrigin, 0, "门槛把本机脚本面也挡了 = 口径写错");

  // 跨源但**只读**的连接：握手、快照、视图占用一概不受本条影响（REQ-23 一字不改）
  const FOREIGN = "https://some-other-page.invalid";
  assert.equal(configWriteAllowed(FOREIGN, configWriteOrigins(port)), false);
  const reader = await handshaked(port, "ops", { headers: { Origin: FOREIGN } });
  assert.equal(reader.snapshot.type, "session.snapshot", "跨源连接的补历史被改掉了");
  assert.equal(reader.rec.closed, null);
  const view = await status(port);
  assert.deepEqual(
    view.transport.clients.map((c) => c.view).sort(),
    ["ops", "overlay"],
    "三档视图的占用口径被本条顺带改变了",
  );
  assert.equal(view.transport.perView, 1, "每视图一条连接的预算被改");
  assert.equal(view.transport.undeclaredBudget, 2, "未声明连接预算被改");
});

test("被拒来源的 detail 先过脱敏再进 /status：凭据形态的 Origin 不在状态端点留原值", async () => {
  const { port } = await boot();
  // 假凭据一律运行时拼接：`sessdata=<真值形态>` 写进源码会同时撞 secret-shaped-literal
  // 与 high-entropy-token（REQ-1 的扫描面含测试源码），与 gateway-redact 那族同一规矩
  const LEAK_ROOM = ["12", "3456", "78"].join("");
  const LEAK_TOKEN = ["a1b2", "c3d4e5", "f6g7h8", "i9j0k1", "l2m3", "n4o5"].join("");
  const LEAKY = `http://127.0.0.1:5173/?rid=${LEAK_ROOM}&sessdata=${LEAK_TOKEN}`;

  // 反证前置：这枚头**未脱敏**时仓内审计器必须报得出三类形态，否则下面的「状态面干净」是空话
  const kinds = new Set(findLeaks(LEAKY).map((h) => h.kind));
  for (const kind of ["secret-key", "high-entropy", "room-id-shape"]) {
    assert.ok(kinds.has(kind), `审计器看不见 ${kind} 形态，命中=${[...kinds].join(",") || "无"}`);
  }
  assert.equal(
    configWriteAllowed(LEAKY, configWriteOrigins(port)),
    false,
    "这枚 Origin 应在名单外",
  );

  const client = await handshaked(port, "ops", { headers: { Origin: LEAKY } });
  const before = await status(port);
  client.rec.send(configFrame({ feed: { maxItems: 3 } }, 31));
  const body = await waitStatus(
    port,
    (b) => (b.hub.counters.configRejectedOrigin === 1 ? b : null),
    "凭据形态的来源被拒并计数",
  );
  const detail = body.hub.lastError.detail;
  assert.equal(body.hub.lastError.code, "config-origin");
  assert.ok(
    typeof detail === "string" && detail.length > 0,
    "detail 为空 = 状态面没回显，以下断言全空转",
  );
  for (const secret of [LEAK_ROOM, LEAK_TOKEN]) {
    assert.equal(detail.includes(secret), false, `状态端点留了 ${secret.length} 位原值片段`);
  }
  assert.deepEqual(findLeaks(detail), [], "被拒来源的 detail 没过脱敏层就进了 /status");
  assert.equal(
    body.config.feed.maxItems,
    before.config.feed.maxItems,
    "被拒的帧改到了生效值（且不应等于补丁里的 3）",
  );
  assert.notEqual(body.config.feed.maxItems, 3, "补丁居然落到了配置里");
  assert.equal(client.rec.closed, null, "脱敏不改变帧级拒的连接语义");

  // 对照臂：同一次运行里日志导出面也干净，且自检确实审过（checked>0），不是没记
  const exported = await (await fetch(`http://127.0.0.1:${port}${LOG_EXPORT_PATH}`)).text();
  assert.equal(exported.includes(LEAK_TOKEN), false, "日志导出泄露原值");
  const after = await status(port);
  assert.equal(after.redaction.leaks, 0, "内存日志自检应报干净");
  assert.ok(after.redaction.checked > 0, "自检一条都没审 = 这条对照臂是空的");
});

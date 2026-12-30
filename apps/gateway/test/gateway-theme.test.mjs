/**
 * 主题保存 / 广播 / 回执（DEC-61～DEC-64）—— 跨单元的硬判据落在 test/：
 *
 *  1. **成功即广播**：`theme.save` 只在落盘成功后 +1，并给所有已连接视图（editor / overlay /
 *     ops / preview）各推一条 `theme.state`（rev + 解析后的主题 + 归一化配置）。载荷缺
 *     `state.config` 时不出现 `config` 键。
 *  2. **失败不写盘、不广播**：校验 / 配置底稿 / 写盘被拒时只单播回**发起方**一帧「当前生效
 *     状态 + reasonCode + issues」，绝不进环形缓冲；api 没接 `themeState` 时只计数 + lastError。
 *  3. **来源门槛与其余写帧共用**（`themeRejectedOrigin` 独立计数，不并进 `configRejectedOrigin`）。
 *  4. **握手补齐**：四种视图握手都在快照之后补一条 `theme.state`，seq 连续；ops 再补清单。
 *
 * 假连接（send 记在数组里）跑判定面，真 socket + 真磁盘跑「写盘 / 读数 / 重启无关」面。
 * 夹具不含真实房间号 / 凭据 / 昵称。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { parse, stringify } from "yaml";
import {
  ENVELOPE_VERSION,
  exampleConfigObject,
  validateOverlayConfig,
} from "@soforge/live-layout-shared/server";
import {
  DEFAULT_THEME_CONFIG,
  resolveTheme,
  toThemeConfig,
} from "@soforge/live-layout-shared/theme";
import {
  GatewayLogger,
  ManualScheduler,
  STATUS_PATH,
  WS_PATH,
  Hub,
  configWriteAllowed,
  configWriteOrigins,
  findLeaks,
  gatewayConfigOrigin,
  gatewayPaths,
  startGateway,
} from "../../../dist/gateway-node/index.js";

const NOW = 2_000_000;
const UP = "gateway";
const HUB_PORT = 5310;
const HUB_HOST = "127.0.0.1";
const SELF_ORIGIN = gatewayConfigOrigin(HUB_PORT, HUB_HOST);
const FOREIGN_ORIGIN = "http://127.0.0.1:60606";

const ALT_PRIMARY = "#" + ["A1", "B2", "C3"].join("");
const SAVE_THEME = {
  template: "classic",
  style: "cute",
  overrides: {
    colors: { primary: ALT_PRIMARY },
    radius: { xl: 48 },
    regions: { main: false },
    texts: { welcome: "欢迎测试" },
  },
};
const SAVED_CONFIG = toThemeConfig(SAVE_THEME);
const SAVED_THEME = resolveTheme(SAVE_THEME);
const INK_THEME = { template: "cyber", style: "ink" };
const INK_CONFIG = toThemeConfig(INK_THEME);
const INK_RESOLVED = resolveTheme(INK_THEME);
const DEFAULT_RESOLVED = resolveTheme(undefined);
const BAD_THEME = {
  template: "classic",
  style: "cute",
  overrides: { colors: { primary: "red-ish" } },
};

const effective = { filterPath: "config/names.local.txt" };

const live = [];
const peers = [];

after(async () => {
  for (const rec of peers) {
    try {
      rec.socket.close();
    } catch {
      /* 已经断掉的连接不用再关一次 */
    }
  }
  while (live.length > 0) {
    const entry = live.pop();
    try {
      await entry.gw.close();
    } catch {
      /* 关闭失败不影响后续清理 */
    }
    rmSync(entry.repoRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 假 Hub：广播 / 单播回执 / 帧级门槛
 * ------------------------------------------------------------------ */

function fakeHub({ unwired = false } = {}) {
  const clients = [];
  const options = {
    now: () => NOW,
    logger: new GatewayLogger({ sink: () => {}, level: "error" }),
    getEffective: () => effective,
    getSourceStatus: () => ({ kind: "stub", state: "connected", degraded: false }),
    getSourceMetrics: () => ({ likeTotal: 1 }),
    getConfigOrigins: () => configWriteOrigins(HUB_PORT, HUB_HOST),
  };
  if (unwired) delete options.getConfigOrigins;
  const hub = new Hub(options);
  const add = (id, view = null, origin) => {
    const client = {
      id,
      remoteAddress: "127.0.0.1",
      origin,
      view,
      declaredVersion: null,
      helloTs: null,
      connectedTs: NOW,
      lastSeenTs: NOW,
      lastPongTs: null,
      seq: 0,
      framesSent: 0,
      bytesQueued: 0,
      alive: true,
      closed: false,
      sent: [],
      closeCode: null,
      send(text) {
        client.sent.push(JSON.parse(text));
      },
      close(code) {
        client.closeCode = code;
        client.closed = true;
      },
    };
    clients.push(client);
    hub.addClient(client);
    return client;
  };
  return { hub, add, clients };
}

/** 记账用的入站 API 替身：`state` / `save` 由用例给，`omit` 模拟「api 没接这条腿」 */
function themeApi({ state, save, omit = [] } = {}) {
  const calls = { save: [], state: 0 };
  const api = {
    async applyConfig() {
      return { ok: true, changed: [] };
    },
    pin() {
      return { ok: false, reason: "未知候选编号" };
    },
    rundownDoc() {
      return { ok: true, doc: { rev: 0, items: [], savedTs: null } };
    },
    saveRundown(rev, items) {
      return { ok: true, doc: { rev: Number(rev) + 1, items, savedTs: NOW } };
    },
    appendFilterLine() {
      return { ok: true };
    },
    themeState() {
      calls.state += 1;
      return state ?? { rev: 0, theme: DEFAULT_RESOLVED, config: { ...DEFAULT_THEME_CONFIG } };
    },
    saveTheme(theme) {
      calls.save.push(theme);
      if (typeof save === "function") return save(theme);
      return save ?? { ok: true, state: { rev: 1, theme: SAVED_THEME, config: SAVED_CONFIG } };
    },
  };
  for (const key of omit) delete api[key];
  return { api, calls };
}

const frame = (type, payload, seq) =>
  JSON.stringify({ v: ENVELOPE_VERSION, seq, ts: NOW, source: UP, type, payload });
const saveThemeFrame = (theme, seq) => frame("theme.save", { theme }, seq);
const helloFrame = (view, seq) => frame("session.hello", { view, v: ENVELOPE_VERSION }, seq);

/** 假连接记在 `sent`、真连接记在 `frames`：同一句判据要能跑在两种臂上 */
const themeStatesOf = (target) =>
  (target.sent ?? target.frames).filter((f) => f.type === "theme.state");

test("theme.save 成功：广播给所有已连接视图，载荷是 rev/theme/config，计数分列", async () => {
  const { hub, add } = fakeHub();
  const { api, calls } = themeApi();
  // 接入后立刻握手，逐条越过「未声明连接预算」（MAX_UNDECLARED_CONNECTIONS = 2）
  const joined = async (id, view) => {
    const client = add(id, view, SELF_ORIGIN);
    const turn = await hub.handleInbound(client.id, helloFrame(view, 0), api);
    assert.equal(turn.kind, "snapshot-sent", `${view} 握手没被受理，下面的广播断言会假绿`);
    return client;
  };
  const editor = await joined(1, "editor");
  const overlay = await joined(2, "overlay");
  const ops = await joined(3, "ops");
  const preview = await joined(4, "preview");

  const outcome = await hub.handleInbound(editor.id, saveThemeFrame(SAVE_THEME, 1), api);
  assert.deepEqual(outcome, { kind: "theme", ok: true });
  assert.equal(calls.save.length, 1, "保存没交给 api = 整条链路根本没跑");
  assert.deepEqual(calls.save[0], SAVE_THEME);

  for (const [name, client] of [
    ["editor", editor],
    ["overlay", overlay],
    ["ops", ops],
    ["preview", preview],
  ]) {
    const states = themeStatesOf(client);
    assert.equal(states.length, 2, `${name} 应收到握手一条 + 广播一条`);
    const sent = states.at(-1);
    assert.equal(sent.seq, client.sent.length, `${name} 的广播帧沿用连接内递增序号`);
    assert.deepEqual(sent.payload, { rev: 1, theme: SAVED_THEME, config: SAVED_CONFIG });
    assert.equal("reasonCode" in sent.payload, false, "成功的一帧不该带原因码");
  }

  const counters = hub.stats().counters;
  assert.equal(counters.themeSaved, 1);
  assert.equal(counters.themeRejected, 0);
  assert.equal(counters.themeRejectedOrigin, 0);
  assert.equal(counters.themeStatesSent, 5, "4 次握手 + 1 次广播");
  assert.equal(hub.stats().lastError, null);
});

test("成功广播：state 没带 config 时载荷不出现 config 键", async () => {
  const { hub, add } = fakeHub();
  const editor = add(1, "editor", SELF_ORIGIN);
  const overlay = add(2, "overlay", SELF_ORIGIN);
  const { api } = themeApi({ save: () => ({ ok: true, state: { rev: 3, theme: SAVED_THEME } }) });

  assert.deepEqual(await hub.handleInbound(editor.id, saveThemeFrame(SAVE_THEME, 1), api), {
    kind: "theme",
    ok: true,
  });
  for (const client of [editor, overlay]) {
    assert.equal(client.sent.length, 1);
    assert.deepEqual(client.sent[0].payload, { rev: 3, theme: SAVED_THEME });
    assert.equal(
      "config" in client.sent[0].payload,
      false,
      "缺省的 config 被广播成了 undefined 键",
    );
  }
  assert.equal(hub.stats().counters.themeStatesSent, 1);
});

test("跨源 theme.save 整帧拒：只计 themeRejectedOrigin，不碰 api、不发帧、连接保留；缺 Origin 头照旧放行", async () => {
  const { hub, add } = fakeHub();
  const foreign = add(1, "editor", FOREIGN_ORIGIN);
  const overlay = add(2, "overlay", SELF_ORIGIN);
  const { api, calls } = themeApi();

  assert.equal(configWriteAllowed(FOREIGN_ORIGIN, configWriteOrigins(HUB_PORT, HUB_HOST)), false);
  assert.equal(configWriteAllowed(SELF_ORIGIN, configWriteOrigins(HUB_PORT, HUB_HOST)), true);

  assert.deepEqual(await hub.handleInbound(foreign.id, saveThemeFrame(SAVE_THEME, 1), api), {
    kind: "theme",
    ok: false,
    reasonCode: "origin",
  });
  assert.equal(calls.save.length, 0, "api 缺腿却仍被调用 = 守卫没跑");
  assert.equal(calls.state, 0);
  assert.deepEqual(foreign.sent, [], "被来源拒的一帧还回了主题状态 = 白名单外拿到了在盘主题");
  assert.deepEqual(overlay.sent, [], "被来源拒的一帧被广播给了别的视图");
  const counters = hub.stats().counters;
  assert.equal(counters.themeRejectedOrigin, 1);
  assert.equal(counters.themeRejected, 0, "来源拒串进了形状拒的计数");
  assert.equal(counters.configRejectedOrigin, 0, "theme 的来源拒串进了 config 的计数");
  assert.equal(counters.themeSaved, 0);
  assert.equal(counters.themeStatesSent, 0);
  assert.equal(hub.stats().lastError.code, "theme-origin");
  assert.equal(foreign.closed, false, "帧级拒不是策略违规，连接保留");

  // 对照臂：缺 Origin 头的本机客户端照旧放行（边界与 config.apply 一致）
  const local = fakeHub();
  const bare = local.add(1, "editor");
  const localApi = themeApi();
  assert.deepEqual(
    await local.hub.handleInbound(bare.id, saveThemeFrame(SAVE_THEME, 1), localApi.api),
    {
      kind: "theme",
      ok: true,
    },
  );
  assert.equal(local.hub.stats().counters.themeRejectedOrigin, 0);
  assert.equal(bare.sent.length, 1);
});

test("来源名单未接线：theme.save 报 theme-origin-unwired，不退成普通来源拒", async () => {
  const { hub, add } = fakeHub({ unwired: true });
  const editor = add(1, "editor", SELF_ORIGIN);
  const { api, calls } = themeApi();
  assert.deepEqual(await hub.handleInbound(editor.id, saveThemeFrame(SAVE_THEME, 1), api), {
    kind: "theme",
    ok: false,
    reasonCode: "origin",
  });
  assert.equal(hub.stats().lastError.code, "theme-origin-unwired");
  assert.equal(hub.stats().counters.themeRejectedOrigin, 1);
  assert.equal(hub.stats().counters.themeRejected, 0);
  assert.equal(calls.save.length, 0);
  assert.deepEqual(editor.sent, []);
  assert.equal(editor.closed, false);
});

test("api 没接 saveTheme：独立原因码 api-missing，计 themeRejected、不发帧；对照臂接上后同一条帧成功", async () => {
  const { hub, add } = fakeHub();
  const editor = add(1, "editor", SELF_ORIGIN);
  const { api, calls } = themeApi({ omit: ["saveTheme"] });
  assert.deepEqual(await hub.handleInbound(editor.id, saveThemeFrame(SAVE_THEME, 1), api), {
    kind: "theme",
    ok: false,
    reasonCode: "api-missing",
  });
  const counters = hub.stats().counters;
  assert.equal(counters.themeRejected, 1);
  assert.equal(counters.themeSaved, 0);
  assert.equal(counters.themeStatesSent, 0);
  assert.equal(hub.stats().lastError.code, "theme-api-missing");
  assert.deepEqual(editor.sent, [], "没写成就不该有一份权威状态可回");
  assert.equal(editor.closed, false);
  assert.equal(calls.save.length, 0);

  const control = fakeHub();
  const okEditor = control.add(1, "editor", SELF_ORIGIN);
  const okOverlay = control.add(2, "overlay", SELF_ORIGIN);
  const okApi = themeApi();
  assert.deepEqual(
    await control.hub.handleInbound(okEditor.id, saveThemeFrame(SAVE_THEME, 1), okApi.api),
    {
      kind: "theme",
      ok: true,
    },
  );
  assert.equal(okApi.calls.save.length, 1);
  assert.equal(control.hub.stats().counters.themeSaved, 1);
  assert.equal(okEditor.sent.length, 1);
  assert.equal(okOverlay.sent.length, 1);
});

test("saveTheme 被拒且接了 themeState：只单播回执给发起方（在盘状态 + reasonCode + issues），不进环形缓冲", async () => {
  const { hub, add } = fakeHub();
  const editor = add(1, "editor", SELF_ORIGIN);
  const overlay = add(2, "overlay", SELF_ORIGIN);
  const rejectIssues = [
    { path: "theme.overrides.colors.primary", message: "必须是 6 位十六进制色值" },
  ];
  const current = { rev: 4, theme: SAVED_THEME, config: SAVED_CONFIG };
  const { api, calls } = themeApi({
    state: current,
    save: () => ({ ok: false, reasonCode: "invalid-theme", issues: rejectIssues }),
  });

  assert.deepEqual(await hub.handleInbound(editor.id, saveThemeFrame(BAD_THEME, 1), api), {
    kind: "theme",
    ok: false,
    reasonCode: "invalid-theme",
  });
  assert.deepEqual(calls.save[0], BAD_THEME, "hub 不预先校验形状，原样交给 api 判定");

  const counters = hub.stats().counters;
  assert.equal(counters.themeRejected, 1);
  assert.equal(counters.themeSaved, 0);
  assert.equal(counters.themeStatesSent, 1, "单播回执记一帧");

  assert.equal(editor.sent.length, 1, "发起方必须恰好收到一帧回执（正向臂）");
  assert.equal(editor.sent[0].type, "theme.state");
  assert.equal(editor.sent[0].seq, 1);
  assert.deepEqual(editor.sent[0].payload, {
    rev: 4,
    theme: SAVED_THEME,
    config: SAVED_CONFIG,
    reasonCode: "invalid-theme",
    issues: rejectIssues,
  });
  assert.deepEqual(overlay.sent, [], "被拒回执被广播给了别的视图");
  assert.equal(hub.stats().lastError.code, "theme-invalid-theme");
  assert.equal(hub.stats().lastError.detail.includes("theme.overrides.colors.primary"), true);
  assert.equal(
    hub.recent(20).some((e) => e.envelope.type === "theme.state"),
    false,
    "单播回执进了环形缓冲，之后任何连接都会被它喂到",
  );
  assert.equal(editor.closed, false);
});

test("被拒回执：api 没接 themeState 就不回帧；issues 缺省时 detail 退成原因码；config 缺省时不带键", async () => {
  const armA = fakeHub();
  const aEditor = armA.add(1, "editor", SELF_ORIGIN);
  const aApi = themeApi({
    omit: ["themeState"],
    save: () => ({ ok: false, reasonCode: "config-invalid" }),
  });
  assert.deepEqual(
    await armA.hub.handleInbound(aEditor.id, saveThemeFrame(SAVE_THEME, 1), aApi.api),
    {
      kind: "theme",
      ok: false,
      reasonCode: "config-invalid",
    },
  );
  assert.equal(armA.hub.stats().counters.themeRejected, 1);
  assert.equal(armA.hub.stats().counters.themeStatesSent, 0);
  assert.deepEqual(aEditor.sent, [], "没有权威状态投影就不该回半个帧");
  assert.equal(armA.hub.stats().lastError.code, "theme-config-invalid");
  assert.equal(armA.hub.stats().lastError.detail, "config-invalid");

  const armB = fakeHub();
  const bEditor = armB.add(1, "editor", SELF_ORIGIN);
  const bApi = themeApi({
    state: { rev: 2, theme: SAVED_THEME },
    save: () => ({ ok: false, reasonCode: "invalid-theme", issues: [] }),
  });
  await armB.hub.handleInbound(bEditor.id, saveThemeFrame(SAVE_THEME, 1), bApi.api);
  assert.deepEqual(bEditor.sent[0].payload, {
    rev: 2,
    theme: SAVED_THEME,
    reasonCode: "invalid-theme",
    issues: [],
  });
  assert.equal("config" in bEditor.sent[0].payload, false, "缺省的 config 被回执成了 undefined 键");
});

test("四种视图握手都补一条 theme.state（紧接快照、seq 连续）；ops 之后再补 rundown.state", async () => {
  const { hub, add } = fakeHub();
  const state = { rev: 5, theme: SAVED_THEME, config: SAVED_CONFIG };
  const { api } = themeApi({ state });
  const expected = { rev: 5, theme: SAVED_THEME, config: SAVED_CONFIG };

  for (const [id, view] of [
    [1, "overlay"],
    [2, "preview"],
    [3, "editor"],
    [4, "ops"],
  ]) {
    const client = add(id, view, SELF_ORIGIN);
    await hub.handleInbound(client.id, helloFrame(view, 1), api);
    const types = client.sent.map((f) => f.type);
    if (view === "ops") {
      assert.deepEqual(types, ["session.snapshot", "theme.state", "rundown.state"]);
      assert.deepEqual(
        client.sent.map((f) => f.seq),
        [1, 2, 3],
        "ops 握手三帧的 seq 必须连续",
      );
    } else {
      assert.deepEqual(types, ["session.snapshot", "theme.state"], `${view} 握手缺 theme.state`);
      assert.deepEqual(
        client.sent.map((f) => f.seq),
        [1, 2],
        `${view} 握手两帧的 seq 必须连续`,
      );
    }
    const states = themeStatesOf(client);
    assert.equal(states.length, 1);
    assert.deepEqual(states[0].payload, expected);
  }
  const counters = hub.stats().counters;
  assert.equal(counters.themeStatesSent, 4, "每一条握手补发都记一帧");
  assert.equal(counters.rundownStatesSent, 1, "只有 ops 握手补清单");
  assert.equal(hub.stats().lastError, null);
});

test("api 没接 themeState：握手只补快照（ops 接了 rundownDoc 仍补清单），不记 lastError", async () => {
  const { hub, add } = fakeHub();
  const { api } = themeApi({ omit: ["themeState"] });
  const overlay = add(1, "overlay", SELF_ORIGIN);
  await hub.handleInbound(overlay.id, helloFrame("overlay", 1), api);
  assert.deepEqual(
    overlay.sent.map((f) => f.type),
    ["session.snapshot"],
    "缺能力只是跳过补发，握手本身已成功",
  );
  const ops = add(2, "ops", SELF_ORIGIN);
  await hub.handleInbound(ops.id, helloFrame("ops", 1), api);
  assert.deepEqual(
    ops.sent.map((f) => f.type),
    ["session.snapshot", "rundown.state"],
  );
  assert.equal(hub.stats().counters.themeStatesSent, 0);
  assert.equal(hub.stats().lastError, null, "能力缺口不该顶掉真正待排障的 lastError");
});

test("握手补发的 theme.state：state 没带 config 时载荷不出现 config 键", async () => {
  const { hub, add } = fakeHub();
  const { api } = themeApi({ state: { rev: 0, theme: DEFAULT_RESOLVED } });
  const overlay = add(1, "overlay", SELF_ORIGIN);
  await hub.handleInbound(overlay.id, helloFrame("overlay", 1), api);
  const states = themeStatesOf(overlay);
  assert.equal(states.length, 1);
  assert.deepEqual(states[0].payload, { rev: 0, theme: DEFAULT_RESOLVED });
  assert.equal("config" in states[0].payload, false);
});

/* ------------------------------------------------------------------ *
 * 真 socket + 真磁盘 + /status 读数
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function boot({ preboot } = {}) {
  const port = await freePort("127.0.0.1");
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-theme-"));
  const paths = gatewayPaths({ repoRoot });
  mkdirSync(paths.configDir, { recursive: true });
  if (preboot) preboot(paths);
  const clock = { at: 1_700_000_000_000 };
  const logged = [];
  const logger = new GatewayLogger({ sink: (line) => logged.push(line), now: () => clock.at });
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
  });
  assert.equal(started.ok, true, started.ok ? "" : started.reason);
  live.push({ gw: started.server, repoRoot, port });
  return { gw: started.server, paths, port, clock, logged };
}

function connect(port, opts = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`, opts);
  const rec = { socket, frames: [], closed: null };
  socket.on("message", (data) => rec.frames.push(JSON.parse(data.toString("utf8"))));
  socket.on("close", (code) => {
    rec.closed = code;
  });
  rec.waitOpen = () =>
    new Promise((resolve, reject) => {
      if (socket.readyState === WebSocket.OPEN) return resolve();
      socket.once("open", resolve);
      socket.once("error", () => reject(new Error("握手失败")));
    });
  rec.send = (raw) => socket.send(raw);
  peers.push(rec);
  return rec;
}

async function waitFrame(rec, type, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = rec.frames.find((f) => f.type === type);
    if (hit) return hit;
    if (Date.now() > deadline)
      assert.fail(`没等到 ${type}（已收到 ${rec.frames.map((f) => f.type).join(",") || "无"}）`);
    await sleep(10);
  }
}

/** 轮询到第 N 帧 theme.state：下行帧可能晚于 /status 的计数落定 */
async function waitStates(rec, count, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hits = themeStatesOf(rec);
    if (hits.length >= count) return hits;
    if (Date.now() > deadline)
      assert.fail(`只等到 ${hits.length} 帧 theme.state，期待 ${count} 帧`);
    await sleep(10);
  }
}

async function handshaked(port, view, opts = {}) {
  const rec = connect(port, opts);
  await rec.waitOpen();
  rec.send(
    JSON.stringify({
      v: ENVELOPE_VERSION,
      seq: 0,
      ts: NOW,
      source: UP,
      type: "session.hello",
      payload: { view, v: ENVELOPE_VERSION },
    }),
  );
  await waitFrame(rec, "session.snapshot");
  return rec;
}

async function status(port) {
  const res = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`);
  assert.equal(res.status, 200);
  return res.json();
}

async function waitStatus(port, pick, what, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const body = await status(port);
    const value = pick(body);
    if (value !== undefined && value !== null && value !== false) return body;
    if (Date.now() > deadline) assert.fail(`状态端点期限内没有「${what}」`);
    await sleep(20);
  }
}

test("真通路：editor 保存主题写进本机覆盖层的 theme 键并广播全体视图；再存一次 rev 递增，迟到连接握手补到最新", async () => {
  // DEC-85 / DEC-88：主题落盘是**本机覆盖层就地改写**，只出 `theme` 一枚键，因此夹具要有一份入库模板当底稿
  const baseText = stringify(exampleConfigObject());
  const { paths, port, logged } = await boot({
    preboot: (p) => writeFileSync(p.configBaseFile, baseText, "utf8"),
  });
  // 前提自证：起网关本身不写本机覆盖层
  assert.equal(existsSync(paths.configLocalFile), false, "网关一起来就建了覆盖层 = 启动副作用");

  const editor = await handshaked(port, "editor");
  const overlay = await handshaked(port, "overlay");
  const ops = await handshaked(port, "ops");
  await waitFrame(ops, "rundown.state");
  for (const [name, rec] of [
    ["editor", editor],
    ["overlay", overlay],
    ["ops", ops],
  ]) {
    const states = await waitStates(rec, 1);
    assert.equal(states.length, 1, `${name} 握手应收到一条 theme.state`);
    assert.equal(states[0].seq, 2, `${name} 的握手主题帧紧接快照`);
    assert.deepEqual(states[0].payload, {
      rev: 0,
      theme: DEFAULT_RESOLVED,
      config: { ...DEFAULT_THEME_CONFIG },
    });
  }
  assert.equal(themeStatesOf(overlay).length, 1);
  assert.equal(themeStatesOf(editor).length, 1);

  editor.send(saveThemeFrame(SAVE_THEME, 1));
  await waitStatus(
    port,
    (b) => (b.hub.counters.themeSaved === 1 ? b.hub.counters : null),
    "首次主题保存计数落定",
  );
  for (const [name, rec] of [
    ["editor", editor],
    ["overlay", overlay],
    ["ops", ops],
  ]) {
    const states = await waitStates(rec, 2);
    assert.equal(states.length, 2, `${name} 应收到握手一条 + 广播一条`);
    assert.deepEqual(
      states.at(-1).payload,
      { rev: 1, theme: SAVED_THEME, config: SAVED_CONFIG },
      `${name} 的广播载荷不是 rev/theme/config`,
    );
  }
  // DEC-112 之后 editor 的握手是四帧（快照、主题、落库、凭据），广播主题排第五；
  // overlay 仍是三帧——两张本机数据面不进观众可见层，这一差值本身就是这条通道的判定。
  assert.deepEqual(
    editor.frames.map((f) => f.seq),
    [1, 2, 3, 4, 5],
    "editor 五帧 seq 必须连续",
  );
  assert.deepEqual(
    editor.frames.map((f) => f.type),
    ["session.snapshot", "theme.state", "storage.state", "secrets.state", "theme.state"],
    "editor 的本地数据面两帧夹在握手主题与广播主题之间",
  );
  assert.deepEqual(
    overlay.frames.map((f) => f.seq),
    [1, 2, 3],
    "overlay 三帧 seq 必须连续（拿不到 storage.state / secrets.state）",
  );
  assert.deepEqual(
    ops.frames.map((f) => f.seq),
    [1, 2, 3, 4, 5, 6],
    "ops 握手多三帧（清单 + 落库 + 凭据），广播随后",
  );
  assert.deepEqual(
    ops.frames.map((f) => f.type),
    [
      "session.snapshot",
      "theme.state",
      "rundown.state",
      "storage.state",
      "secrets.state",
      "theme.state",
    ],
  );
  for (const [name, rec] of [
    ["editor", editor],
    ["overlay", overlay],
  ]) {
    assert.equal(
      rec.frames.some((f) => f.type === "rundown.state"),
      false,
      `${name} 拿到了本机层清单帧`,
    );
  }

  // 盘上：本机覆盖层只含归一化后的 theme 一枚键（纪律①），入库模板一字节都不动
  const onDisk = parse(readFileSync(paths.configLocalFile, "utf8"));
  assert.deepEqual(Object.keys(onDisk), ["theme"], "就地改写把别的键也写进本机覆盖了");
  assert.deepEqual(onDisk.theme, SAVED_CONFIG);
  assert.equal(
    validateOverlayConfig({ ...exampleConfigObject(), theme: onDisk.theme }).ok,
    true,
    "模板与本机覆盖合并后通不过自己的校验",
  );
  assert.equal(
    readFileSync(paths.configBaseFile, "utf8"),
    baseText,
    "主题写入动了入库模板（模板是唯一在表面，不该被本机写通道碰）",
  );

  // 第二次保存：整份替换（overrides 不残留），rev 递增
  editor.send(saveThemeFrame(INK_THEME, 2));
  await waitStatus(
    port,
    (b) => (b.hub.counters.themeSaved === 2 ? b.hub.counters : null),
    "第二次主题保存计数落定",
  );
  for (const rec of [editor, overlay, ops]) {
    const states = await waitStates(rec, 3);
    assert.deepEqual(states.at(-1).payload, {
      rev: 2,
      theme: INK_RESOLVED,
      config: INK_CONFIG,
    });
  }
  const afterSecond = parse(readFileSync(paths.configLocalFile, "utf8"));
  assert.deepEqual(afterSecond.theme, INK_CONFIG, "第二次保存残留了上一次的 overrides");
  assert.deepEqual(Object.keys(afterSecond), ["theme"]);
  assert.equal(
    validateOverlayConfig({ ...exampleConfigObject(), theme: afterSecond.theme }).ok,
    true,
  );

  // 迟到连接的握手：直接补最新主题（不靠环形缓冲），且拉不到本机层清单
  const preview = await handshaked(port, "preview");
  const previewStates = await waitStates(preview, 1);
  assert.equal(previewStates[0].seq, 2);
  assert.deepEqual(previewStates[0].payload, {
    rev: 2,
    theme: INK_RESOLVED,
    config: INK_CONFIG,
  });
  assert.equal(
    preview.frames.some((f) => f.type === "rundown.state"),
    false,
    "overlay 系视图握手拿到了清单帧",
  );

  const finalBody = await status(port);
  const counters = finalBody.hub.counters;
  assert.equal(counters.themeSaved, 2);
  assert.equal(counters.themeRejected, 0);
  assert.equal(counters.themeRejectedOrigin, 0);
  assert.equal(counters.themeStatesSent, 6, "4 次握手 + 2 次广播");
  assert.equal(finalBody.hub.lastError, null);
  assert.equal(finalBody.redaction.leaks, 0, "日志自检出现敏感形态");

  const logText = logged.join("\n");
  assert.equal(logText.includes("主题已写入本机配置"), true, "日志里要有可归因的落盘事件");
  assert.equal(logText.includes("欢迎测试"), false, "主题文案正文进了日志行");
  assert.equal(JSON.stringify(finalBody).includes("欢迎测试"), false, "主题文案正文进了状态端点");
  assert.equal(logged.flatMap((line) => findLeaks(line)).length, 0, "日志行里出现了敏感形态");
});

test("真通路：非法主题被拒 → 发起方收到当前生效状态 + reasonCode + 字段路径，盘不落、别人不收", async () => {
  const { paths, port } = await boot();
  const editor = await handshaked(port, "editor");
  const overlay = await handshaked(port, "overlay");
  await waitStates(editor, 1);
  await waitStates(overlay, 1);
  assert.equal(existsSync(paths.configLocalFile), false);
  const overlayBefore = overlay.frames.length;

  editor.send(saveThemeFrame(BAD_THEME, 1));
  const acked = await waitStates(editor, 2);
  const ack = acked.at(-1);
  // DEC-112 起 editor 握手是四帧，被拒回执因此排到 5；序号本身不是断言的重点，
  // 「回执用连接内递增序号、不复用请求 seq」才是——所以这里连帧序一起钉住。
  assert.equal(ack.seq, 5, "回执沿用连接内递增序号（快照 1、握手主题 2、落库 3、凭据 4、回执 5）");
  assert.deepEqual(
    editor.frames.map((f) => f.type),
    ["session.snapshot", "theme.state", "storage.state", "secrets.state", "theme.state"],
    "被拒的保存不产生第六帧：拒绝回执之后连接上再无新帧",
  );
  assert.equal(ack.payload.rev, 0, "被拒后 rev 不该前进");
  assert.deepEqual(ack.payload.theme, DEFAULT_RESOLVED, "回执必须带当前生效的解析主题");
  assert.deepEqual(ack.payload.config, { ...DEFAULT_THEME_CONFIG });
  assert.equal(ack.payload.reasonCode, "invalid-theme");
  assert.equal(Array.isArray(ack.payload.issues), true);
  assert.equal(
    ack.payload.issues.some((i) => i.path === "theme.overrides.colors.primary"),
    true,
    "回执缺字段路径 = 编辑器没法把错误落到具体控件上",
  );
  assert.deepEqual(Object.keys(ack.payload.issues[0]).sort(), ["message", "path"]);

  await waitStatus(
    port,
    (b) => (b.hub.counters.themeRejected === 1 ? b.hub.counters : null),
    "非法主题拒绝计数落定",
  );
  assert.equal(existsSync(paths.configLocalFile), false, "被拒的主题写盘了");
  await sleep(60);
  assert.equal(overlay.frames.length, overlayBefore, "被拒的保存广播给了别的视图");
  assert.equal(themeStatesOf(overlay).length, 1);

  const body = await status(port);
  assert.equal(body.hub.counters.themeSaved, 0);
  assert.equal(body.hub.counters.themeStatesSent, 3, "两次握手 + 一帧单播回执");
  assert.equal(body.hub.lastError.code, "theme-invalid-theme");
  assert.equal(body.hub.lastError.detail.includes("theme.overrides.colors.primary"), true);
  assert.equal(editor.closed, null, "帧级拒不得断线");
});

test("真通路：在盘配置读不动（坏 JSON）时拒绝覆盖，回执 config-invalid 且 issues 为空", async () => {
  const broken = "{ broken";
  const { paths, port } = await boot({
    preboot: (p) => writeFileSync(p.configBaseFile, broken, "utf8"),
  });
  const editor = await handshaked(port, "editor");
  const initial = await waitStates(editor, 1);
  assert.equal(initial[0].payload.rev, 0, "坏配置起网关仍按默认主题服务");

  editor.send(saveThemeFrame(SAVE_THEME, 1));
  const acked = await waitStates(editor, 2);
  const ack = acked.at(-1);
  assert.equal(ack.payload.reasonCode, "config-invalid");
  assert.deepEqual(ack.payload.issues, [], "读不动的配置没有字段级问题可报");
  assert.equal(ack.payload.rev, 0);
  assert.deepEqual(ack.payload.theme, DEFAULT_RESOLVED);
  assert.equal(
    readFileSync(paths.configBaseFile, "utf8"),
    broken,
    "主题保存把读不动的配置覆盖掉了",
  );

  const body = await status(port);
  assert.equal(body.hub.counters.themeRejected, 1);
  assert.equal(body.hub.counters.themeSaved, 0);
  assert.equal(body.hub.lastError.code, "theme-config-invalid");
});

test("真通路：在盘配置字段非法时拒绝覆盖，回执 config-invalid 且带字段级 issues", async () => {
  const brokenDoc = '{"room":{}}';
  const { paths, port } = await boot({
    preboot: (p) => writeFileSync(p.configBaseFile, brokenDoc, "utf8"),
  });
  const editor = await handshaked(port, "editor");
  await waitStates(editor, 1);

  editor.send(saveThemeFrame(SAVE_THEME, 1));
  const acked = await waitStates(editor, 2);
  const ack = acked.at(-1);
  assert.equal(ack.payload.reasonCode, "config-invalid");
  assert.equal(Array.isArray(ack.payload.issues), true);
  assert.equal(ack.payload.issues.length > 0, true, "字段非法的配置要回字段路径");
  assert.equal(
    ack.payload.issues.some((i) => i.path === "room.idRef"),
    true,
  );
  assert.equal(ack.payload.rev, 0);
  assert.equal(
    readFileSync(paths.configBaseFile, "utf8"),
    brokenDoc,
    "主题保存覆盖了字段非法的配置",
  );

  const body = await status(port);
  assert.equal(body.hub.counters.themeRejected, 1);
  assert.equal(body.hub.counters.themeSaved, 0);
  assert.equal(body.hub.lastError.code, "theme-config-invalid");
  assert.equal(body.hub.lastError.detail.includes("room.idRef"), true);
});

test("真通路：跨源连接写不动配置（握手照常补主题）；同源对照臂同一条帧必须写得进盘", async () => {
  // 主题写盘要先读得到入库模板（本机覆盖层只写 theme 一枚键，合不出可校验的整份配置）
  const { paths, port } = await boot({
    preboot: (p) => writeFileSync(p.configBaseFile, stringify(exampleConfigObject()), "utf8"),
  });
  const selfOrigin = gatewayConfigOrigin(port);
  assert.equal(configWriteAllowed(FOREIGN_ORIGIN, configWriteOrigins(port)), false, "反例形制失效");
  assert.equal(configWriteAllowed(selfOrigin, configWriteOrigins(port)), true, "对照臂形制失效");

  const foreign = await handshaked(port, "editor", { headers: { Origin: FOREIGN_ORIGIN } });
  await waitStates(foreign, 1); // 来源门槛只管写：握手照样补发当前主题
  foreign.send(saveThemeFrame(SAVE_THEME, 1));
  await waitStatus(
    port,
    (b) => (b.hub.counters.themeRejectedOrigin === 1 ? b.hub.counters : null),
    "跨源主题保存被来源门槛拦下",
  );
  const afterReject = await status(port);
  assert.equal(afterReject.hub.counters.themeSaved, 0);
  assert.equal(afterReject.hub.counters.themeRejected, 0, "来源拒串进了形状拒的计数");
  assert.equal(afterReject.hub.counters.themeStatesSent, 1, "只有握手那一条");
  assert.equal(existsSync(paths.configLocalFile), false, "跨源居然写得出本机覆盖层");
  await sleep(60);
  assert.equal(themeStatesOf(foreign).length, 1, "被来源拒还回了主题状态帧");
  assert.equal(foreign.closed, null, "帧级拒不得断线");

  // 对照臂：同源（网关自托管源）同一条帧必须写得上（view 相同会替换掉跨源那条连接）
  const local = await handshaked(port, "editor", { headers: { Origin: selfOrigin } });
  await waitStates(local, 1);
  local.send(saveThemeFrame(SAVE_THEME, 1));
  const saved = await waitStatus(
    port,
    (b) => (b.hub.counters.themeSaved === 1 ? b.hub.counters : null),
    "同源同一条保存必须写得上",
  );
  assert.equal(saved.hub.counters.themeRejectedOrigin, 1, "同源保存不该再计来源拒");
  const localStates = await waitStates(local, 2);
  assert.deepEqual(localStates.at(-1).payload, {
    rev: 1,
    theme: SAVED_THEME,
    config: SAVED_CONFIG,
  });
  const onDisk = parse(readFileSync(paths.configLocalFile, "utf8"));
  assert.deepEqual(
    onDisk.theme,
    SAVED_CONFIG,
    "跨源被拒、同源成功：盘上应是同源那一次的归一化配置",
  );
  assert.deepEqual(Object.keys(onDisk), ["theme"], "本机覆盖层写进了 theme 之外的键");
  assert.equal(
    validateOverlayConfig({ ...exampleConfigObject(), theme: onDisk.theme }).ok,
    true,
    "跨源被拒 + 同源成功后，合并结果过不了校验",
  );
});

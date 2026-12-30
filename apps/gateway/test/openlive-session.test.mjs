/**
 * 官方通道会话循环的移植验收（DEC-110；判据出处 T-3.3 / T-3.4 / T-3.5 / T-3.6 / REQ-24 / REQ-26）
 *
 * 本文件只跑**离线**会话：HTTP 走注入的假传输，wss 走注入的假拨号器，时间走 `ManualScheduler`。
 * 这是 DEC-108 验收①（零外网跑通）在官方通道这一路的落地形制。臂的形状照 Go 侧
 * `internal/openlive/session_test.go` 的判据，不按 Node 习惯重写。四条刻意保留的形状：
 *   1. **未配置门带对照臂**：先证「配齐了确实会发 HTTP、确实会拨号」，再证缺配置时一次都不发；
 *      只留后一条的话，夹具坏掉也能假绿（同 `openlive-protocol.test.mjs` 的护栏臂纪律）。
 *   2. **connected 相只由 AUTH_REPLY（op=8 code=0）给**（用户裁决 2）：专有一臂证
 *      「拨号成功 + 收到别的帧」仍停在 degraded——这是「连上了但一直没弹幕」唯一的机检形态。
 *   3. **退避时长用中值抖动钉死**：`rand: () => 0.5` 让 `jitter` 成恒等函数，
 *      于是「第 2 轮在第 2000ms、第 3 轮在第 6000ms」可按毫秒断言，而不是断「迟早会连上」。
 *   4. **计数在下一枚发布的状态上核**：`publish()` 仍然只在相变时发（与 Go 同形制），所以心跳计数
 *      一律在随后的那次发布上断言，字节级证据（`conn.sent`）另断一次。
 *      DEC-113 改的是**读取面**：`lastStatus()` 改为按读重建，所以「刚发生的计数在没相变时读不读得到」
 *      的答案从「读不到」变成「读得到」——正面判据在 ⑦ 那一节，别把它当回归。
 *
 * 夹具里的 app_id / 身份码 / 房号一律是明显假的形制（`TEST-`、`42`、五位房号），
 * 六位以上数字都写数字分隔符，避免撞 `room-id-literal`（REQ-1 / AC-A-01 的扫描面含测试源码）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CMD_DM,
  CMD_DM_MIRROR,
  CMD_GIFT,
  CMD_INTERACTION_END,
  CMD_LIVE_END,
  CMD_LIVE_START,
  CMD_LOTTERY,
  EventStore,
  ManualScheduler,
  OPEN_DEFAULTS,
  OPEN_REASON,
  OPEN_REASON_CODES,
  OP_AUTH_FAILED,
  OP_AUTH_REPLY,
  OP_HEARTBEAT_REPLY,
  OP_MESSAGE,
  OP_USER_DISCONNECT,
  OpenPlatformSource,
  PATH_END,
  PATH_HEARTBEAT,
  PATH_START,
  authFrame,
  defaultPersistConfig,
  encodeFrame,
  heartbeatFrame,
} from "../../../dist/gateway-node/index.js";

const FIXED_NOW = 1_700_000_000_000;

/** 字段齐备、明显是测试用的凭据（原文不入库、不外显；本文件验的是门槛与时间线） */
const CRED = Object.freeze({
  ref: "default",
  accessKeyId: "ak-test",
  accessKeySecret: "sk-test",
  authCode: "TEST-CODE",
  appId: 42,
  appIdState: "present",
  entryExists: true,
});

/* -------------------------------- 夹具 -------------------------------- */

/** 官方信封的包法（`post()` 只认带数字 code 的信封，夹具必须按线上形制给） */
const envelope = (data, code = 0) => ({
  status: 200,
  body: Buffer.from(JSON.stringify({ code, message: "", request_id: "r-test", data })),
});

const LINKS = ["wss://a.example/p", "wss://b.example/p"];

const startPayload = (gameId) => ({
  game_info: { game_id: gameId },
  websocket_info: { auth_body: `AUTH-${gameId}`, wss_link: LINKS },
  anchor_info: { room_id: 12345, uid: 678, open_id: "open-1" },
});

const authReply = (code = 0) =>
  encodeFrame(OP_AUTH_REPLY, JSON.stringify({ code, message: "", data: {} }));
const message = (cmd, data) => encodeFrame(OP_MESSAGE, JSON.stringify({ cmd, data }));

/**
 * 下行弹幕夹具的形制按**一手实现**写（DEC-113）：官方长链的正文键是 `msg`，
 * 头像是 `uface`（blivedm `models/open_live.py` 的 `DanmakuMessage.from_command`）。
 * 上一版这里写成 `text` / `face`（主站非官方那路的键），于是会话臂一直在替一个
 * 线上不存在的形制背书——映射读什么键这件事被夹具自己坐实成了错的形状，用例全绿而真包映射不出。
 * 旧键回落仍由 `openlive-protocol.test.mjs` 的专门臂钉住。
 */
const DM = { open_id: "OPEN-UID-1", uid: 999, uname: "观众甲", msg_id: "m-1", msg: "第一条" };

/** 微任务排空：假传输与假拨号都是 async，运行体每段跳转都要靠这里落定 */
async function settle(turns = 16) {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const CTX = (h) => ({
  roomRef: "primary",
  codeRef: "host",
  seed: 1,
  enhancer: { enabled: false, ackRisk: false },
  now: () => h.wall,
});

function harness(opts = {}) {
  const scheduler = new ManualScheduler();
  let startSeq = 0;
  const h = {
    scheduler,
    wall: FIXED_NOW,
    requests: [],
    logs: [],
    /** 拨号尝试（含失败的），用来念「轮转取哪一枚地址」 */
    dials: [],
    conns: [],
    statuses: [],
    events: [],
    cred: opts.cred ?? CRED,
    /** 非 null 即 `dialer` 抛它（模拟 TCP/TLS/升级层失败） */
    dialFail: null,
    routes: {
      [PATH_START]: () => {
        startSeq += 1;
        return envelope(startPayload(`g-${startSeq}`));
      },
      [PATH_HEARTBEAT]: () => envelope({}),
      [PATH_END]: () => envelope({}),
    },
  };
  const sender = async ({ url, body }) => {
    const path = new URL(url).pathname;
    h.requests.push({ path, body: JSON.parse(String(body)), url });
    const route = h.routes[path];
    if (route === undefined) throw new Error(`openlive 夹具没配 ${path} 的回执`);
    return route();
  };
  const dialer = async (url, handlers) => {
    h.dials.push(url);
    if (h.dialFail !== null) throw h.dialFail;
    const conn = {
      url,
      handlers,
      sent: [],
      closed: false,
      closes: [],
      send(data) {
        conn.sent.push(data);
      },
      close(code, reason) {
        if (conn.closed) return;
        conn.closed = true;
        conn.closes.push({ code: code ?? 1000, reason: reason ?? "" });
        // 真实 `ws` 客户端 close() 之后必发 close 事件；假件不发的话
        // `stop()` 里「等循环真退出」那一步就永远等不到（写这条时先撞过一次挂死）。
        conn.handlers.onClose({ code: code ?? 1000, reason: reason ?? "" });
      },
    };
    h.conns.push(conn);
    return conn;
  };
  const source = new OpenPlatformSource({
    scheduler,
    sender,
    dialer,
    now: () => h.wall,
    // 抖动取中值 ⇒ jitter 恒等，退避毫秒数可直接断言（文件头纪律 3）
    rand: () => 0.5,
    credentials: () => h.cred,
    log: (level, msg, fields) => h.logs.push({ level, msg, fields }),
    ...(opts.open ?? {}),
  });
  source.onStatus((s) => h.statuses.push(s));
  source.onEvent((e) => h.events.push(e));
  h.source = source;
  h.last = () => h.statuses[h.statuses.length - 1];
  h.reqs = (path) => h.requests.filter((r) => r.path === path);
  h.conn = (i = 0) => h.conns[i];
  h.started = async () => {
    await source.start(CTX(h));
    await settle();
    return h;
  };
  h.tick = async (ms) => {
    h.wall += ms;
    scheduler.advance(ms);
    await settle();
    return h;
  };
  h.push = async (...frames) => {
    const conn = h.conns[h.conns.length - 1];
    for (const frame of frames) conn.handlers.onMessage(frame);
    await settle();
    return h;
  };
  return h;
}

/** 心跳臂档位：两枚心跳各 1s / 2s，idle 与认证窗口放到远大于全场，避免抢先判死 */
const HB = {
  linkHeartbeatMs: 1_000,
  projectHeartbeatMs: 2_000,
  authReplyMs: 100_000,
  idleTimeoutMs: 100_000,
  heartbeatLimitMs: 60_000,
  backoffMinMs: 1_000,
  backoffMaxMs: 8_000,
};

/** 等定时器臂档位：认证窗口与退避都缩到毫秒级，`tick` 就能精确点着 */
const FAST = {
  linkHeartbeatMs: 1_000,
  projectHeartbeatMs: 2_000,
  authReplyMs: 900,
  idleTimeoutMs: 5_000,
  heartbeatLimitMs: 40_000,
  backoffMinMs: 1_000,
  backoffMaxMs: 8_000,
};

/* ------------------------- ① 就绪门槛（T-3.6） ------------------------- */

test("未配置门：三道门各自的码，且一次 HTTP 与一次拨号都不发（对照臂在前）", async () => {
  // 对照臂：配齐的夹具确实会发 start、确实会拨号——否则下面的 0 命中毫无意义
  const ok = harness();
  await ok.started();
  assert.equal(ok.reqs(PATH_START).length, 1, "夹具坏了的话，未配置臂会全部假绿");
  assert.equal(ok.conns.length, 1);

  const cases = [
    {
      name: "access_key/secret 缺位",
      cred: { ...CRED, accessKeyId: "", accessKeySecret: "" },
      reason: OPEN_REASON.credUnset,
      available: false,
    },
    {
      name: "app_id 缺位（2026-12-27 的现网归因就在这档）",
      cred: { ...CRED, appId: 0, appIdState: "missing" },
      reason: OPEN_REASON.appIDUnset,
      available: false,
    },
    {
      name: "主播身份码缺位（开播期填一次，缺它不压 available）",
      cred: { ...CRED, authCode: "" },
      reason: OPEN_REASON.authCodeUnset,
      available: true,
    },
  ];
  for (const one of cases) {
    const h = harness({ cred: one.cred });
    await h.started();
    assert.equal(h.statuses.length, 1, `${one.name}：只该发一条状态`);
    assert.equal(h.last().state, "unconfigured", one.name);
    assert.equal(h.last().reasonCode, one.reason, one.name);
    assert.equal(h.last().degraded, false, one.name);
    assert.equal(h.source.available, one.available, one.name);
    assert.equal(h.source.running, true, "start 之后循环位在 running，只是没出网");
    assert.equal(h.requests.length, 0, one.name);
    assert.equal(h.dials.length, 0, one.name);
    assert.equal(h.scheduler.pending(), 0, "未配置时不留定时器（否则会吊住进程退出）");
    assert.equal("startCode" in h.last(), false, one.name);
    assert.equal("reinitPeriod" in h.last(), false, one.name);
    assert.equal(h.last().links, 0, one.name);
  }
});

/* --------------------- ② 连上、认证、出事件（裁决 2） --------------------- */

test("一轮完整会话：AUTH 原样上行、connected 只由 op=8 给、弹幕落事件与计数", async () => {
  const h = harness({ open: FAST });
  await h.started();

  assert.deepEqual(h.reqs(PATH_START)[0].body, { code: "TEST-CODE", app_id: 42 });
  assert.match(h.reqs(PATH_START)[0].url, /^https:\/\/live-open\.biliapi\.com\/v2\/app\/start$/);

  const conn = h.conn();
  assert.equal(conn.url, LINKS[0], "首轮取 links[0]");
  assert.equal(conn.sent.length, 1, "运行体只写 AUTH 一次");
  assert.deepEqual(conn.sent[0], authFrame("AUTH-g-1"), "auth_body 原样上行，不解析不改写");
  assert.equal(h.last().state, "degraded", "拨通 ≠ 连上");
  assert.equal(h.last().reasonCode, OPEN_REASON.connecting);
  assert.equal(h.source.available, true);
  // 状态面是**发布那一刻**的快照：open-connecting 由 start() 发，那时还没拨号
  assert.equal(h.last().openConns, 0);
  assert.equal(h.source.openConns, 1, "在途连接要记账（T-3.5 的泄漏可见性靠它）");
  assert.equal(h.last().room, "missing", "start 还没回来 ⇒ 房间号只能念 missing，不猜");
  assert.equal(h.last().credential, "default", "条目名可外显，运营要靠它核对配了哪条");

  // 收到非 AUTH 帧不足以进 connected
  await h.push(encodeFrame(OP_HEARTBEAT_REPLY, "1"));
  assert.equal(h.last().state, "degraded", "op=3 不含放行语义，不能算连上");

  await h.push(authReply(0));
  assert.equal(h.last().state, "connected");
  assert.equal(h.last().reasonCode, OPEN_REASON.linkUp);
  assert.equal(h.last().degraded, false);
  assert.equal(h.last().room, "set(len=5)", "房间号只念脱敏形制（REQ-34）");
  assert.equal(h.last().openConns, 1, "connected 是运行期发布的，快照里看得见在途连接");

  await h.push(message(CMD_DM, DM));
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, "chat.raw");
  assert.equal(h.events[0].source, "open");
  assert.equal(h.events[0].seq, 1);
  assert.equal(h.events[0].payload.origin, "open", "合规标记必须落在事件上（REQ-16）");
  assert.equal(h.events[0].payload.text, "第一条");
  const st = h.last();
  assert.equal(st.frames, 2, "connected 那条只念到 AUTH 回执为止的帧数（发布是快照）");
  assert.equal(st.events, 0, "同上：事件计数要随下一枚发布才外显");
  await h.tick(FAST.idleTimeoutMs); // idle 触发一次发布，把三条计数带上来
  const after = h.last();
  assert.equal(after.reasonCode, OPEN_REASON.readTimeout);
  assert.equal(after.frames, 3, "每收到一条 WS 消息计一帧（含不含事件的那两帧）");
  assert.equal(after.packets, 1, "op=5 的正文包数");
  assert.equal(after.events, 1);
  assert.equal("lastEventTs" in after, true, "有事件后要能念出最后事件时刻");
  assert.equal(
    after.linkHBs,
    conn.sent.filter((b) => b.equals(heartbeatFrame())).length,
    "连接心跳计数要等于真写出去的字节数",
  );
  assert.equal(conn.sent.length, 1 + after.linkHBs, "运行体的上行只有 AUTH 与心跳两种");
});

test("AUTH 回执被拒与认证窗口到期都停在 open-auth-rejected，且都退避重连", async () => {
  // 回执到了但 code 非 0
  const rejected = harness({ open: FAST });
  await rejected.started();
  await rejected.push(authReply(10_001));
  assert.equal(rejected.last().state, "degraded");
  assert.equal(rejected.last().reasonCode, OPEN_REASON.authRejected);
  assert.equal(rejected.events.length, 0, "没放行的会话不许出事件");
  assert.deepEqual(rejected.conn().closes, [{ code: 1_001, reason: "round-end" }]);
  await rejected.tick(1_999);
  assert.equal(rejected.conns.length, 1, "退避没到就不许重拨");
  await rejected.tick(1);
  assert.equal(rejected.conns.length, 2);

  // 窗口内一声不响（用户裁决 3 点名要能看见的那一档）
  const silent = harness({ open: FAST });
  await silent.started();
  assert.equal(silent.last().reasonCode, OPEN_REASON.connecting);
  await silent.tick(FAST.authReplyMs);
  assert.equal(silent.last().reasonCode, OPEN_REASON.authRejected);
  assert.equal(silent.conn().closed, true, "等不到回执就关连接，不留半开链路");
});

test("op=10（认证服务异常）与 op=6（USER_DISCONNECT）各归各码，后者之后退避复位", async () => {
  const failed = harness({ open: FAST });
  await failed.started();
  await failed.push(encodeFrame(OP_AUTH_FAILED, "{}"));
  assert.equal(failed.last().reasonCode, OPEN_REASON.authRejected);
  assert.equal(failed.conn().sent.length, 1, "AUTH 只发过一次");

  const kicked = harness({ open: FAST });
  await kicked.started();
  await kicked.push(authReply(0));
  assert.equal(kicked.last().state, "connected");
  await kicked.push(encodeFrame(OP_USER_DISCONNECT, "{}"));
  assert.equal(kicked.last().reasonCode, OPEN_REASON.serverDisconnect);
  // 已认证过的轮失败 ⇒ 判为链路抖动，退避复位到 floor（不是继续翻倍）
  await kicked.tick(FAST.backoffMinMs - 1);
  assert.equal(kicked.conns.length, 1);
  await kicked.tick(1);
  assert.equal(kicked.conns.length, 2);
});

/* --------------------------- ③ 停手与退避 --------------------------- */

test("start 回 7007 ⇒ 停手：不重试、不再发一次 start，并念 error 级日志", async () => {
  const h = harness();
  h.routes[PATH_START] = () => envelope(null, 7_007);
  await h.started();
  assert.equal(h.last().state, "disconnected", "停手是终态，不是 degraded");
  assert.equal(h.last().reasonCode, OPEN_REASON.authCodeExpired);
  assert.equal(h.last().startCode, 7_007, "运营要靠码值自证是哪一类拒绝");
  const logged = h.logs.filter((l) => l.msg.includes("停手"));
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, "error");
  assert.equal(logged[0].fields.reasonCode, OPEN_REASON.authCodeExpired);
  // 十分钟过去也不该再打一次：每次都是签好名的真实请求，烧的是 start 配额
  await h.tick(10 * 60 * 1_000);
  assert.equal(h.reqs(PATH_START).length, 1);
  assert.equal(h.dials.length, 0);
  assert.equal(h.scheduler.pending(), 0, "停手后不留定时器");
  // 与 Go 同形制：停手只让循环退出，`running` 位由 Stop() 交回（Go 也只在 Stop 里置 false）。
  // 终态的证据是那条 disconnected 状态与 0 枚待办定时器，不是这枚标志位。
  assert.equal(h.source.running, true, "停手≠已收尾：还要等 stop() 发 end");
  assert.equal(h.statuses.length, 2, "degraded(open-connecting) + disconnected(停手)，不多不少");
  await h.source.stop();
  await settle();
  assert.equal(h.reqs(PATH_START).length, 1, "停手后 stop 也不会补打 start");
  assert.equal(h.reqs(PATH_END).length, 0, "没建成场次 ⇒ 没有 game_id 可交回，不发 end");
});

test("业务码、签名层码、传输层失败三档分流（状态面只在有码时念 startCode）", async () => {
  const denied = harness();
  denied.routes[PATH_START] = () => envelope(null, 4_004);
  await denied.started();
  assert.equal(denied.last().reasonCode, OPEN_REASON.startDenied);
  assert.equal(denied.last().startCode, 4_004);

  const sig = harness();
  sig.routes[PATH_START] = () => envelope(null, 4006);
  await sig.started();
  assert.equal(sig.last().reasonCode, OPEN_REASON.signatureLayer, "签名层问题不是用户的配置问题");
  assert.equal(sig.last().startCode, 4006);

  const broken = harness();
  broken.routes[PATH_START] = () => {
    throw new Error("ECONNRESET");
  };
  await broken.started();
  assert.equal(broken.last().reasonCode, OPEN_REASON.startInvalid);
  assert.equal("startCode" in broken.last(), false, "没拿到码就别念出一个 0 冒充有码");
});

test("拨号连续失败：退避 floor→2×→4×→封顶，reinit_period 用满才重新 start，地址按轮转", async () => {
  const h = harness({ open: FAST });
  h.dialFail = new Error("socket hang up");
  await h.started();
  assert.deepEqual(h.dials, [LINKS[0]]);
  assert.equal(h.conns.length, 0);
  assert.equal(h.last().reasonCode, OPEN_REASON.dialFailed);

  await h.tick(FAST.backoffMinMs * 2 - 1);
  assert.equal(h.dials.length, 1, "第 2 轮要等 2×floor");
  await h.tick(1);
  assert.deepEqual(h.dials, [LINKS[0], LINKS[1]], "轮转而非随机");
  assert.equal(h.reqs(PATH_START).length, 1, "一个场次供 reinit_period 轮复用（官方侧有频控）");

  await h.tick(FAST.backoffMinMs * 4 - 1);
  await h.tick(1);
  assert.deepEqual(h.dials, [LINKS[0], LINKS[1], LINKS[0]]);
  assert.equal(h.reqs(PATH_START).length, 1, "第 3 轮仍在 reinit_period=max(3,len) 内");

  await h.tick(FAST.backoffMaxMs);
  assert.equal(h.reqs(PATH_START).length, 2, "轮数用满 ⇒ 重新开项目拿新 auth_body");
  assert.deepEqual(h.dials[3], LINKS[0], "新场次从第一枚地址重新开始轮转");
  assert.equal(h.last().reasonCode, OPEN_REASON.dialFailed, "退避到顶也只是变慢，不停手");
  assert.equal(h.source.running, true);
  assert.equal(
    h.statuses.every((s) => s.state === "degraded"),
    true,
    "从没连上 ⇒ 一路 degraded",
  );
});

/* ------------------------- ④ 收尾与停推信号 ------------------------- */

test("stop() 收尾：disconnected/open-source-stopped、关连接、发 end、迟到帧静音", async () => {
  const h = harness({ open: FAST });
  await h.started();
  await h.push(authReply(0));
  await h.push(message(CMD_DM, DM));
  const before = h.statuses.length;
  const conn = h.conn();

  await h.source.stop();
  await settle();
  assert.equal(h.source.running, false);
  assert.equal(h.last().state, "disconnected");
  assert.equal(h.last().reasonCode, OPEN_REASON.sourceStopped);
  assert.equal(conn.closed, true, "socket 要交回去");
  assert.deepEqual(conn.closes, [{ code: 1_001, reason: "gateway-stop" }]);
  assert.deepEqual(
    h.reqs(PATH_END).map((r) => r.body),
    [{ app_id: 42, game_id: "g-1" }],
  );
  assert.equal(h.scheduler.pending(), 0, "stop 之后不留定时器");
  assert.equal(h.source.openConns, 0, "账要交平，否则 T-3.5 的预算闸会被自己吃掉");
  // 终态快照念的是 1：Go 的 Stop 也是「先建状态再等退出」（`internal/openlive/source.go:457`），
  // 所以这是**两侧一致的形状**，不是移植缺陷。发布的是那一刻的快照。
  assert.equal(h.last().openConns, 1, "发布序与 Go 对齐（改动它要连 Go 侧一起改，本批不动）");

  // 迟到帧静音：stop 之后再收到包，不改状态面也不出事件
  conn.handlers.onMessage(message(CMD_DM, { ...DM, msg_id: "m-late", msg: "迟到" }));
  await settle();
  assert.equal(h.statuses.length, before + 1, "只该有 stop 那一条终态");
  assert.equal(h.events.length, 1);

  // 幂等重启（接口约定：已在跑等价于先 stop 再 start）
  await h.source.start(CTX(h));
  await settle();
  assert.equal(h.reqs(PATH_START).length, 2, "再 start 开新场次");
  assert.equal(h.conns.length, 2);
  assert.equal(h.last().reasonCode, OPEN_REASON.connecting);
  await h.source.stop();
  await settle();
  assert.deepEqual(
    h.reqs(PATH_END).map((r) => r.body.game_id),
    ["g-1", "g-2"],
  );
});

test("INTERACTION_END 三档：本场次重开、别场次只计数、缺 game_id 另记一笔", async () => {
  const mine = harness({ open: FAST });
  await mine.started();
  await mine.push(authReply(0));
  await mine.push(message(CMD_INTERACTION_END, { game_id: "g-1" }));
  assert.equal(mine.last().reasonCode, OPEN_REASON.interactionEnd);
  assert.equal(mine.conn().closed, true);
  // 计划内更替：已认证 ⇒ 退避复位 floor；场次已作废 ⇒ 下一轮必须重新 start
  await mine.tick(FAST.backoffMinMs);
  assert.equal(mine.conns.length, 2);
  assert.equal(mine.reqs(PATH_START).length, 2);
  assert.deepEqual(mine.conn(1).sent[0], authFrame("AUTH-g-2"), "新一场用新 auth_body");

  const stale = harness({ open: FAST });
  await stale.started();
  await stale.push(authReply(0));
  await stale.push(message(CMD_INTERACTION_END, { game_id: "other-game" }));
  assert.equal(stale.conns.length, 1, "别人的场次不能让我重开（会抢另一场的推送）");
  assert.equal(stale.reqs(PATH_START).length, 1);
  // 归因要下一枚发布才看得见：用 idle 触发一次发布
  await stale.tick(FAST.idleTimeoutMs);
  assert.equal(stale.last().control, 1);
  assert.equal(stale.last().staleEnds, 1);
  assert.equal(stale.last().endNoGame, 0, "两档归因成对出现，缺一档就是键没落");

  const noGame = harness({ open: FAST });
  await noGame.started();
  await noGame.push(authReply(0));
  await noGame.push(message(CMD_INTERACTION_END, {}));
  assert.equal(noGame.conns.length, 1, "无归因的信号不触发重开动作");
  await noGame.tick(FAST.idleTimeoutMs);
  assert.equal(noGame.last().endNoGame, 1);
});

/* ----------------------------- ⑤ 双心跳 ----------------------------- */

test("两枚心跳各走各的表，计数在下一枚发布的状态上可见（WS 心跳写字节，项目心跳写 HTTP）", async () => {
  const h = harness({ open: HB });
  await h.started();
  await h.push(authReply(0));
  const conn = h.conn();
  const written = conn.sent.length;

  await h.tick(HB.linkHeartbeatMs);
  assert.deepEqual(conn.sent[written], heartbeatFrame(), "WS 心跳正文是 {}");
  assert.equal(h.reqs(PATH_HEARTBEAT).length, 0, "连接心跳不能替项目心跳发 HTTP");

  await h.tick(HB.projectHeartbeatMs);
  assert.deepEqual(
    h.reqs(PATH_HEARTBEAT).map((r) => r.body),
    [{ game_id: "g-1" }],
  );

  // 单次项目心跳失败不判死（还有关场死线兜着）
  h.routes[PATH_HEARTBEAT] = () => envelope(null, 5_000);
  await h.tick(HB.projectHeartbeatMs);
  assert.equal(h.conns.length, 1, "一次 5xx 不该重连");
  assert.equal(h.last().state, "connected");

  // 7000 / 7003 = 场次已被服务端收走 ⇒ 作废场次并重新 start
  h.routes[PATH_HEARTBEAT] = () => envelope(null, 7_000);
  await h.tick(HB.projectHeartbeatMs);
  assert.equal(h.last().reasonCode, OPEN_REASON.sessionGone);
  const st = h.last();
  assert.equal(st.heartbeats, 1, "成功与失败分两枚计数：合并就看不出「在发但每次都失败」");
  assert.equal(st.hbFails, 2, "5000 与 7000 各计一次失败");
  const hbBytes = conn.sent.filter((b) => b.equals(heartbeatFrame())).length;
  assert.equal(st.linkHBs, hbBytes, "连接心跳计数要等于真写出去的字节数");
  await h.tick(HB.backoffMinMs);
  assert.equal(h.reqs(PATH_START).length, 2);
  assert.equal(h.conn(1).url, LINKS[0], "dropSession 后轮转下标归零");
});

test("未发心跳时长越过服务端关场死线 ⇒ 主动收场重开（T-3.4 的 180s 自证）", async () => {
  const h = harness({
    open: {
      ...HB,
      // 项目心跳刻意慢于死线：模拟「本机以为在发、服务端已把场收了」
      projectHeartbeatMs: 20_000,
      heartbeatLimitMs: 4_000,
    },
  });
  await h.started();
  await h.push(authReply(0));
  assert.equal(h.last().state, "connected");
  assert.equal(h.reqs(PATH_HEARTBEAT).length, 0);
  // 死线检查节拍 = heartbeatLimit/4
  await h.tick(3_000);
  assert.equal(h.last().state, "connected", "死线未过就不该动");
  await h.tick(1_001);
  assert.equal(h.last().reasonCode, OPEN_REASON.heartbeatOverdue);
  assert.equal(h.last().heartbeatAgeMs >= 4_000, true, "「未发心跳时长」要念得出越线这件事");
  assert.equal(h.conn().closed, true);
  await h.tick(HB.backoffMinMs);
  assert.equal(h.reqs(PATH_START).length, 2, "死线过后必须换一场新的");
});

/* --------------------------- ⑥ 预算与状态面 --------------------------- */

test("连接预算推导（T-3.5）：状态面念的是**可用**数，预留吃满时退化成一枚", () => {
  const plain = harness().source.lastStatus();
  assert.equal(plain.connBudget, OPEN_DEFAULTS.maxConnections - OPEN_DEFAULTS.reservedForReconnect);
  const tight = harness({
    open: { maxConnections: 4, reserveForReconnect: 1 },
  }).source.lastStatus();
  assert.equal(tight.connBudget, 3);
  // reserve >= budget ⇒ 那是配置错误而不是策略：退化成只留 1 枚可用
  const greedy = harness({
    open: { maxConnections: 1, reserveForReconnect: 5 },
  }).source.lastStatus();
  assert.equal(greedy.connBudget, 1);
});

test("预算闸本身：用满即拒并计数外显（串行循环运行期到不了这枚闸，只能白盒驱动）", async () => {
  // 缺省档位：maxConnections 5 − reserve 2 ⇒ 可用 3。会话循环是串行的，一轮只占一枚，
  // 且 `runRound` 的 finally 一定交回 ⇒ 现网形制下 openConns 永远到不了 3，这枚闸只能白盒咬。
  const h = harness({ open: FAST });
  await h.started();
  const src = h.source;
  assert.equal(src.lastStatus().connBudget, 3);
  assert.equal(src.acquireConn(), true, "第 2 枚（在途的那枚 + 这一枚）");
  assert.equal(src.acquireConn(), true, "第 3 枚刚好用满");
  assert.equal(src.acquireConn(), false, "用满即拒，不再拨");
  // 本行原本是：`assert.equal("budgetDrops" in src.lastStatus(), false, "上一次发布的快照不含刚发生的计数")`
  // —— 它把「状态面冻在最后一次发布」钉成了期望，于是这个缺陷在测试里是**受保护的行为**：
  // 谁把状态面改活，这条臂就红。DEC-113 把它翻成正面判据（刚发生的计数当场可读），
  // 下面两条保留原判据里仍然成立的那一半：**发布出去的**快照也要带得上同一枚数。
  assert.equal(src.lastStatus().budgetDrops, 1, "拒了当场可读（状态面按读重建）");
  await h.tick(FAST.authReplyMs);
  assert.equal(h.last().budgetDrops, 1, "拒了要看得见：它响说明有连接没交回（泄漏）");
  assert.equal(h.last().reasonCode, OPEN_REASON.authRejected);
  src.releaseConn();
  src.releaseConn();
});

test("状态面键集与键序 = Go buildStatusLocked 的写入序；原因码全集 23 枚且都以 open- 开头", async () => {
  assert.equal(OPEN_REASON_CODES.length, 23);
  assert.equal(new Set(OPEN_REASON_CODES).size, 23, "码值不得重复");
  assert.equal(
    OPEN_REASON_CODES.every((c) => c.startsWith("open-")),
    true,
    "console 的 C2「已落到官方通道」判据认这个前缀",
  );

  const h = harness({ open: FAST });
  await h.started();
  await h.push(authReply(0));
  await h.push(message(CMD_DM, DM));
  await h.push(message(CMD_DM, DM)); // 同 msg_id ⇒ dupes
  await h.push(message(CMD_LOTTERY, {})); // 表外 cmd ⇒ unparsed
  await h.push(message(CMD_DM_MIRROR, { ...DM, msg_id: "mir-1", msg: "别房的话" })); // 镜像 ⇒ mirror
  await h.push(encodeFrame(OP_MESSAGE, "not-json")); // 正文不是 JSON ⇒ malformed
  await h.push(message(CMD_INTERACTION_END, { game_id: "other" })); // control + staleEnds
  await h.tick(FAST.idleTimeoutMs); // 让计数随下一枚发布外显
  const st = h.last();
  assert.equal(st.reasonCode, OPEN_REASON.readTimeout);
  assert.deepEqual(Object.keys(st), [
    "kind",
    "state",
    "degraded",
    "reasonCode",
    "sinceTs",
    "lastEventTs",
    "links",
    "linkIndex",
    "reinitPeriod",
    "rounds",
    "connBudget",
    "openConns",
    "heartbeats",
    "linkHBs",
    "hbFails",
    "heartbeatAgeMs",
    "frames",
    "packets",
    "events",
    "unparsed",
    "malformed",
    "dupes",
    "control",
    // DEC-113 新增，落在 control 之后、staleEnds 之前：Go 侧 `buildStatusLocked` 没有这一枚
    // （那侧的映射层也没有镜像档），所以本清单**不再逐字等于 Go**，而是「Go 序 + 本载体新增档」。
    // 改这行时必须同时改 `source.ts` 的落键顺序，别只改注释。
    "mirror",
    "staleEnds",
    "endNoGame",
    "room",
    "credential",
  ]);
  assert.equal(st.kind, "open");
  assert.deepEqual(
    [st.unparsed, st.malformed, st.dupes, st.control, st.staleEnds, st.mirror],
    [1, 1, 1, 1, 1, 1],
    "六档噪声各自独立计数（合并成一枚就没法回答「为什么少了一条」；镜像不并入 unparsed 的理由见 NOTE_MIRROR）",
  );
  assert.equal(st.frames, 7, "含被去重、镜像、未识别与非法正文在内的 WS 消息数");
  assert.equal(st.events, 1, "被去重 / 未识别 / 非法的包都不许进 events");
});

test("礼物达标计数经源的事件路径落进快照，阈值改动即时改判（REQ-11）", async () => {
  const h = harness({ open: { ...FAST, giftCoin: 100 } });
  await h.started();
  await h.push(authReply(0));
  assert.equal(h.source.snapshot().giftQualifiedCount, 0, "没有达标礼物时是 0，不是 null");
  await h.push(message(CMD_DM, DM));
  assert.equal(h.events.length, 1);
  await h.push(
    message(CMD_GIFT, { open_id: "O", gift_name: "小电视", gift_price: 200, gift_num: 3 }),
  );
  assert.equal(h.events.length, 2);
  assert.equal(h.source.snapshot().giftQualifiedCount, 1, "200×3 ≥ 100 算达标");
  h.source.setGiftCoin(10_000);
  await h.push(
    message(CMD_GIFT, {
      open_id: "O",
      gift_name: "小心心",
      gift_price: 5,
      gift_num: 1,
      msg_id: "g-2",
    }),
  );
  assert.equal(h.source.snapshot().giftQualifiedCount, 1, "阈值提到 10000 之后新礼物不达标");
  assert.equal(h.source.snapshot().liveDuration, null, "没收到 LIVE_START 就念 null，不念 0");
});

test("LIVE_START / LIVE_END 走 metric.live，快照的场次时长随之起停", async () => {
  // 档位刻意放到远大于本臂的时间线：只留一条连接在跑，事件序列不被轮次更替打断
  const h = harness({
    open: {
      linkHeartbeatMs: 30_000,
      projectHeartbeatMs: 30_000,
      authReplyMs: 300_000,
      idleTimeoutMs: 300_000,
      heartbeatLimitMs: 300_000,
      backoffMinMs: 1_000,
      backoffMaxMs: 8_000,
    },
  });
  await h.started();
  await h.push(authReply(0));
  assert.equal(h.source.snapshot().liveDuration, null, "没开播不念 0");
  await h.push(message(CMD_LIVE_START, {}));
  await h.tick(65_000);
  assert.equal(h.source.snapshot().liveDuration, 65, "秒数向下取整");
  assert.equal(h.conns.length, 1, "本臂不该发生轮次更替");
  await h.push(message(CMD_LIVE_END, {}));
  await h.tick(10_000);
  assert.equal(h.source.snapshot().liveDuration, 65, "关播后冻结在关播时刻");
  assert.deepEqual(
    h.events.map((e) => e.type),
    ["metric.live", "metric.live"],
    "两条直播态都发事件，但都不算弹幕（events 计数在状态面上另有一臂）",
  );
});

/* --------------- ⑦ 状态面现势与弹幕端到端（DEC-113 的两处修复） --------------- */

/**
 * 现网重拨时被这枚冻快照误导过一次：连着 11 分钟里四次读 `/status.source.link` 逐字节相同
 * （含本该随时间涨的 `heartbeatAgeMs`），于是「平台没下发」与「下发了但映射不认」在 ops 面上同形。
 * 本臂不靠相变，只用**同一相内**的两次读数差证明状态面已经活了。
 */
test("状态面按读重建：同相内新增的包与年龄位都读得到，sinceTs 不漂（DEC-113）", async () => {
  const h = harness({ open: FAST });
  await h.started();
  await h.push(authReply(0));
  const published = h.statuses.length;
  const before = h.source.lastStatus();
  assert.equal(before.state, "connected");
  assert.equal(before.packets, 0, "AUTH 回执不是业务包");

  // 只推业务包，不点任何定时器 ⇒ 不会 publish；读数是活的这件事必须在这个前提下证
  await h.push(message(CMD_DM, { ...DM, msg_id: "live-1" }));
  await h.push(message(CMD_LOTTERY, {}));
  assert.equal(h.statuses.length, published, "本段一次状态发布都没发生（否则证的是相变不是现读）");

  const after = h.source.lastStatus();
  assert.equal(after.packets, 2, "packets 必须现读可见");
  assert.equal(after.events, 1, "只有映射成功的那条进 events");
  assert.equal(after.unparsed, 1, "噪声档同样现读");
  assert.equal(after.state, "connected");
  assert.equal(after.sinceTs, before.sinceTs, "sinceTs 是**相变时刻**，不随读漂移");
  assert.equal(
    h.last().packets,
    0,
    "上一枚**发布**的快照仍是旧值 ⇒ 现势来自按读重建，不是多发了一帧",
  );

  // 年龄位：只走时钟不点定时器，于是它只能靠现读涨
  h.wall += 5_000;
  const aged = h.source.lastStatus();
  assert.equal(aged.heartbeatAgeMs, before.heartbeatAgeMs + 5_000, "距上次心跳的时长按读取时刻算");
  assert.equal(aged.packets, after.packets);
  await h.source.stop();
});

/**
 * 用户给的验收目标是「主播在自己房间发一条弹幕 → 网关收到 → 进台账」。
 * 现网那一段卡在平台侧（弹幕类型要与运营申请开通，非代码可解），所以本臂把**代码这一段**
 * 在离线里一次走通：官方形制的 DM 包 → 映射 → chat.raw 信封 → 真 sqlite 台账落一行。
 * 用真 `EventStore` 而不是假件：闸门（11 型白名单 / `categories.chat` / 行形制）本身就在这条链上，
 * 假件会把它整段绕过——那正是「映射绿而台账空」能长期存活的原因。
 */
test("端到端（离线）：一条官方 DM 包落成台账里的一行 chat.raw（DEC-113）", async () => {
  const h = harness({ open: FAST });
  const dir = mkdtempSync(join(tmpdir(), "llp-open-danmu-"));
  const store = new EventStore({ ...defaultPersistConfig(), enabled: true }, null, dir, {
    now: () => h.wall,
    withoutWorker: true,
  });
  try {
    // 载体的接线形制：源事件流直接喂 store.enqueue（见 server.ts 的装配段）
    h.source.onEvent((env) => store.enqueue(env));
    await h.started();
    await h.push(authReply(0));
    await h.push(
      message(CMD_DM, {
        ...DM,
        msg_id: "e2e-1",
        msg: "主播好",
        uname: "观众乙",
        open_id: "OPEN-E2E",
      }),
    );
    assert.equal(h.events.length, 1, "源侧恰好出一条事件");
    assert.equal(h.events[0].type, "chat.raw");
    store.flushPending();
    assert.equal(store.written, 1, "台账确实写进行（不是只进了队列）");
    const rows = store.queryEvents(10, null, {}).items.map((row) => ({ ...row }));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].type, "chat.raw");
    assert.equal(rows[0].text, "主播好", "正文取的是官方键 msg");
    // `eventItem` 的投影形制（actor 是对象、payload 已解析），断在 API 面而不是列名上
    assert.equal(rows[0].actor.openId, "bilibili:open:OPEN-E2E");
    assert.equal(rows[0].actor.nickname, "观众乙");
    assert.equal(rows[0].payload.origin, "open", "来源标记落库：合规判定（REQ-16）看的就是这一枚");
    // 两枚正文键同时在场时，台账里必须是 `msg` 的值：这一条把「键序」钉在**落库面**上，
    // 而不是只钉在映射返回值上（键序错了会一路静默写到台账，那才是不可逆的那一步）。
    await h.push(
      message(CMD_DM, { ...DM, msg_id: "e2e-2", msg: "正文在这里", text: "旧键的假正文" }),
    );
    store.flushPending();
    const second = store.queryEvents(1, null, {}).items.map((row) => ({ ...row }));
    assert.equal(second[0].text, "正文在这里", "台账正文取 msg，不取旧键 text");
    // 镜像包不得进台账：这是「台账里有别人的观众」那一类污染的门
    await h.push(message(CMD_DM_MIRROR, { ...DM, msg_id: "mir-9", msg: "别房的话" }));
    store.flushPending();
    assert.equal(store.written, 2, "镜像弹幕一条都不落库");
    assert.equal(h.source.lastStatus().mirror, 1, "但它必须看得见");
  } finally {
    store.close();
    await h.source.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

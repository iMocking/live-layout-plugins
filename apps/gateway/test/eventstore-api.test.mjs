/**
 * `/api/*` 只读查询面 + 三枚调用点接线（Node 载体移植批 DEC-111；
 * 判据 §5.9 §5.10 / DEC-87 / REQ-56～REQ-58 / AC-A-70 同族）
 *
 * 这一组跑的是**真网关 + 真 HTTP 请求 + 真 sqlite**：503/400/403/404/405 的逐字响应体、
 * 参数校验的先后、分页游标的语义、Origin 准入的失败闭源，全部从对端视角读回来。
 * 与 `eventstore.test.mjs` 的分工是：那一份证「库里有什么」，这一份证「HTTP 面说出来什么」，
 * 以及「事件真的从数据源走到了库里」（本文件最后一组臂）。
 *
 * 四类**必须**咬合的臂，写法上刻意不图省事：
 *  1. **逐字文案**：四枚错误体的 `message` 与 `param` 都按 Go 的字符串字面断（`api.go:180-240`），
 *     改一个字即红——运维与前端文案是按这些串排故障的；
 *  2. **顺序即判据**：「库未就绪」先于「参数非法」、「未知/重复参数」先于「limit 越界」，
 *     每处都用「同时给两种非法」来断，而不是各断各的；
 *  3. **失败闭源**：Origin 被拒时断响应体里**一个字节库内数据都没有**，放行时断只回
 *     `Access-Control-Allow-Origin` + `Vary`，且**不发** `Allow-Credentials`；
 *  4. **数字与键序与契约件同源**：`byType` 的 11 枚键序、`storage` 的十枚键序、`known` 的
 *     八枚清单都直接读 `contract/gateway-v1.json` 比——契约件入库，所以这条臂在任何
 *     clone 上都成立。
 *
 * 时间线用 `ManualScheduler` 驱动，且**与存储共用同一条调度器**：入队、批写、时间线推进
 * 都发生在本用例手里，不靠 sleep。落库夹具默认 `withoutWorker`（除接线那组），于是「入队」
 * 与「落库」是两件可以分开断言的事——这正是 §5.7 里最容易被混起来的一条。
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_TYPES } from "@soforge/live-layout-shared/server";
import {
  API_PATHS,
  EVENTS_COUNT_PATH,
  EVENTS_PATH,
  EventStore,
  GatewayLogger,
  ManualScheduler,
  NOT_FOUND_KNOWN,
  SESSIONS_PATH,
  STATUS_PATH,
  STATUS_STREAM_PATH,
  STORAGE_STATUS_KEYS,
  defaultPersistConfig,
  gatewayConfigOrigin,
  gatewayPaths,
  startGateway,
} from "../../../dist/gateway-node/index.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CONTRACT = JSON.parse(readFileSync(join(REPO_ROOT, "contract", "gateway-v1.json"), "utf8"));

/** 13 位毫秒基准（6–10 位裸整数会撞 `room-id-literal`，夹具时间戳一律避开那个位数带） */
const BASE_TS = 1_700_000_000_000;
const clock = { at: BASE_TS };
const now = () => clock.at;
beforeEach(() => {
  clock.at = BASE_TS;
});

const dirs = [];
const live = [];
const stores = [];

function tempRoot() {
  const dir = mkdtempSync(join(tmpdir(), "llp-api-"));
  dirs.push(dir);
  return dir;
}

after(async () => {
  for (const entry of live) {
    try {
      await entry.gw.close();
    } catch {
      /* 网关自己关不上不影响后面的清理 */
    }
  }
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* 同上 */
    }
  }
  while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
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
 * 把已经自己关掉的网关从收尾名单里摘掉。**按端口找**而不是 `shift()`：`live` 里躺着的是
 * 全部历史用例的网关，摘错一条就等于让另一条用例的监听句柄没人负责——本轮实测因此带着
 * 一枚 `TCPServerWrap` 挂了四十秒（`gw.close()` 已 resolve，但监听没真释放）。
 */
function unwatch(port) {
  const at = live.findIndex((entry) => entry.port === port);
  if (at >= 0) live.splice(at, 1);
}

/** 落库夹具：默认不起批写定时器，让「入队」与「落库」可以被用例分开断 */
function makeStore(dir, cfg = {}, opts = {}) {
  const store = new EventStore(
    { ...defaultPersistConfig(), enabled: true, ...cfg },
    opts.secrets ?? null,
    dir,
    {
      now,
      sourceKind: opts.sourceKind ?? "stub",
      scheduler: opts.scheduler,
      flushIntervalMs: opts.flushIntervalMs,
      withoutWorker: opts.withoutWorker ?? true,
      log: opts.log,
    },
  );
  stores.push(store);
  return store;
}

/** 起网关：`gwOptions` 直进 `startGateway`（含 `store`），返回用例要的把手 */
async function boot(gwOptions = {}) {
  const port = await freePort("127.0.0.1");
  const repoRoot = tempRoot();
  const paths = gatewayPaths({ repoRoot });
  const manual =
    gwOptions.scheduler instanceof ManualScheduler ? gwOptions.scheduler : new ManualScheduler();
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
    scheduler: manual,
  });
  assert.equal(started.ok, true, started.ok ? "" : started.reason);
  live.push({ gw: started.server, repoRoot, port });
  return { gw: started.server, port, manual, paths };
}

/**
 * 一条真请求：状态码、响应头、原文（断键序用）与解析后的体。
 *
 * 用 `node:http` 而不是 `fetch`，是为了 `agent: false`。undici 会把连接放回全局池里保活，
 * 于是二十条臂跑完还剩一二十条客户端连接挂在网关上，`after()` 关掉网关也退不出去
 * （本轮实测：进程带着二十枚 `TCPServerWrap` 挂死）。`HEAD` 同理走这条路。
 */
function api(port, path, init = {}) {
  return new Promise((resolveRequest, rejectRequest) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: init.method ?? "GET",
        headers: init.headers ?? {},
        agent: false,
      },
      (incoming) => {
        const chunks = [];
        incoming.on("data", (chunk) => chunks.push(chunk));
        incoming.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text === "" ? null : JSON.parse(text);
          } catch {
            json = null;
          }
          resolveRequest({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            text,
            json,
          });
        });
      },
    );
    req.on("error", rejectRequest);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/** 一条可落库的事件信封（`rowFromEnvelope` 只看 v/type/seq/ts/payload） */
const chatRow = (seq, over = {}) => ({
  v: 1,
  type: over.type ?? "chat.raw",
  seq,
  ts: over.ts ?? BASE_TS + seq,
  payload: {
    actor: {
      openId: over.openId ?? `o-${seq}`,
      ...(over.uid === undefined ? {} : { uid: over.uid }),
      ...(over.nickname === undefined ? {} : { nickname: over.nickname }),
    },
    text: over.text ?? `弹幕${seq}`,
    ...(over.payload ?? {}),
  },
});

/** 入队 + 立刻排空（读面要的是库里的行，不是队列里的行） */
function seed(store, rows) {
  for (const row of rows) store.enqueue(row);
  store.flushPending();
}

/* ------------------------------------------------------------------ *
 * 1. 就绪闸门：503 的两态与「闸门先于校验」
 * ------------------------------------------------------------------ */

test("没接库：三枚查询口一律 503 storage-disabled，键序与逐字文案对位 Go", async () => {
  const { port } = await boot();
  for (const path of API_PATHS) {
    const { status, headers, json, text } = await api(port, path);
    assert.equal(status, 503, `${path} 未就绪时不该放行查询`);
    assert.deepEqual(Object.keys(json), ["ok", "error", "message"], `${path} 的 503 体键序`);
    assert.equal(json.ok, false);
    assert.equal(json.error, "storage-disabled", text);
    assert.equal(
      json.message,
      "数据落库未开启（config/config.local.yaml 的 persist.enabled）",
      "文案是指向配置键的运维线索，改字面等于把排障路径抹掉",
    );
    assert.equal(CONTRACT.storage.api.errorCodes.includes(json.error), true, "错误码得在契约里");
  }
});

test("接了库但 persist.enabled=false：同一条 503（「没接」与「关了」同形制，§5.8）", async () => {
  const dir = tempRoot();
  const store = makeStore(dir, { enabled: false });
  assert.equal(store.status().state, "disabled");
  const { port } = await boot({ store });
  const { status, json } = await api(port, EVENTS_PATH);
  assert.equal(status, 503);
  assert.equal(json.error, "storage-disabled");
});

test("库不可用：503 storage-unavailable 带 reasonCode、不带 message；且就绪闸门排在参数校验之前", async () => {
  const dir = tempRoot();
  // postgres + 空 dsnRef ⇒ dsn-missing（不建 sqlite 文件，也不碰网络）
  const store = makeStore(dir, { driver: "postgres", dsnRef: "" });
  assert.equal(store.status().reasonCode, "dsn-missing");
  const { port } = await boot({ store });
  const { status, json } = await api(port, `${EVENTS_PATH}?limit=0&nope=1`);
  assert.equal(status, 503, "就绪闸门先跑，非法参数轮不到 400（Go 同序）");
  assert.deepEqual(Object.keys(json), ["ok", "error", "reasonCode"], "unavailable 体没有 message");
  assert.equal(json.error, "storage-unavailable");
  assert.equal(json.reasonCode, "dsn-missing");
});

/* ------------------------------------------------------------------ *
 * 2. 参数集与逐参数校验（400 的逐字面）
 * ------------------------------------------------------------------ */

test("未知/重复参数永远先于逐参数校验；sessions 与 count 各自一套参数集", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [chatRow(1)]);
  const { port } = await boot({ store });

  const unknown = await api(port, `${EVENTS_PATH}?limit=0&nope=1`);
  assert.equal(unknown.status, 400);
  assert.deepEqual(Object.keys(unknown.json), ["ok", "error", "param", "message"]);
  assert.equal(unknown.json.error, "bad-params");
  assert.equal(unknown.json.param, "nope", "参数集校验整段先跑，limit 的越界轮不到");
  assert.equal(unknown.json.message, "未知参数 nope");

  const dup = await api(port, `${EVENTS_PATH}?limit=1&limit=2`);
  assert.equal(dup.json.message, "参数重复 limit");

  // 「重复的已知参数」与「未知参数」同时在场：Go 遍历 map，先报哪一枚是随机的；
  // 本侧按查询串出现序判定，因此恒为「参数重复 limit」。状态码同为 400 且都不执行查询，
  // 这条差异登记在 DEC-111，不打算为了形制相同引入随机序。
  const both = await api(port, `${EVENTS_PATH}?limit=1&limit=2&nope=3`);
  assert.equal(both.status, 400);
  assert.equal(both.json.param, "limit");

  // 另两端点的参数集各不相同（`/api/sessions` 只有 limit，count 不分页）
  const sessionsOnly = await api(port, `${SESSIONS_PATH}?before=3`);
  assert.equal(sessionsOnly.json.message, "未知参数 before");
  const countNoPaging = await api(port, `${EVENTS_COUNT_PATH}?limit=1`);
  assert.equal(countNoPaging.json.param, "limit");
  assert.equal(countNoPaging.json.message, "未知参数 limit");
});

test("limit 两档限额各自有名（events 1..200 / sessions 1..100），接受集是 Atoi 的而不是 Number 的", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [chatRow(1)]);
  const { port } = await boot({ store });
  const evLimits = CONTRACT.storage.api.limits.events;
  const seLimits = CONTRACT.storage.api.limits.sessions;
  assert.deepEqual([evLimits.min, evLimits.max], [1, 200]);
  assert.deepEqual([seLimits.min, seLimits.max], [1, 100]);

  const message = `limit 必须是 ${evLimits.min}..${evLimits.max} 的整数`;
  for (const bad of ["0", String(evLimits.max + 1), "50.0", "+5", "", " 5", "5 ", "abc"]) {
    const { status, json } = await api(port, `${EVENTS_PATH}?limit=${encodeURIComponent(bad)}`);
    assert.equal(status, 400, `limit=${JSON.stringify(bad)} 该拒`);
    assert.equal(json.message, message, `limit=${JSON.stringify(bad)}`);
  }
  for (const good of [String(evLimits.min), String(evLimits.max)]) {
    const { status } = await api(port, `${EVENTS_PATH}?limit=${good}`);
    assert.equal(status, 200, `limit=${good} 该收`);
  }
  // sessions 用的是另一档：100 以上越界，且文案里的数字跟着换档
  const over = await api(port, `${SESSIONS_PATH}?limit=${seLimits.max + 1}`);
  assert.equal(over.status, 400);
  assert.equal(over.json.message, `limit 必须是 ${seLimits.min}..${seLimits.max} 的整数`);
  assert.equal(over.json.message.includes(String(evLimits.max)), false, "两档常量不能共用");
});

test("before 只收正整数游标；since/until 只收非负整数毫秒（错误文案带参数名）", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [chatRow(1)]);
  const { port } = await boot({ store });
  for (const bad of ["0", "-1", "1e3", "2.5", "abc", ""]) {
    const { status, json } = await api(port, `${EVENTS_PATH}?before=${encodeURIComponent(bad)}`);
    assert.equal(status, 400, `before=${JSON.stringify(bad)} 该拒`);
    assert.equal(json.param, "before");
    assert.equal(json.message, "before 必须是正整数游标（上一页最后一条 id）");
  }
  for (const name of ["since", "until"]) {
    for (const bad of ["-1", "abc", "1.5"]) {
      const { status, json } = await api(port, `${EVENTS_PATH}?${name}=${encodeURIComponent(bad)}`);
      assert.equal(status, 400, `${name}=${bad} 该拒`);
      assert.equal(json.param, name, "同一枚 parseMs 复用时 param 要跟着换");
      assert.equal(json.message, `${name} 必须是非负整数毫秒时间戳`);
    }
    // 0 是合法值（「从头算起」），不是缺席
    const zero = await api(port, `${EVENTS_PATH}?${name}=0`);
    assert.equal(zero.status, 200, `${name}=0 该收`);
  }
  // 超过 2^53 的游标按上限处理（sqlite 自增 id 到不了那里，这条是可达性说明）
  const huge = await api(port, `${EVENTS_PATH}?before=${String(Number.MAX_SAFE_INTEGER)}`);
  assert.equal(huge.status, 200);
  assert.equal(huge.json.items.length, 1);
});

test("type 的三条拒绝面：空串、未知型、逗号子集去重（`type=` 与不带 type 是两件事）", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [
    chatRow(1, { openId: "o-1" }),
    chatRow(2, { type: "event.gift", openId: "o-2", text: undefined, payload: { coin: 100 } }),
    chatRow(3, { type: "event.follow", openId: "o-3", text: undefined }),
  ]);
  const { port } = await boot({ store });

  const empty = await api(port, `${EVENTS_PATH}?type=`);
  assert.equal(empty.status, 400);
  assert.equal(empty.json.message, "type 必须是 11 型事件的逗号分隔子集");

  const unknown = await api(port, `${EVENTS_PATH}?type=nope`);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.message, "未知事件类型 nope");

  const subset = await api(port, `${EVENTS_PATH}?type=chat.raw,event.follow`);
  assert.equal(subset.status, 200);
  assert.deepEqual(subset.json.items.map((item) => item.type).sort(), ["chat.raw", "event.follow"]);

  const dedup = await api(port, `${EVENTS_PATH}?type=chat.raw,chat.raw`);
  assert.deepEqual(
    dedup.json.items.map((item) => item.type),
    ["chat.raw"],
    "重复型只算一次",
  );

  // 「不带 type」= 不筛类型，于是三型都在
  const all = await api(port, EVENTS_PATH);
  assert.equal(all.json.items.length, 3);
});

test("查询串三条解析规矩对位 Go `url.ParseQuery`：裸分号整串拒、第二个 `?` 属于值、非法转义拒", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [chatRow(1, { openId: "o-1", text: "带问号的靶" })]);
  const { port } = await boot({ store });

  const semi = await api(port, `${EVENTS_PATH}?limit=5;before=3`);
  assert.equal(semi.status, 400);
  assert.equal(semi.json.param, "");
  assert.equal(semi.json.message, "查询串无法解析", "Go 1.17 起任何裸 `;` 都算非法分隔符");

  // 值里的 `%3B` 合法：Go 在**未解码**的分量上查 `;`
  const encoded = await api(port, `${EVENTS_PATH}?text=%3B`);
  assert.equal(encoded.status, 400);
  assert.equal(encoded.json.message, "未知参数 text", "转义过的分号不该整串拒");

  const badEscape = await api(port, `${EVENTS_PATH}?type=%zz`);
  assert.equal(badEscape.status, 400);
  assert.equal(
    badEscape.json.message,
    "查询串无法解析",
    "URLSearchParams 会把 %zz 原样留下，那就少报一次 400",
  );

  // `actor=o-1?2` 的值是 `o-1?2`（不是 `o-1`）——按第一个 `?` 切完就丢后半段的话会命中那一行
  const inValue = await api(port, `${EVENTS_PATH}?actor=o-1?2`);
  assert.equal(inValue.status, 200);
  assert.deepEqual(inValue.json.items, [], "第二个 `?` 属于值，精确匹配落空才对");
  const exact = await api(port, `${EVENTS_PATH}?actor=o-1`);
  assert.equal(exact.json.items.length, 1, "对照组：同一个 actor 去掉尾巴就该命中");
});

/* ------------------------------------------------------------------ *
 * 3. 响应形状与查询语义
 * ------------------------------------------------------------------ */

test("响应形状：`ok/items/nextCursor` 键序、item 九枚键序、actor 的条件键、payload 回对象", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  const sessionId = store.currentSessionId;
  seed(store, [
    chatRow(1, {
      openId: "o-1",
      uid: 42,
      nickname: "示例观众甲",
      payload: { medal: { level: 3 } },
    }),
    chatRow(2, { openId: "o-2", text: "匿名的" }),
  ]);
  const { port } = await boot({ store });
  const { status, headers, json } = await api(port, EVENTS_PATH);
  assert.equal(status, 200);
  assert.equal(String(headers["content-type"]).includes("application/json"), true);
  assert.deepEqual(Object.keys(json), ["ok", "items", "nextCursor"]);
  const full = json.items.find((item) => item.seq === 1);
  const anon = json.items.find((item) => item.seq === 2);
  assert.deepEqual(Object.keys(full), [
    "id",
    "sessionId",
    "seq",
    "ts",
    "receivedAt",
    "type",
    "actor",
    "text",
    "payload",
  ]);
  assert.equal(full.sessionId, sessionId);
  assert.deepEqual(Object.keys(full.actor), ["openId", "uid", "nickname"], "身份齐全时三枚键都在");
  assert.deepEqual(Object.keys(anon.actor), ["openId"], "匿名行**不写** uid/nickname（不是 null）");
  assert.deepEqual(
    full.payload,
    {
      actor: { openId: "o-1", uid: 42, nickname: "示例观众甲" },
      text: "弹幕1",
      medal: { level: 3 },
    },
    "payload 存的是上行原文，出网前整份解析回来（不是只回被投影用到的那几枚字段）",
  );
  assert.equal(full.receivedAt, BASE_TS, "receivedAt 取入队时刻的注入时钟，不是 ts");
  assert.equal(json.nextCursor, null, "没凑满一页时 nextCursor 是 JSON null，不是省略键");
});

test("游标筛的是 `id <` 而不是 `ts <`；nextCursor 只在整页满时给值", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  // 三行的 ts 与 id **反向**：id 递增、ts 递减——用 `ts` 筛的话第二页会是空集
  seed(store, [
    chatRow(1, { ts: BASE_TS + 3_000, text: "最新" }),
    chatRow(2, { ts: BASE_TS + 2_000, text: "中间" }),
    chatRow(3, { ts: BASE_TS + 1_000, text: "最旧" }),
  ]);
  const { port } = await boot({ store });
  const firstPage = await api(port, `${EVENTS_PATH}?limit=2`);
  assert.deepEqual(
    firstPage.json.items.map((i) => i.id),
    [3, 2],
    "整页倒序按 id DESC",
  );
  assert.equal(firstPage.json.nextCursor, "2", "整页满才给游标，且是**最后一条**的 id");

  const secondPage = await api(port, `${EVENTS_PATH}?limit=2&before=${firstPage.json.nextCursor}`);
  assert.deepEqual(
    secondPage.json.items.map((i) => i.text),
    ["最新"],
    "id=1 那行的 ts 反而是三行里最大的——按 ts 筛这里会是空集",
  );
  assert.equal(secondPage.json.nextCursor, null, "尾页不满即无游标");

  // 直接拿 ts 当游标会筛出全部三行（id 都比它大）——证明 `before` 不是时间边界
  const asTime = await api(port, `${EVENTS_PATH}?before=${BASE_TS + 2_000}`);
  assert.equal(asTime.json.items.length, 3);
});

test("since/until 是闭区间（`>=` 与 `<=`），不是单边开界", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [
    chatRow(1, { ts: BASE_TS, text: "早" }),
    chatRow(2, { ts: BASE_TS + 1_000, text: "中" }),
    chatRow(3, { ts: BASE_TS + 2_000, text: "晚" }),
  ]);
  const { port } = await boot({ store });
  const mid = BASE_TS + 1_000;
  const since = await api(port, `${EVENTS_PATH}?since=${mid}`);
  assert.deepEqual(
    since.json.items.map((i) => i.text),
    ["晚", "中"],
    "since 含压线那行",
  );
  const until = await api(port, `${EVENTS_PATH}?until=${mid}`);
  assert.deepEqual(
    until.json.items.map((i) => i.text),
    ["中", "早"],
    "until 含压线那行",
  );
  const band = await api(port, `${EVENTS_PATH}?since=${mid}&until=${mid}`);
  assert.deepEqual(
    band.json.items.map((i) => i.text),
    ["中"],
  );
  const emptyBand = await api(port, `${EVENTS_PATH}?since=${mid + 1}&until=${mid}`);
  assert.deepEqual(
    emptyBand.json.items,
    [],
    "区间倒置回空页，不是 400（Go 同档：不做合法性配对校验）",
  );
});

test("actor/session 是精确匹配（不是前缀 LIKE）；不存在的会话回空页而不是 404", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  const sessionId = store.currentSessionId;
  seed(store, [
    chatRow(1, { openId: "o-1" }),
    chatRow(2, { openId: "o-12" }),
    chatRow(3, { openId: "o-1" }),
  ]);
  const { port } = await boot({ store });
  const exact = await api(port, `${EVENTS_PATH}?actor=o-1`);
  assert.deepEqual(
    exact.json.items.map((i) => i.actor.openId),
    ["o-1", "o-1"],
    "前缀匹配会多捞 o-12",
  );
  const mine = await api(port, `${EVENTS_PATH}?session=${sessionId}`);
  assert.equal(mine.json.items.length, 3);
  const ghost = await api(port, `${EVENTS_PATH}?session=nope`);
  assert.equal(ghost.status, 200, "筛不到是空页，不是「会话不存在」");
  assert.deepEqual(ghost.json.items, []);
});

test("count：byType 恒有 11 枚键且顺序 = 契约 `storage.eventTypes`，0 也写；total 与 items 同口径", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [
    chatRow(1),
    chatRow(2),
    chatRow(3),
    chatRow(4, { type: "event.gift", text: undefined, payload: { coin: 200 } }),
  ]);
  const { port } = await boot({ store });
  const { status, json } = await api(port, EVENTS_COUNT_PATH);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(json), ["ok", "total", "byType"]);
  assert.deepEqual(
    Object.keys(json.byType),
    [...CONTRACT.storage.eventTypes],
    "11 枚键按契约顺序，GROUP BY 之前先置 0",
  );
  assert.equal(CONTRACT.storage.eventTypes.length, EVENT_TYPES.length);
  assert.deepEqual(json.byType, {
    "event.guard": 0,
    "event.gift": 1,
    "event.follow": 0,
    "event.sc": 0,
    "chat.raw": 3,
    "chat.cmd": 0,
    "enter.note": 0,
    "metric.like": 0,
    "metric.live": 0,
    "metric.extended": 0,
    "pin.ask": 0,
  });
  assert.equal(json.total, 4);
  const filtered = await api(port, `${EVENTS_COUNT_PATH}?type=chat.raw`);
  assert.equal(filtered.json.total, 3);
  assert.equal(filtered.json.byType["event.gift"], 0, "过滤条件要进 count 的 WHERE");
  const page = await api(port, `${EVENTS_PATH}?type=chat.raw`);
  assert.equal(
    page.json.items.length,
    filtered.json.total,
    "同过滤条件下 count 与 items 口径必须一致",
  );
});

test("sessions：`startedAt DESC` 序、`endedAt` 是 null 不是省略、limit 只收 1..100", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [chatRow(1)]);
  clock.at = BASE_TS + 1_000;
  store.rotateSession("open");
  const { port } = await boot({ store });
  const { status, json } = await api(port, SESSIONS_PATH);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(json), ["ok", "items"]);
  assert.equal(json.items.length, 2);
  assert.deepEqual(Object.keys(json.items[0]), ["id", "startedAt", "endedAt", "source"]);
  assert.equal(json.items[0].source, "open", "最新会话在前");
  assert.equal(json.items[0].endedAt, null, "活动会话的 endedAt 是 JSON null，不是省略键");
  assert.equal(json.items[1].source, "stub");
  assert.equal(json.items[1].endedAt, BASE_TS + 1_000, "旧会话在轮换时刻收口");
  const one = await api(port, `${SESSIONS_PATH}?limit=1`);
  assert.equal(one.json.items.length, 1);
});

/* ------------------------------------------------------------------ *
 * 4. 路由与方法面
 * ------------------------------------------------------------------ */

test("404 兜底与 405：`/api` 前缀的未知子路径落兜底，`known` 八枚与契约同序；非 GET 走通用 405", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  const { port } = await boot({ store });
  assert.deepEqual(
    [...NOT_FOUND_KNOWN],
    [...CONTRACT.transport.http.notFoundKnown],
    "清单本身与契约件对账（DEC-87 的 storage.api.paths 族）",
  );
  for (const path of ["/api", "/api/", "/api/events/", "/api/nope"]) {
    const { status, json } = await api(port, path);
    assert.equal(status, 404, `${path} 该落兜底`);
    assert.equal(json.error, "not-found");
    assert.equal(json.message, `未知路径 ${path}`);
    assert.deepEqual(json.known, [...NOT_FOUND_KNOWN], `${path} 的清单与通用 404 同源`);
  }
  // 通用面上那条未知路径给同一份清单，别在分支里各抄一份
  const generic = await api(port, "/nope");
  assert.deepEqual(generic.json.known, [...NOT_FOUND_KNOWN]);

  const post = await api(port, EVENTS_PATH, { method: "POST" });
  assert.equal(post.status, 405, "查询面不掉进 404：非 GET 一律 405");
  assert.deepEqual(post.json, { ok: false, error: "method-not-allowed", message: "只支持 GET" });
  const head = await api(port, EVENTS_PATH, { method: "HEAD" });
  assert.equal(head.status, 200, "HEAD 与 GET 同级（Go 侧同判）");
});

test("Origin 准入：无头放行、白名单回显 ACAO+Vary 且不发 Allow-Credentials、外来源 403 且零库内字节", async () => {
  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [chatRow(1, { text: "不该漏出去的内容" })]);
  const { gw, port } = await boot({ store });
  const allowed = gatewayConfigOrigin(port, "127.0.0.1");

  // `node:http` 的响应头里**缺席**是 `undefined`（fetch 的 Headers.get 才给 null），断言按夹具的实际形状写
  const noOrigin = await api(port, EVENTS_PATH);
  assert.equal(noOrigin.status, 200, "无 Origin = 非浏览器客户端 → 放行");
  assert.equal(noOrigin.headers["access-control-allow-origin"], undefined);

  const hit = await api(port, EVENTS_PATH, { headers: { origin: allowed } });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers["access-control-allow-origin"], allowed);
  assert.equal(hit.headers["vary"], "Origin");
  assert.equal(hit.headers["access-control-allow-credentials"], undefined, "查询口不需要凭据跨源");

  for (const foreign of ["http://evil.example", "null", "https://127.0.0.1"]) {
    const { status, headers, json, text } = await api(port, EVENTS_PATH, {
      headers: { origin: foreign },
    });
    assert.equal(status, 403, `${foreign} 该拒`);
    assert.deepEqual(Object.keys(json), ["ok", "error", "message"]);
    assert.equal(json.error, "origin-not-allowed");
    assert.equal(json.message, "来源不在允许的白名单内（CORS 只放行本机 console 与网关源）");
    assert.equal(text.includes("不该漏出去的内容"), false, "被拒的响应里不许有任何库内数据");
    assert.equal(text.includes(EVENTS_PATH.slice(1)), false, "也不回显查询结果形状");
    assert.equal(headers["access-control-allow-origin"], undefined, "403 不回显来源");
  }
  assert.equal(
    gw.statusPayload().storage.written,
    1,
    "对照组：库确实有行，上面的「零漏出」才有内容可漏",
  );
});

test("`/status.storage`：十枚键序 = 契约，未接库时同 disabled 快照，接了库时随批写上涨", async () => {
  const bare = await boot();
  const bareStatus = await api(bare.port, STATUS_PATH);
  const bareBlock = bareStatus.json.storage;
  assert.deepEqual(Object.keys(bareBlock), [...CONTRACT.storage.statusBlockKeys]);
  assert.deepEqual(Object.keys(bareBlock), [...STORAGE_STATUS_KEYS]);
  assert.equal(bareBlock.enabled, false);
  assert.equal(bareBlock.state, "disabled");
  assert.equal(bareBlock.reasonCode, null);
  assert.equal(bareBlock.schemaVersion, 0);

  const dir = tempRoot();
  const store = makeStore(dir);
  seed(store, [chatRow(1), chatRow(2)]);
  const { port } = await boot({ store });
  const block = (await api(port, STATUS_PATH)).json.storage;
  assert.deepEqual(block, {
    enabled: true,
    state: "ready",
    driver: "sqlite",
    reasonCode: null,
    written: 2,
    dropped: 0,
    writeErrors: 0,
    lastErrorCode: null,
    lastWriteTs: BASE_TS,
    schemaVersion: 1,
  });
});

/* ------------------------------------------------------------------ *
 * 5. 接线：三枚调用点真的活着（不是只在用例里手工调过）
 * ------------------------------------------------------------------ */
test("关网关要真收尾：正在输出的连接在 `close()` 之后被销毁、端口拒新连接", async () => {
  const { gw, port } = await boot();
  const held = await new Promise((resolveHold, rejectHold) => {
    const req = request(
      { host: "127.0.0.1", port, path: STATUS_STREAM_PATH, agent: false },
      (res) => {
        res.once("data", () => resolveHold({ req, res }));
        res.on("error", () => {}); // 被服务端销毁时这里是 error/close，都算收口
      },
    );
    req.on("error", () => {});
    req.end();
    const timer = setTimeout(() => rejectHold(new Error("SSE 首帧没到")), 3_000);
    timer.unref?.();
  });
  const settled = new Promise((resolveSettled) => {
    const done = () => resolveSettled("settled");
    held.res.once("close", done);
    held.res.once("end", done);
    held.res.once("aborted", done);
    held.res.once("error", done);
    held.req.once("close", done);
  });
  await gw.close();
  // 观察窗 300ms 是本臂唯一的判据来源：`/status/stream` 的处理里带 `ctx.closed` 自终止
  // （http-face.ts 的 setInterval，间隔 `max(1_000, heartbeatMs)`，本夹具 heartbeatMs=0 ⇒ 1s），
  // 只有把窗口压在 1s 之下，「连接收口」才只可能来自 `close()` 里那句 closeAllConnections()
  // （本机实测销毁延迟 4ms）。两条走过却被否掉的观察：空闲 keep-alive 连接在 Node v24.21.0
  // 上由 `server.close()` 自己销毁（1ms 内，对改动不敏感）；「端口拒新连接」是 `server.close()`
  // 的既有语义（下面第二腿），同样对改动不敏感——只断言它们会造出假绿。
  const outcome = await Promise.race([
    settled,
    new Promise((resolveWait) => {
      const timer = setTimeout(() => resolveWait("still-open"), 300);
      timer.unref?.();
    }),
  ]);
  assert.notEqual(
    outcome,
    "still-open",
    "close() 之后正在输出的 SSE 连接还挂着：`server.close()` 不等它，进程会带着残留套接字句柄退不出去" +
      "（热重载/停机时浏览器开着那一页就一直占着）",
  );
  // 第二腿锁的是 `close()` 自身的既有语义：不再接受新连接（对本改动不敏感，见上）
  const refused = await api(port, STATUS_PATH).then(
    () => "still-listening",
    (error) => error.code ?? "unknown",
  );
  assert.equal(refused, "ECONNREFUSED");
  held.req.destroy();
});

test("接线 `attachSource`：桩时间线的事件自己走进队列；入队不等于落库；`gw.close()` 把队尾排空", async () => {
  const dir = tempRoot();
  const manual = new ManualScheduler();
  // 夹具不起批写定时器（`withoutWorker`），所以整条时间线跑完后行仍然只在队列里
  const store = makeStore(dir, {}, { scheduler: manual });
  const { gw, port } = await boot({ autoStartSource: true, store, scheduler: manual });

  const ran = manual.runAll();
  assert.equal(ran > 0, true, "手动调度器要把整条桩时间线跑完");
  assert.equal(store.queued > 0, true, `数据源事件没进落库队列（written=${store.written}）`);
  assert.equal(store.written, 0, "没排空就不该落库");

  // 读面只读库：队列里有行、库里没有 → 200 空页
  const beforeFlush = await api(port, EVENTS_PATH);
  assert.equal(beforeFlush.status, 200);
  assert.deepEqual(beforeFlush.json.items, [], "未落库的行不该从查询口漏出来");

  const queued = store.queued;
  const writtenByClose = store.written;
  await gw.close();
  assert.equal(store.queued, 0, "close 必须就地排水，否则最后一段事件随进程蒸发（§5.7）");
  assert.equal(store.written, writtenByClose + queued, "排掉的行数 = 队列里的行数");
  assert.equal(store.status().state, "ready");
  unwatch(port);
});

test("接线 `restartSource`：换源轮换会话（sessions 多一行、旧行补 ended_at），首挂载不轮换", async () => {
  const dir = tempRoot();
  const manual = new ManualScheduler();
  const store = makeStore(dir, {}, { scheduler: manual });
  const { gw, port } = await boot({ autoStartSource: true, store, scheduler: manual });

  // 开网关只建一行会话：首挂载走的是 `open()` 里的建会话，不是轮换
  manual.runAll();
  store.flushPending();
  const first = await api(port, SESSIONS_PATH);
  assert.equal(first.json.items.length, 1, "首挂载不该轮换");
  const firstSession = first.json.items[0];
  assert.equal(firstSession.source, "stub");
  assert.equal(firstSession.endedAt, null);
  assert.equal(store.written > 0, true, "对照组：第一段确实落了行");

  clock.at = BASE_TS + 5_000;
  await gw.restartSource("落库接线臂");
  manual.runAll();
  store.flushPending();
  const afterRestart = await api(port, SESSIONS_PATH);
  assert.equal(afterRestart.json.items.length, 2, "换源要开新会话，否则 seq 从 1 重放会撞唯一索引");
  assert.equal(afterRestart.json.items[0].id, store.currentSessionId, "新会话即当前会话");
  assert.equal(afterRestart.json.items[0].endedAt, null);
  assert.equal(afterRestart.json.items[1].id, firstSession.id);
  assert.equal(afterRestart.json.items[1].endedAt, BASE_TS + 5_000, "旧会话在轮换时刻收口");
  const sessions = new Set(
    (await api(port, `${EVENTS_PATH}?limit=200`)).json.items.map((i) => i.sessionId),
  );
  assert.equal(sessions.size, 2, "两段事件分属两个会话，且都能读回来");
});

test("落库闸门在接线之路上同样生效：整条时间线跑完 `dropped` 仍为 0（非 11 型是静默忽略，不算丢弃）", async () => {
  const dir = tempRoot();
  const manual = new ManualScheduler();
  const store = makeStore(dir, {}, { scheduler: manual });
  const { port } = await boot({ autoStartSource: true, store, scheduler: manual });
  manual.runAll();
  store.flushPending();
  const block = store.status();
  assert.equal(block.dropped, 0, "session.hello / 非 11 型的帧都不该进 dropped 计数");
  assert.equal(block.writeErrors, 0);
  assert.equal(block.state, "ready");
  assert.equal(block.written > 0, true, "对照组：整条时间线确实落了行");
  const byType = (await api(port, EVENTS_COUNT_PATH)).json;
  assert.deepEqual(Object.keys(byType.byType), [...CONTRACT.storage.eventTypes]);
  assert.equal(
    Object.entries(byType.byType).every(
      ([type, count]) => count === 0 || EVENT_TYPES.includes(type),
    ),
    true,
    "byType 里出现非 11 型的键就说明闸门漏了",
  );
  assert.equal(byType.total, block.written, "库里只有 11 型，total 应等于 written");
  // 默认类别里 `enter` / `metrics` 是关的：整条时间线跑完这两类必须恒为 0
  assert.equal(byType.byType["enter.note"], 0, "类别开关关闭的型不落库");
  assert.equal(byType.byType["metric.like"], 0);
});

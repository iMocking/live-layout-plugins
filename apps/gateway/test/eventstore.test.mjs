/**
 * 事件落库旁路（Node 载体移植批 DEC-111；判据 §5.4 §5.7 §5.8 / DEC-87 / DEC-88 / REQ-56～REQ-58）
 *
 * 与 Go 侧同源：`internal/eventstore/store_test.go`（状态机与计数）、`migrate_test.go`
 * （只数表，不比 DDL 文本——本批因此把索引名单独钉住，见「建表形制」那条）、
 * `sink_test.go`（闸门顺序）、`status_test.go`（十枚键序）。
 *
 * 三类**必须**咬合的臂，写法上刻意不图省事：
 *  1. **计数不是布尔**：`written` / `dropped` / `writeErrors` 逐条断数值，且「静默忽略」与
 *     「背压丢弃」分臂断——把非事件型也算进 `dropped` 是本件最容易写错、又最容易绿的一处，
 *     一旦混起来，§5.7 那句「dropped 涨说明背压」的运维判据当场失效；
 *  2. **失败面各自有名**：迁移失败 / 建会话失败 / 批写失败 / 清理失败四枚原因码分开咬，
 *     每枚都用「把库弄坏再跑」的真注入，不用假件替换整个存储；
 *  3. **状态面与契约件同源**：十枚键序、三张全集、分页限额、`/api/*` 三路径都直接读
 *     `contract/gateway-v1.json` 比字面——契约件是入库件（`git ls-files contract` 可见），
 *     所以这条臂在任何 clone 上都成立，不是只在本机构建的产物上绿。
 *
 * 夹具卫生：uid / openId / 时间戳都取小值或 13 位毫秒（6–10 位裸整数撞 `room-id-literal`），
 * DSN 只出现「形态」不出现凭据（`postgres://u@h/db` 这类明显假值，且断言里只查它**没**进日志）。
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { EVENT_TYPES } from "@soforge/live-layout-shared/server";
import {
  BATCH_SIZE,
  DEFAULT_QUEUE_SIZE,
  FLUSH_INTERVAL_MS,
  ManualScheduler,
  MS_PER_DAY,
  PERSIST_CATEGORY_NAMES,
  PERSIST_DRIVERS,
  PERSIST_EVENT_TYPES,
  SQLITE_FILE_NAME,
  STORAGE_REASON_CODES,
  STORAGE_STATES,
  STORAGE_STATUS_KEYS,
  EventStore,
  categoryAllows,
  defaultMigrations,
  defaultPersistConfig,
  disabledStorageStatus,
  parsePersistConfig,
  rowFromEnvelope,
  runMigrations,
} from "../../../dist/gateway-node/index.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CONTRACT = JSON.parse(readFileSync(join(REPO_ROOT, "contract", "gateway-v1.json"), "utf8"));

/** 注入时钟：所有臂都读它，改一处就能推进保留窗口与批写节拍 */
const BASE_TS = 1_700_000_000_000;
const clock = { at: BASE_TS };
const now = () => clock.at;
/**
 * 每条臂从同一时刻起算。时钟是模块级可变量，推进保留窗口的那几条会把它留在一天之后，
 * 于是后面的臂「开库即落库」的时刻被上一臂的余温推走——按 `started_at` 排序的会话断言
 * 就会假红（本轮实测：轮换那条拿到 `[新会话, 旧会话]`）。复位放在钩子里，不靠每条臂自觉。
 */
beforeEach(() => {
  clock.at = BASE_TS;
});

/**
 * 建存储并登记。登记的理由是 Windows 上的收尾：某条臂在断言处抛掉时，没关的 sqlite 句柄
 * 会把临时目录扣住（rmSync 报 EPERM），于是「一条真缺陷」在报告里长成「一片清理失败」。
 */
const stores = [];
function openStore(cfg, secrets, dir, opts = {}) {
  const store = new EventStore(cfg, secrets, dir, opts);
  stores.push(store);
  return store;
}

/**
 * sqlite 行去原型：`node:sqlite` 返回的是无原型对象（`assert/strict` 的 deepEqual 会把
 * `{a:1}` 与「原型为 null 的 {a:1}」判成不等），断言前先摊平。
 */
const plain = (rows) => rows.map((row) => ({ ...row }));

const dirs = [];
function tempRoot() {
  const dir = mkdtempSync(join(tmpdir(), "llp-eventstore-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const store of stores) store.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** 收日志：既断「降级有名」，也断「DSN 原文没跟着出来」 */
function collectingLog() {
  const lines = [];
  return {
    lines,
    log: (level, msg, fields) =>
      lines.push({ level, msg, fields, text: `${msg} ${JSON.stringify(fields ?? {})}` }),
    count: (needle) => lines.filter((l) => l.text.includes(needle)).length,
  };
}

const enabled = (overrides = {}) => ({ ...defaultPersistConfig(), enabled: true, ...overrides });

const envelope = (seq, type, payload, ts = BASE_TS + seq) => ({ v: 1, type, seq, ts, payload });

/** 直接开同一份文件，用于「从外面把库弄坏」的注入臂 */
function rawDb(root) {
  return new DatabaseSync(join(root, SQLITE_FILE_NAME));
}

/* ------------------------------------------------------------------ *
 * 状态机：disabled / ready / unavailable
 * ------------------------------------------------------------------ */

test("配置关闭：状态是 disabled 快照，且连目录都不建（DEC-88 的可核对面）", () => {
  const root = tempRoot();
  const dir = join(root, "data");
  const store = openStore(defaultPersistConfig(), null, dir, { now, withoutWorker: true });
  const status = store.status();
  assert.deepEqual(status, disabledStorageStatus());
  assert.equal(status.enabled, false);
  assert.equal(status.state, "disabled");
  assert.equal(
    existsSync(dir),
    false,
    "落库关闭时不许建数据目录：目录存在不能当作「落库开着」的证据",
  );
  store.enqueue(envelope(1, "chat.raw", { actor: { openId: "o-1" }, text: "你好" }));
  store.flushPending();
  assert.equal(store.queued, 0);
  assert.equal(store.written, 0);
  assert.equal(store.dropped, 0, "关闭态的丢弃是 no-op，不进 dropped（dropped 只回答背压）");
  store.close();
  assert.equal(existsSync(dir), false);
});

test("首次开启：sqlite 文件建在 dataDir 下、schemaVersion 取迁移最大版本、立刻开一个会话", () => {
  const dir = tempRoot();
  const store = openStore(enabled(), null, dir, { now, withoutWorker: true, sourceKind: "stub" });
  assert.equal(existsSync(join(dir, SQLITE_FILE_NAME)), true);
  const status = store.status();
  assert.equal(status.enabled, true);
  assert.equal(status.state, "ready");
  assert.equal(status.driver, "sqlite");
  assert.equal(status.reasonCode, null);
  assert.equal(status.schemaVersion, 1);
  assert.equal(status.written, 0);
  assert.equal(status.lastWriteTs, null);
  assert.equal(store.isOpen, true);
  assert.match(store.currentSessionId, /^[0-9a-f]{32}$/);
  const db = rawDb(dir);
  const sessions = db.prepare("SELECT id, started_at, ended_at, source FROM sessions").all();
  db.close();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, store.currentSessionId);
  assert.equal(sessions[0].started_at, BASE_TS);
  assert.equal(sessions[0].ended_at, null);
  assert.equal(sessions[0].source, "stub");
  store.close();
});

test("建表形制：三张表 + 四条索引逐名对齐 Go（两侧共用同一份 sqlite 文件，索引名不同就会建出第二套表）", () => {
  const dir = tempRoot();
  const store = openStore(enabled(), null, dir, { now, withoutWorker: true });
  const db = rawDb(dir);
  const names = db
    .prepare(
      "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all()
    .map((r) => `${r.type}:${r.name}`);
  db.close();
  assert.deepEqual(names, [
    "index:idx_events_actor",
    "index:idx_events_ts",
    "index:idx_events_type_ts",
    "index:uq_events_session_seq",
    "table:events",
    "table:schema_migrations",
    "table:sessions",
  ]);
  store.close();
});

test("迁移幂等：同一份库第二次打开不重建表、不重复插版本号，会话按开库各建一行", () => {
  const dir = tempRoot();
  const first = openStore(enabled(), null, dir, { now, withoutWorker: true });
  first.close();
  const second = openStore(enabled(), null, dir, { now, withoutWorker: true });
  assert.equal(second.status().schemaVersion, 1);
  const db = rawDb(dir);
  const rows = db.prepare("SELECT version, name FROM schema_migrations").all();
  const sessions = db.prepare("SELECT COUNT(*) AS n FROM sessions").get();
  db.close();
  assert.deepEqual(plain(rows), [{ version: 1, name: "init_events_sessions_schema_migrations" }]);
  assert.equal(sessions.n, 2);
  second.close();
});

test("runMigrations：只跑比盘上版本更高的那些，且每版一个事务（失败整版回滚，不留半套表）", () => {
  const dir = tempRoot();
  const db = new DatabaseSync(join(dir, "unit.sqlite"));
  const boom = {
    version: 2,
    name: "add_a_table_then_fail",
    up: (handle) => {
      handle.exec(`CREATE TABLE "late_added" ("id" integer PRIMARY KEY)`);
      throw new Error("迁移脚本自己炸了");
    },
  };
  assert.equal(runMigrations(db, now, defaultMigrations()), 1);
  assert.throws(() => runMigrations(db, now, [...defaultMigrations(), boom]), /迁移脚本自己炸了/);
  const master = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  assert.equal(
    master.some((r) => r.name === "late_added"),
    false,
    "同一事务里的建表必须随失败一起回滚",
  );
  // 版本没推进 ⇒ 再跑一次仍是 1，且不会重复插行
  assert.equal(runMigrations(db, now, defaultMigrations()), 1);
  const rows = db.prepare("SELECT version FROM schema_migrations").all();
  assert.deepEqual(plain(rows), [{ version: 1 }]);
  db.close();
});

test("迁移失败：落库退成 unavailable + migrate-failed，且不留下已打开的句柄", () => {
  const dir = tempRoot();
  const log = collectingLog();
  const broken = [
    {
      version: 1,
      name: "boom",
      up: () => {
        throw new Error("DDL 不可用");
      },
    },
  ];
  const store = openStore(enabled(), null, dir, {
    now,
    migrations: broken,
    log: log.log,
    withoutWorker: true,
  });
  const status = store.status();
  assert.equal(status.state, "unavailable");
  assert.equal(status.reasonCode, "migrate-failed");
  assert.equal(status.driver, "sqlite");
  assert.equal(status.schemaVersion, 0);
  assert.equal(store.isOpen, false);
  assert.equal(log.count("迁移落库结构失败"), 1);
  // 失败之后 enqueue 仍是 no-op，不抛（DEC-88 的「库坏不影响播出面」）
  store.enqueue(envelope(1, "chat.raw", { actor: {}, text: "甲" }));
  assert.equal(store.dropped, 0);
  store.close();
});

test("driver-unknown / postgres 三态：dsn-missing、dsn-placeholder、open-failed，逐枚有名", () => {
  const cases = [
    { driver: "mysql", dsnRef: "", secrets: null, reason: "driver-unknown" },
    { driver: "postgres", dsnRef: "", secrets: null, reason: "dsn-missing" },
    {
      driver: "postgres",
      dsnRef: "events",
      secrets: { databases: { events: { dsn: "<postgres DSN>" } } },
      reason: "dsn-placeholder",
    },
    {
      driver: "postgres",
      dsnRef: "events",
      secrets: { databases: { events: { dsn: "postgres://u@h/db" } } },
      reason: "open-failed",
    },
  ];
  for (const item of cases) {
    const dir = tempRoot();
    const log = collectingLog();
    const store = openStore(
      enabled({ driver: item.driver, dsnRef: item.dsnRef }),
      item.secrets,
      dir,
      { now, log: log.log, withoutWorker: true },
    );
    const status = store.status();
    assert.equal(status.state, "unavailable", item.reason);
    assert.equal(
      status.reasonCode,
      item.reason,
      `${item.driver}/${item.dsnRef} ⇒ ${JSON.stringify(status)}`,
    );
    assert.equal(store.isOpen, false, item.reason);
    assert.equal(
      existsSync(join(dir, SQLITE_FILE_NAME)),
      false,
      `${item.reason} 时不许建 sqlite 文件`,
    );
    if (item.reason === "open-failed") {
      // 载体边界的说明日志：念 dsnRef 名，绝不念 DSN 原文（REQ-34 / DEC-87）
      assert.equal(log.count("Node 载体上没有驱动"), 1);
      assert.equal(
        log.lines.some((l) => l.text.includes("postgres://u@h/db")),
        false,
      );
    }
    store.close();
  }
});

/* ------------------------------------------------------------------ *
 * DEC-112 驱动档位（用户裁决原句：「sqlite 始终作为 pg 的下位替代。除非用户手动在
 * 配置中切换为 pg。」）—— 这一节钉的是**档位**，不是原因码：
 *
 *  - 默认档 = sqlite，且「DSN 已配好」这种环境事实不构成切换理由（切换只能来自 `persist.driver`）；
 *  - postgres 的任何失败都停在 `driver: "postgres"`，绝不改成 sqlite、也不在失败后
 *    另开一条 sqlite 通路（本机 `node:sqlite` 恒可用，所以「顺手回落」在这侧是零成本的
 *    实现诱惑 —— 正因如此它必须被断死，而不是靠约定）；
 *  - 反过来 sqlite 档也不许「检测到可用 PG 就升档」。
 *
 * 与上一件的分工要说清：`driver-unknown / postgres 三态` 钉的是每枚原因码有名，
 * 本件钉的是**档位不换**，因此这里重复跑同一批配置形制（不是重复断言）。
 * 注入的 `openPostgres` 句柄用 `node:sqlite` 顶上：它证明的是「postgres 这条腿真的
 * 走了注入句柄、没去碰 sqlite 文件」，**不**证明任何 PG 方言行为（本仓无 PG 实例，
 * 该欠账记在 DEC-112 未证段）。
 * ------------------------------------------------------------------ */

const PG_DSN = "postgres://lint-user@127.0.0.1:5432/lint-db";
const pgSecrets = () => ({ databases: { events: { dsn: PG_DSN } } });

test("DEC-112 ①：出厂默认档是 sqlite；配了 DSN 也不会自动切到 postgres", () => {
  assert.equal(defaultPersistConfig().driver, "sqlite", "默认档即下位替代（裁决前半句）");
  assert.equal(PERSIST_DRIVERS.includes("sqlite"), true);
  const dir = tempRoot();
  const built = [];
  const store = openStore(
    // driver 留在默认（sqlite），dsnRef / DSN 都齐备：这是「环境里有 PG」的形状
    enabled({ dsnRef: "events" }),
    pgSecrets(),
    dir,
    { now, withoutWorker: true, openPostgres: (dsn) => built.push(dsn) && null },
  );
  const status = store.status();
  assert.equal(status.driver, "sqlite", "有 DSN 就升档 = 用环境事实顶掉用户配置");
  assert.equal(status.state, "ready");
  assert.deepEqual(built, [], "sqlite 档不许触碰 PG 建库位（无自动升档）");
  assert.equal(existsSync(join(dir, SQLITE_FILE_NAME)), true);
  store.close();
});

test("DEC-112 ②：postgres 的四条失败腿都停在 postgres 档，失败后也不另开 sqlite 通路", () => {
  const cases = [
    { driver: "mysql", dsnRef: "", secrets: null, reason: "driver-unknown" },
    { driver: "postgres", dsnRef: "", secrets: null, reason: "dsn-missing" },
    {
      driver: "postgres",
      dsnRef: "events",
      secrets: { databases: { events: { dsn: "<postgres DSN>" } } },
      reason: "dsn-placeholder",
    },
    {
      driver: "postgres",
      dsnRef: "events",
      // 真 DSN、但没有建库位：这一支最像「运行期才发现连不上」，也最容易被写成回落
      secrets: pgSecrets(),
      reason: "open-failed",
    },
  ];
  for (const item of cases) {
    const dir = tempRoot();
    const store = openStore(
      enabled({ driver: item.driver, dsnRef: item.dsnRef }),
      item.secrets,
      dir,
      { now, withoutWorker: true },
    );
    const status = store.status();
    assert.equal(
      status.driver,
      item.driver === "mysql" ? "mysql" : "postgres",
      `${item.reason} 之后档位必须还是**配置里那一枚**（裁决后半句的反面：自动换档）`,
    );
    assert.notEqual(status.driver, "sqlite", item.reason);
    // 失败后再写一轮：回落最常见的形状不是改状态，而是「写入时另开一条 sqlite 通路」
    store.enqueue(envelope(1, "chat.raw", { actor: { openId: "o-1" }, text: "档位探针" }));
    store.flushPending();
    assert.equal(store.written, 0, item.reason);
    assert.equal(store.dropped, 0, `${item.reason} 是不可用，不是背压（§5.7 的 dropped 口径）`);
    assert.equal(existsSync(join(dir, SQLITE_FILE_NAME)), false, item.reason);
    assert.equal(store.isOpen, false, item.reason);
    store.close();
  }
});

test("DEC-112 ③：postgres 腿全程用注入句柄——迁移、会话行、事件行都在 PG 侧，sqlite 文件一个都不造", () => {
  const root = tempRoot();
  const dir = join(root, "data");
  const pgFile = join(root, "pg-shaped.db");
  const seen = [];
  const store = openStore(enabled({ driver: "postgres", dsnRef: "events" }), pgSecrets(), dir, {
    now,
    withoutWorker: true,
    sourceKind: "open",
    openPostgres: (dsn) => {
      seen.push(dsn);
      return new DatabaseSync(pgFile);
    },
  });
  assert.deepEqual(seen, [PG_DSN], "建库位吃到的必须是**解析后的 DSN**，不是引用名");
  const status = store.status();
  assert.equal(status.driver, "postgres");
  assert.equal(status.state, "ready");
  assert.equal(status.schemaVersion, 1);
  assert.equal(
    existsSync(join(dir, SQLITE_FILE_NAME)),
    false,
    "postgres 档造出了 sqlite 文件 = 双写",
  );
  assert.equal(
    existsSync(dir),
    false,
    "postgres 档不该建 sqlite 的数据目录（mkdir 只在 sqlite 腿）",
  );

  // 结构与会话行都落在注入句柄上。表 / 索引名单与上面「建表形制」那条逐字相同：
  // 两条腿共用同一份 `defaultMigrations`，所以 PG 句柄上的结构面**必须**与 sqlite 腿同形，
  // 否则收口批换回 Go + 真 PG 时，迁移脚本对不上现盘结构。
  const probe = new DatabaseSync(pgFile);
  try {
    const names = probe
      .prepare(
        "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all()
      .map((r) => `${r.type}:${r.name}`);
    assert.deepEqual(names, [
      "index:idx_events_actor",
      "index:idx_events_ts",
      "index:idx_events_type_ts",
      "index:uq_events_session_seq",
      "table:events",
      "table:schema_migrations",
      "table:sessions",
    ]);
    assert.equal(
      probe.prepare("SELECT id, source FROM sessions").all()[0].source,
      "open",
      "sessions.source 取的是注入的 sourceKind",
    );
    store.enqueue(envelope(1, "chat.raw", { actor: { openId: "o-1" }, text: "PG 档探针" }));
    store.flushPending();
    assert.equal(store.written, 1);
    assert.equal(probe.prepare("SELECT COUNT(*) AS n FROM events").all()[0].n, 1);
    store.close();
    assert.equal(
      probe.prepare("SELECT ended_at FROM sessions").all()[0].ended_at,
      BASE_TS,
      "close 的收尾写在 PG 句柄上（同一份连接，不是另开文件）",
    );
  } finally {
    // Windows 上没关的句柄会把临时目录扣住（本文件头的收尾纪律）
    probe.close();
  }
});

test("DEC-112 ④：迁移在 PG 句柄上失败也只报 postgres/open，不回炉 sqlite", () => {
  const root = tempRoot();
  const dir = join(root, "data");
  const seen = [];
  const store = openStore(enabled({ driver: "postgres", dsnRef: "events" }), pgSecrets(), dir, {
    now,
    withoutWorker: true,
    openPostgres: (dsn) => {
      seen.push(dsn);
      return new DatabaseSync(join(root, "broken.db"));
    },
    // 迁移表换成「第一版就抛」的那一枚：失败点在建库之后、写状态之前
    migrations: [{ version: 1, up: () => assert.fail("注入：迁移在 PG 句柄上失败") }],
  });
  const status = store.status();
  assert.equal(status.driver, "postgres", "迁移失败也不是换档的理由");
  assert.equal(status.state, "unavailable");
  assert.equal(status.reasonCode, "migrate-failed");
  assert.equal(seen.length, 1, "只建一次库；再建一次就是「先 PG 后 sqlite」的换档形状");
  assert.equal(existsSync(join(dir, SQLITE_FILE_NAME)), false);
  store.close();
});

/* ------------------------------------------------------------------ *
 * 闸门顺序与计数（§5.7）
 * ------------------------------------------------------------------ */

test("11 型全开时逐型都能落；关掉某一类只挡它对应的型（映射表覆盖 11 型的自检）", () => {
  const all = Object.fromEntries(PERSIST_CATEGORY_NAMES.map((name) => [name, true]));
  for (const type of PERSIST_EVENT_TYPES) {
    assert.equal(categoryAllows(all, type), true, `11 型里的 ${type} 必须有类别归属`);
  }
  assert.equal(PERSIST_EVENT_TYPES.length, EVENT_TYPES.length);
  assert.equal(categoryAllows(all, "control.ack"), false, "非事件型一律不入库");
  assert.equal(categoryAllows(all, "event.unknown"), false);
  const oneOff = { ...all, metrics: false };
  assert.equal(categoryAllows(oneOff, "metric.like"), false);
  assert.equal(categoryAllows(oneOff, "metric.extended"), false);
  assert.equal(categoryAllows(oneOff, "chat.raw"), true, "关一类不许波及别类");
});

test("入库闸门：非 11 型、类别关闭、载荷非对象三种都是静默忽略，一个 dropped 都不算", () => {
  const dir = tempRoot();
  const store = openStore(
    enabled({ categories: { ...defaultPersistConfig().categories, gift: false } }),
    null,
    dir,
    { now, withoutWorker: true },
  );
  store.enqueue(envelope(1, "chat.raw", { actor: { openId: "o-1" }, text: "甲" }));
  store.enqueue(envelope(2, "event.gift", { actor: { openId: "o-2" }, giftName: "小电视" }));
  store.enqueue(envelope(3, "control.ack", { ok: true }));
  store.enqueue(envelope(4, "chat.cmd", "载荷不是对象"));
  store.enqueue(envelope(5, "chat.cmd", null));
  store.enqueue({
    v: 1,
    type: "chat.cmd",
    seq: 6,
    ts: BASE_TS,
    payload: { actor: {}, text: "缺 v 也算信封" },
  });
  assert.equal(store.queued, 2, "只有 chat.raw(1) 与 chat.cmd(6) 入队");
  assert.equal(store.dropped, 0);
  store.flushPending();
  assert.equal(store.written, 2);
  assert.deepEqual(
    store.queryEvents(10, null, {}).items.map((item) => item.type),
    ["chat.cmd", "chat.raw"],
  );
  store.close();
});

test("队满背压：超出 queueSize 的行计 dropped，且只在第 1 次与每 100 次打日志", () => {
  const dir = tempRoot();
  const log = collectingLog();
  const store = openStore(enabled(), null, dir, {
    now,
    queueSize: 2,
    withoutWorker: true,
    log: log.log,
  });
  for (let seq = 1; seq <= 5; seq += 1) {
    store.enqueue(envelope(seq, "chat.raw", { actor: { openId: "o-1" }, text: `第${seq}条` }));
  }
  assert.equal(store.queued, 2);
  assert.equal(store.dropped, 3);
  assert.equal(log.count("事件落库队列已满"), 1, "背压日志要限流，否则刷屏把别的诊断挤掉");
  assert.equal(DEFAULT_QUEUE_SIZE, 1_024);
  store.close();
});

test("批写节拍：未到 flush 间隔不写，到点写；凑满一批立刻写；写完重新排下一次", () => {
  const dir = tempRoot();
  const manual = new ManualScheduler();
  const store = openStore(enabled(), null, dir, { now, scheduler: manual });
  assert.equal(store.workerRunning, true);
  // 两条定时器：批写 + 保留窗口清理。清理那条与 retentionDays 无关（0 时它自己 no-op），
  // 形制对齐 Go 的 `runWorker`（flushTicker + pruneTicker 同起）
  assert.equal(manual.pending(), 2);
  store.enqueue(envelope(1, "chat.raw", { actor: {}, text: "甲" }));
  assert.equal(store.written, 0, "没到点不许偷偷写");
  manual.advance(FLUSH_INTERVAL_MS - 1);
  assert.equal(store.written, 0, "差一毫秒也不写（定时器值本身是 §5.7 的判据）");
  manual.advance(1);
  assert.equal(store.written, 1);
  assert.equal(manual.pending(), 2, "两条定时器都要重新排上，否则批写只会跑一次");
  const batch = [];
  for (let seq = 1; seq <= BATCH_SIZE; seq += 1) {
    batch.push(
      envelope(1000 + seq, "chat.raw", { actor: { openId: `o-${seq}` }, text: `条${seq}` }),
    );
  }
  for (const item of batch) store.enqueue(item);
  assert.equal(store.written, 1 + BATCH_SIZE, "凑满一批就地排空，不等定时器");
  assert.equal(store.queued, 0);
  store.close();
  assert.equal(manual.pending(), 0, "close 必须摘掉定时器，否则进程收尾后还有回调排队");
});

test("重复 (session, seq) 被唯一索引挡下：written 不谎报，差额进 dropped", () => {
  const dir = tempRoot();
  const store = openStore(enabled(), null, dir, { now, withoutWorker: true });
  const first = envelope(1, "chat.raw", { actor: { openId: "o-1" }, text: "原始" });
  store.enqueue(first);
  store.enqueue({ ...first, payload: { actor: { openId: "o-1" }, text: "重放的同一 seq" } });
  store.flushPending();
  assert.equal(store.written, 1);
  assert.equal(store.dropped, 1);
  assert.equal(store.writeErrors, 0, "唯一索引挡下是预期路径，不算写失败");
  const items = store.queryEvents(10, null, {}).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].text, "原始", "先落的那行赢（ON CONFLICT DO NOTHING 的语义）");
  store.close();
});

test("批写失败：整批计 dropped、状态退 degraded、原因码 write-failed，且网关侧不抛", () => {
  const dir = tempRoot();
  const log = collectingLog();
  const store = openStore(enabled(), null, dir, { now, withoutWorker: true, log: log.log });
  const outside = rawDb(dir);
  outside.exec("DROP TABLE events");
  outside.close();
  store.enqueue(envelope(1, "chat.raw", { actor: {}, text: "甲" }));
  store.enqueue(envelope(2, "chat.cmd", { actor: {}, text: "乙" }));
  store.flushPending();
  const status = store.status();
  assert.equal(status.state, "degraded");
  assert.equal(status.reasonCode, "write-failed");
  assert.equal(status.lastErrorCode, "write-failed");
  assert.equal(status.writeErrors, 1, "一批算一次错误，不按行数放大");
  assert.equal(status.dropped, 2);
  assert.equal(status.written, 0);
  assert.equal(status.lastWriteTs, null, "lastWriteTs 只在写成功时推进（失败批次不许留下时间戳）");
  assert.equal(log.count("批写失败"), 1);
  store.close();
});

test("prune：删的是 ts **早于** cutoff 的行（等于 cutoff 的留着）；开库时清一次，失败只记 lastErrorCode", () => {
  const dir = tempRoot();
  // 窗口右边界随注入时钟走：把时钟推到「一天之后」，cutoff 就落在 BASE_TS
  clock.at = BASE_TS + MS_PER_DAY;
  const cutoff = clock.at - MS_PER_DAY;
  const store = openStore(enabled({ retentionDays: 1 }), null, dir, { now, withoutWorker: true });
  assert.equal(cutoff, BASE_TS);
  // ts = cutoff - 1 出窗；ts = cutoff 正好压线（`DELETE FROM events WHERE ts < ?` 是严格小于）
  store.enqueue(envelope(1, "chat.raw", { actor: {}, text: "出窗" }, cutoff - 1));
  store.enqueue(envelope(2, "chat.raw", { actor: {}, text: "压线" }, cutoff));
  store.enqueue(envelope(3, "chat.raw", { actor: {}, text: "窗内" }, cutoff + 1));
  store.flushPending();
  assert.equal(store.written, 3);
  store.prune();
  assert.deepEqual(
    store.queryEvents(10, null, {}).items.map((item) => item.text),
    ["窗内", "压线"],
    "只删 ts 严格早于 cutoff 的行；压线那行被删掉就是 `<` 写成了 `<=`",
  );
  // 开库时同样按当时的窗口清一次（§5.7「开着开着也要收敛」）：把时钟再推 1ms，新 cutoff
  // 正好压到「窗内」那行上——于是原本压线的出窗，压在新边界的仍然留下（第二处 `<` 证据）。
  clock.at += 1;
  store.close();
  const reopened = openStore(enabled({ retentionDays: 1 }), null, dir, {
    now,
    withoutWorker: true,
  });
  assert.deepEqual(
    reopened.queryEvents(10, null, {}).items.map((item) => item.text),
    ["窗内"],
    "重开库即按新 cutoff 清理，且窗内那行仍压在新边界上",
  );
  const outside = rawDb(dir);
  outside.exec("DROP TABLE events");
  outside.close();
  const before = reopened.status();
  reopened.prune();
  const after = reopened.status();
  assert.equal(after.lastErrorCode, "prune-failed");
  assert.equal(after.writeErrors, before.writeErrors, "清理失败不是写失败，别共用计数");
  assert.equal(after.state, before.state, "清理失败不把库打成 degraded");
});

/* ------------------------------------------------------------------ *
 * 会话轮换与收尾（§5.4）
 * ------------------------------------------------------------------ */

test("rotateSession：旧会话补 ended_at、新会话用新源名；轮换后重放的 seq 不再撞唯一索引", () => {
  const dir = tempRoot();
  const log = collectingLog();
  const store = openStore(enabled(), null, dir, {
    now,
    withoutWorker: true,
    sourceKind: "stub",
    log: log.log,
  });
  const oldId = store.currentSessionId;
  clock.at = BASE_TS + 1_000;
  store.enqueue(envelope(1, "chat.raw", { actor: {}, text: "第一段" }));
  store.flushPending();
  store.rotateSession("open");
  assert.notEqual(store.currentSessionId, oldId);
  assert.equal(log.count("落库会话已轮换"), 1);
  store.enqueue(envelope(1, "chat.raw", { actor: {}, text: "第二段同样 seq=1" }));
  store.flushPending();
  const page = store.queryEvents(10, null, {});
  assert.deepEqual(page.items.map((i) => i.text).sort(), ["第一段", "第二段同样 seq=1"].sort());
  assert.equal(page.items[0].sessionId, store.currentSessionId, "后写的那行属于新会话");
  const db = rawDb(dir);
  const rows = db
    .prepare("SELECT id, ended_at, source FROM sessions ORDER BY started_at, id")
    .all();
  db.close();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, oldId);
  assert.equal(rows[0].ended_at, BASE_TS + 1_000, "旧会话在轮换时刻收口，不是 close 时刻");
  assert.equal(rows[0].source, "stub");
  assert.equal(rows[1].ended_at, null);
  assert.equal(rows[1].source, "open");
  store.close();
});

test("rotateSession 失败（旧会话行不在）：保留旧会话继续写，只打一条 warn，不换 id", () => {
  const dir = tempRoot();
  const log = collectingLog();
  const store = openStore(enabled(), null, dir, { now, withoutWorker: true, log: log.log });
  const kept = store.currentSessionId;
  const outside = rawDb(dir);
  outside.exec("DELETE FROM sessions");
  outside.close();
  store.rotateSession("open");
  assert.equal(store.currentSessionId, kept);
  assert.equal(log.count("轮换落库会话失败"), 1);
  store.enqueue(envelope(1, "chat.raw", { actor: {}, text: "照旧写" }));
  store.flushPending();
  assert.equal(store.written, 1);
  assert.equal(store.queryEvents(10, null, { session: kept }).items.length, 1);
  store.close();
});

test("close：队列尾部就地排水、补上 ended_at、可重复调用；关库后查询抛错而不是回空页", () => {
  const dir = tempRoot();
  const store = openStore(enabled(), null, dir, { now, withoutWorker: true });
  const sessionId = store.currentSessionId;
  store.enqueue(envelope(1, "chat.raw", { actor: {}, text: "尾行" }));
  assert.equal(store.queued, 1);
  store.close();
  assert.equal(store.written, 1, "没凑满一批的尾行必须靠 close 落库（§5.7）");
  assert.equal(store.closedFlag, true);
  store.close(); // 幂等
  assert.equal(store.written, 1);
  store.enqueue(envelope(2, "chat.raw", { actor: {}, text: "关后再来的" }));
  assert.equal(store.dropped, 0, "关闭后的 enqueue 是 no-op，不计背压");
  assert.throws(() => store.queryEvents(10, null, {}), /database not open/);
  const db = rawDb(dir);
  const row = db.prepare("SELECT ended_at FROM sessions WHERE id = ?").get(sessionId);
  db.close();
  assert.equal(row.ended_at, clock.at);
});

/* ------------------------------------------------------------------ *
 * 状态面形制与契约对账
 * ------------------------------------------------------------------ */

test("storage 块十枚键序 = 契约 storage.statusBlockKeys（顺序是 `/status` 的既有判据，不是随便排）", () => {
  const dir = tempRoot();
  const store = openStore(enabled(), null, dir, { now, withoutWorker: true });
  const keys = Object.keys(store.status());
  assert.deepEqual(keys, [...STORAGE_STATUS_KEYS]);
  assert.deepEqual(keys, CONTRACT.storage.statusBlockKeys);
  assert.deepEqual([...PERSIST_DRIVERS], CONTRACT.storage.drivers);
  assert.deepEqual([...STORAGE_STATES], CONTRACT.storage.states);
  assert.deepEqual([...STORAGE_REASON_CODES], CONTRACT.storage.reasonCodes);
  assert.deepEqual([...PERSIST_CATEGORY_NAMES], CONTRACT.storage.categories);
  assert.deepEqual([...PERSIST_EVENT_TYPES], CONTRACT.storage.eventTypes);
  assert.equal(SQLITE_FILE_NAME, CONTRACT.storage.sqliteFile);
  assert.deepEqual(
    [BATCH_SIZE, FLUSH_INTERVAL_MS, DEFAULT_QUEUE_SIZE],
    [64, 500, 1_024],
    "批参数是 §5.7 的固定值（不随配置变），这里钉死数值本身而不是让它自己等于自己",
  );
  assert.deepEqual(Object.keys(disabledStorageStatus()), CONTRACT.storage.statusBlockKeys);
  store.close();
});

test("parsePersistConfig：缺段按默认、类型不对的键不覆盖（一枚写错类型的 enabled 不许建库）", () => {
  assert.deepEqual(parsePersistConfig(undefined), defaultPersistConfig());
  assert.deepEqual(parsePersistConfig({}), defaultPersistConfig());
  assert.equal(parsePersistConfig({ persist: { enabled: "true" } }).enabled, false);
  assert.equal(parsePersistConfig({ persist: { enabled: 1 } }).enabled, false);
  assert.equal(parsePersistConfig({ persist: "不是对象" }).enabled, false);
  const parsed = parsePersistConfig({
    persist: {
      enabled: true,
      driver: "postgres",
      dsnRef: "events",
      retentionDays: 7.8,
      categories: { chat: false, pin: false, unknownKey: true, enter: true },
    },
  });
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.driver, "postgres");
  assert.equal(parsed.dsnRef, "events");
  assert.equal(parsed.retentionDays, 7, "小数截断（Go 侧 int 解析同档）");
  assert.equal(parsed.categories.chat, false);
  assert.equal(parsed.categories.enter, true, "默认关的一类可以被显式打开");
  assert.equal(parsed.categories.pin, false);
  assert.equal(
    Object.keys(parsed.categories).length,
    PERSIST_CATEGORY_NAMES.length,
    "未知键不许混进开关表",
  );
});

/* ------------------------------------------------------------------ *
 * 行形制（domain 层的纯判定）
 * ------------------------------------------------------------------ */

test("rowFromEnvelope：seq/ts 取整、uid 缺省是 null 不是 0、payload 存原文", () => {
  const row = rowFromEnvelope(
    {
      v: 1,
      type: "event.sc",
      seq: "3",
      ts: 1_700_000_000_500.7,
      payload: {
        actor: { openId: "o-9", uid: 42, nickname: "甲" },
        amount: 2000,
        text: "打赏说明",
      },
    },
    1_700_000_001_000,
  );
  assert.equal(row.seq, 0, "seq 是字符串 ⇒ 与 Go 的 int64FromValue 同档，收成 0 而不是报错");
  assert.equal(row.ts, 1_700_000_000_500);
  assert.equal(row.receivedAt, 1_700_000_001_000);
  assert.equal(row.text, "打赏说明");
  assert.equal(row.actorOpenId, "o-9");
  assert.equal(row.actorUid, 42);
  assert.equal(row.actorNickname, "甲");
  assert.equal(
    row.payload,
    JSON.stringify({
      actor: { openId: "o-9", uid: 42, nickname: "甲" },
      amount: 2000,
      text: "打赏说明",
    }),
  );
  assert.equal("sessionId" in row, false, "会话号由存储层在入队时刻盖");
});

test("rowFromEnvelope 的 text 规则与拒绝面：text 优先、guard 退到档位、其余空串", () => {
  const mk = (type, payload) =>
    rowFromEnvelope({ v: 1, type, seq: 1, ts: BASE_TS, payload }, BASE_TS);
  assert.equal(mk("chat.raw", { actor: {}, text: "弹幕" }).text, "弹幕");
  assert.equal(mk("chat.raw", { actor: {}, text: "" }).text, "");
  assert.equal(mk("event.guard", { actor: {}, tier: "总督" }).text, "总督");
  assert.equal(mk("event.guard", { actor: {}, tier: 3 }).text, "", "档位不是字符串就不外显");
  assert.equal(mk("event.gift", { actor: {}, giftName: "小电视" }).text, "");
  assert.equal(
    mk("event.gift", { actor: { uid: 0 }, giftName: "x" }).actorUid,
    0,
    "uid=0 是合法旧值，不得当缺省",
  );
  assert.equal(mk("event.gift", { actor: { uid: Number.NaN } }).actorUid, null);
  assert.equal(mk("enter.note", { actor: {}, note: "进场备注" }).text, "");
  assert.equal(mk("control.ack", { ok: true }), null);
  assert.equal(mk("chat.cmd", []), null);
  assert.equal(mk("chat.cmd", null), null);
  assert.equal(rowFromEnvelope(null, BASE_TS), null);
  assert.equal(rowFromEnvelope(undefined, BASE_TS), null);
});

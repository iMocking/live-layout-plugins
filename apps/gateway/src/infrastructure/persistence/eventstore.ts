/**
 * 事件落库存储（Node 载体移植；判据 DEC-87 / DEC-88 / REQ-56 / REQ-57 / REQ-58 / §5.4 §5.7，
 * 对位 Go 件 `internal/eventstore/store.go` + `migrate.go` + `sink.go` + `status.go`）
 *
 * **失败隔离是本件的第一条不变量**（DEC-88 的「落库是旁路」）：开库 / 迁移 / 写失败
 * 都不抛给网关，一律收成状态面的 `state` + `reasonCode`。播出面与 `/status` 在库坏掉时
 * 必须照常工作——Go 侧同形，且 cmd 在 `enabled=false` 时连 `Open` 都不调（本侧由
 * 组合根 `main.ts` 守住同一条：不建目录、不读驱动、不碰文件系统）。
 *
 * 三处**刻意偏离 Go 实现**，收口批要一并回看：
 *  1. **驱动**：sqlite 走 Node 内置 `node:sqlite`（`DatabaseSync`，同步 API），
 *     而 Go 侧是 `glebarez/sqlite`（纯 Go 实现）+ GORM。`postgres` 一侧本载体**没有驱动**：
 *     配置面与 DSN 三态判定逐字移植（`dsn-missing` / `dsn-placeholder` 都会照念），
 *     但真正去连那一步收成 `open-failed` 并打一条说明日志——登记为载体边界，
 *     不是「postgres 支持已验证」（详见 DEC-111）。
 *  2. **并发原语整体消失**：Go 的 `stateMu` / `sessionMu` / `queueMu` / `rotateMu` /
 *     `atomic.*` 全都不需要——本侧是单线程事件循环 + 同步 sqlite 驱动，任意两次
 *     `enqueue` / `flush` / `rotateSession` 之间不会交错。计数器因此是普通字段。
 *     这条偏离的前提（同一轮 tick 内不会有人插进来改 `sessionID`）写在 `flushPending()` 上。
 *  3. **`close()` 不需要 2s 等待**：Go 的批写在 goroutine 里，`Close` 要等它跑完
 *     （`select { case <-s.done; case <-timer.C: }`）；本侧 flush 是同步函数，
 *     排水在 `close()` 这一次调用里就地完成，因此不存在「超时但还有行没写」的窗口。
 *     `CLOSE_DRAIN_TIMEOUT_MS` 保留给调度位清理，不再承担等待语义。
 *
 * 不引任何新依赖：`node:sqlite` 是 Node 24 内置（本机 v24.21.0 现读可用，无实验警告）。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SecretsDocument } from "@soforge/live-layout-shared/server";
import { resolveDsn } from "@soforge/live-layout-shared/server";
import {
  isPersistEventType,
  rowFromEnvelope,
  type EventRow,
} from "../../domain/event/event-row.js";
import {
  BATCH_SIZE,
  CLOSE_DRAIN_TIMEOUT_MS,
  DEFAULT_QUEUE_SIZE,
  FLUSH_INTERVAL_MS,
  MS_PER_DAY,
  PRUNE_INTERVAL_MS,
  SQLITE_FILE_NAME,
  STORAGE_REASON_CODES,
  STORAGE_STATES,
  categoryAllows,
  type PersistConfig,
  type StorageReasonCode,
  type StorageState,
} from "../../domain/config/persist-config.js";
import { realScheduler, type Scheduler } from "../source/stub-source.js";
import { countEvents, listSessions, queryEvents, type EventFilters } from "./eventstore-query.js";

/** 诊断出口（层名由接线方决定，Go 侧用 `gateway`；本包因此不 import 日志器，与 openlive 同形制） */
export type PersistLog = (
  level: "debug" | "info" | "warn" | "error",
  msg: string,
  fields?: Record<string, unknown>,
) => void;

/**
 * 一版迁移。`up` 收到的是**同一个** sqlite 句柄（本侧没有 GORM 的 `*gorm.DB` 抽象，
 * 也不打算再造一层：载体的目的是把判定跑通，收口时这枚件整体删掉）。
 */
export interface Migration {
  version: number;
  name: string;
  up?: (db: DatabaseSync) => void;
}

/**
 * v1 的唯一一版：三张表 + 四条索引。
 *
 * DDL 是**手写**的，形制对齐 GORM 按 `models.go` 的 tag 生成的那一套（表名、列名、
 * 复合唯一索引的列序 `session_id, seq`、三条普通索引的名字）。两侧共用
 * `data/events.local.sqlite`，所以列名与索引名必须同名，否则后启动的一侧会在同一份库里
 * 建出第二套表。**逐字 DDL 文本没有与 GORM 产物做过 diff**（sqlite 是动态类型，
 * `size:32` 那类 tag 在 GORM 的 sqlite 方言里落到 `text`），这条登记在 DEC-111 未证里。
 */
export function defaultMigrations(): Migration[] {
  return [
    {
      version: 1,
      name: "init_events_sessions_schema_migrations",
      up: (db) => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS "schema_migrations" (
            "version" integer NOT NULL PRIMARY KEY AUTOINCREMENT,
            "name" text NOT NULL,
            "applied_at" integer NOT NULL
          );
          CREATE TABLE IF NOT EXISTS "events" (
            "id" integer PRIMARY KEY AUTOINCREMENT,
            "session_id" text NOT NULL,
            "seq" integer NOT NULL,
            "ts" integer NOT NULL,
            "received_at" integer NOT NULL,
            "type" text NOT NULL,
            "actor_open_id" text NOT NULL DEFAULT '',
            "actor_uid" integer,
            "actor_nickname" text DEFAULT '',
            "text" text DEFAULT '',
            "payload" text NOT NULL
          );
          CREATE TABLE IF NOT EXISTS "sessions" (
            "id" text NOT NULL PRIMARY KEY,
            "started_at" integer NOT NULL,
            "ended_at" integer,
            "source" text NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS "uq_events_session_seq" ON "events" ("session_id","seq");
          CREATE INDEX IF NOT EXISTS "idx_events_ts" ON "events" ("ts");
          CREATE INDEX IF NOT EXISTS "idx_events_type_ts" ON "events" ("type","ts");
          CREATE INDEX IF NOT EXISTS "idx_events_actor" ON "events" ("actor_open_id");
        `);
      },
    },
  ];
}

/** `/status.storage` 的十枚键载荷（键序 = 契约 `storage.statusBlockKeys`） */
export interface StorageStatus {
  enabled: boolean;
  state: StorageState;
  driver: string;
  reasonCode: string | null;
  written: number;
  dropped: number;
  writeErrors: number;
  lastErrorCode: string | null;
  lastWriteTs: number | null;
  schemaVersion: number;
}

/** 未注入存储、或配置关闭时的固定快照（对位 Go `disabledStorageStatus`，两侧同形制） */
export function disabledStorageStatus(): StorageStatus {
  return {
    enabled: false,
    state: "disabled",
    driver: "",
    reasonCode: null,
    written: 0,
    dropped: 0,
    writeErrors: 0,
    lastErrorCode: null,
    lastWriteTs: null,
    schemaVersion: 0,
  };
}

export interface EventStoreOptions {
  queueSize?: number;
  now?: () => number;
  scheduler?: Scheduler;
  flushIntervalMs?: number;
  pruneIntervalMs?: number;
  log?: PersistLog;
  /** 覆盖迁移表（迁移失败注入用） */
  migrations?: Migration[];
  /** 当前生效源 kind，写进 `sessions.source` */
  sourceKind?: string;
  /** 不起批写调度（背压测试用；`close()` 同步排水） */
  withoutWorker?: boolean;
  /** postgres 的建库位（测试注入；缺省表示本载体没有 PG 驱动） */
  openPostgres?: (dsn: string) => DatabaseSync | null;
}

const newSessionId = (): string => randomBytes(16).toString("hex");

/**
 * 落库存储本体。
 *
 * 构造即完成「开库 → 迁移 → 建 sessions 行 → 起批写」，任何一步失败都退化成
 * `unavailable` 状态并返回**可用对象**（Go 的 `Open` 永不返回 nil，本侧同理：
 * 调用方不需要判空，也就不会有人把判空写成抛错）。
 */
export class EventStore {
  private readonly cfg: PersistConfig;
  private readonly queueSize: number;
  private readonly flushIntervalMs: number;
  private readonly pruneIntervalMs: number;
  private readonly migrations: Migration[];
  private readonly sourceKind: string;
  private readonly now: () => number;
  private readonly scheduler: Scheduler;
  private readonly log: PersistLog | undefined;
  private readonly openPostgres: ((dsn: string) => DatabaseSync | null) | undefined;

  private readonly enabledFlag: boolean;
  private stateValue: StorageState = "disabled";
  private driverValue = "";
  private reasonCodeValue = "";
  private lastErrorCodeValue = "";
  private lastWriteTsValue: number | null = null;
  private schemaVersionValue = 0;

  written = 0;
  dropped = 0;
  writeErrors = 0;

  private db: DatabaseSync | null = null;
  private sessionId = "";
  private accepting = false;
  private readonly queue: EventRow[] = [];
  private flushHandle: number | null = null;
  private pruneHandle: number | null = null;
  private workerStarted = false;
  private closed = false;

  constructor(
    cfg: PersistConfig,
    secrets: SecretsDocument | null,
    dataDir: string,
    opts: EventStoreOptions = {},
  ) {
    this.cfg = cfg;
    this.queueSize = opts.queueSize && opts.queueSize >= 1 ? opts.queueSize : DEFAULT_QUEUE_SIZE;
    this.flushIntervalMs =
      opts.flushIntervalMs && opts.flushIntervalMs > 0 ? opts.flushIntervalMs : FLUSH_INTERVAL_MS;
    this.pruneIntervalMs = opts.pruneIntervalMs ?? PRUNE_INTERVAL_MS;
    this.migrations = opts.migrations ?? defaultMigrations();
    this.sourceKind = opts.sourceKind && opts.sourceKind !== "" ? opts.sourceKind : "stub";
    this.now = opts.now ?? (() => Date.now());
    this.scheduler = opts.scheduler ?? realScheduler;
    this.log = opts.log;
    this.withoutWorker = opts.withoutWorker === true;
    this.openPostgres = opts.openPostgres;
    this.enabledFlag = cfg.enabled;
    if (!this.enabledFlag) return; // 状态留在 disabled：disabled 快照与「未注入」同形（§5.8）
    this.open(secrets, dataDir);
  }

  private readonly withoutWorker: boolean;

  private open(secrets: SecretsDocument | null, dataDir: string): void {
    const driver = this.cfg.driver;
    if (!PERSIST_DRIVER_VALUES.includes(driver)) {
      this.setUnavailable(driver, "driver-unknown");
      return;
    }
    const handle = driver === "sqlite" ? this.openSqlite(dataDir) : this.openPg(secrets);
    if (!handle) return; // openSqlite / openPg 自己念过 unavailable
    let version: number;
    try {
      version = runMigrations(handle, this.now, this.migrations);
    } catch (error) {
      this.warn("迁移落库结构失败，落库降级为不可用", error);
      closeQuietly(handle);
      this.setUnavailable(driver, "migrate-failed");
      return;
    }
    const sid = newSessionId();
    const startedAt = this.now();
    try {
      handle
        .prepare("INSERT INTO sessions (id, started_at, ended_at, source) VALUES (?, ?, NULL, ?)")
        .run(sid, startedAt, this.sourceKind);
    } catch (error) {
      this.warn("建落库会话失败，落库降级为不可用", error);
      closeQuietly(handle);
      this.setUnavailable(driver, "open-failed");
      return;
    }
    this.db = handle;
    this.sessionId = sid;
    this.stateValue = "ready";
    this.driverValue = driver;
    this.reasonCodeValue = "";
    this.schemaVersionValue = version;
    this.accepting = true;
    if (this.cfg.retentionDays > 0) this.prune();
    if (!this.withoutWorker) {
      this.workerStarted = true;
      this.armFlush();
      if (this.pruneIntervalMs > 0) this.armPrune();
    }
  }

  /** sqlite：先建目录（`enabled=false` 时根本不会走到这里，这是 DEC-88 的可核对面） */
  private openSqlite(dataDir: string): DatabaseSync | null {
    try {
      mkdirSync(dataDir, { recursive: true });
      const file = resolve(join(dataDir, SQLITE_FILE_NAME));
      const db = new DatabaseSync(file);
      // busy_timeout / WAL 与 Go 侧 DSN 上的两条 pragma 同值；单连接（Go 是
      // `SetMaxOpenConns(1)`）在本侧是天然事实：同步驱动 + 单线程，不存在第二个连接。
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA journal_mode = WAL");
      return db;
    } catch (error) {
      this.warn("打开落库文件失败，落库降级为不可用", error);
      this.setUnavailable("sqlite", "open-failed");
      return null;
    }
  }

  /**
   * postgres：DSN 三态判定逐字移植（`dsn-missing` / `dsn-placeholder` 都在**碰网络之前**就念出来），
   * 缺省没有建库位 ⇒ 收成 `open-failed`。这不是偷懒：载体不引 PG 驱动（一条依赖都不加），
   * 而「配置面已解析」与「已连上并跑通」是两件事，后者只在 Go 侧证过。
   */
  private openPg(secrets: SecretsDocument | null): DatabaseSync | null {
    const resolved = resolveDsn(secrets, this.cfg.dsnRef);
    if (resolved.state === "missing") {
      this.setUnavailable("postgres", "dsn-missing");
      return null;
    }
    if (resolved.state === "placeholder") {
      this.setUnavailable("postgres", "dsn-placeholder");
      return null;
    }
    const handle = this.openPostgres?.(resolved.dsn ?? "") ?? null;
    if (!handle) {
      this.log?.(
        "warn",
        "postgres 落库在 Node 载体上没有驱动，只完成 DSN 判定（收口批在 Go 侧验证）",
        { dsnRef: this.cfg.dsnRef },
      );
      this.setUnavailable("postgres", "open-failed");
      return null;
    }
    return handle;
  }

  private setUnavailable(driver: string, reason: StorageReasonCode): void {
    this.accepting = false;
    this.stateValue = "unavailable";
    this.driverValue = driver;
    this.reasonCodeValue = reason;
  }

  private warn(detail: string, error: unknown): void {
    this.log?.("warn", `落库旁路失败（不影响播出面）：${detail}`, {
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  /** 当前用于盖行的会话（Go 的 `currentSessionID`） */
  get currentSessionId(): string {
    return this.sessionId;
  }

  get isOpen(): boolean {
    return this.db !== null;
  }

  /**
   * 接收一条事件信封：永不阻塞、永不抛。
   *
   * 三道闸门按 Go `sink.go:12-27` 同序：非 11 型 → 静默忽略；类别开关关闭 → 静默忽略；
   * 载荷不是对象 → 静默忽略（`rowFromEnvelope` 给 null）。**只有队列满才算 `dropped`**，
   * 这条区分是 §5.7 判据「dropped 涨说明背压」能成立的前提。
   * 会话号在**入队时刻**现取（Go 的 `row.SessionID = s.currentSessionID()` 同位），
   * 不在 `rowFromEnvelope` 里盖——那里看不到轮换。
   */
  enqueue(envelope: unknown): void {
    if (!this.enabledFlag || !this.accepting || this.closed) return;
    const type = (envelope as { type?: unknown }).type;
    if (typeof type !== "string" || !isPersistEventType(type)) return;
    if (!categoryAllows(this.cfg.categories, type)) return;
    const row = rowFromEnvelope(envelope as never, this.now());
    if (!row) return;
    if (this.queue.length >= this.queueSize) {
      this.dropped += 1;
      if (this.dropped === 1 || this.dropped % 100 === 0) this.warnDrop(this.dropped);
      return;
    }
    this.queue.push({ ...row, sessionId: this.sessionId });
    if (!this.withoutWorker && this.queue.length >= BATCH_SIZE) this.flushPending();
  }

  /**
   * 排一次批写（对位 Go `flushBatch`）。
   *
   * 「同一轮 tick 内不会有人插进来」是这里能直接用 `this.sessionId` 与 `this.queue`
   * 的原因（文件头偏离 2）。写失败 ⇒ `degraded` + `write-failed`，且整批计入 `dropped`；
   * 同 `(session_id, seq)` 的重复行被 `INSERT OR IGNORE` 静默跳过 ⇒ 差额计入 `dropped`，
   * 不让 `written` 谎报全部落库（Go 用 `RowsAffected` 做同一件事）。
   */
  flushPending(): void {
    const rows = this.queue.splice(0, this.queue.length);
    if (rows.length === 0) return;
    const db = this.db;
    if (!db) {
      this.dropped += rows.length;
      return;
    }
    let affected = 0;
    try {
      db.exec("BEGIN");
      try {
        const stmt = db.prepare(
          `INSERT OR IGNORE INTO events
             (session_id, seq, ts, received_at, type, actor_open_id, actor_uid, actor_nickname, text, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const row of rows) {
          const res = stmt.run(
            row.sessionId,
            row.seq,
            row.ts,
            row.receivedAt,
            row.type,
            row.actorOpenId,
            row.actorUid,
            row.actorNickname,
            row.text,
            row.payload,
          );
          affected += Number(res.changes);
        }
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* 事务已自己结束 */
        }
        throw error;
      }
    } catch (error) {
      this.writeErrors += 1;
      this.dropped += rows.length;
      this.stateValue = "degraded";
      this.reasonCodeValue = "write-failed";
      this.lastErrorCodeValue = "write-failed";
      this.warn("批写失败", error);
      return;
    }
    if (affected < rows.length) this.dropped += rows.length - affected;
    if (affected > 0) {
      this.written += affected;
      this.lastWriteTsValue = this.now();
    }
  }

  /** 按 ts 删早于保留窗口的事件；失败只记 `lastErrorCode`（不算 `writeErrors`，与 Go 同档） */
  prune(): void {
    const db = this.db;
    if (!db || this.cfg.retentionDays <= 0) return;
    const cutoff = this.now() - this.cfg.retentionDays * MS_PER_DAY;
    try {
      db.prepare("DELETE FROM events WHERE ts < ?").run(cutoff);
    } catch (error) {
      this.lastErrorCodeValue = "prune-failed";
      this.warn("清理过期事件失败", error);
    }
  }

  /**
   * 数据源重启时结束旧会话并新建一行（§5.4）。
   *
   * 源内 `seq` 会从 1 重放，不换会话就会撞 `uq_events_session_seq` 被静默丢光——这条
   * 是「落库看着正常、行数却不涨」的唯一成因，所以它在**换源之后、挂新源之前**调用
   * （装配层 `restartSource` 的顺序即此），且首挂载不走这里（否则白建一行）。
   * disabled / unavailable / 已关闭是 no-op；任何失败只记日志并保留旧会话。
   */
  rotateSession(source: string): void {
    const db = this.db;
    if (!db || !this.accepting || this.closed) return;
    const oldId = this.sessionId;
    if (oldId === "") return;
    const next = newSessionId();
    const at = this.now();
    try {
      db.exec("BEGIN");
      try {
        const ended = db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ?").run(at, oldId);
        if (Number(ended.changes) !== 1) {
          throw new Error(`旧会话未找到（rows affected = ${ended.changes}）`);
        }
        db.prepare(
          "INSERT INTO sessions (id, started_at, ended_at, source) VALUES (?, ?, NULL, ?)",
        ).run(next, at, source);
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* 事务已自己结束 */
        }
        throw error;
      }
    } catch (error) {
      this.warn("轮换落库会话失败（保留旧会话继续运行）", error);
      return;
    }
    this.sessionId = next;
    this.log?.("info", "数据源重启，落库会话已轮换", { sessionId: next, source });
  }

  /** `/status.storage` 快照（键序 = 契约十枚；Go 的 `Status()`） */
  status(): StorageStatus {
    return {
      enabled: this.enabledFlag,
      state: this.stateValue,
      driver: this.driverValue,
      reasonCode: this.reasonCodeValue === "" ? null : this.reasonCodeValue,
      written: this.written,
      dropped: this.dropped,
      writeErrors: this.writeErrors,
      lastErrorCode: this.lastErrorCodeValue === "" ? null : this.lastErrorCodeValue,
      lastWriteTs: this.lastWriteTsValue,
      schemaVersion: this.schemaVersionValue,
    };
  }

  /* ---------------- 只读查询面（薄封装，形制在 eventstore-query.ts） ---------------- */

  queryEvents(
    limit: number,
    before: number | null,
    filters: EventFilters,
  ): { ok: true; items: unknown[]; nextCursor: string | null } {
    return queryEvents(this.requireDb(), limit, before, filters);
  }

  countEvents(filters: EventFilters): { ok: true; total: number; byType: Record<string, number> } {
    return countEvents(this.requireDb(), filters);
  }

  listSessions(limit: number): { ok: true; items: unknown[] } {
    return listSessions(this.requireDb(), limit);
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new Error("eventstore: database not open");
    return this.db;
  }

  /**
   * 关闭：停止接收 → 就地排水 → 补 `sessions.ended_at` → 关文件 → 摘定时器。
   * 可重复调用（`closeOnce` 的等价物是 `this.closed`）。
   */
  close(): void {
    if (!this.enabledFlag || this.closed) return;
    this.closed = true;
    this.accepting = false;
    if (this.flushHandle !== null) this.scheduler.clearTimeout(this.flushHandle);
    if (this.pruneHandle !== null) this.scheduler.clearTimeout(this.pruneHandle);
    this.flushHandle = null;
    this.pruneHandle = null;
    this.flushPending();
    const db = this.db;
    if (db) {
      const sid = this.sessionId;
      if (sid !== "") {
        try {
          db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ?").run(this.now(), sid);
        } catch {
          /* 收尾补不上 ended_at 只是历史行少一格，不值得再抛 */
        }
      }
      closeQuietly(db);
      this.db = null;
    }
    this.workerStarted = false;
  }

  /** 关库后再取状态仍是最后一次已知形状（Go 的 `Close` 不重置状态字段） */
  get closedFlag(): boolean {
    return this.closed;
  }

  get workerRunning(): boolean {
    return this.workerStarted;
  }

  /** 供测试与状态面核对：当前排队的行数 */
  get queued(): number {
    return this.queue.length;
  }

  private armFlush(): void {
    this.flushHandle = this.scheduler.setTimeout(() => {
      this.flushPending();
      if (this.accepting && !this.closed) this.armFlush();
    }, this.flushIntervalMs);
  }

  private armPrune(): void {
    this.pruneHandle = this.scheduler.setTimeout(() => {
      this.prune();
      if (this.accepting && !this.closed) this.armPrune();
    }, this.pruneIntervalMs);
  }

  private warnDrop(n: number): void {
    this.log?.("warn", "事件落库队列已满，丢弃事件", { dropped: n });
  }
}

/** `driver-unknown` 的判定集：契约 `storage.drivers` 的两枚（不是「本载体能连的两枚」） */
const PERSIST_DRIVER_VALUES: readonly string[] = ["sqlite", "postgres"];

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    /* 已关闭的句柄再关一次不是错误 */
  }
}

/**
 * 读到当前最大 version、只跑更高版本，返回最新版本号（对位 Go `migrate`）。
 * 每版一个事务：建表与插 `schema_migrations` 行同生共死，失败回滚不留半套表。
 */
export function runMigrations(
  db: DatabaseSync,
  now: () => number,
  migrations: Migration[],
): number {
  let current = 0;
  const has = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (has) {
    const row = db
      .prepare("SELECT COALESCE(MAX(version), 0) AS max FROM schema_migrations")
      .get() as {
      max: number;
    };
    current = Number(row.max);
  }
  for (const m of migrations) {
    if (m.version <= current) continue;
    db.exec("BEGIN");
    try {
      m.up?.(db);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        m.version,
        m.name,
        now(),
      );
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* 事务已自己结束 */
      }
      throw error;
    }
    current = m.version;
  }
  return current;
}

/** 状态四枚与原因码七枚的全集（测试与 `/status` 文案核对用，取契约顺序） */
export const STORAGE_STATE_VALUES: readonly string[] = STORAGE_STATES;
export const STORAGE_REASON_VALUES: readonly string[] = STORAGE_REASON_CODES;

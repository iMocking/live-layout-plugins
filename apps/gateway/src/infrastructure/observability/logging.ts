/**
 * 结构化日志（T-1.2 / DEC-26 / REQ-34 / AC-A-28）
 *
 * 一行一条 JSON（NDJSON），字段固定：`level` / `ts` / `layer` / `msg` + 业务字段。
 * `layer` 是 AC-A-28 那条「断链可从日志判断故障位置」的支点：
 *   `config` / `bind` / `transport.ws` / `transport.http` / `source.stub` / `hub` / `pin` / `redact`
 *
 * **写出去之前一定过 `redactRecord()` + `scrubText()`**，并且内存里也只留脱敏后的行 ——
 * 否则「日志不落密钥」会变成「日志在内存里落密钥」。
 * 不接任何远端上报（DEC-26：不做 analytics、不做崩溃上报）。
 */
import { redactRecord, findLeaks, type LeakHit } from "../../domain/support/redact.js";
import { DEFAULT_GIFT_COIN } from "@soforge/live-layout-shared/server";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  level: LogLevel;
  ts: number;
  layer: LogLayer;
  msg: string;
  fields: Record<string, unknown>;
}

export type LogLayer =
  | "config"
  | "bind"
  | "transport.ws"
  | "transport.http"
  | "source.stub"
  /**
   * 官方通道（Node 载体移植，DEC-110）。层名由**接线方**决定而不是源内部自定，
   * 与 Go 侧 `internal/transport/openlive.go` 把 `"openlive"` 传给 `log.Debug` 同形制；
   * 这里改用 `source.*` 前缀是为了让日志检索面上「数据源三通道」成一个族。
   * 注意：契约件的 12 枚层名表（`scripts/lib/contract-pack.mjs` 的 `LOG_LAYERS`，
   * 由 Go 侧 pack_test 钉住）**不含**本层，也不该为此重生成（DEC-108 ③）。
   */
  | "source.open"
  | "hub"
  | "pin"
  /** 当日计划的读写（DEC-51；只报条数 / rev / 原因码，条目正文不进日志） */
  | "rundown"
  /** 不上屏名单的重读与追加（REQ-17 / DEC-51；同上，行内容不进日志） */
  | "filter"
  /** 主题保存与广播（DEC-61～DEC-64；只报 rev / 模板 / 风格 / 字段路径，主题正文不进日志） */
  | "theme"
  /**
   * 落库开关写通道（DEC-112）。层名逐字对齐 Go 的 `internal/hub/inbound.go:384` 起那几处
   * `log.Warn("storage", …)` / `log.Info("storage", …)`；只报 rev / 原因码 / 是否需重启，
   * 配置正文与凭据引用值都不进日志（REQ-34）。
   */
  | "storage"
  /**
   * 本机凭据写通道（DEC-112）。对位 Go 的 `inbound.go:442` 与 `secretscfg.go:118` 两处
   * `"secrets"` 层名。**这一层的存在本身是脱敏义务的一部分**：改凭据的日志只能报引用名与
   * 布尔结果，值一律不外显（DEC-87 / REQ-34）。
   *
   * 与 `source.open` 同理（DEC-110）：契约件那张 12 枚层名表未列 `storage` / `secrets`
   * ——Go 侧现网也在往那两枚层名写日志，表本身就没收；按 DEC-108 ③ 不为此重生成契约包。
   */
  | "secrets"
  | "redact"
  | "gateway";

export interface LoggerOptions {
  now?: () => number;
  /** 输出去向；默认 process.stdout。测试用内存 sink（同时充当 ring buffer 的来源） */
  sink?: (line: string) => void;
  /** 级别下限 */
  level?: LogLevel;
  /** 内存里保留多少行已脱敏日志，供状态端点自检与测试扫描 */
  keepLines?: number;
}

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export const DEFAULT_LOG_LEVEL: LogLevel = "info";

export class GatewayLogger {
  private readonly now: () => number;
  private readonly sink: (line: string) => void;
  private readonly minRank: number;
  private readonly keep: number;
  private readonly ring: LogRecord[] = [];
  private readonly counts: Record<LogLevel, number> = { debug: 0, info: 0, warn: 0, error: 0 };
  /** 脱敏层自己丢掉了多少字段值（可观测性：闸门也要能被审计） */
  private redactions = 0;

  constructor(opts: LoggerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.keep = Math.max(8, opts.keepLines ?? 200);
    this.minRank = LEVEL_RANK[opts.level ?? DEFAULT_LOG_LEVEL];
    this.sink =
      opts.sink ??
      ((line: string) => {
        process.stdout.write(`${line}\n`);
      });
  }

  log(level: LogLevel, layer: LogLayer, msg: string, fields: Record<string, unknown> = {}): void {
    this.counts[level] += 1;
    if (LEVEL_RANK[level] < this.minRank) return;
    const safeFields = redactRecord(fields) as Record<string, unknown>;
    const safeMsg = redactRecord(msg) as string;
    const record: LogRecord = { level, ts: this.now(), layer, msg: safeMsg, fields: safeFields };
    this.ring.push(record);
    while (this.ring.length > this.keep) this.ring.shift();
    this.sink(serialize(record));
  }

  debug(layer: LogLayer, msg: string, fields?: Record<string, unknown>): void {
    this.log("debug", layer, msg, fields);
  }
  info(layer: LogLayer, msg: string, fields?: Record<string, unknown>): void {
    this.log("info", layer, msg, fields);
  }
  warn(layer: LogLayer, msg: string, fields?: Record<string, unknown>): void {
    this.log("warn", layer, msg, fields);
  }
  error(layer: LogLayer, msg: string, fields?: Record<string, unknown>): void {
    this.log("error", layer, msg, fields);
  }

  /** 已脱敏的日志行（状态端点 / 测试读这个，不读原始入参） */
  lines(): string[] {
    return this.ring.map(serialize);
  }

  records(): LogRecord[] {
    return this.ring.map((r) => ({ ...r, fields: { ...r.fields } }));
  }

  byLayer(layer: LogLayer): LogRecord[] {
    return this.records().filter((r) => r.layer === layer);
  }

  levelCounts(): Record<LogLevel, number> {
    return { ...this.counts };
  }

  /** 自检：内存里的日志是否还有敏感形态（AC-A-28 的可执行部分） */
  audit(): { checked: number; leaks: LeakHit[]; redactions: number } {
    const leaks = this.lines().flatMap((line) => findLeaks(line));
    return { checked: this.ring.length, leaks, redactions: this.redactions };
  }

  noteRedaction(): void {
    this.redactions += 1;
  }

  /** 供 ops 面板展示：日志格式与体量，不含内容 */
  describe(): Record<string, unknown> {
    return {
      format: "ndjson",
      keptInMemory: this.ring.length,
      capacity: this.keep,
      levelCounts: this.levelCounts(),
      minLevel: Object.keys(LEVEL_RANK).find((k) => LEVEL_RANK[k as LogLevel] === this.minRank),
    };
  }
}

export function serialize(record: LogRecord): string {
  // 业务字段先铺，固定键后写 —— 字段名撞车时不让调用方覆盖 level/ts/msg
  return JSON.stringify({
    ...record.fields,
    level: record.level,
    ts: record.ts,
    layer: record.layer,
    msg: record.msg,
  });
}

/** 空日志器：库函数默认参数用，绝不写 stdout（测试与「只要状态不要日志」的场景） */
export function silentLogger(): GatewayLogger {
  return new GatewayLogger({ sink: () => {}, level: "error" });
}

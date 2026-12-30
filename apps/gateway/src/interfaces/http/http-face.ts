/**
 * HTTP 面（DDD 分层批自 `apps/gateway/src/server.ts` 拆出的「路由面」；判据出处随原文件：
 * T-1.2 / docs/02 §2、§3.1 / DEC-18 / DEC-26 / DEC-51 / REQ-21 / REQ-24 / REQ-25 / REQ-27 / REQ-34 / REQ-47）
 *
 * 四条状态出口加三枚只读查询口：`GET /status`、`GET /status/stream`(SSE)、
 * `GET /logs/export`、`GET /` 摘要，以及 `/api/events`、`/api/events/count`、`/api/sessions`
 * （DEC-111 接上，形制在 `events-api.ts`），加上「非 GET」与「未知路径」两种可读结果。
 * **七条全是只读**——写仍然只走 `ws://…/ws` 的帧，由
 * `application/gateway/gateway-services.ts` 的用例承载。
 *
 * 两条从原文件继承的边界在这一层落地：
 *   1. **对端地址在这里再查一次**（纵深防御，AC-A-23）：绑定已判过环回，
 *      `denyNonLoopback()` 只看 `req.socket.remoteAddress`，且**不把对端地址回显进响应**；
 *   2. **出口只有一份事实**（REQ-25）：`statusPayload()` 全部现算自 `ctx`（生效值 / 名单计数 /
 *      清单条数 / hub 统计 / 日志自检），不留任何本层私有的投影，也不回显正文（REQ-34）。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ENVELOPE_VERSION,
  type LinkStatus,
  type MetricMap,
  type SourceKind,
} from "@soforge/live-layout-shared/server";
import {
  MAX_CONNECTIONS_PER_VIEW,
  MAX_UNDECLARED_CONNECTIONS,
} from "../../application/session/hub.js";
import {
  currentSource,
  storageStatus,
  type GatewayContext,
} from "../../application/gateway/gateway-state.js";
import { effectiveView } from "../../domain/config/runtime-config.js";
import {
  LOOPBACK_ONLY_NOTE,
  configWriteOrigins,
  statusAllowed,
} from "../../domain/policy/loopback.js";
import { auditLines } from "../../domain/support/redact.js";
import { redactedStatus } from "../../infrastructure/config/bootstrap.js";
import { readRundownDoc } from "../../infrastructure/persistence/persist.js";
import type { StorageStatus } from "../../infrastructure/persistence/eventstore.js";
import {
  LOG_EXPORT_PATH,
  NOT_FOUND_KNOWN,
  STATUS_PATH,
  STATUS_STREAM_PATH,
  WS_PATH,
  isApiPath,
} from "./routes.js";
import { handleApiRequest } from "./events-api.js";
import { writeJson, writeText } from "./respond.js";

/** 状态端点的载荷（AC-A-26 / AC-A-28 的可观测面） */
export interface StatusPayload {
  ok: true;
  ts: number;
  uptimeMs: number;
  contract: { envelopeVersion: number; note: string };
  bind: {
    host: string;
    port: number;
    wsUrl: string;
    statusUrl: string;
    loopbackOnly: true;
    note: string;
  };
  source: {
    kind: SourceKind;
    available: boolean;
    implementation: string;
    built: unknown[];
    link: LinkStatus;
    metrics: MetricMap;
  };
  transport: {
    connections: number;
    perView: number;
    undeclaredBudget: number;
    /** 被允许写 `config.apply` 的来源（REQ-47 / AC-A-54；成员含义见 domain/policy/loopback.ts） */
    configOrigins: string[];
    clients: Record<string, unknown>[];
  };
  heartbeat: {
    intervalMs: number;
    pongTimeoutMs: number;
    lastBeatTs: number | null;
    heartbeatsSent: number;
    terminatedStale: number;
  };
  hub: Record<string, unknown>;
  config: Record<string, unknown>;
  bootstrap: Record<string, unknown>;
  filter: Record<string, unknown>;
  /**
   * 当日计划的本机持久化读数（DEC-51）。**只有条数与修订号**：清单正文（环节名 / 备注）
   * 与名单内容同理不进状态端点（REQ-34）。不新增 `refused` 一类的键 —— 「在盘但不可用」
   * 与「不在盘」在这里同形，差别只进日志（AC-A-53 的探测机判据）。
   */
  rundown: { items: number; rev: number; savedTs: number | null; detail: string };
  logs: Record<string, unknown>;
  redaction: { checked: number; leaks: number; note: string };
  /**
   * 落库旁路的读数（DEC-87 / §5.8，DEC-111 接上 Node 载体）。键序 = 契约
   * `storage.statusBlockKeys` 的十枚；**未接库与配置关闭同形制**（都是 `disabled` 快照），
   * 所以这枚键恒在——消费方不需要判存在性，也就不会因为某台机器没开落库而少读一键。
   *
   * 库内**行数与内容都不进状态面**：`/api/events` 才是查询口，状态面只报计数与降级原因，
   * 与 `rundown` / `filter` 那两枚「只报条数与状态、正文不出网」的既有形制同档（REQ-34）。
   */
  storage: StorageStatus;
}

export function statusPayload(ctx: GatewayContext): StatusPayload {
  const { heartbeatMs, logger, now, pongTimeoutMs, paths } = ctx;
  const source = currentSource(ctx);
  // 现读磁盘，不留投影（DEC-51）：读失败 / 形状不对一律退化为空文档，绝不抛
  const rundownDoc = readRundownDoc(paths.rundownFile).doc;
  const stats = ctx.hub.stats();
  const counters = stats.counters as Record<string, unknown>;
  const logLines = logger.lines();
  const audit = auditLines(logLines);
  return {
    ok: true,
    ts: now(),
    uptimeMs: Math.max(0, now() - ctx.startedAt),
    contract: {
      envelopeVersion: ENVELOPE_VERSION,
      note: "未知 type / 未知版本一律忽略并保持连接可用（REQ-24）",
    },
    bind: {
      ...ctx.bound,
      wsUrl: ctx.urls.wsUrl,
      statusUrl: ctx.urls.statusUrl,
      loopbackOnly: true,
      note: LOOPBACK_ONLY_NOTE,
    },
    source: {
      kind: source.kind,
      available: source.available,
      implementation: source.implementation,
      built: ctx.registry.built(),
      link: source.lastStatus(),
      metrics: source.snapshot(),
    },
    transport: {
      connections: ctx.clients.count(),
      perView: MAX_CONNECTIONS_PER_VIEW,
      undeclaredBudget: MAX_UNDECLARED_CONNECTIONS,
      // 配置写准入的本机来源白名单（REQ-47 / AC-A-54）：成员与含义的唯一来源是
      // domain/policy/loopback.ts 的 CONFIG_WRITE_ORIGINS，这里只是把它现算出来给本机看，别再抄一份
      configOrigins: [...configWriteOrigins(ctx.served.port, ctx.served.host)],
      clients: ctx.hub.clientSummaries(),
    },
    heartbeat: {
      intervalMs: heartbeatMs,
      pongTimeoutMs,
      lastBeatTs: ctx.lastBeatTs,
      heartbeatsSent: Number(counters.heartbeatsSent ?? 0),
      terminatedStale: ctx.terminatedStale,
    },
    hub: stats,
    config: effectiveView(ctx.effective),
    bootstrap: redactedStatus(ctx.bootstrap),
    filter: {
      exists: ctx.filter.exists,
      rules: ctx.filter.terms.length,
      skipped: ctx.filter.parseErrors.length,
      parseErrors: ctx.filter.parseErrors,
      loadedTs: ctx.filter.loadedTs,
      detail: ctx.filter.detail,
      // 名单**内容**不进状态端点：规则文本可能包含观众昵称（REQ-34）
    },
    rundown: {
      items: rundownDoc.items.length,
      rev: rundownDoc.rev,
      savedTs: rundownDoc.savedTs,
      detail:
        rundownDoc.savedTs === null
          ? "本机层尚未保存可用的当日计划"
          : `已保存 ${rundownDoc.items.length} 条（修订 ${rundownDoc.rev}）`,
      // 与 filter 同理：环节名 / 备注只报条数，正文不进状态端点（REQ-34 / DEC-51）
    },
    logs: logger.describe(),
    redaction: {
      checked: audit.checked,
      leaks: audit.leaks.length,
      note: "内存日志自检：只报命中数量与形态，不报原文（AC-A-28）",
    },
    // 落库读数现算自存储对象本身（DEC-88 的旁路不缓存投影，与 rundown 同一读法）
    storage: storageStatus(ctx),
  };
}

export function denyNonLoopback(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): boolean {
  const peer = req.socket.remoteAddress;
  if (statusAllowed(peer)) return false;
  // 不把对端地址原样回显进响应，避免状态端点成为地址枚举器
  ctx.logger.warn("transport.http", "非环回对端被拒绝", { path });
  writeJson(res, 403, {
    ok: false,
    error: "loopback-only",
    message: "状态端点只允许环回对端读取（REQ-34 / AC-A-23）",
  });
  return true;
}

export function handleHttpRequest(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const url = (req.url ?? "/").split("?")[0] ?? "/";
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (denyNonLoopback(ctx, req, res, url)) return;
    writeJson(res, 405, { ok: false, error: "method-not-allowed", message: "只支持 GET" });
    return;
  }
  if (denyNonLoopback(ctx, req, res, url)) return;

  // `/api/*` 三枚只读查询口（DEC-111）：来源准入、参数校验与响应形状全在 events-api.ts，
  // 这里只负责「是这条前缀就交给它」。放在环回与方法两道判定之后，是为了与 Go 的
  // `isAPIPath` 分支给出逐字相同的四种结果（环回外 403、非 GET 405、库未就绪 503、正常 200）。
  if (isApiPath(url)) {
    handleApiRequest(ctx, req, res);
    return;
  }

  if (url === STATUS_PATH) {
    writeJson(res, 200, statusPayload(ctx));
    return;
  }
  if (url === LOG_EXPORT_PATH) {
    const lines = ctx.logger.lines();
    writeText(res, 200, `${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`);
    return;
  }
  if (url === STATUS_STREAM_PATH) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(`event: status\ndata: ${JSON.stringify(statusPayload(ctx))}\n\n`);
    const timer = setInterval(
      () => {
        if (ctx.closed) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(`event: status\ndata: ${JSON.stringify(statusPayload(ctx))}\n\n`);
      },
      Math.max(1_000, ctx.heartbeatMs),
    );
    timer.unref?.();
    req.on("close", () => clearInterval(timer));
    return;
  }
  if (url === "/" || url === "/index.html") {
    const source = currentSource(ctx);
    writeText(
      res,
      200,
      [
        `live-layout gateway · 运行中`,
        `  ws: ${ctx.urls.wsUrl}${WS_PATH}`,
        `  status: ${ctx.urls.statusUrl}`,
        `  source: ${source.kind} (${source.available ? "available" : "unavailable"}) state=${source.lastStatus().state}`,
        `  connections: ${ctx.clients.count()}`,
        `  ${LOOPBACK_ONLY_NOTE}`,
        "",
      ].join("\n"),
    );
    return;
  }
  writeJson(res, 404, {
    ok: false,
    error: "not-found",
    message: `未知路径 ${url}`,
    // 清单与 `/api/*` 的兜底 404 同源（routes.ts），两侧都是「既有四枚 + 索引页 + WS + 三枚查询口」
    known: [...NOT_FOUND_KNOWN],
  });
}

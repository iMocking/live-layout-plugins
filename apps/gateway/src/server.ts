/**
 * 网关服务（T-1.2 / docs/02 §2、§3.1、§3.4 / DEC-18 / DEC-21 / DEC-26 / REQ-11 / REQ-12 / REQ-21 / REQ-24 / REQ-25 / REQ-27）
 *
 * 一个 HTTP 服务器 + 一条 WebSocket 通路**共用同一个端口**（默认 `127.0.0.1:5310`）：
 *   - `GET /status`、`GET /status/stream`(SSE)、`GET /logs/export` → 运行状态与已脱敏日志
 *   - `GET /` → 纯文本摘要，方便人拿浏览器直接看一眼「网关活着吗、绑在哪」
 *   - `ws://…/ws` → overlay / ops 的连接（`session.hello` 声明视图与契约版本）
 *
 * 三条不可让的边界：
 *   1. **只绑环回**：`listen()` 之前过 `evaluateBind()`；对端地址在 HTTP 与 upgrade
 *      两处各自再查一次（纵深防御，AC-A-23）。端口占用是**可读结果**，不是异常。
 *   2. **不抛、不 exit**：与 `bootstrap.ts` 同一条不变量（REQ-27）。所有失败面
 *      （绑定被拒、端口占用、超大帧、坏 JSON、未知类型）都转成日志 + 计数 + 状态。
 *   3. **出口只有一份事实**（REQ-25）：事件由 `Hub` 同一份环形缓冲广播给所有连接，
 *      overlay 与 ops 的差异只在渲染层，不在传输层。
 *
 * 时钟与调度都可以注入：测试用 `ManualScheduler` 让桩源瞬间跑完，
 * 心跳计时器也能关掉，于是 M1 的验收不需要任何 sleep。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import {
  DEFAULT_THEME_CONFIG,
  ENVELOPE_VERSION,
  LOOPBACK_HOST,
  exampleConfigObject,
  resolveTheme,
  toThemeConfig,
  validateOverlayConfig,
  validateThemeConfig,
  type Envelope,
  type LinkStatus,
  type MetricMap,
  type SourceContext,
  type SourceKind,
  type ThemeConfig,
} from "@soforge/live-layout-shared/server";
import { loadBootstrap, redactedStatus, type Bootstrap } from "./bootstrap.js";
import { GatewayLogger, silentLogger, type LogLayer } from "./logging.js";
import {
  LOOPBACK_ONLY_NOTE,
  bindFromGatewayUrl,
  evaluateBind,
  statusAllowed,
  configWriteOrigins,
  type BindTarget,
} from "./loopback.js";
import {
  Hub,
  MAX_CONNECTIONS_PER_VIEW,
  MAX_UNDECLARED_CONNECTIONS,
  type HubClient,
  type InboundApi,
  type InboundOutcome,
  type InboundThemeResult,
  type InboundThemeState,
} from "./hub.js";
import { ManualScheduler, StubSource, realScheduler, type Scheduler } from "./stub-source.js";
import { SourceRegistry, type GatewaySource } from "./sources.js";
import {
  applyPatch,
  effectiveFromConfig,
  effectiveView,
  loadFilterList,
  type EffectiveRuntime,
  type FilterLoadResult,
  type GatewayConfigPatch,
} from "./runtime-config.js";
import { auditLines } from "./redact.js";
import { gatewayPaths, readJsonFile, type GatewayPaths } from "./paths.js";
import {
  appendFilterLine as appendFilterFile,
  readRundownDoc,
  saveRundown as saveRundownFile,
  writeAtomic,
} from "./persist.js";

export const WS_PATH = "/ws";
export const STATUS_PATH = "/status";
export const STATUS_STREAM_PATH = "/status/stream";
export const LOG_EXPORT_PATH = "/logs/export";
export const DEFAULT_HEARTBEAT_MS = 20_000;
export const DEFAULT_PONG_TIMEOUT_MS = 10_000;
/** 单帧上限（docs 没定数值，这里取「足够装下批量点赞、又远小于会让网关失忆」的量级） */
export const DEFAULT_MAX_PAYLOAD = 256 * 1024;
/** 超预算 / 非环回 / 版本不兼容时的关闭码（1008 = policy violation） */
export const CLOSE_POLICY = 1008;

export interface GatewayServerOptions {
  /** 覆盖绑定目标；默认从 `config.transport.gateway` 解析，再退到 127.0.0.1:5310 */
  host?: string;
  port?: number;
  /** 端口被占用时失败而不是顺延（生产要可复现，测试要能让闸门变红） */
  strictPort?: boolean;
  /** 心跳间隔；<=0 关闭（测试默认关） */
  heartbeatMs?: number;
  pongTimeoutMs?: number;
  maxPayload?: number;
  paths?: GatewayPaths;
  logger?: GatewayLogger;
  now?: () => number;
  /** 事件调度器：`ManualScheduler` 让时间线瞬间跑完 */
  scheduler?: Scheduler;
  /** 时间线节奏缩放（<1 更快，仅影响真实调度器下的表现） */
  paceScale?: number;
  /** 覆盖配置里的 source.seed */
  seed?: number;
  /** 覆盖配置里的 source.active */
  source?: SourceKind;
  /** 建好即启动数据源（测试里想手动控制时设 false） */
  autoStartSource?: boolean;
  /** 只读一次配置；重复调用用同一个对象可省 IO（测试注入用） */
  bootstrap?: Bootstrap;
}

export type StartFailureCode = "bind-rejected" | "port-in-use" | "listen-failed";

export type GatewayStartResult =
  | { ok: true; server: GatewayServer }
  | { ok: false; code: StartFailureCode; reason: string; host: string; port: number };

interface ClientRecord {
  hubClient: HubClient;
  socket: WebSocket;
}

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
    /** 被允许写 `config.apply` 的来源（REQ-47 / AC-A-54；成员含义见 loopback.ts） */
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
}

let nextClientId = 1;

/**
 * 起网关。**永不抛**：失败以 `{ ok:false, code, reason }` 返回（REQ-27 的不变量）。
 */
export async function startGateway(
  options: GatewayServerOptions = {},
): Promise<GatewayStartResult> {
  const paths = options.paths ?? gatewayPaths();
  const bootstrap = options.bootstrap ?? loadBootstrap(paths);
  const now = options.now ?? (() => Date.now());
  const logger = options.logger ?? new GatewayLogger({ now });

  const configuredTarget = bindFromGatewayUrl(bootstrap.config?.transport.gateway);
  const requested: BindTarget = {
    host: options.host ?? configuredTarget.host,
    port: options.port ?? configuredTarget.port,
  };

  const decision = evaluateBind(requested);
  if (!decision.ok) {
    logger.error("bind", "绑定被拒绝，网关未启动", {
      host: requested.host,
      port: requested.port,
      detail: decision.reason,
    });
    return {
      ok: false,
      code: "bind-rejected",
      reason: decision.reason,
      host: requested.host,
      port: requested.port,
    };
  }

  const scheduler = options.scheduler ?? realScheduler;
  let effective = effectiveFromConfig(bootstrap.config, paths.filterFile);
  if (options.seed !== undefined) effective.seed = options.seed;
  if (options.source !== undefined) effective.active = options.source;

  let filter: FilterLoadResult = loadFilterList(effective.filterPath, {
    now,
    configDir: paths.configDir,
  });

  /**
   * 主题状态（DEC-61～DEC-64）：`configDoc` 是主题写入时的配置底稿（合法配置取其克隆；
   * 缺失时用示例配置打底），`themeState` 是当前生效投影（解析后的 ResolvedTheme + 归一化配置 + rev）。
   * 主题只能经 `theme.save` 改动；`config.apply` 不动 theme 字段。
   */
  let configDoc: Record<string, unknown> | undefined = bootstrap.config
    ? (structuredClone(bootstrap.config) as unknown as Record<string, unknown>)
    : undefined;
  let themeState: InboundThemeState = {
    rev: 0,
    theme: resolveTheme(bootstrap.config?.theme),
    config: bootstrap.config?.theme
      ? toThemeConfig(bootstrap.config.theme)
      : { ...DEFAULT_THEME_CONFIG },
  };

  const registry = new SourceRegistry({
    giftCoin: effective.giftCoin,
    scheduler,
    paceScale: options.paceScale,
    note: (role, fields) => logger.debug("source.stub", `时间线步骤 ${role}`, fields),
  });

  /**
   * 对外实际端口（来源白名单要用它算网关自己的源）。先取请求值，`listen()` 之后按
   * `server.address()` 校正 —— 用盒子而不是 const，是为了让 `hub` 在 `listen()` 之前
   * 就能拿到一个可延迟求值的取值函数（TDZ 会让 const 版本在构造期炸掉）。
   */
  const served = { host: decision.host, port: decision.port };

  const hub = new Hub({
    now,
    logger,
    getEffective: () => effective,
    getSourceStatus: () => currentSourceStatus(),
    getSourceMetrics: () => currentSourceMetrics(),
    getConfigOrigins: () => configWriteOrigins(served.port, served.host),
  });

  const server = createServer((req, res) => {
    handleHttpRequest(req, res);
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: options.maxPayload ?? DEFAULT_MAX_PAYLOAD,
  });

  const clients = new Map<number, ClientRecord>();
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
  const startedAt = now();
  let lastBeatTs: number | null = null;
  let terminatedStale = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const bound = { host: decision.host, port: decision.port };
  const hostLiteral = bound.host.includes(":") ? `[${bound.host}]` : bound.host;
  const wsUrl = `ws://${hostLiteral}:${bound.port}`;
  const statusUrl = `http://${hostLiteral}:${bound.port}${STATUS_PATH}`;

  function currentSource(): GatewaySource {
    return registry.current();
  }
  function currentSourceStatus(): LinkStatus {
    return currentSource().lastStatus();
  }
  function currentSourceMetrics(): MetricMap {
    return currentSource().snapshot();
  }

  /* ---------------- 数据源接线 ---------------- */

  let detach: (() => void) | null = null;

  async function attachSource(source: GatewaySource): Promise<void> {
    if (detach) detach();
    const offEvent = source.onEvent((envelope: Envelope) => hub.broadcastEvent(envelope));
    const offStatus = source.onStatus((status: LinkStatus) => hub.publishStatus(status));
    detach = () => {
      offEvent();
      offStatus();
    };
    const context: SourceContext = {
      roomRef: bootstrap.room?.idRef ?? "unset",
      codeRef: bootstrap.room?.codeRef ?? "unset",
      seed: effective.seed,
      enhancer: { enabled: effective.enhancer.enabled, ackRisk: effective.enhancer.ackRisk },
      now,
    };
    try {
      await source.start(context);
      logger.info("gateway", "数据源已启动", {
        kind: source.kind,
        available: source.available,
        seed: effective.seed,
      });
    } catch (error) {
      // 源起不来也只是状态：连接照常服务、状态端点报 lastError（REQ-26 / REQ-27）
      logger.error("gateway", "数据源启动失败，网关继续运行", {
        kind: source.kind,
        detail: (error as Error).message,
      });
    }
  }

  async function restartSource(reason: string): Promise<void> {
    const previous = currentSource();
    try {
      await previous.stop();
    } catch (error) {
      logger.warn("gateway", "旧数据源收尾失败（忽略）", { detail: (error as Error).message });
    }
    const { source } = await registry.use(effective.active);
    logger.info("gateway", "数据源已切换，时间线重放", {
      reason,
      kind: source.kind,
      giftCoin: effective.giftCoin,
      seed: effective.seed,
    });
    await attachSource(source);
  }

  /* ---------------- 入站 API（config.apply / action.pin / rundown.save / filter.append） ---------------- */

  const inboundApi: InboundApi = {
    async applyConfig(patch: GatewayConfigPatch) {
      // 传 configDir 是让热改侧的名单路径也过 realpath 限域（REQ-46 / DEC-37）：不传就只有
      // 词法退化（拒 `..` 与绝对形制），于是「词法看着在目录内、realpath 却在目录外」的形制
      // —— 目录链 / junction —— 在这里被判接受、到装载侧才拒，两条入口对同一个值给出相反
      // 判定，就是不对称本身。装载侧带的是同一个锚点（下面重读名单那处）。
      const result = applyPatch(effective, patch, { configDir: paths.configDir });
      if (!result.ok) return { ok: false, issues: result.issues };
      effective = result.effective;
      registry.setGiftCoin(effective.giftCoin);
      registry.setEnhancer(effective.enhancer.enabled);
      if (patch.filter) {
        filter = loadFilterList(effective.filterPath, { now, configDir: paths.configDir });
        logger.info("config", "不上屏名单已重读", {
          exists: filter.exists,
          rules: filter.terms.length,
          skipped: filter.parseErrors.length,
        });
      }
      if (result.restartSource) await restartSource(result.changed.join(","));
      return { ok: true, changed: result.changed, restartSource: result.restartSource };
    },
    pin(refId: string) {
      return hub.buildPin(refId);
    },
    /* ---------------- 本机层写盘（DEC-51） ----------------
       写盘目标只来自 `paths.rundownFile` / 当前生效的 `filterPath`，不接受请求体给路径。
       这里**不留内存副本**：磁盘是唯一真相，`/status` 与每次读 / 写都现算，于是「被拒的
       保存不改读数」是结构性成立，而不是靠记得回滚。文件上界见 `PERSIST_LIMITS`，端点只绑
       环回，逐次读取的代价可接受。 */

    rundownDoc() {
      const read = readRundownDoc(paths.rundownFile);
      if (read.invalid !== null) {
        // 「在盘但不可用」与「不在盘」在 /status 上同形（AC-A-53 的探测机判据），差别只进日志
        logger.warn("rundown", "在盘清单不可用，按空清单服务", { detail: read.invalid });
        return { ok: false, doc: read.doc, reasonCode: "doc-invalid", detail: read.invalid };
      }
      return { ok: true, doc: read.doc };
    },
    saveRundown(rev: unknown, items: unknown) {
      const result = saveRundownFile(paths.rundownFile, { rev, items }, now);
      if (!result.ok) {
        logger.warn("rundown", `清单保存被拒绝（${result.reasonCode}）`, { detail: result.detail });
        return { ok: false, doc: result.doc, reasonCode: result.reasonCode, detail: result.detail };
      }
      logger.info("rundown", "当日计划已原子写入", {
        rev: result.doc.rev,
        items: result.doc.items.length,
        bytes: result.bytes,
        keptBackup: result.backup !== null,
      });
      return { ok: true, doc: result.doc };
    },
    appendFilterLine(line: unknown) {
      const result = appendFilterFile(effective.filterPath, line, { configDir: paths.configDir });
      if (!result.ok) {
        logger.warn("filter", `名单追加被拒绝（${result.reasonCode}）`, { detail: result.detail });
        return { ok: false, reasonCode: result.reasonCode, detail: result.detail };
      }
      // 写完走**既有装载路径**（DEC-51 第 3 项）：追加成功即等于生效，因此不需要回执帧
      filter = loadFilterList(effective.filterPath, { now, configDir: paths.configDir });
      logger.info("filter", "名单已追加并重读", {
        rules: filter.terms.length,
        skipped: filter.parseErrors.length,
        created: result.created,
        bytes: result.bytes,
      });
      return { ok: true };
    },

    /* ---------------- 主题（DEC-61～DEC-64） ---------------- */

    themeState() {
      return themeState;
    },
    saveTheme(theme: unknown): InboundThemeResult {
      const issues = validateThemeConfig(theme);
      if (issues.length > 0) {
        logger.warn("theme", "主题校验未通过", {
          fields: issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "invalid-theme",
          issues: issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      const normalized = toThemeConfig(theme as ThemeConfig);
      // 底稿：有合法配置用它的克隆；没有则现读在盘配置 —— 缺失时用示例配置打底，
      // 存在但读不动的坏文件**拒绝覆盖**（否则一次主题保存会悄悄抹掉用户手改的配置）
      let base: Record<string, unknown> | undefined = configDoc
        ? structuredClone(configDoc)
        : undefined;
      if (!base) {
        const read = readJsonFile(paths.configFile);
        if (read.ok === false && read.reason !== "missing") {
          logger.warn("theme", "在盘配置不可读，拒绝用主题写入覆盖", { reason: read.reason });
          return { ok: false, reasonCode: "config-invalid" };
        }
        if (read.ok === true) {
          const checked = validateOverlayConfig(read.value);
          if (!checked.ok) {
            logger.warn("theme", "在盘配置字段非法，拒绝用主题写入覆盖", {
              fields: checked.issues.map((i) => i.path).join(","),
            });
            return {
              ok: false,
              reasonCode: "config-invalid",
              issues: checked.issues.map((i) => ({ path: i.path, message: i.message })),
            };
          }
          base = structuredClone(read.value) as Record<string, unknown>;
        } else {
          base = exampleConfigObject();
        }
      }
      const doc = base;
      doc.theme = normalized;
      const verdict = validateOverlayConfig(doc);
      if (!verdict.ok) {
        return {
          ok: false,
          reasonCode: "config-invalid",
          issues: verdict.issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      const wrote = writeAtomic(paths.configFile, `${JSON.stringify(doc, null, 2)}\n`);
      if (!wrote.ok) {
        logger.warn("theme", "主题写盘失败", {
          reasonCode: wrote.reasonCode,
          detail: wrote.detail,
        });
        return { ok: false, reasonCode: wrote.reasonCode };
      }
      configDoc = doc;
      themeState = {
        rev: themeState.rev + 1,
        theme: resolveTheme(normalized),
        config: normalized,
      };
      logger.info("theme", "主题已写入本机配置", {
        rev: themeState.rev,
        template: normalized.template,
        style: normalized.style,
        bytes: wrote.bytes,
      });
      return { ok: true, state: themeState };
    },
  };

  /* ---------------- HTTP ---------------- */

  function statusPayload(): StatusPayload {
    const source = currentSource();
    // 现读磁盘，不留投影（DEC-51）：读失败 / 形状不对一律退化为空文档，绝不抛
    const rundownDoc = readRundownDoc(paths.rundownFile).doc;
    const stats = hub.stats();
    const counters = stats.counters as Record<string, unknown>;
    const logLines = logger.lines();
    const audit = auditLines(logLines);
    return {
      ok: true,
      ts: now(),
      uptimeMs: Math.max(0, now() - startedAt),
      contract: {
        envelopeVersion: ENVELOPE_VERSION,
        note: "未知 type / 未知版本一律忽略并保持连接可用（REQ-24）",
      },
      bind: {
        ...bound,
        wsUrl,
        statusUrl,
        loopbackOnly: true,
        note: LOOPBACK_ONLY_NOTE,
      },
      source: {
        kind: source.kind,
        available: source.available,
        implementation: source instanceof StubSource ? "StubSource" : "UnavailableSource",
        built: registry.built(),
        link: source.lastStatus(),
        metrics: source.snapshot(),
      },
      transport: {
        connections: clients.size,
        perView: MAX_CONNECTIONS_PER_VIEW,
        undeclaredBudget: MAX_UNDECLARED_CONNECTIONS,
        // 配置写准入的本机来源白名单（REQ-47 / AC-A-54）：成员与含义的唯一来源是
        // loopback.ts 的 CONFIG_WRITE_ORIGINS，这里只是把它现算出来给本机看，别再抄一份
        configOrigins: [...configWriteOrigins(served.port, served.host)],
        clients: hub.clientSummaries(),
      },
      heartbeat: {
        intervalMs: heartbeatMs,
        pongTimeoutMs,
        lastBeatTs,
        heartbeatsSent: Number(counters.heartbeatsSent ?? 0),
        terminatedStale,
      },
      hub: stats,
      config: effectiveView(effective),
      bootstrap: redactedStatus(bootstrap),
      filter: {
        exists: filter.exists,
        rules: filter.terms.length,
        skipped: filter.parseErrors.length,
        parseErrors: filter.parseErrors,
        loadedTs: filter.loadedTs,
        detail: filter.detail,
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
    };
  }

  function writeJson(res: ServerResponse, code: number, body: unknown): void {
    const text = JSON.stringify(body, null, 2);
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text, "utf8"),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(`${text}\n`);
  }

  function writeText(res: ServerResponse, code: number, body: string): void {
    res.writeHead(code, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(body, "utf8"),
      "cache-control": "no-store",
    });
    res.end(body);
  }

  function denyNonLoopback(req: IncomingMessage, res: ServerResponse, path: string): boolean {
    const peer = req.socket.remoteAddress;
    if (statusAllowed(peer)) return false;
    // 不把对端地址原样回显进响应，避免状态端点成为地址枚举器
    logger.warn("transport.http", "非环回对端被拒绝", { path });
    writeJson(res, 403, {
      ok: false,
      error: "loopback-only",
      message: "状态端点只允许环回对端读取（REQ-34 / AC-A-23）",
    });
    return true;
  }

  function handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    const url = (req.url ?? "/").split("?")[0] ?? "/";
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (denyNonLoopback(req, res, url)) return;
      writeJson(res, 405, { ok: false, error: "method-not-allowed", message: "只支持 GET" });
      return;
    }
    if (denyNonLoopback(req, res, url)) return;

    if (url === STATUS_PATH) {
      writeJson(res, 200, statusPayload());
      return;
    }
    if (url === LOG_EXPORT_PATH) {
      const lines = logger.lines();
      writeText(res, 200, `${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`);
      return;
    }
    if (url === STATUS_STREAM_PATH) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`event: status\ndata: ${JSON.stringify(statusPayload())}\n\n`);
      const timer = setInterval(
        () => {
          if (closed) {
            clearInterval(timer);
            res.end();
            return;
          }
          res.write(`event: status\ndata: ${JSON.stringify(statusPayload())}\n\n`);
        },
        Math.max(1_000, heartbeatMs),
      );
      timer.unref?.();
      req.on("close", () => clearInterval(timer));
      return;
    }
    if (url === "/" || url === "/index.html") {
      const source = currentSource();
      writeText(
        res,
        200,
        [
          `live-layout gateway · 运行中`,
          `  ws: ${wsUrl}${WS_PATH}`,
          `  status: ${statusUrl}`,
          `  source: ${source.kind} (${source.available ? "available" : "unavailable"}) state=${source.lastStatus().state}`,
          `  connections: ${clients.size}`,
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
      known: ["/", STATUS_PATH, STATUS_STREAM_PATH, LOG_EXPORT_PATH, `${WS_PATH} (websocket)`],
    });
  }

  /* ---------------- WebSocket ---------------- */

  function makeHubClient(
    socket: WebSocket,
    id: number,
    peer: string,
    origin: string | null,
  ): HubClient {
    const client: HubClient = {
      id,
      remoteAddress: peer,
      origin,
      view: null,
      declaredVersion: null,
      helloTs: null,
      connectedTs: now(),
      lastSeenTs: now(),
      lastPongTs: null,
      seq: 0,
      framesSent: 0,
      bytesQueued: 0,
      alive: true,
      closed: false,
      send(text: string) {
        if (socket.readyState !== socket.OPEN) throw new Error("socket-not-open");
        socket.send(text);
        client.bytesQueued = socket.bufferedAmount;
      },
      close(code: number, reason: string) {
        try {
          socket.close(code, reason);
        } catch {
          socket.terminate();
        }
      },
    };
    return client;
  }

  wss.on("connection", (socket: WebSocket, req: IncomingMessage) => {
    const peer = req.socket.remoteAddress ?? "unknown";
    const id = nextClientId++;
    // Origin 只在帧级用于配置写准入（REQ-47 / AC-A-54）：这里**不**因为来源而拒绝连接
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : null;
    const client = makeHubClient(socket, id, peer, origin);

    const admitted = hub.addClient(client);
    if (!admitted.ok) {
      logger.warn("transport.ws", "连接预算已满，拒绝新连接", {
        clientId: id,
        detail: admitted.reason,
      });
      try {
        socket.close(CLOSE_POLICY, "connection-budget");
      } catch {
        socket.terminate();
      }
      return;
    }
    clients.set(id, { hubClient: client, socket });
    client.bytesQueued = socket.bufferedAmount;

    socket.on("message", (data: Buffer | string, isBinary: boolean) => {
      client.lastSeenTs = now();
      if (isBinary) {
        // 契约是 JSON 文本；二进制帧忽略但不断线（REQ-24）
        hub.counters.inboundMalformedJson += 1;
        logger.warn("transport.ws", "收到二进制帧，已忽略", { clientId: id, bytes: data.length });
        return;
      }
      const text = typeof data === "string" ? data : data.toString("utf8");
      void (async () => {
        let outcome: InboundOutcome;
        try {
          outcome = await hub.handleInbound(id, text, inboundApi);
        } catch (error) {
          // hub 内部已经把所有畸形转成计数；走到这里说明是我自己的 bug，
          // 仍然不能让一条脏消息把进程带走（DEC-12 的「单点失败不扩散」）
          logger.error("transport.ws", "入站处理异常，连接保留", {
            clientId: id,
            detail: (error as Error).message,
          });
          return;
        }
        if (outcome.kind === "hello" || outcome.kind === "snapshot-sent") {
          const declared = hub.clientSummaries().find((c) => c.id === id);
          logger.info("transport.ws", "握手处理完成", {
            clientId: id,
            view: declared?.view ?? "unannounced",
          });
        }
      })();
    });

    socket.on("pong", () => {
      client.alive = true;
      client.lastPongTs = now();
    });
    socket.on("ping", () => {
      client.alive = true;
      client.lastPongTs = now();
    });
    socket.on("close", (code: number, reason: Buffer) => {
      clients.delete(id);
      hub.removeClient(id, `close:${code}:${reason.toString("utf8").slice(0, 40)}`);
      client.closed = true;
    });
    socket.on("error", (error: Error) => {
      clients.delete(id);
      hub.removeClient(id, `error:${error.message.slice(0, 60)}`);
      client.closed = true;
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const peer = req.socket.remoteAddress;
    if (!statusAllowed(peer)) {
      logger.warn("transport.ws", "非环回对端尝试升级，已拒绝", { path: req.url ?? "/" });
      socket.write("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (path !== WS_PATH) {
      logger.warn("transport.ws", "未知升级路径，已拒绝", { path: path || "/" });
      socket.write("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  /* ---------------- 心跳 ---------------- */

  function beat(): void {
    const at = now();
    lastBeatTs = at;
    for (const { hubClient, socket } of [...clients.values()]) {
      if (socket.readyState !== socket.OPEN) {
        clients.delete(hubClient.id);
        continue;
      }
      const silenceFrom = hubClient.lastPongTs ?? hubClient.lastSeenTs;
      const stale = !hubClient.alive && at - silenceFrom >= pongTimeoutMs;
      if (stale) {
        terminatedStale += 1;
        logger.warn("transport.ws", "心跳超时，主动断开", {
          clientId: hubClient.id,
          view: hubClient.view ?? "unannounced",
          silenceMs: at - silenceFrom,
        });
        hub.removeClient(hubClient.id, "heartbeat-timeout");
        hubClient.closed = true;
        socket.terminate();
        continue;
      }
      hubClient.alive = false;
      hub.counters.heartbeatsSent += 1;
      try {
        socket.ping();
      } catch (error) {
        logger.warn("transport.ws", "ping 失败", {
          clientId: hubClient.id,
          detail: (error as Error).message,
        });
      }
    }
  }

  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(beat, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  /* ---------------- 端口占用与启动 ---------------- */

  function listenErrorReason(error: NodeJS.ErrnoException, port: number): string {
    if (error.code === "EADDRINUSE") {
      return `端口 ${port} 已被占用。若已有网关在跑，用 ${`http://${LOOPBACK_HOST}:${port}${STATUS_PATH}`} 看它的状态，或改 config/overlay.config.local.json 的 transport.gateway（DEC-21：不要「再取一条」）。`;
    }
    if (error.code === "EACCES") return `端口 ${port} 需要更高权限（<1024 是系统端口）。`;
    return `监听失败：${error.code ?? ""} ${error.message}`;
  }

  function listenOnce(
    target: BindTarget,
  ): Promise<{ ok: true } | { ok: false; reason: string; code: StartFailureCode }> {
    return new Promise((resolveListen) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        resolveListen({
          ok: false,
          code: error.code === "EADDRINUSE" ? "port-in-use" : "listen-failed",
          reason: listenErrorReason(error, target.port),
        });
      };
      server.once("error", onError);
      server.listen(target.port, target.host, () => {
        server.removeListener("error", onError);
        resolveListen({ ok: true });
      });
    });
  }

  const listen = await listenOnce(bound);
  if (!listen.ok) {
    logger.error("bind", "网关未监听，启动结束", {
      host: bound.host,
      port: bound.port,
      detail: listen.reason,
    });
    server.close();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    wss.close();
    return {
      ok: false,
      code: listen.code,
      reason: listen.reason,
      host: bound.host,
      port: bound.port,
    };
  }

  const address = server.address() as AddressInfo | null;
  const realPort = address?.port ?? bound.port;
  // 来源白名单按**实际**端口算（`--loose-port` 下请求值可能不是落点）
  served.port = realPort;
  if (realPort !== bound.port && (options.strictPort ?? true)) {
    // 不会发生（显式端口不会顺延），留着做防御：默认端口变了就说明有第二个网关
    logger.warn("bind", "实际端口与请求端口不一致", { requested: bound.port, actual: realPort });
  }

  if (options.autoStartSource !== false) await attachSource(currentSource());

  logger.info("gateway", "网关已监听", {
    host: bound.host,
    port: realPort,
    ws: `${wsUrl}${WS_PATH}`,
    status: statusUrl,
    bootstrap: bootstrap.state,
    heartbeatMs,
  });

  const handle: GatewayServer = {
    bound: { host: bound.host, port: realPort, wsUrl: `${wsUrl}${WS_PATH}`, statusUrl },
    hub,
    registry,
    logger,
    bootstrap,
    scheduler,
    getEffective: () => effective,
    getFilter: () => filter,
    statusPayload,
    connections: () => clients.size,
    beat,
    restartSource: (reason: string) => restartSource(reason),
    inbound: (clientId: number, raw: string) => hub.handleInbound(clientId, raw, inboundApi),
    close: async () => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const { hubClient, socket } of [...clients.values()]) {
        hubClient.closed = true;
        try {
          socket.close(1001, "gateway-shutdown");
        } catch {
          socket.terminate();
        }
      }
      clients.clear();
      await currentSource().stop();
      if (detach) detach();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        // 保活连接（SSE）会拖住 close()：给个兜底，别把测试挂在这
        const timer = setTimeout(() => resolveClose(), 200);
        timer.unref?.();
      });
      wss.close();
      logger.info("gateway", "网关已关闭", { port: realPort });
    },
  };
  return { ok: true, server: handle };
}

export interface GatewayServer {
  readonly bound: { host: string; port: number; wsUrl: string; statusUrl: string };
  readonly hub: Hub;
  readonly registry: SourceRegistry;
  readonly logger: GatewayLogger;
  readonly bootstrap: Bootstrap;
  readonly scheduler: Scheduler;
  getEffective(): EffectiveRuntime;
  getFilter(): FilterLoadResult;
  statusPayload(): StatusPayload;
  connections(): number;
  /** 手动推一次心跳（测试不挂计时器也能验证超时逻辑） */
  beat(): void;
  restartSource(reason: string): Promise<void>;
  inbound(clientId: number, raw: string): Promise<InboundOutcome>;
  close(): Promise<void>;
}

/** 只用来给测试造一个「不真起 socket」的调度器接缝 */
export function manualScheduler(): ManualScheduler {
  return new ManualScheduler();
}

export type { LogLayer };

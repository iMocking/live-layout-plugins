/**
 * 网关装配层（DDD 分层批自 `apps/gateway/src/server.ts` 拆出；判据出处随原文件：
 * T-1.2 / docs/02 §2、§3.1、§3.4 / DEC-18 / DEC-21 / DEC-26 / REQ-11 / REQ-12 / REQ-21 / REQ-24 / REQ-25 / REQ-27）
 *
 * 一个 HTTP 服务器 + 一条 WebSocket 通路**共用同一个端口**（默认 `127.0.0.1:5310`）：
 *   - `GET /status`、`GET /status/stream`(SSE)、`GET /logs/export` → 运行状态与已脱敏日志
 *   - `GET /` → 纯文本摘要，方便人拿浏览器直接看一眼「网关活着吗、绑在哪」
 *   - `ws://…/ws` → overlay / ops 的连接（`session.hello` 声明视图与契约版本）
 *
 * 本文件只做**装配**：判绑定 → 建运行态（application）→ 建两个门面（interfaces/http、
 * interfaces/ws）→ `listen()` → 拼对外的 `GatewayServer` handle。三条不可让的边界：
 *   1. **只绑环回**：`listen()` 之前过 `evaluateBind()`；对端地址在 HTTP 与 upgrade
 *      两处各自再查一次（纵深防御，AC-A-23）。端口占用是**可读结果**，不是异常。
 *   2. **不抛、不 exit**：与 `infrastructure/config/bootstrap.ts` 同一条不变量（REQ-27）。所有失败面
 *      （绑定被拒、端口占用、超大帧、坏 JSON、未知类型）都转成日志 + 计数 + 状态。
 *   3. **出口只有一份事实**（REQ-25）：事件由 `Hub` 同一份环形缓冲广播给所有连接，
 *      overlay 与 ops 的差异只在渲染层，不在传输层。
 *
 * 时钟与调度都可以注入：测试用 `ManualScheduler` 让桩源瞬间跑完，
 * 心跳计时器也能关掉，于是 M1 的验收不需要任何 sleep。
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { LOOPBACK_HOST } from "@soforge/live-layout-shared/server";
import { loadBootstrap, type Bootstrap } from "../../infrastructure/config/bootstrap.js";
import { GatewayLogger, type LogLayer } from "../../infrastructure/observability/logging.js";
import { gatewayPaths } from "../../infrastructure/config/paths.js";
import {
  ManualScheduler,
  realScheduler,
  type Scheduler,
} from "../../infrastructure/source/stub-source.js";
import { bindFromGatewayUrl, evaluateBind, type BindTarget } from "../../domain/policy/loopback.js";
import { effectiveFromConfig } from "../../domain/config/runtime-config.js";
import type { EffectiveRuntime, FilterLoadResult } from "../../domain/config/runtime-config.js";
import type { Hub, InboundOutcome } from "../../application/session/hub.js";
import type { SourceRegistry } from "../../application/source/sources.js";
import {
  DEFAULT_HEARTBEAT_MS,
  createGatewayContext,
  currentSource,
  type ConfigReloadResult,
  type GatewayServerOptions,
  type UnavailableReloadResult,
} from "../../application/gateway/gateway-state.js";
import {
  attachSource,
  createInboundApi,
  reloadConfigFromDisk as reloadConfigFromDiskUseCase,
  restartSource as restartSourceUseCase,
} from "../../application/gateway/gateway-services.js";
import { STATUS_PATH, WS_PATH } from "../http/routes.js";
import { handleHttpRequest, statusPayload } from "../http/http-face.js";
import type { StatusPayload } from "../http/http-face.js";
import {
  DEFAULT_MAX_PAYLOAD,
  beat as beatConnections,
  closeConnections,
  createWsConnections,
  handleUpgrade,
  openConnection,
} from "../ws/ws-face.js";

export type StartFailureCode = "bind-rejected" | "port-in-use" | "listen-failed";

export type GatewayStartResult =
  | { ok: true; server: GatewayServer }
  | { ok: false; code: StartFailureCode; reason: string; host: string; port: number };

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
  /** 开发载体的配置热通路（DEC-108 补充轮）：从盘重读并生效，失败整份不动 */
  reloadConfigFromDisk(reason?: string): Promise<ConfigReloadResult | UnavailableReloadResult>;
  inbound(clientId: number, raw: string): Promise<InboundOutcome>;
  close(): Promise<void>;
}

/**
 * 起网关。**永不抛**：失败以 `{ ok:false, code, reason }` 返回（REQ-27 的不变量）。
 */
export async function startGateway(
  options: GatewayServerOptions = {},
): Promise<GatewayStartResult> {
  const paths = options.paths ?? gatewayPaths();
  // 装配期唯一一次「可变装载值」的读取；`reloadConfigFromDisk()` 会让 `ctx.bootstrap` 跟着在盘文件换值
  const bootstrap: Bootstrap = options.bootstrap ?? loadBootstrap(paths);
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
  const effective = effectiveFromConfig(bootstrap.config);
  if (options.seed !== undefined) effective.seed = options.seed;
  if (options.source !== undefined) effective.active = options.source;

  /**
   * 主题底稿的初值（DEC-61～DEC-64）：合法配置取其克隆，缺失时用示例配置打底由主题写通道补。
   * `configDoc` 同时是名单正文的**唯一来源**（DEC-85 内联形制，与 Go 的
   * `filterRulesOf(s.configDoc)` 同源）——换它只能走 `adoptConfigDoc()`，理由写在
   * `application/gateway/gateway-state.ts` 的那段注释里。
   */
  const configDoc: Record<string, unknown> | undefined = bootstrap.config
    ? (structuredClone(bootstrap.config) as unknown as Record<string, unknown>)
    : undefined;

  const hostLiteral = decision.host.includes(":") ? `[${decision.host}]` : decision.host;
  /** `wsUrl` 这里**不含** `WS_PATH`（`handle.bound.wsUrl` 才是拼好的那条） */
  const urls = {
    wsUrl: `ws://${hostLiteral}:${decision.port}`,
    statusUrl: `http://${hostLiteral}:${decision.port}${STATUS_PATH}`,
  };
  const bound = { host: decision.host, port: decision.port };
  const conns = createWsConnections();
  const ctx = createGatewayContext({
    options,
    paths,
    logger,
    now,
    scheduler,
    bootstrap,
    effective,
    bound,
    urls,
    configDoc,
    clients: conns.registry,
  });

  const server = createServer((req, res) => {
    handleHttpRequest(ctx, req, res);
  });

  // `noServer: true`：升级由下面 `server.on("upgrade")` 手工交给 `wss`，
  // 于是 WS 与状态端点共用同一个端口、同一份对端地址判定（DEC-18 / AC-A-23）
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: options.maxPayload ?? DEFAULT_MAX_PAYLOAD,
  });

  wss.on("connection", (socket, req) => {
    openConnection(ctx, conns, socket, req);
  });
  ctx.inboundApi = createInboundApi(ctx);

  server.on("upgrade", (req, socket, head) => {
    handleUpgrade(ctx, wss, req, socket, head);
  });

  /* ---------------- 心跳 ---------------- */

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  if (ctx.heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => beatConnections(ctx, conns), ctx.heartbeatMs);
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
  ctx.served.port = realPort;
  if (realPort !== bound.port && (options.strictPort ?? true)) {
    // 不会发生（显式端口不会顺延），留着做防御：默认端口变了就说明有第二个网关
    logger.warn("bind", "实际端口与请求端口不一致", { requested: bound.port, actual: realPort });
  }

  if (options.autoStartSource !== false) {
    // 首挂载就按在盘配置选通道（对位 Go `internal/transport/server.go:325-334`，
    // 那条修正在 DEC-96 §10.5 E4）：此前 `SourceRegistry.currentKind` 恒为 `stub`，
    // `--source open` 与 `source.active` 都要等一次 `restartSource` 才生效——表现是
    // 「状态面三项全绿、界面显示链接成功，观众可见层一条弹幕都没有」，而 `kind=stub`
    // 是唯一的自证。刻意不走 `restartSource()`：首挂载没有旧源可收尾，也不该多一条重启日志。
    await ctx.registry.use(effective.active);
    await attachSource(ctx, currentSource(ctx));
  }

  logger.info("gateway", "网关已监听", {
    host: bound.host,
    port: realPort,
    ws: `${urls.wsUrl}${WS_PATH}`,
    status: urls.statusUrl,
    bootstrap: ctx.bootstrap.state,
    heartbeatMs: ctx.heartbeatMs,
  });

  const handle: GatewayServer = {
    bound: {
      host: bound.host,
      port: realPort,
      wsUrl: `${urls.wsUrl}${WS_PATH}`,
      statusUrl: urls.statusUrl,
    },
    hub: ctx.hub,
    registry: ctx.registry,
    logger,
    bootstrap: ctx.bootstrap,
    scheduler,
    getEffective: () => ctx.effective,
    getFilter: () => ctx.filter,
    statusPayload: () => statusPayload(ctx),
    connections: () => conns.registry.count(),
    beat: () => beatConnections(ctx, conns),
    restartSource: (reason: string) => restartSourceUseCase(ctx, reason),
    reloadConfigFromDisk: (reason?: string) => reloadConfigFromDiskUseCase(ctx, reason ?? "file"),
    inbound: (clientId: number, raw: string) =>
      ctx.hub.handleInbound(clientId, raw, ctx.inboundApi),
    close: async () => {
      if (ctx.closed) return;
      ctx.closed = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      closeConnections(conns, 1001, "gateway-shutdown");
      await currentSource(ctx).stop();
      if (ctx.detach) ctx.detach();
      // 落库旁路在停源、解订阅之后关（Go internal/transport/server.go:1693-1697 同位）。
      // Go 给 `Close` 配了 2s 的 context 等批写 goroutine 收尾；本侧 flush 是同步函数，
      // 排水在这一次调用里就地完成，所以不需要等待位——但也**不能省掉这一步**：
      // 队列里没到 64 行的尾部事件全靠它落库（§5.7）。
      ctx.store?.close();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        // 保活连接（SSE）会拖住 close()：给个兜底，别把测试挂在这
        const timer = setTimeout(() => resolveClose(), 200);
        timer.unref?.();
      });
      // 兜底之后把还没结束的连接真掐掉。本机 Node v24.21.0 实测（DEC-111 §探针读数）：
      //  `server.close()` 会顺手销毁**空闲** keep-alive 套接字（回调与客户端 close 均 1ms 内到），
      //  但对**正在输出**的连接（`/status/stream` 这种服务端永不 `end` 的）既不回调也不销毁——
      //  留着两条 `TCPSocketWrap`，进程退不出去，热重载/停机全靠这条兜底才能收口。
      //  注意它解决的是「残留套接字句柄」，**不是**端口占用：同探针里监听句柄照常释放，
      //  同端口立刻能重新 bind，所以不是 `strictPort` 的 EADDRINUSE 问题。
      //  走到这里时 WS 已逐条发过 1001，剩下的只有 HTTP 侧连接，销毁它们不影响任何收尾语义。
      server.closeAllConnections();
      wss.close();
      logger.info("gateway", "网关已关闭", { port: realPort });
    },
  };
  return { ok: true, server: handle };
}

/** 只用来给测试造一个「不真起 socket」的调度器接缝 */
export function manualScheduler(): ManualScheduler {
  return new ManualScheduler();
}

export type { LogLayer };

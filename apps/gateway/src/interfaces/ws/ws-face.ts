/**
 * WebSocket 帧面（DDD 分层批自 `apps/gateway/src/server.ts` 拆出的「帧面」；判据出处随原文件：
 * T-1.2 / docs/02 §3.1、§3.4 / DEC-18 / DEC-21 / DEC-26 / DEC-94 / REQ-12 / REQ-21 / REQ-24 / REQ-25）
 *
 * 只管**一条连接从 socket 到 `Hub` 的那段路**：upgrade 的二次地址核对与路径白名单、
 * `HubClient` 适配、逐帧派给入站用例、心跳与陈旧连接回收。业务判定一枚都不在这里——
 * `socket.on("message")` 收到文本后立刻交给 `hub.handleInbound(id, text, ctx.inboundApi)`，
 * 而 `inboundApi` 的实现在 `application/gateway/gateway-services.ts`。
 *
 * 三条从原文件继承的形制刻意保留（都各有用例在守）：
 *   1. **二进制帧只计数不断线**、坏 JSON 只计数（REQ-24）；入站处理异常也**不带走进程**（DEC-12）；
 *   2. `nextClientId` 是**模块级**自增：跨多次 `startGateway()` 也不复用编号，测试按这条读 client id；
 *   3. 连接预算（`hub.addClient`）与来源白名单分离——**Origin 不因来源而拒绝连接**（REQ-47），
 *      准入判定在帧级（`application/session/hub.ts`），这里只把 origin 原样带进 `HubClient`。
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { InboundOutcome } from "../../application/session/hub.js";
import type { HubClient } from "../../application/session/hub.js";
import { statusAllowed } from "../../domain/policy/loopback.js";
import type { ClientRegistry, GatewayContext } from "../../application/gateway/gateway-state.js";
import { WS_PATH } from "../http/routes.js";

/** 单帧上限（docs 没定数值，这里取「足够装下批量点赞、又远小于会让网关失忆」的量级） */
export const DEFAULT_MAX_PAYLOAD = 256 * 1024;
/** 超预算 / 非环回 / 版本不兼容时的关闭码（1008 = policy violation） */
export const CLOSE_POLICY = 1008;

interface ClientRecord {
  hubClient: HubClient;
  socket: WebSocket;
}

/** 连接集合：socket 只在这一层出现，application 层拿到的只有 `registry` 那份视图 */
export interface WsConnections {
  records: Map<number, ClientRecord>;
  registry: ClientRegistry;
}

export function createWsConnections(): WsConnections {
  const records = new Map<number, ClientRecord>();
  return {
    records,
    registry: {
      count: () => records.size,
      eachOpen: (visit) => {
        for (const { hubClient } of records.values()) {
          if (!hubClient.closed) visit(hubClient);
        }
      },
    },
  };
}

let nextClientId = 1;

export function makeHubClient(
  ctx: GatewayContext,
  socket: WebSocket,
  id: number,
  peer: string,
  origin: string | null,
): HubClient {
  const now = ctx.now;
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

/** `wss` 的 `connection` 事件体：从握手成功到连接收尾的全部 socket 监听 */
export function openConnection(
  ctx: GatewayContext,
  conns: WsConnections,
  socket: WebSocket,
  req: IncomingMessage,
): void {
  const { hub, logger } = ctx;
  const now = ctx.now;
  const peer = req.socket.remoteAddress ?? "unknown";
  const id = nextClientId++;
  // Origin 只在帧级用于配置写准入（REQ-47 / AC-A-54）：这里**不**因为来源而拒绝连接
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : null;
  const client = makeHubClient(ctx, socket, id, peer, origin);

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
  conns.records.set(id, { hubClient: client, socket });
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
        outcome = await hub.handleInbound(id, text, ctx.inboundApi);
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
    conns.records.delete(id);
    hub.removeClient(id, `close:${code}:${reason.toString("utf8").slice(0, 40)}`);
    client.closed = true;
  });
  socket.on("error", (error: Error) => {
    conns.records.delete(id);
    hub.removeClient(id, `error:${error.message.slice(0, 60)}`);
    client.closed = true;
  });
}

/** upgrade 的纵深防御：非环回直接 403，路径不是 `/ws` 直接 404，都不进 `wss` */
export function handleUpgrade(
  ctx: GatewayContext,
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  const peer = req.socket.remoteAddress;
  if (!statusAllowed(peer)) {
    ctx.logger.warn("transport.ws", "非环回对端尝试升级，已拒绝", { path: req.url ?? "/" });
    socket.write("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const path = (req.url ?? "").split("?")[0] ?? "";
  if (path !== WS_PATH) {
    ctx.logger.warn("transport.ws", "未知升级路径，已拒绝", { path: path || "/" });
    socket.write("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
}

/**
 * 推一次心跳。测试不挂计时器也能直接调它验证超时逻辑（`handle.beat()`）；
 * `terminatedStale` / `lastBeatTs` 是 `/status.heartbeat` 的两枚读数，落在 `ctx` 上。
 */
export function beat(ctx: GatewayContext, conns: WsConnections): void {
  const { hub, logger, pongTimeoutMs } = ctx;
  const at = ctx.now();
  ctx.lastBeatTs = at;
  for (const { hubClient, socket } of [...conns.records.values()]) {
    if (socket.readyState !== socket.OPEN) {
      conns.records.delete(hubClient.id);
      continue;
    }
    const silenceFrom = hubClient.lastPongTs ?? hubClient.lastSeenTs;
    const stale = !hubClient.alive && at - silenceFrom >= pongTimeoutMs;
    if (stale) {
      ctx.terminatedStale += 1;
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

/** 收尾：逐条发关闭帧（`close()` 用 1001，socket 已坏时退化成 terminate） */
export function closeConnections(conns: WsConnections, code: number, reason: string): void {
  for (const { hubClient, socket } of [...conns.records.values()]) {
    hubClient.closed = true;
    try {
      socket.close(code, reason);
    } catch {
      socket.terminate();
    }
  }
  conns.records.clear();
}

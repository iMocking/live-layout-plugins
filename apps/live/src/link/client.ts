/**
 * T-1.4 / T-1.7 · 浏览器侧 envelope 客户端（建连、握手声明视图、有界重连、静默忽略）
 *
 * 这一层只懂**传输**，不懂画面：它把 `classifyEnvelope` 判过的 envelope 交给 `onFrame`，
 * 把链路自己的阶段交给 `onPhase`；快照怎么落到指标 / 事件流在 `store.ts`，画到 DOM 在 `bind.ts`。
 *
 * 四条纪律写死在这里：
 *  1. **握手声明视图**（docs/02 §3.1、DEC-33）：`session.hello` 的 `view` 是网关分配预算与
 *     投递 `rundown.state` 的唯一依据；本机层与观众可见层是两条连接，不是一个页面的两个态。
 *  2. **未知 type 静默忽略**（REQ-13 / REQ-24 / DEC-12）：判定全部交给共享的
 *     `classifyEnvelope`，三条忽略路径（未知 type / 版本高于支持表 / 结构畸形）只加计数，
 *     不抛、不断线、不画东西。本客户端**永不**因为一条消息而 `close()`。
 *  3. **重连是有界的**：退避是一次性定时器的有限序列（`backoffMs`），走完就停在
 *     `disconnected` 且**不留计时器**；`retry()` 是复位预算的手动入口（留给 REQ-29 的
 *     「重连」动作）。上屏面不许有常驻循环（REQ-8 / DEC-6），自续到永远的那条路在这里
 *     是被关掉的，不是靠闸门不咬。
 *  4. **消费预算**：每视图一条连接（DEC-21）。重连一定先 `close()` 旧的再建新的，
 *     网关侧 `enforceViewBudget` 也会把同视图的旧连接换掉 —— 两层都不靠「浏览器会复用」。
 *  5. **每枚 socket 的迟到回调只属于自己的那一代连接**：旧连接迟到的 `onclose` 不许清掉新连接、
 *     也不许排重连（否则一次 `retry()` 或一次替换会滚成重连风暴）；且被网关以
 *     `replaced-by-new-view-connection` 顶替时是终态 —— 自动重连只会把对方顶掉，两页互踢。
 */
import {
  ENVELOPE_VERSION,
  classifyEnvelope,
  toEnvelope,
  type Envelope,
  type LinkState,
  type ViewKind,
  type WireMessage,
} from "@soforge/live-layout-shared";
import { browserSocket, type SocketFactory, type SocketLike } from "./transport.ts";

/**
 * 退避序列（ms）。首档短是因为本地网关重启通常在秒级；末档 9.6 秒是「再往下等就该让人
 * 手动干预」的分界。总尝试次数 = 序列长度，走完即终态（见文件头第 3 条）。
 */
export const LINK_BACKOFF_MS: readonly number[] = Object.freeze([300, 900, 2400, 4800, 9600]);

/** 网关同视图替换旧连接时用的 close reason（见 `apps/gateway/src/hub.ts` 的 `enforceViewBudget`） */
export const REPLACED_CLOSE_REASON = "replaced-by-new-view-connection";

/**
 * 上行帧的 `source` 取值。契约里这一位只表示**数据出处**（stub / open / enhancer / gateway），
 * 页面不是数据源，而 DEC-33 已明令不给 `EnvelopeSource` 加页面档位 —— 于是取「本机自产」
 * 那一档，与本仓既有入站夹具（`test/gateway-*.test.mjs` 的 `UP`）同形制。网关只用 `view`
 * 与 Origin 判定，不读这一位。
 */
export const UPSTREAM_SOURCE = "gateway" as const;

/** 计时器句柄：`schedule` 注入的是浏览器还是 Node 都不关心 */
export type LinkTimer = unknown;

export interface LinkPhaseChange {
  phase: LinkState;
  /** 为什么到这一档：排障用，观众可见层只把它折成低对比标记（REQ-13） */
  reasonCode: string;
  ts: number;
}

export interface LinkCounters {
  /** 成功 open 的次数（含重连） */
  opens: number;
  /** 对端或本端关闭次数 */
  closes: number;
  /** 传输层 error 事件次数 */
  transportErrors: number;
  /** 发出的帧数（握手 + 后续控制帧） */
  sent: number;
  /** 握手帧次数：一条连接一次，重连会再来一次 */
  hellos: number;
  /** 收到的、被接受的帧数 */
  frames: number;
  /** 其中 `session.snapshot` 的条数（重连对齐的证据） */
  snapshots: number;
  ignoredUnknownType: number;
  ignoredBadVersion: number;
  ignoredMalformed: number;
  /** `onFrame` 自己抛错被吞掉的次数（回调坏不等于链路坏） */
  applyFailures: number;
  /** 已排队的重连次数 */
  reconnects: number;
}

export interface LinkClientOptions {
  view: ViewKind;
  /** 端点：`null` = 未配置，此时 `start()` 不建连（`endpoint.ts` 的解析结果） */
  url: string | null;
  socket?: SocketFactory;
  schedule?: (fn: () => void, ms: number) => LinkTimer;
  clear?: (timer: LinkTimer) => void;
  now?: () => number;
  backoffMs?: readonly number[];
  onFrame: (envelope: Envelope) => void;
  onPhase?: (change: LinkPhaseChange) => void;
}

export interface LinkClient {
  start(): void;
  stop(): void;
  /** 手动重连：复位退避预算后重新建连（REQ-29 的「重连」动作接口） */
  retry(): void;
  send(type: string, payload: Record<string, unknown>): boolean;
  readonly phase: LinkState;
  readonly lastFrameTs: number | null;
  readonly attempts: number;
  counters(): LinkCounters;
}

const emptyCounters = (): LinkCounters => ({
  opens: 0,
  closes: 0,
  transportErrors: 0,
  sent: 0,
  hellos: 0,
  frames: 0,
  snapshots: 0,
  ignoredUnknownType: 0,
  ignoredBadVersion: 0,
  ignoredMalformed: 0,
  applyFailures: 0,
  reconnects: 0,
});

/** 一次性定时器：显式命名，是为了让「这里没有常驻循环」在源码层可读 */
const defaultSchedule = (fn: () => void, ms: number): LinkTimer =>
  setTimeout(fn, ms) as unknown as LinkTimer;
const defaultClear = (timer: LinkTimer): void => {
  clearTimeout(timer as ReturnType<typeof setTimeout>);
};

/**
 * 造一条链路的客户端。不自动开：入口显式 `start()`，因为「画面先渲染完再连」是
 * REQ-14 的顺序要求（先有零数据画面，数据只是往上盖文本）。
 */
export function createLinkClient(opts: LinkClientOptions): LinkClient {
  const makeSocket = opts.socket ?? browserSocket;
  const schedule = opts.schedule ?? defaultSchedule;
  const clear = opts.clear ?? defaultClear;
  const now = opts.now ?? (() => Date.now());
  const backoff = opts.backoffMs ?? LINK_BACKOFF_MS;
  const counters = emptyCounters();

  let phase: LinkState = "unconfigured";
  let lastFrameTs: number | null = null;
  let attempts = 0;
  let seq = 0;
  let socket: SocketLike | null = null;
  let timer: LinkTimer = null;
  let stopped = false;
  let started = false;

  function setPhase(next: LinkState, reasonCode: string): void {
    phase = next;
    opts.onPhase?.({ phase: next, reasonCode, ts: now() });
  }

  function cancelTimer(): void {
    if (timer !== null) {
      clear(timer);
      timer = null;
    }
  }

  function write(message: WireMessage): boolean {
    if (!socket) return false;
    seq += 1;
    const envelope = toEnvelope(message, {
      seq,
      ts: now(),
      source: UPSTREAM_SOURCE,
      v: ENVELOPE_VERSION,
    });
    try {
      socket.send(JSON.stringify(envelope));
    } catch {
      // 发送失败：交给 onclose / onerror 走重连，这里只报告这一帧没出去
      return false;
    }
    counters.sent += 1;
    return true;
  }

  function onMessage(event: { data: unknown }): void {
    const raw = event.data;
    if (typeof raw !== "string") {
      // 契约是 JSON 文本帧；二进制一律按畸形忽略，不做解码尝试
      counters.ignoredMalformed += 1;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      counters.ignoredMalformed += 1;
      return;
    }
    const verdict = classifyEnvelope(parsed);
    if (!verdict.accepted) {
      // 静默忽略 + 计数（REQ-13 / REQ-24）：不断线、不提示、不改画面
      if (verdict.reason === "unknown-type") counters.ignoredUnknownType += 1;
      else if (verdict.reason === "unsupported-version") counters.ignoredBadVersion += 1;
      else counters.ignoredMalformed += 1;
      return;
    }
    counters.frames += 1;
    if (verdict.envelope.type === "session.snapshot") counters.snapshots += 1;
    lastFrameTs = now();
    try {
      opts.onFrame(verdict.envelope);
    } catch {
      counters.applyFailures += 1;
    }
  }

  function scheduleReconnect(): void {
    const wait = attempts < backoff.length ? backoff[attempts] : undefined;
    if (wait === undefined) {
      // 有界：走完退避序列就停下，不留计时器（终态由页面决定是刷新还是手动 retry）
      setPhase("disconnected", "retry-exhausted");
      return;
    }
    attempts += 1;
    counters.reconnects += 1;
    setPhase("disconnected", "reconnect-pending");
    timer = schedule(() => {
      timer = null;
      if (!stopped) open();
    }, wait);
  }

  function open(): void {
    try {
      const next = makeSocket(opts.url as string);
      socket = next;
      next.onopen = () => {
        if (socket !== next) return;
        counters.opens += 1;
        attempts = 0;
        seq = 0;
        setPhase("connected", "open");
        counters.hellos += 1;
        write({ t: "session.hello", view: opts.view, v: ENVELOPE_VERSION });
      };
      next.onmessage = (event) => {
        if (socket !== next) return;
        onMessage(event);
      };
      next.onclose = (event) => {
        counters.closes += 1;
        // 旧连接迟到的 close（retry / stop 之后才到）不得动新连接的状态与排程
        if (socket !== next) return;
        socket = null;
        if (stopped) {
          setPhase("disconnected", "stopped");
          return;
        }
        if (event?.reason === REPLACED_CLOSE_REASON) {
          // 另一条同视图连接已接管：自动重连会把它顶掉，最终两页互相驱逐成风暴
          setPhase("disconnected", REPLACED_CLOSE_REASON);
          return;
        }
        scheduleReconnect();
      };
      next.onerror = () => {
        counters.transportErrors += 1;
      };
    } catch {
      // 端点不可达 / 非浏览器环境：与「连上又被关」同一条路，不抛给调用方
      socket = null;
      counters.transportErrors += 1;
      scheduleReconnect();
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      if (!opts.url) {
        // 未配置端点：不建连、不排程（endpoint.ts 的第三条理由）
        setPhase("unconfigured", "endpoint-missing");
        return;
      }
      open();
    },
    stop() {
      stopped = true;
      cancelTimer();
      const active = socket;
      socket = null;
      if (active) {
        try {
          active.close();
        } catch {
          // 已经断了：关不掉不是错误
        }
      }
      setPhase("disconnected", "stopped");
    },
    retry() {
      cancelTimer();
      const active = socket;
      socket = null;
      if (active) {
        try {
          active.close();
        } catch {
          /* 同上 */
        }
      }
      attempts = 0;
      started = true;
      stopped = false;
      if (!opts.url) {
        setPhase("unconfigured", "endpoint-missing");
        return;
      }
      open();
    },
    send(type, payload) {
      // 帧型由调用方（本机层的写动作）保证，这里只过一次边界转换：客户端不认识具体帧型
      return write({ t: type, ...payload } as WireMessage);
    },
    get phase() {
      return phase;
    },
    get lastFrameTs() {
      return lastFrameTs;
    },
    get attempts() {
      return attempts;
    },
    counters() {
      return { ...counters };
    },
  };
}

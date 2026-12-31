/**
 * 官方通道的长连源（Node 载体移植；判据出处 T-3.3 / T-3.4 / T-3.5 / T-3.6 / REQ-26 / REQ-24，
 * 对位 Go 件 `internal/openlive/source.go` + `session.go`）
 *
 * 一条 `RoomEventSource`：start → wss 拨号 → AUTH → 收包归一化 → 双心跳 → 退避重连 → end。
 * 三条硬纪律在本文件落地（照 Go 侧逐条保住）：
 *  1. **显式失败，不自动回落 enhancer**（用户裁决）：本文件不认识 enhancer、不认识 stub，
 *     连不上就是 disconnected + 可读 reasonCode，绝不换源；
 *  2. **「没收到」不等于「连上了」**：connected 相必须由 AUTH_REPLY（op=8）给出，
 *     并且状态面同时念 `packets` 与 `lastEventTs`——只有链路没有数据时，
 *     这两位在 ops 上就是唯一的自证；
 *  3. **凭据只在内存**：身份码 / access_key / access_secret / app_id 都不进状态、
 *     不进日志、不进事件（外显一律 maskSecret 形制或「长度/布尔」）。
 *
 * **与 Go 的两处结构差异**（都登记在 DEC 里，不是隐藏债）：
 *  - Go 把「生命周期与状态面」和「会话循环」分在 source.go / session.go 两枚件里（同包所以互访无环），
 *    本侧合并成这一个类文件：载体的分层闸门 R4 禁模块环，拆两枚必须再造一层 host 接口，
 *    收益只是文件长度、代价是把一份簿记切成两处口径；
 *  - Go 用 goroutine + channel + ticker，本侧用单线程 async + 注入的 `Scheduler` 时间接缝
 *    （与 `stub-source.ts` 共用同一枚接缝，`ManualScheduler` 因此能把整条重连时间线跑在虚拟时钟上）。
 *    「读协程」换成 `ws.ts` 的回调，因此 Go 那段「必须先关连接才解得开 ReadMessage」的收口纪律
 *    在这里体现为 `finish()` 里先清定时器再关连接（顺序仍然要紧：反了会在已断的 socket 上排队）。
 *
 * 并发不变量：`start()` 之后只有一条 supervise 循环在改簿记字段（JS 单线程 ⇒ 无锁），
 * 但**派发与出网一律不在持有状态的同步段里做**——hub 的快照路径会反向读源状态。
 */
import {
  DEFAULT_GIFT_COIN,
  maskSecret,
  parseNormalized,
  toEnvelope,
  type Envelope,
  type LinkState,
  type LinkStatus,
  type MetricMap,
  type Normalized,
  type RoomEventSource,
  type SourceContext,
  type SourceKind,
  type Unsubscribe,
} from "@soforge/live-layout-shared/server";
import {
  createMetricsState,
  metricsView,
  reduceEvent,
  type MetricsState,
} from "../../../domain/event/metrics-view.js";
import {
  NOTE_CONTROL,
  NOTE_DUPLICATE,
  NOTE_MALFORMED,
  NOTE_MAPPED,
  NOTE_MIRROR,
  NOTE_UNPARSED,
  OpenEventFeed,
  authReplyCode,
  interactionEnd,
  parseMessage,
  type MapNote,
} from "../../../domain/source/openlive-mapping.js";
import {
  ApiError,
  Client,
  EgressDeniedError,
  isSessionGone,
  isSignatureLayer,
  signerFromValues,
  type HttpSender,
  type StartInfo,
} from "./client.js";
import {
  HEADER_SIZE,
  OP_AUTH_REPLY,
  OP_HEARTBEAT_REPLY,
  OP_MESSAGE,
  OP_USER_DISCONNECT,
  OP_AUTH_FAILED,
  authFrame,
  decodeFrames,
  heartbeatFrame,
  FrameError,
  type FrameLimits,
  type Packet,
} from "./frame.js";
import { openliveCredential, type OpenliveCredential } from "../../config/openlive-credentials.js";
import { realScheduler, type Scheduler } from "../stub-source.js";
import { wsDialer, type Dialer, type WsConn } from "./ws.js";
import type { Signer } from "./sign.js";

/** 契约的通道值（`SourceKind` 的三枚之一，也是 `session.snapshot` 的 `source` 段取值） */
export const OPEN_KIND = "open" as const satisfies SourceKind;

/**
 * `/status` 的 `source.implementation` 与 `source.built[].implementation` 念出的实现名。
 * 取值与 Go 侧逐字相同（`internal/openlive/source.go:34` 的 `Implementation`）——移植批的原则是
 * 「两侧念同一句话」，这样运营面与既有的日志检索式不用分叉。
 * 注：**契约件里没有这张表**（`contract/gateway-v1.json` 无 `implementations` 键，
 * 全仓 `OpenPlatformSource` 只有 Go 常量与本件两处），所以一致性靠本常量单点声明，
 * 不靠件内对账；console 侧不消费这个字段。
 */
export const OPEN_IMPLEMENTATION = "OpenPlatformSource";

/**
 * reasonCode 全集（小写连字符，共 23 枚，取值与 Go 侧逐字相同）。
 *
 * 每枚的出现条件写在它自己的注释上——这是 ops 唯一读得懂的东西。
 * 标签表在 `apps/console/src/legacy/ops/sources.ts` 的 `SOURCE_REASON_LABELS`，
 * 双向对表机检 `apps/console/test/ops-reason-labels.test.mjs` 的扫描面是 **Go 目录**，
 * 因此本文件新增同名字面不会让它变红；反之，改动这里的原因码集合**必须**同步改那枚标签表
 * （DEC-108 的「TS 侧按现役 Go 逐条重锚」纪律，不是闸门能替我记住的事）。
 */
export const OPEN_REASON = Object.freeze({
  /** access_key / access_secret 缺键或仍是模板占位值（T-3.6）。同时把 available 压成 false */
  credUnset: "open-cred-unconfigured",
  /** secrets 的 credentials 条目里没有 appId（或不是正整数）。2026-12-27 的现网归因就卡在这里 */
  appIDUnset: "open-appid-unconfigured",
  /**
   * 主播身份码没填。它是**开播期填一次的值**——2026-12-27 现网复核为
   * 「长期有效直到在后台手动重置」，旧记载「约 5 分钟有效」已作废。
   * 它不像 access_key 那样由本机长期保管，所以缺它不压 available。
   */
  authCodeUnset: "open-authcode-unconfigured",
  /** 已具备出网条件，正在 start / 拨号（degraded 相，不是故障） */
  connecting: "open-connecting",
  /** AUTH_REPLY（op=8）已到，业务包开始流入（connected 相） */
  linkUp: "open-link-up",
  /** `/v2/app/start` 被业务码拒（项目未上线 / 房间未开播 / 权限未开等）。码值在状态面的 `startCode` */
  startDenied: "open-start-denied",
  /** start 回来了 code=0 但回执形制不对（缺 game_id / auth_body / 无 wss 地址） */
  startInvalid: "open-start-invalid-reply",
  /** 撞在签名层错误码 ⇒ 请求没走到业务校验，是本包请求形制问题而不是用户的配置问题 */
  signatureLayer: "open-signature-layer",
  /**
   * start 回 7007「身份码错误」。**唯一会让本通道停手**的原因——同一枚码重发必然还是 7007，
   * 退避重试只是按分钟烧 start 配额（纪律：不做静默重试）。
   */
  authCodeExpired: "open-authcode-expired",
  /** wss 握手没成（TCP / TLS / HTTP 升级层失败） */
  dialFailed: "open-dial-failed",
  /** 拿到的候选地址不是 wss、或出网护栏把目标挡下。正常情况下 start 已过滤，这枚是护栏真触发的证据 */
  insecureLink: "open-insecure-link-denied",
  /** AUTH 已发但窗口内没等到 op=8，或回执信封 code 非 0 */
  authRejected: "open-auth-rejected",
  /** 超过 3×心跳没收到任何帧（远端静默掉线不发 close 是常态） */
  readTimeout: "open-read-timeout",
  /** 对端发来 close 帧 */
  remoteClose: "open-remote-close",
  /** 服务端下 op=6（USER_DISCONNECT）主动要求断开 */
  serverDisconnect: "open-server-disconnect",
  /** WS 帧形制错误或单消息超上限（收到的是垃圾帧） */
  frameError: "open-frame-error",
  /** 包帧解码自洽性失败 / 解压炸弹闸触发（frame.ts 的三道闸） */
  packetError: "open-packet-error",
  /** 读路径或写路径拿到网络错误（既非超时也非对端 close） */
  linkDrop: "open-link-drop",
  /** 服务端下 INTERACTION_END 且 game_id 与在场场次一致 ⇒ 已停推，重开项目。属**计划内**更替 */
  interactionEnd: "open-interaction-end",
  /** 项目心跳回 7000 / 7003 ⇒ 场次已被服务端关闭（多为心跳超时） */
  sessionGone: "open-session-gone",
  /** 本轮「未发心跳时长」已越过 180s 的服务端关场死线 ⇒ 主动收场重开 */
  heartbeatOverdue: "open-heartbeat-overdue",
  /** 连接数已用到预算上限（5 枚里给重连窗口留 2）。它响就说明有连接没交回（泄漏） */
  connBudget: "open-conn-budget-exceeded",
  /** stop() 主动收尾。切源与关播的正常收尾不算故障（DEC-12 同一口径） */
  sourceStopped: "open-source-stopped",
});

/** 状态面可念出的原因码全集（用例断言枚数与标签表对表时用） */
export const OPEN_REASON_CODES: readonly string[] = Object.freeze(Object.values(OPEN_REASON));

/** 取值只允许现盘词表 `contract.LinkStates`：规格里的 connecting / retrying **在盘上不存在** */
const STATE_CONNECTED: LinkState = "connected";
const STATE_DEGRADED: LinkState = "degraded";
const STATE_DISCONNECTED: LinkState = "disconnected";
const STATE_UNCONFIGURED: LinkState = "unconfigured";

/** 默认时限：20s 双心跳与 180s 项目死线是协议侧给的数，其余是本仓的取值。测试把档位改小到毫秒级 */
export const OPEN_DEFAULTS = Object.freeze({
  projectHeartbeatMs: 20_000,
  linkHeartbeatMs: 20_000,
  authReplyMs: 5_000,
  /** 3×心跳无任何帧即判死 */
  idleTimeoutMs: 60_000,
  heartbeatLimitMs: 180_000,
  dialTimeoutMs: 8_000,
  httpTimeoutMs: 10_000,
  endTimeoutMs: 5_000,
  backoffMinMs: 1_000,
  backoffMaxMs: 30_000,
  /** 「多少个重连周期后重新 start」的下限（协议给的 reinit_period 语义） */
  minReinitPeriod: 3,
  /** 官方侧对单插件的并发连接上限；本机取满它并给重连窗口留 2 枚 ⇒ 常规在用的连接最多 3 条（T-3.5） */
  maxConnections: 5,
  reservedForReconnect: 2,
  /** 每 HeartbeatLimit/4 查一次「未发心跳时长」 */
  heartbeatWatchDiv: 4,
});

/** 「身份码错误」的业务码（2026-12-25 现网读数为 7007，下划线形制以避开房间号形制规则） */
export const AUTH_CODE_EXPIRED_CODE = 7_007;

/** WS 关闭码：本侧主动收尾用 1001（Going Away），与 Go 的 CloseGoingAway 同值 */
const CLOSE_GOING_AWAY = 1_001;

/** 状态面对象（`LinkStatus` 的扩展形制；`hub.publishStatus` 原样透传，所以每一枚键都要能回答运营会问的问题） */
export interface OpenLinkStatus extends LinkStatus {
  kind: "open";
  state: LinkState;
  startCode?: number;
  links: number;
  linkIndex: number;
  reinitPeriod?: number;
  rounds?: number;
  connBudget: number;
  openConns: number;
  heartbeats: number;
  linkHBs: number;
  hbFails: number;
  heartbeatAgeMs: number;
  frames: number;
  packets: number;
  events: number;
  unparsed?: number;
  malformed?: number;
  dupes?: number;
  control?: number;
  /**
   * 跨房镜像弹幕（`LIVE_OPEN_PLATFORM_DM_MIRROR`）被认出没消费的条数（DEC-113）。
   * 只在 >0 时落键，与其余四枚分档同形制。**它是弹幕类型是否真已开通的旁证**：
   * 镜像与正身同批下发，所以 `mirror > 0` 而台账里没有本房弹幕时，问题在我们的名单与
   * 匹配（REQ-17），不在「运营没给这个应用开弹幕类型」。
   */
  mirror?: number;
  staleEnds?: number;
  endNoGame?: number;
  budgetDrops?: number;
  room?: string;
  credential?: string;
}

export type OpenLogLevel = "debug" | "info" | "warn" | "error";
export type OpenLog = (level: OpenLogLevel, msg: string, fields?: Record<string, unknown>) => void;

export interface OpenSourceOptions {
  /** wss 拨号接缝。缺省走真实拨号器——**不注入就无法离线验证握手、重连与预算** */
  dialer?: Dialer;
  /** 注入整枚官方端点客户端（测试指向环回假服务）；给了它则忽略 signer/base/sender 三枚 */
  client?: Client;
  /** 官方端点的出网传输位（与 `client` 互斥，注入 `client` 时不生效） */
  sender?: HttpSender;
  base?: string;
  egressHosts?: string[];
  /**
   * 凭据读取位：每次 `start()` 现读一次（Go 侧是从 `source.Context.Open` 取，
   * 载体的 `SourceContext` 不带凭据字段——契约缺口按 DEC-108 ③ 不重生成契约件，
   * 因此改由装配层给一枚 thunk，读的是 `Bootstrap.secrets`）。
   */
  credentials?: () => OpenliveCredential;
  now?: () => number;
  /** 诊断出口，**必须在派发段之外调用**。缺省丢弃 */
  log?: OpenLog;
  /** 时间接缝：`ManualScheduler` 让重连与心跳时间线跑在虚拟时钟上 */
  scheduler?: Scheduler;
  /** REQ-11 的礼物阈值（Go 侧走 ctx.GiftCoin，本侧走构造位 + `setGiftCoin`） */
  giftCoin?: number;
  projectHeartbeatMs?: number;
  linkHeartbeatMs?: number;
  authReplyMs?: number;
  idleTimeoutMs?: number;
  heartbeatLimitMs?: number;
  dialTimeoutMs?: number;
  httpTimeoutMs?: number;
  endTimeoutMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  /** 0 ⇒ 5 */
  maxConnections?: number;
  /** 0 ⇒ 2 */
  reserveForReconnect?: number;
  /** 0 ⇒ 4096 */
  dedupCapacity?: number;
  limits?: FrameLimits;
  /** 只服务于退避抖动（测试注入定值可复算）。缺省 `Math.random` */
  rand?: () => number;
}

interface RoundResult {
  connected: boolean;
  reason: string;
}

/** 拨号与运行体之间的回调桥：拨号时就要把回调交出去，运行体建好后再填上 */
interface ConnSink {
  onMessage?: (data: Buffer) => void;
  onClose?: (info: { code: number; reason: string }) => void;
  onError?: (err: Error) => void;
}

function errText(err: unknown): string {
  if (err === null || err === undefined) return "";
  return err instanceof Error ? err.message : String(err);
}

/** 护栏触发与网络失败要分开念：前者说明本机的出网纪律起作用了（正常不该响），后者是远端问题 */
function isGuardRejection(err: unknown): boolean {
  if (err instanceof EgressDeniedError) return true;
  const code = (err as { code?: unknown })?.code;
  return code === "insecure-link" || code === "bad-endpoint";
}

/** 读路径错误分成「协议/尺寸垃圾」与「链路断开」两类（都只报类别，不带远端原文） */
function readReason(err: unknown): string {
  if (err instanceof RangeError) return OPEN_REASON.frameError;
  const msg = errText(err);
  if (/maxPayload|frame size|too big|invalid (?:opcode|frame)/i.test(msg)) {
    return OPEN_REASON.frameError;
  }
  return OPEN_REASON.linkDrop;
}

/** 解压炸弹类闸（超量 / 超深 / 超包数 / 未知版本）。未知版本也归进来：对端形制已变，继续收只会解出垃圾 */
function isBombError(err: unknown): boolean {
  if (!(err instanceof FrameError)) return false;
  return (
    err.code === "too-deep" ||
    err.code === "decompress-limit" ||
    err.code === "too-many-packets" ||
    err.code === "unknown-version"
  );
}

export class OpenPlatformSource implements RoomEventSource {
  readonly kind: SourceKind = OPEN_KIND;
  readonly implementation = OPEN_IMPLEMENTATION;

  private readonly dialer: Dialer;
  private readonly limits: FrameLimits;
  private readonly base?: string;
  private readonly sender?: HttpSender;
  private readonly egressHosts?: string[];
  private readonly injectedClient?: Client;
  private readonly credentialSource: () => OpenliveCredential;
  private readonly clockOf: () => number;
  private readonly log: OpenLog;
  private readonly scheduler: Scheduler;
  private readonly rand: () => number;

  private readonly ms = {
    projectHeartbeat: 0,
    linkHeartbeat: 0,
    authReply: 0,
    idleTimeout: 0,
    heartbeatLimit: 0,
    dialTimeout: 0,
    httpTimeout: 0,
    endTimeout: 0,
    backoffMin: 0,
    backoffMax: 0,
  };
  private readonly dedupCapacity: number;

  /* 簿记（全部由那一条 supervise 循环与 start/stop 改写） */
  private ctx: SourceContext | null = null;
  private client: Client | null = null;
  private feed: OpenEventFeed;
  private metrics: MetricsState = createMetricsState();
  private status: OpenLinkStatus;
  private runningFlag = false;
  /** 应用级凭据齐备（access_key/secret + app_id）⇒ `available` 的取值 */
  private ready = false;
  private sinceTs = 0;
  private lastEvent = 0;
  private hasLast = false;

  /* 凭据位（真值只在内存；外显一律 maskSecret / 布尔 / 长度） */
  private appId = 0;
  private authCode = "";
  private credRef = "";
  private roomMask = "";
  private giftCoinValue: number;

  /* 场次簿记 */
  private info: StartInfo | null = null;
  /** 本场次已跑的重连轮数（同时是 wss_link 轮转下标） */
  private rounds = 0;
  private reinitPeriod = 0;
  private linkIndex = 0;
  private links = 0;
  private roundStart = 0;

  /* 计数（状态面外显；命名与 enhancer 的同类项保持一致） */
  private startCode = 0;
  private hasStartCode = false;
  private heartbeats = 0;
  private hbFails = 0;
  private lastHB = 0;
  private hasLastHB = false;
  /** 本条连接发出的 WS 心跳数（与 heartbeats = 项目心跳数分开：合并成一枚就看不出「连接活着但项目没续上」） */
  private linkHBs = 0;
  private frames = 0;
  private packets = 0;
  private eventsOut = 0;
  private unparsed = 0;
  private malformed = 0;
  private dupes = 0;
  private control = 0;
  /** 跨房镜像弹幕数（mapping 的 `NOTE_MIRROR` 档），语义见该常量注释 */
  private mirror = 0;
  private staleEnds = 0;
  private endNoGame = 0;
  private openConns = 0;
  private connBudget = 0;
  private budgetDrops = 0;

  private readonly eventHandlers = new Set<(e: Envelope) => void>();
  private readonly statusHandlers = new Set<(s: LinkStatus) => void>();
  private seq = 0;

  /* 运行期的接缝位 */
  private activeConn: WsConn | null = null;
  private readonly timers = new Set<number>();
  private readonly wakeups = new Set<() => void>();
  private superviseTask: Promise<void> | null = null;

  constructor(opts: OpenSourceOptions = {}) {
    this.dialer = opts.dialer ?? wsDialer;
    this.limits = opts.limits ?? {};
    this.base = opts.base;
    this.sender = opts.sender;
    this.egressHosts = opts.egressHosts;
    this.injectedClient = opts.client;
    this.credentialSource = opts.credentials ?? (() => openliveCredential(null));
    this.clockOf = opts.now ?? (() => Date.now());
    this.log = opts.log ?? (() => {});
    this.scheduler = opts.scheduler ?? realScheduler;
    this.rand = opts.rand ?? Math.random;
    this.giftCoinValue = opts.giftCoin ?? DEFAULT_GIFT_COIN;
    this.dedupCapacity = opts.dedupCapacity ?? 0;
    this.ms.projectHeartbeat = this.pick(opts.projectHeartbeatMs, OPEN_DEFAULTS.projectHeartbeatMs);
    this.ms.linkHeartbeat = this.pick(opts.linkHeartbeatMs, OPEN_DEFAULTS.linkHeartbeatMs);
    this.ms.authReply = this.pick(opts.authReplyMs, OPEN_DEFAULTS.authReplyMs);
    this.ms.idleTimeout = this.pick(opts.idleTimeoutMs, OPEN_DEFAULTS.idleTimeoutMs);
    this.ms.heartbeatLimit = this.pick(opts.heartbeatLimitMs, OPEN_DEFAULTS.heartbeatLimitMs);
    this.ms.dialTimeout = this.pick(opts.dialTimeoutMs, OPEN_DEFAULTS.dialTimeoutMs);
    this.ms.httpTimeout = this.pick(opts.httpTimeoutMs, OPEN_DEFAULTS.httpTimeoutMs);
    this.ms.endTimeout = this.pick(opts.endTimeoutMs, OPEN_DEFAULTS.endTimeoutMs);
    this.ms.backoffMin = this.pick(opts.backoffMinMs, OPEN_DEFAULTS.backoffMinMs);
    this.ms.backoffMax = this.pick(opts.backoffMaxMs, OPEN_DEFAULTS.backoffMaxMs);

    let budget = this.pick(opts.maxConnections, OPEN_DEFAULTS.maxConnections);
    let reserve = this.pick(opts.reserveForReconnect, OPEN_DEFAULTS.reservedForReconnect);
    if (reserve >= budget) {
      // 「预留」吃满预算等于一条都不给拨，那是配置错误而不是策略：
      // 退化成只留 1 枚，并在状态面上看得见（connBudget 念的是**可用**数）。
      reserve = budget - 1;
    }
    budget -= reserve;
    this.connBudget = budget;
    this.feed = new OpenEventFeed(this.dedupCapacity);
    this.sinceTs = this.clockOf();
    this.roomMask = maskSecret(undefined);
    this.status = this.buildStatus(STATE_UNCONFIGURED, false, OPEN_REASON.credUnset, this.sinceTs);
  }

  /** 「未配置凭据」口径（T-3.6）：没配 access_key/secret 与 app_id 时**连一次出网都不该发** */
  get available(): boolean {
    return this.ready;
  }

  get running(): boolean {
    return this.runningFlag;
  }

  setGiftCoin(giftCoin: number): void {
    this.giftCoinValue = Math.max(1, Math.trunc(giftCoin));
  }

  /**
   * `/status.source.link` 的读数面（`gateway-state.currentSourceStatus` → http-face）。
   *
   * **按读重建，不回读上一次 publish 的副本**（DEC-113 改判）。旧形制返回 `{ ...this.status }`，
   * 于是状态面只在**状态跳变**时刷新：`frames` / `packets` / `events` / 四枚分档计数 /
   * `heartbeatAgeMs` 全被冻在最近一次 publish 的那一刻。现网实测到这一幕——连着 11 分钟里
   * 四次读取（11s / 128s / 239s / 663s）逐字节相同，含 `heartbeatAgeMs=51` 这种本该每秒涨的数，
   * 结果「平台一条都没下发」与「下发了但本侧不认」在 ops 面上**长得一模一样**（都是 packets=0），
   * 而 hub 计数与台账又确实是现势的，排障时只能靠那两侧。
   * 状态位（`state` / `degraded` / `reasonCode` / `sinceTs`）仍取最后一次发布的值——那些是跳变语义，
   * 现读会把「什么时候变成这样的」冲掉；计数位与年龄位现读才有意义。
   *
   * 代价点名：本函数从 O(1) 浅拷贝变成一次对象装配（含约 20 次字段写），`/status` 与
   * `http-face.ts:274` 的那行终端摘要各调一次——都是人眼频度，不在每帧路径上。
   */
  lastStatus(): LinkStatus {
    const snap = this.status;
    return this.buildStatus(
      snap.state,
      snap.degraded,
      snap.reasonCode ?? "",
      snap.sinceTs ?? this.sinceTs,
      // 年龄位按**读取时刻**算，否则会用状态起算时刻把「距上次心跳多久」冻成 0
      this.clock(),
    );
  }

  snapshot(): MetricMap {
    // enhancerEnabled 传 false：官方通道的三项增强指标本来就不由它供给（REQ-19 的口径只属于非官方那路）
    return metricsView(this.metrics, this.clock(), { enhancerEnabled: false });
  }

  onEvent(h: (e: Envelope) => void): Unsubscribe {
    this.eventHandlers.add(h);
    return () => this.eventHandlers.delete(h);
  }

  onStatus(h: (s: LinkStatus) => void): Unsubscribe {
    this.statusHandlers.add(h);
    return () => this.statusHandlers.delete(h);
  }

  /**
   * 幂等重启：已在跑等价于先 stop 再 start（接口约定）。
   *
   * 就绪门槛（T-3.6，用户裁决「显式失败」）：三道门任一不过都只发一条 unconfigured 状态、
   * **绝不拨号也不发一次 HTTP**，并且不动其它通道——没有回落，只有这一路的读数。
   */
  async start(ctx: SourceContext): Promise<void> {
    await this.stop();

    const stamp = ctx.now();
    this.ctx = ctx;
    this.feed = new OpenEventFeed(this.dedupCapacity);
    this.metrics = createMetricsState();
    this.seq = 0;
    this.sinceTs = stamp;
    this.lastEvent = stamp;
    this.hasLast = false;
    this.info = null;
    this.rounds = 0;
    this.reinitPeriod = 0;
    this.linkIndex = 0;
    this.links = 0;
    this.startCode = 0;
    this.hasStartCode = false;
    this.heartbeats = 0;
    this.hbFails = 0;
    this.lastHB = 0;
    this.hasLastHB = false;
    this.linkHBs = 0;
    this.frames = 0;
    this.packets = 0;
    this.eventsOut = 0;
    this.unparsed = 0;
    this.malformed = 0;
    this.dupes = 0;
    this.control = 0;
    this.mirror = 0;
    this.staleEnds = 0;
    this.endNoGame = 0;
    this.budgetDrops = 0;
    this.roundStart = stamp;

    const cred = this.credentialSource();
    this.credRef = cred.ref.trim();
    this.appId = cred.appId;
    this.authCode = cred.authCode.trim();
    this.roomMask = maskSecret(undefined); // 本轮还没 start，房间号未知
    const signer: Signer | null = signerFromValues(cred.accessKeyId, cred.accessKeySecret, {
      now: this.clockOf,
    });
    this.ready = signer !== null && this.appId > 0;
    this.client = this.buildClient(signer);

    let status: OpenLinkStatus;
    let dial = false;
    if (signer === null) {
      status = this.buildStatus(STATE_UNCONFIGURED, false, OPEN_REASON.credUnset, stamp);
    } else if (this.appId <= 0) {
      status = this.buildStatus(STATE_UNCONFIGURED, false, OPEN_REASON.appIDUnset, stamp);
    } else if (this.authCode === "") {
      status = this.buildStatus(STATE_UNCONFIGURED, false, OPEN_REASON.authCodeUnset, stamp);
    } else {
      dial = true;
      status = this.buildStatus(STATE_DEGRADED, true, OPEN_REASON.connecting, stamp);
    }
    this.status = status;
    this.runningFlag = true;
    for (const h of [...this.statusHandlers]) h(status);
    if (!dial) return;

    this.superviseTask = this.supervise();
    void this.superviseTask.catch((err) => {
      // 永不抛（REQ-24）：循环里任何意外都只念一条 error，不留未处理的 rejection
      this.log("error", "官方通道会话循环异常退出", { detail: errText(err) });
    });
  }

  /** 收尾（幂等）：停循环、等它真退出，不留定时器；随后 best-effort 调一次 `/v2/app/end` */
  async stop(): Promise<void> {
    if (!this.runningFlag) return;
    this.runningFlag = false;
    const status = this.buildStatus(
      STATE_DISCONNECTED,
      false,
      OPEN_REASON.sourceStopped,
      this.clock(),
    );
    this.status = status;
    // 等退出而不是不等：循环里挂着四枚定时器与一条 socket，不等就会在 stop 返回后短暂残留
    const conn = this.activeConn;
    this.activeConn = null;
    if (conn) {
      try {
        conn.close(CLOSE_GOING_AWAY, "gateway-stop");
      } catch {
        /* 已断的连接再关一次不是错误 */
      }
    }
    this.clearRoundTimers();
    for (const wake of [...this.wakeups]) wake();
    this.wakeups.clear();
    const pending = this.superviseTask;
    this.superviseTask = null;
    if (pending) {
      try {
        await pending;
      } catch {
        /* 循环自己已经把异常念进日志，这里只等它退出 */
      }
    }
    // 终态由这里发（循环在 running=false 之后一律静音，否则状态面自相矛盾）
    for (const h of [...this.statusHandlers]) h(status);
    await this.endSession();
  }

  /** 关场（best-effort，超时独立于已取消的运行期：这里要的就是「发得出去」） */
  private async endSession(): Promise<void> {
    const client = this.client;
    const gameID = this.info?.gameId ?? "";
    const appID = this.appId;
    this.info = null;
    if (client === null || gameID === "") return;
    try {
      await client.end(appID, gameID);
      // game_id 属于连接凭据（拿着它就能顶这一场），与身份码同一档位：只念脱敏表述
      this.log("info", "官方通道已关场", { gameId: maskSecret(gameID) });
    } catch (err) {
      this.log("warn", "官方通道关场失败（服务端会按心跳超时自动关）", { detail: errText(err) });
    }
  }

  /* ------------------------------ 会话循环 ------------------------------ */

  /** 唯一的长驻循环：一轮 → 退避 → 新一轮。永不抛（REQ-24）；退出由 stop 或「身份码无效」决定 */
  private async supervise(): Promise<void> {
    const floor = this.ms.backoffMin;
    const ceil = this.ms.backoffMax;
    let backoff = floor;
    while (this.runningFlag) {
      const { connected, reason } = await this.runRound();
      if (!this.runningFlag) return; // stop 已经发过 disconnected，这里不再补一条
      if (reason === OPEN_REASON.authCodeExpired) {
        // 停手而不是退避重试：同一枚过期身份码再打 100 次也是 7007，
        // 而每次都要签一个请求、烧一次 start 配额。运营面填新码会触发重拨（secrets.set）。
        this.publish(STATE_DISCONNECTED, reason, false);
        this.log("error", "官方通道已停手：主播身份码无效或已过期，需在运营面重新填入", {
          reasonCode: reason,
        });
        return;
      }
      if (connected)
        backoff = floor; // 认证成过 ⇒ 本轮失败是链路抖动，不是配置错
      else backoff = doubled(floor, backoff, ceil);
      this.publish(STATE_DEGRADED, reason, true);
      const delay = this.jitter(backoff);
      this.log("warn", "官方通道本轮结束，退避后重连", {
        reasonCode: reason,
        backoffMs: delay,
      });
      await this.sleep(delay);
      if (!this.runningFlag) return;
    }
  }

  /** 跑一轮「备齐场次 → 拨号 → 收包」 */
  private async runRound(): Promise<RoundResult> {
    const session = await this.ensureSession();
    if (session.info === null) return { connected: false, reason: session.reason };
    const link = this.nextLink(session.info);
    if (link === "") {
      // 场次里一枚可用地址都没有：client.ts 已在入清单前挡过非 wss，这里为空只可能是回执形制变了
      return { connected: false, reason: OPEN_REASON.startInvalid };
    }
    if (!this.acquireConn()) return { connected: false, reason: OPEN_REASON.connBudget };
    // 预算在这里交回：runConn 返回即「旧连接已关且已记账」，下一轮才允许取新连接（T-3.5）
    try {
      const sink: ConnSink = {};
      let conn: WsConn;
      try {
        conn = await this.dialer(link, {
          timeoutMs: this.ms.dialTimeout,
          onMessage: (data) => sink.onMessage?.(data),
          onClose: (info) => sink.onClose?.(info),
          onError: (err) => sink.onError?.(err),
        });
      } catch (err) {
        this.log("warn", "官方通道 wss 握手失败", {
          detail: errText(err),
          linkIndex: this.linkIndex,
        });
        return {
          connected: false,
          reason: isGuardRejection(err) ? OPEN_REASON.insecureLink : OPEN_REASON.dialFailed,
        };
      }
      return await this.runConn(conn, session.info, sink);
    } finally {
      this.releaseConn();
    }
  }

  /**
   * 取当前可复用的场次；不在 reinit_period 窗口内就重新 start。
   *
   * 为什么不在每轮都 start：官方侧对 start 有频控，且 auth_body 是按场次发的——
   * 上游的做法是「一个场次用 reinit_period 个重连周期」，本文件照此实现
   * （协议事实段：`reinit_period = max(3, len(wss_link))`）。
   */
  private async ensureSession(): Promise<{ info: StartInfo | null; reason: string }> {
    const reuse = this.info !== null && this.info.gameId !== "" && this.rounds < this.reinitPeriod;
    if (reuse) return { info: this.info, reason: "" };
    const client = this.client;
    if (client === null) return { info: null, reason: OPEN_REASON.credUnset };
    if (this.authCode === "") return { info: null, reason: OPEN_REASON.authCodeUnset };
    if (this.appId <= 0) return { info: null, reason: OPEN_REASON.appIDUnset };
    let started: StartInfo;
    try {
      started = await client.start(this.authCode, this.appId);
    } catch (err) {
      return { info: null, reason: this.noteStartFailure(err) };
    }
    let period = started.links.length;
    if (period < OPEN_DEFAULTS.minReinitPeriod) period = OPEN_DEFAULTS.minReinitPeriod;
    this.info = started;
    this.rounds = 0;
    this.reinitPeriod = period;
    this.links = started.links.length;
    if (started.roomId !== "") this.roomMask = maskSecret(started.roomId);
    this.log("info", "官方通道已开新场次", {
      gameIdMask: maskSecret(started.gameId),
      links: started.links.length,
      reinit: period,
      insecure: started.insecureLinks,
      openIdMask: maskSecret(started.openId),
    });
    return { info: started, reason: "" };
  }

  /** 把 start / heartbeat 的失败压成原因码，并把业务码记进状态面（ops 只有拿到码值才能自证是哪一类） */
  private noteStartFailure(err: unknown): string {
    const api = err instanceof ApiError ? err : null;
    const code = api ? api.code : 0;
    const hasCode = api !== null;
    let reason: string = OPEN_REASON.startInvalid;
    if (isSignatureLayer(err)) reason = OPEN_REASON.signatureLayer;
    else if (hasCode && code === AUTH_CODE_EXPIRED_CODE) reason = OPEN_REASON.authCodeExpired;
    else if (hasCode) reason = OPEN_REASON.startDenied;
    this.startCode = code;
    this.hasStartCode = hasCode;
    this.log("warn", "官方通道请求被拒", {
      reasonCode: reason,
      startCode: code,
      hasCode,
      detail: errText(err),
    });
    return reason;
  }

  /**
   * 按 `rounds % len(wss_link)` 轮转取候选地址（协议的重连姿势：轮转而非随机，
   * 随机会让「第一台永远坏」这种情况收敛不到可用节点）。取完即把轮数加一（它同时是 reinit 的计数）。
   */
  private nextLink(info: StartInfo | null): string {
    if (info === null || info.links.length === 0) return "";
    const idx = this.rounds % info.links.length;
    this.rounds += 1;
    this.linkIndex = idx;
    return info.links[idx] ?? "";
  }

  /** 连接预算闸（T-3.5）：预算 = maxConnections - reserveForReconnect。超出即拒绝并计数外显 */
  private acquireConn(): boolean {
    if (this.openConns >= this.connBudget) {
      this.budgetDrops += 1;
      return false;
    }
    this.openConns += 1;
    return true;
  }

  private releaseConn(): void {
    if (this.openConns > 0) this.openConns -= 1;
  }

  /** 作废在场场次（服务端已关 / 已停推 / 死线已过 ⇒ 下一轮必须重新 start） */
  private dropSession(): void {
    this.info = null;
    this.rounds = 0;
    this.reinitPeriod = 0;
  }

  /**
   * 在一条已拨通的连接上跑完整生命周期：AUTH 一次 → 收包直到断线。
   *
   * **写路径（AUTH / WS 心跳 / 项目心跳 / close 帧）只在这一个运行体里发起**，
   * 两枚心跳的定时器也在这里各自跳——分两处发就会出现「一条连接上心跳频率是配置的两倍」
   * 这种难查形制（照 Go 侧的纪律 2）。
   */
  private runConn(conn: WsConn, info: StartInfo, sink: ConnSink): Promise<RoundResult> {
    return new Promise<RoundResult>((resolve) => {
      this.activeConn = conn;
      this.roundStart = this.clock();
      this.lastHB = this.roundStart;
      this.hasLastHB = false;
      this.linkHBs = 0;

      let settled = false;
      let authenticated = false;
      let linkHBHandle: number | null = null;
      let projHBHandle: number | null = null;
      let watchHandle: number | null = null;
      let idleHandle: number | null = null;
      let authHandle: number | null = null;

      const finish = (reason: string) => {
        if (settled) return;
        settled = true;
        for (const handle of [linkHBHandle, projHBHandle, watchHandle, idleHandle, authHandle]) {
          if (handle !== null) this.clear(handle);
        }
        linkHBHandle = projHBHandle = watchHandle = idleHandle = authHandle = null;
        // 顺序要紧：先清定时器再关连接，反过来会让 close 回调在已结算的运行体里空跑
        if (this.activeConn === conn) this.activeConn = null;
        try {
          conn.close(CLOSE_GOING_AWAY, "round-end");
        } catch {
          /* 对端已断 */
        }
        resolve({ connected: authenticated, reason });
      };

      const armLinkHB = () => {
        linkHBHandle = this.after(() => {
          // WS 心跳：op=2 + 正文 `{}`。它与项目心跳是**两件事**——
          // 前者保连接不被 idle 关，后者保服务端不认为项目已离场（180s）。
          if (conn.closed) {
            finish(OPEN_REASON.linkDrop);
            return;
          }
          conn.send(heartbeatFrame());
          this.linkHBs += 1;
          armLinkHB();
        }, this.ms.linkHeartbeat);
      };
      const armProjHB = () => {
        projHBHandle = this.after(() => {
          // 单次失败**不**判死：还有 watch 那枚 180s 死线兜着，
          // 而一次 5xx 就重开项目会把还在收的流白白断掉。
          void this.projectHeartbeat(info).then((reason) => {
            if (reason !== "" && !settled) finish(reason);
          });
          if (!settled) armProjHB();
        }, this.ms.projectHeartbeat);
      };
      const armWatch = () => {
        watchHandle = this.after(() => {
          // 未发心跳时长越过服务端的关场死线：这一场在平台侧已经不在了，
          // 继续挂着只会收一条静默的死流 ⇒ 主动收场并在下一轮重新 start。
          if (this.heartbeatOverdue()) {
            this.dropSession();
            finish(OPEN_REASON.heartbeatOverdue);
            return;
          }
          armWatch();
        }, this.watchTickMs());
      };
      const fireIdle = () => {
        idleHandle = null;
        finish(OPEN_REASON.readTimeout);
      };
      const rearmIdle = () => {
        if (idleHandle !== null) this.clear(idleHandle);
        idleHandle = this.after(fireIdle, this.ms.idleTimeout);
      };

      sink.onMessage = (data: Buffer) => {
        if (settled) return;
        this.frames += 1;
        rearmIdle();
        const authReply = this.handleFrames(data, info, finish);
        if (authReply && !authenticated) {
          authenticated = true;
          if (authHandle !== null) {
            this.clear(authHandle);
            authHandle = null;
          }
          this.publish(STATE_CONNECTED, OPEN_REASON.linkUp, false);
        }
      };
      sink.onClose = () => {
        // close 帧先判：把「对端明确关闭」与「我们主动收尾」分开念
        finish(this.runningFlag ? OPEN_REASON.remoteClose : OPEN_REASON.sourceStopped);
      };
      sink.onError = (err) => finish(readReason(err));

      // AUTH：正文是 start 回执的 auth_body 原文（协议明文：不解析、不改写）
      conn.send(authFrame(info.authBody));
      if (conn.closed) {
        finish(OPEN_REASON.linkDrop);
        return;
      }
      rearmIdle();
      armLinkHB();
      armProjHB();
      armWatch();
      // 认证窗口**不因收到帧而顺延**：顺延等于让「一直有心跳回执、就是没有 AUTH_REPLY」
      // 这种形制永远停在 degraded——而它正是用户裁决 3 要点名的一种「连上了但没下发」。
      authHandle = this.after(() => {
        authHandle = null;
        if (!authenticated) finish(OPEN_REASON.authRejected);
      }, this.ms.authReply);
    });
  }

  /** 解一帧（可含多包）并逐包处置；有终止原因经 `stop` 交回运行体，返回本帧是否放行 AUTH */
  private handleFrames(data: Buffer, info: StartInfo, stop: (reason: string) => void): boolean {
    let packets: Packet[];
    try {
      packets = decodeFrames(data, this.limits);
    } catch (err) {
      this.countNote(NOTE_MALFORMED);
      this.log("warn", "官方通道包帧解码失败，丢弃本帧", {
        detail: errText(err),
        bytes: data.length,
        headerSize: HEADER_SIZE,
      });
      if (isBombError(err)) {
        // 炸弹闸说明对端在打本机内存：换连接，不能只丢一帧了事
        stop(OPEN_REASON.packetError);
      }
      return false;
    }
    let gotAuth = false;
    for (const p of packets) {
      switch (p.op) {
        case OP_AUTH_REPLY: {
          // op=8 正文是官方信封。code 非 0 即认证被拒——**不能**因为「回执到了」就算连上，
          // 那正是用户裁决 3 要防的形制：连上了、永远没数据。
          const code = authReplyCode(p.body.toString("utf8"));
          if (code === null || code !== 0) {
            // 键名不叫 `authCode`：那一枚在本仓是**主播身份码**的键形（`secrets.credentials.<ref>.authCode`），
            // 已被键名轴判为凭据，这枚整数会被掩成 `set(len=4)` 而丢掉 ops 要的码值。改念
            // `authReplyCode`（与上面的 `authReplyCode()` 与 `startCode` 同形制），语义也更准。
            this.log("warn", "官方通道 AUTH 回执未放行", {
              authReplyCode: code ?? 0,
              hasCode: code !== null,
            });
            stop(OPEN_REASON.authRejected);
            return false;
          }
          gotAuth = true;
          break;
        }
        case OP_HEARTBEAT_REPLY:
          // 只作活性证据：这一枚在官方通道不含在线人数语义，绝不写进任何指标键（DEC-10 同一口径）
          break;
        case OP_USER_DISCONNECT:
          stop(OPEN_REASON.serverDisconnect);
          return gotAuth;
        case OP_AUTH_FAILED:
          this.log("warn", "官方通道认证服务异常", { op: p.op });
          stop(OPEN_REASON.authRejected);
          return false;
        case OP_MESSAGE: {
          this.packets += 1;
          const message = parseMessage(p.body.toString("utf8"));
          if (message === null) {
            this.countNote(NOTE_MALFORMED);
            break;
          }
          const ended = interactionEnd(message);
          if (ended !== null) {
            this.countNote(NOTE_CONTROL);
            if (ended.gameId === "") {
              // 信号成立但比不了对：单独计数，**不**因此重开自己的场次（无归因的动作不做）
              this.endNoGame += 1;
            } else if (ended.gameId === info.gameId) {
              this.dropSession();
              stop(OPEN_REASON.interactionEnd);
              return gotAuth;
            } else {
              this.staleEnds += 1;
            }
            break;
          }
          const { event, note } = this.feed.map(message);
          this.countNote(note);
          if (event === null) break;
          // 自校验：过不了 parseNormalized 的载荷不发。否则 hub 会按 malformed 静默丢掉，
          // 排障时看不见「是本包造的形制不对」这一层。
          const parsed = parseNormalized(event);
          if (!parsed.ok || !parsed.event) {
            this.countNote(NOTE_MALFORMED);
            this.log("warn", "官方通道事件被契约拒绝", {
              type: String(event.t ?? ""),
              ignored: parsed.ignored ?? "",
              detail: parsed.detail ?? "",
            });
            break;
          }
          this.emit(parsed.event, this.clock());
          break;
        }
        default:
          break;
      }
    }
    return gotAuth;
  }

  /** 发一次 `/v2/app/heartbeat`（body 只有 game_id）。返回非空即本轮该结束 */
  private async projectHeartbeat(info: StartInfo): Promise<string> {
    const client = this.client;
    if (client === null) return OPEN_REASON.credUnset;
    let failure: unknown = null;
    try {
      await client.heartbeat(info.gameId);
    } catch (err) {
      failure = err;
    }
    const now = this.clock();
    // 记的是**发送尝试**：外显的「未发心跳时长」按这个算
    this.lastHB = now;
    this.hasLastHB = true;
    if (failure !== null) this.hbFails += 1;
    else this.heartbeats += 1;
    if (failure === null) return "";
    this.log("warn", "官方通道项目心跳失败", { detail: errText(failure), fails: this.hbFails });
    if (isSessionGone(failure)) {
      // 7000 / 7003 = 场次已关（心跳超时被服务端收走是最常见成因）⇒ 重开项目才有新 auth_body
      this.dropSession();
      return OPEN_REASON.sessionGone;
    }
    if (isSignatureLayer(failure)) {
      // 签名层问题在心跳上同样成立（同一套头），念出来比「心跳失败 N 次」可归因得多。
      // 复用 noteStartFailure 只为把码值也记进状态面，原因码以本函数返回值为准。
      this.noteStartFailure(failure);
      return OPEN_REASON.signatureLayer;
    }
    return "";
  }

  /* ------------------------------ 簿记小方法 ------------------------------ */

  /** mapping.ts 的分档并进状态面计数（§5 的「未识别 cmd」） */
  private countNote(note: MapNote): void {
    switch (note) {
      case NOTE_UNPARSED:
        this.unparsed += 1;
        break;
      case NOTE_MALFORMED:
        this.malformed += 1;
        break;
      case NOTE_DUPLICATE:
        this.dupes += 1;
        break;
      case NOTE_CONTROL:
        this.control += 1;
        break;
      case NOTE_MIRROR:
        this.mirror += 1;
        break;
      case NOTE_MAPPED:
        // 映射成功：不计数，但必须显式列出——下面的 default 是穷尽位，不是兜底
        break;
      default: {
        // **穷尽位**（DEC-113）：`MapNote` 新增一档而这里少写一个 case 时，`note` 在此不再收窄到
        // never，tsc 当场报错。写成报错而不是 `default: break`，是因为少一列的后果是**静默不计数**——
        // 状态面少一枚计数就等于「平台没下发」与「下发了但我们没算」在 ops 眼前同形。
        const unhandled: never = note;
        this.log("warn", "官方通道出现未登记的映射分档，计数已漏", {
          note: String(unhandled),
        });
        break;
      }
    }
  }

  /** 判「本轮未发心跳时长」是否已越过服务端的关场死线。没发过就从本轮起点算，绝不显示 0 */
  private heartbeatOverdue(): boolean {
    const base = this.hasLastHB ? this.lastHB : this.roundStart;
    return this.clock() - base >= this.ms.heartbeatLimit;
  }

  /** 死线检查的节拍（每 heartbeatLimit/4 一次，下限 1ms 以免测试档位为 0 时空转） */
  private watchTickMs(): number {
    const tick = Math.trunc(this.ms.heartbeatLimit / OPEN_DEFAULTS.heartbeatWatchDiv);
    return tick > 0 ? tick : 1;
  }

  /** 退避抖动（±25%）：一次网络抖动不该把全部重连对齐到同一时刻。`rand` 注入定值可复算 */
  private jitter(ms: number): number {
    if (ms <= 0) return ms;
    const span = ms * 0.5;
    return Math.max(0, Math.trunc(ms - span / 2 + this.rand() * span));
  }

  private clock(): number {
    return this.ctx?.now() ?? this.clockOf();
  }

  private buildClient(signer: Signer | null): Client | null {
    if (this.injectedClient) return this.injectedClient;
    if (signer === null) return null;
    return new Client({
      signer,
      base: this.base,
      sender: this.sender,
      egressHosts: this.egressHosts,
      timeoutMs: this.ms.httpTimeout,
    });
  }

  private pick(given: number | undefined, fallback: number): number {
    return typeof given === "number" && given > 0 ? given : fallback;
  }

  private after(fn: () => void, ms: number): number {
    const handle = this.scheduler.setTimeout(() => {
      this.timers.delete(handle);
      fn();
    }, ms);
    this.timers.add(handle);
    return handle;
  }

  private clear(handle: number): void {
    this.timers.delete(handle);
    this.scheduler.clearTimeout(handle);
  }

  private clearRoundTimers(): void {
    for (const handle of [...this.timers]) this.scheduler.clearTimeout(handle);
    this.timers.clear();
  }

  /** 可被 stop 立即唤醒的等待（虚拟时钟下由 advance 触发，真实时钟下按时触发） */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const handle = this.after(() => {
        this.wakeups.delete(wake);
        resolve();
      }, ms);
      const wake = () => {
        this.clear(handle);
        resolve();
      };
      this.wakeups.add(wake);
    });
  }

  /* -------------------------------- 状态面 -------------------------------- */

  /**
   * 装配状态对象。键序 = kind, state, degraded, reasonCode, sinceTs, [lastEventTs], [startCode],
   * links, linkIndex, [reinitPeriod, rounds], connBudget, openConns, heartbeats, linkHBs,
   * hbFails, heartbeatAgeMs, frames, packets, events, [unparsed], [malformed], [dupes],
   * [control], [mirror], [staleEnds, endNoGame], [budgetDrops], [room], [credential]。
   *
   * 这些键都会经 `hub.publishStatus` → `link.status` 原样到 ops 眼前（hub 纯透传），
   * 所以**每一枚都要回答一个运营会问的问题**：
   *  - `startCode`：start 到底被哪个业务码拒了；
   *  - `links` / `linkIndex` / `reinitPeriod` / `rounds`：连的是哪一枚候选、第几轮、什么时候会重新开项目；
   *  - `heartbeats` / `heartbeatAgeMs` / `hbFails`：项目心跳在不在发、隔多久没发、失败几次（180s 死线的自证）；
   *  - `frames` / `packets` / `events`：连上了但一条弹幕都没有时，这三枚就是「没下发」而不是「没连上」的证据；
   *  - `connBudget` / `openConns`：T-3.5 的预留窗口有没有被吃掉。
   *
   * 两枚时间参数**不是一回事**（DEC-113）：`since` = 进入当前状态的时刻，原样外显成 `sinceTs`，
   * 由 `publish` 传当次时钟、由 `lastStatus` 回读快照里那枚旧值；`now` = 本次装配的读数时刻，
   * 只喂给「距上次多久」这一类年龄位。缺省 `now = since` 即 publish 语义（两者同一刻）。
   */
  private buildStatus(
    state: LinkState,
    degraded: boolean,
    reason: string,
    since: number,
    now: number = since,
  ): OpenLinkStatus {
    /**
     * 键序 = Go `buildStatusLocked` 的写入序：`/status` 的顶层键序在契约件里是运维面逐字节
     * 可见的锁（docs/02 的 transport 族），链路载荷这一层同理由。因此这里按 Go 的顺序
     * **逐段落键**，而不是把必填位一次写进字面量——条件键（`lastEventTs` / `startCode` /
     * `reinitPeriod`）夹在中间，写字面量就会把 `links` 之前的顺序改掉。
     * 唯一的那枚 `as` 承认的是「本函数返回前，`OpenLinkStatus` 的每枚必填位都已落下」：
     * 下面每一行无条件 `status.x =` 就是那份落键清单，缺任何一行都会让本类型说谎——
     * 由 `gateway-openlive.test.mjs` 的「键集与键序」臂钉住，不靠类型系统。
     */
    const status = {
      kind: OPEN_KIND,
      state,
      degraded,
      reasonCode: reason,
      sinceTs: since,
    } as OpenLinkStatus;
    if (this.hasLast) status.lastEventTs = this.lastEvent;
    if (this.hasStartCode) status.startCode = this.startCode;
    status.links = this.links;
    status.linkIndex = this.linkIndex;
    if (this.reinitPeriod > 0) {
      status.reinitPeriod = this.reinitPeriod;
      status.rounds = this.rounds;
    }
    status.connBudget = this.connBudget;
    status.openConns = this.openConns;
    status.heartbeats = this.heartbeats;
    status.linkHBs = this.linkHBs;
    status.hbFails = this.hbFails;
    // 「未发心跳时长」：T-3.4 点名要的那枚计数。没发过就从本轮起点算，绝不显示 0。
    // 用 `now` 而不是 `since`：`since` 是**状态起算时刻**（要原样外显成 `sinceTs`，不能随读而变），
    // 而这一枚回答的是「距离上一次发心跳多久」，只有按读取时刻算才是现势答案。
    status.heartbeatAgeMs = Math.max(0, now - (this.hasLastHB ? this.lastHB : this.roundStart));
    status.frames = this.frames;
    status.packets = this.packets;
    status.events = this.eventsOut;
    if (this.unparsed > 0) status.unparsed = this.unparsed;
    if (this.malformed > 0) status.malformed = this.malformed;
    if (this.dupes > 0) status.dupes = this.dupes;
    if (this.control > 0) status.control = this.control;
    if (this.mirror > 0) status.mirror = this.mirror;
    if (this.staleEnds > 0 || this.endNoGame > 0) {
      // 停推信号收过但**没照它重开**的两次归因分开念：game_id 不匹配 vs 信号里没 game_id
      status.staleEnds = this.staleEnds;
      status.endNoGame = this.endNoGame;
    }
    if (this.budgetDrops > 0) status.budgetDrops = this.budgetDrops;
    if (this.roomMask !== "") status.room = this.roomMask;
    // 只念**键名**：ops 要能核对「这次用的是哪条凭据」，而键名本来就不是秘密（DEC-95 §2.3 同一口径）
    if (this.credRef !== "") status.credential = this.credRef;
    return status;
  }

  private publish(state: LinkState, reason: string, degraded: boolean): void {
    if (!this.runningFlag) return; // Stop 之后一律静音：终态已由 stop 发过，迟到的说明只会让状态面自相矛盾
    const status = this.buildStatus(state, degraded, reason, this.clock());
    this.status = status;
    for (const h of [...this.statusHandlers]) h(status);
  }

  /** 把一枚契约已放行的事件包成 envelope 并派发（先换簿记、后派发，派发段不再回读状态） */
  private emit(event: Normalized, ts: number): void {
    if (!this.runningFlag) return;
    this.seq += 1;
    reduceEvent(this.metrics, event, { giftCoin: this.giftCoinValue, now: ts });
    this.lastEvent = ts;
    this.hasLast = true;
    this.eventsOut += 1;
    const envelope = toEnvelope(event, { seq: this.seq, ts, source: OPEN_KIND });
    for (const h of [...this.eventHandlers]) h(envelope);
  }
}

/** 退避翻倍（上限封顶、下限兜底），与 Go 的 `doubled` 同式 */
function doubled(floor: number, current: number, ceil: number): number {
  const next = current * 2;
  if (next > ceil) return ceil;
  if (next < floor) return floor;
  return next;
}

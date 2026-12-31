/**
 * 广播中枢（T-1.2 / docs/02 §3.1、DEC-18、DEC-21 / REQ-12 / REQ-24 / REQ-25）
 *
 * 职责边界：
 *   - **seq 在连接上**：§3.1 写的是「单连接内单调递增」，所以每条 envelope 发给某个连接前
 *     由这里重编 seq；数据源自带的 seq 只用于源内调试。中枢另维护一个全局 `busSeq`
 *     作为环形缓冲的索引，两者不要混为一谈。
 *   - **同一事实喂两个视图**（REQ-25）：事件对所有连接广播**同一份内容**，
 *     overlay / ops 的差异只体现在各自 DOM（DEC-2 的物理分区是渲染层的事，不是传输层的）。
 *     阈值与名单的裁剪因此发生在客户端（T-1.5），而不是这里。
 *   - **重连对齐**：`session.hello` 之后立刻补一条 `session.snapshot`，
 *     其 `payload.seq` 等于该快照 envelope 自己的 seq，于是客户端可用
 *     「下一条实时 envelope 的 seq === snapshot.seq + 1」断言自己没有漏帧。
 *   - **一切畸形都是计数，不是断线**（REQ-24 / REQ-13）：未知 type、高版本、非 JSON、
 *     方向不符一律静默忽略并计入状态。
 *   - **配置写入还要过来源门槛**（REQ-47 / AC-A-54）：`config.apply` 这一条腿在派发给入站
 *     API 之前先看连接带的 `Origin`；不在本机白名单就整帧拒 + 计数，**连接照旧保留**
 *     （白名单与判定都在 `domain/policy/loopback.ts`，名单经**必填**的 `HubOptions.getConfigOrigins` 注入，
 *     这里只负责在帧级用它；被拒来源的 detail 过 `domain/support/redact.ts` 的 `scrubText` 才进状态端点）。
 *     同一条门槛也管 DEC-51 新增的两枚上行写帧（`rundown.save` / `filter.append`），但计数
 *     按帧种分列，见 `HubCounters`。
 *   - **清单文本不进广播**（DEC-51 第 2 项，硬判据）：`rundown.state` 只走 `sendDirect`
 *     单播回**发起那一次 hello / save 的 ops 连接**，绝不进环形缓冲、绝不 `broadcastControl`。
 *     理由是 rundown 文本一旦进广播就等于进了观众可见层的数据通路（REQ-2 / DEC-2 的边界）。
 */
import {
  CONTROL_TYPES,
  ENVELOPE_VERSION,
  SUPPORTED_ENVELOPE_VERSIONS,
  VIEW_KINDS,
  classifyEnvelope,
  toEnvelope,
  type ConfigIssue,
  type Envelope,
  type LinkStatus,
  type MetricMap,
  type Normalized,
  type ViewKind,
} from "@soforge/live-layout-shared/server";
import { GatewayLogger, silentLogger } from "../../infrastructure/observability/logging.js";
import { configWriteAllowed } from "../../domain/policy/loopback.js";
import { type RundownDoc } from "../../infrastructure/persistence/persist.js";
import { scrubText } from "../../domain/support/redact.js";
import { candidateRefId } from "../../domain/event/timeline.js";
import {
  effectiveView,
  type EffectiveRuntime,
  type GatewayConfigPatch,
} from "../../domain/config/runtime-config.js";

export const HUB_RING_CAPACITY = 500;
/** 每个视图只保留最新一条连接（DEC-21：本地 WS overlay / ops 各 1，最多 2） */
export const MAX_CONNECTIONS_PER_VIEW = 1;
/** 未声明 hello 的连接上限（探针、测试、刚握手到一半的页面） */
export const MAX_UNDECLARED_CONNECTIONS = 2;

/**
 * 过来源门槛的六枚上行写帧（帧种同时决定日志层名与原因码前缀，一处对齐）。
 *
 * `storage` / `secrets` 两枚是本轮补上的最后两条写通道（DEC-88 / DEC-95 卡 A 的 Node 对位，DEC-112）：
 * 它们与其余四枚共用同一条帧级门槛（REQ-47），因此也共用「被来源拒时不发下行帧」这条硬边界——
 * 一份未过门槛的连接拿到 `secrets.state`，等于把本机凭据的脱敏指纹（长度）送给外部页面。
 */
type WriteFrameKind = "config" | "rundown" | "filter" | "theme" | "storage" | "secrets";

/**
 * 帧种 → 被来源拒时走哪条计数。各帧种**分列**而不是共用 `configRejectedOrigin`（DEC-51 第 4 项）：
 * 共用之后「配置写不进去」与「清单写不进去」在状态端点上是同一个数，排障时无法分流。
 */
const ORIGIN_COUNTERS = {
  config: "configRejectedOrigin",
  rundown: "rundownRejectedOrigin",
  filter: "filterRejectedOrigin",
  theme: "themeRejectedOrigin",
  storage: "storageRejectedOrigin",
  secrets: "secretsRejectedOrigin",
} as const satisfies Record<WriteFrameKind, keyof HubCounters>;

/** 拒绝文案里的帧种名（日志与状态面都只到这里为止，载荷正文一律不进） */
const FRAME_LABEL: Record<WriteFrameKind, string> = {
  config: "配置",
  rundown: "清单",
  filter: "名单",
  theme: "主题",
  storage: "落库",
  secrets: "凭据",
};

/** 握手补发 `storage.state` / `secrets.state` 的视图集（对位 Go `inbound.go:738` 的 `ops || editor`） */
const LOCAL_STATE_VIEWS: readonly string[] = ["ops", "editor"];

export interface HubClient {
  readonly id: number;
  readonly remoteAddress: string;
  /**
   * 握手时那帧 `Origin`（REQ-47 / AC-A-54）。浏览器一定带、非浏览器客户端一定不带，
   * 所以**缺省 = 本机脚本面**，`configWriteAllowed()` 按放行处理；`null` 是显式的「无来源」，
   * 与之同义。可选是刻意的：中枢的单测夹具与假连接不必为此多写一行。
   */
  readonly origin?: string | null;
  view: ViewKind | null;
  declaredVersion: number | null;
  helloTs: number | null;
  connectedTs: number;
  lastSeenTs: number;
  lastPongTs: number | null;
  seq: number;
  framesSent: number;
  bytesQueued: number;
  alive: boolean;
  closed: boolean;
  send(text: string): void;
  close(code: number, reason: string): void;
}

export interface HubCounters {
  receivedFromSource: number;
  framesSent: number;
  bytesSent: number;
  eventsByType: Record<string, number>;
  ignoredUnknownType: number;
  ignoredBadVersion: number;
  ignoredMalformed: number;
  inboundMalformedJson: number;
  inboundUnknownType: number;
  helloMissing: number;
  helloUnsupportedVersion: number;
  connectionsReplaced: number;
  connectionsRejectedBudget: number;
  configApplied: number;
  configRejected: number;
  /**
   * 因**来源不在本机白名单**而被帧级拒的配置写入帧（REQ-47 / AC-A-54）。
   * 与 `configRejected` 分开数：那条是形状/取值不合法（AC-A-53 的判据按它断），
   * 这条是「形状完全合法但换手的页面不是本机自己的」—— 混在一起就没法回答
   * 「我改不动配置是因为我写错了还是因为我不该改」。
   */
  configRejectedOrigin: number;
  filterReloaded: number;
  /**
   * 当日计划的三条腿（DEC-51 / T-2.2）。与 `config*` 那三条**分列**：把新帧并进配置计数，
   * 就等于让「配置改不动」与「清单存不下来」在状态端点上读成同一件事（DEC-51 第 4 项）。
   * `rundownSaved` 只在落盘成功后 +1（先落盘后热推），`rundownStatesSent` 是**单播下行**帧数 ——
   * 它只该随 ops 侧的 hello / save 增长，overlay 连接一条也收不到（那条硬判据按客户端帧列断）。
   */
  rundownSaved: number;
  rundownRejected: number;
  rundownRejectedOrigin: number;
  rundownStatesSent: number;
  /** 名单追加（DEC-51 第 3 项）：成功写入的行数；无回执帧，成败就看这两条 + `/status` 的 filter 读数 */
  filterAppended: number;
  filterRejected: number;
  filterRejectedOrigin: number;
  /**
   * 主题保存（DEC-61～DEC-64）：`themeSaved` 只在落盘成功后 +1；被拒分两列 ——
   * `themeRejected` 是主题形状/取值不合法，`themeRejectedOrigin` 是来源不在本机白名单。
   * `themeStatesSent` = 发出去的 `theme.state` 帧数（广播一次记 1，单播每帧记 1）。
   */
  themeSaved: number;
  themeRejected: number;
  themeRejectedOrigin: number;
  themeStatesSent: number;
  /**
   * 落库开关写盘（DEC-88 / DEC-112）：`storageSaved` 只在覆盖层落盘成功后 +1；被拒分两列
   * （载荷非法 / 合并校验不过 vs 来源不在白名单）。`storageStatesSent` = 发出去的 `storage.state`
   * 帧数，握手补发与单播回执都计——它与 `storageSaved` 不等，因为一次被拒也要回一份当前状态。
   */
  storageSaved: number;
  storageRejected: number;
  storageRejectedOrigin: number;
  storageStatesSent: number;
  /**
   * 本机凭据写盘（DEC-95 卡 A / DEC-112）：四条腿与 storage 同形制。这一对的差别只在
   * 「写成功即重装载」（房间号与 SESSDATA 读不到就是无弹幕，不能等重启），因此
   * `secretsSaved` 与「源已用上新值」之间还隔着一次重拨，判据在 `secrets.state` 的
   * `reloadRequired` 位上（false 才是「本进程已经在用盘上值」）。
   */
  secretsSaved: number;
  secretsRejected: number;
  secretsRejectedOrigin: number;
  secretsStatesSent: number;
  pinsApplied: number;
  pinsUnknownRef: number;
  heartbeatsSent: number;
  statusMessages: number;
}

export interface RingEntry {
  busSeq: number;
  ts: number;
  envelope: Envelope;
  /** 事件类消息的载荷（控制类为 null） */
  event: Normalized | null;
}

export interface HubOptions {
  now?: () => number;
  logger?: GatewayLogger;
  getEffective: () => EffectiveRuntime;
  getSourceStatus: () => LinkStatus;
  getSourceMetrics: () => MetricMap;
  capacity?: number;
  /**
   * 当前允许写配置的本机来源。网关的真实端口要等 `listen()` 才知道（`--port` /
   * `--loose-port`），所以这里给的是**取值函数**而不是快照。
   *
   * **必填**（不是可选 + 静态兜底）：兜底那份 `CONFIG_WRITE_ORIGINS` 少一员「网关自托管源」，
   * 忘接线的入口会静默拿到更小的名单，失败只表现为计数、读不出原因。装配只认
   * `domain/policy/loopback.ts` 的 `configWriteOrigins(port, host)` —— 判定面与 `/status` 外显面同源。
   * 非 TS 调用方漏接线时，`handleInbound` 走 `config-origin-unwired` 整帧拒（见调用点）。
   */
  getConfigOrigins: () => readonly string[];
}

export interface InboundConfigResult {
  ok: boolean;
  changed?: string[];
  restartSource?: boolean;
  issues?: ConfigIssue[];
}

export type InboundPinResult = { ok: true; envelope: Envelope } | { ok: false; reason: string };

/** 清单写盘的结果：失败也要带回**在盘**文档，让调用方能单播权威状态而不是让页面猜（DEC-51） */
export type InboundRundownResult =
  | { ok: true; doc: RundownDoc }
  | { ok: false; doc: RundownDoc; reasonCode: string; detail: string };

export type InboundAppendResult = { ok: true } | { ok: false; reasonCode: string; detail: string };

/** 当前生效主题的状态投影（解析后的 ResolvedTheme + 持久化的 ThemeConfig + 修订号） */
export interface InboundThemeState {
  rev: number;
  theme: unknown;
  config?: unknown;
}

export type InboundThemeResult =
  | { ok: true; state: InboundThemeState }
  | { ok: false; reasonCode: string; issues?: { path: string; message?: string }[] };

export interface InboundApi {
  applyConfig(patch: GatewayConfigPatch): Promise<InboundConfigResult>;
  pin(refId: string): InboundPinResult;
  /** 现读在盘清单（磁盘是唯一真相；ops 握手时用它单播一条 `rundown.state`） */
  rundownDoc(): InboundRundownResult;
  /** 整表替换 + `rev` 冲突判定 + 原子写盘（路径不进载荷，见 infrastructure/persistence/persist.ts） */
  saveRundown(rev: unknown, items: unknown): InboundRundownResult;
  /** 往当前生效的名单文件追加一行，随后重读名单（载荷里没有路径参数） */
  appendFilterLine(line: unknown): InboundAppendResult;
  /** 当前生效主题（握手时补发 `theme.state`）；旧夹具没接这一项时握手跳过主题帧 */
  themeState?(): InboundThemeState;
  /** 主题校验 → 落盘 → 返回新状态；成功由 Hub 广播，失败由 Hub 单播回执 */
  saveTheme?(theme: unknown): InboundThemeResult;
  /** 落库开关的当前状态（配置目标值 + 运行期快照）；未接线时握手与回执都静默跳过 */
  storageState?(): InboundStorageState;
  /** 载荷校验 → 只改 `persist.enabled` 落盘 → 返回新状态；**不热启停存储**（DEC-88） */
  saveStorage?(payload: unknown): InboundStorageResult;
  /** 本机凭据的脱敏视图（十键，无原文）；未接线时握手与回执都静默跳过 */
  secretsState?(): InboundSecretsState;
  /** 载荷校验 → 只改被引用的那几枚 secrets 键落盘 → 重装载 → 返回脱敏视图（DEC-95 卡 A） */
  saveSecrets?(payload: unknown): Promise<InboundSecretsResult>;
}

/**
 * `storage.state` 的状态投影（对位 Go `inboundAPI.StorageState`）。
 * `storage` 是 `/status.storage` 的同形制十键快照，由用例层直接给对象，Hub 只逐键搬。
 */
export interface InboundStorageState {
  /** 配置面 `persist.enabled` 的目标值（不是「库里已写入」） */
  enabled: boolean;
  storage: unknown;
  /** 恒为 true：写配置不热启停存储，重启网关才生效（DEC-88） */
  restartRequired: boolean;
}

export type InboundStorageResult =
  | { ok: true; state: InboundStorageState }
  | { ok: false; reasonCode: string; issues?: { path: string; message?: string }[] };

/** `secrets.state` 的脱敏投影（对位 Go `inboundAPI.SecretsState`）：**没有一枚字段是原文** */
export interface InboundSecretsState {
  idRef: string;
  sessdataRef: string;
  room: string;
  sessdata: string;
  credentialRef: string;
  accessKey: string;
  accessSecret: string;
  authCode: string;
  /** app_id 是数字，只出三态（`maskSecret` 对非串恒念 placeholder，拿它报 app_id 会把「填对了」显示成「没填」） */
  appId: string;
  /** 盘上值与本进程已装载的值不一致（手改文件而未重启时为 true，DEC-95 §2.4） */
  reloadRequired: boolean;
}

export type InboundSecretsResult =
  | { ok: true; state: InboundSecretsState }
  /**
   * 写盘**已成功**、但本进程重装载失败（对位 Go `SaveSecrets` 返回 `ok: reloaded` 的那一支）。
   * 回执仍带当前脱敏状态且**不带 reasonCode** —— 「盘上是新值、进程里还是旧值」这一事实由
   * `state.reloadRequired` 表达，不是一个新的拒绝码（DEC-95 §2.4）。
   */
  | { ok: false; reloadFailed: true; state: InboundSecretsState }
  | { ok: false; reasonCode: string; issues?: { path: string; message?: string }[] };

export type InboundOutcome =
  | { kind: "hello"; view: ViewKind | null; v: number | null }
  | { kind: "snapshot-sent"; seq: number }
  | { kind: "config"; ok: boolean }
  | { kind: "rundown"; ok: boolean; reasonCode?: string }
  | { kind: "filter-append"; ok: boolean; reasonCode?: string }
  | { kind: "theme"; ok: boolean; reasonCode?: string }
  | { kind: "storage"; ok: boolean; reasonCode?: string }
  | { kind: "secrets"; ok: boolean; reasonCode?: string }
  | { kind: "pin"; ok: boolean }
  /**
   * DEC-92 的 `config.save` 在本载体上的**具名拒绝**（不是静默丢弃）。
   *
   * 理由是**能力缺口**，不是型集：`packages/shared` 的 `CONTROL_TYPES` 自 DEC-117 起已经收下
   * `config.save` / `config.state` 两枚帧种（浏览器侧要靠它放行 Go 网关的写盘回执），`classifyEnvelope`
   * 如今会放行它们；本载体缺的是那条**写盘通道**——`InboundApi` 只有 `applyConfig / saveStorage /
   * saveSecrets / saveTheme / saveRundown` 五条写面，没有 Go 侧 `internal/transport/config_save.go`
   * 那条点分路径写 `config/config.local.yaml` 的通道。放它继续往下走，会得到「类型认得、无人执行」
   * 这一格：既不写盘也没有下行回执，「有人按了保存」这件事在状态端点上完全看不见。所以在分类型之前
   * 点名拒掉，并给出与界面层同一枚原因码（`apps/console/src/legacy/ops/config.ts` 的 `carrier-unsupported`）。
   */
  | { kind: "config-save"; ok: false; reasonCode: "carrier-unsupported" }
  | { kind: "ignored"; reason: string }
  | { kind: "malformed"; reason: string };

/**
 * `config.save` 的探测（只看 `type`，不碰载荷）：本载体没有这条写盘通道，需要在 `classifyEnvelope`
 * 之前认出来。型集自 DEC-117 收了这枚帧种之后，它过得了闸门却落到没有分支接的写面上——REQ-24 的
 * 静默容错在这里正好是反效果，所以要留下一枚具名拒绝。
 */
function isConfigSaveFrame(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "config.save"
  );
}

function zeroCounters(): HubCounters {
  return {
    receivedFromSource: 0,
    framesSent: 0,
    bytesSent: 0,
    eventsByType: {},
    ignoredUnknownType: 0,
    ignoredBadVersion: 0,
    ignoredMalformed: 0,
    inboundMalformedJson: 0,
    inboundUnknownType: 0,
    helloMissing: 0,
    helloUnsupportedVersion: 0,
    connectionsReplaced: 0,
    connectionsRejectedBudget: 0,
    configApplied: 0,
    configRejected: 0,
    configRejectedOrigin: 0,
    filterReloaded: 0,
    rundownSaved: 0,
    rundownRejected: 0,
    rundownRejectedOrigin: 0,
    rundownStatesSent: 0,
    filterAppended: 0,
    filterRejected: 0,
    filterRejectedOrigin: 0,
    themeSaved: 0,
    themeRejected: 0,
    themeRejectedOrigin: 0,
    themeStatesSent: 0,
    storageSaved: 0,
    storageRejected: 0,
    storageRejectedOrigin: 0,
    storageStatesSent: 0,
    secretsSaved: 0,
    secretsRejected: 0,
    secretsRejectedOrigin: 0,
    secretsStatesSent: 0,
    pinsApplied: 0,
    pinsUnknownRef: 0,
    heartbeatsSent: 0,
    statusMessages: 0,
  };
}

export class Hub {
  readonly counters: HubCounters = zeroCounters();
  private readonly clients = new Map<number, HubClient>();
  private readonly anonymous = new Set<number>();
  private readonly ring: RingEntry[] = [];
  private readonly candidates = new Map<string, RingEntry>();
  /**
   * 候选编号：**跨 chat.cmd / chat.raw 合并计数**，与 `domain/event/timeline.ts` 的 `candidateRefId()`
   * 同一口径（T-2.5 的候选列表把两种来源混在一列里展示）。分成每类各数一遍会让
   * 桩里编排好的 `pin.ask.refId` 与 Hub 现场生成的 id 对不上号。
   */
  private candidateOrdinal = 0;
  private busSeq = 0;
  private lastPin: { refId: string; ts: number; busSeq: number } | null = null;
  private lastError: { ts: number; code: string; detail: string } | null = null;
  private sessionEndedTs: number | null = null;
  private readonly now: () => number;
  private readonly log: GatewayLogger;
  private readonly capacity: number;

  constructor(private readonly opts: HubOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.logger ?? silentLogger();
    this.capacity = Math.max(20, opts.capacity ?? HUB_RING_CAPACITY);
  }

  /* ---------------- 连接生命周期 ---------------- */

  /** socket 刚建立（还没 hello） */
  addClient(client: HubClient): { ok: boolean; reason?: string } {
    if (this.anonymous.size >= MAX_UNDECLARED_CONNECTIONS) {
      this.counters.connectionsRejectedBudget += 1;
      this.noteError("budget", `未声明 session.hello 的连接已达上限 ${MAX_UNDECLARED_CONNECTIONS}`);
      return {
        ok: false,
        reason: `未声明 session.hello 的连接已达上限 ${MAX_UNDECLARED_CONNECTIONS}（DEC-21 的连接预算）`,
      };
    }
    this.clients.set(client.id, client);
    this.anonymous.add(client.id);
    this.log.info("transport.ws", "连接建立", { clientId: client.id, view: "unannounced" });
    return { ok: true };
  }

  removeClient(id: number, why: string): void {
    const client = this.clients.get(id);
    this.anonymous.delete(id);
    if (!client) return;
    this.clients.delete(id);
    this.log.info("transport.ws", "连接关闭", {
      clientId: id,
      view: client.view ?? "unannounced",
      why,
    });
  }

  clientCount(): number {
    return this.clients.size;
  }

  /** 同视图只保留最新一条：刷新页面时「先释放再取」，而不是把新页面挡在门外（DEC-21） */
  private enforceViewBudget(client: HubClient, view: ViewKind): void {
    for (const other of [...this.clients.values()]) {
      if (other === client || other.view !== view) continue;
      this.clients.delete(other.id);
      this.counters.connectionsReplaced += 1;
      this.log.info("hub", "同视图新连接替换旧连接", {
        view,
        replacedClientId: other.id,
        clientId: client.id,
      });
      other.closed = true;
      try {
        other.close(1000, "replaced-by-new-view-connection");
      } catch {
        /* 已经死了的 socket 关不掉不算错 */
      }
    }
  }

  /* ---------------- 出站 ---------------- */

  /** 数据源事件 → 记账 → 按连接重编 seq 广播 */
  broadcastEvent(envelope: Envelope): void {
    this.counters.receivedFromSource += 1;
    const ts = Number.isFinite(envelope.ts) && envelope.ts > 0 ? envelope.ts : this.now();
    const entry = this.remember(ts, envelope);
    if (!entry) return;
    this.fanout(entry);
    const payload = envelope.payload as { state?: string };
    if (envelope.type === "metric.live" && payload.state === "started") {
      // 候选编号按场次计，桩里编排好的 pin.ask 因此总能对上
      this.candidateOrdinal = 0;
      this.candidates.clear();
      this.sessionEndedTs = null;
    }
    if (envelope.type === "metric.live" && payload.state === "ended") {
      this.sessionEndedTs = ts;
      this.broadcastControl("session.end", { reason: "LIVE_END" });
    }
  }

  /** LinkStatus → `link.status` 控制 envelope（§3.1：控制类消息走同一条连接） */
  publishStatus(status: LinkStatus): void {
    this.counters.statusMessages += 1;
    this.broadcastControl("link.status", {
      degraded: status.degraded,
      reasonCode: status.reasonCode ?? null,
      status,
    });
    this.log.info("hub", status.degraded ? "链路降级" : "链路正常", {
      state: status.state,
      reasonCode: status.reasonCode ?? "none",
    });
  }

  broadcastControl(type: string, payload: Record<string, unknown>): void {
    const envelope: Envelope = {
      v: ENVELOPE_VERSION,
      seq: 0,
      ts: this.now(),
      source: "gateway",
      type,
      payload,
    };
    const entry = this.remember(envelope.ts, envelope);
    if (!entry) return;
    this.fanout(entry);
  }

  /** 只发给一条连接（快照） */
  sendDirect(client: HubClient, type: string, payload: Record<string, unknown>, seq: number): void {
    const envelope: Envelope = {
      v: ENVELOPE_VERSION,
      seq,
      ts: this.now(),
      source: "gateway",
      type,
      payload,
    };
    const text = JSON.stringify(envelope);
    try {
      client.send(text);
      client.framesSent += 1;
      client.seq = seq;
      client.lastSeenTs = this.now();
      this.counters.framesSent += 1;
      this.counters.bytesSent += Buffer.byteLength(text, "utf8");
    } catch (error) {
      this.noteError("send-failed", `${type}: ${(error as Error).message}`);
    }
  }

  private remember(ts: number, envelope: Envelope): RingEntry | null {
    this.busSeq += 1;
    const canonical: Envelope = { ...envelope, seq: this.busSeq };
    // 网关自产消息也过自己的闸门：否则 AC-A-24「序列化为类型定义的合法实例」无从断言
    const verdict = classifyEnvelope(canonical);
    if (!verdict.accepted) {
      this.counters.ignoredMalformed += 1;
      this.noteError("self-envelope-rejected", verdict.detail);
      return null;
    }
    const isControl = (CONTROL_TYPES as readonly string[]).includes(canonical.type);
    const entry: RingEntry = {
      busSeq: this.busSeq,
      ts,
      envelope: canonical,
      event: isControl
        ? null
        : ({ t: canonical.type, ...(canonical.payload as object) } as Normalized),
    };
    this.ring.push(entry);
    while (this.ring.length > this.capacity) this.ring.shift();
    if (entry.event && (entry.event.t === "chat.cmd" || entry.event.t === "chat.raw")) {
      this.candidateOrdinal += 1;
      this.candidates.set(candidateRefId(entry.event.t, this.candidateOrdinal), entry);
    }
    return entry;
  }

  private fanout(entry: RingEntry): void {
    const type = entry.envelope.type;
    this.counters.eventsByType[type] = (this.counters.eventsByType[type] ?? 0) + 1;
    for (const client of [...this.clients.values()]) {
      if (client.closed) continue;
      const perConnection: Envelope = { ...entry.envelope, seq: ++client.seq };
      const text = JSON.stringify(perConnection);
      try {
        client.send(text);
      } catch (error) {
        this.noteError("send-failed", `${type}: ${(error as Error).message}`);
        this.log.warn("transport.ws", "发送失败，关闭该连接", { clientId: client.id, type });
        client.closed = true;
        client.close(1011, "send-failed");
        continue;
      }
      client.framesSent += 1;
      client.lastSeenTs = this.now();
      this.counters.framesSent += 1;
      this.counters.bytesSent += Buffer.byteLength(text, "utf8");
    }
  }

  /**
   * session.snapshot 的载荷（全部已知指标 + 最近 N 条事件）。
   * `seq` 由调用方给出：它就是快照 envelope 自己的连接内序号，
   * 客户端据此判断「下一条实时消息是不是紧接其后」。
   */
  snapshotPayloadFor(clientId: number, seq: number): Record<string, unknown> {
    const effective = this.opts.getEffective();
    const window = Math.min(this.ring.length, Math.max(1, effective.opsBuffer));
    const events = this.ring
      .slice(-window)
      .filter((e) => e.event !== null)
      .map((e) => e.event as Normalized);
    return {
      seq,
      metrics: { ...this.opts.getSourceMetrics() },
      events,
      // —— 网关侧扩展：契约里的 session.snapshot 没有这三项（已登记为缺口）——
      config: effectiveView(effective),
      link: this.opts.getSourceStatus(),
      session: {
        busSeq: this.busSeq,
        buffered: this.ring.length,
        window,
        endedTs: this.sessionEndedTs,
      },
    };
  }

  /** 翻牌：把候选事件转成 pin.ask 事件（REQ-12 / DEC-19） */
  buildPin(refId: string): InboundPinResult {
    const candidate = this.candidates.get(refId);
    if (!candidate || !candidate.event) {
      return { ok: false, reason: `未知候选编号 ${refId || "(空)"}` };
    }
    const event = candidate.event;
    if (event.t !== "chat.cmd" && event.t !== "chat.raw") {
      return { ok: false, reason: "该候选不是提问类消息" };
    }
    const message: Normalized = { t: "pin.ask", actor: event.actor, text: event.text, refId };
    const envelope = toEnvelope(message, { seq: 0, ts: this.now(), source: "gateway" });
    return { ok: true, envelope };
  }

  /* ---------------- 入站 ---------------- */

  /**
   * 处理一条入站消息。返回判定结果，**永不抛**（抛就等于让页面断线）。
   */
  async handleInbound(clientId: number, raw: string, api: InboundApi): Promise<InboundOutcome> {
    const client = this.clients.get(clientId);
    if (!client) return { kind: "ignored", reason: "client-gone" };
    client.lastSeenTs = this.now();

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      this.counters.inboundMalformedJson += 1;
      this.noteError("inbound-json", (error as Error).message);
      this.log.warn("transport.ws", "入站消息不是合法 JSON，已忽略", {
        clientId,
        bytes: Buffer.byteLength(raw, "utf8"),
      });
      return { kind: "malformed", reason: "not-json" };
    }

    /**
     * DEC-92 的 `config.save`：本载体**没有**这条写盘通道，在分类型之前点名拒掉（见 `InboundOutcome`
     * 里那一枚变体）。三步都到位才算「具名拒绝」而不是一句静默：`lastError` 留下码与说明、日志留一条
     * warn、返回值给出与界面层同一枚原因码。
     *
     * 这里**不跑来源门槛**：`config.apply` 那一类写帧的 `origin` 判定回答的是「你有没有资格写」，
     * 而本帧种的问题是「本载体会不会写」——对任何来源答案都一样，跑门槛只会把能力缺口误计成来源违规。
     */
    if (isConfigSaveFrame(parsed)) {
      this.noteError(
        "config-save-unsupported",
        "本载体（apps/gateway/src 的 Node 并行开发载体）没有 config.save 这条写盘通道（InboundApi 未接 saveConfig / configState）：不写盘、不回执，要用发行形态的 Go 网关",
      );
      this.log.warn(
        "config",
        "config.save 被点名拒绝：本载体没有这条写盘通道（DEC-92 只在 Go 侧落地）",
        {
          clientId,
        },
      );
      return { kind: "config-save", ok: false, reasonCode: "carrier-unsupported" };
    }

    const verdict = classifyEnvelope(parsed);
    if (!verdict.accepted) {
      if (verdict.reason === "unsupported-version") this.counters.ignoredBadVersion += 1;
      else if (verdict.reason === "unknown-type") this.counters.inboundUnknownType += 1;
      else this.counters.inboundMalformedJson += 1;
      this.log.warn("transport.ws", `入站 envelope 被忽略（${verdict.reason}）`, {
        clientId,
        detail: verdict.detail,
      });
      return { kind: "ignored", reason: verdict.reason };
    }

    const envelope = verdict.envelope as Envelope;
    if (envelope.type === "session.hello") return this.applyHello(client, envelope, api);

    if (envelope.type === "config.apply") {
      // 来源门槛见 admitWriteOrigin（六条写帧共用同一条判定，计数按帧种分列）
      if (!this.admitWriteOrigin(client, "config")) return { kind: "config", ok: false };
      const patch = (envelope.payload as { patch?: GatewayConfigPatch }).patch ?? {};
      const result = await api.applyConfig(patch);
      if (result.ok) {
        this.counters.configApplied += 1;
        if (patch.filter) this.counters.filterReloaded += 1;
        this.log.info("config", "热加载已应用", {
          clientId,
          changed: (result.changed ?? []).join(","),
          restartSource: result.restartSource === true,
        });
      } else {
        this.counters.configRejected += 1;
        const paths = (result.issues ?? []).map((i) => i.path).join(",");
        this.noteError("config-apply", paths);
        this.log.warn("config", "补丁被拒绝", { clientId, fields: paths });
      }
      return { kind: "config", ok: result.ok };
    }

    /* ---------------- 本机层写帧（DEC-51） ---------------- */

    if (envelope.type === "rundown.save") {
      const payload = envelope.payload as { rev?: unknown; items?: unknown };
      // 被来源拒时**不发下行帧**：那条连接没资格拿到清单文本，回一份权威状态等于把内容送给它
      if (!this.admitWriteOrigin(client, "rundown")) {
        return { kind: "rundown", ok: false, reasonCode: "origin" };
      }
      if (typeof api.saveRundown !== "function") {
        // TS 面已是必填，只剩非 TS 调用方漏接线：一次保存请求确实没被满足，计进拒绝并给独立原因码
        this.counters.rundownRejected += 1;
        this.noteError("rundown-api-missing", "入站 API 未接 saveRundown：写盘通道没有接线");
        this.log.warn("rundown", "清单保存被忽略：写盘通道未接线", { clientId });
        return { kind: "rundown", ok: false, reasonCode: "api-missing" };
      }
      const result = api.saveRundown(payload.rev, payload.items);
      if (result.ok) {
        this.counters.rundownSaved += 1;
        this.log.info("rundown", "当日计划已落盘", {
          clientId,
          rev: result.doc.rev,
          items: result.doc.items.length,
        });
        this.pushRundownState(client, result.doc);
        return { kind: "rundown", ok: true };
      }
      this.counters.rundownRejected += 1;
      // detail 里只有数值与原因码：环节名 / 备注属本机层正文，不得经 lastError 进状态端点
      this.noteError(`rundown-${result.reasonCode}`, result.detail ?? result.reasonCode);
      this.log.warn("rundown", "清单保存被拒绝", { clientId, reasonCode: result.reasonCode });
      // 来源已过门槛：被拒也回一份**在盘**权威状态，rev 冲突没有别的收敛通道
      this.pushRundownState(client, result.doc, result.reasonCode);
      return { kind: "rundown", ok: false, reasonCode: result.reasonCode };
    }

    if (envelope.type === "filter.append") {
      const payload = envelope.payload as { line?: unknown };
      if (!this.admitWriteOrigin(client, "filter")) {
        return { kind: "filter-append", ok: false, reasonCode: "origin" };
      }
      if (typeof api.appendFilterLine !== "function") {
        this.counters.filterRejected += 1;
        this.noteError(
          "filter-api-missing",
          "入站 API 未接 appendFilterLine：名单写盘通道没有接线",
        );
        this.log.warn("filter", "名单追加被忽略：写盘通道未接线", { clientId });
        return { kind: "filter-append", ok: false, reasonCode: "api-missing" };
      }
      // 与 config.apply 同形制：**没有回执帧**。成败靠 /status 的 filter 读数（api 侧已重读名单）
      // 加下面这两条计数体现 —— 追加成功即等于生效，不需要再向页面证明一次。
      const result = api.appendFilterLine(payload.line);
      if (result.ok) {
        this.counters.filterAppended += 1;
        this.log.info("filter", "名单已追加并重读", { clientId });
        return { kind: "filter-append", ok: true };
      }
      this.counters.filterRejected += 1;
      // 同样只报数值与原因码：名单行就是弹幕关键词，常常是观众昵称（REQ-34）
      this.noteError(`filter-${result.reasonCode}`, result.detail ?? result.reasonCode);
      this.log.warn("filter", "名单追加被拒绝", { clientId, reasonCode: result.reasonCode });
      return { kind: "filter-append", ok: false, reasonCode: result.reasonCode };
    }

    /* ---------------- 主题保存（DEC-61～DEC-64） ---------------- */

    if (envelope.type === "theme.save") {
      const payload = envelope.payload as { theme?: unknown };
      // 与其余写帧同一条来源门槛；被拒时不发下行帧（与 rundown 同理由）
      if (!this.admitWriteOrigin(client, "theme")) {
        return { kind: "theme", ok: false, reasonCode: "origin" };
      }
      if (typeof api.saveTheme !== "function") {
        this.counters.themeRejected += 1;
        this.noteError("theme-api-missing", "入站 API 未接 saveTheme：主题写盘通道没有接线");
        this.log.warn("theme", "主题保存被忽略：写盘通道未接线", { clientId });
        return { kind: "theme", ok: false, reasonCode: "api-missing" };
      }
      const result = api.saveTheme(payload.theme);
      if (result.ok) {
        this.counters.themeSaved += 1;
        this.log.info("theme", "主题已保存并广播", { clientId, rev: result.state.rev });
        const broadcast: Record<string, unknown> = {
          rev: result.state.rev,
          theme: result.state.theme,
        };
        if (result.state.config !== undefined) broadcast.config = result.state.config;
        this.counters.themeStatesSent += 1;
        this.broadcastControl("theme.state", broadcast);
        return { kind: "theme", ok: true };
      }
      this.counters.themeRejected += 1;
      const paths = (result.issues ?? []).map((i) => i.path).join(",");
      this.noteError(`theme-${result.reasonCode}`, paths || result.reasonCode);
      this.log.warn("theme", "主题保存被拒绝", {
        clientId,
        reasonCode: result.reasonCode,
        fields: paths,
      });
      // 来源已过门槛：被拒也单播回**当前生效**状态 + 原因码 + 字段路径，编辑器据此回滚显示
      if (typeof api.themeState === "function") {
        const current = api.themeState();
        const ack: Record<string, unknown> = {
          rev: current.rev,
          theme: current.theme,
          reasonCode: result.reasonCode,
          issues: (result.issues ?? []).map((i) => ({
            path: i.path,
            message: i.message ?? "",
          })),
        };
        if (current.config !== undefined) ack.config = current.config;
        this.counters.themeStatesSent += 1;
        this.sendDirect(client, "theme.state", ack, client.seq + 1);
      }
      return { kind: "theme", ok: false, reasonCode: result.reasonCode };
    }

    /* ---------------- 本机数据面写帧（DEC-88 / DEC-95 卡 A，Node 侧对位见 DEC-112） ---------------- */

    if (envelope.type === "storage.save") {
      // 来源门槛先于载荷校验；被拒时不发下行帧（与 rundown / theme 同一条硬边界）
      if (!this.admitWriteOrigin(client, "storage")) {
        return { kind: "storage", ok: false, reasonCode: "origin" };
      }
      if (typeof api.saveStorage !== "function") {
        this.counters.storageRejected += 1;
        this.noteError(
          "storage-api-missing",
          "入站 API 未接 saveStorage：数据落库写盘通道没有接线",
        );
        this.log.warn("storage", "落库开关保存被忽略：写盘通道未接线", { clientId });
        return { kind: "storage", ok: false, reasonCode: "api-missing" };
      }
      const result = api.saveStorage(envelope.payload);
      if (result.ok) {
        this.counters.storageSaved += 1;
        this.log.info("storage", "落库开关已写入配置（重启生效）", {
          clientId,
          enabled: result.state.enabled,
          restartRequired: result.state.restartRequired,
        });
        // 成功也走**单播**而不是广播：`storage.storage` 段是运行期落库快照（含库文件路径与
        // 逐类 dropped 数），它是本机运维读数，观众可见层连接没有理由看到它（REQ-10 的上屏
        // 许可名单本来就收不住控制帧，但把本机层状态送给 overlay 连接仍是无谓的暴露面）。
        this.pushStorageState(client, result.state);
        return { kind: "storage", ok: true };
      }
      this.counters.storageRejected += 1;
      const paths = (result.issues ?? []).map((i) => i.path).join(",");
      this.noteError(`storage-${result.reasonCode}`, paths || result.reasonCode);
      this.log.warn("storage", "落库开关保存被拒绝", {
        clientId,
        reasonCode: result.reasonCode,
        fields: paths,
      });
      // 来源已过门槛：被拒也要把**当前**状态推回去，界面据此回到盘上真值而不是猜
      if (typeof api.storageState === "function") {
        this.pushStorageState(client, api.storageState(), result.reasonCode, result.issues);
      }
      return { kind: "storage", ok: false, reasonCode: result.reasonCode };
    }

    if (envelope.type === "secrets.set") {
      if (!this.admitWriteOrigin(client, "secrets")) {
        return { kind: "secrets", ok: false, reasonCode: "origin" };
      }
      if (typeof api.saveSecrets !== "function") {
        this.counters.secretsRejected += 1;
        this.noteError(
          "secrets-api-missing",
          "入站 API 未接 saveSecrets：本机凭据写盘通道没有接线",
        );
        this.log.warn("secrets", "凭据保存被忽略：写盘通道未接线", { clientId });
        return { kind: "secrets", ok: false, reasonCode: "api-missing" };
      }
      const result = await api.saveSecrets(envelope.payload);
      if (result.ok) {
        this.counters.secretsSaved += 1;
        // 日志只念脱敏位（REQ-34：这一层是会进可导出事件流的），载荷原文一律不上线
        this.log.info("secrets", "本机凭据已写入覆盖文件并重装载", {
          clientId,
          room: result.state.room,
          sessdata: result.state.sessdata,
          credentialRef: result.state.credentialRef,
          authCode: result.state.authCode,
          reloadRequired: result.state.reloadRequired,
        });
        this.pushSecretsState(client, result.state);
        return { kind: "secrets", ok: true };
      }
      this.counters.secretsRejected += 1;
      if ("reloadFailed" in result) {
        // 盘已写、进程没吃下新值：Go 在这一支给的回执**没有 reasonCode**（一致性由
        // `reloadRequired` 表达），照抄；但 `lastError` 不能收一条码为空的记录 ——
        // 「secrets-」这种条目在状态端点上既排不出因也数不清量，这里给独立 code。
        this.noteError("secrets-reload-failed", "凭据已写入覆盖文件但本进程重装载失败，需重启网关");
        this.log.warn("secrets", "凭据已写盘但重装载失败，回执不带拒绝码", { clientId });
        this.pushSecretsState(client, result.state);
        return { kind: "secrets", ok: false, reasonCode: "reload-failed" };
      }
      const paths = (result.issues ?? []).map((i) => i.path).join(",");
      this.noteError(`secrets-${result.reasonCode}`, paths || result.reasonCode);
      this.log.warn("secrets", "凭据保存被拒绝", {
        clientId,
        reasonCode: result.reasonCode,
        fields: paths,
      });
      if (typeof api.secretsState === "function") {
        this.pushSecretsState(client, api.secretsState(), result.reasonCode, result.issues);
      }
      return { kind: "secrets", ok: false, reasonCode: result.reasonCode };
    }

    if (envelope.type === "action.pin") {
      const refId = String((envelope.payload as { refId?: unknown }).refId ?? "");
      const pinned = api.pin(refId);
      if (pinned.ok) {
        this.counters.pinsApplied += 1;
        this.lastPin = { refId, ts: this.now(), busSeq: this.busSeq };
        this.log.info("pin", "翻牌已广播", { clientId, refId });
        this.broadcastEvent(pinned.envelope);
      } else {
        this.counters.pinsUnknownRef += 1;
        this.noteError("pin-unknown-ref", pinned.reason);
        this.log.warn("pin", "翻牌被忽略", { clientId, refId, detail: pinned.reason });
      }
      return { kind: "pin", ok: pinned.ok };
    }

    // 其余已知 type 都是下行方向；上行发过来不算错误，只计数并保持连接（REQ-24）
    this.counters.inboundUnknownType += 1;
    this.log.warn("transport.ws", "收到方向不符的已知类型，已忽略", {
      clientId,
      type: envelope.type,
    });
    return { kind: "ignored", reason: "wrong-direction" };
  }

  /**
   * 六条写帧（`config.apply` / `rundown.save` / `filter.append` / `theme.save` /
   * `storage.save` / `secrets.set`）共用的**帧级**来源门槛（REQ-47 / AC-A-54 的复用面）：
   * 判定与名单装配都取自
   * `domain/policy/loopback.ts`，缺 `Origin` 头仍按放行（本机脚本面，DEC-37 更新段定的边界不改）。
   * 拒绝只计本帧种的 origin 计数（DEC-51 第 4 项：并进 `configRejectedOrigin` 会让
   * 「配置改不动」与「清单存不下来」在状态端点上读成同一件事），并且**不动连接** ——
   * 握手期直拒会连带改掉 REQ-23 的三档视图与未声明连接预算，那正是被驳回的形制。
   * 返回 false 时调用方必须直接出帧，不得再触碰 api。
   */
  private admitWriteOrigin(client: HubClient, kind: WriteFrameKind): boolean {
    const origins = this.opts.getConfigOrigins?.();
    const counter = ORIGIN_COUNTERS[kind];
    if (origins === undefined) {
      // 名单未接线：TS 面已被**必填**的 `getConfigOrigins` 挡住，这里只剩非 TS 调用方
      // （脚本 / 未来的第二个入口）。宁可整帧拒并给一条**独立原因码**，也不退回一份少了
      // 「网关自托管源」的静态名单 —— 那种静默小名单让同源页面写不进配置，还只表现为计数。
      this.counters[counter] += 1;
      this.noteError(`${kind}-origin-unwired`, "来源名单未接线：构造 Hub 时没给 getConfigOrigins");
      this.log.warn(kind, `${FRAME_LABEL[kind]}写准入的名单未接线，整帧已拒`, {
        clientId: client.id,
      });
      return false;
    }
    if (!configWriteAllowed(client.origin, origins)) {
      this.counters[counter] += 1;
      // 先脱敏再截断（顺序是有意的，反证见 test/gateway-redact.test.mjs）：Origin 是客户端
      // 自填的头，验收棒实测一枚凭据形态的头让 `findLeaks` 在 /status 的 detail 上报
      // secret-key / high-entropy / room-id-shape 三类命中；而**先截后脱**会把高熵串切成
      // 不足 28 位的残片，脱敏层与审计器双双认不出来，原值前缀却照样留在状态端点里。
      // 先脱后截的最坏情况只是占位吃掉预算 —— 损失可读性，不损失安全性。
      this.noteError(`${kind}-origin`, scrubText(client.origin ?? "(空)").slice(0, 80));
      this.log.warn(kind, `${FRAME_LABEL[kind]}来源不在本机白名单，整帧已拒`, {
        clientId: client.id,
        origin: client.origin ?? "(空)",
        allowed: origins.length,
      });
      return false;
    }
    return true;
  }

  /**
   * 单播一条 `rundown.state`（DEC-51 第 2 项的硬边界）：走 `sendDirect` 因此**不进环形缓冲**，
   * 于是既不会推给别的连接，也不会被后来接入的 overlay 连接从快照里翻出来。seq 取
   * `client.seq + 1`，与握手补发的快照同一条「连接内单调递增」口径。
   */
  private pushRundownState(client: HubClient, doc: RundownDoc, reasonCode?: string): void {
    const payload: Record<string, unknown> = {
      rev: doc.rev,
      items: doc.items,
      savedTs: doc.savedTs,
    };
    if (reasonCode) payload.reasonCode = reasonCode;
    this.counters.rundownStatesSent += 1;
    this.sendDirect(client, "rundown.state", payload, client.seq + 1);
  }

  /**
   * 单播一条 `storage.state`。载荷由 `storagePayloadFrom` 逐键投影，因此用例层即便多带了
   * 字段也不会漏到线上（与 `secretsPayloadFrom` 同一条「先列出的才上线」纪律）。
   */
  private pushStorageState(
    client: HubClient,
    state: InboundStorageState,
    reasonCode?: string,
    issues?: { path: string; message?: string }[],
  ): void {
    this.counters.storageStatesSent += 1;
    this.sendDirect(
      client,
      "storage.state",
      storagePayloadFrom(state, reasonCode, issues),
      client.seq + 1,
    );
  }

  /** 单播一条脱敏后的 `secrets.state`（握手补发与写盘回执共用这一条腿） */
  private pushSecretsState(
    client: HubClient,
    state: InboundSecretsState,
    reasonCode?: string,
    issues?: { path: string; message?: string }[],
  ): void {
    this.counters.secretsStatesSent += 1;
    this.sendDirect(
      client,
      "secrets.state",
      secretsPayloadFrom(state, reasonCode, issues),
      client.seq + 1,
    );
  }

  /**
   * 握手补发本机数据面两帧（`storage.state` / `secrets.state`），只对 ops / editor 视图。
   *
   * 载荷由 `storagePayloadFrom` / `secretsPayloadFrom` 逐键白名单投影 —— 观众可见层
   * （overlay / preview）即便被伪造声明也拿不到这一帧，且用例层将来多塞原文键也不会漏到线上。
   * api 未接对应方法时静默跳过、不记 lastError（与 rundown / theme 的握手腿同口径：
   * 握手已成功，一次能力缺口不该顶掉真正待排障的那条记录）。
   */
  private pushLocalDataFaces(client: HubClient, view: ViewKind | null, api: InboundApi): void {
    if (view === null || !LOCAL_STATE_VIEWS.includes(view)) return;
    if (typeof api.storageState === "function") {
      this.pushStorageState(client, api.storageState());
    }
    if (typeof api.secretsState === "function") {
      this.pushSecretsState(client, api.secretsState());
    }
  }

  private applyHello(client: HubClient, envelope: Envelope, api: InboundApi): InboundOutcome {
    const payload = envelope.payload as { view?: unknown; v?: unknown };
    const view = (VIEW_KINDS as readonly string[]).includes(String(payload.view))
      ? (payload.view as ViewKind)
      : null;
    const declaredVersion =
      typeof payload.v === "number" && Number.isFinite(payload.v) ? payload.v : null;

    if (view === null) {
      this.counters.helloMissing += 1;
      this.noteError("hello-view", `session.hello 的 view 不是 ${VIEW_KINDS.join(" / ")}`);
      this.log.warn("transport.ws", "握手的 view 无法识别，按未声明处理", { clientId: client.id });
    } else {
      this.anonymous.delete(client.id);
      client.view = view;
      this.enforceViewBudget(client, view);
    }
    // 高于支持表的声明版本：连接继续服务，只计数（REQ-24「忽略并保持可用」）
    if (declaredVersion !== null && !SUPPORTED_ENVELOPE_VERSIONS.includes(declaredVersion)) {
      this.counters.helloUnsupportedVersion += 1;
      this.log.warn("transport.ws", "客户端声明了不受支持的契约版本，网关继续服务", {
        clientId: client.id,
        declaredVersion,
        supported: SUPPORTED_ENVELOPE_VERSIONS.join(","),
      });
    }
    client.declaredVersion = declaredVersion;
    client.helloTs = this.now();

    const snapshotSeq = client.seq + 1;
    const snapshot = this.snapshotPayloadFor(client.id, snapshotSeq);
    this.sendDirect(client, "session.snapshot", snapshot, snapshotSeq);
    // 主题状态：所有视图握手都补一条 `theme.state`（上屏面在渲染前要拿到当前主题）。
    // 与快照同口径走 sendDirect、seq 紧接快照；旧夹具的 api 没接 themeState 时跳过。
    if (typeof api.themeState === "function") {
      const state = api.themeState();
      const themePayload: Record<string, unknown> = { rev: state.rev, theme: state.theme };
      if (state.config !== undefined) themePayload.config = state.config;
      this.counters.themeStatesSent += 1;
      this.sendDirect(client, "theme.state", themePayload, client.seq + 1);
    }
    // ops 握手后再补一条 rundown.state（DEC-51 定稿第 2 项：下行只给这一条 ops 连接，绝不广播、
    // 绝不进环形缓冲）。overlay 永远拿不到 —— 清单文本进观众可见层的通路就断在这里。
    // 这里**不套来源门槛**：来源名单管的是「改得动本机配置」，而 ops 本就是本机操作者界面，
    // 「能改」不等于「能看到自己的」；跨源连接能读到在盘清单已被判可接受（写仍被拒）。
    // api 未接 rundownDoc 时**不记 lastError**：握手本身已成功，把一次能力缺口的静默跳过
    // 写进 lastError 会顶掉真正待排障的那条记录；`/status` 上它表现为 `hub.lastError` 的
    // 同层缺席 + `counters.rundownStatesSent` 恒 0（save 那一腿则计进 rundownRejected）。
    if (view === "ops" && typeof api.rundownDoc === "function") {
      const current = api.rundownDoc();
      this.pushRundownState(client, current.doc, current.ok ? undefined : current.reasonCode);
    }
    // 落库与凭据两帧只给本机操作面视图（ops / editor）；判定与投影都在 `pushLocalDataFaces`。
    this.pushLocalDataFaces(client, view, api);
    this.log.info("transport.ws", "握手完成并补发快照", {
      clientId: client.id,
      view: view ?? "unannounced",
      declaredVersion: declaredVersion ?? "none",
      snapshotSeq,
      events: (snapshot.events as Normalized[]).length,
    });
    return { kind: "snapshot-sent", seq: snapshotSeq };
  }

  /* ---------------- 观测 ---------------- */

  private noteError(code: string, detail: string): void {
    this.lastError = { ts: this.now(), code, detail };
  }

  clientSummaries(): Record<string, unknown>[] {
    const now = this.now();
    return [...this.clients.values()].map((c) => ({
      id: c.id,
      view: c.view ?? "unannounced",
      declaredVersion: c.declaredVersion ?? null,
      hello: c.helloTs !== null,
      connectedSec: Math.max(0, Math.floor((now - c.connectedTs) / 1000)),
      sinceLastPongSec:
        c.lastPongTs === null ? null : Math.max(0, Math.floor((now - c.lastPongTs) / 1000)),
      sinceHelloSec: c.helloTs === null ? null : Math.max(0, Math.floor((now - c.helloTs) / 1000)),
      seq: c.seq,
      framesSent: c.framesSent,
      bytesQueued: c.bytesQueued,
      alive: c.alive,
    }));
  }

  stats(): Record<string, unknown> {
    return {
      busSeq: this.busSeq,
      buffered: this.ring.length,
      capacity: this.capacity,
      candidates: this.candidates.size,
      candidateRefIds: [...this.candidates.keys()],
      counters: { ...this.counters, eventsByType: { ...this.counters.eventsByType } },
      lastPin: this.lastPin,
      lastError: this.lastError,
      sessionEndedTs: this.sessionEndedTs,
      connections: this.clientCount(),
      budget: { perView: MAX_CONNECTIONS_PER_VIEW, undeclared: MAX_UNDECLARED_CONNECTIONS },
    };
  }

  /** 最近若干条（测试与 ops 面板用） */
  recent(n: number): RingEntry[] {
    return this.ring.slice(-n);
  }

  ringEvents(): Normalized[] {
    return this.ring.filter((e) => e.event !== null).map((e) => e.event as Normalized);
  }

  candidateIds(): string[] {
    return [...this.candidates.keys()];
  }
}

/**
 * 把用例层的落库状态搬成 `storage.state` 载荷（Go `storagePayloadFrom` 的对位）。
 *
 * 逐键白名单投影而不是整体转发：用例层将来多带一枚字段（比如库文件绝对路径的兄弟键）时，
 * 默认行为必须是「界面上看不见」而不是「漏到线上」——可发现的失效远好于不可发现的失效。
 */
function storagePayloadFrom(
  state: InboundStorageState | undefined,
  reasonCode?: string,
  issues?: { path: string; message?: string }[],
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (state) {
    payload.enabled = state.enabled;
    payload.storage = state.storage;
    payload.restartRequired = state.restartRequired;
  }
  if (reasonCode) payload.reasonCode = reasonCode;
  if (issues) payload.issues = issues.map((i) => ({ path: i.path, message: i.message ?? "" }));
  return payload;
}

/**
 * 把脱敏凭据视图搬成 `secrets.state` 载荷（Go `secretsPayloadFrom` 的对位）。
 *
 * **先列出的才上线**，十键 = 契约 `SecretsStatePayload` 的声明序。这条白名单是本帧唯一的
 * 秘密不出本机判定：载荷里任何值都已经是 `missing | placeholder | set(len=N)` 形态，
 * 但白名单仍然必要——用例层若误把原文键（`roomId` / `sessdataRaw`）一并塞进 state，
 * 转发式实现会把它直接广播给 ops / editor 连接，而 REQ-34 要求的是「原文永不上线」。
 */
function secretsPayloadFrom(
  state: InboundSecretsState | undefined,
  reasonCode?: string,
  issues?: { path: string; message?: string }[],
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (state) {
    payload.idRef = state.idRef;
    payload.sessdataRef = state.sessdataRef;
    payload.room = state.room;
    payload.sessdata = state.sessdata;
    payload.credentialRef = state.credentialRef;
    payload.accessKey = state.accessKey;
    payload.accessSecret = state.accessSecret;
    payload.authCode = state.authCode;
    payload.appId = state.appId;
    payload.reloadRequired = state.reloadRequired;
  }
  if (reasonCode) payload.reasonCode = reasonCode;
  if (issues) payload.issues = issues.map((i) => ({ path: i.path, message: i.message ?? "" }));
  return payload;
}

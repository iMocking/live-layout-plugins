/**
 * T-1.7 · 本机层（ops）的收帧侧——**只收不画**（docs/03 T-1.7 / DEC-35 / DEC-51）
 *
 * 工单给这一棒的边界是「ops 侧只到能收帧」：同一套 link 客户端以 `view:"ops"` 建连，把入站帧
 * 交给下面这份内存态，供 T-2.2 ～ T-2.8 的面板消费。这里没有任何 DOM 写入，也不 import
 * 上屏渲染模块（`ops-entry.test.mjs` 那条「本机层不引用观众可见层渲染模块」正在盯这一点）。
 *
 * 与上屏面的三处刻意不同：
 *  1. **快照的三项网关扩展在这里读**（DEC-35 只把它们限定给本机层）：`config` / `link` /
 *     `session` 原样留在 `extensions()`，谁也不把它们折进上屏画面 —— 上屏那条路在
 *     `link/store.ts`，那里对这三项的引用命中为 0（AC-A-52）。
 *  2. **事件全量入缓冲**（REQ-16）：普通弹幕、进场提示、Super Chat 在本机可见；窗口是节点数
 *     上界，**取自快照的 `config.feed.opsBuffer`**（docs/03 T-2.3 定义的口径），采纳时夹钳在
 *     `OPS_WINDOW_MIN` ～ `OPS_WINDOW_MAX`；配置到达前用 `OPS_EVENT_WINDOW` 兜底。溢出丢最旧，
 *     无常驻计时器。生效读数只由 `windowState()` 外显，面板不再自己算一份。
 *  3. **`rundown.state` 是单播帧**（DEC-51）：只有发起过 hello / save 的那条 ops 连接收得到，
 *     这里就是它的唯一落点；`reasonCode` 只在被拒那一次出现（不新增状态键）。
 *  4. **`link.status` 留最近一份读数**（DEC-94）：`config.apply` 既无回执帧也不广播，通道热改后
 *     本机层能看到的只有这条源状态广播，所以它不能只计数不存值（见 `LinkStatusView` 的理由段）。
 *  5. **`secrets.state` 只留三态与键名**（DEC-95 卡 A）：这一帧是本机凭据的**脱敏**回执，
 *     写帧 `secrets.set` 的原文只在本机控件里活到发出去那一瞬，绝不落进这份内存态（见 `SecretsView`）。
 *  6. **`config.state` 原样留一份**（DEC-92 S3）：参数配置页的落盘读数、覆盖清单与热改结果都在
 *     这一帧里（`seed` / `effective` 是点分键的平铺映射，且只含被覆盖的键）。它同样是单播帧，
 *     本页因此不需要 fetch `/status`——那条只读面归 T-2.7，面板不自立第二份口径。
 *
 * 顶栏两枚 chip 一枚接了、一枚仍空：脏计数（`data-lh-ops="dirty"`）由 T-2.2 的面板在每次重画
 * 时经 `panels.ts` 的 `syncDirtyChip` 写，读数是 rundown 草稿与在盘基线的差异数 —— **它不经过
 * 这份内存态**，`counters()` 里仍没有 `dirty` 键（形状由 `ops-collect.test.mjs` 按实锁住）。
 * 被拒来源仍留空：它唯一的可消费源是网关 `/status`（DEC-51 明确被拒不发下行帧），那是 T-2.7 的
 * 只读端点面；面板侧也不自行 fetch 后发明一份口径（理由写在 `panels.ts` 文件头）。
 * 事件窗口的生效读数只由 `windowState()` 外显，消费点是 T-2.3 已落的 feed 面板那格「缓冲 N / 上限」
 * —— 面板不再自己算第二个数，顶栏也不另造一枚 chip。
 */
import {
  applyEventToMetrics,
  emptyMetricMap,
  type Envelope,
  type LinkState,
  type MetricMap,
  type Normalized,
  type RundownItem,
} from "@soforge/live-layout-shared";

/**
 * 本机事件缓冲条数上界的**兜底值**：快照带来 `config.feed.opsBuffer` 之前用它。
 * 口径（第三棒裁决）：这条窗口不是这里自立的第二个数，而是网关侧 `feed.opsBuffer` 的读数，
 * 所以兜底值取配置表里 opsBuffer 的示例值（现读网关侧的默认也是同一个数）。三个数一律由
 * `apps/console/test/ops-collect.test.mjs` 按 `packages/shared/src/config.ts` 的字段声明做
 * 漂移锁——与 `packages/stage/src/feed/feed.ts` 的 FEED_WINDOW↔maxItems 同一手法（配置表在
 * `@soforge/live-layout-shared/server` 入口，浏览器侧 import 不到，只能源文本对表）。
 */
export const OPS_EVENT_WINDOW = 200;

/**
 * 采纳配置值时的夹钳区间。外部数据不能直接决定本机分配多少节点：`opsBuffer` 被人写成十万，
 * 就是把运营面板变成内存占用回归。上下限同取自配置表的 min / max（漂移由同一条用例锁）。
 */
export const OPS_WINDOW_MIN = 20;
export const OPS_WINDOW_MAX = 5000;

/** 一条入站帧的本机记录（帧型与时刻是面板与诊断面的共同坐标） */
export interface OpsEventRecord {
  seq: number;
  type: string;
  ts: number;
  /** 已按契约解析过的事件载荷；控制类帧为 null */
  event: Normalized | null;
  payload: Record<string, unknown>;
}

/** 最近一次快照带来的三项网关扩展（本机层专用，DEC-35） */
export interface SnapshotExtensions {
  config: unknown;
  link: unknown;
  session: unknown;
}

/** 当日计划的权威投影（`rundown.state` 原样 + 本机收到的时刻） */
export interface RundownView {
  rev: number;
  items: RundownItem[];
  savedTs: number | null;
  reasonCode?: string;
  receivedTs: number;
}

/** 运行期落库快照（与 `/status.storage` 同形制的十键投影） */
export interface StorageRuntimeView {
  enabled: boolean;
  state: string;
  driver: string;
  reasonCode: string | null;
  written: number;
  dropped: number;
  writeErrors: number;
  lastErrorCode: string | null;
  lastWriteTs: number | null;
  schemaVersion: number;
}

/** `storage.state` 的投影：配置目标值 + 运行期快照 + 重启提示（DEC-88） */
export interface StorageView {
  /** 配置面目标值（本机覆盖里的 enabled） */
  enabled: boolean;
  storage: StorageRuntimeView;
  restartRequired: boolean;
  /** 仅保存被拒那一次出现 */
  reasonCode?: string;
  issues?: { path: string; message: string }[];
  receivedTs: number;
}

/**
 * `secrets.state` 的投影（DEC-95 卡 A / DEC-96 C1）：**只装三态脱敏读数，原值根本不进这一层**。
 *
 * 载荷形制由 `packages/shared/src/events.ts` 的 `SecretsStatePayload` 钉住：`room` / `sessdata` /
 * `accessKey` / `accessSecret` / `authCode` 取值是 `missing | placeholder | set(len=N)`
 * （`maskSecret` 同形制），`appId` 只有三态（它是数字，见 `SecretsView.appId`），
 * `idRef` / `sessdataRef` / `credentialRef` 是网关给出的**键名或条目名**（不是键的值）。
 * 这里刻意不校验、不解释、不拼接任何原文，
 * 也不把它并进事件缓冲——收帧侧一旦留了第二个形制，脱敏面就要在两处守。
 */
export interface SecretsView {
  /** 房间号写进的键名（生效配置 `room.idRef`） */
  idRef: string;
  /** SESSDATA 挂在哪条通道凭据下（生效配置 `room.codeRef`，非用户填写） */
  sessdataRef: string;
  /** 三态读数（形制外原样留着，由面板按「读不出」处理，不回显、不夹回三档之一） */
  room: string;
  sessdata: string;
  /**
   * 官方通道凭据的**条目名**（`secrets.credentials.<credentialRef>`）。它不是秘密——运营要靠它
   * 核对「界面写的到底是哪条凭据 / 手填 appId 的那一条是不是同一句」，因此原样外显。
   */
  credentialRef: string;
  /** 同 `room` / `sessdata` 的三态读数，落在 `credentials.<ref>` 的对应键上 */
  accessKey: string;
  accessSecret: string;
  authCode: string;
  /**
   * app_id 只有三态、**没有** `set(len=N)`：它是数字，而 `maskSecret` 对非字符串恒念 placeholder，
   * 拿它报 app_id 会把「填对了」显示成「没填」（Go 侧 `transport.parseAppID` 自判）。
   */
  appId: string;
  /** true = 值已在盘上但本进程还没用上（要重启网关）；区别于失败 */
  reloadRequired: boolean;
  /** 仅本次 secrets.set 被拒时出现 */
  reasonCode?: string;
  issues?: { path: string; message: string }[];
  receivedTs: number;
}

/**
 * `config.state` 的一条字段级问题。`path` / `message` 必有；`code` 是**帧面**逐条给的服务端拒收码
 * （DEC-118 起由 `configIssueObjects` 投影），没有码值时整个键缺席——见 `configIssuesFrom`。
 */
export interface ConfigIssue {
  path: string;
  message: string;
  code?: string;
}

/**
 * 最近一次 `config.state` 的读数（DEC-92 S3）。
 *
 * 键集与顺序照 Go 的 `internal/hub/inbound.go` → `configPayloadFrom`：
 * `rev, ok, saved, unset, issues, applied, restartSource, restartSections, overrides, seed, effective`，
 * 失败那一次多一枚 `reasonCode` 且 `ok` 由服务端强制为 `false`。这里刻意不校验、不补默认值到
 * 「看起来完整」：缺键留空数组 / 空对象，面板念得出「这一帧没给」比替它编一个值诚实。
 *
 * 两处形制要点（都来自读码而不是设计稿）：
 *  - `seed` / `effective` 是**点分键的平铺映射**（Go 的 `Object.Set("a.b", v)` 不拆段），
 *    且**只包含被本机覆盖的键**——未覆盖的键在这一帧里根本没有；
 *  - `unset` 的每一项只有 `{path, status}`，`status` 取 `removed | absent`。
 */
export interface ConfigStateView {
  rev: number;
  /** 带着 `reasonCode` 的回执里必为 false（服务端 `configPayloadFrom` 的强制项） */
  ok: boolean;
  /** 这一帧写进本机覆盖的键路径 */
  saved: string[];
  unset: { path: string; status: string }[];
  /** 逐条 `{path, message}`，`code` 只在服务端给了码值时出现（DEC-118；缺席即整个键缺席，不补默认） */
  issues: ConfigIssue[];
  /** 热改表接住并已生效的键路径 */
  applied: string[];
  /** 改了数据源相关的键：要重连才用上新值 */
  restartSource: boolean;
  /** 需要重启网关才生效的段名（首段，去重） */
  restartSections: string[];
  /** 被本机覆盖的键路径全集（点分，文档序；`secrets` 段不上线） */
  overrides: string[];
  seed: Record<string, unknown>;
  effective: Record<string, unknown>;
  /** 仅本次 config.save 被拒时出现 */
  reasonCode?: string;
  receivedTs: number;
}

/**
 * 最近一次 `link.status` 的链路读数（网关 `hub.PublishStatus` 的形制：顶层 `degraded` /
 * `reasonCode` + 内层 `status{kind,state,sinceTs,lastEventTs}`，DEC-94）。
 *
 * 为什么这份内存态要留它而不是只计数：`config.apply` **没有回执帧也没有广播**
 * （`internal/hub/inbound.go:176-213` 只动计数），而改 `source.active` / `source.seed` 会让
 * 网关重启数据源（`internal/transport/server.go:616-623`）→ 源发布状态 → 这条广播到达。于是它是
 * 「通道切换真生效」在本机层唯一看得见的证据；不留，数据源页就只能显示乐观回显。
 */
export interface LinkStatusView {
  degraded: boolean;
  reasonCode: string | null;
  /** 链路来源的通道名（`stub` / `open` / `enhancer`）；缺字段为空串，不冒充三档之一 */
  kind: string;
  state: string;
  sinceTs: number | null;
  /** 本机收到的时刻（不是网关的发送时刻：跨机钟不可比） */
  receivedTs: number;
}

export interface OpsCounters {
  frames: number;
  snapshots: number;
  events: number;
  /** 丢弃的最旧条目数（窗口溢出，与网关侧的缓冲丢弃分列） */
  dropped: number;
  rundownStates: number;
  storageStates: number;
  /** 收到的 `secrets.state` 回执数（只数回执，不代表写盘成功——被拒那次同样计） */
  secretsStates: number;
  /** 收到的 `config.state` 数（握手补发与保存回执都算；0 且快照已到 = 载体没有这条通道） */
  configStates: number;
  linkStatuses: number;
  sessionEnds: number;
  /** 已接受但本机这层没动作的帧（config.apply 的回显由 T-2.4 消费） */
  unhandled: number;
  phase: LinkState;
}

/** 事件缓冲窗口的当前生效读数（面板要点名「被夹钳过」的，不只是数字） */
export interface OpsWindowState {
  /** 生效上界（节点数） */
  limit: number;
  /** 这个数从哪来：调用方显式 `window` > 快照配置 > 兜底默认 */
  source: "option" | "config" | "default";
  /**
   * 配置里的**原样**读数（既没取整也没夹钳）；尚未收到带值的配置为 null。
   * 刻意不 floor：`clamped` 的口径是「生效上界 ≠ 配置读数」。先 floor 再比会让 250.7 这类非整数
   * 既不标 clamped、又把 250 冒充成配置值——面板那格「快照配置 feed.opsBuffer = …」就成了谎话。
   */
  configured: number | null;
  /** 生效上界与 `configured` 不一致（越界被夹回、或非整数被取整）→ true，面板必须点名，不能静默吞掉配错 */
  clamped: boolean;
}

export interface OpsCollector {
  applyEnvelope(envelope: Envelope): void;
  setPhase(phase: LinkState): void;
  metrics(): MetricMap;
  events(): OpsEventRecord[];
  extensions(): SnapshotExtensions | null;
  rundown(): RundownView | null;
  storage(): StorageView | null;
  secrets(): SecretsView | null;
  config(): ConfigStateView | null;
  linkStatus(): LinkStatusView | null;
  counters(): OpsCounters;
  windowState(): OpsWindowState;
  subscribe(listener: () => void): () => void;
}

export interface OpsCollectorOptions {
  /** 本地时钟：测试注入 */
  now?: () => number;
  /**
   * 事件缓冲上界。缺省 → 先取 `OPS_EVENT_WINDOW`，收到带 `config.feed.opsBuffer` 的快照后
   * 采纳配置值（夹钳区间内）。**显式传值即钉死**：配置不再改写它——这一位是给测试与宿主的
   * 口径，不是远端可调项，所以它不过夹钳（过夹钳反而会让 `window: 3` 这类夹具读不出溢出）。
   */
  window?: number;
}

/**
 * 控制类帧型（与 `CONTROL_TYPES` 同族；这里只用来分轨，不做二次校验）。
 *
 * `config.state` 列在这里不是为了「归入未消费」——上面有它自己的分支并提前 return——而是为了让这份
 * 名单仍是入站控制帧的完整普查：万一上面的分支被挪走，它也该进 `unhandled` 而不是掉进下面的事件
 * 分支被画成一行事件（DEC-92 S3）。
 */
const CONTROL_FRAME_TYPES: readonly string[] = Object.freeze([
  "session.hello",
  "session.snapshot",
  "session.end",
  "link.status",
  "config.apply",
  "config.state",
  "action.pin",
  "rundown.save",
  "rundown.state",
  "filter.append",
  "storage.save",
  "storage.state",
  "secrets.state",
]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function numericOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 一条字符串字段：缺项 / 非字符串一律给空串（外部数据不担保形状，也不替它编一个值） */
function textOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 回执里的字段级问题清单（`secrets.state` 用）。
 *
 * `storage.state` 那一份本来就在原分支里内联，刻意不动它——重构那份分发会把「哪一帧改了哪一段」
 * 这件事混进本批的写面改动里。`config.state` 走下面的 `configIssuesFrom`：只有那一帧在投影逐条码。
 * 没有 `path` 的条目当噪声丢掉：面板要指得出「哪一格有问题」，指不出的条目不如不显示。
 */
function issuesFrom(value: unknown): { path: string; message: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const rec = asRecord(item);
    const path = textOrEmpty(rec["path"]);
    if (path === "") return [];
    return [{ path, message: textOrEmpty(rec["message"]) }];
  });
}

/**
 * `config.state` 那一份字段级问题清单：与 `issuesFrom` 同一条噪声纪律（没有 `path` 的条目丢掉），
 * 但**多读一枚帧面码** `code`。
 *
 * 这枚键的形制（DEC-118，`internal/hub/inbound.go` 的 `configIssueObjects`：两键之后追加第三枚，
 * 键序 `path, message, code`，其余三帧仍是两键）：
 *  - 只有码值是非空字符串时那一枚才上线，否则该条**整个键缺席**——两侧同一条纪律，这里不补空串；
 *  - 也不拿契约内部的 `Issue.Code` 冒充：界面（`config.ts` 的 `configIssueText`）只在帧面真给了
 *    它时才念码值，念出来的永远是这帧带来的原文。
 */
function configIssuesFrom(value: unknown): ConfigIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const rec = asRecord(item);
    const path = textOrEmpty(rec["path"]);
    if (path === "") return [];
    const code = rec["code"];
    return [
      {
        path,
        message: textOrEmpty(rec["message"]),
        ...(typeof code === "string" && code !== "" ? { code } : {}),
      },
    ];
  });
}

/**
 * 一串键路径（`saved` / `applied` / `restartSections` / `overrides` 用；`config.state` 的形制）。
 * 非字符串元素整条丢掉而不是替它编一个名字——面板要指得出「哪一枚键」，指不出的条目不如不显示。
 * 顺序原样保留：Go 侧给的就是文档序 / 被点名次序，界面上「先改的先念」靠它。
 */
function pathsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** `seed` / `effective`：点分键的平铺映射，值原样留着（渲染时才判类型，缺项给空对象） */
function flatMapFrom(value: unknown): Record<string, unknown> {
  return Array.isArray(value) ? {} : asRecord(value);
}

/** `unset` 的每一项只认 `{path, status}`；`status` 上线是 `removed | absent` */
function unsetFrom(value: unknown): { path: string; status: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const rec = asRecord(item);
    const path = textOrEmpty(rec["path"]);
    if (path === "") return [];
    return [{ path, status: textOrEmpty(rec["status"]) }];
  });
}

/**
 * 从快照的 `config` 投影里取 `feed.opsBuffer`（`runtime-config.ts` 的 sanitize 会把这两层带上）。
 * 形状一律不担保：config 是外部数据，缺项 / 非数值 / NaN 都当「这条快照没给口径」，维持现值。
 */
function configuredOpsBuffer(config: unknown): number | undefined {
  const feed = asRecord(config)["feed"];
  const value = asRecord(feed)["opsBuffer"];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * 一条 `link.status` 载荷 → 链路读数。载荷一律现校：网关的 `PublishStatus` 会带 `status` 内层，
 * 但旧夹具与第三方实现可能只给顶层两键，缺项按「这条帧没给」处理而不是猜一个通道。
 */
function linkStatusViewFrom(payload: Record<string, unknown>, at: number): LinkStatusView {
  const status = asRecord(payload["status"]);
  const reason = payload["reasonCode"] ?? status["reasonCode"];
  const since = status["sinceTs"];
  return {
    degraded: payload["degraded"] === true || status["degraded"] === true,
    reasonCode: typeof reason === "string" ? reason : null,
    kind: typeof status["kind"] === "string" ? status["kind"] : "",
    state: typeof status["state"] === "string" ? status["state"] : "",
    sinceTs: typeof since === "number" && Number.isFinite(since) ? since : null,
    receivedTs: at,
  };
}

/**
 * 造本机层的收帧器。与上屏 `createStore()` 各一份实例：两条连接、两份状态（DEC-21）。
 * 载荷一律现校——链路给的是外部数据，坏帧在 `classifyEnvelope` 之前已被丢掉，
 * 但类型正确而内容奇怪的帧（`events` 不是数组）仍要在这里挡住，否则面板拿到就炸。
 */
export function createOpsCollector(opts: OpsCollectorOptions = {}): OpsCollector {
  const now = opts.now ?? (() => Date.now());
  /** 调用方显式口径（测试 / 宿主）：给了就钉死，配置值不再改写；非有限数当没给 */
  const explicit =
    typeof opts.window === "number" && Number.isFinite(opts.window)
      ? Math.max(1, Math.floor(opts.window))
      : null;
  let win: OpsWindowState =
    explicit === null
      ? { limit: OPS_EVENT_WINDOW, source: "default", configured: null, clamped: false }
      : { limit: explicit, source: "option", configured: null, clamped: false };
  let limit = win.limit;

  let metrics: MetricMap = emptyMetricMap();
  let events: OpsEventRecord[] = [];
  /**
   * 记录序号：单调递增，**不**从 `events.length` 推导——窗口溢出丢最旧之后长度会回缩，
   * 拿它当序号会让新条目复用到已发过的号（面板按 seq 回看时会串行）。
   * 快照对齐时以载荷的 `seq` 为基准续号，与上屏 `link/store.ts` 同一口径。
   */
  let seqCursor = 0;
  let extensions: SnapshotExtensions | null = null;
  let rundown: RundownView | null = null;
  let storage: StorageView | null = null;
  let secrets: SecretsView | null = null;
  let configState: ConfigStateView | null = null;
  let linkStatus: LinkStatusView | null = null;
  let phase: LinkState = "unconfigured";
  const counters: OpsCounters = {
    frames: 0,
    snapshots: 0,
    events: 0,
    dropped: 0,
    rundownStates: 0,
    storageStates: 0,
    secretsStates: 0,
    configStates: 0,
    linkStatuses: 0,
    sessionEnds: 0,
    unhandled: 0,
    phase,
  };
  const listeners = new Set<() => void>();

  function touch(): void {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // 面板坏 ≠ 链路坏
      }
    }
  }

  function push(record: Omit<OpsEventRecord, "seq">): void {
    seqCursor += 1;
    events = [...events, { ...record, seq: seqCursor }];
    if (events.length > limit) {
      const overflow = events.length - limit;
      events = events.slice(overflow);
      counters.dropped += overflow;
    }
  }

  /**
   * 采纳快照带来的 `feed.opsBuffer`。显式 `window` 优先（那是调用方的口径，不是远端可调项）；
   * 配置值过夹钳。不一致不抛也不静默——原样读数与 `clamped` 留在 `windowState()` 里，
   * 面板要点名「配置值未原样生效，按 N 生效（配置写的是 M）」。
   *
   * 可达性要点名（别把这条读成远端可调）：走网关那条链时值恒为区间内整数——
   * `packages/shared/src/config.ts` 把 `feed.opsBuffer` 声明成 `kind:"integer"` 且带 min/max，
   * 非法值在校验期就被拒（`internal/contract/config.go` 的 `ValidateOverlayConfig`），
   * 装载进 `invalid` 态时整份配置都不生效（`internal/runtimecfg/bootstrap.go`）；
   * 所以 `clamped:true` 实际只在伪造 / 第三方实现的快照里可达，这一层是纵深防御，
   * 但既然界面会念它，念的就必须是配置真写过的数（取整只发生在生效上界一侧）。
   *
   * 这里只换 `limit`，不另写一段裁剪：快照分支本来就用新上界整段重载 `events`，
   * 缩窗在同一条快照内生效（`config.apply` 的热改不在本棒——那条回显仍归 T-2.4 消费）。
   */
  function adoptWindowFromConfig(config: unknown): void {
    if (win.source === "option") return;
    const raw = configuredOpsBuffer(config);
    if (raw === undefined) return;
    // 节点数必须是整数，取整落在生效值一侧；configured 保持原样，clamped 即「两者不一致」
    const next = Math.min(OPS_WINDOW_MAX, Math.max(OPS_WINDOW_MIN, Math.floor(raw)));
    win = { limit: next, source: "config", configured: raw, clamped: next !== raw };
    limit = next;
  }

  return {
    applyEnvelope(envelope) {
      counters.frames += 1;
      const payload = asRecord(envelope.payload);
      const ts = typeof envelope.ts === "number" ? envelope.ts : now();

      if (envelope.type === "session.snapshot") {
        counters.snapshots += 1;
        // 窗口口径先于事件装载：本条快照带来的历史要按即将生效的上界裁，而不是先装再等下条帧
        adoptWindowFromConfig(payload["config"]);
        const raw = payload["metrics"];
        metrics = { ...emptyMetricMap(), ...(raw && typeof raw === "object" ? raw : {}) };
        const list = payload["events"];
        const incoming = Array.isArray(list) ? (list as Normalized[]) : [];
        // 序号基准取快照自带的 seq：重连对齐后本机续号才不会与历史条目重复
        const from = typeof payload["seq"] === "number" ? payload["seq"] : 0;
        events = incoming.map((event, i) => ({
          seq: from + i + 1,
          type: event.t,
          ts,
          event,
          payload: event as unknown as Record<string, unknown>,
        }));
        seqCursor = from + incoming.length;
        if (events.length > limit) {
          counters.dropped += events.length - limit;
          events = events.slice(events.length - limit);
        }
        extensions = {
          config: payload["config"],
          link: payload["link"],
          session: payload["session"],
        };
        touch();
        return;
      }

      if (envelope.type === "rundown.state") {
        counters.rundownStates += 1;
        const items = Array.isArray(payload["items"]) ? (payload["items"] as RundownItem[]) : [];
        const reason = payload["reasonCode"];
        rundown = {
          rev: typeof payload["rev"] === "number" ? payload["rev"] : 0,
          items,
          savedTs: typeof payload["savedTs"] === "number" ? payload["savedTs"] : null,
          ...(typeof reason === "string" ? { reasonCode: reason } : {}),
          receivedTs: now(),
        };
        touch();
        return;
      }

      if (envelope.type === "storage.state") {
        counters.storageStates += 1;
        const rawStorage = asRecord(payload["storage"]);
        const issuesRaw = payload["issues"];
        const issues = Array.isArray(issuesRaw)
          ? issuesRaw.flatMap((item) => {
              const rec = asRecord(item);
              const issuePath = typeof rec["path"] === "string" ? rec["path"] : "";
              if (issuePath === "") return [];
              return [
                {
                  path: issuePath,
                  message: typeof rec["message"] === "string" ? rec["message"] : "",
                },
              ];
            })
          : [];
        const reason = payload["reasonCode"];
        const storageReason = rawStorage["reasonCode"];
        const lastErr = rawStorage["lastErrorCode"];
        storage = {
          enabled: payload["enabled"] === true,
          restartRequired: payload["restartRequired"] === true,
          storage: {
            enabled: rawStorage["enabled"] === true,
            state: typeof rawStorage["state"] === "string" ? rawStorage["state"] : "unknown",
            driver: typeof rawStorage["driver"] === "string" ? rawStorage["driver"] : "",
            reasonCode: typeof storageReason === "string" ? storageReason : null,
            written: numericOrZero(rawStorage["written"]),
            dropped: numericOrZero(rawStorage["dropped"]),
            writeErrors: numericOrZero(rawStorage["writeErrors"]),
            lastErrorCode: typeof lastErr === "string" ? lastErr : null,
            lastWriteTs:
              typeof rawStorage["lastWriteTs"] === "number" &&
              Number.isFinite(rawStorage["lastWriteTs"])
                ? rawStorage["lastWriteTs"]
                : null,
            schemaVersion: numericOrZero(rawStorage["schemaVersion"]),
          },
          ...(typeof reason === "string" && reason !== "" ? { reasonCode: reason } : {}),
          ...(issues.length > 0 ? { issues } : {}),
          receivedTs: now(),
        };
        touch();
        return;
      }

      /**
       * `secrets.state`：本机凭据的三态脱敏回执（DEC-95 卡 A / DEC-96 C1）。
       * 形制照 `storage.state` 那一条：单播、留最近一份、被拒时带 `reasonCode` + `issues`。
       * 这里只投影 `maskSecret` 三态与**键名**，任何原文都不进这份内存态，也不进事件缓冲
       * （不 early-return 的话它会落到下面的事件分支，把凭据读数画成一行弹幕）。
       */
      if (envelope.type === "secrets.state") {
        counters.secretsStates += 1;
        const issues = issuesFrom(payload["issues"]);
        const reason = payload["reasonCode"];
        secrets = {
          idRef: textOrEmpty(payload["idRef"]),
          sessdataRef: textOrEmpty(payload["sessdataRef"]),
          room: textOrEmpty(payload["room"]),
          sessdata: textOrEmpty(payload["sessdata"]),
          // 官方通道四条腿同一条凭据：条目名原样投影，三态读数按 maskSecret 形制投影，
          // appId 只出三态。缺键一律落空串（面板按「读不出」处理，不夹回某一档）。
          credentialRef: textOrEmpty(payload["credentialRef"]),
          accessKey: textOrEmpty(payload["accessKey"]),
          accessSecret: textOrEmpty(payload["accessSecret"]),
          authCode: textOrEmpty(payload["authCode"]),
          appId: textOrEmpty(payload["appId"]),
          reloadRequired: payload["reloadRequired"] === true,
          ...(typeof reason === "string" && reason !== "" ? { reasonCode: reason } : {}),
          ...(issues.length > 0 ? { issues } : {}),
          receivedTs: now(),
        };
        touch();
        return;
      }

      /**
       * `config.state`：参数配置页的回执与握手补发（DEC-92 S3）。
       * 形制照 `storage.state` / `secrets.state` 那两条：单播、留最近一份、被拒时带 `reasonCode`。
       * 键集与顺序照 Go 的 `configPayloadFrom`，这里一律**原样投影**：不补默认、不合并成「看起来
       * 成功」的一帧——尤其 `ok` 不重算（服务端在带 `reasonCode` 时已强制它为 false，见
       * `internal/hub/inbound.go` 与 `internal/hub/config_save_test.go` 的锁）。
       *
       * 为什么这一份必须留到最后一次而不是只计数：`config.save` 没有别的下行证据——`session.snapshot`
       * 的 `config` 投影只含 `source / thresholds / audio / feed` 四段（`runtimecfg.EffectiveView`），
       * 本页那些 `room.* / persist.* / layout.* / transport.*` 行在里面根本没有对应字段。不留这帧，
       * 参数配置页就只能显示「发出去了」，连「服务端点名了哪一格」都念不出来。
       *
       * 不 early-return 的代价要点名：这枚 type 不在 `EVENT_TYPES` 里，落到下面的事件分支会被
       * 当普通事件进缓冲（面板于是画出一行不存在的「事件」），所以这里必须 `return`。
       */
      if (envelope.type === "config.state") {
        counters.configStates += 1;
        const reason = payload["reasonCode"];
        configState = {
          rev: numericOrZero(payload["rev"]),
          ok: payload["ok"] === true,
          saved: pathsFrom(payload["saved"]),
          unset: unsetFrom(payload["unset"]),
          issues: configIssuesFrom(payload["issues"]),
          applied: pathsFrom(payload["applied"]),
          restartSource: payload["restartSource"] === true,
          restartSections: pathsFrom(payload["restartSections"]),
          overrides: pathsFrom(payload["overrides"]),
          seed: flatMapFrom(payload["seed"]),
          effective: flatMapFrom(payload["effective"]),
          ...(typeof reason === "string" && reason !== "" ? { reasonCode: reason } : {}),
          receivedTs: now(),
        };
        touch();
        return;
      }

      if (envelope.type === "link.status") {
        counters.linkStatuses += 1;
        linkStatus = linkStatusViewFrom(payload, now());
        touch();
        return;
      }

      if (envelope.type === "session.end") {
        counters.sessionEnds += 1;
        events = [];
        rundown = null;
        touch();
        return;
      }

      if (CONTROL_FRAME_TYPES.includes(envelope.type)) {
        counters.unhandled += 1;
        touch();
        return;
      }

      // 其余是 EVENT_TYPES：本机层全量入缓冲（REQ-16），指标按共享谓词推进
      counters.events += 1;
      const event = { t: envelope.type, ...payload } as Normalized;
      metrics = applyEventToMetrics(metrics, event);
      push({ type: envelope.type, ts, event, payload });
      touch();
    },
    setPhase(next) {
      phase = next;
      counters.phase = next;
      touch();
    },
    metrics() {
      return { ...metrics };
    },
    events() {
      return [...events];
    },
    extensions() {
      return extensions;
    },
    rundown() {
      return rundown === null ? null : { ...rundown };
    },
    storage() {
      if (storage === null) return null;
      return {
        ...storage,
        storage: { ...storage.storage },
        ...(storage.issues ? { issues: storage.issues.map((issue) => ({ ...issue })) } : {}),
      };
    },
    secrets() {
      if (secrets === null) return null;
      return {
        ...secrets,
        ...(secrets.issues ? { issues: secrets.issues.map((issue) => ({ ...issue })) } : {}),
      };
    },
    config() {
      if (configState === null) return null;
      return {
        ...configState,
        saved: [...configState.saved],
        unset: configState.unset.map((item) => ({ ...item })),
        issues: configState.issues.map((item) => ({ ...item })),
        applied: [...configState.applied],
        restartSections: [...configState.restartSections],
        overrides: [...configState.overrides],
        seed: { ...configState.seed },
        effective: { ...configState.effective },
      };
    },
    linkStatus() {
      return linkStatus === null ? null : { ...linkStatus };
    },
    counters() {
      return { ...counters };
    },
    windowState() {
      return { ...win };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

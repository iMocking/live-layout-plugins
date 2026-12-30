/**
 * 网关运行态（DDD 分层批自 `apps/gateway/src/server.ts` 拆出；判据出处随原文件：
 * T-1.2 / docs/02 §2、§3.1、§3.4 / DEC-18 / DEC-21 / DEC-26 / REQ-11 / REQ-12 / REQ-21 / REQ-24 / REQ-25 / REQ-27）
 *
 * 这一层只回答一件事：**一次 `startGateway()` 之后，进程里那份可变的「现在生效的是什么」**。
 * 它不知道 socket、不知道路由、不知道端口怎么来的——所以 `node:*` / `ws` / `yaml` 一枚都不许出现
 * （`scripts/lint.mjs` 的 `gateway-ddd-layers` 在守这条）。
 *
 * 三条从 `server.ts` 原样搬来的不变量仍然由这份状态承载：
 *   1. **出口只有一份事实**（REQ-25）：事件由 `Hub` 同一份环形缓冲广播给所有连接，
 *     overlay 与 ops 的差异只在渲染层，不在传输层——所以 `hub` 挂在状态上而不是挂在某个面里；
 *   2. **底稿与投影同批换**（DEC-85）：`adoptConfigDoc()` 是唯一允许换 `configDoc` 的入口；
 *   3. **不抛**（REQ-27）：状态的构造与改写都不做任何会失败的 IO，读盘全在调用方
 *     （装配层 `interfaces/gateway/gateway.ts` 与用例层 `gateway-services.ts`）。
 *
 * `effective` / `filter` / `themeState` / `bootstrap` 都是**字段**而不是闭包里的 `let`：
 * 拆成三份文件后，用例与两个门面要读写同一份值，靠闭包已经传不动了（DEC-109）。
 */
import {
  DEFAULT_THEME_CONFIG,
  resolveTheme,
  toThemeConfig,
  type ConfigIssue,
  type SourceKind,
} from "@soforge/live-layout-shared/server";
import { Hub } from "../session/hub.js";
import type { HubClient, InboundApi, InboundOutcome, InboundThemeState } from "../session/hub.js";
import { SourceRegistry } from "../source/sources.js";
import { loadFilterList } from "../../domain/config/runtime-config.js";
import type { EffectiveRuntime, FilterLoadResult } from "../../domain/config/runtime-config.js";
import { configWriteOrigins } from "../../domain/policy/loopback.js";
import type { Bootstrap } from "../../infrastructure/config/bootstrap.js";
import { openliveCredential } from "../../infrastructure/config/openlive-credentials.js";
import { GatewayLogger } from "../../infrastructure/observability/logging.js";
import type { GatewayPaths } from "../../infrastructure/config/paths.js";
import {
  disabledStorageStatus,
  type EventStore,
  type StorageStatus,
} from "../../infrastructure/persistence/eventstore.js";
import type { Scheduler } from "../../infrastructure/source/stub-source.js";
import type { GatewaySource } from "../source/sources.js";

export const DEFAULT_HEARTBEAT_MS = 20_000;
export const DEFAULT_PONG_TIMEOUT_MS = 10_000;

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
  /**
   * 事件落库的旁路存储（DEC-88 / DEC-111）。**缺省即不接**：`persist.enabled=false` 时
   * 组合根（`main.ts`）根本不调 `EventStore` 的构造，因此不会建 `data/` 目录、不会开文件；
   * 状态面与 `/api/*` 在没接的时候走 `disabledStorageStatus()` 同形制快照。
   *
   * 挂在 options 而不是在装配层自建，是为了让「接不接库」这个判定留在**组合根**：
   * 用例层与门面只消费这份引用，于是 `restartSource` 的轮换、`attachSource` 的入队
   * 都能在没有库的进程里照常跑（DEC-88 的失败隔离要求的正是这个形状）。
   */
  store?: EventStore | null;
}

/** `reloadConfigFromDisk()` 成功重读时的结果（`changed` 只给契约路径名，不给值 —— REQ-34） */
export interface ConfigReloadResult {
  ok: true;
  changed: string[];
  restartSource: boolean;
  /** 收到补发快照的连接数（`session.snapshot`，主题变了再补一条 `theme.state`） */
  clientsNotified: number;
  detail: string;
}

/** 在盘配置不可用时的结果：旧的生效值 / 名单 / 主题 / 底稿全部原样保留 */
export interface UnavailableReloadResult {
  ok: false;
  reasonCode: "invalid";
  changed: [];
  restartSource: false;
  clientsNotified: 0;
  detail: string;
  issues: ConfigIssue[];
}

/**
 * 连接集合在 application 层只以这份**视图**出现：帧面（`interfaces/ws`）持有 socket，
 * 用例层只要「现在几条连接」与「给没断开的连接逐个补发」。拆层时特意做成这个形状，
 * 免得 `ws` 的类型顺着 `ClientRecord` 漏进内层（`gateway-ddd-layers` 会判红）。
 */
export interface ClientRegistry {
  count(): number;
  /** 逐条把**尚未关闭**的连接交给回调（配置热重读补发快照的唯一入口） */
  eachOpen(visit: (client: HubClient) => void): void;
}

/** 去掉只读声明的内部构造视图（仅 `createGatewayContext` 用，见那里的两步构造注释） */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** 一次运行期网关的全部可变状态；字段语义与退役前的 `server.ts` 闭包变量逐一对应 */
export interface GatewayContext {
  readonly options: GatewayServerOptions;
  readonly paths: GatewayPaths;
  readonly logger: GatewayLogger;
  readonly now: () => number;
  readonly scheduler: Scheduler;
  readonly heartbeatMs: number;
  readonly pongTimeoutMs: number;
  readonly hub: Hub;
  readonly registry: SourceRegistry;
  readonly clients: ClientRegistry;
  /** 绑定判定给出的落点（`listen()` 之前）；`listen()` 后的实际端口只写进 `served`，两份并列是现状 */
  readonly bound: { host: string; port: number };
  /** 两个基址（`wsUrl` **不含** `WS_PATH`；拼法差异由 `interfaces/http/routes.ts` 与 `main.ts` 的横幅注释守着） */
  readonly urls: { wsUrl: string; statusUrl: string };
  /** 由 `paths.rundownFile` / `paths.configLocalFile` 两处派生值给出，不接受请求体给路径 */
  readonly startedAt: number;
  /** 落库旁路的引用（`options.store` 的定形；没接库时恒为 null，调用方因此不必判空两次） */
  readonly store: EventStore | null;

  /** 装载结果；`reloadConfigFromDisk()` 会让它跟着在盘文件换值（DEC-108 补充轮） */
  bootstrap: Bootstrap;
  effective: EffectiveRuntime;
  filter: FilterLoadResult;
  /** 主题与名单写入时的配置底稿（DEC-61～DEC-64 / DEC-85） */
  configDoc?: Record<string, unknown>;
  themeState: InboundThemeState;

  /** 来源白名单要用**实际**端口算网关自己的源，所以 `listen()` 之后还要校正一次 */
  readonly served: { host: string; port: number };
  /** 由 `createInboundApi()` 接上（`hub.handleInbound` 的每一帧都要拿到同一份用例实现） */
  inboundApi: InboundApi;

  /* 心跳与生命周期的读数（原 `server.ts` 里的 `let`，逐一对应） */
  lastBeatTs: number | null;
  terminatedStale: number;
  closed: boolean;
  detach: (() => void) | null;
}

export interface GatewayContextInput {
  options: GatewayServerOptions;
  paths: GatewayPaths;
  logger: GatewayLogger;
  now: () => number;
  scheduler: Scheduler;
  bootstrap: Bootstrap;
  effective: EffectiveRuntime;
  /** 绑定判定后的落点（`evaluateBind()` 的产物，可能已按 `--loose-port` 顺延） */
  bound: { host: string; port: number };
  /** 两个基址，由装配层拼（路由字面量在 `interfaces/http/routes.ts`，application 层不引它） */
  urls: { wsUrl: string; statusUrl: string };
  configDoc?: Record<string, unknown>;
  clients: ClientRegistry;
}

/* ---------------- 配置底稿与投影 ---------------- */

/**
 * 取合并后配置里的 `filter.rules` 正文；缺键 / 非字符串一律按空串。
 * 与 Go 的 `filterRulesOf(config *contract.Object)`（internal/transport/server.go:1761）同形制。
 */
export function rulesOf(config: unknown): string {
  const isMap = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isMap(config)) return "";
  const branch = config["filter"];
  return isMap(branch) && typeof branch["rules"] === "string" ? branch["rules"] : "";
}

/**
 * 换掉配置底稿，并同批同步 `effective.filterRules`（外显副本）。
 *
 * `reloadFilter` 区分两种换法：名单重读（`config.apply` 的 `filter.reload`、`filter.append`
 * 写盘后）要现算一份 `FilterLoadResult`；主题写盘只换底稿——名单正文没被触碰，重读一次只会
 * 白付装载代价并把 `loadedTs` 推后（`/status` 的名单时间因此变得不可解释）。
 */
export function adoptConfigDoc(
  ctx: GatewayContext,
  config: Record<string, unknown>,
  reloadFilter: boolean,
): void {
  ctx.configDoc = structuredClone(config);
  const rules = rulesOf(ctx.configDoc);
  ctx.effective = { ...ctx.effective, filterRules: rules };
  if (reloadFilter) ctx.filter = loadFilterList(rules, { now: ctx.now });
}

/**
 * `theme.state` 的下行载荷。形制与 `application/session/hub.ts` 握手补发那一处一致（`rev` + `theme`，
 * `config` 只在有值时给），免得同一帧在两条通路上有两种键集合。
 */
export function themeStatePayload(ctx: GatewayContext): Record<string, unknown> {
  const state = ctx.themeState;
  const payload: Record<string, unknown> = { rev: state.rev, theme: state.theme };
  if (state.config !== undefined) payload.config = state.config;
  return payload;
}

/* ---------------- 数据源读数（三个门面共用的取值函数） ---------------- */

export function currentSource(ctx: GatewayContext): GatewaySource {
  return ctx.registry.current();
}

export function currentSourceStatus(ctx: GatewayContext) {
  return currentSource(ctx).lastStatus();
}

export function currentSourceMetrics(ctx: GatewayContext) {
  return currentSource(ctx).snapshot();
}

/**
 * `/status.storage`、`storage.state` 与就绪闸门**共用的同一份**落库快照。
 *
 * 未接库（`persist.enabled=false`，组合根因此不调构造）与「接了但配置关闭」在这里同形制，
 * 与 Go 的 `disabledStorageStatus()` 一致——状态面的消费方不需要区分这两件事（DEC-111 §5.8）。
 * 本函数从 `interfaces/http/events-api.ts` 移到内层，是因为 DEC-112 的 `storage.save` 回执
 * 也要念同一份快照：留在 HTTP 门面里会让用例层反向引外层（DEC-109 的矩阵判红），
 * 各写一份则会让「界面显示的落库状态」与「`/status` 的落库状态」不同源。
 */
export function storageStatus(ctx: GatewayContext): StorageStatus {
  const store = ctx.store;
  if (store) {
    const status = store.status();
    if (status) return status;
  }
  return disabledStorageStatus();
}

/**
 * 配置面 `persist.enabled` 的**目标值**（不是「库里已写入」）：读 `configDoc`，
 * 对位 Go `inboundAPI.StorageState` 里 `s.configDoc.Get("persist").Get("enabled")` 那一读。
 * 非布尔（字符串 `"true"` / null / 缺键）一律按 false —— 装载侧不会给出这种值，
 * 但本机覆盖层是用户手写的，`configDoc` 缺段时宁可报「没开」也不能报「开了」。
 */
export function persistEnabledTarget(ctx: GatewayContext): boolean {
  const persist = ctx.configDoc?.["persist"];
  if (typeof persist !== "object" || persist === null || Array.isArray(persist)) return false;
  return (persist as Record<string, unknown>)["enabled"] === true;
}

/**
 * 装配运行态：建 `SourceRegistry` 与 `Hub`，并把「生效值 / 名单 / 主题」的初值一次给定。
 *
 * `hub` 的四个取值回调全部延迟到调用时读 `ctx`——这是原来那两个闭包参数的等价形制，
 * 也是 `reloadConfigFromDisk()` 能让界面与状态端点同时换值的原因（`served` 用盒子而不
 * 是 const，是为了让 `hub` 在 `listen()` 之前就能拿到可延迟求值的取值函数，TDZ 会让
 * const 版本在构造期炸掉）。
 */
export function createGatewayContext(input: GatewayContextInput): GatewayContext {
  const { options, paths, logger, now, scheduler, bootstrap, effective, bound, urls, configDoc } =
    input;
  /**
   * `hub` 与 `registry` 的构造参数要**反向引用 ctx**（`getEffective: () => ctx.effective`），
   * 所以这份状态只能两步建好。只读性靠 `GatewayContext` 对外声明的 `readonly` 守住，
   * 内部这段临时可写视图不外泄。
   */
  const ctx = {
    options,
    paths,
    logger,
    now,
    scheduler,
    heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    pongTimeoutMs: options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS,
    clients: input.clients,
    bound,
    urls,
    startedAt: now(),
    bootstrap,
    effective,
    filter: loadFilterList(effective.filterRules, { now }),
    configDoc,
    themeState: {
      rev: 0,
      theme: resolveTheme(bootstrap.config?.theme),
      config: bootstrap.config?.theme
        ? toThemeConfig(bootstrap.config.theme)
        : { ...DEFAULT_THEME_CONFIG },
    },
    served: { host: bound.host, port: bound.port },
    store: options.store ?? null,
    // 占位：`startGateway()` 在建好入站用例后立刻覆盖（`hub` 的回调是延迟求值的，不会读到这份）
    inboundApi: {} as InboundApi,
    lastBeatTs: null,
    terminatedStale: 0,
    closed: false,
    detach: null,
  } as Mutable<GatewayContext>;
  ctx.registry = new SourceRegistry({
    giftCoin: effective.giftCoin,
    scheduler,
    paceScale: options.paceScale,
    note: (role, fields) => logger.debug("source.stub", `时间线步骤 ${role}`, fields),
    // 官方通道（DEC-110）：凭据读的是 `Bootstrap.secrets`（`loadBootstrap` 从 `config.local.yaml`
    // 的 secrets 段摘出来的那份，仅进程内部使用）。写成 thunk 是为了让每次 `start()` 现取一次，
    // 但**它捕获的是装配期那一份盒子**：`reloadConfigFromDisk()` 会把 `ctx.bootstrap` 换成新对象
    // （房号引用、通道、阈值随之生效），这枚 thunk 却仍指旧的——`SourceRegistry` 也在装配期构造
    // 一次，换源不会换它带的 opts。所以手改凭据后仍要重启网关，与 Go 树那条「只 LoadBootstrap
    // 一次」的既有不变量同档表现，只是成因不同（Go 是没有重读，本侧是有重读但覆盖不到这里）。
    openCredentials: () => openliveCredential(bootstrap.secrets),
    openLog: (level, msg, fields) => logger.log(level, "source.open", msg, fields),
    now,
  });
  ctx.hub = new Hub({
    now,
    logger,
    getEffective: () => ctx.effective,
    getSourceStatus: () => currentSourceStatus(ctx),
    getSourceMetrics: () => currentSourceMetrics(ctx),
    getConfigOrigins: () => configWriteOrigins(ctx.served.port, ctx.served.host),
  });
  return ctx;
}

export type { HubClient, InboundOutcome, InboundThemeState };

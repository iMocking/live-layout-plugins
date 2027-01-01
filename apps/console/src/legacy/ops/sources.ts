/**
 * DEC-91 P3 / DEC-94 / DEC-95 卡 A / DEC-105 · 「直播数据源」页（四字段热改 + 凭据真写面 + 链路只读读数）—— 纯模型 + markup，不碰 DOM
 *
 * 这一页能诚实承诺的比样机少，少的那几项全部写在页面上，理由都是网关现读而不是推测：
 *
 *  - **热改不落盘**：那四项的 `config.apply` 只动运行态，重启网关就回 `config.yaml` 的种子值。样机那枚
 *    「写盘」按钮属于 P4 的 YAML 帧面（DEC-92 同一件事），本批那四项仍没有写盘控件；页面上唯一会落盘
 *    的动作是下面凭据那一枚 `secrets.set`，它的落点与生效语义单列（见凭据段）。
 *  - **没有回执帧**：`internal/hub/inbound.go:176-213` 处理完 config.apply 只动计数——
 *    `OutcomeConfig` 在网关里没有下游消费者。于是「改了有没有生效」只能靠旁证，见 `heldPaths()`
 *    与 `outcomes()`；把「发出去了」写成「生效了」是这一页最容易犯的谎。
 *  - **切通道会重启数据源**：`internal/runtimecfg/runtimecfg.go:529-536` 把含 `source.active` /
 *    `source.seed` / `thresholds.giftCoin` 的改动标成 `RestartSource`，`internal/transport/server.go:616-623`
 *    在**当前通道是 enhancer 且两枚许可位有变化**时再多拨一次；重启后源发一条状态 →
 *    `hub.PublishStatus` 广播 `link.status`。
 *    这条广播是本机层唯一看得见的生效证据，也是 `collect.ts` 留最近一份 `link.status` 的原因。
 *    正因为按下就是重启，DEC-105 把这枚下拉换成了**三档并排的 tab 条 + 当前档说明面板**：
 *    下拉看不到另外两档、且每次切换要两次交互，而「切过去会怎样」这句话必须在按下之前就在眼前。
 *  - **enhancer 两枚开关没有任何可见回执**：既不过跨字段校验（`crossFieldIssues` 的唯一调用点在
 *    `internal/contract/config.go:541`，热改路径不经过它），也不触发重启，只能等下一次
 *    `session.snapshot` 对齐。两枚只开一枚时网关**照收不报错**，所以这一页必须自己点名（DEC-11
 *    的双开关摩擦设计在热改面上是缺位的）。
 *  - **凭据（房间号 / SESSDATA）自 DEC-95 卡 A 起是真写面**：走 `secrets.set` → `secrets.state`
 *    这一对帧，落点是网关侧生效配置给出的键名（`secrets.rooms.<room.idRef>` 与
 *    `secrets.codes.<room.codeRef>`——SESSDATA 写进的就是 codes 那一格，见
 *    `internal/transport/secretscfg.go:304-307`，消费链 `server.go:512` → `enhancer.go:361`），
 *    引用名由网关给、界面不让用户自由填（填出一个没人引用的键等于配了个死值）。
 *    `EffectiveView` 仍只投影 source / thresholds / audio / feed 四段，所以这三格靠回执而不是快照读数；
 *    `codeRef` 那一格<b>本批不给控件</b>（DEC-101 复核：页面文案仍写作「还没有消费者」，实测 codes
 *    这一格已是 SESSDATA 的落点并有消费链，缺它只影响登录态而不影响出流——文案待与 T-3.x 一并裁，见回报 D6）。
 *    本机层的分区纪律照旧：不 fetch /status、不建第二条连接（REQ-8 / AC-A-09），
 *    落点文件路径与段数那一格仍是留位说明。
 *  - **真值只在这一帧上出现一次**：输入框的值只活到 `secrets.set` 发出那一瞬，提交后控件立即清空，
 *    原文不进面板状态、不进 `collect.ts`、不进任何日志；回执只念 `missing / placeholder /
 *    set(len=N)` 三态与键名（`contract.maskSecret` 同形制，REQ-34）。
 *  - **样机链路读数里的 `available` 没有字段源**：占位源与桩源发的状态对象只有
 *    `kind/state/degraded/reasonCode/sinceTs`（`internal/source/sources.go:40-49`、
 *    `internal/source/stub_source.go:508`），`Available()` 是 Go 侧方法、不进帧。按
 *    T-2.7 诊断面的同一条规矩处理：没有字段源就不外显，点名原因，不冒充实测读数。
 *
 * 外部数据一律现校（与另外三块面板同规）：快照的 `config` / `link` 是网关侧扩展段，契约里
 * 没有这些键（DEC-35 / AC-A-52），形制变了要退化成空占位，而不是让一页面板炸掉。
 */
import { EMPTY_VALUE_PLACEHOLDER, SOURCE_KINDS, isSourceKind } from "@soforge/live-layout-shared";
import type { OpsCollector, SecretsView } from "./collect.ts";
import { clockSecondsText, escapeOpsText, readBlock } from "./dom.ts";

/** 凭据写帧型（DEC-95 卡 A）：载荷只带被填过的那一格，见 `credPlanPayload` */
export const SECRETS_SET_TYPE = "secrets.set";

/** 热改帧型（DEC-21 的写通道之一）：载荷只有一个键的 patch，见 `buildSourcePatch` 的「一控件一帧」 */
export const CONFIG_APPLY_TYPE = "config.apply";

/** 卡 A 的四个控件位（键名即 `data-lh-ops-src` 的取值，壳与接线共用这一份） */
export const SOURCE_FIELDS = Object.freeze({
  active: "active",
  seed: "seed",
  enhancerEnabled: "enhancerEnabled",
  enhancerAckRisk: "enhancerAckRisk",
} as const);
export type SourceField = keyof typeof SOURCE_FIELDS;

export const SOURCE_FIELD_LIST = Object.freeze(Object.values(SOURCE_FIELDS));

/** `data-lh-ops-src` 的取值来自 DOM，先过这道门再进模型（第四枚控件之外的名字一律不认） */
export function isSourceField(value: unknown): value is SourceField {
  return (SOURCE_FIELD_LIST as readonly string[]).includes(String(value));
}

/** 控件 → 运行态键路径（外显用；与网关 `leafTargets` 的 `path` 一侧逐字相同） */
export const SOURCE_PATHS: Readonly<Record<SourceField, string>> = Object.freeze({
  active: "source.active",
  seed: "source.seed",
  enhancerEnabled: "source.enhancer.enabled",
  enhancerAckRisk: "source.enhancer.ackRisk",
});

/** 桩源种子的契约取值区间（`internal/contract/config.go:116-122`：整数、min 0、max 1e9） */
export const SOURCE_SEED_MIN = 0;
export const SOURCE_SEED_MAX = 1e9;

/** 通道中文标签与「切过去会怎样」——后一句是这一页最该在按下之前说清的话 */
export const SOURCE_KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({
  stub: "桩数据",
  open: "官方通道",
  enhancer: "非官方增强",
});

/** 通道选择卡上的一句话说明（只描述用途，不替代下面的 SOURCE_KIND_NOTICES 完整说明） */
export const SOURCE_KIND_SHORT: Readonly<Record<string, string>> = Object.freeze({
  stub: "离线演示数据，不连网",
  open: "官方开放平台，合规优先",
  enhancer: "第三方增强协议，指标仅本机可见",
});

export const SOURCE_KIND_NOTICES: Readonly<Record<string, string>> = Object.freeze({
  stub: "本机演示流，离线可跑；发的是脚本化事件序列，不是真弹幕",
  open: "官方开放平台通道（T-3.1～T-3.6 已落码）：要本机 credentials 条目里的 access_key / access_secret / app_id，加下方「主播身份码」那一格；缺任一腿就显式停在未就绪并报理由码，不会自动改走非官方增强",
  enhancer:
    "非官方增强链路（DEC-96 已落码）：双开关同真且已填房间号才出事件，缺一即停流；观众可见层的普通弹幕来自这一路",
});

const STATE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  connected: "已连接",
  disconnected: "已断开",
  degraded: "降级",
  unconfigured: "未就绪",
});

/**
 * 链路理由码 → 运营可读文案（DEC-101）
 *
 * 这一格是「配了却没弹幕」能不能自证的关键：网关状态帧只给 `kind / state / reasonCode` 三位，
 * 裸码对运营没有信息量。键集与 Go 侧**生产者**同源，由
 * `apps/console/test/ops-reason-labels.test.mjs` 现读 `internal/enhancer`、`internal/source`
 * 与 `internal/openlive` 的码集双向对表（少一枚、多一枚、或留一枚没有生产者的死标签都会红）。
 * `open-*` 这族必须整族在册：官方通道是「显式失败、不回落 enhancer」的路线（用户裁决），
 * 界面念不出它的理由码，用户手上就只剩「没弹幕」这一句。
 */
export const SOURCE_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  /* 占位源（internal/source/sources.go 的 PlaceholderFor） */
  "source-not-ready": "该通道尚未接入本仓，占位源不发事件",
  "source-disabled": "非官方增强未启用：source.enhancer 的 enabled 与 ackRisk 需同时为 true",

  /* 桩源（internal/source/stub_source.go、timeline.go） */
  "stub-not-started": "桩源还没启动：实例已造出但未 Start，时间线未走",
  "stub-link-up": "桩源时间线在跑（发的是演示序列，不是真弹幕）",
  "stub-link-drop": "桩源进入计划内的降级窗口：这段时间不发事件",
  "stub-link-restored": "桩源已恢复：读数回到实时值",
  "stub-session-ended": "桩源演示序列已走到收尾（live-end）：这是正常结束，不是掉线",
  "stub-source-stopped": "桩源在半途被停止：时间线剩下的步骤被跳过",

  /* 非官方增强链路（internal/enhancer/enhancer.go 的 reasonCode 全集） */
  "enhancer-disabled": "双开关不同真（enabled / ackRisk 缺一）：本通道一次都不会拨号",
  "room-unconfigured": "本机没有房间号：secrets.rooms 引用缺失或仍是模板占位值",
  "enhancer-room-invalid": "房号不是十进制整数：端点解析与 AUTH 的 roomid 都做不了",
  "enhancer-connecting": "正在取 buvid / token 并拨号（过渡态，不是故障）",
  "enhancer-link-up": "已连上并在收包（AUTH 回执已到）",
  "enhancer-buvid-unavailable": "buvid3 取不到（指纹接口失败）：链路继续跑，但部分请求可能被风控",
  "enhancer-token-denied": "取 token 的三级降级链跑完仍失败（含 -352）：按可重试的降级处理",
  "enhancer-dial-failed": "所有候选端点都没握上手（TCP / TLS / HTTP 升级层失败）",
  "enhancer-auth-rejected": "AUTH 已发但窗口内没等到回执：多半是 token 与 UA 不同源",
  "enhancer-read-timeout": "超过 3×心跳没收到任何帧：远端静默掉线（不发 close 的形态）",
  "enhancer-remote-close": "服务端关掉了连接：常见原因是重复 AUTH 或 token 失效",
  "enhancer-frame-error": "WS 帧形制错误或单条消息超上限：收到的是垃圾帧",
  "enhancer-packet-error": "包帧解码不自洽或触发解压炸弹闸：超三道闸",
  "enhancer-link-drop": "读路径拿到网络错误（既非超时也非对端 close）",
  "enhancer-source-stopped": "通道被主动停止：切源或关播的正常收尾",
  "enhancer-egress-denied": "出网目标不在本机白名单：被出网护栏拒绝",

  /* 官方通道（internal/openlive 的 reasonCode 全集，REQ-26 / T-3.6） */
  "open-cred-unconfigured":
    "官方通道缺应用凭据：本机凭据文件的 credentials 条目里 access_key / access_secret 缺失或仍是占位值",
  "open-appid-unconfigured":
    "官方通道缺项目 app_id：凭据条目里没有 appId 或它不是正整数（后台建了项目但本机没填 ID 就是这一枚）",
  "open-authcode-unconfigured":
    "官方通道缺主播身份码：本页「主播身份码」那一格还没填，开播期从后台复制一次即可",
  "open-connecting": "官方通道正在开项目或拨号（过渡态，不是故障）",
  "open-link-up": "官方通道已连上并在收包（AUTH 回执 code=0 已到）",
  "open-start-denied":
    "官方通道开项目被业务码拒绝：多为项目未上线、房间未开播或权限未勾选，具体码值看链路读数的 startCode",
  "open-start-invalid-reply":
    "官方通道开项目成功但回执形制不对：缺 game_id / auth_body 或一个 wss 地址都没给",
  "open-signature-layer":
    "官方通道撞在验签层错误码：请求没走到业务校验，是本包签名形制问题而非本机配置问题",
  "open-authcode-expired":
    "官方通道身份码已失效（start 回 7007）：本页重填身份码即可续上——这一条不会自动重试，填对前停在已断开",
  "open-dial-failed": "官方通道 wss 握手没成：TCP / TLS / HTTP 升级层失败（候选地址已按轮转试过）",
  "open-insecure-link-denied":
    "官方通道拿到的候选地址不是 wss 或出网护栏把目标挡下：明文地址一律不拨",
  "open-auth-rejected":
    "官方通道 AUTH 已发但窗口内没等到回执，或回执信封 code 非 0：多为身份码在窗口内被重置",
  "open-read-timeout": "官方通道超过 3×心跳没收到任何帧：远端静默掉线（不发 close 的形态）",
  "open-remote-close": "官方通道被对端关掉连接（收到 close 帧）",
  "open-server-disconnect": "官方通道收到服务端主动断开指令（op=6）：多为同一应用并发连接超限",
  "open-frame-error": "官方通道收到形制错误的 WS 帧或单条消息超上限",
  "open-packet-error": "官方通道包帧解码不自洽或触发解压炸弹闸：帧头/版本/解压深度超三道闸",
  "open-link-drop": "官方通道读路径拿到网络错误（既非超时也非对端 close）",
  "open-interaction-end":
    "官方通道收到服务端停推指令且场次一致：这是计划内的场次更替，网关会自动重开项目",
  "open-session-gone": "官方通道的项目场次已被服务端关闭（心跳回 7000 / 7003）：多为心跳超 180 秒",
  "open-heartbeat-overdue":
    "官方通道到点没把项目心跳发出去，已逼近服务端 180 秒关场死线：网关主动收场重开而不是等死流",
  "open-conn-budget-exceeded":
    "官方通道连接数用到本机预算上限：正常串行拨号不会触发，响了就说明有连接没交回",
  "open-source-stopped": "官方通道被主动停止：切源或关播的正常收尾，不是故障",
});

export function sourceStateLabel(state: string): string {
  return STATE_LABELS[state] ?? "";
}

export function sourceReasonLabel(code: string): string {
  return SOURCE_REASON_LABELS[code] ?? "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function boolOf(value: unknown): boolean {
  return value === true;
}

/** 快照 `config.source` 段的现校投影；没收到快照时 `ready=false`（不知道现值就不该改） */
export interface SourceConfigView {
  ready: boolean;
  /** 契约值 `stub` / `open` / `enhancer`；形制外原样留着，不夹回三档之一 */
  active: string;
  /** 契约形制的整数读数；缺字段 / 非整数 → null（控件留空，绝不画成 0） */
  seed: number | null;
  /** 快照里的**原样**读数文本：非整数时它才是「网关此刻真正写着的值」 */
  seedText: string;
  enhancerEnabled: boolean;
  enhancerAckRisk: boolean;
}

const EMPTY_CONFIG: SourceConfigView = Object.freeze({
  ready: false,
  active: "",
  seed: null,
  seedText: "",
  enhancerEnabled: false,
  enhancerAckRisk: false,
});

export function sourceConfigOf(collector: OpsCollector): SourceConfigView {
  const ext = collector.extensions();
  if (ext === null) return EMPTY_CONFIG;
  const source = asRecord(asRecord(ext.config)["source"]);
  if (Object.keys(source).length === 0) return EMPTY_CONFIG;
  const active = source["active"];
  const seed = source["seed"];
  const enhancer = asRecord(source["enhancer"]);
  return {
    ready: true,
    active: typeof active === "string" ? active : "",
    // 契约要整数（internal/contract/config.go:116-122），所以非整数只进 seedText、不进 seed：
    // 控件的 value 必须是能原样写回去的值，悄悄 floor 一份等于把快照改了。
    seed: typeof seed === "number" && Number.isInteger(seed) ? seed : null,
    seedText: seed === undefined ? "" : String(seed),
    enhancerEnabled: boolOf(enhancer["enabled"]),
    enhancerAckRisk: boolOf(enhancer["ackRisk"]),
  };
}

/** 链路读数：优先本机刚收到的 `link.status` 广播，其次握手快照里的 `link` 段 */
export interface LinkRead {
  kind: string;
  state: string;
  degraded: boolean;
  reasonCode: string | null;
  sinceTs: number | null;
  /** 读数出处：广播 / 快照 / 两者都没有——同一格必须说得出是谁给的数 */
  from: "link.status" | "snapshot" | "none";
  receivedTs: number | null;
}

const EMPTY_LINK: LinkRead = Object.freeze({
  kind: "",
  state: "",
  degraded: false,
  reasonCode: null,
  sinceTs: null,
  from: "none",
  receivedTs: null,
});

function statusRows(rec: Record<string, unknown>): {
  kind: string;
  state: string;
  degraded: boolean;
  reasonCode: string | null;
  sinceTs: number | null;
} {
  const inner = asRecord(rec["status"]);
  const holder = Object.keys(inner).length > 0 ? inner : rec;
  const reason = rec["reasonCode"] ?? holder["reasonCode"];
  const since = holder["sinceTs"];
  return {
    kind: typeof holder["kind"] === "string" ? holder["kind"] : "",
    state: typeof holder["state"] === "string" ? holder["state"] : "",
    degraded: rec["degraded"] === true || holder["degraded"] === true,
    reasonCode: typeof reason === "string" ? reason : null,
    sinceTs: typeof since === "number" && Number.isFinite(since) ? since : null,
  };
}

export function linkReadOf(collector: OpsCollector): LinkRead {
  const live = collector.linkStatus();
  if (live !== null) {
    return {
      kind: live.kind,
      state: live.state,
      degraded: live.degraded,
      reasonCode: live.reasonCode,
      sinceTs: live.sinceTs,
      from: "link.status",
      receivedTs: live.receivedTs,
    };
  }
  const ext = collector.extensions();
  if (ext === null) return EMPTY_LINK;
  const rows = statusRows(asRecord(ext.link));
  if (rows.kind === "" && rows.state === "") return EMPTY_LINK;
  return { ...rows, from: "snapshot", receivedTs: null };
}

/**
 * 一条已发出的热改帧的追踪。三枚基线数（值 / 时刻 / 当时的计数）是判据的一部分：
 * 「改动后新到的一条 link.status」才算旁证，握手时那条旧广播不算。
 */
interface Outstanding {
  value: string;
  /** 发出时刻（本机钟，与 `LinkStatusView.receivedTs` 同侧可比） */
  at: number;
  snapshots: number;
  linkStatuses: number;
  /** 已由 link.status 旁证（active 的 kind 对上，或 seed 触发的重启可见） */
  corroborated: boolean;
}

export interface SourceOutcome {
  path: string;
  /** 结论文本（已佐证 / 已对齐 / 与快照分歧）；不含键路径 */
  text: string;
  tone: "ok" | "warn" | "bad";
}

/** 一控件一帧的提交意图：ok 才允许发帧，reason 是要外显的原话 */
export type SourcePlan =
  { ok: true; payload: Record<string, unknown>; value: string } | { ok: false; reason: string };

export interface SourceModel {
  config(): SourceConfigView;
  link(): LinkRead;
  /** 已发帧、还等下一次 `session.snapshot` 对齐的键路径；这些控件的值由本机撑着不回滚 */
  heldPaths(): string[];
  /** 在途字段（控件值回写跳过它们）；与 heldPaths 同一批，只是键名形制 */
  heldFields(): SourceField[];
  /** 最近几条改动结论（新→旧，最多 `OUTCOME_KEEP` 条） */
  outcomes(): SourceOutcome[];
  /** 本档当前位（DEC-105 的切换件与说明面板共读这一枚）：在途值优先于快照值 */
  shownKind(): string;
  /** enhancer 两枚只开了一枚时的点名；两枚一致时为空串 */
  dualSwitchNotice(): string;
  /** 每帧到达后调一次：吸收 link.status 旁证与快照对齐（无定时器，REQ-8） */
  sync(): void;
  /** 控件提交：现校 + 组一控件一帧的载荷；不合法或不知道现值 → 带原因，绝不盲发 */
  plan(field: SourceField, raw: string | boolean): SourcePlan;
  /** 帧写不出去（链路未就绪）时登记，别让在途里躺着一帧没发的改动 */
  noteSendFailed(field: SourceField): void;
  /** 记录一帧已写出（`send` 回 true 后调） */
  markSent(field: SourceField, value: string): void;
}

/** 结论区只留最近几条：长跑不涨，也够看清「刚按的那几下」 */
const OUTCOME_KEEP = 4;

export function createSourceModel(
  collector: OpsCollector,
  opts: { now?: () => number } = {},
): SourceModel {
  const now = opts.now ?? (() => Date.now());
  const outstanding = new Map<SourceField, Outstanding>();
  const outcomes: SourceOutcome[] = [];
  /** 上一次 sync 看到的读数，用来判断「这一帧之后有没有新证据」 */
  let seenSnapshots = 0;
  let seenLinkStatuses = 0;

  function pushOutcome(path: string, text: string, tone: SourceOutcome["tone"]): void {
    outcomes.unshift({ path, text, tone });
    if (outcomes.length > OUTCOME_KEEP) outcomes.length = OUTCOME_KEEP;
  }

  /** 在途字段：控件值回写要跳过它们，`heldPaths()` 只是同一件事的文本形制 */
  function heldFields(): SourceField[] {
    return SOURCE_FIELD_LIST.filter((field) => outstanding.has(field));
  }

  function align(field: SourceField, cfg: SourceConfigView, link: LinkRead): void {
    const rec = outstanding.get(field);
    if (rec === undefined) return;
    const path = SOURCE_PATHS[field];
    const current = configValueOf(field, cfg);
    outstanding.delete(field);
    if (current === rec.value) {
      pushOutcome(path, `快照已对齐为 ${rec.value}`, "ok");
      return;
    }
    if (field === SOURCE_FIELDS.active && link.from === "link.status" && link.kind === rec.value) {
      // 链路已按新值重启，快照却还是旧值：改动生效了，只是投影来自更早的那一帧
      pushOutcome(path, `链路已按 ${rec.value} 重启（快照仍是 ${current || "空"}）`, "ok");
      return;
    }
    pushOutcome(path, `快照显示 ${current || "空"}，与发出的 ${rec.value} 不一致`, "bad");
  }

  return {
    config() {
      return sourceConfigOf(collector);
    },
    link() {
      return linkReadOf(collector);
    },
    heldPaths() {
      return heldFields().map((field) => SOURCE_PATHS[field]);
    },
    heldFields,
    outcomes() {
      return outcomes.map((row) => ({ ...row }));
    },
    shownKind() {
      const cfg = sourceConfigOf(collector);
      return outstanding.get(SOURCE_FIELDS.active)?.value ?? cfg.active;
    },
    dualSwitchNotice() {
      const cfg = sourceConfigOf(collector);
      const shownEnabled =
        outstanding.get(SOURCE_FIELDS.enhancerEnabled)?.value ?? String(cfg.enhancerEnabled);
      const shownRisk =
        outstanding.get(SOURCE_FIELDS.enhancerAckRisk)?.value ?? String(cfg.enhancerAckRisk);
      if (shownEnabled === shownRisk) return "";
      return "enhancer 两枚开关只开了一个：网关仍接受这次热改（热改不过跨字段校验），切到 enhancer 通道也不会建立连接";
    },
    sync() {
      const counters = collector.counters();
      if (outstanding.size === 0) {
        seenSnapshots = counters.snapshots;
        seenLinkStatuses = counters.linkStatuses;
        return;
      }
      const cfg = sourceConfigOf(collector);
      const link = linkReadOf(collector);
      // 旁证一：active / seed 的改动会让网关重启数据源 → 新一条 link.status
      if (counters.linkStatuses > seenLinkStatuses && link.from === "link.status") {
        const active = outstanding.get(SOURCE_FIELDS.active);
        if (active !== undefined && !active.corroborated && link.kind === active.value) {
          active.corroborated = true;
          pushOutcome(SOURCE_PATHS.active, `link.status 已回显 kind=${link.kind}`, "ok");
        }
        const seed = outstanding.get(SOURCE_FIELDS.seed);
        if (seed !== undefined && !seed.corroborated) {
          seed.corroborated = true;
          pushOutcome(SOURCE_PATHS.seed, "链路已重启（同种子重放同一序列，REQ-25）", "ok");
        }
      }
      // 旁证二：新快照带来的 config 段是权威对齐点
      if (counters.snapshots > seenSnapshots && cfg.ready) {
        for (const field of [...outstanding.keys()]) align(field, cfg, link);
      }
      seenSnapshots = counters.snapshots;
      seenLinkStatuses = counters.linkStatuses;
    },
    plan(field, raw) {
      const cfg = sourceConfigOf(collector);
      if (!cfg.ready) {
        return { ok: false, reason: "尚未收到 session.snapshot：不知道现值就不发（盲改看不见）" };
      }
      if (field === SOURCE_FIELDS.active) {
        const value = String(raw).trim();
        if (!isSourceKind(value)) {
          return {
            ok: false,
            reason: `未发送：${value || EMPTY_VALUE_PLACEHOLDER} 不在三档通道里（契约 enum 只有 stub / open / enhancer）`,
          };
        }
        return { ok: true, payload: { patch: { source: { active: value } } }, value };
      }
      if (field === SOURCE_FIELDS.seed) {
        const text = String(raw).trim();
        const value = Number(text);
        if (text === "" || !Number.isInteger(value)) {
          return {
            ok: false,
            reason: `未发送：种子要整数（刚填的是 ${text || EMPTY_VALUE_PLACEHOLDER}）`,
          };
        }
        if (value < SOURCE_SEED_MIN || value > SOURCE_SEED_MAX) {
          return {
            ok: false,
            reason: `未发送：种子要落在 ${String(SOURCE_SEED_MIN)}～1e9（刚填的是 ${String(value)}）`,
          };
        }
        return { ok: true, payload: { patch: { source: { seed: value } } }, value: String(value) };
      }
      const on = raw === true;
      const leaf = field === SOURCE_FIELDS.enhancerEnabled ? "enabled" : "ackRisk";
      return {
        ok: true,
        payload: { patch: { source: { enhancer: { [leaf]: on } } } },
        value: String(on),
      };
    },
    noteSendFailed(field) {
      pushOutcome(SOURCE_PATHS[field], "帧未写出：链路未就绪（运行态未改动）", "bad");
    },
    markSent(field, value) {
      outstanding.set(field, {
        value,
        at: now(),
        snapshots: collector.counters().snapshots,
        linkStatuses: collector.counters().linkStatuses,
        corroborated: false,
      });
      seenSnapshots = collector.counters().snapshots;
      seenLinkStatuses = collector.counters().linkStatuses;
      const path = SOURCE_PATHS[field];
      if (field === SOURCE_FIELDS.enhancerEnabled || field === SOURCE_FIELDS.enhancerAckRisk) {
        pushOutcome(path, `已发出 ${value}，无回执帧：等下一次快照才看得见`, "warn");
      } else {
        pushOutcome(path, `已发出 ${value}，等 link.status 或下一次快照佐证`, "warn");
      }
    },
  };
}

/** 某字段在当前配置投影里的值（字符串形制，与 pending 记录的 `value` 同型别，好比较） */
export function configValueOf(field: SourceField, cfg: SourceConfigView): string {
  if (!cfg.ready) return "";
  if (field === SOURCE_FIELDS.active) return cfg.active;
  if (field === SOURCE_FIELDS.seed) return cfg.seed === null ? "" : String(cfg.seed);
  if (field === SOURCE_FIELDS.enhancerEnabled) return String(cfg.enhancerEnabled);
  return String(cfg.enhancerAckRisk);
}

/**
 * 控件值回写意图。`held` 里的字段跳过：`config.apply` 没有回执，快照在改动后不会立刻再来，
 * 若每次都按旧快照重刷控件，刚选的那一档会被静默退回上一档——那是把「已经发出去的改动」
 * 显示成「没生效」，比不回写更糟。对齐点由 `sync()` 的快照分支负责。
 *
 * **不含 `active`**（DEC-105）：通道切换件是三枚同组原生 radio，节点固定、不整段重画，
 * 当前位由 `panels.ts` 按 `shownKind()` 逐枚写 `.checked`——那个值本身就以在途优先，
 * 再套一层「跳过」反而会把在途档显示成未选。
 */
export interface SourceControlPatch {
  field: SourceField;
  kind: "value" | "checked";
  text: string;
}

export function sourceControlPatches(
  cfg: SourceConfigView,
  held: ReadonlySet<SourceField>,
): SourceControlPatch[] {
  if (!cfg.ready) return [];
  const out: SourceControlPatch[] = [];
  if (!held.has(SOURCE_FIELDS.seed)) {
    out.push({
      field: SOURCE_FIELDS.seed,
      kind: "value",
      text: cfg.seedText,
    });
  }
  if (!held.has(SOURCE_FIELDS.enhancerEnabled)) {
    out.push({
      field: SOURCE_FIELDS.enhancerEnabled,
      kind: "checked",
      text: String(cfg.enhancerEnabled),
    });
  }
  if (!held.has(SOURCE_FIELDS.enhancerAckRisk)) {
    out.push({
      field: SOURCE_FIELDS.enhancerAckRisk,
      kind: "checked",
      text: String(cfg.enhancerAckRisk),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

/**
 * 通道切换件（DEC-105）：三档并排成 tab 条，替掉原先那枚 `<select>` 下拉。
 *
 * 形制选择有三条路，取第三条的理由写在下面，改的人别顺手换回去：
 *  - **按钮 + `aria-pressed`**（编辑器页 `.seg` 的现盘做法）：本层要整段重画才能换当前位，
 *    重画会把焦点节点打掉，键盘用户按完一次就得从头 Tab；而且 `setAttribute` 不在
 *    `OpsElement` 的最小形状里，测试假根也不支持（`ops-*.test.mjs` 五份假根都只有 `classList`）。
 *  - **`role="tablist"` 真 tab**：APG 要求方向键 + roving tabindex，本层没有键盘接线，
 *    标了 role 就是给读屏一个兑现不了的承诺，等于假保险。
 *  - **本档：每档一枚原生 `radio`（同 `name`），外观画成 tab**——互斥与 `change` 由原生件给
 *    （2026-12-27 在隔离实例 5399 上真点按验过：点「官方通道 open」后 stub 取消勾选、待对齐 +1）。
 *    方向键是原生 radio group 的既有行为、本层没有拦键的 handler（`ops/` 目录 keydown 0 命中），
 *    但内置浏览器两条按键通道都没把可信按键送进页面（挂在 `document` 捕获阶段的监听恒空），
 *    **故只算「未拦截」而未实测**，别按「已验」引用（见 `docs/02` DEC-105 现读段）。
 *    面板层只按 `shownKind()` 逐枚写 `.checked`（节点固定，不重画，焦点不动），
 *    于是既拿到 tab 的观感与「一次点到位」，又不新造一条没接线的 ARIA。
 */
export const SOURCE_TAB_GROUP = "lh-ops-src-active";
export const SOURCE_TABS_ANCHOR = "src-tabs";
export const SOURCE_PANEL_ANCHOR = "src-panel";

/**
 * tab 条本体（三枚 label 包原生 radio）：挂载时写一次，之后只由 `paintSource` 逐枚写 `.checked`。
 *
 * 这里可以在 label 里再套 `<code>`：`change` 事件的 target 永远是那枚 input（浏览器把 label 上的
 * 点按转成对控件的激活），所以不像按钮那样受「委托只认 event.target 自己带属性」的限制。
 */
export function renderSourceTabs(): string {
  return SOURCE_KINDS.map((kind) =>
    [
      '  <label class="lh-src-tab">',
      `    <input class="lh-ops-tab-i" type="radio" name="${SOURCE_TAB_GROUP}" value="${kind}" data-lh-ops-src="${SOURCE_FIELDS.active}" data-lh-ops-kind="${kind}" />`,
      `    <span class="lh-src-tab-body" title="${escapeOpsText(SOURCE_KIND_SHORT[kind] ?? "")}"><span class="lh-src-tab-top"><b>${escapeOpsText(SOURCE_KIND_LABELS[kind] ?? "未知通道")}</b><code class="lh-ops-tab-k">${escapeOpsText(kind)}</code></span></span>`,
      "  </label>",
    ].join("\n"),
  ).join("\n");
}

/**
 * 选中档的说明面板：文本单源 `SOURCE_KIND_NOTICES`（原先挂在改动结论区那一行「通道说明」，
 * DEC-105 起随当前档进面板，同一段话不在两处重复画）。通道名不在三档里时**不猜**，
 * 按快照原样念出来并点名它不在档里。
 */
export function renderSourceChannelPanel(kind: string): string {
  if (!isSourceKind(kind)) {
    return (
      '<p class="lh-src-hint"><b>通道说明</b><span>' +
      (kind === ""
        ? `${EMPTY_VALUE_PLACEHOLDER}（还没收到 session.snapshot，三档都没有当前位）`
        : `<b>${escapeOpsText(kind)}</b> 不在三档通道里（契约 enum 只有 stub / open / enhancer），该档没有说明文本`) +
      "</span></p>"
    );
  }
  return (
    '<p class="lh-src-hint"><b>通道说明</b><span>' +
    escapeOpsText(SOURCE_KIND_NOTICES[kind] ?? "") +
    "</span></p>" +
    '<p class="lh-src-hint lh-src-hint--sub"><b>切换代价</b><span>切档会让网关<b>重启数据源</b>，本机层看得见的生效证据就是重启后那条 <code>link.status</code></span></p>'
  );
}

/** 面板主体（四控件 + 三块读数容器）：挂载时写一次，之后只回写控件值与读数 */
export function renderSourceShell(): string {
  return [
    '<div class="lh-src-layout">',
    '  <section class="lh-src-card">',
    '    <header class="lh-src-head"><h3 class="lh-src-title" title="选弹幕来源。热改走 config.apply：只动运行态、不写盘。">直播连接</h3></header>',
    `    <div class="lh-src-tabs" role="radiogroup" aria-label="当前通道" data-lh-ops="${SOURCE_TABS_ANCHOR}">`,
    renderSourceTabs(),
    "    </div>",
    '    <details class="lh-src-more lh-src-panel-more"><summary>当前档说明与切换代价</summary>',
    `      <div class="lh-src-panel lh-ops-tabpanel" data-lh-ops="${SOURCE_PANEL_ANCHOR}"></div>`,
    "    </details>",
    '    <div class="lh-src-form">',
    '      <div class="lh-src-param" data-lh-ops-value="src-seed-box">',
    '        <label class="lh-src-field" for="lh-ops-src-seed"><span class="lh-src-field-k">桩源种子 <em>仅 stub 通道生效</em></span>',
    `          <input class="lh-ops-inp lh-ops-inp--num" id="lh-ops-src-seed" type="number" min="${String(SOURCE_SEED_MIN)}" max="${String(SOURCE_SEED_MAX)}" step="1" data-lh-ops-src="seed" />`,
    "        </label>",
    "      </div>",
    '      <div class="lh-src-switches" data-lh-ops-value="src-switches">',
    '        <label class="lh-src-switch"><input class="lh-ops-inp" type="checkbox" data-lh-ops-src="enhancerEnabled" /><span><b>允许非官方连接</b><em>source.enhancer.enabled</em></span></label>',
    '        <label class="lh-src-switch"><input class="lh-ops-inp" type="checkbox" data-lh-ops-src="enhancerAckRisk" /><span><b>已确认存续与合规风险</b><em>source.enhancer.ackRisk</em></span></label>',
    "      </div>",
    '      <p class="lh-src-empty-note" data-lh-ops-value="src-no-param" hidden>官方通道无需额外参数。</p>',
    "    </div>",
    // 反向点名句（DEC-92 §9 项 3：追认两页同名控件并存 + 点名补成双向）。与参数配置页 config.ts 的
    // CONFIG_CROSS_PAGE_NOTE 同轴但各说各自那一半：那句写「这里写盘 / 那边只动运行态」，这句写反方向。
    // 两页的控件与生效口径都不动（那页 config.save 写盘、本页 config.apply 只动运行态），只补指路。
    // 形制沿用本页既有说明行（.lh-src-hint 的 <b>标签</b> + <span>正文），不新造控件、不开新样式档名。
    // 落点文件名不在这里复述：ops-sources.test.mjs 的源文本锁禁止面板代码出现那个路径字面。
    '    <p class="lh-src-hint"><b>分工</b><span>开关与阈值在「参数配置」页是写盘口径（改完写入本机覆盖文件）；这里走 config.apply，只动运行态、不写盘。两页各留一份同名控件，各按各页口径生效。</span></p>',
    '    <div class="lh-ops-read lh-src-read" data-lh-ops="src-effect"></div>',
    "  </section>",
    '  <section class="lh-src-card">',
    credShell(),
    '    <div data-lh-ops="src-cred"></div>',
    "  </section>",
    '  <section class="lh-src-card">',
    '    <header class="lh-src-head"><h3 class="lh-src-title" title="五道条件；不满足的项会说明缺什么，读不到的项标「未接入」。">连接自检</h3></header>',
    '    <div data-lh-ops="src-check"></div>',
    "  </section>",
    '  <section class="lh-src-card">',
    '    <header class="lh-src-head"><h3 class="lh-src-title" title="当前通道最近一次上报的链路状态。">链路读数</h3></header>',
    '    <div data-lh-ops="src-link"></div>',
    '    <details class="lh-src-more"><summary>数据口径与边界</summary><div class="lh-ops-read lh-src-read" data-lh-ops="src-scope"></div></details>',
    "  </section>",
    "</div>",
  ].join("\n");
}

function linkRow(label: string, value: string): readonly [string, string] {
  return [label, value] as const;
}

/** 链路读数（只读）：出处说清楚是广播还是握手快照 */
export function renderSourceLinkRead(link: LinkRead): string {
  if (link.from === "none") {
    return (
      '<p class="lh-src-empty-note">' +
      `${EMPTY_VALUE_PLACEHOLDER}（还没收到 link.status，也没有带 link 段的握手快照）` +
      "</p>"
    );
  }
  const originText =
    link.from === "link.status"
      ? `link.status 广播 · 本机收到于 ${link.receivedTs === null ? EMPTY_VALUE_PLACEHOLDER : clockSecondsText(link.receivedTs)}`
      : "session.snapshot 的 link 段（网关侧扩展，只本机层消费）";
  const stateLabel = sourceStateLabel(link.state);
  const reasonLabel = link.reasonCode === null ? "" : sourceReasonLabel(link.reasonCode);
  const tile = (k: string, v: string): string =>
    `<div class="lh-src-tile"><em>${escapeOpsText(k)}</em><span class="lh-src-tile-v">${v}</span></div>`;
  let tiles =
    '<div class="lh-src-tiles">' +
    tile(
      "状态",
      link.state === ""
        ? EMPTY_VALUE_PLACEHOLDER
        : `<b>${escapeOpsText(link.state)}</b>${stateLabel === "" ? "" : `（${escapeOpsText(stateLabel)}）`}${
            link.degraded ? ' <small class="lh-src-tile-flag">降级</small>' : ""
          }`,
    ) +
    tile(
      "通道",
      link.kind === ""
        ? EMPTY_VALUE_PLACEHOLDER
        : `<b>${escapeOpsText(link.kind)}</b>（${escapeOpsText(SOURCE_KIND_LABELS[link.kind] ?? "未知通道")}）`,
    );
  if (link.reasonCode !== null) {
    tiles += tile(
      "理由码",
      `<b>${escapeOpsText(link.reasonCode)}</b>${reasonLabel === "" ? "" : `（${escapeOpsText(reasonLabel)}）`}`,
    );
  }
  tiles += "</div>";
  const meta =
    '<p class="lh-src-meta-line"><span>' +
    escapeOpsText(originText) +
    "</span><span>起始 " +
    (link.sinceTs === null ? "帧里没有该字段" : clockSecondsText(link.sinceTs)) +
    "</span></p>";
  const summary =
    '<p class="lh-src-line"><b>' +
    escapeOpsText(link.state || EMPTY_VALUE_PLACEHOLDER) +
    "</b>" +
    (stateLabel === "" ? "" : `（${escapeOpsText(stateLabel)}）`) +
    (link.degraded ? ' <small class="lh-src-tile-flag">降级</small>' : "") +
    " · <b>" +
    escapeOpsText(link.kind || EMPTY_VALUE_PLACEHOLDER) +
    "</b>" +
    (link.reasonCode === null ? "" : ` · ${escapeOpsText(link.reasonCode)}`) +
    "</p>";
  return (
    summary +
    '<details class="lh-src-more lh-src-link-more"><summary>链路明细</summary>' +
    tiles +
    meta +
    "</details>"
  );
}

export function renderSourceEffectRead(model: SourceModel, sendNotice: string): string {
  const rows: (readonly [string, string])[] = [];
  const held = model.heldPaths();
  if (held.length > 0) {
    rows.push(
      linkRow("待对齐", `<b>${String(held.length)}</b> 项：${escapeOpsText(held.join(" / "))}`),
    );
  }
  const outcomes = model.outcomes();
  if (outcomes.length > 0) {
    const text = outcomes.map((row) => `${row.path}：${escapeOpsText(row.text)}`).join(" ／ ");
    rows.push(linkRow("改动结论", text));
  }
  // 通道说明不在这里：DEC-105 起它随当前档画在切换件正下方的面板里（renderSourceChannelPanel），
  // 同一段话不在两处重复。
  const dual = model.dualSwitchNotice();
  if (dual !== "") rows.push(linkRow("双开关", escapeOpsText(dual)));
  if (sendNotice !== "") rows.push(linkRow("操作结果", escapeOpsText(sendNotice)));
  // 无在途、无结论时不画重复读数（没有待对齐的改动需要用户处理）
  if (rows.length === 0) return "";
  return readBlock(rows);
}

/** 本批留位说明（仍读不到的三项）：说清「为什么这一页没有」，而不是画一格假读数 */
export function renderSourceScopeRead(): string {
  return readBlock([
    linkRow(
      "落点文件 / 备份 / secrets 段数",
      "本页留位：这三项来自网关 /status，本机层不 fetch /status（REQ-8 / AC-A-09），只读外显归 T-2.7 的链路与诊断页",
    ),
    linkRow(
      "写盘",
      "上面四项热改不落盘（config.apply 只动运行态）；本页唯一会写本机文件的动作是凭据那枚 secrets.set，见上方回执",
    ),
  ]);
}

/* ------------------------------------------------------------------ *
 * DEC-95 卡 A · 凭据真写面（房间号 / SESSDATA / 身份码 → secrets.set，回执 secrets.state）
 * ------------------------------------------------------------------ */

/**
 * 三枚真值控件的锚名（`data-lh-ops-cred` 的取值；**不在** `SOURCE_FIELDS` 里——那四项走 config.apply）。
 *
 * `authCode` 是 DEC-101 之后加的第三格：官方通道（REQ-26）要的**主播身份码**与 enhancer 用的
 * 观众态 SESSDATA 不是同一枚值，落点也不同格（`secrets.credentials.<ref>.authCode` vs
 * `secrets.codes.<codeRef>`），合并成一格会让官方通道把 SESSDATA 当身份码去打线上。
 */
export const CRED_FIELDS = Object.freeze({
  room: "room",
  sessdata: "sessdata",
  authCode: "authCode",
} as const);
export type CredField = keyof typeof CRED_FIELDS;
export const CRED_FIELD_LIST = Object.freeze(Object.values(CRED_FIELDS));

/** 提交按钮的动作锚（`data-lh-ops-act` 的取值，壳与接线共用） */
export const CRED_SEND_ACTION = "cred-send";

/** 房间号的形制门（客户端先校，省一次往返被网关拒）：1～12 位纯数字，不含 +/-/空格/科学计数 */
export const ROOM_MIN_DIGITS = 1;
export const ROOM_MAX_DIGITS = 12;
const ROOM_PATTERN = /^[0-9]{1,12}$/;

/**
 * 身份码的客户端门：与 Go 侧 `transport.authCodeMaxChars` 同值。
 * 刻意**不**校验字符集——现网形制是 32 位十六进制串，但它是上游发的临时值，
 * 换成别的形制（带前缀/带连字符）时界面不该比网关先拒。上限只挡整页后台文本误粘。
 */
export const AUTHCODE_MAX_CHARS = 128;
/** 与 Go 侧 `strings.IndexFunc(r < 0x20 || r === 0x7f)` 同判据（JS 侧按码点扫） */
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

/** `data-lh-ops-cred` 的取值来自 DOM，先过这道门（两枚之外的名字一律不认） */
export function isCredField(value: unknown): value is CredField {
  return (CRED_FIELD_LIST as readonly string[]).includes(String(value));
}

/**
 * 提交意图：三格都**空着 = 这一趟什么都不改**，载荷里只出现被填过的键。
 *
 * 三条纪律：
 *  1. 不合法就**不发帧**，且 `reason` 里绝不带用户填的原文（只说形制，不说值）；
 *  2. 返回值里的原文只活到 `send` 那一瞬——`panels.ts` 发完立即清空控件，不留副本；
 *  3. 键序固定 `room` → `sessdata` → `authCode`：同一份输入在两处（帧与测试）逐字同形，
 *     网关侧的 `secretsPayloadFrom` 白名单也按这一序核对。
 */
export type CredPlan =
  | {
      ok: true;
      payload: { room?: string; sessdata?: string; authCode?: string };
      keys: CredField[];
    }
  | { ok: false; reason: string };

export function credPlanPayload(
  roomRaw: string,
  sessdataRaw: string,
  authCodeRaw: string,
): CredPlan {
  const room = typeof roomRaw === "string" ? roomRaw.trim() : "";
  const sessdata = typeof sessdataRaw === "string" ? sessdataRaw.trim() : "";
  const authCode = typeof authCodeRaw === "string" ? authCodeRaw.trim() : "";
  if (room === "" && sessdata === "" && authCode === "") {
    return {
      ok: false,
      reason: "未发送：三格都空着＝这一项不改（本页没有「清空已写入的值」这个动作，要改就填新值）",
    };
  }
  if (room !== "" && !ROOM_PATTERN.test(room)) {
    return {
      ok: false,
      reason: `未发送：房间号只能是 ${String(ROOM_MIN_DIGITS)}～${String(ROOM_MAX_DIGITS)} 位数字（刚填的形制不符，请重填）`,
    };
  }
  if (authCode !== "" && CONTROL_CHAR_PATTERN.test(authCode)) {
    // 只说「含换行/制表这类不可见字符」，不回显原文：粘贴带进来的正是这类字符，念出来等于把凭据写进日志
    return {
      ok: false,
      reason: "未发送：身份码含换行或控制字符（多半是整段粘贴带进来的），请只填那一串码",
    };
  }
  if (authCode !== "" && authCode.length > AUTHCODE_MAX_CHARS) {
    return {
      ok: false,
      reason: `未发送：身份码超过 ${String(AUTHCODE_MAX_CHARS)} 字符（刚填的形制不像一枚码，请重填）`,
    };
  }
  const keys: CredField[] = [];
  const payload: { room?: string; sessdata?: string; authCode?: string } = {};
  if (room !== "") {
    payload.room = room;
    keys.push(CRED_FIELDS.room);
  }
  if (sessdata !== "") {
    payload.sessdata = sessdata;
    keys.push(CRED_FIELDS.sessdata);
  }
  if (authCode !== "") {
    payload.authCode = authCode;
    keys.push(CRED_FIELDS.authCode);
  }
  return { ok: true, payload, keys };
}

/** `maskSecret` 的三态归类；**形制外一律归 unknown**，因为 unknown 的那一支负责「什么都不显示」 */
export function credStateKind(value: string): "missing" | "placeholder" | "set" | "unknown" {
  if (value === "missing") return "missing";
  if (value === "placeholder") return "placeholder";
  if (/^set\(len=\d+\)$/.test(value)) return "set";
  return "unknown";
}

const CRED_STATE_TEXTS: Readonly<Record<"missing" | "placeholder" | "set", string>> = Object.freeze(
  {
    missing: "本机文件里没有这一项",
    placeholder: "仍是模板占位值（等于没填）",
    set: "已写入真值",
  },
);

/**
 * 三态外显：只念网关给的 `missing / placeholder / set(len=N)` 与它的中文读法。
 * 形制外（含有人把原文塞进回执的坏实现）只说「读不出」，**一个字符都不回显**——
 * 这一格是本页最容易漏的口子，所以判据在 `credStateKind` 而不是在调用方。
 */
function credStateHtml(value: string): string {
  const kind = credStateKind(value);
  if (kind === "unknown") {
    return `${EMPTY_VALUE_PLACEHOLDER}（回执不是 missing / placeholder / set(len=N) 三态之一，本机不回显它）`;
  }
  return `<b>${escapeOpsText(value)}</b>（${escapeOpsText(CRED_STATE_TEXTS[kind])}）`;
}

/** 凭据控件区（只画控件与说明；读数在 `src-cred`，五道自检在 `src-check`） */
function credShell(): string {
  return [
    '    <header class="lh-src-head"><h3 class="lh-src-title lh-ops-cred-title" title="写入本机配置，重启网关后生效；回执只念键名与三态。">直播间凭据</h3><span class="lh-ops-lbl" data-lh-ops-value="cred-sent">未提交</span></header>',
    '    <div class="lh-src-cred-form">',
    '      <label class="lh-src-field" for="lh-ops-cred-room"><span class="lh-src-field-k">房间号</span>',
    `        <input class="lh-ops-inp lh-ops-inp--cred" id="lh-ops-cred-room" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="${String(ROOM_MAX_DIGITS)}" placeholder="只填数字" data-lh-ops-cred="room" />`,
    "      </label>",
    '      <label class="lh-src-field lh-src-field--wide" for="lh-ops-cred-sessdata"><span class="lh-src-field-k">SESSDATA</span>',
    '        <input class="lh-ops-inp lh-ops-inp--cred" id="lh-ops-cred-sessdata" type="password" autocomplete="off" spellcheck="false" placeholder="留空则不改" data-lh-ops-cred="sessdata" />',
    "      </label>",
    '      <label class="lh-src-field lh-src-field--wide" for="lh-ops-cred-authcode"><span class="lh-src-field-k">主播身份码</span>',
    `        <input class="lh-ops-inp lh-ops-inp--cred" id="lh-ops-cred-authcode" type="password" autocomplete="off" spellcheck="false" maxlength="${String(AUTHCODE_MAX_CHARS)}" placeholder="官方通道用；留空则不改" data-lh-ops-cred="authCode" />`,
    "      </label>",
    `      <button type="button" class="lh-ops-btn lh-ops-btn--primary lh-src-cred-btn" data-lh-ops-act="${CRED_SEND_ACTION}">写入本机配置</button>`,
    "    </div>",
    '    <details class="lh-src-more"><summary>写入规则与生效步骤</summary><div class="lh-src-more-body">',
    "      <p><b>空着的那一格不改这一项</b>；按下后三格立即清空——值不回显、不进日志，回执只念键名与三态。</p>",
    "      <p><b>SESSDATA 与主播身份码是两格、两个落点</b>：前者写 <b>secrets.codes.*</b>（enhancer 拿它当登录态，2026-12-27 现网实测空值走匿名照常收流），后者写 <b>secrets.credentials.*.authCode</b>（官方通道 start 的入参）。合成一格会让官方通道把 SESSDATA 当身份码去打线上——这一格因此独立，DEC-100 的落点按本批更正。</p>",
    "      <p>身份码是<b>开播期临时值</b>（长期有效直到你在后台主动重置），换播或重置后重填一次即可；写入会让当前通道<b>立刻重拨</b>，因为码失效时官方通道会停手不重试，不重拨就永远停在已断开。</p>",
    "      <p>凭据写进的是<b>本机文件</b>，但要看到弹幕还差三步：① 把上面「当前通道」切到目标通道；② 走 <b>enhancer</b> 时同时打开<b>允许非官方连接</b>与<b>已确认存续与合规风险</b>（两枚缺一不连，REQ-19），走<b>官方通道</b>时 access_key / access_secret / app_id 仍要手填本机凭据文件（本页只写身份码；落点路径见验收清单）；③ 房间号得是你自己直播间的房号，或你手上有的房号。</p>",
    "      <p>凭据走<b>另一条写通道</b>（secrets.set），会真写本机文件；与上面四项热改（config.apply 不写盘）是两回事。</p>",
    "    </div></details>",
  ].join("\n");
}

/** 被拒理由码 → 人话（只列网关写盘这条路上真会出现的码；认不出的一律原样念码名，不编解释） */
const CRED_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "invalid-payload": "载荷无效（三格都空、或形制不在网关接受范围）",
  "config-invalid": "配置校验未过",
  "dir-unavailable": "本机配置目录不可用",
  "backup-failed": "写盘前的备份失败",
  "replace-failed": "替换目标文件失败",
  "placeholder-value": "填进去的值仍是占位形制",
  "room-number-invalid": "房间号不是合法房号",
});

export function credReasonLabel(code: string): string {
  return CRED_REASON_LABELS[code] ?? "";
}

/** 字段级原因（形制照 `storage.ts` 的 `issuesText`：最多念三条，剩下的点名条数） */
function credIssuesText(issues: readonly { path: string; message: string }[] | undefined): string {
  if (issues === undefined || issues.length === 0) return "";
  const head = issues
    .slice(0, 3)
    .map((issue) => (issue.message === "" ? issue.path : `${issue.path}：${issue.message}`));
  const extra =
    issues.length > head.length ? `；另有 ${String(issues.length - head.length)} 项` : "";
  return head.join(" / ") + extra;
}

/**
 * 面板对本批新增键的容错读数。
 *
 * `credentialRef` / `accessKey` / `accessSecret` / `authCode` / `appId` 五枚是这轮才进
 * `secrets.state` 的：控制台与网关是两条独立交付的产物，界面遇到**旧网关**的回执（这些键不存在）
 * 必须按「读不出」处理，而不是抛错把整块读数区画空——抛一次异常，这一页后续所有 paint 都不再执行。
 */
function credKeyText(value: string | undefined): string {
  return typeof value === "string" ? value : "";
}

/**
 * 官方通道另外三条腿（access_key / access_secret / app_id）的一行读数。
 *
 * 这三枚**都不由本页写入**（用户裁决：运营面只加身份码那一格，access_key / access_secret /
 * app_id 仍手填被 gitignore 的本机配置文件），所以这一行只做缺项核对：界面念「身份码已写入」
 * 而链路仍报 `open-cred-unconfigured` / `open-appid-unconfigured` 时，答案就在这一行里。
 *
 * `appId` 只有三态、没有 `set(len=N)`（它是数字，见 Go 侧 `transport.parseAppID`），
 * 因此它与另外两枚走不同读法；回执里缺键（旧网关）一律念「读不出」而不是夹一个「未填」。
 */
function openLegsText(view: SecretsView): string {
  const secretLeg = (state: string): string => {
    if (state === "missing") return "未填";
    if (state === "placeholder") return "占位";
    if (state === "unknown" || state === "") return "读不出";
    return "已写入";
  };
  const appLeg = (state: string): string => {
    if (state === "present") return "已填";
    if (state === "missing") return "未填";
    if (state === "placeholder") return "形制不对";
    return "读不出";
  };
  const ref = credKeyText(view.credentialRef);
  const entry = ref === "" ? "回执没给 credentialRef" : `credentials.${escapeOpsText(ref)}`;
  return [
    `条目 <b>${entry}</b>`,
    `access_key <b>${secretLeg(credStateKind(credKeyText(view.accessKey)))}</b>`,
    `access_secret <b>${secretLeg(credStateKind(credKeyText(view.accessSecret)))}</b>`,
    `app_id <b>${appLeg(credKeyText(view.appId))}</b>`,
    "（这三枚由本机凭据文件手填，本页不写）",
  ].join(" · ");
}

/**
 * 凭据读数（`secrets.state` 回执 + 本机操作结果）。
 * 念的是**键名**与**三态**：`idRef` / `sessdataRef` / `credentialRef` 由网关给出，
 * 页面上要能核对「写去哪条」——身份码写错条目是官方通道「显示已写入却仍报未配置」的头号成因。
 */
export function renderCredRead(view: SecretsView | null, notice: string): string {
  const meta: (readonly [string, string])[] = [];
  let roomHtml = EMPTY_VALUE_PLACEHOLDER;
  let sessHtml = EMPTY_VALUE_PLACEHOLDER;
  let authHtml = EMPTY_VALUE_PLACEHOLDER;
  let roomKey = "键名 —";
  let sessKey = "键名 —";
  let authKey = "键名 —";
  if (view === null) {
    meta.push([
      "回执",
      `${EMPTY_VALUE_PLACEHOLDER}（还没收到 secrets.state：网关在握手与每次写入后单播这一帧；本页仍会把值写出去）`,
    ]);
  } else {
    meta.push([
      "回执",
      `secrets.state · 本机收到于 ${view.receivedTs === 0 ? EMPTY_VALUE_PLACEHOLDER : clockSecondsText(view.receivedTs)}`,
    ]);
    roomHtml = credStateHtml(view.room);
    sessHtml = credStateHtml(view.sessdata);
    authHtml = credStateHtml(credKeyText(view.authCode));
    roomKey =
      view.idRef === ""
        ? "回执没给 idRef"
        : `<b>${escapeOpsText(`secrets.rooms.${view.idRef}`)}</b>`;
    sessKey =
      view.sessdataRef === ""
        ? "回执没给 codeRef · secrets.codes.&lt;room.codeRef&gt;"
        : `<b>${escapeOpsText(`secrets.codes.${view.sessdataRef}`)}</b>`;
    authKey =
      credKeyText(view.credentialRef) === ""
        ? "回执没给 credentialRef · secrets.credentials.&lt;条目名&gt;.authCode"
        : `<b>${escapeOpsText(`secrets.credentials.${credKeyText(view.credentialRef)}.authCode`)}</b>`;
    meta.push([
      "生效",
      view.reloadRequired
        ? "<b>本次进程尚未用上这枚新值</b>：无 SIGHUP，要重启网关（DEC-95 §2.4）"
        : "本进程已装载这枚值（无需重启）",
    ]);
    meta.push(["官方通道另三条腿", openLegsText(view)]);
    if (view.reasonCode !== undefined) {
      const label = credReasonLabel(view.reasonCode);
      const detail = credIssuesText(view.issues);
      meta.push([
        "上次写入",
        `被拒：<b>${escapeOpsText(view.reasonCode)}</b>${label === "" ? "" : `（${escapeOpsText(label)}）`}${
          detail === "" ? "" : `（字段级：${escapeOpsText(detail)}）`
        }`,
      ]);
    }
  }
  if (notice !== "") meta.push(["操作结果", escapeOpsText(notice)]);
  const roomTip =
    view === null
      ? ""
      : view.idRef === ""
        ? "回执没给 idRef，写去哪条无从核对"
        : "引用名由网关生效配置给出，界面不填";
  const sessTip =
    view === null
      ? ""
      : view.sessdataRef === ""
        ? "落点是 secrets.codes.<生效配置里的 room.codeRef>，回执没给引用名"
        : "非官方增强链路（enhancer）的登录态，落点是 secrets.codes.*；官方通道的主播身份码在表单里另有独立一格，两者不同落点";
  const authTip =
    view === null
      ? ""
      : credKeyText(view.credentialRef) === ""
        ? "落点是 secrets.credentials.<条目名>.authCode，回执没给条目名"
        : "官方通道 start 的入参；本页只写这一条腿，access_key / access_secret / app_id 要手填本机凭据文件";
  const tiles =
    '<div class="lh-src-tiles">' +
    `<div class="lh-src-tile" title="${escapeOpsText(roomTip)}"><em>房间号</em><span class="lh-src-tile-v">${roomHtml}</span><small>${roomKey}</small></div>` +
    `<div class="lh-src-tile" title="${escapeOpsText(sessTip)}"><em>SESSDATA</em><span class="lh-src-tile-v">${sessHtml}</span><small>${sessKey}</small></div>` +
    `<div class="lh-src-tile" title="${escapeOpsText(authTip)}"><em>主播身份码</em><span class="lh-src-tile-v">${authHtml}</span><small>${authKey}</small></div>` +
    "</div>";
  const rows =
    '<dl class="lh-src-meta">' +
    meta.map(([k, v]) => `<dt>${escapeOpsText(k)}</dt><dd>${v}</dd>`).join("") +
    "</dl>";
  const short = (state: string): string => {
    if (state === "missing") return "未填";
    if (state === "placeholder") return "占位";
    if (state.startsWith("set(")) return "已写入";
    return "—";
  };
  const summary =
    view === null
      ? '<p class="lh-src-line">还没收到凭据回执</p>'
      : `<p class="lh-src-line">房间号 <b>${short(view.room)}</b> · SESSDATA <b>${short(
          view.sessdata,
        )}</b> · 身份码 <b>${short(credKeyText(view.authCode))}</b></p>`;
  const noticeHtml =
    notice === "" ? "" : `<p class="lh-src-cred-notice">${escapeOpsText(notice)}</p>`;
  return (
    noticeHtml +
    summary +
    '<details class="lh-src-more lh-src-cred-more"><summary>回执详情</summary>' +
    tiles +
    rows +
    "</details>"
  );
}

/* ------------------------------------------------------------------ *
 * DEC-96 §11 · 「配置完成」的五道必要条件（只读自检，不改任何状态）
 * ------------------------------------------------------------------ */

/** 一行自检的结论：`none` 是「这条 WS 读不到」，与 `bad`（读到了、不满足）必须分档——混了就等于凑绿色 */
export interface CredCheckRow {
  id: string;
  title: string;
  tone: "ok" | "bad" | "none";
  detail: string;
}

const VERDICT_TEXTS: Readonly<Record<CredCheckRow["tone"], string>> = Object.freeze({
  ok: "满足",
  bad: "不满足",
  none: "未接入",
});

/**
 * 五道条件的现读判据。能读到就念读数，读不到就写「未接入」+ 为什么读不到：
 * 这一块存在的唯一理由是让用户一眼看出卡在哪一道，所以**任何一格都不许用推测填成绿色**。
 *
 * - C1 房间号真被记进配置：来自本页的 `secrets.state` 回执（`room` 三态）。
 * - C2 网关有能连 B站的代码：这条 WS 没有「通道是否落码」的字段源，只有链路自报的理由码这一读数——
 *   DEC-96 落码后 `enhancer-*` 这族只由那条源发得出，故读到它就判满足；`source-not-ready` 是注册表
 *   占位源给的，判不满足；其余（stub 的理由码、还没收到任何链路读数）都不足以判这一道，归未接入。
 * - C3 通道切到 enhancer 且双开关同真：来自 `session.snapshot` 的 `config.source` 段（三枚都读得到）。
 * - C4 弹幕被允许上屏：本机层没有字段源——放行表在观众可见层的渲染侧（REQ-10 / DEC-96 甲），
 *   ops 这条 WS 不播报它。本页滚动区收得到每一条事件，与画面放不放行是两件事，所以只能标未接入。
 * - C5 名单不拦：名单条数与命中数只在网关 /status，本机层不 fetch（REQ-8 / AC-A-09）。
 */
export function credCheckRows(
  cfg: SourceConfigView,
  link: LinkRead,
  view: SecretsView | null,
): CredCheckRow[] {
  /* C1 */
  let c1: CredCheckRow;
  if (view === null) {
    c1 = {
      id: "C1",
      title: "房间号已记进本机配置",
      tone: "none",
      detail: "未接入：还没收到 secrets.state 回执，本机读不到这一项（填一次凭据或等握手补发）",
    };
  } else {
    const kind = credStateKind(view.room);
    c1 =
      kind === "set"
        ? {
            id: "C1",
            title: "房间号已记进本机配置",
            tone: "ok",
            detail: `回执 room=${view.room}（键名 secrets.rooms.${view.idRef || "未给"}）`,
          }
        : kind === "unknown"
          ? {
              id: "C1",
              title: "房间号已记进本机配置",
              tone: "none",
              detail: "未接入：回执的 room 不是三态形制，这一格读不出（本机不回显它）",
            }
          : {
              id: "C1",
              title: "房间号已记进本机配置",
              tone: "bad",
              detail:
                kind === "placeholder"
                  ? "回执 room=placeholder：盘上仍是模板占位值，等于没填"
                  : "回执 room=missing：本机文件里还没有这一项",
            };
  }

  /* C2 */
  const notReady = link.reasonCode === "source-not-ready";
  /* `enhancer-` 这族理由码只有 `internal/enhancer` 会发、`open-` 这族只有 `internal/openlive` 会发
   * （`source-not-ready` 来自注册表的占位源），所以读到其中任何一枚就是「这块代码在跑」的读数本身，
   * 不是本页对落码状态的推断。两族都算这一道满足——它问的是「网关有没有能连 B站的代码」，不是哪一条。 */
  const code = link.reasonCode ?? "";
  const landedFamily = code.startsWith("enhancer-")
    ? "enhancer（非官方增强，DEC-96）"
    : code.startsWith("open-")
      ? "open（官方开放平台通道，REQ-26）"
      : "";
  const c2: CredCheckRow = notReady
    ? {
        id: "C2",
        title: "网关有能连 B站的代码",
        tone: "bad",
        detail:
          "link.status 给了 source-not-ready（该通道尚未实现，占位源不发事件）——真实拉流还没落码",
      }
    : landedFamily !== ""
      ? {
          id: "C2",
          title: "网关有能连 B站的代码",
          tone: "ok",
          detail: `已落码：链路自报 reasonCode=${link.reasonCode} · state=${
            STATE_LABELS[link.state] ?? link.state
          }——这族理由码只有 ${landedFamily} 那条源发得出，占位源只会给 source-not-ready`,
        }
      : {
          id: "C2",
          title: "网关有能连 B站的代码",
          tone: "none",
          detail: `未接入：这条 WS 不播报「通道是否落码」；当前链路 reasonCode=${
            link.reasonCode === null ? "无" : link.reasonCode
          }，读不出这一道`,
        };

  /* C3 */
  let c3: CredCheckRow;
  if (!cfg.ready) {
    c3 = {
      id: "C3",
      title: "通道切到 enhancer 且双开关同真",
      tone: "none",
      detail: "未接入：还没收到 session.snapshot，三枚读数都没有",
    };
  } else {
    const misses: string[] = [];
    if (cfg.active !== "enhancer") {
      misses.push(
        `当前通道=${cfg.active || "空"}（${SOURCE_KIND_LABELS[cfg.active] ?? "未知通道"}）`,
      );
    }
    if (!cfg.enhancerEnabled) misses.push("enhancer.enabled=false");
    if (!cfg.enhancerAckRisk) misses.push("ackRisk=false");
    c3 =
      misses.length === 0
        ? {
            id: "C3",
            title: "通道切到 enhancer 且双开关同真",
            tone: "ok",
            detail:
              "active=enhancer · enabled=true · ackRisk=true（这三枚仍是热改，不会新建连接，见 C2）",
          }
        : {
            id: "C3",
            title: "通道切到 enhancer 且双开关同真",
            tone: "bad",
            detail: `差：${misses.join(" · ")}（两枚开关缺一不连，REQ-19）`,
          };
  }

  /* C4 / C5：现盘事实——本机层没有这两道的字段源，直说不接入 */
  const c4: CredCheckRow = {
    id: "C4",
    title: "弹幕被允许上屏",
    tone: "none",
    detail:
      "未接入：上屏放行表在观众可见层的渲染侧（REQ-10 / DEC-96 甲），ops 这条 WS 不播报它——本页滚动区收得到每一条，不等于画面放得行",
  };
  const c5: CredCheckRow = {
    id: "C5",
    title: "发送者不在不上屏名单里",
    tone: "none",
    detail: "未接入：名单条数与命中数只在网关 /status，本机层不 fetch /status（REQ-8 / AC-A-09）",
  };
  return [c1, c2, c3, c4, c5];
}

/**
 * 五道自检（只读）：一行汇总 + 只展开「不满足」，其余五道全表收进折叠区。
 *
 * 默认视图只留「缺项：…」与当前要动手的那几道；五道结论、态色胶囊与依据仍在 DOM 内
 * （折叠区里一行一道），不靠颜色单独传意，也不省掉任何一条现读依据。
 */
export function renderCredCheckRead(rows: readonly CredCheckRow[]): string {
  const bad = rows.filter((row) => row.tone === "bad").map((row) => row.id);
  const none = rows.filter((row) => row.tone === "none").map((row) => row.id);
  const head =
    bad.length === 0 && none.length === 0
      ? "五道都满足——这条链在本机层看不到缺项"
      : `缺项：${[...bad.map((id) => `${id}（不满足）`), ...none.map((id) => `${id}（未接入）`)].join("、")}`;
  const items = rows
    .filter((row) => row.tone === "bad")
    .map(
      (row) =>
        `<li class="lh-src-check" title="${escapeOpsText(row.detail)}">` +
        `<span class="lh-src-check-id">${escapeOpsText(row.id)}</span>` +
        `<div class="lh-src-check-body"><b class="lh-src-check-title">${escapeOpsText(row.title)}</b>` +
        `<p class="lh-src-check-detail">${escapeOpsText(row.detail)}</p></div>` +
        `<b class="lh-ops-check--${row.tone}">${escapeOpsText(VERDICT_TEXTS[row.tone])}</b>` +
        "</li>",
    )
    .join("");
  const details = rows
    .map(
      (row) =>
        `<li><span class="lh-src-check-id">${escapeOpsText(row.id)}</span>` +
        `<b class="lh-src-check-title">${escapeOpsText(row.title)}</b>` +
        `<b class="lh-ops-check--${row.tone}">${escapeOpsText(VERDICT_TEXTS[row.tone])}</b>` +
        `<span class="lh-src-check-reason">${escapeOpsText(row.detail)}</span></li>`,
    )
    .join("");
  const more =
    '<details class="lh-src-more lh-src-check-more"><summary>全部判据</summary>' +
    `<ul class="lh-src-check-reasons">${details}</ul></details>`;
  return `<p class="lh-src-check-head">${escapeOpsText(head)}</p>${items === "" ? "" : `<ul class="lh-src-checks">${items}</ul>`}${more}`;
}

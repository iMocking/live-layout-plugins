/**
 * 官方通道下行业务包 → 归一化事件的映射与去重（Node 载体移植；判据出处
 * T-3.3 / REQ-10 / REQ-16 / REQ-26，对位 Go 件 `internal/openlive/mapping.go`）
 *
 * 字段路径的取证档位写在各分支注释里，**没证到的一律不猜**：宁可计入 unparsed / malformed
 * 让状态面可见，也不要造出一条看起来正常、语义却错的事件——后者会直接进 REQ-17 的名单与台账。
 *
 * 与增强链路的三点差异（照 Go 侧）：
 *  1. 正文在 `data` 下（弹幕那侧 `DANMU_MSG` 是顶层 `info`），且 `cmd` 名带
 *     `LIVE_OPEN_PLATFORM_` 前缀；
 *  2. 身份键是**开放平台 open_id**（应用维度、非全站 uid），因此必须自带命名空间前缀，
 *     否则同一张台账里 `bilibili:123`（enhancer 的 uid）与 open_id 恰好同数时会并成一个人；
 *  3. `LIVE_OPEN_PLATFORM_INTERACTION_END` 不是事件而是**控制信号**（服务端停推），
 *     由会话层按 game_id 比对后处置，本文件只负责把它认出来。
 *
 * 本文件属 `domain` 层：只做纯函数与内存计数，不碰 `node:*`（R3 在守）。
 */

/** 本通道消费的下行 cmd（前缀省略在常量名里，取值写全） */
export const CMD_PREFIX = "LIVE_OPEN_PLATFORM_";
export const CMD_DM = `${CMD_PREFIX}DM`;
export const CMD_GIFT = `${CMD_PREFIX}SEND_GIFT`;
export const CMD_GUARD = `${CMD_PREFIX}GUARD`;
export const CMD_SUPER_CHAT = `${CMD_PREFIX}SUPER_CHAT`;
export const CMD_LIKE = `${CMD_PREFIX}LIKE`;
export const CMD_ROOM_ENTER = `${CMD_PREFIX}LIVE_ROOM_ENTER`;
export const CMD_LIVE_START = `${CMD_PREFIX}LIVE_START`;
export const CMD_LIVE_END = `${CMD_PREFIX}LIVE_END`;
export const CMD_INTERACTION_END = `${CMD_PREFIX}INTERACTION_END`;
export const CMD_VERIFY = `${CMD_PREFIX}VERIFY`;
export const CMD_LOTTERY = `${CMD_PREFIX}LOTTERY`;
export const CMD_LOTTERY_END = `${CMD_PREFIX}LOTTERY_END`;
export const CMD_PUNISH = `${CMD_PREFIX}PUNISH`;
export const CMD_ANCHOR_CANCEL = `${CMD_PREFIX}ANCHOR_CANCEL`;
export const CMD_ANCHOR_DELETE = `${CMD_PREFIX}ANCHOR_DELETE`;
export const CMD_LIVE_PAUSED = `${CMD_PREFIX}LIVE_PAUSED`;
export const CMD_LIVE_RESUMED = `${CMD_PREFIX}LIVE_RESUMED`;
export const CMD_LIVE_STOPPED = `${CMD_PREFIX}LIVE_STOPPED`;

/** 本批**明确不消费**的 cmd（计入 unparsed 而不是静默丢，理由见 `mapCmd` 分支） */
export const UNCONSUMED_CMDS: readonly string[] = Object.freeze([
  CMD_LIVE_PAUSED,
  CMD_LIVE_RESUMED,
  CMD_LOTTERY,
  CMD_LOTTERY_END,
  CMD_PUNISH,
  CMD_ANCHOR_CANCEL,
  CMD_ANCHOR_DELETE,
  CMD_LIVE_STOPPED,
]);

/** 「本包为什么没出事件」的内部分档（进状态面，不进事件） */
export const NOTE_MAPPED = "";
export const NOTE_UNPARSED = "unparsed-cmd";
export const NOTE_MALFORMED = "malformed-payload";
export const NOTE_DUPLICATE = "duplicate";
export const NOTE_CONTROL = "control-cmd";

export type MapNote =
  | typeof NOTE_MAPPED
  | typeof NOTE_UNPARSED
  | typeof NOTE_MALFORMED
  | typeof NOTE_DUPLICATE
  | typeof NOTE_CONTROL;

/**
 * 去重窗口容量（形制与取值同 enhancer：4096 条约盖一分钟真房频率，
 * 环形 FIFO 不做访问重排 ⇒ 超窗后的极老重复推送仍可能二次上屏，代价点名在此）。
 */
export const DEFAULT_DEDUP_CAPACITY = 4096;

type JsonMap = Record<string, unknown>;

const isMap = (v: unknown): v is JsonMap =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 有上限的去重集合（FIFO 环形，不做访问重排） */
export class DedupRing {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  readonly capacity: number;

  constructor(capacity: number = DEFAULT_DEDUP_CAPACITY) {
    this.capacity = capacity > 0 ? capacity : DEFAULT_DEDUP_CAPACITY;
  }

  /** 记录一枚 id 并报告它是否**已经**见过（true = 重复，调用方应丢弃） */
  add(id: string): boolean {
    if (id === "") return false; // 没有去重键时不拦：宁可重复上屏也不要漏弹幕
    if (this.seen.has(id)) return true;
    this.seen.add(id);
    this.order.push(id);
    if (this.order.length > this.capacity) {
      const drop = this.order.shift() as string;
      this.seen.delete(drop);
    }
    return false;
  }

  /** 当前窗口内的键数（测试读） */
  get size(): number {
    return this.seen.size;
  }
}

/** 一枚已解析的下行业务包（解析只做一次，控制信号与事件映射共用） */
export interface BizMessage {
  cmd: string;
  data: JsonMap;
}

/** 解析一枚 op=5 正文。非对象 / 无 cmd 一律 null（调用方计 malformed）。 */
export function parseMessage(body: string): BizMessage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isMap(raw)) return null;
  const cmd = typeof raw.cmd === "string" ? raw.cmd : "";
  if (cmd === "") return null;
  return { cmd, data: isMap(raw.data) ? raw.data : {} };
}

/**
 * 取 INTERACTION_END 的 `data.game_id`（服务端停推的控制信号）。
 *
 * 返回形制：`null` 表示这枚包不是停推信号；返回对象但 `gameId` 为空表示
 * **信号成立但无法归因**（缺字段），调用方要把它单独计数，不能当成「没收到停推」。
 *
 * 会话层必须拿 game_id 跟**在场场次**比对再决定重开：同一 app_id 下并发两场时，
 * 不比对就重开会把另一场的推送抢过来（T-3.4 验收点名的这条）。
 */
export function interactionEnd(message: BizMessage): { gameId: string } | null {
  if (message.cmd !== CMD_INTERACTION_END) return null;
  return { gameId: typeof message.data.game_id === "string" ? message.data.game_id : "" };
}

/** 去重键：官方把 msg_id 在部分接口族里发成数字、另一些发成串，因此两档都吃 */
function idText(d: JsonMap, ...keys: string[]): string {
  for (const key of keys) {
    const v = d[key];
    if (typeof v === "string" && v !== "") return v;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return String(Math.trunc(v));
  }
  return "";
}

/** 按给定顺序取第一个非空字符串（与 `numberField` 同一口径：空串算缺省） */
function textField(d: JsonMap, ...keys: string[]): { value: string } | null {
  for (const key of keys) {
    const v = d[key];
    if (typeof v === "string" && v !== "") return { value: v };
  }
  return null;
}

/**
 * 按给定顺序取第一个有限数字字段（JS 的 `a || b` 口径：0 视作缺省——
 * 指标 0 与「字段不在」在快照侧都渲染成 em dash，不必区分）。
 * 两轮扫描：先要非零，全为零才认第一个零值。
 */
function numberField(d: JsonMap, ...keys: string[]): { value: number } | null {
  for (const key of keys) {
    const v = d[key];
    if (typeof v === "number" && Number.isFinite(v) && v !== 0) return { value: v };
  }
  for (const key of keys) {
    const v = d[key];
    if (typeof v === "number" && Number.isFinite(v)) return { value: v };
  }
  return null;
}

/**
 * 开放平台身份键形制：`bilibili:open:<open_id>`。
 *
 * 为什么加前缀而不用裸 open_id：官方通道的 open_id 是**应用维度**串，与 enhancer 那路的
 * `bilibili:<uid>` 不同源；两条通道在同一天里先后用过时（切源、或官方拒了改跑非官方），
 * 台账与名单都按 openId 聚合，裸串会让两个 id 空间有机会撞名。
 * 为什么不用 `bilibili:<uid>`：官方通道**可能不下发 uid**（文档把 uid 列为兼容字段），
 * 拿它当主键就会在缺字段时整条丢；open_id 才是这一路的必填位。
 */
export function actorId(openId: string): string {
  return openId === "" ? "" : `bilibili:open:${openId}`;
}

/** 与 enhancer 侧同表（同一套现盘档位词，两处各自声明是为了摘除构建互不影响） */
export function guardTier(level: number): string {
  switch (Math.trunc(level)) {
    case 3:
      return "舰长";
    case 2:
      return "提督";
    case 1:
      return "总督";
    default:
      return "";
  }
}

export interface MapOutcome {
  /** 归一化事件的**原始**载荷；null 时 `note` 说明原因（调用方按 note 累加计数） */
  event: JsonMap | null;
  note: MapNote;
}

/**
 * 一条连接的事件流水（去重窗口按连接建，重连后重新开始）。
 * 计数由 `source.ts` 读进状态面（REQ-13 的「计入状态而不是静默丢」）。
 */
export class OpenEventFeed {
  readonly dedup: DedupRing;
  unparsed = 0;
  malformed = 0;
  dupes = 0;
  /** 被认出来但**不该上屏**的包数（INTERACTION_END / VERIFY 一类） */
  control = 0;

  constructor(dedupCapacity?: number) {
    this.dedup = new DedupRing(dedupCapacity);
  }

  /** 从 data 取公共身份四件套（键序 = `parseActor` 的输出序：openId, uid, nickname, face） */
  private actorOf(d: JsonMap): JsonMap | null {
    const key = actorId(typeof d.open_id === "string" ? d.open_id : "");
    if (key === "") return null;
    const actor: JsonMap = { openId: key };
    // hasUID=false 或 <=0 时不写 uid 键（契约侧 Actor.uid 是可选位，写 0 会变成「有 uid 且为 0」的假账）
    const uid = d.uid;
    if (typeof uid === "number" && Number.isFinite(uid) && uid > 0) actor.uid = uid;
    const nickname = typeof d.uname === "string" ? d.uname : "";
    if (nickname !== "") actor.nickname = nickname;
    const face = typeof d.face === "string" ? d.face : "";
    if (face !== "") actor.face = face;
    return actor;
  }

  map(message: BizMessage): MapOutcome {
    switch (message.cmd) {
      case CMD_DM:
        return this.danmu(message.data);
      case CMD_GIFT:
        return this.gift(message.data);
      case CMD_GUARD:
        return this.guard(message.data);
      case CMD_SUPER_CHAT:
        return this.superChat(message.data);
      case CMD_LIKE:
        return this.like(message.data);
      case CMD_ROOM_ENTER:
        // 进场提示**不上屏**（REQ-10 把它归到干扰项，只进台账），所以是 enter.note 而不是 chat.raw
        return this.enter(message.data);
      case CMD_LIVE_START:
        return this.liveState("started");
      case CMD_LIVE_END:
        return this.liveState("ended");
      case CMD_INTERACTION_END:
      case CMD_VERIFY:
        // 控制信号：认得、不当事件（INTERACTION_END 的处置在 source.ts，已在此之前截走）
        this.control += 1;
        return { event: null, note: NOTE_CONTROL };
      default:
        // 本批**明确不消费**（UNCONSUMED_CMDS 列出的八枚）：抽奖与处罚属运营提示（无契约事件
        // 类型可落），LIVE_PAUSED / LIVE_RESUMED 与 metric.live 的 started / ended 不是同一件事
        // （暂停 ≠ 关播，落到 ended 会把场次时长冻错）。计入 unparsed 而不是静默丢。
        this.unparsed += 1;
        return { event: null, note: NOTE_UNPARSED };
    }
  }

  private liveState(state: "started" | "ended"): MapOutcome {
    return { event: { t: "metric.live", state }, note: NOTE_MAPPED };
  }

  /**
   * LIVE_OPEN_PLATFORM_DM。
   *
   * 正文键按 `text` 取；官方文档另有把内容放在 `content` 的接口族（未在本通道证到），
   * 因此留第二档但**顺序不能反**：先 text 后 content。
   * `origin` 恒 "open"（REQ-16 的两值之一，且这条链路的合规标记就是它）。
   */
  private danmu(d: JsonMap): MapOutcome {
    if (this.dedup.add(idText(d, "msg_id", "id"))) {
      this.dupes += 1;
      return { event: null, note: NOTE_DUPLICATE };
    }
    const actor = this.actorOf(d);
    // open_id 缺失时**不**退化成 uid：两枚键不同源，退化会让同一个人出现两个身份。
    if (actor === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const content = textField(d, "text", "content");
    if (content === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    return {
      event: { t: "chat.raw", actor, text: content.value, origin: "open" },
      note: NOTE_MAPPED,
    };
  }

  /**
   * LIVE_OPEN_PLATFORM_SEND_GIFT。
   *
   * `coinValue` 取 `gift_price`（官方文档口径「礼物价格」）；单位**未做真机联调证实**，
   * 因此只透传不换算——在这里除以 100 等于把没证到的东西当成事实写进契约，
   * 而 REQ-13 的达标判定直接吃它。`count` 取 `gift_num`，缺省按 1（连击分片会省掉这一枚）。
   */
  private gift(d: JsonMap): MapOutcome {
    const name = textField(d, "gift_name", "giftName");
    if (name === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const coin = numberField(d, "gift_price", "price", "coin_value");
    if (coin === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const count = numberField(d, "gift_num", "num");
    const actor = this.actorOf(d);
    if (actor === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    // 契约侧 parseNormalized 对 event.gift **不要求** actor（requireActor 里没有它），
    // 带上会被剥掉；留着是为了与 enhancer 同形制，也让未来的礼物台账改动不必两处改。
    return {
      event: {
        t: "event.gift",
        actor,
        giftName: name.value,
        coinValue: coin.value,
        count: count?.value ?? 1,
      },
      note: NOTE_MAPPED,
    };
  }

  /**
   * LIVE_OPEN_PLATFORM_GUARD：档位词沿用现盘三档，表外的 guard_level 一律不发——
   * `tier` 是契约必填非空串，猜一档会把风控数据画成上舰。
   */
  private guard(d: JsonMap): MapOutcome {
    const level = d.guard_level;
    const tier = typeof level === "number" && Number.isFinite(level) ? guardTier(level) : "";
    if (tier === "") {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const actor = this.actorOf(d);
    if (actor === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const event: JsonMap = { t: "event.guard", actor, tier };
    const months = numberField(d, "num", "month");
    if (months !== null && months.value > 0) event.months = months.value;
    // 官方 GUARD 不带留言；留这一枚可选位是为「同一个人上舰时带了备注」的形制变化，
    // 取不到就不写键（契约允许 text 缺席）。
    const msg = textField(d, "msg", "text");
    if (msg !== null) event.text = msg.value;
    return { event, note: NOTE_MAPPED };
  }

  /** LIVE_OPEN_PLATFORM_SUPER_CHAT（`amount` 取 price，单位同上：透传不换算） */
  private superChat(d: JsonMap): MapOutcome {
    const amount = numberField(d, "price", "amount");
    if (amount === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const message = textField(d, "message", "text");
    if (message === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const actor = this.actorOf(d);
    if (actor === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    return {
      event: { t: "event.sc", actor, amount: amount.value, text: message.value },
      note: NOTE_MAPPED,
    };
  }

  /**
   * LIVE_OPEN_PLATFORM_LIKE → metric.like（契约只要 total，且它是**累计**语义）。
   *
   * 官方给的是 `total_count`（本场累计点赞数），而桩源那路发的是增量口径的 total：
   * 这里按「透传服务端给的累计数」处理，不做差分——差分要维护上一次读数，
   * 而重连后那条基线就不可信了（宁可显示平台自己的累计数）。
   */
  private like(d: JsonMap): MapOutcome {
    const total = numberField(d, "total_count", "count", "total");
    if (total === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    return { event: { t: "metric.like", total: total.value }, note: NOTE_MAPPED };
  }

  /**
   * LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER → enter.note（不上屏，REQ-10）。
   * 解不出身份键就计入 unparsed 而不是发空壳：enter.note 要求 actor.openId 非空。
   */
  private enter(d: JsonMap): MapOutcome {
    if (this.dedup.add(idText(d, "msg_id", "id"))) {
      this.dupes += 1;
      return { event: null, note: NOTE_DUPLICATE };
    }
    const actor = this.actorOf(d);
    if (actor === null) {
      this.unparsed += 1;
      return { event: null, note: NOTE_UNPARSED };
    }
    return { event: { t: "enter.note", actor }, note: NOTE_MAPPED };
  }
}

/** AUTH_REPLY（op=8）正文里的信封 `code`；正文不是 JSON 信封时回 null（不当认证成功） */
export function authReplyCode(body: string): number | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isMap(raw) || typeof raw.code !== "number" || !Number.isFinite(raw.code)) return null;
  return raw.code;
}

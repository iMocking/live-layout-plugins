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
export const CMD_DM_MIRROR = `${CMD_PREFIX}DM_MIRROR`;
export const CMD_SUPER_CHAT_DEL = `${CMD_PREFIX}SUPER_CHAT_DEL`;

/**
 * 本批**明确不消费**的 cmd（计入 unparsed 而不是静默丢，理由见 `mapCmd` 分支）
 *
 * 集合按一手实现的 cmd→回调表逐条对过（blivedm `blivedm/handlers.py:169-188` 的
 * `LIVE_OPEN_PLATFORM_*` 十条），官方文档 长链命令说明 同集。新增的两枚各自的理由：
 *  - `DM_MIRROR` = **跨房弹幕镜像**（同一份 `DanmakuMessage` 形制 + `is_mirror`），
 *    正文来自别的房间。落到本房的 `chat.raw` 会让 REQ-17 的名单匹配与台账串到别人的观众身上，
 *    而上屏会出现「我房里没人说过这句话」的行——所以显式不消费，而不是让它掉进 default。
 *    这一枚在 `mapCmd` 里**单列 case 与单列计数**（理由见 `NOTE_MIRROR`），因此它在此清单里
 *    表达的是「不消费」，不代表「走 default」。
 *  - `SUPER_CHAT_DEL` = 风控撤回 SC 留言（`message_id` 定位），本仓契约没有「撤回」事件型，
 *    已上屏的 SC 也不因它消失（REQ-10 只定义出现条件），因此计入 unparsed 而非伪装成映射成功。
 */
export const UNCONSUMED_CMDS: readonly string[] = Object.freeze([
  CMD_LIVE_PAUSED,
  CMD_LIVE_RESUMED,
  CMD_LOTTERY,
  CMD_LOTTERY_END,
  CMD_PUNISH,
  CMD_ANCHOR_CANCEL,
  CMD_ANCHOR_DELETE,
  CMD_LIVE_STOPPED,
  CMD_DM_MIRROR,
  CMD_SUPER_CHAT_DEL,
]);

/**
 * 「本包为什么没出事件」的内部分档（进状态面，不进事件）
 *
 * 集合的完备性由 `source.ts` 的 `countNote` 穷尽位钉住：这里加一档而那里少写一个 case，
 * 编译期就红。**没有** `default: break` 的余地——静默不计数正是本通道最难查的失效形制。
 */
export const NOTE_MAPPED = "";
export const NOTE_UNPARSED = "unparsed-cmd";
export const NOTE_MALFORMED = "malformed-payload";
export const NOTE_DUPLICATE = "duplicate";
export const NOTE_CONTROL = "control-cmd";
/**
 * 跨房镜像弹幕（`LIVE_OPEN_PLATFORM_DM_MIRROR`）专用档。
 *
 * 单独一档而不是并入 `unparsed-cmd` 的理由是可归因性：这一枚**出现即证明 DM 类型已在平台侧开通**
 * （镜像与正身同批下发），于是「台账里没有我的弹幕」在「mirror>0」与「全零」两种读数下
 * 是两个完全不同的结论（前者 = 我的房没弹幕 / 名单挡了，后者 = 平台没下发）。
 */
export const NOTE_MIRROR = "mirror-cmd";

export type MapNote =
  | typeof NOTE_MAPPED
  | typeof NOTE_UNPARSED
  | typeof NOTE_MALFORMED
  | typeof NOTE_DUPLICATE
  | typeof NOTE_CONTROL
  | typeof NOTE_MIRROR;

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
 * 身份位可能在 `user_info` 里的一类型：取顶层取不到的那几枚。
 * 只在顶层 open_id 缺席时调用，因此不会把「顶层已有身份」的包改判成嵌套形制。
 */
function nestedActorSource(d: JsonMap): JsonMap {
  const nested = d.user_info;
  return isMap(nested) ? nested : d;
}

/**
 * 「上舰时长（月）」的取法（DEC-113）。
 *
 * 一手实现把语义写死在字段注释里：`guard_num` 是「大航海数量」，而 `guard_unit`
 * 「正常单位为“月”，如为其他内容，无视 `guard_num` 以本字段内容为准，例如 `*3天`」
 * （`models/open_live.py:297-299`）。于是：
 *  - 单位含「月」（或单位缺席，形制未证到）⇒ `guard_num` 就是月数，照旧写；
 *  - 单位是别的口径（天/周）⇒ **不写 months**：把 3 天写成 3 个月会直接进台账与上屏，
 *    而契约允许该位缺席。此时只认显式的 `month` / `months` 键（若有）。
 * 单位文本本身不进事件（契约没有这一位），所以只用作判定，不外显。
 */
function guardMonths(d: JsonMap): number | null {
  const unit = typeof d.guard_unit === "string" ? d.guard_unit.trim() : "";
  if (unit !== "" && !unit.includes("月")) {
    const explicit = numberField(d, "month", "months");
    return explicit === null ? null : Math.trunc(explicit.value);
  }
  const num = numberField(d, "guard_num", "num", "month");
  return num === null ? null : Math.trunc(num.value);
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
  /** 跨房镜像弹幕数（`DM_MIRROR`）：非零即「平台确实把弹幕类型下发了」的证据 */
  mirror = 0;
  /**
   * LIKE 的自持累计流水（官方下发的是 2 秒窗口的**增量**，见 `like()`）；
   * 随 feed 实例存活 ⇒ 切源 / 重开项目会重置，代价在该方法注释里点名。
   */
  likeTotal = 0;

  constructor(dedupCapacity?: number) {
    this.dedup = new DedupRing(dedupCapacity);
  }

  /** 从 data 取公共身份四件套（键序 = `parseActor` 的输出序：openId, uid, nickname, face） */
  private actorOf(raw: JsonMap): JsonMap | null {
    /**
     * GUARD 的身份**不在顶层**：一手实现的 `GuardBuyMessage.from_command` 只从
     * `data.user_info` 里取 `open_id` / `uname` / `uface`（`models/open_live.py:316-322` 调
     * `UserInfo.from_dict(data['user_info'])`，该类字段见 `:266-275`），顶层只有
     * `guard_level` / `guard_num` / `guard_unit` / `price`。
     * 因此顶层取不到 open_id 时下探一层：不下探的话每一条上舰都会因「没有身份键」判
     * malformed——那是白丢数据，不是形制保守。其余九类身份在顶层，下探不会误伤
     * （它们没有 `user_info` 这枚键）。
     */
    const d = typeof raw.open_id === "string" && raw.open_id !== "" ? raw : nestedActorSource(raw);
    const key = actorId(typeof d.open_id === "string" ? d.open_id : "");
    if (key === "") return null;
    const actor: JsonMap = { openId: key };
    // hasUID=false 或 <=0 时不写 uid 键（契约侧 Actor.uid 是可选位，写 0 会变成「有 uid 且为 0」的假账）
    const uid = d.uid;
    if (typeof uid === "number" && Number.isFinite(uid) && uid > 0) actor.uid = uid;
    const nickname = typeof d.uname === "string" ? d.uname : "";
    if (nickname !== "") actor.nickname = nickname;
    /**
     * 头像键序 = **`uface` 在前**：官方长链的一手模型（blivedm `models/open_live.py` 的
     * `DanmakuMessage` / `GiftMessage` / `LikeMessage` 逐条 `data['uface']`）用的就是 `uface`，
     * 而 `face` 是主站非官方那路的键。两档都留：本通道没在真机证过其中任一枚会缺席，
     * 只认一种就会把「填对了」读成「没头像」。
     */
    const faceKey =
      typeof d.uface === "string" ? d.uface : typeof d.face === "string" ? d.face : "";
    if (faceKey !== "") actor.face = faceKey;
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
      case CMD_DM_MIRROR:
        // 跨房镜像弹幕：形制与 DM 同（blivedm 把它交给同一个 `DanmakuMessage` + `is_mirror` 标记），
        // 但正文来自**别的房间**。认得而**刻意不映射**——落进本房的 chat.raw 会把别人的观众
        // 写进我的台账，REQ-17 的名单匹配也会跟着串房。单列一档的理由见 NOTE_MIRROR。
        this.mirror += 1;
        return { event: null, note: NOTE_MIRROR };
      case CMD_SUPER_CHAT_DEL:
        // 风控撤回 SC 留言（按 `message_id` 定位）。本仓契约没有「撤回」型事件，已上屏的 SC
        // 也不因它消失（REQ-10 只定义出现条件），因此计入 unparsed 而不是伪装成映射成功。
        this.unparsed += 1;
        return { event: null, note: NOTE_UNPARSED };
      default:
        // 本批**明确不消费**（= UNCONSUMED_CMDS 里未在本 switch 单列 case 的那些，逐枚理由见该常量）：
        // 抽奖与处罚属运营提示（无契约事件类型可落），LIVE_PAUSED / LIVE_RESUMED 与 metric.live
        // 的 started / ended 不是同一件事（暂停 ≠ 关播，落到 ended 会把场次时长冻错）。
        // 计入 unparsed 而不是静默丢。陌生 cmd 同样落这里——因此本档的语义是
        // 「没出事件且不区分成因」，新增一档若不在上面单列 case 就会与它混计（DEC-113）。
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
   * **正文键序 = `msg` → `text` → `content`**（DEC-113 改判，旧形制把 `text` 放首位）：
   *  - 官方 长链命令说明 的 DM 字段表里正文列名是 `msg`（另有 `dm_type` 0=普通弹幕 / 1=表情包弹幕），
   *    文档未出现 `text` 这一枚键；
   *  - 一手实现同证：blivedm `models/open_live.py` 的 `DanmakuMessage.from_command` 逐条取
   *    `data['msg']`（写成 `data['text']` 会直接 KeyError），`openblive` / blivechat 的
   *    `LIVE_OPEN_PLATFORM_DM` 回调表也是这一枚。
   *  旧键 `text` / `content` **保留但不领先**：本通道至今没有一条真包证到过（现网 11 分钟
   *  packets 侧无货），删掉旧键等于把「我们从来没收到过」写成「线上一定是 msg」；而把 `msg`
   *  放在后面则会让每一条真弹幕都被判成 malformed-payload 静默丢掉——这正是本次要修的失效面。
   *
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
    const content = textField(d, "msg", "text", "content");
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
   * **单价键序 = `price` → `gift_price` → `coin_value`**（DEC-113 改判，旧形制把 `gift_price` 放首位）：
   * 一手实现 `GiftMessage.from_command` 逐条取 `data['price']`，而 `gift_price` 在官方长链的
   * 任何一类模型里都不存在（顶层只有 `r_price`）。`gift_price` / `coin_value` 留作回落
   * （后者是 enhancer 那路的键，两处同形制便于未来合并）。
   *
   * 单位按上游字段注释原样透传、**不除以 100**：`price` 的口径是「1000 = 1元 = 10电池」的
   * 金瓜子数，而契约侧 `coinValue` 与 enhancer 那路同为金瓜子口径（`internal/enhancer/mapping.go:231`
   * 取的是 `coin_value`/`price`），换算会打断 REQ-13 的礼物达标判定。
   * `r_price`（实际支付价值，打折礼物才与 `price` 不同）**故意不取**：达标判定问的是「值多少金瓜子」，
   * 拿实付价会让折扣礼物把一条 2000 金瓜子的礼物算成 1000。
   * `count` 取 `gift_num`，缺省按 1（连击分片会省掉这一枚）。
   */
  private gift(d: JsonMap): MapOutcome {
    const name = textField(d, "gift_name", "giftName");
    if (name === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const coin = numberField(d, "price", "gift_price", "coin_value");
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
    const months = guardMonths(d);
    if (months !== null && months > 0) event.months = months;
    // 官方 GUARD 不带留言（一手模型的字段表里没有正文位）；留这一枚可选位是为
    // 「同一个人上舰时带了备注」的形制变化，取不到就不写键（契约允许 text 缺席）。
    const msg = textField(d, "msg", "text");
    if (msg !== null) event.text = msg.value;
    return { event, note: NOTE_MAPPED };
  }

  /**
   * LIVE_OPEN_PLATFORM_SUPER_CHAT。
   *
   * **金额键序 = `rmb` → `price` → `amount`**（DEC-113 改判，旧形制把 `price` 放首位）：
   * 一手实现 `SuperChatMessage.from_command` 取的是 `rmb`，注释写明「支付金额(元)」
   * （`models/open_live.py:352-353`、`:381`），SC 模型里**没有** `price` 这枚键——
   * `price` 属于礼物与上舰那两类，且那里的单位是金瓜子（1000 = 1元）。
   *
   * 因此这里有个**单位混用的既有代价**，本批改不了只能点名：契约的 `event.sc.amount`
   * 没有声明单位（`packages/shared/src/events.ts:30`），enhancer 那路按
   * `internal/enhancer/mapping.go:316` 取 `amount`/`price`，主站那两枚都是「元」口径，
   * 与本通道的 `rmb`（元）一致；但**若线上真的下发的是金瓜子口径的 `price`**，
   * 回落臂会把 30000 记成 30000 元。取 `rmb` 领先正是为了让这条回落臂在真包里基本走不到。
   */
  private superChat(d: JsonMap): MapOutcome {
    const amount = numberField(d, "rmb", "price", "amount");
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
   * **官方给的是增量**（DEC-113 改判，旧形制把这里写成「服务端给的累计数，透传」）：
   * 一手实现 `LikeMessage` 读的字段是 `like_count`，注释逐字写着「对单个用户最近 2 秒的
   * 点赞次数聚合」（`models/open_live.py:440-441`、`:462`），并且该类**没有** `total_count`。
   * 而消费侧是**赋值**不是累加（`packages/shared/src/events.ts:442` 的
   * `next.likeTotal = event.total`），所以直接把增量当总数发出去，会让上屏的点赞数在
   * 每次聚合后**跌回个位数**——桩源那路不会暴露这一点，因为它自己维护的就是累计数
   * （`domain/event/timeline.ts:353-356` 是 `likeTotal += …` 后外显）。
   *
   * 因此这里自持一条累计流水 `likeTotal`：
   *  - 增量的绝对值进流水（负数与小数按 0 计，不让一条畸形包把累计数打回去）；
   *  - 若真包给的是绝对数（旧键 `total_count` / `count` / `total`），取 `max(流水, 该值)`
   *    ——重连后平台侧的更大累计数应当被采纳，而更小的一律视为陈旧读数。
   * 代价点名：流水按 **feed 实例**存活（每次 `start()` 新建），所以**切源或重开会重置**外显的
   * 点赞累计数。这是本通道唯一一条我们自持的累计位，写在这里而不是 metrics 层，
   * 是因为 metrics 层的 `likeTotal` 由事件驱动、拿不到「这是增量还是绝对数」这一层信息。
   */
  private like(d: JsonMap): MapOutcome {
    const delta = numberField(d, "like_count", "delta");
    if (delta !== null) {
      const inc = Math.trunc(delta.value);
      if (inc > 0) this.likeTotal += inc;
      return { event: { t: "metric.like", total: this.likeTotal }, note: NOTE_MAPPED };
    }
    const absolute = numberField(d, "total_count", "count", "total");
    if (absolute === null) {
      this.malformed += 1;
      return { event: null, note: NOTE_MALFORMED };
    }
    const value = Math.trunc(absolute.value);
    if (value > this.likeTotal) this.likeTotal = value;
    return { event: { t: "metric.like", total: this.likeTotal }, note: NOTE_MAPPED };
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

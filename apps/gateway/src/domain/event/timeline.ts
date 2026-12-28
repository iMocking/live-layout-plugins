/**
 * 桩源时间线（docs/02 §4.3 / T-1.1 / REQ-25 / REQ-10 / REQ-11 / DEC-7）
 *
 * **这是纯函数**：给定 `(seed, giftCoin)` 就得到一个完全确定的步骤数组。
 * 时钟、调度、socket 都不在这里（那些在 `infrastructure/source/stub-source.ts` 与
 * `interfaces/` 的两个门面），因为「同种子两次运行逐条一致」这条验收必须在没有定时器的地方判定。
 *
 * 时间线形状（§4.3 原文顺序，一步不增不减）：
 *   LIVE_START → 若干普通弹幕 → 上舰 → 边界值礼物（阈值-1 / 阈值 / 阈值+1）
 *   → 进场提示 → Super Chat → 点赞累计增长 → 一段 link.status: degraded 窗口
 *   → 恢复 → LIVE_END
 * 另外补三项（理由见 §4.3 与 docs/04 AC-A-26 的张力，已记录在交付说明里）：
 *   - `event.follow`：四类事件之一，DEC-20 明确「在桩数据中完整演示」；
 *   - `metric.extended`：§3.3 的 enhancer 三项（看过 / 在线 / 粉丝数），
 *     ops 层要演示这三行必须有数据前提（AC-A-26）；快照是否显示由 enhancer 开关门控（REQ-19）；
 *   - `pin.ask`：AC-A-26 要求序列覆盖四类事件，而翻牌 normally 由 ops 的
 *     `action.pin` 触发。桩里放一条**编排好的**翻牌，使纯桩序列自身即可断言四类。
 *
 * **骨架与内容分离**（T-1.1 的两条验收据此才同时成立）：
 *   - 骨架 = 各角色出现的次数与先后，写死在下面的 `*_STEPS` 常量里，与种子无关；
 *   - 内容 = 昵称 / 文本 / 数值 / 每步之间的毫秒间隔，由种子决定。
 *   「同种子逐条一致」由 rng 的确定性保证；「不同种子序列不同」由内容差异保证，
 *   而不是靠「换个种子就换个结构」——那种时间线没法用来演示固定的四类上屏序列。
 *
 * 数值纪律：源码里不出现 6~10 位裸数字（REQ-1 的字面量扫描覆盖测试与源码），
 * 所有边界值都由 `giftCoin` 算出来；`uid` 用小整数表达「兼容位存在与否」而不是真 uid。
 */
import type { Actor, LinkStatus, Normalized } from "@soforge/live-layout-shared/server";
import { createRng, rngInt, rngPick, type Rng } from "./rng.js";

/** 每个步骤在时间线上的用途；断言与日志都靠它，而不是靠下标 */
export type StubRole =
  | "live-start"
  | "chat-raw"
  | "chat-cmd"
  | "guard"
  | "gift-under"
  | "gift-at"
  | "gift-over"
  | "gift-batch"
  | "follow"
  | "enter"
  | "super-chat"
  | "like"
  | "extended"
  | "degraded"
  | "recovered"
  | "pin"
  | "live-end";

export interface StubEventStep {
  kind: "event";
  /** 相对场次起点（ms），单调递增 */
  atMs: number;
  role: StubRole;
  message: Normalized;
  /** 候选翻牌编号（仅 chat.cmd / chat.raw 有） */
  candidateOrdinal?: number;
}

export interface StubStatusStep {
  kind: "status";
  atMs: number;
  role: Extract<StubRole, "degraded" | "recovered">;
  status: LinkStatus;
}

export type StubStep = StubEventStep | StubStatusStep;

export interface StubTimeline {
  seed: number;
  giftCoin: number;
  steps: StubStep[]; /** 场次总时长（ms），= 最后一步的 atMs */
  spanMs: number;
  /** degraded 窗口的 [起点, 终点]，用于「至少一次断链窗口」的断言 */
  degraded: { fromMs: number; toMs: number };
  /** 各角色出现次数，便于状态端点与测试直接读 */
  roleCounts: Record<StubRole, number>;
}

export interface StubTimelineOptions {
  seed: number;
  /** 礼物金瓜子阈值（REQ-11）；边界值礼物按它算，不写死 */
  giftCoin: number;
}

/** 弹幕类消息（翻牌候选的唯一来源） */
type ChatMessage = Extract<Normalized, { t: "chat.cmd" | "chat.raw" }>;

/** 候选项：消息 + 它在合并编号空间里的序号，供编排翻牌时原样复用 */
interface ChatCandidate {
  message: ChatMessage;
  ordinal: number;
}

/* 假素材：一眼假，绝不可能是真昵称 / 真房间号 / 真身份码（REQ-1） */
const VIEWER_NICKNAMES = [
  "示例观众甲",
  "示例观众乙",
  "示例观众丙",
  "示例观众丁",
  "示例观众戊",
  "示例观众己",
] as const;

const GIFT_NAMES = ["小心心", "小电视", "辣条", "大会员卡"] as const;
const CHAT_TEXTS = [
  "主播这局打得稳",
  "求讲解一下出装",
  "画面边框好帅",
  "刚进来，现在打到哪了",
  "这个布局是新的吗",
] as const;
const ASK_TEXTS = [
  "能把刚才那波复盘一下吗",
  "边框颜色能不能换成青色",
  "下一首放什么歌",
  "求介绍一下插件怎么用",
] as const;
const SC_TEXTS = ["支持主播，一直看你打", "祝直播顺利，上舰了", "这段太精彩了"] as const;
const GUARD_TIERS = ["总督", "提督", "舰长"] as const;

/** §3.3 里只能来自非官方通道的三项；桩按此顺序各发一条，ops 层才有东西可演示 */
const EXTENDED_KEYS = ["watched", "online", "fans"] as const;

/*
 * 骨架：每个角色在时间线里出现几次。**故意不看种子** —— docs/02 §4.3 把顺序写成了脚本，
 * 而验收要求「不同种子产出不同序列」只落在内容上（否则同一场演示换种子就换了结构，
 * overlay / ops 两侧无法比对同一事实，REQ-25 失效）。
 * §4.3 的「若干」在这里定量化为下面的常数。
 */
const CHAT_RAW_STEPS = 4;
const CHAT_CMD_STEPS = 3;
const ENTER_STEPS = 2;
/** degraded 之前的点赞条数；恢复后再补一条（见第 9 步） */
const LIKE_STEPS = 3;
/** degraded 窗口长度基数（ms）：取一个肉眼可见、又不把演示拖长的量级 */
const DEGRADED_STEP_MS = 1000;
/** 恢复与下一条事件之间的最小间隔，保证「窗口内无事件」在毫秒上可断言 */
const RECOVERY_GAP_MS = 400;

const ROLE_ORDER: StubRole[] = [
  "live-start",
  "chat-raw",
  "chat-cmd",
  "guard",
  "gift-under",
  "gift-at",
  "gift-over",
  "gift-batch",
  "follow",
  "enter",
  "super-chat",
  "like",
  "extended",
  "degraded",
  "recovered",
  "pin",
  "live-end",
];

function emptyRoleCounts(): Record<StubRole, number> {
  return Object.fromEntries(ROLE_ORDER.map((r) => [r, 0])) as Record<StubRole, number>;
}

/**
 * 候选翻牌的稳定编号。**编号跨 chat.cmd / chat.raw 合并计数**（T-2.5 的候选列表把两种来源
 * 混在同一列里展示），不是每类各数一遍。Hub 广播候选事件时用同一个口径记账，
 * 于是 ops 看到的 refId 与桩里编排好的 `pin.ask.refId` 落在同一个 id 空间里
 * （契约里 `chat.cmd` / `chat.raw` 没有 id 字段 —— 这是共享包的一个缺口）。
 */
export function candidateRefId(type: "chat.cmd" | "chat.raw", ordinal: number): string {
  const short = type === "chat.cmd" ? "cmd" : "raw";
  return `ask-${short}-${ordinal}`;
}

/** 解析 `candidateRefId()` 的产物；不是候选编号时返回 null */
export function parseCandidateRefId(
  refId: string,
): { type: "chat.cmd" | "chat.raw"; ordinal: number } | null {
  const m = /^ask-(cmd|raw)-([0-9]{1,4})$/.exec(refId);
  if (!m) return null;
  return { type: m[1] === "cmd" ? "chat.cmd" : "chat.raw", ordinal: Number(m[2]) };
}

/**
 * 主体标识：`openId` 必填（规范字段），`uid` 只有部分主体带（REQ-35 / DEC-25 的负样本来源）。
 * 至少一个 actor 只有 openId、没有 nickname，用来喂 AC-A-27。
 */
function makeActor(rng: Rng, index: number): Actor {
  const openId = `stub-openid-${rngTagPair(rng, index)}`;
  const actor: Actor = { openId };
  if (index % 3 !== 0) actor.uid = 1000 + index * 7;
  if (index % 4 !== 3) actor.nickname = rngPick(rng, VIEWER_NICKNAMES);
  return actor;
}

function rngTagPair(rng: Rng, index: number): string {
  const a = rngPick(rng, ["v", "k", "m", "t", "m", "q"]);
  const b = (index + 1).toString(36);
  const c = rngPick(rng, ["1", "2", "3", "4", "7", "8"]);
  return `${a}${b}${c}`;
}

/** 单调推进时间线游标 */
class Cursor {
  private value = 0;
  get at(): number {
    return this.value;
  }
  advance(rng: Rng, min: number, max: number): number {
    this.value += rngInt(rng, min, max);
    return this.value;
  }
  set(value: number): number {
    this.value = Math.max(this.value, value);
    return this.value;
  }
}

/**
 * 构造桩时间线。同一个 `(seed, giftCoin)` 永远返回同样的步骤序列。
 */
export function buildStubTimeline(opts: StubTimelineOptions): StubTimeline {
  const { seed, giftCoin } = opts;
  const rng = createRng(seed);
  const steps: StubStep[] = [];
  const counts = emptyRoleCounts();
  const cursor = new Cursor();
  let actorIndex = 0;

  const push = (
    role: StubRole,
    atMs: number,
    message: Normalized,
    extra: { candidateOrdinal?: number } = {},
  ): void => {
    steps.push({ kind: "event", atMs, role, message, ...extra });
    counts[role] += 1;
  };

  /* 1) LIVE_START */
  push("live-start", cursor.set(0), { t: "metric.live", state: "started" });

  /* 2) 若干普通弹幕（干扰消息 + 翻牌候选来源，REQ-16 / DEC-19）
     候选编号是**跨 chat.cmd / chat.raw 合并计数**的：Hub 的候选集合也是这个口径
     （T-2.5 的候选列表把两种来源混在一列里），桩里编排好的 refId 与 Hub 现场生成的
     refId 因此落在同一个 id 空间。`askCandidates` 同时留住了每条候选的消息，
     第 10 步的编排翻牌直接从里面取目标，于是 refId / actor / text 三者必然与那条弹幕一致。 */
  const askCandidates: ChatCandidate[] = [];
  let askOrdinal = 0;
  for (let i = 0; i < CHAT_RAW_STEPS; i += 1) {
    actorIndex += 1;
    askOrdinal += 1;
    // 默认 enhancer 关闭，所以普通弹幕标 open；最后一条留给 unofficial 演示来源标注（REQ-16）
    const origin = i === CHAT_RAW_STEPS - 1 ? "unofficial" : "open";
    const message: ChatCandidate["message"] = {
      t: "chat.raw",
      actor: makeActor(rng, actorIndex),
      text: rngPick(rng, CHAT_TEXTS),
      origin,
    };
    push("chat-raw", cursor.advance(rng, 600, 1800), message, { candidateOrdinal: askOrdinal });
    askCandidates.push({ message, ordinal: askOrdinal });
  }
  for (let i = 0; i < CHAT_CMD_STEPS; i += 1) {
    actorIndex += 1;
    askOrdinal += 1;
    const message: ChatCandidate["message"] = {
      t: "chat.cmd",
      actor: makeActor(rng, actorIndex),
      text: rngPick(rng, ASK_TEXTS),
    };
    push("chat-cmd", cursor.advance(rng, 500, 1500), message, { candidateOrdinal: askOrdinal });
    askCandidates.push({ message, ordinal: askOrdinal });
  }

  /* 3) 上舰（四类之一，REQ-10） */
  actorIndex += 1;
  push("guard", cursor.advance(rng, 900, 2200), {
    t: "event.guard",
    actor: makeActor(rng, actorIndex),
    tier: rngPick(rng, GUARD_TIERS),
    months: rngInt(rng, 1, 12),
    text: "示例上舰留言",
  });

  /* 3b) 新关注（DEC-20：真实通道给不了，桩里完整演示） */
  actorIndex += 1;
  push("follow", cursor.advance(rng, 600, 1600), {
    t: "event.follow",
    actor: makeActor(rng, actorIndex),
  });

  /* 4) 边界值礼物：阈值-1 / 阈值 / 阈值+1（REQ-11 的三条判定边界） */
  for (const [role, coinValue] of [
    ["gift-under", giftCoin - 1],
    ["gift-at", giftCoin],
    ["gift-over", giftCoin + 1],
  ] as const) {
    actorIndex += 1;
    push(role, cursor.advance(rng, 400, 1200), {
      t: "event.gift",
      actor: makeActor(rng, actorIndex),
      giftName: rngPick(rng, GIFT_NAMES),
      // count 恒为 1：让「单件价值」与「批量总价值」两种阈值口径重合（docs/03 未写明取哪个）
      coinValue: Math.max(0, coinValue),
      count: 1,
    });
  }
  /* 4b) 多件礼物：单价与总价在 AC-A-12 的三档阈值（1 / 默认 / 999_999 上限档）下判定一致 */
  actorIndex += 1;
  push("gift-batch", cursor.advance(rng, 400, 1200), {
    t: "event.gift",
    actor: makeActor(rng, actorIndex),
    giftName: rngPick(rng, GIFT_NAMES),
    coinValue: 6000,
    count: 2,
  });

  /* 5) 进场提示（官方 LIVE_ROOM_ENTER，不上屏，REQ-10 的干扰项） */
  for (let i = 0; i < ENTER_STEPS; i += 1) {
    actorIndex += 1;
    push("enter", cursor.advance(rng, 300, 1100), {
      t: "enter.note",
      actor: makeActor(rng, actorIndex),
    });
  }

  /* 6) Super Chat */
  actorIndex += 1;
  push("super-chat", cursor.advance(rng, 900, 2400), {
    t: "event.sc",
    actor: makeActor(rng, actorIndex),
    amount: rngInt(rng, 30, 400) * 10,
    text: rngPick(rng, SC_TEXTS),
  });

  /* 6b) 扩展指标（§3.3 的 enhancer 三项，各一条）。
     桩**照发**这些事件——ops 层要演示这三行必须有数据前提（AC-A-26）；
     它们是否进入快照由 `enhancer.enabled` 门控（REQ-19 的「默认关」= 快照里是 null，
     渲染层据此画 em dash，REQ-14）。 */
  for (const key of EXTENDED_KEYS) {
    push("extended", cursor.advance(rng, 500, 1600), {
      t: "metric.extended",
      key,
      // 数值刻意保持 5 位以内：6~10 位裸数字是房间号形态（REQ-1 的扫描形态）
      value: key === "online" ? rngInt(rng, 12, 300) : rngInt(rng, 880, 9999),
    });
  }

  /* 7) 点赞累计增长（严格递增的累计值，REQ-9） */
  let likeTotal = rngInt(rng, 20, 200);
  for (let i = 0; i < LIKE_STEPS; i += 1) {
    likeTotal += rngInt(rng, 5, 80);
    push("like", cursor.advance(rng, 400, 1400), { t: "metric.like", total: likeTotal });
  }

  /* 8) 一段 degraded 窗口：窗口内**不发任何事件**，这正是「最后已知值」要演示的东西（DEC-12） */
  const degradedFrom = cursor.advance(rng, 1200, 2600);
  const degradedSpan = rngInt(rng, 4, 9) * DEGRADED_STEP_MS;
  steps.push({
    kind: "status",
    atMs: degradedFrom,
    role: "degraded",
    status: {
      kind: "stub",
      state: "degraded",
      degraded: true,
      reasonCode: "stub-link-drop",
      sinceTs: degradedFrom,
      lastEventTs: degradedFrom,
    },
  });
  counts.degraded += 1;

  /* 9) 恢复：先回 status，再补一条点赞累计，证明「恢复后自动回到实时值」（T-1.7） */
  const recoveredAt = degradedFrom + degradedSpan;
  steps.push({
    kind: "status",
    atMs: recoveredAt,
    role: "recovered",
    status: {
      kind: "stub",
      state: "connected",
      degraded: false,
      reasonCode: "stub-link-restored",
      sinceTs: recoveredAt,
      lastEventTs: recoveredAt,
    },
  });
  counts.recovered += 1;
  likeTotal += rngInt(rng, 10, 90);
  push("like", cursor.set(recoveredAt + RECOVERY_GAP_MS), { t: "metric.like", total: likeTotal });

  /* 10) 编排好的翻牌（REQ-12 / DEC-19）：目标取自真实候选表，
     于是 refId 一定落在候选编号空间内，actor / text 与那条弹幕逐字一致 ——
     「翻牌指向存在的候选」由此构造性成立，而不是靠编号算得对。 */
  const target = rngPick(rng, askCandidates);
  push("pin", cursor.advance(rng, 700, 1800), {
    t: "pin.ask",
    actor: { ...target.message.actor },
    text: target.message.text,
    refId: candidateRefId(target.message.t, target.ordinal),
  });

  /* 11) LIVE_END（§3.1 `session.end` 由网关在这个事件之后广播） */
  push("live-end", cursor.advance(rng, 900, 2400), { t: "metric.live", state: "ended" });

  const last = steps[steps.length - 1];
  return {
    seed,
    giftCoin,
    steps,
    spanMs: last ? last.atMs : 0,
    degraded: { fromMs: degradedFrom, toMs: recoveredAt },
    roleCounts: counts,
  };
}

/** 时间线里所有事件的载荷投影（忽略时刻），用于「换种子序列不同」的强断言 */
export function timelineEvents(timeline: StubTimeline): Normalized[] {
  return timeline.steps.filter((s): s is StubEventStep => s.kind === "event").map((s) => s.message);
}

/** 断言用的稳定序列化：把消息按下标拼接，不含任何随机源 */
export function timelineDigest(timeline: StubTimeline): string {
  return timeline.steps.map((s) => `${s.atMs}#${s.kind}#${s.role}`).join("|");
}

/**
 * 阈值判定（REQ-11）：实现已上收到 `packages/shared/src/events.ts`，因为观众可见层要按同一条
 * 式子筛事件流条目（T-1.5），两份 `coinValue * count` 迟早漂。本文件按原名具名再导出，
 * 网关侧既有引用（`domain/event/metrics-view.ts` / `infrastructure/source/stub-source.ts` / 用例）不必改说明符。
 * 桩时间线保证 count=1 的边界值礼物在两种口径下结论一致，见测试
 * `边界值礼物在两种阈值口径下判定一致`。
 */
export { giftQualifiedValue, isGiftQualified } from "@soforge/live-layout-shared/server";

/**
 * 桩源时间线（docs/02 §4.3 / T-1.1 / REQ-25 / REQ-10 / REQ-11 / DEC-7）
 *
 * **这是纯函数**：给定 `(seed, giftCoin)` 就得到一个完全确定的步骤数组。
 * 时钟、调度、socket 都不在这里（那些在 stub-source.ts / server.ts），
 * 因为「同种子两次运行逐条一致」这条验收必须在没有定时器的地方判定。
 *
 * 时间线形状（§4.3 原文顺序，一步不增不减）：
 *   LIVE_START → 若干普通弹幕 → 上舰 → 边界值礼物（阈值-1 / 阈值 / 阈值+1）
 *   → 进场提示 → Super Chat → 点赞累计增长 → 一段 link.status: degraded 窗口
 *   → 恢复 → LIVE_END
 * 另外补两项（理由见 §4.3 与 docs/04 AC-A-26 的张力，已记录在交付说明里）：
 *   - `event.follow`：四类事件之一，DEC-20 明确「在桩数据中完整演示」；
 *   - `pin.ask`：AC-A-26 要求序列覆盖四类事件，而翻牌 normally 由 ops 的
 *     `action.pin` 触发。桩里放一条**编排好的**翻牌，使纯桩序列自身即可断言四类。
 *
 * 数值纪律：源码里不出现 6~10 位裸数字（REQ-1 的字面量扫描覆盖测试与源码），
 * 所有边界值都由 `giftCoin` 算出来；`uid` 用小整数表达「兼容位存在与否」而不是真 uid。
 */
import type { Actor, LinkStatus, Normalized } from "@live-layout/shared/server";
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
  steps: StubStep[];  /** 场次总时长（ms），= 最后一步的 atMs */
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
const SC_TEXTS = [
  "支持主播，一直看你打",
  "祝直播顺利，上舰了",
  "这段太精彩了",
] as const;
const GUARD_TIERS = ["总督", "提督", "舰长"] as const;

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
 * 候选翻牌的稳定编号。网关广播候选事件时用同一个函数记账，
 * 于是 ops 看到的 refId 与桩里编排好的 `pin.ask.refId` 落在同一个 id 空间里
 * （契约里 `chat.cmd` / `chat.raw` 没有 id 字段 —— 这是共享包的一个缺口）。
 */
export function candidateRefId(type: "chat.cmd" | "chat.raw", ordinal: number): string {
  const short = type === "chat.cmd" ? "cmd" : "raw";
  return `ask-${short}-${ordinal}`;
}

/** 解析 `candidateRefId()` 的产物；不是候选编号时返回 null */
export function parseCandidateRefId(refId: string): { type: "chat.cmd" | "chat.raw"; ordinal: number } | null {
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

  /* 2) 若干普通弹幕（干扰消息 + 翻牌候选来源，REQ-16 / DEC-19） */
  const rawCount = rngInt(rng, 3, 6);
  const cmdCount = rngInt(rng, 2, 4);
  let rawOrdinal = 0;
  let cmdOrdinal = 0;
  for (let i = 0; i < rawCount; i += 1) {
    actorIndex += 1;
    rawOrdinal += 1;
    // 默认 enhancer 关闭，所以普通弹幕标 open；最后一条留给 unofficial 演示来源标注（REQ-16）
    const origin = i === rawCount - 1 ? "unofficial" : "open";
    push(
      "chat-raw",
      cursor.advance(rng, 600, 1800),
      {
        t: "chat.raw",
        actor: makeActor(rng, actorIndex),
        text: rngPick(rng, CHAT_TEXTS),
        origin,
      },
      { candidateOrdinal: rawOrdinal },
    );
  }
  const cmdOrdinals: number[] = [];
  for (let i = 0; i < cmdCount; i += 1) {
    actorIndex += 1;
    cmdOrdinal += 1;
    cmdOrdinals.push(cmdOrdinal);
    push(
      "chat-cmd",
      cursor.advance(rng, 500, 1500),
      { t: "chat.cmd", actor: makeActor(rng, actorIndex), text: rngPick(rng, ASK_TEXTS) },
      { candidateOrdinal: cmdOrdinal },
    );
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
  push("follow", cursor.advance(rng, 600, 1600), { t: "event.follow", actor: makeActor(rng, actorIndex) });

  /* 4) 边界值礼物：阈值-1 / 阈值 / 阈值+1（REQ-11 的三条判定边界） */
  for (const [role, coinValue] of [
    ["gift-under", giftCoin - 1],
    ["gift-at", giftCoin],
    ["gift-over", giftCoin + 1],
  ] as const) {
    actorIndex += 1;
    push(
      role,
      cursor.advance(rng, 400, 1200),
      {
        t: "event.gift",
        actor: makeActor(rng, actorIndex),
        giftName: rngPick(rng, GIFT_NAMES),
        // count 恒为 1：让「单件价值」与「批量总价值」两种阈值口径重合（docs/03 未写明取哪个）
        coinValue: Math.max(0, coinValue),
        count: 1,
      },
    );
  }
  /* 4b) 多件礼物：单价与总价在 AC-A-12 的三档阈值（1 / 5000 / 999999）下判定一致 */
  actorIndex += 1;
  push("gift-batch", cursor.advance(rng, 400, 1200), {
    t: "event.gift",
    actor: makeActor(rng, actorIndex),
    giftName: rngPick(rng, GIFT_NAMES),
    coinValue: 6000,
    count: 2,
  });

  /* 5) 进场提示（官方 LIVE_ROOM_ENTER，不上屏，REQ-10 的干扰项） */
  const enterCount = rngInt(rng, 1, 3);
  for (let i = 0; i < enterCount; i += 1) {
    actorIndex += 1;
    push("enter", cursor.advance(rng, 300, 1100), { t: "enter.note", actor: makeActor(rng, actorIndex) });
  }

  /* 6) Super Chat */
  actorIndex += 1;
  push("super-chat", cursor.advance(rng, 900, 2400), {
    t: "event.sc",
    actor: makeActor(rng, actorIndex),
    amount: rngInt(rng, 30, 400) * 10,
    text: rngPick(rng, SC_TEXTS),
  });

  /* 7) 点赞累计增长（严格递增的累计值，REQ-9） */
  let likeTotal = rngInt(rng, 20, 200);
  const likeSteps = rngInt(rng, 3, 5);
  for (let i = 0; i < likeSteps; i += 1) {
    likeTotal += rngInt(rng, 5, 80);
    push("like", cursor.advance(rng, 400, 1400), { t: "metric.like", total: likeTotal });
  }

  /* 8) 一段 degraded 窗口：窗口内**不发任何事件**，这正是「最后已知值」要演示的东西（DEC-12） */
  const degradedFrom = cursor.advance(rng, 1200, 2600);
  const degradedSpan = rngInt(rng, 4, 9) * 1000;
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
  push("like", cursor.set(recoveredAt + 400), { t: "metric.like", total: likeTotal });

  /* 10) 编排好的翻牌（REQ-12 / DEC-19）：指向时间线里真实存在的一条候选 */
  const pinTargetOrdinal = cmdOrdinals.length > 0 ? rngPick(rng, cmdOrdinals) : 1;
  actorIndex += 1;
  push("pin", cursor.advance(rng, 700, 1800), {
    t: "pin.ask",
    actor: makeActor(rng, actorIndex),
    text: rngPick(rng, ASK_TEXTS),
    refId: candidateRefId("chat.cmd", pinTargetOrdinal),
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
 * 阈值判定（REQ-11 的网关侧单一实现）：礼物的**批量总价值 ≥ 阈值** 才算达标。
 * 桩时间线保证 count=1 的边界值礼物在两种口径下结论一致，见测试
 * `边界值礼物在两种阈值口径下判定一致`。
 */
export function giftQualifiedValue(event: Extract<Normalized, { t: "event.gift" }>): number {
  return event.coinValue * event.count;
}

export function isGiftQualified(
  event: Extract<Normalized, { t: "event.gift" }>,
  giftCoin: number,
): boolean {
  return giftQualifiedValue(event) >= giftCoin;
}

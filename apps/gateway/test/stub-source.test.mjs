/**
 * T-1.1 StubSource 验收（docs/03「同一种子两次运行产出逐条一致的事件序列；不同种子产出不同序列。
 * 快照须含至少 1 条未达阈值礼物与 1 段 degraded 窗口」+ docs/02 §4.3 时间线 + REQ-25 / REQ-20 / DEC-7）
 *
 * 确定性用**深比较逐条**断言，不比哈希摘要（摘要相等不代表逐条相等）；
 * 摘要只作为额外的第二重证据。所有时间走 ManualScheduler，因此本文件没有任何 sleep。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_GIFT_COIN,
  ENHANCER_ONLY_KEYS,
  ENVELOPE_VERSION,
  METRIC_KEYS,
  classifyEnvelope,
  fromEnvelope,
} from "@soforge/live-layout-shared/server";
import {
  ManualScheduler,
  StubSource,
  buildStubTimeline,
  candidateRefId,
  giftQualifiedValue,
  isGiftQualified,
  parseCandidateRefId,
  timelineDigest,
  timelineEvents,
} from "../../../dist/gateway-node/index.js";

const FIXED_NOW = 1_700_000_000_000;
/**
 * 种子是任意整数，但 8 位纯数字正是房间号形态，会撞 `room-id-literal` 的字面量扫描
 * （REQ-1 / AC-A-01 的扫描面含测试源码）。用数字分隔符写同值，不改语义。
 */
const SEED_REPLAY = 2026_01_01;
const ctxFor = (seed) => ({
  roomRef: "primary",
  codeRef: "host",
  seed,
  enhancer: { enabled: false, ackRisk: false },
  now: () => FIXED_NOW,
});

async function run(seed, { giftCoin = DEFAULT_GIFT_COIN, paceScale = 0 } = {}) {
  const scheduler = new ManualScheduler();
  const source = new StubSource({ giftCoin, scheduler, paceScale });
  await source.start(ctxFor(seed));
  scheduler.runAll();
  return { source, scheduler, emissions: source.emissions() };
}

/** 逐条比较用的投影：丢掉源内 seq/ts 之外的全部信息都要一致 */
function projection(emissions) {
  return emissions.map((e) => ({
    atMs: e.atMs,
    role: e.role,
    envelope: {
      v: e.envelope.v,
      type: e.envelope.type,
      source: e.envelope.source,
      ts: e.envelope.ts,
      payload: e.envelope.payload,
    },
  }));
}

const cleanups = [];
after(() => {
  for (const fn of cleanups) fn();
});

test("同一种子两次运行：事件序列逐条一致（深比较，不是摘要比较）", async () => {
  const a = await run(SEED_REPLAY);
  const b = await run(SEED_REPLAY);
  const pa = projection(a.emissions);
  const pb = projection(b.emissions);
  assert.equal(pa.length, pb.length);
  assert.ok(pa.length > 10, `时间线应当有足够条目，实际 ${pa.length}`);
  // 逐条断言，失败时报出第几条，而不是只说「数组不等」
  for (let i = 0; i < pa.length; i += 1) {
    assert.deepEqual(
      pa[i],
      pb[i],
      `第 ${i} 条不一致：${JSON.stringify(pa[i])} vs ${JSON.stringify(pb[i])}`,
    );
  }
  assert.deepEqual(pa, pb);
  // 源内 seq 也逐条一致
  assert.deepEqual(
    a.emissions.map((e) => e.envelope.seq),
    b.emissions.map((e) => e.envelope.seq),
  );
  assert.equal(
    timelineDigest(a.source.currentTimeline()),
    timelineDigest(b.source.currentTimeline()),
  );
});

test("不同种子产出不同序列（同长度、同骨架、内容不同）", async () => {
  const a = await run(11);
  const b = await run(12);
  const pa = projection(a.emissions);
  const pb = projection(b.emissions);
  assert.deepEqual(
    pa.map((e) => e.role),
    pb.map((e) => e.role),
    "角色骨架应与种子无关：时间线结构是编排出来的，不是掷出来的",
  );
  assert.notDeepEqual(pa, pb, "不同种子必须产出不同的事件内容");
  assert.notEqual(
    timelineDigest(a.source.currentTimeline()),
    timelineDigest(b.source.currentTimeline()),
  );
});

test("时间线结构在种子变化时保持稳定（角色计数与阈值边界都在）", () => {
  for (const seed of [0, 1, 7, 999, SEED_REPLAY]) {
    const t = buildStubTimeline({ seed, giftCoin: DEFAULT_GIFT_COIN });
    assert.equal(t.roleCounts["live-start"], 1, `seed ${seed} 的开场应当恰好一次`);
    assert.equal(t.roleCounts["live-end"], 1, `seed ${seed} 的关播应当恰好一次`);
    for (const role of [
      "gift-under",
      "gift-at",
      "gift-over",
      "enter",
      "super-chat",
      "like",
      "degraded",
      "recovered",
    ]) {
      assert.ok(t.roleCounts[role] >= 1, `seed ${seed} 缺少 ${role}`);
    }
    assert.ok(t.roleCounts["chat-raw"] + t.roleCounts["chat-cmd"] >= 2, "普通弹幕至少若干条");
  }
});

test("§4.3 顺序：LIVE_START → 弹幕 → 上舰 → 边界礼物 → 进场 → SC → 点赞 → degraded → 恢复 → LIVE_END", () => {
  const t = buildStubTimeline({ seed: 5, giftCoin: DEFAULT_GIFT_COIN });
  const roles = t.steps.map((s) => s.role);
  const order = [
    "live-start",
    "chat-raw",
    "guard",
    "gift-under",
    "gift-at",
    "gift-over",
    "enter",
    "super-chat",
    "like",
    "degraded",
    "recovered",
    "live-end",
  ];
  let cursor = -1;
  for (const role of order) {
    const at = roles.indexOf(role, cursor + 1);
    assert.ok(
      at > cursor,
      `${role} 应该出现在 ${roles.slice(0, cursor + 1).join(">")} 之后，实际序列 ${roles.join(">")}`,
    );
    cursor = at;
  }
  // 至少若干条普通弹幕在 上舰 之前
  const firstGuard = roles.indexOf("guard");
  const chatsBefore = roles
    .slice(0, firstGuard)
    .filter((r) => r === "chat-raw" || r === "chat-cmd").length;
  assert.ok(chatsBefore >= 2, `上舰前应有若干普通弹幕，实际 ${chatsBefore}`);
  // atMs 单调不减
  let prev = -1;
  for (const step of t.steps) {
    assert.ok(step.atMs >= prev, `atMs 必须单调不减：${step.atMs} < ${prev}`);
    prev = step.atMs;
  }
});

test("边界值礼物恰好是 阈值-1 / 阈值 / 阈值+1（改阈值即改判定，REQ-11）", () => {
  for (const giftCoin of [1, 5000, 999_999]) {
    const t = buildStubTimeline({ seed: 3, giftCoin });
    const byRole = new Map(t.steps.filter((s) => s.kind === "event").map((s) => [s.role, s]));
    const under = byRole.get("gift-under").message;
    const at = byRole.get("gift-at").message;
    const over = byRole.get("gift-over").message;
    assert.equal(giftQualifiedValue(under), giftCoin - 1);
    assert.equal(giftQualifiedValue(at), giftCoin);
    assert.equal(giftQualifiedValue(over), giftCoin + 1);
    assert.equal(isGiftQualified(under, giftCoin), false, "阈值-1 必须不合格");
    assert.equal(isGiftQualified(at, giftCoin), true, "阈值本身必须合格（含等号）");
    assert.equal(isGiftQualified(over, giftCoin), true);
  }
});

test("礼物在「单件价值」与「总价值」两种口径下判定一致（桩刻意如此，避免阈值语义分歧）", () => {
  const t = buildStubTimeline({ seed: 8, giftCoin: DEFAULT_GIFT_COIN });
  for (const step of t.steps) {
    if (step.kind !== "event" || step.message.t !== "event.gift") continue;
    const g = step.message;
    const byUnit = g.coinValue >= t.giftCoin;
    const byTotal = g.coinValue * g.count >= t.giftCoin;
    assert.equal(
      byUnit,
      byTotal,
      `${step.role} 在两种口径下判定不同：coinValue=${g.coinValue} count=${g.count}`,
    );
  }
});

test("degraded 窗口存在、成对、且窗口内不发任何事件（断链期间的数据不假装存在）", () => {
  const t = buildStubTimeline({ seed: 21, giftCoin: DEFAULT_GIFT_COIN });
  assert.ok(t.degraded.toMs > t.degraded.fromMs, "degraded 窗口要有正长度");
  const statuses = t.steps.filter((s) => s.kind === "status");
  assert.equal(statuses[0].role, "degraded");
  assert.equal(statuses[1].role, "recovered");
  assert.equal(statuses[0].status.degraded, true);
  assert.equal(statuses[1].status.degraded, false);
  assert.ok(statuses[1].status.state !== "disconnected", "恢复后不是断链状态");
  const inside = t.steps.filter(
    (s) => s.kind === "event" && s.atMs > t.degraded.fromMs && s.atMs < t.degraded.toMs,
  );
  assert.deepEqual(inside, [], `degraded 窗口内不应有事件，实际 ${inside.length} 条`);
});

test("未达阈值礼物至少 1 条（docs/03 T-1.1 快照口径）", async () => {
  const { source } = await run(42);
  const t = source.currentTimeline();
  const gifts = timelineEvents(t).filter((e) => e.t === "event.gift");
  const under = gifts.filter((g) => !isGiftQualified(g, t.giftCoin));
  assert.ok(under.length >= 1, `应含未达阈值礼物，实际 ${under.length}/${gifts.length}`);
  assert.ok(
    gifts.filter((g) => isGiftQualified(g, t.giftCoin)).length >= 2,
    "达标礼物至少两条（阈值、阈值+1）",
  );
});

test("每条事件都是类型定义的合法实例（classifyEnvelope 全接受）", async () => {
  const { emissions } = await run(77);
  for (const { envelope, role } of emissions) {
    const verdict = classifyEnvelope(envelope);
    assert.equal(
      verdict.accepted,
      true,
      `${role} 的 envelope 未被共享包接受：${verdict.reason} ${verdict.detail}`,
    );
    assert.equal(envelope.v, ENVELOPE_VERSION);
    assert.equal(envelope.source, "stub");
    assert.ok(METRIC_KEYS.length > 0);
  }
});

test("快照含全部已知指标，且数值与事件流自洽", async () => {
  const { source } = await run(123);
  const snap = source.snapshot();
  for (const key of METRIC_KEYS) assert.ok(key in snap, `快照缺少指标 ${key}`);
  // payload 里刻意不含 t（docs/02 §3.1：type 占 envelope 的一个字段），
  // 因此按 fromEnvelope 反解回 WireMessage 再断言，语义与原文一致。
  const payloads = source.emissions().map((e) => fromEnvelope(e.envelope));

  const likeEvents = payloads.filter((e) => e.t === "metric.like");
  assert.ok(likeEvents.length >= 2, "时间线应含多次点赞累计增长");
  assert.equal(snap.likeTotal, likeEvents.at(-1).total, "likeTotal 等于最后一次累计值");
  for (let i = 1; i < likeEvents.length; i += 1) {
    assert.ok(
      likeEvents[i].total >= likeEvents[i - 1].total,
      `点赞累计只增不减：${likeEvents.map((e) => e.total).join(",")}`,
    );
  }

  const gifts = payloads.filter((e) => e.t === "event.gift");
  const qualified = gifts.filter((g) => isGiftQualified(g, DEFAULT_GIFT_COIN));
  assert.equal(snap.giftQualifiedCount, qualified.length);
  assert.ok(qualified.length >= 2, "达标礼物至少两条（阈值、阈值+1）");
  assert.ok(gifts.length - qualified.length >= 1, "未达阈值礼物至少一条（docs/03 的快照口径）");

  assert.equal(snap.guardCount, payloads.filter((e) => e.t === "event.guard").length);
  assert.equal(snap.superChatCount, payloads.filter((e) => e.t === "event.sc").length);
  assert.ok(snap.superChatCount >= 1, "Super Chat 至少一条");
  assert.equal(snap.pinText, payloads.filter((e) => e.t === "pin.ask").at(-1).text);
  assert.ok(snap.liveDuration > 0, "直播时长应已结算");
  assert.ok(
    payloads.some((e) => e.t === "enter.note"),
    "进场提示应出现在事件流里",
  );
  assert.equal(payloads.at(-1).t, "metric.live");
  assert.equal(payloads.at(-1).state, "ended", "跑完时间线后直播状态应为 ended");
  // 未开启 enhancer 时，三项扩展指标保持 null 而不是 0（REQ-14 / REQ-19）
  assert.equal(snap.watched, null);
  assert.equal(snap.online, null);
  assert.equal(snap.fans, null);
});

test("seq 在源内单调递增且从 1 开始", async () => {
  const { emissions } = await run(31);
  emissions.forEach((e, i) => assert.equal(e.envelope.seq, i + 1));
});

test("ts 由注入时钟 + 相对偏移算出，绝不读系统时间（可复现性）", async () => {
  const { source, emissions } = await run(64);
  const t = source.currentTimeline();
  // emissions 只含**事件**（link.status 走 onStatus，docs/02 §3.4），因此下标要对齐事件步投影；
  // 直接对 t.steps 取指标会把两条状态步算进下标，从 degraded 起整体错位 2 格。
  const eventSteps = t.steps.filter((s) => s.kind === "event");
  assert.equal(emissions.length, eventSteps.length, "发出的事件数应等于时间线里的事件步数");
  emissions.forEach((e, i) => {
    assert.equal(e.envelope.ts, FIXED_NOW + eventSteps[i].atMs);
  });
});

test("ManualScheduler 下无真实等待：pendingSteps 在 start 后等于步骤数，runAll 后归零", async () => {
  const scheduler = new ManualScheduler();
  const source = new StubSource({ scheduler, giftCoin: DEFAULT_GIFT_COIN });
  const t = buildStubTimeline({ seed: 9, giftCoin: DEFAULT_GIFT_COIN });
  await source.start(ctxFor(9));
  assert.equal(source.pendingSteps(), t.steps.length);
  assert.equal(source.emissions().length, 0, "没推进虚拟时钟就不该有事件");
  const ran = scheduler.runAll();
  assert.equal(ran, t.steps.length);
  assert.equal(source.pendingSteps(), 0);
  assert.equal(scheduler.pending(), 0);
  assert.equal(
    source.emissions().length,
    t.steps.length - t.roleCounts.degraded - t.roleCounts.recovered,
  );
  await source.stop();
});

test("advance 只投递到期的步骤（节奏可断言，不需要 sleep）", async () => {
  const scheduler = new ManualScheduler();
  const source = new StubSource({ scheduler, giftCoin: DEFAULT_GIFT_COIN });
  const t = buildStubTimeline({ seed: 17, giftCoin: DEFAULT_GIFT_COIN });
  await source.start(ctxFor(17));
  const firstTwo = t.steps.slice(0, 2);
  scheduler.advance(firstTwo[1].atMs);
  assert.equal(source.emissions().length, 2, `推进到 ${firstTwo[1].atMs}ms 应恰好出 2 条`);
  assert.equal(source.pendingSteps(), t.steps.length - 2);
  await source.stop();
});

test("flush() 与调度器路径产出同样的序列（顺序一致，不靠等待）", async () => {
  const scheduler = new ManualScheduler();
  const source = new StubSource({ scheduler, giftCoin: DEFAULT_GIFT_COIN });
  await source.start(ctxFor(3));
  const ran = source.flush();
  const t = source.currentTimeline();
  assert.equal(ran, t.steps.length);
  assert.equal(source.pendingSteps(), 0);
  assert.equal(source.sessionEndSeen, true);
  assert.deepEqual(projection(source.emissions()), projection((await run(3)).emissions));
  await source.stop();
});

test("start/stop 幂等：重复 stop 不追加状态，重复 start 视为重放", async () => {
  const scheduler = new ManualScheduler();
  const source = new StubSource({ scheduler, giftCoin: DEFAULT_GIFT_COIN });
  const statuses = [];
  source.onStatus((s) => statuses.push(s));
  await source.stop(); // 没 start 过就 stop
  assert.equal(source.lastStatus().reasonCode, "stub-not-started");
  await source.start(ctxFor(5));
  await source.start(ctxFor(5)); // 重放
  assert.equal(source.emissions().length, 0, "重放后事件表清零");
  source.flush();
  await source.stop();
  await source.stop();
  const tail = statuses.filter((s) => s.state === "disconnected");
  assert.equal(tail.length, 2, "正常跑完后再 stop 不应重复发布断链");
  assert.equal(source.lastStatus().degraded, false, "关播后的收尾不算故障（DEC-12 的语义区分）");
  assert.equal(source.lastStatus().reasonCode, "stub-session-ended");
});

test("中途 stop：degraded=true 且剩余步骤不再发出", async () => {
  const scheduler = new ManualScheduler();
  const source = new StubSource({ scheduler, giftCoin: DEFAULT_GIFT_COIN });
  await source.start(ctxFor(6));
  const before = source.emissions().length;
  scheduler.advance(200);
  const mid = source.emissions().length;
  assert.ok(mid >= before);
  await source.stop();
  assert.equal(source.lastStatus().degraded, true);
  assert.equal(source.lastStatus().reasonCode, "stub-source-stopped");
  scheduler.runAll();
  assert.equal(source.emissions().length, mid, "stop 之后不得再冒事件");
  assert.ok(source.skippedSteps > 0, "被丢弃的步骤要可计数（状态端点区分「没播到」与「卡住」）");
});

test("退订后不再收事件（Hub 的接线可拆）", async () => {
  const scheduler = new ManualScheduler();
  const source = new StubSource({ scheduler });
  const seen = [];
  const off = source.onEvent((e) => seen.push(e));
  await source.start(ctxFor(2));
  off();
  source.flush();
  assert.deepEqual(seen, []);
  await source.stop();
});

test("身份只带 openId，uid 缺失也不构造假 uid（REQ-16 / DEC-25）", async () => {
  const { emissions } = await run(88);
  const actors = emissions
    .map((e) => e.envelope.payload.actor)
    .filter((a) => a && typeof a === "object");
  assert.ok(actors.length >= 3, "时间线里应当有多个带身份的事件");
  let missingUid = 0;
  for (const actor of actors) {
    assert.equal(typeof actor.openId, "string");
    assert.ok(actor.openId.length > 0, "openId 是规范字段，不得为空");
    if (actor.uid === undefined) {
      missingUid += 1;
      assert.ok(!("uid" in actor) || actor.uid === undefined, "缺 uid 时不得塞假值");
    } else {
      assert.equal(typeof actor.uid, "number", "uid 存在时必须是数字（共享包 Actor 类型）");
    }
    for (const key of Object.keys(actor)) {
      assert.ok(
        !/roomid|identity|cookie|token|secret/i.test(key),
        `身份对象混进了不该有的字段 ${key}`,
      );
    }
  }
  assert.ok(missingUid > 0, "桩数据里应有「只有 openId」的主体，用来证明不依赖 uid");
});

test("候选编号可反解，且翻牌目标一定指向提问类事件", () => {
  const t = buildStubTimeline({ seed: 13, giftCoin: DEFAULT_GIFT_COIN });
  const steps = t.steps.filter((s) => s.kind === "event");
  const asks = steps.filter((s) => s.message.t === "chat.cmd" || s.message.t === "chat.raw");
  assert.ok(asks.length >= 2);
  asks.forEach((s, i) => {
    const refId = candidateRefId(s.message.t, i + 1);
    const parsed = parseCandidateRefId(refId);
    assert.deepEqual(parsed, { type: s.message.t, ordinal: i + 1 });
    assert.equal(parsed.ordinal, s.candidateOrdinal, "编排好的候选序号应与 Hub 的计数口径一致");
  });
  const pin = steps.find((s) => s.message.t === "pin.ask");
  assert.ok(pin, "§4.3 之外的 AC-A-26 需要四类都上屏：时间线里应有一条 pin.ask");
  assert.ok(
    asks.some((s) => candidateRefId(s.message.t, s.candidateOrdinal) === pin.message.refId),
    "脚本化的 pin.refId 必须落在真实候选编号空间内",
  );
});

test("假素材一眼假：不出现真实形态的房间号 / 身份码（REQ-1）", async () => {
  const { emissions } = await run(2026);
  const text = JSON.stringify(emissions.map((e) => e.envelope));
  assert.equal(
    /(?<![0-9])[0-9]{6,10}(?![0-9])/.test(text.replace(/"ts":[0-9]+/g, "")),
    false,
    "事件里不应有裸的 6–10 位数字",
  );
  assert.ok(text.includes("示例观众"), "昵称应是明显的示例值");
});

test("四种上屏类别在桩数据里全部出现（AC-A-26 的数据前提）", async () => {
  const { emissions } = await run(404);
  const types = new Set(emissions.map((e) => e.envelope.type));
  for (const t of ["event.gift", "chat.cmd", "enter.note", "pin.ask"]) {
    assert.ok(types.has(t), `时间线缺少 ${t}`);
  }
  assert.ok(types.has("event.sc"), "Super Chat 应出现");
  assert.ok(types.has("event.follow"), "新关注应出现（DEC-20：桩数据完整演示）");
  assert.ok(types.has("metric.extended"), "扩展指标应在桩数据里出现（否则 ops 层无从演示）");
  assert.ok(types.has("chat.raw"), "非官方来源弹幕应出现");
});

/**
 * enhancer 门控的**反面**（配上前一条测试的关闭态断言才成对）：
 * 只翻开关、不翻数据 ⇒ 事件流逐条一致，快照三项由 null 变成数值。
 * 若把门控错写成「不发事件」，这里的 deepEqual 就会红。
 */
test("enhancer 开启后三项扩展指标进入快照，而事件流不变（REQ-19 的口径）", async () => {
  const scheduler = new ManualScheduler();
  const source = new StubSource({ scheduler, giftCoin: DEFAULT_GIFT_COIN });
  await source.start({ ...ctxFor(404), enhancer: { enabled: true, ackRisk: true } });
  scheduler.runAll();
  const snap = source.snapshot();
  for (const key of ENHANCER_ONLY_KEYS) {
    assert.equal(typeof snap[key], "number", `开启后 ${key} 应有数值（桩发过 metric.extended）`);
  }
  const off = await run(404);
  assert.deepEqual(projection(source.emissions()), projection(off.emissions), "开关不得改变事件流");
  for (const key of ENHANCER_ONLY_KEYS) assert.equal(off.source.snapshot()[key], null);
});

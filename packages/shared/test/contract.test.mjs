/**
 * T-0.3 envelope 与归一化事件契约（REQ-9 / REQ-19 / REQ-24 / REQ-35 / DEC-18 / DEC-25）
 *
 * 覆盖 docs/03 T-0.3 的三条验收用例：
 * 「未知 type 被忽略」「v 高于支持值被忽略」「缺 uid 的 Actor 可解析」；
 * 外加白名单可枚举、看过/在线/粉丝数标注为仅非官方且默认关闭。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTROL_TYPES,
  ENHANCER_ONLY_KEYS,
  ENVELOPE_FIELDS,
  ENVELOPE_VERSION,
  EVENT_TYPES,
  EMPTY_VALUE_PLACEHOLDER,
  EXTENDED_METRIC_KEYS,
  METRIC_KEYS,
  METRIC_WHITELIST,
  NON_OVERLAY_EVENT_TYPES,
  OFFICIAL_MESSAGE_TYPES,
  OVERLAY_EVENT_TYPES,
  OVERLAY_METRIC_KEYS,
  RUNDOWN_TIME_HINT,
  RUNDOWN_TIME_PATTERN,
  SOURCE_IMPLEMENTATIONS,
  SOURCE_KINDS,
  SOURCE_KIND_TO_IMPLEMENTATION,
  SUPPORTED_ENVELOPE_VERSIONS,
  WIRE_TYPES,
  applyEventToMetrics,
  classifyEnvelope,
  emptyMetricMap,
  fromEnvelope,
  isExtendedMetricKey,
  isKnownWireType,
  isMetricKey,
  isOverlayEventType,
  isRundownTime,
  isSupportedVersion,
  metricByKey,
  overlayDefaultMetricKeys,
  overlayForbiddenMetricKeys,
  parseActor,
  parseNormalized,
  toEnvelope,
} from "../dist/index.js";

/** docs/02 §3.2 的 Normalized 联合，逐字对齐 */
const DOC_NORMALIZED_TYPES = [
  "event.guard",
  "event.gift",
  "event.follow",
  "event.sc",
  "chat.raw",
  "chat.cmd",
  "enter.note",
  "metric.like",
  "metric.live",
  "metric.extended",
  "pin.ask",
];

/** docs/02 §3.1 的控制类消息表（DEC-51 定稿新增末三型；DEC-61 主题新增末两型；本清单按代码面同步） */
const DOC_CONTROL_TYPES = [
  "session.hello",
  "session.snapshot",
  "session.end",
  "link.status",
  "config.apply",
  "action.pin",
  "rundown.save",
  "rundown.state",
  "filter.append",
  "theme.save",
  "theme.state",
  "storage.save",
  "storage.state",
  "secrets.set",
  "secrets.state",
];

function envelope(over = {}) {
  return {
    v: ENVELOPE_VERSION,
    seq: 1,
    ts: Date.now(),
    source: "stub",
    ...over,
  };
}

test("envelope 字段与 docs/02 §3.1 完全一致", () => {
  assert.deepEqual([...ENVELOPE_FIELDS], ["v", "seq", "ts", "source", "type", "payload"]);
  assert.equal(ENVELOPE_VERSION, 1);
  assert.deepEqual([...SUPPORTED_ENVELOPE_VERSIONS], [ENVELOPE_VERSION]);
  assert.ok(isSupportedVersion(ENVELOPE_VERSION));
});

test("Normalized 联合类型逐字对齐 docs/02 §3.2", () => {
  assert.deepEqual([...EVENT_TYPES].sort(), [...DOC_NORMALIZED_TYPES].sort());
  assert.deepEqual([...CONTROL_TYPES].sort(), [...DOC_CONTROL_TYPES].sort());
  assert.deepEqual([...WIRE_TYPES].sort(), [...DOC_NORMALIZED_TYPES, ...DOC_CONTROL_TYPES].sort());
  for (const t of ["chat.cmd", "metric.extended", "link.status", "config.apply", "action.pin"]) {
    assert.ok(isKnownWireType(t), `${t} 必须在契约里（T-0.3 明列）`);
  }
  for (const t of ["session.hello", "session.snapshot", "session.end"]) {
    assert.ok(isKnownWireType(t), `${t} 必须在契约里（session.*）`);
  }
});

test("验收用例一：未知 type 被忽略且不抛错", () => {
  const verdict = classifyEnvelope(
    envelope({ type: "event.super-mega-unknown", payload: { anything: 1 } }),
  );
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "unknown-type");
  assert.match(verdict.detail, /event\.super-mega-unknown/);
});

test("验收用例二：v 高于支持版本被忽略", () => {
  const nextMajor = ENVELOPE_VERSION + 1;
  const verdict = classifyEnvelope(envelope({ v: nextMajor, type: "event.guard", payload: {} }));
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "unsupported-version");
  assert.equal(isSupportedVersion(nextMajor), false);
});

test("v 缺失或畸形同样判忽略，而不是抛异常（REQ-24 保持可用）", () => {
  for (const raw of [
    null,
    42,
    "nope",
    [],
    envelope({ type: "event.guard" }),
    envelope({ type: "event.guard", payload: null }),
    envelope({ type: 1, payload: {} }),
    envelope({ source: "magic", type: "event.guard", payload: {} }),
    envelope({ seq: "x", type: "event.guard", payload: {} }),
  ]) {
    const verdict = classifyEnvelope(raw);
    assert.equal(verdict.accepted, false);
    assert.ok(["malformed", "unknown-type"].includes(verdict.reason), verdict.reason);
  }
});

test("验收用例三：Actor 以 openId 为规范字段、uid 可选（REQ-35）", () => {
  const minimal = parseActor({ openId: "abc" });
  assert.equal(minimal.ok, true);
  assert.equal(minimal.actor.openId, "abc");
  assert.equal("uid" in minimal.actor, false, "缺 uid 时必须可解析");

  const withUid = parseActor({ openId: "abc", uid: 7, nickname: "n", face: "u" });
  assert.equal(withUid.ok, true);
  assert.equal(withUid.actor.uid, 7);

  assert.equal(parseActor({ uid: 7 }).ok, false, "只有 uid 不合法");
  assert.equal(parseActor({ openId: 7 }).ok, false, "openId 必须是字符串");
  assert.equal(parseActor(null).ok, false);

  const ev = parseNormalized({ t: "event.follow", actor: { openId: "abc" } });
  assert.equal(ev.ok, true);
});

test("事件载荷按类型校验；metric.extended 只接受 enhancer 的三个键", () => {
  assert.equal(parseNormalized({ t: "event.gift", actor: { openId: "a" } }).ok, false);
  assert.equal(
    parseNormalized({
      t: "event.gift",
      actor: { openId: "a" },
      giftName: "花",
      coinValue: 100,
      count: 1,
    }).ok,
    true,
  );
  assert.equal(parseNormalized({ t: "metric.extended", key: "likeTotal", value: 1 }).ok, false);
  for (const key of ["watched", "online", "fans"]) {
    const r = parseNormalized({ t: "metric.extended", key, value: 5 });
    assert.equal(r.ok, true, key);
    assert.ok(isExtendedMetricKey(key));
  }
  assert.equal(parseNormalized({ t: "metric.live", state: "nope" }).ok, false);
  assert.equal(parseNormalized({ t: "metric.live", state: "ended" }).ok, true);
  assert.equal(
    parseNormalized({ t: "link.status", degraded: true }).ok,
    false,
    "link.status 是控制类消息",
  );
});

test("toEnvelope / fromEnvelope 往返保持契约", () => {
  const msg = { t: "event.guard", actor: { openId: "a" }, tier: "舰长", months: 2 };
  const env = toEnvelope(msg, { seq: 1, ts: 1, source: "stub" });
  assert.deepEqual(Object.keys(env), [...ENVELOPE_FIELDS]);
  assert.equal(env.type, "event.guard");
  assert.equal(env.payload.tier, "舰长");
  assert.equal(fromEnvelope(env).t, "event.guard");
  assert.equal(fromEnvelope(env).actor.openId, "a");
  assert.equal(classifyEnvelope(env).accepted, true);
});

test("控制类消息走同一连接但不属于事件（docs/02 §3.1）", () => {
  for (const type of CONTROL_TYPES) {
    const v = classifyEnvelope(envelope({ type, payload: {} }));
    assert.equal(v.accepted, true, `${type} 应被接受`);
    assert.equal(isOverlayEventType(type), false, `${type} 不是上屏事件`);
  }
  assert.deepEqual([...OVERLAY_EVENT_TYPES].sort(), [
    "chat.raw",
    "event.follow",
    "event.gift",
    "event.guard",
    "pin.ask",
  ]);
  for (const t of NON_OVERLAY_EVENT_TYPES) assert.equal(isOverlayEventType(t), false);
});

test("rundown 的 time 形制在契约面唯一来源（REQ-15 / DEC-51 定稿）", () => {
  assert.equal(RUNDOWN_TIME_PATTERN instanceof RegExp, true);
  for (const ok of ["00:00", "07:30", "20:00", "23:59"]) {
    assert.equal(isRundownTime(ok), true, `${ok} 应在形制内`);
  }
  // 24:00 不是合法钟点；7:30 缺前导零，与当前时间做比对会静默失配
  for (const bad of ["24:00", "7:30", "20:5", "20:60", "20:00:00", "昨晚八点", "", "２０:００"]) {
    assert.equal(isRundownTime(bad), false, `${bad} 应被拒`);
  }
  assert.equal(RUNDOWN_TIME_HINT.includes("HH:MM"), true, "提示要写清期望形制，界面侧直接用");
});

test("指标白名单可枚举（REQ-9 / REQ-19）", () => {
  assert.ok(METRIC_KEYS.length >= 8);
  assert.deepEqual([...METRIC_KEYS].sort(), [...METRIC_WHITELIST.map((m) => m.key)].sort());
  for (const m of METRIC_WHITELIST) {
    assert.ok(m.label, `${m.key} 需要中文名`);
    assert.equal(typeof m.enhancerOnly, "boolean");
    assert.equal(typeof m.defaultOn, "boolean");
    assert.ok(["overlay", "ops"].includes(m.layer));
    assert.equal(metricByKey(m.key), m);
    assert.ok(isMetricKey(m.key));
  }
  assert.equal(isMetricKey("danmakuCount"), false, "白名单外的指标必须被拒");
});

/**
 * DEC-79：播出面渲染源的**类型面**可选集。表与白名单不一致时，要么编译期红（键不在 `METRIC_KEYS`），
 * 要么这条红（layer 漂移）——于是「把 ops 层键交给 overlay 渲染」不必等运行期过滤。
 */
test("OVERLAY_METRIC_KEYS 与白名单 layer 逐项一致，且与禁集无交集（DEC-79）", () => {
  const fromWhitelist = METRIC_WHITELIST.filter((m) => m.layer === "overlay").map((m) => m.key);
  assert.deepEqual(
    [...OVERLAY_METRIC_KEYS].sort(),
    [...fromWhitelist].sort(),
    "可选集与白名单 layer 漂移：改一处要改两处，正是这条断言要拦的",
  );
  for (const key of overlayForbiddenMetricKeys()) {
    assert.equal(OVERLAY_METRIC_KEYS.includes(key), false, `${key} 是禁集项，不得进可选集`);
  }
  for (const key of overlayDefaultMetricKeys()) {
    assert.equal(OVERLAY_METRIC_KEYS.includes(key), true, `${key} 默认渲染却不在可选集里`);
  }
  // pinText 属「可选但默认不渲染」（DEC-65 把六格收敛掉它），这条把两层区别钉住
  assert.equal(OVERLAY_METRIC_KEYS.includes("pinText"), true);
  assert.equal(overlayDefaultMetricKeys().includes("pinText"), false);
});

test("看过/在线/粉丝数：仅非官方来源且默认关闭", () => {
  assert.deepEqual([...EXTENDED_METRIC_KEYS].sort(), ["fans", "online", "watched"]);
  assert.deepEqual([...ENHANCER_ONLY_KEYS].sort(), ["fans", "online", "watched"]);
  for (const key of EXTENDED_METRIC_KEYS) {
    const m = metricByKey(key);
    assert.equal(m.enhancerOnly, true, `${key} 必须标注仅非官方`);
    assert.equal(m.defaultOn, false, `${key} 必须默认关闭（REQ-19）`);
    assert.equal(m.layer, "ops", `${key} 不进观众可见层`);
    assert.equal(m.officialType, null, `${key} 官方清单里没有`);
    assert.ok(m.enhancerType, `${key} 要写明非官方来源`);
    assert.ok(overlayForbiddenMetricKeys().includes(key));
  }
  for (const key of overlayDefaultMetricKeys()) assert.equal(METRIC_KEYS.includes(key), true);
});

test("新关注的来源标注（DEC-20：官方无对应类型）", () => {
  const follow = metricByKey("followCount");
  assert.equal(follow.officialType, null);
  assert.equal(follow.enhancerOnly, false);
  assert.match(follow.note, /DEC-20/);
});

test("官方与非官方消息类型清单可枚举", () => {
  assert.ok(OFFICIAL_MESSAGE_TYPES.includes("LIVE_OPEN_PLATFORM_DM"));
  assert.ok(OFFICIAL_MESSAGE_TYPES.includes("SEND_GIFT"));
  assert.ok(OFFICIAL_MESSAGE_TYPES.includes("LIKE"));
  assert.deepEqual([...SOURCE_KINDS], ["stub", "open", "enhancer"]);
  assert.deepEqual(
    [...SOURCE_IMPLEMENTATIONS],
    ["StubSource", "OpenPlatformSource", "UnofficialEnhancer"],
  );
  assert.deepEqual(SOURCE_KIND_TO_IMPLEMENTATION, {
    stub: "StubSource",
    open: "OpenPlatformSource",
    enhancer: "UnofficialEnhancer",
  });
});

test("无数据显示形态是 em dash，不是 0 或空白（REQ-14）", () => {
  const map = emptyMetricMap();
  assert.equal(
    Object.values(map).every((v) => v === null),
    true,
  );
  assert.equal(map.likeTotal, null);
  assert.equal(EMPTY_VALUE_PLACEHOLDER, "—");
  assert.equal([...EMPTY_VALUE_PLACEHOLDER].length, 1);
});

test("事件应用指标：点赞累计写入、白名单外丢弃", () => {
  const next = applyEventToMetrics(emptyMetricMap(), { t: "metric.like", total: 12 });
  assert.equal(next.likeTotal, 12);
  const same = applyEventToMetrics(next, { t: "chat.cmd", actor: { openId: "a" }, text: "hi" });
  assert.deepEqual(same, next, "非指标事件不得改动快照");
});

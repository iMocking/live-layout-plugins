/**
 * T-1.2 热加载的纯函数面（docs/03 T-1.2 / docs/02 §6 / REQ-11 / REQ-19 / REQ-27 / DEC-22）
 *
 * 补这一份是因为真 socket 那条腿暴露过一个静默失效：`validatePatch` 的字段规格取不到
 * （路径少剥一层）→ 每一条 config.apply 都被判「不在契约内」；修掉之后又露出第二层
 * ——`assign` 按契约的分段形状写 `effective.audio.volume`，而运行期有效值是扁平的，
 * 于是合法补丁抛 `TypeError` 被服务端吞成「入站处理异常」。**两层各自有测试才会红一次**，
 * 所以这里把 applyPatch 直接按纯函数钉住，不靠网络往返间接发现。
 *
 * 防空转的写法：每条正向断言（改到了）都配一条形状断言（没长出新的野键），
 * 因为「写了但写错地方」和「没写」在只读结果时看起来是一样的。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyPatch,
  effectiveFromConfig,
  effectiveView,
  validatePatch,
} from "../../../dist/gateway-node/index.js";

const base = () => effectiveFromConfig(undefined);
/** 有效值的合法键集合：补丁不得往扁平结构上添新段（`audio` / `thresholds` 是契约形状，不是运行期形状） */
const FLAT_KEYS = [
  "active",
  "seed",
  "giftCoin",
  "volume",
  "audioEnabled",
  "maxItems",
  "opsBuffer",
  "enhancer",
  "filterRules",
];

test("九类可热改字段各自落到扁平有效值上，且不长出契约分段名的新键", () => {
  const patches = [
    [{ thresholds: { giftCoin: 6001 } }, (e) => e.giftCoin === 6001],
    [{ audio: { volume: 0.9 } }, (e) => e.volume === 0.9],
    [{ audio: { enabled: false } }, (e) => e.audioEnabled === false],
    [{ feed: { maxItems: 5 } }, (e) => e.maxItems === 5],
    [{ feed: { opsBuffer: 40 } }, (e) => e.opsBuffer === 40],
    [{ source: { active: "enhancer" } }, (e) => e.active === "enhancer"],
    [{ source: { seed: 99 } }, (e) => e.seed === 99],
    [{ source: { enhancer: { enabled: true } } }, (e) => e.enhancer.enabled === true],
    [{ source: { enhancer: { ackRisk: true } } }, (e) => e.enhancer.ackRisk === true],
  ];
  for (const [patch, check] of patches) {
    const r = applyPatch(base(), patch);
    assert.equal(r.ok, true, `${JSON.stringify(patch)} 被拒：${JSON.stringify(r.issues)}`);
    assert.equal(check(r.effective), true, `${JSON.stringify(patch)} 没有落到有效值上`);
    assert.deepEqual(
      Object.keys(r.effective).sort(),
      [...FLAT_KEYS].sort(),
      "写入改变了有效值的键集合",
    );
    assert.equal(r.effective.audio, undefined, "契约分段名不该成为运行期新键");
    assert.equal(r.effective.thresholds, undefined);
  }
});

test("基线不就地改写：applyPatch 返回新对象，原 effective 保持可读（状态端点随时在看它）", () => {
  const original = base();
  const snapshot = structuredClone(original);
  const r = applyPatch(original, {
    audio: { volume: 0.8 },
    source: { enhancer: { enabled: true } },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(original, snapshot, "入参必须原样保留");
  assert.notEqual(r.effective, original);
  assert.notEqual(
    r.effective.enhancer,
    original.enhancer,
    "嵌套的 enhancer 也要拷一份，否则开关会互相串",
  );
});

test("changed 只报真变化的路径；重放只由换源 / 换种子 / 换阈值触发（REQ-11）", () => {
  const untouched = applyPatch(base(), { audio: { volume: base().volume } });
  assert.equal(untouched.ok, true);
  assert.deepEqual(untouched.changed, [], "同值补丁不该谎报变化");
  assert.equal(untouched.restartSource, false);

  const restarters = [
    [{ thresholds: { giftCoin: 7001 } }, true],
    [{ source: { seed: 12 } }, true],
    [{ source: { active: "open" } }, true],
    [{ audio: { volume: 0.2 } }, false],
    [{ feed: { maxItems: 3 } }, false],
    [{ source: { enhancer: { enabled: true } } }, false],
  ];
  for (const [patch, expectRestart] of restarters) {
    const r = applyPatch(base(), patch);
    assert.equal(r.ok, true);
    assert.equal(r.restartSource, expectRestart, `${JSON.stringify(patch)} 的重放判定不符`);
    assert.equal(r.changed.length, 1, `${JSON.stringify(patch)} 应恰好报一条变化`);
  }
});

/**
 * DEC-85 把名单正文内联进 `config.local.yaml` 的 `filter.rules` 之后，热改补丁的 `filter`
 * 分支只剩 `reload` 一枚键：改正文走 `filter.append` 写盘再重读，不走 `config.apply`。
 * 退役前的 `filter.path` 连带 realpath 限域（REQ-46 / DEC-37）一起消失，所以这里
 * `path` 与 `rules` 都应当按未知键拒绝——与 Go `TestValidatePatchFilterBranch` /
 * `TestApplyPatchFilterRulesRejectedKeepsBase` 逐字同源。
 */
test("filter 补丁只支持 reload；rules / path 按未知键拒绝，reload 只报动作不改生效值", () => {
  const rejectArms = [
    [{ filter: "x" }, [["filter", "type", "filter 必须是对象", "object", "string"]]],
    [{ filter: null }, [["filter", "type", "filter 必须是对象", "object", "object"]]],
    [{ filter: [1] }, [["filter", "type", "filter 必须是对象", "object", "array"]]],
    [
      { filter: { nope: 1, reload: "yes" } },
      [
        ["filter.nope", "unknown-key", "filter 只支持 reload", "reload", "nope"],
        ["filter.reload", "type", "必须是布尔", "boolean", "string"],
      ],
    ],
    [
      { filter: { rules: "甲" } },
      [["filter.rules", "unknown-key", "filter 只支持 reload", "reload", "rules"]],
    ],
    [
      { filter: { path: "names.private.txt" } },
      [["filter.path", "unknown-key", "filter 只支持 reload", "reload", "path"]],
    ],
  ];
  for (const [patch, want] of rejectArms) {
    assert.deepEqual(
      validatePatch(patch).issues.map((i) => [i.path, i.code, i.message, i.expected, i.received]),
      want,
      `${JSON.stringify(patch)} 的 issue 形制不符`,
    );
    const r = applyPatch(base(), patch);
    assert.equal(r.ok, false, `${JSON.stringify(patch)} 竟被接受`);
    assert.equal(r.effective, undefined, "拒绝时不得返回半成品有效值");
  }

  const acceptArms = [
    [{ filter: { reload: true } }, ["filter.reload"]],
    [{ filter: { reload: false } }, []],
    [{ filter: {} }, []],
  ];
  for (const [patch, wantChanged] of acceptArms) {
    const original = base();
    const snapshot = structuredClone(original);
    const r = applyPatch(original, patch);
    assert.equal(r.ok, true, `${JSON.stringify(patch)} 不该被拒：${JSON.stringify(r.issues)}`);
    assert.deepEqual(
      Object.keys(r.effective).sort(),
      [...FLAT_KEYS].sort(),
      "filter 补丁不该往生效值上添键",
    );
    assert.deepEqual(r.changed, wantChanged, "changed 只在 reload 为真时报 filter.reload");
    assert.equal(r.restartSource, false, "重读在盘配置不该重放整条时间线");
    assert.deepEqual(original, snapshot, "被拒或空改的 filter 补丁改动了入参生效值");
  }
});

test("校验面：非法值给出字段级原因，且一个坏叶子就整批拒绝（不留半套配置）", () => {
  const bad = [
    { audio: { volume: 2 }, feed: { maxItems: 5 } },
    { thresholds: { giftCoin: 0 } },
    { thresholds: { giftCoin: 1.5 } },
    { source: { active: "youtube" } },
    { feed: { "no-such-leaf": 1 } },
    { filter: { path: 5 } },
    "not-an-object",
  ];
  for (const patch of bad) {
    const r = applyPatch(base(), patch);
    assert.equal(r.ok, false, `${JSON.stringify(patch)} 竟被接受`);
    assert.equal(r.issues.length >= 1, true);
    assert.equal(typeof r.issues[0].path, "string");
    assert.equal(typeof r.issues[0].code, "string");
    assert.equal(r.effective, undefined, "拒绝时不得返回半成品有效值");
  }
  const whole = validatePatch({ audio: { volume: 2 }, feed: { maxItems: 5 } });
  assert.deepEqual(
    whole.issues.map((i) => i.path),
    ["audio.volume"],
    "合法的那一半也不该被写进去（DEC-22：热改要么全成要么全不动）",
  );
});

test("effectiveView 把扁平有效值投影回契约分段形状，且不投影 filter 段（REQ-34）", () => {
  const r = applyPatch(base(), { audio: { volume: 0.75 }, thresholds: { giftCoin: 8001 } });
  const view = effectiveView(r.effective);
  // 四段是 Go runtimecfg.EffectiveView 的投影面；多一枚 filter 就是把名单原文发给每条连接
  assert.deepEqual(Object.keys(view).sort(), ["audio", "feed", "source", "thresholds"]);
  assert.equal(view.filter, undefined, "名单正文不得进快照与状态端点（REQ-34）");
  assert.equal(JSON.stringify(view).includes("昵称"), false);
  assert.equal(r.effective.filterRules, "", "投影删掉的是外显，不是生效值本身");
  assert.equal(view.audio.volume, 0.75);
  assert.equal(view.thresholds.giftCoin, 8001);
  assert.equal(view.source.active, "stub");
  assert.deepEqual(view.source.enhancer, { enabled: false, ackRisk: false });
  assert.equal(typeof view.feed.opsBuffer, "number");
});

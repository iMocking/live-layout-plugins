/**
 * DEC-101 · 链路理由码的外显可读性：Go 侧**生产者**码集 ↔ console 侧标签表同源
 *
 * 「配了房间号却没弹幕」这件事能不能自证，取决于 `link.status` 里那枚 `reasonCode` 在界面上
 * 念不念得出人话——网关只给 `kind / state / degraded / reasonCode / sinceTs` 五位（
 * `internal/hub/hub.go:386-393` 是纯透传），裸码对运营没有信息量。
 *
 * 接手时这张表只有 4 枚，且其中 `stub-link-down` **全仓没有生产者**（实测：`internal/` 非测试
 * 文件里 0 命中），而真在发的 24 枚里 20 枚认不出来。所以判据不是「表里有几枚」，而是双向：
 *   少一枚（生产者发了界面念不出）红，多一枚（念得出却没人发＝假账）也红。
 *
 * 提取器只认**装配位置**而不是全包扫字面：`internal/source/timeline.go` 里同样形制的
 * `"live-start"` / `"super-chat"` 是 cmd 名与事件名，扫成一片会把锁变成噪声（实测过）。
 * 因此四条结构式各自都要有命中，否则判据本身可能已经烂掉——那条下限断言是给「正则空集 ⇒
 * 双向对表两边都空 ⇒ 假绿」留的。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const NOW_TS = 1700000000000;

const repoFile = (rel) =>
  readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), "utf8");
const srcUrl = (rel) => new URL(`../src/${rel}`, import.meta.url).href;

const sourcesMod = await import(srcUrl("legacy/ops/sources.ts"));
const collectMod = await import(srcUrl("legacy/ops/collect.ts"));
const { SOURCE_REASON_LABELS, sourceReasonLabel, linkReadOf, renderSourceLinkRead } = sourcesMod;
const { createOpsCollector } = collectMod;

/** reasonCode 的全部生产者所在包（其余包只搬运、不造码） */
const PRODUCER_DIRS = ["internal/enhancer", "internal/source", "internal/openlive"];

function producerGoText() {
  const paths = [];
  for (const dir of PRODUCER_DIRS) {
    for (const name of readdirSync(fileURLToPath(new URL(`../../../${dir}`, import.meta.url)))) {
      if (name.endsWith(".go") && !name.endsWith("_test.go")) paths.push(`${dir}/${name}`);
    }
  }
  assert.ok(paths.length >= 8, `生产者文件数异常（${paths.length}），目录口径变了？`);
  return paths.map((rel) => repoFile(rel)).join("\n");
}

/** 四条结构式：装配点 / 常量块 / 占位源构造 / 码名映射函数 */
const PATTERNS = [
  { name: "reasonCode 装配点", re: /"reasonCode",\s*"([a-z][a-z0-9-]+)"/g },
  { name: "生产者常量块", re: /^\s*reason[A-Za-z]*\s*=\s*"([a-z][a-z0-9-]+)"/gm },
  { name: "占位源构造", re: /NewUnavailableSource\(\s*"[a-z]+",\s*"([a-z][a-z0-9-]+)"/g },
  { name: "码名映射返回", re: /return\s+"((?:stub|source|enhancer|room|open)-[a-z0-9-]+)"/g },
];

function census(text) {
  const codes = new Set();
  const perPattern = {};
  for (const { name, re } of PATTERNS) {
    const hits = [...text.matchAll(re)].map((m) => m[1]);
    perPattern[name] = hits;
    for (const code of hits) codes.add(code);
  }
  return { codes: [...codes].sort(), perPattern };
}

const { codes: PRODUCER_CODES, perPattern } = census(producerGoText());

/* ------------------------------------------------------------------ *
 * 1. 提取器自身有效（否则下面两条双向对表可以是空的恒真）
 * ------------------------------------------------------------------ */

test("理由码提取器四条结构式各有命中，总数不低于下限", () => {
  for (const { name } of PATTERNS) {
    assert.ok(
      perPattern[name].length >= 1,
      `结构式「${name}」0 命中——Go 侧写法变了，锁已失效：${JSON.stringify(perPattern[name])}`,
    );
  }
  assert.ok(
    PRODUCER_CODES.length >= 47,
    `提取到的生产者码只有 ${String(PRODUCER_CODES.length)} 枚（2026-12-27 官方通道接线后实测 47，其中 open 族 23）：${PRODUCER_CODES.join(",")}`,
  );
  // 三枚代表码各自只由一条结构式命中（生产者常量块 / 码名映射返回 / 占位源构造）
  for (const need of ["enhancer-link-up", "stub-session-ended", "source-not-ready"]) {
    assert.ok(PRODUCER_CODES.includes(need), `生产者码集缺 ${need}`);
  }
  // open 族整族在册：它是「显式失败、不回落」那条路线的唯一自证面，漏一族会让这条锁对新码恒绿
  assert.ok(
    PRODUCER_CODES.filter((code) => code.startsWith("open-")).length >= 23,
    `open 族只提取到 ${String(PRODUCER_CODES.filter((c) => c.startsWith("open-")).length)} 枚（实测 23）：写法变了？`,
  );
});

/* ------------------------------------------------------------------ *
 * 2. 双向对表
 * ------------------------------------------------------------------ */

test("Go 侧在发的每一枚 reasonCode 都有中文标签（念不出人话的码＝卡住时最难归因的一格）", () => {
  const unlabeled = PRODUCER_CODES.filter((code) => !(code in SOURCE_REASON_LABELS));
  assert.deepEqual(unlabeled, [], `这些理由码有生产者但界面念不出：${unlabeled.join(", ")}`);
});

test("标签表里没有无生产者的死码（接手时的 stub-link-down 就是这种假账）", () => {
  const producers = new Set(PRODUCER_CODES);
  const dead = Object.keys(SOURCE_REASON_LABELS).filter((code) => !producers.has(code));
  assert.deepEqual(dead, [], `这些标签在仓里没有任何生产者：${dead.join(", ")}`);
});

/* ------------------------------------------------------------------ *
 * 3. 标签质量：认得出码，还要看得出「下一步做什么」
 * ------------------------------------------------------------------ */

test("每枚标签非敷衍：够长、说人话、不外泄原文形态", () => {
  for (const code of PRODUCER_CODES) {
    const label = sourceReasonLabel(code);
    assert.notEqual(label, "", `${code} 的标签是空串`);
    assert.ok(label.length >= 10, `${code} 的标签过于敷衍：${label}`);
    assert.equal(
      /^(TODO|FIXME|unknown|未知)/i.test(label),
      false,
      `${code} 的标签是占位文案：${label}`,
    );
    assert.equal(
      Object.values(SOURCE_REASON_LABELS).filter((v) => v === label).length,
      1,
      `${code} 与其他码共用同一句文案，等于没区分`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 4. 端到端：真形制的 link.status 帧 → 采集器 → 面板 HTML
 * ------------------------------------------------------------------ */

function env(type, payload, seq = 1) {
  return { v: 1, seq, ts: NOW_TS, source: "stub", type, payload };
}

/** `link.status` 的真实形制：顶层 degraded / reasonCode + 内层 status{…}（契约件里也是这套） */
function linkFrame(kind, code, degraded) {
  return env("link.status", {
    degraded,
    reasonCode: code,
    status: {
      kind,
      state: degraded ? "degraded" : "connected",
      degraded,
      reasonCode: code,
      sinceTs: NOW_TS,
      lastEventTs: NOW_TS,
    },
  });
}

test("面板把每枚码都念成「裸码（中文理由）」，出处仍是 link.status 广播", () => {
  for (const [i, code] of PRODUCER_CODES.entries()) {
    const collector = createOpsCollector({ now: () => NOW_TS });
    // degraded 两态轮换（帧里它是独立一位）：确认标签渲染不靠它、读数也没被帧吞掉
    const degraded = i % 2 === 0;
    collector.applyEnvelope(linkFrame("enhancer", code, degraded));
    const link = linkReadOf(collector);
    assert.equal(link.from, "link.status", `${code} 的读数出处不是广播帧`);
    assert.equal(link.reasonCode, code, `${code} 没被采集器原样带出来`);
    // 读表不读函数：否则「函数返回空串」会让 includes("") 恒真（对照臂实测过这条）
    const label = SOURCE_REASON_LABELS[code];
    assert.ok(typeof label === "string" && label.length >= 10, `${code} 的标签本身不合格`);
    const html = renderSourceLinkRead(link);
    assert.ok(html.includes(code), `${code} 的裸码被藏掉了（运营要能拿去对 docs）`);
    assert.ok(
      html.includes(`<b>${code}</b>（${label}）`),
      `${code} 没有以「裸码（中文理由）」形制上屏：${html.slice(-260)}`,
    );
  }
});

test("表外的码只念裸码、不编解释（上一条的「出现文案」不是恒真）", () => {
  const collector = createOpsCollector({ now: () => NOW_TS });
  collector.applyEnvelope(linkFrame("enhancer", "never-produced-code", true));
  const link = linkReadOf(collector);
  assert.equal(sourceReasonLabel("never-produced-code"), "");
  const html = renderSourceLinkRead(link);
  assert.ok(html.includes("never-produced-code"), "裸码仍要念出来");
  assert.ok(!/（[^）]*never-produced-code[^）]*）（/.test(html), "不该给未知码套括号解释");
});

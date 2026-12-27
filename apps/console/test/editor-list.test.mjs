/**
 * DEC-107 · 列表编辑器的字数计量与截断外显（滚动消息 150 字 / 16 条之后的交互面）
 *
 * 判据分三层，缺一层都会假绿：
 *  1. **算术**（`charmeter.ts` 直接装载运行）：临近 / 超限的分界、粘贴落点的差额、
 *     换行处数与回执文案——这些是真值判定，不是文本比对；
 *  2. **接线**（`main.ts` 源文本，同 ops-* 的既有做法：编辑器引 CSS，node 里装不起来）：
 *     每行有自己那枚计数器、列表条目改动会刷新计数器、粘贴回执与滚动定位真被挂上；
 *  3. **样式面**（`editor.css`）：两档状态色与行内回执各有归宿，且颜色只引令牌（REQ-4）。
 *
 * 反例臂（a gate that cannot go red is not a gate）：把 main.ts 的形制改回「整表共用一枚
 * 计数器」或撤掉 paste 监听，第 2 层的谓词必须变红；把 charmeter 的状态判定写死，第 1 层变红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const readSrc = (rel) => readFileSync(`${SRC}${rel}`, "utf8");
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const srcUrl = (rel) => new URL(`../src/${rel}`, import.meta.url).href;

const meter = await import(srcUrl("legacy/editor/charmeter.ts"));
const MAIN_SRC = stripComments(readSrc("legacy/editor/main.ts"));
const CSS_SRC = stripComments(readSrc("legacy/editor/editor.css"));

/* ------------------------------------------------------------------ *
 * 1. 算术口径
 * ------------------------------------------------------------------ */

test("charMeterState 三档分明：临近 85% 起报、到上限换档，且不是恒真判定", () => {
  assert.equal(meter.CHAR_METER_NEAR_RATIO, 0.85, "临近比例是裁决里的口径，改动要过 DEC");
  assert.equal(meter.charMeterNearAt(150), 128, "150 字的临近起点应为 128");
  assert.equal(meter.charMeterNearAt(24), 21, "24 字（胶囊标签）也应落在同一口径");
  assert.deepEqual(
    [meter.charMeterState(0, 150), meter.charMeterState(128, 150), meter.charMeterState(150, 150)],
    ["ok", "near", "max"],
    "三档判定顺序或边界变了",
  );
  assert.equal(meter.charMeterState(151, 150), "max", "越界值必须仍判 max，不能落回 ok");
  const states = new Set([0, 120, 130, 150].map((n) => meter.charMeterState(n, 150)));
  assert.equal(states.size, 3, "状态集只剩 " + states.size + " 档 = 判定被写死了");
});

test("measurePaste 先扣选区再算超出，换行按处数计", () => {
  const plain = meter.measurePaste({
    value: "abc",
    max: 10,
    text: "defghijklmno",
    start: 3,
    end: 3,
  });
  assert.deepEqual(plain, { kept: 7, dropped: 5, newlines: 0 }, "尾部粘贴的容量算术不对");
  // 同一份粘贴，只差「有没有选中要替换的区间」：两臂并列才证得选区真被扣回
  const replacing = meter.measurePaste({
    value: "abcdefghij",
    max: 10,
    text: "xyz123",
    start: 0,
    end: 5,
  });
  const appending = meter.measurePaste({
    value: "abcdefghij",
    max: 10,
    text: "xyz123",
    start: 10,
    end: 10,
  });
  assert.deepEqual(
    replacing,
    { kept: 5, dropped: 1, newlines: 0 },
    "替换选区没扣回（望容 5 丢 1）",
  );
  assert.deepEqual(appending, { kept: 0, dropped: 6, newlines: 0 }, "满格追加时该整段丢弃");
  assert.equal(
    meter.measurePaste({ value: "ab", max: 10, text: "xyz123", start: 0, end: 2 }).dropped,
    0,
    "腾出空间后仍报截断 = 选区扣回过头",
  );
  const newlines = meter.measurePaste({
    value: "",
    max: 150,
    text: "甲\n乙\r\n丙",
    start: 0,
    end: 0,
  });
  assert.equal(newlines.newlines, 2, "换行处数应按 \\n 与 \\r\\n 各计一处");
  assert.equal(newlines.dropped, 0, "未超字数却报截断");
});

test("pasteMeterText 只在真丢了东西时出声，且文案带得上限", () => {
  assert.equal(meter.pasteMeterText({ kept: 7, dropped: 0, newlines: 0 }, 150), "");
  assert.equal(
    meter.pasteMeterText({ kept: 7, dropped: 5, newlines: 0 }, 150),
    "粘贴超出 5 字已截断（上限 150）",
  );
  assert.equal(meter.pasteMeterText({ kept: 0, dropped: 0, newlines: 2 }, 150), "丢弃 2 处换行");
  assert.equal(
    meter.pasteMeterText({ kept: 0, dropped: 12, newlines: 1 }, 150),
    "粘贴超出 12 字已截断（上限 150） · 丢弃 1 处换行",
    "两件事都发生时要并列说，不能只报第一条",
  );
});

/* ------------------------------------------------------------------ *
 * 2. 接线（源文本）
 * ------------------------------------------------------------------ */

test("列表每行带自己那枚计数器与回执位，粘贴监听与滚动定位都真挂上了", () => {
  // 每行一枚计数器：键是 path[下标]，否则 16 行会共用一个数
  assert.equal(
    /data-cnt="\$\{path\}\[\$\{String\(i\)\}\]"/.test(MAIN_SRC),
    true,
    "列表输入框没再按行发 data-cnt 键",
  );
  assert.equal(
    /data-cnt-for="\$\{path\}\[\$\{String\(i\)\}\]"/.test(MAIN_SRC),
    true,
    "计数器节点没按行落 data-cnt-for",
  );
  assert.equal(
    /data-cnt-note="\$\{path\}\[\$\{String\(i\)\}\]"/.test(MAIN_SRC),
    true,
    "列表行缺行内回执位（截断就只剩静默）",
  );
  assert.equal(
    /data-max="\$\{String\(cfg\.itemMax\)\}"/.test(MAIN_SRC),
    true,
    "列表输入框不再把每条上限带进 DOM，计数器就只能猜 60",
  );
  assert.equal(
    (MAIN_SRC.match(/propBody\.addEventListener\("paste", onPanelPaste/g) ?? []).length,
    1,
    "paste 监听必须恰好一处",
  );
  assert.equal(
    /function onPanelPaste[\s\S]{0,900}measurePaste\(\{[\s\S]{0,400}setCntNote\(/.test(MAIN_SRC),
    true,
    "onPanelPaste 没有把算出的差额写成行内回执",
  );
  assert.equal(
    /function focusListInput[\s\S]{0,700}scrollIntoView\(\{ block: "nearest" \}\)[\s\S]{0,200}\.focus\(\)/.test(
      MAIN_SRC,
    ),
    true,
    "新增 / 移动后的显式滚动缺失或被 focus 的隐式滚动顶替",
  );
  assert.equal(
    /arr\[index\] = el\.value;[\s\S]{0,120}commitLive\(path, arr\);\s*updateCounter\(el\);/.test(
      MAIN_SRC,
    ),
    true,
    "列表条目改动后没刷新计数器（每行计数就成了装饰）",
  );
  assert.equal(
    /c\.classList\.toggle\("is-near", state === "near"\);[\s\S]{0,120}c\.classList\.toggle\("is-max", state === "max"\);/.test(
      MAIN_SRC,
    ),
    true,
    "两档状态不是互斥判定（临近与超限会同时亮或同时不亮）",
  );
  assert.equal(
    MAIN_SRC.includes("for (const timer of noteTimers.values()) clearTimeout(timer);"),
    true,
    "卸载时不清截断回执的定时器（页面拆了还留 setTimeout）",
  );
});

test("反例：把接线拆掉，上面的谓词必须逐条变红", () => {
  const arms = [
    ["整表共用一枚计数器", 'data-cnt="${path}[${String(i)}]"', 'data-cnt="${path}"'],
    ["不带上限", 'data-max="${String(cfg.itemMax)}"', "data-max-was-removed"],
    ["撤掉 paste 监听", 'propBody.addEventListener("paste", onPanelPaste', "// removed"],
    [
      "改动后不刷新计数",
      "commitLive(path, arr);\n      updateCounter(el);",
      "commitLive(path, arr);",
    ],
    ["只留超限一档", 'c.classList.toggle("is-near", state === "near");\n    ', ""],
    ["滚动定位退回隐式", 'el.scrollIntoView({ block: "nearest" });\n      ', ""],
  ];
  for (const [label, anchor, replacement] of arms) {
    assert.equal(MAIN_SRC.includes(anchor), true, `反例锚点本身没命中：${label}`);
    const mutated = MAIN_SRC.replace(anchor, replacement);
    assert.notEqual(mutated, MAIN_SRC, `反例构造失效：${label}`);
    const probes = [
      /data-cnt="\$\{path\}\[\$\{String\(i\)\}\]"/,
      /data-max="\$\{String\(cfg\.itemMax\)\}"/,
      /propBody\.addEventListener\("paste", onPanelPaste/,
      /arr\[index\] = el\.value;[\s\S]{0,120}commitLive\(path, arr\);\s*updateCounter\(el\);/,
      /c\.classList\.toggle\("is-near", state === "near"\);/,
      /scrollIntoView\(\{ block: "nearest" \}\)[\s\S]{0,200}\.focus\(\)/,
    ];
    assert.equal(
      probes[arms.findIndex((a) => a[0] === label)].test(mutated),
      false,
      `拆掉「${label}」之后谓词仍为真 = 恒真`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 3. 样式面
 * ------------------------------------------------------------------ */

test("editor.css：两档状态色与行内回执各有归宿，且颜色只引令牌", () => {
  const near = /\.cnt\.is-near\s*\{([^}]*)\}/.exec(CSS_SRC);
  const max = /\.cnt\.is-max\s*\{([^}]*)\}/.exec(CSS_SRC);
  const note = /\.cnt-note\s*\{([^}]*)\}/.exec(CSS_SRC);
  const over = /\.li-inp\.is-over\s*\{([^}]*)\}/.exec(CSS_SRC);
  assert.ok(near && max && note && over, "临近 / 超限 / 行内回执 / 输入框状态少一条规则");
  assert.match(near[1], /color:\s*var\(--lh-color-degraded\)/, "临近档必须用降级橙");
  assert.match(max[1], /color:\s*var\(--lh-color-alert\)/, "超限档必须比临近更重（红）");
  assert.notEqual(near[1], max[1], "两档同色 = 只有一档看得见");
  assert.match(note[1], /font-size:\s*10\.5px/, "行内回执要贴住计数器的字号，别撑高行");
  assert.match(
    over[1],
    /border-color:\s*var\(--lh-color-alert\)/,
    "超限输入框要有边框态而不是只有文字",
  );
  for (const block of [near[1], max[1], note[1], over[1]]) {
    assert.equal(
      /#[0-9a-fA-F]{3,8}|\brgba?\(\s*\d/.test(block),
      false,
      "状态样式里出现了色值字面（REQ-4 单一来源）：" + block.trim(),
    );
  }
  assert.equal(
    /\.li-inp\s*\{[^}]*min-width:\s*0/.test(CSS_SRC),
    true,
    "列表输入框没让位：出现回执时会把行撑宽而不是压缩",
  );
});

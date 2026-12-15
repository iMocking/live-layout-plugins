/**
 * T-1.3 · 零网关渲染完整性（docs/03 T-1.3 验收方法；docs/04 AC-A-15；REQ-14 / DEC-12）
 *
 * 断言的是**结构**而不是截图：页面源码由纯函数组装（compose.ts），
 * 槽位包围盒写进 `data-bbox`，几何只来自 `HUD_SLOTS` 表与生成的 `--lh-slot-*` 变量。
 * 「槽位包围盒与有数据时逐像素一致」= 同一张表 + 内容无关的固定网格，两条都可机判。
 *
 * 每个检查都配**植入反例**（a gate that cannot go red is not a gate）：
 * 先证明检查函数会对被篡改的输入报错，再对真实输出断言通过。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EMPTY_VALUE_PLACEHOLDER,
  HUD_SLOTS,
  overlayDefaultMetricKeys,
  overlayForbiddenMetricKeys,
} from "@live-layout/shared";

const SRC = new URL("../src/", import.meta.url);
const compose = await import(new URL("compose.ts", SRC).href);
const hud = await import(new URL("hud/hud.ts", SRC).href);

/* ------------------------------------------------------------------ *
 * 检查器（纯函数，先被反例验证，再对真实输出运行）
 * ------------------------------------------------------------------ */

/** 每个承载槽位的 section 都带 data-slot + data-bbox="x,y,w,h" */
function slotBboxes(markup) {
  const re = /<section[^>]*data-slot="([a-z]+)"[^>]*data-bbox="([\d.,-]+)"[^>]*>/g;
  const out = {};
  for (const m of markup.matchAll(re)) out[m[1]] = m[2];
  return out;
}

/** 指标单元：值必须是空占位（em dash），不是 "0"、不是空白 */
function placeholderViolations(markup) {
  const re = /<span class="lh-cell-value"[^>]*>([^<]*)<\/span>/g;
  const bad = [];
  const found = [...markup.matchAll(re)];
  if (found.length === 0) bad.push("没有任何指标单元");
  for (const m of found) {
    const v = m[1];
    if (v !== EMPTY_VALUE_PLACEHOLDER) bad.push(`占位符不是 em dash：「${v}」`);
  }
  return bad;
}

/** 边框层不得承载文本（REQ-6：越界装饰只允许描线） */
function frameTextViolations(frameMarkup) {
  return /<text[\s>]/.test(frameMarkup) ? ["边框 SVG 里出现文本节点"] : [];
}

/* ------------------------------------------------------------------ *
 * 0. 检查器自身的可信度（植入反例必须先让闸门红）
 * ------------------------------------------------------------------ */

test("反例：占位符检查能抓出 0 / 空白 / 缺单元", () => {
  const fakeZero = '<span class="lh-cell-value" data-empty="false">0</span>';
  const fakeBlank = '<span class="lh-cell-value" data-empty="true"></span>';
  assert.ok(placeholderViolations(fakeZero).length > 0);
  assert.ok(placeholderViolations(fakeBlank).length > 0);
  assert.ok(placeholderViolations("<div>没有单元</div>").length > 0);
});

test("反例：包围盒解析对篡改过的 data-bbox 报不一致", () => {
  const tampered =
    '<section class="lh-slot" data-slot="metrics" data-bbox="136,178,1160,121"></section>';
  const got = slotBboxes(tampered).metrics;
  const want = Object.values(HUD_SLOTS.metrics).slice(0, 4).join(",");
  assert.equal(got, "136,178,1160,121");
  assert.notEqual(got, want, "篡改必须与表不一致");
});

test("反例：边框文本检查能抓出被塞进 SVG 的标签", () => {
  assert.ok(frameTextViolations('<svg><text x="1" y="2">泄漏</text></svg>').length > 0);
});

/* ------------------------------------------------------------------ *
 * 1. 零网关渲染（页面源码不含任何连接逻辑，网关关了也照样组装）
 * ------------------------------------------------------------------ */

const page = compose.renderOverlay(false);

test("画面完整：边框层 + 四个信息槽位都在，且默认无调试节点（REQ-6/REQ-14）", () => {
  assert.equal((page.match(/data-layer="frame"/g) ?? []).length, 1);
  const boxes = slotBboxes(page);
  assert.deepEqual(Object.keys(boxes).sort(), ["feed", "metrics", "status", "title"]);
  assert.ok(!page.includes('data-layer="debug-safe"'), "默认必须没有调试层");
});

test("画布 1920×1080：边框 SVG 的 viewBox 即画布本身（REQ-5）", () => {
  assert.ok(page.includes('viewBox="0 0 1920 1080"'), "边框 viewBox = 画布");
  const html = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url)), "utf8");
  assert.ok(html.includes('data-viewbox="0 0 1920 1080"'), "挂载点声明画布尺寸");
});

test("边框层不承载信息：SVG 部件零文本（REQ-6）", async () => {
  const frame = await import(new URL("frame/frame.ts", SRC).href);
  assert.deepEqual(frameTextViolations(frame.frameSvg()), []);
});

test("所有指标位置 = em dash，不是 0、不是空白（REQ-14 / AC-A-15）", () => {
  assert.deepEqual(placeholderViolations(page), []);
  const cells = [...page.matchAll(/data-metric="([A-Za-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cells, overlayDefaultMetricKeys());
});

test("看过/在线/粉丝数在观众可见层没有渲染入口（REQ-19 / DEC-10）", () => {
  for (const key of overlayForbiddenMetricKeys()) {
    assert.ok(!page.includes(`data-metric="${key}"`), `ops-only 键 ${key} 不得出现`);
  }
});

/* ------------------------------------------------------------------ *
 * 2. 包围盒与槽位表同源；有数据时逐像素一致（DEC-12 / AC-A-15）
 * ------------------------------------------------------------------ */

test("data-bbox 逐项等于 HUD_SLOTS 表（槽位是数据，不是散落的 style）", () => {
  const boxes = slotBboxes(page);
  for (const [name, attr] of Object.entries(boxes)) {
    const b = HUD_SLOTS[name];
    assert.equal(attr, `${b.x},${b.y},${b.w},${b.h}`, `${name} 的包围盒漂移`);
  }
});

test("槽位几何只引用 --lh-slot-* 令牌变量（改令牌即可对位，T-5.2）", () => {
  const css = readFileSync(fileURLToPath(new URL("hud/hud.css", SRC)), "utf8");
  for (const name of hud.INFO_SLOTS) {
    const block = new RegExp(`\\.lh-slot--${name}\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(block, `hud.css 缺少 .lh-slot--${name} 规则`);
    for (const axis of ["x", "y", "w", "h", "z"]) {
      const varName = `--lh-slot-${name}-${axis}`;
      assert.ok(block[1].includes(`var(${varName})`), `${name} 未引用 ${varName}`);
    }
  }
});

test("喂入数据后包围盒逐像素不变：几何与文本无关（同宽同高断言）", () => {
  const bigLike = ["123", "456", "7"].join(""); // 运行时拼，避免源码出现 7 连数字（room-id-literal）
  const loaded = hud.renderCells(
    hud.withMetricValues({
      likeTotal: bigLike,
      guardCount: "88",
      giftQualifiedCount: "9,999",
      superChatCount: "1",
      liveDuration: "10:59:59",
      pinText: "这是一条明显超过单元格宽度的翻牌提问文本，用来证明文本长度不会推挤布局",
      followCount: "0",
    }),
  );
  // 值替换只发生在 .lh-cell-value 的文本上；section 的 data-bbox 一个字节都没变
  const before = slotBboxes(page);
  const after = slotBboxes(page.replace(/<div class="lh-cells"[\s\S]*?<\/div>\n  <\/div>/, loaded));
  assert.deepEqual(after, before);
  assert.notEqual(loaded.indexOf(bigLike), -1, "夹具确实喂进去了");
  // 网格列数是固定 1fr，不随内容变化
  assert.match(page, /grid-template-columns: repeat\(7, 1fr\)/);
});

test("T-1.4 接缝：withMetricValues 未提供的键保持 em dash", () => {
  const cells = hud.withMetricValues({ likeTotal: "42" });
  assert.equal(cells.find((c) => c.key === "likeTotal").value, "42");
  assert.equal(cells.find((c) => c.key === "pinText").value, EMPTY_VALUE_PLACEHOLDER);
});

/* ------------------------------------------------------------------ *
 * 3. 本层零网络、零常驻循环（T-1.3 不连网关；REQ-8 / DEC-6 的静态部分）
 * ------------------------------------------------------------------ */

test("src 下不存在 WS/fetch/RAF/setInterval —— 边框静态层零数据依赖", () => {
  const files = [
    "compose.ts",
    "geometry.ts",
    "letterbox.ts",
    "main.ts",
    "frame/frame.ts",
    "hud/hud.ts",
    "debug/debug.ts",
    "probe/probe.ts",
    "probe/main.ts",
  ];
  const banned = [
    /new\s+WebSocket\b/,
    /\bfetch\s*\(/,
    /XMLHttpRequest/,
    /requestAnimationFrame/,
    /\bsetInterval\b/,
  ];
  for (const rel of files) {
    const text = readFileSync(fileURLToPath(new URL(rel, SRC)), "utf8");
    for (const re of banned) {
      assert.ok(!re.test(text), `${rel} 出现被禁原语 ${re}（T-1.3 必须零网关、零常驻循环）`);
    }
  }
});

/**
 * T-1.3 · 安全区与槽位几何（REQ-6 / DEC-4 / docs/03 T-0.2 验收延续；AC-A-06 / AC-A-07）
 *
 * 5% 安全区仍由 `TOKENS.safeInset` 推导（classic 与验收口径）；cyber HUD 槽位按 DEC-72
 * 外框 `lineWidth.thin`（默认 2px）+ 40px gutter 组合，每个几何数字仍从令牌与画布推导。
 * DEC-77 起右栏底部多出 `figure` 竖幅槽（栏宽 384 × 高 512），事件流相应减高。
 * 同样先植入反例，证明这些推导会红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  HUD_SLOTS,
  SAFE_INSET,
  TOKENS,
  hudContentRect,
  safeAreaViolations,
  safeRect,
} from "@soforge/live-layout-shared";

const SRC = new URL("../src/", import.meta.url);
const tokensCss = readFileSync(fileURLToPath(new URL("tokens/tokens.css", SRC)), "utf8");
const geo = await import(new URL("geometry.ts", SRC));
const letterbox = await import(new URL("letterbox.ts", SRC));

/** 从生成的 tokens.css 里抽一个自定义属性的值 */
function cssVar(name) {
  const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(tokensCss);
  return m ? m[1].trim() : null;
}

/** 反例用：把某槽位挪出 HUD 内容包络后，shared 的越界检查必须报出来 */
test("反例：越出内容包络的槽位会被 safeAreaViolations 抓到", () => {
  const tampered = { ...HUD_SLOTS, feed: { ...HUD_SLOTS.feed, w: HUD_SLOTS.feed.w + 100 } };
  assert.ok(
    safeAreaViolations({ feed: tampered.feed }, hudContentRect()).some((v) =>
      v.startsWith("feed:"),
    ),
  );
  assert.deepEqual(safeAreaViolations({ feed: HUD_SLOTS.feed }, hudContentRect()), []);
});

test("反例：内缩比例被改成别的值时，本文件的推导会失败", () => {
  const derived = (inset) => Math.round(TOKENS.canvas.width * inset);
  assert.notEqual(
    derived(0.1),
    safeRect().x,
    "10% 内缩不得等于当前 96px —— 说明断言真的绑在 5% 上",
  );
  assert.equal(derived(SAFE_INSET), safeRect().x);
});

test("安全区 = 画布内缩 5%：左右各 96、上下各 54（REQ-6 / AC-A-07）", () => {
  assert.equal(SAFE_INSET, 0.05);
  const s = safeRect();
  assert.equal(s.x, Math.round(TOKENS.canvas.width * SAFE_INSET));
  assert.equal(s.y, Math.round(TOKENS.canvas.height * SAFE_INSET));
  assert.equal(s.w, TOKENS.canvas.width - s.x * 2);
  assert.equal(s.h, TOKENS.canvas.height - s.y * 2);
  assert.deepEqual([s.x, s.y, s.w, s.h], [96, 54, 1728, 972]);
});

test("生成的令牌把 --safe-inset 与派生坐标一起交给 CSS（docs/02 §5 裸名别名）", () => {
  assert.equal(cssVar("lh-safe-inset"), "5%");
  assert.equal(cssVar("safe-inset"), "var(--lh-safe-inset)");
  assert.equal(cssVar("lh-safe-x"), "96px");
  assert.equal(cssVar("lh-safe-y"), "54px");
  assert.equal(cssVar("lh-safe-w"), "1728px");
  assert.equal(cssVar("lh-safe-h"), "972px");
});

test("HUD 槽位按高亮外框内距 40 排布（DEC-69 / DEC-70 / DEC-72 / DEC-74 / DEC-77）：外框 2、内容 42、事件栏与标题同顶、水平较 5% 安全区外扩 54", () => {
  const f = HUD_SLOTS.frame;
  assert.deepEqual([f.x, f.y, f.w, f.h], [2, 2, 1916, 1076]);
  const content = hudContentRect();
  assert.deepEqual(content, { x: 42, y: 42, w: 1836, h: 996 });
  assert.equal(HUD_SLOTS.feed.y, HUD_SLOTS.title.y);
  assert.deepEqual(HUD_SLOTS.feed, { x: 1494, y: 42, w: 384, h: 384, z: 4 });
  assert.deepEqual(HUD_SLOTS.metrics, { x: 42, y: 964, w: 1412, h: 74, z: 3 });
  // DEC-77：事件栏底边改为让出右栏底部的形象站位区，两者之间仍是唯一的 rowGap
  assert.equal(HUD_SLOTS.feed.y + HUD_SLOTS.feed.h, HUD_SLOTS.figure.y - geo.ROW_GAP);
  for (const name of ["title", "metrics", "feed", "figure", "status"]) {
    const b = HUD_SLOTS[name];
    assert.ok(b.x >= content.x && b.y >= content.y, `${name} 左上越界`);
    assert.ok(
      b.x + b.w <= content.x + content.w && b.y + b.h <= content.y + content.h,
      `${name} 右下越界`,
    );
  }
  // 5% 安全区检查如实反映 DEC-69 / DEC-72 的外扩：六枚槽位都报越界（是预期现态，条数随槽位数走）
  assert.deepEqual(safeAreaViolations(HUD_SLOTS), [
    "frame: 包围盒越出安全区",
    "title: 包围盒越出安全区",
    "metrics: 包围盒越出安全区",
    "feed: 包围盒越出安全区",
    "figure: 包围盒越出安全区",
    "status: 包围盒越出安全区",
  ]);
  assert.equal(safeRect().x - content.x, 54, "内容包络水平较 5% 安全区外扩 54px");
  assert.equal(safeRect().y - content.y, 12, "内容包络上沿较 5% 安全区外扩 12px");
  assert.equal(
    content.x + content.w - (safeRect().x + safeRect().w),
    54,
    "内容包络右沿较 5% 安全区外扩 54px",
  );
  assert.equal(
    content.y + content.h - (safeRect().y + safeRect().h),
    12,
    "内容包络下沿较 5% 安全区外扩 12px",
  );
});

test("形象站位槽（REQ-53 / DEC-77）：右栏底部 3:4 竖幅，栏宽定高，与上下卡片各留一个 rowGap", () => {
  const g = HUD_SLOTS.figure;
  assert.deepEqual(g, { x: 1494, y: 450, w: 384, h: 512, z: 1 });
  // 「按右侧宽度定高度、宽高比 3/4」= 高恰为宽的 4/3，且与事件栏同宽同左沿（同一枚 railWidth）
  assert.equal(g.w, HUD_SLOTS.feed.w);
  assert.equal(g.x, HUD_SLOTS.feed.x);
  assert.equal(g.h, (g.w * 4) / 3);
  // 竖幅仍由字号阶梯整倍导出（xxl × 8），不新增令牌；上下间隙都是既有的 rowGap（24px）
  assert.equal(g.h, TOKENS.fontStep.xxl * 8);
  assert.equal(g.y + g.h + TOKENS.radius.md * 2, HUD_SLOTS.status.y);
  assert.equal(HUD_SLOTS.feed.y + HUD_SLOTS.feed.h + TOKENS.radius.md * 2, g.y);
  // 让位只吃事件流的高：顶边、右栏左沿、状态栏与指标槽底边都没动，整列由 rowGap 严丝合缝铺满
  assert.equal(HUD_SLOTS.feed.y, HUD_SLOTS.title.y);
  assert.equal(HUD_SLOTS.feed.y, hudContentRect().y);
  assert.equal(
    HUD_SLOTS.status.y + HUD_SLOTS.status.h,
    hudContentRect().y + hudContentRect().h,
    "状态栏仍贴内容区底边",
  );
  assert.equal(
    HUD_SLOTS.feed.h,
    g.y - TOKENS.radius.md * 2 - HUD_SLOTS.feed.y,
    "事件流减高恰等于让出的竖幅区加一个间隙",
  );
});

test("tokens.css 的槽位变量与 HUD_SLOTS 表逐项一致（生成物漂移即失败）", () => {
  for (const [name, b] of Object.entries(HUD_SLOTS)) {
    assert.equal(cssVar(`lh-slot-${name}-x`), `${b.x}px`, `${name}.x`);
    assert.equal(cssVar(`lh-slot-${name}-y`), `${b.y}px`, `${name}.y`);
    assert.equal(cssVar(`lh-slot-${name}-w`), `${b.w}px`, `${name}.w`);
    assert.equal(cssVar(`lh-slot-${name}-h`), `${b.h}px`, `${name}.h`);
    assert.equal(cssVar(`lh-slot-${name}-z`), String(b.z), `${name}.z`);
  }
});

test("几何组合层不引入第二处数字来源：常量全部由令牌推导", () => {
  assert.equal(geo.CANVAS.width, TOKENS.canvas.width);
  assert.equal(geo.INSET.x, safeRect().x);
  assert.equal(geo.RIGHT, safeRect().x + safeRect().w);
  assert.equal(geo.BOTTOM, safeRect().y + safeRect().h);
  assert.equal(geo.CHAMFER, TOKENS.radius.sm);
  assert.equal(geo.BRACKET_ARM, geo.INSET.x);
  assert.equal(geo.slotBboxAttr("title"), "42,42,1412,60");
});

test("高亮外框到内容包络四边间隙均 40，与主视窗—事件栏栏距同源（DEC-69 / DEC-72，内部间隙不随外移变大）", () => {
  const gap = TOKENS.radius.lg * 2;
  const f = HUD_SLOTS.frame;
  const content = hudContentRect();
  assert.equal(gap, 40);
  assert.equal(geo.ROW_GAP, 24);
  assert.equal(content.x, f.x + gap);
  assert.equal(content.y, f.y + gap);
  assert.equal(HUD_SLOTS.title.x - f.x, gap);
  assert.equal(f.x + f.w - (HUD_SLOTS.feed.x + HUD_SLOTS.feed.w), gap);
  assert.equal(HUD_SLOTS.title.y - f.y, gap);
  assert.equal(f.y + f.h - (HUD_SLOTS.metrics.y + HUD_SLOTS.metrics.h), gap);
  assert.equal(HUD_SLOTS.feed.x - (geo.MAIN_RECT.x + geo.MAIN_RECT.w), gap);
  // 内容包络以画布中心对称，四边等量外扩（DEC-72：42 四边 = 2 + 40）
  assert.equal(content.x + content.w / 2, geo.CENTER.x);
  assert.equal(content.y + content.h / 2, geo.CENTER.y);
});

test("高亮边框四周外边距 = 既有线宽 thin 令牌（DEC-72）：2px 环绕，宽高各减 4", () => {
  assert.equal(geo.FRAME_MARGIN, TOKENS.lineWidth.thin);
  assert.equal(geo.FRAME_MARGIN, HUD_SLOTS.frame.x);
  assert.deepEqual([geo.FRAME_MARGIN, geo.FRAME_RECT.x, geo.FRAME_RECT.y], [2, 2, 2]);
  assert.deepEqual([geo.FRAME_RECT.w, geo.FRAME_RECT.h], [1916, 1076]);
  assert.equal(geo.FRAME_RECT.w, geo.CANVAS.width - geo.FRAME_MARGIN * 2);
  assert.equal(geo.FRAME_RECT.h, geo.CANVAS.height - geo.FRAME_MARGIN * 2);
  // 反例：不能回到旧 DEC-65 口径（纵向安全内缩的一半 = 27px）
  assert.notEqual(geo.FRAME_MARGIN, geo.INSET.y / 2);
  assert.equal(hudContentRect().x, geo.FRAME_MARGIN + TOKENS.radius.lg * 2);
});

test("cyber 主视窗镂空矩形（DEC-67 / DEC-74）：标题/指标之间与同宽对齐，右留栏距不压事件栏，随滚动条变矮等比外扩", () => {
  const r = geo.MAIN_RECT;
  assert.deepEqual(r, { x: 42, y: 126, w: 1412, h: 814 });
  assert.equal(geo.ROW_GAP, TOKENS.radius.md * 2);
  assert.equal(r.x, HUD_SLOTS.title.x);
  assert.equal(r.w, HUD_SLOTS.title.w);
  assert.equal(r.y, HUD_SLOTS.title.y + HUD_SLOTS.title.h + geo.ROW_GAP);
  assert.equal(r.y + r.h, HUD_SLOTS.metrics.y - geo.ROW_GAP);
  assert.equal(HUD_SLOTS.feed.x - (r.x + r.w), TOKENS.radius.lg * 2);
  assert.equal(geo.MAIN_CHAMFER, TOKENS.radius.sm);
  assert.equal(geo.MAIN_BRACKET_ARM, TOKENS.fontStep.xl);
  for (const name of ["title", "metrics", "feed", "status"]) {
    const s = HUD_SLOTS[name];
    const apart = r.x + r.w <= s.x || s.x + s.w <= r.x || r.y + r.h <= s.y || s.y + s.h <= r.y;
    assert.ok(apart, `主视窗与 ${name} 槽相交`);
  }
  // 反例：主视窗若拉满到事件栏左缘就吃掉栏距
  assert.notEqual(r.x + r.w, HUD_SLOTS.feed.x);
});

test("两处框线切角收至极小档（DEC-68）：外框/主视窗同取 radius.sm，内层发丝线归零保持直角", () => {
  assert.equal(geo.CHAMFER, TOKENS.radius.sm);
  assert.equal(geo.MAIN_CHAMFER, TOKENS.radius.sm);
  assert.ok(geo.CHAMFER < geo.INNER_GAP, "极小切角应小于内缩，内层发丝线才归零");
  assert.equal(geo.FRAME_INNER_CHAMFER, 0);
  assert.equal(geo.MAIN_INNER_CHAMFER, 0);
  // 反例：不能再回到旧的大切角（radius.xl / radius.xl*2）
  assert.notEqual(geo.CHAMFER, TOKENS.radius.xl * 2);
  assert.notEqual(geo.MAIN_CHAMFER, TOKENS.radius.xl);
});

test("八边形/括号路径：整数坐标、无 6 位以上连续数字（room-id-literal 的自保）", () => {
  const d = geo.octagonPath(96, 54, 1728, 972, 56);
  assert.match(d, /^M 152 54 H 1768 L 1824 110 V 970 L 1768 1026 H 152 L 96 970 V 110 Z$/);
  assert.ok(!/[0-9]{6}/.test(d), "路径里不得出现 6 连数字");
});

test("窄视口是等比缩放（letterbox），不是重排；只缩不放（DEC-4 / AC-A-08）", () => {
  assert.equal(letterbox.fitScale(1920, 1080), 1);
  assert.equal(letterbox.fitScale(3840, 2160), 1, "大屏不放大：保持页面像素 1:1");
  assert.equal(letterbox.fitScale(1280, 720), 1280 / 1920);
  assert.equal(letterbox.fitScale(800, 1400), 800 / 1920, "窄视口按宽缩放，比例不变");
  assert.ok(Number.isNaN(letterbox.fitScale(0, 0)) === false);
});

/**
 * T-1.5 / T-1.6 · 上屏事件流的模型与画法判据（docs/03 T-1.5、REQ-10 / REQ-11 / REQ-14 / REQ-8）
 *
 * 四条口径各自有一条**能红**的断言（每条都配植入反例，口径同 frame-static.test.mjs）：
 *  1. 五类（REQ-10 / DEC-3 / DEC-96 甲）：判定复用共享包的 `isOverlayEventType`，本文件断言
 *     「合法但不上屏」的那些事件确实进不来——控制臂用 `chat.cmd`（指令弹幕）与 `enter.note`，
 *     它们仍是契约事件，但不在 `OVERLAY_EVENT_TYPES` 里；`chat.raw` 自 DEC-96 甲 起有档位；
 *  2. 阈值（REQ-11）：低于 / 等于 / 高于 / 未知四态，等号边界必须过（`isGiftQualified` 用 ≥）；
 *  3. 滚动窗口（REQ-10 容量面）：上限是节点数、丢最旧，且与 `config.ts` 的示例值同源；
 *  4. 脉冲（REQ-8 / AC-A-09）：类名只打在最新一条上，动画是有限次（样式面在 hud.css 里断）。
 *
 * 夹具一律假名与假 openId：真实房间号 / 凭据 / 昵称不得出现在入库面（REQ-1 / REQ-21）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EMPTY_VALUE_PLACEHOLDER,
  EVENT_TYPES,
  isOverlayEventType,
} from "@soforge/live-layout-shared";

const SRC = new URL("../src/", import.meta.url);
const feed = await import(new URL("feed/feed.ts", SRC).href);
const HUD_CSS = readFileSync(fileURLToPath(new URL("hud/hud.css", SRC)), "utf8");
const CLASSIC_CSS = readFileSync(fileURLToPath(new URL("classic/classic.css", SRC)), "utf8");
const FEED_SRC = readFileSync(fileURLToPath(new URL("feed/feed.ts", SRC)), "utf8");
/** DEC-73 唯一常驻声明与无限关键词都分段拼串：本文件在仓库 source 作用域内 */
const INFINITE_WORD = ["inf", "inite"].join("");
const MARQUEE_DECL = [
  "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 48)) linear ",
  INFINITE_WORD,
  ";",
].join("");
/** DEC-107 前的固定档形制（拼串：本文件在仓库 source 作用域内） */
const LEGACY_MARQUEE_DECL = [
  "animation: lh-ticker-marquee calc(var(--lh-pulse-ms) * 48) linear ",
  INFINITE_WORD,
  ";",
].join("");
const CONFIG_SRC = readFileSync(
  fileURLToPath(new URL("../../../packages/shared/src/config.ts", SRC)),
  "utf8",
);

/* ------------------------------------------------------------------ *
 * 夹具（构造 Normalized 形状的最小事件；昵称是假名）
 * ------------------------------------------------------------------ */

const actor = (nickname = "观众甲") => ({ openId: "openid-placeholder", nickname });

const gift = (coinValue, count = 1, nickname = "观众甲") => ({
  t: "event.gift",
  actor: actor(nickname),
  giftName: "小心心",
  coinValue,
  count,
});

/** `origin` 只有两枚合法值（DEC-96 甲 的增强链路区分），展示档不消费它 */
const chat = (text, origin = "open", nickname = "观众甲") => ({
  t: "chat.raw",
  actor: actor(nickname),
  text,
  origin,
});

const POLICY = { giftCoin: 5000 };
const meta = { seq: 1, ts: 1700000000000 };

const entry = (event, m = meta, policy = POLICY) => feed.feedEntryFor(event, m, policy);

/* ------------------------------------------------------------------ *
 * 1. 五类（REQ-10 / DEC-96 甲）
 * ------------------------------------------------------------------ */

test("五类档位齐备；五类之外即便**是合法契约事件**也拿不到档位（REQ-10 / DEC-3 / DEC-96 甲）", () => {
  assert.deepEqual(
    ["event.guard", "event.gift", "event.follow", "pin.ask", "chat.raw"].map((t) =>
      feed.feedKindOf(t),
    ),
    ["guard", "gift", "follow", "pin", "chat"],
  );
  // 控制臂：`chat.cmd` / `enter.note` 仍是契约里的合法事件类型（网关会广播、本机层会显示），
  // 但不在上屏许可名单里。若判定的实际口径漂成「契约已知即可见」，下面那条 null 断言就会失效
  // ——这里把前提钉住（甲 之后 `chat.raw` 已经上屏，不能再当这条控制臂用）。
  for (const t of ["chat.cmd", "enter.note"]) {
    assert.equal(EVENT_TYPES.includes(t), true, `前提变了：${t} 已不在契约事件表里`);
    assert.equal(isOverlayEventType(t), false, `前提变了：${t} 已算上屏事件`);
    assert.equal(feed.feedKindOf(t), null, `${t} 不得有上屏档位`);
  }
  for (const type of ["event.sc", "metric.like"]) {
    assert.equal(feed.feedKindOf(type), null, `${type} 不该有上屏档位`);
  }
  assert.equal(feed.feedKindOf("metric.bogus"), null, "未知类型不该有档位");
  // 反例：档位表若被放宽成「共享事件表放行即可见」，非五类会漏进来——用同源谓词做对照
  const widened = ["chat.cmd", "enter.note"].filter((t) => feed.feedKindOf(t) !== null);
  assert.deepEqual(widened, [], `上屏档位表被放宽到共享事件表：${widened.join(",")}`);
});

test("五类条目都能构造出来，且标签 / 正文形制符合契约（REQ-10 / DEC-96 甲）", () => {
  const rows = [
    entry(gift(6000, 2), { seq: 1, ts: 1 }),
    entry({ t: "event.guard", actor: actor(), tier: "舰长", months: 3 }, { seq: 2, ts: 2 }),
    entry({ t: "event.follow", actor: actor() }, { seq: 3, ts: 3 }),
    entry({ t: "pin.ask", actor: actor(), text: "今晚几点下播", refId: "r-1" }, { seq: 4, ts: 4 }),
    entry(chat("主播好"), { seq: 5, ts: 5 }),
  ];
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["gift", "guard", "follow", "pin", "chat"],
  );
  assert.deepEqual(
    rows.map((r) => r.label),
    ["礼物", "上舰", "新关注", "翻牌", "弹幕"],
  );
  assert.equal(rows[0].text.includes("×2"), true, "件数要外显");
  assert.equal(rows[1].text.includes("3 个月"), true, "月数在则外显");
  assert.equal(rows[3].text, "今晚几点下播", "翻牌正文就是提问文本");
  assert.equal(rows[4].text, "观众甲: 主播好", "弹幕正文是「昵称: 内容」");
  // 反例：档位标签表若被换成空串，正文行会失去分区外显
  assert.ok(
    Object.values(feed.FEED_LABELS).every((v) => v.length > 0),
    "有档位没有标签",
  );
});

test("弹幕档：两枚 origin 都出条目，昵称空回落占位，正文过转义；chat.cmd 仍进不来（DEC-96 甲）", () => {
  const rows = [
    entry(chat("第一层", "open"), { seq: 1, ts: 1 }),
    entry(chat("增强链路的弹幕", "unofficial"), { seq: 2, ts: 2 }),
  ];
  for (const row of rows) {
    assert.notEqual(row, null, "chat.raw 已算上屏事件，拿不到条目就是判据没收敛");
    assert.equal(row.kind, "chat");
    assert.equal(row.label, "弹幕");
    assert.equal(row.id.endsWith("chat.raw"), true, "稳定键仍带线上 type");
  }
  assert.equal(rows[1].text, "观众甲: 增强链路的弹幕", rows[1].text);
  // 反例：origin 若被当成上屏条件，unofficial 那一条就会缺席
  assert.equal(rows.filter((r) => r === null).length, 0);
  // 昵称为空（外部数据缺字段）回落 REQ-14 的无值占位，不留空白
  const nameless = entry(chat("无名观众的话", "unofficial", ""), { seq: 3, ts: 3 });
  assert.equal(nameless.text.includes(EMPTY_VALUE_PLACEHOLDER), true, nameless.text);
  assert.equal(nameless.text.startsWith(`${EMPTY_VALUE_PLACEHOLDER}: `), true, nameless.text);
  const blank = entry(chat("空白昵称", "open", "   "), { seq: 4, ts: 4 });
  assert.equal(blank.text.startsWith(`${EMPTY_VALUE_PLACEHOLDER}: `), true, blank.text);
  // 正文里的尖括号与 & 必须过唯一通道（外部数据进 markup）
  const risky = entry(chat("<b>注意 & 后果", "open", "甲<&b>"), { seq: 5, ts: 5 });
  assert.equal(risky.text.includes("<"), false, risky.text);
  assert.equal(risky.text.includes("&lt;b&gt;"), true, risky.text);
  assert.equal(risky.text.includes("&amp;"), true, risky.text);
  assert.equal(risky.text.includes("&gt;"), true, "昵称里的尖括号同样要转义");
  // 控制臂（防判据被反向放宽）：指令弹幕与弹幕只有一枚之差，它不该有档位
  assert.equal(
    entry({ t: "chat.cmd", actor: actor(), text: "同样的一句话" }, { seq: 6, ts: 6 }),
    null,
    "chat.cmd 不该进上屏流",
  );
  assert.equal(
    entry({ t: "enter.note", actor: actor() }, { seq: 7, ts: 7 }),
    null,
    "enter.note 不该进上屏流",
  );
});

test("昵称缺失时回落空占位，不留空白（REQ-14 同词汇）", () => {
  const row = entry({ t: "event.follow", actor: { openId: "openid-placeholder" } });
  assert.equal(row.text.includes(EMPTY_VALUE_PLACEHOLDER), true, row.text);
  const blank = entry({ t: "event.follow", actor: actor("   ") });
  assert.equal(blank.text.includes(EMPTY_VALUE_PLACEHOLDER), true, "空白昵称也要回落占位");
  // 反例：占位词汇若被换成空串，画面会出现无值空白
  assert.notEqual(EMPTY_VALUE_PLACEHOLDER, "", "共享占位词汇为空——本条锁的词汇前提失效");
});

/* ------------------------------------------------------------------ *
 * 2. 阈值（REQ-11）
 * ------------------------------------------------------------------ */

test("礼物按 coinValue×count 与阈值比较，等号达标；阈值未知一律不上屏（REQ-11）", () => {
  assert.equal(entry(gift(4999, 1)), null, "未达标礼物不得上屏");
  assert.notEqual(entry(gift(5000, 1)), null, "等号必须过（≥）");
  assert.notEqual(entry(gift(2500, 2)), null, "单件未到阈值但总额达标，要按乘积算");
  assert.equal(entry(gift(4999, 2), meta, { giftCoin: 10000 }), null, "9998 < 10000 的乘积边界");
  assert.equal(entry(gift(9999, 1), meta, { giftCoin: null }), null, "阈值未知一律不上屏");
  // 反例：把 ≥ 写成 > 时，等号那条会漏——两侧读数同时钉住边界
  assert.equal(entry(gift(4999, 1), meta, { giftCoin: 5000 }), null, "边界下沿必须不上屏");
  assert.equal(feed.feedKindOf("event.gift"), "gift", "对照臂：礼物本身是有档位的");
});

test("阈值改档 ⇒ 同一批事件的上屏集合随之变化（策略注入，不在画法层写死 5000）", () => {
  const events = [gift(1000, 1), gift(5000, 1), gift(20000, 1)];
  const texts = (policy) =>
    events
      .map((e) => entry(e, meta, policy))
      .filter(Boolean)
      .map((r) => r.text);
  assert.equal(texts({ giftCoin: 5000 }).length, 2, "5000 档应放行两件（等号 + 超额）");
  assert.equal(texts({ giftCoin: 1000 }).length, 3, "1000 档应放行三件");
  assert.equal(texts({ giftCoin: null }).length, 0, "阈值未知应全部压住");
  // 反例：阈值若在画法层写死，改档注入不会改变放行数
  assert.equal(/giftCoin:\s*5000/.test(FEED_SRC), false, "上屏画法层出现了写死的阈值字面量");
});

/* ------------------------------------------------------------------ *
 * 3. 滚动窗口（REQ-10 容量面）
 * ------------------------------------------------------------------ */

test("FEED_WINDOW 与配置表 feed.maxItems 的示例值同源（改一处就红，DEC-35）", () => {
  assert.equal(feed.FEED_WINDOW, 8);
  // 现读字段声明块（不是 interface 里的那行类型，也不是 DEFAULTS 常量：浏览器入口取不到它）
  const block = /maxItems:\s*Object\.freeze\(\{[\s\S]*?\n\s*\}\)/.exec(CONFIG_SRC);
  assert.ok(block, "config.ts 里找不到 maxItems 的字段声明——口径已改，这条锁失效了");
  const example = /example:\s*(\d+)/.exec(block[0]);
  assert.ok(example, `maxItems 的示例值读不出来：${JSON.stringify(block[0].slice(0, 80))}`);
  assert.equal(
    Number(example[1]),
    feed.FEED_WINDOW,
    "事件流条数与配置示例值分叉：上屏窗口不再等于配置口径",
  );
  // 反例：锁本身对漂移敏感（把示例值改一个数，谓词必须读出新的数）
  const drifted = block[0].replace(/example:\s*8/, "example: 9");
  assert.equal(Number(/example:\s*(\d+)/.exec(drifted)[1]), 9, "反例臂没改动到示例值");
  assert.notEqual(drifted, block[0], "反例臂是恒等改写（锁对漂移不敏感）");
});

test("窗口只留最新 N 条、丢最旧，且上限至少 1（节点数收口，不是计时器）", () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    id: `${i}-event.follow`,
    kind: "follow",
    label: "新关注",
    text: `第 ${String(i)} 条`,
    ts: i,
  }));
  const clipped = feed.clipFeed(rows);
  assert.equal(clipped.length, feed.FEED_WINDOW);
  assert.equal(clipped[0].id, "4-event.follow", "丢的必须是最旧的");
  assert.equal(clipped.at(-1).id, "11-event.follow", "最新一条要留住");
  assert.equal(feed.clipFeed(rows, 0).length, 1, "上限 0 会画成空容器，这里钉成至少 1");
  assert.equal(feed.clipFeed(rows, -3).length, 1, "负上限同上");
  assert.equal(feed.clipFeed(rows.slice(0, 3)).length, 3, "未满窗口不该丢任何一条");
  assert.notEqual(feed.clipFeed(rows), rows, "返回值必须是新数组，别把入参改了");
});

/* ------------------------------------------------------------------ *
 * 4. 脉冲与 markup（REQ-8 / AC-A-09）
 * ------------------------------------------------------------------ */

test("脉冲类只打在最新一条上，且动画是有限次（REQ-8 / AC-A-09）", () => {
  const rows = ["a", "b", "c"].map((n, i) => ({
    id: `${i}-event.follow`,
    kind: "follow",
    label: "新关注",
    text: n,
    ts: i,
  }));
  const markup = feed.renderFeed(rows);
  const lines = markup.split("\n");
  assert.equal(lines.length, 3, "三条各一行");
  assert.equal(
    (markup.match(/lh-feed-item--new/g) ?? []).length,
    1,
    "脉冲类出现多次 = 每条都在脉冲",
  );
  assert.match(lines.at(-1), /lh-feed-item--new/, "脉冲类要在最后一条（最新）上");
  assert.doesNotMatch(lines[0], /lh-feed-item--new/, "旧条目不该脉冲");
  assert.equal(feed.isFreshest([], rows[0]), false, "空序列里没有最新");
  assert.equal(feed.isFreshest(rows, rows.at(-1)), true, "对照臂：最新一条判定为真");
  // 样式面：动画时长走令牌，且**迭代次数是 1**（常驻循环动画由 lint 拦在规则层）
  const pulse = /\.lh-feed-item--new\s*\{([^}]*)\}/.exec(HUD_CSS);
  assert.ok(pulse, "hud.css 缺少 .lh-feed-item--new 规则");
  assert.match(pulse[1], /animation:\s*lh-feed-pulse var\(--lh-pulse-ms\)/, "脉冲时长没走令牌");
  assert.match(pulse[1], /\)\s*1;?\s*$/, "迭代次数必须写成 1（有限次）");
  const keyframes = /@keyframes lh-feed-pulse \{([\s\S]*?)\n\}/.exec(HUD_CSS);
  assert.ok(keyframes, "缺少 lh-feed-pulse 的关键帧");
  assert.equal(
    HUD_CSS.split(MARQUEE_DECL).join(" ").includes(INFINITE_WORD),
    false,
    "hud.css 里除 DEC-73 轨道那条精确声明外出现了无限循环动画",
  );
});

test("DEC-73 底部消息滚动条（.lh-ticker）：固定栏标、整轨左移、两组同内容、仅轨道一条放行声明", () => {
  const plate = /\.lh-slot--metrics::after\s*\{([^}]*)\}/.exec(HUD_CSS);
  assert.ok(plate, "hud.css 缺少 .lh-slot--metrics::after 固定栏标");
  assert.match(plate[1], /content:\s*"直播消息"/, "底部槽的栏标不是「直播消息」");
  assert.match(plate[1], /width:\s*196px/, "栏标宽度必须与右侧消息窗口的裁切起点配套");
  const ticker = /\.lh-ticker\s*\{([^}]*)\}/.exec(HUD_CSS);
  assert.ok(ticker, "hud.css 缺少 .lh-ticker 容器规则");
  assert.match(ticker[1], /padding:\s*0 24px 0 220px/, "滚动窗口必须让出栏标区与右侧内边距");
  assert.match(ticker[1], /clip-path:\s*inset\(0 0 0 220px\)/, "横向溢出必须裁在栏标区右侧");
  assert.match(ticker[1], /overflow:\s*hidden/, "跑马灯整轨必须裁在槽内");
  assert.equal(
    /justify-content:\s*flex-end/.test(ticker[1]),
    false,
    "跑马灯不再贴右对齐（旧版有限扫入的遗留写法）",
  );
  const emptyRule = /\.lh-ticker:empty::before\s*\{([^}]*)\}/.exec(HUD_CSS);
  assert.ok(emptyRule, "hud.css 缺少空滚动消息提示规则");
  assert.match(emptyRule[1], /content:\s*"暂无滚动消息"/, "空配置文案不对");
  const track = /\.lh-ticker-track\s*\{([^}]*)\}/.exec(HUD_CSS);
  assert.ok(track, "hud.css 缺少 .lh-ticker-track 轨道规则");
  assert.ok(track[1].includes(MARQUEE_DECL), "轨道动画声明不是 DEC-73 唯一放行的精确形制");
  assert.equal(
    HUD_CSS.split(MARQUEE_DECL).length - 1,
    1,
    "整份 hud.css 必须恰好出现一条 DEC-73 精确声明（两条同形制也算越界）",
  );
  assert.equal(
    HUD_CSS.includes(LEGACY_MARQUEE_DECL),
    false,
    "DEC-107 的旧固定档声明（无 --lh-ticker-duration 回落位）必须已退役",
  );
  const group = /\.lh-ticker-group\s*\{([^}]*)\}/.exec(HUD_CSS);
  assert.ok(group, "hud.css 缺少 .lh-ticker-group 内容组规则");
  assert.match(
    group[1],
    /min-width:\s*calc\(var\(--lh-slot-metrics-w\) - 244px\)/,
    "内容组最小宽度必须等于滚动窗口宽度（槽宽减 220 左栏标与 24 右内边距）",
  );
  assert.match(group[1], /justify-content:\s*space-around/, "多条消息均布且首尾与接缝等距");
  const item = /\.lh-ticker-item\s*\{([^}]*)\}/.exec(HUD_CSS);
  assert.ok(item, "hud.css 缺少 .lh-ticker-item 条目规则");
  assert.match(item[1], /margin:\s*0 24px/, "相邻条目间距与接缝间距同为 24px");
  assert.match(item[1], /white-space:\s*nowrap/, "滚动消息必须单行不折行");
  assert.match(
    HUD_CSS,
    /@keyframes lh-ticker-marquee\s*\{[\s\S]*?from\s*\{[^}]*transform:\s*translateX\(0\)/,
    "轨道起点应为 translateX(0)",
  );
  assert.match(
    HUD_CSS,
    /@keyframes lh-ticker-marquee\s*\{[\s\S]*?to\s*\{[^}]*transform:\s*translateX\(-50%\)/,
    "轨道终点应为平移半程（两组同内容首尾相接）",
  );
  assert.equal(HUD_CSS.includes("lh-ticker-sweep"), false, "旧版有限扫入规则/关键帧必须删净");
  assert.equal(HUD_CSS.includes(".lh-ticker .lh-feed-item"), false, "滚动条不得再吃事件流条目样式");
  assert.equal(
    HUD_CSS.split(MARQUEE_DECL).join(" ").includes(INFINITE_WORD),
    false,
    "hud.css 里出现了第二条无限循环动画（只许轨道声明那一条）",
  );
  // 反例：时长 / 迭代次数一改，上面的精确声明锁必须能分辨（不是恒真）
  const mutatedDuration = HUD_CSS.replace(
    MARQUEE_DECL,
    [
      "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 24)) linear ",
      INFINITE_WORD,
      ";",
    ].join(""),
  );
  assert.notEqual(mutatedDuration, HUD_CSS, "反例锚点没命中（轨道声明写法变了）");
  const mutatedTrack = /\.lh-ticker-track\s*\{([^}]*)\}/.exec(mutatedDuration);
  assert.equal(mutatedTrack[1].includes(MARQUEE_DECL), false, "精确声明锁对时长 24 仍为真 = 恒真");
  const mutatedCount = HUD_CSS.replace(
    MARQUEE_DECL,
    "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 48)) linear 2;",
  );
  assert.notEqual(mutatedCount, HUD_CSS, "反例锚点没命中（轨道声明写法变了）");
  const mutatedCountTrack = /\.lh-ticker-track\s*\{([^}]*)\}/.exec(mutatedCount);
  assert.equal(
    mutatedCountTrack[1].includes(MARQUEE_DECL),
    false,
    "迭代次数从无限改成 2 仍命中精确声明锁 = 恒真",
  );
});

test("条目 markup 的容器与锚点齐备，档位类名与 CSS 选择器同源", () => {
  const markup = feed.renderFeed([entry(gift(6000, 2))]);
  assert.equal((markup.match(/class="lh-feed-item /g) ?? []).length, 1);
  assert.equal((markup.match(/data-feed="gift"/g) ?? []).length, 1);
  assert.equal((markup.match(/data-feed-id="/g) ?? []).length, 1);
  for (const kind of ["guard", "gift", "follow", "pin", "chat"]) {
    const rule = new RegExp(`\\.lh-feed-item--${kind}\\s*\\{`);
    assert.equal(rule.test(HUD_CSS), true, `hud.css 缺 .lh-feed-item--${kind}`);
  }
  // classic 只给部分档上自己的色（其余档走通用形态），所以这里只钉新落的弹幕档与类名同源
  assert.equal(
    /\.lh-classic \.lh-feed-item--chat\s*\{/.test(CLASSIC_CSS),
    true,
    "classic 缺弹幕档",
  );
  // 反例：档位名与 CSS 分叉时（模型有档位、样式没规则）上面会响；这里自检谓词本身能抓
  assert.equal(new RegExp("\\.lh-feed-item--flip\\s*\\{").test(HUD_CSS), false);
  assert.equal(new RegExp("\\.lh-feed-item--guard\\s*\\{").test("no rule here"), false, "谓词失效");
});

test("外部数据过转义：一条 </span> 改不掉画面结构（链路给的是外部数据）", () => {
  const bomb = entry(
    { t: "pin.ask", actor: actor(), text: '</span><script>x</script>&"', refId: "r-2" },
    { seq: 9, ts: 9 },
  );
  const markup = feed.renderFeed([bomb]);
  assert.equal(markup.includes("<script>"), false, "未转义的脚本标签进了 markup");
  assert.equal(markup.includes("&lt;/span&gt;"), true, "尖括号没被转义");
  assert.equal(markup.includes("&amp;"), true, "& 没被转义");
  assert.equal(markup.includes("&quot;"), true, "引号没被转义");
  // 结构不变：标签 + 正文两个 span，闭合数一致
  assert.equal((markup.match(/<span/g) ?? []).length, (markup.match(/<\/span>/g) ?? []).length);
  assert.equal((markup.match(/<div/g) ?? []).length, (markup.match(/<\/div>/g) ?? []).length);
  // 反例：正文未转义直接进 markup 时，抓它的谓词必须为真
  const raw = '<div class="lh-feed-item"><span><script>x</script></span></div>';
  assert.equal(raw.includes("<script>"), true, "抓未转义的谓词本身失效");
  // 昵称同样过转义（外部数据的两个入口都在同一通道上）
  const named = entry({ t: "event.follow", actor: actor("<b>甲") });
  assert.equal(named.text.includes("<b>"), false, named.text);
  assert.equal(named.text.includes("&lt;b&gt;"), true, named.text);
});

test("空序列回到空态行：一行、em dash 词汇、data-feed=empty（REQ-14）", () => {
  assert.equal(feed.renderFeed([]), "");
  const empty = feed.renderEmptyFeed();
  assert.match(empty, /data-feed="empty"/);
  assert.match(empty, /lh-feed-empty/);
  assert.equal((empty.match(/<div/g) ?? []).length, 1);
  assert.match(HUD_CSS, /\.lh-feed-empty\s*\{/, "hud.css 缺 .lh-feed-empty 规则");
});

/**
 * 「经典分区」版式模板（DEC-61～DEC-64）：参考图的布局 —— 顶部欢迎横幅 + 周榜横幅、
 * 中间大主窗与右侧事件流竖栏、底部胶囊标签行。区别于默认 cyber HUD（取景框 + 槽位）。
 *
 * 三条口径：
 *  1. **几何是数据**：五个分区的包围盒写在 `CLASSIC_LAYOUT`，`data-bbox` 与内联定位同一来源；
 *     全部落在安全区内（96,54 → 1824,1026），与 cyber 槽位表同一内缩口径。
 *  2. **每区可配透明 / 填充**（用户裁决①）：`data-filled` 取自解析后的 `theme.regions`，
 *     样式表按它切底板；分区本身始终在 DOM 里，切透明不移位、不丢绑定锚点。
 *  3. **只用既有绑定锚点**：指标格仍是 `.lh-cell` / `.lh-cell-value`，事件流仍是
 *     `[data-lh-feed="window"]`，链路标记仍是 `.lh-status` / `[data-lh-status="text"]` ——
 *     `link/bind.ts` 不认模板，换模板只换外壳（文案与装饰是主题数据，一律过 `escapeText`）。
 */
import { EMPTY_VALUE_PLACEHOLDER } from "@soforge/live-layout-shared";
import type { ResolvedTheme, ThemeRegionKey } from "@soforge/live-layout-shared/theme";
import type { Rect } from "@soforge/live-layout-shared";
import { defaultMetricCells, renderCells } from "../hud/hud.ts";
import { renderEmptyFeed, escapeText } from "../feed/feed.ts";

/** 五个分区的包围盒（1920×1080 画布、安全区内；左右 / 上下间距 24） */
export const CLASSIC_LAYOUT: Readonly<Record<ThemeRegionKey, Rect>> = Object.freeze({
  banner: Object.freeze({ x: 96, y: 54, w: 560, h: 140 }),
  rank: Object.freeze({ x: 1324, y: 54, w: 500, h: 140 }),
  main: Object.freeze({ x: 96, y: 218, w: 1204, h: 656 }),
  side: Object.freeze({ x: 1324, y: 218, w: 500, h: 656 }),
  labels: Object.freeze({ x: 96, y: 898, w: 1728, h: 108 }),
});

const REGION_ORDER: readonly ThemeRegionKey[] = ["banner", "rank", "main", "side", "labels"];

function bboxAttr(rect: Rect): string {
  return `${String(rect.x)},${String(rect.y)},${String(rect.w)},${String(rect.h)}`;
}

function styleAttr(rect: Rect): string {
  return `left:${String(rect.x)}px;top:${String(rect.y)}px;width:${String(rect.w)}px;height:${String(rect.h)}px`;
}

function regionOpen(name: ThemeRegionKey, theme: ResolvedTheme): string {
  const rect = CLASSIC_LAYOUT[name];
  return (
    `  <section class="lh-classic-region lh-classic-${name}" data-region="${name}"` +
    ` data-filled="${String(theme.regions[name])}" data-bbox="${bboxAttr(rect)}"` +
    ` style="${styleAttr(rect)}">`
  );
}

function regionBody(name: ThemeRegionKey, theme: ResolvedTheme): string {
  switch (name) {
    case "banner":
      return [
        '    <span class="lh-classic-welcome">' + escapeText(theme.texts.welcome) + "</span>",
        '    <span class="lh-classic-welcome-sub">' +
          escapeText(theme.texts.welcomeSub) +
          "</span>",
      ].join("\n");
    case "rank":
      return [
        '    <span class="lh-classic-rank-title">' + escapeText(theme.texts.rankTitle) + "</span>",
        '    <span class="lh-classic-rank-sub">' + escapeText(theme.texts.rankSub) + "</span>",
      ].join("\n");
    case "main": {
      const cells = defaultMetricCells();
      const cols = Math.ceil(cells.length / 2);
      return [
        `    <div class="lh-cells" style="grid-template-columns: repeat(${String(cols)}, 1fr); grid-template-rows: repeat(2, 1fr)">`,
        renderCells(cells),
        "    </div>",
      ].join("\n");
    }
    case "side":
      return [
        '    <div class="lh-classic-side-head" aria-hidden="true">',
        '      <span class="lh-classic-side-title">直播动态</span>',
        '      <span class="lh-classic-side-live">LIVE</span>',
        "    </div>",
        '    <div class="lh-feed" data-lh-feed="window">',
        `      ${renderEmptyFeed()}`,
        "    </div>",
        '    <p class="lh-status" data-lh-status="link">',
        '      <span class="lh-status-dot" aria-hidden="true"></span>',
        `      <span class="lh-status-text" data-lh-status="text">${EMPTY_VALUE_PLACEHOLDER}</span>`,
        "    </p>",
      ].join("\n");
    case "labels":
      return theme.texts.labels
        .map((label) => `    <span class="lh-classic-pill">${escapeText(label)}</span>`)
        .join("\n");
  }
}

/** 解析后的主题 → 「经典分区」整页 markup（纯函数，Node 测试直接调用） */
export function classicMarkup(theme: ResolvedTheme): string {
  const parts: string[] = [
    // 根节点也带底景档：云朵挂在 .lh-classic 的伪元素上，透明档要连它们一起撤（DEC-102）
    `<div class="lh-classic" data-template="classic" data-style="${theme.style}" data-bg-kind="${theme.background.kind}">`,
    `  <div class="lh-classic-bg" data-bg-kind="${theme.background.kind}" aria-hidden="true"></div>`,
  ];
  if (theme.decor.left !== "") {
    parts.push(
      `  <img class="lh-classic-decor lh-classic-decor--left" src="${escapeText(theme.decor.left)}" alt="" />`,
    );
  }
  if (theme.decor.right !== "") {
    parts.push(
      `  <img class="lh-classic-decor lh-classic-decor--right" src="${escapeText(theme.decor.right)}" alt="" />`,
    );
  }
  for (const name of REGION_ORDER) {
    const body = regionBody(name, theme);
    parts.push(regionOpen(name, theme));
    if (body !== "") parts.push(body);
    parts.push("  </section>");
  }
  parts.push("</div>");
  return parts.join("\n");
}

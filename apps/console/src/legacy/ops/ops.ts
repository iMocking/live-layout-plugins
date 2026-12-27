/**
 * 本机层（ops）分区壳（v2「直播工作台」）—— 一块一页的管理页，只有壳与挂载点，不接数据。
 *
 * 纪律（与前版相同）：
 *  1. 物理分区：节点全部带 `lh-ops` 前缀 + 根标记 `data-lh-surface="ops"`，只许出现在本机层。
 *  2. 壳不请求端点：不 fetch、不建连接、无定时器、无循环动画。
 *  3. 一次写满各页、非当前页只打 `hidden`：面板层持有挂载点引用，换页不重建壳。
 *
 * v2 的变化：页头去掉 01–20 编号与 DEC/任务编号，只留标题 + 一句话说明 + 可抄地址；
 * 归属编号退到 `data-lh-ops-owner` 属性（机检与排障仍可读，不打扰用户）。
 */
import {
  DEFAULT_OPS_PAGE,
  isOpsPageId,
  OPS_PAGES,
  type OpsPageDef,
  type OpsPageId,
} from "./pages.ts";

/** 顶部状态条：只留全局计数与动作位（业务读数归各页自己） */
function statusBar(): string {
  return [
    '  <header class="lh-ops-bar" data-lh-ops="top">',
    '    <span class="lh-ops-name">运营台</span>',
    '    <span class="lh-ops-sub">#/ops · 控制台路由</span>',
    '    <span class="lh-ops-spacer"></span>',
    '    <span class="lh-ops-chip" data-lh-ops="dirty" hidden>待提交 <b data-lh-ops-value="dirty">0</b> 项</span>',
    '    <span class="lh-ops-chip lh-ops-chip--warn" data-lh-ops="rejected" hidden>被拒来源 <b data-lh-ops-value="rejected">0</b></span>',
    '    <span class="lh-ops-slot" data-lh-ops-mount="top-actions"></span>',
    "  </header>",
  ].join("\n");
}

/**
 * 一页：页头（标题 + 说明 + 可抄地址）+ 一块挂载点。
 * `active` 决定谁不带 `hidden`；其余页留在 DOM 里，面板层的引用与草稿才不会随换页丢失。
 */
function page(def: OpsPageDef, active: boolean): string {
  const head = def.bareHead
    ? [
        '      <header class="lh-ops-page-head lh-ops-page-head--bare">',
        `        <span class="lh-ops-page-route">#/ops/${def.id}</span>`,
        "      </header>",
      ].join("\n")
    : [
        '      <header class="lh-ops-page-head">',
        "        <div>",
        `          <h2 class="lh-ops-page-title">${def.title}</h2>`,
        `          <p class="lh-ops-page-sub">${def.note}</p>`,
        "        </div>",
        `        <span class="lh-ops-page-route">#/ops/${def.id}</span>`,
        "      </header>",
      ].join("\n");
  return [
    `    <section class="lh-ops-page" data-lh-ops="page" data-lh-ops-page="${def.id}" data-lh-ops-owner="${def.owner}"${active ? "" : " hidden"}>`,
    head,
    `      <div class="lh-ops-slot" data-lh-ops-mount="${def.id}">${def.note}</div>`,
    "    </section>",
  ].join("\n");
}

function pages(active: OpsPageId): string {
  return [
    '  <div class="lh-ops-pages" data-lh-ops="pages">',
    OPS_PAGES.map((def) => page(def, def.id === active)).join("\n"),
    "  </div>",
  ].join("\n");
}

/** 分区说明：默认折叠，只给排障与评审看 */
function partitionNote(): string {
  return [
    '  <details class="lh-ops-about" data-lh-ops="partition">',
    "    <summary>分区说明（本机层 / 观众可见层）</summary>",
    '    <p class="lh-ops-note">',
    "      与观众可见层<b>共享</b>令牌、槽位表与指标图标表；<b>不共享</b> DOM 与 HTML 入口。",
    "    </p>",
    '    <div class="lh-ops-slot" data-lh-ops-mount="mirror">观众可见层只读镜像（不在本机层重绘上屏 DOM）</div>',
    "  </details>",
  ].join("\n");
}

export function opsShell(active?: unknown): string {
  const pageId: OpsPageId = isOpsPageId(active) ? active : DEFAULT_OPS_PAGE;
  return [
    statusBar(),
    '  <main class="lh-ops-main">',
    pages(pageId),
    partitionNote(),
    "  </main>",
    '  <footer class="lh-ops-foot" data-lh-ops="foot">',
    "    本机层 · 不请求 /status、无常驻定时器；读数只由入站帧与操作驱动。",
    "  </footer>",
  ].join("\n");
}

/**
 * 挂载入口：把壳写进 #ops-root（入口薄、壳纯）。
 * `active` 只决定首屏揭开哪一页；换页由 `panels.ts` 的 `setPage` 改 `hidden`，不重写壳。
 */
export function mountOps(host: Document | HTMLElement, active?: unknown): void {
  const root = "getElementById" in host ? host.getElementById("ops-root") : host;
  if (!root) return;
  root.innerHTML = opsShell(active);
}

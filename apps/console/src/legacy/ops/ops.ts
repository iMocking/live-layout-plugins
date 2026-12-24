/**
 * T-2.1 / DEC-93 · 本机层（ops）分区壳 —— 一块一页的管理页，只有壳与挂载点，不接数据
 * （docs/03 T-2.1 / DEC-2 / DEC-44；拆页口径见 docs/02 §7 DEC-93）
 *
 * 三条纪律决定了这个文件长什么样：
 *  1. **物理分区**：ops 是独立入口面，与观众可见层主页不共享 DOM。因此这里的节点全部
 *     带 `lh-ops` 前缀 + 根标记 `data-lh-surface="ops"`——这两枚标记**只许**出现在本机层，
 *     上屏入口与上屏模块图命中数必须为 0（机检见 apps/console/test/ops-entry.test.mjs）。
 *     共享的是令牌与槽位表（@soforge/live-layout-stage/tokens/tokens.css 由 packages/shared 生成），不是 DOM。
 *  2. **来源门 ≠ 分区门**（DEC-44 登记的代价）：同端口下 overlay 页与 ops 页在网关
 *     loopback.ts 的 CONFIG_WRITE_ORIGINS 里是同一个源，来源门只挡「同机的另一个网页」，
 *     挡不住也**不需要**区分这两个页面——分区由入口与产物保证。
 *  3. **壳不请求端点**：本文件的输出是纯标记——壳自己不 fetch、不建连接、无定时器、无循环动画
 *     （REQ-8 / AC-A-09 的纪律同样适用在本机层），所以每页只留 `data-lh-ops-mount` 挂载点。
 *     当日计划（T-2.2）、普通弹幕（T-2.3）、数据落库（DEC-88）、直播数据源（DEC-91 P3）四块
 *     **已在画数据**（`panels.ts` 经入口注入的 `send` / `phase` 取数，壳仍不请求端点），
 *
 * DEC-93 改的是**排布**不是内容：原本的三列九块同屏（`OPS_COLUMNS`）拆成十页，DEC-91 P3 再补
 * 单源在 `pages.ts`（左栏条目读同一张表）。壳一次性把各页都写进 DOM，非当前页只打 `hidden`——
 * 不按需重建，因为面板层持有挂载点引用（`panels.ts` 的 rdMount / feedBox / storageMount），
 * 换页重挂会连带断链并重跑 `rd.ingest()`，把未提交的当日计划草稿冲掉。
 */
import {
  DEFAULT_OPS_PAGE,
  isOpsPageId,
  OPS_PAGES,
  type OpsPageDef,
  type OpsPageId,
} from "./pages.ts";

/** 顶栏：状态计数 + 脏态提示位。脏态只在顶栏（DEC-46 ②），不加 document.title 标记、不加 beforeunload */
function topbar(): string {
  return [
    '  <header class="lh-ops-top" data-lh-ops="top">',
    '    <span class="lh-ops-name">本机层运营视图</span>',
    '    <span class="lh-ops-sub">#/ops · 控制台路由 · 各分区一页，已落当日计划、弹幕、数据落库与直播数据源四块面板</span>',
    '    <span class="lh-ops-chip" data-lh-ops="view-decl">视图声明 <b>ops</b></span>',
    '    <span class="lh-ops-chip" data-lh-ops="dirty" hidden>待提交 <b data-lh-ops-value="dirty">0</b> 项</span>',
    '    <span class="lh-ops-chip lh-ops-chip--warn" data-lh-ops="rejected" hidden>',
    '      被拒来源 <b data-lh-ops-value="rejected">0</b>',
    "    </span>",
    '    <span class="lh-ops-spacer"></span>',
    '    <span class="lh-ops-slot" data-lh-ops-mount="top-actions">页内动作位（导出日志 / 更多）随 T-2.7 落</span>',
    "  </header>",
  ].join("\n");
}

/**
 * 分区带：左右两栏是「分区」这件事的外显。
 * 右侧的观众可见层镜像属于后续切片——本切片只留位，不在 ops 页里重绘上屏 DOM。
 */
function partitionBand(): string {
  return [
    '  <section class="lh-ops-band" data-lh-ops="partition">',
    '    <h2 class="lh-ops-band-title">分区线（本机层 / 观众可见层）</h2>',
    '    <p class="lh-ops-note">',
    "      与观众可见层<b>共享</b>：packages/shared 的令牌、槽位表与指标图标表；",
    "      <b>不共享</b> DOM 与 HTML 入口。两族判据（上屏面 0 命中 ops 标记、无同页切换开关）",
    "      由 apps/console/test/ops-entry.test.mjs 机检。",
    "    </p>",
    '    <div class="lh-ops-slot" data-lh-ops-mount="mirror">观众可见层只读镜像（T-2.1 只留位，不在本机层重绘上屏 DOM）</div>',
    "  </section>",
  ].join("\n");
}

/**
 * 一页：页头（序号 + 标题 + 归属 + 落码态 + 可抄的地址）+ 一块挂载点。
 * `active` 决定谁不带 `hidden`；其余页留在 DOM 里，面板层的引用与草稿才不会随换页丢失。
 */
function page(def: OpsPageDef, active: boolean): string {
  return [
    `    <section class="lh-ops-page" data-lh-ops="page" data-lh-ops-page="${def.id}"${active ? "" : " hidden"}>`,
    '      <header class="lh-ops-page-head">',
    `        <span class="lh-ops-page-num">${def.num}</span>`,
    `        <h2 class="lh-ops-page-title">${def.title}</h2>`,
    `        <span class="lh-ops-tag">${def.owner}</span>`,
    def.landed ? "" : '        <span class="lh-ops-tag lh-ops-tag--todo">界面未落码</span>',
    '        <span class="lh-ops-spacer"></span>',
    `        <span class="lh-ops-page-route">#/ops/${def.id}</span>`,
    "      </header>",
    `      <div class="lh-ops-slot" data-lh-ops-mount="${def.id}">${def.note}</div>`,
    "    </section>",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function pages(active: OpsPageId): string {
  return [
    '  <div class="lh-ops-pages" data-lh-ops="pages">',
    OPS_PAGES.map((def) => page(def, def.id === active)).join("\n"),
    "  </div>",
  ].join("\n");
}

export function opsShell(active?: unknown): string {
  const page: OpsPageId = isOpsPageId(active) ? active : DEFAULT_OPS_PAGE;
  return [
    topbar(),
    '  <main class="lh-ops-main">',
    partitionBand(),
    pages(page),
    "  </main>",
    '  <footer class="lh-ops-foot" data-lh-ops="foot">',
    "    壳与面板：本页不请求 /status、无常驻定时器；入站帧进内存态（legacy/ops/collect.ts），当日计划（T-2.2）、普通弹幕（T-2.3）、数据落库（DEC-88）与直播数据源（DEC-91 P3）四块面板已画，其余七页按 T-2.4 ～ T-2.8 / REQ-29 逐批落码。",
    "  </footer>",
  ].join("\n");
}

/**
 * 挂载入口：把壳写进 #ops-root（与 probe/main.ts 同一形制：入口薄、壳纯）。
 * `active` 只决定首屏揭开哪一页；换页由 `panels.ts` 的 `setPage` 改 `hidden`，不重写壳。
 */
export function mountOps(host: Document | HTMLElement, active?: unknown): void {
  const root = "getElementById" in host ? host.getElementById("ops-root") : host;
  if (!root) return;
  root.innerHTML = opsShell(active);
}

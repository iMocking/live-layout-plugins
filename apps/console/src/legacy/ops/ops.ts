/**
 * T-2.1 · 本机层（ops）分区壳 —— 只有壳与挂载点，不接数据（docs/03 T-2.1 / DEC-2 / DEC-44）
 *
 * 三条纪律决定了这个文件长什么样：
 *  1. **物理分区**：ops 是独立 HTML 入口，与观众可见层主页不共享 DOM。因此这里的节点全部
 *     带 `lh-ops` 前缀 + 根标记 `data-lh-surface="ops"`——这两枚标记**只许**出现在本机层，
 *     上屏入口与上屏模块图命中数必须为 0（机检见 apps/console/test/ops-entry.test.mjs）。
 *     共享的是令牌与槽位表（@soforge/live-layout-stage/tokens/tokens.css 由 packages/shared 生成），不是 DOM。
 *  2. **来源门 ≠ 分区门**（DEC-44 登记的代价）：同端口下 overlay 页与 ops 页在网关
 *     loopback.ts 的 CONFIG_WRITE_ORIGINS 里是同一个源，来源门只挡「同机的另一个网页」，
 *     挡不住也**不需要**区分这两个页面——分区由入口与产物保证。
 *  3. **壳不请求端点**：本文件的输出是纯标记——壳自己不 fetch、不建连接、无定时器、无循环动画
 *     （REQ-8 / AC-A-09 的纪律同样适用在本机层），所以每个分区只留 `data-lh-ops-mount`
 *     挂载点。T-1.7 接上收帧（`collect.ts` 的内存态），T-2.2 / T-2.3 起了当日计划与普通弹幕
 *     两块面板，DEC-88 又加了「数据落库」开关/状态面板——**三块已在画数据**（`panels.ts` 经入口
 *     注入的 `send` / `phase` 取数，壳仍不请求端点），其余分区仍按 T-2.4 ～ T-2.8 逐批替换。
 *
 * 样机（ops-preview.html）里的顶栏与各分区顺序按签核版复刻；样机自造的 `--op-*` 令牌族
 * **没有**搬进来——颜色与尺寸一律走生成的 `--lh-*`（REQ-4 单一来源，由 color-single-source
 * 与 gen:check 两条闸门守着）。
 */

/** 挂载点归属：id 是机检锚，改名要同步 apps/live/test/ops-entry.test.mjs */
export interface OpsMount {
  id: string;
  title: string;
  /** 归属任务编号（docs/03），壳上以标签外显 */
  owner: string;
  /** 这块位置将来放什么、以及签核过的形制约束——骨架期唯一的内容 */
  note: string;
}

/** 三列布局，与签核样机一致（列内自上而下） */
export const OPS_COLUMNS: readonly (readonly OpsMount[])[] = Object.freeze([
  Object.freeze([
    {
      id: "rundown",
      title: "当日计划",
      owner: "T-2.2",
      note: "条目表与「从模板复制为新场次」。清单只落本机文件，不进观众可见层产物。",
    },
    {
      id: "filterlist",
      title: "不上屏名单",
      owner: "T-2.4",
      note: "名单读写与「重读文件」。写回通道的存在性/条数与 /status 的 filter 字段同源，别在页内另算一份。",
    },
  ]),
  Object.freeze([
    {
      id: "feed",
      title: "普通弹幕（本机滚动）",
      owner: "T-2.3",
      note: "滚动区、暂停、上限与丢弃最旧计数。名单命中条在上屏侧已被筛除，本机仍可见——这是分区的定义而非漏洞。",
    },
    {
      id: "audio",
      title: "提示音与阈值",
      owner: "T-2.6",
      note: "总开关、音量、试听、礼物阈值。提示音由 WebAudio 现算，不引入音效资源，也不做 TTS。",
    },
  ]),
  Object.freeze([
    {
      id: "pin",
      title: "翻牌候选与上屏",
      owner: "T-2.5",
      note: "候选列表与翻牌/撤销。DEC-46 ③：命中不上屏名单的候选，本侧按钮禁用且不发帧——判据与按钮同批落，本切片只留位。",
    },
    {
      id: "diag",
      title: "链路与诊断",
      owner: "T-2.7",
      note: "/status 与 /status/stream 的只读外显。帧率与渲染耗时在 /status 没有字段源，届时只能标令牌声明值（--lh-fps），不得冒充实测读数（DEC-46 诊断面）。",
    },
    {
      id: "recovery",
      title: "跨场次持久化与重启恢复",
      owner: "T-2.8",
      note: "恢复 N/N 的外显，与顶栏那枚 chip 同源（置顶是为了不滚到页面底部才看得见）。",
    },
    {
      id: "storage",
      title: "数据落库",
      owner: "DEC-88",
      note: "落库开关与运行态：只写本机配置并重启网关后生效，不热启停数据库。",
    },
    {
      id: "control",
      title: "链路控制",
      owner: "REQ-29",
      note: "启动源 / 停止源 / 重连 / 结束场次，受 G2 闸门约束：未达门槛前只读。",
    },
  ]),
]);

/** 顶栏：状态计数 + 脏态提示位。脏态只在顶栏（DEC-46 ②），不加 document.title 标记、不加 beforeunload */
function topbar(): string {
  return [
    '  <header class="lh-ops-top" data-lh-ops="top">',
    '    <span class="lh-ops-name">本机层运营视图</span>',
    '    <span class="lh-ops-sub">#/ops · 控制台路由 · 已落当日计划、弹幕与数据落库三块面板</span>',
    '    <span class="lh-ops-chip" data-lh-ops="view-decl">视图声明 <b>ops</b></span>',
    '    <span class="lh-ops-chip" data-lh-ops="dirty" hidden>待提交 <b data-lh-ops-value="dirty">0</b> 项</span>',
    '    <span class="lh-ops-chip lh-ops-chip--warn" data-lh-ops="rejected" hidden>',
    '      被拒来源 <b data-lh-ops-value="rejected">0</b>',
    "    </span>",
    '    <span class="lh-ops-spacer"></span>',
    '    <span class="lh-ops-slot" data-lh-ops-mount="top-actions">顶栏动作位（导出日志 / 更多）随 T-2.7 落</span>',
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
    "      由 apps/live/test/ops-entry.test.mjs 机检。",
    "    </p>",
    '    <div class="lh-ops-slot" data-lh-ops-mount="mirror">观众可见层只读镜像（T-2.1 只留位，不在本机层重绘上屏 DOM）</div>',
    "  </section>",
  ].join("\n");
}

function panel(mount: OpsMount): string {
  return [
    `    <section class="lh-ops-panel" data-lh-ops="${mount.id}">`,
    '      <header class="lh-ops-panel-head">',
    `        <h3 class="lh-ops-panel-title">${mount.title}</h3>`,
    `        <span class="lh-ops-tag">${mount.owner}</span>`,
    "      </header>",
    `      <div class="lh-ops-slot" data-lh-ops-mount="${mount.id}">${mount.note}</div>`,
    "    </section>",
  ].join("\n");
}

function columns(): string {
  return OPS_COLUMNS.map((col) =>
    ['    <div class="lh-ops-col" data-lh-ops="col">', ...col.map(panel), "    </div>"].join("\n"),
  ).join("\n");
}

function grid(): string {
  return ['  <div class="lh-ops-grid" data-lh-ops="grid">', columns(), "  </div>"].join("\n");
}

/** 本机层自己的操作日志面板——与网关日志是两件事，别混（导出走网关那条环回端点） */
function logBar(): string {
  return [
    '  <section class="lh-ops-logbar" data-lh-ops="log">',
    '    <h2 class="lh-ops-band-title">操作与状态日志（本机层面板，非网关日志）</h2>',
    '    <div class="lh-ops-slot" data-lh-ops-mount="log"></div>',
    "  </section>",
  ].join("\n");
}

export function opsShell(): string {
  return [
    topbar(),
    '  <main class="lh-ops-main">',
    partitionBand(),
    grid(),
    logBar(),
    "  </main>",
    '  <footer class="lh-ops-foot" data-lh-ops="foot">',
    "    壳与面板：本页不请求 /status、无常驻定时器；入站帧进内存态（src/ops/collect.ts），当日计划（T-2.2）、普通弹幕（T-2.3）与数据落库（DEC-88）三块面板已画，其余分区按 T-2.4 ～ T-2.8 逐批落码。",
    "  </footer>",
  ].join("\n");
}

/** 挂载入口：把壳写进 #ops-root（与 probe/main.ts 同一形制：入口薄、壳纯） */
export function mountOps(host: Document | HTMLElement): void {
  const root = "getElementById" in host ? host.getElementById("ops-root") : host;
  if (!root) return;
  root.innerHTML = opsShell();
}

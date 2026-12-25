/**
 * 运营组的页面清单（DEC-93：本机层从「一屏三区九块」改成「一块一页」的管理页）。
 *
 * 与 `../editor/sections.ts` 同一形制，也同一条理由：**只放元数据，零值导入**——routes.tsx 要静态
 * 读它拼左栏条目，一旦这里 import 了实现面，整块 ops 面板就会被拽进 console 入口 chunk，
 * 「ops 壳字面不在 index.html 直接装载的 asset 里」那条判据当场不成立（机检见
 * apps/console/test/ops-entry.test.mjs）。
 *
 * 编号延续主题组：主题占 01～09，运营从 10 起。序号写在这里而不是左栏里算，是为了让
 * 「菜单顺序 = 页面顺序 = 落码优先级」这件事只有一处可改。
 *
 * `landed: false` 的七块是 T-2.4 ～ T-2.8 与 REQ-29 的位：壳照旧留 `data-lh-ops-mount` 挂载点
 * 与说明文案，页面标题带上「界面未落码」的标签——拆页不能让没落的东西看起来像落了。
 */
export type OpsPageId =
  | "rundown"
  | "filterlist"
  | "feed"
  | "audio"
  | "pin"
  | "diag"
  | "recovery"
  | "storage"
  | "control"
  | "log"
  | "source";

export interface OpsPageDef {
  /** 挂载点归属：id 是机检锚，改名要同步 apps/console/test/ops-entry.test.mjs 的 OPS_MOUNTS */
  id: OpsPageId;
  /** 页面标题（壳的分区头） */
  title: string;
  /** 归属任务编号（docs/03），壳上以标签外显 */
  owner: string;
  /** 这块位置将来放什么、以及签核过的形制约束——骨架期唯一的内容 */
  note: string;
  /** 左栏序号（延续主题组的 01～09） */
  num: string;
  /** 左栏条目文案：比页面标题短，208px 的栏宽放不下「跨场次持久化与重启恢复」 */
  label: string;
  /** 已落界面层的块（rundown / feed / storage / source 四块由 panels.ts 画数据） */
  landed: boolean;
}

/** 单源清单：左栏条目、壳里的分区块、#ops 重定向的默认页都从这一张表派生 */
export const OPS_PAGES: readonly OpsPageDef[] = Object.freeze([
  {
    id: "rundown",
    num: "10",
    label: "当日计划",
    title: "当日计划",
    owner: "T-2.2",
    landed: true,
    note: "条目表与「从模板复制为新场次」。清单只落本机文件，不进观众可见层产物。",
  },
  {
    id: "filterlist",
    num: "11",
    label: "不上屏名单",
    title: "不上屏名单",
    owner: "T-2.4",
    landed: false,
    note: "名单读写与「重读文件」。写回通道的存在性/条数与 /status 的 filter 字段同源，别在页内另算一份。",
  },
  {
    id: "feed",
    num: "12",
    label: "普通弹幕",
    title: "普通弹幕（本机滚动）",
    owner: "T-2.3",
    landed: true,
    note: "滚动区、暂停、上限与丢弃最旧计数。名单命中条在上屏侧已被筛除，本机仍可见——这是分区的定义而非漏洞。",
  },
  {
    id: "audio",
    num: "13",
    label: "提示音与阈值",
    title: "提示音与阈值",
    owner: "T-2.6",
    landed: false,
    note: "总开关、音量、试听、礼物阈值。提示音由 WebAudio 现算，不引入音效资源，也不做 TTS。",
  },
  {
    id: "pin",
    num: "14",
    label: "翻牌候选与上屏",
    title: "翻牌候选与上屏",
    owner: "T-2.5",
    landed: false,
    note: "候选列表与翻牌/撤销。DEC-46 ③：命中不上屏名单的候选，本侧按钮禁用且不发帧——判据与按钮同批落，本切片只留位。",
  },
  {
    id: "diag",
    num: "15",
    label: "链路与诊断",
    title: "链路与诊断",
    owner: "T-2.7",
    landed: false,
    note: "/status 与 /status/stream 的只读外显。帧率与渲染耗时在 /status 没有字段源，届时只能标令牌声明值（--lh-fps），不得冒充实测读数（DEC-46 诊断面）。",
  },
  {
    id: "recovery",
    num: "16",
    label: "持久化与恢复",
    title: "跨场次持久化与重启恢复",
    owner: "T-2.8",
    landed: false,
    note: "恢复 N/N 的外显，与页头那枚脏计数 chip 同源（置顶是为了不滚到页面底部才看得见）。",
  },
  {
    id: "storage",
    num: "17",
    label: "数据落库",
    title: "数据落库",
    owner: "DEC-88",
    landed: true,
    note: "落库开关与运行态：只写本机配置并重启网关后生效，不热启停数据库。",
  },
  {
    id: "control",
    num: "18",
    label: "链路控制",
    title: "链路控制",
    owner: "REQ-29",
    landed: false,
    note: "启动源 / 停止源 / 重连 / 结束场次，受 G2 闸门约束：未达门槛前只读。",
  },
  {
    id: "log",
    num: "19",
    label: "操作与状态日志",
    title: "操作与状态日志（本机层面板，非网关日志）",
    owner: "T-2.1",
    landed: false,
    note: "本机层自己的操作日志——与网关日志是两件事，别混（导出走网关那条环回端点）。",
  },
  {
    id: "source",
    num: "20",
    label: "直播数据源",
    title: "直播数据源（本机层热改）",
    owner: "DEC-91",
    landed: true,
    note: "卡 A 四字段走 config.apply：只动运行态、不写盘，重启网关回 config.yaml 的种子值。房间号 / SESSDATA 走 secrets.set：真写本机文件的 secrets 段，回执只念键名与三态（DEC-95 卡 A）；落点文件与段数仍无字段源，页内留位（DEC-96 §11 的五道条件同页自检）。",
  },
]);

/** `#/ops` 落点：已落码的第一块，而不是清单首项之外的某个占位。 */
export const DEFAULT_OPS_PAGE: OpsPageId = "rundown";

export function isOpsPageId(value: unknown): value is OpsPageId {
  return OPS_PAGES.some((p) => p.id === value);
}

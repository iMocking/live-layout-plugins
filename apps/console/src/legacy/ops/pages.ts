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
  | "source"
  | "config";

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
  /** 页头只留可抄路由、不画标题与说明（直播数据源页按用户要求收掉页头） */
  bareHead?: boolean;
}

/** 单源清单：左栏条目、壳里的分区块、#ops 重定向的默认页都从这一张表派生 */
export const OPS_PAGES: readonly OpsPageDef[] = Object.freeze([
  {
    id: "rundown",
    num: "10",
    label: "今日流程",
    title: "今日流程",
    owner: "T-2.2",
    landed: true,
    note: "本场的时间线清单，只保存在本机文件，不会进入直播画面。",
  },
  {
    id: "filterlist",
    num: "11",
    label: "不上屏名单",
    title: "不上屏名单",
    owner: "T-2.4",
    landed: true,
    note: "查看与维护不上屏名单；名单命中条在上屏侧已被筛除，本机仍可见。",
  },
  {
    id: "feed",
    num: "12",
    label: "弹幕台账",
    title: "弹幕台账",
    owner: "T-2.3",
    landed: true,
    note: "已落库弹幕的归档查询（读 /api/events）与本机实时滚动缓冲；落库未开启时台账会显示原因。",
  },
  {
    id: "audio",
    num: "13",
    label: "提示音与阈值",
    title: "提示音与阈值",
    owner: "T-2.6",
    landed: true,
    note: "提示音总开关、音量、试听与礼物阈值；提示音由 WebAudio 现算，不引入音频资源。",
  },
  {
    id: "pin",
    num: "14",
    label: "翻牌候选与上屏",
    title: "翻牌候选与上屏",
    owner: "T-2.5",
    landed: true,
    note: "翻牌候选来自本机收到的 pin.ask 事件；点「上屏」发送 action.pin（网关没有撤销通道）。",
  },
  {
    id: "diag",
    num: "15",
    label: "链路与诊断",
    title: "链路与诊断",
    owner: "T-2.7",
    landed: true,
    note: "链路状态、收帧计数与事件窗口的只读读数；没有字段源的项如实标注。",
  },
  {
    id: "recovery",
    num: "16",
    label: "持久化与恢复",
    title: "持久化与恢复",
    owner: "T-2.8",
    landed: true,
    note: "跨场次持久化与重启恢复的状态：当日计划、数据落库与凭据各自是否需要重启。",
  },
  {
    id: "storage",
    num: "17",
    label: "数据落库",
    title: "数据落库",
    owner: "DEC-88",
    landed: true,
    note: "把弹幕与事件写进本机数据库，供台账查询与复盘；修改后需重启网关。",
  },
  {
    id: "control",
    num: "18",
    label: "链路控制",
    title: "链路控制",
    owner: "REQ-29",
    landed: true,
    note: "启动 / 停止数据源、重连与结束场次；受 G2 闸门约束，未达门槛前只读。",
  },
  {
    id: "log",
    num: "19",
    label: "操作与状态日志",
    title: "操作与状态日志",
    owner: "T-2.1",
    landed: true,
    note: "本机层收到的帧记录（不是网关日志）；导出走网关的环回端点。",
  },
  {
    id: "source",
    num: "20",
    label: "直播数据源",
    title: "直播数据源",
    owner: "DEC-91",
    landed: true,
    bareHead: true,
    note: "选择弹幕来源通道、维护本机凭据，并查看连接自检的五道条件。",
  },
  {
    id: "config",
    num: "21",
    label: "参数配置",
    title: "参数配置",
    owner: "DEC-92",
    landed: true,
    note: "改 config.yaml 里的启动参数：整页一次写入本机覆盖，能热改的立即生效，其余重启网关后生效。",
  },
]);

/** `#/ops` 落点：已落码的第一块，而不是清单首项之外的某个占位。 */
export const DEFAULT_OPS_PAGE: OpsPageId = "rundown";

export function isOpsPageId(value: unknown): value is OpsPageId {
  return OPS_PAGES.some((p) => p.id === value);
}

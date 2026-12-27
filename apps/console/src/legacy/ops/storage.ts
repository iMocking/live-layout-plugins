/**
 * DEC-88 · 「数据落库」开关/状态面板 —— 纯模型 + markup 字符串，不碰 DOM
 *
 * 边界与另外两块面板一致：
 *  - 数据源只有 `collect.ts`（`storage.state` 单播投影）；面板不 fetch `/status`、不建第二条连接；
 *  - 写通道只有一条：`storage.save {enabled}`，经 `panels.ts` 注入的 `send` 走 ops 那条 WS；
 *  - 只改本机配置、不热启停存储：`storage.state` 的顶层 `enabled` 是**配置目标值**，运行期状态在
 *    `storage.state` 的 `storage` 快照里；两者可能暂时不同，界面必须把「重启网关后生效」说清楚。
 *
 * 外部数据一律现校：缺字段 / 类型不对时退回安全默认，不让一条坏帧炸掉面板。
 */
import { EMPTY_VALUE_PLACEHOLDER } from "@soforge/live-layout-shared";
import type { OpsCollector, StorageView } from "./collect.ts";
import { escapeOpsText, readBlock } from "./dom.ts";

/** 上行写帧型（DEC-88）：只写本机覆盖里的存储开关，载荷键 `enabled` 由网关 hub 定义 */
export const STORAGE_SAVE_TYPE = "storage.save";

/** 运行期状态全集（与契约 storage.states 同序；未知值原样显示，不冒充四档之一） */
export const STORAGE_STATES = ["disabled", "ready", "degraded", "unavailable"] as const;
export type StorageState = (typeof STORAGE_STATES)[number];

const STATE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  disabled: "未启用",
  ready: "就绪",
  degraded: "降级",
  unavailable: "不可用",
});

const REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "open-failed": "打开失败",
  "migrate-failed": "迁移失败",
  "dsn-missing": "缺少 DSN 引用",
  "dsn-placeholder": "DSN 仍是占位符",
  "driver-unknown": "未知驱动",
  "write-failed": "写入失败",
  "prune-failed": "清理失败",
  "invalid-payload": "载荷无效",
  "config-invalid": "配置校验未过",
  "dir-unavailable": "目录不可用",
  "backup-failed": "备份失败",
  "replace-failed": "替换目标文件失败",
});

export function storageStateLabel(state: string): string {
  return STATE_LABELS[state] ?? "未知状态";
}

export function storageReasonLabel(code: string): string {
  return REASON_LABELS[code] ?? "";
}

/** 只读投影：面板取当前视图（没有则返回 null，由调用方决定空态） */
export function storageViewOf(collector: OpsCollector): StorageView | null {
  return collector.storage();
}

/** 按钮文案 = 下一步动作（配置目标值决定，不是运行期状态） */
export function storageToggleLabel(view: StorageView | null): string {
  if (view === null) return "等待状态";
  return view.enabled ? "停用数据落库" : "启用数据落库";
}

/** 点击切换控件的写帧载荷；尚未收到状态时不发（返回 null） */
export function storageTogglePayload(view: StorageView | null): { enabled: boolean } | null {
  if (view === null) return null;
  return { enabled: !view.enabled };
}

function reasonHtml(code: string): string {
  const label = storageReasonLabel(code);
  const suffix = label === "" ? "" : `（${escapeOpsText(label)}）`;
  return `<b>${escapeOpsText(code)}</b>${suffix}`;
}

function issuesText(issues: readonly { path: string; message: string }[] | undefined): string {
  if (!issues || issues.length === 0) return "";
  const head = issues
    .slice(0, 3)
    .map((issue) => (issue.message === "" ? issue.path : `${issue.path}：${issue.message}`));
  const extra =
    issues.length > head.length ? `；另有 ${String(issues.length - head.length)} 项` : "";
  return `${head.join(" / ")}${extra}`;
}

/** 面板主体（工具条 + 读数容器）：挂载时写一次，之后只换读数与按钮文案 */
export function renderStorageShell(): string {
  return [
    '<section class="lh-src-card">',
    '  <header class="lh-src-head"><div><h3 class="lh-src-title">落库开关与运行态</h3><p class="lh-src-sub">只写本机配置，不热启停数据库；修改后需重启网关。</p></div></header>',
    '  <div class="lh-ops-toolbar">',
    '    <button type="button" class="lh-ops-btn" data-lh-ops-act="storage-toggle">等待状态</button>',
    '    <span class="lh-ops-lbl">只写本机配置，不热启停数据库</span>',
    "  </div>",
    '  <div class="lh-ops-read lh-src-read" data-lh-ops="storage-read"></div>',
    "</section>",
  ].join("\n");
}

/** 读数区：运行态（state + reasonCode）、配置目标 enabled、驱动与累计读数、重启提示、本地回执 */
export function renderStorageRead(view: StorageView | null, localNotice = ""): string {
  const rows: (readonly [string, string])[] = [];
  if (view === null) {
    rows.push([
      "运行状态",
      `${EMPTY_VALUE_PLACEHOLDER}（尚未收到 storage.state；连接建立后网关会单播推送）`,
    ]);
    rows.push(["配置 enabled", EMPTY_VALUE_PLACEHOLDER]);
  } else {
    const rt = view.storage;
    const runtimeReason =
      rt.reasonCode === null ? "" : ` · reasonCode=${reasonHtml(rt.reasonCode)}`;
    rows.push([
      "运行状态",
      `<b>${escapeOpsText(rt.state)}</b>（${escapeOpsText(storageStateLabel(rt.state))}）${runtimeReason}`,
    ]);
    rows.push([
      "配置 enabled",
      `<b>${view.enabled ? "true" : "false"}</b>（${view.enabled ? "已配置开启" : "已配置关闭"}）`,
    ]);
    rows.push(["驱动", rt.driver === "" ? EMPTY_VALUE_PLACEHOLDER : escapeOpsText(rt.driver)]);
    rows.push([
      "累计读数",
      `写入 ${String(rt.written)} · 丢弃 ${String(rt.dropped)} · 写错 ${String(rt.writeErrors)} · 表版本 ${String(rt.schemaVersion)}`,
    ]);
    if (view.reasonCode !== undefined) {
      const detail = issuesText(view.issues);
      rows.push([
        "上次保存",
        `被拒：${reasonHtml(view.reasonCode)}${detail === "" ? "" : `（${escapeOpsText(detail)}）`}`,
      ]);
    }
  }
  rows.push(["生效方式", "<b>重启网关后生效</b>（写本机配置，不热启停数据库）"]);
  if (localNotice !== "") rows.push(["操作结果", escapeOpsText(localNotice)]);
  return readBlock(rows);
}

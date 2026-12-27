/**
 * T-2.2 / T-2.3 / DEC-88 / DEC-91 P3 · 本机层面板的挂载与事件接线 —— 唯一读写 DOM 的一层
 *
 * 分工（决定了为什么这一层可以这么薄）：
 *  - `rundown.ts` / `feedlist.ts` 是**纯模型 + markup 字符串**：能在 Node 里直接断言，不需要假 DOM；
 *  - `collect.ts` 是**唯一的数据源**：面板不 fetch、不建连、不自己算窗口，写帧只经入口注入的
 *    `send`（`link/client.ts` 的那一条连接，DEC-21 每视图一条）；
 *  - 本文件只做三件事：把壳写进挂载点、把 DOM 事件翻成模型动作、把模型读数写回容器。
 *
 * 三条刻意的设计：
 *  1. **表体只在集合变化时重写**。文本框里每敲一个字都重写 `tbody` 会把光标与焦点打掉（样机
 *     `renderRundown` 的注释同一理由）；所以键入路径只换行上的状态类与读数区，回显 / 增删 /
 *     复制这类结构变化才整段重写，且重写前比一次行序列指纹（`rundownRowSignature`）——
 *     重连补发同一份内容不会白白重建节点。指纹每次重画都刷新：键入过的正文本来就在 DOM 里，
 *     不该在下次结构刷新时再被算成「内容变了」。
 *  2. **事件走委托**：监听器挂在面板容器上，按 `data-lh-ops-act` / `data-lh-ops-key` +
 *     `data-lh-ops-field` 分派。可操作的节点自己带属性（按钮 / 输入框 / 下拉），不需要 `closest`，
 *     于是 `OpsElement` 只声明面板真正碰到的成员（同 `link/transport.ts` 的最小接口手法）。
 *  3. **顶栏脏计数经 `syncDirtyChip` 写**，返回 false（锚点被改）时在本面板读数里点名，
 *     不静默丢掉「待提交 N 项」这件事。
 *
 * 顶栏另一枚 `data-lh-ops="rejected"`（被拒来源计数）**本棒不接**，理由是口径而不是省事：
 * 它唯一的可消费源是网关 `/status` 的拒绝计数（DEC-51 明确「被来源拒时不发下行帧」，
 * 所以帧流里根本没有这件事），而 `/status` 的只读外显归 T-2.7。本棒若自行 fetch 再发明一份
 * 口径，就会出现「ops 页里有两条取数路径」——那正是 T-2.7 要收口的东西。这一枚保持壳里的
 * `hidden`（未被本文件触碰），机检见 apps/console/test/ops-rundown.test.mjs 的「挂载后仍 hidden」。
 */
import { SOURCE_KINDS } from "@soforge/live-layout-shared";
import type { OpsCollector } from "./collect.ts";
import {
  OPS_ANCHORS,
  clockText,
  minutesOfDay,
  syncDirtyChip,
  type OpsElement,
  type OpsField,
  type OpsRoot,
  type OpsUIEvent,
} from "./dom.ts";
import {
  createFeedListModel,
  feedRowSignature,
  renderFeedRead,
  renderFeedRows,
  renderFeedShell,
  type FeedListModel,
} from "./feedlist.ts";
import {
  createRundownModel,
  renderRundownRead,
  renderRundownRows,
  renderRundownShell,
  rundownRowSignature,
  type RundownField,
  type RundownModel,
} from "./rundown.ts";
import { OPS_PAGES, type OpsPageId } from "./pages.ts";
import {
  renderAudioPanel,
  renderControlPanel,
  renderDiagPanel,
  renderFilterListPanel,
  renderLogPanel,
  renderPinPanel,
  renderRecoveryPanel,
  type AudioConfig,
  type FilterStatus,
  type PinCandidate,
} from "./extras.ts";
import {
  LEDGER_ANCHORS,
  createLedgerModel,
  renderLedgerNote,
  renderLedgerPager,
  renderLedgerRows,
  renderLedgerSessions,
  renderLedgerShell,
  renderLedgerTotal,
} from "./ledger.ts";
import {
  STORAGE_SAVE_TYPE,
  renderStorageRead,
  renderStorageShell,
  storageToggleLabel,
  storageTogglePayload,
} from "./storage.ts";
import {
  CONFIG_APPLY_TYPE,
  CRED_FIELDS,
  CRED_FIELD_LIST,
  CRED_SEND_ACTION,
  SECRETS_SET_TYPE,
  SOURCE_PANEL_ANCHOR,
  SOURCE_TABS_ANCHOR,
  createSourceModel,
  credCheckRows,
  credPlanPayload,
  isSourceField,
  renderCredCheckRead,
  renderCredRead,
  renderSourceChannelPanel,
  renderSourceShell,
  renderSourceEffectRead,
  renderSourceLinkRead,
  renderSourceScopeRead,
  sourceControlPatches,
  SOURCE_FIELDS,
  type CredField,
  type SourceField,
  type SourceModel,
} from "./sources.ts";

/** 保存帧型：整表替换的唯一写通道（DEC-51），载荷键 `rev` / `items` 由网关 `hub.ts` 定义 */
export const RUNDOWN_SAVE_TYPE = "rundown.save";

/** 落库开关写帧型（DEC-88）：载荷键 `enabled`，只写本机配置、重启生效 */
export const STORAGE_SAVE_FRAME = STORAGE_SAVE_TYPE;

/**
 * 面板内部的锚点表（壳由本仓 `render*Shell()` 产出）。
 * 名字与壳字面的配对由 apps/console/test/ops-rundown.test.mjs 与 ops-feed.test.mjs 钉住：
 * 改壳忘改这里，`missing()` 会列出缺位而不是静默画在空气里。
 */
export const PANEL_ANCHORS = Object.freeze({
  rdBody: '[data-lh-ops="rundown-body"]',
  rdRead: '[data-lh-ops="rundown-read"]',
  rdClock: '[data-lh-ops-value="rd-clock"]',
  feedBox: '[data-lh-ops="feed-box"]',
  feedRead: '[data-lh-ops="feed-read"]',
  feedCount: '[data-lh-ops-value="feed-count"]',
  feedDropped: '[data-lh-ops-value="feed-dropped"]',
  feedPause: '[data-lh-ops-act="pause"]',
  storageRead: '[data-lh-ops="storage-read"]',
  storageToggle: '[data-lh-ops-act="storage-toggle"]',
  srcEffect: '[data-lh-ops="src-effect"]',
  srcLink: '[data-lh-ops="src-link"]',
  srcScope: '[data-lh-ops="src-scope"]',
  /** 按当前通道条件显示的参数块（stub 种子 / enhancer 双开关 / open 无额外参数） */
  srcSeedBox: '[data-lh-ops-value="src-seed-box"]',
  srcSwitches: '[data-lh-ops-value="src-switches"]',
  srcNoParam: '[data-lh-ops-value="src-no-param"]',
  /** 四个热改控件：值写回与 change 分派共用这一枚选择器 */
  srcField: (key: string) => `[data-lh-ops-src="${key}"]`,
  /**
   * DEC-105 通道切换件：tab 条容器 / 当前档说明面板 / 逐档 radio。
   * 三枚 radio 的节点是固定的（`renderSourceTabs` 只在挂载时写一次），所以当前位
   * 按 kind 逐枚取节点写 `.checked`——不整段重画，焦点与键盘位置都不动。
   */
  srcTabs: `[data-lh-ops="${SOURCE_TABS_ANCHOR}"]`,
  srcPanel: `[data-lh-ops="${SOURCE_PANEL_ANCHOR}"]`,
  srcTab: (kind: string) => `[data-lh-ops-kind="${kind}"]`,
  /** DEC-95 卡 A：凭据读数、五道自检、两枚真值控件、提交按钮；DEC-100 起第三枚是官方通道身份码（`authCode`） */
  srcCred: '[data-lh-ops="src-cred"]',
  srcCheck: '[data-lh-ops="src-check"]',
  credSent: '[data-lh-ops-value="cred-sent"]',
  credField: (key: string) => `[data-lh-ops-cred="${key}"]`,
  credSend: `[data-lh-ops-act="${CRED_SEND_ACTION}"]`,
});

/** 滚动区「本来就在底部」的判定余量（亚像素与滚动条宽度不让它刚好等于 0） */
export const FEED_STICK_PX = 24;

/** 复制通道：返回回执文本，同步或 Promise 都接（剪贴板 API 属环境，由入口注入，本模块不碰） */
export type OpsCopyChannel = (text: string) => string | Promise<string>;

export interface OpsPanelsOptions {
  /** 挂载根：页面传 `document`，测试传假根（只用 querySelector 与元素成员） */
  root: OpsRoot;
  collector: OpsCollector;
  /** 上行帧出口（`opsLink.send`）：返回 false = 这一帧没写出去 */
  send: (type: string, payload: Record<string, unknown>) => boolean;
  /** 链路阶段读数（`opsLink.phase`）：面板只念它，不自己判连接状态 */
  phase?: () => string;
  now?: () => number;
  clipboard?: OpsCopyChannel;
  /** 网关 HTTP 只读通道（/status、/api/events*）：入口注入，缺省视为未配置 */
  http?: (path: string) => Promise<unknown>;
  /** 本机重连运营台连接（链路控制页的「重连链路」）：入口注入 */
  reconnect?: () => void;
  /** 试听提示音（WebAudio 由入口注入，本模块不碰环境 API） */
  audio?: (volume: number) => void;
}

export interface OpsPanels {
  /** 缺位的锚点名（空 = 壳与接线对齐）；非空时面板仍会画能画的部分 */
  missing(): string[];
  /** 从内存态重画一次（订阅里已自动调；入口在连接建立后想立刻对齐可用它） */
  refresh(): void;
  /** DEC-93 换页：各页都在 DOM 里，只切 `hidden`（重写壳会断掉本层持有的挂载点引用） */
  setPage(page: OpsPageId): void;
  /** 退订内存态（本棒的页面不卸载面板，留给测试与后续切片） */
  dispose(): void;
  rundownModel(): RundownModel;
  feedModel(): FeedListModel;
  sourceModel(): SourceModel;
}

/** 面板容器上换掉的壳样式：占位说明格与真实面板体的区别只在 class */
function adoptMount(el: OpsElement): void {
  el.classList.remove("lh-ops-slot");
  el.classList.add("lh-ops-body");
}

function fieldText(el: OpsElement, field: string): string | boolean {
  const box = el as OpsField;
  if (field === "done") return box.checked === true;
  return typeof box.value === "string" ? box.value : "";
}

/**
 * 挂载两块面板。返回的句柄把模型暴露出去：测试据此断言「编辑 → 保存 → 回显」这条链，
 * 页面里没有第二个消费者（同 `main.ts` 导出 opsCollector 的理由）。
 */
export function mountOpsPanels(opts: OpsPanelsOptions): OpsPanels {
  const now = opts.now ?? (() => Date.now());
  const readPhase = opts.phase ?? (() => "unknown");
  const collector = opts.collector;
  const rd = createRundownModel();
  const feed = createFeedListModel(collector);
  const src = createSourceModel(collector, { now });
  const missing: string[] = [];

  const rdMount = opts.root.querySelector(OPS_ANCHORS.mountFor("rundown"));
  const feedMount = opts.root.querySelector(OPS_ANCHORS.mountFor("feed"));
  const storageMount = opts.root.querySelector(OPS_ANCHORS.mountFor("storage"));
  const sourceMount = opts.root.querySelector(OPS_ANCHORS.mountFor("source"));

  if (rdMount === null) missing.push("mount:rundown");
  else rdMount.innerHTML = renderRundownShell();
  if (feedMount === null) missing.push("mount:feed");
  else feedMount.innerHTML = renderLedgerShell() + renderFeedShell();
  if (storageMount === null) missing.push("mount:storage");
  else storageMount.innerHTML = renderStorageShell();
  if (sourceMount === null) missing.push("mount:source");
  else sourceMount.innerHTML = renderSourceShell();
  /** v2 补全的七页：有数据源的（诊断 / 恢复 / 日志）每次重画，其余三页静态形制 */
  const extraMounts: Partial<Record<OpsPageId, OpsElement | null>> = {};
  for (const id of ["pin", "audio", "filterlist", "diag", "recovery", "control", "log"] as const) {
    const mount = opts.root.querySelector(OPS_ANCHORS.mountFor(id));
    extraMounts[id] = mount;
    if (mount === null) {
      missing.push(`mount:${id}`);
      continue;
    }
    adoptMount(mount);
  }
  /** v2 补全七页的本地状态：回执文本与最近一次 /status.filter 读数 */
  let pinNotice = "";
  let pinnedRef = "";
  let audioNotice = "";
  let filterStatus: FilterStatus | null = null;
  let filterError = "";
  let filterNotice = "";
  let controlNotice = "";
  const http =
    opts.http ?? (() => Promise.reject(new Error("未配置网关端点（缺少 ?gw= 或注入位）")));
  const ledger = createLedgerModel(http);
  let lastSessionSig = "";

  /** 翻牌候选：本机收帧缓冲里的 pin.ask（带 refId），最新在前、最多 20 条 */
  function pinCandidates(): PinCandidate[] {
    const out: PinCandidate[] = [];
    for (const rec of collector.events()) {
      const ev = rec.event;
      if (ev === null || ev.t !== "pin.ask") continue;
      const refId = typeof ev.refId === "string" ? ev.refId : "";
      if (refId === "") continue;
      out.push({
        refId,
        text: typeof ev.text === "string" ? ev.text : "",
        who: ev.actor?.nickname ?? ev.actor?.openId ?? "",
        ts: rec.ts,
      });
    }
    return out.slice(-20).reverse();
  }

  /** 快照里的音频配置（session.snapshot 的 config 扩展；缺项按「尚未收到」处理） */
  function audioConfig(): AudioConfig | null {
    const ext = collector.extensions();
    const cfg = ext === null ? null : ext.config;
    if (cfg === null || typeof cfg !== "object") return null;
    const rec = cfg as Record<string, unknown>;
    const audio = (rec["audio"] ?? {}) as Record<string, unknown>;
    const thresholds = (rec["thresholds"] ?? {}) as Record<string, unknown>;
    const volume = typeof audio["volume"] === "number" ? audio["volume"] : null;
    const giftCoin = typeof thresholds["giftCoin"] === "number" ? thresholds["giftCoin"] : null;
    if (volume === null || giftCoin === null) return null;
    return { enabled: audio["enabled"] === true, volume, giftCoin };
  }

  function paintExtras(): void {
    const phase = readPhase();
    if (extraMounts.pin)
      extraMounts.pin.innerHTML = renderPinPanel({
        candidates: pinCandidates(),
        notice: pinNotice,
        pinned: pinnedRef,
      });
    if (extraMounts.audio)
      extraMounts.audio.innerHTML = renderAudioPanel({ cfg: audioConfig(), notice: audioNotice });
    if (extraMounts.filterlist)
      extraMounts.filterlist.innerHTML = renderFilterListPanel({
        status: filterStatus,
        error: filterError,
        notice: filterNotice,
      });
    if (extraMounts.control)
      extraMounts.control.innerHTML = renderControlPanel({
        phase,
        linkState: collector.linkStatus()?.state ?? "—",
        notice: controlNotice,
      });
    if (extraMounts.diag) extraMounts.diag.innerHTML = renderDiagPanel(collector, phase);
    if (extraMounts.recovery)
      extraMounts.recovery.innerHTML = renderRecoveryPanel(collector, phase);
    if (extraMounts.log) extraMounts.log.innerHTML = renderLogPanel(collector, phase);
  }

  /** 台账重画：只回写表体 / 总数 / 翻页器 / 场次选项，筛选控件不重建（焦点与已填值保留） */
  function paintLedger(): void {
    if (feedMount === null) return;
    const st = ledger.state();
    const body = feedMount.querySelector(LEDGER_ANCHORS.body);
    if (body !== null) body.innerHTML = renderLedgerRows(st);
    const total = feedMount.querySelector(LEDGER_ANCHORS.total);
    if (total !== null) total.textContent = renderLedgerTotal(st);
    const note = feedMount.querySelector(LEDGER_ANCHORS.note);
    if (note !== null) note.textContent = renderLedgerNote(st);
    const pager = feedMount.querySelector(LEDGER_ANCHORS.pager);
    if (pager !== null) pager.innerHTML = renderLedgerPager(st);
    const sig = st.sessions.map((x) => x.id).join(",");
    if (sig !== lastSessionSig) {
      lastSessionSig = sig;
      const sessions = feedMount.querySelector(LEDGER_ANCHORS.field("session")) as OpsField | null;
      if (sessions !== null)
        sessions.innerHTML = renderLedgerSessions(st.sessions, st.filters.session);
    }
  }

  /** 读 /status.filter 的只读快照（条数 / 加载时刻 / 解析错误），名单原文不进状态端点 */
  async function refreshFilterStatus(): Promise<void> {
    filterError = "";
    try {
      const res = (await http("/status")) as { filter?: Record<string, unknown> };
      const f = (res.filter ?? {}) as Record<string, unknown>;
      filterStatus = {
        exists: f["exists"] === true,
        rules: typeof f["rules"] === "number" ? f["rules"] : 0,
        skipped: typeof f["skipped"] === "number" ? f["skipped"] : 0,
        loadedTs: typeof f["loadedTs"] === "number" ? f["loadedTs"] : null,
        detail: typeof f["detail"] === "string" ? f["detail"] : "",
      };
    } catch (err) {
      filterError = err instanceof Error ? err.message : "读取失败";
    }
    paintExtras();
  }

  paintExtras();
  paintLedger();
  if (rdMount) adoptMount(rdMount);
  if (feedMount) adoptMount(feedMount);
  if (storageMount) adoptMount(storageMount);
  if (sourceMount) adoptMount(sourceMount);

  const pick = (scope: OpsElement | null, sel: string, name: string): OpsElement | null => {
    if (scope === null) return null;
    const hit = scope.querySelector(sel);
    if (hit === null) missing.push(name);
    return hit;
  };
  const rdBody = pick(rdMount, PANEL_ANCHORS.rdBody, "rundown-body");
  const rdRead = pick(rdMount, PANEL_ANCHORS.rdRead, "rundown-read");
  const rdClock = pick(rdMount, PANEL_ANCHORS.rdClock, "rd-clock");
  const feedBox = pick(feedMount, PANEL_ANCHORS.feedBox, "feed-box");
  const feedRead = pick(feedMount, PANEL_ANCHORS.feedRead, "feed-read");
  const feedCount = pick(feedMount, PANEL_ANCHORS.feedCount, "feed-count");
  const feedDropped = pick(feedMount, PANEL_ANCHORS.feedDropped, "feed-dropped");
  const feedPause = pick(feedMount, PANEL_ANCHORS.feedPause, "feed-pause");
  const storageRead = pick(storageMount, PANEL_ANCHORS.storageRead, "storage-read");
  const storageToggle = pick(storageMount, PANEL_ANCHORS.storageToggle, "storage-toggle");
  const srcEffect = pick(sourceMount, PANEL_ANCHORS.srcEffect, "src-effect");
  const srcTabs = pick(sourceMount, PANEL_ANCHORS.srcTabs, "src-tabs");
  const srcPanel = pick(sourceMount, PANEL_ANCHORS.srcPanel, "src-panel");
  const srcLink = pick(sourceMount, PANEL_ANCHORS.srcLink, "src-link");
  const srcScope = pick(sourceMount, PANEL_ANCHORS.srcScope, "src-scope");
  const srcSeedBox = pick(sourceMount, PANEL_ANCHORS.srcSeedBox, "src-seed-box");
  const srcSwitches = pick(sourceMount, PANEL_ANCHORS.srcSwitches, "src-switches");
  const srcNoParam = pick(sourceMount, PANEL_ANCHORS.srcNoParam, "src-no-param");
  const srcCred = pick(sourceMount, PANEL_ANCHORS.srcCred, "src-cred");
  const srcCheck = pick(sourceMount, PANEL_ANCHORS.srcCheck, "src-check");
  const credSent = pick(sourceMount, PANEL_ANCHORS.credSent, "cred-sent");

  /** 顶栏 chip 的接线状态：missing 时在本面板读数里点名 */
  let chipMissing = false;
  let copyNote = "";
  let lastRdSig = "";
  let lastFeedSig = "";
  let lastRundownStates = -1;
  let lastStorageStates = -1;
  let storageNotice = "";
  /** 数据源页的本地操作回执（发帧成功/被拒/未发送的原因都在这里，不进内存态） */
  let srcNotice = "";
  let lastSrcSnapshots = -1;
  /** 上一次写进说明面板的通道名（DEC-105）：只有换档才重画面板，同档不白白重建节点 */
  let lastPanelKind: string | null = null;
  /** 正在键入的控件（focusin 记、change 清）：在途改动与键入中的值都不许被旧快照回写覆盖 */
  let srcEditing: SourceField | null = null;
  /**
   * 凭据写面的本地回执（DEC-95 卡 A）。这里**只允许出现键名与三态**：原文在 `onCredSend` 的
   * 局部里活到 `send` 那一瞬，函数返回前控件已清空，所以本变量、模块级变量、内存态三处都拿不到它。
   */
  let credNotice = "";
  /** 本机发出过几次 secrets.set（只数「发出去了」，不代表写盘成功——成功由 secrets.state 说话） */
  let credSends = 0;
  let lastCredStates = -1;
  /** 上一次重画时看到的链路相位：相位单独变化也要刷新读数，否则读数会停在旧相位 */
  let lastPhase = "";

  function paintRowStates(active: string | null, bad: ReadonlySet<string>): void {
    if (rdMount === null) return;
    for (const row of rd.rows()) {
      const tr = rdMount.querySelector(`[data-lh-ops-row="${row.key}"]`);
      if (tr === null) continue;
      if (row.done) tr.classList.add("lh-ops-rd-row--done");
      else tr.classList.remove("lh-ops-rd-row--done");
      if (row.key === active) tr.classList.add("lh-ops-rd-row--now");
      else tr.classList.remove("lh-ops-rd-row--now");
      if (bad.has(row.key)) tr.classList.add("lh-ops-rd-row--bad");
      else tr.classList.remove("lh-ops-rd-row--bad");
    }
  }

  /**
   * `rewrite` 为真才允许重建表体（增 / 删 / 复制 / 权威回显这四条路才是集合变化）。
   * 键入路径只换状态类与读数：重写 `tbody` 会连输入节点一起换掉，光标与焦点都没了。
   */
  function paintRundown(rewrite: boolean): void {
    const at = now();
    const active = rd.activeKey(minutesOfDay(at));
    const bad = new Set(rd.issues().map((issue) => issue.key));
    if (rdBody !== null) {
      const sig = rundownRowSignature(rd.rows());
      if (rewrite && sig !== lastRdSig) {
        rdBody.innerHTML = renderRundownRows(rd.rows(), { activeKey: active, badKeys: bad });
      }
      // 键入路径不重写，但指纹要跟上：DOM 里的正文就是刚敲进去的那一份。漏掉这一步，
      // 下一次结构刷新会「以为」内容变了而白白重建节点（光标与选区都会丢）。
      lastRdSig = sig;
    }
    paintRowStates(active, bad);
    if (rdClock !== null) rdClock.textContent = `本机 ${clockText(at)}`;
    chipMissing = !syncDirtyChip(opts.root, rd.dirtyCount());
    if (rdRead !== null) {
      rdRead.innerHTML = renderRundownRead(rd, {
        nowLabel: clockText(at),
        activeKey: active,
        phase: readPhase(),
        chipMissing,
      });
    }
  }

  function paintFeed(): void {
    const rows = feed.rows();
    const sig = feedRowSignature(rows);
    if (feedBox !== null && sig !== lastFeedSig) {
      const stick =
        feedBox.scrollHeight - feedBox.scrollTop - feedBox.clientHeight <= FEED_STICK_PX;
      feedBox.innerHTML = renderFeedRows(rows, feed.source());
      // 只有本来就在底部才跟随新行：往上翻历史的人不该被刚到的弹幕拽回底部
      if (stick) feedBox.scrollTop = feedBox.scrollHeight;
      lastFeedSig = sig;
    }
    if (feedCount !== null) {
      feedCount.textContent = `${String(feed.buffered())} / ${String(feed.limit())}`;
    }
    if (feedDropped !== null) feedDropped.textContent = `丢弃最旧 ${String(feed.dropped())}`;
    // 按钮自己说清下一步是什么（REQ-16 是「暂停/继续」两态）；状态读数区已说「已暂停」，
    // 但停留在「暂停」字面上的按钮会让人以为按下去是继续暂停。
    if (feedPause !== null) feedPause.textContent = feed.paused() ? "继续" : "暂停";
    if (feedRead !== null) feedRead.innerHTML = renderFeedRead(feed, copyNote, readPhase());
  }

  function paintStorage(): void {
    const view = collector.storage();
    if (storageToggle !== null) storageToggle.textContent = storageToggleLabel(view);
    if (storageRead !== null) storageRead.innerHTML = renderStorageRead(view, storageNotice);
  }

  /**
   * 数据源页重画：先让模型吸收旁证（link.status / 新快照），再回写控件值与三块读数。
   * `srcEditing` 那一格跳过——数字框里正在敲的值不属于任何快照，按旧值刷回去等于吞掉输入。
   */
  function paintSource(): void {
    src.sync();
    const cfg = src.config();
    const held = new Set(src.heldFields());
    if (srcEditing !== null) held.add(srcEditing);
    for (const patch of sourceControlPatches(cfg, held)) {
      const el =
        sourceMount === null
          ? null
          : sourceMount.querySelector(PANEL_ANCHORS.srcField(patch.field));
      if (el === null) continue;
      const box = el as OpsField;
      if (patch.kind === "checked") box.checked = patch.text === "true";
      else box.value = patch.text;
    }
    /**
     * DEC-105 通道切换件：当前位按 `shownKind()`（在途值优先）逐枚写 `.checked`，
     * 面板只在换档时重画。三枚 radio 的 `change` 与另外两枚复选框走同一个 `onSourceCommit`
     * 入口，所以这里没有第二条提交路径。
     */
    const tabKind = src.shownKind();
    if (srcTabs !== null) {
      for (const kind of SOURCE_KINDS) {
        const tab = srcTabs.querySelector(PANEL_ANCHORS.srcTab(kind)) as OpsField | null;
        if (tab !== null) tab.checked = kind === tabKind;
      }
    }
    if (srcPanel !== null && tabKind !== lastPanelKind) {
      srcPanel.innerHTML = renderSourceChannelPanel(tabKind);
      lastPanelKind = tabKind;
    }
    // 参数按当前通道收口：non-current 通道的控件不占视觉层，但节点固定在 DOM 里，在途值不会丢
    if (srcSeedBox !== null) srcSeedBox.hidden = tabKind !== "stub";
    if (srcSwitches !== null) srcSwitches.hidden = tabKind !== "enhancer";
    if (srcNoParam !== null) srcNoParam.hidden = tabKind !== "open";
    const link = src.link();
    // 在途改动数只在「改动结论」区出现（顶栏仍有全站待提交计数），不另设摘要条
    if (srcEffect !== null) srcEffect.innerHTML = renderSourceEffectRead(src, srcNotice);
    if (srcLink !== null) srcLink.innerHTML = renderSourceLinkRead(link);
    /**
     * 凭据三格的读数（回执 + 五道自检）。刻意**不**回写控件：`secrets.state` 只有三态与键名，
     * 拿它往输入框里填就是拿脱敏值冒充原文，而清空后的控件本来就该是空的（DEC-95 §2.3）。
     */
    const secrets = collector.secrets();
    if (credSent !== null) {
      credSent.textContent =
        credSends === 0 ? "未提交" : `本机已发 ${String(credSends)} 次 secrets.set`;
    }
    if (srcCred !== null) srcCred.innerHTML = renderCredRead(secrets, credNotice);
    if (srcCheck !== null)
      srcCheck.innerHTML = renderCredCheckRead(credCheckRows(cfg, src.link(), secrets));
    if (srcScope !== null) srcScope.innerHTML = renderSourceScopeRead();
  }

  /** 凭据控件本体（三格 + 提交按钮）；锚缺位时返回 null，由 `missing()` 那条路点名 */
  function credBox(field: CredField): OpsField | null {
    if (sourceMount === null) return null;
    return sourceMount.querySelector(PANEL_ANCHORS.credField(field)) as OpsField | null;
  }

  /**
   * 凭据提交（DEC-95 卡 A 的唯一写通道）：读三格 → **同一趟清空控件** → 现校 → 发一帧 `secrets.set`。
   *
   * 清控件先于发送是这条判据的全部：`send` 抛错、链路未就绪、被拒、未发送四种收场里，原文都不再
   * 比局部变量活得更久。回执文本只念被改的**字段名**（`plan.keys`），绝不拼原文（DEC-95 §2.3）。
   */
  function onCredSend(): void {
    const values: Record<CredField, string> = {
      [CRED_FIELDS.room]: "",
      [CRED_FIELDS.sessdata]: "",
      [CRED_FIELDS.authCode]: "",
    };
    for (const field of CRED_FIELD_LIST) {
      const box = credBox(field);
      if (box === null) continue;
      values[field] = typeof box.value === "string" ? box.value : "";
      box.value = "";
    }
    const plan = credPlanPayload(
      values[CRED_FIELDS.room],
      values[CRED_FIELDS.sessdata],
      values[CRED_FIELDS.authCode],
    );
    if (!plan.ok) {
      credNotice = plan.reason;
      paintSource();
      return;
    }
    if (opts.send(SECRETS_SET_TYPE, plan.payload)) {
      credSends += 1;
      credNotice = `已发出 secrets.set（本次改了 ${plan.keys.join(" / ")}），等 secrets.state 回执`;
    } else {
      credNotice = "未写出：链路未就绪（secrets.set 没发出去，本机文件未改动）";
    }
    paintSource();
  }

  /** 提交按钮的委托入口：只认 `data-lh-ops-act="cred-send"`，其余动作位一律不接 */
  function onSourceClick(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    if (el.dataset.lhOpsAct !== CRED_SEND_ACTION) return;
    onCredSend();
  }

  function onSourceFocus(event: OpsUIEvent): void {
    const el = event.target;
    const key = el === null || el.dataset === undefined ? undefined : el.dataset.lhOpsSrc;
    // DEC-105：通道那三枚是 radio，焦点落在上面不构成「正在键入」——数字框里的值不属于任何
    // 快照、必须 held 住，而当前位本来就由 shownKind() 撑着，再 held 一层只是把焦点当输入。
    if (isSourceField(key) && key !== SOURCE_FIELDS.active) srcEditing = key;
  }

  function onSourceCommit(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    const key = el.dataset.lhOpsSrc;
    if (!isSourceField(key)) return;
    srcEditing = null;
    const box = el as OpsField;
    const isSwitch = key === SOURCE_FIELDS.enhancerEnabled || key === SOURCE_FIELDS.enhancerAckRisk;
    const raw: string | boolean = isSwitch
      ? box.checked === true
      : typeof box.value === "string"
        ? box.value
        : "";
    const plan = src.plan(key, raw);
    if (!plan.ok) {
      srcNotice = plan.reason;
      paintSource();
      return;
    }
    if (opts.send(CONFIG_APPLY_TYPE, plan.payload)) src.markSent(key, plan.value);
    else src.noteSendFailed(key);
    srcNotice = "";
    paintSource();
  }

  function onStorageEvent(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    if (el.dataset.lhOpsAct !== "storage-toggle") return;
    const view = collector.storage();
    const payload = storageTogglePayload(view);
    if (payload === null) {
      storageNotice = "尚未收到存储状态，未发送（等待网关推送 storage.state）";
      paintStorage();
      return;
    }
    if (opts.send(STORAGE_SAVE_FRAME, payload)) {
      storageNotice = `已发送 storage.save（enabled=${String(payload.enabled)}），等待网关回执`;
    } else {
      storageNotice = "未发送：链路未就绪（存储开关未改动）";
    }
    paintStorage();
  }

  function saveRundown(): void {
    const plan = rd.savePlan();
    if (!plan.ok) {
      rd.markSaveBlocked(plan.issues.length);
      paintRundown(false);
      return;
    }
    if (opts.send(RUNDOWN_SAVE_TYPE, { rev: plan.rev, items: plan.items })) rd.markSaveSent(plan);
    else rd.markSendFailed();
    paintRundown(false);
  }

  function reportCopy(outcome: string | Promise<string>): void {
    const settle = (note: string): void => {
      copyNote = note;
      paintFeed();
    };
    if (typeof outcome === "string") settle(outcome);
    else outcome.then(settle, () => settle("复制失败：写入剪贴板被拒"));
  }

  function copyRow(key: string): void {
    const text = feed.copyText(key);
    if (text === null) {
      copyNote = "复制失败：该行已不在当前视图（缓冲已滚动或筛选已改）";
      paintFeed();
      return;
    }
    if (opts.clipboard === undefined) {
      copyNote = "复制未接：入口未注入剪贴板通道（本模块不自己碰环境 API）";
      paintFeed();
      return;
    }
    reportCopy(opts.clipboard(text));
  }

  function onRundownEvent(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    const act = el.dataset.lhOpsAct;
    if (act === "add") {
      rd.add();
      paintRundown(true);
      return;
    }
    if (act === "remove") {
      const key = el.dataset.lhOpsKey;
      if (typeof key === "string" && rd.remove(key)) paintRundown(true);
      return;
    }
    if (act === "copy-session") {
      rd.copyAsNewSession();
      paintRundown(true);
      return;
    }
    if (act === "save") {
      saveRundown();
    }
  }

  function onRundownInput(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    const key = el.dataset.lhOpsKey;
    const field = el.dataset.lhOpsField;
    if (typeof key !== "string") return;
    if (field !== "time" && field !== "title" && field !== "note" && field !== "done") return;
    rd.setField(key, field as RundownField, fieldText(el, field));
    // 键入不改集合：只换状态类与读数，输入框与光标留在原处
    paintRundown(false);
  }

  function onFeedEvent(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    const act = el.dataset.lhOpsAct;
    if (act === "ledger-apply") {
      void ledger.apply().then(paintLedger);
      return;
    }
    if (act === "ledger-next") {
      void ledger.next().then(paintLedger);
      return;
    }
    if (act === "ledger-prev") {
      void ledger.prev().then(paintLedger);
      return;
    }
    if (act === "ledger-reset") {
      void ledger.reset().then(paintLedger);
      return;
    }
    if (act === "pause") {
      feed.togglePause();
      paintFeed();
      return;
    }
    if (act === "copy") {
      const key = el.dataset.lhOpsKey;
      if (typeof key === "string") copyRow(key);
    }
  }

  function onFeedChange(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    const ledgerKey = el.dataset.lhOpsLedger;
    if (ledgerKey !== undefined) {
      const value = (el as OpsField).value;
      const text = typeof value === "string" ? value : "";
      if (
        ledgerKey === "session" ||
        ledgerKey === "type" ||
        ledgerKey === "actor" ||
        ledgerKey === "since" ||
        ledgerKey === "until"
      ) {
        ledger.setFilter(ledgerKey, text);
      }
      return;
    }
    if (el.dataset.lhOpsField !== "source") return;
    const value = (el as OpsField).value;
    feed.setSource(typeof value === "string" ? value : "");
    paintFeed();
  }

  /** v2 补全七页的委托入口：翻牌 / 试听 / 名单追加与重读 / 重连 */
  function onExtraClick(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    const act = el.dataset.lhOpsAct;
    if (act === "pin-apply") {
      const refId = el.dataset.lhOpsKey ?? "";
      if (refId === "") return;
      if (opts.send("action.pin", { refId })) {
        pinnedRef = refId;
        pinNotice = `已发送 action.pin（refId=${refId}），等待网关广播`;
      } else {
        pinNotice = "未发送：链路未就绪（action.pin 没发出去）";
      }
      paintExtras();
      return;
    }
    if (act === "audio-preview") {
      const cfg = audioConfig();
      if (cfg === null) return;
      opts.audio?.(cfg.volume);
      audioNotice = cfg.enabled ? "" : "总开关已关闭；试听仍会按当前音量发声";
      paintExtras();
      return;
    }
    if (act === "filter-append") {
      const filterMount = extraMounts.filterlist ?? null;
      const input =
        filterMount === null
          ? null
          : (filterMount.querySelector('[data-lh-ops-filter="line"]') as OpsField | null);
      const line = input === null || typeof input.value !== "string" ? "" : input.value.trim();
      if (line === "") {
        filterNotice = "未发送：名单行是空的";
        paintExtras();
        return;
      }
      if (opts.send("filter.append", { line })) {
        if (input !== null) input.value = "";
        filterNotice = "已发送 filter.append；生效条数以「刷新状态」读到的 /status.filter 为准";
      } else {
        filterNotice = "未发送：链路未就绪（filter.append 没发出去）";
      }
      paintExtras();
      return;
    }
    if (act === "filter-reload") {
      if (opts.send(CONFIG_APPLY_TYPE, { patch: { filter: { reload: true } } })) {
        filterNotice = "已发送重读请求（config.apply filter.reload=true）";
      } else {
        filterNotice = "未发送：链路未就绪";
      }
      paintExtras();
      return;
    }
    if (act === "filter-refresh") {
      void refreshFilterStatus();
      return;
    }
    if (act === "control-reconnect") {
      opts.reconnect?.();
      controlNotice = "已请求重连：运营台连接会重新建立";
      paintExtras();
    }
  }

  /** 提示音 / 阈值控件的提交（change）：每项各发一帧 config.apply 热改 */
  function onExtraChange(event: OpsUIEvent): void {
    const el = event.target;
    if (el === null || el.dataset === undefined) return;
    const key = el.dataset.lhOpsAudio;
    if (key === undefined) return;
    const box = el as OpsField;
    let patch: Record<string, unknown> | null = null;
    if (key === "enabled") patch = { audio: { enabled: box.checked === true } };
    else if (key === "volume") {
      const volume = Number(box.value);
      if (Number.isFinite(volume)) patch = { audio: { volume } };
    } else if (key === "giftCoin") {
      const giftCoin = Number(box.value);
      if (Number.isFinite(giftCoin)) patch = { thresholds: { giftCoin } };
    }
    if (patch === null) return;
    if (opts.send(CONFIG_APPLY_TYPE, { patch })) {
      audioNotice = "已发送 config.apply 热改，等待网关生效";
    } else {
      audioNotice = "未发送：链路未就绪";
    }
    paintExtras();
  }

  /**
   * 内存态推一次：新的 `rundown.state` 才重定基线；只有相位变化的帧走「只刷新读数」那条路，
   * 否则计划面板的「链路」一行会永远停在建立基线那一次的相位（弹幕面板每次都重画，没这个问题）。
   * REQ-8 无常驻循环：这里只被「帧到达 / 操作发生」驱动。
   */
  function syncFromCollector(): void {
    const states = collector.counters().rundownStates;
    const phase = readPhase();
    if (states !== lastRundownStates) {
      lastRundownStates = states;
      rd.ingest(collector.rundown());
      paintRundown(true);
    } else if (phase !== lastPhase) {
      paintRundown(false);
    }
    lastPhase = phase;
    const snapshots = collector.counters().snapshots;
    if (snapshots !== lastSrcSnapshots) {
      lastSrcSnapshots = snapshots;
      // 权威投影到了，本地回执就该让位给读数本身，不留旧的回执文本挡在中间
      srcNotice = "";
    }
    // 新的 secrets.state 到了：本机那句「已发出」就让位给回执本身（同 storageNotice 的口径）
    const credStates = collector.counters().secretsStates;
    if (credStates !== lastCredStates) {
      lastCredStates = credStates;
      credNotice = "";
    }
    paintSource();
    const storageStates = collector.counters().storageStates;
    if (storageStates !== lastStorageStates) {
      lastStorageStates = storageStates;
      storageNotice = "";
      paintStorage();
    }
    paintFeed();
    paintExtras();
  }

  /**
   * 换页（DEC-93）：十一页同批写进 DOM，非当前页只带 `hidden`。这里不重写壳也不重挂面板——
   * 本层持有 `rdMount` / `feedBox` / `storageMount` 的节点引用，重写会让写入落在游离节点上，
   * 顺带把未提交的当日计划草稿冲成回显值。
   *
   * 弹幕滚动区补一笔定位：`display:none` 期间 `scrollTop` 停在 0，`paintFeed` 的「本来就在底部
   * 才跟随」判据看不见真实几何，于是回到本页会停在缓冲区最旧几条。换页是用户主动动作，
   * 按「我要看最新」处理，与「新行到达时不该把往上翻的人拽回底部」是两件事。
   */
  function setPage(page: OpsPageId): void {
    for (const def of OPS_PAGES) {
      const section = opts.root.querySelector(OPS_ANCHORS.pageFor(def.id));
      if (section !== null) section.hidden = def.id !== page;
    }
    if (page === "feed" && feedBox !== null) feedBox.scrollTop = feedBox.scrollHeight;
  }

  if (rdMount !== null) {
    rdMount.addEventListener("click", onRundownEvent);
    rdMount.addEventListener("input", onRundownInput);
  }
  if (feedMount !== null) {
    feedMount.addEventListener("click", onFeedEvent);
    feedMount.addEventListener("change", onFeedChange);
  }
  const extraInteractive = [
    extraMounts.pin,
    extraMounts.audio,
    extraMounts.filterlist,
    extraMounts.control,
  ].filter((m): m is OpsElement => m !== null && m !== undefined);
  for (const mount of extraInteractive) {
    mount.addEventListener("click", onExtraClick);
    mount.addEventListener("change", onExtraChange);
  }
  if (storageMount !== null) storageMount.addEventListener("click", onStorageEvent);
  if (sourceMount !== null) {
    sourceMount.addEventListener("change", onSourceCommit);
    sourceMount.addEventListener("focusin", onSourceFocus);
    // DEC-95 卡 A 的提交按钮：本机层唯一会把真值写出浏览器的动作，所以它单独一个入口、单独一条判据
    sourceMount.addEventListener("click", onSourceClick);
  }

  const unsubscribe = collector.subscribe(syncFromCollector);
  // 挂载即对齐一次：握手补发的 rundown.state 可能已经躺在内存态里
  syncFromCollector();
  // 台账与名单状态是 HTTP 只读端点：挂载时各取一次，之后由「查询 / 刷新状态」按钮驱动（无常驻定时器）
  void ledger.refreshSessions().then(paintLedger);
  void ledger.apply().then(paintLedger);
  void refreshFilterStatus();

  return {
    missing: () => [...missing],
    refresh: syncFromCollector,
    setPage,
    dispose: () => {
      unsubscribe();
      if (rdMount !== null) {
        rdMount.removeEventListener("click", onRundownEvent);
        rdMount.removeEventListener("input", onRundownInput);
      }
      if (feedMount !== null) {
        feedMount.removeEventListener("click", onFeedEvent);
        feedMount.removeEventListener("change", onFeedChange);
      }
      for (const mount of extraInteractive) {
        mount.removeEventListener("click", onExtraClick);
        mount.removeEventListener("change", onExtraChange);
      }
      if (storageMount !== null) storageMount.removeEventListener("click", onStorageEvent);
      if (sourceMount !== null) {
        sourceMount.removeEventListener("change", onSourceCommit);
        sourceMount.removeEventListener("focusin", onSourceFocus);
        sourceMount.removeEventListener("click", onSourceClick);
      }
    },
    rundownModel: () => rd,
    feedModel: () => feed,
    sourceModel: () => src,
  };
}

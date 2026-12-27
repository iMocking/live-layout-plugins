/**
 * 主题编辑器入口（DEC-61～DEC-64：可视化、所见即所得；DEC-75：三栏工作台外壳）
 *
 * 三块职责：
 *  1. **属性面板**：九组导航（版式模板 / 风格预设 / 色彩 / 圆角与线宽 / 透明度 / 字体 /
 *     背景与立绘 / 文案与列表 / 分区显示）。草稿写入一律经 `draft.ts` 的边界表
 *     （`setOverride` / `clearOverride`），回读用 `draftResolved` + `diffPaths` 对照预设基线；
 *     实时输入（滑杆 / 吸色 / 文本）不重建面板，焦点不丢，同一路径 700ms 内合并为一步撤销；
 *  2. **实时预览**：舞台里嵌同源 iframe（#/preview），每次草稿变化把
 *     `draftResolved(draft)` 经 postMessage 推给它（只在本页渲染，不写盘、不广播）。
 *     分区框 / 安全区 / 经典分区悬停高亮是本页画在 iframe 之上的叠加层，坐标来自
 *     `slots.ts`（HUD_SLOTS）、`geometry.ts`（MAIN_RECT / SAFE）与预览页随 ready 回告的
 *     `CLASSIC_LAYOUT`（不直接 import classic.ts：那会把上屏共享 chunk 拆出额外一块），
 *     不触碰 iframe 内部 DOM；
 *  3. **保存**：本地先并集两份校验（`validateDraft` 的必填文案 / 列表项 + 网关同款
 *     `validateThemeConfig`），有错标红并逐项定位；通过后 `theme.save` 上行，网关回
 *     `theme.state`（成功带新 rev 与归一化 config，被拒带 reasonCode + 字段路径）后才算落盘。
 *
 * 本页经 console 的 EditorPage 孤岛挂载（Hash 路由 /editor），与上屏页物理分离；主题校验器（theme.ts）
 * 只打在这里，不进上屏面的产物（bundle-purity 的播出面预算与禁集都靠这条边界）。
 */
import "@soforge/live-layout-stage/tokens/tokens.css";
import "./editor.css";
import {
  HUD_SLOTS,
  TOKENS,
  type Envelope,
  type LinkState,
  type Rect,
} from "@soforge/live-layout-shared";
import {
  STYLE_PRESET_KEYS,
  STYLE_PRESET_META,
  TEMPLATE_KEYS,
  TEMPLATE_META,
  THEME_ALPHA_KEYS,
  THEME_ALPHA_MAX,
  THEME_ALPHA_MIN,
  THEME_ASSET_MAX_CHARS,
  THEME_BACKGROUND_KINDS,
  THEME_COLOR_KEYS,
  THEME_FONT_KEYS,
  THEME_FONT_PATTERN,
  THEME_HEX_PATTERN,
  THEME_LABEL_MAX,
  THEME_LABELS_MAX,
  THEME_LINE_KEYS,
  THEME_LINE_MAX,
  THEME_LINE_MIN,
  THEME_RADIUS_KEYS,
  THEME_RADIUS_MAX,
  THEME_RADIUS_MIN,
  THEME_REGION_KEYS,
  THEME_SHORT_TEXT_MAX,
  THEME_TICKER_ITEM_MAX,
  THEME_TICKER_MAX,
  isBackgroundKind,
  isStylePresetKey,
  isTemplateKey,
  validateThemeConfig,
  type ResolvedTheme,
  type StylePresetKey,
  type TemplateKey,
  type ThemeBackgroundKind,
  type ThemeConfig,
  type ThemeRegionKey,
} from "@soforge/live-layout-shared/theme";
import { MAIN_RECT, SAFE } from "@soforge/live-layout-stage/geometry.ts";
import { resolveGatewayUrl } from "@soforge/live-layout-stage/link/endpoint.ts";
import { createLinkClient, type LinkClient } from "@soforge/live-layout-stage/link/client.ts";
import {
  assetQuota,
  baseResolved,
  clearOverride,
  diffPaths,
  draftConfig,
  draftFromConfig,
  draftResolved,
  flattenResolved,
  groupChars,
  isVisiblePath,
  normalizeDraft,
  sectionOfPath,
  setOverride,
  validateDraft,
  type AssetSlotPath,
  type DraftIssue,
  type FontKey,
  type TextFieldKey,
  type ThemeDraft,
} from "./draft.ts";
import { charMeterState, measurePaste, pasteMeterText } from "./charmeter.ts";
import { fileToThemeAsset } from "./image.ts";
import { SECTIONS, isSectionId, type SectionId } from "./sections.ts";
import { clearRailBadges, setRailBadges, type SectionBadge } from "../../rail.ts";

type ColorKey = (typeof THEME_COLOR_KEYS)[number];
type AlphaKey = (typeof THEME_ALPHA_KEYS)[number];
type RadiusKey = (typeof THEME_RADIUS_KEYS)[number];
type LineKey = (typeof THEME_LINE_KEYS)[number];
type ListKey = "labels" | "tickerMessages";
/** 可上传位图的路径；与草稿层的池额度行同源，避免界面与额度各写一份清单 */
type MediaTarget = AssetSlotPath;
type NumberPathSection = "alpha" | "radius" | "lineWidth";

const COLOR_LABELS: Readonly<Record<ColorKey, string>> = {
  primary: "主色",
  secondary: "辅助色",
  glow: "辉光",
  ink: "正文",
  inkDim: "次要文字",
  surface: "底色",
  surfaceAlt: "面板底",
  degraded: "警示",
  alert: "告警",
};
const ALPHA_LABELS: Readonly<Record<AlphaKey, string>> = {
  surface: "面板底",
  stroke: "描边 / 次文字",
  glow: "辉光",
  dim: "渐隐 / 虚化",
  scrim: "压暗",
  pulse: "脉冲",
};
const RADIUS_LABELS: Readonly<Record<RadiusKey, string>> = {
  sm: "小圆角",
  md: "中圆角",
  lg: "大圆角",
  xl: "特大圆角",
};
const LINE_LABELS: Readonly<Record<LineKey, string>> = {
  hairline: "发丝线",
  thin: "细线",
  base: "主线",
  frame: "外框 / 括号",
};
const FONT_LABELS: Readonly<Record<FontKey, string>> = { display: "标题字体", body: "正文字体" };
const BG_LABELS: Readonly<Record<ThemeBackgroundKind, string>> = {
  plain: "纯色",
  gradient: "渐变",
  image: "图片",
  none: "透明",
};
const REGION_LABELS: Readonly<Record<ThemeRegionKey, string>> = {
  banner: "欢迎横幅",
  rank: "周榜横幅",
  main: "主窗 · 六格指标",
  side: "侧栏 · 事件流",
  labels: "底部胶囊标签",
};
const PHASE_WORDS: Readonly<Record<LinkState, string>> = {
  connected: "网关已连接",
  degraded: "网关链路降级",
  disconnected: "网关未连接",
  unconfigured: "未配置网关端点",
};

const SECTION_META: Readonly<Record<SectionId, { title: string; desc: string }>> = {
  template: {
    title: "版式模板",
    desc: "决定整屏骨架：科技 HUD 走槽位表 + 镂空主视窗；经典分区走五块固定分区。模板只换骨架与文案字段，逐项覆盖保留。",
  },
  preset: {
    title: "风格预设",
    desc: "一键套用整套令牌（色彩 / 透明度 / 圆角 / 线宽 / 字体）。切换预设会清空逐项覆盖，可撤销。",
  },
  colors: {
    title: "色彩",
    desc: "9 个色彩令牌。名称旁的圆点表示该项已偏离当前预设，右侧 ↺ 可单独还原。",
  },
  metrics: {
    title: "圆角与线宽",
    desc: "圆角 4 档（0–96 px）、线宽 4 档（0–24 px），同时作用于边框、槽位与分区。",
  },
  alpha: {
    title: "透明度",
    desc: "6 档透明度令牌，合成出画面上各类描边 / 底色的浓淡。",
  },
  fonts: {
    title: "字体",
    desc: "标题与正文两条 CSS font-family 字体栈；空串或含 ; { } < > 视为非法。",
  },
  media: {
    title: "背景与立绘",
    desc: "底景类型与位图（背景一张、左右立绘各一张；cyber 版式另有形象站位一张）。",
  },
  content: {
    title: "文案与列表",
    desc: "按当前模板只列出会真正上屏的文案字段；空值在保存时会被本地校验拦下。",
  },
  regions: {
    title: "分区显示",
    desc: "经典分区 5 块区域的「填充」开关；悬停行可在预览里高亮对应分区。",
  },
};

/** 行内截断回执的停留时长（一次性定时器，同 flashRow 的 1200ms 同一族写法） */
const CNT_NOTE_MS = 4000;

interface ListCfg {
  title: string;
  desc: string;
  itemMax: number;
  max: number;
  addLabel: string;
  fresh: string;
}

const LIST_CFG: Readonly<Record<ListKey, ListCfg>> = {
  labels: {
    title: "胶囊标签",
    desc: `经典分区底部的一排胶囊文案；每条 ≤ ${String(THEME_LABEL_MAX)} 字，最多 ${String(THEME_LABELS_MAX)} 枚。`,
    itemMax: THEME_LABEL_MAX,
    max: THEME_LABELS_MAX,
    addLabel: "添加标签",
    fresh: "新标签",
  },
  tickerMessages: {
    title: "滚动消息",
    desc: `底部跑马灯的消息列表，无限向左循环；每条 ≤ ${String(THEME_TICKER_ITEM_MAX)} 字，最多 ${String(THEME_TICKER_MAX)} 条。`,
    itemMax: THEME_TICKER_ITEM_MAX,
    max: THEME_TICKER_MAX,
    addLabel: "添加消息",
    fresh: "新的滚动消息",
  },
};

const TEMPLATE_SVG: Readonly<Record<TemplateKey, string>> = {
  cyber:
    '<svg viewBox="0 0 152 72" aria-hidden="true"><path class="ln" d="M8 4 H144 L148 8 V64 L144 68 H8 L4 64 V8 Z"/>' +
    '<rect class="hl" x="12" y="9" width="96" height="8" rx="2"/><rect class="ln" x="12" y="21" width="96" height="36" rx="2" stroke-dasharray="4 3"/>' +
    '<rect class="hl" x="12" y="60" width="96" height="6" rx="2"/><rect class="ln" x="112" y="9" width="32" height="47" rx="2"/><rect class="ln" x="112" y="60" width="32" height="6" rx="2"/></svg>',
  classic:
    '<svg viewBox="0 0 152 72" aria-hidden="true"><rect class="ln" x="3" y="3" width="146" height="66" rx="5"/>' +
    '<rect class="hl" x="7" y="7" width="42" height="12" rx="3"/><rect class="hl" x="107" y="7" width="38" height="12" rx="3"/>' +
    '<rect class="ln" x="7" y="23" width="96" height="36" rx="3"/><rect class="ln" x="107" y="23" width="38" height="36" rx="3"/>' +
    '<rect class="hl" x="24" y="62" width="104" height="5" rx="2.5"/></svg>',
};

const DEFAULT_FOOT_MSG = "预览由 #/preview 实时渲染草稿 · 数据为占位示例";

/**
 * 挂载参数（DEC-91）：`externalNav` 为真时孤岛**不再自绘左栏**，只把「每组脏项数 / 错误数」
 * 广播给外壳的 React 左栏，并在内部跳组时经 `onSection` 通知路由跟上。
 */
export interface EditorMountOptions {
  section?: SectionId;
  onSection?: (sec: SectionId) => void;
  externalNav?: boolean;
}

/** 挂载返回值：收尾函数 + 外部推分区的接缝（路由变化时由 EditorPage 调） */
export interface EditorHandle {
  stop: () => void;
  setSection: (sec: SectionId) => void;
}

/** 挂载主题编辑器（可重入） */
export function mountEditor(options: EditorMountOptions = {}): EditorHandle {
  const abort = new AbortController();
  const listenerOptions: AddEventListenerOptions = { signal: abort.signal };

  function byId<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (!node) throw new Error(`主题编辑器缺少挂载点 #${id}`);
    return node as T;
  }

  function esc(value: unknown): string {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function escAttr(value: unknown): string {
    return esc(value).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function fmtAlpha(v: number): string {
    return String(Math.round(v * 100) / 100);
  }
  function fmtPx(v: number): string {
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);
  }
  function fmtBytes(n: number): string {
    if (n < 1024) return `${String(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }
  function nowHM(): string {
    return new Date().toTimeString().slice(0, 5);
  }

  /* ------------------------------------------------------------------ *
   * DOM 引用（module 脚本延迟执行，此时 DOM 已解析完）
   * ------------------------------------------------------------------ */

  const stageArea = byId("stage-area");
  const stageViewport = byId("stage-viewport");
  const stageCanvas = byId("stage-canvas");
  const stageRes = byId("stage-res");
  const underHint = byId("under-hint");
  const overlays = byId("overlays");
  const frame = byId<HTMLIFrameElement>("editor-frame");
  const nav = byId("nav");
  const propTitle = byId("prop-title");
  const propDesc = byId("prop-desc");
  const propReset = byId<HTMLButtonElement>("prop-reset");
  const propBody = byId("prop-body");
  const revBadge = byId("rev-badge");
  const gwChip = byId("gw-chip");
  const gwText = byId("gw-text");
  const dirtyChip = byId("dirty-chip");
  const dirtyText = byId("dirty-text");
  const btnUndo = byId<HTMLButtonElement>("btn-undo");
  const btnRedo = byId<HTMLButtonElement>("btn-redo");
  const btnReset = byId<HTMLButtonElement>("btn-reset");
  const btnSave = byId<HTMLButtonElement>("btn-save");
  const btnSaveLabel = byId("btn-save-label");
  const tplSeg = byId("tpl-seg");
  const notice = byId("notice");
  const noticeText = byId("notice-text");
  const noticePaths = byId("notice-paths");
  const noticeX = byId("notice-x");
  const tglSafe = byId<HTMLButtonElement>("tgl-safe");
  const tglBoxes = byId<HTMLButtonElement>("tgl-boxes");
  const footTpl = byId("foot-tpl");
  const footStyle = byId("foot-style");
  const footOvr = byId("foot-ovr");
  const footSaved = byId("foot-saved");
  const footMsg = byId("foot-msg");
  const filePicker = byId<HTMLInputElement>("file-picker");

  /* ------------------------------------------------------------------ *
   * 状态与历史（撤销 / 重做，同一路径 700ms 内合并为一步）
   * ------------------------------------------------------------------ */

  /** 外部给了合法分区就从它起（URL 是权威），否则维持现盘初值「色彩」 */
  const initialSection: SectionId = isSectionId(options.section) ? options.section : "colors";
  const state = {
    draft: draftFromConfig(null),
    saved: draftFromConfig(null),
    savedRev: null as number | null,
    savedAt: "",
    section: initialSection,
    showSafe: false,
    showBoxes: false,
    saving: false,
    errors: null as DraftIssue[] | null,
    errorShown: false,
    pickTarget: null as string | null,
    hl: null as ThemeRegionKey | null,
    classicLayout: null as Readonly<Record<ThemeRegionKey, Rect>> | null,
  };
  const hist = {
    undo: [] as ThemeDraft[],
    redo: [] as ThemeDraft[],
    lastKey: null as string | null,
    lastAt: 0,
  };
  const mediaMeta: Record<string, { name: string; bytes: number }> = {};
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSave = false;
  let client: LinkClient | null = null;
  let resizeObserver: ResizeObserver | null = null;
  const flashTimers = new Set<ReturnType<typeof setTimeout>>();
  /** DEC-107：行内截断回执的一次性定时器，按计数器键去重，卸载时在 stop() 里清账 */
  const noteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const getResolved = (): ResolvedTheme => draftResolved(state.draft);
  const getBase = (): ResolvedTheme => baseResolved(state.draft.template, state.draft.style);
  const modSet = (): Set<string> => new Set(diffPaths(getResolved(), getBase()));
  const dirtySet = (): Set<string> => new Set(diffPaths(getResolved(), draftResolved(state.saved)));

  function sectionModPaths(sec: SectionId): string[] {
    const mods = modSet();
    const out: string[] = [];
    for (const p of mods) if (sectionOfPath(p) === sec) out.push(p);
    return out;
  }
  function sectionVisibleModPaths(sec: SectionId): string[] {
    const r = getResolved();
    return sectionModPaths(sec).filter((p) => isVisiblePath(p, r.template));
  }
  function dirtyTotal(): number {
    const d = dirtySet();
    return (
      d.size +
      (state.draft.template !== state.saved.template ? 1 : 0) +
      (state.draft.style !== state.saved.style ? 1 : 0)
    );
  }
  function sectionDirtyCounts(): Partial<Record<SectionId, number>> {
    const counts: Partial<Record<SectionId, number>> = {};
    for (const p of dirtySet()) {
      const s = sectionOfPath(p);
      if (s) counts[s] = (counts[s] ?? 0) + 1;
    }
    if (state.draft.template !== state.saved.template) {
      counts.template = (counts.template ?? 0) + 1;
    }
    if (state.draft.style !== state.saved.style) {
      counts.preset = (counts.preset ?? 0) + 1;
    }
    return counts;
  }

  interface AfterChangeOptions {
    structural?: boolean;
    flashPath?: string;
    focusList?: { list: ListKey; index: number };
  }
  interface CommitOptions extends AfterChangeOptions {
    coalesce?: string;
  }

  function commit(opts: CommitOptions, mutate: (draft: ThemeDraft) => ThemeDraft): boolean {
    const before = state.draft;
    const next = normalizeDraft(mutate(structuredClone(before)));
    if (JSON.stringify(next) === JSON.stringify(before)) return false;
    const now = Date.now();
    const coalesce = opts.coalesce ?? null;
    const merge = coalesce !== null && hist.lastKey === coalesce && now - hist.lastAt < 700;
    if (!merge) {
      hist.undo.push(before);
      if (hist.undo.length > 120) hist.undo.shift();
    }
    hist.redo.length = 0;
    hist.lastKey = coalesce;
    hist.lastAt = now;
    state.draft = next;
    afterChange(opts);
    return true;
  }
  function doUndo(): void {
    const prev = hist.undo.pop();
    if (!prev) return;
    hist.redo.push(structuredClone(state.draft));
    state.draft = prev;
    hist.lastKey = null;
    hist.lastAt = 0;
    afterChange({ structural: true });
  }
  function doRedo(): void {
    const next = hist.redo.pop();
    if (!next) return;
    hist.undo.push(structuredClone(state.draft));
    state.draft = next;
    hist.lastKey = null;
    hist.lastAt = 0;
    afterChange({ structural: true });
  }
  function commitLive(path: string, value: unknown): boolean {
    return commit({ coalesce: path }, (d) => setOverride(d, path, value));
  }

  /* ------------------------------------------------------------------ *
   * 舞台：iframe 预览 + 本页叠加层（分区框 / 安全区 / 悬停高亮）
   * ------------------------------------------------------------------ */

  function initStageGeometry(): void {
    underHint.style.left = `${String(MAIN_RECT.x)}px`;
    underHint.style.top = `${String(MAIN_RECT.y)}px`;
    underHint.style.width = `${String(MAIN_RECT.w)}px`;
    underHint.style.height = `${String(MAIN_RECT.h)}px`;
  }

  function pushPreview(): void {
    const target = frame.contentWindow;
    if (!target) return;
    // 同源 iframe：目标源用 "*" 兼容静态文件装载（file:// 的 origin 为 null）；消息里只有主题
    target.postMessage({ lh: "draft", theme: draftResolved(state.draft) }, "*");
  }

  function applyStage(): void {
    const r = getResolved();
    if (r.template !== "classic" && state.hl !== null) state.hl = null;
    stageCanvas.dataset.template = r.template;
    underHint.hidden = r.template !== "cyber";
    renderOverlays(r);
    pushPreview();
  }

  interface OverlayOptions {
    cls?: string;
    jump?: "content" | "regions";
    jumpPath?: string;
    region?: ThemeRegionKey;
    toast?: string;
    off?: boolean;
    hl?: boolean;
  }

  function overlayBox(box: Rect, label: string, opts: OverlayOptions = {}): string {
    const { x, y, w, h } = box;
    let klass = "ov-box";
    if (opts.hl) klass += " ov-box--hl";
    else if (opts.cls) klass += ` ${opts.cls}`;
    else if (!opts.jump && !opts.toast) klass += " ov-box--info";
    if (opts.off) klass += " is-off";
    const attrs = [
      `class="${klass}"`,
      `style="left:${String(x)}px;top:${String(y)}px;width:${String(w)}px;height:${String(h)}px"`,
    ];
    if (opts.jump) attrs.push(`data-jump="${opts.jump}"`);
    if (opts.jumpPath) attrs.push(`data-jump-path="${escAttr(opts.jumpPath)}"`);
    if (opts.region) attrs.push(`data-region="${opts.region}"`);
    if (opts.toast) attrs.push(`data-toast="${escAttr(opts.toast)}"`);
    return (
      `<div ${attrs.join(" ")}>` +
      `<span class="ov-label"><b>${esc(label)}</b> <i>${String(x)},${String(y)} ${String(w)}×${String(h)}</i></span></div>`
    );
  }

  interface CyberOverlaySpec {
    rect: Rect;
    label: string;
    cls?: string;
    jumpPath?: string;
    toast?: string;
  }

  const CYBER_OVERLAY: readonly CyberOverlaySpec[] = [
    { rect: HUD_SLOTS.title, label: "title · 标题条", jumpPath: "texts.welcome" },
    { rect: MAIN_RECT, label: "主视窗（镂空）", cls: "ov-box--info" },
    {
      rect: HUD_SLOTS.metrics,
      label: "metrics 槽 · 消息滚动条",
      jumpPath: "texts.tickerMessages",
    },
    {
      rect: HUD_SLOTS.feed,
      label: "feed · 事件流",
      cls: "ov-box--toast",
      toast: "feed 槽由事件流数据填充（link/bind.ts 锚点），不是主题配置项",
    },
    {
      rect: HUD_SLOTS.status,
      label: "status · 链路状态",
      cls: "ov-box--toast",
      toast: "status 槽展示链路状态（数据驱动），不是主题配置项",
    },
  ];

  function isClassicLayout(value: unknown): value is Record<ThemeRegionKey, Rect> {
    if (value === null || typeof value !== "object") return false;
    const rec = value as Record<string, unknown>;
    return THEME_REGION_KEYS.every((k) => {
      const r = rec[k];
      if (r === null || typeof r !== "object") return false;
      const o = r as Record<string, unknown>;
      return ["x", "y", "w", "h"].every((f) => typeof o[f] === "number" && Number.isFinite(o[f]));
    });
  }

  function renderOverlays(r: ResolvedTheme = getResolved()): void {
    let html = "";
    if (state.showBoxes) {
      if (r.template === "cyber") {
        html += CYBER_OVERLAY.map((b) =>
          overlayBox(b.rect, b.label, {
            cls: b.cls,
            jump: b.jumpPath !== undefined ? "content" : undefined,
            jumpPath: b.jumpPath,
            toast: b.toast,
          }),
        ).join("");
      } else if (state.classicLayout !== null) {
        const layout = state.classicLayout;
        html += THEME_REGION_KEYS.map((k) => {
          const b = layout[k];
          const off = !r.regions[k];
          return overlayBox(b, `${k} · ${REGION_LABELS[k]}${off ? " · 透明" : ""}`, {
            jump: "regions",
            region: k,
            off,
          });
        }).join("");
      }
    }
    if (r.template === "classic" && state.hl !== null && state.classicLayout !== null) {
      const k = state.hl;
      html += overlayBox(state.classicLayout[k], `${k} · ${REGION_LABELS[k]}`, { hl: true });
    }
    if (state.showSafe) {
      html += overlayBox(SAFE, "安全区 5%", { cls: "ov-box--safe" });
    }
    overlays.innerHTML = html;
  }

  function layoutStage(): void {
    const availW = Math.max(200, stageArea.clientWidth - 52);
    const availH = Math.max(120, stageArea.clientHeight - 40);
    const canvasW = TOKENS.canvas.width;
    const canvasH = TOKENS.canvas.height;
    const w = Math.floor(Math.min(availW, (availH * canvasW) / canvasH));
    const h = Math.round((w * canvasH) / canvasW);
    stageViewport.style.width = `${String(w)}px`;
    stageViewport.style.height = `${String(h)}px`;
    const scale = w / canvasW;
    stageCanvas.style.transform = `scale(${String(scale)})`;
    stageRes.textContent = `${String(canvasW)}×${String(canvasH)} · ${String(Math.round(scale * 100))}%`;
  }

  /* ------------------------------------------------------------------ *
   * 左栏导航 / 顶栏 / 通知
   * ------------------------------------------------------------------ */

  function buildNav(): void {
    nav.innerHTML =
      SECTIONS.map(
        (s) =>
          `<button type="button" class="ed-nav-item" data-sec="${s.id}">` +
          `<span class="nav-num">${s.num}</span><span class="nav-label">${esc(s.label)}</span>` +
          (s.templateOnly ? '<span class="nav-tag" title="仅经典分区模板生效">经典</span>' : "") +
          '<span class="nav-badge" hidden></span></button>',
      ).join("") +
      '<div class="nav-foot"><b>快捷键</b>' +
      "<span><kbd>Ctrl+S</kbd> 保存并广播</span>" +
      "<span><kbd>Ctrl+Z</kbd> 撤销</span>" +
      "<span><kbd>Ctrl+Shift+Z</kbd> 重做</span>" +
      '<span class="note"><span style="color:var(--lh-color-secondary)">●</span> 行名旁的圆点＝已偏离预设，可单项还原</span></div>';
  }

  function updateNav(): void {
    const counts = sectionDirtyCounts();
    const errSecs: Partial<Record<SectionId, number>> = {};
    if (state.errorShown && state.errors) {
      for (const e of state.errors) {
        const s = sectionOfPath(e.path);
        if (s) errSecs[s] = (errSecs[s] ?? 0) + 1;
      }
    }
    nav.querySelectorAll<HTMLElement>(".ed-nav-item").forEach((btn) => {
      const sec = btn.dataset.sec as SectionId | undefined;
      btn.classList.toggle("is-on", sec === state.section);
      const badge = btn.querySelector<HTMLElement>(".nav-badge");
      if (!badge) return;
      const err = sec !== undefined ? errSecs[sec] : undefined;
      const dirty = sec !== undefined ? counts[sec] : undefined;
      if (err) {
        badge.hidden = false;
        badge.className = "nav-badge nav-badge--err";
        badge.textContent = String(err);
      } else if (dirty) {
        badge.hidden = false;
        badge.className = "nav-badge";
        badge.textContent = String(dirty);
      } else {
        badge.hidden = true;
      }
    });
    if (options.externalNav) {
      const next: Partial<Record<SectionId, SectionBadge>> = {};
      for (const s of SECTIONS) {
        const dirty = counts[s.id] ?? 0;
        const errors = errSecs[s.id] ?? 0;
        if (dirty || errors) next[s.id] = { dirty, errors };
      }
      setRailBadges(next);
    }
  }

  function refreshChrome(): void {
    const r = getResolved();
    revBadge.textContent = state.savedRev === null ? "rev —" : `rev ${String(state.savedRev)}`;
    footTpl.textContent = TEMPLATE_META[r.template].label;
    footStyle.textContent = STYLE_PRESET_META[r.style].label;
    const mods = modSet();
    footOvr.textContent = mods.size ? `${String(mods.size)} 项` : "无";
    footSaved.textContent =
      state.savedRev === null
        ? "尚未保存"
        : state.savedAt !== ""
          ? `rev ${String(state.savedRev)} · ${state.savedAt}`
          : `rev ${String(state.savedRev)}`;
    const n = dirtyTotal();
    dirtyChip.dataset.dirty = n ? "1" : "0";
    dirtyText.textContent = n ? `未保存 · ${String(n)} 处` : "已同步";
    btnUndo.disabled = hist.undo.length === 0;
    btnRedo.disabled = hist.redo.length === 0;
    btnReset.disabled = mods.size === 0;
    tplSeg.querySelectorAll<HTMLElement>("button[data-template]").forEach((b) => {
      b.classList.toggle("is-on", b.dataset.template === r.template);
    });
  }

  function setFootMsg(text: string, live: boolean): void {
    footMsg.textContent = text;
    footMsg.classList.toggle("is-live", live);
  }

  function setGatewayPhase(phase: LinkState): void {
    gwChip.dataset.phase = phase;
    gwText.textContent = PHASE_WORDS[phase];
  }

  function showNotice(
    tone: "ok" | "info" | "error",
    text: string,
    paths?: readonly string[],
  ): void {
    notice.hidden = false;
    notice.dataset.tone = tone;
    noticeText.textContent = text;
    noticePaths.innerHTML = (paths ?? [])
      .map(
        (p) =>
          `<button type="button" class="path-chip" data-jump-path="${escAttr(p)}" title="跳到 ${escAttr(p)}">${esc(p)}</button>`,
      )
      .join("");
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    if (tone === "ok" || tone === "info") {
      noticeTimer = setTimeout(
        () => {
          notice.hidden = true;
          noticeTimer = null;
        },
        tone === "ok" ? 3800 : 5200,
      );
    }
  }

  function showErrorNotice(errs: readonly DraftIssue[]): void {
    const paths: string[] = [];
    for (const e of errs) if (!paths.includes(e.path)) paths.push(e.path);
    showNotice("error", `无法保存：${String(errs.length)} 处内容不合法`, paths);
  }

  /** 网关校验问题的路径形制（`theme.overrides.texts.labels[0]`）→ 编辑器口径的 `{ path, item }` */
  function normalizeIssue(rawPath: string, message: string): DraftIssue {
    let path = rawPath;
    if (path.startsWith("theme.")) path = path.slice(6);
    if (path.startsWith("overrides.")) path = path.slice(10);
    const m = /^([A-Za-z.]+)\[(\d+)\]$/.exec(path);
    if (m && m[1] !== undefined && m[2] !== undefined) {
      return { path: m[1], item: Number(m[2]), msg: message || "字段被网关拒绝" };
    }
    return { path, msg: message || "字段被网关拒绝" };
  }

  /** 保存前的全量校验：编辑器必填项 + 主题契约（与网关同一份 validateThemeConfig） */
  function collectIssues(): DraftIssue[] {
    const out = validateDraft(state.draft);
    for (const issue of validateThemeConfig(draftConfig(state.draft))) {
      const norm = normalizeIssue(issue.path, issue.message);
      if (!out.some((x) => x.path === norm.path && x.item === norm.item)) out.push(norm);
    }
    return out;
  }

  function refreshErrorsIfShown(): void {
    if (!state.errorShown) return;
    state.errors = collectIssues();
    if (state.errors.length === 0) {
      state.errorShown = false;
      state.errors = null;
      showNotice("ok", "问题已修复，可以保存");
    } else {
      showErrorNotice(state.errors);
    }
    applyErrorMarks();
  }

  /* ------------------------------------------------------------------ *
   * 中栏面板渲染
   * ------------------------------------------------------------------ */

  const resetBtn = (path: string): string =>
    `<button type="button" class="row-reset" data-act="reset-path" data-path="${path}" title="还原为预设值" aria-label="还原 ${path}" disabled>↺</button>`;

  function colorRow(r: ResolvedTheme, k: ColorKey): string {
    const path = `colors.${k}`;
    const v = r.colors[k];
    return (
      `<div class="row" data-path="${path}">` +
      `<div class="row-head"><span class="row-name"><i class="mdot" aria-hidden="true"></i>${COLOR_LABELS[k]}</span><code class="row-path">${path}</code></div>` +
      '<div class="row-ctl color-ctl">' +
      `<input type="color" class="sw" data-set="${path}" value="${v}" aria-label="${k} 取色">` +
      `<input type="text" class="hex" data-set="${path}" value="${v.toUpperCase()}" maxlength="7" spellcheck="false" autocomplete="off" aria-label="${path} 十六进制">` +
      "</div>" +
      resetBtn(path) +
      "</div>"
    );
  }

  function relRangeRow(
    path: string,
    value: number,
    label: string,
    min: number,
    max: number,
    step: number,
    unit: string,
    alpha: boolean,
  ): string {
    const fmt = alpha ? fmtAlpha : fmtPx;
    return (
      `<div class="row" data-path="${path}">` +
      `<div class="row-head"><span class="row-name"><i class="mdot" aria-hidden="true"></i>${esc(label)}</span><code class="row-path">${path}</code></div>` +
      '<div class="row-ctl">' +
      `<input type="range" class="rng" data-set="${path}" min="${String(min)}" max="${String(max)}" step="${String(step)}" value="${String(value)}" aria-label="${path} 滑杆">` +
      `<span class="num-wrap"><input type="number" class="num" data-set="${path}" min="${String(min)}" max="${String(max)}" step="${String(step)}" value="${fmt(value)}" aria-label="${path} 数值"><em>${esc(unit)}</em></span>` +
      "</div>" +
      resetBtn(path) +
      "</div>"
    );
  }

  function textRow(r: ResolvedTheme, key: TextFieldKey, label: string): string {
    const path = `texts.${key}`;
    const val = r.texts[key];
    return (
      `<div class="row row--block" data-path="${path}">` +
      `<div class="row-head"><span class="row-name"><i class="mdot" aria-hidden="true"></i>${esc(label)}</span><code class="row-path">${path}</code>` +
      `<span class="row-meta"><span class="${cntClass(val.length, THEME_SHORT_TEXT_MAX)}" data-cnt-for="${path}">${String(val.length)}/${String(THEME_SHORT_TEXT_MAX)}</span>` +
      `<span class="cnt-note" data-cnt-note="${path}" hidden></span></span></div>` +
      `<div class="row-ctl"><input class="inp" type="text" data-set="${path}" data-cnt="${path}" data-max="${String(THEME_SHORT_TEXT_MAX)}" maxlength="${String(THEME_SHORT_TEXT_MAX)}" value="${escAttr(val)}" placeholder="必填 · 不能为空" spellcheck="false" autocomplete="off"></div>` +
      resetBtn(path) +
      "</div>"
    );
  }

  function listGroup(r: ResolvedTheme, list: ListKey): string {
    const cfg = LIST_CFG[list];
    const arr = r.texts[list];
    const path = `texts.${list}`;
    const items = arr
      .map(
        (v, i) =>
          `<div class="li"><span class="li-idx">${String(i + 1).padStart(2, "0")}</span>` +
          `<div class="li-main"><input class="inp li-inp" type="text" data-set="${path}" data-item="${String(i)}" data-cnt="${path}[${String(i)}]" data-max="${String(cfg.itemMax)}" maxlength="${String(cfg.itemMax)}" value="${escAttr(v)}" placeholder="必填 · 不能为空" spellcheck="false" autocomplete="off" aria-label="${escAttr(cfg.title)} 第 ${String(i + 1)} 项">` +
          `<span class="${cntClass(v.length, cfg.itemMax)}" data-cnt-for="${path}[${String(i)}]">${String(v.length)}/${String(cfg.itemMax)}</span>` +
          `<span class="cnt-note" data-cnt-note="${path}[${String(i)}]" hidden></span></div>` +
          '<div class="li-acts">' +
          `<button type="button" class="mini" data-act="li-move" data-list="${list}" data-item="${String(i)}" data-dir="-1" title="上移" aria-label="上移"${i === 0 ? " disabled" : ""}>↑</button>` +
          `<button type="button" class="mini" data-act="li-move" data-list="${list}" data-item="${String(i)}" data-dir="1" title="下移" aria-label="下移"${i === arr.length - 1 ? " disabled" : ""}>↓</button>` +
          `<button type="button" class="mini mini--danger" data-act="li-del" data-list="${list}" data-item="${String(i)}" title="删除" aria-label="删除">×</button>` +
          "</div></div>",
      )
      .join("");
    return (
      `<div class="sub-group" data-path="${path}">` +
      `<div class="sub-head"><div class="sub-head-t"><h3>${esc(cfg.title)}</h3><code class="row-path">${path}</code><span class="sub-meta">${String(arr.length)}/${String(cfg.max)}</span></div>${resetBtn(path)}</div>` +
      `<p class="sub-desc">${esc(cfg.desc)}</p>` +
      (arr.length
        ? `<div class="li-list">${items}</div>`
        : '<div class="li-empty">列表为空</div>') +
      `<div class="li-foot"><button type="button" class="btn btn--sm" data-act="li-add" data-list="${list}"${arr.length >= cfg.max ? " disabled" : ""}>＋ ${esc(cfg.addLabel)}</button>` +
      `<span class="li-hint">${arr.length >= cfg.max ? `已达上限 ${String(cfg.max)} 条` : `已 ${String(arr.length)}/${String(cfg.max)} 条 · 每条 ≤ ${String(cfg.itemMax)} 字`}</span></div>` +
      "</div>"
    );
  }

  function mediaValue(r: ResolvedTheme, target: MediaTarget): string {
    if (target === "background.image") return r.background.image;
    if (target === "decor.left") return r.decor.left;
    return target === "decor.right" ? r.decor.right : r.decor.figure;
  }

  function mediaTargetOf(value: string | null | undefined): MediaTarget | null {
    return value === "background.image" ||
      value === "decor.left" ||
      value === "decor.right" ||
      value === "decor.figure"
      ? value
      : null;
  }

  function mediaCard(target: MediaTarget, name: string, hint: string): string {
    const r = getResolved();
    const val = mediaValue(r, target);
    const meta = mediaMeta[target];
    const status =
      val === ""
        ? `未选择 · ${hint}`
        : meta
          ? `${meta.name} · ${fmtBytes(meta.bytes)} · 已写入覆盖`
          : `data URL · ${String(val.length)} 字符`;
    const thumbStyle =
      val !== "" ? ` style="background-image:url(&quot;${escAttr(val)}&quot;)"` : "";
    return (
      `<div class="media-card" data-path="${target}">` +
      `<div class="media-thumb${val === "" ? " is-empty" : ""}"${thumbStyle}>${val === "" ? "空" : ""}</div>` +
      `<div class="media-info"><div class="media-title"><i class="mdot" aria-hidden="true"></i>${esc(name)}<code class="row-path">${target}</code></div>` +
      `<div class="media-meta" title="${escAttr(status)}">${esc(status)}</div></div>` +
      `<div class="media-acts"><button type="button" class="btn btn--sm" data-act="pick" data-target="${target}">选择…</button>` +
      `<button type="button" class="btn btn--sm" data-act="clear-media" data-target="${target}"${val === "" ? " disabled" : ""}>清除</button></div></div>`
    );
  }

  function poolStrip(): string {
    const q = assetQuota(state.draft);
    const share = (n: number) => String(Math.round((n / q.limit) * 1000) / 10);
    const segs = q.rows
      .map(
        (row) =>
          `<span class="pool-seg${row.consumed ? "" : " is-orphan"}"` +
          ` style="width:${share(row.chars)}%"` +
          ` title="${escAttr(`${row.label} ${groupChars(row.chars)} 字符${row.consumed ? "" : "（当前版式不渲染，仍占池）"}`)}"` +
          `></span>`,
      )
      .join("");
    const legend = q.rows
      .map(
        (row) =>
          `<span class="pool-li${row.chars === 0 ? " is-zero" : ""}${row.consumed ? "" : " is-orphan"}">` +
          `<i class="pool-dot" aria-hidden="true"></i>${esc(row.label)}<b>${groupChars(row.chars)}</b></span>`,
      )
      .join("");
    const note = q.over
      ? `<span class="pool-warn">超出 ${groupChars(-q.remaining)} 字符：保存会被契约拒（总长 <code>max</code>），且解析时三张贴图整体清空</span>`
      : q.orphan > 0
        ? `<span class="pool-warn">其中 ${groupChars(q.orphan)} 字符是当前版式不渲染的贴图（classic 不消费形象站位），清掉可回额度</span>`
        : "";
    return (
      `<div class="pool-strip${q.over ? " is-over" : ""}">` +
      `<div class="pool-head"><span class="pool-title">位图池</span>` +
      `<b class="pool-num">${groupChars(q.total)}</b>` +
      `<span class="pool-dim">/ ${groupChars(q.limit)} 字符 · 余 ${groupChars(q.remaining)} · 单张 ≤ ${groupChars(q.singleLimit)}</span>${note}</div>` +
      `<div class="pool-bar" role="img" aria-label="${escAttr(`位图池已用 ${groupChars(q.total)} / ${groupChars(q.limit)} 字符`)}">${segs}</div>` +
      `<div class="pool-legend">${legend}</div>` +
      `</div>`
    );
  }

  function tplCard(key: TemplateKey, r: ResolvedTheme): string {
    const m = TEMPLATE_META[key];
    const on = r.template === key;
    return (
      `<button type="button" class="tpl-card${on ? " is-on" : ""}" data-act="set-template" data-template="${key}" aria-pressed="${String(on)}">` +
      TEMPLATE_SVG[key] +
      `<span class="tpl-name">${esc(m.label)} <code class="row-path">${key}</code></span>` +
      `<span class="tpl-desc">${esc(m.description)}</span>` +
      '<span class="tpl-check" aria-hidden="true">✓</span></button>'
    );
  }

  function presetCard(key: StylePresetKey, r: ResolvedTheme): string {
    const base = baseResolved("classic", key);
    const m = STYLE_PRESET_META[key];
    const on = r.style === key;
    const sw = [
      base.colors.primary,
      base.colors.secondary,
      base.colors.glow,
      base.colors.surface,
      base.colors.surfaceAlt,
      base.colors.degraded,
    ]
      .map((c) => `<i style="background:${c}"></i>`)
      .join("");
    return (
      `<button type="button" class="preset-card${on ? " is-on" : ""}" data-act="set-preset" data-style="${key}" aria-pressed="${String(on)}">` +
      `<span class="preset-swatches">${sw}</span>` +
      `<span class="preset-name">${esc(m.label)} <em>${key}</em></span>` +
      `<span class="preset-desc">${esc(m.description)}</span>` +
      '<span class="preset-check" aria-hidden="true">✓</span></button>'
    );
  }

  function renderPanel(): void {
    const r = getResolved();
    const sec = state.section;
    const meta = SECTION_META[sec];
    propTitle.textContent = meta.title;
    propDesc.textContent = meta.desc;
    let html = "";
    switch (sec) {
      case "template":
        html =
          `<div class="tpl-grid">${TEMPLATE_KEYS.map((k) => tplCard(k, r)).join("")}</div>` +
          '<p class="foot-note">切换模板保留全部逐项覆盖：不适用于新模板的字段（如经典版的 <code>regions.*</code>、<code>texts.labels</code>）留在草稿里但不生效，切回后恢复。换模板会重建整屏 DOM（<code>stage.ts</code> 的 <code>structureKey</code> 变化）。</p>';
        break;
      case "preset":
        html =
          `<div class="preset-grid">${STYLE_PRESET_KEYS.map((k) => presetCard(k, r)).join("")}</div>` +
          '<p class="foot-note">切换预设＝<code>{template, style, overrides:{}}</code>：套用整套令牌并<b>清空逐项覆盖</b>（与既有 <code>withPreset</code> 口径一致），可用 Ctrl+Z 撤销；版式模板保持不变。</p>';
        break;
      case "colors":
        html =
          THEME_COLOR_KEYS.map((k) => colorRow(r, k)).join("") +
          '<p class="foot-note">写进 <code>--lh-color-*</code> 与对应的 <code>--lh-color-*-rgb</code> 通道；所有派生色（描边 / 底板 / 辉光）随动。<code>surface</code> 同时是页面底色。</p>';
        break;
      case "metrics":
        html =
          `<div class="group-label"><h3>圆角</h3><span>${String(THEME_RADIUS_MIN)}–${String(THEME_RADIUS_MAX)} px</span></div>` +
          THEME_RADIUS_KEYS.map((k) =>
            relRangeRow(
              `radius.${k}`,
              r.radius[k],
              RADIUS_LABELS[k],
              THEME_RADIUS_MIN,
              THEME_RADIUS_MAX,
              1,
              "px",
              false,
            ),
          ).join("") +
          `<div class="group-label"><h3>线宽</h3><span>${String(THEME_LINE_MIN)}–${String(THEME_LINE_MAX)} px</span></div>` +
          THEME_LINE_KEYS.map((k) =>
            relRangeRow(
              `lineWidth.${k}`,
              r.lineWidth[k],
              LINE_LABELS[k],
              THEME_LINE_MIN,
              THEME_LINE_MAX,
              0.5,
              "px",
              false,
            ),
          ).join("") +
          '<p class="foot-note">边框（<code>lh-frame-*</code> / <code>lh-main-*</code>）与槽位圆角、字号阶梯都从这两组令牌取值；改「主色」「圆角」后预览立即热更新，不重建 DOM。</p>';
        break;
      case "alpha":
        html =
          `<div class="group-label"><h3>透明度</h3><span>${String(THEME_ALPHA_MIN)}–${String(THEME_ALPHA_MAX)}</span></div>` +
          THEME_ALPHA_KEYS.map((k) =>
            relRangeRow(
              `alpha.${k}`,
              r.alpha[k],
              ALPHA_LABELS[k],
              THEME_ALPHA_MIN,
              THEME_ALPHA_MAX,
              0.01,
              "",
              true,
            ),
          ).join("") +
          '<p class="foot-note">合成色（<code>--lh-surface-fill</code>、<code>--lh-hairline-stroke</code> 等 9 个）由「颜色 × 透明度」在运行时合成。</p>';
        break;
      case "fonts": {
        html =
          THEME_FONT_KEYS.map((k) => {
            const path = `fonts.${k}`;
            const val = r.fonts[k];
            const sample =
              k === "display"
                ? "欢迎来到我的直播间 · LIVE"
                : "感谢每一位陪伴的小伙伴 · 直播动态 12,480";
            return (
              `<div class="row row--block" data-path="${path}">` +
              `<div class="row-head"><span class="row-name"><i class="mdot" aria-hidden="true"></i>${FONT_LABELS[k]}</span><code class="row-path">${path}</code>` +
              `<span class="row-meta"><span class="cnt" data-cnt-for="${path}">${String(val.length)}/160</span></span></div>` +
              `<div class="row-ctl"><input class="inp" type="text" data-set="${path}" data-cnt="${path}" data-max="160" data-fmt="font" maxlength="160" value="${escAttr(val)}" placeholder="字体栈，如 &quot;Microsoft YaHei&quot;, sans-serif" spellcheck="false" autocomplete="off"></div>` +
              resetBtn(path) +
              `<div class="font-preview" data-fp="${path}" style="${escAttr(`font-family: ${val}`)}">${esc(sample)}<small>${esc(val)}</small></div></div>`
            );
          }).join("") +
          '<p class="foot-note">字体栈直接写进 <code>--lh-font-display</code> / <code>--lh-font-body</code>；校验与 <code>draft.ts</code> 同口径 <code>/^[^;{}&lt;&gt;\\r\\n]{1,160}$/</code>，非法输入不写入草稿（标红，失焦回退）。</p>';
        break;
      }
      case "media": {
        const kinds = THEME_BACKGROUND_KINDS.map(
          (k) =>
            `<button type="button" class="${r.background.kind === k ? "is-on" : ""}" data-act="bg-kind" data-kind="${k}" aria-pressed="${String(r.background.kind === k)}">${BG_LABELS[k]}</button>`,
        ).join("");
        html =
          poolStrip() +
          '<div class="group-label"><h3>底景</h3><span>整屏底景类型（cyber 主视窗镂空处不画底景；「透明」档整层不画，只留边框描线与槽位面板）</span></div>' +
          '<div class="row" data-path="background.kind">' +
          '<div class="row-head"><span class="row-name"><i class="mdot" aria-hidden="true"></i>背景类型</span><code class="row-path">background.kind</code></div>' +
          `<div class="row-ctl"><div class="seg" role="group" aria-label="背景类型">${kinds}</div></div>` +
          resetBtn("background.kind") +
          "</div>" +
          mediaCard("background.image", "位图背景", "图片档使用的整屏底图") +
          '<div class="group-label"><h3>立绘</h3><span>贴底对齐 · 最多占宽 28%</span></div>' +
          mediaCard("decor.left", "左侧立绘", "透明 PNG / WebP 贴图") +
          mediaCard("decor.right", "右侧立绘", "透明 PNG / WebP 贴图") +
          (r.template === "cyber"
            ? '<div class="group-label"><h3>形象站位</h3><span>右栏底部 3:4 竖幅 · 立绘脚贴底边</span></div>' +
              mediaCard("decor.figure", "虚拟形象", "透明 PNG / WebP 立绘（仅 cyber 版式消费）")
            : "") +
          `<p class="foot-note">图片按 <code>image.ts</code> 口径以 data URL 写入覆盖（≤ ${String(THEME_ASSET_MAX_CHARS)} 字符保留原图，超出走画布压缩 WebP → PNG；只收 PNG / JPEG / WebP / GIF）。清除背景图时若当前为图片档，<code>background.kind</code> 一并回到纯色档。</p>`;
        break;
      }
      case "content":
        if (r.template === "cyber") {
          html =
            textRow(r, "welcome", "标题主文案") +
            textRow(r, "welcomeSub", "标题副文案") +
            listGroup(r, "tickerMessages") +
            '<p class="foot-note">当前「科技 HUD」会渲染：标题两行 + 底部滚动消息。周榜两行与胶囊标签（<code>texts.rankTitle</code> / <code>texts.rankSub</code> / <code>texts.labels</code>）只在「经典分区」生效，切到经典后在此编辑。</p>';
        } else {
          html =
            textRow(r, "welcome", "欢迎主标题") +
            textRow(r, "welcomeSub", "欢迎副标题") +
            textRow(r, "rankTitle", "周榜标题") +
            textRow(r, "rankSub", "周榜副标题") +
            listGroup(r, "labels") +
            '<p class="foot-note">当前「经典分区」会渲染：欢迎横幅两行 + 周榜两行 + 底部胶囊标签。<code>texts.tickerMessages</code> 只在「科技 HUD」生效。</p>';
        }
        break;
      case "regions":
        if (r.template !== "classic") {
          html =
            '<div class="empty-card"><div class="empty-ico" aria-hidden="true">◇</div><h3>「经典分区」专用</h3>' +
            "<p>「科技 HUD」的槽位（标题 / 滚动消息 / 事件流 / 状态）与主视窗镂空由 <code>slots.ts</code> 槽位表与 <code>geometry.ts</code> 固定推导，当前版本不随主题变化——这里没有可调项，所以不摆一组点了没反应的开关。</p>" +
            '<button type="button" class="btn btn--sm" data-act="go-classic">切换到经典分区</button></div>' +
            '<p class="foot-note">切换到经典分区后，本组出现 5 块区域的「填充」开关（<code>regions.*</code>）；分区包围盒写在 <code>CLASSIC_LAYOUT</code>（classic.ts），同样不可从主题改尺寸。</p>';
        } else {
          const on = THEME_REGION_KEYS.filter((k) => r.regions[k]).length;
          html =
            `<div class="group-label"><h3>分区填充</h3><span>${String(on)}/5 填充 · 悬停行高亮预览对应分区</span></div>` +
            THEME_REGION_KEYS.map((k) => {
              const b = state.classicLayout?.[k];
              const filled = r.regions[k];
              const path = `regions.${k}`;
              const geo = b
                ? ` · ${String(b.x)},${String(b.y)} · ${String(b.w)}×${String(b.h)}`
                : "";
              return (
                `<div class="row row--region" data-path="${path}" data-region="${k}">` +
                `<div class="row-head"><span class="row-name"><i class="mdot" aria-hidden="true"></i>${REGION_LABELS[k]}</span><code class="row-path">${k}${geo}</code></div>` +
                `<div class="row-ctl"><button type="button" class="switch${filled ? " is-on" : ""}" role="switch" aria-checked="${String(filled)}" aria-label="${REGION_LABELS[k]} 填充" data-act="toggle-region" data-region="${k}"><i></i></button></div>` +
                resetBtn(path) +
                "</div>"
              );
            }).join("") +
            '<p class="foot-note">开关写入 <code>regions.&lt;name&gt;</code>：关闭＝该区 <code>data-filled="false"</code>，撤底板与阴影（<code>classic.css</code>），文案与数据绑定锚点保留在位。欢迎横幅本身没有底板，关掉它画面几乎不变。</p>';
        }
        break;
    }
    propBody.innerHTML = html;
    syncPanelModMarks();
    applyErrorMarks();
  }

  function syncPanelModMarks(): void {
    const r = getResolved();
    const mods = modSet();
    propBody.querySelectorAll<HTMLElement>("[data-path]").forEach((el) => {
      const p = el.dataset.path ?? "";
      const on = mods.has(p) && isVisiblePath(p, r.template);
      el.classList.toggle("is-mod", on);
      const btn = el.querySelector<HTMLButtonElement>(".row-reset");
      if (btn) btn.disabled = !on;
    });
    const n = sectionVisibleModPaths(state.section).length;
    propReset.disabled = n === 0;
    propReset.textContent = n ? `重置本组 (${String(n)})` : "重置本组";
  }

  function applyErrorMarks(): void {
    propBody.querySelectorAll(".row-err").forEach((e) => e.remove());
    propBody.querySelectorAll(".has-error").forEach((e) => e.classList.remove("has-error"));
    propBody.querySelectorAll(".is-err").forEach((e) => e.classList.remove("is-err"));
    if (!state.errorShown || !state.errors || state.errors.length === 0) return;
    const byPath = new Map<string, string[]>();
    for (const e of state.errors) {
      if (e.item !== undefined) {
        const inp = propBody.querySelector<HTMLElement>(
          `input[data-set="${e.path}"][data-item="${String(e.item)}"]`,
        );
        if (inp) inp.classList.add("is-err");
      }
      const list = byPath.get(e.path);
      if (list) list.push(e.msg);
      else byPath.set(e.path, [e.msg]);
    }
    byPath.forEach((msgs, path) => {
      const el = propBody.querySelector<HTMLElement>(`[data-path="${path}"]`);
      if (!el) return;
      el.classList.add("has-error");
      const p = document.createElement("p");
      p.className = "row-err";
      p.textContent = msgs.join("；");
      el.appendChild(p);
    });
  }

  function flashRow(path: string): void {
    const row = propBody.querySelector<HTMLElement>(`[data-path="${path}"]`);
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    row.classList.remove("flash");
    void row.offsetWidth;
    row.classList.add("flash");
    const timer = setTimeout(() => {
      flashTimers.delete(timer);
      row.classList.remove("flash");
    }, 1200);
    flashTimers.add(timer);
  }

  function focusListInput(f: { list: ListKey; index: number }): void {
    const inputs = propBody.querySelectorAll<HTMLInputElement>(
      `input[data-set="texts.${f.list}"][data-item]`,
    );
    const el = f.index >= 0 ? inputs[Math.min(f.index, inputs.length - 1)] : undefined;
    if (el) {
      // DEC-107：列表放宽到 16 条后新行常落在滚动区外，而 focus 的隐式滚动在
      // 「元素已部分可见」时根本不动 —— 显式滚到最近可见处（与 flashRow 同一档）
      el.scrollIntoView({ block: "nearest" });
      el.focus();
      el.select();
    } else {
      propBody
        .querySelector<HTMLButtonElement>(`[data-act="li-add"][data-list="${f.list}"]`)
        ?.focus();
    }
  }

  function setSection(sec: SectionId, opts?: { flashPath?: string }): void {
    if (!Object.prototype.hasOwnProperty.call(SECTION_META, sec)) return;
    state.section = sec;
    // 内部跳组（错误定位 / 重置 / 快捷键）也要让 URL 跟上，否则左栏高亮与页面会分叉
    options.onSection?.(sec);
    if (state.hl !== null) {
      state.hl = null;
      renderOverlays();
    }
    renderPanel();
    propBody.scrollTop = 0;
    if (opts?.flashPath) flashRow(opts.flashPath);
    updateNav();
  }

  function jumpToPath(path: string): void {
    const sec = sectionOfPath(path);
    if (!sec) return;
    setSection(sec, { flashPath: path });
  }

  function hlRegion(name: string | undefined, on: boolean): void {
    if (!name || !(THEME_REGION_KEYS as readonly string[]).includes(name)) return;
    const key = name as ThemeRegionKey;
    if (on) state.hl = key;
    else if (state.hl === key) state.hl = null;
    renderOverlays();
  }

  /* ------------------------------------------------------------------ *
   * 变更后的统一收口
   * ------------------------------------------------------------------ */

  function afterChange(opts: AfterChangeOptions): void {
    applyStage();
    if (opts.structural) renderPanel();
    else syncPanelModMarks();
    if (state.errorShown) refreshErrorsIfShown();
    if (opts.structural && opts.focusList) focusListInput(opts.focusList);
    if (opts.flashPath) flashRow(opts.flashPath);
    updateNav();
    refreshChrome();
  }

  /* ------------------------------------------------------------------ *
   * 结构动作（模板 / 预设 / 还原 / 列表 / 分区 / 媒体）
   * ------------------------------------------------------------------ */

  function applyTemplate(t: string | undefined): void {
    if (!isTemplateKey(t) || state.draft.template === t) return;
    commit({ structural: true }, (d) => ({ template: t, style: d.style, overrides: d.overrides }));
    const hidden = Array.from(modSet()).filter((p) => !isVisiblePath(p, t)).length;
    showNotice(
      "info",
      `已切到「${TEMPLATE_META[t].label}」模板` +
        (hidden
          ? `：${String(hidden)} 项覆盖在当前模板不生效，已保留，切回后恢复`
          : "：逐项覆盖原样保留"),
    );
  }

  function applyPreset(style: string | undefined): void {
    if (!isStylePresetKey(style)) return;
    if (state.draft.style === style && modSet().size === 0) return;
    const n = modSet().size;
    commit({ structural: true }, (d) => ({ template: d.template, style, overrides: {} }));
    showNotice(
      "info",
      `已切换预设「${STYLE_PRESET_META[style].label}」（${style}）` +
        (n ? `：清空 ${String(n)} 项逐项覆盖，可 Ctrl+Z 撤销` : ""),
    );
  }

  function resetPath(path: string | undefined): void {
    if (path === undefined) return;
    commit({ structural: true, flashPath: path }, (d) => clearOverride(d, path));
  }

  function resetSection(): void {
    const sec = state.section;
    const paths = sectionVisibleModPaths(sec);
    if (paths.length === 0) return;
    commit({ structural: true }, (d) => {
      let next = d;
      for (const p of paths) next = clearOverride(next, p);
      return next;
    });
    showNotice("info", `已重置「${SECTION_META[sec].title}」的 ${String(paths.length)} 项覆盖`);
  }

  function toggleRegion(name: string | undefined): void {
    if (!name || !(THEME_REGION_KEYS as readonly string[]).includes(name)) return;
    const key = name as ThemeRegionKey;
    commit({ structural: true }, (d) =>
      setOverride(d, `regions.${key}`, !draftResolved(d).regions[key]),
    );
  }

  function setBgKind(kind: string | undefined): void {
    if (!isBackgroundKind(kind)) return;
    const hadImage = getResolved().background.image !== "";
    commit({ structural: true }, (d) => setOverride(d, "background.kind", kind));
    if (kind === "image" && !hadImage) {
      showNotice(
        "info",
        "已切到图片档但还没选背景图：预览按底色回落（--lh-theme-bg-image: none），选择文件后生效",
      );
    }
    if (kind === "none") {
      showNotice(
        "info",
        hadImage
          ? "已切到透明档：整屏底景不画，已上传的背景图保留但不再绘制（切回图片档即复用）"
          : "已切到透明档：整屏底景不画，只留边框描线与槽位面板；面板发灰时到「透明度」组调 alpha.*",
      );
    }
  }

  function clearMedia(target: string | undefined): void {
    const t = mediaTargetOf(target);
    if (!t) return;
    commit({ structural: true }, (d) => {
      let next = clearOverride(d, t);
      if (t === "background.image") next = clearOverride(next, "background.kind");
      return next;
    });
    delete mediaMeta[t];
    showNotice(
      "info",
      t === "background.image" ? "已清除背景图（图片档同时回到纯色档）" : `已清除 ${t}`,
    );
  }

  function startPick(target: string | undefined): void {
    const t = mediaTargetOf(target);
    if (!t) return;
    state.pickTarget = t;
    filePicker.value = "";
    filePicker.click();
  }

  function listOf(value: string | undefined): ListKey | null {
    return value === "labels" || value === "tickerMessages" ? value : null;
  }

  function listAdd(list: string | undefined): void {
    const key = listOf(list);
    if (!key) return;
    const cfg = LIST_CFG[key];
    const arr = getResolved().texts[key].slice();
    if (arr.length >= cfg.max) return;
    arr.push(cfg.fresh);
    commit({ structural: true, focusList: { list: key, index: arr.length - 1 } }, (d) =>
      setOverride(d, `texts.${key}`, arr),
    );
  }

  function listDel(list: string | undefined, i: number): void {
    const key = listOf(list);
    if (!key) return;
    const arr = getResolved().texts[key].slice();
    if (i < 0 || i >= arr.length) return;
    arr.splice(i, 1);
    commit(
      { structural: true, focusList: { list: key, index: Math.min(i, arr.length - 1) } },
      (d) => setOverride(d, `texts.${key}`, arr),
    );
  }

  function listMove(list: string | undefined, i: number, dir: number): void {
    const key = listOf(list);
    if (!key) return;
    const arr = getResolved().texts[key].slice();
    const j = i + dir;
    if (j < 0 || j >= arr.length) return;
    const tmp = arr[i] ?? "";
    arr[i] = arr[j] ?? "";
    arr[j] = tmp;
    commit({ structural: true, focusList: { list: key, index: j } }, (d) =>
      setOverride(d, `texts.${key}`, arr),
    );
  }

  /* ------------------------------------------------------------------ *
   * 实时编辑（不重建面板，保留焦点）
   * ------------------------------------------------------------------ */

  function numericBounds(path: string): { min: number; max: number; integer: boolean } {
    const sec = path.split(".")[0] as NumberPathSection | undefined;
    if (sec === "radius") {
      return { min: THEME_RADIUS_MIN, max: THEME_RADIUS_MAX, integer: true };
    }
    if (sec === "lineWidth") {
      return { min: THEME_LINE_MIN, max: THEME_LINE_MAX, integer: false };
    }
    if (sec === "alpha") {
      return { min: THEME_ALPHA_MIN, max: THEME_ALPHA_MAX, integer: false };
    }
    return { min: Number.NEGATIVE_INFINITY, max: Number.POSITIVE_INFINITY, integer: false };
  }

  /** 计数器初绘就带状态类：打开页面时已超限的旧配置，不该等用户敲一下才看得见 */
  function cntClass(len: number, max: number): string {
    const state = charMeterState(len, max);
    return state === "near" ? "cnt is-near" : state === "max" ? "cnt is-max" : "cnt";
  }

  function updateCounter(el: HTMLInputElement): void {
    const key = el.dataset.cnt;
    if (!key) return;
    const c = propBody.querySelector<HTMLElement>(`[data-cnt-for="${key}"]`);
    if (!c) return;
    const max = Number(el.dataset.max ?? THEME_SHORT_TEXT_MAX);
    const state = charMeterState(el.value.length, max);
    c.textContent = `${String(el.value.length)}/${String(max)}`;
    c.classList.toggle("is-near", state === "near");
    c.classList.toggle("is-max", state === "max");
    // 用户接着改就撤掉上一条截断回执：数已经变了，留着会说谎
    clearCntNote(el, key);
  }

  /** DEC-107：粘贴被 maxlength 截断时的行内回执（静默丢字是这一格最难发现的失败） */
  function setCntNote(el: HTMLInputElement, key: string, text: string): void {
    const note = propBody.querySelector<HTMLElement>(`[data-cnt-note="${key}"]`);
    if (!note) return;
    note.textContent = text;
    note.hidden = text === "";
    el.classList.toggle("is-over", text !== "");
    const prev = noteTimers.get(key);
    if (prev) clearTimeout(prev);
    if (text === "") {
      noteTimers.delete(key);
      return;
    }
    // 一次性定时器（非常驻循环，形同 flashRow）：到点自己收回，卸载时也在 stop() 里清账
    const timer = setTimeout(() => {
      noteTimers.delete(key);
      note.textContent = "";
      note.hidden = true;
      el.classList.remove("is-over");
    }, CNT_NOTE_MS);
    noteTimers.set(key, timer);
  }

  function clearCntNote(el: HTMLInputElement, key: string): void {
    const timer = noteTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      noteTimers.delete(key);
    }
    el.classList.remove("is-over");
    const note = propBody.querySelector<HTMLElement>(`[data-cnt-note="${key}"]`);
    if (note && !note.hidden) {
      note.textContent = "";
      note.hidden = true;
    }
  }

  /**
   * DEC-107：粘贴 / 拖入文本的截断回执。
   *
   * 不拦默认行为（浏览器照旧截到上限），只负责把「丢了几个字、丢了几处换行」说出来——
   * 必须在 paste 事件里读剪贴板：之后的 input 事件只看得到「长度没变」这一件事。
   */
  function onPanelPaste(e: Event): void {
    const target = e.target;
    if (!(target instanceof HTMLInputElement) || !(e instanceof ClipboardEvent)) return;
    const max = Number(target.dataset.max ?? "0");
    if (!Number.isInteger(max) || max <= 0) return;
    const text = e.clipboardData?.getData("text") ?? "";
    if (text === "") return;
    const meter = measurePaste({
      value: target.value,
      max,
      text,
      start: target.selectionStart ?? target.value.length,
      end: target.selectionEnd ?? target.value.length,
    });
    const note = pasteMeterText(meter, max);
    if (note === "") return;
    const key = target.dataset.cnt ?? target.dataset.set;
    if (!key) return;
    setCntNote(target, key, note);
  }

  function onPanelInput(e: Event): void {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    const el = target;
    const path = el.dataset.set;
    if (!path) return;
    const r = getResolved();
    if (el.classList.contains("hex")) {
      const v = el.value.trim();
      if (!THEME_HEX_PATTERN.test(v)) {
        el.classList.add("is-bad");
        return;
      }
      el.classList.remove("is-bad");
      const sw = propBody.querySelector<HTMLInputElement>(`input.sw[data-set="${path}"]`);
      if (sw) sw.value = v.toLowerCase();
      commitLive(path, v.toLowerCase());
      return;
    }
    if (el.classList.contains("sw")) {
      const hex = propBody.querySelector<HTMLInputElement>(`input.hex[data-set="${path}"]`);
      if (hex) {
        hex.value = el.value.toUpperCase();
        hex.classList.remove("is-bad");
      }
      commitLive(path, el.value.toLowerCase());
      return;
    }
    if (el.type === "range" || el.classList.contains("num")) {
      const raw = el.value;
      const n = Number(raw);
      const b = numericBounds(path);
      if (raw === "" || !Number.isFinite(n) || n < b.min || n > b.max) {
        el.classList.add("is-bad");
        return;
      }
      el.classList.remove("is-bad");
      const twin = propBody.querySelector<HTMLInputElement>(
        `${el.type === "range" ? "input.num" : "input.rng"}[data-set="${path}"]`,
      );
      if (twin) {
        const disp = path.startsWith("alpha.")
          ? fmtAlpha(n)
          : el.type === "range"
            ? raw
            : String(n);
        twin.value = disp;
        twin.classList.remove("is-bad");
      }
      commitLive(path, n);
      return;
    }
    if (path.startsWith("fonts.")) {
      if (!THEME_FONT_PATTERN.test(el.value)) {
        el.classList.add("is-bad");
        return;
      }
      el.classList.remove("is-bad");
      commitLive(path, el.value);
      const fp = propBody.querySelector<HTMLElement>(`.font-preview[data-fp="${path}"]`);
      if (fp) {
        fp.style.fontFamily = el.value;
        const small = fp.querySelector("small");
        if (small) small.textContent = el.value;
      }
      updateCounter(el);
      return;
    }
    if (el.dataset.item !== undefined) {
      const listKey = listOf(path.split(".")[1]);
      if (!listKey) return;
      const index = Number(el.dataset.item);
      const arr = r.texts[listKey].slice();
      if (!Number.isInteger(index) || index < 0 || index >= arr.length) return;
      arr[index] = el.value;
      commitLive(path, arr);
      updateCounter(el);
      return;
    }
    commitLive(path, el.value);
    updateCounter(el);
  }

  function onPanelChange(e: Event): void {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    const el = target;
    const path = el.dataset.set;
    if (!path) return;
    const current = flattenResolved(getResolved())[path];
    if (el.classList.contains("hex")) {
      if (!THEME_HEX_PATTERN.test(el.value.trim())) {
        el.value = typeof current === "string" ? current.toUpperCase() : "";
        el.classList.remove("is-bad");
      }
      return;
    }
    if (el.classList.contains("num")) {
      const b = numericBounds(path);
      let n = Number(el.value);
      if (!Number.isFinite(n)) n = typeof current === "number" ? current : 0;
      const clamped = Math.min(b.max, Math.max(b.min, n));
      const canonical = b.integer ? Math.round(clamped) : clamped;
      el.value = path.startsWith("alpha.") ? fmtAlpha(canonical) : fmtPx(canonical);
      el.classList.remove("is-bad");
      const twin = propBody.querySelector<HTMLInputElement>(`input.rng[data-set="${path}"]`);
      if (twin) twin.value = String(canonical);
      const cur = typeof current === "number" ? current : Number.NaN;
      if (canonical !== cur) commitLive(path, canonical);
      return;
    }
    if (el.dataset.fmt === "font" && !THEME_FONT_PATTERN.test(el.value)) {
      el.value = typeof current === "string" ? current : "";
      el.classList.remove("is-bad");
      const fp = propBody.querySelector<HTMLElement>(`.font-preview[data-fp="${path}"]`);
      if (fp) {
        fp.style.fontFamily = el.value;
        const small = fp.querySelector("small");
        if (small) small.textContent = el.value;
      }
      updateCounter(el);
    }
  }

  function onPanelClick(e: MouseEvent): void {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest<HTMLElement>("[data-act]");
    if (!btn) return;
    if (btn instanceof HTMLButtonElement && btn.disabled) return;
    const act = btn.dataset.act;
    if (act === "set-template") applyTemplate(btn.dataset.template);
    else if (act === "go-classic") applyTemplate("classic");
    else if (act === "set-preset") applyPreset(btn.dataset.style);
    else if (act === "reset-path") resetPath(btn.dataset.path);
    else if (act === "bg-kind") setBgKind(btn.dataset.kind);
    else if (act === "pick") startPick(btn.dataset.target);
    else if (act === "clear-media") clearMedia(btn.dataset.target);
    else if (act === "li-add") listAdd(btn.dataset.list);
    else if (act === "li-del") listDel(btn.dataset.list, Number(btn.dataset.item));
    else if (act === "li-move") {
      listMove(btn.dataset.list, Number(btn.dataset.item), Number(btn.dataset.dir));
    } else if (act === "toggle-region") toggleRegion(btn.dataset.region);
  }

  /* ------------------------------------------------------------------ *
   * 保存：本地校验 → 网关 theme.save → theme.state 回执
   * ------------------------------------------------------------------ */

  function setSaveBusy(on: boolean): void {
    state.saving = on;
    btnSave.disabled = on;
    btnSaveLabel.textContent = on ? "保存中…" : "保存并广播";
  }

  function onSave(): void {
    if (state.saving) return;
    const errs = collectIssues();
    if (errs.length > 0) {
      state.errorShown = true;
      state.errors = errs;
      renderPanel();
      showErrorNotice(errs);
      updateNav();
      return;
    }
    if (client === null || !client.send("theme.save", { theme: draftConfig(state.draft) })) {
      showNotice("error", "网关未连接：主题尚未发送");
      return;
    }
    pendingSave = true;
    setSaveBusy(true);
  }

  function handleEnvelope(envelope: Envelope): void {
    if (envelope.type !== "theme.state") return;
    const payload = (envelope.payload ?? {}) as Record<string, unknown>;
    const rev = typeof payload["rev"] === "number" ? payload["rev"] : null;
    if (typeof payload["reasonCode"] === "string") {
      const rawIssues = Array.isArray(payload["issues"]) ? payload["issues"] : [];
      const paths: string[] = [];
      for (const item of rawIssues) {
        if (item && typeof item === "object") {
          const rawPath = (item as { path?: unknown }).path;
          const rawMessage = (item as { message?: unknown }).message;
          if (typeof rawPath === "string") {
            const norm = normalizeIssue(rawPath, typeof rawMessage === "string" ? rawMessage : "");
            if (!paths.includes(norm.path)) paths.push(norm.path);
          }
        }
      }
      pendingSave = false;
      setSaveBusy(false);
      showNotice("error", `保存被拒：${payload["reasonCode"]}`, paths);
      return;
    }
    const wasPending = pendingSave;
    const prevRev = state.savedRev;
    const adopt = prevRev === null || dirtyTotal() === 0 || wasPending;
    if (rev !== null) state.savedRev = rev;
    if (wasPending) state.savedAt = nowHM();
    else if (rev !== null && rev !== prevRev) state.savedAt = "";
    const saved = payload["config"];
    if (saved && typeof saved === "object") state.saved = draftFromConfig(saved as ThemeConfig);
    pendingSave = false;
    setSaveBusy(false);
    if (adopt) {
      state.draft = draftFromConfig(state.saved);
      hist.undo.length = 0;
      hist.redo.length = 0;
      hist.lastKey = null;
      hist.lastAt = 0;
      state.errorShown = false;
      state.errors = null;
      applyStage();
      renderPanel();
      updateNav();
      refreshChrome();
    } else {
      updateNav();
      refreshChrome();
    }
    if (wasPending) {
      showNotice(
        "ok",
        `已保存并广播 · rev ${String(state.savedRev ?? "—")} · 上屏 / 运营台 / 预览收到 theme.state`,
      );
      setFootMsg(`已广播 theme.state · rev ${String(state.savedRev ?? "—")}`, true);
    }
  }

  function onFilePicked(): void {
    const file = filePicker.files?.[0];
    const target = mediaTargetOf(state.pickTarget);
    state.pickTarget = null;
    if (!file || !target) return;
    void fileToThemeAsset(file).then((res) => {
      if (!res.ok || res.asset === undefined) {
        showNotice("error", res.message ?? "图片处理失败");
        return;
      }
      const asset = res.asset;
      mediaMeta[target] = { name: file.name, bytes: file.size };
      commit({ structural: true }, (d) => setOverride(d, target, asset));
      showNotice(
        "info",
        `已写入 ${target}：${file.name}（${fmtBytes(file.size)}，data URL ${String(asset.length)} 字符）`,
      );
    });
  }

  /* ------------------------------------------------------------------ *
   * 事件接线与启动
   * ------------------------------------------------------------------ */

  function boot(): void {
    initStageGeometry();
    // 左栏归外壳时这里只留一个空壳并藏起来：byId("nav") 仍要拿到节点（updateNav 的查询根）
    if (options.externalNav) nav.hidden = true;
    else buildNav();
    applyStage();
    renderPanel();
    updateNav();
    refreshChrome();
    layoutStage();
    setFootMsg(DEFAULT_FOOT_MSG, false);

    nav.addEventListener(
      "click",
      (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const b = target.closest<HTMLElement>(".ed-nav-item");
        const sec = b?.dataset.sec;
        if (sec && Object.prototype.hasOwnProperty.call(SECTION_META, sec)) {
          setSection(sec as SectionId);
        }
      },
      listenerOptions,
    );
    propBody.addEventListener("input", onPanelInput, listenerOptions);
    // DEC-107：粘贴超限要当场说得出来，所以抢在 input 之前读剪贴板
    propBody.addEventListener("paste", onPanelPaste, listenerOptions);
    propBody.addEventListener("change", onPanelChange, listenerOptions);
    propBody.addEventListener("click", onPanelClick, listenerOptions);
    propBody.addEventListener(
      "mouseover",
      (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const row = target.closest<HTMLElement>(".row--region");
        if (row) hlRegion(row.dataset.region, true);
      },
      listenerOptions,
    );
    propBody.addEventListener(
      "mouseout",
      (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const row = target.closest<HTMLElement>(".row--region");
        if (!row) return;
        if (e.relatedTarget instanceof Node && row.contains(e.relatedTarget)) return;
        hlRegion(row.dataset.region, false);
      },
      listenerOptions,
    );
    propReset.addEventListener("click", resetSection, listenerOptions);
    tplSeg.addEventListener(
      "click",
      (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const b = target.closest<HTMLElement>("button[data-template]");
        if (b) applyTemplate(b.dataset.template);
      },
      listenerOptions,
    );
    btnUndo.addEventListener("click", doUndo, listenerOptions);
    btnRedo.addEventListener("click", doRedo, listenerOptions);
    btnReset.addEventListener(
      "click",
      () => {
        const r = getResolved();
        const n = modSet().size;
        if (n === 0) return;
        commit({ structural: true }, (d) => ({
          template: d.template,
          style: d.style,
          overrides: {},
        }));
        showNotice(
          "info",
          `已清空 ${String(n)} 项逐项覆盖，回到「${STYLE_PRESET_META[r.style].label}」预设的出厂参数；Ctrl+Z 可撤销`,
        );
      },
      listenerOptions,
    );
    btnSave.addEventListener("click", onSave, listenerOptions);
    noticeX.addEventListener(
      "click",
      () => {
        notice.hidden = true;
        if (noticeTimer) {
          clearTimeout(noticeTimer);
          noticeTimer = null;
        }
      },
      listenerOptions,
    );
    noticePaths.addEventListener(
      "click",
      (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const b = target.closest<HTMLElement>("[data-jump-path]");
        if (b?.dataset.jumpPath) jumpToPath(b.dataset.jumpPath);
      },
      listenerOptions,
    );
    tglSafe.addEventListener(
      "click",
      () => {
        state.showSafe = !state.showSafe;
        tglSafe.setAttribute("aria-pressed", String(state.showSafe));
        renderOverlays();
      },
      listenerOptions,
    );
    tglBoxes.addEventListener(
      "click",
      () => {
        state.showBoxes = !state.showBoxes;
        tglBoxes.setAttribute("aria-pressed", String(state.showBoxes));
        renderOverlays();
      },
      listenerOptions,
    );
    overlays.addEventListener(
      "click",
      (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const box = target.closest<HTMLElement>(".ov-box");
        if (!box) return;
        const jump = box.dataset.jump;
        const region = box.dataset.region;
        const jumpPath = box.dataset.jumpPath;
        if (jump === "regions" && region) setSection("regions", { flashPath: `regions.${region}` });
        else if (jump === "content" && jumpPath) setSection("content", { flashPath: jumpPath });
        else if (box.dataset.toast) setFootMsg(box.dataset.toast, false);
      },
      listenerOptions,
    );
    filePicker.addEventListener("change", onFilePicked, listenerOptions);
    window.addEventListener(
      "keydown",
      (e) => {
        const mod = e.ctrlKey || e.metaKey;
        if (!mod) return;
        const k = (e.key || "").toLowerCase();
        if (k === "s") {
          e.preventDefault();
          onSave();
          return;
        }
        const t = e.target;
        const editing =
          t instanceof HTMLInputElement &&
          ["color", "range", "checkbox", "button", "file"].indexOf(t.type) < 0;
        if (editing) return;
        if (k === "z" && !e.shiftKey) {
          e.preventDefault();
          doUndo();
        } else if ((k === "z" && e.shiftKey) || k === "y") {
          e.preventDefault();
          doRedo();
        }
      },
      listenerOptions,
    );

    frame.addEventListener(
      "load",
      () => {
        layoutStage();
        pushPreview();
      },
      listenerOptions,
    );
    window.addEventListener(
      "message",
      (ev: MessageEvent) => {
        if (ev.source !== frame.contentWindow) return;
        const data = ev.data as { lh?: unknown; layout?: unknown } | null;
        if (!data || data.lh !== "ready") return;
        if (state.classicLayout === null && isClassicLayout(data.layout)) {
          state.classicLayout = data.layout;
          if (state.showBoxes || state.hl !== null) renderOverlays();
          if (state.section === "regions" && getResolved().template === "classic") renderPanel();
        }
        pushPreview();
      },
      listenerOptions,
    );
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => layoutStage());
      resizeObserver.observe(stageArea);
    }
    window.addEventListener("resize", layoutStage, listenerOptions);

    client = createLinkClient({
      view: "editor",
      url: resolveGatewayUrl(window.location.search, window.__LH_GATEWAY__),
      onFrame: (envelope) => {
        handleEnvelope(envelope);
      },
      onPhase: (change) => {
        setGatewayPhase(change.phase);
      },
    });
    setGatewayPhase(client.phase);
    client.start();
  }

  boot();
  function stop(): void {
    client?.stop();
    abort.abort();
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    for (const timer of flashTimers) clearTimeout(timer);
    flashTimers.clear();
    for (const timer of noteTimers.values()) clearTimeout(timer);
    noteTimers.clear();
    if (options.externalNav) clearRailBadges();
  }
  return { stop, setSection: (sec: SectionId) => setSection(sec) };
}

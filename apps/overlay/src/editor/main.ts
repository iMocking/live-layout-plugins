/**
 * 主题编辑器入口（DEC-61～DEC-64：可视化、所见即所得）
 *
 * 三块职责：
 *  1. **控件**：版式模板、六套风格预设、颜色 / 圆角 / 线宽 / 透明度 / 字体 / 背景与装饰图 /
 *     分区填充 / 文案与胶囊标签。控件只在启动时建一次，值由 `syncFromDraft()` 回填 ——
 *     输入过程中不重建 DOM，焦点不丢；
 *  2. **实时预览**：每次草稿变化把 `draftResolved(draft)` 经 postMessage 推给同源 iframe
 *     （preview.html），只在本页渲染，不写盘、不广播；
 *  3. **保存**：本地先过 `validateThemeConfig`，再 `theme.save` 上行；网关回 `theme.state`
 *     （成功带新 rev 与归一化 config，被拒带 reasonCode + 字段路径）后才算落盘，成功后
 *     网关会广播给所有视图，上屏页热更新。
 *
 * 本页是独立入口 `editor.html`，与上屏页 `index.html` 物理分离；主题校验器（theme.ts）
 * 只打在这里，不进上屏面的产物（bundle-purity 的播出面预算与禁集都靠这条边界）。
 */
import "../tokens/tokens.css";
import "./editor.css";
import { TOKENS, type Envelope, type LinkState } from "@soforge/live-layout-shared";
import {
  STYLE_PRESET_KEYS,
  STYLE_PRESET_META,
  TEMPLATE_KEYS,
  TEMPLATE_META,
  THEME_ALPHA_KEYS,
  THEME_ALPHA_MAX,
  THEME_ALPHA_MIN,
  THEME_BACKGROUND_KINDS,
  THEME_COLOR_KEYS,
  THEME_FONT_KEYS,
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
  resolveTheme,
  validateThemeConfig,
  type ResolvedTheme,
  type StylePresetKey,
  type TemplateKey,
  type ThemeConfig,
  type ThemeRegionKey,
} from "@soforge/live-layout-shared/theme";
import { resolveGatewayUrl } from "../link/endpoint.ts";
import { createLinkClient } from "../link/client.ts";
import {
  draftConfig,
  draftFromConfig,
  draftResolved,
  withBackgroundImage,
  withBackgroundKind,
  withColor,
  withDecor,
  withFont,
  withLabels,
  withNumber,
  withPreset,
  withRegion,
  withTemplate,
  withText,
  withTickerMessages,
  type DecorSide,
  type FontKey,
  type NumberSection,
  type TextFieldKey,
  type ThemeDraft,
} from "./draft.ts";
import { fileToThemeAsset } from "./image.ts";

const COLOR_LABELS: Record<string, string> = {
  primary: "主色",
  secondary: "辅助色",
  glow: "发光色",
  ink: "主文字",
  inkDim: "次文字",
  surface: "底板",
  surfaceAlt: "底板分层",
  degraded: "降级提示",
  alert: "强调",
};

const ALPHA_LABELS: Record<string, string> = {
  surface: "底板",
  stroke: "描边",
  glow: "发光",
  dim: "次信息",
  scrim: "遮罩",
  pulse: "脉冲",
};

const RADIUS_LABELS: Record<string, string> = { sm: "小", md: "中", lg: "大", xl: "特大" };
const LINE_LABELS: Record<string, string> = {
  hairline: "发丝",
  thin: "细",
  base: "基础",
  frame: "外框",
};
const REGION_LABELS: Record<string, string> = {
  banner: "欢迎横幅",
  rank: "周榜横幅",
  main: "主窗指标",
  side: "侧栏事件流",
  labels: "底部胶囊",
};
const TEXT_LABELS: Record<string, string> = {
  welcome: "欢迎标语",
  welcomeSub: "欢迎副标语",
  rankTitle: "周榜标题",
  rankSub: "周榜副标题",
};
const FONT_LABELS: Record<string, string> = { display: "标题字体", body: "正文字体" };
const BG_KIND_LABELS: Record<string, string> = {
  plain: "主题默认底",
  gradient: "主题渐变底",
  image: "位图背景",
};
const PHASE_WORDS: Record<LinkState, string> = {
  connected: "已连接网关",
  degraded: "网关链路降级",
  disconnected: "网关未连接",
  unconfigured: "未配置网关端点",
};
const TEXT_KEYS: readonly TextFieldKey[] = ["welcome", "welcomeSub", "rankTitle", "rankSub"];

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`主题编辑器缺少挂载点 #${id}`);
  return node as T;
}

interface MediaRefs {
  file: HTMLInputElement;
  thumb: HTMLImageElement;
  clear: HTMLButtonElement;
}

let draft: ThemeDraft = draftFromConfig(null);
let dirty = false;
let pendingSave = false;
let savedRev: number | null = null;

const controlsEl = byId<HTMLElement>("editor-controls");
const statusEl = byId<HTMLElement>("editor-status");
const messageEl = byId<HTMLElement>("editor-message");
const frame = byId<HTMLIFrameElement>("editor-frame");
const frameBox = byId<HTMLElement>("editor-frame-box");
const saveBtn = byId<HTMLButtonElement>("editor-save");
const resetBtn = byId<HTMLButtonElement>("editor-reset");

function setStatus(tone: string, text: string): void {
  statusEl.dataset["state"] = tone;
  statusEl.textContent = text;
}

function setMessage(tone: string, text: string): void {
  messageEl.dataset["state"] = tone;
  messageEl.textContent = text;
}

function pushPreview(): void {
  const win = frame.contentWindow;
  if (!win) return;
  // 同源 iframe：目标源用 "*" 兼容静态文件装载（file:// 的 origin 为 null）；消息里只有主题
  win.postMessage({ lh: "draft", theme: draftResolved(draft) }, "*");
}

function syncPreviewScale(): void {
  const width = frameBox.clientWidth;
  if (width <= 0) return;
  const scale = width / TOKENS.canvas.width;
  frame.style.width = `${String(TOKENS.canvas.width)}px`;
  frame.style.height = `${String(TOKENS.canvas.height)}px`;
  frame.style.transform = `scale(${String(scale)})`;
}

/* ------------------------------------------------------------------ *
 * 控件构建
 * ------------------------------------------------------------------ */

function group(title: string, hint?: string): HTMLElement {
  const sec = make("section", "lh-editor-group");
  sec.append(make("h2", "lh-editor-group-title", title));
  if (hint !== undefined) sec.append(make("p", "lh-editor-group-hint", hint));
  return sec;
}

const templateBox = make("div", "lh-editor-cards");
const presetBox = make("div", "lh-editor-swatches");
const colorInputs = new Map<string, HTMLInputElement>();
const colorHex = new Map<string, HTMLElement>();
const numberInputs = new Map<string, HTMLInputElement>();
const numberOut = new Map<string, HTMLOutputElement>();
const numberUnit = new Map<string, string>();
const fontInputs = new Map<string, HTMLInputElement>();
const regionInputs = new Map<string, HTMLInputElement>();
const textInputs = new Map<string, HTMLInputElement>();
const labelsBox = make("div", "lh-editor-labels");
const labelAdd = make("button", "lh-editor-btn lh-editor-btn--small", "添加胶囊");
const tickerBox = make("div", "lh-editor-labels");
const tickerAdd = make("button", "lh-editor-btn lh-editor-btn--small", "添加滚动消息");
const bgKind = make("select", "lh-editor-select");
const mediaRefs: Record<string, MediaRefs> = {};

function buildTemplateGroup(): HTMLElement {
  const sec = group("版式模板", "版式与风格正交：先选布局，再选风格");
  for (const key of TEMPLATE_KEYS) {
    const meta = TEMPLATE_META[key];
    const btn = make("button", "lh-editor-card");
    btn.type = "button";
    btn.dataset["template"] = key;
    btn.append(
      make("span", "lh-editor-card-title", meta.label),
      make("span", "lh-editor-card-desc", meta.description),
    );
    btn.addEventListener("click", () => {
      draft = withTemplate(draft, key);
      dirty = true;
      syncTemplateButtons();
      pushPreview();
    });
    templateBox.append(btn);
  }
  sec.append(templateBox);
  return sec;
}

function buildPresetGroup(): HTMLElement {
  const sec = group("风格预设", "点选预设会清空逐项覆盖；在预设基础上改出来的就是自定义主题");
  for (const key of STYLE_PRESET_KEYS) {
    const meta = STYLE_PRESET_META[key];
    const preset = resolveTheme({ template: "classic", style: key });
    const btn = make("button", "lh-editor-preset");
    btn.type = "button";
    btn.dataset["style"] = key;
    btn.title = meta.description;
    btn.style.setProperty("--swatch-primary", preset.colors.primary);
    btn.style.setProperty("--swatch-secondary", preset.colors.secondary);
    btn.style.setProperty("--swatch-surface", preset.colors.surface);
    const dots = make("span", "lh-editor-preset-dots");
    dots.append(
      make("span", "lh-editor-dot lh-editor-dot--primary"),
      make("span", "lh-editor-dot lh-editor-dot--secondary"),
      make("span", "lh-editor-dot lh-editor-dot--surface"),
    );
    btn.append(dots, make("span", "lh-editor-preset-label", meta.label));
    btn.addEventListener("click", () => {
      draft = withPreset(draft, key);
      dirty = true;
      syncFromDraft();
      pushPreview();
    });
    presetBox.append(btn);
  }
  sec.append(presetBox);
  return sec;
}

function buildColorGroup(): HTMLElement {
  const sec = group("颜色");
  for (const key of THEME_COLOR_KEYS) {
    const row = make("label", "lh-editor-row");
    row.append(make("span", "lh-editor-label", COLOR_LABELS[key] ?? key));
    const input = make("input", "lh-editor-color");
    input.type = "color";
    input.dataset["color"] = key;
    const hex = make("code", "lh-editor-hex");
    input.addEventListener("input", () => {
      draft = withColor(draft, key, input.value);
      dirty = true;
      hex.textContent = input.value;
      pushPreview();
    });
    row.append(input, hex);
    sec.append(row);
    colorInputs.set(key, input);
    colorHex.set(key, hex);
  }
  return sec;
}

function addNumberRow(
  sec: HTMLElement,
  section: NumberSection,
  key: string,
  label: string,
  min: number,
  max: number,
  step: number,
  unit: string,
): void {
  const id = `${section}:${key}`;
  const row = make("label", "lh-editor-row");
  row.append(make("span", "lh-editor-label", label));
  const input = make("input", "lh-editor-range");
  input.type = "range";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.dataset["number"] = id;
  const out = make("output", "lh-editor-value");
  input.addEventListener("input", () => {
    const value = Number.parseFloat(input.value);
    draft = withNumber(draft, section, key, value);
    dirty = true;
    out.textContent = `${input.value}${unit}`;
    pushPreview();
  });
  row.append(input, out);
  sec.append(row);
  numberInputs.set(id, input);
  numberOut.set(id, out);
  numberUnit.set(id, unit);
}

function buildScalarGroup(): HTMLElement {
  const sec = group("圆角 / 线宽 / 透明度");
  sec.append(make("h3", "lh-editor-subtitle", "圆角（px）"));
  for (const key of THEME_RADIUS_KEYS) {
    addNumberRow(
      sec,
      "radius",
      key,
      RADIUS_LABELS[key] ?? key,
      THEME_RADIUS_MIN,
      THEME_RADIUS_MAX,
      1,
      "px",
    );
  }
  sec.append(make("h3", "lh-editor-subtitle", "线宽（px）"));
  for (const key of THEME_LINE_KEYS) {
    addNumberRow(
      sec,
      "lineWidth",
      key,
      LINE_LABELS[key] ?? key,
      THEME_LINE_MIN,
      THEME_LINE_MAX,
      0.5,
      "px",
    );
  }
  sec.append(make("h3", "lh-editor-subtitle", "透明度"));
  for (const key of THEME_ALPHA_KEYS) {
    addNumberRow(
      sec,
      "alpha",
      key,
      ALPHA_LABELS[key] ?? key,
      THEME_ALPHA_MIN,
      THEME_ALPHA_MAX,
      0.05,
      "",
    );
  }
  return sec;
}

function buildFontGroup(): HTMLElement {
  const sec = group("字体", "字体栈字符串（1–160 字符，不含分号与尖括号）");
  for (const key of THEME_FONT_KEYS) {
    const row = make("label", "lh-editor-row lh-editor-row--stack");
    row.append(make("span", "lh-editor-label", FONT_LABELS[key] ?? key));
    const input = make("input", "lh-editor-input");
    input.type = "text";
    input.maxLength = 160;
    input.spellcheck = false;
    input.dataset["font"] = key;
    input.addEventListener("input", () => {
      const next = withFont(draft, key, input.value);
      if (next === draft) {
        input.dataset["invalid"] = "true";
        return;
      }
      delete input.dataset["invalid"];
      draft = next;
      dirty = true;
      pushPreview();
    });
    input.addEventListener("blur", () => {
      delete input.dataset["invalid"];
      input.value = draftResolved(draft).fonts[key as FontKey];
    });
    row.append(input);
    sec.append(row);
    fontInputs.set(key, input);
  }
  return sec;
}

function buildMediaRow(
  parent: HTMLElement,
  label: string,
  key: string,
  onAsset: (asset: string) => void,
  onClear: () => void,
): void {
  const row = make("div", "lh-editor-media");
  row.dataset["media"] = key;
  row.append(make("span", "lh-editor-label", label));
  const controls = make("div", "lh-editor-media-controls");
  const file = make("input", "lh-editor-file");
  file.type = "file";
  file.accept = "image/png,image/jpeg,image/webp,image/gif";
  file.dataset["assetFile"] = key;
  const thumb = make("img", "lh-editor-thumb");
  thumb.alt = "";
  thumb.hidden = true;
  const clear = make("button", "lh-editor-btn lh-editor-btn--small", "清除");
  clear.type = "button";
  file.addEventListener("change", () => {
    const picked = file.files?.[0];
    if (!picked) return;
    file.value = "";
    setMessage("info", "正在处理图片…");
    void fileToThemeAsset(picked).then((result) => {
      if (!result.ok || result.asset === undefined) {
        setMessage("error", result.message ?? "图片处理失败");
        return;
      }
      onAsset(result.asset);
      dirty = true;
      pushPreview();
      syncMedia();
      setMessage("info", "素材已应用到草稿（点「保存并广播」才会上屏）");
    });
  });
  clear.addEventListener("click", () => {
    onClear();
    dirty = true;
    pushPreview();
    syncMedia();
    setMessage("info", "素材已清除（保存后生效）");
  });
  controls.append(file, thumb, clear);
  row.append(controls);
  parent.append(row);
  mediaRefs[key] = { file, thumb, clear };
}

function buildBackgroundGroup(): HTMLElement {
  const sec = group(
    "背景与装饰",
    "位图素材以内嵌资源保存在主题里（PNG / JPEG / WebP / GIF）；超限时自动压缩",
  );
  const kindRow = make("label", "lh-editor-row");
  kindRow.append(make("span", "lh-editor-label", "背景档"));
  for (const kind of THEME_BACKGROUND_KINDS) {
    const option = make("option", undefined, BG_KIND_LABELS[kind] ?? kind);
    option.value = kind;
    bgKind.append(option);
  }
  bgKind.addEventListener("change", () => {
    draft = withBackgroundKind(draft, bgKind.value);
    dirty = true;
    pushPreview();
  });
  kindRow.append(bgKind);
  sec.append(kindRow);
  buildMediaRow(
    sec,
    "背景图",
    "background",
    (asset) => {
      draft = withBackgroundImage(draft, asset);
    },
    () => {
      draft = withBackgroundImage(draft, "");
    },
  );
  buildMediaRow(
    sec,
    "左侧立绘 / 贴纸",
    "decor:left",
    (asset) => {
      draft = withDecor(draft, "left", asset);
    },
    () => {
      draft = withDecor(draft, "left", "");
    },
  );
  buildMediaRow(
    sec,
    "右侧立绘 / 贴纸",
    "decor:right",
    (asset) => {
      draft = withDecor(draft, "right", asset);
    },
    () => {
      draft = withDecor(draft, "right", "");
    },
  );
  return sec;
}

function buildRegionGroup(): HTMLElement {
  const sec = group(
    "分区填充",
    "勾选 = 该分区显示底板，取消 = 透明（只影响「经典分区」模板；边框与数据绑定始终保留）",
  );
  for (const key of THEME_REGION_KEYS) {
    const row = make("label", "lh-editor-check");
    const input = make("input");
    input.type = "checkbox";
    input.dataset["region"] = key;
    input.addEventListener("change", () => {
      draft = withRegion(draft, key, input.checked);
      dirty = true;
      pushPreview();
    });
    row.append(input, make("span", undefined, REGION_LABELS[key] ?? key));
    sec.append(row);
    regionInputs.set(key, input);
  }
  return sec;
}

function renderLabelRows(labels: readonly string[]): void {
  labelsBox.replaceChildren();
  labels.forEach((label, index) => {
    const row = make("div", "lh-editor-row lh-editor-label-row");
    const input = make("input", "lh-editor-input");
    input.type = "text";
    input.maxLength = THEME_LABEL_MAX;
    input.value = label;
    input.placeholder = `胶囊 ${String(index + 1)}`;
    input.dataset["labelIndex"] = String(index);
    input.addEventListener("input", () => {
      const base = [...draftResolved(draft).texts.labels];
      base[index] = input.value;
      const next = withLabels(draft, base);
      if (next === draft) return;
      draft = next;
      dirty = true;
      pushPreview();
    });
    const remove = make("button", "lh-editor-btn lh-editor-btn--small", "移除");
    remove.type = "button";
    remove.addEventListener("click", () => {
      const base = [...draftResolved(draft).texts.labels];
      base.splice(index, 1);
      draft = withLabels(draft, base);
      dirty = true;
      renderLabelRows(draftResolved(draft).texts.labels);
      updateLabelAddState();
      pushPreview();
    });
    row.append(input, remove);
    labelsBox.append(row);
  });
}

function updateLabelAddState(): void {
  labelAdd.disabled = draftResolved(draft).texts.labels.length >= THEME_LABELS_MAX;
}

function renderTickerRows(messages: readonly string[]): void {
  tickerBox.replaceChildren();
  messages.forEach((message, index) => {
    const row = make("div", "lh-editor-row lh-editor-label-row");
    const input = make("input", "lh-editor-input");
    input.type = "text";
    input.maxLength = THEME_TICKER_ITEM_MAX;
    input.value = message;
    input.placeholder = `滚动消息 ${String(index + 1)}`;
    input.dataset["tickerIndex"] = String(index);
    input.addEventListener("input", () => {
      const base = [...draftResolved(draft).texts.tickerMessages];
      base[index] = input.value;
      const next = withTickerMessages(draft, base);
      if (next === draft) return;
      draft = next;
      dirty = true;
      pushPreview();
    });
    const remove = make("button", "lh-editor-btn lh-editor-btn--small", "移除");
    remove.type = "button";
    remove.addEventListener("click", () => {
      const base = [...draftResolved(draft).texts.tickerMessages];
      base.splice(index, 1);
      draft = withTickerMessages(draft, base);
      dirty = true;
      renderTickerRows(draftResolved(draft).texts.tickerMessages);
      updateTickerAddState();
      pushPreview();
    });
    row.append(input, remove);
    tickerBox.append(row);
  });
}

function updateTickerAddState(): void {
  tickerAdd.disabled = draftResolved(draft).texts.tickerMessages.length >= THEME_TICKER_MAX;
}

function buildTextGroup(): HTMLElement {
  const sec = group(
    "文字",
    `单行文本不超过 ${String(THEME_SHORT_TEXT_MAX)} 字符；胶囊最多 ${String(
      THEME_LABELS_MAX,
    )} 枚；滚动消息最多 ${String(THEME_TICKER_MAX)} 条、每条不超过 ${String(
      THEME_TICKER_ITEM_MAX,
    )} 字符`,
  );
  for (const key of TEXT_KEYS) {
    const row = make("label", "lh-editor-row lh-editor-row--stack");
    row.append(make("span", "lh-editor-label", TEXT_LABELS[key] ?? key));
    const input = make("input", "lh-editor-input");
    input.type = "text";
    input.maxLength = THEME_SHORT_TEXT_MAX;
    input.dataset["text"] = key;
    input.addEventListener("input", () => {
      const next = withText(draft, key, input.value);
      if (next === draft) return;
      draft = next;
      dirty = true;
      pushPreview();
    });
    row.append(input);
    sec.append(row);
    textInputs.set(key, input);
  }
  sec.append(make("h3", "lh-editor-subtitle", "底部胶囊标签"));
  const addRow = make("div", "lh-editor-row lh-editor-label-row");
  addRow.append(labelAdd);
  labelAdd.addEventListener("click", () => {
    const base = [...draftResolved(draft).texts.labels, ""];
    const next = withLabels(draft, base);
    if (next === draft) return;
    draft = next;
    dirty = true;
    renderLabelRows(draftResolved(draft).texts.labels);
    updateLabelAddState();
    pushPreview();
  });
  sec.append(labelsBox, addRow);
  sec.append(make("h3", "lh-editor-subtitle", "底部滚动消息"));
  const tickerAddRow = make("div", "lh-editor-row lh-editor-label-row");
  tickerAddRow.append(tickerAdd);
  tickerAdd.addEventListener("click", () => {
    const base = [...draftResolved(draft).texts.tickerMessages, ""];
    const next = withTickerMessages(draft, base);
    if (next === draft) return;
    draft = next;
    dirty = true;
    renderTickerRows(draftResolved(draft).texts.tickerMessages);
    updateTickerAddState();
    pushPreview();
  });
  sec.append(tickerBox, tickerAddRow);
  return sec;
}

/* ------------------------------------------------------------------ *
 * 草稿 → 控件回填
 * ------------------------------------------------------------------ */

function syncTemplateButtons(): void {
  for (const btn of templateBox.querySelectorAll<HTMLButtonElement>("[data-template]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset["template"] === draft.template));
  }
}

function syncPresetButtons(): void {
  for (const btn of presetBox.querySelectorAll<HTMLButtonElement>("[data-style]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset["style"] === draft.style));
  }
}

function resolvedNumber(resolved: ResolvedTheme, section: NumberSection, key: string): number {
  if (section === "alpha") return resolved.alpha[key as keyof ResolvedTheme["alpha"]];
  if (section === "radius") return resolved.radius[key as keyof ResolvedTheme["radius"]];
  return resolved.lineWidth[key as keyof ResolvedTheme["lineWidth"]];
}

function setThumb(img: HTMLImageElement, asset: string): void {
  if (asset === "") {
    img.hidden = true;
    img.removeAttribute("src");
    return;
  }
  img.src = asset;
  img.hidden = false;
}

function mediaRef(key: string): MediaRefs {
  const refs = mediaRefs[key];
  if (!refs) throw new Error(`主题编辑器缺少素材控件 ${key}`);
  return refs;
}

function syncMedia(): void {
  const resolved = draftResolved(draft);
  bgKind.value = resolved.background.kind;
  setThumb(mediaRef("background").thumb, resolved.background.image);
  setThumb(mediaRef("decor:left").thumb, resolved.decor.left);
  setThumb(mediaRef("decor:right").thumb, resolved.decor.right);
  mediaRef("background").clear.disabled = resolved.background.image === "";
  mediaRef("decor:left").clear.disabled = resolved.decor.left === "";
  mediaRef("decor:right").clear.disabled = resolved.decor.right === "";
}

function syncFromDraft(): void {
  const resolved = draftResolved(draft);
  syncTemplateButtons();
  syncPresetButtons();
  for (const key of THEME_COLOR_KEYS) {
    const input = colorInputs.get(key);
    if (input) input.value = resolved.colors[key].toLowerCase();
    const hex = colorHex.get(key);
    if (hex) hex.textContent = resolved.colors[key];
  }
  for (const [id, input] of numberInputs) {
    const [section, key] = id.split(":") as [NumberSection, string];
    const value = resolvedNumber(resolved, section, key);
    input.value = String(value);
    const out = numberOut.get(id);
    if (out) out.textContent = `${String(value)}${numberUnit.get(id) ?? ""}`;
  }
  for (const [key, input] of fontInputs) {
    input.value = resolved.fonts[key as FontKey];
    delete input.dataset["invalid"];
  }
  for (const [key, input] of regionInputs) {
    input.checked = resolved.regions[key as ThemeRegionKey];
  }
  for (const [key, input] of textInputs) {
    input.value = resolved.texts[key as TextFieldKey];
  }
  renderLabelRows(resolved.texts.labels);
  updateLabelAddState();
  renderTickerRows(resolved.texts.tickerMessages);
  updateTickerAddState();
  syncMedia();
}

/* ------------------------------------------------------------------ *
 * 保存 / 同步
 * ------------------------------------------------------------------ */

function saveDraft(client: ReturnType<typeof createLinkClient>): void {
  const config = draftConfig(draft);
  const issues = validateThemeConfig(config);
  if (issues.length > 0) {
    setMessage("error", `本地校验未通过：${issues.map((issue) => issue.path).join(", ")}`);
    return;
  }
  if (!client.send("theme.save", { theme: config })) {
    setMessage("error", "网关未连接：主题尚未发送");
    return;
  }
  pendingSave = true;
  setMessage("info", "正在保存…");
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
        const path = (item as { path?: unknown }).path;
        if (typeof path === "string") paths.push(path);
      }
    }
    const detail = paths.length > 0 ? `（字段：${paths.join(", ")}）` : "";
    setMessage("error", `保存被拒：${payload["reasonCode"]}${detail}`);
    pendingSave = false;
    return;
  }
  if (rev !== null) savedRev = rev;
  const saved = payload["config"];
  const adopt = !dirty || pendingSave || savedRev === null;
  if (adopt && saved && typeof saved === "object") {
    draft = draftFromConfig(saved as ThemeConfig);
    dirty = false;
    syncFromDraft();
    pushPreview();
    if (pendingSave) {
      setMessage("ok", `已保存并广播（rev ${String(rev ?? savedRev ?? 0)}）`);
    }
  }
  pendingSave = false;
}

function boot(): void {
  controlsEl.append(
    buildTemplateGroup(),
    buildPresetGroup(),
    buildColorGroup(),
    buildScalarGroup(),
    buildFontGroup(),
    buildBackgroundGroup(),
    buildRegionGroup(),
    buildTextGroup(),
  );
  syncFromDraft();
  syncPreviewScale();

  frame.addEventListener("load", () => {
    syncPreviewScale();
    pushPreview();
  });
  window.addEventListener("resize", syncPreviewScale);
  window.addEventListener("message", (ev: MessageEvent) => {
    if (ev.source !== frame.contentWindow) return;
    const data = ev.data as { lh?: unknown } | null;
    if (data && data.lh === "ready") pushPreview();
  });

  const client = createLinkClient({
    view: "editor",
    url: resolveGatewayUrl(window.location.search, window.__LH_GATEWAY__),
    onFrame: (envelope) => {
      handleEnvelope(envelope);
    },
    onPhase: (change) => {
      setStatus(change.phase, PHASE_WORDS[change.phase]);
    },
  });
  setStatus(client.phase, PHASE_WORDS[client.phase]);

  saveBtn.addEventListener("click", () => {
    saveDraft(client);
  });
  resetBtn.addEventListener("click", () => {
    draft = withPreset(draft, draft.style as StylePresetKey);
    dirty = true;
    syncFromDraft();
    pushPreview();
    setMessage("info", "已还原为当前风格预设（版式模板保留）");
  });
  client.start();
}

boot();

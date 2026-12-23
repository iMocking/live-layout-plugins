/**
 * 舞台渲染控制器：一份内存态 → 一份 markup + 一个绑定器（DEC-61～DEC-64）
 *
 * 上屏页与预览页共用。三条口径：
 *  1. **先画再连**不变：`apply(null)` 画默认 cyber HUD（零数据完整画面），收到 `theme.state`
 *     后换成主题解析值；首个主题帧之前 CSS 变量是 tokens.css 的出厂值。
 *  2. **颜色类改动不重建 DOM**：`structureKey()` 只把会改 markup 的字段（模板 / 背景档 /
 *     装饰图 / 分区开关 / 文案）算进键，键相同就只重写 CSS 变量（`applyThemeToRoot`）——
 *     指标值与事件流由绑定器原地改文本，重画会打断它已挂上的节点。两模板都吃背景档与立绘
 *     （DEC-66）；cyber 分支整份 `decor` 入键（DEC-77 起含形象站位 `decor.figure`），classic
 *     只取左右立绘——`decor.figure` 只有 cyber 消费，进 classic 的键会造成无谓重画；
 *     分区开关只有 classic 消费，仍只在 classic 分支入键。
 *  3. **重画 = 先停旧绑定器再挂新绑定器**：`createBinder().start()` 会立刻按当前 store
 *     刷新一遍，所以模板切换后已收到的数据不丢、不靠「接下来恰好来一帧」。
 *  4. **与 live React 壳的边界（DEC-83 / §3.3）**：React 只到 `#stage` 节点本身为止（live 的
 *     `<OnAirStage/>` 渲染无 children 的 `<div id="stage" data-layer="stage" data-viewbox=…ref>`），
 *     `#stage` 的子树归本文件的 `StageRenderer`（`innerHTML`）所有；React 侧不写 children、不把
 *     state 映射成容器属性（props 常量），字符串层（compose / hud / frame / classic）不越出 `#stage`
 *     改 React 管的节点，两边也不在同一文本节点上写（`lh-cell-value` 的文本归 binder）。
 */
import type { ResolvedTheme } from "@soforge/live-layout-shared/theme";
import { createBinder } from "../link/bind.ts";
import type { LinkStore } from "../link/store.ts";
import { renderOverlay, renderOverlayFor } from "../compose.ts";
import { applyThemeToRoot } from "./runtime.ts";

/** 会改变 markup 的字段集合 → 稳定字符串；颜色 / 圆角 / 线宽 / 字体 / 透明**不在其中** */
export function structureKey(theme: ResolvedTheme | null): string {
  if (theme === null) return "default";
  if (theme.template !== "classic") {
    return JSON.stringify([
      "cyber",
      theme.background.kind,
      theme.decor,
      theme.texts.welcome,
      theme.texts.welcomeSub,
      theme.texts.tickerMessages,
    ]);
  }
  return JSON.stringify([
    "classic",
    theme.background.kind,
    theme.decor.left,
    theme.decor.right,
    theme.regions,
    theme.texts,
  ]);
}

export interface StageRenderer {
  /** 应用一份主题（null = 回到出厂默认）；键未变时只刷 CSS 变量 */
  apply(theme: ResolvedTheme | null): void;
  /** 当前已应用的 markup 结构键（诊断 / 测试用） */
  key(): string | null;
  dispose(): void;
}

export interface StageOptions {
  safeAreaDebug?: boolean;
}

export function createStageRenderer(
  stage: HTMLElement,
  store: LinkStore,
  opts: StageOptions = {},
): StageRenderer {
  const debug = opts.safeAreaDebug === true;
  let stopBinder: () => void = () => {};
  let currentKey: string | null = null;
  let currentTheme: ResolvedTheme | null = null;

  function apply(theme: ResolvedTheme | null): void {
    const nextKey = structureKey(theme);
    if (nextKey === currentKey) {
      // 同一结构键：对象换了才刷变量（store 的其它帧不会造新主题对象，不会每帧写一遍）
      if (theme !== null && theme !== currentTheme) applyThemeToRoot(theme);
      currentTheme = theme;
      return;
    }
    if (theme !== null) applyThemeToRoot(theme);
    stopBinder();
    stage.innerHTML = theme === null ? renderOverlay(debug) : renderOverlayFor(theme, debug);
    stopBinder = createBinder(document, store).start();
    currentKey = nextKey;
    currentTheme = theme;
  }

  return {
    apply,
    key: () => currentKey,
    dispose: () => {
      stopBinder();
    },
  };
}

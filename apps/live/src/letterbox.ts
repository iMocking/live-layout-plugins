/**
 * T-1.3 · 窄视口等比缩放（letterbox）（DEC-4 / REQ-7 / docs/04 AC-A-08）
 *
 * 设计基准始终是 1920×1080 原生画布；视口更小时整体 `transform: scale()`，
 * **不重排**、不做第二种布局分支。只在 load/resize 事件里各算一次：
 * 没有常驻 RAF、没有定时器（REQ-8 / DEC-6 的「空闲不重绘」）。
 */
import { CANVAS } from "./geometry.ts";

/** 缩放系数：只缩不放（≥1 时保持 1:1，便于 B-1d 的像素对位） */
export function fitScale(viewportW: number, viewportH: number): number {
  if (!Number.isFinite(viewportW) || !Number.isFinite(viewportH)) return 1;
  const s = Math.min(viewportW / CANVAS.width, viewportH / CANVAS.height);
  return Math.min(Math.max(s, 0), 1);
}

export function applyLetterbox(stage: HTMLElement, win: Window & typeof globalThis): () => void {
  const sync = (): void => {
    const s = fitScale(win.innerWidth, win.innerHeight);
    stage.style.transform = `scale(${s})`;
    stage.dataset["scale"] = String(s);
  };
  sync();
  win.addEventListener("resize", sync);
  return () => win.removeEventListener("resize", sync);
}

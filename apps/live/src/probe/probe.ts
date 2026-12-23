/**
 * B-1 alpha 探针（docs/04 B-1 步骤②；A-1 / A-2 / A-3 的决定性实测载体）
 *
 * 这是观众可见层入口的**独立探针路由** `/probe.html`（dev 无构建可开；build 后同目录可静态托管）：
 * - `html, body { background: transparent }` + 粗「红」边框 —— 红取自探针专用令牌
 *   `--lh-color-probe-border`（REQ-4 色值单一来源，不写色值字面量；见 probe.css）。
 *   它刻意不挂 HUD 语义色：皮肤/主题覆写 `alert`、`primary` 时，校准边框与刻度必须原地不动。
 * - 四角各切出一个**不填充**的缺口：B-1b/B-1c 用缺口看下层源是否真的透出来。
 * - 边框内侧带像素刻度尺（每 24px 一小格、大格带坐标数字）+ 中心十字 + 视口读数：
 *   B-1d 要求回填「偏差像素估计」，直接在尺上读，不需要再量截图。
 * - 探针**故意不做 letterbox 缩放**：铺满时必须是页面像素 1:1 的原生画布，
 *   否则 B-1d 测到的会是自家缩放。视口读数暴露 innerWidth/innerHeight 供核对。
 * - 零网络、零数据、零动画（与主页同纪律）。
 */
import { TOKENS } from "@soforge/live-layout-shared";
import { CANVAS, CENTER, INSET, SAFE, fmt } from "@soforge/live-layout-stage/geometry.ts";

/** 边框厚度 = 线宽顶档 × 2；角缺口边长 = 安全区横向内缩的 5/3（160，肉眼可读且留足透明区） */
export const BAR = TOKENS.lineWidth.frame * 2;
export const NOTCH = (INSET.x * 5) / 3;

const W = CANVAS.width;
const H = CANVAS.height;
const MINOR = 24;
const MAJOR_X = 96;
const MAJOR_Y = 72;

function borderBars(): string {
  return [
    `    <rect class="lh-probe-bar" x="${fmt(NOTCH)}" y="0" width="${fmt(W - NOTCH * 2)}" height="${fmt(BAR)}" />`,
    `    <rect class="lh-probe-bar" x="${fmt(NOTCH)}" y="${fmt(H - BAR)}" width="${fmt(W - NOTCH * 2)}" height="${fmt(BAR)}" />`,
    `    <rect class="lh-probe-bar" x="0" y="${fmt(NOTCH)}" width="${fmt(BAR)}" height="${fmt(H - NOTCH * 2)}" />`,
    `    <rect class="lh-probe-bar" x="${fmt(W - BAR)}" y="${fmt(NOTCH)}" width="${fmt(BAR)}" height="${fmt(H - NOTCH * 2)}" />`,
  ].join("\n");
}

function ruler(): string {
  const out: string[] = [];
  const inX = (v: number): boolean => v > NOTCH && v < W - NOTCH;
  const inY = (v: number): boolean => v > NOTCH && v < H - NOTCH;
  for (let x = 0; x <= W; x += MINOR) {
    if (!inX(x)) continue;
    const major = x % MAJOR_X === 0;
    const len = major ? TOKENS.radius.lg : TOKENS.radius.sm;
    out.push(
      `    <line class="lh-probe-tick${major ? " lh-probe-tick-major" : ""}" x1="${fmt(x)}" y1="${fmt(BAR)}" x2="${fmt(x)}" y2="${fmt(BAR + len)}" />`,
      `    <line class="lh-probe-tick${major ? " lh-probe-tick-major" : ""}" x1="${fmt(x)}" y1="${fmt(H - BAR)}" x2="${fmt(x)}" y2="${fmt(H - BAR - len)}" />`,
    );
    if (major && x % (MAJOR_X * 2) === 0) {
      out.push(
        `    <text class="lh-probe-num" x="${fmt(x)}" y="${fmt(BAR + len + TOKENS.fontStep.xs)}">${fmt(x)}</text>`,
        `    <text class="lh-probe-num" x="${fmt(x)}" y="${fmt(H - BAR - len - (TOKENS.fontStep.xs + TOKENS.radius.lg))}">${fmt(x)}</text>`,
      );
    }
  }
  for (let y = 0; y <= H; y += MINOR) {
    if (!inY(y)) continue;
    const major = y % MAJOR_Y === 0;
    const len = major ? TOKENS.radius.lg : TOKENS.radius.sm;
    out.push(
      `    <line class="lh-probe-tick${major ? " lh-probe-tick-major" : ""}" x1="${fmt(BAR)}" y1="${fmt(y)}" x2="${fmt(BAR + len)}" y2="${fmt(y)}" />`,
      `    <line class="lh-probe-tick${major ? " lh-probe-tick-major" : ""}" x1="${fmt(W - BAR)}" y1="${fmt(y)}" x2="${fmt(W - BAR - len)}" y2="${fmt(y)}" />`,
    );
    if (major && y % (MAJOR_Y * 2) === 0 && y > 0 && y < H) {
      out.push(
        `    <text class="lh-probe-num" x="${fmt(BAR + len + TOKENS.radius.md)}" y="${fmt(y + 6)}">${fmt(y)}</text>`,
        `    <text class="lh-probe-num" x="${fmt(W - BAR - len - TOKENS.radius.md)}" y="${fmt(y + 6)}" text-anchor="end">${fmt(y)}</text>`,
      );
    }
  }
  return out.join("\n");
}

const BOTTOM_NOTE = H - SAFE.y - TOKENS.fontStep.md;

/** 安全区参考框（5% 内缩，B-1d 顺带核对）+ 中心十字 + 说明文字 */
function references(): string {
  const cross = TOKENS.fontStep.xs * 2;
  return [
    `    <rect class="lh-probe-safe" x="${fmt(SAFE.x)}" y="${fmt(SAFE.y)}" width="${fmt(SAFE.w)}" height="${fmt(SAFE.h)}" />`,
    `    <line class="lh-probe-cross" x1="${fmt(CENTER.x - cross)}" y1="${fmt(CENTER.y)}" x2="${fmt(CENTER.x + cross)}" y2="${fmt(CENTER.y)}" />`,
    `    <line class="lh-probe-cross" x1="${fmt(CENTER.x)}" y1="${fmt(CENTER.y - cross)}" x2="${fmt(CENTER.x)}" y2="${fmt(CENTER.y + cross)}" />`,
    `    <circle class="lh-probe-cross" cx="${fmt(CENTER.x)}" cy="${fmt(CENTER.y)}" r="${fmt(TOKENS.radius.sm)}" />`,
    `    <text class="lh-probe-note" x="${fmt(CENTER.x)}" y="${fmt(SAFE.y + TOKENS.fontStep.md)}">B-1 alpha 探针 · 画布 ${fmt(W)}×${fmt(H)} · 四角缺口必须透出下层</text>`,
    `    <text class="lh-probe-note" x="${fmt(CENTER.x)}" y="${fmt(BOTTOM_NOTE)}">虚线 = 安全区（5%）· 刻度 = 页面像素 · 缺口内不得有任何像素</text>`,
  ].join("\n");
}

export function probeSvg(): string {
  return [
    `  <svg class="lh-probe" data-layer="probe" data-notch="${fmt(NOTCH)}" data-bar="${fmt(BAR)}"`,
    `    viewBox="0 0 ${fmt(W)} ${fmt(H)}" width="${fmt(W)}" height="${fmt(H)}" aria-hidden="true" focusable="false">`,
    borderBars(),
    ruler(),
    references(),
    "  </svg>",
  ].join("\n");
}

/** 视口读数：resize 事件驱动重写（不是常驻循环）；B-1d 用它核对素材给页面的实际尺寸 */
export function probeReadout(win: Window & typeof globalThis): (el: HTMLElement) => () => void {
  return (el) => {
    const sync = (): void => {
      el.textContent = `视口 ${fmt(win.innerWidth)}×${fmt(win.innerHeight)} · 每格 ${MINOR}px`;
    };
    sync();
    win.addEventListener("resize", sync);
    return () => win.removeEventListener("resize", sync);
  };
}

export function mountProbe(doc: Document, win: Window & typeof globalThis): void {
  const stage = doc.getElementById("stage");
  if (!stage) return;
  stage.innerHTML =
    probeSvg() + '\n  <div class="lh-probe-status" data-layer="probe-status"></div>';
  const status = stage.querySelector(".lh-probe-status");
  if (status) probeReadout(win)(status as HTMLElement);
}

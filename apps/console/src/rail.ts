/**
 * 左栏徽标的外部状态（DEC-91：统一左栏归 console 外壳，脏项数与错误数归编辑器孤岛）。
 *
 * 单向广播：孤岛每次要刷导航时把 counts 推过来，React 侧经 useSyncExternalStore 读。
 * 不走 props —— 画徽标的 ConsoleLayout 在 Outlet 之上，孤岛挂载点在 Outlet 之下的 lazy 页里，
 * 两者没有父子关系；也不给孤岛留 DOM 钩子，那等于把导航又拆回两处实现。
 */
import type { SectionId } from "./legacy/editor/sections.ts";

export interface SectionBadge {
  readonly dirty: number;
  readonly errors: number;
}

export type RailBadges = Readonly<Partial<Record<SectionId, SectionBadge>>>;

let current: RailBadges = {};
const listeners = new Set<() => void>();

export function setRailBadges(next: RailBadges): void {
  current = next;
  for (const notify of [...listeners]) notify();
}

export function clearRailBadges(): void {
  setRailBadges({});
}

export function getRailBadges(): RailBadges {
  return current;
}

export function subscribeRailBadges(notify: () => void): () => void {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

/**
 * OpsPage：运营台孤岛。React 只渲染 .lh-ops#ops-root 容器，
 * useEffect 里动态挂载 legacy/ops/main.ts 导出的 mountOps(root)，卸载时收尾。
 */
import { useEffect, useRef } from "react";

export function Component() {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    void import("../legacy/ops/main.ts").then((mod) => {
      if (cancelled) return;
      stop = mod.mountOps(root);
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);
  return <div className="lh-ops" id="ops-root" data-lh-surface="ops" ref={rootRef}></div>;
}

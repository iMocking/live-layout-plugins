/**
 * PreviewPage：主题预览孤岛（/preview 在布局外，1920×1080 整屏舞台）。
 * React 只渲染 #stage 容器，useEffect 里动态挂载 legacy/preview/main.ts 导出的 mountPreview()。
 */
import { useEffect } from "react";

export function Component() {
  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | null = null;
    void import("../legacy/preview/main.ts").then((mod) => {
      if (cancelled) return;
      stop = mod.mountPreview();
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);
  return <div id="stage" data-layer="stage" data-viewbox="0 0 1920 1080"></div>;
}

/**
 * EditorPage：主题编辑器孤岛。React 只渲染来自 editor-shell.html?raw 的容器标记，
 * useEffect 里动态挂载 legacy/editor/main.ts 导出的 mountEditor()，卸载时收尾。
 */
import { useEffect } from "react";
import editorShell from "../shell/editor-shell.html?raw";

export function Component() {
  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | null = null;
    void import("../legacy/editor/main.ts").then((mod) => {
      if (cancelled) return;
      stop = mod.mountEditor();
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);
  return <div className="lh-console-editor" dangerouslySetInnerHTML={{ __html: editorShell }} />;
}

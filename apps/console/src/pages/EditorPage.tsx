/**
 * EditorPage：主题编辑器孤岛。React 只渲染来自 editor-shell.html?raw 的容器标记，
 * useEffect 里动态挂载 legacy/editor/main.ts 导出的 mountEditor()，卸载时收尾。
 *
 * DEC-91 起分区归路由（`#/editor/<section>`）：URL 是权威，孤岛不再自绘左栏。
 * 挂载只做一次（撤销栈在闭包里，重挂即丢历史），路由变化经 handle.setSection 推进去，
 * 孤岛内部的跳组再经 onSection 回灌 URL。
 */
import { useEffect, useRef } from "react";
import { useNavigate, useParams } from "react-router";
import editorShell from "../shell/editor-shell.html?raw";
import { DEFAULT_SECTION, isSectionId, type SectionId } from "../legacy/editor/sections.ts";
import type { EditorHandle } from "../legacy/editor/main.ts";

export function Component() {
  const params = useParams();
  const navigate = useNavigate();
  const handleRef = useRef<EditorHandle | null>(null);
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const sectionRef = useRef<SectionId>(
    isSectionId(params.section) ? params.section : DEFAULT_SECTION,
  );
  sectionRef.current = isSectionId(params.section) ? params.section : DEFAULT_SECTION;

  useEffect(() => {
    let cancelled = false;
    let handle: EditorHandle | null = null;
    void import("../legacy/editor/main.ts").then((mod) => {
      if (cancelled) return;
      handle = mod.mountEditor({
        externalNav: true,
        section: sectionRef.current,
        onSection: (sec) => navigateRef.current(`/editor/${String(sec)}`, { replace: true }),
      });
      handleRef.current = handle;
    });
    return () => {
      cancelled = true;
      handle?.stop();
      handleRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!isSectionId(params.section)) {
      navigateRef.current(`/editor/${DEFAULT_SECTION}`, { replace: true });
      return;
    }
    handleRef.current?.setSection(params.section);
  }, [params.section]);

  return <div className="lh-console-editor" dangerouslySetInnerHTML={{ __html: editorShell }} />;
}

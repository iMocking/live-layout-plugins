/**
 * OpsPage：运营台孤岛。React 只渲染 .lh-ops#ops-root 容器，
 * useEffect 里动态挂载 legacy/ops/main.ts 导出的 mountOps(root, page)，卸载时收尾。
 *
 * DEC-93 起十块分区各成一页（`#/ops/<page>`）：与 editor 同一处理——挂载只做一次，
 * 那条连接与三份面板的编辑态都在孤岛闭包里，换页经 handle.setPage 只切 `hidden`。
 * 非法的 `:page` 段回落到默认页地址（replace，不留一条打不开的历史）。
 */
import { useEffect, useRef } from "react";
import { useNavigate, useParams } from "react-router";
import { DEFAULT_OPS_PAGE, isOpsPageId, type OpsPageId } from "../legacy/ops/pages.ts";
import type { OpsHandle } from "../legacy/ops/main.ts";

export function Component() {
  const params = useParams();
  const navigate = useNavigate();
  const rootRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<OpsHandle | null>(null);
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const pageRef = useRef<OpsPageId>(isOpsPageId(params.page) ? params.page : DEFAULT_OPS_PAGE);
  pageRef.current = isOpsPageId(params.page) ? params.page : DEFAULT_OPS_PAGE;

  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    let cancelled = false;
    let handle: OpsHandle | null = null;
    void import("../legacy/ops/main.ts").then((mod) => {
      if (cancelled) return;
      handle = mod.mountOps(root, pageRef.current);
      handleRef.current = handle;
    });
    return () => {
      cancelled = true;
      handle?.stop();
      handleRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!isOpsPageId(params.page)) {
      navigateRef.current(`/ops/${DEFAULT_OPS_PAGE}`, { replace: true });
      return;
    }
    handleRef.current?.setPage(params.page);
  }, [params.page]);

  return <div className="lh-ops" id="ops-root" data-lh-surface="ops" ref={rootRef}></div>;
}

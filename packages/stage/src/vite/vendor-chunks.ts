/**
 * vendor manualChunks 规则（docs/design/react-split-persistence.md §4.2，两份 vite 配置共用）。
 *
 * 按**包名**匹配，不写死路径前缀 / 版本号：从模块 id 的 `node_modules/` 段取包名，
 * 兼容 Windows 反斜杠与 POSIX 斜杠两种分隔。
 *
 * 现查（2026-12-23，命令 `npm view react-router@8.5.5 dependencies`）：
 *   react-router 8.5.5 → cookie-es ^3.1.1、@remix-run/route-pattern ^0.22.1。
 * 升级大版本后按 lock 现读复核并更新这里的两张表。
 */
export const REACT_PACKAGES: readonly string[] = Object.freeze(["react", "react-dom", "scheduler"]);
export const ROUTER_PACKAGES: readonly string[] = Object.freeze(["react-router", "cookie-es"]);
export const ROUTER_SCOPE = "@remix-run/";

/** 从模块 id 取 node_modules 包名；非 node_modules 模块返回 null */
function packageNameOf(id: string): string | null {
  const normalized = `/${id.split("\\").join("/")}`;
  const marker = "/node_modules/";
  const at = normalized.lastIndexOf(marker);
  if (at === -1) return null;
  const rest = normalized.slice(at + marker.length);
  const segments = rest.split("/");
  const first = segments[0];
  if (!first) return null;
  if (first.startsWith("@")) {
    const second = segments[1];
    return second ? `${first}/${second}` : null;
  }
  return first;
}

/**
 * Rollup `output.manualChunks` 回调形制：返回 chunk 名或 `undefined`（交回 Rollup 按引用图拆）。
 *
 * 1. node_modules 之外 → `undefined`；
 * 2. react / react-dom / scheduler → `vendor-react`；
 * 3. react-router / cookie-es / `@remix-run/*` → `vendor-router`；
 * 4. 其它 node_modules 包 → `vendor`（兜底不漏第三方）。
 */
export function vendorChunks(id: string): string | undefined {
  const name = packageNameOf(id);
  if (name === null) return undefined;
  if (REACT_PACKAGES.includes(name)) return "vendor-react";
  if (ROUTER_PACKAGES.includes(name) || name.startsWith(ROUTER_SCOPE)) return "vendor-router";
  return "vendor";
}

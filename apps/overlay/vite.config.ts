import { defineConfig } from "vite";
import { DEFAULT_PORTS, LOOPBACK_HOST } from "@live-layout/shared";

// base 构建期可配（REQ-30 / DEC-23）：npm run build:overlay -- --base=/overlay/ 或 OVERLAY_BASE=/overlay/
const base = process.env.OVERLAY_BASE ?? "/";

export default defineConfig({
  base,
  build: {
    // 产物集中到仓库根 dist/（2026-12-15 裁决：仅构建产物集中，不是 copy-and-run 交付包）。
    // 必须带 `/overlay` 这一段：emptyOutDir 会把 outDir 整个清空，写 `../../dist` 会让
    // 一次 build:overlay 连带删掉 dist/gateway —— 两个应用互删产物。
    outDir: "../../dist/overlay",
    emptyOutDir: true,
    target: "es2023",
    sourcemap: false,
    rollupOptions: {
      // 三入口（docs/04 B-1 步骤② / T-2.1 / DEC-44）：index.html = 观众可见层主页；
      // probe.html = alpha 探针（/probe.html，dev server 无需构建即可开，build 后进 dist/overlay/probe.html）；
      // ops.html = 本机层运营视图（第三枚**实体入口**，不是主页的查询参数开关，也不新开端口）。
      // 探针与 ops 都按「物理分离」而非「参数分流」：与 DEC-2 同纪律——靠入口分离防「参数填错」，
      // 也让上屏产物在结构上就不可能带进本机层 DOM（分区判据见 apps/overlay/test/ops-entry.test.mjs）。
      input: { index: "index.html", probe: "probe.html", ops: "ops.html" },
    },
  },
  // 只绑环回地址：浏览器源填的本机 http 地址（docs/02 §1，A-2）
  server: {
    host: LOOPBACK_HOST,
    port: DEFAULT_PORTS.devServer,
    strictPort: true,
  },
  preview: {
    host: LOOPBACK_HOST,
    port: DEFAULT_PORTS.devServer,
  },
});

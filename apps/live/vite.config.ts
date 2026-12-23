import { defineConfig, type Plugin } from "vite";
import { DEFAULT_PORTS, LOOPBACK_HOST } from "@soforge/live-layout-shared";
import { gatewayInjection } from "@soforge/live-layout-stage/vite/gateway-inject.ts";

// base 构建期可配（REQ-30 / DEC-23）：npm run build:overlay -- --base=/overlay/ 或 OVERLAY_BASE=/overlay/
const base = process.env.OVERLAY_BASE ?? "/";

/**
 * 网关端点注入位（第三棒裁决：由 vite 写注入位，运行时代码不写死端口）。
 * `transformIndexHtml` 同一条钩子覆盖 dev 响应与 build 产物，所以两条路拿到的是**同一形制**的
 * 一行 `<script>`；值随**当时的构建环境** `LH_GATEWAY_PORT`，端口本身取自 packages/shared/ports.ts。
 * 覆盖通道只在 dev 侧自动接上：`--gateway-port` 由 scripts/dev.mjs 转成该环境变量，而
 * `npm run build:overlay` 不带它——静态托管要指向别的端口，得在构建时显式给 env，否则注入的是默认值
 * （两侧通道是否分叉由 packages/stage/test/gateway-inject.test.mjs 按现状锁住；形制与优先级见
 *  packages/stage/src/vite/gateway-inject.ts）。
 * 注入的是**默认值**：`resolveGatewayUrl` 里查询参数 `?gw=` 压过它，运维手写不会被静默忽略。
 */
const gateway = gatewayInjection(process.env);

/** 注入锚：每个入口都把 `<head>` 写成独立一行；找不到锚就抛，让构建点名而不是静默少注入 */
const HEAD_ANCHOR = "<head>";

/**
 * 钩子返回**字符串**（自己按锚点插一行），不用 vite 的 tag 描述符：实测 vite 7.3.8 走
 * `injectTo: "head-prepend"` 时会把注入串在锚点处展开成 `<<script>…></<script>…>>`，
 * 产物 HTML 的结构直接被破坏（一次构建就能看出来，但没人想在产物里读到它）。
 * 自插的代价是锚点形制成了判据的一部分 —— 由 packages/stage/test/gateway-inject.test.mjs 锁住。
 */
function injectGatewayEndpoint(): Plugin {
  return {
    name: "lh-gateway-endpoint",
    enforce: "pre",
    transformIndexHtml: (html: string) => {
      const at = html.indexOf(HEAD_ANCHOR);
      if (at === -1) {
        throw new Error(`lh-gateway-endpoint: 入口 HTML 里没有 ${HEAD_ANCHOR}，注入位无法落地`);
      }
      const insert = at + HEAD_ANCHOR.length;
      return `${html.slice(0, insert)}\n    ${gateway.tag}${html.slice(insert)}`;
    },
  };
}

export default defineConfig({
  base,
  plugins: [injectGatewayEndpoint()],
  build: {
    // 产物集中到仓库根 dist/（2026-12-15 裁决：仅构建产物集中，不是 copy-and-run 交付包）。
    // 必须带 `/overlay` 这一段：emptyOutDir 会把 outDir 整个清空，写 `../../dist` 会让
    // 一次 build:overlay 连带删掉 dist/gateway —— 两个应用互删产物。
    outDir: "../../dist/overlay",
    emptyOutDir: true,
    target: "es2023",
    sourcemap: false,
    rollupOptions: {
      // 五入口（docs/04 B-1 步骤② / T-2.1 / DEC-44 / DEC-61）：index.html = 观众可见层主页；
      // probe.html = alpha 探针（/probe.html，dev server 无需构建即可开，build 后进 dist/overlay/probe.html）；
      // ops.html = 本机层运营视图（第三枚**实体入口**，不是主页的查询参数开关，也不新开端口）；
      // preview.html = 主题实时预览（编辑器 iframe 与独立打开共用，只在本地渲染草稿）；
      // editor.html = 主题编辑器（可视化改主题并经网关 theme.save 保存广播）。
      // 探针 / ops / 预览 / 编辑器都按「物理分离」而非「参数分流」：与 DEC-2 同纪律——靠入口分离
      // 防「参数填错」，也让上屏产物在结构上就不可能带进本机层与编辑器 DOM（分区判据见
      // apps/live/test/ops-entry.test.mjs 与 test/bundle-purity.test.mjs 的产物引用图分组）。
      input: {
        index: "index.html",
        probe: "probe.html",
        ops: "ops.html",
        preview: "preview.html",
        editor: "editor.html",
      },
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

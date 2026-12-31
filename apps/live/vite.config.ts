import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { DEFAULT_PORTS, LOOPBACK_HOST } from "@soforge/live-layout-shared";
import { gatewayInjection } from "@soforge/live-layout-stage/vite/gateway-inject.ts";
import { vendorChunks } from "@soforge/live-layout-stage/vite/vendor-chunks.ts";

// base 构建期可配（REQ-30 / DEC-23）：npm run build:live -- --base=/overlay/ 或 OVERLAY_BASE=/overlay/
const base = process.env.OVERLAY_BASE ?? "/";

/**
 * 网关端点注入位（第三棒裁决：由 vite 写注入位，运行时代码不写死端口）。
 * `transformIndexHtml` 同一条钩子覆盖 dev 响应与 build 产物，所以两条路拿到的是**同一形制**的
 * 一行 `<script>`；值随**当时的构建环境** `LH_GATEWAY_PORT`，端口本身取自 packages/shared/src/ports.ts。
 * 覆盖通道只在 dev 侧自动接上：`--gateway-port` 由 Go 启动器 `cmd/lh-dev` 转成该环境变量（键名单源
 * `internal/contract.GatewayPortEnv`），而
 * `npm run build:live` 不带它——静态托管要指向别的端口，得在构建时显式给 env，否则注入的是默认值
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

/**
 * 观众可见层不消费落库 / 凭据控制帧：`storage.save` 只由 ops/editor 发出，`storage.state` 只单播给
 * 发过 hello 的 ops/editor 连接（DEC-88）；`secrets.set` 只由 ops 发出，`secrets.state` 只回给发起方
 * 与握手过的 ops 连接且永不含原文（DEC-95 卡 A）。overlay 连接这四型一概收不到。共享的
 * `CONTROL_TYPES` 为线协议加入它们后会被 `classifyEnvelope` 带进 live 自有面（minify 只吃掉换行与
 * 缩进，字面量本身原样进 bundle）：DEC-88 / DEC-95 落这四枚时实测连逗号 73 字节，那时自有面上限还是
 * 40,960、余量 292 字节，于是这里在 live 构建时把两组帧名从共享编译产物的事件表里剔掉。
 *
 * **同一个条件句在 DEC-92 那两枚上已经发生了**（DEC-117 把 `config.save` / `config.state` 收进型集，
 * 目的就是让浏览器放行 Go 网关的写盘回执），现读而非推测：live 自有面 `index-*.js` 31,325 → 31,354
 * 字节（+29 = 字面 `"config.save","config.state"` 连两枚逗号），共享 chunk `geometry-*.js` 9,983 字节
 * 不变，自有面合计 41,308 → 41,337。上限自 DEC-103 起是 49,152（`test/bundle-purity.test.mjs` 的
 * `ON_AIR_LIMIT`，40,960 是它之前的数，别再用），单批涨幅臂是 `ON_AIR_BASELINE 41,099 + ON_AIR_GROWTH
 * 4,096` ⇒ 这 29 字节不必进剔除名单：下面两组 needle 守的是它们各自那一批的基线，多剔一组只多一处与
 * `packages/shared/dist` 排版形制的硬耦合，而 overlay 连接本来就收不到这两型（Go 侧按 ops / editor
 * 视图档补发、保存回执只单播发起方），剔与不剔都不改变上屏行为。
 *
 * 每一组 needle 都是**必需**的：找不到预期字面就报错，避免共享产物形制变化后静默把某一组带回 live 产物。
 */
function excludeOpsOnlyControlFrames(): Plugin {
  const NEEDLES = [
    '"storage.save",\n    "storage.state",\n',
    '"secrets.set",\n    "secrets.state",\n',
  ];
  return {
    name: "lh-live-exclude-ops-control-frames",
    enforce: "pre",
    transform(code, id) {
      const normalized = id.split("\\").join("/");
      if (!normalized.endsWith("/packages/shared/dist/events.js")) return null;
      let stripped = code;
      for (const needle of NEEDLES) {
        const at = stripped.indexOf(needle);
        if (at === -1) {
          throw new Error(
            `lh-live-exclude-ops-control-frames: shared events.js 未找到 ops 专用控制帧字面 ${needle.slice(0, 14)}`,
          );
        }
        stripped = stripped.slice(0, at) + stripped.slice(at + needle.length);
      }
      return { code: stripped, map: null };
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), excludeOpsOnlyControlFrames(), injectGatewayEndpoint()],
  build: {
    // 产物集中到仓库根 dist/（2026-12-15 裁决：仅构建产物集中，不是 copy-and-run 交付包）。
    // DEC-81/82 起 live 产物落 dist/live（budget 闸门见 test/bundle-purity.test.mjs）。
    // 必须带 `/live` 这一段：emptyOutDir 会把 outDir 整个清空，写 `../../dist` 会让
    // 一次 build:live 连带删掉 dist/gateway —— 两个应用互删产物。
    outDir: "../../dist/live",
    emptyOutDir: true,
    target: "es2023",
    sourcemap: false,
    rollupOptions: {
      // 两入口（DEC-81/82 / DEC-83）：index.html = 观众可见层（React 壳只包 #stage 容器）；
      // probe.html = alpha 探针（/probe.html，纯 TS 无 React，入口 chunk < 4096）。
      // ops / preview / editor 的 live 入口已从 live 产物收走，待 console-react 批迁到 apps/console；
      // 分区按「物理分离」而非「参数分流」（DEC-2），live 产物不得带 router / console 字面。
      input: {
        index: "index.html",
        probe: "probe.html",
      },
      output: {
        // DEC-83：第三方运行时按包名归入 vendor-*（规则单源在 packages/stage/src/vite/vendor-chunks.ts）；
        // live 只会有 vendor-react（若出现 vendor-router 说明 live 引了路由器 → 红，见 bundle-purity 前哨）。
        manualChunks: vendorChunks,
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

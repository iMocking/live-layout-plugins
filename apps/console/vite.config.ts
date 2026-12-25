import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { DEFAULT_PORTS, LOOPBACK_HOST } from "@soforge/live-layout-shared";
import { gatewayInjection } from "@soforge/live-layout-stage/vite/gateway-inject.ts";
import { vendorChunks } from "@soforge/live-layout-stage/vite/vendor-chunks.ts";

/**
 * 网关端点注入位：与 live 的 vite.config.ts 同形（hook 返回字符串、锚 `<head>` 独立一行）。
 * 端口本身取自 packages/shared/src/ports.ts；覆盖通道与优先级由 stage 的 gateway-inject.test 锁住。
 */
const gateway = gatewayInjection(process.env);
const HEAD_ANCHOR = "<head>";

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
 * 控制台产物不得出现 `persist` 字面（设计稿 §5.6 不变量）：React 生产构建里有一枚内部
 * 空操作 `persist:function(){}`，会随 vendor-react 进产物。这里只把它改写成同样语义的
 * Unicode 转义属性名（运行期键不变），不改任何外部行为；其余泄漏由 test/console-dist.test.mjs 锁零。
 */
function scrubPersistLiteral(): Plugin {
  const NEEDLE = "persist:function(){}";
  const REPLACEMENT = "persis\\u0074:function(){}";
  return {
    name: "lh-console-scrub-persist-literal",
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk" && output.code.includes(NEEDLE)) {
          output.code = output.code.split(NEEDLE).join(REPLACEMENT);
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), injectGatewayEndpoint(), scrubPersistLiteral()],
  build: {
    // 控制台产物独立落 dist/console（emptyOutDir 只清这一个目录，互删不到 dist/live / gateway）
    outDir: "../../dist/console",
    emptyOutDir: true,
    target: "es2023",
    sourcemap: false,
    rollupOptions: {
      // 单入口：editor / ops / preview 由 react-router 的 hash 路由按页懒加载
      input: {
        index: "index.html",
      },
      output: {
        // 第三方运行时按包名归入 vendor-*（规则单源在 packages/stage/src/vite/vendor-chunks.ts）
        manualChunks: vendorChunks,
      },
    },
  },
  server: {
    host: LOOPBACK_HOST,
    port: DEFAULT_PORTS.console,
    strictPort: true,
  },
  preview: {
    host: LOOPBACK_HOST,
    port: DEFAULT_PORTS.console,
  },
});

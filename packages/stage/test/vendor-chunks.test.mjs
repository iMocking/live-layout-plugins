/**
 * P1 · vendor manualChunks 规则（docs/design/react-split-persistence.md §4.2）
 *
 * 本步只锁定「按包名匹配」的纯规则：从模块 id 的 `node_modules/` 段取包名，
 * 兼容 Windows 反斜杠与 POSIX 斜杠，作用域包按 `@scope/pkg` 整名匹配。
 * 不接 vite 配置（P2 才挂 manualChunks）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REACT_PACKAGES,
  ROUTER_PACKAGES,
  ROUTER_SCOPE,
  vendorChunks,
} from "../src/vite/vendor-chunks.ts";

test("react / react-dom / scheduler → vendor-react（/ 与 \\ 两种路径）", () => {
  for (const pkg of ["react", "react-dom", "scheduler"]) {
    assert.equal(vendorChunks(`/repo/node_modules/${pkg}/index.js`), "vendor-react", pkg);
    assert.equal(
      vendorChunks(`C:\\repo\\node_modules\\${pkg}\\index.js`),
      "vendor-react",
      `${pkg} (Windows)`,
    );
  }
  assert.deepEqual([...REACT_PACKAGES], ["react", "react-dom", "scheduler"]);
});

test("react-router / cookie-es / @remix-run/* → vendor-router（/ 与 \\ 两种路径）", () => {
  for (const pkg of ["react-router", "cookie-es"]) {
    assert.equal(vendorChunks(`/repo/node_modules/${pkg}/dist/index.js`), "vendor-router", pkg);
    assert.equal(
      vendorChunks(`C:\\repo\\node_modules\\${pkg}\\dist\\index.js`),
      "vendor-router",
      `${pkg} (Windows)`,
    );
  }
  assert.equal(ROUTER_SCOPE, "@remix-run/");
  assert.equal(
    vendorChunks("/repo/node_modules/@remix-run/route-pattern/dist/index.js"),
    "vendor-router",
  );
  assert.equal(
    vendorChunks("C:\\repo\\node_modules\\@remix-run\\route-pattern\\dist\\index.js"),
    "vendor-router",
  );
  assert.deepEqual([...ROUTER_PACKAGES], ["react-router", "cookie-es"]);
});

test("其它 node_modules 包 → vendor（含作用域包）", () => {
  for (const sample of [
    "/repo/node_modules/lodash/lodash.js",
    "/repo/node_modules/vite/dist/node/index.js",
    "C:\\repo\\node_modules\\lodash\\lodash.js",
    "/repo/node_modules/@scope/pkg/dist/index.js",
    "C:\\repo\\node_modules\\@scope\\pkg\\dist\\index.js",
  ]) {
    assert.equal(vendorChunks(sample), "vendor", sample);
  }
});

test("嵌套 / pnpm 布局取最后一个 node_modules 段后的包名", () => {
  assert.equal(
    vendorChunks("/repo/node_modules/.pnpm/react@18.2.0/node_modules/react/index.js"),
    "vendor-react",
  );
  assert.equal(
    vendorChunks("/repo/node_modules/a/node_modules/react-dom/index.js"),
    "vendor-react",
  );
  assert.equal(
    vendorChunks(
      "C:\\repo\\node_modules\\.pnpm\\react-router@8.5.5\\node_modules\\react-router\\index.js",
    ),
    "vendor-router",
  );
});

test("非 node_modules 模块 → undefined（不参与第三方分包）", () => {
  for (const sample of [
    "D:/repo/packages/stage/src/geometry.ts",
    "/repo/apps/live/src/main.ts",
    "C:\\repo\\apps\\live\\src\\main.ts",
    "repo/packages/stage/src/index.ts",
    "/repo/node_modules-copy/react/index.js",
  ]) {
    assert.equal(vendorChunks(sample), undefined, sample);
  }
});

test("反例：未匹配的包名不得落进 vendor-react（前缀/子串匹配是错的）", () => {
  for (const sample of [
    "/repo/node_modules/react-dom-client/index.js",
    "/repo/node_modules/react-router/index.js",
    "/repo/node_modules/preact/index.js",
    "/repo/node_modules/@scope/react/index.js",
    "/repo/node_modules/my-react/index.js",
    "C:\\repo\\node_modules\\react-is\\index.js",
  ]) {
    const chunk = vendorChunks(sample);
    assert.notEqual(chunk, "vendor-react", `${sample} 不得误归 vendor-react`);
  }
  assert.equal(vendorChunks("/repo/node_modules/react-router/index.js"), "vendor-router");
  assert.equal(vendorChunks("/repo/node_modules/react-is/index.js"), "vendor");
});

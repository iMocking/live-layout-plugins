/**
 * P2 · live React 壳与字符串拼装层的共存边界（docs/design/react-split-persistence.md §3.3）
 *
 * 判据只读源文本：React 只到 `#stage` 容器节点为止 —— props 常量、无 children、无 StrictMode；
 * 字符串层仍由 `StageRenderer` 往 `#stage` 写 `innerHTML` 并持有子树（compose / hud / frame /
 * classic 零改动）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../../../apps/live/src/main.tsx", import.meta.url));
const STAGE = fileURLToPath(new URL("../src/theme/stage.ts", import.meta.url));

function stripJsComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

test("live React 壳只渲染 #stage 容器：属性逐字、自闭合无 children、代码里无 StrictMode", () => {
  const code = stripJsComments(readFileSync(MAIN, "utf8"));
  const jsx =
    /<div id="stage" data-layer="stage" data-viewbox="0 0 1920 1080" ref=\{stageRef\} \/>/;
  assert.match(code, jsx, "OnAirStage 的 #stage 容器 JSX 不再逐字自闭合（不得带 children）");
  assert.equal(
    /\bStrictMode\b/.test(code),
    false,
    "代码里出现 StrictMode：client.start() 非幂等，dev 双调用会起两条 WS",
  );
  // 字符串层仍归 StageRenderer：innerHTML 赋值还在 stage.ts，没被搬进 React
  const stageCode = stripJsComments(readFileSync(STAGE, "utf8"));
  assert.ok(
    stageCode.includes("stage.innerHTML ="),
    "stage.ts 不再往 #stage 写 innerHTML —— 字符串拼装层的所有权被动了",
  );
  // 反例臂：给夹具加 children 后同一谓词必须不命中
  const withChild = code.replace(
    jsx,
    '<div id="stage" data-layer="stage" data-viewbox="0 0 1920 1080" ref={stageRef}>x</div>',
  );
  assert.equal(jsx.test(withChild), false, "自闭合谓词恒真：带 children 的夹具仍命中");
});

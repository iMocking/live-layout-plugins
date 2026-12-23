import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PORTS,
  LOOPBACK_HOST,
  consoleUrl,
  devServerUrl,
  gatewayWsUrl,
} from "../dist/index.js";

test("端口表冻结且含 console（DEC-44 修订：console 5174）", () => {
  assert.equal(Object.isFrozen(DEFAULT_PORTS), true);
  assert.deepEqual({ ...DEFAULT_PORTS }, { gateway: 5310, devServer: 5173, console: 5174 });
});

test("consoleUrl 默认与自定义端口走同一条环回拼法", () => {
  assert.equal(consoleUrl(), `http://${LOOPBACK_HOST}:5174`);
  assert.equal(consoleUrl(9), `http://${LOOPBACK_HOST}:9`);
  assert.equal(gatewayWsUrl(), `ws://${LOOPBACK_HOST}:5310`);
  assert.equal(devServerUrl(), `http://${LOOPBACK_HOST}:5173`);
});

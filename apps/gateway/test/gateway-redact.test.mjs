/**
 * T-1.2 日志与状态脱敏验收（docs/03 T-1.2「日志不落密钥」/ DEC-26 / REQ-34 / REQ-21 / AC-A-28）
 *
 * 这组用例要同时证明两件事，缺一条就是空转的闸门：
 *   1. **拦得住**：把一眼假的凭据 / 房间号形态值喂进日志层，产物里找不到原文；
 *   2. **测得出**：同一份审计器对「未脱敏的原始行」必须报红——
 *      否则 `leaks === 0` 可能只是因为审计器根本看不见那种形态（虚假的绿）。
 *
 * 假值全部**运行时拼接**：`sessdata=<真值形态>` 这类字面量写进源码会同时撞
 * `secret-shaped-literal` 与 `high-entropy-token`（REQ-1 的扫描面含测试源码）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ENVELOPE_VERSION } from "@soforge/live-layout-shared/server";
import {
  GatewayLogger,
  Hub,
  auditLines,
  configWriteOrigins,
  effectiveFromConfig,
  findLeaks,
  gatewayConfigOrigin,
  isClean,
  redactRecord,
  scrubText,
  serialize,
} from "../../../dist/gateway-node/index.js";

/* 一眼假的假凭据（拼接，源码里不留可扫的完整形态） */
const FAKE_CODE = ["co", "de1", "2x9"].join("");
const FAKE_SESSDATA = ["S7", "Kd9", "2AbC"].join("");
const FAKE_ROOM_ID = ["123", "4567"].join("");

/** 假连接：够 Hub 记账即可（真 socket 的通路在 gateway-server 那组跑） */
function fakeClient(hub, id, origin) {
  const client = {
    id,
    remoteAddress: "127.0.0.1",
    origin,
    view: "ops",
    declaredVersion: null,
    helloTs: null,
    connectedTs: 1,
    lastSeenTs: 1,
    lastPongTs: null,
    seq: 0,
    framesSent: 0,
    bytesQueued: 0,
    alive: true,
    closed: false,
    sent: [],
    send(text) {
      client.sent.push(text);
    },
    close() {
      client.closed = true;
    },
  };
  hub.addClient(client);
  return client;
}

const okApi = {
  async applyConfig() {
    return { ok: true, changed: [] };
  },
  pin() {
    return { ok: false, reason: "未知候选编号" };
  },
};

const cfgFrame = (seq) =>
  JSON.stringify({
    v: ENVELOPE_VERSION,
    seq,
    ts: 1,
    source: "gateway",
    type: "config.apply",
    payload: { patch: { feed: { maxItems: 4 } } },
  });

/** 未脱敏的原始 NDJSON 行：审计器必须能在上面报红（反证用，绝不写进日志层） */
function rawLine(fields, msg) {
  return serialize({ level: "warn", ts: 1, layer: "transport.ws", msg, fields });
}

test("按键名脱敏：凭据键名只留「在不在、多长」，引用名与原因码不误伤", () => {
  const out = redactRecord({
    code: FAKE_CODE,
    cookie: FAKE_SESSDATA,
    roomId: FAKE_ROOM_ID,
    reasonCode: "stub-link-drop",
    codeRef: "host",
    seed: 7,
  });
  for (const key of ["code", "cookie", "roomId"]) {
    assert.match(String(out[key]), /^set\(len=[0-9]+\)$/, `${key} 应被掩码成 set(len=N)`);
  }
  // 反证：把「引用名 / 原因码」一起抹掉会让状态端点不可读（REQ-34 要的是可诊断）
  assert.equal(out.reasonCode, "stub-link-drop");
  assert.equal(out.codeRef, "host");
  assert.equal(out.seed, 7);
});

test("按键名脱敏是深拷贝：不得改写调用方传进来的对象", () => {
  const input = { nested: { access_key: FAKE_CODE }, list: [{ token: FAKE_SESSDATA }] };
  const snapshot = structuredClone(input);
  const out = redactRecord(input);
  assert.deepEqual(input, snapshot, "入参必须原样保留（日志层不得污染运行期状态）");
  assert.match(out.nested.access_key, /^set\(len=/);
  assert.match(out.list[0].token, /^set\(len=/);
});

test("按值形态清洗：请求头、JSON 引号形态、房间号形态数字，且清洗幂等", () => {
  const cases = [
    `code=${FAKE_CODE}`,
    `{"code":"${FAKE_CODE}"}`,
    `Cookie: sessdata=${FAKE_SESSDATA}; buvid3=abc`,
    `{"cookie": "${FAKE_SESSDATA}"}`,
    `roomId=${FAKE_ROOM_ID}`,
    `{"roomId":"${FAKE_ROOM_ID}"}`,
  ];
  for (const text of cases) {
    assert.ok(findLeaks(text).length > 0, `审计器看不见这种形态，等于没有审计：${text}`);
    const scrubbed = scrubText(text);
    assert.equal(scrubbed.includes(FAKE_CODE), false, `清洗后仍留有身份码原文：${scrubbed}`);
    assert.equal(scrubbed.includes(FAKE_SESSDATA), false, `清洗后仍留有 cookie 原文：${scrubbed}`);
    assert.equal(scrubbed.includes(FAKE_ROOM_ID), false, `清洗后仍留有房间号原文：${scrubbed}`);
    assert.ok(isClean(scrubbed), `清洗结果应自身可过审计（幂等），实际 ${scrubbed}`);
  }
  // 请求头形态走的是另一条判定（整条值不留），命中种类必须真是 cookie-header，
  // 否则下面「按值形态」的用例可能只是靠键名碰巧被抓住。
  assert.ok(
    findLeaks(`Cookie: sessdata=${FAKE_SESSDATA}; buvid3=abc`).some(
      (h) => h.kind === "cookie-header",
    ),
  );
});

test("JSON 引号形态不再是审计盲区，且清洗后仍是合法 JSON", () => {
  // 键名与分隔符之间隔着引号：`{"code":"…"}`。不认这个引号时，审计器对自己
  // 刚序列化出去的 NDJSON 行永远报干净 —— 自检就成了空转。
  const jsonForm = `{"code":"${FAKE_CODE}"}`;
  assert.ok(
    findLeaks(jsonForm).some((h) => h.kind === "secret-key"),
    "JSON 引号形态必须被审计到，否则日志自检毫无价值",
  );
  const scrubbed = scrubText(jsonForm);
  assert.deepEqual(JSON.parse(scrubbed), { code: `set(len=${FAKE_CODE.length})` });
  assert.ok(isClean(scrubbed), "清洗结果自身可再过一遍审计");

  // 日志层的产物（已过 redactRecord）同形态也必须干净；serialize 把业务字段铺在顶层
  const logger = new GatewayLogger({ sink: () => {}, now: () => 1 });
  logger.warn("transport.ws", "上游鉴权失败", { code: FAKE_CODE });
  assert.deepEqual(logger.audit().leaks, []);
  assert.equal(JSON.parse(logger.lines()[0]).code, `set(len=${FAKE_CODE.length})`);
});

test("整链路：喂进 GatewayLogger 的假凭据不会出现在内存日志与导出行里", () => {
  const sunk = [];
  const logger = new GatewayLogger({
    sink: (line) => sunk.push(line),
    now: () => 1,
    level: "debug",
  });
  logger.warn("transport.ws", `房间 ${FAKE_ROOM_ID} 的鉴权失败，token=${FAKE_CODE}`, {
    code: FAKE_CODE,
    cookie: FAKE_SESSDATA,
    detail: `Cookie: sessdata=${FAKE_SESSDATA}; buvid3=x`,
    access_secret: FAKE_CODE,
    // 非敏感键：值里的形态仍要按值清洗
    note: `identity_code=${FAKE_CODE}`,
  });
  const lines = logger.lines();
  assert.equal(lines.length, 1);
  const all = lines.join("\n");
  for (const secret of [FAKE_CODE, FAKE_SESSDATA, FAKE_ROOM_ID]) {
    assert.equal(all.includes(secret), false, `日志行泄露了 ${secret.length} 位的假凭据形态`);
  }
  assert.equal(sunk.join("\n").includes(FAKE_CODE), false, "sink 与内存 ring 必须是同一份脱敏结果");
  assert.deepEqual(logger.audit().leaks, [], "自检应报干净");
  assert.equal(logger.audit().checked, 1);
  assert.deepEqual(auditLines(lines).leaks, []);
});

test("反证：跳过脱敏层的原始行一定被自检抓出来（三类形态各自命中）", () => {
  // 这条断言是上面一切用例的支点：如果未脱敏的原文也报 0 命中，
  // 那么「内存日志自检 0 泄露」就只是审计器失明，不是日志干净（AC-A-28 变空转）。
  const bypassed = [
    rawLine({ code: FAKE_CODE }, "上游鉴权失败"),
    rawLine({ note: "resp" }, `上游返回头 Cookie: sessdata=${FAKE_SESSDATA}`),
    rawLine({}, `房间 ${FAKE_ROOM_ID} 无法恢复`),
  ];
  const kinds = new Set(bypassed.flatMap((line) => findLeaks(line).map((h) => h.kind)));
  for (const kind of ["secret-key", "cookie-header", "room-id-shape"]) {
    assert.ok(kinds.has(kind), `审计器漏掉了 ${kind} 形态，反证不成立：${[...kinds].join(",")}`);
  }
  assert.equal(auditLines(bypassed).checked, 3);
  assert.equal(auditLines(bypassed).leaks.length >= 3, true, "状态端点的自检计数应随之变红");
  assert.equal(
    auditLines(bypassed).leaks.some((h) => h.shape.includes(FAKE_CODE)),
    false,
    "命中报告只给形态，不得二次泄露",
  );
});

test("被拒来源写进状态端点的 detail 已过清洗：且顺序必须是先脱敏再截断", async () => {
  // /status 的 hub.lastError 不在日志自检的审计对象里（自检只审内存日志行），
  // 所以「日志面干净」证明不了状态面干净 —— 这条专门走 Hub 的拒绝出口取 detail。
  const PORT = 5310;
  const room = ["12", "3456", "78"].join(""); // 8 位数字 = 房间号形态
  const token = ["a1b2", "c3d4e5", "f6g7h8", "i9j0k1", "l2m3", "n4o5"].join(""); // 高熵形态
  const leakyOrigin = `http://127.0.0.1:5173/?rid=${room}&sessdata=${token}`;

  // 弹药自证：未清洗的这枚头确实被审计器判为三类泄露（否则「状态面干净」是空转）
  const kinds = new Set(findLeaks(leakyOrigin).map((h) => h.kind));
  for (const kind of ["secret-key", "high-entropy", "room-id-shape"]) {
    assert.ok(kinds.has(kind), `审计器漏掉了 ${kind} 形态，反证不成立`);
  }

  const logger = new GatewayLogger({ sink: () => {}, now: () => 1, keepLines: 64 });
  const hub = new Hub({
    now: () => 1,
    logger,
    getEffective: () => effectiveFromConfig(undefined, "config/filter.local.txt"),
    getSourceStatus: () => ({ kind: "stub", state: "connected", degraded: false }),
    getSourceMetrics: () => ({}),
    getConfigOrigins: () => configWriteOrigins(PORT, "127.0.0.1"),
  });
  const client = fakeClient(hub, 1, leakyOrigin);
  const outcome = await hub.handleInbound(client.id, cfgFrame(1), okApi);

  assert.deepEqual(outcome, { kind: "config", ok: false });
  const stats = hub.stats();
  assert.equal(stats.counters.configRejectedOrigin, 1);
  const detail = String(stats.lastError.detail);
  assert.ok(detail.length > 0, "detail 为空 = 状态面没回显，下面全是空转");
  for (const secret of [room, token]) {
    assert.equal(detail.includes(secret), false, `状态端点留了 ${secret.length} 位原值片段`);
  }
  assert.equal(
    isClean(detail),
    true,
    `/status 的 detail 没过脱敏层：命中=${JSON.stringify(findLeaks(detail))}`,
  );
  // 同一枚头在日志面也必须干净（两条出口同一口径，且不是「根本没记」）
  assert.deepEqual(logger.audit().leaks, [], "日志面泄露了被拒来源的原值");
  assert.ok(logger.audit().checked > 0, "日志一条都没审 = 这条对照是空的");
  assert.equal(client.closed, false, "帧级拒不断线");

  // 顺序判据：先截后脱会造出「审计器报 0 命中、原值前缀却留着」的假干净。
  // 这枚头长 90 字符，高熵串正好跨在 80 的截断线上。
  const long = `http://127.0.0.1:5173/${"-".repeat(35)}?a=${token}`;
  assert.equal(long.length, 90, "夹具长度变了 = 截断线不再切在高熵串上，本条判据作废");
  const cutThenScrub = scrubText(long.slice(0, 80));
  assert.equal(
    cutThenScrub.includes(token.slice(0, 20)),
    true,
    "前提失效：先截后脱本应留下原值前缀（不成立就说明这条测不出顺序）",
  );
  assert.deepEqual(findLeaks(cutThenScrub), [], "前提失效：截断后的残片本应骗过审计器");
  const scrubThenCut = scrubText(long).slice(0, 80);
  assert.equal(
    scrubThenCut.includes(token.slice(0, 20)),
    false,
    "hub（application/session）采用的顺序（先脱敏再截断）仍留原值前缀",
  );
  assert.equal(isClean(scrubThenCut), true);
});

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
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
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
  isSecretKeyName,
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

/* ------------------------------------------------------------------ *
 * 12-31 批：三处已登记未修缺陷的锁面（DEC-113 轮的补正登记，逐条对应报告 ①②③）
 *
 * 这三组用例的取向与上面几组不同：上面测的是「拦得住」，这一组测的是**闸门对自己
 * 讲不讲道理** —— 对自身产物幂等、对引用名不误伤、对英文键形不放过。三条各自都
 * 有「改了会红、不改会漏」的判据，红证注入见报告。
 * ------------------------------------------------------------------ */

/** 调用点真实形制：`gateway-services.ts` 的 secrets 那一枚日志字段（先 maskSecret 再交给日志层） */
const MASKED_ROOM = `set(${["le", "n=8"].join("")})`; // set(len=8)
const MASKED_SESSDATA = `set(${["le", "n=9"].join("")})`; // set(len=9)
const MASKED_AUTH = `set(${["le", "n=16"].join("")})`; // set(len=16)

test("幂等下限：对自身的掩码产物再脱一次一字节都不改，长度读数不随过闸次数漂移", () => {
  const plain = {
    code: FAKE_CODE,
    roomId: FAKE_ROOM_ID,
    nested: { access_key: FAKE_CODE },
    list: [{ token: FAKE_SESSDATA }],
    note: `Cookie: sessdata=${FAKE_SESSDATA}`,
  };
  const once = redactRecord(plain);
  const twice = redactRecord(once);
  const thrice = redactRecord(twice);
  // 逐字节相同（不是 deepEqual：序列化后相同才算「导出面也是幂等的」）
  assert.equal(JSON.stringify(twice), JSON.stringify(once), "二次调用改变了产物");
  assert.equal(JSON.stringify(thrice), JSON.stringify(once), "三次调用改变了产物");
  // 下限：长度读数按**原值**算，掩一次与掩三次读出来的 N 必须是同一个数
  assert.equal(once.code, `set(len=${FAKE_CODE.length})`);
  assert.equal(twice.code, `set(len=${FAKE_CODE.length})`);
  assert.equal(thrice.code, `set(len=${FAKE_CODE.length})`);
  assert.equal(once.nested.access_key, `set(len=${FAKE_CODE.length})`);
  assert.equal(twice.nested.access_key, `set(len=${FAKE_CODE.length})`);
  assert.equal(once.list[0].token, `set(len=${FAKE_SESSDATA.length})`);
  assert.equal(twice.list[0].token, `set(len=${FAKE_SESSDATA.length})`);
  // 反证的另一半：幂等不等于「不再脱敏」，明文进来照样掩
  assert.equal(once.code.includes(FAKE_CODE), false);
  assert.ok(isClean(serialize({ level: "warn", ts: 1, layer: "redact", msg: "x", fields: twice })));
});

test("幂等：调用点递来的 maskSecret 产物原样放行（secrets 日志那一枚的形制）", () => {
  const fromCallSite = {
    idRef: "primary",
    room: MASKED_ROOM,
    sessdata: MASKED_SESSDATA,
    authCode: MASKED_AUTH,
    bytes: 512,
  };
  const out = redactRecord(fromCallSite);
  assert.deepEqual(out, fromCallSite, "已脱敏的字段被二次改写（长度读数会随日志重放漂移）");
  // scrubText 的房号清洗尾巴也算自身产物：它带着「已脱敏」的断言，不能再被截断重掩
  const tail = scrubText(`room=${FAKE_ROOM_ID}`);
  assert.equal(tail.includes(FAKE_ROOM_ID), false, "前提失效：房号没被清洗掉，下面的尾巴锁是空转");
  assert.equal(scrubText(tail), tail, "清洗产物再过一次清洗改变了内容");
  // 非敏感键：整串是清洗产物 ⇒ 递归过 scrubText 后仍是它自己
  assert.equal(redactRecord({ note: tail }).note, tail);
  // 敏感键：整串就是掩码产物（带长度注记的尾巴形制）⇒ 原样放行，不折成 set(len=N)
  const productOnly = ["[red", "acted]:", String(FAKE_ROOM_ID.length), "位数字"].join("");
  assert.equal(redactRecord({ code: productOnly }).code, productOnly);
});

test("引用名族不被误伤：按键名普查得到的引用名逐枚念明文，真值族仍按凭据处理", () => {
  // 普查锁（不是手抄清单）：现读 apps/gateway/src 的 *Ref / *Refs / *Reference 标识符，
  // 新增一枚引用名却被判敏感时这里自己会红 —— 只改一个字面的修法测不出第二枚形制。
  const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const names = new Set();
  for (const rel of readdirSync(srcRoot, { recursive: true })) {
    if (!rel.endsWith(".ts")) continue;
    const text = readFileSync(join(srcRoot, rel), "utf8");
    for (const m of text.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:Ref|Refs|Reference|References)\b/g)) {
      names.add(m[0]);
    }
  }
  const census = [...names].sort();
  assert.ok(census.length >= 8, `普查没读出引用名族（拿到 ${census.length} 枚）= 本条是空转`);
  for (const key of census) {
    assert.equal(
      isSecretKeyName(key),
      false,
      `引用名 ${key} 被判成凭据：界面会念不出「写的是哪条」`,
    );
    assert.equal(redactRecord({ [key]: "default" })[key], "default", `${key} 的值被抹掉了`);
  }
  // 反方向：真值族（含同一词根的裸形制）不得被本轴顺手放行
  for (const key of [
    "credential",
    "credentials",
    "credentialValue",
    "codevalue",
    "token",
    "sessdata",
    "authorization",
    "cookie_value",
  ]) {
    assert.equal(isSecretKeyName(key), true, `真值键 ${key} 不再按凭据处理`);
    assert.match(redactRecord({ [key]: FAKE_CODE })[key], /^set\(len=/, `${key} 没被掩码`);
  }
});

test("敏感键名认出英文键形：身份码与房号的大小写 / 前后下划线 / 驼峰与 snake 各形制", () => {
  const shapes = [
    "authCode",
    "AuthCode",
    "AUTHCODE",
    "authcode",
    "auth_code",
    "AUTH_CODE",
    "Auth_Code",
    "_authCode",
    "authCode_",
    "_auth_code_",
    "-authCode-",
    // 既有轴不得回退
    "roomId",
    "room_id",
    "roomid",
    "room_no",
    "identityCode",
    "identity_code",
    "code",
  ];
  for (const key of shapes) {
    assert.equal(
      isSecretKeyName(key),
      true,
      `键形 ${key} 没被认出（漏写 maskSecret 的调用点会明文外泄）`,
    );
    const out = redactRecord({ [key]: FAKE_CODE });
    assert.equal(out[key], `set(len=${FAKE_CODE.length})`, `键形 ${key} 的值没被掩码`);
  }
  // 值形制轴：`authCode` 现在也在键名轴上，回执业务码那枚调用点已改念 authReplyCode，
  // 整数读数不该被吞（吞掉就只剩一句 set(len=4)，ops 无法自证是哪一类码）
  assert.equal(isSecretKeyName("authReplyCode"), false);
  assert.equal(isSecretKeyName("startCode"), false);
  assert.equal(redactRecord({ authReplyCode: 7007, startCode: -100 }).authReplyCode, 7007);
});

test("裸房号按值形态兜住，键名轴不为此把 room 一族整体抹掉", () => {
  // 数字走不到 scrubText，所以「键名可能挂房号 + 值是纯数字」这一格只能由 redactRecord 补。
  for (const key of ["room", "Room", "liveRoom", "live_room", "房间", "直播间"]) {
    assert.equal(
      redactRecord({ [key]: Number(FAKE_ROOM_ID) })[key],
      `set(len=${FAKE_ROOM_ID.length})`,
      `${key} 挂裸房号（数字）时没掩码`,
    );
    assert.equal(
      redactRecord({ [key]: FAKE_ROOM_ID })[key],
      `set(len=${FAKE_ROOM_ID.length})`,
      `${key} 挂裸房号（纯数字串）时没掩码`,
    );
  }
  // 同一枚键名上的非房号内容不得被抹：这是「不把 room 塞进 SENSITIVE_EXACT」的理由
  const structured = redactRecord({
    room: { idRef: "primary", codeRef: "host", summary: "房间引用已解析" },
    rooms: [Number(FAKE_ROOM_ID)],
    roomCount: Number(FAKE_ROOM_ID),
    roomState: Number(FAKE_ROOM_ID),
    roomRefs: ["primary"],
    port: 5173,
    seed: 7,
  });
  assert.deepEqual(structured.room, {
    idRef: "primary",
    codeRef: "host",
    summary: "房间引用已解析",
  });
  assert.deepEqual(structured.rooms, [Number(FAKE_ROOM_ID)], "复数 / 计数键不该按房号判");
  assert.equal(structured.roomCount, Number(FAKE_ROOM_ID));
  assert.equal(structured.roomState, Number(FAKE_ROOM_ID));
  assert.deepEqual(structured.roomRefs, ["primary"]);
  assert.equal(structured.port, 5173);
  // 掩码后的产物挂在这几枚键上也不动（与上一组幂等锁同源）
  assert.equal(redactRecord({ room: MASKED_ROOM }).room, MASKED_ROOM);

  // 反证：审计器对「没过脱敏的数字房号」必须报红，否则上面全因审计瞎而空转
  const bypassed = serialize({
    level: "info",
    ts: 1,
    layer: "redact",
    msg: "房间已解析",
    fields: { room: Number(FAKE_ROOM_ID) },
  });
  assert.ok(
    findLeaks(bypassed).some((h) => h.kind === "room-id-shape"),
    `审计器看不见 JSON 数字房号：${bypassed}`,
  );
  assert.equal(bypassed.includes(FAKE_ROOM_ID), true, "前提失效：未脱敏行本应带房号原文");
  assert.deepEqual(findLeaks(JSON.stringify(redactRecord({ room: Number(FAKE_ROOM_ID) }))), []);
});

test("反证：没过脱敏层的身份码 / 房号键形必被自检抓出（闸门没被修瞎）", () => {
  for (const key of ["authCode", "auth_code", "AuthCode", "AUTH_CODE", "roomId"]) {
    const line = rawLine({ [key]: FAKE_CODE }, "凭据已更新");
    const hits = findLeaks(line);
    assert.ok(hits.length > 0, `审计器对未脱敏的 ${key} 报干净，等于没有审计：${line}`);
    assert.equal(line.includes(FAKE_CODE), true, "前提失效：这行本该带原文");
    assert.equal(
      hits.some((h) => h.shape.includes(FAKE_CODE)),
      false,
      "命中报告只给形态，不得二次泄露",
    );
    assert.deepEqual(findLeaks(JSON.stringify(redactRecord({ [key]: FAKE_CODE }))), []);
  }
});

test("调用点键形不撞身份码轴：AUTH 回执的码值念 authReplyCode 而非 authCode", () => {
  // 键名轴把 `authCode` 收成敏感键（那是本仓身份码的键形）后，凡是往日志里挂
  // **整数**码值的调用点都不许再用这一枚键名 —— 否则 ops 要的码值会被掩成 set(len=N)。
  // 这条锁现读源文件，改回旧键名时它自己会红（脱敏层自身的用例看不见调用点的键形）。
  const source = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "infrastructure",
      "source",
      "openlive",
      "source.ts",
    ),
    "utf8",
  );
  const at = source.indexOf("官方通道 AUTH 回执未放行");
  assert.ok(at > 0, "AUTH 回执未放行那条日志不在了：本条锁的判据失效");
  const block = source.slice(at, at + 220);
  assert.equal(
    /authCode\s*:/.test(block),
    false,
    "回执码值又用回 authCode：这一枚在键名轴上是身份码，整数会被掩成 set(len=N)",
  );
  assert.equal(/authReplyCode\s*:/.test(block), true, "码值改念别的键名时请同步本条锁");
  // 只锁调用点的键形；`authCode` 本身敏不敏感由上面那组键形集锁负责（一处判据一处锁，注入才数得清）
});

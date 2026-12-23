/**
 * T-0.4 配置 schema 与校验器（docs/02 §6 / REQ-11 / REQ-19 / REQ-27 / DEC-1 / DEC-22）
 *
 * 补上 docs/03 T-0.4 验收方法里此前**没有任何测试覆盖**的一条：
 *   「把非法字段值喂给校验器能得到**字段级错误名**」
 * （AC-A-03 同样要求「非法值报出字段名」）。
 *
 * 「字段级」的可判定含义，逐条断言：
 *   1. issues 非空，且每个 issue 都带点号路径（path），不是整坨报错；
 *   2. 报错的 path 恰好指名被违反的那个字段（不是根、也不是相邻字段）；
 *   3. code 是该约束的种类（type / const / enum / min / max / pattern /
 *      missing / unknown-key / out-of-safe-area / conflict），可直接给主播看；
 *   4. 合法配置返回 ok 且回填 value。
 *
 * 走 `@soforge/live-layout-shared/server` 入口：config.ts 是 Node 侧模块，不在浏览器入口上。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_GIFT_COIN,
  OVERLAY_CONFIG_FIELDS,
  exampleConfigDocument,
  exampleConfigObject,
  exampleSecretsDocument,
  overlayConfigJsonSchema,
  resolveDsn,
  validateOverlayConfig,
} from "../dist/server.js";

/** 每例都从「已知合法」的示例配置出发，只破坏一个位置，保证错误名可归因 */
function base() {
  return structuredClone(exampleConfigObject());
}

/** 单点破坏后断言：恰好一个 issue，且 path / code 如期望 */
function expectOne(mutate, path, code) {
  const raw = base();
  mutate(raw);
  const r = validateOverlayConfig(raw);
  assert.equal(r.ok, false, `${path} 的非法值必须被判失败`);
  assert.equal(r.value, undefined, "非法配置不得回填 value");
  assert.ok(r.issues.length >= 1, `${path} 必须给出至少一条字段级错误`);
  const hit = r.issues.filter((i) => i.path === path && i.code === code);
  assert.equal(hit.length, 1, `期望恰好一条 ${code} @ ${path}，实际 ${JSON.stringify(r.issues)}`);
  const issue = hit[0];
  assert.ok(issue.message && issue.message.length > 0, "错误名必须带可读说明");
  assert.ok(issue.expected, "错误名必须说明期望值/期望形态");
  assert.ok(issue.received, "错误名必须说明收到的形态");
  assert.ok(
    issue.message.includes(path) || issue.message.includes(path.split(".").pop()),
    `说明里要能定位到字段：${issue.message}`,
  );
  return issue;
}

test("合法示例配置通过校验并回填 value（字段表即单一来源）", () => {
  const r = validateOverlayConfig(base());
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.deepEqual(r.issues, []);
  assert.equal(r.value.thresholds.giftCoin, DEFAULT_GIFT_COIN);
  assert.equal(r.value.layout.canvas, "1920x1080");
  assert.equal(r.value.layout.safeInset, 0.05);
});

test("根不是对象：给出 (root) 的字段级错误而不是抛异常", () => {
  for (const raw of [null, undefined, 42, "nope", []]) {
    const r = validateOverlayConfig(raw);
    assert.equal(r.ok, false);
    assert.equal(r.issues[0].path, "(root)");
    assert.equal(r.issues[0].code, "type");
  }
});

test("缺字段：missing 错误名精确到叶子路径", () => {
  const r = validateOverlayConfig({ room: { idRef: "primary", codeRef: "host" } });
  assert.equal(r.ok, false);
  const missing = r.issues.filter((i) => i.code === "missing").map((i) => i.path);
  for (const key of Object.keys(OVERLAY_CONFIG_FIELDS)) {
    if (key === "room") continue;
    assert.ok(missing.includes(key), `缺少顶层字段 ${key} 必须被点名`);
  }

  const partial = base();
  delete partial.thresholds.giftCoin;
  expectOne((raw) => delete raw.thresholds.giftCoin, "thresholds.giftCoin", "missing");
  assert.ok(partial.thresholds, "删掉叶子键不该连带丢掉兄弟节点");
});

test("多余字段：unknown-key 精确到被写错的那个键", () => {
  expectOne((raw) => (raw.bogus = 1), "bogus", "unknown-key");
  expectOne(
    (raw) => (raw.transport.gatewayX = "ws://127.0.0.1:1"),
    "transport.gatewayX",
    "unknown-key",
  );
  // 示例文件的说明性键是白名单，不算多余
  const withDoc = base();
  withDoc._readme = "说明";
  withDoc._doc = { room: "说明" };
  assert.equal(validateOverlayConfig(withDoc).ok, true, "_readme/_doc 不得被判 unknown-key");
});

test("类型不对：type 错误名指向字段本身，不是一坨 JSON 文本", () => {
  expectOne((raw) => (raw.thresholds.giftCoin = "5000"), "thresholds.giftCoin", "type");
  expectOne((raw) => (raw.audio.enabled = "true"), "audio.enabled", "type");
  expectOne((raw) => (raw.audio.volume = "loud"), "audio.volume", "type");
  expectOne((raw) => (raw.room = "primary"), "room", "type");
  expectOne((raw) => (raw.filter.rules = 42), "filter.rules", "type");
  expectOne((raw) => (raw.source.enhancer = true), "source.enhancer", "type");
  expectOne((raw) => (raw.thresholds = 0), "thresholds", "type");
});

test("整数约束：小数被判 type，而不是被悄悄截断", () => {
  expectOne((raw) => (raw.thresholds.giftCoin = 1.5), "thresholds.giftCoin", "type");
  expectOne((raw) => (raw.feed.maxItems = 8.25), "feed.maxItems", "type");
  expectOne((raw) => (raw.source.seed = Number.NaN), "source.seed", "type");
  // 非整数的 number 对 number 字段是合法的
  const ok = base();
  ok.audio.volume = 0.35;
  assert.equal(validateOverlayConfig(ok).ok, true);
});

test("越界：min / max 各自给出自己的错误码", () => {
  expectOne((raw) => (raw.thresholds.giftCoin = 0), "thresholds.giftCoin", "min");
  expectOne((raw) => (raw.thresholds.giftCoin = -1), "thresholds.giftCoin", "min");
  expectOne((raw) => (raw.audio.volume = 1.5), "audio.volume", "max");
  expectOne((raw) => (raw.audio.volume = -0.1), "audio.volume", "min");
  expectOne((raw) => (raw.feed.opsBuffer = 5), "feed.opsBuffer", "min");
  expectOne((raw) => (raw.source.seed = -3), "source.seed", "min");
});

test("枚举：source.active 只接受 stub / open / enhancer", () => {
  const issue = expectOne((raw) => (raw.source.active = "bilibili"), "source.active", "enum");
  assert.equal(issue.expected, "stub | open | enhancer");
  assert.equal(issue.received, "string");
  for (const legal of ["stub", "open", "enhancer"]) {
    const raw = base();
    raw.source.active = legal;
    raw.source.enhancer = { enabled: legal === "enhancer", ackRisk: legal === "enhancer" };
    assert.equal(validateOverlayConfig(raw).ok, true, `${legal} 应是合法枚举值`);
  }
});

test("常量位：画布与安全区比例固定，改了就报 const", () => {
  expectOne((raw) => (raw.layout.canvas = "1280x720"), "layout.canvas", "const");
  expectOne((raw) => (raw.layout.canvas = "1920x960"), "layout.canvas", "const");
  expectOne((raw) => (raw.layout.safeInset = 0), "layout.safeInset", "const");
});

test("格式：房间标识必须写引用名，写成真值形态一律被 pattern 拒掉", () => {
  expectOne((raw) => (raw.room.idRef = "Primary Room"), "room.idRef", "pattern");
  expectOne((raw) => (raw.room.codeRef = "9fd0"), "room.codeRef", "pattern");
  // 传输端点只允许环回地址（REQ-21）
  expectOne(
    (raw) => (raw.transport.gateway = "wss://live.example.com/ws"),
    "transport.gateway",
    "pattern",
  );
  expectOne(
    (raw) => (raw.transport.devServer = "http://0.0.0.0:8080"),
    "transport.devServer",
    "pattern",
  );
});

test("槽位覆写：未知槽位名 / 未知坐标 / 越出安全区，错误名各就各位", () => {
  expectOne(
    (raw) => (raw.layout.slots = { hacker: { x: 1 } }),
    "layout.slots.hacker",
    "unknown-key",
  );
  expectOne(
    (raw) => (raw.layout.slots = { metrics: { top: 1 } }),
    "layout.slots.metrics.top",
    "unknown-key",
  );
  expectOne(
    (raw) => (raw.layout.slots = { metrics: { x: 12.5 } }),
    "layout.slots.metrics.x",
    "type",
  );
  expectOne((raw) => (raw.layout.slots = { metrics: { y: -2 } }), "layout.slots.metrics.y", "type");
  expectOne(
    (raw) => (raw.layout.slots = { metrics: { x: 5000 } }),
    "layout.slots.metrics",
    "out-of-safe-area",
  );
  // 合法覆写仍然通过，且 z 允许负数以外的整数
  const ok = base();
  ok.layout.slots = { metrics: { x: 200, w: 800 }, frame: { z: -1 } };
  assert.equal(
    validateOverlayConfig(ok).ok,
    true,
    JSON.stringify(validateOverlayConfig(ok).issues),
  );
});

test("跨字段约束：enhancer 双开关缺一不可，错误名落在 ackRisk 上", () => {
  const halfOn = base();
  halfOn.source.active = "enhancer";
  halfOn.source.enhancer = { enabled: true, ackRisk: false };
  const r = validateOverlayConfig(halfOn);
  assert.equal(r.ok, false, "只开 enabled 不开 ackRisk 必须被拒（DEC-11 摩擦设计）");
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0].code, "conflict");
  assert.equal(r.issues[0].path, "source.enhancer.ackRisk");

  const bothOn = base();
  bothOn.source.active = "enhancer";
  bothOn.source.enhancer = { enabled: true, ackRisk: true };
  assert.equal(validateOverlayConfig(bothOn).ok, true);

  // 选桩源时两个开关都是 false 才对，但即便开着也不该触发这条冲突
  const stubWithSwitches = base();
  stubWithSwitches.source.enhancer = { enabled: true, ackRisk: false };
  assert.equal(validateOverlayConfig(stubWithSwitches).ok, true);
});

test("多个非法值一次性全部报出，逐个可定位（不是只报第一个）", () => {
  const raw = base();
  raw.thresholds.giftCoin = "lots";
  raw.audio.volume = 42;
  raw.source.active = "bilibili";
  raw.room.idRef = "1 2 3";
  const r = validateOverlayConfig(raw);
  assert.equal(r.ok, false);
  const named = r.issues.map((i) => `${i.code}@${i.path}`).sort();
  assert.deepEqual(named, [
    "enum@source.active",
    "max@audio.volume",
    "pattern@room.idRef",
    "type@thresholds.giftCoin",
  ]);
  for (const issue of r.issues) {
    assert.match(issue.path, /^[A-Za-z_][A-Za-z0-9_.]*$/, `path 必须是字段路径：${issue.path}`);
  }
});

test("JSON Schema 与校验器同源：字段表的每个叶子都出现在 schema 里", () => {
  const schema = overlayConfigJsonSchema();
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...schema.required].sort(), Object.keys(OVERLAY_CONFIG_FIELDS).sort());
  for (const key of Object.keys(OVERLAY_CONFIG_FIELDS)) {
    assert.ok(schema.properties[key], `schema 缺少 ${key}`);
    assert.ok(schema.properties[key].description, `${key} 必须带说明`);
  }
  assert.deepEqual(
    [...schema.properties.source.properties.active.enum],
    ["stub", "open", "enhancer"],
  );
  assert.equal(schema.properties.thresholds.properties.giftCoin.minimum, 1);
  assert.equal(schema.properties.layout.properties.canvas.const, "1920x1080");
  assert.equal(schema.properties.transport.properties.gateway.pattern.includes("127"), true);
});

test("persist 跨字段：postgres 且 enabled 时 dsnRef 必填（persist-dsn-ref-missing）", () => {
  const raw = base();
  raw.persist.enabled = true;
  raw.persist.driver = "postgres";
  raw.persist.dsnRef = "";
  const r = validateOverlayConfig(raw);
  assert.equal(r.ok, false);
  assert.deepEqual(
    r.issues.map((i) => ({ path: i.path, code: i.code })),
    [{ path: "persist.dsnRef", code: "persist-dsn-ref-missing" }],
  );
  const withRef = base();
  withRef.persist.enabled = true;
  withRef.persist.driver = "postgres";
  withRef.persist.dsnRef = "events";
  assert.equal(validateOverlayConfig(withRef).ok, true);
  const sqlite = base();
  sqlite.persist.enabled = true;
  sqlite.persist.dsnRef = "";
  assert.equal(validateOverlayConfig(sqlite).ok, true, "sqlite 不需要 dsnRef");
});

test("resolveDsn 三态与 exampleSecretsDocument 的 databases 占位同源", () => {
  assert.deepEqual(resolveDsn(null, "events"), { state: "missing" });
  assert.deepEqual(resolveDsn({ databases: { events: { dsn: "" } } }, "events"), {
    state: "missing",
  });
  assert.deepEqual(resolveDsn({ databases: { events: { dsn: "  \t\n" } } }, "events"), {
    state: "missing",
  });
  assert.deepEqual(resolveDsn({ databases: { events: {} } }, "events"), { state: "missing" });
  assert.deepEqual(resolveDsn({ databases: { events: { dsn: 42 } } }, "events"), {
    state: "missing",
  });
  assert.deepEqual(resolveDsn({ databases: { events: { dsn: null } } }, "events"), {
    state: "missing",
  });
  assert.deepEqual(resolveDsn({ databases: { events: { dsn: "<postgres DSN>" } } }, "events"), {
    state: "placeholder",
  });
  assert.deepEqual(
    resolveDsn({ databases: { events: { dsn: "postgres://user@localhost:5432/db" } } }, "events"),
    { state: "present", dsn: "postgres://user@localhost:5432/db" },
  );
  const doc = exampleSecretsDocument();
  assert.deepEqual(Object.keys(doc), ["rooms", "codes", "credentials", "databases"]);
  assert.equal(doc.databases.events.dsn, "<postgres DSN>");
  assert.equal(exampleConfigDocument().secrets.databases.events.dsn, "<postgres DSN>");
});

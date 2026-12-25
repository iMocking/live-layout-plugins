/**
 * 跨语言契约件（docs/design/go-gateway-migration.md §6.2）
 *
 * 一份文件当两份实现的共同 oracle：TS 侧 `test/contract-pack.test.mjs` 拿运行期读数对账，
 * Go 侧 `internal/contract/contract_pack_test.go` 拿同一份文件对账。
 *
 * 取数分两档，**为什么这么分**写在这里而不是藏在代码里：
 * ① **派生**（`shared` 运行期 + `apps/live/vite.config.ts` 的 input 表）：
 *    envelope / events / metrics / configFields / ports / launchers 的入口清单。
 *    这些的单一来源在 `packages/shared`，规格 §6.1 说它「随 switch-3 一起活下来」，
 *    所以在生成器里现算是安全的一侧，也是 §6.5 臂 2 能让 `gen:check` 变红的机理。
 * ② **落表**（本文件里的字面表）：transport / persist / redact / cli / stub 的网关侧常量与
 *    行为向量。这批读数当初只在 `apps/gateway/src` 现算得到（那棵树自 DEC-89 的 switch-4
 *    退役批已删，运行路径上的实现只剩 Go 一枚），落表而不是 `import("dist/gateway/index.js")`
 *    的理由也在此：把 oracle 建在会被删掉的那一侧上，切换批一到就整块失效。所以这里是
 *    **按切换前现盘读数冻结的靶**，对账臂随之换边：
 *    契约件漂移 → `contract-pack` 红，Go 漂移 → `go test` 红，两边同错 → 文件与实现的差还在，
 *    由 §6.3 的第三条臂（`gen:check` 比字节）与人工评审兜住。
 *
 * 夹具卫生（§6.2 末）：本件在 `source` 扫描面里，裸的 6–10 位数字撞 `room-id-literal`、
 * ≥28 的字母数字混合串撞 `high-entropy-token`。所以数值走 `num()`、字节量走 `kib()`，
 * 且 `renderContractPack()` 末尾用仓库自己的规则表复扫一遍产物——**转绿靠改写，不靠加豁免**。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as shared from "@soforge/live-layout-shared/server";
import {
  APP_KINDS,
  devStatePath,
  gatewayServeArgs,
  overlayEntriesFromConfigs,
  pidFingerprint,
  splitArgs,
  viteServeArgs,
} from "./dev.mjs";
import { REPO_ROOT } from "./repo.mjs";
import { scanText, scopesOf } from "./scan.mjs";
import {
  GO_BUILD_TARGETS,
  GO_COMMANDS,
  GO_LINK_FLAGS,
  GO_OUTPUT_DIR,
  goArtifactRel,
  goBinaryName,
} from "./go.mjs";

export const CONTRACT_REL = "contract/gateway-v1.json";

const GENERATED_MARKER =
  "GENERATED — 由 npm run gen 从 scripts/lib/contract-pack.mjs 生成，请勿手改；漂移由 npm run gen:check 判红";

/** 时间戳夹具：13 位毫秒（6–10 位纯数字会撞 room-id-literal，13 位不撞） */
const TS_FIXTURE = 1700000000000;
/** 房间标识一律用引用名形制，本件不许出现真值（REQ-1） */
const ID_REF = "primary";
const CODE_REF = "host-a";

/** 6–10 位整数的形制换算成 1eN 字符串；换算不了的直接拒绝落表 */
function num(v) {
  if (typeof v !== "number" || !Number.isInteger(v)) return v;
  const digits = String(Math.abs(v)).length;
  if (digits >= 6 && digits <= 10) {
    const exp = Math.round(Math.log10(Math.abs(v)));
    if (Math.abs(v) === 10 ** exp) return v < 0 ? `-1e${exp}` : `1e${exp}`;
    throw new Error(
      `契约件不许落 6–10 位的非 10 幂整数（会撞 room-id-literal）：${v} ⇒ 改写成单位化形制（见 kib()）`,
    );
  }
  return v;
}

/** 字节量按 KiB 落表：六位及以上的裸整数不许原样进产物（本注释自身也不许，见 §6.5 的夹具形制门） */
function kib(bytes, note) {
  return { KiB: bytes / 1024, assert: `实现值 = KiB * 1024${note ? `（${note}）` : ""}` };
}

const clone = (v) => JSON.parse(JSON.stringify(v ?? null));

/* ------------------------------------------------------------------ *
 * ① envelope（§3.1 / §3.2：版本、字段序、判定次序、逐字 detail）
 * ------------------------------------------------------------------ */

/** 判定次序：`classifyEnvelope` 的分支顺序本身就是契约（Go 按同序实现） */
const ENVELOPE_ORDER = [
  "raw 非对象 / 数组 / null",
  "seq 与 ts 必须是有限数（按 seq→ts 顺序）",
  "source 必须在 SOURCE_KINDS ∪ {gateway}",
  "type 必须是字符串",
  "payload 必须是对象",
  "v 必须在 SUPPORTED_ENVELOPE_VERSIONS 内",
  "type ∈ CONTROL_TYPES ⇒ 直接放行（控制类不校验载荷）",
  "type ∉ EVENT_TYPES ⇒ unknown-type",
  "parseNormalized(payload 摊平) 失败 ⇒ unknown-type + 解析 detail",
];

function envelopeVector(name, raw) {
  const verdict = shared.classifyEnvelope(raw);
  const expect = verdict.accepted
    ? { accepted: true }
    : { accepted: false, reason: verdict.reason, detail: verdict.detail };
  return { name, input: clone(raw), expect };
}

function envelopeFamily() {
  const base = {
    v: shared.ENVELOPE_VERSION,
    seq: 1,
    ts: TS_FIXTURE,
    source: "stub",
  };
  const chat = { ...base, type: "chat.raw", payload: { text: "x" } };
  return {
    version: shared.ENVELOPE_VERSION,
    supportedVersions: clone(shared.SUPPORTED_ENVELOPE_VERSIONS),
    fields: clone(shared.ENVELOPE_FIELDS),
    sources: [...shared.SOURCE_KINDS, "gateway"],
    ignoreReasons: ["malformed", "unsupported-version", "unknown-type"],
    verdictOrder: ENVELOPE_ORDER,
    vectors: [
      envelopeVector("非对象：null", null),
      envelopeVector("非对象：字符串", "x"),
      envelopeVector("非对象：数组", []),
      envelopeVector("空对象（seq 先于 ts）", {}),
      envelopeVector("seq 非数字", { ...base, seq: "1", type: "chat.raw", payload: {} }),
      envelopeVector("ts 缺失", { v: 1, seq: 1, source: "stub", type: "chat.raw", payload: {} }),
      envelopeVector("source 非法", { ...base, source: "overlay", type: "chat.raw", payload: {} }),
      envelopeVector("source = gateway 合法", { ...base, type: "session.hello", payload: {} }),
      envelopeVector("type 非字符串", { ...base, type: 7, payload: {} }),
      envelopeVector("payload 非对象", { ...base, type: "chat.raw", payload: "x" }),
      envelopeVector("版本高于支持表（在 payload 之后判）", { ...base, v: 2, type: "nope" }),
      envelopeVector("版本非整数", { ...base, v: 1.5, type: "chat.raw", payload: {} }),
      envelopeVector("控制类放行", { ...base, type: "session.hello", payload: { view: "ops" } }),
      envelopeVector("未知 type", { ...base, type: "event.nope", payload: {} }),
      envelopeVector("已知 type 但载荷不符", { ...base, type: "event.gift", payload: {} }),
      envelopeVector("事件放行", {
        ...base,
        type: "event.follow",
        payload: { actor: { openId: "stub-openid-a1" } },
      }),
    ],
    wireTypes: clone(shared.WIRE_TYPES),
  };
}

/* ------------------------------------------------------------------ *
 * ② events（§3.3：名单、上屏许可、每型每条件、指标累加映射）
 * ------------------------------------------------------------------ */

const VALID_EVENT = {
  "event.guard": { actor: { openId: "stub-openid-a1" }, tier: "总督", months: 2, text: "x" },
  "event.gift": {
    actor: { openId: "stub-openid-a2" },
    giftName: "小星星",
    coinValue: 5000,
    count: 1,
  },
  "event.follow": { actor: { openId: "stub-openid-a3" } },
  "event.sc": { actor: { openId: "stub-openid-a4" }, amount: 200, text: "上舰" },
  "chat.raw": { actor: { openId: "stub-openid-a5" }, text: "晚上好", origin: "unofficial" },
  "chat.cmd": { actor: { openId: "stub-openid-a6" }, text: "/draw" },
  "enter.note": { actor: { openId: "stub-openid-a7" } },
  "metric.like": { total: 3 },
  "metric.live": { state: "started" },
  "metric.extended": { key: "watched", value: 9 },
  "pin.ask": { actor: { openId: "stub-openid-b1" }, text: "求翻牌", refId: "ask-cmd-1" },
};

/** 每型的「必填字段缺一枚」清单（detail 串就是字段名，两侧共用的判据） */
const EVENT_REQUIRED_FIELDS = {
  "event.guard": ["actor", "tier"],
  "event.gift": ["actor", "giftName", "coinValue", "count"],
  "event.follow": ["actor"],
  "event.sc": ["actor", "amount", "text"],
  "chat.raw": ["actor", "text"],
  "chat.cmd": ["actor", "text"],
  "enter.note": ["actor"],
  "metric.like": ["total"],
  "metric.live": ["state"],
  "metric.extended": ["key", "value"],
  "pin.ask": ["actor", "text", "refId"],
};

function parseVector(name, raw) {
  const res = shared.parseNormalized(raw);
  const expect = res.ok
    ? { ok: true, event: clone(res.event) }
    : { ok: false, ignored: res.ignored, detail: res.detail ?? null };
  return { name, input: clone(raw), expect };
}

function metricAccumulation() {
  const out = [];
  for (const [type, payload] of Object.entries(VALID_EVENT)) {
    const event = { t: type, ...payload };
    const parsed = shared.parseNormalized(event);
    if (!parsed.ok) {
      throw new Error(`events 夹具不合法：${type} → ${JSON.stringify(parsed)}`);
    }
    const before = shared.emptyMetricMap();
    const after = shared.applyEventToMetrics(before, parsed.event);
    out.push({ t: type, payload: clone(payload), from: before, to: clone(after) });
  }
  return out;
}

function eventsFamily() {
  const overlay = [...shared.OVERLAY_EVENT_TYPES];
  const nonOverlay = [...shared.NON_OVERLAY_EVENT_TYPES];
  const gap = shared.EVENT_TYPES.filter((t) => !overlay.includes(t) && !nonOverlay.includes(t));
  const vectors = [
    parseVector("非对象", null),
    parseVector("未知类型", { t: "event.nope" }),
    parseVector("缺 t", { actor: { openId: "x" } }),
    parseVector("actor 缺失（要求 actor 的型）", { t: "event.follow" }),
    parseVector("actor 非对象", { t: "event.follow", actor: "x" }),
    parseVector("actor 缺 openId", { t: "event.follow", actor: { uid: 1 } }),
    parseVector("openId 空串", { t: "event.follow", actor: { openId: "" } }),
    parseVector("chat.raw 的 origin 缺省按 open", {
      t: "chat.raw",
      actor: { openId: "stub-openid-a5" },
      text: "x",
    }),
    parseVector("chat.raw 的 origin 非 unofficial 也按 open", {
      t: "chat.raw",
      actor: { openId: "stub-openid-a5" },
      text: "x",
      origin: "whatever",
    }),
    parseVector("metric.extended 的 key 不在三项表", {
      t: "metric.extended",
      key: "likes",
      value: 1,
    }),
    parseVector("event.guard 可缺 months/text", {
      t: "event.guard",
      actor: { openId: "stub-openid-a1" },
      tier: "舰长",
    }),
    parseVector("gift 的 coinValue 非数", {
      t: "event.gift",
      actor: { openId: "stub-openid-a2" },
      giftName: "小星星",
      coinValue: "5000",
      count: 1,
    }),
  ];
  for (const [type, fields] of Object.entries(EVENT_REQUIRED_FIELDS)) {
    for (const field of fields) {
      const payload = { ...VALID_EVENT[type] };
      delete payload[field];
      vectors.push(parseVector(`${type} 缺 ${field}`, { t: type, ...payload }));
    }
  }
  return {
    eventTypes: clone(shared.EVENT_TYPES),
    controlTypes: clone(shared.CONTROL_TYPES),
    wireTypes: clone(shared.WIRE_TYPES),
    overlayEventTypes: overlay,
    nonOverlayEventTypes: nonOverlay,
    /** 上屏许可 4 枚 + 永不进上屏 6 枚 ≠ 11 枚：差的那一枚必须是 `event.sc`（§3.3 末） */
    overlayListGap: gap,
    extendedMetricKeys: clone(shared.EXTENDED_METRIC_KEYS),
    rundownTime: {
      pattern: shared.RUNDOWN_TIME_PATTERN.source,
      hint: shared.RUNDOWN_TIME_HINT,
      accept: ["00:00", "09:05", "20:30", "23:59"],
      reject: ["24:00", "7:30", "20-30", "", "20:60"],
    },
    defaultGiftCoin: shared.DEFAULT_GIFT_COIN,
    /** 阈值判定是 `>=`（不是 `>`），REQ-11；两侧共用的边界读数 */
    giftThreshold: {
      compare: ">=",
      expression: "coinValue * count >= thresholds.giftCoin",
      vectors: [
        { coinValue: 5000, count: 1, giftCoin: 5000 },
        { coinValue: 4999, count: 1, giftCoin: 5000 },
        { coinValue: 2500, count: 2, giftCoin: 5000 },
      ].map((v) => ({ ...v, qualified: shared.isGiftQualified(v, v.giftCoin) })),
    },
    ignoredCodes: ["malformed", "unknown-type", "bad-actor", "bad-metric-key"],
    actorFields: { required: ["openId"], optional: ["uid", "nickname", "face"] },
    vectors,
    metricAccumulation: metricAccumulation(),
  };
}

/* ------------------------------------------------------------------ *
 * ③ configFields（§3.4：逐路径约束、判定次序、唯一那条跨字段冲突）
 * ------------------------------------------------------------------ */

/** 源码文本面提取：类型联合在产物里被擦掉了，只能按行首锚定取源码字面（0 命中一律抛错） */
export function extractUnion(text, name, where) {
  const decl = new RegExp(`^export type ${name} =`, "m").exec(text);
  if (!decl) throw new Error(`${where} 里找不到 \`export type ${name} =\`，提取谓词已过期`);
  const body = text.slice(decl.index);
  const stop = body.indexOf("\nexport ");
  const scope = stop === -1 ? body : body.slice(0, stop);
  const members = [...scope.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((m) => m !== name);
  if (members.length < 2) {
    throw new Error(`${where} 的 ${name} 只提取到 ${members.length} 个成员，谓词或声明形制变了`);
  }
  return members;
}

/** 对象旗标表 → 逐路径行（§6.2 的「27 行逐路径约束」就是这把尺：叶子 + slots/theme 各一行） */
function flattenFields(fields, prefix, rows) {
  for (const [key, field] of Object.entries(fields)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (field.kind === "object") {
      rows.push({ path, kind: "object", doc: field.doc, children: Object.keys(field.fields) });
      flattenFields(field.fields, path, rows);
      continue;
    }
    const row = { path, kind: field.kind, doc: field.doc };
    if (field.example !== undefined) row.example = num(field.example);
    if (field.const !== undefined) row.const = num(field.const);
    if (field.enum !== undefined) row.enum = clone([...field.enum]);
    if (field.min !== undefined) row.min = num(field.min);
    if (field.max !== undefined) row.max = num(field.max);
    if (field.pattern !== undefined) row.pattern = field.pattern;
    if (field.patternHint !== undefined) row.patternHint = field.patternHint;
    rows.push(row);
  }
  return rows;
}

function configVector(name, mutate) {
  const base = shared.exampleConfigObject();
  const input = mutate ? mutate(base) : base;
  const res = shared.validateOverlayConfig(input);
  return {
    name,
    input: clone(input),
    expect: {
      ok: res.ok,
      issues: res.issues.map((i) => ({ path: i.path, code: i.code })),
    },
  };
}

function configFamily() {
  const rows = flattenFields(shared.OVERLAY_CONFIG_FIELDS, "", []);
  const sharedSrc = readFileSync(join(REPO_ROOT, "packages/shared/src/config.ts"), "utf8");
  const vectors = [
    configVector("示例配置本身必须通过", null),
    configVector("根不是对象", (c) => {
      c.length = 0;
      return Array.isArray(c) ? "x" : c;
    }),
    configVector("整份缺失（逐条 missing）", () => ({})),
    configVector("根未知字段", (c) => {
      c.bogus = 1;
      return c;
    }),
    configVector("组内未知字段", (c) => {
      c.audio.loudness = 1;
      return c;
    }),
    configVector("类型不符（integer 收到字符串）", (c) => {
      c.thresholds.giftCoin = "5000";
      return c;
    }),
    configVector("min 越界", (c) => {
      c.thresholds.giftCoin = -1;
      return c;
    }),
    configVector("enum 之外", (c) => {
      c.source.active = "official";
      return c;
    }),
    configVector("pattern 不符（引用名写成房间号形制）", (c) => {
      c.room.idRef = "12345";
      return c;
    }),
    configVector("槽位名越界", (c) => {
      c.layout.slots.sidebar = { x: 0, y: 0 };
      return c;
    }),
    configVector("槽位坐标名越界", (c) => {
      // 示例配置的 slots 是空表（真值由本机填），所以先给一条合法槽位再塞非法坐标名
      c.layout.slots.title = { x: 0, y: 0, w: 400, h: 120 };
      c.layout.slots.title.r = 10;
      return c;
    }),
    configVector("槽位包围盒越出内容包络", (c) => {
      c.layout.slots.title = { x: 1700, y: 900, w: 400, h: 300 };
      return c;
    }),
    configVector("唯一那条跨字段冲突", (c) => {
      c.source.active = "enhancer";
      c.source.enhancer = { enabled: true, ackRisk: false };
      return c;
    }),
    configVector("persist postgres 缺 dsnRef 的跨字段冲突", (c) => {
      c.persist.enabled = true;
      c.persist.driver = "postgres";
      c.persist.dsnRef = "";
      return c;
    }),
  ];
  return {
    rootOrder: Object.keys(shared.OVERLAY_CONFIG_FIELDS),
    rows,
    leafKinds: ["string", "integer", "number", "boolean", "object", "slots", "theme"],
    issueCodes: extractUnion(sharedSrc, "IssueCode", "packages/shared/src/config.ts"),
    docKeys: clone(shared.DOC_KEYS),
    slotNames: clone(shared.SLOT_NAMES),
    slotCoords: clone(shared.SLOT_COORDS),
    defaultSlotZ: clone(shared.DEFAULT_SLOT_Z),
    /** 判定次序（§3.4）：次序本身是契约——同一份输入两侧必须给出同一串 issue */
    checkOrder: {
      root: [
        "非对象即返回（不再往下走）",
        "逐组 walk",
        "根未知字段",
        "跨字段 conflict（仅在前面零 issue 时才跑）",
      ],
      object: ["非对象判 type", "缺子字段判 missing", "递归 walk", "未知键判 unknown-key"],
      string: ["type", "const", "enum", "pattern"],
      number: ["type/有限数", "integer 整数性", "const", "min", "max"],
      boolean: ["type", "const"],
      slots: [
        "非对象判 type",
        "槽名越界 unknown-key",
        "坐标名越界 unknown-key",
        "坐标类型",
        "包围盒越界 out-of-safe-area",
      ],
    },
    conflict: {
      path: "source.enhancer.ackRisk",
      code: "conflict",
      when: "source.active === 'enhancer' && !(enhancer.enabled && enhancer.ackRisk)",
      onlyAfterCleanLeafChecks: true,
    },
    vectors,
    jsonSchemaTopKeys: Object.keys(shared.overlayConfigJsonSchema()),
  };
}

/* ------------------------------------------------------------------ *
 * ④ ports（§2 项 7；switch-1 起这族是端口单源在跨语言后的唯一落脚点）
 * ------------------------------------------------------------------ */

/** 由现算结果反推模板：把探针端口换回 `{port}`，模板与实现同源而不是手抄 */
function urlTemplate(build, probePort) {
  const sample = String(build(probePort));
  if (!sample.includes(String(probePort))) {
    throw new Error(`URL 拼法里找不到探针端口 ${probePort}，模板推导谓词已过期：${sample}`);
  }
  return sample.split(String(probePort)).join("{port}");
}

function portsFamily() {
  return {
    defaults: {
      gateway: clone(shared.DEFAULT_PORTS.gateway),
      devServer: clone(shared.DEFAULT_PORTS.devServer),
      console: clone(shared.DEFAULT_PORTS.console),
    },
    loopbackHost: shared.LOOPBACK_HOST,
    wsUrlTemplate: urlTemplate(shared.gatewayWsUrl, 9),
    devUrlTemplate: urlTemplate(shared.devServerUrl, 9),
    consoleUrlTemplate: urlTemplate(shared.consoleUrl, 9),
    /** 端口区间与形制（lh-dev / lh-gateway 的 `--port` 判据同一条） */
    range: { min: 1, max: 65535, integerOnly: true, digitsOnly: true },
    singleSourceNote:
      "端口表只允许 packages/shared/src/ports.ts 一处；Go 侧 internal/contract/ports.go 与本件是它的两份对账，不是副本",
  };
}

/* ------------------------------------------------------------------ *
 * ⑤ launchers（§9.2 / §9.3 / §9.6；入口清单从 vite input 表读，不从 Go 读）
 * ------------------------------------------------------------------ */

/** 从 `cmd/lh-dev/main.go` 取 `roleByKey` 的键序（那是第三份入口名单的诱惑，落成对账） */
function extractRoleKeys(text) {
  const decl = /^var roleByKey = map\[string\]string\{([\s\S]*?)\n\}/m.exec(text);
  if (!decl) {
    throw new Error(
      "cmd/lh-dev/main.go 里找不到 `var roleByKey = map[string]string{`，提取谓词已过期",
    );
  }
  const keys = [...decl[1].matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]);
  if (keys.length < 1) throw new Error("roleByKey 提取到 0 个键，横幅角色表会静默变空");
  return keys;
}

function extractEnvKey(text, name, where) {
  const hit = new RegExp(`export const ${name} = "([^"]+)"`).exec(text);
  if (!hit) throw new Error(`${where} 里找不到 \`export const ${name}\`，env 键名的单源点变了`);
  return hit[1];
}

/** `splitArgs` 用 `undefined` 表示「未给」；件里只允许 null（JSON 没有 undefined） */
function trimSplit(res) {
  return {
    devPort: res.devPort ?? null,
    gatewayPort: res.gatewayPort ?? null,
    consolePort: res.consolePort ?? null,
    source: res.source ?? null,
    only: res.only ?? null,
    noGateway: res.noGateway === true,
    help: res.help === true,
  };
}

/** splitArgs 的拒参形制：`(argv, keyword)` ⇒ 现算「是否拒 + 报错里必须含的关键短语」 */
function rejectionVector(argv, keyword) {
  let outcome;
  try {
    splitArgs(argv);
    outcome = { rejected: false };
  } catch (e) {
    outcome = { rejected: true, messageIncludes: keyword };
    if (!String(e.message).includes(keyword)) {
      throw new Error(`dev 的拒参文案里不含 "${keyword}"，本条向量已过期：${e.message}`);
    }
  }
  return { argv: [...argv], expect: outcome };
}

function launchersFamily() {
  const liveViteText = readFileSync(join(REPO_ROOT, "apps/live/vite.config.ts"), "utf8");
  const consoleViteText = readFileSync(join(REPO_ROOT, "apps/console/vite.config.ts"), "utf8");
  const consoleRoutesText = readFileSync(join(REPO_ROOT, "apps/console/src/routes.tsx"), "utf8");
  // DEC-86：入口清单从两枚 vite + console 路由表现读（live 两枚 + console 三路由）
  const entries = overlayEntriesFromConfigs({
    liveViteText,
    consoleViteText,
    consoleRoutesText,
  });
  // 角色表随 launch 面进 Go（cmd/lh-dev/main.go），生成器从那份现读而不是从已退出运行期的 .mjs
  const goDev = readFileSync(join(REPO_ROOT, "cmd/lh-dev/main.go"), "utf8");
  const injectText = readFileSync(
    join(REPO_ROOT, "packages/stage/src/vite/gateway-inject.ts"),
    "utf8",
  );
  const roleKeys = extractRoleKeys(goDev);
  const unknown = entries.map((e) => e.key).filter((k) => !roleKeys.includes(k));
  if (unknown.length > 0) {
    throw new Error(
      `入口清单与角色表分叉（${unknown.join(", ")}）—— 两条都得从 vite input / 路由表现算`,
    );
  }
  return {
    names: [...GO_COMMANDS],
    /** 真正建得出来的入口（switch-2 起四枚齐备；本表是 build 目标，不是名单） */
    buildTargets: [...GO_BUILD_TARGETS],
    outputDir: GO_OUTPUT_DIR,
    /** 平台后缀从 goBinaryName() 反推，免得这里再写一份 .exe 规则与它分叉 */
    platformSuffix: {
      win32: goBinaryName("lh-gateway", "win32").slice("lh-gateway".length),
      posix: goBinaryName("lh-gateway", "linux").slice("lh-gateway".length),
    },
    /** `-o` 的完整相对路径：两侧都拿它对账，声明位置只此一处（DEC-43 的「声明位置」判据） */
    artifactRel: {
      win32: GO_COMMANDS.map((c) => goArtifactRel(c, GO_OUTPUT_DIR, "win32")),
      posix: GO_COMMANDS.map((c) => goArtifactRel(c, GO_OUTPUT_DIR, "posix")),
    },
    soleOwnerOfArtifactPath: "scripts/lib/go.mjs（唯一入口 node scripts/build-go.mjs）",
    /**
     * 构建期链接开关（现读 GO_LINK_FLAGS，别处不再抄一份）。
     * 这枚进契约件的理由不是「记录一下」：`lh-gateway` 的横幅是 runner 逐字抄的对外契约面，
     * 谁把 `-H=windowsgui` 也加到它身上，stdout 就没有读者了——这条不变量只能靠表里没有它才咬得住。
     */
    linkFlags: Object.fromEntries(
      GO_COMMANDS.filter((name) => GO_LINK_FLAGS[name]).map((name) => [
        name,
        { ...GO_LINK_FLAGS[name] },
      ]),
    ),
    gatewayFlags: [
      "--serve",
      "--host",
      "--port",
      "--loose-port",
      "--source",
      "--seed",
      "--pace",
      "--heartbeat",
      "--json",
      "--config-dir",
      "--data-dir",
    ],
    devFlags: {
      value: ["--port", "--dev-port", "--gateway-port", "--console-port", "--source", "--only"],
      bool: ["--no-gateway", "--help", "-h"],
      portAlias: { "--port": "--dev-port" },
      sourceValues: clone(shared.SOURCE_KINDS),
      // `--only` 的取值集：JS 侧单源是 scripts/lib/dev.mjs 的 APP_KINDS，Go 侧是 launch.AppKinds
      appValues: [...APP_KINDS],
    },
    stopFlags: ["--help", "-h"],
    doctorFlags: [],
    /** 拒参向量（位置参数 / 未知旗标 / 缺值 / 越界 / 端口两两同值 / `--only` 与被排除端的端口旗标，`test/dev-entrypoint.test.mjs` 同轴覆盖） */
    rejections: [
      rejectionVector(["5174"], "不接受位置参数"),
      rejectionVector(["--dev-port", "5174", "5311"], "不接受位置参数"),
      rejectionVector(["--nope", "1"], "不认识旗标"),
      rejectionVector(["--dev-port"], "缺值"),
      rejectionVector(["--gateway-port", "-1"], "缺值"),
      rejectionVector(["--console-port"], "缺值"),
      rejectionVector(["--host", "0.0.0.0"], "不接受 --host"),
      rejectionVector(["--host=0.0.0.0"], "不接受 --host"),
      rejectionVector(["--source", "official"], "只认 stub / open / enhancer"),
      rejectionVector(["--dev-port", "abc"], "纯数字端口"),
      rejectionVector(["--dev-port", "0"], "越界"),
      rejectionVector(["--dev-port", "70000"], "越界"),
      rejectionVector(["--console-port", "abc"], "纯数字端口"),
      rejectionVector(["--console-port", "0"], "越界"),
      rejectionVector(["--dev-port", "5174", "--gateway-port", "5174"], "不能同值"),
      rejectionVector(["--dev-port", "5174", "--console-port", "5174"], "不能同值"),
      rejectionVector(["--gateway-port", "5174", "--console-port", "5174"], "不能同值"),
      // 显式值与另一枚的默认值同值（有效值两两比对）
      rejectionVector(["--dev-port", "5310"], "不能同值"),
      rejectionVector(["--dev-port", "5174"], "不能同值"),
      rejectionVector(["--gateway-port", "5173"], "不能同值"),
      rejectionVector(["--gateway-port", "5174"], "不能同值"),
      rejectionVector(["--console-port", "5173"], "不能同值"),
      rejectionVector(["--console-port", "5310"], "不能同值"),
      // --only 面：缺值 / 取值集 / 被它排除的那一端仍给端口旗标（收下 = 静默忽略，正是旧缺陷的一半）
      rejectionVector(["--only"], "缺值"),
      rejectionVector(["--only", "overlay"], "只认 live / console"),
      rejectionVector(["--only", "live", "--console-port", "5199"], "不参与启动"),
      rejectionVector(["--only", "console", "--dev-port", "5198"], "不参与启动"),
      // 别名同轴：`--port` 就是 --dev-port，--only console 下同样不参与启动
      rejectionVector(["--only", "console", "--port", "5198"], "不参与启动"),
      // 排除先于撞值：报的是「那一端不起」，不是「端口撞了」
      rejectionVector(
        ["--only", "live", "--dev-port", "5174", "--console-port", "5174"],
        "不参与启动",
      ),
      rejectionVector(["--only", "live", "--console-port", "5173"], "不参与启动"),
      // 单端仍撞的轴：起着的两枚（live vite + 网关）同值照拒
      rejectionVector(["--only", "live", "--dev-port", "5310"], "不能同值"),
    ],
    /**
     * `splitArgs` 的返回落进 JSON 的形制：未给的端口 / source 记 null（JSON 没有 undefined），
     * `seen` 是实现侧的过程量不进契约。消费侧（TS 对账与 switch-2 的 Go dev 入口用例）按同一投影比对。
     */
    splitArgsProjection: { unsetTo: null, dropKeys: ["seen"] },
    acceptVectors: [
      {
        argv: [],
        expect: { devPort: null, gatewayPort: null, source: null, noGateway: false, help: false },
      },
      {
        argv: ["--port", "5199"],
        expect: { devPort: 5199, gatewayPort: null, source: null, noGateway: false, help: false },
      },
      {
        argv: ["--gateway-port", "5311", "--source", "stub"],
        expect: { devPort: null, gatewayPort: 5311, source: "stub", noGateway: false, help: false },
      },
      {
        argv: ["--console-port", "5198"],
        expect: { devPort: null, gatewayPort: null, source: null, noGateway: false, help: false },
      },
      // --only 面：单端放行 + 未起的那端不再占端口（撞它的默认值不算撞，与上面六枚撞值向量成对）
      { argv: ["--only", "live"], expect: { only: "live" } },
      { argv: ["--only", "console", "--no-gateway"], expect: { only: "console", noGateway: true } },
      {
        argv: ["--only", "live", "--gateway-port", "5174"],
        expect: { only: "live", gatewayPort: 5174 },
      },
      {
        argv: ["--only", "console", "--console-port", "5199"],
        expect: { only: "console", consolePort: 5199 },
      },
      // 单端仍然要撞的轴见 rejections 的 `--only live --dev-port 5310`：未起的那端退出比对，
      // 起着的两枚照旧各占一枚端口
    ].map((v) => ({ ...v, expect: trimSplit(splitArgs(v.argv)) })),
    gatewayServeArgs: {
      empty: clone(gatewayServeArgs({})),
      withPort: clone(gatewayServeArgs({ port: 9 })),
      note: "不覆盖端口时只给 --serve，不许塞 --port undefined",
    },
    viteServeArgs: clone(viteServeArgs({ host: shared.LOOPBACK_HOST, port: 9 })),
    ledger: {
      // devStatePath(tmpRoot) 的拼法现算：把探针根目录换成字面量，模板与实现同源
      pathTemplate: devStatePath("{tmp}"),
      relativePath: "live-layout-dev/state.json",
      topKeys: ["version", "host", "startedAt", "root", "procs"],
      procKeys: ["kind", "pid", "port", "fingerprint"],
      kinds: ["gateway", "overlay", "console"],
      // 账本里没有命令行正文：`command` 由 stop 侧按 pid 现查，再与 fingerprint 比对
      commandSource: "按 pid 现查进程命令行，不在账本里",
      derivedFrom:
        "internal/launch（DevStatePath / LedgerRelativePath）+ cmd/lh-dev（recordLedger）",
    },
    pidFingerprint: {
      // 网关那枚是 Go 产物名（不带平台扩展名）：扩展名轴由 fingerprintNormalization 吃掉
      gateway: goArtifactRel("lh-gateway", GO_OUTPUT_DIR, "posix"),
      overlay: pidFingerprint("overlay"),
      console: pidFingerprint("console"),
      note: "网关指纹 = Go 产物相对路径（无扩展名）；live / console 两枚 vite 同为 vite，按 pid / 端口区分；命令行里的 .exe 与反斜杠由归一化轴匹配",
    },
    fingerprintNormalization: {
      slashes: "反斜杠 → 正斜杠",
      case: "转小写",
      extension: "段尾 .exe 归一化掉（Windows 产物带后缀、账本指纹不带）",
      match: "包含（不是相等）",
      emptyFingerprint: "判不匹配：宁可不动手",
      vectors: [
        { command: "D:\\repo\\dist\\gateway\\lh-gateway.exe --serve", expect: true },
        { command: "/repo/dist/gateway/lh-gateway --serve", expect: true },
        { command: "node /repo/dist/gateway/other.js", expect: false },
      ],
    },
    envKeys: {
      gatewayPort: extractEnvKey(
        injectText,
        "GATEWAY_PORT_ENV",
        "packages/stage/src/vite/gateway-inject.ts",
      ),
      gatewayGlobal: extractEnvKey(
        injectText,
        "GATEWAY_GLOBAL",
        "packages/stage/src/vite/gateway-inject.ts",
      ),
      forbiddenSwitch: ["LH_GATEWAY_DISABLED"],
      forbiddenNote: "注入位不许有「关掉网关」的开关：那条口子会让 gateway-inject 的判据变成可选",
    },
    overlayEntries: entries.map((e) => ({ ...e })),
    entryRoles: roleKeys.map((k) => ({ key: k, role: roleOf(goDev, k) })),
    // DEC-86：live 两枚（index / probe）+ console 三路由（editor / ops / preview），取结构值 5。
    entryCountFloor: 5,
  };
}

/* ------------------------------------------------------------------ *
 * ⑦ transport（§3.1 / §3.5：路径、HTTP 拒绝形制、心跳-载荷-关闭码、Origin 三规则、日志形状）
 *
 * 这一族落表时两侧都没有可现算的单源（TS 在 `apps/gateway/src`、Go 在 `internal/transport`），
 * 于是按当时的现盘读数落表；TS 那侧随 DEC-89 的 switch-4 退役批删除后，对账只剩 Go 一枚
 * （`internal/contract/contract_pack_test.go` 拿件内层名表比 `logging.LogLayers`）。
 * `/status` 的键序是运维面逐字节可见的东西，
 * 一并落表（当时两侧现读同序，落在这里就成了锁）。
 * ------------------------------------------------------------------ */

/* 12 枚日志层名（退役前现读 apps/gateway/src/logging.ts 的 LogLayer 联合，顺序 = 声明序；
 * 现役同名表在 internal/logging.LogLayers，由 internal/transport 与 cmd/lh-gateway 的 pack_test 钉住）。
 * 落表而不是在生成器里提取：那个 TS 文件随包删除，提取谓词会连带失效；
 * 对账交给 test/contract-pack.test.mjs 的文本臂（两侧同口径读那张联合）。
 */
export const LOG_LAYERS = [
  "config",
  "bind",
  "transport.ws",
  "transport.http",
  "source.stub",
  "hub",
  "pin",
  "rundown",
  "filter",
  "theme",
  "redact",
  "gateway",
];

/** TS 与 Go 两侧 `/status` 载荷的顶层键序（现读自 server.ts 的 statusPayload 与 server.go 的 ObjectOf） */
const STATUS_KEY_ORDER = [
  "ok",
  "ts",
  "uptimeMs",
  "contract",
  "bind",
  "source",
  "transport",
  "heartbeat",
  "hub",
  "config",
  "bootstrap",
  "filter",
  "rundown",
  "logs",
  "redaction",
  "storage",
];

function transportFamily() {
  return {
    paths: {
      ws: "/ws",
      status: "/status",
      statusStream: "/status/stream",
      logsExport: "/logs/export",
      index: ["/", "/index.html"],
    },
    http: {
      allowedMethods: ["GET", "HEAD"],
      /** 三枚拒绝形制：状态码 + `error` 字段（`message` 属文案轴，见 notes） */
      rejections: [
        { status: 403, error: "loopback-only", when: "对端不是环回地址" },
        { status: 405, error: "method-not-allowed", when: "方法不是 GET / HEAD" },
        { status: 404, error: "not-found", when: "路径不在上表" },
      ],
      notFoundKnown: [
        "/",
        "/status",
        "/status/stream",
        "/logs/export",
        "/ws (websocket)",
        "/api/events",
        "/api/events/count",
        "/api/sessions",
      ],
      orderNote: "先拒非环回（403），再判方法（405）——顺序反了会把非环回的 POST 报成 405",
      cors: {
        methods: ["GET", "HEAD"],
        allowOrigins: "同 ConfigWriteOrigins",
        rejectStatus: 403,
        vary: ["Origin"],
        preflight: "not-supported",
        nullOrigin: "rejected",
      },
      sse: { event: "status", minIntervalMs: 1000, intervalRule: "max(1000, heartbeatMs)" },
    },
    /** `/status` 的键序（顶层 + 子块）：runner 与运维页按序抄读，乱序即外形变更 */
    statusShape: {
      top: STATUS_KEY_ORDER,
      bind: ["host", "port", "wsUrl", "statusUrl", "loopbackOnly", "note"],
      heartbeat: ["intervalMs", "pongTimeoutMs", "lastBeatTs", "heartbeatsSent", "terminatedStale"],
      filter: ["exists", "rules", "skipped", "parseErrors", "loadedTs", "detail"],
      rundown: ["items", "rev", "savedTs", "detail"],
      redaction: ["checked", "leaks", "note"],
      storage: [
        "enabled",
        "state",
        "driver",
        "reasonCode",
        "written",
        "dropped",
        "writeErrors",
        "lastErrorCode",
        "lastWriteTs",
        "schemaVersion",
      ],
      bindPortSource: "bind.port 报**请求端口**，configOrigins 按实际端口算（两侧同形制）",
    },
    budgets: {
      heartbeatMs: num(20000),
      pongTimeoutMs: 10000,
      maxPayload: kib(256 * 1024, "单帧上限"),
      connectionsPerView: 1,
      undeclaredConnections: 2,
      /** 两枚「环」是不同东西：logRing* 是日志环形缓冲（TS `Math.max(8, keepLines ?? 200)`），
       *  hubRing* 是快照补历史的回放环（TS `Math.max(20, capacity ?? 500)`）。Go 侧各有一枚常量。 */
      logRingLines: 200,
      logRingFloor: 8,
      hubRingCapacity: 500,
      hubRingFloor: 20,
      /**
       * 「显式给 0」两侧不同，且这格差异改不掉：TS 是 `Math.max(20, opts.capacity ?? 500)`
       * ⇒ 0 是显式值，退到下限 20；Go 的 `Capacity` 是 int 零值，`0` 只能读成「未设」⇒ 500。
       * 两侧的运行期构造都不传这一枚（各自走默认），所以差异只在显式 0 的单元测试里可见。
       * 各侧测试按**自己那一枚**断，别为了让两侧同值去改语义。
       */
      hubRingZeroValue: { ts: 20, go: 500 },
      closeFallbackMs: 200,
      redactMaxDepth: 6,
    },
    closeCodes: {
      normal: 1000,
      goingAway: 1001,
      protocolError: 1002,
      policy: 1008,
      tooLarge: 1009,
    },
    closeReasons: {
      shutdown: "gateway-shutdown",
      budget: "connection-budget",
      heartbeat: "heartbeat-timeout",
      payload: "max-payload",
      protocol: "protocol-error",
      unannouncedView: "unannounced",
    },
    startFailureCodes: ["bind-rejected", "port-in-use", "listen-failed"],
    loopbackOnlyNote: "本端点只绑 127.0.0.1；非环回对端一律拒绝（docs/04 AC-A-23 / AC-A-28）",
    /** Origin 三规则（REQ-47 / DEC-37 / AC-A-54）——判定发生在帧级而不是握手期 */
    origin: {
      rules: [
        "无 Origin 头 ⇒ 放行：那是非浏览器客户端（ws 脚本、CLI），本机进程本来就有本机权限",
        "带 Origin ⇒ 必须逐字命中 configWriteOrigins(port, host) 名单，否则 config.apply 被拒",
        "名单 = 静态成员（本机 Vite 源）+ 现算的网关同源；同源两处写法（`::1` 与 `[::1]`）必须产出同一个源",
      ],
      enforcement: "frame-level",
      gatewayOriginTemplate: "http://{host}:{port}",
      ipv6HostRule: "先剥方括号，含冒号则重新包裹",
      staticOrigins: [shared.devServerUrl(), shared.consoleUrl()],
      /** 名单按「实际服务端口」现算；向量喂的端口与主机就是这一对（不是写死的历史值） */
      evaluatedAgainst: {
        port: shared.DEFAULT_PORTS.gateway,
        host: shared.LOOPBACK_HOST,
      },
      sameOriginInvariant: [
        { host: "::1", expectSameAs: "[::1]", expectTemplate: "http://[::1]:{port}" },
        { host: "127.0.0.1", expectSameAs: "127.0.0.1", expectTemplate: "http://127.0.0.1:{port}" },
      ],
      vectors: [
        { origin: null, expect: true, why: "非浏览器客户端（ws 脚本 / CLI 不带 Origin 头）" },
        {
          origin: shared.devServerUrl(),
          expect: true,
          why: "静态成员：live 的 Vite 源（devServer）",
        },
        {
          origin: shared.consoleUrl(),
          expect: true,
          why: "静态成员：console 的 Vite 源（DEC-44 修订 / DEC-86）",
        },
        {
          origin: `http://localhost:${shared.DEFAULT_PORTS.devServer}`,
          expect: false,
          why: "localhost 要看 hosts 文件，不认（与 isLoopbackHost 同口径）",
        },
        { origin: "http://127.0.0.1:9", expect: false, why: "既不是 Vite 源也不是本进程网关源" },
        {
          origin: `http://${shared.LOOPBACK_HOST}:${shared.DEFAULT_PORTS.gateway}`,
          expect: true,
          why: "网关同源（按端口现算那一枚）",
        },
      ],
    },
    /** NDJSON 日志形状：固定键是 `layer`（不是 `kind`），业务字段先铺、固定键后写 */
    logShape: {
      format: "ndjson",
      fixedKeys: ["level", "ts", "layer", "msg", "fields"],
      keyOrderNote: "业务字段先铺，level / ts / layer / msg 后写（两侧的 Serialize 同形制）",
      levels: ["debug", "info", "warn", "error"],
      levelRank: { debug: 10, info: 20, warn: 30, error: 40 },
      defaultLevel: "info",
      layers: LOG_LAYERS,
      layerCount: LOG_LAYERS.length,
      redactionBeforeRing: true,
    },
  };
}

/* ------------------------------------------------------------------ *
 * ⑧ persist（§3.6：本机文件名、原子写形制、上界、拒绝原因码）
 * ------------------------------------------------------------------ */

/** 副本名向量：只喂**文件名片段**，目录轴由 `dirname + join` 各自保留（分隔符形制不参与对账） */
const BACKUP_VECTORS = [
  { file: "rundown.local.json", expect: "rundown.local.bak" },
  {
    file: "config.local.yaml",
    expect: "config.local.bak",
    note: "DEC-84：config/config.local.yaml 的原子写副本名（被 *.local.bak 覆盖）",
  },
  { file: "a.local.jsonc", expect: "a.local.bak" },
  { file: "notes.txt", expect: "notes.txt.local.bak" },
  {
    file: "rundown.local.bak",
    expect: "rundown.local.bak",
    note: "幂等：副本名自己再进一次原样返回",
  },
  {
    file: "x.local.toolongext",
    expect: "x.local.toolongext.local.bak",
    note: "扩展名超过 8 位不进替换分支",
  },
];

/* ------------------------------------------------------------------ *
 * ⑧½ storage（DEC-87：落库驱动、类别、状态码、只读 API 契约）
 * ------------------------------------------------------------------ */

function storageFamily() {
  return {
    drivers: ["sqlite", "postgres"],
    categories: ["chat", "gift", "superchat", "guard", "follow", "enter", "metrics", "pin"],
    eventTypes: clone(shared.EVENT_TYPES),
    states: ["disabled", "ready", "degraded", "unavailable"],
    reasonCodes: [
      "open-failed",
      "migrate-failed",
      "dsn-missing",
      "dsn-placeholder",
      "driver-unknown",
      "write-failed",
      "prune-failed",
    ],
    sqliteFile: "events.local.sqlite",
    api: {
      paths: ["/api/events", "/api/events/count", "/api/sessions"],
      limits: {
        events: { default: 50, min: 1, max: 200 },
        sessions: { default: 20, min: 1, max: 100 },
      },
      errorCodes: [
        "storage-disabled",
        "storage-unavailable",
        "bad-params",
        "query-failed",
        "origin-not-allowed",
        "loopback-only",
        "method-not-allowed",
        "not-found",
      ],
    },
    statusBlockKeys: [
      "enabled",
      "state",
      "driver",
      "reasonCode",
      "written",
      "dropped",
      "writeErrors",
      "lastErrorCode",
      "lastWriteTs",
      "schemaVersion",
    ],
  };
}

function persistFamily() {
  return {
    files: {
      configBaseFile: "config.yaml",
      configLocalFile: "config.local.yaml",
      rundownFile: "rundown.local.json",
      dirs: { config: "config", data: "data" },
      namingRule:
        "本机可写的东西一律带 `.local.` 词段；`config/config.yaml` 是入库默认模板（不带 `.local.`），本机覆盖写 `config/config.local.yaml`（DEC-51 的边界 / DEC-84）",
    },
    backup: {
      suffix: ".local.bak",
      template: "{stem}.local.bak",
      replacePattern: "\\.local\\.[A-Za-z0-9]{1,8}$",
      vectors: BACKUP_VECTORS,
      copyNotMove: "替换前**复制**成副本：让「副本已写成、改名前崩溃」这一窗口里目标仍可读",
    },
    temp: {
      template: ".{pid}-{seq}.writing.local.{ext}",
      extRule: "取最后一个点分扩展名（1–8 位），无扩展名退到 bak",
      note: "点开头 ⇒ 同目录里的隐藏文件，`*.local.*` 不进 git",
    },
    limits: {
      rundownMaxItems: 200,
      rundownTextMaxChars: 200,
      rundownMaxBytes: kib(64 * 1024, "整份当日计划"),
      filterLineMaxChars: 120,
      filterRulesMaxBytes: kib(256 * 1024, "filter.rules 文本整体"),
      singleSourceNote: "上界只允许一处定义（TS 的 PERSIST_LIMITS / Go 的 PersistLimits）",
    },
    reasonCodes: {
      atomicWrite: ["dir-unavailable", "backup-failed", "write-failed", "replace-failed"],
      rundown: [
        "rev-shape",
        "items-shape",
        "item-shape",
        "time-format",
        "too-many-items",
        "doc-too-large",
        "rev-conflict",
        "dir-unavailable",
        "backup-failed",
        "write-failed",
        "replace-failed",
      ],
      filterAppend: [
        "line-shape",
        "line-empty",
        "line-chars",
        "line-too-long",
        "read-failed",
        "rules-too-large",
        "dir-unavailable",
        "backup-failed",
        "write-failed",
        "replace-failed",
      ],
      filterParse: ["control-char", "too-long"],
      note: "reasonCode 是线上字段（状态端点与回执帧都带），逐值对齐；`detail` 属文案轴",
    },
    behaviors: [
      "缺文件不是错误：空文档 + exists=false（REQ-27 的「失败是状态，不是异常」）",
      "形状不符的整份文档退化为空文档，绝不抛",
      "追加行时把生效规则整体物化写回 config.local.yaml 的 filter.rules（YAML 字面块），原子替换并留副本",
      "路径限域已随 DEC-85 退役：名单正文内联，写目标只来自 config.local.yaml",
    ],
  };
}

/* ------------------------------------------------------------------ *
 * ⑨ redact（§3.7：掩码形制、键名判定、四类泄露形态、阈值与顺序）
 *
 * 夹具卫生：本族的输入是**分段数组**，消费侧 `join("")` 后使用（件名以 `Parts` 结尾即此约定）。
 * 直接落整串会让本件自己撞 `room-id-literal` / `high-entropy-token`——那是闸门该抓的东西，
 * 不是该豁免的东西。
 * ------------------------------------------------------------------ */

/* 分段数组：join("") 后才喂实现。每段自身不得留 6–10 位数字串或 ≥28 的字母数字串，
 * 否则本件自己就撞 `room-id-literal` / `high-entropy-token`（卫生自检会在生成时抛）。 */
const SECRET_ENTROPY_PARTS = ["ab12cd34", "ef56gh78", "ij90kl12", "mn34op56"];
const ROOM_SHAPE_PARTS = ["1234", "5678", "90"];

function redactFamily() {
  return {
    mark: "[redacted]",
    /** 掩码后的值形态（审计时不算泄露，正是脱敏层该产出的东西） */
    maskForms: ["missing", "placeholder", "set(len=N)", "[redacted]", "[masked]"],
    /**
     * `maskSecret(...args)` 的调用形制：空数组 = 一个参数都不给（TS 的 undefined 轴 / Go 的 nil 轴）。
     * 元素写成数组的是分段串（消费侧 join 后使用）——本件在 source 扫描面里，见 meta.fixtureHygiene。
     */
    maskVectors: [
      { args: [], expect: "missing", note: "未给参数（undefined 轴）" },
      { args: [null], expect: "placeholder" },
      { args: [""], expect: "placeholder" },
      { args: [["  "]], expect: "placeholder", note: "纯空白按未填处理" },
      { args: [["abc"]], expect: "set(len=3)" },
      { args: [["x"]], expect: "set(len=1)", note: "长度按原值算，不是按掩码后算" },
      {
        args: [true],
        expect: "placeholder",
        note: "非字符串不猜长度（isPlaceholderValue 兜住一切非串）",
      },
      { args: ["placeholder"], expect: "placeholder", note: "已掩码的值幂等" },
      {
        args: [SECRET_ENTROPY_PARTS],
        expect: `set(len=${SECRET_ENTROPY_PARTS.join("").length})`,
        note: "真凭据形制：分段存进件里，消费侧 join 后长度才是原值长度",
      },
    ],
    keyNames: {
      /** 整名即凭据（现盘 21 枚，声明序） */
      exact: [
        "code",
        "codevalue",
        "roomid",
        "room_id",
        "room_no",
        "secret",
        "token",
        "cookie",
        "sessdata",
        "buvid",
        "buvid3",
        "buvid4",
        "bili_jct",
        "dsid",
        "password",
        "passwd",
        "pwd",
        "authorization",
        "auth",
        "signature",
        "wbi",
      ],
      benignExact: ["codeRef", "reasonCode", "refId", "state", "view"],
      /** 名字里含这些片段就按凭据处理（逐枚喂实现，不在件里落正则） */
      partialSamples: [
        "identity_code",
        "identityCode",
        "房间号",
        "身份码",
        "access_key",
        "accessKey",
        "access_secret",
        "app_key",
        "client_secret",
        "api_key",
        "private_key",
        "session_token",
        "session_id",
        "refresh_token",
        "csrf",
        "xsrf",
        "set_cookie",
        "cookie_value",
        "nickname_cipher",
        "sign_key",
        "my_token",
        "my_secret",
        "password2",
        "credential",
      ],
      /**
       * 含凭据语义词、但现盘两侧都不算凭据。`bearer` 落这里不是笔误：TS 与 Go 的正则都写成
       * ` bearer`（前置空格，两侧逐字符同形制），故裸键名 `bearer` 不被判为凭据——
       * 按 §6.2 的取向记成契约事实（待修的是实现，不是件），switch-2 的 Go 用例同咬这一枚。
       */
      benignPartialSamples: [
        "nickname",
        "viewerNick",
        "faceUrl",
        "tokenCount",
        "codepoint",
        "bearer",
      ],

      caseRule: "比较前转小写并剥首尾下划线 / 连字符；空名判 false",
    },
    /** 数字值不是房间号的键（时长 / 种子 / 端口 / 计数），以及后缀轴 */
    benignNumbers: {
      exact: [
        "seed",
        "port",
        "statusport",
        "wsport",
        "httpport",
        "v",
        "view",
        "version",
        "envelopeversion",
        "seq",
        "busseq",
        "ordinal",
        "index",
        "count",
        "n",
        "len",
        "length",
        "rules",
        "rulecount",
        "portused",
      ],
      suffixes: [
        "ms",
        "sec",
        "secs",
        "seconds",
        "minutes",
        "bytes",
        "kb",
        "mb",
        "count",
        "counts",
        "num",
        "nums",
        "total",
        "totals",
        "port",
        "ports",
        "seq",
        "seqs",
        "ts",
        "tss",
        "size",
        "sizes",
        "indices",
        "indexes",
        "version",
        "versions",
        "refs",
        "ref",
        "steps",
        "events",
        "frames",
        "ticks",
        "pings",
      ],
      /**
       * 值轴与键名轴各一条路：良性键名不等于良性值 —— `uptimeMs` 配一枚房间号形制的值照样被按形制脱敏，
       * 走的是 `{byShape}` 那条（不是 maskSecret 的 `set(len=N)`）。把 `uptimeMs` 的同一枚值喂 `findLeaks`
       * 也照样报 room-id-shape：日志侧靠写入前掩码，靠的不是"扫描器认得这个键"。
       * 两侧都必须按这个口径实现，否则审计与写入会互相打脸。
       */
      outputForms: {
        byShape: "{mark}:{digits}位数字",
        byKeyName: "set(len={chars})",
        kept: "原样返回，整条记录不变",
      },
      vectors: [
        { key: "uptimeMs", valueParts: ["1234", "56"], expectForm: "byShape" },
        { key: "uptimeMs", valueParts: ["123", "45"], expectForm: "kept" },
        { key: "uptimeMs", valueParts: ["1234", "5678", "9012", "3"], expectForm: "kept" },
        { key: "port", valueParts: ["5310"], expectForm: "kept" },
        { key: "sessionId", valueParts: ["1234", "56"], expectForm: "byKeyName" },
        { key: "room_id", valueParts: ["1234", "56"], expectForm: "byKeyName" },
      ],
      findLeaksNote: "findLeaks 不查键名表：数字串一律按形制报，脱敏发生在写入前而不是审计时",
    },
    thresholds: {
      entropyMinChars: 28,
      entropyNeedsBothClasses: true,
      roomDigitMin: 6,
      roomDigitMax: 10,
      timestampSafeDigits: 13,
      depthMax: 6,
    },
    leakKinds: ["secret-key", "high-entropy", "room-id-shape", "cookie-header"],
    /** 处理次序：先脱敏后截断（反了会把半截凭据放出去） */
    order: ["scrub", "truncate"],
    vectors: [
      {
        name: "裸房间号形制",
        inputParts: ["直播间 ", ROOM_SHAPE_PARTS, " 已就绪"],
        expect: { leakKinds: ["room-id-shape"], afterScrubIsClean: true, changes: true },
      },
      {
        name: "高熵长串",
        inputParts: [SECRET_ENTROPY_PARTS],
        expect: { leakKinds: ["high-entropy"], afterScrubIsClean: true, changes: true },
      },
      {
        name: "Cookie 头",
        inputParts: ["Cookie: sessdata=", SECRET_ENTROPY_PARTS],
        expect: {
          leakKinds: ["cookie-header", "high-entropy", "secret-key"],
          afterScrubIsClean: true,
          changes: true,
        },
      },
      {
        name: "键=值 内联凭据",
        inputParts: ["access_key=", SECRET_ENTROPY_PARTS],
        expect: {
          leakKinds: ["high-entropy", "secret-key"],
          afterScrubIsClean: true,
          changes: true,
        },
      },
      {
        name: "Authorization 头",
        inputParts: ["Authorization: Bearer ", SECRET_ENTROPY_PARTS],
        expect: {
          leakKinds: ["cookie-header", "high-entropy", "secret-key"],
          afterScrubIsClean: true,
          changes: true,
        },
      },
      {
        name: "良性运维文本",
        inputParts: ["端口 5310 · 心跳 20000ms · 计数 12"],
        expect: { leakKinds: [], afterScrubIsClean: true, changes: false },
      },
      {
        name: "13 位毫秒时间戳不算房间号",
        inputParts: ["ts ", [String(TS_FIXTURE)]],
        expect: { leakKinds: [], afterScrubIsClean: true, changes: false },
      },
      /**
       * 命中的类型集：实现按检测器顺序返回，序不是契约（换检测器顺序不该打红两侧），
       * 所以落表与对账都按字典序比集合。
       */
    ].map((v) => ({ ...v, expect: { ...v.expect, leakKinds: [...v.expect.leakKinds].sort() } })),
    redactRecord: {
      shape: "递归脱敏：敏感键名的值换成掩码，深度超过 depthMax 整棵子树换成 mark",
      vectors: [
        {
          input: { keep: 1, code: "x", nested: { sessdata: "y" } },
          expectMaskedKeys: ["code", "sessdata"],
          expectKeptKeys: ["keep", "nested"],
        },
      ],
    },
  };
}

function roleOf(goDevText, key) {
  const re = new RegExp(`^\\s*"${key}":\\s*"([^"]+)"`, "m");
  const hit = re.exec(goDevText);
  if (!hit) throw new Error(`roleByKey 里没有 ${key} 的角色名`);
  return hit[1];
}

/* ------------------------------------------------------------------ *
 * ⑥ metrics（§3.4：十项定义 + 三枚派生集合 + 派生关系本身）
 * ------------------------------------------------------------------ */

function metricsFamily() {
  const defs = shared.METRIC_WHITELIST.map((d) => ({ ...clone(d) }));
  return {
    keys: clone(shared.METRIC_KEYS),
    definitions: defs,
    overlayKeys: clone(shared.OVERLAY_METRIC_KEYS),
    enhancerOnlyKeys: clone(shared.ENHANCER_ONLY_KEYS),
    overlayDefaultOrder: clone(shared.overlayDefaultMetricKeys()),
    overlayForbiddenKeys: clone(shared.overlayForbiddenMetricKeys()),
    /** 派生关系要写进件里：Go 手抄结果表 = 字段表一改就分叉（§6.2 metrics 行） */
    derivation: {
      overlayKeys: "definitions.filter(layer === 'overlay').map(key)",
      enhancerOnlyKeys: "definitions.filter(enhancerOnly === true).map(key)",
      overlayDefaultOrder: "definitions.filter(layer === 'overlay' && defaultOn === true).map(key)",
      overlayForbiddenKeys: "keys.filter(k => !overlayKeys.includes(k))",
    },
    officialMessageTypes: clone(shared.OFFICIAL_MESSAGE_TYPES),
    enhancerEventTypes: clone(shared.ENHANCER_EVENT_TYPES),
    definitionFields: Object.keys(defs[0]),
  };
}

/* ------------------------------------------------------------------ *
 * ⑩ cli（§4.6 / §9.3：旗标面、横幅形制、状态载荷键、退出码、「入口只退一次」）
 * ------------------------------------------------------------------ */

/** 入口旗标表：`kind` 区分「带值」与「布尔」；带值旗标的「未给」必须留 nil / undefined */
const CLI_FLAGS = [
  { name: "--serve", kind: "bool", note: "不给就只打印状态，绝不绑端（DEC-43 的假成功面）" },
  { name: "--host", kind: "value", note: "只接受环回；非环回由 evaluateBind 拒" },
  { name: "--port", kind: "value", note: "非有限数 / 小数 / 带尾巴的一律按未给处理" },
  { name: "--loose-port", kind: "bool", note: "关掉 strictPort" },
  { name: "--source", kind: "value", note: "只认 SOURCE_KINDS 三枚，别的值按未给" },
  { name: "--seed", kind: "value", note: "桩源种子" },
  { name: "--pace", kind: "value", note: "时间线倍速" },
  { name: "--heartbeat", kind: "value", note: "0 = 关心跳，与「未给」可区分（?? 语义）" },
  { name: "--json", kind: "bool", note: "状态模式改出脱敏 JSON" },
  {
    name: "--config-dir",
    kind: "value",
    note: "配置目录覆写；旗标 > env > 仓根 > exe 旁挂，空白值按未给（DEC-90）",
  },
  {
    name: "--data-dir",
    kind: "value",
    note: "数据目录覆写；与 --config-dir 各按四层独立定，给了前者不会把后者带过去",
  },
];

/** 配置态（退役前现读 apps/gateway/src/bootstrap.ts 的 BootstrapState 联合，三枚；现役同名三态在 internal/runtimecfg.State） */
const BOOTSTRAP_STATES = ["ready", "unconfigured", "invalid"];

/** 不带 --serve 的状态文本（逐字，runner 抄的就是这几行；issue 行按条重复） */
const STATUS_TEXT_LINES = [
  "gateway · 配置状态：{state}",
  "  {message}",
  "  [{code}] {issuePath} — {issueMessage}",
  "  契约：envelope v{envelopeVersion} · 指标白名单 {metricCount} 项 · 槽位 {slotNames}",
  "  未启动服务；加 --serve 起 WebSocket 与状态端点（docs/03 T-1.2）",
];

/** 已启动横幅六行：键名后的对齐空格也是 runner 的抄写面 */
const BANNER_LINES = [
  "gateway · 已启动（只绑环回，Ctrl-C 结束）",
  "  ws:     {bound.wsUrl}",
  "  status: {bound.statusUrl}",
  "  logs:   {statusUrlBase}/logs/export",
  "  source: {kind} · 配置状态 {configState}",
  "  {bootstrapMessage}",
];

function cliFamily() {
  return {
    flags: CLI_FLAGS,
    flagCount: CLI_FLAGS.length,
    valueFlags: CLI_FLAGS.filter((f) => f.kind === "value").map((f) => f.name),
    boolFlags: CLI_FLAGS.filter((f) => f.kind === "bool").map((f) => f.name),
    unknownFlagPolicy: "静默忽略：未知旗标不报错、不吞后续取值（换标准 flag 包就变行为差异）",
    unsetSemantics: [
      "旗标在末尾且没值 ⇒ 按未给",
      "值非有限数（NaN / Infinity / 小数 / 带尾巴）⇒ 按未给",
      "未给的带值旗标必须留 nil / undefined，否则回落配置值的 ?? 被吃掉",
    ],
    sourceValues: [...shared.SOURCE_KINDS],
    states: BOOTSTRAP_STATES,
    statusTextLines: STATUS_TEXT_LINES,
    statusJsonKeys: ["state", "message", "missing", "issues", "source", "thresholds", "room"],
    /** issue 出线上只带三键：expected / received 属正文，不外发 */
    issueKeys: ["path", "code", "message"],
    roomProjectionKeys: ["idRef", "codeRef", "summary"],
    banner: { lines: BANNER_LINES, keys: ["ws", "status", "logs", "source"] },
    failurePayload: {
      serveKeys: ["ok", "code", "reason"],
      okIsFalse: true,
      note: "失败只出这一份 JSON，不得再打启动横幅（否则 runner 误判成功）",
    },
    exitCodes: { status: 0, serveFailure: 1 },
    /** 「入口只退一次」的源码锁（REQ-27）：TS 网关退役后运行路径上只剩 Go 一枚入口（DEC-89） */
    entryLock: {
      go: { file: "cmd/lh-gateway/main.go", osExit: 1, panic: 0, funcMain: 1 },
    },
    noEmitContractFlagNote:
      "入口不许新增 --emit-contract 一类旗标：那是第二份对外契约面，契约件走 npm run gen 的只读面",
  };
}

/* ------------------------------------------------------------------ *
 * ⑪ stub（§3.8：同一 (seed, giftCoin) 的确定形制、引用 id 模板、桩源原因码）
 * ------------------------------------------------------------------ */

/**
 * 三枚时间线读数按现盘实测落表（配方 = `{atMs}#{kind}#{role}` 以 `|` 连接）。
 * TS 侧 `buildStubTimeline().steps` 与 Go 侧 `Timeline.TimelineDigest()` 现读逐字一致。
 */
const STUB_VECTORS = [
  {
    seed: 0,
    giftCoin: 1000,
    spanMs: 31952,
    degraded: { fromMs: 23693, toMs: 29693 },
    digest:
      "0#event#live-start|808#event#chat-raw|1869#event#chat-raw|3403#event#chat-raw|4469#event#chat-raw|5466#event#chat-cmd|5992#event#chat-cmd|6980#event#chat-cmd|8642#event#guard|9570#event#follow|10315#event#gift-under|11228#event#gift-at|12190#event#gift-over|12664#event#gift-batch|13511#event#enter|13992#event#enter|14944#event#super-chat|16352#event#extended|17839#event#extended|19340#event#extended|20617#event#like|21182#event#like|22010#event#like|23693#status#degraded|29693#status#recovered|30093#event#like|30996#event#pin|31952#event#live-end",
  },
  {
    seed: 7,
    giftCoin: 5000,
    spanMs: 36139,
    degraded: { fromMs: 24372, toMs: 32372 },
    digest:
      "0#event#live-start|1223#event#chat-raw|1853#event#chat-raw|2884#event#chat-raw|4028#event#chat-raw|4674#event#chat-cmd|6015#event#chat-cmd|6767#event#chat-cmd|8882#event#guard|10105#event#follow|10781#event#gift-under|11407#event#gift-at|12160#event#gift-over|12845#event#gift-batch|13787#event#enter|14376#event#enter|15768#event#super-chat|17333#event#extended|18887#event#extended|20242#event#extended|21606#event#like|22229#event#like|22707#event#like|24372#status#degraded|32372#status#recovered|32772#event#like|34527#event#pin|36139#event#live-end",
  },
  {
    seed: 42,
    giftCoin: 5000,
    spanMs: 32240,
    degraded: { fromMs: 24605, toMs: 29605 },
    digest:
      "0#event#live-start|1551#event#chat-raw|2854#event#chat-raw|3910#event#chat-raw|5385#event#chat-raw|6141#event#chat-cmd|7543#event#chat-cmd|8658#event#chat-cmd|10663#event#guard|11716#event#follow|12297#event#gift-under|13488#event#gift-at|14436#event#gift-over|15190#event#gift-batch|15580#event#enter|16466#event#enter|18141#event#super-chat|19377#event#extended|20404#event#extended|20913#event#extended|21671#event#like|22761#event#like|23190#event#like|24605#status#degraded|29605#status#recovered|30005#event#like|31237#event#pin|32240#event#live-end",
  },
];

/** 角色出现次数：与 seed 无关（条数固定、时刻随种子变），三枚向量共此一份 */
const STUB_ROLE_COUNTS = {
  "live-start": 1,
  "chat-raw": 4,
  "chat-cmd": 3,
  guard: 1,
  "gift-under": 1,
  "gift-at": 1,
  "gift-over": 1,
  "gift-batch": 1,
  follow: 1,
  enter: 2,
  "super-chat": 1,
  like: 4,
  extended: 3,
  degraded: 1,
  recovered: 1,
  pin: 1,
  "live-end": 1,
};

function stubFamily() {
  return {
    digestRecipe: "{atMs}#{kind}#{role} 以 | 连接（kind ∈ event / status）",
    vectors: STUB_VECTORS,
    roleCounts: { ...STUB_ROLE_COUNTS },
    roleOrder: Object.keys(STUB_ROLE_COUNTS),
    stepCount: STUB_VECTORS[0].digest.split("|").length,
    invariants: [
      "同一 (seed, giftCoin) 两次构造逐字一致；换 seed 内容不同（REQ-25）",
      "gift-under / gift-at / gift-over 三枚围绕 giftCoin 边界：阈值改了指的就是这三条",
      "degraded 窗口在 recovered 之前；pin 的 refId 一定落在候选编号空间内",
    ],
    actorOpenId: {
      template: "stub-openid-{letter}{base36}{digit}",
      letters: ["v", "k", "m", "t", "m", "q"],
      digits: ["1", "2", "3", "4", "7", "8"],
      indexRule: "base36 段 = (actorIndex + 1).toString(36)",
      uidRule: "index % 3 !== 0 才带 uid（REQ-35 / DEC-25 的负样本来源）",
      nicknameRule: "index % 4 !== 3 才带 nickname（至少一个 actor 只有 openId）",
    },
    candidateRefId: {
      template: "ask-{short}-{ordinal}",
      shortOf: { "chat.cmd": "cmd", "chat.raw": "raw" },
      parsePattern: "^ask-(cmd|raw)-([0-9]{1,4})$",
      ordinalSpace: "chat.cmd 与 chat.raw 合并计数，不是每类各数一遍",
      vectors: [
        { type: "chat.cmd", ordinal: 0, expect: "ask-cmd-0" },
        { type: "chat.raw", ordinal: 12, expect: "ask-raw-12" },
      ],
      rejectVectors: ["ask-open-1", "ask-cmd-12345", "ask-cmd-", "raw-1"],
    },
    reasonCodes: [
      "stub-not-started",
      "stub-link-up",
      "stub-link-drop",
      "stub-link-restored",
      "stub-session-ended",
      "stub-source-stopped",
    ],
    /** 链路态四枚：TS 侧是 `LinkStatus["state"]` 的类型联合（产物里被擦掉），Go 侧是 LinkStates 表 */
    linkStates: ["connected", "degraded", "disconnected", "unconfigured"],
    implementations: { ...shared.SOURCE_KIND_TO_IMPLEMENTATION },
    unavailablePlaceholder: "官方通道今天仍是「桩源 + 不可用占位」的终态（边界 5：不随批）",
  };
}

/* ------------------------------------------------------------------ *
 * 装配与渲染
 * ------------------------------------------------------------------ */

/** §6.2 的族序（产出物的键序就是它，两侧对账都按这把尺） */
export const CONTRACT_FAMILIES = [
  "envelope",
  "events",
  "metrics",
  "configFields",
  "ports",
  "launchers",
  "transport",
  "persist",
  "storage",
  "redact",
  "cli",
  "stub",
];

export function buildContractPack() {
  const families = {
    envelope: envelopeFamily(),
    events: eventsFamily(),
    metrics: metricsFamily(),
    configFields: configFamily(),
    ports: portsFamily(),
    launchers: launchersFamily(),
    transport: transportFamily(),
    persist: persistFamily(),
    storage: storageFamily(),
    redact: redactFamily(),
    cli: cliFamily(),
    stub: stubFamily(),
  };
  for (const name of CONTRACT_FAMILIES) {
    if (!families[name]) throw new Error(`契约族 ${name} 没有实现，装配表过期`);
  }
  return {
    meta: {
      marker: GENERATED_MARKER,
      schema: "gateway-contract-pack/v1",
      generator: "scripts/lib/contract-pack.mjs",
      regenerate: "npm run gen",
      check: "npm run gen:check",
      consumers: [
        "test/contract-pack.test.mjs（TS 侧对账）",
        "internal/contract/contract_pack_test.go（Go 侧对账）",
      ],
      /** 取数档位（§6.2）：derive = 现算自活下来的单源，pin = 按现盘读数落表 */
      provenance: {
        derive: ["envelope", "events", "metrics", "configFields", "ports", "launchers"],
        pin: ["transport", "persist", "storage", "redact", "cli", "stub"],
        deriveSources: [
          "packages/shared（@soforge/live-layout-shared/server）",
          "apps/live/vite.config.ts 的 input 表 + apps/console/vite.config.ts 的单入口 + apps/console/src/routes.tsx 的页面路由（入口清单的唯一来源，DEC-86）",
          "scripts/lib/dev.mjs（dev 旗标与 splitArgs 形制）+ cmd/lh-dev/main.go（角色表）+ internal/launch（账本、指纹）",
          "packages/stage/src/vite/gateway-inject.ts（注入位的 env 键名）",
        ],
        pinNote:
          "落表族按切换前的现盘读数冻结；switch-3 起由 Go 侧 go test 对账（contract_pack_test.go 与各包 pack 对齐测试），TS 那棵树保留一个评审周期",
      },
      fixtureHygiene:
        '键名以 Parts 结尾的是分段数组，消费侧 join("") 后使用；6–10 位整数走 10 幂字符串、字节量走 KiB。本件在 source 扫描面里，形制违规由 npm run lint 判红，不用豁免位',
      familyOrder: CONTRACT_FAMILIES,
      numberForms: {
        "10 幂字符串": "6–10 位整数的 10 幂形制（如 1e6）；消费侧 Number / ParseFloat 还原",
        KiB: "{ KiB, assert } 对象；实现值 = KiB * 1024",
        原样数字: "4 位及以下与 13 位毫秒时间戳（后者不会被 6–10 位判据命中）",
      },
    },
    ...Object.fromEntries(CONTRACT_FAMILIES.map((name) => [name, families[name]])),
  };
}

/**
 * 渲染产物文本。
 *
 * 末尾用仓库自己的规则表复扫一遍（`scanText`）：本件落进 `source` 面，夹具形制错了必须**在生成时**
 * 就说出来，而不是等 `npm run lint` 在别的时间、别的地方报一串看不出成因的红。
 */
export function renderContractPack() {
  const text = `${JSON.stringify(buildContractPack(), null, 2)}\n`;
  const scopes = scopesOf(CONTRACT_REL, text);
  if (!scopes.includes("source")) {
    throw new Error(
      `契约件落点 ${CONTRACT_REL} 未被判为 source 面（${scopes.join("/")}），卫生自检形同虚设`,
    );
  }
  const hits = scanText(text, { scopes, file: CONTRACT_REL });
  if (hits.length > 0) {
    const detail = hits
      .slice(0, 8)
      .map((h) => `第 ${h.line} 行 [${h.ruleId}] ${h.excerpt}`)
      .join("；");
    throw new Error(
      `契约件自身撞了仓库规则表（${hits.length} 处）：${detail}\n下一步：按 fixtureHygiene 改写夹具（分段 / 10 幂 / KiB），不要加豁免`,
    );
  }
  return text;
}

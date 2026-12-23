/**
 * 契约件的 TS 侧对账（docs/design/go-gateway-migration.md §6.3 的「TS 侧」那一臂）
 *
 * oracle 是 `contract/gateway-v1.json` 那份**文件**，不是本仓任何一方的实现：
 * - Go 漂移 → `go test ./internal/contract` 红（`internal/contract/contract_pack_test.go`）；
 * - TS 漂移 → 本件红（下面每一族都拿现盘运行期读数与文件逐条比）；
 * - 两边同错 → 文件与 TS 现盘的差还在，由 `npm run gen:check` 的字节比对兜住（第三条臂）。
 * 三条臂里前两条各自独立咬得住，所以本件**不**依赖 Go 工具链在场（缺 go 时 `go test` 那条红
 * 由 `npm run test:go` 说，不在这里重复）。
 *
 * 两档取数在文件里就分好了（`meta.provenance.derive` / `.pin`）：
 * - 派生族的单一来源是 `packages/shared` 与 vite 的 input 表，本件从 `@soforge/live-layout-shared/server`
 *   与 `scripts/lib/dev.mjs` 现读对账；
 * - 落表族的值来自 `apps/gateway/src`，本件 import `dist/gateway/**` 重跑向量——
 *   **这一档的用例与那 12 个旧网关测试同批失效**（switch-3 摘 `build:gateway` 时 `dist/gateway/index.js`
 *   不再产出，模块解析阶段就红）。这不是遗漏：规格 §5.4 的「共同说明」要求切换与处置同批，
 *   留给 switch-3 的清单里点名了本件的哪几条要摘。
 *
 * 反空断言（§6.3 ③）：每条臂都写成 `checkXxx(p)` 纯函数，最后一族用例把文件里的值改错再喂
 * **同一个函数**，要求逐族报红——照 `test/build-outdir.test.mjs` 与 `test/bundle-purity.test.mjs`
 * 的「尺子是准的」写法。只断「文件存在」或只断「条数 ≥ 下限」的闸门，在生成器坏掉的那天一样绿。
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as shared from "@soforge/live-layout-shared/server";
import {
  CLOSE_POLICY,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_LOG_LEVEL,
  DEFAULT_MAX_PAYLOAD,
  DEFAULT_PONG_TIMEOUT_MS,
  GatewayLogger,
  Hub,
  HUB_RING_CAPACITY,
  LOG_EXPORT_PATH,
  ManualScheduler,
  MAX_CONNECTIONS_PER_VIEW,
  MAX_UNDECLARED_CONNECTIONS,
  PERSIST_LIMITS,
  REDACTED_MARK,
  SOURCE_KINDS,
  STATUS_PATH,
  STATUS_STREAM_PATH,
  StubSource,
  WS_PATH,
  backupPathFor,
  buildStubTimeline,
  candidateRefId,
  configWriteAllowed,
  configWriteOrigins,
  findLeaks,
  gatewayConfigOrigin,
  gatewayPaths,
  isClean,
  isSecretKeyName,
  parseCandidateRefId,
  redactedStatus,
  redactRecord,
  scrubText,
  serialize,
  startGateway,
  timelineDigest,
} from "../dist/gateway/index.js";
import { parseServeFlags, serveBanner } from "../dist/gateway/main.js";
import { CONTRACT_FAMILIES, CONTRACT_REL } from "../scripts/lib/contract-pack.mjs";
import {
  commandMatchesFingerprint,
  devStatePath,
  gatewayServeArgs,
  parseOverlayEntries,
  pidFingerprint,
  splitArgs,
  viteServeArgs,
} from "../scripts/lib/dev.mjs";
import { listFiles } from "../scripts/lib/repo.mjs";
import { scanText, scopesOf } from "../scripts/lib/scan.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACK_ABS = join(REPO_ROOT, CONTRACT_REL);
const pack = JSON.parse(readFileSync(PACK_ABS, "utf8"));

/**
 * 件内记的 = 现盘跑的；不等就是契约漂移，报错里把两侧都打出来（评审只看红字要能自证）。
 * 用严格比较：件里的端口 / 计数是 JSON 数，宽松相等会让 "5310" == 5310 这类形制落差静默放行。
 */
function eq(recorded, live, what) {
  assert.deepStrictEqual(
    live,
    recorded,
    `契约件与 TS 现盘分叉：${what}\n  件内 ${JSON.stringify(recorded)}\n  现盘 ${JSON.stringify(live)}`,
  );
}

/**
 * 上线形制：实现里「有键但值是 undefined」（`{ actor: undefined }`）经 JSON 序列化后键会消失，
 * 而契约件是 JSON——所以两侧真正共享的是这一形制。只在返回结构化对象的实现处套它，
 * 其余比较仍走 eq，免得这层投影把别的落差一起抹平。
 */
function wire(value) {
  if (Array.isArray(value)) return value.map(wire);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = wire(v);
    }
    return out;
  }
  return value;
}

/** 件里的 10 幂字符串（`"1e6"`）还原成数；≤4 位与 13 位毫秒原样落表（meta.numberForms） */
function numOf(value) {
  return typeof value === "string" ? Number(value) : value;
}
/** 件里的 `{ KiB, assert }` 还原成实现值 */
function bytesOf(form) {
  return form.KiB * 1024;
}
/** `*Parts` 数组（含嵌套）拼回原串——件内不许出现完整形制，见 meta.fixtureHygiene */
function joinParts(parts) {
  return parts.flat(Infinity).join("");
}

/* ------------------------------------------------------------------ *
 * 1. 文件在盘、可解析、族序与每族条目下限
 * ------------------------------------------------------------------ */

/**
 * 每族的可判条目数下限：不是「等于本批快照数」（那会随轮次腐烂），是「少到这个量级就是漏装配」
 * 的量级闸。读数取自现盘产物的实际形状，上限侧由 §6.5 的注入红证负责。
 */
const FAMILY_FLOORS = [
  ["envelope", (f) => f.vectors.length, 8],
  ["events", (f) => f.vectors.length, 20],
  ["metrics", (f) => f.definitions.length, 10],
  ["configFields", (f) => f.rows.length, 20],
  ["ports", (f) => Object.keys(f.defaults).length + 2, 4],
  ["launchers", (f) => f.names.length + f.overlayEntries.length, 8],
  ["transport", (f) => f.statusShape.top.length, 10],
  ["persist", (f) => Object.keys(f.files).length + Object.keys(f.reasonCodes).length, 8],
  ["redact", (f) => f.vectors.length + f.maskVectors.length, 12],
  ["cli", (f) => f.flags.length, 8],
  ["stub", (f) => f.vectors.length, 3],
];

function checkPackShape(p) {
  assert.equal(
    p.meta.schema,
    "gateway-contract-pack/v1",
    `契约件的 schema 标识变了：${p.meta.schema}`,
  );
  assert.match(p.meta.marker, /GENERATED/, "产物头的 GENERATED 标记不见了（会被当手工件改）");
  eq(p.meta.familyOrder, CONTRACT_FAMILIES, "meta.familyOrder 与 §6.2 的族序表");
  assert.equal(
    Object.keys(p).filter((k) => k !== "meta").length,
    CONTRACT_FAMILIES.length,
    "产物里的族数与族序表不符（多一族＝有人手改了产物，少一族＝装配表漏了）",
  );
  for (const [name, count, floor] of FAMILY_FLOORS) {
    assert.ok(p[name], `契约族 ${name} 在产物里缺失`);
    const got = count(p[name]);
    assert.ok(
      got >= floor,
      `族 ${name} 的可判条目只有 ${got} 条，低于下限 ${floor} 条——生成器大概率漏装配了一整段`,
    );
  }
  // 取数档位必须把十一族分完，否则「哪一族该由谁对账」失去依据
  eq(
    [...p.meta.provenance.derive, ...p.meta.provenance.pin].sort(),
    [...CONTRACT_FAMILIES].sort(),
    "meta.provenance 的 derive+pin 两档并集与族序表",
  );
}

test("契约件在盘、可解析，族序就是 §6.2 的那把尺，每族条目数达下限", () => {
  assert.ok(existsSync(PACK_ABS), `${CONTRACT_REL} 不在盘——先跑 npm run gen（产物在跟踪路径上）`);
  checkPackShape(pack);
  // §6.2 修订轮点名的必载族：端口单源在跨语言之后只剩这一处落脚点
  assert.ok(pack.ports.defaults.gateway > 0, "ports 族没带默认端口——§9.6 项 1 的三值对账失去靶");
  assert.ok(
    pack.launchers.overlayEntries.length >= pack.launchers.entryCountFloor,
    "overlay 入口清单少于下限——五枚 HTML 的名单源不见了",
  );
  // 夹具卫生：产物自己必须在 source 扫描面里，否则 §6.2 末那条约束是空话
  assert.ok(
    scopesOf(CONTRACT_REL, readFileSync(PACK_ABS, "utf8")).includes("source"),
    `${CONTRACT_REL} 未被判为 source 面——生成时的卫生自检形同虚设`,
  );
});

/* ------------------------------------------------------------------ *
 * 2. envelope（§3.1 / §3.2）
 * ------------------------------------------------------------------ */

function checkEnvelope(p) {
  eq(p.envelope.version, shared.ENVELOPE_VERSION, "envelope.version");
  eq(
    p.envelope.supportedVersions,
    shared.SUPPORTED_ENVELOPE_VERSIONS,
    "SUPPORTED_ENVELOPE_VERSIONS",
  );
  eq(p.envelope.fields, shared.ENVELOPE_FIELDS, "ENVELOPE_FIELDS 的字段序");
  eq(
    p.envelope.sources,
    [...shared.SOURCE_KINDS, "gateway"],
    "允许的上行 source（SOURCE_KINDS ∪ gateway）",
  );
  for (const v of p.envelope.vectors) {
    const got = shared.classifyEnvelope(v.input);
    // 件内只记判定轴（accepted / reason / detail），放行时实现还会带回 envelope——两侧按同一投影比
    const projection = Object.fromEntries(
      ["accepted", "reason", "detail"].filter((k) => k in got).map((k) => [k, got[k]]),
    );
    eq(v.expect, projection, `envelope 向量「${v.name}」的判定`);
    if (v.expect.accepted) {
      eq(v.input, wire(got.envelope), `envelope 向量「${v.name}」放行时必须原样带回信封`);
    }
  }
  const accepted = p.envelope.vectors.filter((v) => v.expect.accepted).length;
  assert.ok(accepted >= 1, "envelope 向量族一条正向都没有——负样本无法归因");
  assert.ok(
    p.envelope.vectors.length - accepted >= 3,
    "envelope 向量的负样本少于三枚，拒因轴覆盖不到 §3.2 的三条 reason",
  );
}

test("envelope 族：版本表 / 字段序 / 判定序与 shared 现盘逐条一致（16 枚向量重跑）", () => {
  checkEnvelope(pack);
});

/* ------------------------------------------------------------------ *
 * 3. events（§3.3）
 * ------------------------------------------------------------------ */

function checkEvents(p) {
  eq(p.events.eventTypes, [...shared.EVENT_TYPES], "EVENT_TYPES 名单与顺序");
  eq(p.events.controlTypes, [...shared.CONTROL_TYPES], "CONTROL_TYPES 名单与顺序");
  eq(p.events.wireTypes, [...shared.WIRE_TYPES], "WIRE_TYPES = 事件 11 + 控制 11");
  eq(p.events.overlayEventTypes, [...shared.OVERLAY_EVENT_TYPES], "上屏许可名单");
  eq(p.events.nonOverlayEventTypes, [...shared.NON_OVERLAY_EVENT_TYPES], "非上屏名单");
  eq(p.events.extendedMetricKeys, [...shared.EXTENDED_METRIC_KEYS], "扩展指标键");
  // §3.3 末那条「两份名单之和 ≠ 11」的缺口：件里记的缺项必须真的等于现盘的差集
  const listed = new Set([...p.events.overlayEventTypes, ...p.events.nonOverlayEventTypes]);
  eq(
    p.events.overlayListGap,
    p.events.eventTypes.filter((t) => !listed.has(t)),
    "上屏两表之和对 EVENT_TYPES 的缺口（缺 event.sc 那一枚）",
  );
  eq(p.events.defaultGiftCoin, shared.DEFAULT_GIFT_COIN, "DEFAULT_GIFT_COIN");
  eq(
    p.events.rundownTime.pattern,
    String(shared.RUNDOWN_TIME_PATTERN.source),
    "RUNDOWN_TIME_PATTERN 的源码串（件里存 source，不存 /.../ 字面）",
  );
  for (const t of [...p.events.rundownTime.accept, ...p.events.rundownTime.reject]) {
    assert.equal(
      new RegExp(p.events.rundownTime.pattern).test(t),
      shared.isRundownTime(t),
      `件内正则与 isRundownTime 对 "${t}" 的读数不一致（正则形制变了）`,
    );
  }
  eq(p.events.rundownTime.hint, shared.RUNDOWN_TIME_HINT, "RUNDOWN_TIME_HINT 文案");
  for (const t of p.events.rundownTime.accept) {
    assert.equal(shared.isRundownTime(t), true, `时间形制正样本 "${t}" 现盘不认`);
  }
  for (const t of p.events.rundownTime.reject) {
    assert.equal(shared.isRundownTime(t), false, `时间形制负样本 "${t}" 现盘放行了`);
  }
  assert.ok(
    p.events.giftThreshold.expression.includes(p.events.giftThreshold.compare),
    "件内口径表达式与它自述的比较符不一致",
  );
  for (const v of p.events.giftThreshold.vectors) {
    const coin = shared.giftQualifiedValue({ coinValue: v.coinValue, count: v.count });
    eq(coin, v.coinValue * v.count, `礼物流水口径 ${v.coinValue} × ${v.count}`);
    assert.equal(
      shared.isGiftQualified({ coinValue: v.coinValue, count: v.count }, v.giftCoin),
      v.qualified,
      `isGiftQualified(${v.coinValue}×${v.count} vs ${v.giftCoin}) 与件内 qualified 不符`,
    );
  }
  for (const v of p.events.vectors) {
    eq(v.expect, wire(shared.parseNormalized(v.input)), `events 向量「${v.name}」的解析`);
  }
  for (const acc of p.events.metricAccumulation) {
    const from = shared.emptyMetricMap();
    eq(acc.from, from, "指标累加向量的起点（空表）");
    // 件里的 to 记的是「解析后」的事件喂进累加器的结果（生成侧同一条路），所以这里先解析再累加
    const parsed = shared.parseNormalized({ t: acc.t, ...acc.payload });
    assert.equal(parsed.ok, true, `累加向量 ${acc.t} 的夹具现盘不再合法：${parsed.ignored}`);
    eq(
      acc.to,
      wire(shared.applyEventToMetrics(from, parsed.event)),
      `applyEventToMetrics(${acc.t})`,
    );
  }
  const ignored = new Set(p.events.vectors.map((v) => v.expect.ignored).filter(Boolean));
  for (const code of ignored) {
    assert.ok(p.events.ignoredCodes.includes(code), `向量跑出的 ignored "${code}" 不在件内清单里`);
  }
}

test("events 族：三族名单、上屏缺口、时间形制与 34 枚解析向量对 shared 现盘", () => {
  checkEvents(pack);
});

/* ------------------------------------------------------------------ *
 * 4. metrics（§3.4）——派生关系也要复算，不许抄结果表
 * ------------------------------------------------------------------ */

function checkMetrics(p) {
  eq(p.metrics.keys, [...shared.METRIC_KEYS], "METRIC_KEYS 顺序");
  const live = shared.METRIC_WHITELIST.map((d) => ({
    key: d.key,
    label: d.label,
    officialType: d.officialType ?? null,
    enhancerType: d.enhancerType ?? null,
    enhancerOnly: Boolean(d.enhancerOnly),
    defaultOn: Boolean(d.defaultOn),
    layer: d.layer,
    emptyForm: d.emptyForm,
    note: d.note,
  }));
  eq(p.metrics.definitions, live, "指标定义逐字段（十项）");
  eq(p.metrics.definitionFields, Object.keys(p.metrics.definitions[0]), "定义行的字段集");
  // 件里写了派生式，这里就按派生式现算一遍：抄来的结果表过不了这一关
  const defs = p.metrics.definitions;
  eq(
    p.metrics.overlayKeys,
    defs.filter((d) => d.layer === "overlay").map((d) => d.key),
    "overlayKeys 的派生",
  );
  eq(
    p.metrics.enhancerOnlyKeys,
    defs.filter((d) => d.enhancerOnly === true).map((d) => d.key),
    "enhancerOnlyKeys 的派生",
  );
  eq(
    p.metrics.overlayDefaultOrder,
    defs.filter((d) => d.layer === "overlay" && d.defaultOn === true).map((d) => d.key),
    "overlayDefaultOrder 的派生（默认六格序）",
  );
  eq(
    p.metrics.overlayForbiddenKeys,
    p.metrics.keys.filter((k) => !p.metrics.overlayKeys.includes(k)),
    "overlayForbiddenKeys 的派生",
  );
  eq(p.metrics.overlayKeys, [...shared.OVERLAY_METRIC_KEYS], "OVERLAY_METRIC_KEYS 现盘");
  eq(p.metrics.enhancerOnlyKeys, [...shared.ENHANCER_ONLY_KEYS], "ENHANCER_ONLY_KEYS 现盘");
  eq(
    p.metrics.overlayDefaultOrder,
    [...shared.overlayDefaultMetricKeys()],
    "overlayDefaultMetricKeys() 现盘",
  );
  eq(
    p.metrics.overlayForbiddenKeys,
    [...shared.overlayForbiddenMetricKeys()],
    "overlayForbiddenMetricKeys() 现盘",
  );
  eq(p.metrics.officialMessageTypes, [...shared.OFFICIAL_MESSAGE_TYPES], "官方消息类型表");
  eq(p.metrics.enhancerEventTypes, [...shared.ENHANCER_EVENT_TYPES], "增强器事件类型表");
}

test("metrics 族：十项定义逐字段对齐，三枚派生集合按件内派生式现算复现", () => {
  checkMetrics(pack);
});

/* ------------------------------------------------------------------ *
 * 5. configFields（§3.4 字段表 / 校验次序）
 * ------------------------------------------------------------------ */

/** 从 shared 的字段表递归展开成 `<path>` 集合（与件内 rows 同轴、不同实现路径） */
function fieldPaths(table, prefix = "") {
  const out = [];
  for (const [key, spec] of Object.entries(table)) {
    const path = prefix ? `${prefix}.${key}` : key;
    out.push(path);
    if (spec && typeof spec === "object" && spec.type === "object" && spec.properties) {
      out.push(...fieldPaths(spec.properties, path));
    }
  }
  return out;
}

function checkConfigFields(p) {
  eq(p.configFields.slotNames, [...shared.SLOT_NAMES], "SLOT_NAMES");
  eq(p.configFields.slotCoords, shared.SLOT_COORDS, "SLOT_COORDS");
  eq(p.configFields.defaultSlotZ, shared.DEFAULT_SLOT_Z, "DEFAULT_SLOT_Z");
  eq(p.configFields.docKeys, [...shared.DOC_KEYS], "DOC_KEYS（文档键）");
  eq(
    p.configFields.jsonSchemaTopKeys,
    Object.keys(shared.overlayConfigJsonSchema()),
    "overlayConfigJsonSchema() 的顶层键序",
  );
  // 字段表路径集必须是 schema 展开路径集的子集：件里记的是「校验器认识的字段」，
  // schema 额外把 layout.slots 的六个槽位与 theme 的叶子逐属性展开（多出来的那批不是漏行）
  const fromSchema = new Set(fieldPaths(shared.overlayConfigJsonSchema().properties));
  const rowPaths = new Set(p.configFields.rows.map((r) => r.path));
  assert.deepEqual(
    p.configFields.rows.map((r) => r.path).filter((x) => !fromSchema.has(x)),
    [],
    "字段表里有路径没进 overlayConfigJsonSchema——两份对外面分叉",
  );
  const extras = [...fromSchema].filter((x) => !rowPaths.has(x));
  assert.ok(
    extras.every((x) => x.startsWith("layout.slots.") || x.startsWith("theme.")),
    `schema 多出的路径不再是「槽位 / 主题展开」这一族：${extras.join(", ")}`,
  );
  assert.ok(extras.length > 0, "schema 的槽位展开不见了——比对退化成恒真");
  const kinds = new Set(p.configFields.rows.map((r) => r.kind));
  for (const kind of kinds) {
    assert.ok(
      p.configFields.leafKinds.includes(kind),
      `rows 里出现件外 kind "${kind}"，leafKinds 清单过期`,
    );
  }
  for (const v of p.configFields.vectors) {
    const got = shared.validateOverlayConfig(v.input);
    eq(v.expect.ok, got.ok, `configFields 向量「${v.name}」的 ok`);
    eq(
      v.expect.issues,
      got.issues.map((i) => ({ path: i.path, code: i.code })),
      `configFields 向量「${v.name}」的 issue 路径与码`,
    );
    for (const issue of got.issues) {
      assert.ok(
        p.configFields.issueCodes.includes(issue.code),
        `现盘跑出件外 issue code "${issue.code}"——IssueCode 联合与件分叉`,
      );
    }
  }
  // 示例配置本身是这道闸的正样本：它必须能通过，且不含任何真实凭据形制
  const example = shared.validateOverlayConfig(shared.exampleConfigObject());
  assert.equal(example.ok, true, "示例配置过不了自己的校验器");
}

test("configFields 族：27 行路径集与 JSON Schema 同源，13 枚向量重跑校验器", () => {
  checkConfigFields(pack);
});

/* ------------------------------------------------------------------ *
 * 6. ports（§2 项 7 / §9.6 项 1）
 * ------------------------------------------------------------------ */

function renderTemplate(template, port) {
  return template.replace("{port}", String(port));
}

function checkPorts(p) {
  eq(p.ports.defaults, { ...shared.DEFAULT_PORTS }, "DEFAULT_PORTS 两枚");
  eq(p.ports.loopbackHost, shared.LOOPBACK_HOST, "LOOPBACK_HOST");
  for (const port of [p.ports.defaults.gateway, p.ports.defaults.devServer, 9]) {
    eq(
      p.ports.wsUrlTemplate && renderTemplate(p.ports.wsUrlTemplate, port),
      shared.gatewayWsUrl(port),
      `网关 WS 拼法 @${port}`,
    );
    eq(
      p.ports.devUrlTemplate && renderTemplate(p.ports.devUrlTemplate, port),
      shared.devServerUrl(port),
      `Vite 源拼法 @${port}`,
    );
  }
  eq(p.ports.range.integerOnly, true, "端口只认整数（件内自述）");
  assert.ok(
    p.ports.range.max >= 65535 && p.ports.range.min >= 1,
    "端口区间写得比实现还窄，三值对账会指错方向",
  );
}

test("ports 族：两枚默认端口与 URL 模板由 shared 的拼法函数现场还原", () => {
  checkPorts(pack);
});

/* ------------------------------------------------------------------ *
 * 7. launchers（§9.2 / §9.3 / §9.6）
 * ------------------------------------------------------------------ */

function checkLaunchers(p) {
  const goText = readFileSync(join(REPO_ROOT, "scripts/lib/go.mjs"), "utf8");
  // 入口名单与产物目录从「唯一持有者」的源文本现读，不经 import：换一台机器上它也得同一枚
  const decl = /export const GO_COMMANDS = \[([^\]]*)\]/.exec(goText);
  assert.ok(decl, "scripts/lib/go.mjs 里找不到 `export const GO_COMMANDS = [...]`——单源换了形制");
  const names = [...decl[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(
    names.length >= 4 && names.every((n, i) => n === p.launchers.names[i]),
    `GO_COMMANDS 的源文本读数与件内 names 分叉：${names.join(",")}`,
  );
  assert.match(goText, new RegExp(`GO_OUTPUT_DIR = "${p.launchers.outputDir}"`), "产物目录单源");
  eq(p.launchers.buildTargets, ["lh-gateway"], "今天真正建得出来的入口（switch-2 才补齐）");
  for (const rel of p.launchers.artifactRel.win32) {
    assert.ok(rel.startsWith(`${p.launchers.outputDir}/`), `-o 落点越出产物目录：${rel}`);
    assert.ok(rel.endsWith(p.launchers.platformSuffix.win32), "Windows 产物名没带 .exe");
  }
  for (const rel of p.launchers.artifactRel.posix) {
    assert.equal(rel.endsWith(p.launchers.platformSuffix.posix), true, "POSIX 产物名不该带后缀");
    assert.equal(rel.endsWith(".exe"), false, "POSIX 侧混进了 Windows 后缀");
  }
  // 入口清单的唯一来源是 vite 的 input 表（边界 4：Go 侧不得再写一份）
  const viteText = readFileSync(join(REPO_ROOT, "apps/overlay/vite.config.ts"), "utf8");
  const entries = parseOverlayEntries(viteText);
  eq(
    p.launchers.overlayEntries,
    entries.map((e) => ({ key: e.key, file: e.file })),
    "overlay 入口清单（现读自 vite.config.ts 的 input 表）",
  );
  eq(
    p.launchers.entryRoles.map((r) => r.file),
    entries.map((e) => e.file),
    "入口清单与角色表同源（同一把尺，两处不许分叉）",
  );
  assert.equal(
    entries.some((e) => e.file === "index.html"),
    true,
    "input 表里找不到 index.html——清单源变了",
  );
  // env 键名：注入位与 runner 各写一次就变成两份真相
  const injectText = readFileSync(join(REPO_ROOT, "apps/overlay/gateway-inject.ts"), "utf8");
  assert.ok(
    injectText.includes(p.launchers.envKeys.gatewayPort),
    `gateway-inject.ts 里没有 ${p.launchers.envKeys.gatewayPort}`,
  );
  assert.ok(
    readFileSync(join(REPO_ROOT, "scripts/dev.mjs"), "utf8").includes(
      p.launchers.envKeys.gatewayPort,
    ),
    "dev runner 不再注入那个 env 键名",
  );
  eq(p.launchers.pidFingerprint.gateway, pidFingerprint("gateway"), "网关的 pid 指纹字面");
  eq(p.launchers.pidFingerprint.overlay, pidFingerprint("overlay"), "overlay 的 pid 指纹字面");
  for (const v of p.launchers.fingerprintNormalization.vectors) {
    eq(
      v.expect,
      commandMatchesFingerprint(v.command, p.launchers.pidFingerprint.gateway),
      `指纹归一化向量 "${v.command}"`,
    );
  }
  assert.ok(
    devStatePath(tmpdir()).replace(/\\/g, "/").endsWith(p.launchers.ledger.relativePath),
    `账本相对路径与 devStatePath() 现盘分叉：${devStatePath(tmpdir())}`,
  );
  for (const v of p.launchers.rejections) {
    assert.throws(
      () => splitArgs(v.argv),
      (error) => {
        assert.ok(
          String(error.message).includes(v.expect.messageIncludes),
          `拒参向量 ${v.argv.join(" ")} 的文案不含「${v.expect.messageIncludes}」：${error.message}`,
        );
        assert.ok(error instanceof Error, "拒参必须是 Error");
        return true;
      },
      `splitArgs(${v.argv.join(" ")}) 本该拒，却没抛`,
    );
  }
  const proj = p.launchers.splitArgsProjection;
  const asContract = (res) =>
    Object.fromEntries(
      Object.entries(res)
        .filter(([k]) => !proj.dropKeys.includes(k))
        .map(([k, v]) => [k, v === undefined ? proj.unsetTo : v]),
    );
  for (const v of p.launchers.acceptVectors) {
    eq(v.expect, asContract(splitArgs(v.argv)), `splitArgs(${JSON.stringify(v.argv)}) 的放行读数`);
  }
  assert.ok(
    "seen" in splitArgs([]),
    `投影声明要丢的 ${proj.dropKeys.join("/")} 已不在实现返回里，件里的 ${JSON.stringify(proj)} 该翻正`,
  );
  eq(p.launchers.gatewayServeArgs.empty, gatewayServeArgs({}), "不带端口时的网关旗标");
  eq(
    p.launchers.gatewayServeArgs.withPort,
    gatewayServeArgs({ port: numOf("9") }),
    "带端口时的网关旗标",
  );
  eq(
    p.launchers.viteServeArgs,
    viteServeArgs({ host: p.ports.loopbackHost, port: 9 }),
    "vite 的旗标集",
  );
}

test("launchers 族：入口清单从 vite input 表现读，旗标 / 账本 / 指纹对 scripts 现盘", () => {
  checkLaunchers(pack);
});

/* ------------------------------------------------------------------ *
 * 8. transport（§4.1 / §4.2 / §4.3）——真起网关，键序与拒因取自运行期
 * ------------------------------------------------------------------ */

function freePort(host) {
  return new Promise((res, rej) => {
    const probe = createServer();
    probe.once("error", rej);
    probe.listen(0, host, () => {
      const { port } = probe.address();
      probe.close(() => res(port));
    });
  });
}

/** 起网关的用例都要过这里：中途抛错时收尾面由 after() 兜住，否则监听套接字把测试进程挂住 */
const liveGateways = [];
after(async () => {
  while (liveGateways.length > 0) {
    const entry = liveGateways.pop();
    try {
      await entry.gw.close();
    } catch {
      /* 用例已在 finally 里关过：重复关闭不算失败 */
    }
    rmSync(entry.repoRoot, { recursive: true, force: true });
  }
});

async function bootGateway() {
  const port = await freePort("127.0.0.1");
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-pack-gw-"));
  const paths = gatewayPaths({ repoRoot });
  mkdirSync(paths.configDir, { recursive: true });
  const clock = { at: 1_700_000_000_000 };
  // logger 用现盘那枚：网关在监听成功那一刻就写 info，桩件少一个方法等于起网关失败
  const logger = new GatewayLogger({ sink: () => {}, now: () => clock.at });
  const started = await startGateway({
    host: "127.0.0.1",
    port,
    paths,
    logger,
    now: () => clock.at,
    scheduler: new ManualScheduler(),
    autoStartSource: false,
    heartbeatMs: 0,
    seed: 7,
  });
  assert.equal(started.ok, true, started.ok ? "" : started.reason);
  liveGateways.push({ gw: started.server, repoRoot });
  return { gw: started.server, repoRoot, port };
}

function checkTransportConstants(p) {
  eq(p.transport.paths.ws, WS_PATH, "WS 路径");
  eq(p.transport.paths.status, STATUS_PATH, "状态端点路径");
  eq(p.transport.paths.statusStream, STATUS_STREAM_PATH, "状态流路径");
  eq(p.transport.paths.logsExport, LOG_EXPORT_PATH, "日志导出路径");
  const b = p.transport.budgets;
  eq(numOf(b.heartbeatMs), DEFAULT_HEARTBEAT_MS, "心跳间隔默认值");
  eq(b.pongTimeoutMs, DEFAULT_PONG_TIMEOUT_MS, "pong 超时默认值");
  eq(bytesOf(b.maxPayload), DEFAULT_MAX_PAYLOAD, "单帧上限（KiB 轴还原）");
  eq(b.connectionsPerView, MAX_CONNECTIONS_PER_VIEW, "每视图连接预算");
  eq(b.undeclaredConnections, MAX_UNDECLARED_CONNECTIONS, "未声明连接预算");
  eq(b.hubRingCapacity, HUB_RING_CAPACITY, "回放环容量");
  eq(b.redactMaxDepth, depthMaxLive(), "脱敏递归深度上限（redactRecord 的轴）");
  eq(
    p.redact.thresholds.depthMax,
    b.redactMaxDepth,
    "件内两处深度上限自洽（redact.thresholds / transport.budgets）",
  );
  assert.equal(new Hub({}).capacity, b.hubRingCapacity, "未给容量退到默认（TS 的 undefined 轴）");
  assert.equal(new Hub({ capacity: 1 }).capacity, b.hubRingFloor, "容量下限钳制");
  // 「显式给 0」是两侧唯一不同的那一格：TS 读成显式值 → 钳到下限，Go 的零值只能读成「未设」→ 默认。
  // 件内 hubRingZeroValue 分侧记着，两侧各断自己那一枚（见该键的注释：这不是待修的分叉）
  assert.equal(new Hub({ capacity: 0 }).capacity, b.hubRingZeroValue.ts, "TS 侧显式 0 的读数");
  eq(p.transport.closeCodes.policy, CLOSE_POLICY, "策略违规的关闭码");
  eq(p.transport.logShape.defaultLevel, DEFAULT_LOG_LEVEL, "日志级别默认值");
  eq(
    p.transport.logShape.layers,
    logLayersFromSource(),
    "日志层名清单（现读自 logging.ts 的联合）",
  );
  eq(p.transport.logShape.layerCount, logLayersFromSource().length, "层数自述与层名清单");
  // NDJSON 的键序与「业务字段先铺」的写法：撞名时固定键赢，这条 runner 与审计页都抄它
  const line = JSON.parse(
    serialize({
      level: "info",
      ts: 1_700_000_000_000,
      layer: "hub",
      msg: "一行",
      fields: { likeTotal: 3, code: "zz9" },
    }),
  );
  eq(
    ["likeTotal", "code", "level", "ts", "layer", "msg"],
    Object.keys(line),
    "NDJSON 行的键序（业务字段先铺、固定键后写）",
  );
  eq(
    p.transport.logShape.fixedKeys.filter((k) => k !== "fields"),
    Object.keys(line).slice(-4),
    "固定键表的键名与序（业务字段之外的部分）",
  );
  assert.equal(
    Object.keys(line).includes("kind"),
    false,
    "NDJSON 的层名键是 layer，不是 kind——件与实现都按这个键名走",
  );
  // 写入前脱敏（redactionBeforeRing）：进环的已经是掩码，不是原文
  const captured = [];
  const logger = new GatewayLogger({ sink: (l) => captured.push(l), now: () => 1_700_000_000_000 });
  logger.log("info", "redact", `Cookie: ${["sess", "data=Ab1"].join("")}${["Cd2Ef3"].join("")}`, {
    code: ["zz", "9"].join(""),
  });
  assert.equal(
    p.transport.logShape.redactionBeforeRing,
    !captured[0].includes("zz9"),
    "写入前脱敏的读数与件内自述不符",
  );
  assert.match(captured[0], /set\(len=/, "字段值没被掩成 set(len=N) 形制");
  // 级别下限按行为探：info 被丢、warn 留下
  const ranked = [];
  const warnOnly = new GatewayLogger({ level: "warn", sink: (l) => ranked.push(l), now: () => 1 });
  warnOnly.log("info", "hub", "不该进环");
  warnOnly.log("warn", "hub", "该进环");
  eq(1, ranked.length, "级别下限只放过 warn 及以上");
  eq(
    p.transport.logShape.levels.indexOf(p.transport.logShape.defaultLevel) >= 0,
    true,
    "默认级别不在级别表里",
  );
}

/** 深度上限没有导出，按行为探两侧：`redactRecord(v, d)` 在 d > 上限时整棵换成 mark */
function depthMaxLive() {
  const probe = { token: "x" };
  for (let d = 0; d <= 10; d += 1) {
    assert.notEqual(
      redactRecord(probe, d),
      REDACTED_MARK,
      `深度 ${d} 就被整棵替换了，与件内上限不符`,
    );
    if (redactRecord(probe, d + 1) === REDACTED_MARK) return d;
  }
  assert.fail("探不到脱敏深度上限——redactRecord 的钳制形制变了");
}

/** `LogLayer` 在 TS 侧是纯类型（运行期没有导出），只能按源文本取 */
function logLayersFromSource() {
  const text = readFileSync(join(REPO_ROOT, "apps/gateway/src/logging.ts"), "utf8");
  const m = /export type LogLayer =([^;]+);/s.exec(text);
  assert.ok(
    m,
    "apps/gateway/src/logging.ts 里找不到 `export type LogLayer = ...;`——该臂的谓词过期",
  );
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

function checkOriginVectors(p) {
  const { port, host } = p.transport.origin.evaluatedAgainst;
  const origins = configWriteOrigins(port, host);
  eq(
    p.transport.origin.staticOrigins,
    [shared.devServerUrl(p.ports.defaults.devServer)],
    "静态 Vite 源一枚",
  );
  assert.ok(
    origins.includes(p.transport.origin.staticOrigins[0]),
    "现算名单里不含静态成员（Origin 门的第一条规则失效）",
  );
  for (const v of p.transport.origin.vectors) {
    eq(v.expect, configWriteAllowed(v.origin, origins), `Origin 向量 ${String(v.origin)}`);
  }
  for (const inv of p.transport.origin.sameOriginInvariant) {
    const a = gatewayConfigOrigin(port, inv.host);
    const b = gatewayConfigOrigin(port, inv.expectSameAs);
    assert.equal(
      a,
      b,
      `同源两处写法（${inv.host} / ${inv.expectSameAs}）必须产出同一个源：${a} vs ${b}`,
    );
    assert.equal(
      a,
      inv.expectTemplate.replace("{port}", String(port)),
      `同源拼法与件内模板不符：${a}`,
    );
  }
}

/**
 * 运行期那一臂单独成函数：`/status` 的键序与拒因只能来自真起网关，注入臂要红就必须调得到它。
 * 件里的 rejections 条目带 `when`（那句是给人看的触发条件），对账只比运行期真回的两轴。
 */
async function checkTransportRuntime(p) {
  const rejectionPair = (r) => ({ status: r.status, error: r.error });
  const { gw, repoRoot, port } = await bootGateway();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`);
    assert.equal(res.status, 200, "状态端点没应答");
    const body = await res.json();
    eq(p.transport.statusShape.top, Object.keys(body), "/status 顶层键序（运行期读数）");
    for (const [block, order] of [
      ["bind", p.transport.statusShape.bind],
      ["heartbeat", p.transport.statusShape.heartbeat],
      ["filter", p.transport.statusShape.filter],
      ["rundown", p.transport.statusShape.rundown],
      ["redaction", p.transport.statusShape.redaction],
    ]) {
      if (body[block] && typeof body[block] === "object") {
        eq(order, Object.keys(body[block]), `/status 的 ${block} 子块键序`);
      }
    }
    // 件内记的三枚拒因里，403 属「对端不是环回」——本机起不了非环回对端，只重跑可达的两枚
    const post = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`, { method: "POST" });
    eq(
      rejectionPair(p.transport.http.rejections.find((r) => r.status === 405)),
      { status: post.status, error: (await post.json()).error },
      "非 GET/HEAD 的拒因形制",
    );
    const missing = await fetch(`http://127.0.0.1:${port}/nope`);
    eq(
      rejectionPair(p.transport.http.rejections.find((r) => r.status === 404)),
      { status: missing.status, error: (await missing.json()).error },
      "未知路径的拒因形制",
    );
    eq(p.transport.http.allowedMethods.includes("HEAD"), true, "HEAD 许可变了（件内清单过期）");
    const head = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`, { method: "HEAD" });
    eq(head.status, 200, "HEAD 现盘不再放行，与件内 allowedMethods 分叉");
  } finally {
    await gw.close();
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

test("transport 族：/status 键序与 405/404 取自真起网关的运行期读数，Origin 五向量重跑", async () => {
  checkTransportConstants(pack);
  checkOriginVectors(pack);
  await checkTransportRuntime(pack);
});

/* ------------------------------------------------------------------ *
 * 9. persist（§4.4）
 * ------------------------------------------------------------------ */

function checkPersist(p) {
  eq(p.persist.files.configFile, "overlay.config.local.json", "配置文件名（.local. 词段）");
  eq(p.persist.files.secretsFile, shared.SECRETS_FILE_NAME, "密钥文件名与 shared 单源");
  eq(p.persist.files.filterFile, "danmaku-filter.local.txt", "名单文件名");
  eq(p.persist.files.rundownFile, "rundown.local.json", "当日计划文件名");
  for (const v of p.persist.backup.vectors) {
    eq(v.expect, backupPathFor(v.file), `备份名向量 "${v.file}"（现盘 basename 轴）`);
  }
  eq(p.persist.limits.rundownMaxItems, numOf(PERSIST_LIMITS.rundownMaxItems), "当日计划条数上界");
  eq(p.persist.limits.rundownTextMaxChars, PERSIST_LIMITS.rundownTextMaxChars, "单行字数上界");
  eq(bytesOf(p.persist.limits.rundownMaxBytes), PERSIST_LIMITS.rundownMaxBytes, "整份计划字节上界");
  eq(p.persist.limits.filterLineMaxChars, PERSIST_LIMITS.filterLineMaxChars, "名单行字数上界");
  eq(
    bytesOf(p.persist.limits.filterFileMaxBytes),
    PERSIST_LIMITS.filterFileMaxBytes,
    "名单文件字节上界",
  );
  assert.ok(
    p.persist.reasonCodes.rundown.length >= 8,
    "拒因码清单少到不可信（限域/形状两轴都要在）",
  );
  assert.ok(
    p.persist.reasonCodes.confinement.includes("outside-config-dir"),
    "限域拒因缺了路径轴——越界写盘会没有对应用语",
  );
}

test("persist 族：四个本机文件名、五枚备份向量与 PERSIST_LIMITS 五值对 dist/gateway 现盘", () => {
  checkPersist(pack);
});

/* ------------------------------------------------------------------ *
 * 10. redact（§4.5）
 * ------------------------------------------------------------------ */

function checkRedact(p) {
  eq(p.redact.mark, REDACTED_MARK, "脱敏标记字面");
  eq(p.redact.thresholds.entropyMinChars, 28, "高熵阈值（件内自述的 28 位）");
  eq(p.redact.thresholds.roomDigitMin, 6, "房间号形制下界");
  eq(p.redact.thresholds.roomDigitMax, 10, "房间号形制上界");
  for (const v of p.redact.maskVectors) {
    const args = v.args.map((a) => (Array.isArray(a) ? joinParts(a) : a));
    eq(v.expect, shared.maskSecret(...args), `maskSecret(${JSON.stringify(args)})`);
  }
  for (const key of p.redact.keyNames.exact) {
    assert.equal(isSecretKeyName(key), true, `件内敏感键名 "${key}" 现盘不认`);
  }
  for (const key of p.redact.keyNames.benignExact) {
    assert.equal(isSecretKeyName(key), false, `件内良性键名 "${key}" 现盘判成敏感（假阳性）`);
  }
  for (const key of p.redact.keyNames.partialSamples) {
    assert.equal(isSecretKeyName(key), true, `部分匹配键名 "${key}" 现盘不认`);
  }
  for (const key of p.redact.keyNames.benignPartialSamples) {
    assert.equal(isSecretKeyName(key), false, `良性样本 "${key}" 现盘判成敏感——后缀轴过宽`);
  }
  for (const v of p.redact.vectors) {
    const input = joinParts(v.inputParts);
    const kinds = findLeaks(input).map((l) => l.kind);
    // 类型集是集合不是序（件里同一口径）：先断无重复，再按字典序对账
    assert.equal(new Set(kinds).size, kinds.length, `findLeaks 对「${v.name}」返回了重复类型`);
    eq(v.expect.leakKinds, [...kinds].sort(), `findLeaks(泄漏向量「${v.name}」) 的类型集`);
    eq(v.expect.afterScrubIsClean, isClean(scrubText(input)), `scrubText 后是否干净「${v.name}」`);
    eq(v.expect.changes, scrubText(input) !== input, `scrubText 是否改写了正文「${v.name}」`);
    for (const kind of kinds) {
      assert.ok(p.redact.leakKinds.includes(kind), `现盘跑出件外泄漏类型 "${kind}"`);
    }
  }
  const forms = p.redact.benignNumbers.outputForms;
  for (const v of p.redact.benignNumbers.vectors) {
    const value = joinParts(v.valueParts);
    const record = { [v.key]: value };
    const out = redactRecord(record);
    const want =
      v.expectForm === "kept"
        ? value
        : v.expectForm === "byShape"
          ? forms.byShape.replace("{mark}", p.redact.mark).replace("{digits}", String(value.length))
          : forms.byKeyName.replace("{chars}", String(value.length));
    eq(want, out[v.key], `redactRecord(${v.key}="${value}") 的产物形制（${v.expectForm}）`);
    eq(
      v.expectForm !== "kept",
      JSON.stringify(out) !== JSON.stringify(record),
      `redactRecord(${v.key}) 是否改写整条记录`,
    );
  }
  for (const v of p.redact.redactRecord.vectors) {
    const out = redactRecord(structuredClone(v.input));
    const before = collectKeys(v.input);
    const flat = collectKeys(out);
    for (const key of v.expectMaskedKeys) {
      assert.ok(flat.has(key), `件内说 "${key}" 该被脱敏，现盘没动它`);
      // 敏感键名走 maskSecret 形制（set(len=N)），mark 只属于深度截断那一档：两者不能混
      eq(
        forms.byKeyName.replace("{chars}", String(String(before.get(key)).length)),
        flat.get(key),
        `"${key}" 的掩码形制（键名轴是 set(len=N)，不是 mark）`,
      );
    }
    for (const key of v.expectKeptKeys) {
      assert.ok(flat.has(key), `件内说 "${key}" 该保留，现盘把它整键删了`);
      // 对象键只断「子树还在」：里面的敏感叶本来就该被改写
      if (before.get(key) === null || typeof before.get(key) !== "object") {
        eq(before.get(key), flat.get(key), `"${key}" 是良性键名，值不该被改写`);
      }
    }
  }
}

function collectKeys(value, acc = new Map()) {
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      acc.set(k, v);
      collectKeys(v, acc);
    }
  }
  return acc;
}

test("redact 族：掩码形制、键名轴四组样本与 7 枚泄漏向量重跑 findLeaks / scrubText", () => {
  checkRedact(pack);
});

/* ------------------------------------------------------------------ *
 * 11. cli（§4.6）——横幅六行与状态键集取自入口实现
 * ------------------------------------------------------------------ */

const FAKE_SERVER = {
  bound: {
    host: "127.0.0.1",
    port: 9,
    wsUrl: "ws://127.0.0.1:9/ws",
    statusUrl: "http://127.0.0.1:9/status",
  },
  registry: { kind: "stub" },
  bootstrap: { state: "ready", message: "配置就绪" },
};

function checkCli(p) {
  eq(p.cli.flagCount, p.cli.flags.length, "件内自述的旗标数与旗标表");
  eq(
    p.cli.valueFlags,
    p.cli.flags.filter((f) => f.kind === "value").map((f) => f.name),
    "带值旗标表与旗标表自洽",
  );
  eq(
    p.cli.boolFlags,
    p.cli.flags.filter((f) => f.kind === "bool").map((f) => f.name),
    "布尔旗标表与旗标表自洽",
  );
  const flags = new Set(p.cli.flags.map((f) => f.name));
  for (const name of flags) {
    assert.ok(name.startsWith("--"), `旗标形制变了：${name}`);
  }
  eq([...flags].sort(), [...p.cli.flags.map((f) => f.name)].sort(), "旗标名去重后与旗标表等长");
  // 带值旗标未给必须留 undefined，否则 ?? 回落被吃掉（cli.unsetSemantics 第 3 条）
  const empty = parseServeFlags([]);
  for (const name of p.cli.valueFlags) {
    const key = {
      "--host": "host",
      "--port": "port",
      "--source": "source",
      "--seed": "seed",
      "--pace": "pace",
      "--heartbeat": "heartbeatMs",
    }[name];
    assert.ok(key, `件里的带值旗标 ${name} 在 TS 入口没有对应读数轴`);
    assert.equal(
      empty[key],
      undefined,
      `${name} 未给时必须留 undefined（现盘给了 ${String(empty[key])}，?? 回落会被吃掉）`,
    );
  }
  eq(
    parseServeFlags(["--port", "abc", "--seed", "1.5"]).port,
    undefined,
    "非有限数按未给（--port abc）",
  );
  eq(parseServeFlags(["--port"]).port, undefined, "旗标在末尾且没值按未给");
  eq(parseServeFlags(["--loose-port"]).strictPort, false, "--loose-port 关掉 strictPort");
  eq(parseServeFlags(["--source", "nope"]).source, undefined, "SOURCE_KINDS 之外的值按未给");
  eq(parseServeFlags(["--heartbeat", "0"]).heartbeatMs, 0, "心跳 0 与「未给」可区分（?? 语义）");
  eq(p.cli.sourceValues, [...SOURCE_KINDS], "旗标可取的 source 值集");
  // 横幅六行：键名后的对齐空格也是 runner 的抄写面
  const banner = serveBanner(FAKE_SERVER);
  eq(p.cli.banner.lines.length, banner.length, "横幅行数");
  eq(p.cli.banner.lines[0], banner[0], "横幅首行逐字");
  for (const [i, template] of p.cli.banner.lines.entries()) {
    const prefix = template.split("{")[0];
    assert.ok(banner[i].startsWith(prefix), `横幅第 ${i + 1} 行的对齐前缀变了：${banner[i]}`);
  }
  for (const key of p.cli.banner.keys) {
    assert.ok(
      p.cli.banner.lines.some((l) => l.includes(`${key}:`)),
      `横幅四键里 ${key} 不再出现`,
    );
  }
  // 状态模式的两份输出（文本 / JSON）都出自入口：文本轴按源文件对，载荷轴按投影函数对
  const entryText = readFileSync(join(REPO_ROOT, "apps/gateway/src/main.ts"), "utf8");
  for (const template of p.cli.statusTextLines) {
    const prefix = template.split("{")[0].trim();
    assert.ok(
      prefix === "" || entryText.includes(prefix),
      `状态文本第 4 行的前缀不再出现在入口里：${prefix}`,
    );
  }
  const fixture = {
    state: "invalid",
    message: "配置不合法",
    missing: ["room.idRef"],
    issues: [
      {
        path: "room.idRef",
        code: "missing-ref",
        message: "密钥文件里没有这一项",
        expected: "非空引用名",
        received: "",
      },
    ],
    source: { kind: "stub" },
    thresholds: { giftCoin: shared.DEFAULT_GIFT_COIN },
    room: { idRef: "primary", codeRef: "host", summary: "房间 主" },
  };
  const payload = redactedStatus(fixture);
  eq(p.cli.statusJsonKeys, Object.keys(payload), "--json 状态载荷的键集与序");
  eq(
    p.cli.issueKeys,
    Object.keys(payload.issues[0]),
    "issue 线上只带三键（expected / received 不外发）",
  );
  assert.equal(
    Object.keys(payload.issues[0]).includes("expected"),
    false,
    "脱敏投影没把 expected 摘掉——件内说线上只带三键",
  );
  eq(p.cli.roomProjectionKeys.sort(), Object.keys(payload.room ?? {}).sort(), "房间投影键集");
  eq(p.cli.states.includes(fixture.state), true, `状态机三枚之外跑出 "${fixture.state}"`);
  // 「入口只退一次」的源码锁（REQ-27）
  const mainText = readFileSync(join(REPO_ROOT, p.cli.entryLock.ts.file), "utf8");
  eq(
    p.cli.entryLock.ts.processExit,
    (mainText.match(/process\.exit\(/g) ?? []).length,
    "TS 入口的 process.exit( 次数",
  );
  const goText = readFileSync(join(REPO_ROOT, p.cli.entryLock.go.file), "utf8");
  eq(
    p.cli.entryLock.go.osExit,
    (goText.match(/os\.Exit\(/g) ?? []).length,
    "Go 入口的 os.Exit( 次数",
  );
  eq(p.cli.entryLock.go.panic, (goText.match(/\bpanic\(/g) ?? []).length, "Go 入口的 panic( 次数");
  eq(
    p.cli.entryLock.go.funcMain,
    (goText.match(/^func main\(\)/gm) ?? []).length,
    "Go 入口的 func main 条数",
  );
}

test("cli 族：9 枚旗标的未给语义、横幅六行与状态载荷键集取自入口实现", () => {
  checkCli(pack);
});

/* ------------------------------------------------------------------ *
 * 12. stub（§3.8）
 * ------------------------------------------------------------------ */

function checkStub(p) {
  for (const v of p.stub.vectors) {
    const timeline = buildStubTimeline({ seed: v.seed, giftCoin: v.giftCoin });
    eq(
      v.digest,
      timelineDigest(timeline),
      `桩源 digest（seed ${v.seed} · giftCoin ${v.giftCoin}）`,
    );
    eq(v.spanMs, timeline.steps[timeline.steps.length - 1].atMs, `桩源总时长（seed ${v.seed}）`);
    // 角色计数表是族级的：它与 seed 无关（换种子只换时间戳，不换步的组成），故每枚向量都对照同一张表
    const counts = {};
    for (const s of timeline.steps) counts[s.role] = (counts[s.role] ?? 0) + 1;
    eq(p.stub.roleCounts, counts, `角色出现次数（seed ${v.seed}，与 seed 无关的那把尺）`);
    const degraded = timeline.steps.filter((s) => s.kind === "status");
    eq(
      [v.degraded.fromMs, v.degraded.toMs],
      [degraded[0].atMs, degraded[1].atMs],
      `降级窗口两端（seed ${v.seed}）`,
    );
    assert.ok(
      degraded[0].role === "degraded" && degraded[1].role === "recovered",
      "降级窗口的先后次序反了",
    );
  }
  eq(p.stub.roleOrder, Object.keys(p.stub.roleCounts), "角色序与角色计数表");
  eq(p.stub.stepCount, p.stub.vectors[0].digest.split("|").length, "步数自述与向量 digest");
  eq(
    p.stub.stepCount,
    Object.values(p.stub.roleCounts).reduce((a, b) => a + b, 0),
    "步数与角色计数之和",
  );
  const source = new StubSource({ seed: 7, giftCoin: 5000 });
  eq(typeof source.start, "function", "桩源接口（start / stop 轴）");
  for (const v of p.stub.candidateRefId.vectors) {
    eq(v.expect, candidateRefId(v.type, v.ordinal), `candidateRefId(${v.type}, ${v.ordinal})`);
    // 反解给出的是 {type, ordinal} 两轴（实现签名如此），不是裸 ordinal：两轴都要对上
    eq(
      { type: v.type, ordinal: v.ordinal },
      parseCandidateRefId(v.expect),
      `parseCandidateRefId 反解 ${v.expect}`,
    );
    eq(p.stub.candidateRefId.shortOf[v.type], v.expect.split("-")[1], `${v.type} 的短形`);
  }
  for (const bad of p.stub.candidateRefId.rejectVectors) {
    eq(null, parseCandidateRefId(bad), `形制外的 refId "${bad}" 必须解成 null`);
  }
  for (const letter of p.stub.actorOpenId.letters) {
    assert.match(
      p.stub.actorOpenId.template,
      new RegExp(`\\{${"letter"}\\}`),
      "openId 模板里没有 letter 槽",
    );
    assert.ok(letter.length === 1, "openId 字母槽位形制变了");
  }
}

test("stub 族：三枚 seed 向量的 digest / 角色计数 / 降级窗口对桩源现盘重跑", () => {
  checkStub(pack);
});

/* ------------------------------------------------------------------ *
 * 13. `.go` 在扫描面里（TEXT_EXT 那一笔的常驻锁）
 * ------------------------------------------------------------------ */

test("`.go` 与 `go.mod` 真的在文本扫描面内，`go.sum` 按名排除（TEXT_EXT 不是摆设）", () => {
  const scratch = mkdtempSync(join(tmpdir(), "llp-pack-scan-"));
  try {
    writeTree(scratch);
    const rel = listFiles(scratch).map((f) => f.rel);
    for (const want of ["cmd/probe/main.go", "go.mod", "internal/probe/x.go"]) {
      assert.ok(rel.includes(want), `${want} 没进扫描面——TEXT_EXT / MODULE_TEXT_NAMES 的判定失效`);
    }
    for (const skip of ["go.sum", "node_modules/pkg/index.go", ".git/config"]) {
      assert.equal(rel.includes(skip), false, `${skip} 被收进扫描面——排除面失效`);
    }
    // 命中的那一面必须真的能咬：房间号形制落在 .go 里要被扫出来
    const goHits = scanFile(join(scratch, "cmd/probe/main.go"), "cmd/probe/main.go");
    assert.ok(goHits.length > 0, "对 .go 里的违例形制零命中——加进 TEXT_EXT 也等于没加");
    assert.ok(
      goHits.some((h) => h.ruleId === "room-id-literal"),
      `.go 命中里没有 room-id-literal：${goHits.map((h) => h.ruleId).join(",")}`,
    );
    assert.ok(
      scopesOf("cmd/probe/main.go", "package main\n").includes("source"),
      ".go 文件没被判进 source 档（三族敏感形态扫不到它）",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function writeTree(root) {
  // 违例形制在源码里拆成两段相加：本件自身不落 6–10 位连续数字（`npm run lint` 会咬），
  // 写进临时目录的文本里才是完整的房间号形制
  const room = "123" + "4567";
  // go.sum 的摘要串同形制：本行自身不许出现 ≥28 位连续字母数字，拼起来才是 h1: 的完整长串
  const digest = ["aaaaAAAA111", "1bbbbBBBB22", "2ccccCCCC33", "3333"].join("");
  const files = {
    "cmd/probe/main.go": `package main\n\n// ${room} 是房间号形制的样例，用来证明 .go 真的被扫\nfunc main() {}\n`,
    "internal/probe/x.go": "package probe\n",
    "go.mod": "module example.test/probe\n\ngo 1.27\n",
    "go.sum": `example.test/dep v1.0.0 h1:${digest}=\n`,
    "node_modules/pkg/index.go": "package pkg\n",
    ".git/config": "[core]\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
  }
}

/** 用仓库自己的规则表扫一个文件（与 scripts/lint.mjs 同一条谓词，不另起一把尺） */
function scanFile(abs, rel) {
  const text = readFileSync(abs, "utf8");
  return scanText(text, { scopes: scopesOf(rel, text), file: rel });
}

/* ------------------------------------------------------------------ *
 * 14. 反空断言：改错件里的值，同一批对账函数必须逐族红
 * ------------------------------------------------------------------ */

const MUTATIONS = [
  {
    name: "envelope 第 1 条向量的 detail 文案",
    path: ["envelope", "vectors", 0, "expect", "detail"],
    to: "envelope 必须是对象X",
    check: checkEnvelope,
  },
  {
    name: "EVENT_TYPES 名单尾项",
    path: ["events", "eventTypes", 10],
    to: "event.not-a-type",
    check: checkEvents,
  },
  {
    name: "指标定义里 pinText 的 defaultOn",
    path: ["metrics", "definitions", 5, "defaultOn"],
    to: true,
    check: checkMetrics,
  },
  {
    name: "字段表行数（少一行）",
    path: ["configFields", "rows"],
    to: null,
    dropLast: true,
    check: checkConfigFields,
  },
  { name: "网关默认端口", path: ["ports", "defaults", "gateway"], to: 5311, check: checkPorts },
  {
    name: "overlay 入口清单的一枚文件",
    path: ["launchers", "overlayEntries", 0, "file"],
    to: "index2.html",
    check: checkLaunchers,
  },
  // 「/status 顶层键序」那一枚不在这里：它的读数来自真起网关，只能在下面的异步臂里注入
  {
    name: "Origin 向量的一枚期望",
    path: ["transport", "origin", "vectors", 2, "expect"],
    to: true,
    check: checkOriginVectors,
  },
  {
    name: "配置文件名",
    path: ["persist", "files", "configFile"],
    to: "overlay.config.json",
    check: checkPersist,
  },
  { name: "脱敏标记", path: ["redact", "mark"], to: "[removed]", check: checkRedact },
  { name: "旗标表的带值轴", path: ["cli", "flags", 2, "kind"], to: "bool", check: checkCli },
  {
    name: "桩源 seed 0 的 digest",
    path: ["stub", "vectors", 0, "digest"],
    to: "0#event#live-start",
    check: checkStub,
  },
];

function poke(obj, path, value) {
  let node = obj;
  for (let i = 0; i < path.length - 1; i += 1) node = node[path[i]];
  const last = path[path.length - 1];
  if (value === null) {
    assert.ok(Array.isArray(node[last]), "dropLast 只用于数组");
    node[last] = node[last].slice(0, -1);
  } else {
    node[last] = value;
  }
  return obj;
}

test("尺子是准的：把契约件里的值改错，对应的对账函数必须逐族报红（反空断言）", async () => {
  for (const m of MUTATIONS) {
    const clone = structuredClone(pack);
    // 控制臂：注入前必须绿，否则红可能是夹具带来的（顺序在此，先基线后注入）
    assert.doesNotThrow(() => m.check(clone), `${m.name}：未注入时基线就该绿（夹具或函数有问题）`);
    poke(clone, m.path, m.to);
    assert.throws(
      () => m.check(clone),
      (error) => {
        assert.ok(
          error instanceof assert.AssertionError || error instanceof Error,
          `${m.name}：红的形状不对`,
        );
        return true;
      },
      `${m.name}：改错后对账函数没有红——这条臂是恒真的摆设`,
    );
  }
  // 运行期那一臂单独跑：doesNotThrow / throws 接不住 promise，基线与注入都用 rejects / doesNotReject
  const runtime = structuredClone(pack);
  await assert.doesNotReject(
    () => checkTransportRuntime(runtime),
    "运行期臂未注入时基线没绿——夹具或起网关有问题",
  );
  poke(runtime, ["transport", "statusShape", "top", 0], "uptimeMs");
  await assert.rejects(
    () => checkTransportRuntime(runtime),
    /顶层键序/,
    "改错 /status 顶层键序首项后对账没红——这条臂是恒真的摆设",
  );
  // 形状自检也得咬：少一族、族序表换了、条目掉到下限以下，三种都要响
  const missing = structuredClone(pack);
  delete missing.stub;
  assert.throws(
    () => checkPackShape(missing),
    /产物里的族数与族序表不符/,
    "少一族没被形状自检抓到（族数那道闸先响，这条按实际红字锁形制）",
  );
  const reordered = structuredClone(pack);
  reordered.meta.familyOrder = [...reordered.meta.familyOrder].reverse();
  assert.throws(
    () => checkPackShape(reordered),
    /familyOrder/,
    "族序表换了没被抓到——§6.2 的那把尺成了装饰",
  );
  const shortList = structuredClone(pack);
  shortList.stub.vectors = shortList.stub.vectors.slice(0, 2);
  assert.throws(
    () => checkPackShape(shortList),
    /族 stub 的可判条目只有 2 条/,
    "条目数掉到下限以下没被抓到——下限形同虚设",
  );
});

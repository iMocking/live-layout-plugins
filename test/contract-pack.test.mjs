/**
 * 契约件的 TS 侧对账（docs/design/go-gateway-migration.md §6.3 的「TS 侧」那一臂）
 *
 * oracle 是 `contract/gateway-v1.json` 那份**文件**，不是本仓任何一方的实现：
 * - Go 漂移 → `go test ./internal/contract ./internal/persist ./internal/redact ./internal/source ./internal/transport ./cmd/lh-gateway` 红；
 * - TS 漂移 → 本件红（下面每一族都拿现盘运行期读数与文件逐条比）；
 * - 两边同错 → 文件与 TS 现盘的差还在，由 `npm run gen:check` 的字节比对兜住（第三条臂）。
 * 三条臂里前两条各自独立咬得住，所以本件**不**依赖 Go 工具链在场（缺 go 时 `go test` 那条红
 * 由 `npm run test:go` 说，不在这里重复）。
 *
 * 两档取数在文件里就分好了（`meta.provenance.derive` / `.pin`）：
 * - 派生族（envelope / events / metrics / configFields / ports / launchers）的单一来源是
 *   `packages/shared`、两枚 `vite.config.ts` 的 input 表 + console 路由表与 `scripts/lib`，本件从
 *   `@soforge/live-layout-shared/server`、`scripts/lib/dev.mjs`、`scripts/lib/go.mjs` 现读对账；
 *   端口与入口/角色另与 Go 侧 `internal/contract/ports.go` / `cmd/lh-dev/main.go` 做三值对账
 *   （`readdirSync` 枚举 `cmd/` + `internal/` 的 `.go` 扫描面，反空臂在案面上）。
 * - 落表族（transport / persist / redact / cli / stub）自 switch-3 起由 **Go 侧 go test 对账**
 *   （§5.4 的共同说明：旧 TS 网关树不再进 `npm run build`，`dist/gateway/**` 不再产出）：
 *     transport → `internal/contract.TestPackOriginVectors` / `TestPackNDJSONShape` +
 *                 `internal/transport/pack_test.go`（`TestPackTransportBudgetsAndLogShape` /
 *                 `TestPackTransportStatusShapeLive` / `TestPackTransportHTTPRejections`）；
 *     persist   → `internal/persist/pack_test.go`（`TestPackPersistFilesAndBackupVectors` /
 *                 `TestPackPersistLimits` / `TestPackPersistReasonCodesPresence`）；
 *     redact    → `internal/redact/pack_test.go`（七枚：标记与掩码 / 键名 / 良性数字 / 阈值 /
 *                 泄漏向量 / redactRecord 向量）；
 *     cli       → `cmd/lh-gateway/pack_test.go`（`TestPackCLIFlagsAndUnsetSemantics` /
 *                 `TestPackCLIBannerAndStatusProjection` / `TestPackCLIEntryLock`）；
 *     stub      → `internal/source/pack_test.go`（`TestPackStubVectors` / `TestPackStubCandidateRefID` /
 *                 `TestPackStubActorOpenID` / `TestPackStubReasonCodesAndLinkStatesPresence`）。
 *   本件仍对**全部十二族**做形状/下限自检（`checkPackShape`），并对派生六族逐条对账。
 *
 * 反空断言（§6.3 ③）：每条臂都写成 `checkXxx(p)` 纯函数，最后一族用例把文件里的值改错再喂
 * **同一个函数**，要求逐族报红——照 `test/build-outdir.test.mjs` 与 `test/bundle-purity.test.mjs`
 * 的「尺子是准的」写法。只断「文件存在」或只断「条数 ≥ 下限」的闸门，在生成器坏掉的那天一样绿。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as shared from "@soforge/live-layout-shared/server";
import { CONTRACT_FAMILIES, CONTRACT_REL } from "../scripts/lib/contract-pack.mjs";
import {
  GO_BUILD_TARGETS,
  GO_COMMANDS,
  GO_LINK_FLAGS,
  GO_OUTPUT_DIR,
  goArtifactRel,
  goBinaryName,
} from "../scripts/lib/go.mjs";
import {
  commandMatchesFingerprint,
  devStatePath,
  gatewayServeArgs,
  overlayEntriesFromConfigs,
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
  // launchers 条目下限：旧 8（五命令名 + 五入口…旧实值 8）随 DEC-83 live 收成两入口改为 5
  // （命令名 3 + overlayEntries 2）；下限只是防漏装配的量级闸，不是快照数。
  ["launchers", (f) => f.names.length + f.overlayEntries.length, 5],
  ["transport", (f) => f.statusShape.top.length, 10],
  ["persist", (f) => Object.keys(f.files).length + Object.keys(f.reasonCodes).length, 8],
  ["storage", (f) => f.statusBlockKeys.length + f.reasonCodes.length, 10],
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
  // 取数档位必须把十二族分完，否则「哪一族该由谁对账」失去依据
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
    "overlay 入口清单少于下限——两枚 HTML（index / probe）的名单源不见了",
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
  eq(p.events.wireTypes, [...shared.WIRE_TYPES], "WIRE_TYPES = 事件 11 + 控制 13");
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

test("configFields 族：41 行路径集与 JSON Schema 同源，14 枚向量重跑校验器", () => {
  checkConfigFields(pack);
});

/* ------------------------------------------------------------------ *
 * 6. ports（§2 项 7 / §9.6 项 1）
 * ------------------------------------------------------------------ */

function renderTemplate(template, port) {
  return template.replace("{port}", String(port));
}

function checkPorts(p) {
  eq(
    p.ports.defaults,
    {
      gateway: shared.DEFAULT_PORTS.gateway,
      devServer: shared.DEFAULT_PORTS.devServer,
      console: shared.DEFAULT_PORTS.console,
    },
    "DEFAULT_PORTS 三枚（gateway / devServer / console）",
  );
  eq(p.ports.loopbackHost, shared.LOOPBACK_HOST, "LOOPBACK_HOST");
  for (const port of [
    p.ports.defaults.gateway,
    p.ports.defaults.devServer,
    p.ports.defaults.console,
    9,
  ]) {
    eq(
      p.ports.wsUrlTemplate && renderTemplate(p.ports.wsUrlTemplate, port),
      shared.gatewayWsUrl(port),
      `网关 WS 拼法 @${port}`,
    );
    eq(
      p.ports.devUrlTemplate && renderTemplate(p.ports.devUrlTemplate, port),
      shared.devServerUrl(port),
      `live Vite 源拼法 @${port}`,
    );
    eq(
      p.ports.consoleUrlTemplate && renderTemplate(p.ports.consoleUrlTemplate, port),
      shared.consoleUrl(port),
      `console Vite 源拼法 @${port}`,
    );
  }
  eq(p.ports.range.integerOnly, true, "端口只认整数（件内自述）");
  assert.ok(
    p.ports.range.max >= 65535 && p.ports.range.min >= 1,
    "端口区间写得比实现还窄，三值对账会指错方向",
  );
}

test("ports 族：三枚默认端口与 URL 模板由 shared 的拼法函数现场还原", () => {
  checkPorts(pack);
});

/* ------------------------------------------------------------------ *
 * 7. launchers（§9.2 / §9.3 / §9.6）
 * ------------------------------------------------------------------ */

function checkLaunchers(p) {
  // 入口名单与产物目录从 scripts/lib/go.mjs 现读（唯一持有者，不经源码正则）
  eq(p.launchers.names, [...GO_COMMANDS], "GO_COMMANDS（scripts/lib/go.mjs 唯一持有者）");
  assert.equal(
    p.launchers.names.length,
    5,
    `GO_COMMANDS 应为五枚启动器，实得 ${p.launchers.names.join(",")}`,
  );
  assert.ok(p.launchers.names.includes("lh-app"), "第五枚桌面入口不在名单里");
  eq(p.launchers.buildTargets, [...GO_BUILD_TARGETS], "GO_BUILD_TARGETS");
  eq(
    p.launchers.buildTargets,
    p.launchers.names,
    "build 目标即五枚启动器（lh-app 随单文件交付入列）",
  );
  eq(
    p.launchers.linkFlags,
    Object.fromEntries(
      GO_COMMANDS.filter((c) => GO_LINK_FLAGS[c]).map((c) => [c, { ...GO_LINK_FLAGS[c] }]),
    ),
    "GO_LINK_FLAGS（scripts/lib/go.mjs 唯一持有者）",
  );
  // 反向：GUI 子系统开关只许落在 lh-app 上。lh-gateway 的横幅是 runner 逐字抄的对外契约面，
  // 一旦它也吃 -H=windowsgui，stdout 就没有读者——这条不是风格问题，是那条链的存活问题。
  assert.equal(p.launchers.linkFlags["lh-gateway"], undefined, "lh-gateway 被挂上了构建期链接开关");
  assert.equal(
    p.launchers.linkFlags["lh-app"]?.win32,
    "-H=windowsgui",
    "lh-app 的 Windows 档没挂 -H=windowsgui（弹黑窗那条形态没落）",
  );
  assert.equal(
    p.launchers.linkFlags["lh-app"]?.linux,
    undefined,
    "-H 是 PE 专用取值，给 linux 链接器会直接报错",
  );
  eq(p.launchers.outputDir, GO_OUTPUT_DIR, "GO_OUTPUT_DIR 产物目录单源");
  eq(
    p.launchers.platformSuffix,
    {
      win32: goBinaryName("lh-gateway", "win32").slice("lh-gateway".length),
      posix: goBinaryName("lh-gateway", "linux").slice("lh-gateway".length),
    },
    "平台后缀从 goBinaryName() 现算",
  );
  eq(
    p.launchers.artifactRel,
    {
      win32: GO_COMMANDS.map((c) => goArtifactRel(c, GO_OUTPUT_DIR, "win32")),
      posix: GO_COMMANDS.map((c) => goArtifactRel(c, GO_OUTPUT_DIR, "posix")),
    },
    "`-o` 落点表（四枚启动器 × 两平台）",
  );
  for (const rel of p.launchers.artifactRel.win32) {
    assert.ok(rel.startsWith(`${p.launchers.outputDir}/`), `-o 落点越出产物目录：${rel}`);
    assert.ok(rel.endsWith(p.launchers.platformSuffix.win32), "Windows 产物名没带 .exe");
  }
  for (const rel of p.launchers.artifactRel.posix) {
    assert.equal(rel.endsWith(p.launchers.platformSuffix.posix), true, "POSIX 产物名不该带后缀");
    assert.equal(rel.endsWith(".exe"), false, "POSIX 侧混进了 Windows 后缀");
  }
  // 入口清单的唯一来源是两枚 vite 的 input 表 + console 路由表（边界 4：Go 侧不得再写一份）
  const entries = overlayEntriesFromConfigs({
    liveViteText: readFileSync(join(REPO_ROOT, "apps/live/vite.config.ts"), "utf8"),
    consoleViteText: readFileSync(join(REPO_ROOT, "apps/console/vite.config.ts"), "utf8"),
    consoleRoutesText: readFileSync(join(REPO_ROOT, "apps/console/src/routes.tsx"), "utf8"),
  });
  eq(
    p.launchers.overlayEntries,
    entries.map((e) => ({ key: e.key, file: e.file, app: e.app, urlPath: e.urlPath })),
    "overlay 入口清单（现读自两枚 vite.config.ts 的 input 表与 console 路由表）",
  );
  eq(
    p.launchers.entryRoles.map((r) => r.key),
    entries.map((e) => e.key),
    "入口清单与角色表同源（同一把尺，两处不许分叉）",
  );
  assert.equal(
    entries.some((e) => e.file === "index.html" && e.app === "live"),
    true,
    "live input 表里找不到 index.html——清单源变了",
  );
  assert.equal(
    entries.some((e) => e.file === "index.html" && e.app === "console"),
    true,
    "console 路由表里找不到扩展开的入口——第二枚 vite 的清单源变了",
  );
  // env 键名：注入位、契约件与 Go 启动器各写一次就变成两份真相
  const injectText = readFileSync(
    join(REPO_ROOT, "packages/stage/src/vite/gateway-inject.ts"),
    "utf8",
  );
  assert.ok(
    injectText.includes(p.launchers.envKeys.gatewayPort),
    `gateway-inject.ts 里没有 ${p.launchers.envKeys.gatewayPort}`,
  );
  assert.ok(
    injectText.includes(p.launchers.envKeys.gatewayGlobal),
    `gateway-inject.ts 里没有 ${p.launchers.envKeys.gatewayGlobal}`,
  );
  const goLauncher = readFileSync(join(REPO_ROOT, "internal/contract/launcher.go"), "utf8");
  assert.ok(
    goLauncher.includes(`GatewayPortEnv = "${p.launchers.envKeys.gatewayPort}"`),
    "Go 侧 contract.GatewayPortEnv 与契约件 envKeys.gatewayPort 分叉",
  );
  assert.ok(
    readFileSync(join(REPO_ROOT, "cmd/lh-dev/main.go"), "utf8").includes("contract.GatewayPortEnv"),
    "cmd/lh-dev 没把契约件键名转发给 vite",
  );
  eq(p.launchers.pidFingerprint.gateway, pidFingerprint("gateway"), "网关的 pid 指纹字面");
  eq(p.launchers.pidFingerprint.overlay, pidFingerprint("overlay"), "overlay 的 pid 指纹字面");
  eq(p.launchers.pidFingerprint.console, pidFingerprint("console"), "console 的 pid 指纹字面");
  eq(p.launchers.pidFingerprint.console, p.launchers.pidFingerprint.overlay, "两枚 vite 指纹同源");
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
 * 8. ports / entries / roles 三值对账 + `.go` 扫描面
 * ------------------------------------------------------------------ */

const toPosix = (p) => p.split("\\").join("/");

/** 递归枚举 cmd/ + internal/ 的 .go 文件（相对仓库根，正斜杠） */
function goFilesUnder(dirRel) {
  const out = [];
  const walk = (absDir) => {
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      const abs = join(absDir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && ent.name.endsWith(".go"))
        out.push(toPosix(relative(REPO_ROOT, abs)));
    }
  };
  walk(join(REPO_ROOT, dirRel));
  return out.sort();
}

/**
 * 去掉 Go 注释（块注释 + 行注释），但保留字符串字面量里的 `//`：
 * 双引号与单引号（含反斜杠转义）以及反引号 raw string 都按字面量整体保留。
 * 返回按行数组，行数与原文一致（便于逐行扫端口字面）。
 */
function stripGoComments(text) {
  const src = String(text);
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      if (i < src.length) i += 2;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === "\\" && i < src.length) {
          out += src[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "`") {
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === "`") break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.split(/\r?\n/);
}

test("ports / entries / roles 三值对账：shared ↔ 契约件 ↔ Go 常量与 cmd/lh-dev 角色表（readdirSync 扫 cmd/ + internal/）", () => {
  // 值 1：shared 现盘（端口表定义面）
  eq(
    pack.ports.defaults,
    {
      gateway: shared.DEFAULT_PORTS.gateway,
      devServer: shared.DEFAULT_PORTS.devServer,
      console: shared.DEFAULT_PORTS.console,
    },
    "ports.defaults ↔ shared.DEFAULT_PORTS（整表三枚）",
  );
  eq(pack.ports.loopbackHost, shared.LOOPBACK_HOST, "ports.loopbackHost ↔ shared.LOOPBACK_HOST");
  // 值 2：Go 侧唯一常量点 internal/contract/ports.go
  const goPorts = readFileSync(join(REPO_ROOT, "internal/contract/ports.go"), "utf8");
  const goNum = (name) => {
    const m = new RegExp(`const ${name}\\s*=\\s*(\\d+)`).exec(goPorts);
    assert.ok(m, `ports.go 里找不到 const ${name}`);
    return Number(m[1]);
  };
  const goHost = /const LoopbackHost\s*=\s*"([^"]+)"/.exec(goPorts);
  assert.ok(goHost, "ports.go 里找不到 const LoopbackHost");
  eq(pack.ports.defaults.gateway, goNum("DefaultGatewayPort"), "ports.gateway ↔ Go 常量");
  eq(pack.ports.defaults.devServer, goNum("DefaultDevServerPort"), "ports.devServer ↔ Go 常量");
  eq(pack.ports.defaults.console, goNum("DefaultConsolePort"), "ports.console ↔ Go 常量");
  eq(pack.ports.loopbackHost, goHost[1], "ports.loopbackHost ↔ Go 常量");

  // 值 3：扫描面（readdirSync cmd/ + internal/，显式收 .go，不依赖 TEXT_EXT 闸门面）——
  // 除 ports.go 的常量定义处外，源码行不得出现端口表里的值（写死 = 第二份表）
  const allGo = [...goFilesUnder("cmd"), ...goFilesUnder("internal")];
  const scanned = allGo.filter(
    (rel) => !rel.endsWith("_test.go") && rel !== "internal/contract/ports.go",
  );
  assert.ok(scanned.includes("cmd/lh-dev/main.go"), "扫描面没枚举到 cmd/ 下的 Go 源码");
  assert.ok(scanned.includes("internal/launch/launch.go"), "扫描面没枚举到 internal/ 下的 Go 源码");
  assert.ok(scanned.length >= 10, `扫描面只有 ${scanned.length} 枚 .go 文件，readdirSync 走得不对`);
  assert.ok(
    allGo.includes("internal/contract/ports.go"),
    "ports.go 不在枚举结果里——豁免位成了空转",
  );
  const BARE = (value) => new RegExp(`(^|[^\\w.])${value}([^\\w.]|$)`);
  const offenders = [];
  for (const rel of scanned) {
    for (const line of stripGoComments(readFileSync(join(REPO_ROOT, rel), "utf8"))) {
      for (const key of Object.keys(pack.ports.defaults)) {
        const value = pack.ports.defaults[key];
        if (BARE(value).test(line)) offenders.push(`${rel} 写死了 ${key} 的值: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, [], offenders.join(" | "));
  // 反证：同一谓词确实抓得住「把默认端口写进 Go 源码」这种改法；注释不算违规
  assert.equal(
    BARE(pack.ports.defaults.devServer).test(`const port = ${pack.ports.defaults.devServer};`),
    true,
    "谓词失效：写死端口也不会红",
  );
  assert.equal(
    stripGoComments(`// 默认端口是 ${pack.ports.defaults.gateway}`).some((l) =>
      BARE(pack.ports.defaults.gateway).test(l),
    ),
    false,
    "去注释谓词失效：注释被当成源码",
  );
  // 反证：字符串里的 `//` 不是注释，端口字面必须保留下来并被 BARE 抓住（旧谓词在这里截断成假绿）
  assert.equal(
    stripGoComments(`const u = "http://127.0.0.1:${pack.ports.defaults.devServer}"`).some((l) =>
      BARE(pack.ports.defaults.devServer).test(l),
    ),
    true,
    "去注释谓词把字符串字面量里的 // 当注释截断了，会漏掉写死的端口",
  );
  assert.equal(
    stripGoComments(
      "const u = `http://127.0.0.1:" + pack.ports.defaults.gateway + "` // 行尾说明",
    ).some((l) => BARE(pack.ports.defaults.gateway).test(l)),
    true,
    "去注释谓词把反引号 raw string 截断了",
  );

  // entries / roles 三值：两枚 vite input 表 × console 路由表 ↔ 契约件 ↔ cmd/lh-dev 的 roleByKey
  const entries = overlayEntriesFromConfigs({
    liveViteText: readFileSync(join(REPO_ROOT, "apps/live/vite.config.ts"), "utf8"),
    consoleViteText: readFileSync(join(REPO_ROOT, "apps/console/vite.config.ts"), "utf8"),
    consoleRoutesText: readFileSync(join(REPO_ROOT, "apps/console/src/routes.tsx"), "utf8"),
  });
  eq(
    pack.launchers.overlayEntries,
    entries.map((e) => ({ key: e.key, file: e.file, app: e.app, urlPath: e.urlPath })),
    "overlay 入口清单 ↔ 两枚 vite input 表与 console 路由表现读",
  );
  const goDev = readFileSync(join(REPO_ROOT, "cmd/lh-dev/main.go"), "utf8");
  const decl = /^var roleByKey = map\[string\]string\{([\s\S]*?)\n\}/m.exec(goDev);
  assert.ok(decl, "cmd/lh-dev/main.go 里找不到 roleByKey（角色表的单源换了形制）");
  const roles = [...decl[1].matchAll(/^\s*"([^"]+)":\s*"([^"]+)",?/gm)].map((m) => ({
    key: m[1],
    role: m[2],
  }));
  eq(pack.launchers.entryRoles, roles, "entryRoles ↔ cmd/lh-dev 的 roleByKey 现读");
  eq(
    roles.map((r) => r.key),
    entries.map((e) => e.key),
    "roleByKey 键序 ↔ 入口表的 key 顺序",
  );
  assert.ok(
    roles.length >= 1 && roles.every((r) => r.role.length > 0),
    "roleByKey 提取到 0 枚或出现空角色名——角色表会静默变空",
  );
});

/* ------------------------------------------------------------------ *
 * 8.5 theme 校验边界的双端一致性（DEC-107 之前仓内没有这把锁）
 *
 * 取数刻意不对称：TS 侧取**运行期真值**（shared/server 再导出 theme.js），Go 侧取
 * **internal/contract/theme.go 的源文本**。单边改代码而不改另一端就红——
 * 两边都读源文本的话，注释里抄一遍数字也能糊过去。
 * ------------------------------------------------------------------ */

/** Go const 块里的 `Name = 数字 | 反引号串 | 双引号串`，按名取值（先剥注释） */
function goConstMap(text, names) {
  const out = new Map();
  for (const line of stripGoComments(text)) {
    const m = /^\s*([A-Za-z][\w]*)\s*=\s*(.+?)\s*$/.exec(line);
    if (!m || !names.has(m[1])) continue;
    const raw = m[2].replace(/^`(.*)`$/s, "$1").replace(/^"(.*)"$/s, "$1");
    out.set(m[1], raw);
  }
  return out;
}

/** Go 侧写成算式而非凡字的那枚：名 → 从同一张表算出期望值（连推导式一起锁） */
const GO_DERIVED = new Map([
  ["ThemeAssetTotalMaxChars", (m) => String(Number(m.get("ThemeAssetMaxChars")) * 3)],
]);

test("theme 校验边界 TS↔Go 逐值对账：shared 运行值 ↔ internal/contract/theme.go 源文本", () => {
  const goText = readFileSync(join(REPO_ROOT, "internal/contract/theme.go"), "utf8");
  const goName = (ts) =>
    "Theme" +
    ts
      .slice(6)
      .split("_")
      .map((w) => w[0] + w.slice(1).toLowerCase())
      .join("");
  // 只对**标量**边界（数字与正则字面）：数组 / 对象族各有自己的对账面，混进来只会让这把锁因形制而误报
  const pairs = Object.keys(shared)
    .filter((k) => /^THEME_[A-Z0-9_]+$/.test(k))
    .filter((k) => typeof shared[k] === "number" || shared[k] instanceof RegExp)
    .map((k) => [k, goName(k), shared[k] instanceof RegExp ? shared[k].source : String(shared[k])]);
  const names = new Set(pairs.map(([, go]) => go).concat([...GO_DERIVED.keys()]));
  const got = goConstMap(goText, names);
  // 反空臂：这把锁要比的是**一整族**，只提取到个位数说明命名映射塌了，而不是常量真没了
  assert.ok(
    pairs.length >= 12 && got.size >= 12,
    `只提取到 ${got.size} 枚 Go 常量（TS 侧 ${pairs.length} 枚），对账面已塌`,
  );
  const drift = [];
  for (const [ts, go, want] of pairs) {
    if (!got.has(go) && !GO_DERIVED.has(go)) {
      drift.push(`${ts} ↔ ${go}：Go 源文本里没有这一枚（映射或命名形制变了）`);
      continue;
    }
    const real = GO_DERIVED.has(go) ? GO_DERIVED.get(go)(got) : got.get(go);
    if (real === "undefined" || real === undefined) {
      drift.push(`${ts} ↔ ${go}：Go 侧只有推导式，依赖的那枚缺失`);
    } else if (real !== want) {
      drift.push(`${ts} = ${want} ↔ ${go} = ${real}`);
    }
  }
  assert.deepEqual(drift, [], "theme 校验边界双端漂移：" + drift.join(" | "));
  // DEC-107 的两枚取值本身也钉住（放宽是裁决，不是随手改）
  eq([shared.THEME_TICKER_ITEM_MAX, shared.THEME_TICKER_MAX], [150, 16], "ticker 上限 ↔ DEC-107");
  eq(
    [got.get("ThemeTickerItemMax"), got.get("ThemeTickerMax")],
    ["150", "16"],
    "ticker 上限 ↔ Go 源",
  );
  // 反证：把 Go 源文本读成放宽前的旧值，同一个提取 + 比较必须报漂移（谓词不是恒真）
  const stale = goConstMap(
    goText.replace(/ThemeTickerItemMax = \d+/, "ThemeTickerItemMax = 40"),
    names,
  );
  assert.equal(stale.get("ThemeTickerItemMax"), "40", "反证臂失效：改 Go 源也读不出来");
  assert.notEqual(
    stale.get("ThemeTickerItemMax"),
    String(shared.THEME_TICKER_ITEM_MAX),
    "反证臂失效：单边改值不会被这条锁抓住",
  );
});

/* ------------------------------------------------------------------ *
 * 9. `.go` 在扫描面里（TEXT_EXT 那一笔的常驻锁）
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
 * 10. 反空断言：改错件里的值，同一批对账函数必须逐族红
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
    name: "console 默认端口",
    path: ["ports", "defaults", "console"],
    to: 5175,
    check: checkPorts,
  },
  {
    name: "overlay 入口清单的一枚文件",
    path: ["launchers", "overlayEntries", 0, "file"],
    to: "index2.html",
    check: checkLaunchers,
  },
  {
    name: "启动器 buildTargets 退回单枚",
    path: ["launchers", "buildTargets"],
    to: ["lh-gateway"],
    check: checkLaunchers,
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

test("尺子是准的：把契约件里的值改错，对应的对账函数必须逐族报红（反空断言）", () => {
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

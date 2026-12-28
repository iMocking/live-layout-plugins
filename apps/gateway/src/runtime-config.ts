/**
 * 运行期配置与不上屏名单（T-1.2 / docs/02 §3.1、§6 / REQ-11 / REQ-17 / REQ-19 / REQ-27 / DEC-22）
 *
 * `config.apply` 的载荷在共享包里是 `ConfigPatch`，它**没有** `filter` 分支，
 * 而 docs/02 §3.1 明确把「名单热加载」算进 config.apply 的职责 —— 这是契约缺口。
 * 处置：这里定义网关侧的扩展 `GatewayConfigPatch = ConfigPatch + filter`，
 * 不改动共享包（所有权规则），并在交付说明里登记（需要 sequence 后再收进 shared/events.ts）。
 *
 * 取值范围一律**从共享包的字段表读**（`OVERLAY_CONFIG_FIELDS`），不在这里重写数字：
 * 阈值上限改一处就同时生效于配置校验与热加载校验，避免两套真相。
 *
 * 名单的形状判定只剩两枚键位（DEC-85 把正文内联进 config.local.yaml 之后）：`filter` 必须是对象、
 * 且只认 `reload`。**路径限域随之退役**——没有「由请求体指定路径」这个输入面了，
 * REQ-46 / DEC-37 那套 realpath 断言只对退役前的 `filter.path` 成立。
 * `validatePatch` / `applyPatch` 仍收 `configDir` 形参而不删它：Go 侧
 * `runtimecfg.ValidatePatch` 同样保留（`_ = configDir // 路径限域已退役：保留形参以对齐调用面`），
 * 两侧签名对齐比少一个未用参数更有价值（DEC-108）。
 */
import {
  DEFAULT_GIFT_COIN,
  OVERLAY_CONFIG_FIELDS,
  SOURCE_KINDS,
  type ConfigIssue,
  type ConfigPatch,
  type LeafField,
  type OverlayConfig,
  type SourceKind,
} from "@soforge/live-layout-shared/server";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export interface FilterPatch {
  /**
   * 只要求重读在盘配置（DEC-85）：名单正文已内联在 config.local.yaml 的 filter.rules，
   * 手改那份文件后网关不会自己发现（装载只在启动与 config.apply 时跑），
   * ops 界面外改过就要发这一枚，否则改了等于没改。
   */
  reload?: boolean;
}

/** 网关侧扩展的 config.apply 载荷 */
export interface GatewayConfigPatch extends ConfigPatch {
  filter?: FilterPatch;
}

export interface EffectiveRuntime {
  active: SourceKind;
  seed: number;
  giftCoin: number;
  volume: number;
  audioEnabled: boolean;
  maxItems: number;
  opsBuffer: number;
  enhancer: { enabled: boolean; ackRisk: boolean };
  /** 名单正文（DEC-85 内联在 config.local.yaml 的 filter.rules；空串 = 无名单） */
  filterRules: string;
}

export type PatchResult =
  | { ok: true; effective: EffectiveRuntime; changed: string[]; restartSource: boolean }
  | { ok: false; issues: ConfigIssue[] };

const fields = OVERLAY_CONFIG_FIELDS as unknown as Record<
  string,
  { fields: Record<string, LeafField | object> }
>;

/**
 * 取叶子字段规格。`OVERLAY_CONFIG_FIELDS` 顶层是「段名 → 字段」的平表（共享包直接
 * `Object.entries(OVERLAY_CONFIG_FIELDS)` 遍历），段内才有 `fields` 一层。
 * 早先这里从 `fields` 外层再剥一次，任何路径都取不到规格 —— 于是每一条热改都被判
 * 「补丁字段不在契约内」，`config.apply` 整条腿静默失效。
 */
function leaf(...path: string[]): LeafField | undefined {
  let node: unknown = (fields as Record<string, unknown>)[path[0] ?? ""];
  for (const key of path.slice(1)) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as { fields?: Record<string, unknown> }).fields?.[key];
  }
  return node && typeof node === "object" && "kind" in (node as object)
    ? (node as LeafField)
    : undefined;
}

/** ConfigIssue 的 expected / received 是必填的（共享包类型），这里统一补默认值 */
function mkIssue(
  path: string,
  code: ConfigIssue["code"],
  message: string,
  expected: unknown = "",
  received: unknown = "",
): ConfigIssue {
  return { path, code, message, expected: String(expected), received: String(received) };
}

function checkLeaf(path: string[], value: unknown): ConfigIssue | null {
  const field = leaf(...path);
  if (!field) return mkIssue(path.join("."), "unknown-key", "补丁字段不在契约内");
  const label = path.join(".");
  const fail = (code: ConfigIssue["code"], message: string, received: unknown): ConfigIssue => ({
    path: label,
    code,
    message,
    expected: String(
      field.example ??
        `${field.kind}${field.min !== undefined ? ` ${field.min}–${field.max}` : ""}`,
    ),
    received: String(received),
  });
  if (field.kind === "boolean") {
    return typeof value === "boolean" ? null : fail("type", "必须是布尔", typeof value);
  }
  if (field.kind === "string") {
    if (typeof value !== "string") return fail("type", "必须是字符串", typeof value);
    if (field.enum && !(field.enum as readonly string[]).includes(value)) {
      return fail("enum", `只能取 ${field.enum.join(" / ")}`, value);
    }
    if (field.const !== undefined && value !== field.const) {
      return fail("const", `必须等于 ${String(field.const)}`, value);
    }
    if (field.pattern && !new RegExp(field.pattern).test(value)) {
      return fail("pattern", field.patternHint ?? "格式不符", value);
    }
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fail("type", "必须是数字", typeof value);
  }
  if (field.kind === "integer" && !Number.isInteger(value)) {
    return fail("type", "必须是整数", value);
  }
  if (field.min !== undefined && value < field.min)
    return fail("min", `不得小于 ${field.min}`, value);
  if (field.max !== undefined && value > field.max)
    return fail("max", `不得大于 ${field.max}`, value);
  return null;
}

/**
 * 允许热改的契约路径 → `EffectiveRuntime` 上的落点。
 *
 * 运行期有效值是**扁平**的（`volume` / `audioEnabled` / `giftCoin`…），而补丁用的是契约
 * 的分段形状（`audio.volume` / `thresholds.giftCoin`）。这张表是两者之间唯一的映射，
 * 同时也是「可热改字段」的清单：校验面（`PATHS`）与写入面（`assign`）共用它，
 * 免得两处清单各自漂移出一个「校验放行、写入静默失败」的字段。
 */
const LEAF_TARGET: Readonly<Record<string, readonly [string, ...string[]]>> = Object.freeze({
  "thresholds.giftCoin": ["giftCoin"],
  "audio.volume": ["volume"],
  "audio.enabled": ["audioEnabled"],
  "feed.maxItems": ["maxItems"],
  "feed.opsBuffer": ["opsBuffer"],
  "source.active": ["active"],
  "source.seed": ["seed"],
  "source.enhancer.enabled": ["enhancer", "enabled"],
  "source.enhancer.ackRisk": ["enhancer", "ackRisk"],
});

/** 允许热改的叶子路径（与 ConfigPatch 的形状一致；filter.* 走自己的校验） */
const PATCHABLE: readonly string[][] = Object.keys(LEAF_TARGET).map((p) => p.split("."));

function forEachLeaf(
  patch: Record<string, unknown>,
  at: string[],
  out: [string[], unknown][],
): void {
  for (const [key, value] of Object.entries(patch)) {
    const path = [...at, key];
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      forEachLeaf(value as Record<string, unknown>, path, out);
      continue;
    }
    out.push([path, value]);
  }
}

const PATHS = new Set(PATCHABLE.map((p) => p.join(".")));

/**
 * 校验入站补丁：未知键与非法值都给字段级错误名（DEC-22 的代价项）。
 *
 * `opts.configDir` 已不参与任何判定（路径限域随 DEC-85 退役），保留形参只为与 Go
 * `runtimecfg.ValidatePatch(raw, configDir)` 的调用面对齐。
 */
export function validatePatch(
  raw: unknown,
  opts: { configDir?: string } = {},
): {
  issues: ConfigIssue[];
  leaves: [string[], unknown][];
} {
  const issues: ConfigIssue[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { issues: [mkIssue("patch", "type", "补丁必须是对象", "object")], leaves: [] };
  }
  const patch = raw as Record<string, unknown>;
  const leaves: [string[], unknown][] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (key === "filter") continue; // 网关扩展，单独校验
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      forEachLeaf(value as Record<string, unknown>, [key], leaves);
      continue;
    }
    leaves.push([[key], value]);
  }
  for (const [path, value] of leaves) {
    const label = path.join(".");
    if (!PATHS.has(label)) {
      issues.push(
        mkIssue(label, "unknown-key", "该字段不支持热改", [...PATHS].join(" / "), typeof value),
      );
      continue;
    }
    const issue = checkLeaf(path, value);
    if (issue) issues.push(issue);
  }
  if ("filter" in patch) {
    const f = patch.filter;
    if (f === null || typeof f !== "object" || Array.isArray(f)) {
      issues.push(
        mkIssue(
          "filter",
          "type",
          "filter 必须是对象",
          "object",
          Array.isArray(f) ? "array" : typeof f,
        ),
      );
    } else {
      const obj = f as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        if (key !== "reload") {
          issues.push(
            mkIssue(`filter.${key}`, "unknown-key", "filter 只支持 reload", "reload", key),
          );
        }
      }
      if ("reload" in obj && typeof obj.reload !== "boolean") {
        issues.push(mkIssue("filter.reload", "type", "必须是布尔", "boolean", typeof obj.reload));
      }
    }
  }
  return { issues, leaves };
}

/** 从落盘配置得到运行期有效值（缺配置时用出厂默认，保证「未配置」也能演示，REQ-27） */
export function effectiveFromConfig(config: OverlayConfig | undefined): EffectiveRuntime {
  return {
    active: config?.source.active ?? "stub",
    seed: config?.source.seed ?? 0,
    giftCoin: config?.thresholds.giftCoin ?? DEFAULT_GIFT_COIN,
    volume: config?.audio.volume ?? 0.4,
    audioEnabled: config?.audio.enabled ?? true,
    maxItems: config?.feed.maxItems ?? 8,
    opsBuffer: config?.feed.opsBuffer ?? 200,
    enhancer: {
      enabled: config?.source.enhancer.enabled ?? false,
      ackRisk: config?.source.enhancer.ackRisk ?? false,
    },
    filterRules: config?.filter.rules ?? "",
  };
}

/** 契约路径在有效值上的落点（不在表里的路径一律不认，与 validatePatch 同一口径） */
function targetOf(path: string[]): readonly [string, ...string[]] | undefined {
  return LEAF_TARGET[path.join(".")];
}

function assign(effective: EffectiveRuntime, path: string[], value: unknown): void {
  const target = targetOf(path);
  if (!target) return;
  const parent =
    target.length === 1
      ? (effective as unknown as Record<string, unknown>)
      : (effective as unknown as Record<string, Record<string, unknown>>)[target[0]!]!;
  parent[target[target.length - 1]!] = value;
}

/**
 * 把补丁合进有效值。返回 `restartSource`：换源 / 换种子 / 换阈值都需要重放时间线
 * （边界值礼物是围绕阈值算的，REQ-11 的「即时生效」因此表现为「重启数据源而不重启进程」）。
 */
export function applyPatch(
  base: EffectiveRuntime,
  raw: unknown,
  opts: { configDir?: string } = {},
): PatchResult {
  const { issues, leaves } = validatePatch(raw, opts);
  if (issues.length > 0) return { ok: false, issues };
  const effective: EffectiveRuntime = {
    ...base,
    enhancer: { ...base.enhancer },
  };
  const changed: string[] = [];
  for (const [path, value] of leaves) {
    const before = readPath(effective, path);
    assign(effective, path, value);
    if (before !== value) changed.push(path.join("."));
  }
  // filter.reload 不落在 LEAF_TARGET 上（它改的不是配置值，而是「重读在盘配置」这个动作），
  // 所以这里单独判一次；只认 === true，与 Go 的 filterReloadRequested 同形制（DEC-85）。
  if ((raw as { filter?: FilterPatch }).filter?.reload === true) {
    changed.push("filter.reload");
  }
  const restartSource = changed.some(
    (p) => p === "source.active" || p === "source.seed" || p === "thresholds.giftCoin",
  );
  return { ok: true, effective, changed, restartSource };
}

/** 读有效值上的当前值（`changed` 的判定基线，走的是与 assign 同一张落点表） */
function readPath(effective: EffectiveRuntime, path: string[]): unknown {
  const target = targetOf(path);
  if (!target) return undefined;
  let node: unknown = effective;
  for (const key of target) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/**
 * 有效值的脱敏投影（session.snapshot 的 config 扩展字段与状态端点共用）。
 *
 * **不含 `filter`**：名单正文就是弹幕关键词，常常是观众昵称，`/status` 与下行快照只出计数与
 * 说明（REQ-34）。Go 侧 `runtimecfg.EffectiveView`（internal/runtimecfg/runtimecfg.go:122）
 * 投影的是 source / thresholds / audio / feed 四段；这里曾多带一枚 `filter.rules`，等于把本机
 * 名单原文广播给每一条 overlay 连接，按 Go 形制删掉。
 */
export function effectiveView(effective: EffectiveRuntime): Record<string, unknown> {
  return {
    source: { active: effective.active, seed: effective.seed, enhancer: { ...effective.enhancer } },
    thresholds: { giftCoin: effective.giftCoin },
    audio: { volume: effective.volume, enabled: effective.audioEnabled },
    feed: { maxItems: effective.maxItems, opsBuffer: effective.opsBuffer },
  };
}

export { SOURCE_KINDS };

/* ------------------------------------------------------------------ *
 * 不上屏名单（REQ-17）：每行一条规则、`#` 注释、空行容忍
 * 网关只负责装载与状态呈现；**上屏判定在 overlay 侧**（T-1.5），
 * 因为两侧要看到同一事实（REQ-25），过滤不能发生在广播之前。
 * ------------------------------------------------------------------ */

/**
 * 单条规则的正文上限（**唯一来源**）：装载侧把超长的行记为 `parseErrors` 并跳过，
 * `filter.append` 的入站闸门读同一个数（`persist.ts` 的 `PERSIST_LIMITS`）——
 * 两处各写一份会让「写得进去但装载时被静默丢掉」这种半死状态成为可能（DEC-51）。
 */
export const FILTER_RULE_MAX_CHARS = 120;

export interface FilterLoadResult {
  exists: boolean;
  /** 生效规则（已去注释与空行） */
  terms: string[];
  /** 只记行号与原因，不把规则原文写进状态（REQ-34） */
  parseErrors: { line: number; reason: string }[];
  loadedTs: number;
  lines: number;
  detail: string;
}

export function parseFilterList(
  text: string,
  firstLine = 1,
): Omit<FilterLoadResult, "exists" | "loadedTs" | "detail"> {
  const terms: string[] = [];
  const parseErrors: { line: number; reason: string }[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    const no = index + firstLine;
    const trimmed = line.trim();
    if (trimmed.length === 0) return; // 空行容忍
    if (trimmed.startsWith("#")) return; // 注释
    if (/[\x00-\x08\u000B\u000C\x0E-\x1F]/.test(line)) {
      parseErrors.push({ line: no, reason: "含控制字符" });
      return;
    }
    if (trimmed.length > FILTER_RULE_MAX_CHARS) {
      parseErrors.push({ line: no, reason: `单条规则超过 ${FILTER_RULE_MAX_CHARS} 字符` });
      return;
    }
    terms.push(trimmed);
  });
  return { terms, parseErrors, lines: lines.length };
}

/* ------------------------------------------------------------------ *
 * 名单装载（DEC-85 内联形制）
 *
 * 退役前的这一节是「名单文件路径的限域判定」（REQ-46 / DEC-37 / AC-A-53）：名单正文在
 * `config/danmaku-filter.local.txt`，网关要读一个由上行补丁指定的路径，因此必须挡住
 * 「目录外」与 `..` 逃逸——那会让 `/status` 的 filter 块变成本机文件存在性 oracle。
 * DEC-85 把名单内联进 config.local.yaml 的 `filter.rules`（多行串）之后，**读取路径这个
 * 输入面不存在了**：正文来自已装载好的配置对象，限域机器没有作用对象，整块随该形制退役。
 * 名单文件名的唯一真相在共享包字段表与 internal/contract/config.go（DEC-108 两侧同改）。
 * ------------------------------------------------------------------ */

/** 「无名单」的说明（DEC-85：文案里不出现任何文件路径） */
const FILTER_ABSENT_DETAIL = "无名单：按「无名单」运行";

/**
 * 名单装载：正文为空是「无名单」状态，不是错误（REQ-27 的同一条不变量）。
 * 与 Go `internal/runtimecfg/filterlist.go` 的 `LoadFilterList` 同源——含 detail 文案的
 * 逐字形制（`已载入 N 条规则` / 追加 `；M 行被跳过`），状态端点与 filter.append 回执都外显它。
 *
 * `firstLine` 恒为 1：正文是一段独立的 YAML 多行串，行号要给运维对着 `filter.rules` 数，
 * 不是对着整个 config.local.yaml 数。
 */
export function loadFilterList(rules: string, opts: { now?: () => number } = {}): FilterLoadResult {
  const now = opts.now?.() ?? Date.now();
  if (rules.trim().length === 0) {
    return {
      exists: false,
      terms: [],
      parseErrors: [],
      loadedTs: now,
      lines: 0,
      detail: FILTER_ABSENT_DETAIL,
    };
  }
  const parsed = parseFilterList(rules, 1);
  return {
    exists: true,
    loadedTs: now,
    detail:
      parsed.parseErrors.length > 0
        ? `已载入 ${parsed.terms.length} 条规则；${parsed.parseErrors.length} 行被跳过`
        : `已载入 ${parsed.terms.length} 条规则`,
    ...parsed,
  };
}

/**
 * 把 override 深合并进 base（DEC-84，与 Go `internal/runtimecfg/merge.go` 的 DeepMerge 同源）：
 * 两侧都是对象时逐键递归合并（override 的新键按自身顺序追加），标量 / 数组 / null 一律整体替换。
 *
 * 三条承重纪律，改动前逐条对照 Go：
 * ① 两侧输入都不被修改（返回值是新造的对象）——装载路径上模板对象还要给 config.save 复用；
 * ② 只有 `undefined`（键不存在）算「缺省」；显式 `null` 是**有效覆盖值**，会顶掉模板那一项——
 *    Go 侧 `KindMissing` 与 `KindNull` 是两种 Kind，这一条按那个区分移植，不可合并处理；
 * ③ 数组整体替换而不是逐元素合并——`filter.rules` 与 `metrics.include` 这类名单键的语义是
 *    「本机覆盖就是最终真相」，逐元素合并会让删不掉一条规则。
 */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return structuredClone(base);
  if (base === undefined) return structuredClone(override);
  if (isPlainObject(base) && isPlainObject(override)) {
    const out: Record<string, unknown> = structuredClone(base);
    for (const [key, value] of Object.entries(override)) {
      out[key] = deepMerge(out[key], value);
    }
    return out;
  }
  return structuredClone(override);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

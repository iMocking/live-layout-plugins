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
 * 名单路径（REQ-46 / DEC-37 / AC-A-53）同一条道理：热改分支的形状判定复用字段表里已声明的
 * `pattern` / `patternHint`（早先这里手写「是字符串 + 长度 ≤120」，把声明绕过了），装载再断言
 * 解析后的真实路径落在 `configDir` 之内 —— 声明本身放行 `..` 与任意层级的 `/`（现盘实测见
 * `test/gateway-filter.test.mjs`），所以「过一遍 pattern」不等于闭合，两条缺一不可。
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
  /** 只要求重读文件（ops 在界面外改了 txt 时用） */
  reload?: boolean;
  /**
   * 换名单文件：相对 `config/` 的名字或子目录内路径（绝对路径只有在落在配置目录内、
   * 且调用方传了 `configDir` 锚点时才可能被接受）；含 `..` 段一律拒（REQ-46 / AC-A-53）。
   */
  path?: string;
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
  /** 名单文件路径（绝对） */
  filterPath: string;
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

/** 校验入站补丁：未知键与非法值都给字段级错误名（DEC-22 的代价项） */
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
        if (key !== "reload" && key !== "path") {
          issues.push(
            mkIssue(
              `filter.${key}`,
              "unknown-key",
              "filter 只支持 reload / path",
              "reload / path",
              key,
            ),
          );
        }
      }
      if ("reload" in obj && typeof obj.reload !== "boolean") {
        issues.push(mkIssue("filter.reload", "type", "必须是布尔", "boolean", typeof obj.reload));
      }
      if ("path" in obj) {
        // 形状判定复用同一份声明（REQ-46）：checkLeaf 从字段表读 type / pattern / patternHint，
        // 不在这里重写长度或正则 —— 重写就是 DEC-37 被拒项③（热改分支私有正则）。
        const shape = checkLeaf(["filter", "path"], obj.path);
        if (shape) {
          issues.push(shape);
        } else {
          const confined = confineFilterPath(String(obj.path), opts.configDir);
          if (!confined.ok) {
            issues.push(
              mkIssue(
                "filter.path",
                "pattern",
                `名单路径越出配置目录：${confined.reason ?? "越界"}（${FILTER_PATH_HINT}）`,
                FILTER_PATH_HINT,
                // 回显补丁原值而不是解析结果：AC-A-53 要求拒绝文案里不出现绝对路径
                String(obj.path),
              ),
            );
          }
        }
      }
    }
  }
  return { issues, leaves };
}

/** 从落盘配置得到运行期有效值（缺配置时用出厂默认，保证「未配置」也能演示，REQ-27） */
export function effectiveFromConfig(
  config: OverlayConfig | undefined,
  filterFile: string,
): EffectiveRuntime {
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
    filterPath: filterFile,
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
  const filterPatch = (raw as { filter?: FilterPatch }).filter;
  if (filterPatch?.path !== undefined) {
    // 走到这里说明 filter.path 已过声明式形状校验 + 限域判定（validatePatch 里，先于任何写入）：
    // 被拒的补丁在上面的 `issues.length > 0` 就返回了，effective.filterPath 不会被换成越界值
    // ——「拒时配置不变」靠的是这个先后顺序，不是靠后面再回滚。
    effective.filterPath = filterPatch.path;
    changed.push("filter.path");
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

/** 有效值的脱敏投影（session.snapshot 的 config 扩展字段与状态端点共用） */
export function effectiveView(effective: EffectiveRuntime): Record<string, unknown> {
  return {
    source: { active: effective.active, seed: effective.seed, enhancer: { ...effective.enhancer } },
    thresholds: { giftCoin: effective.giftCoin },
    audio: { volume: effective.volume, enabled: effective.audioEnabled },
    feed: { maxItems: effective.maxItems, opsBuffer: effective.opsBuffer },
    filter: { path: effective.filterPath },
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
  path: string;
  exists: boolean;
  /** 生效规则（已去注释与空行） */
  terms: string[];
  /** 只记行号与原因，不把规则原文写进状态（REQ-34） */
  parseErrors: { line: number; reason: string }[];
  loadedTs: number;
  lines: number;
  detail: string;
  /**
   * 限域判定的拒绝原因（REQ-46）。`/status` 的 filter 块**不列这个字段**（server.ts 的
   * 状态形状是逐字段手写的），它是给装载方与测试用的可诊断位；面向运维的拒绝文案走
   * `validatePatch` 的 issues —— 否则「目录外的真实文件」与「不存在」在可见输出上就有了差别。
   */
  refused?: FilterPathRefusal;
}

export function parseFilterList(
  text: string,
  firstLine = 1,
): Omit<FilterLoadResult, "path" | "exists" | "loadedTs" | "detail"> {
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
 * 名单路径的限域（REQ-46 / DEC-37 / AC-A-53）
 *
 * 判定分两层，缺一层都不闭合：
 *  1. **形状**：复用字段表声明的 `pattern` / `patternHint`（`packages/shared/src/config.ts`
 *     的 `filter.path`）。声明侧现为 `^[A-Za-z0-9._/-]{1,120}\.txt$`，字符类里同时有 `.`
 *     与 `/`，所以 `../../x.txt` 与以 `/` 起头的路径**本来就过得了正则**（本轮实测见
 *     `test/gateway-filter.test.mjs`）—— 按裁决不收紧声明，收紧会让既有带子目录写法的
 *     落盘配置当场失效（DEC-37 代价项）。
 *  2. **落点**：必须落在 `configDir` 之内。这一层内部比两条轴，每条轴两侧同拼法 ——
 *     词法轴比 `lexical` 与**未解析**锚点（拦「拼法上就在目录外」），realpath 轴比两侧
 *     **都解析后**的结果（拦藏在中间的目录链 / junction）。拿未解析的一边去比解析后的
 *     一边，锚点自身带链（或祖先是链）时两侧永不同前缀，目录内的合法名单会被一并判越界。
 *     落点层才是把「本机文件存在性 oracle」关掉的钥匙，因为 `/status` 的 filter 块回
 *     `exists` / 条数 / 坏行行号 / 区分「不存在 vs 不可读」的 `detail`，读得到就读得到、
 *     读不到就静默按无名单运行（REQ-17 / REQ-27）。
 *
 * 锚点缺失时的退化口径（`configDir` 未传）：没有锚点就无从判断「落在其内」，于是只做
 * **词法**判定 —— 含 `..` 段一律拒，绝对形态拒（无从判定），相对且不含 `..` 的形制**原样
 * 返回相对串**，装载那次 `readFileSync` 因而按**进程 CWD** 解析；这条语义由
 * `test/gateway-filter.test.mjs` 的用例钉在案上，要换口径得先过它。realpath 那一层留给
 * **有锚点的入口**。生产链路的三个调用点都在 `server.ts`，且都带锚点：`:188` 的初始装载、
 * `:301` 的热改（`applyPatch`）、`:307` 的名单重读（`loadFilterList`）—— 传的都是
 * `paths.configDir`。无锚点退化只是测试与编程调用用的便利形制，不是生产现状。
 * ------------------------------------------------------------------ */

/** 契约里名单路径的声明（唯一真相在共享包字段表，这里只读不重写） */
const FILTER_PATH_FIELD = leaf("filter", "path");
const FILTER_PATH_HINT = String(FILTER_PATH_FIELD?.patternHint ?? "以 .txt 结尾的相对路径");

export type FilterPathRefusal = "outside-config-dir" | "no-anchor";

export interface ConfinedFilterPath {
  ok: boolean;
  /** 通过时给读取用的路径；**被拒时为 null**，调用方不得拿被拒路径去读文件 */
  resolved: string | null;
  /** 词法解析结果（无论通过与否都给，供装载方回显同形结果；被拒时不会被用于读取） */
  lexical: string;
  refusal?: FilterPathRefusal;
  /** 只给人看的短句：不含路径本身（AC-A-53 的「不回显解析后的绝对路径」） */
  reason?: string;
}

/** 词法逃逸形制：任一段是 `..`（正斜杠与反斜杠都当分隔符，跨平台一致地判） */
function hasDotSegment(path: string): boolean {
  return path.split(/[\\/]/).some((seg) => seg === "..");
}

/**
 * `child` 是否等于 `root` 或在其内。整段比较（`/cfg` 不算 `/cfg-x` 之内），
 * win32 大小写不敏感（`C:\` 与 `c:\`、`CONFIG` 与 `config` 是同一个目录）。
 */
function isInside(child: string, root: string): boolean {
  const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const c = fold(resolve(child));
  const r = fold(resolve(root));
  return c === r || c.startsWith(r + sep);
}

/**
 * 目标常常**不存在**（「无名单」是合法态，不是错误），直接 realpath 会抛。
 * 逐级向上找到最近的已存在祖先做 realpath，再把缺失段接回去 —— 符号链 / 目录 junction
 * 藏在祖先里时，这一步才会把真实落点露出来；祖先也解析不到才退回词法路径。
 */
function realpathDeepest(target: string): string {
  const missing: string[] = [];
  let node = target;
  for (let guard = 0; guard < 64; guard += 1) {
    try {
      const real = realpathSync(node);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch {
      const parent = dirname(node);
      if (parent === node) break;
      missing.push(basename(node));
      node = parent;
    }
  }
  return resolve(target);
}

/** 名单路径的限域判定（热改校验与装载共用同一个函数，免得两条入口两套规则） */
export function confineFilterPath(path: string, configDir?: string): ConfinedFilterPath {
  const anchored = typeof configDir === "string" && configDir.length > 0;
  // 词法落点：绝对形态按自身解析（`/etc/x.txt` 在 win32 上落到当前盘根，不该当成 config 相对），
  // 其余按「相对 config/」拼接；`./x.txt` 这类同目录写法是合法的，不计入逃逸。
  const lexical = anchored
    ? isAbsolute(path)
      ? resolve(path)
      : resolve(join(resolve(configDir!), path))
    : resolve(path);
  if (hasDotSegment(path)) {
    return {
      ok: false,
      resolved: null,
      lexical,
      refusal: "outside-config-dir",
      reason: "路径含上级目录段",
    };
  }
  if (!anchored) {
    return isAbsolute(path)
      ? {
          ok: false,
          resolved: null,
          lexical,
          refusal: "no-anchor",
          reason: "未提供配置目录锚点，绝对路径无从判定落点",
        }
      : { ok: true, resolved: path, lexical };
  }
  // 限域两层各自比较一条轴，同一层内两侧必须同拼法：
  //   词法层：`lexical`（未解析）vs `anchor`（未解析）—— 只拦「拼法上就在目录外」的形制。
  //   realpath 层：两侧都解析后再比 —— 目录链 / junction 藏在中间时只有这一层拦得住。
  // 把未解析的 `lexical` 与解析后的 `anchor` 比（旧写法）会让「锚点自身是链、或锚点的
  // 祖先是链」时两侧永不同前缀，于是目录内的合法名单也被一并判越界（评审 F1，2026-12-15）。
  const anchor = resolve(configDir!);
  if (!isInside(lexical, anchor)) {
    return {
      ok: false,
      resolved: null,
      lexical,
      refusal: "outside-config-dir",
      reason: "解析后落在配置目录之外",
    };
  }
  const root = realpathDeepest(anchor);
  const real = realpathDeepest(lexical);
  if (!isInside(real, root)) {
    return {
      ok: false,
      resolved: null,
      lexical,
      refusal: "outside-config-dir",
      reason: "经符号链解析后落在配置目录之外",
    };
  }
  return { ok: true, resolved: real, lexical };
}

/** 「读不到」与「被限域挡下」共用一句文案（AC-A-53：两种情形在可见输出上不可区分） */
const FILTER_ABSENT_DETAIL = "名单文件不存在：按「无名单」运行";

/** 名单装载：读不到文件是「无名单」状态，不是错误（REQ-27 的同一条不变量） */
export function loadFilterList(
  path: string,
  opts: { now?: () => number; configDir?: string } = {},
): FilterLoadResult {
  const now = opts.now?.() ?? Date.now();
  const confined = confineFilterPath(path, opts.configDir);
  // 被拒时仍给出与「缺失」同形的结果对象：exists / terms / parseErrors / lines / detail 全部
  // 与 ENOENT 分支一致；path 用词法解析结果（不 realpath、不进 detail、不带拒绝原因文案）。
  const resolved = confined.resolved ?? confined.lexical;
  if (!confined.ok) {
    return {
      path: resolved,
      exists: false,
      terms: [],
      parseErrors: [],
      loadedTs: now,
      lines: 0,
      detail: FILTER_ABSENT_DETAIL,
      refused: confined.refusal,
    };
  }
  let text: string;
  try {
    text = readFileSync(resolved, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      path: resolved,
      exists: false,
      terms: [],
      parseErrors: [],
      loadedTs: now,
      lines: 0,
      detail: code === "ENOENT" ? FILTER_ABSENT_DETAIL : `名单不可读：${String(code)}`,
    };
  }
  const parsed = parseFilterList(text);
  return {
    path: resolved,
    exists: true,
    loadedTs: now,
    detail:
      parsed.parseErrors.length > 0
        ? `载入 ${parsed.terms.length} 条规则，${parsed.parseErrors.length} 行被跳过`
        : `载入 ${parsed.terms.length} 条规则`,
    ...parsed,
  };
}

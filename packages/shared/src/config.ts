/**
 * 配置契约：字段表（唯一来源）→ JSON Schema + 校验器 + 示例文件
 *
 * 依据 docs/02 §6、REQ-11 / REQ-19 / REQ-27 / REQ-1，决策 DEC-1 / DEC-22。
 * 要点：
 * - 配置文件里只有房间标识的**引用名**，真值在 `config/config.local.yaml` 的 `secrets` 段（REQ-1 / REQ-27）；
 * - 校验失败必须给出**字段级错误名**（`path`），不是整坨报错（DEC-22 的代价项）；
 * - 缺文件不是错误，进入「未配置」态（REQ-27），由 apps/gateway 的 loader 表达。
 */
import { SOURCE_KINDS, type SourceKind, type ViewKind } from "./common.js";
import { DEFAULT_GIFT_COIN } from "./events.js";
import {
  HUD_SLOTS,
  SLOT_COORDS,
  SLOT_NAMES,
  hudContentRect,
  isInsideSafe,
  resolveSlots,
  type SlotName,
} from "./slots.js";
import { DEFAULT_PORTS, devServerUrl, gatewayWsUrl } from "./ports.js";
import {
  STYLE_PRESET_KEYS,
  TEMPLATE_KEYS,
  validateThemeConfig,
  type ThemeConfig,
} from "./theme.js";
import { exampleSecretsDocument } from "./secrets.js";
import { canvasTokens, SAFE_INSET } from "./tokens.js";

export type IssueCode =
  | "missing"
  | "type"
  | "const"
  | "enum"
  | "min"
  | "max"
  | "pattern"
  | "unknown-key"
  | "out-of-safe-area"
  | "conflict";

export interface ConfigIssue {
  /** 字段路径，例如 `thresholds.giftCoin`（T-0.4 验收要求的「字段级错误名」） */
  path: string;
  code: IssueCode;
  message: string;
  expected: string;
  received: string;
}

export interface ConfigValidationResult {
  ok: boolean;
  issues: ConfigIssue[];
  /** 仅当 ok 为 true 时给出 */
  value?: OverlayConfig;
}

export interface SlotOverride {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  z?: number;
}

export interface OverlayConfig {
  room: { idRef: string; codeRef: string };
  source: {
    active: SourceKind;
    seed: number;
    enhancer: { enabled: boolean; ackRisk: boolean };
  };
  thresholds: { giftCoin: number };
  audio: { volume: number; enabled: boolean };
  layout: {
    canvas: string;
    safeInset: number;
    slots: Partial<Record<SlotName, SlotOverride>>;
  };
  feed: { maxItems: number; opsBuffer: number };
  filter: { path: string };
  transport: { gateway: string; devServer: string };
  theme: ThemeConfig;
}

type Scalar = string | number | boolean;

interface FieldBase {
  doc: string;
}

export interface LeafField extends FieldBase {
  kind: "string" | "integer" | "number" | "boolean";
  example: Scalar;
  const?: Scalar;
  enum?: readonly Scalar[];
  min?: number;
  max?: number;
  /** 正则源码；配合 patternHint 生成可读提示 */
  pattern?: string;
  patternHint?: string;
}

export interface ObjectField extends FieldBase {
  kind: "object";
  fields: Record<string, ConfigField>;
}

export interface SlotsField extends FieldBase {
  kind: "slots";
  example: Record<string, unknown>;
}

export interface ThemeField extends FieldBase {
  kind: "theme";
  example: unknown;
  /** 示例配置里 theme 对象内的子字段说明（`theme.template` / `theme.style`） */
  subDocs?: Readonly<Record<string, string>>;
}

export type ConfigField = LeafField | ObjectField | SlotsField | ThemeField;

/** 示例文件中允许出现的说明性键（校验器忽略，不算 unknown-key） */
export const DOC_KEYS = ["_readme", "_doc"] as const;

const REF_PATTERN = "^[a-z][a-z0-9_-]{0,31}$";
const REF_HINT = "引用名（小写字母开头的短名），不是房间号或身份码本身";
const PATH_PATTERN = "^[A-Za-z0-9._/-]{1,120}\\.txt$";

/**
 * REQ-11 的礼物阈值默认值（唯一声明处在 `events.ts`，那里是观众可见层也能到的入口）。
 * 本文件只具名再导出：`@soforge/live-layout-shared/server` 的既有引用面（配置示例、桩源、M1 过滤器）
 * 不必改说明符，而 `= 5000` 这个数全仓仍只写一次。
 */
export { DEFAULT_GIFT_COIN };

export const OVERLAY_CONFIG_FIELDS: Record<string, ConfigField> = Object.freeze({
  room: Object.freeze({
    kind: "object",
    doc: "房间标识：只存放指向密钥文件的引用名，真值不进仓库（REQ-1 / REQ-27 / DEC-1）",
    fields: Object.freeze({
      idRef: Object.freeze({
        kind: "string",
        doc: "指向 config/config.local.yaml 的 secrets.rooms 表的键名；房间号本身不写在这里",
        pattern: REF_PATTERN,
        patternHint: REF_HINT,
        example: "primary",
      }),
      codeRef: Object.freeze({
        kind: "string",
        doc: "指向 config/config.local.yaml 的 secrets.codes 表的键名；主播身份码本身不写在这里",
        pattern: REF_PATTERN,
        patternHint: REF_HINT,
        example: "host",
      }),
    }),
  }),
  source: Object.freeze({
    kind: "object",
    doc: "数据源选择（REQ-20 / DEC-7）",
    fields: Object.freeze({
      active: Object.freeze({
        kind: "string",
        doc: "当前数据源：stub=桩（v1 默认与验收路径）、open=官方通道、enhancer=非官方增强",
        enum: SOURCE_KINDS,
        example: "stub",
      }),
      seed: Object.freeze({
        kind: "integer",
        doc: "桩源种子；同种子必须逐条重放出同一序列（REQ-25）",
        min: 0,
        max: 1e9,
        example: 0,
      }),
      enhancer: Object.freeze({
        kind: "object",
        doc: "非官方增强开关（REQ-19 / DEC-11）",
        fields: Object.freeze({
          enabled: Object.freeze({
            kind: "boolean",
            doc: "是否允许建立非官方连接；出厂默认 false",
            example: false,
          }),
          ackRisk: Object.freeze({
            kind: "boolean",
            doc: "是否已确认非公开接口的法律与存续风险；与 enabled 同时为 true 才连接（摩擦设计）",
            example: false,
          }),
        }),
      }),
    }),
  }),
  thresholds: Object.freeze({
    kind: "object",
    doc: "上屏阈值（REQ-11）",
    fields: Object.freeze({
      giftCoin: Object.freeze({
        kind: "integer",
        doc: "礼物金瓜子阈值，价值 ≥ 该值才进入观众可见层；改后即时生效不需重启",
        min: 1,
        max: 1e7,
        example: DEFAULT_GIFT_COIN,
      }),
    }),
  }),
  audio: Object.freeze({
    kind: "object",
    doc: "本机提示音（REQ-18 / DEC-13）；只在本机层播放，不进推流音轨",
    fields: Object.freeze({
      volume: Object.freeze({
        kind: "number",
        doc: "提示音音量，0 为完全静音",
        min: 0,
        max: 1,
        example: 0.4,
      }),
      enabled: Object.freeze({
        kind: "boolean",
        doc: "提示音总开关",
        example: true,
      }),
    }),
  }),
  layout: Object.freeze({
    kind: "object",
    doc: "画布与安全区（REQ-5 / REQ-6 / DEC-4）",
    fields: Object.freeze({
      canvas: Object.freeze({
        kind: "string",
        doc: "画布规格；v1 只有横屏 16:9，不做竖屏（REQ-7）",
        const: canvasTokens.label,
        example: canvasTokens.label,
      }),
      safeInset: Object.freeze({
        kind: "number",
        doc: "内容安全区内缩比例；固定 0.05（1920×1080 下左右各 96px、上下各 54px）",
        const: SAFE_INSET,
        example: SAFE_INSET,
      }),
      slots: Object.freeze({
        kind: "slots",
        doc: `槽位覆写表，键取自 ${SLOT_NAMES.join(" / ")}；值是 {x,y,w,h,z} 的任意子集，缺省沿用令牌组合值。信息槽覆写后仍必须落在 HUD 内容包络内（DEC-69：外框内侧 40px），frame 不越画布`,
        example: {},
      }),
    }),
  }),
  feed: Object.freeze({
    kind: "object",
    doc: "事件流容量（REQ-10 / REQ-16）",
    fields: Object.freeze({
      maxItems: Object.freeze({
        kind: "integer",
        doc: "观众可见层事件流的滚动窗口条数",
        min: 1,
        max: 64,
        example: 8,
      }),
      opsBuffer: Object.freeze({
        kind: "integer",
        doc: "本机层弹幕缓冲上限，超出丢弃最旧",
        min: 20,
        max: 5000,
        example: 200,
      }),
    }),
  }),
  filter: Object.freeze({
    kind: "object",
    doc: "不上屏名单（REQ-17）；文件本身是 gitignore 的本机文件",
    fields: Object.freeze({
      path: Object.freeze({
        kind: "string",
        doc: "名单文件路径（相对 config/），每行一条规则、支持 # 注释、热加载",
        pattern: PATH_PATTERN,
        patternHint: "以 .txt 结尾的相对路径，例如 danmaku-filter.local.txt",
        example: "danmaku-filter.local.txt",
      }),
    }),
  }),
  transport: Object.freeze({
    kind: "object",
    doc: "传输端点（DEC-18 / DEC-23）；联调地址由配置注入而不是代码常量（REQ-30）",
    fields: Object.freeze({
      gateway: Object.freeze({
        kind: "string",
        doc: "网关本地 WebSocket 地址；只允许环回地址，绝不公网暴露（REQ-21）",
        pattern: "^ws://127\\.0\\.0\\.1:[0-9]{2,5}$",
        patternHint: "ws://127.0.0.1:<port>",
        example: gatewayWsUrl(DEFAULT_PORTS.gateway),
      }),
      devServer: Object.freeze({
        kind: "string",
        doc: "overlay 开发服务地址；直播姬「素材 → 浏览器」填这个值（docs/02 §1）",
        pattern: "^http://127\\.0\\.0\\.1:[0-9]{2,5}$",
        patternHint: "http://127.0.0.1:<port>",
        example: devServerUrl(DEFAULT_PORTS.devServer),
      }),
    }),
  }),
  theme: Object.freeze({
    kind: "theme",
    doc: "版式模板 + 风格主题（DEC-61～DEC-64）：template 选版式，style 选六套预设之一，overrides 再逐项覆盖色值/圆角/线宽/字体/背景/立绘/分区开关/文案；由主题编辑器写入",
    subDocs: Object.freeze({
      template:
        "版式模板：cyber = 科技 HUD（既有上屏面）；classic = 经典分区（参考图布局，分区可配）",
      style:
        "风格预设：cute / tech / warm / game / cyber / ink 六选一；清空 overrides 即回到所选预设",
    }),
    example: Object.freeze({ template: "cyber", style: "cyber" }),
  }),
});

export interface ResolvedLayout {
  canvas: { width: number; height: number; label: string };
  safeInset: number;
  slots: Record<SlotName, { x: number; y: number; w: number; h: number; z: number }>;
}

export function resolveLayout(config: Pick<OverlayConfig, "layout">): ResolvedLayout {
  return {
    canvas: { ...canvasTokens },
    safeInset: config.layout.safeInset,
    slots: resolveSlots(config.layout.slots),
  };
}

/* ------------------------------------------------------------------ *
 * 校验器
 * ------------------------------------------------------------------ */

function describe(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function isDocKey(key: string): boolean {
  return (DOC_KEYS as readonly string[]).includes(key);
}

function checkLeaf(path: string, field: LeafField, value: unknown, issues: ConfigIssue[]): void {
  const push = (code: IssueCode, message: string, expected: string): void => {
    issues.push({ path, code, message, expected, received: describe(value) });
  };

  if (field.kind === "string") {
    if (typeof value !== "string") return push("type", `${path} 必须是字符串`, "string");
    if (field.const !== undefined && value !== field.const) {
      return push("const", `${path} 只能是 ${String(field.const)}`, String(field.const));
    }
    if (field.enum && !field.enum.includes(value)) {
      return push("enum", `${path} 必须是 ${field.enum.join(" | ")} 之一`, field.enum.join(" | "));
    }
    if (field.pattern && !new RegExp(field.pattern).test(value)) {
      return push(
        "pattern",
        `${path} 不符合格式：${field.patternHint ?? field.pattern}`,
        field.patternHint ?? field.pattern,
      );
    }
    return;
  }

  if (field.kind === "boolean") {
    if (typeof value !== "boolean") return push("type", `${path} 必须是 true/false`, "boolean");
    if (field.const !== undefined && value !== field.const) {
      return push("const", `${path} 只能是 ${String(field.const)}`, String(field.const));
    }
    return;
  }

  // number / integer
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return push("type", `${path} 必须是数字`, "number");
  }
  if (field.kind === "integer" && !Number.isInteger(value)) {
    return push("type", `${path} 必须是整数`, "integer");
  }
  if (field.const !== undefined && value !== field.const) {
    return push("const", `${path} 只能是 ${String(field.const)}`, String(field.const));
  }
  if (field.min !== undefined && value < field.min) {
    return push("min", `${path} 不得小于 ${field.min}`, `>= ${field.min}`);
  }
  if (field.max !== undefined && value > field.max) {
    return push("max", `${path} 不得大于 ${field.max}`, `<= ${field.max}`);
  }
}

function checkSlots(path: string, value: unknown, issues: ConfigIssue[]): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push({
      path,
      code: "type",
      message: `${path} 必须是对象（槽位名 → 覆写值）`,
      expected: "object",
      received: describe(value),
    });
    return;
  }
  for (const [key, raw] of Object.entries(value)) {
    if (isDocKey(key)) continue;
    if (!(SLOT_NAMES as readonly string[]).includes(key)) {
      issues.push({
        path: `${path}.${key}`,
        code: "unknown-key",
        message: `未知槽位名 ${key}，可用槽位：${SLOT_NAMES.join(" / ")}`,
        expected: SLOT_NAMES.join(" | "),
        received: "key",
      });
      continue;
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      issues.push({
        path: `${path}.${key}`,
        code: "type",
        message: `槽位 ${key} 的覆写必须是对象`,
        expected: "object",
        received: describe(raw),
      });
      continue;
    }
    const override: SlotOverride = {};
    for (const [coord, v] of Object.entries(raw as Record<string, unknown>)) {
      const coordPath = `${path}.${key}.${coord}`;
      if (!(SLOT_COORDS as readonly string[]).includes(coord)) {
        issues.push({
          path: coordPath,
          code: "unknown-key",
          message: `未知槽位属性 ${coord}，可用属性：${SLOT_COORDS.join(" / ")}`,
          expected: SLOT_COORDS.join(" | "),
          received: "key",
        });
        continue;
      }
      const slotCoord = coord as (typeof SLOT_COORDS)[number];
      const coordPathMerged = `${path}.${key}.${slotCoord}`;
      if (typeof v !== "number" || !Number.isInteger(v) || (slotCoord !== "z" && v < 0)) {
        issues.push({
          path: coordPathMerged,
          code: "type",
          message:
            slotCoord === "z"
              ? `${coordPathMerged} 必须是整数`
              : `${coordPathMerged} 必须是非负整数`,
          expected: slotCoord === "z" ? "integer" : "integer >= 0",
          received: describe(v),
        });
        continue;
      }
      override[slotCoord] = v;
    }
    const merged = resolveSlots({ [key]: override })[key as SlotName];
    const limit =
      key === "frame"
        ? { x: 0, y: 0, w: canvasTokens.width, h: canvasTokens.height }
        : hudContentRect();
    if (!isInsideSafe(merged, limit)) {
      issues.push({
        path: `${path}.${key}`,
        code: "out-of-safe-area",
        message:
          key === "frame"
            ? "槽位 frame 的包围盒越出画布"
            : `槽位 ${key} 的包围盒越出 HUD 内容包络（DEC-69：外框内距 40px）`,
        expected: key === "frame" ? "落在画布内" : "落在内容包络内",
        received: `x=${merged.x} y=${merged.y} w=${merged.w} h=${merged.h}`,
      });
    }
  }
}

function walk(path: string, field: ConfigField, value: unknown, issues: ConfigIssue[]): void {
  if (field.kind === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      issues.push({
        path,
        code: "type",
        message: `${path} 必须是对象`,
        expected: "object",
        received: describe(value),
      });
      return;
    }
    const obj = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(field.fields)) {
      const childPath = `${path}.${key}`;
      if (obj[key] === undefined) {
        issues.push({
          path: childPath,
          code: "missing",
          message: `缺少 ${childPath}`,
          expected: child.kind,
          received: "undefined",
        });
        continue;
      }
      walk(childPath, child, obj[key], issues);
    }
    for (const key of Object.keys(obj)) {
      if (isDocKey(key) || key in field.fields) continue;
      issues.push({
        path: `${path}.${key}`,
        code: "unknown-key",
        message: `${path} 下没有字段 ${key}`,
        expected: Object.keys(field.fields).join(" | "),
        received: "key",
      });
    }
    return;
  }
  if (field.kind === "slots") {
    checkSlots(path, value, issues);
    return;
  }
  if (field.kind === "theme") {
    issues.push(...validateThemeConfig(value, path));
    return;
  }
  checkLeaf(path, field, value, issues);
}

/** 跨字段约束（docs/02 §6 要点：enhancer 双开关；REQ-19） */
function crossFieldIssues(config: OverlayConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const { active, enhancer } = config.source;
  if (active === "enhancer" && !(enhancer.enabled && enhancer.ackRisk)) {
    issues.push({
      path: "source.enhancer.ackRisk",
      code: "conflict",
      message:
        "source.active=enhancer 需要 enabled 与 ackRisk 同时为 true（DEC-11 的摩擦设计）；请把 source.active 改回 stub 或补齐两个开关",
      expected: "enabled && ackRisk === true",
      received: `enabled=${enhancer.enabled} ackRisk=${enhancer.ackRisk}`,
    });
  }
  return issues;
}

export function validateOverlayConfig(raw: unknown): ConfigValidationResult {
  const issues: ConfigIssue[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    issues.push({
      path: "(root)",
      code: "type",
      message: "配置根必须是对象",
      expected: "object",
      received: describe(raw),
    });
    return { ok: false, issues };
  }
  for (const [key, field] of Object.entries(OVERLAY_CONFIG_FIELDS)) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined) {
      issues.push({
        path: key,
        code: "missing",
        message: `缺少 ${key}`,
        expected: field.kind,
        received: "undefined",
      });
      continue;
    }
    walk(key, field, value, issues);
  }
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (isDocKey(key) || key in OVERLAY_CONFIG_FIELDS) continue;
    issues.push({
      path: key,
      code: "unknown-key",
      message: `配置根没有字段 ${key}`,
      expected: Object.keys(OVERLAY_CONFIG_FIELDS).join(" | "),
      received: "key",
    });
  }
  if (issues.length > 0) return { ok: false, issues };

  const value = raw as OverlayConfig;
  const conflicts = crossFieldIssues(value);
  if (conflicts.length > 0) return { ok: false, issues: conflicts };
  return { ok: true, issues: [], value };
}

/* ------------------------------------------------------------------ *
 * JSON Schema（与字段表同源）
 * ------------------------------------------------------------------ */

type JsonSchema = Record<string, unknown>;

function leafSchema(field: LeafField): JsonSchema {
  const base: JsonSchema = { type: field.kind === "integer" ? "integer" : field.kind };
  if (field.kind === "string") {
    if (field.const !== undefined) base.const = field.const;
    if (field.enum) base.enum = [...field.enum];
    if (field.pattern) base.pattern = field.pattern;
  }
  if (field.kind === "integer" || field.kind === "number") {
    if (field.const !== undefined) base.const = field.const;
    if (field.min !== undefined) base.minimum = field.min;
    if (field.max !== undefined) base.maximum = field.max;
  }
  base.description = field.pattern
    ? `${field.doc}（格式：${field.patternHint ?? field.pattern}）`
    : field.doc;
  return base;
}

function slotOverrideSchema(): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    minProperties: 0,
    properties: {
      x: { type: "integer", minimum: 0, description: "槽位左边（画布像素）" },
      y: { type: "integer", minimum: 0, description: "槽位上边（画布像素）" },
      w: { type: "integer", minimum: 1, description: "槽位宽度（画布像素）" },
      h: { type: "integer", minimum: 1, description: "槽位高度（画布像素）" },
      z: { type: "integer", description: "叠放次序" },
    },
    description: "单个槽位的覆写；信息槽包围盒落在 HUD 内容包络内（DEC-69），frame 不越画布",
  };
}

function toSchema(field: ConfigField): JsonSchema {
  if (field.kind === "object") {
    const properties: Record<string, JsonSchema> = {};
    for (const [key, child] of Object.entries(field.fields)) properties[key] = toSchema(child);
    return {
      type: "object",
      required: Object.keys(field.fields),
      additionalProperties: false,
      description: field.doc,
      properties,
    };
  }
  if (field.kind === "slots") {
    const properties: Record<string, JsonSchema> = {};
    for (const name of SLOT_NAMES) properties[name] = slotOverrideSchema();
    return {
      type: "object",
      additionalProperties: false,
      properties,
      description: field.doc,
    };
  }
  if (field.kind === "theme") {
    return {
      type: "object",
      additionalProperties: false,
      required: ["template", "style"],
      description: field.doc,
      properties: {
        template: { type: "string", enum: [...TEMPLATE_KEYS], description: "版式模板" },
        style: {
          type: "string",
          enum: [...STYLE_PRESET_KEYS],
          description: "风格预设；可再叠加 overrides 逐项覆盖",
        },
        overrides: {
          type: "object",
          description:
            "逐项覆盖（colors / alpha / radius / lineWidth / fonts / background / decor / regions / texts）",
        },
      },
    };
  }
  return leafSchema(field);
}

/** 生成 JSON Schema（draft 2020-12 风格）；与校验器共用同一张字段表 */
export function overlayConfigJsonSchema(): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  for (const [key, field] of Object.entries(OVERLAY_CONFIG_FIELDS))
    properties[key] = toSchema(field);
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://live-layout.local/schema/overlay.config.schema.json",
    title: "config.yaml",
    description:
      "直播布局叠加插件的配置契约：入库模板 config/config.yaml 提供默认值，本机覆盖写 config/config.local.yaml（gitignored）。房间标识与身份码只以引用名出现，真值只填在 config/config.local.yaml 的 secrets 段（REQ-1 / REQ-27 / DEC-22 / DEC-84）。",
    type: "object",
    required: Object.keys(OVERLAY_CONFIG_FIELDS),
    additionalProperties: false,
    properties,
  };
}

/* ------------------------------------------------------------------ *
 * 示例配置（由字段表生成，保证逐字段说明 + 无真实值）
 * ------------------------------------------------------------------ */

function collectDocs(prefix: string, field: ConfigField, into: Record<string, string>): void {
  into[prefix] = field.doc;
  if (field.kind === "object") {
    for (const [key, child] of Object.entries(field.fields)) {
      collectDocs(`${prefix}.${key}`, child, into);
    }
  }
  if (field.kind === "theme" && field.subDocs) {
    for (const [key, doc] of Object.entries(field.subDocs)) {
      into[`${prefix}.${key}`] = doc;
    }
  }
}

function collectExample(prefix: string, field: ConfigField, into: Record<string, unknown>): void {
  if (field.kind === "object") {
    const nested: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(field.fields)) {
      collectExample(prefix ? `${prefix}.${key}` : key, child, nested);
    }
    into[prefix.split(".").pop() as string] = nested;
    return;
  }
  into[prefix.split(".").pop() as string] = field.example;
}

export function configFieldDocs(): Record<string, string> {
  const docs: Record<string, string> = {};
  for (const [key, field] of Object.entries(OVERLAY_CONFIG_FIELDS)) {
    collectDocs(key, field, docs);
  }
  return docs;
}

export function exampleConfigObject(): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(OVERLAY_CONFIG_FIELDS)) {
    collectExample(key, field, raw);
  }
  return raw;
}

export function exampleConfigDocument(): Record<string, unknown> {
  return {
    _readme: [
      "本文件是入库的默认配置模板（config/config.yaml）：所有字段给出默认值。",
      "本机覆盖写在 config/config.local.yaml（已被 .gitignore 忽略，只写需要改的键；对象递归合并，标量与数组整体替换）。",
      "本模板不含任何真实房间号 / 身份码 / 密钥：房间标识与身份码只写引用名，真值只填在 config/config.local.yaml 的 secrets 段。",
      "见 docs/02-技术方案.md §6。",
    ].join(" "),
    _doc: configFieldDocs(),
    ...exampleConfigObject(),
    secrets: exampleSecretsDocument(),
  };
}

export type { SourceKind, ViewKind };
export { HUD_SLOTS };

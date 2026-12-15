/**
 * 仓库扫描规则（纯数据 + 纯函数）
 *
 * `npm run lint:repo` 与 `test/repo.test.mjs` 共用这一张表，让「零硬编码房间标识」
 * 「颜色单一来源」「无常驻循环动画」「无竖屏实现」这类**负向验收**有可执行断言
 * （REQ-1 / REQ-4 / REQ-7 / REQ-8 / AC-A-01 / AC-A-08 / AC-A-09）。
 *
 * 扫描必须用 Node 读文件（Git Bash 的 sed/grep 会把 CRLF 当成 LF），
 * 因此规则本身只处理字符串，文件遍历在 scripts/lib/repo.mjs。
 */

export type ScanScope =
  | "source" /*  *.ts / *.mjs / *.css / *.html 源码 */
  | "config" /*  config/** */
  | "manifest" /*  package.json / tsconfig*.json / .gitignore 等 */
  | "dist" /*  构建产物 */
  | "doc" /*  docs/** */
  | "generated"; /*  带 GENERATED 标记的生成物 */

export interface ScanHit {
  ruleId: string;
  file: string;
  line: number;
  excerpt: string;
  hint: string;
}

export interface ScanRule {
  id: string;
  title: string;
  trace: string;
  scopes: readonly ScanScope[];
  pattern: RegExp;
  /** 命中后还要通过 looksLikeRealValue() 才算问题（排除 `code: "type"` 这类合法代码） */
  requiresRealValue?: boolean;
  /** 匹配前先抹掉的片段（CSS 色值不应被当成房间号） */
  strip?: RegExp;
  /**
   * 豁免文件（前缀匹配）。规则表本身要写出 `portrait`、`pnpm` 这些关键词，
   * 扫描器不能把自己定义规则的源码判成违规。
   */
  exemptFiles?: readonly string[];
  hint: string;
}

/** 十六进制色值 */
export const HEX_COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b/g;

/**
 * CRLF 或 BOM。用 new RegExp + 转义字符串写，避免本文件里真的出现 U+FEFF
 * （否则这条规则会扫到自己）。
 */
export const CRLF_OR_BOM = new RegExp("\\r|\\uFEFF", "g");

/** 任何颜色字面量（含函数式），用于「overlay 侧不得有第二处硬编码颜色」 */
export const ANY_COLOR_LITERAL =
  /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(|\b(?:red|blue|green|white|black|gray|grey|cyan|magenta|yellow)\b/g;

/** 敏感字段名后跟字面量赋值 */
export const SECRET_ASSIGMENT =
  /(?<![\w.-])(?:room_?id|roomid|room_no|房间号|identity_?code|code|access_?key|access_?secret|app_?key|secret|token|cookie|sessdata|buvid)(?![\w.-])["']?\s*[:=]\s*(?:"([^"\n]*)"|'([^'\n]*)'|([0-9]+))/gi;

const PLACEHOLDERISH: readonly RegExp[] = [
  /^\s*$/,
  /^<.*>$/,
  /^\{\{.*\}\}$/,
  /^\$\{.*\}$/,
  /^REPLACE_?ME$/i,
  /^YOUR[_-]/i,
  /^(?:x|X){4,}$/,
  /^0+$/,
  /^123(?:456)?$/,
  /example/i,
  /placeholder/i,
  /dummy/i,
  /fake/i,
  /your/i,
  /todo/i,
  /changeme/i,
  /^\s*(?:string|number|boolean|integer|object|array)\s*$/,
  // 本工程里的合法短标签：引用名、状态名、错误码、消息类型名
  /^(?:primary|host|default|stub|open|enhancer|overlay|ops|gateway|devServer|type|missing|pattern|const|enum|unknown-key|conflict)$/i,
];

/** 值是否像真值（把 `code: "type"`、`idRef: "primary"` 这类合法代码排除掉） */
export function looksLikeRealValue(value: string): boolean {
  if (PLACEHOLDERISH.some((re) => re.test(value))) return false;
  if (/[\s，。、：；（）《》]/.test(value)) return false;
  if (/[一-鿿]/.test(value)) return false;
  if (/^(?:https?|ws|wss):\/\//.test(value)) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return false;
  if (/^--[\w-]+/.test(value)) return false;
  if (/[\\^$*+?()[\]{}|]/.test(value)) return false;
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(value)) return false;
  if (value.length < 6) return false;
  const hasDigit = /[0-9]/.test(value);
  return hasDigit || (value.length >= 16 && /[A-Z]/.test(value));
}

function rule(r: ScanRule): ScanRule {
  return Object.freeze({
    ...r,
    scopes: Object.freeze([...r.scopes]) as readonly ScanScope[],
    exemptFiles: r.exemptFiles
      ? (Object.freeze([...r.exemptFiles]) as readonly string[])
      : Object.freeze([]),
  });
}

/** 规则表自身的存放位置（src 与编译产物），扫描时必须豁免，否则规则会判自己违规 */
const RULE_SELF_EXEMPT: readonly string[] = [
  "packages/shared/src/scan-rules.ts",
  "packages/shared/dist/scan-rules.js",
  "packages/shared/dist/scan-rules.d.ts",
];

export const SCAN_RULES: readonly ScanRule[] = Object.freeze([
  rule({
    id: "room-id-literal",
    title: "房间号形态的裸数字字面量",
    trace: "REQ-1 / AC-A-01 / T-0.4",
    scopes: ["source", "config", "manifest", "dist", "generated"],
    // 6~10 位纯数字。13 位毫秒时间戳、4 位端口、4 位画布尺寸不会被命中。
    pattern: /(?<![0-9])[0-9]{6,10}(?![0-9])/g,
    strip: HEX_COLOR_LITERAL,
    hint: "房间号只能以引用名出现在配置里（room.idRef → config/secrets.local.json），见 docs/02 §6",
  }),
  rule({
    id: "secret-shaped-literal",
    title: "密钥 / 身份码形态的字面量赋值",
    trace: "REQ-1 / REQ-21 / REQ-27 / AC-A-01",
    scopes: ["source", "config", "manifest", "dist", "doc", "generated"],
    pattern: SECRET_ASSIGMENT,
    requiresRealValue: true,
    hint: "改为引用名（room.idRef / room.codeRef），真值只进被 gitignore 的 secrets.local.json",
  }),
  rule({
    id: "high-entropy-token",
    title: "疑似密钥的高熵长串",
    trace: "REQ-21 / AC-A-25",
    scopes: ["source", "config", "generated"],
    exemptFiles: RULE_SELF_EXEMPT,
    // 同时含字母与数字才算「像密钥」，否则长标识符与纯分隔线会误报。
    pattern:
      /(?<![A-Za-z0-9+/=_-])(?=[A-Za-z0-9+/=_-]*[0-9])(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]{28,}(?![A-Za-z0-9+/=_-])/g,
    hint: "源码与配置里不应出现长随机串；密钥放 secrets.local.json，示例值用 <占位> 形态",
  }),
  rule({
    id: "crlf-or-bom",
    title: "CRLF 换行或 BOM",
    trace: ".editorconfig / 本文件头注释（Windows 扫描可靠性）",
    scopes: ["source", "config", "manifest", "doc"],
    pattern: CRLF_OR_BOM,
    hint: "统一 LF 且无 BOM：npm run format",
  }),
  rule({
    id: "resident-infinite-animation",
    title: "常驻循环动画",
    trace: "REQ-8 / DEC-6 / AC-A-09",
    scopes: ["source", "dist", "generated"],
    pattern: /animation-iteration-count\s*:\s*infinite|iterationCount\s*:\s*["']?infinite/gi,
    hint: "动效只能由事件触发：一次限时脉冲后回基线（docs/02 §5）",
  }),
  rule({
    id: "portrait-layout",
    title: "竖屏布局实现",
    trace: "REQ-7 / AC-A-08",
    scopes: ["source", "generated"],
    exemptFiles: RULE_SELF_EXEMPT,
    pattern: /9\s*:\s*16(?![0-9])|9\s*\/\s*16(?![0-9])|1080x1920|\bportrait\b/gi,
    hint: "v1 只有 1920×1080 横屏，不预留竖屏分支（docs/01 REQ-7）",
  }),
  rule({
    id: "pnpm-in-setup-path",
    title: "安装/构建路径引用 pnpm",
    trace: "REQ-32 / DEC-14 / A-9",
    scopes: ["manifest", "config", "dist", "generated"],
    exemptFiles: RULE_SELF_EXEMPT,
    pattern: /\bpnpm\b/g,
    hint: "本工程只用 npm workspaces；pnpm 在本机不可用，不得出现在安装或启动步骤中",
  }),
]);

/** 生成物标记：带这个头的文件由脚本生成，颜色扫描放行 */
export const GENERATED_MARKER = "GENERATED";

/**
 * 真正的**颜色值**字面量（十六进制或函数式）。
 * 刻意要求 `rgba(` 后面有内容，这样规则定义自身写的 `rgba?\s*\(` 不会被当成色值。
 */
export const COLOR_VALUE_LITERAL =
  /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\([^)\n]+\)|\bhsla?\s*\([^)\n]+\)/g;

/** CSS 具名色（只在声明式上下文里判，避免 `red|blue` 这类正则源码误报） */
export const CSS_NAMED_COLOR =
  /(?:^|[{;,\s])(?:color|background|background-color|border|border-color|fill|stroke)\s*:\s*(?:red|blue|green|white|black|gray|grey|cyan|magenta|yellow)\b/gi;

/** 允许出现色值字面量的唯一位置：令牌定义 + 生成的 CSS */
export const COLOR_LITERAL_ALLOW: readonly string[] = Object.freeze([
  "packages/shared/src/tokens.ts",
  "apps/overlay/src/tokens/tokens.css",
]);

export interface ColorFinding {
  file: string;
  line: number;
  excerpt: string;
}

/** 单个文件的颜色字面量检出（纯函数，lint 与测试共用） */
export function colorLiteralHits(rel: string, text: string): ColorFinding[] {
  if (COLOR_LITERAL_ALLOW.includes(rel)) return [];
  const out: ColorFinding[] = [];
  const hex = new RegExp(COLOR_VALUE_LITERAL.source, COLOR_VALUE_LITERAL.flags);
  const named = new RegExp(CSS_NAMED_COLOR.source, CSS_NAMED_COLOR.flags);
  text.split("\n").forEach((line, i) => {
    for (const m of line.matchAll(hex)) out.push({ file: rel, line: i + 1, excerpt: m[0] });
    for (const m of line.matchAll(named))
      out.push({ file: rel, line: i + 1, excerpt: m[0].trim() });
  });
  return out;
}

export function matchesScope(rule: ScanRule, scope: ScanScope): boolean {
  return rule.scopes.includes(scope);
}

/** 单行扫描：返回该行的命中文本列表（已应用 strip） */
export function lineMatches(rule: ScanRule, line: string): string[] {
  const text = rule.strip ? line.replace(new RegExp(rule.strip.source, "g"), " ") : line;
  const re = new RegExp(rule.pattern.source, rule.pattern.flags);
  const out: string[] = [];
  for (const m of text.matchAll(re)) {
    const captured = m[1] ?? m[2] ?? m[3] ?? m[0];
    if (rule.requiresRealValue && !looksLikeRealValue(captured)) continue;
    out.push(captured);
  }
  return out;
}

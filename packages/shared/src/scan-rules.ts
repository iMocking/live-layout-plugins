/**
 * 仓库扫描规则（纯数据 + 纯函数）
 *
 * `npm run lint:repo` 与 `test/repo-scan.test.mjs` 共用这一张表，让「零硬编码房间标识」
 * 「颜色单一来源」「无常驻循环动画」「无竖屏实现」「var 回落不许塞色值」
 * 「浏览器面无常驻定时器」这类**负向验收**有可执行断言
 * （REQ-1 / REQ-4 / REQ-7 / REQ-8 / AC-A-01 / AC-A-08 / AC-A-09）。
 *
 * 作用域档位（ScanScope）按「文件是什么」分，不按「文件在哪个 app」分：
 * `browser` 档指浏览器实现面（apps/live/src/**、packages/stage/src/**，见 scripts/lib/scan.mjs 的 isBrowserSurface），
 * Node 侧的 `cmd/**` 与 `internal/**`（Go 网关）不在该档内 —— 于是「常驻定时器」这类只该拦上屏面的禁令
 * 不需要给任何目录写豁免名单。
 *
 * 扫描必须用 Node 读文件（Git Bash 的 sed/grep 会把 CRLF 当成 LF），
 * 因此规则本身只处理字符串，文件遍历在 scripts/lib/repo.mjs。
 */

export type ScanScope =
  | "source" /*  *.ts / *.mjs / *.css / *.html 源码 */
  | "browser" /*  浏览器实现面（apps/live/src/**、packages/stage/src/**）：上屏代码，与 Node 侧不同档 */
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

/**
 * 常驻循环动画的**收紧版**形态清单（2026-12-15 并入 apps/live/test/lint-scan.test.mjs
 * 原先只在 overlay 侧跑的本地清单；并入前这里只有长写一条，漏掉简写与 SVG / RAF 形态）。
 *
 * 覆盖的形态（一条规则、多个并列谓词，命中任一即红）：
 *  1. CSS 长写：迭代计数被写成「无限」；
 *  2. JSX / React 内联样式的驼峰写法（与第 1 条同语义，只是键名不同形）；
 *  3. CSS 简写属性：一行就能把「无限」塞进动效属性里 —— 只拦长写时这条路是空的；
 *  4. SMIL 声明式动画标签（两个以 "anim" 起头的标签名，短的那个是长的那个的前缀）；
 *  5. SMIL 的重复计数属性（indefinite 与任意次数都由它表达）；
 *  6. 浏览器侧 RAF 常驻循环（事件驱动的一次性回调若要保留，得在实现里写明理由并另立豁免口径）。
 *
 * 为什么谓词要**拼出来**而不是直接写字面正则：本文件在 source 作用域里，且这条规则没有豁免，
 * 描述行里只要把「动效属性名」与「无限」凑在同一行，规则就会判自己违规 —— 于是它只能靠
 * 删掉自己的定义才过闸，等于不是规则（DEFECT 1 的复现）。口径同 CRLF_OR_BOM。
 *
 * **没有并入的一条**：定时器常驻循环（set 与 Interval 相邻拼出来的那个全局函数）。它当初没进仓库级
 * 禁令的理由在退役前的 TS 网关——那侧心跳有两处合法用法，仓库级禁令会立刻假红；2026-12-15 的解法不是给
 * 网关加 exemptFiles 口子，而是给扫描面加 **browser** 档位（见 scripts/lib/scan.mjs 的 scopesOf）：
 * 该形态落在下面 browser-resident-loop 这条只作用于浏览器实现面的规则里，Node 侧天然不在射程内。
 * DEC-89 的 switch-4 退役批删掉那棵树后，实现面（scripts、cmd、internal 与各包的 src）
 * 现读零处该形态、网关常驻改成 Go 的 ticker（JS 谓词从不匹配），但**分档姿势不变**——这一族仍只由
 * browser 档承担，不给任何目录写豁免名单。
 */
const ANIM_WORD = ["anim", "ation"].join("");
const SMIL_TAG = ["anima", "te"].join("");
const SMIL_REPEAT = ["repeat", "Count"].join("");
const RAF_WORD = ["request", "AnimationFrame"].join("");

/**
 * DEC-73 唯一常驻动画例外：cyber 底部滚动条跑马灯轨道的**整条声明**逐字放行
 *（DEC-107 起该声明的时长位是 var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 48))：固定档
 *  降为回落值，真实时长由渲染层一次性写在轨道内联样式上——形制仍是逐字锁，改曲线即判红）
 * （换属性、换时长曲线、多一条同行动画都不放行；`lineMatches` 先抹掉该精确片段再匹配）。
 */
const TICKER_MARQUEE_DECLARATION =
  "animation: lh-ticker-marquee var(--lh-ticker-duration, calc(var(--lh-pulse-ms) * 48)) linear infinite;";
const TICKER_MARQUEE_STRIP = new RegExp(
  TICKER_MARQUEE_DECLARATION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  "g",
);

const RESIDENT_ANIMATION_PATTERN = new RegExp(
  [
    `${ANIM_WORD}-iteration-count\\s*:\\s*["']?infinite`,
    `iterationCount\\s*:\\s*["']?infinite`,
    `${ANIM_WORD}\\b[^;{}]*\\binfinite\\b`,
    `<(?:${SMIL_TAG}|${SMIL_TAG}Transform)\\b`,
    `\\b${SMIL_REPEAT}\\b`,
    `${RAF_WORD}\\s*\\(`,
  ].join("|"),
  "gi",
);

/**
 * var 的回落写成**色值字面量**那一族（外面通常还会套一层 rgb 系颜色函数）。
 *
 * 浏览器实测（2026-12-15，overlay 页面上的 SVG path，setProperty 后读计算 stroke）：
 *  - 颜色函数套带 HEX 回落的 var ⇒ 计算值是 **none**：var 在解析期是合法的任意 token 序列，
 *    声明能过解析，替换后参数位上摆着 HEX 串不符合该函数的参数文法，于是
 *    「invalid at computed-value time」，属性回落到继承值 / 初始值 —— **拿到的既不是令牌色
 *    也不是那个兜底色**。它看起来像「令牌没值时还有兜底色」，实际是假保险。
 *  - 裸 var 带 HEX 回落 ⇒ 计算值是**令牌色**（回落没生效，因为令牌有值）。这一支不会静默失效，
 *    但它是「第二处色值来源」，与 REQ-4 冲突，所以同一闸门一并拦下。
 *
 * color-single-source 只在允许名单外**发现色值**，判不出「色值待在回落位」这个失效模式，
 * 也管不到 color-single-source 自己的豁免位（生成的 tokens.css），所以两条闸门各管一面。
 *
 * 命中口径（只认色值，不拦合法回落）：var 起头 + 可选空白 + 自定义属性名 + 逗号 + **首个标记**是
 * HEX / rgb 系 / hsl 系函数 / 10 个具名色（`gray` 与 `grey` 各占一词；名单与 CSS_NAMED_COLOR
 * 同源，见下面那条锁）。
 * 数值与关键字回落（`var(--x, 0)`、`var(--x, none)`）不报。
 *
 * 两处**刻意不扩**的边界（2026-12-15 实测后登记，不是漏网）：
 *  1. **回落在第二位之后才出现色值**（三参数形：属性名、一个非色值 token、再一个色值）不报。
 *     这种写法本身就不符合 var() 的两参数文法，替换后的整串都不是合法值 ⇒ 声明无论回落位上
 *     摆没摆色值都会失效，属于「写法错了」而不是本条要拦的「假保险」。要拦就得数逗号，
 *     而数逗号的谓词会把同行两个独立 var（第一个数值回落、第二个色值回落）串成一条命中，
 *     换来的是假红 —— 判为误报源，不扩。
 *  2. `transparent` / `currentColor` / `inherit` 这类关键字回落不报：它们是合法回落值，
 *     也不是「第二处色值来源」（不绑定具体颜色）。
 * 形制一律拼串，理由同 CRLF_OR_BOM：本文件在 source 作用域且这条规则不设豁免，
 * 注释里写全就会被自己（以及 color-single-source）判红。
 */
const HEX_BODY = ["[0-9a-fA-F]", "{3,8}"].join("");
/**
 * `var` 与属性名、括号与属性名之间都要容空白：`var( --x, #hex )`（同一行里多打空格）
 * 早先整条漏判 —— 那是真绕过，零代价修掉，所以这里放 `\\s*` 而不是收紧名单。
 *
 * **行级限制（登记）**：本谓词与 scripts/lib/scan.mjs 的 scanText 一样按**单行**匹配，
 * 所以 `var(` 与回落色值被换行分开时仍不报。改这点要动扫描器（跨行窗口），
 * 不是这条规则的形状；由 `test/repo-scan.test.mjs` 的登记臂把读数钉在案面上。
 */
const VAR_OPEN = ["var\\s*\\(\\s*", "--[\\w-]+\\s*,\\s*"].join("");
/**
 * 具名色名单与 CSS_NAMED_COLOR **必须同一套**：两边名单分叉，就会出现「同一处写法
 * color-single-source 报红、var-color-fallback 不报」的口径差。这条一致性由
 * `test/repo-scan.test.mjs` 的「具名色名单同源」断言锁住（改一处就会红）。
 */
const NAMED_COLOR_ALT = "red|blue|green|white|black|gray|grey|cyan|magenta|yellow";
const COLOR_FALLBACK_HEAD = [
  `#${HEX_BODY}`,
  "rgba?\\s*\\(",
  "hsla?\\s*\\(",
  `(?:${NAMED_COLOR_ALT})\\b`,
].join("|");
const VAR_COLOR_FALLBACK = new RegExp(`${VAR_OPEN}(?:${COLOR_FALLBACK_HEAD})`, "gi");

/** 定时器常驻循环（set 与 Interval 相邻拼出）；RAF 复用上面那条的拼串 */
const TIMER_WORD = ["set", "Interval"].join("");
const BROWSER_LOOP_PATTERN = new RegExp(`${TIMER_WORD}\\s*\\(|${RAF_WORD}\\s*\\(`, "g");

export const SCAN_RULES: readonly ScanRule[] = Object.freeze([
  rule({
    id: "room-id-literal",
    title: "房间号形态的裸数字字面量",
    trace: "REQ-1 / AC-A-01 / T-0.4",
    scopes: ["source", "config", "manifest", "dist", "generated"],
    // 6~10 位纯数字。13 位毫秒时间戳、4 位端口、4 位画布尺寸不会被命中。
    pattern: /(?<![0-9])[0-9]{6,10}(?![0-9])/g,
    strip: HEX_COLOR_LITERAL,
    hint: "房间号只能以引用名出现在配置里（room.idRef → config/config.local.yaml 的 secrets 段），见 docs/02 §6",
  }),
  rule({
    id: "secret-shaped-literal",
    title: "密钥 / 身份码形态的字面量赋值",
    trace: "REQ-1 / REQ-21 / REQ-27 / AC-A-01",
    scopes: ["source", "config", "manifest", "dist", "doc", "generated"],
    pattern: SECRET_ASSIGMENT,
    requiresRealValue: true,
    hint: "改为引用名（room.idRef / room.codeRef），真值只进被 gitignore 的 config/config.local.yaml 的 secrets 段",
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
    hint: "源码与配置里不应出现长随机串；密钥只放 config/config.local.yaml 的 secrets 段，示例值用 <占位> 形态",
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
    trace: "REQ-8 / DEC-6 / DEC-73 / AC-A-09",
    scopes: ["source", "dist", "generated"],
    pattern: RESIDENT_ANIMATION_PATTERN,
    strip: TICKER_MARQUEE_STRIP,
    hint: "动效只能由事件触发：一次限时脉冲后回基线；长写 / 简写 / SMIL / RAF 常驻循环都在禁令内，唯一例外是 DEC-73 滚动条轨道那条精确声明（docs/02 §5）",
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
  rule({
    id: "var-color-fallback",
    title: "var() 回落写成色值字面量（假保险）",
    trace: "REQ-4 / DEC-5（颜色单一来源的静默失效面）",
    scopes: ["source", "generated"],
    pattern: VAR_COLOR_FALLBACK,
    hint: "去掉那个回落：只写 var(--lh-…)，要半透明就走令牌 RGB 通道（--lh-*-rgb）合成的 rgba 形态（DEC-68）",
  }),
  rule({
    id: "browser-resident-loop",
    title: "浏览器实现面的常驻循环（定时器 / RAF）",
    // AC-A-34 是「非根路径静态托管」，与常驻循环无关（2026-12-15 评审指出误锚）；
    // 常驻循环的验收面是 AC-A-09 —— 上面那条动画规则用的也是它。
    trace: "REQ-8 / DEC-6 / AC-A-09",
    // 只作用于 browser 档（apps/live/src/**、packages/stage/src/**）：Node 侧的网关心跳合法，靠**分档**排除，
    // 不靠 exemptFiles —— 给某个 app 写死豁免前缀等于把闸门换成装饰（见 scripts/lib/scan.mjs）。
    //
    // **已知不覆盖（登记，不是豁免）**：本条只认「`set` 与 `Interval` 相邻的调用形」与
    // 「RAF 调用形」两种字面。以下常驻循环形态今日一律不咬，2026-12-15 逐条实测确认：
    //   1. 自递归的一次性定时器（自己在回调里再调一次的 setTimeout 形态）；
    //   2. 别名 / 属性取用后再调用（把全局函数塞进变量、间接调用）；
    //   3. Worker / worker 线程内的循环（扫描面是源码文本，运行环境不在射程内）；
    //   4. `for(;;)` 一类的同步死循环；
    //   5. queueMicrotask 自续、MessageChannel 回路。
    // 拦这些要么上 AST、要么真跑一遍，都不是文本闸门的分寸。**这条注释不构成放行**：
    // 形态 1 / 2 若改成第 3 节那条动画规则的调用形（RAF 字面）仍会被咬，
    // 且上屏面的常驻循环还有 REQ-8 的人工评审与 docs/02 §5 的动效预算兜着。
    scopes: ["browser"],
    pattern: BROWSER_LOOP_PATTERN,
    hint: "上屏面只能事件驱动：一次限时脉冲后回基线（docs/02 §5）；一次性 setTimeout / requestIdleCallback 不在禁令内",
  }),
]);

/** 生成物标记：带这个头的文件由脚本生成，颜色扫描放行 */
export const GENERATED_MARKER = "GENERATED";

/**
 * 真正的**颜色值**字面量（十六进制或函数式）。
 *
 * 豁免的唯一函数式形态是令牌通道派生（DEC-68）：例如 `rgba(var(--lh-color-surface-rgb), 0.6)`。
 * 通道来自令牌生成的 `--lh-*-rgb` 变量，alpha 是透明度而非色值，因此不构成第二处色值来源；
 * 裸数值 / 任意非令牌 `var()` 参数的 rgba() 仍照常检出。
 */
export const COLOR_VALUE_LITERAL =
  /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\((?!\s*var\(\s*--lh-[a-z0-9-]+-rgb\s*\))[^)\n]+\)|\bhsla?\s*\([^)\n]+\)/g;

/** CSS 具名色（只在声明式上下文里判，避免 `red|blue` 这类正则源码误报） */
export const CSS_NAMED_COLOR =
  /(?:^|[{;,\s])(?:color|background|background-color|border|border-color|fill|stroke)\s*:\s*(?:red|blue|green|white|black|gray|grey|cyan|magenta|yellow)\b/gi;

/** 允许出现色值字面量的唯一位置：令牌定义 + 生成的 CSS */
export const COLOR_LITERAL_ALLOW: readonly string[] = Object.freeze([
  "packages/shared/src/tokens.ts",
  "packages/stage/src/tokens/tokens.css",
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

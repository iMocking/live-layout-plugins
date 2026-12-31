/**
 * DEC-92 S3 · 「参数配置」页 —— 纯模型 + markup 字符串，不碰 DOM
 *
 * 三条决定这一层形状的约束（决定了为什么它不是「一份表单加一个保存按钮」）：
 *
 *  1. **线上契约以 Go 代码为准，不照设计稿猜键名**。`config.save` 的载荷只有 `set` / `unset`
 *     两键，`config.state` 的键集与顺序是 `internal/hub/inbound.go` 的 `configPayloadFrom` 里
 *     那十一枚（`rev, ok, saved, unset, issues, applied, restartSource, restartSections,
 *     overrides, seed, effective`，失败时多一枚 `reasonCode` 且此时 `ok` 必为 `false`）。
 *     `seed` / `effective` 是**点分键的平铺映射**（Go 侧 `Object.Set("a.b", v)` 不拆段），
 *     且**只包含被本机覆盖的键**——没覆盖的行拿不到模板值，本页因此不假装读得出它。
 *  2. **字段表不抄第二份名单**。这 27 行吃的是契约件 `contract/gateway-v1.json` 的
 *     `configFields.rows`（其源头是 `internal/contract/config.go` 的字段树，与校验器同一张表），
 *     分档吃 `internal/runtimecfg` 的热改表与 `internal/transport/config_save.go` 的 D／E 档清单。
 *     漂移由 `apps/console/test/ops-config.test.mjs` 逐字段对表钉住（同一手法见
 *     `ops-reason-labels.test.mjs` 的理由码双向对表）。
 *  3. **D／E 五枚「可写但不生效」的死面只读入页并点名原因**（用户裁决 1）。它们既不是「不支持」
 *     也不做成能改的控件：行形制与其它行一致，值那一格念得出当前值，状态列与说明列把「为什么死」
 *     和这一枚的**契约拒收码**（`internal/contract/config.go` 的 `Issue.Code`，如 `const-locked`／
 *     `no-consumer`）一起念出来，不靠颜色单独承载信息。
 *
 * **两种码必须分开念**（用户裁决 1 的「点名原因」只覆盖前一种）：
 *  - 死面那一列念的是**契约拒收码**（`ConfigFieldDef.contractCode`）。这一五行永远不发帧，
 *    所以线上不可能出现与它们同一枚的帧面码——把这一枚说成「服务端同一枚拒绝码」是名实不符；
 *  - 保存被拒时念的是**回执里的线上码**：帧级 `reasonCode`（取证腿实测只有 `invalid-payload`／
 *    `config-invalid` 两支）与逐条 `issues[].code`。后者自 DEC-118 起由 `configIssueObjects` 纯增量
 *    投影上线（键序 `path, message, code`），值就是那枚内部码的原文，没有码值时整个键缺席——界面
 *    因此只在帧面给了它时才念码值，缺席就只念路径与说明，不补一枚假码。
 *
 * 保存粒度 = **整页一次**（用户裁决 3）：一次点击发一帧 `{set, unset}`，不存在逐行写盘，
 * 于是「部分键被拒」只有一处呈现（回执那一次），不需要行内的「已保存」中间态。
 * C 档的提示 = **一段可复制的命令**（用户裁决 4），页面不代重启。
 *
 * 数据源仍然只有 `collect.ts`：本页不 fetch `/status`、不建第二条连接（同 `storage.ts` 的纪律）。
 * 载体的支持与否也只由帧面推断——Go 在 ops 握手时补发一条 `config.state`（`inbound.go` 的握手段），
 * Node 并行开发载体（`apps/gateway/src`）缺的是那条**写盘通道**（`InboundApi` 未接 `saveConfig`／
 * `configState`，故其 `hub.ts` 对这帧作具名拒绝），握手因此不会补发；本层把「快照已到而
 * `config.state` 从未到过」念成一句具名原因，而不是让保存按钮静默吞掉点击。
 */
import { EMPTY_VALUE_PLACEHOLDER } from "@soforge/live-layout-shared";
import type { ConfigStateView, OpsCollector } from "./collect.ts";
import { escapeOpsText, opsText, readBlock } from "./dom.ts";

/** 上行写帧型（DEC-92）：`{ set?: {点分路径: 值}, unset?: [点分路径] }`，一次保存一帧 */
export const CONFIG_SAVE_TYPE = "config.save";
/** 下行状态帧型：握手补发 + 保存回执共用（单播，不进环形缓冲） */
export const CONFIG_STATE_TYPE = "config.state";

/* ------------------------------------------------------------------ *
 * 1 · 档位
 * ------------------------------------------------------------------ */

export type ConfigTier = "hot" | "source" | "restart" | "locked" | "no-consumer";

export interface ConfigTierDef {
  readonly id: ConfigTier;
  /** 筛选下拉与状态列共用的一份文案（单选筛选走紧凑下拉，不做 chip） */
  readonly label: string;
  /** 状态列里那枚徽标的字面（先字面后色，色只作冗余） */
  readonly badge: string;
  /** 节内说明：这一档改完之后会发生什么 */
  readonly hint: string;
}

export const CONFIG_TIERS: readonly ConfigTierDef[] = Object.freeze([
  Object.freeze({
    id: "hot" as ConfigTier,
    label: "可改 · 热改即生效",
    badge: "热改即生效",
    hint: "命中网关热改表：写盘 + 立即作用到运行中的进程。",
  }),
  Object.freeze({
    id: "source" as ConfigTier,
    label: "可改 · 热改但要重连数据源",
    badge: "要重连数据源",
    hint: "同样写盘并热改，但换数据源要重连才用上新值——本页不会自动重连。",
  }),
  Object.freeze({
    id: "restart" as ConfigTier,
    label: "可改 · 重启网关才生效",
    badge: "重启后生效",
    hint: "首启期读取，运行期没有重读点：写盘成功也要重启网关才用上。",
  }),
  Object.freeze({
    id: "locked" as ConfigTier,
    label: "只读 · 契约钉死",
    badge: "契约钉死",
    hint: "校验表里带 const：写别的值过不了 ValidateOverlayConfig（契约拒收码 const-locked）。",
  }),
  Object.freeze({
    id: "no-consumer" as ConfigTier,
    label: "只读 · 本机暂无消费者",
    badge: "无消费者",
    hint: "写进盘里今天不产生任何效果，本批连写面一起关着（契约拒收码 no-consumer）。",
  }),
]);

/** 档位表的建表序：注解写成元组形，`new Map` 才拿得到 `ConfigTier → ConfigTierDef` 这个键域 */
const TIER_ENTRIES: readonly (readonly [ConfigTier, ConfigTierDef])[] = CONFIG_TIERS.map((t) => [
  t.id,
  t,
]);

const TIER_BY_ID: ReadonlyMap<ConfigTier, ConfigTierDef> = new Map(TIER_ENTRIES);

/**
 * 查档位表。`TIER_BY_ID` 由 `CONFIG_TIERS` 建起来，键域就是 `ConfigTier` 那五枚，所以查不到
 * 只可能是表本身被改漏（新增档位却忘了登记），不是运行期的正常分支——按本文件 `dead()` 的同一
 * 纪律**具名报错**，而不是让 `undefined.badge` 在渲染中途炸成一句没头没尾的 TypeError。
 */
export function configTierOf(tier: ConfigTier): ConfigTierDef {
  const hit = TIER_BY_ID.get(tier);
  if (hit === undefined) throw new Error(`档位表里没有 ${tier}（CONFIG_TIERS 少登记了这一档）`);
  return hit;
}

/* ------------------------------------------------------------------ *
 * 2 · 字段表（对 contract/gateway-v1.json 的 configFields.rows，逐字段由测试对表）
 * ------------------------------------------------------------------ */

export type ConfigFieldKind = "string" | "integer" | "number" | "boolean" | "slots";

export interface ConfigFieldDef {
  readonly path: string;
  readonly kind: ConfigFieldKind;
  readonly tier: ConfigTier;
  /** 行首短名（路径本身也原样外显，短名只给人眼定位用） */
  readonly label: string;
  /** 契约 doc 原文，不另写一份文案 */
  readonly doc: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: string;
  readonly enum?: readonly string[];
  readonly pattern?: string;
  readonly patternHint?: string;
  /** 契约示例值：只作「这一格大概长什么样」的提示，绝不冒充当前值 */
  readonly example?: string | number | boolean;
  /** D 档：契约 const 钉死值（原样念，不是输入值） */
  readonly constText?: string;
  /** D／E 档：为什么改不了（用户裁决 1 要求点名原因，不许只写「不支持」） */
  readonly reason?: string;
  /**
   * D／E 档：这一枚在**契约校验表**里的拒收码（`contract.Issue.Code`），与原因文案同处外显。
   * 它是契约内部的码，不是帧面码：这一行从不发帧，所以线上不会给出与它同一枚的读数
   * （回执里逐条的线上码走 `issues[].code`，见 `configIssueText`）。
   */
  readonly contractCode?: string;
}

const REF_PATTERN = "^[a-z][a-z0-9_-]{0,31}$";
const REF_HINT = "引用名（小写字母开头的短名），不是房间号或身份码本身";

/**
 * D 档两枚（`internal/contract/config.go` 里带 `Const` 的叶子）与 E 档三枚（`configNoConsumerPaths`）。
 * 三元组是 `[钉死值（空串=没有）, 为什么改不了, 契约拒收码]`，第三枚取 `IssueCodes` 里的字面，
 * 只在说明格念。它与回执里 `issues[].code`（自 DEC-118 起由 `configIssueObjects` 投影上线）是同一条
 * 校验表的同一枚字面，但**这两档的五行永远不发帧**，所以这一枚只有表面对照、拿不到帧面活体读数；
 * 与帧级 `reasonCode` 那两支（`invalid-payload` / `config-invalid`）不是同一层，别混着念。
 */
const DEAD: Readonly<Record<string, readonly [string, string, string]>> = Object.freeze({
  "layout.canvas": [
    "1920x1080",
    '校验表把 layout.canvas 钉死为 "1920x1080"（const）：v1 只做横屏 16:9，写别的值过不了校验。',
    "const-locked",
  ],
  "layout.safeInset": [
    "0.05",
    "校验表把 layout.safeInset 钉死为 0.05（const）：安全区由令牌组合值算出，写别的值过不了校验。",
    "const-locked",
  ],
  "layout.slots": [
    "",
    "本机没有消费者：resolveLayout 在仓内零调用方，上屏几何全部读静态令牌，写进盘里今天不改变画面。",
    "no-consumer",
  ],
  "transport.gateway": [
    "",
    "本机没有消费者：网关的来源白名单取契约常量而不是这份 YAML 值，改它不改变任何监听。",
    "no-consumer",
  ],
  "transport.devServer": [
    "",
    "本机没有消费者：开发服务地址由启动器决定并写进横幅，不读这份 YAML 值。",
    "no-consumer",
  ],
});

function dead(path: string): {
  readonly constText?: string;
  readonly reason: string;
  readonly contractCode: string;
} {
  const hit = DEAD[path];
  if (hit === undefined) throw new Error(`死面表里没有 ${path}`);
  return {
    ...(hit[0] === "" ? {} : { constText: hit[0] }),
    reason: hit[1],
    contractCode: hit[2],
  };
}

function field(
  path: string,
  kind: ConfigFieldKind,
  tier: ConfigTier,
  label: string,
  doc: string,
  extra: Partial<ConfigFieldDef> = {},
): ConfigFieldDef {
  const base: ConfigFieldDef = Object.freeze({ path, kind, tier, label, doc, ...extra });
  if (tier !== "locked" && tier !== "no-consumer") return base;
  return Object.freeze({ ...base, ...dead(path) });
}

/**
 * 落库的八枚类别名（契约 `persist.categories.*` 的八行，文档序）。**单枚清单**：下面两张表与
 * `CONFIG_FIELDS` 里那八行都从它取键，所以「表里少一枚」在 `tsc` 层就是编译错误（键域是字面并集，
 * `Record<ConfigCategory, …>` 缺键即不成立），而不是等到渲染时念出 `undefined`。
 */
type ConfigCategory =
  "chat" | "gift" | "superchat" | "guard" | "follow" | "enter" | "metrics" | "pin";

const CATEGORY_NAMES: readonly ConfigCategory[] = Object.freeze([
  "chat",
  "gift",
  "superchat",
  "guard",
  "follow",
  "enter",
  "metrics",
  "pin",
]);

/**
 * 契约 `configFields` 里 `persist.categories.*` 那八行的说明与模板默认值（本页按枚点名，不合并成一格）。
 * 声明位置在 `CONFIG_FIELDS` 之前：那张表在模块求值时就要读这两枚，晚一行的 `const` 会撞 TDZ。
 */
const CATEGORY_DOCS: Readonly<Record<ConfigCategory, string>> = Object.freeze({
  chat: "弹幕：chat.raw / chat.cmd",
  gift: "礼物：event.gift",
  superchat: "醒目留言：event.sc",
  guard: "上舰：event.guard",
  follow: "关注：event.follow",
  enter: "进场：enter.note（进场量大，默认关）",
  metrics: "指标：metric.like / metric.live / metric.extended（高频，默认关）",
  pin: "标记/点歌：pin.ask",
});

const CATEGORY_DEFAULT: Readonly<Record<ConfigCategory, boolean>> = Object.freeze({
  chat: true,
  gift: true,
  superchat: true,
  guard: true,
  follow: true,
  enter: false,
  metrics: false,
  pin: true,
});

/**
 * 进本页的 27 枚叶子（DEC-92 §3 的分档）。契约的 30 枚叶子里**不在本页**的三枚各有自己的面，
 * 页上按 §9 第 3 项那句指路点名它们：`theme`（主题编辑器）、`filter.rules`（不上屏名单）、
 * `persist.enabled`（数据落库）。另有一类根本不在契约字段表里：`secrets.*`（凭据页，本通道连读都不给），
 * 它由 `secrets-denied` 这一枚拒绝码兜住，所以出现在标签表而不出现在这张表。
 */
export const CONFIG_FIELDS: readonly ConfigFieldDef[] = Object.freeze([
  field(
    "thresholds.giftCoin",
    "integer",
    "hot",
    "礼物阈值",
    "礼物金瓜子阈值，价值 ≥ 该值才进入观众可见层；改后即时生效不需重启",
    { min: 1, max: 1e7, step: "1", example: 5000 },
  ),
  field("audio.volume", "number", "hot", "提示音音量", "提示音音量，0 为完全静音", {
    min: 0,
    max: 1,
    step: "0.05",
    example: 0.4,
  }),
  field("audio.enabled", "boolean", "hot", "提示音总开关", "提示音总开关", { example: true }),
  field("feed.maxItems", "integer", "hot", "上屏事件流条数", "观众可见层事件流的滚动窗口条数", {
    min: 1,
    max: 64,
    step: "1",
    example: 8,
  }),
  field("feed.opsBuffer", "integer", "hot", "本机弹幕缓冲", "本机层弹幕缓冲上限，超出丢弃最旧", {
    min: 20,
    max: 5000,
    step: "1",
    example: 200,
  }),
  field(
    "source.active",
    "string",
    "source",
    "当前数据源",
    "当前数据源：stub=桩（v1 默认与验收路径）、open=官方通道、enhancer=非官方增强",
    { enum: ["stub", "open", "enhancer"], example: "stub" },
  ),
  field(
    "source.seed",
    "integer",
    "source",
    "桩源种子",
    "桩源种子；同种子必须逐条重放出同一序列（REQ-25）",
    { min: 0, max: 1e9, step: "1", example: 0 },
  ),
  field(
    "source.enhancer.enabled",
    "boolean",
    "source",
    "允许非官方连接",
    "是否允许建立非官方连接；出厂默认 false",
    { example: false },
  ),
  field(
    "source.enhancer.ackRisk",
    "boolean",
    "source",
    "已确认存续风险",
    "是否已确认非公开接口的法律与存续风险；与 enabled 同时为 true 才连接（摩擦设计）",
    { example: false },
  ),
  field(
    "room.idRef",
    "string",
    "restart",
    "房间号引用名",
    "指向 config/config.local.yaml 的 secrets.rooms 表的键名；房间号本身不写在这里",
    { pattern: REF_PATTERN, patternHint: REF_HINT, example: "primary" },
  ),
  field(
    "room.codeRef",
    "string",
    "restart",
    "身份码引用名",
    "指向 config/config.local.yaml 的 secrets.codes 表的键名；主播身份码本身不写在这里",
    { pattern: REF_PATTERN, patternHint: REF_HINT, example: "host" },
  ),
  field(
    "persist.driver",
    "string",
    "restart",
    "落库驱动",
    "落库驱动：sqlite = 本机 data/events.local.sqlite；postgres = 连接串取自 config/config.local.yaml 的 secrets.databases.<dsnRef>.dsn",
    { pattern: "^(sqlite|postgres)$", patternHint: "sqlite | postgres", example: "sqlite" },
  ),
  field(
    "persist.dsnRef",
    "string",
    "restart",
    "DSN 引用名",
    "driver=postgres 且 enabled=true 时必填：指向 config/config.local.yaml 的 secrets.databases 表的键名；DSN 原文不写在这里，也永不外显",
    { example: "" },
  ),
  field(
    "persist.retentionDays",
    "integer",
    "restart",
    "保留天数",
    "保留天数：0 = 永久保留；>0 时按事件 ts 删除早于 now - retentionDays 天 的行（sessions 不删）",
    { min: 0, step: "1", example: 0 },
  ),
  ...CATEGORY_NAMES.map((name) =>
    field(
      `persist.categories.${name}`,
      "boolean",
      "restart",
      `落库类别 ${name}`,
      CATEGORY_DOCS[name],
      { example: CATEGORY_DEFAULT[name] },
    ),
  ),
  field(
    "layout.canvas",
    "string",
    "locked",
    "画布规格",
    "画布规格；v1 只有横屏 16:9，不做竖屏（REQ-7）",
    { example: "1920x1080" },
  ),
  field(
    "layout.safeInset",
    "number",
    "locked",
    "内容安全区内缩",
    "内容安全区内缩比例；固定 0.05（1920×1080 下左右各 96px、上下各 54px）",
    { example: 0.05 },
  ),
  field(
    "layout.slots",
    "slots",
    "no-consumer",
    "槽位覆写表",
    "槽位覆写表，键取自 frame / title / metrics / feed / figure / status；值是 {x,y,w,h,z} 的任意子集，缺省沿用令牌组合值。信息槽覆写后仍必须落在 HUD 内容包络内（DEC-69：外框内侧 40px），frame 不越画布",
  ),
  field(
    "transport.gateway",
    "string",
    "no-consumer",
    "网关 WebSocket 地址",
    "网关本地 WebSocket 地址；只允许环回地址，绝不公网暴露（REQ-21）",
    {
      pattern: "^ws://127\\.0\\.0\\.1:[0-9]{2,5}$",
      patternHint: "ws://127.0.0.1:<port>",
      example: "ws://127.0.0.1:5310",
    },
  ),
  field(
    "transport.devServer",
    "string",
    "no-consumer",
    "开发服务地址",
    "overlay 开发服务地址；直播姬「素材 → 浏览器」填这个值（docs/02 §1）",
    {
      pattern: "^http://127\\.0\\.0\\.1:[0-9]{2,5}$",
      patternHint: "http://127.0.0.1:<port>",
      example: "http://127.0.0.1:5173",
    },
  ),
]);

export const CONFIG_FIELD_LIST: readonly string[] = Object.freeze(CONFIG_FIELDS.map((f) => f.path));

/**
 * 有可编辑控件的那 22 枚路径（= 全表 27 去掉 D／E 两档的 5 枚死面）。
 * 单列一枚清单的理由是防漏检：`data-lh-ops-cfg` 只出现在真控件上，死面那一格的控件位是
 * `<code>`，所以「锚点族 × 全表路径」那种写法会在死面上找不到落点而假红——按可编辑集展开才对得上。
 */
export const CONFIG_EDITABLE_PATH_LIST: readonly string[] = Object.freeze(
  CONFIG_FIELDS.filter((f) => !isDeadTier(f.tier)).map((f) => f.path),
);

export function isConfigPath(value: unknown): value is string {
  return typeof value === "string" && CONFIG_FIELD_LIST.includes(value);
}

/**
 * 从控件取回这一格的文本（`panels.ts` 的键入入口用它，不在面板里判形制）。
 *
 * 这里必须**按表里的 `kind` 决定读哪一枚**，而不是「`checked` 存在就读它」：真实 DOM 里
 * `HTMLInputElement.checked` 对所有 input 都存在（数字框上恒为 `false`），探测式写法会把
 * 数字框的键入读成 `"false"`，于是每一格都栽在本机预检上。仓内同一手法见 rundown 的
 * `fieldFromEvent`（按字段身份而非属性探测取值）。
 */
export function configInputText(
  el: { readonly checked?: unknown; readonly value?: unknown },
  path: string,
): string {
  const def = CONFIG_FIELDS.find((f) => f.path === path);
  if (def !== undefined && def.kind === "boolean") return el.checked === true ? "true" : "false";
  return typeof el.value === "string" ? el.value : "";
}

/** 只读两档（D／E）：控件不画，值只念 */
export function isDeadTier(tier: ConfigTier): boolean {
  return tier === "locked" || tier === "no-consumer";
}

/* ------------------------------------------------------------------ *
 * 3 · 拒绝码与回执文案（生产者：`internal/hub/inbound.go` + `internal/transport/config_save.go`
 *     与 Node 载体的 hub.ts；双向对表见 apps/console/test/ops-config.test.mjs）
 * ------------------------------------------------------------------ */

export const CONFIG_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "invalid-payload": "载荷形制不对（set / unset 之外还有别的键，或路径不合法）",
  "config-invalid": "合成整份配置后校验没过，未写盘",
  origin: "来源不在写权限名单里，整帧已拒",
  "api-missing": "网关侧写盘通道未接线",
  "secrets-denied": "secrets 段不走参数配置通道，请用凭据页",
  "unknown-path": "契约的 configFields 里没有这一项",
  "path-not-leaf": "这一项是映射，只能改它下面的叶子键",
  "const-locked": "这一枚由契约钉死，不可改",
  "no-consumer": "本机没有消费者，本批不开放改",
  conflict: "同一路径同时出现在 set 与 unset",
  "apply-failed": "已写盘，但热改被拒（按重启生效处理）",
  type: "载荷里某一项的类型不对（set / unset 的形制，或值不是该键要求的类型）",
  missing: "set 与 unset 都空：空帧不写盘，服务端直接拒",
  "unknown-key": "载荷里出现了 set / unset 之外的键",
  "carrier-unsupported": "本机 Node 开发载体没有 config.save 这条写盘通道",
});

export function configReasonLabel(code: string): string {
  return CONFIG_REASON_LABELS[code] ?? "";
}

/**
 * 一条字段级问题的念法（保存被拒那一次）。
 *
 * `path` + `message` 必有；码值那一截**只在帧面给了 `issues[].code` 时才出现**：
 *  - 这一枚自 DEC-118 起上线（`internal/hub/inbound.go` 的 `configIssueObjects` 在两键之后追加第三枚，
 *    只有码值是非空字符串时才给），所以「有没有码」只能由这帧回答，界面不猜；
 *  - 这里**不补默认码**（帧面给空串也算没给），更**不拿契约内部码冒充线上码**：没给就只念路径与说明，
 *    念出来的那一截永远是这帧带来的原文。
 * 这与死面那一列的**契约拒收码**（`ConfigFieldDef.contractCode`，见 `rowMarkup`）是两种码：
 * 后者那行永远不发帧，不可能有线上读数。
 */
export function configIssueText(issue: {
  readonly path: string;
  readonly message: string;
  readonly code?: string;
}): string {
  const code = typeof issue.code === "string" && issue.code !== "" ? issue.code : "";
  const head = `${escapeOpsText(issue.path)}：${escapeOpsText(issue.message)}`;
  return code === "" ? head : `${head}（线上码 ${escapeOpsText(code)}）`;
}

/** C 档的可复制命令（用户裁决 4：只给命令，不代重启） */
export const CONFIG_RESTART_COMMAND = "npm run stop && npm run dev";

export function configRestartCommand(): string {
  return CONFIG_RESTART_COMMAND;
}

/** 页面上那段「与相邻两页的分工」（按设计稿 §9 第 3 项的兜底：各自保留控件 + 各自点名对方） */
export const CONFIG_CROSS_PAGE_NOTE =
  "开关与阈值在这里是**写盘口径**（改完落 config.local.yaml）；「直播数据源」页那几个同名控件走 config.apply，只动运行态、不写盘。凭据（房间号 / SESSDATA）只在凭据页写，本页只改指向它们的引用名。";

/* ------------------------------------------------------------------ *
 * 4 · 行模型
 * ------------------------------------------------------------------ */

/** 一格的可读值：`null` = 这一帧没给（原样念空占位，不替它编一个值） */
export type ConfigValueText = { readonly shown: string; readonly present: boolean };

function scalarText(value: unknown): ConfigValueText {
  if (value === undefined || value === null)
    return { shown: EMPTY_VALUE_PLACEHOLDER, present: false };
  if (typeof value === "boolean") return { shown: value ? "true" : "false", present: true };
  if (typeof value === "number")
    return {
      shown: Number.isFinite(value) ? String(value) : EMPTY_VALUE_PLACEHOLDER,
      present: Number.isFinite(value),
    };
  if (typeof value === "string") return { shown: value === "" ? "（空串）" : value, present: true };
  return { shown: EMPTY_VALUE_PLACEHOLDER, present: false };
}

export interface ConfigRow {
  readonly def: ConfigFieldDef;
  /** 本机覆盖文件里有这一枚（`config.state.overrides` 命中） */
  readonly overridden: boolean;
  /** 盘上合并后的落盘值（仅覆盖行有） */
  readonly effective: ConfigValueText;
  /** 模板值（仅覆盖行有；config.state 只下发被覆盖的键） */
  readonly seed: ConfigValueText;
  /** 控件里的草稿（未改动时为 null，渲染取落盘值 / 空占位） */
  readonly draft: string | null;
  /** 草稿过不了本机预检时的原因（不发帧，原因落在这一行上） */
  readonly issue: string;
  /** 已点「还原到模板值」：保存时进 unset */
  readonly reset: boolean;
  /** 上一次回执里这一枚被写过 */
  readonly saved: boolean;
  /** 上一次回执里这一枚热改已生效 */
  readonly applied: boolean;
  /** 上一次回执点在这一枚上的字段级问题 */
  readonly receiptIssue: string;
  /** 已覆盖且当前值等于模板值：还原后落盘值不变，只少一条覆盖 */
  readonly equalsSeed: boolean;
  readonly dirty: boolean;
  readonly dead: boolean;
}

export interface ConfigModel {
  /** 收 `config.state`：重建行集，保住已敲过的草稿（回执到的那一次不清草稿由调用方决定） */
  ingest(view: ConfigStateView | null): void;
  rows(): ConfigRow[];
  row(path: string): ConfigRow | null;
  /** 控件写入：文本一律先过本机预检，不合规只记原因不发帧 */
  setDraft(path: string, text: string): void;
  toggleReset(path: string, on: boolean): void;
  discard(): void;
  dirtyCount(): number;
  /** 整页一次保存的载荷；没有待提交内容给 null（空帧不写盘，服务端也拒） */
  payload(): { set?: Record<string, string | number | boolean>; unset?: string[] } | null;
  /** 结构指纹：只在行集 / 覆盖态 / 标志位变化时重画表体（敲字不该打掉焦点） */
  signature(): string;
  view(): ConfigStateView | null;
  /** 回执落地后的收尾：被写过的行清草稿，其余行回到在盘读数 */
  afterReceipt(): void;
}

/**
 * 建模型。`collect.ts` 的 `config()` 是唯一的读数来源；本模型只存「本机改了哪几格」，
 * 不缓存盘上值——把盘上值抄一份进草稿层，等于给「界面读数 vs 盘上读数」再加第三个数。
 */
export function createConfigModel(): ConfigModel {
  let view: ConfigStateView | null = null;
  const drafts = new Map<string, string>();
  const issues = new Map<string, string>();
  const resets = new Set<string>();

  function draftOf(def: ConfigFieldDef, effective: ConfigValueText): string | null {
    const hit = drafts.get(def.path);
    if (hit !== undefined) return hit;
    if (effective.present && def.kind !== "slots") return effective.shown;
    return null;
  }

  function build(): ConfigRow[] {
    const overrides = new Set(view === null ? [] : view.overrides);
    const seed = (view === null ? null : view.seed) ?? {};
    const effective = (view === null ? null : view.effective) ?? {};
    const saved = new Set(view === null ? [] : view.saved);
    const applied = new Set(view === null ? [] : view.applied);
    const issueByPath = new Map<string, string>();
    for (const issue of view === null ? [] : view.issues) {
      if (!issueByPath.has(issue.path)) issueByPath.set(issue.path, issue.message);
    }
    return CONFIG_FIELDS.map((def) => {
      const deadRow = isDeadTier(def.tier);
      const overridden = overrides.has(def.path);
      const eff = scalarText(effective[def.path]);
      const sd = scalarText(seed[def.path]);
      const draft = deadRow ? null : draftOf(def, eff);
      const localIssue = issues.get(def.path) ?? "";
      const reset = resets.has(def.path) === true;
      const baseline = eff.present ? eff.shown : "";
      return Object.freeze({
        def,
        overridden,
        effective: eff,
        seed: sd,
        draft,
        issue: localIssue,
        reset,
        saved: saved.has(def.path),
        applied: applied.has(def.path),
        receiptIssue: issueByPath.get(def.path) ?? "",
        equalsSeed: eff.present && sd.present && eff.shown === sd.shown,
        dirty:
          reset ||
          (!deadRow &&
            draft !== null &&
            draft !== (baseline === EMPTY_VALUE_PLACEHOLDER ? "" : baseline)),
        dead: deadRow,
      });
    });
  }

  /** 本机预检：只挡明显写不进去的（非数、越界、引用名形制、enum 之外的值） */
  function precheck(def: ConfigFieldDef, text: string): string {
    if (def.kind === "integer" || def.kind === "number") {
      const num = Number(text);
      if (text.trim() === "" || !Number.isFinite(num)) return "要填数字";
      if (def.kind === "integer" && !Number.isInteger(num)) return "要填整数";
      if (def.min !== undefined && num < def.min) return `不得小于 ${String(def.min)}`;
      if (def.max !== undefined && num > def.max) return `不得大于 ${String(def.max)}`;
      return "";
    }
    if (def.kind === "string") {
      if (text.length === 0) return def.path === "persist.dsnRef" ? "" : "不能是空串";
      if (def.enum !== undefined && !def.enum.includes(text)) {
        return `只能填 ${def.enum.join(" / ")}`;
      }
      if (def.pattern !== undefined) {
        let re: RegExp | null = null;
        try {
          re = new RegExp(def.pattern);
        } catch {
          re = null;
        }
        if (re !== null && !re.test(text)) return def.patternHint ?? "形制不符合要求";
      }
    }
    return "";
  }

  return {
    ingest(next) {
      view = next;
      // 已点过的「还原」若这一帧告诉我们盘上本来就没有这一格，就把它撤掉：
      // 回执里的 absent 说明没有东西可还原，留着只会让保存按钮亮着发一帧空改。
      if (next !== null) {
        const overrides = new Set(next.overrides);
        for (const path of [...resets]) if (!overrides.has(path)) resets.delete(path);
      }
    },
    rows: () => build(),
    row(path) {
      return build().find((r) => r.def.path === path) ?? null;
    },
    setDraft(path, text) {
      const def = CONFIG_FIELDS.find((f) => f.path === path);
      if (def === undefined || isDeadTier(def.tier)) return;
      drafts.set(path, text);
      const why = precheck(def, text);
      if (why === "") issues.delete(path);
      else issues.set(path, why);
    },
    toggleReset(path, on) {
      if (!isConfigPath(path)) return;
      if (on) {
        resets.add(path);
        drafts.delete(path);
        issues.delete(path);
      } else resets.delete(path);
    },
    discard() {
      drafts.clear();
      issues.clear();
      resets.clear();
    },
    dirtyCount() {
      return build().filter((r) => r.dirty).length;
    },
    payload() {
      const set: Record<string, string | number | boolean> = {};
      const unset: string[] = [];
      for (const r of build()) {
        if (!r.dirty) continue;
        if (r.reset) {
          unset.push(r.def.path);
          continue;
        }
        if (r.issue !== "") return null;
        const text = r.draft ?? "";
        if (r.def.kind === "integer" || r.def.kind === "number") set[r.def.path] = Number(text);
        else if (r.def.kind === "boolean") set[r.def.path] = text === "true";
        else set[r.def.path] = text;
      }
      if (Object.keys(set).length === 0 && unset.length === 0) return null;
      return {
        ...(Object.keys(set).length === 0 ? {} : { set }),
        ...(unset.length === 0 ? {} : { unset }),
      };
    },
    /**
     * 结构指纹：决定「表体要不要整段重写」的那几位。
     *
     * 只收**行集合与控件形制**会变的位：覆盖态、还原标志、死面、以及这一枚的**落盘读数**
     * （`effective` 变了，没有草稿的那一格显示的默认值就得跟着变，必须重写）。
     * 故意**不收** `draft`、`dirty`、`issue`——它们随敲字变化，若进指纹就等于每敲一键换一次
     * `tbody`，光标与焦点会被打掉（同 `ops.ts` 事件流的 `feedSignature` 那条纪律）。这三位可见性由
     * 状态格文本 + 行上的标志类名就地更新承担，见 `panels.ts` 的 `paintConfig`。
     */
    signature() {
      return build()
        .map(
          (r) =>
            `${r.def.path}:${r.overridden ? 1 : 0}${r.reset ? 1 : 0}${r.dead ? 1 : 0}${
              r.equalsSeed ? 1 : 0
            }${r.effective.shown}`,
        )
        .join(",");
    },
    view: () => view,
    afterReceipt() {
      for (const r of build()) {
        if (r.saved) {
          drafts.delete(r.def.path);
          issues.delete(r.def.path);
        }
      }
    },
  };
}

/* ------------------------------------------------------------------ *
 * 5 · markup
 * ------------------------------------------------------------------ */

function rowCellText(row: ConfigRow): string {
  if (row.def.kind === "boolean") {
    const checked = row.draft === null ? row.effective.shown === "true" : row.draft === "true";
    if (row.dead) return `<code class="lh-cfg-fixed">${escapeOpsText(row.effective.shown)}</code>`;
    return (
      `<label class="lh-cfg-switch"><input class="lh-ops-inp" type="checkbox"` +
      `${checked ? " checked" : ""} data-lh-ops-cfg="${row.def.path}" />` +
      `<span>${row.effective.present ? (row.effective.shown === "true" ? "开" : "关") : "未覆盖"}</span></label>`
    );
  }
  if (row.def.kind === "slots") {
    return `<code class="lh-cfg-fixed">${row.effective.present ? escapeOpsText(row.effective.shown) : "映射（本页不展开）"}</code>`;
  }
  if (row.def.kind === "string" && row.def.enum !== undefined) {
    const current = row.draft ?? (row.effective.present ? row.effective.shown : "");
    const options = row.def.enum
      .map(
        (item) =>
          `<option value="${escapeOpsText(item)}"${item === current ? " selected" : ""}>${escapeOpsText(item)}</option>`,
      )
      .join("");
    const placeholder =
      current === ""
        ? `<option value="" selected>${EMPTY_VALUE_PLACEHOLDER}（未覆盖）</option>`
        : "";
    return `<select class="lh-ops-inp lh-ops-inp--select" data-lh-ops-cfg="${row.def.path}">${placeholder}${options}</select>`;
  }
  if (row.dead) {
    return `<code class="lh-cfg-fixed">${escapeOpsText(row.def.constText ?? row.effective.shown)}</code>`;
  }
  const value = row.draft ?? (row.effective.present ? row.effective.shown : "");
  const numeric = row.def.kind === "integer" || row.def.kind === "number";
  const attrs = numeric
    ? ` type="number" min="${String(row.def.min ?? "")}" max="${String(row.def.max ?? "")}" step="${row.def.step ?? "1"}"`
    : ` type="text" spellcheck="false" autocomplete="off"`;
  const ph = row.effective.present ? "" : ` placeholder="${EMPTY_VALUE_PLACEHOLDER}（未覆盖）"`;
  return (
    `<input class="lh-ops-inp${numeric ? " lh-ops-inp--num" : ""}"${attrs}${ph}` +
    ` value="${escapeOpsText(value)}" data-lh-ops-cfg="${row.def.path}" />`
  );
}

/** 状态列的字面：先字面后色，D／E 档在同一形制里点名原因 */
export function configRowStatus(row: ConfigRow): string {
  if (row.dead) return `○ 只读 · ${configTierOf(row.def.tier).badge}`;
  if (row.reset) return "已标还原";
  if (row.issue !== "") return `本机预检未过：${row.issue}`;
  if (row.receiptIssue !== "") return "回执点名了这一格";
  if (row.dirty) return "待提交";
  if (row.applied) return "热改已生效";
  if (row.overridden) return "已覆盖";
  return `默认 · ${configTierOf(row.def.tier).badge}`;
}

function rowClassAttr(row: ConfigRow): string {
  const cls = ["lh-cfg-row"];
  if (row.dead) cls.push("lh-cfg-row--dead");
  if (row.dirty) cls.push("lh-cfg-row--dirty");
  if (row.issue !== "" || row.receiptIssue !== "") cls.push("lh-cfg-row--bad");
  if (row.reset) cls.push("lh-cfg-row--reset");
  return ` class="${cls.join(" ")}"`;
}

function rowMarkup(row: ConfigRow): string {
  const def = row.def;
  const meta: string[] = [escapeOpsText(def.doc)];
  if (row.overridden) {
    meta.push(
      `落盘 <b>${row.effective.shown === EMPTY_VALUE_PLACEHOLDER ? EMPTY_VALUE_PLACEHOLDER : escapeOpsText(row.effective.shown)}</b>`,
    );
    meta.push(
      `种子 ${row.seed.shown === EMPTY_VALUE_PLACEHOLDER ? EMPTY_VALUE_PLACEHOLDER : escapeOpsText(row.seed.shown)}`,
    );
  } else if (def.example !== undefined) {
    meta.push(`契约示例 ${escapeOpsText(String(def.example))}（不是当前值）`);
  }
  if (def.patternHint !== undefined) meta.push(`形制：${escapeOpsText(def.patternHint)}`);
  if (def.min !== undefined || def.max !== undefined) {
    const lo = def.min === undefined ? "不限" : String(def.min);
    const hi = def.max === undefined ? "不限" : String(def.max);
    meta.push(`范围 ${lo} ～ ${hi}`);
  }
  if (row.dead && def.reason !== undefined) {
    meta.push(`<b>为什么改不了：</b>${escapeOpsText(def.reason)}`);
    if (def.contractCode !== undefined) {
      // 这枚是契约校验表的码，不是帧面码：这一行不发帧，线上永远读不到与它同一枚的码值。
      meta.push(
        `契约拒收码 ${escapeOpsText(def.contractCode)}（契约校验表的码，这一行不发帧，故无帧面读数）`,
      );
    }
  }
  if (row.equalsSeed) {
    meta.push("当前值已与模板值相同，还原只会少一条覆盖、不改落盘值");
  }
  const resetCell =
    row.overridden && !row.dead
      ? `<button type="button" class="lh-ops-btn lh-ops-btn--sm" data-lh-ops-act="cfg-reset" data-lh-ops-cfg-path="${def.path}">${row.reset ? "取消还原" : "还原"}</button>`
      : `<span class="lh-cfg-na">${row.dead ? "只读" : "无覆盖"}</span>`;
  return (
    `<tr data-lh-ops-cfg-row="${def.path}" data-lh-ops-tier="${def.tier}"${rowClassAttr(row)}>` +
    `<td class="lh-cfg-path"><code>${escapeOpsText(def.path)}</code><em>${escapeOpsText(def.label)}</em></td>` +
    `<td class="lh-cfg-value">${rowCellText(row)}</td>` +
    `<td class="lh-cfg-status" data-lh-ops-cfg-status="${def.path}">${escapeOpsText(configRowStatus(row))}</td>` +
    `<td class="lh-cfg-meta">${meta.join(" · ")}</td>` +
    `<td class="lh-cfg-act">${resetCell}</td>` +
    `</tr>`
  );
}

/** 表体：按当前筛选整段重写（敲字不走这里，见 panels.ts 的 onConfigInput） */
export function renderConfigRows(rows: readonly ConfigRow[], filter: string): string {
  const shown = rows.filter((r) => filter === "all" || r.def.tier === filter);
  if (shown.length === 0) {
    return `<tr><td class="lh-ops-blank" colspan="5">这一档没有条目（换一个档位筛选）</td></tr>`;
  }
  return shown.map(rowMarkup).join("");
}

export function renderConfigShell(): string {
  const options = CONFIG_TIERS.map(
    (t) => `<option value="${t.id}">${escapeOpsText(t.label)}（${String(countOf(t.id))}）</option>`,
  ).join("\n      ");
  return [
    '<section class="lh-src-card lh-cfg">',
    '  <header class="lh-src-head">',
    '    <div><h3 class="lh-src-title">参数配置 · config.yaml 种子 → config.local.yaml 覆盖</h3>',
    '    <p class="lh-src-sub">整页一次保存到本机覆盖文件；能热改的立即生效，其余重启网关后生效。secrets 段不走这条通道。</p></div>',
    '    <span class="lh-ops-lbl" data-lh-ops-value="cfg-dirty">无待提交改动</span>',
    "  </header>",
    '  <div class="lh-ops-toolbar">',
    '    <label class="lh-ops-lbl lh-ops-lbl--inline" for="lh-cfg-tier">档位</label>',
    '    <select class="lh-ops-inp lh-ops-inp--select" id="lh-cfg-tier" data-lh-ops-act="cfg-filter">',
    `      <option value="all" selected>全部（${String(CONFIG_FIELDS.length)}）</option>`,
    `      ${options}`,
    "    </select>",
    '    <button type="button" class="lh-ops-btn lh-ops-btn--primary" data-lh-ops-act="cfg-save">保存整页</button>',
    '    <button type="button" class="lh-ops-btn lh-ops-btn--sm" data-lh-ops-act="cfg-discard">放弃改动</button>',
    '    <button type="button" class="lh-ops-btn lh-ops-btn--sm" data-lh-ops-act="cfg-copy-restart">复制重启动作</button>',
    '    <span class="lh-ops-spacer"></span>',
    '    <span class="lh-ops-lbl" data-lh-ops-value="cfg-rev">config.state 未收到</span>',
    "  </div>",
    '  <p class="lh-src-hint" data-lh-ops="cfg-carrier"></p>',
    '  <p class="lh-src-hint lh-src-hint--sub">' +
      escapeOpsText(
        "本页只下发被本机覆盖的键的落盘值与模板值；未覆盖的行留空，要核对模板值看 config/config.yaml。",
      ) +
      "</p>",
    '  <div class="lh-ops-scroller lh-cfg-scroll">',
    '    <table class="lh-ops-table lh-cfg-table">',
    "      <thead><tr><th>键路径</th><th>值</th><th>状态</th><th>说明与落盘读数</th><th>还原</th></tr></thead>",
    '      <tbody data-lh-ops="cfg-body"></tbody>',
    "    </table>",
    "  </div>",
    '  <div class="lh-ops-read lh-src-read" data-lh-ops="cfg-read"></div>',
    "</section>",
  ].join("\n");
}

function countOf(tier: ConfigTier): number {
  return CONFIG_FIELDS.filter((f) => f.tier === tier).length;
}

/**
 * 载体支持与否（**只由帧面推断**，本页不 fetch `/status` 也不问端点）。
 *
 * `unsupported` 的判据是「链路已连、快照已到，而 `config.state` 一枚都没到过」。这个形状分不清
 * 两种成因（帧面里没有「哪一侧载体」这一位），所以文案把两种都点名，而不是挑一个假装确定：
 *  ① 连的是 Node 并行开发载体（`apps/gateway/src`）：这是**能力缺口**，不是型集——`CONTROL_TYPES`
 *     自 DEC-117 起已经收下这两枚帧种，本载体缺的是那条写盘通道（`InboundApi` 未接 `saveConfig`／
 *     `configState`）。这条保存会被 hub **点名**拒掉（原因码 `carrier-unsupported`），既不写盘也不回执；
 *  ② 连的是发行形态的 Go 网关：浏览器侧 `classifyEnvelope` 的型集（`packages/shared` 的
 *     `CONTROL_TYPES`）自 DEC-117 起已把这两枚收进去，「未知 type 静默忽略」（REQ-24）那一支对它们
 *     已是历史。于是这一成因只剩「这条连接确实没收到回执」：网关没起、ops 握手没补发，或回执只
 *     单播给发起保存的那条连接——写盘照样可能发生，只是这一层读不到它。
 */
export type ConfigCarrier = "waiting" | "ready" | "unsupported";

export function configCarrierOf(args: {
  phase: string;
  snapshots: number;
  states: number;
}): ConfigCarrier {
  if (args.states > 0) return "ready";
  if (args.phase === "connected" && args.snapshots > 0) return "unsupported";
  return "waiting";
}

/** 读数区那条（可以长：它要把两种成因与出处都念完） */
export function configCarrierNotice(carrier: ConfigCarrier): string {
  if (carrier === "ready") {
    return "写通道在位：上行 config.save（整页一帧），下行 config.state 单播只回给发起这条保存的连接——握手补发的那条已到，本页读数有帧源。";
  }
  if (carrier === "unsupported") {
    return (
      "链路已连、快照已到，但 config.state 一枚都没到过，因此本页此刻只读（保存按钮仍会发帧，但别把「没报错」读成写盘成功）。" +
      "这一形状有两种成因，帧面分不清，两种都点名：① 连的是本机 Node 并行开发载体（apps/gateway/src）——缺的是写盘通道而不是型集，" +
      "InboundApi 没接 saveConfig / configState，保存会被 hub 点名拒绝（原因码 carrier-unsupported），既不写盘也不回执；" +
      "② 连的是发行形态的 Go 网关——浏览器侧 classifyEnvelope 的型集（packages/shared 的 CONTROL_TYPES）自 DEC-117 起已放行这两枚帧种，" +
      "于是「未知 type 被静默忽略」（REQ-24）那一支对它们已是历史，这一成因只剩「这条连接确实没收到回执」：网关没起、ops 握手没补发这条补发帧，" +
      "或回执只单播给发起保存的那条连接。写盘照样可能发生，只是这一层读不到它。仍欠的一笔：给本载体接上那条写盘通道。"
    );
  }
  return "还没收到 config.state：ops 握手时网关会补发一条，本页因此不请求状态端点、也不建第二条连接。";
}

/** 工具栏那一行的短提示（长文案在读数区，这里只给一眼读完的结论） */
export function configCarrierHint(carrier: ConfigCarrier): string {
  if (carrier === "ready") return "config.state 在位：回执与种子 / 落盘值都来自这一帧。";
  if (carrier === "unsupported")
    return "config.state 未到：要么连的是没接写盘通道的 Node 开发载体，要么这条连接确实没收到那条单播回执（成因两种，读数区点名）。";
  return "等链路：握手补发的 config.state 到了才有落盘读数。";
}

/** 读数区：回执原文（键集按 configPayloadFrom 的形制）+ 重启条幅 + 分工指路 */
export function renderConfigRead(
  view: ConfigStateView | null,
  rows: readonly ConfigRow[],
  notice: string,
  carrier: ConfigCarrier,
): string {
  const out: (readonly [string, string])[] = [];
  if (view === null) {
    out.push(["config.state", EMPTY_VALUE_PLACEHOLDER + "（尚未收到；本页所有读数都在等这一帧）"]);
  } else {
    out.push([
      "回执",
      view.ok
        ? `<b>ok</b> · rev ${String(view.rev)} · 写盘 ${String(view.saved.length)} 项 · 热改 ${String(view.applied.length)} 项`
        : `<b>未成</b> · rev ${String(view.rev)} · reasonCode=<b>${escapeOpsText(view.reasonCode ?? "")}</b>${
            configReasonLabel(view.reasonCode ?? "") === ""
              ? ""
              : `（${escapeOpsText(configReasonLabel(view.reasonCode ?? ""))}）`
          }`,
    ]);
    if (view.saved.length > 0) out.push(["已写盘", view.saved.map(escapeOpsText).join(" / ")]);
    const unsetText = view.unset
      .map((item) => `${escapeOpsText(item.path)}:${escapeOpsText(item.status)}`)
      .join(" / ");
    out.push([
      "还原结果",
      unsetText === "" ? EMPTY_VALUE_PLACEHOLDER + "（本帧没还原任何键）" : unsetText,
    ]);
    out.push([
      "热改已生效",
      view.applied.length === 0
        ? EMPTY_VALUE_PLACEHOLDER
        : view.applied.map(escapeOpsText).join(" / "),
    ]);
    if (view.restartSource) {
      out.push([
        "数据源",
        "<b>换数据源要重连才用上新值</b>：本页不会自动重连，去链路控制页或重启网关",
      ]);
    }
    if (view.restartSections.length > 0) {
      out.push([
        "要重启网关",
        `<b>${view.restartSections.map(escapeOpsText).join(" / ")}</b> 这些段没有热改点：改完已在盘上，重启才生效。可复制：` +
          `<code class="lh-cfg-cmd">${escapeOpsText(configRestartCommand())}</code>`,
      ]);
    }
    const issues = view.issues.slice(0, 4).map(configIssueText).join(" / ");
    out.push([
      "字段级问题",
      issues === ""
        ? EMPTY_VALUE_PLACEHOLDER
        : issues + (view.issues.length > 4 ? `；另有 ${String(view.issues.length - 4)} 项` : ""),
    ]);
    out.push([
      "本机覆盖键",
      view.overrides.length === 0
        ? EMPTY_VALUE_PLACEHOLDER + "（config.local.yaml 没覆盖任何在表内的键）"
        : `${String(view.overrides.length)} 枚：${view.overrides.map(escapeOpsText).join(" / ")}`,
    ]);
  }
  const dirty = rows.filter((r) => r.dirty).length;
  out.push([
    "待提交",
    dirty === 0
      ? "无改动（改任一格后「保存整页」会带上它）"
      : `<b>${String(dirty)} 项</b>：${
          rows
            .filter((r) => r.dirty)
            .slice(0, 6)
            .map((r) => escapeOpsText(r.reset ? `${r.def.path}（还原）` : r.def.path))
            .join(" / ") + (dirty > 6 ? ` 等 ${String(dirty)} 项` : "")
        }`,
  ]);
  const blocked = rows.filter((r) => r.issue !== "");
  if (blocked.length > 0) {
    out.push([
      "本机预检拦下的",
      blocked.map((r) => `${escapeOpsText(r.def.path)}：${escapeOpsText(r.issue)}`).join(" / ") +
        "（这些不发帧，改了才会重新预检）",
    ]);
  }
  if (carrier !== "ready") {
    out.push(["保存", configCarrierNotice(carrier)]);
  }
  if (notice !== "") out.push(["操作结果", escapeOpsText(notice)]);
  out.push(["分工", CONFIG_CROSS_PAGE_NOTE.replace(/\*\*/g, "")]);
  return readBlock(out);
}

/** 从收集器取当前读数（缺帧给 null，由调用方决定空态文案） */
export function configViewOf(collector: OpsCollector): ConfigStateView | null {
  return collector.config();
}

/** 空串与非串一律回空串（本页对「外部数据」的同一条口径） */
export function configText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** `opsText` 的再导出：读数里那些可能整枚缺失的字段走它，不留空白格 */
export const configCellText = opsText;

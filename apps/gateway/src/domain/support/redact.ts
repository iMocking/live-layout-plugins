/**
 * 日志与状态脱敏（T-1.2 / DEC-26 / REQ-34 / REQ-21）
 *
 * 两层：
 * 1. **按键名脱敏**（结构化字段）：字段名长得像凭据就把值换成掩码，不看内容。
 *    这是主防线 —— 网关本来就不该把凭据塞进日志字段。两个例外轴压过它：
 *    「引用名后缀」（`credentialRef` 一类，念明文是设计意图）与「已掩码自身产物」
 *    （`set(len=N)` 一类，再掩一次就是让长度读数每次过闸门都漂，见 `isSelfMaskedValue`）。
 *    另有 `ROOM_SHAPE_KEYS` 一枚按值判的补轴：裸房号键只在值真是房号形制时掩。
 * 2. **按值形态脱敏**（自由文本 / URL / 请求头）：`sessdata=…`、`Cookie: …`、
 *    高熵长串、以及**没有安全标签前缀的** 6~10 位裸数字（房间号形态）。
 *
 * 数字值走不到第 2 层（`scrubText` 只吃字符串），所以「键名像房号 + 值是纯数字」这一格
 * 只能由第 1 层的补轴负责 —— 这是 `redactRecord` 与 `scrubText` 的分工缝，别只改一边。
 *
 * 判定形态与仓库扫描规则同口径：源码里禁止出现的字面量形态，等于日志里禁止出现的值形态。
 * 这里不复用 `@soforge/live-layout-shared/dev`（那是开发期扫描入口），运行期只依赖 `shared/server`；
 * 若要把判定收进契约，应上移到 `shared/server`（已在交付说明里记为契约缺口）。
 *
 * 掩码只说「在不在、多长」（`set(len=N)` / `placeholder` / `missing`），沿用 `maskSecret()`。
 */
import { maskSecret } from "@soforge/live-layout-shared/server";

export const REDACTED_MARK = "[redacted]";

/**
 * 整名即凭据（官方 `/v2/app/start` 的身份码参数就叫 `code`，所以 `code` 单独成名时敏感）。
 * 注意 `codeRef` / `reasonCode` 这类「引用名 / 原因码」不在其中 —— 它们不是真值，
 * 由下面的引用名后缀轴整体放行。
 *
 * `authcode` / `auth_code`（驼峰与 snake 两式，规范化后同形）是主播身份码在本仓的英文键形
 * （`secrets.credentials.<credRef>.authCode`，见 `infrastructure/persistence/persist.ts` 的写盘路径
 * 与 `infrastructure/config/openlive-credentials.ts` 的读盘路径）。此前只有中文「身份码」与
 * `identityCode` 两式被认出，于是漏写 `maskSecret()` 的调用点会把身份码原文写进环形缓冲并被
 * `/logs/export` 导出，且 `findLeaks` 对短码（不足 28 位）也没有高熵轴可兜。
 *
 * **裸 `room` 不在这里**：整名匹配虽不会误伤 `roomCount` / `rooms`，但 `room` 在本仓同时承载
 * 非秘密内容（`redactedStatus` 的 `room: {idRef, codeRef, summary}`、`secrets.state` 的引用名），
 * 整名抹掉会把这些诊断读数拍成一句 `set(len=N)`。裸房号交给 ROOM_SHAPE_KEYS 的值形态轴。
 */
const SENSITIVE_EXACT = new Set([
  "code",
  "codevalue",
  "roomid",
  "room_id",
  "room_no",
  "authcode",
  "auth_code",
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
]);

/** 名字里含这些片段就按凭据处理（以「引用名后缀」轴为例外，见 `REFERENCE_NAME_SUFFIX`） */
const SENSITIVE_PARTIAL =
  /(identity_?code|identitycode|房间号|身份码|access_?key|accesskey|access_?secret|accesssecret|app_?key|appkey|app_?secret|client_?secret|api_?key|private_?key|session_?(id|key|token)|sec_?(u_?id|u_?id)|refresh_?token|csrf|xsrf|set_?cookie|cookie_?(value|data)|user_?(info)?_?data|nickname_?(cipher|encrypted)|face_?url_?token|sign_?key|_token$|^token_|_secret$|^secret_|passwo?rd|credential| bearer)/i;

/**
 * 「引用名」后缀：这类键的值是 `secrets` 表里的**条目名**（`credentialRef: "default"`），不是真值。
 * 与 `SENSITIVE_PARTIAL` 的 `credential` 片段撞车时以本轴为准 —— Go 的
 * `internal/hub/secretscfg.go`（`log.Info("secrets", …, "credentialRef", credRef)`）与
 * `secretsStateOf` 的注释都把引用名当作必读明文：「运营要靠它核对界面写的是哪条」（DEC-95 §2.3）。
 *
 * 仓内实际存在的引用名族（`grep -roE "\b[A-Za-z]*([Rr]ef|[Rr]eference)" apps/gateway/src
 * packages 各包 internal config contract`，剔掉前端路由库噪声后按「引用名 / 真值」分类）：
 *   - 引用名（走本轴放行）：`codeRef` `credRef` `credentialRef` `dsnRef` `idRef` `roomRef`
 *     `sessdataRef` `pinnedRef` `stageRef`，以及 Go 侧同名 Pascal 形制（`CredentialRef` / `IDRef` …）
 *   - 真值（不走本轴，仍按凭据处理）：`credential` / `credentials`（整张凭据表）、`codevalue`、
 *     `token`、`sessdata`、`authorization`
 * 前缀要求一枚词字符，故裸 `ref` 不进本轴（它本来也不敏感，判定结果不变）。
 */
const REFERENCE_NAME_SUFFIX = /\w(?:refs?|references?)$/i;

export function isSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase().replace(/^[_-]+|[_-]+$/g, "");
  if (lower.length === 0) return false;
  if (REFERENCE_NAME_SUFFIX.test(lower)) return false;
  if (SENSITIVE_EXACT.has(lower)) return true;
  return SENSITIVE_PARTIAL.test(lower);
}

/**
 * 掩码后的值形态：审计时不算泄露（这正是脱敏层该产出的东西）。
 * 尾巴 `:N位数字` 是 `scrubText` 清洗房间号形态时写进产物的长度注记（`room=[redacted]:8位数字`），
 * 落下它才能让「对自身产物再脱一遍」在两个方向上都停止（见 `isSelfMaskedValue`）。
 */
const MASKED_VALUE =
  /^(?:set\(len=[0-9]+\)|placeholder|missing|redacted|\[redacted\]|\[masked\])(?::[0-9]+位数字)?$/i;

/**
 * 值是否已经是本层自己的产物形制。
 *
 * 这是幂等性的支点：调用点普遍先过 `maskSecret()` 再把结果交给日志层
 * （`gateway-services.ts` 的 `secrets` 那一枚、`secretsStateOf` 的整个返回值），于是
 * `redactRecord` 会对着 `set(len=9)` 再掩一次 ⇒ `set(len=10)`：**每次过闸门长度就漂一次**，
 * 审计时既读不出真长度，也证明不了「这条日志已脱敏」。自身产物一律原样放行。
 */
function isSelfMaskedValue(value: unknown): value is string {
  return typeof value === "string" && MASKED_VALUE.test(value.trim());
}

/**
 * 「裸房号」键名轴（第 ③ 处缺口的键名那一半）。
 *
 * 这些键**可能**直接挂房间号，但键名本身不足以判敏感：整名塞进 `SENSITIVE_EXACT` 会把
 * `room: {idRef, codeRef, summary}` 这类诊断读数一并拍平。所以按「值是不是房号形制」判：
 * 是 ⇒ 掩码；不是（对象 / 引用名 / 已掩码串）⇒ 照常递归。
 */
const ROOM_SHAPE_KEYS = new Set(["room", "liveroom", "live_room", "房间", "直播间"]);

/** 房间号形制：6~10 位纯数字，与 `BARE_DIGITS` 同口径（13 位时间戳、4 位端口不算） */
const ROOM_ID_SHAPE = /^[0-9]{6,10}$/;

function isRoomShapeKeyName(key: string): boolean {
  return ROOM_SHAPE_KEYS.has(key.toLowerCase().replace(/^[_-]+|[_-]+$/g, ""));
}

/** 值本身是不是「一枚裸房号」（数字或纯数字串）；容器与带上下文的串交给值形态轴 */
function isRoomIdValue(value: unknown): boolean {
  if (typeof value === "number")
    return Number.isInteger(value) && ROOM_ID_SHAPE.test(String(value));
  if (typeof value === "string") return ROOM_ID_SHAPE.test(value.trim());
  return false;
}

/** 明确安全的短值键：它们的数字值不是房间号（时长 / 种子 / 端口 / 计数） */
const BENIGN_NUMBER_KEYS = new Set([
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
]);

/** 以这些后缀结尾的键，其数字值按度量理解，不按房间号理解 */
const BENIGN_NUMBER_SUFFIX =
  /(ms|secs?|seconds|minutes|bytes|kb|mb|counts?|nums?|totals?|ports?|seqs?|tss?|sizes?|indices?|indexes?|versions?|ids?refs?|refs?|steps|events|frames|ticks|pings)$/i;

function isBenignNumberKey(key: string | undefined): boolean {
  if (key === undefined) return false;
  const lower = key.toLowerCase();
  return BENIGN_NUMBER_KEYS.has(lower) || BENIGN_NUMBER_SUFFIX.test(lower);
}

function describeValue(value: unknown): string {
  if (value === null || value === undefined) return "missing";
  if (typeof value === "string") return maskSecret(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return `set(len=${String(value).length})`;
  }
  return `set(len=${JSON.stringify(value)?.length ?? 0})`;
}

/**
 * 自由文本里的 `键=值` / `键: 值`（cookie 片段、query string、JSON 残片都覆盖）。
 *
 * 两组细节决定了它能不能审计 NDJSON 日志行本身：
 * - 键名与分隔符之间允许一个引号：`{"code":"…"}` 里 `code` 后面先跟 `"` 再跟 `:`。
 *   不认这个引号，`findLeaks` 对自己刚序列化的日志行永远报干净（审计形同虚设）。
 * - 裸值字符类**排除** `[` `]`：否则 `[redacted]` 会被截成 `[redacted`，
 *   既认不出「已脱敏」又会被二次掩码成 `set(len=9)]`（掩码不再幂等，审计自己咬自己）。
 */
const INLINE_ASSIGNMENT =
  /(?<![\w.-])([A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5]{1,31})(["']?)\s*([=:])\s*("([^"\n]{1,200})"|'([^'\n]{1,200})'|([^\s,;"'&}\]\[{]{1,200}))/g;

/** `Cookie: a=1; b=2` / `Authorization: Bearer …` —— 整条值都不留 */
const COOKIE_HEADER =
  /(^|[\s,;])(cookie|set-cookie|authorization|x-bilibili-[^:\s]*)\s*[=:]\s*[^\r\n]*/gi;

/** 高熵长串：同时含字母与数字、28 位以上（与 high-entropy-token 规则同口径） */
const HIGH_ENTROPY =
  /(?<![A-Za-z0-9+/=_-])(?=[A-Za-z0-9+/=_-]*[0-9])(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]{28,}(?![A-Za-z0-9+/=_-])/g;

/** 6~10 位纯数字 = 房间号形态。13 位毫秒时间戳、4 位端口不会被命中 */
const BARE_DIGITS =
  /(?<![\w.-])([A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_]{0,31})?\s*[=:]\s*(?<![0-9])[0-9]{6,10}(?![0-9])|(?<![0-9=:\/.0-9a-zA-Z_])[0-9]{6,10}(?![0-9])/g;

function isMaskedOrEmpty(value: string | undefined): boolean {
  const trimmed = (value ?? "").trim().replace(/^["']/, "");
  return MASKED_VALUE.test(trimmed) || trimmed.length === 0;
}

/** 赋值片段的分组：1=键名 2=键名后的引号 3=分隔符 5/6/7=双引号值 / 单引号值 / 裸值 */
function unquote(m: RegExpExecArray): string {
  return m[5] ?? m[6] ?? m[7] ?? "";
}

/** 值原本包裹用的引号字符；裸值为空串（回填时原样保留，免得把 NDJSON 行改坏） */
function valueQuote(m: RegExpExecArray): string {
  if (m[5] !== undefined) return '"';
  if (m[6] !== undefined) return "'";
  return "";
}

/**
 * 清洗自由文本：返回的串里不会再留有上述四类形态的原文。
 */
export function scrubText(text: string): string {
  const headers = text.replace(COOKIE_HEADER, (match) => {
    const at = match.search(/[=:]/);
    const name = match.slice(0, at).trim();
    return `${name}=${REDACTED_MARK}`;
  });
  const assigned = headers.replace(
    INLINE_ASSIGNMENT,
    (
      match,
      key: string,
      keyQuote = "",
      sep = "=",
      _value = "",
      dq?: string,
      sq?: string,
      bare?: string,
    ) => {
      if (!isSecretKeyName(key)) return match;
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
      const value = (dq ?? sq ?? bare ?? "").trim();
      if (isMaskedOrEmpty(value)) return match;
      // 保留键名引号 / 分隔符 / 值引号：`{"code":"…"}` 清洗后仍是合法 JSON
      return `${key}${keyQuote}${sep}${quote}${describeValue(value)}${quote}`;
    },
  );
  const entropy = assigned.replace(HIGH_ENTROPY, REDACTED_MARK);
  return entropy.replace(BARE_DIGITS, (match, key?: string) => {
    if (isBenignNumberKey(key)) return match;
    const digits = /[0-9]{6,10}$/.exec(match)?.[0] ?? "";
    const labelled = key === undefined ? "" : `${key}=`;
    return `${labelled}${REDACTED_MARK}:${digits.length}位数字`;
  });
}

/**
 * 深拷贝并按键名脱敏（数组同样处理）。不改入参 —— 日志层不得污染运行期状态。
 *
 * 三条判定按此序：① 键名像凭据 ⇒ 掩码，但**自身产物形制原样放行**（幂等下限，见 `isSelfMaskedValue`）；
 * ② 键名是「可能挂裸房号」的那几枚且值真是房号形制 ⇒ 掩码（数字走不到 `scrubText`，
 *    不补这一支就会把 `"room": <6~10 位数字>` 的明文写进环形缓冲并被 `/logs/export` 导出）；
 * ③ 其余照旧递归（字符串过 `scrubText` 的值形态轴）。
 */
export function redactRecord<T>(value: T, depth = 0): T {
  if (depth > 6) return REDACTED_MARK as unknown as T;
  if (typeof value === "string") return scrubText(value) as unknown as T;
  if (Array.isArray(value))
    return value.map((item) => redactRecord(item, depth + 1)) as unknown as T;
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretKeyName(key)) {
      out[key] = isSelfMaskedValue(item) ? item : describeValue(item);
    } else if (isRoomShapeKeyName(key) && isRoomIdValue(item)) {
      out[key] = describeValue(item);
    } else {
      out[key] = redactRecord(item, depth + 1);
    }
  }
  return out as unknown as T;
}

export type LeakKind = "secret-key" | "high-entropy" | "room-id-shape" | "cookie-header";

export interface LeakHit {
  kind: LeakKind;
  /** 命中片段的**形态**（键名 + 长度），不含原文：把命中原文再写进日志就是二次泄露 */
  shape: string;
}

/** 审计器：报告「这段文本里还有敏感形态吗」。测试用它证明闸门能变红（REQ-34） */
export function findLeaks(text: string): LeakHit[] {
  const hits: LeakHit[] = [];
  for (const m of text.matchAll(COOKIE_HEADER)) {
    const value = m[0].slice(m[0].search(/[=:]/) + 1).trim();
    if (!isMaskedOrEmpty(value) && value.length > 0) {
      hits.push({
        kind: "cookie-header",
        shape: `${(m[2] ?? "cookie").toLowerCase()}=<len ${value.length}>`,
      });
    }
  }
  for (const m of text.matchAll(INLINE_ASSIGNMENT)) {
    const key = m[1] ?? "";
    const value = unquote(m);
    if (isSecretKeyName(key) && !isMaskedOrEmpty(value)) {
      hits.push({ kind: "secret-key", shape: `${key}=<len ${value.length}>` });
    }
  }
  for (const m of text.matchAll(HIGH_ENTROPY)) {
    hits.push({ kind: "high-entropy", shape: `<len ${(m[0] ?? "").length}>` });
  }
  for (const m of text.matchAll(BARE_DIGITS)) {
    const whole = m[0] ?? "";
    const key = m[1];
    const digits = /[0-9]{6,10}$/.exec(whole)?.[0] ?? "";
    if (key !== undefined && BENIGN_NUMBER_KEYS.has(key.toLowerCase())) continue;
    hits.push({ kind: "room-id-shape", shape: `${key ? `${key}=` : ""}<${digits.length} 位数字>` });
  }
  return hits;
}

/** 一段文本是否干净 */
export function isClean(text: string): boolean {
  return findLeaks(text).length === 0;
}

/** 用于状态端点：审计一批日志行，只回计数与形态，不回原文 */
export function auditLines(lines: readonly string[]): { checked: number; leaks: LeakHit[] } {
  const leaks: LeakHit[] = [];
  for (const line of lines) leaks.push(...findLeaks(line));
  return { checked: lines.length, leaks };
}

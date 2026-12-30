/**
 * 官方通道凭据的读取面（Node 载体移植；判据出处 T-3.6 / REQ-26 / DEC-95，对位 Go 件
 * `internal/transport/openlive.go` 的 `openliveCredentials` / `credentialFieldText` / `parseAppID`）
 *
 * 与 enhancer 那路的差别（照 Go 侧）：**凭据从 `secrets.credentials` 读，而不是从房间引用读**。
 * 官方通道的身份是应用级 access_key/access_secret + 项目 app_id + 主播身份码，与 SESSDATA 那格无关。
 *
 * 原文流向与 REQ-21 / REQ-34 同一条纪律：真值只在进程内存里传给 `OpenPlatformSource`，
 * 不进状态、日志、事件；本文件唯一的外显形态是 `missing | placeholder | set(len=N)` 与条目名。
 *
 * 本文件属 `infrastructure`（读的是装配层的 `Bootstrap.secrets`，不是纯领域判定）。
 */
import { isPlaceholderValue, resolveCredential } from "@soforge/live-layout-shared/server";
import type { SecretsDocument } from "@soforge/live-layout-shared/server";

/**
 * 官方通道**首选**的凭据条目名。取值来自契约示例的 `credentials.default`——
 * 不新增配置键（加一枚 `source.open.credentialRef` 要连改 docs/02 §6 的字段表与校验表），
 * 因此条目名固定，并留「表内恰好一条时用它」的兜底（见 `openliveCredential`）。
 */
export const OPENLIVE_DEFAULT_CREDENTIAL = "default";

/** 一条已解析的官方通道凭据（原文只在本机内存里，外显走 maskSecret） */
export interface OpenliveCredential {
  /** 命中的条目名——不是秘密，运营要靠它核对「界面写的和源读的是同一条」（DEC-95 §2.3） */
  ref: string;
  accessKeyId: string;
  accessKeySecret: string;
  authCode: string;
  appId: number;
  /**
   * `missing | placeholder | present`。app_id **不能**走 maskSecret：它是数字，
   * 而 maskSecret 对非字符串一律念 placeholder，于是「填对了」也会显示成「没填」。
   */
  appIdState: "present" | "missing" | "placeholder";
  /** 区分「条目不在」与「条目在但字段缺」，运营面的下一步文案要靠它分流 */
  entryExists: boolean;
}

/** 取「能当原文用的串」：缺键、非串、占位形态都归空串 */
export function credentialFieldText(value: unknown): string {
  if (value === undefined || value === null || isPlaceholderValue(value)) return "";
  if (typeof value !== "string") return "";
  return value.trim();
}

/**
 * 解析 `credentials.<ref>.appId`，返回 (值, 三态)。
 * 吃数字与纯数字串两种形制：YAML 里 `appId: 1801...` 是标量数，而用户手加引号就成串，
 * 两种都是「填了且填对了」，只认一种会让人被自己的引号判成未配置。
 */
export function parseAppId(value: unknown): {
  appId: number;
  state: OpenliveCredential["appIdState"];
} {
  if (value === undefined || value === null) return { appId: 0, state: "missing" };
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0 || Math.trunc(value) !== value) {
      // 0 / 负数 / 带小数 ⇒ 不是一枚项目 ID，按占位处理而不是「合法但为 0」。
      return { appId: 0, state: "placeholder" };
    }
    return { appId: Math.trunc(value), state: "present" };
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") return { appId: 0, state: "missing" };
    if (isPlaceholderValue(text)) return { appId: 0, state: "placeholder" };
    if (!/^\d+$/.test(text)) return { appId: 0, state: "placeholder" };
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n <= 0) return { appId: 0, state: "placeholder" };
    return { appId: n, state: "present" };
  }
  // bool / 数组 / 对象：不是本项目 ID 该有的形制。
  return { appId: 0, state: "placeholder" };
}

/**
 * 从合并后的 secrets 段挑一条凭据并读它的四枚字段。
 *
 * 选取规则（固定条目名而不做配置键的代价与让步都写在这里）：
 *  1. `credentials.default` 在盘 ⇒ 用它（模板里的名字，用户照抄示例即命中）；
 *  2. 否则表内**恰好一条** ⇒ 用它（没有第二种选择，不存在歧义）；
 *  3. 否则（表空 / 多条且没有 default）⇒ 仍报 default 的缺项。
 *
 * 第 3 条为什么不在多条目里挑第一条：键序是插入序而不是任何用户可预期序，
 * 拿 A 项目的密钥去开 B 项目的场会产出「连上了但下发的不是我的房间」这类最难归因的状态。
 * 宁可报未配置，让运营面把条目名列出来。
 *
 * 「条目在不在盘、access 两键是不是模板占位」的判定**不在这里重做**：走契约唯一的
 * `resolveCredential`，复制一份谓词就会让「契约说没配、接线层说配了」两句话同时成立。
 * 本层只补它没有的那条选择规则（default → 单条目兜底），并保留 placeholder 的条目继续读字段：
 * 运营面要能说出「密钥还是占位、但身份码已经填上了」。
 */
export function openliveCredential(
  secrets: SecretsDocument | null | undefined,
): OpenliveCredential {
  const out: OpenliveCredential = {
    ref: OPENLIVE_DEFAULT_CREDENTIAL,
    accessKeyId: "",
    accessKeySecret: "",
    authCode: "",
    appId: 0,
    appIdState: "missing",
    entryExists: false,
  };
  const table = secrets?.credentials;
  if (!table || typeof table !== "object") return out;
  /**
   * 按契约同一个键名把**条目原文**取回来。
   *
   * 为什么需要这一枚而不是直接用 `resolved.entry`：两侧的 `ResolveCredential` 形制不同——
   * Go 版在 `RefPlaceholder` 分支也返回 entry（`internal/contract/secrets.go:210`），
   * 而共享包版只在 `state === "present"` 时带 `entry` 字段。本层要的正是 placeholder
   * 那条的字段（运营面「密钥还是占位、但身份码已经填上了」这句分流），
   * 所以按 Go 的语义补齐取回动作。**判定口径没有另起炉灶**：占位与否仍由契约谓词给，
   * 这里只是取原文，取到之后每一枚字段照样过 `credentialFieldText` / `parseAppId`。
   */
  const entryAt = (name: string): Record<string, unknown> | undefined => {
    const value = (table as Record<string, unknown>)[name];
    if (value === null || value === undefined || typeof value !== "object") return undefined;
    if (Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  };
  const resolved = resolveCredential(secrets ?? null, OPENLIVE_DEFAULT_CREDENTIAL);
  let entry: Record<string, unknown> | undefined =
    resolved.state === "missing" ? undefined : entryAt(OPENLIVE_DEFAULT_CREDENTIAL);
  if (entry === undefined) {
    const keys = Object.keys(table);
    const only = keys.length === 1 ? keys[0] : undefined;
    if (only !== undefined && only !== OPENLIVE_DEFAULT_CREDENTIAL) {
      // default 不在表里且表里只有一条：这枚兜底只换**条目名**，判定仍走同一枚契约口径。
      const alt = entryAt(only);
      if (alt !== undefined) {
        entry = alt;
        out.ref = only;
      }
    }
  }
  if (entry === undefined) return out;
  out.entryExists = true;
  out.accessKeyId = credentialFieldText(entry.accessKey);
  out.accessKeySecret = credentialFieldText(entry.accessSecret);
  out.authCode = credentialFieldText(entry.authCode);
  const appId = parseAppId(entry.appId);
  out.appId = appId.appId;
  out.appIdState = appId.state;
  return out;
}

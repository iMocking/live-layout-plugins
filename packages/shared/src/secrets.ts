/**
 * 密钥/身份码的引用机制（docs/02 §6、REQ-1 / REQ-27 / DEC-1 / DEC-22 / DEC-84）
 *
 * 配置文件里只有引用名（`room.idRef` / `room.codeRef`），真值放在被 gitignore 的
 * `config/config.local.yaml` 的顶层 `secrets:` 段。本模块是纯函数：不碰文件系统（读文件在 Go 网关），
 * 也不把原文写进任何日志或产物（REQ-34 / REQ-21）。
 */
import type { OverlayConfig } from "./config.js";

export interface CredentialEntry {
  accessKey?: string;
  accessSecret?: string;
  /** 非官方增强链路的观众态 cookie（DEC-95 §2.2 的落点，与 accessKey 同层） */
  sessdata?: string;
  /**
   * 开放平台项目 ID（REQ-26）。两种形制都收：YAML 裸标量（number）与带引号的数字串——
   * 只认一种会让人被自己多加的引号判成「没填」。判据在 Go 侧 `transport.parseAppID`。
   */
  appId?: string | number;
  /**
   * 主播身份码（官方通道 start 的入参）。2026-12-27 现网复核：**长期有效直到在后台手动重置**，
   * 旧记载「约 5 分钟有效」已作废。
   * 与 `codes.<codeRef>`（SESSDATA）**不同格**：两通道各自一格才不会互相覆盖（DEC-100 的落点更正）。
   */
  authCode?: string;
}

export interface DatabaseEntry {
  dsn?: string;
}

export interface SecretsDocument {
  rooms?: Record<string, string>;
  codes?: Record<string, string>;
  credentials?: Record<string, CredentialEntry>;
  /** 数据落库连接串（DEC-87）：键名由 persist.dsnRef 引用，原文永不外显 */
  databases?: Record<string, DatabaseEntry>;
}

/** 引用在密钥文档中的解析状态 */
export type RefState = "present" | "missing" | "placeholder";

export interface RoomResolution {
  state: "configured" | "unconfigured";
  idRef: string;
  codeRef: string;
  /** 原文只在本机内存中流转；日志与状态端点必须走 maskSecret() */
  roomId?: string;
  code?: string;
  /** 逐项说明缺什么，供「未配置」提示（REQ-26 / REQ-27） */
  missing: string[];
  /** 已脱敏的可读摘要 */
  summary: string;
  /**
   * 就绪判定对密钥引用的必需集（DEC-100，与 Go 侧 `contract.RoomResolution` 同源）：
   * `secrets.codes.<codeRef>` 现盘装的是观众态 SESSDATA（网关 `server.go:512` 交给 enhancer 的
   * `sessData`），空着也能收流——2026-12-27 现网实测 uid=0、`chat.raw` 照常流入 ⇒ `enhancer`
   * 不为它判「未配置」。官方通道的凭据是 `credentials.*.access_key/access_secret`（REQ-26）。
   * `stub`（模板默认通道，T-0.4 / AC-A-01 锁的就是它）与 `open` 两枚都算必需。
   */
  needRoom: boolean;
  needCode: boolean;
}

/** 通道 → 必需引用集（`open` 与未知值都按「两枚都要」处理，宁可多报一条缺项） */
export function roomRefsFor(active?: string): { needRoom: boolean; needCode: boolean } {
  return active === "enhancer"
    ? { needRoom: true, needCode: false }
    : { needRoom: true, needCode: true };
}

/** 明显不是真值的占位形态（示例文件与密钥示例都用这些） */
const PLACEHOLDER_PATTERNS = [
  /^$/,
  /^<.*>$/,
  /^\{\{.*\}\}$/,
  /^REPLACE_?ME$/i,
  /^YOUR[_-].*/i,
  /^(x|X){4,}$/,
  /^0+$/,
  /^\.\.\.$/,
];

const PLACEHOLDER_WORDS = [
  "example",
  "placeholder",
  "replace",
  "dummy",
  "fake",
  "todo",
  "changeme",
];

export function isPlaceholderValue(value: unknown): boolean {
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (PLACEHOLDER_PATTERNS.some((re) => re.test(trimmed))) return true;
  const lower = trimmed.toLowerCase();
  return PLACEHOLDER_WORDS.some((word) => lower.includes(word));
}

/** 脱敏表述：只说在不在、多长，绝不回显原文（REQ-34） */
export function maskSecret(value: string | undefined): string {
  if (value === undefined) return "missing";
  if (isPlaceholderValue(value)) return "placeholder";
  return `set(len=${value.length})`;
}

function refState(table: Record<string, string> | undefined, key: string): RefState {
  const raw = table?.[key];
  if (raw === undefined) return "missing";
  return isPlaceholderValue(raw) ? "placeholder" : "present";
}

/**
 * 解析房间引用。缺文件、缺键、值是占位形态 —— 都是「未配置」状态，不抛异常。
 *
 * 「缺什么」按 `config.source.active` 取必需集（DEC-100）：enhancer 通道不因缺身份码而判未配置。
 */
export function resolveRoomRefs(
  config: Pick<OverlayConfig, "room" | "source"> | null,
  secrets: SecretsDocument | null,
): RoomResolution {
  const idRef = config?.room.idRef ?? "";
  const codeRef = config?.room.codeRef ?? "";
  const { needRoom, needCode } = roomRefsFor(config?.source?.active);
  const missing: string[] = [];

  if (!config) missing.push("config（未找到运行配置文件）");
  if (!secrets) missing.push("secrets（未找到 config/config.local.yaml 的 secrets 段）");

  const idState = secrets ? refState(secrets.rooms, idRef) : "missing";
  const codeState = secrets ? refState(secrets.codes, codeRef) : "missing";

  if (secrets && needRoom && idState !== "present") {
    missing.push(
      idState === "missing" ? `rooms.${idRef || "(空引用)"}` : `rooms.${idRef}（占位值）`,
    );
  }
  if (secrets && needCode && codeState !== "present") {
    missing.push(
      codeState === "missing" ? `codes.${codeRef || "(空引用)"}` : `codes.${codeRef}（占位值）`,
    );
  }

  const resolution: RoomResolution = {
    state: missing.length === 0 ? "configured" : "unconfigured",
    idRef,
    codeRef,
    missing,
    needRoom,
    needCode,
    summary:
      missing.length === 0
        ? needCode
          ? `房间引用已解析（idRef=${idRef}, code=${maskSecret(secrets?.codes?.[codeRef])}）`
          : // 本通道不消费身份码：摘要不许为它留一个 `code=missing` 的假缺项（DEC-100）
            `房间引用已解析（idRef=${idRef}，本通道不要求身份码）`
        : `未配置：${missing.join("、")}`,
  };
  if (secrets && idState === "present") resolution.roomId = secrets.rooms?.[idRef];
  if (secrets && codeState === "present") resolution.code = secrets.codes?.[codeRef];
  return resolution;
}

/** 凭据是否可用（官方通道门控，REQ-26 / T-3.6） */
export function resolveCredential(
  secrets: SecretsDocument | null,
  name: string,
): { state: RefState; entry?: CredentialEntry } {
  const entry = secrets?.credentials?.[name];
  if (!entry) return { state: "missing" };
  const ok = !isPlaceholderValue(entry.accessKey) && !isPlaceholderValue(entry.accessSecret);
  return ok ? { state: "present", entry } : { state: "placeholder" };
}

/** 数据落库连接串是否可用（DEC-87；同 resolveCredential 形制，三态） */
export function resolveDsn(
  secrets: SecretsDocument | null,
  name: string,
): { state: RefState; dsn?: string } {
  const entry = secrets?.databases?.[name];
  if (!entry || typeof entry !== "object") return { state: "missing" };
  const dsn = entry.dsn;
  // 缺键 / 非字符串 / 去空白后为空都算 missing；只有非空占位形态才是 placeholder
  if (typeof dsn !== "string" || dsn.trim() === "") return { state: "missing" };
  if (isPlaceholderValue(dsn)) return { state: "placeholder" };
  return { state: "present", dsn };
}

/** 示例密钥段（rooms / codes / credentials / databases 四表；说明折进 config 顶层 `_readme`） */
export function exampleSecretsDocument(): Record<string, unknown> {
  return {
    rooms: { primary: "<你的房间号>" },
    codes: { host: "<主播身份码>" },
    credentials: {
      default: { accessKey: "<开放平台 access_key>", accessSecret: "<开放平台 access_secret>" },
    },
    databases: {
      events: { dsn: "<postgres DSN>" },
    },
  };
}

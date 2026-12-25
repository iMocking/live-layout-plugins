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
 */
export function resolveRoomRefs(
  config: Pick<OverlayConfig, "room"> | null,
  secrets: SecretsDocument | null,
): RoomResolution {
  const idRef = config?.room.idRef ?? "";
  const codeRef = config?.room.codeRef ?? "";
  const missing: string[] = [];

  if (!config) missing.push("config（未找到运行配置文件）");
  if (!secrets) missing.push("secrets（未找到 config/config.local.yaml 的 secrets 段）");

  const idState = secrets ? refState(secrets.rooms, idRef) : "missing";
  const codeState = secrets ? refState(secrets.codes, codeRef) : "missing";

  if (secrets && idState !== "present") {
    missing.push(
      idState === "missing" ? `rooms.${idRef || "(空引用)"}` : `rooms.${idRef}（占位值）`,
    );
  }
  if (secrets && codeState !== "present") {
    missing.push(
      codeState === "missing" ? `codes.${codeRef || "(空引用)"}` : `codes.${codeRef}（占位值）`,
    );
  }

  const resolution: RoomResolution = {
    state: missing.length === 0 ? "configured" : "unconfigured",
    idRef,
    codeRef,
    missing,
    summary:
      missing.length === 0
        ? `房间引用已解析（idRef=${idRef}, code=${maskSecret(secrets?.codes?.[codeRef])}）`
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

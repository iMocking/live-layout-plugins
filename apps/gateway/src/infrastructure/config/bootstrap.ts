/**
 * 配置装载与「未配置」状态（T-0.4 / REQ-27 / REQ-26 / DEC-22 / DEC-84 / DEC-95 / DEC-100）
 *
 * 关键行为：真实配置或密钥缺失时**返回状态对象**，不抛异常、不调用 process.exit。
 * WS 服务与状态端点会复用这里的返回值，因此这里不能有任何副作用。
 *
 * 装载形制（DEC-84 两份 YAML + DEC-85 / DEC-95 内联）：`config/config.yaml` 是入库模板，
 * `config/config.local.yaml` 是本机覆盖，两者深合并后**摘掉 `secrets` 键**再进配置校验
 * （secrets 不是 OverlayConfig 的字段，留着它会让校验表判它「未知字段」），
 * 摘下来的那一份只交给 `resolveRoomRefs` 与 eventstore 的 DSN 解析（DEC-87）。
 *
 * 现役载体是 Go（`internal/runtimecfg/bootstrap.go` 的 `LoadBootstrap`）；本文件按它的
 * 判定次序与文案逐条对齐，两侧同改的纪律记在 DEC-108。
 */
import {
  resolveRoomRefs,
  validateOverlayConfig,
  type ConfigIssue,
  type OverlayConfig,
  type RoomResolution,
  type SecretsDocument,
} from "@soforge/live-layout-shared/server";
import { deepMerge } from "../../domain/config/runtime-config.js";
import { gatewayPaths, readYamlFile, type GatewayPaths } from "./paths.js";

export type BootstrapState =
  /** 配置合法且房间引用可解析 */
  | "ready"
  /** 缺文件或密钥未填：系统可用但处于未配置态（REQ-27） */
  | "unconfigured"
  /** 文件存在但字段非法：给出字段级错误名（DEC-22 的代价项） */
  | "invalid";

export interface Bootstrap {
  state: BootstrapState;
  /** 面向人的中文状态说明；失败时包含下一步动作 */
  message: string;
  /** 字段级错误，state==="invalid" 时非空 */
  issues: ConfigIssue[];
  /** 未配置项清单（缺哪个文件、缺哪个引用名） */
  missing: string[];
  /** 校验通过的配置（已摘掉 secrets 键）；未配置/非法时为 undefined */
  config?: OverlayConfig;
  /** 房间标识解析结果（只在本机内存中，日志须走 summary） */
  room?: RoomResolution;
  /**
   * 合并后的 secrets 段原文（仅进程内部使用：房间号、身份码、eventstore 的 databases DSN）。
   * 绝不进 redactedStatus / `/status` / 任何日志与广播（REQ-34 / DEC-87）。
   */
  secrets?: SecretsDocument;
  paths: GatewayPaths;
}

function messageFor(issues: ConfigIssue[]): string {
  return issues.map((i) => `${i.path}: ${i.message}`).join("; ");
}

/** 装载失败时的字段级错误（`(file)` 是路径级，不是配置字段） */
function fileIssue(detail: string, reason: string, expected: "yaml"): ConfigIssue {
  return { path: "(file)", code: "type", message: detail, expected, received: reason };
}

/** 字段非法的统一文案：两处都点名（本机覆盖与模板），因为合并后的非法值可能来自任一侧 */
function invalidMessage(issues: ConfigIssue[], paths: GatewayPaths): string {
  return (
    `配置字段非法：${messageFor(issues)}。` +
    `下一步：按字段名修正 ${paths.configLocalFile}（本机覆盖）或 ${paths.configBaseFile}（模板）`
  );
}

/**
 * 读取入库模板 + 本机覆盖并给出状态。任何 IO 失败都被吸收成状态，而不是异常。
 *
 * 判定次序（与 Go 逐条同序，次序本身是判据：模板缺失谈不到覆盖层非法）：
 * 模板缺 → unconfigured；模板不可读/非法 YAML → invalid；覆盖不可读/非法 YAML → invalid；
 * 合并结果非对象 → invalid；校验不过 → invalid；房间引用不齐 → unconfigured；其余 → ready。
 */
export function loadBootstrap(paths: GatewayPaths = gatewayPaths()): Bootstrap {
  const baseFile = readYamlFile(paths.configBaseFile);

  if (baseFile.ok === false) {
    if (baseFile.reason === "missing") {
      return {
        state: "unconfigured",
        message:
          `未配置：缺少 ${paths.configBaseFile}。` +
          `下一步：从版本库恢复入库模板 config/config.yaml（本机覆盖写 ${paths.configLocalFile}）`,
        issues: [],
        missing: [paths.configBaseFile],
        paths,
      };
    }
    return {
      state: "invalid",
      message: `配置文件无法读取（${baseFile.reason}）：${baseFile.detail}`,
      issues: [fileIssue(baseFile.detail, baseFile.reason, "yaml")],
      missing: [],
      paths,
    };
  }

  const localFile = readYamlFile(paths.configLocalFile);
  if (localFile.ok === false && localFile.reason !== "missing") {
    return {
      state: "invalid",
      message: `本机覆盖配置无法读取（${localFile.reason}）：${localFile.detail}`,
      issues: [fileIssue(localFile.detail, localFile.reason, "yaml")],
      missing: [],
      paths,
    };
  }

  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  let merged: unknown = structuredClone(baseFile.value);
  // 空文件 / 纯注释的本机覆盖解析成 null：按「缺省」处理，不拿 null 去深合并把模板整份顶掉。
  if (localFile.ok && localFile.value !== null && localFile.value !== undefined) {
    merged = deepMerge(merged, localFile.value);
  }
  if (!isObject(merged)) {
    const result = validateOverlayConfig(merged);
    return {
      state: "invalid",
      message: invalidMessage(result.issues, paths),
      issues: result.issues,
      missing: [],
      paths,
    };
  }

  const secrets = isObject(merged["secrets"]) ? (merged["secrets"] as SecretsDocument) : undefined;
  const configRaw: Record<string, unknown> = structuredClone(merged);
  delete configRaw["secrets"];

  const result = validateOverlayConfig(configRaw);
  if (!result.ok || !result.value) {
    return {
      state: "invalid",
      message: invalidMessage(result.issues, paths),
      issues: result.issues,
      missing: [],
      paths,
    };
  }
  const config = result.value;

  const room = resolveRoomRefs(config, secrets ?? null);

  if (room.state === "unconfigured") {
    // 下一步只点名**就绪判定真要求**的那几枚（DEC-100）：把已经填好的房号和 enhancer 不要求的
    // 身份码一起念出来，会让用户读成「界面没看见我填的房号」——这正是「配了却没弹幕」最难归因的地方。
    const wants: string[] = [];
    if (room.needRoom) wants.push(`secrets.rooms.${room.idRef}`);
    if (room.needCode) wants.push(`secrets.codes.${room.codeRef}`);
    const step =
      wants.length > 0
        ? `下一步：在 ${paths.configLocalFile} 的 secrets 段中填写 ${wants.join(" / ")}（该文件已被 gitignore）`
        : `下一步：按 ${paths.configLocalFile} 里 secrets 段的引用名补全（该文件已被 gitignore）`;
    return {
      state: "unconfigured",
      message: `${room.summary}。${step}`,
      issues: [],
      missing: room.missing,
      config,
      room,
      secrets,
      paths,
    };
  }

  return {
    state: "ready",
    message: `已配置：${room.summary}`,
    issues: [],
    missing: [],
    config,
    room,
    secrets,
    paths,
  };
}

/**
 * 状态端点/日志用的脱敏视图：绝不含房间号、身份码、密钥原文（REQ-34 / REQ-21）。
 */
export function redactedStatus(bootstrap: Bootstrap): Record<string, unknown> {
  return {
    state: bootstrap.state,
    message: bootstrap.message,
    missing: bootstrap.missing,
    issues: bootstrap.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })),
    source: bootstrap.config?.source ?? null,
    thresholds: bootstrap.config?.thresholds ?? null,
    room: bootstrap.room
      ? {
          idRef: bootstrap.room.idRef,
          codeRef: bootstrap.room.codeRef,
          summary: bootstrap.room.summary,
        }
      : null,
  };
}

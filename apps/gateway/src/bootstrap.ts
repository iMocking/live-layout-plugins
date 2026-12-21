/**
 * 配置装载与「未配置」状态（T-0.4 / REQ-27 / REQ-26 / DEC-1 / DEC-22）
 *
 * 关键行为：真实配置或密钥文件缺失时**返回状态对象**，不抛异常、不调用 process.exit。
 * M1 的 WS 服务与状态端点会复用这里的返回值，因此这里不能有任何副作用。
 */
import {
  resolveRoomRefs,
  validateOverlayConfig,
  type ConfigIssue,
  type OverlayConfig,
  type RoomResolution,
} from "@soforge/live-layout-shared/server";
import { gatewayPaths, readJsonFile, type GatewayPaths } from "./paths.js";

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
  /** 校验通过的配置；未配置/非法时为 undefined */
  config?: OverlayConfig;
  /** 房间标识解析结果（只在本机内存中，日志须走 summary） */
  room?: RoomResolution;
  paths: GatewayPaths;
}

function messageFor(issues: ConfigIssue[]): string {
  return issues.map((i) => `${i.path}: ${i.message}`).join("; ");
}

/**
 * 读取配置 + 密钥并给出状态。任何 IO 失败都被吸收成状态，而不是异常。
 */
export function loadBootstrap(paths: GatewayPaths = gatewayPaths()): Bootstrap {
  const configFile = readJsonFile(paths.configFile);

  if (configFile.ok === false) {
    if (configFile.reason === "missing") {
      return {
        state: "unconfigured",
        message: `未配置：缺少 ${paths.configFile}。下一步：复制 config/overlay.config.example.json 为 overlay.config.local.json`,
        issues: [],
        missing: [paths.configFile],
        paths,
      };
    }
    return {
      state: "invalid",
      message: `配置文件无法读取（${configFile.reason}）：${configFile.detail}`,
      issues: [
        {
          path: "(file)",
          code: "type",
          message: configFile.detail,
          expected: "json",
          received: configFile.reason,
        },
      ],
      missing: [],
      paths,
    };
  }

  const result = validateOverlayConfig(configFile.value);
  if (!result.ok || !result.value) {
    return {
      state: "invalid",
      message: `配置字段非法：${messageFor(result.issues)}。下一步：按字段名修正 ${paths.configFile}`,
      issues: result.issues,
      missing: [],
      paths,
    };
  }
  const config = result.value;

  const secretsFile = readJsonFile(paths.secretsFile);
  if (secretsFile.ok === false && secretsFile.reason !== "missing") {
    return {
      state: "invalid",
      message: `密钥文件无法读取（${secretsFile.reason}）：${secretsFile.detail}`,
      issues: [
        {
          path: "secrets",
          code: "type",
          message: secretsFile.detail,
          expected: "json",
          received: secretsFile.reason,
        },
      ],
      missing: [],
      config,
      paths,
    };
  }

  const room = resolveRoomRefs(
    config,
    secretsFile.ok ? (secretsFile.value as Parameters<typeof resolveRoomRefs>[1]) : null,
  );

  if (room.state === "unconfigured") {
    return {
      state: "unconfigured",
      message: `未配置：${room.summary}。下一步：在 ${paths.secretsFile} 中填写 rooms.${room.idRef} / codes.${room.codeRef}（该文件已被 gitignore）`,
      issues: [],
      missing: room.missing,
      config,
      room,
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

/**
 * 网关侧的文件路径与「只读不抛」的 JSON 装载（REQ-27 / DEC-22）
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SECRETS_FILE_NAME } from "@live-layout/shared/server";

export interface GatewayPaths {
  repoRoot: string;
  configDir: string;
  configFile: string;
  secretsFile: string;
  /** 不上屏名单（REQ-17）：绝对路径或相对 configDir */
  filterFile: string;
}

/** 向上找带 workspaces 字段的 package.json —— 不依赖固定的相对深度 */
export function findRepoRoot(start: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = resolve(start);
  for (let i = 0; i < 8; i += 1) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { workspaces?: unknown };
        if (parsed.workspaces) return dir;
      } catch {
        /* 继续向上找 */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(start, "../../..");
}

export function gatewayPaths(
  overrides: Partial<
    Pick<GatewayPaths, "configDir" | "configFile" | "secretsFile" | "filterFile">
  > & {
    repoRoot?: string;
  } = {},
): GatewayPaths {
  const repoRoot = overrides.repoRoot ?? findRepoRoot();
  const configDir = overrides.configDir ?? join(repoRoot, "config");
  return {
    repoRoot,
    configDir,
    configFile: overrides.configFile ?? join(configDir, "overlay.config.local.json"),
    secretsFile: overrides.secretsFile ?? join(configDir, SECRETS_FILE_NAME),
    filterFile: overrides.filterFile ?? join(configDir, "danmaku-filter.local.txt"),
  };
}

export type JsonReadResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "missing" | "unreadable" | "invalid-json"; detail: string };

/** 读 JSON：文件不存在是「未配置」，不是错误（REQ-27） */
export function readJsonFile(file: string): JsonReadResult {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "missing", detail: file };
    return { ok: false, reason: "unreadable", detail: `${file}: ${String(error)}` };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, reason: "invalid-json", detail: `${file}: ${(error as Error).message}` };
  }
}

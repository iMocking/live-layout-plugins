/**
 * 网关侧的文件路径与「只读不抛」的装载（REQ-27 / DEC-22 / DEC-84 / DEC-85 / DEC-95）
 *
 * 配置形制按现盘两份 YAML（DEC-84）：`config/config.yaml` 是入库模板，
 * `config/config.local.yaml` 是本机覆盖；secrets 与名单都内联在后者（DEC-85 / DEC-95），
 * 所以这里**没有** secretsFile 与 filterFile 两枚路径——退役前的
 * `overlay.config.local.json` / `secrets.local.json` / `danmaku-filter.local.txt` 三枚
 * 已随 DEC-84 / DEC-85 / YAML 迁移退役，文件名单源在 internal/contract/config.go，
 * 本处按同一组字面取值（现役载体是 Go，改文件名要同批改这里，见 DEC-108）。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/** 入库模板与本机覆盖的文件名（与 internal/contract/config.go 的三枚常量逐字同值） */
export const CONFIG_BASE_FILE_NAME = "config.yaml";
export const CONFIG_LOCAL_FILE_NAME = "config.local.yaml";

export interface GatewayPaths {
  repoRoot: string;
  configDir: string;
  /** 入库模板 config/config.yaml（默认字段 + `_doc` 说明 + secrets 占位） */
  configBaseFile: string;
  /** 本机覆盖 config/config.local.yaml（真值 + 内联 secrets / filter.rules，gitignore） */
  configLocalFile: string;
  /** 本机层持久化目录（DEC-51：rundown 落这里；`.gitignore` 已整目录忽略） */
  dataDir: string;
  /**
   * 当日计划清单（REQ-15 / T-2.2 / DEC-51）。路径**只由这里派生**：
   * 上行的 `rundown.save` 载荷里没有路径字段，写盘目标无从由请求体指定（T-2b.2 的第一条约束）。
   */
  rundownFile: string;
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
    Pick<
      GatewayPaths,
      "configDir" | "configBaseFile" | "configLocalFile" | "dataDir" | "rundownFile"
    >
  > & {
    repoRoot?: string;
  } = {},
): GatewayPaths {
  const repoRoot = overrides.repoRoot ?? findRepoRoot();
  const configDir = overrides.configDir ?? join(repoRoot, "config");
  const dataDir = overrides.dataDir ?? join(repoRoot, "data");
  return {
    repoRoot,
    configDir,
    dataDir,
    configBaseFile: overrides.configBaseFile ?? join(configDir, CONFIG_BASE_FILE_NAME),
    configLocalFile: overrides.configLocalFile ?? join(configDir, CONFIG_LOCAL_FILE_NAME),
    rundownFile: overrides.rundownFile ?? join(dataDir, "rundown.local.json"),
  };
}

export type ReadReason = "missing" | "unreadable" | "invalid-yaml" | "invalid-json";

/** 装载失败原因码与 Go 的三枚 `paths.Reason*` 逐字同值（internal/paths/paths.go:144）。 */
export type JsonReadResult =
  | { ok: true; value: unknown }
  | {
      ok: false;
      reason: Extract<ReadReason, "missing" | "unreadable" | "invalid-json">;
      detail: string;
    };

/** 读 JSON：文件不存在是「未配置」，不是错误（REQ-27）。当日计划清单仍是 JSON 落盘。 */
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

export type YamlReadResult =
  | { ok: true; value: unknown }
  | {
      ok: false;
      reason: Extract<ReadReason, "missing" | "unreadable" | "invalid-yaml">;
      detail: string;
    };

/**
 * YAML 解析错误里可外显的那部分（REQ-34 / AC-A-53 同一条纪律）。
 *
 * `yaml` 包的 `prettifyError`（node_modules/yaml/dist/errors.js:22-57）会把**出错那一行的
 * 原文**连同 `^` 指示符拼进 `error.message`：先是 `Missing closing "quote at line 6, column 1:`，
 * 紧跟一个空行、该行原文、再一行 `^`。这份文件正是 `config/config.local.yaml` —— 凭据与内联名单都住在里面
 * （DEC-85 / DEC-95 / DEC-100），而它的 `detail` 有两条外显路径：启动期经 `Bootstrap.message`
 * 进 `/status`（`interfaces/http/http-face.ts` 的 config 块），运行期经 `hub.lastError.detail`
 * 进同一端点。
 * 直接把 message 当理由，等于让一次手滑的引号把本机凭据广播给环回端口的读端。
 *
 * 因此只取两件与正文无关的东西：`code`（解析器自枚举，如 `MISSING_CHAR`）与行列定位。
 * Go 侧同形制——`gopkg.in/yaml.v3` 的错误文本本来就是 `yaml: line 5: …`，不带源码摘录。
 * 运维要看完整描述时，用 `node -e "parse(require('fs').readFileSync(...))"` 在本地重放，
 * 不必把它搬进状态端点。
 */
export function yamlErrorBrief(error: unknown): string {
  const e = error as { code?: unknown; linePos?: { line?: number; col?: number }[] };
  const code = typeof e?.code === "string" && e.code.length > 0 ? e.code : "YAML_ERROR";
  const at = e?.linePos?.[0];
  const where =
    at && typeof at.line === "number" ? ` at line ${at.line}, column ${at.col ?? 0}` : "";
  return `YAML 语法错误（${code}）${where}`;
}

/**
 * 读 YAML：文件不存在是「未配置」，不是错误（REQ-27）。
 *
 * 空文件与纯注释文件解析成 `null` 而不是 `{}`——调用方必须把它当「缺省」而不是
 * 「一份顶掉模板的空对象」（Go 侧同一条纪律写在 bootstrap.go:114 的注释里）。
 */
export function readYamlFile(file: string): YamlReadResult {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "missing", detail: file };
    return { ok: false, reason: "unreadable", detail: `${file}: ${String(error)}` };
  }
  try {
    return { ok: true, value: parse(text) };
  } catch (error) {
    return { ok: false, reason: "invalid-yaml", detail: `${file}: ${yamlErrorBrief(error)}` };
  }
}

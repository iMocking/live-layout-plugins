/**
 * 本机层的写盘通道（DEC-51 / docs/03 T-2.2 + T-2b.2 / REQ-15 / REQ-17 / REQ-27）
 *
 * 网关此前**只有读盘**（`paths.ts` 的 `readJsonFile`、`runtime-config.ts` 的 `loadFilterList`），
 * `config.apply` 只改运行期有效值。本文件是第一条写通道，因此把 T-2b.2 的四条纪律一次性立住：
 *
 * 1. **路径不由请求体指定**：写目标只来自 `gatewayPaths()` 的派生字段（`dataDir` /
 *    `rundownFile`）与当前生效的 `filter.rules` 正文；上行的 `rundown.save` /
 *    `filter.append` 载荷里没有路径字段（DEC-51 第 1 / 3 项）。
 * 2. **临时文件 + 原子改名**：先写同目录的临时件，再 `renameSync` 替换目标 —— 强杀进程
 *    留下的要么是旧内容、要么是新内容，不会是半份 JSON（REQ-28 的「异常退出后恢复到上一次
 *    保存状态」）。
 * 3. **保留上一份可读副本**：替换前把目标**复制**（不是移动）到 `<名>.local.bak`。复制而不是
 *    移动，是为了让「副本已写成、改名前崩溃」这一窗口里目标仍可读。副本名保留 `.local.bak`
 *    词尾是为了命中 `.gitignore` 已有的那条规则（今天零命中），从而**不必新增忽略规则**。
 * 4. **失败是状态，不是异常**：本文件的函数一律返回带 `reasonCode` 的结果，永不抛（与
 *    `infrastructure/config/bootstrap.ts` / `application/session/hub.ts` 同一条不变量，REQ-27）。被拒时不碰目标文件，于是 `/status`
 *    的既有读数逐字段不变（DEC-51 第 5 项）。
 *
 * 载荷文本（清单条目、名单行）**绝不进 `detail`**：detail 会经 `hub.noteError` 落到
 * `/status` 的 `hub.lastError`，而 REQ-15 / REQ-34 把清单文本与昵称列为不外显的本机层内容。
 * 所有 detail 只报数值、字段名与错误码，且 `errShort()` 抹掉 Node 错误消息里的引号路径。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  RUNDOWN_TIME_HINT,
  type RundownItem,
  type RundownStatePayload,
  isRundownTime,
} from "@soforge/live-layout-shared/server";
import { Document, Scalar, YAMLMap, parseDocument } from "yaml";
import { FILTER_RULE_MAX_CHARS } from "../../domain/config/runtime-config.js";
import { yamlErrorBrief } from "../config/paths.js";

/** 下行 `rundown.state` 去掉原因码就是磁盘真相 */
export type RundownDoc = Omit<RundownStatePayload, "reasonCode">;

/* ------------------------------------------------------------------ *
 * 上界（**唯一来源**，DEC-51 第 6 项）
 *
 * 取值理由（回报里逐条给）：
 *   - `rundownMaxItems = 200`：一场 12 小时直播按 5 分钟一档是 144 条，200 留了 40% 余量；
 *     再大就不再是「当日流程清单」而是数据导出，界面上的虚拟化与 `/status` 的可读性都要另做
 *     设计，不属本棒范围。
 *   - `rundownTextMaxChars = 200`：单条三个文本字段各自的硬上限。备注写过头 200 字属「把清单
 *     当笔记用」，界面侧的换行与行高会失控。
 *   - `rundownMaxBytes = 64 * 1024`：`200 条 × (3 × 200 字符 × 3 字节)` 的上界是 360 KB，
 *     但真实条目远小于此；64 KB 让「超限」先由条目数与单字段长度两条更具体的码拦下，
 *     这一条只兜「整数万条」那种把网关内存吃掉的形状。
 *   - `filterLineMaxChars`：取 `domain/config/runtime-config.ts` 的 `FILTER_RULE_MAX_CHARS`（装载侧同一条
 *     规则）。写得进去却被装载侧静默跳过的行，比写不进去更难排障。
 *   - `filterRulesMaxBytes = 256 * 1024`：与网关单帧上限 `DEFAULT_MAX_PAYLOAD` 同量级；
 *     名单再大，逐行匹配发生在每条弹幕的渲染路径上，代价先于「装不下」出现。
 * ------------------------------------------------------------------ */
export const PERSIST_LIMITS = {
  rundownMaxItems: 200,
  rundownTextMaxChars: 200,
  rundownMaxBytes: 64 * 1024,
  filterLineMaxChars: FILTER_RULE_MAX_CHARS,
  filterRulesMaxBytes: 256 * 1024,
} as const;

/** 空清单的投影：文件不存在是「未使用」，不是错误（REQ-27 的同一条不变量） */
export function emptyRundownDoc(): RundownDoc {
  return { rev: 0, items: [], savedTs: null };
}

/* ------------------------------------------------------------------ *
 * 临时件 / 副本命名与原子写
 * ------------------------------------------------------------------ */

let tempSeq = 0;

/**
 * 副本名：**一律**带 `.local.` 词段。`<stem>.local.<ext>` 换成 `<stem>.local.bak`，
 * 其它名字退到 `<名>.local.bak`（保留原名，只追加词段）。
 * 两条都命中 `.gitignore` 已有的 `*.local.bak`（现仓零命中，正是为这份副本预留的位），
 * 所以不需要新增忽略规则（DEC-51 的边界）。退到裸 `<名>.bak` 的旧形制已被否掉：那种名字
 * 不在任何忽略规则里，一次写盘就可能把本机数据摆进 `git status`，被顺手提交。
 *
 * 幂等：副本名自己再进一次这道函数必须原样返回。上面那条替换会把 `.local.bak` 换成**同一字面**，
 * 于是 `local === base` 成立、落进追加分支，把 `x.local.bak` 写成 `x.local.bak.local.bak`——
 * 第二次备份就会改名而不是覆盖，副本数随写盘次数增长。判据用 `endsWith`，不用相等比较。
 * 副作用实测：目标本身就是副本名时 `backup === file`，`writeAtomic` 那次自拷贝在本机
 * （Windows / Node 24）是无损 no-op；仓内路径只出自 `gatewayPaths()`（`*.local.json` / `*.local.txt`），
 * 没有这种目标，所以不改写侧的副本语义。
 */
export function backupPathFor(file: string): string {
  const base = basename(file);
  if (base.endsWith(".local.bak")) return join(dirname(file), base);
  const local = base.replace(/\.local\.[A-Za-z0-9]{1,8}$/i, ".local.bak");
  return join(dirname(file), local === base ? `${base}.local.bak` : local);
}

/**
 * 临时件名：隐藏点开头 + 进程号 + 递增序 + 与目标同词尾（`*.local.json` / `*.local.txt`），
 * 于是崩溃留下的残迹同样落在既有忽略规则里。同进程内的递增序让并发调用不会互踩同一个临时件。
 */
function tempPathFor(file: string): string {
  const base = basename(file);
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(base)?.[1] ?? "bak";
  tempSeq += 1;
  return join(dirname(file), `.${process.pid}-${tempSeq}.writing.local.${ext}`);
}

/** Node 的错误消息会把绝对路径带在引号里；状态端点与日志都不该拿到它（AC-A-53 同一条道理） */
function errShort(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code ?? "error";
  const message = String((error as Error).message ?? error).replace(/'[^']*'/g, "'…'");
  return `${code}: ${message}`;
}

export type AtomicWriteResult =
  | { ok: true; bytes: number; backup: string | null }
  | {
      ok: false;
      reasonCode: "dir-unavailable" | "backup-failed" | "write-failed" | "replace-failed";
      detail: string;
    };

/**
 * 临时文件 + 原子改名 + 上一份可读副本。目标所在的 `data/` 可能尚未存在（首次保存），
 * 因此 `mkdirSync(recursive)` 属于正常路径而不是兜底。任何一步失败都不动目标文件。
 */
export function writeAtomic(file: string, text: string): AtomicWriteResult {
  const dir = dirname(file);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { ok: false, reasonCode: "dir-unavailable", detail: errShort(error) };
  }
  const tmp = tempPathFor(file);
  try {
    writeFileSync(tmp, text, "utf8");
  } catch (error) {
    removeQuiet(tmp);
    return { ok: false, reasonCode: "write-failed", detail: errShort(error) };
  }
  let backup: string | null = null;
  if (existsSync(file)) {
    backup = backupPathFor(file);
    try {
      copyFileSync(file, backup);
    } catch (error) {
      // 副本没留下就不替换目标：宁可这次保存不生效，也不做一次不可回退的覆盖（T-2b.2）
      removeQuiet(tmp);
      return { ok: false, reasonCode: "backup-failed", detail: errShort(error) };
    }
  }
  try {
    renameSync(tmp, file);
  } catch (error) {
    removeQuiet(tmp);
    return { ok: false, reasonCode: "replace-failed", detail: errShort(error) };
  }
  return { ok: true, bytes: Buffer.byteLength(text, "utf8"), backup };
}

function removeQuiet(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* 临时件没写成就没什么可收拾的；残迹被忽略规则盖住，不算失败 */
  }
}

/* ------------------------------------------------------------------ *
 * 当日计划（rundown）
 * ------------------------------------------------------------------ */

/** 条目形状与上界判定（读盘与入站共用一份规则，避免「写得进但读回被丢」） */
/** 整表载荷本身不合法时给的码（是 `RundownRefusal` 的子集） */
type ItemsRefusal = "items-shape" | "too-many-items" | "item-shape" | "time-format";

function normalizeItems(
  raw: unknown,
): { ok: true; items: RundownItem[] } | { ok: false; reasonCode: ItemsRefusal; detail: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, reasonCode: "items-shape", detail: `items 不是数组（收到 ${typeof raw}）` };
  }
  if (raw.length > PERSIST_LIMITS.rundownMaxItems) {
    return {
      ok: false,
      reasonCode: "too-many-items",
      detail: `条目 ${raw.length} 条，上限 ${PERSIST_LIMITS.rundownMaxItems} 条`,
    };
  }
  const max = PERSIST_LIMITS.rundownTextMaxChars;
  const items: RundownItem[] = [];
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, reasonCode: "item-shape", detail: `第 ${index + 1} 条不是对象` };
    }
    const src = entry as Record<string, unknown>;
    const bad = (field: string) => ({
      ok: false as const,
      reasonCode: "item-shape" as const,
      detail: `第 ${index + 1} 条的 ${field} 不是 1–${max} 字符的字符串`,
    });
    const time = src.time;
    if (typeof time !== "string" || time.trim().length === 0 || time.length > max)
      return bad("time");
    // REQ-15 的「按当前时间高亮进行中」要求 time 能与当前时间比对：整帧拒、给独立原因码，
    // 既不静默丢那条（等于悄悄改掉操作者的当日计划），也不就地补零（把 7:30 猜成 07:30）
    if (!isRundownTime(time.trim())) {
      return {
        ok: false,
        reasonCode: "time-format",
        detail: `第 ${index + 1} 条：${RUNDOWN_TIME_HINT}`,
      };
    }
    const title = src.title;
    if (typeof title !== "string" || title.trim().length === 0 || title.length > max) {
      return bad("title");
    }
    const note = src.note;
    if (note !== undefined && note !== null && (typeof note !== "string" || note.length > max)) {
      return bad("note");
    }
    const done = src.done;
    if (done !== undefined && typeof done !== "boolean") return bad("done");
    items.push({
      time: time.trim(),
      title: title.trim(),
      note: typeof note === "string" ? note : "",
      done: done === true,
    });
  }
  return { ok: true, items };
}

/** 整份文档的序列化（键序固定，读回与 diff 都稳定） */
function renderRundownDoc(doc: RundownDoc): string {
  return `${JSON.stringify({ rev: doc.rev, savedTs: doc.savedTs, items: doc.items }, null, 2)}\n`;
}

export interface RundownReadResult {
  doc: RundownDoc;
  /** 非 null = 文件在盘但按契约不可用（缺文件不算，那是「未使用」态） */
  invalid: string | null;
}

/**
 * 读清单文件：不存在 / 坏 JSON / 形状不合 / 超上界，一律退到空文档并给一个 `invalid` 码。
 * 退到空文档而不是抛错，是让「手改坏了文件」表现为「清单暂时为空 + 一次可覆写的保存」，
 * 不是让网关起不来（REQ-27）。原文件不会被删除；下一次成功保存会先把它复制成 `.local.bak`。
 */
export function readRundownDoc(file: string): RundownReadResult {
  let text: string;
  try {
    if (!existsSync(file)) return { doc: emptyRundownDoc(), invalid: null };
    text = readFileSync(file, "utf8");
  } catch (error) {
    return { doc: emptyRundownDoc(), invalid: `read-failed: ${errShort(error)}` };
  }
  if (Buffer.byteLength(text, "utf8") > PERSIST_LIMITS.rundownMaxBytes) {
    return {
      doc: emptyRundownDoc(),
      invalid: `doc-too-large: 文件 ${Buffer.byteLength(text, "utf8")} 字节，上限 ${PERSIST_LIMITS.rundownMaxBytes}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 只给码，不给 `error.message`：Node 的 JSON 语法错误消息会带上出错处附近的**原文片段**，
    // 而这份文件的内容是本机层正文（环节名 / 备注），不该经 lastError 落到状态端点
    return { doc: emptyRundownDoc(), invalid: "invalid-json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { doc: emptyRundownDoc(), invalid: "doc-shape: 顶层不是对象" };
  }
  const doc = parsed as Record<string, unknown>;
  const rev = doc.rev;
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 0) {
    return { doc: emptyRundownDoc(), invalid: "doc-shape: rev 不是非负整数" };
  }
  const normalized = normalizeItems(doc.items);
  if (!normalized.ok) return { doc: emptyRundownDoc(), invalid: normalized.reasonCode };
  const savedTs = doc.savedTs;
  if (savedTs !== null && (typeof savedTs !== "number" || !Number.isFinite(savedTs))) {
    return { doc: emptyRundownDoc(), invalid: "doc-shape: savedTs 不是有限数或 null" };
  }
  return {
    doc: { rev, items: normalized.items, savedTs: typeof savedTs === "number" ? savedTs : null },
    invalid: null,
  };
}

export type RundownRefusal =
  | "rev-shape"
  | "items-shape"
  | "item-shape"
  | "time-format"
  | "too-many-items"
  | "doc-too-large"
  | "rev-conflict"
  | "dir-unavailable"
  | "backup-failed"
  | "write-failed"
  | "replace-failed";

export type RundownSaveResult =
  | { ok: true; doc: RundownDoc; bytes: number; backup: string | null }
  | { ok: false; reasonCode: RundownRefusal; detail: string; doc: RundownDoc };

/**
 * 整表替换 + `rev` 乐观并发（DEC-51 第 2 项）。
 *
 * 磁盘是唯一真相：每次保存都重读文件算当前 `rev`，于是运维在界面外手改文件也不会被静默覆盖 ——
 * `rev` 不符就是**被拒**并回一份权威文档（调用方据此单播 `rundown.state`）。
 * 成功时的新文档 `rev` 递增、`savedTs` 取注入时钟；失败时一个字节都不写。
 */
export function saveRundown(
  file: string,
  payload: { rev: unknown; items: unknown },
  now: () => number = () => Date.now(),
): RundownSaveResult {
  const current = readRundownDoc(file);
  const base = current.doc;
  const rev = payload.rev;
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 0) {
    return {
      ok: false,
      reasonCode: "rev-shape",
      detail: `rev 必须是非负整数（收到 ${typeof rev === "number" ? String(rev) : typeof rev}）`,
      doc: base,
    };
  }
  const normalized = normalizeItems(payload.items);
  if (!normalized.ok)
    return { ok: false, reasonCode: normalized.reasonCode, detail: normalized.detail, doc: base };
  if (rev !== base.rev) {
    return {
      ok: false,
      reasonCode: "rev-conflict",
      detail: `请求 rev=${rev}，在盘 rev=${base.rev}（清单已被别的连接或手改推进）`,
      doc: base,
    };
  }
  const doc: RundownDoc = { rev: base.rev + 1, items: normalized.items, savedTs: now() };
  const text = renderRundownDoc(doc);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > PERSIST_LIMITS.rundownMaxBytes) {
    return {
      ok: false,
      reasonCode: "doc-too-large",
      detail: `整表 ${bytes} 字节，上限 ${PERSIST_LIMITS.rundownMaxBytes}`,
      doc: base,
    };
  }
  const wrote = writeAtomic(file, text);
  if (!wrote.ok)
    return { ok: false, reasonCode: wrote.reasonCode, detail: wrote.detail, doc: base };
  return { ok: true, doc, bytes: wrote.bytes, backup: wrote.backup };
}

/* ------------------------------------------------------------------ *
 * 名单追加（DEC-51 第 3 项）
 * ------------------------------------------------------------------ */

/** 与 `parseFilterList()` 同一类禁字符（制表符按既有装载放行） */
const FILTER_LINE_FORBIDDEN = /[\x00-\x08\x0B\x0C\x0E-\x1F]/;

export type FilterAppendRefusal =
  | "line-shape"
  | "line-chars"
  | "line-empty"
  | "line-too-long"
  | "rules-too-large"
  // 写盘侧（config.local.yaml 就地改写）：读不到/解析不了现有覆盖层
  | "read-failed"
  // 其余四枚沿用 writeAtomic 的原因码
  | "dir-unavailable"
  | "backup-failed"
  | "write-failed"
  | "replace-failed";

export type FilterAppendPlan =
  | { ok: true; line: string; nextRules: string; bytes: number }
  | { ok: false; reasonCode: FilterAppendRefusal; detail: string };

/**
 * `filter.append` 的入站判定（DEC-85 内联形制）：只算出「追加后的正文」，不碰盘。
 *
 * 退役前的这一枚叫 `appendFilterLine(path, raw, {configDir})`，直接写名单文件；DEC-85 把名单
 * 内联进 config.local.yaml 之后，写盘目标不再是「一个可由路径指定的文件」，于是拆成两半：
 * 这里只做纯判定（与 Go `persist.PlanFilterAppend` 同源，逐条同序），落盘交给调用方走
 * **本机覆盖配置的 YAML 就地改写**（保留其它键、键序与注释）。
 * 路径限域随之退役：没有路径输入面了。
 *
 * 拒绝只报数值（长度 / 字节），永不回显行内容 —— 行内容就是弹幕关键词，常常是观众昵称（REQ-34）。
 */
export function planFilterAppend(effectiveRules: string, raw: unknown): FilterAppendPlan {
  if (typeof raw !== "string") {
    return { ok: false, reasonCode: "line-shape", detail: `line 不是字符串（收到 ${typeof raw}）` };
  }
  // 换行要先于其它判定：一行里塞 `\n` 等于让一次追加写进两条规则，绕过单条上界
  if (/[\r\n]/.test(raw) || FILTER_LINE_FORBIDDEN.test(raw)) {
    return { ok: false, reasonCode: "line-chars", detail: "行内含换行或控制字符" };
  }
  const line = raw.trim();
  if (line.length === 0) return { ok: false, reasonCode: "line-empty", detail: "整行空白" };
  if (line.length > PERSIST_LIMITS.filterLineMaxChars) {
    return {
      ok: false,
      reasonCode: "line-too-long",
      detail: `行长 ${line.length} 字符，上限 ${PERSIST_LIMITS.filterLineMaxChars}`,
    };
  }
  let next = effectiveRules;
  if (next !== "" && !next.endsWith("\n")) next += "\n";
  next += `${line}\n`;
  const bytes = Buffer.byteLength(next, "utf8");
  if (bytes > PERSIST_LIMITS.filterRulesMaxBytes) {
    return {
      ok: false,
      reasonCode: "rules-too-large",
      detail: `追加后 ${bytes} 字节，上限 ${PERSIST_LIMITS.filterRulesMaxBytes}`,
    };
  }
  return { ok: true, line, nextRules: next, bytes };
}

/* ------------------------------------------------------------------ *
 * 本机覆盖配置的 YAML 就地改写（DEC-85 / DEC-88 / DEC-95 / DEC-108）
 *
 * 现役载体 Go 用 `yaml.Node` 手改 Content 数组（internal/transport/theme_yaml.go），
 * 为的是「只改目标键、其余覆盖键与 secrets 原样保留、尽量多留注释」。这里用 `yaml` 包的
 * Document API 达到同一效果：`parseDocument` 把注释挂在节点上，`setIn` 只动目标路径，
 * 未被触碰的键不会被重排也不会被重新格式化。
 *
 * 三条纪律：
 *  ① 文件不存在时才新造文档，且新造的**只**含目标键（Go 的 `newLocalConfigDocFor*` 同形制）——
 *     绝不把合并后的整份配置写回本机覆盖层，那会让入库模板的每次改动都被本机层钉死；
 *  ② 名单正文一律编成字面块标量（`|`）：它恒以换行收尾，折行串会把它压成一行；
 *  ③ 落盘走 `writeAtomic`（自带 `.bak`），失败只报原因码与短句，不回显配置正文；
 *  ④ `doc.toString()` 输出 LF，因此一次就地改写会把既有 CRLF 的覆盖层统一成 LF。
 *     解析侧两种换行都接受，值语义不变，代价只是 `git diff --numstat` 看不见（该文件本就 gitignore）。
 * ------------------------------------------------------------------ */

/** 多行名单正文的字面块标量（Go 的 `literalStringNode` 同形制） */
function literalScalar(text: string): Scalar {
  const node = new Scalar(text);
  node.type = "BLOCK_LITERAL";
  return node;
}

export type LocalYamlStage =
  | { ok: true; text: string; created: boolean; value: Record<string, unknown> }
  | { ok: false; reasonCode: FilterAppendRefusal; detail: string };

export type LocalYamlWrite =
  | { ok: true; bytes: number; backup: string | null; created: boolean }
  | { ok: false; reasonCode: FilterAppendRefusal; detail: string };

/**
 * 把旧节点上的注释搬到替身节点。
 *
 * Go 在 `setYAMLFilterRules` / `setYAMLTheme` 里逐条拷 `HeadComment` / `LineComment` /
 * `FootComment`，因为手改 Content 数组时旧节点是自己摘下来的；`yaml` 包的 `setIn` 直接换新节点，
 * 不拷就会让「运维在 `rules:` 那行手写的说明」在下一次追加时消失。
 */
function carryComments(old: unknown, next: Scalar): void {
  if (!(old instanceof Scalar)) return;
  if (!next.commentBefore) next.commentBefore = old.commentBefore;
  if (!next.comment) next.comment = old.comment;
}

/**
 * 就地改本机覆盖配置（`config/config.local.yaml`）里的 `path` 一处，其余键、secrets 与注释保留，
 * 但**不落盘**：返回「待写文本 + 改写后的解析值」，调用方据此先把合并后的整份配置送去校验，
 * 通过再写 —— Go 的 `AppendFilterLine` / `SaveTheme` 都是这个次序（先验证再落盘），
 * 否则一次写坏的本机覆盖会让下次启动直接进 `invalid`。
 *
 * 「写哪几枚键」属于业务，不属于持久化层：文件不存在时新造的那一份只含这一枚键，
 * 绝不把合并后的整份配置写回本机覆盖层（那会让入库模板的每次改动都被本机层钉死）。
 */
export function stageLocalYamlPatch(
  file: string,
  path: (string | number)[],
  value: unknown,
  opts: { literal?: boolean; headComment?: string } = {},
): LocalYamlStage {
  let doc: Document;
  let created = false;
  try {
    if (existsSync(file)) {
      const parsed = parseDocument(readFileSync(file, "utf8"), { keepSourceTokens: false });
      if (parsed.errors.length > 0) {
        // 只给 code + 行列，不给 message 原文：后者带的是**出错那行的正文**（见 yamlErrorBrief）。
        return {
          ok: false,
          reasonCode: "read-failed",
          detail: yamlErrorBrief(parsed.errors[0]),
        };
      }
      doc = parsed;
      // 空文件 / 纯注释文件解析成 contents === null：补一个空映射再写目标键。
      // 必须是**带 schema 的** YAMLMap：`Collection.setIn` 只在 `node === undefined && this.schema`
      // 时才替中间层造映射（node_modules/yaml/dist/nodes/Collection.js:141），裸 new 出来的
      // 空 map 没有 schema，`["filter","rules"]` 这种两级路径会抛「Expected YAML collection at filter」。
      if (doc.contents === null) doc.contents = new YAMLMap(doc.schema);
    } else {
      doc = new Document(undefined);
      doc.contents = new YAMLMap(doc.schema);
      created = true;
    }
  } catch (error) {
    return { ok: false, reasonCode: "read-failed", detail: errShort(error) };
  }
  if (!(doc.contents instanceof YAMLMap)) {
    return { ok: false, reasonCode: "read-failed", detail: "根节点不是映射" };
  }
  const next = opts.literal && typeof value === "string" ? literalScalar(value) : undefined;
  try {
    const prev = doc.getIn(path, true);
    if (next && prev instanceof Scalar) carryComments(prev, next);
    doc.setIn(path, next ?? value);
  } catch (error) {
    return { ok: false, reasonCode: "write-failed", detail: errShort(error) };
  }
  let text = String(doc.toString());
  if (created && opts.headComment) {
    text = "# " + opts.headComment + "\n" + text;
  }
  const parsedBack = doc.toJS();
  if (typeof parsedBack !== "object" || parsedBack === null || Array.isArray(parsedBack)) {
    return { ok: false, reasonCode: "read-failed", detail: "改写后的根节点不是映射" };
  }
  return { ok: true, text, created, value: parsedBack as Record<string, unknown> };
}

/** 暂存 + 直接落盘（不做合并校验；要「先验证再写」的通道用 `stageLocalYamlPatch`） */
export function setLocalYamlPath(
  file: string,
  path: (string | number)[],
  value: unknown,
  opts: { literal?: boolean; headComment?: string } = {},
): LocalYamlWrite {
  const staged = stageLocalYamlPatch(file, path, value, opts);
  if (!staged.ok) return staged;
  const wrote = writeAtomic(file, staged.text);
  return wrote.ok
    ? { ok: true, bytes: wrote.bytes, backup: wrote.backup, created: staged.created }
    : { ok: false, reasonCode: wrote.reasonCode, detail: wrote.detail };
}

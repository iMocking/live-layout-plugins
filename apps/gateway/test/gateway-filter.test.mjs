/**
 * 不上屏名单面（docs/03 T-1.4 / REQ-17 / DEC-51 / DEC-85 / DEC-108）
 *
 * 退役前的这一份钉的是「名单文件路径的 realpath 限域」（REQ-46 / DEC-37 / AC-A-53）：
 * 名单正文在 `config/danmaku-filter.local.txt`，`config.apply` 能指定读取路径，所以要挡住
 * `../` 逃逸与「锚点是链」那一类目录穿越——否则 `/status` 的 filter 块会变成本机文件存在性 oracle。
 * DEC-85 把正文内联进 `config/config.local.yaml` 的 `filter.rules` 之后，**读取路径这个输入面
 * 不存在了**：正文来自已装载好的配置对象，`confineFilterPath` 连同那批链夹具一起删除。
 * 这里改钉现役的三条不变量：正文的行判定语义、追加计划的纯判定形制、回执永不外显名单原文。
 *
 * 与 Go 侧同源：`internal/runtimecfg/filterlist_test.go`（装载）与
 * `internal/persist/persist_test.go` 的 PlanFilterAppend 四组（追加）。
 * detail 文案按**逐字**断言，不是前缀或包含——状态端点与回执文案是运维对着看的，
 * 改一个字就该红一次（两侧同改时另说）。
 *
 * 防空转的写法：拒绝臂一律同时断 `reasonCode` 与 `detail`，并额外断 detail 里既没有名单原文
 * 也没有被拒的行内容（REQ-34）——只断 code 会让「文案泄了观众昵称」这类缺陷静默通过。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { OVERLAY_CONFIG_FIELDS } from "@soforge/live-layout-shared/server";
import {
  FILTER_RULE_MAX_CHARS,
  PERSIST_LIMITS,
  loadFilterList,
  parseFilterList,
  planFilterAppend,
} from "../../../dist/gateway-node/index.js";

/**
 * 注入时钟的读数（写成幂而不是十进制，避开裸长数字字面量，与 Go 的 `fixtureLoadedTs` 同形制）。
 */
const FIXTURE_LOADED_TS = 1e6;
const FIXED_NOW = () => FIXTURE_LOADED_TS;

const NICK_A = "甲昵称";
const NICK_B = "乙昵称";
/** 名单原文里出现过的字样，后面每条拒绝回执都要证明它没被回显出去 */
const SECRET_TERM = "观众昵称绝不外显";

/**
 * 复刻网关 `/status` 与 `filter.append` 回执里的 filter 块（三处内联同一形状，拆层后落在
 * `interfaces/http/http-face.ts` 一处、`application/gateway/gateway-services.ts` 两处）。
 * 只用于把「六键固定、名单原文与文件路径都不列」钉住——Go 侧 `statusFilterView` 同做法。
 */
const filterStatusView = (loaded) => ({
  exists: loaded.exists,
  rules: loaded.terms.length,
  skipped: loaded.parseErrors.length,
  parseErrors: loaded.parseErrors.map((e) => ({ line: e.line, reason: e.reason })),
  loadedTs: loaded.loadedTs,
  detail: loaded.detail,
});

/* ------------------------------------------------------------------ *
 * parseFilterList：行判定
 * ------------------------------------------------------------------ */

test("行判定：CRLF 与 LF 混排、注释与空行容忍、坏行只记行号与原因（行号从 firstLine 起算）", () => {
  const tooLong = "哈".repeat(FILTER_RULE_MAX_CHARS + 1);
  // 分片只吃掉紧邻换行的那个回车：\r\n 与 \n 混排时行号仍连续
  const parsed = parseFilterList(
    "# 注释行\r\n\n  \n" + `${NICK_A}\r\n${NICK_B}\n带\x01控制符\n${tooLong}\n带\t制表符\n`,
    3,
  );
  assert.equal(parsed.terms.join("|"), `${NICK_A}|${NICK_B}|带\t制表符`);
  assert.equal(parsed.parseErrors.length, 2, JSON.stringify(parsed.parseErrors));
  assert.deepEqual(parsed.parseErrors[0], { line: 8, reason: "含控制字符" });
  assert.deepEqual(parsed.parseErrors[1], {
    line: 9,
    reason: `单条规则超过 ${FILTER_RULE_MAX_CHARS} 字符`,
  });
  // 空行与注释也计行数（尾随换行算一行），所以 8 个换行 = 9 行
  assert.equal(parsed.lines, 9);
  // 线上形制：键序固定 line/reason，追加进回执时不会漂成 reason/line
  assert.equal(
    parsed.parseErrors.map((e) => JSON.stringify(Object.keys(e).join(","))).join("|"),
    '"line,reason"|"line,reason"',
  );
});

test("长度上限按 UTF-16 码元计：中日韩一字一米、代理对一字两米", () => {
  const cjkAt = "囍".repeat(FILTER_RULE_MAX_CHARS); // 120 码元 = 360 字节：必须放行
  const cjkOver = "囍".repeat(FILTER_RULE_MAX_CHARS + 1);
  const emojiAt = "\u{1F642}".repeat(FILTER_RULE_MAX_CHARS / 2); // 60 枚代理对 = 120 码元
  const emojiOver = "\u{1F642}".repeat(FILTER_RULE_MAX_CHARS / 2 + 1);
  // 夹具自证：口径不对的话下面的断言是空的
  assert.equal(cjkAt.length, FILTER_RULE_MAX_CHARS);
  assert.equal(emojiAt.length, FILTER_RULE_MAX_CHARS);
  assert.equal(emojiOver.length, FILTER_RULE_MAX_CHARS + 2);
  assert.equal(Buffer.byteLength(cjkAt, "utf8"), FILTER_RULE_MAX_CHARS * 3);

  const parsed = parseFilterList(`${cjkAt}\n${cjkOver}\n${emojiAt}\n${emojiOver}`, 1);
  assert.equal(parsed.terms.length, 2, JSON.stringify(parsed.terms));
  assert.deepEqual(parsed.terms, [cjkAt, emojiAt]);
  assert.deepEqual(
    parsed.parseErrors.map((e) => e.line),
    [2, 4],
  );
});

test("边界：空文本算一行、firstLine 缺省从 1 起、首尾空白裁掉、制表与回车不算控制符", () => {
  const empty = parseFilterList("", 1);
  assert.equal(empty.lines, 1);
  assert.deepEqual(empty.terms, []);
  assert.deepEqual(empty.parseErrors, []);

  const fromDefault = parseFilterList("规则一");
  assert.deepEqual(fromDefault.terms, ["规则一"]);
  assert.deepEqual(fromDefault.parseErrors, []);
  assert.equal(fromDefault.parseErrors.length, 0, "默认行号下不该有坏行");

  const trimmed = parseFilterList("   昵称   \n#  注释带空格  ", 1);
  assert.deepEqual(trimmed.terms, ["昵称"]);

  assert.deepEqual(parseFilterList("a\tb\rc", 1).parseErrors, [], "制表符 / 回车不该被判控制字符");
  assert.equal(parseFilterList("a\x0Bb", 1).parseErrors.length, 1, "垂直制表符该被判控制字符");
});

/* ------------------------------------------------------------------ *
 * loadFilterList：正文语义
 * ------------------------------------------------------------------ */

test("装载：坏行只跳行、不作废整份名单，detail 文案与行数逐字对齐", () => {
  const loaded = loadFilterList(
    `# 名单\n${NICK_A}\n${NICK_B}\n带\x01的行\n\n    \n  # 缩进注释\n`,
    {
      now: FIXED_NOW,
    },
  );
  assert.equal(loaded.exists, true, "正文非空应是 exists");
  assert.deepEqual(loaded.terms, [NICK_A, NICK_B]);
  assert.equal(loaded.parseErrors.length, 1);
  assert.equal(loaded.parseErrors[0].line, 4, "行号按正文起算");
  assert.equal(loaded.detail, "已载入 2 条规则；1 行被跳过");
  assert.equal(loaded.loadedTs, FIXTURE_LOADED_TS, "时钟没注入");
  assert.equal(loaded.lines, 8);

  const clean = loadFilterList(`${NICK_A}\r\n${NICK_B}`);
  assert.equal(clean.detail, "已载入 2 条规则", "无跳过时不带「行被跳过」尾巴");
  assert.equal(clean.exists, true);

  // 只有注释 / 空白：trim 后非空 ⇒ exists，规则 0 条，无跳过
  const comments = loadFilterList("# 只有注释\n", { now: FIXED_NOW });
  assert.equal(comments.exists, true);
  assert.deepEqual(comments.terms, []);
  assert.equal(comments.detail, "已载入 0 条规则");
});

test("空正文是「无名单」状态而不是错误；状态块六键固定、不带原文与路径", () => {
  for (const rules of ["", "   \n\t\n"]) {
    const empty = loadFilterList(rules);
    assert.equal(empty.exists, false, `rules=${JSON.stringify(rules)} 应为无名单`);
    assert.equal(empty.detail, "无名单：按「无名单」运行");
    assert.deepEqual(empty.terms, []);
    assert.deepEqual(empty.parseErrors, []);
    assert.equal(empty.lines, 0);
    assert.equal(empty.loadedTs > 0, true, "未注入时钟时要落本机时间（回执的 loadedTs 不能是 0）");
  }

  const view = filterStatusView(loadFilterList(""));
  assert.equal(
    Object.keys(view).join(","),
    "exists,rules,skipped,parseErrors,loadedTs,detail",
    "键序不符（顺序比对，不是集合比对）",
  );
  for (const key of ["refused", "reason", "terms", "path", "rulesText"]) {
    assert.equal(key in view, false, `状态端点不该出现 ${JSON.stringify(key)} 键`);
  }
  const encoded = JSON.stringify(view);
  assert.equal(encoded.includes("/"), false, "状态视图不得带任何路径");
  assert.equal(encoded.includes(".txt"), false);
  assert.equal(encoded.includes("config"), false);
  assert.equal(encoded.includes(NICK_A), false);
});

/* ------------------------------------------------------------------ *
 * planFilterAppend：入站纯判定
 * ------------------------------------------------------------------ */

test("追加拒绝：形制 / 字符 / 空行 / 超长逐一点名，detail 逐字且不回显正文", () => {
  const arms = [
    ["数字", 7, "line-shape", "line 不是字符串（收到 number）"],
    ["null", null, "line-shape", "line 不是字符串（收到 object）"],
    ["缺失", undefined, "line-shape", "line 不是字符串（收到 undefined）"],
    ["对象", {}, "line-shape", "line 不是字符串（收到 object）"],
    ["数组", [], "line-shape", "line 不是字符串（收到 object）"],
    // 换行 / 控制字符先于空白与长度判定：换行单独一行既不空白也不超长
    ["含换行", "甲\n乙", "line-chars", "行内含换行或控制字符"],
    ["含回车", "甲\r乙", "line-chars", "行内含换行或控制字符"],
    ["只有换行", "\n", "line-chars", "行内含换行或控制字符"],
    ["NUL", "甲\x00乙", "line-chars", "行内含换行或控制字符"],
    ["ESC", "甲\x1B[0m", "line-chars", "行内含换行或控制字符"],
    ["垂直制表", "甲\x0B乙", "line-chars", "行内含换行或控制字符"],
    ["整行空白", "   ", "line-empty", "整行空白"],
    ["只有制表符", "\t", "line-empty", "整行空白"],
    [
      "超长",
      "密".repeat(PERSIST_LIMITS.filterLineMaxChars + 1),
      "line-too-long",
      `行长 ${PERSIST_LIMITS.filterLineMaxChars + 1} 字符，上限 ${PERSIST_LIMITS.filterLineMaxChars}`,
    ],
    [
      "emoji 按码元计",
      "\u{1F600}".repeat(PERSIST_LIMITS.filterLineMaxChars / 2 + 1),
      "line-too-long",
      `行长 ${PERSIST_LIMITS.filterLineMaxChars + 2} 字符，上限 ${PERSIST_LIMITS.filterLineMaxChars}`,
    ],
  ];
  for (const [name, raw, code, detail] of arms) {
    const got = planFilterAppend(`${SECRET_TERM}\n`, raw);
    assert.equal(got.ok, false, `${name} 竟被放行`);
    assert.equal(got.reasonCode, code, `${name} 原因码不符`);
    assert.equal(got.detail, detail, `${name} detail 不符`);
    assert.equal(got.nextRules, undefined, "被拒的计划不得带出规则正文");
    assert.equal(got.detail.includes(SECRET_TERM), false, "detail 回显了名单原文");
    assert.equal(got.detail.includes("甲"), false, "detail 回显了被拒的行内容");
  }
});

test("追加放行：制表符按既有装载放行、DEL 不在禁字符集里、刚好上限算放行", () => {
  for (const line of ["带\t制表", "带\x7f删除符"]) {
    const got = planFilterAppend("", line);
    assert.equal(got.ok, true, `${JSON.stringify(line)} 应放行：${JSON.stringify(got)}`);
    assert.equal(got.nextRules, `${line}\n`);
  }
  const at = "字".repeat(PERSIST_LIMITS.filterLineMaxChars);
  const got = planFilterAppend("", at);
  assert.equal(got.ok, true, `刚好 ${PERSIST_LIMITS.filterLineMaxChars} 字符应放行`);
  assert.equal(got.line, at);
});

test("追加物化的是「当前生效正文」整体，不是只写新行（深合并是整体替换）", () => {
  const first = planFilterAppend("", "  关键词  ");
  assert.equal(first.ok, true);
  assert.equal(first.line, "关键词", "入站行要先裁首尾空白");
  assert.equal(first.nextRules, "关键词\n");
  assert.equal(first.bytes, Buffer.byteLength("关键词\n", "utf8"), "字节数按 UTF-8 计");

  // 旧规则不带换行收尾：补一个分隔符再追加
  const second = planFilterAppend("关键词", "第二条");
  assert.equal(second.nextRules, "关键词\n第二条\n");
  // 旧规则已带换行收尾：不重复补分隔符
  const third = planFilterAppend("关键词\n第二条\n", "第三条");
  assert.equal(third.nextRules, "关键词\n第二条\n第三条\n");
  // 生效规则里的注释与空行原样物化：写回本机覆盖层后装载结果必须不变
  const fourth = planFilterAppend("# 注释\n\n旧规则", "新规则");
  assert.equal(fourth.nextRules, "# 注释\n\n旧规则\n新规则\n");
  assert.equal(fourth.bytes, Buffer.byteLength(fourth.nextRules, "utf8"));
});

test("整份正文的字节闸：刚好上限放行、超一字节落 rules-too-large", () => {
  const line = "ab";
  const limit = PERSIST_LIMITS.filterRulesMaxBytes;
  const insideBase = `${"x".repeat(limit - Buffer.byteLength(line, "utf8") - 2)}\n`;
  const inside = planFilterAppend(insideBase, line);
  assert.equal(inside.ok, true, `追加后刚好上限应放行：${JSON.stringify(inside)}`);
  assert.equal(inside.bytes, limit);

  const outBase = `${"x".repeat(limit - Buffer.byteLength(line, "utf8") - 1)}\n`;
  const blocked = planFilterAppend(outBase, line);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reasonCode, "rules-too-large");
  assert.equal(blocked.detail, `追加后 ${limit + 1} 字节，上限 ${limit}`);
  assert.equal(blocked.nextRules, undefined);
});

/* ------------------------------------------------------------------ *
 * 上限的单一来源（DEC-51 第 1 项 / DEC-108 两侧同改）
 * ------------------------------------------------------------------ */

test("上限只有一个定义点：装载侧、追加侧与契约字段表读的是同一个数", () => {
  assert.equal(
    PERSIST_LIMITS.filterLineMaxChars,
    FILTER_RULE_MAX_CHARS,
    "两处各写一份会让「写得进去但装载时被静默丢掉」成为可能",
  );
  const filter = OVERLAY_CONFIG_FIELDS.filter;
  assert.equal(filter.kind, "object");
  assert.deepEqual(Object.keys(filter.fields), ["rules"], "filter 只剩 rules 一枚键（DEC-85）");
  assert.equal(filter.fields.rules.kind, "string");
  assert.equal(
    filter.fields.rules.doc.includes(String(FILTER_RULE_MAX_CHARS)),
    true,
    "字段表文档里的字符数与装载侧脱钩了",
  );
  assert.equal(
    filter.fields.rules.doc.includes("config.local.yaml"),
    true,
    "字段表文档没说明正文落点",
  );
});

test("总闸：被拒回执的 detail 里不得出现载荷正文（REQ-15 / REQ-34）", () => {
  const lineLimit = PERSIST_LIMITS.filterLineMaxChars;
  // 让整行只由正文重复构成：一旦 detail 回显行内容，这里必然命中
  const longLine = SECRET_TERM.repeat(Math.floor(lineLimit / SECRET_TERM.length) + 1);
  const tooLong = planFilterAppend("", longLine);
  assert.equal(tooLong.reasonCode, "line-too-long", JSON.stringify(tooLong));
  assert.equal(tooLong.detail.includes(SECRET_TERM), false, tooLong.detail);
  assert.equal(tooLong.detail.includes("观众"), false, tooLong.detail);

  const blank = planFilterAppend("", " ".repeat(lineLimit + 1));
  assert.equal(blank.reasonCode, "line-empty", JSON.stringify(blank));
  assert.equal(blank.detail.includes(" ", 0), false, "整行空白也不该把空白串回显出去");
});

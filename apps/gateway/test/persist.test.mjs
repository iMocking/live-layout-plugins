/**
 * DEC-51 第一棒 —— 网关的**第一条写盘通道**（apps/gateway/src/infrastructure/persistence/persist.ts，DEC-109 前在 src 根）
 *
 * 改前 `apps/gateway/src` 里 `writeFile` 命中 0：网关只读盘。本棒把当日计划与不上屏名单
 * 接上磁盘，于是 T-2b.2 定的四条纪律第一次有了被测对象，本文件逐条锁死：
 *   1. **路径不来自载荷**：写盘目标只由 `gatewayPaths()` 的派生字段给出（清单是
 *      `paths.rundownFile`，名单是 DEC-85 之后的 `paths.configLocalFile`）——退役前的
 *      `effective.filterPath` 与写侧现算的 `confineFilterPath` 随名单内联一起消失，
 *      上行里从来没有路径字段（名单正文与凭据都只从本机配置文件读）；
 *   2. **临时件 + 原子改名**：目标文件只会是「旧内容」或「新内容」，永不出现半份；
 *   3. **保留上一份可读副本**：副本没留下就**不替换目标**（backup-failed 中止），
 *      宁可这次保存不生效，也不做一次不可回退的覆盖；
 *   4. **失败是结果不是异常**：每一步 IO 都收敛成 `{ ok:false, reasonCode, detail }`。
 *
 * 另有两条与脱敏同源的纪律，也在本文件立证：
 *   - 拒绝理由只报数值（长度 / 条数 / 字节），**载荷正文绝不进 detail** —— 清单正文与名单行
 *     都是本机层文本（名单行常常就是观众昵称），而 detail 会经 `lastError` 落到状态端点；
 *   - 被拒的写**不改在盘现状**（一个字节都不写），于是「被拒时 /status 读数不变」在源头成立。
 *
 * 夹具一律建在仓库之外的临时目录（扫描面之外），用例结束即删。房间号 / 凭据形制的值一律拼出来。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  FILTER_RULE_MAX_CHARS,
  PERSIST_LIMITS,
  backupPathFor,
  emptyRundownDoc,
  gatewayPaths,
  loadFilterList,
  planFilterAppend,
  readRundownDoc,
  saveRundown,
  setLocalYamlPath,
  stageLocalYamlEdits,
  stageLocalYamlPatch,
  stageLocalYamlSecrets,
  writeAtomic,
} from "../../../dist/gateway-node/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");

const CLOCK = 1_700_000_000_000;
const now = () => CLOCK;

/** 名单行 / 清单正文都用本机层口吻的假值，不用真实昵称（夹具同受限） */
const NICK_A = "示例观众甲";
const NICK_B = "示例观众乙";
/** 拼出来的凭据形制：用于断言「正文不回显」，本身不进任何状态面 */
const SECRETISH = ["token", "=", "aB3", "dE7", "fG9", "hI1", "jK3"].join("");

const scratch = [];
function tempRoot(prefix = "llp-persist-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(root);
  // 多数用例要在 config/ 里预铺夹具文件；「目录由写盘自己建出」那条用例另走未建的子目录
  mkdirSync(join(root, "config"), { recursive: true });
  return root;
}
after(() => {
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

const ITEM = { time: "20:00", title: "开场", note: "", done: false };
const ITEMS = [ITEM, { time: "20:30", title: "抽奖", note: "备用", done: true }];
/** 断言「拒绝理由不回显载荷」时的标题字面：它只能出现在内存夹具里，不进 detail / 状态面 */
const ITEM_TITLE = "压轴环节";

/* ------------------------------------------------------------------ *
 * 路径：派生字段 + 覆盖位（DEC-51 第 1 项）
 * ------------------------------------------------------------------ */

test("rundownFile 是 gatewayPaths 的派生字段，随 repoRoot 整体搬迁", () => {
  const root = tempRoot();
  const paths = gatewayPaths({ repoRoot: root });
  assert.equal(paths.dataDir, join(root, "data"), "data/ 由仓库根派生，不是硬编码 cwd");
  assert.equal(
    paths.rundownFile,
    join(root, "data", "rundown.local.json"),
    "文件名形制必须命中既有忽略规则（*.local.json + data/）",
  );
  // 派生字段可单独覆盖（测试 / 非常规部署），默认值仍从 dataDir 来
  assert.equal(
    gatewayPaths({ repoRoot: root, rundownFile: "/tmp/x.json" }).rundownFile,
    "/tmp/x.json",
  );
  // rundownFile 默认从 dataDir 派生：搬 dataDir 就得一起搬（覆盖位存在且生效）
  const altData = join(root, "elsewhere");
  assert.equal(
    gatewayPaths({ repoRoot: root, dataDir: altData }).rundownFile,
    join(altData, "rundown.local.json"),
  );
  // 前置自证：本棒没有新增忽略规则，靠的是既有 pattern 已经盖住这三类名字
  const ignore = readFileSync(join(REPO_ROOT, ".gitignore"), "utf8");
  // 名单内联后（DEC-85）网关不再写任何 *.local.txt，忽略面随之只剩这三类 + data/
  for (const pattern of ["data/", "*.local.json", "*.local.yaml", "*.local.bak"]) {
    assert.equal(ignore.includes(pattern), true, `.gitignore 缺 ${pattern}，本棒却未新增忽略规则`);
  }
});

test("副本名一律带 .local.：local 名换词尾、非 local 名追加词段，两者都落进既有忽略规则", () => {
  const root = tempRoot();
  assert.equal(basename(backupPathFor(join(root, "rundown.local.json"))), "rundown.local.bak");
  assert.equal(basename(backupPathFor(join(root, "danmaku.local.txt"))), "danmaku.local.bak");
  // 非 `.local.` 命名的输入：旧形制在这里退化成裸 `notes.md.bak`（不在任何忽略规则里），
  // 用户裁决改为「一律带 .local.」——原名保留、只追加词段，于是副本永远不会摆进 git status。
  assert.equal(basename(backupPathFor(join(root, "notes.md"))), "notes.md.local.bak");
  assert.equal(basename(backupPathFor(join(root, "NOTES"))), "NOTES.local.bak");
  for (const name of ["rundown.local.json", "danmaku.local.txt", "notes.md", "NOTES"]) {
    const bak = basename(backupPathFor(join(root, name)));
    assert.equal(bak.includes(".local."), true, `${name} → ${bak} 丢了 .local. 词段`);
    assert.equal(bak.endsWith(".local.bak"), true, `${name} → ${bak} 不匹配 *.local.bak`);
  }
  assert.equal(
    dirname(backupPathFor(join(root, "sub", "rundown.local.json"))),
    join(root, "sub"),
    "副本必须与目标同目录，否则追加写成了跨目录写",
  );
  // 对照臂：判据用的是 .gitignore 里那条规则的字面，裸 .bak 不命中（否则上面两条循环是空断言）
  const ignore = readFileSync(join(REPO_ROOT, ".gitignore"), "utf8");
  assert.equal(ignore.includes("*.local.bak"), true, ".gitignore 的 *.local.bak 规则不见了");
  assert.equal(
    "notes.md.bak".endsWith(".local.bak"),
    false,
    "对照臂失效：裸 .bak 也算命中，上面的 .local. 锁就成了空断言",
  );
  // D7 · 上面的字面对表**不等于** git 真会忽略它：加一条取反规则就能让整圈断言全绿而副本摆进
  // `git status`。两道实测：① 现仓不使用取反规则（将来有人加，必须连带改这里并说明理由）；
  // ② 直接问 git 这枚名字到底被不被忽略——这才是用户裁决「副本名一律带 .local.」的真实落点。
  assert.equal(
    /^!/m.test(ignore),
    false,
    ".gitignore 出现了取反规则：*.local.bak 那条可能被就地撤销，上面的字面对表不再等于被忽略",
  );
  // 显式 -C 到仓库根 + 仓库内相对路径：不依赖测试进程的 cwd，也不碰工作树（只问名字，不建文件）
  const ignored = (rel) =>
    spawnSync("git", ["-C", REPO_ROOT, "check-ignore", "-q", "--", rel], {
      encoding: "utf8",
      windowsHide: true,
    }).status;
  for (const rel of ["rundown.local.bak", "data/rundown.local.bak", "config/notes.md.local.bak"]) {
    assert.equal(
      ignored(rel),
      0,
      `git 没把 ${rel} 判为已忽略：一次写盘就可能把本机数据摆进 git status`,
    );
  }
  // 尺子对照臂：check-ignore 在未忽略时 rc=1，所以「rc=0」不是恒真；拿裸 .bak 名字量一次必须非 0
  assert.notEqual(
    ignored("notes.md.bak"),
    0,
    "git check-ignore 连不匹配的名字都判为已忽略：上面那圈 rc=0 断言是空断言",
  );
});

test("副本名幂等：已是 .local.bak 的名字不再追加词段（副本不会随写盘次数改名）", () => {
  const root = tempRoot();
  // 原缺陷：替换式把 `.local.bak` 换成**同一字面** ⇒ local === base 成立 ⇒ 落进追加分支，
  // 于是 x.local.bak → x.local.bak.local.bak。第二次备份就不是覆盖上一份而是另起一个文件。
  for (const name of ["rundown.local.bak", "notes.md.local.bak", "x.local.bak", ".local.bak"]) {
    const out = basename(backupPathFor(join(root, name)));
    assert.equal(out, name, `${name} 被改成 ${out}：副本名不幂等，备份历史会各自堆一份`);
    assert.equal(out.endsWith(".local.bak"), true, `${out} 丢了 .local.bak 词尾`);
    assert.equal(out.includes(".local."), true, `${out} 丢了 .local. 词段（用户裁决的硬约束）`);
  }
  // 对照臂：幂等分支没把正常路径一起短路掉（非副本名仍按两条规则改名）
  assert.equal(basename(backupPathFor(join(root, "rundown.local.json"))), "rundown.local.bak");
  assert.equal(basename(backupPathFor(join(root, "notes.md"))), "notes.md.local.bak");
});

/* ------------------------------------------------------------------ *
 * 原子写：建目录 / 副本 / 残迹 / 失败不抛
 * ------------------------------------------------------------------ */

test("首次原子写建出目录，无上一份故不留副本，也不剩临时件", () => {
  const root = tempRoot();
  const file = join(root, "data", "rundown.local.json");
  const result = writeAtomic(file, '{"rev":1}\n');
  assert.equal(result.ok, true);
  assert.equal(result.backup, null, "目标不存在时 backup 应为 null（「没副本」不是失败）");
  assert.equal(readFileSync(file, "utf8"), '{"rev":1}\n');
  assert.deepEqual(readdirSync(join(root, "data")), ["rundown.local.json"], "写完目录里只剩目标");
});

test("第二次原子写保留上一份可读副本，副本内容就是上一次的内容", () => {
  const root = tempRoot();
  const file = join(root, "notes.local.txt");
  assert.equal(writeAtomic(file, "第一份\n").ok, true);
  const second = writeAtomic(file, "第二份\n");
  assert.equal(second.ok, true);
  assert.equal(second.backup, backupPathFor(file));
  assert.equal(readFileSync(file, "utf8"), "第二份\n");
  assert.equal(readFileSync(second.backup, "utf8"), "第一份\n", "副本必须是**上一份可读内容**");
  // 临时件必须已被改名消耗掉：残迹名以点开头条上 .writing.
  const leftovers = readdirSync(root).filter((n) => n.includes(".writing."));
  assert.deepEqual(leftovers, [], `临时件残迹未清理：${leftovers.join(", ")}`);
});

test("目标目录被文件占住 → dir-unavailable，不抛异常", () => {
  const root = tempRoot();
  const blocker = join(root, "blocked");
  writeFileSync(blocker, "我是文件不是目录\n", "utf8");
  let caught = null;
  try {
    caught = writeAtomic(join(blocker, "rundown.local.json"), "{}\n");
  } catch (error) {
    assert.fail(`写盘失败不该抛（REQ-27 同一条不变量）：${error?.message}`);
  }
  assert.equal(caught.ok, false);
  assert.equal(caught.reasonCode, "dir-unavailable");
  assert.equal(existsSync(join(blocker, "rundown.local.json")), false);
});

test("副本写不出去就中止替换：目标保持旧内容，不产生不可回退的覆盖", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  assert.equal(writeAtomic(file, "旧内容\n").ok, true);
  // 把副本名占成一个目录 → copyFileSync 必失败
  mkdirSync(backupPathFor(file), { recursive: true });
  const result = writeAtomic(file, "新内容\n");
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, "backup-failed");
  assert.equal(readFileSync(file, "utf8"), "旧内容\n", "备份失败却替换了目标 = 旧内容已不可回退");
  const leftovers = readdirSync(root).filter((n) => n.includes(".writing."));
  assert.deepEqual(leftovers, [], "中止路径也要收拾临时件");
});

test("写盘失败的理由只给码与消息，绝对路径被抹成省略号", () => {
  const root = tempRoot();
  const blocker = join(root, "blocked");
  writeFileSync(blocker, "x", "utf8");
  const result = writeAtomic(join(blocker, "rundown.local.json"), "{}\n");
  assert.equal(result.ok, false);
  assert.equal(result.detail.includes(root), false, "detail 里回显绝对路径 = 状态端点变文件探测器");
  assert.equal(result.detail.includes("'…'"), true, "路径应被替换为省略号占位");
});

/* ------------------------------------------------------------------ *
 * 清单读取：不存在 / 不可用都是空文档，正文不回显
 * ------------------------------------------------------------------ */

test("清单文件不存在 = 未使用，不是错误（REQ-27 同一条不变量）", () => {
  const root = tempRoot();
  const read = readRundownDoc(join(root, "nope.local.json"));
  assert.deepEqual(read.doc, emptyRundownDoc());
  assert.equal(read.invalid, null, "「不存在」与「在盘但坏掉」必须可区分（只在日志面）");
});

test("写盘后能原样读回：rev / items / savedTs 三键闭合", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  const saved = saveRundown(file, { rev: 0, items: ITEMS }, now);
  assert.equal(saved.ok, true, saved.detail);
  const read = readRundownDoc(file);
  assert.equal(read.invalid, null);
  assert.equal(read.doc.rev, 1);
  assert.equal(read.doc.savedTs, CLOCK);
  assert.deepEqual(read.doc.items, ITEMS);
});

test("畸形 JSON 读回空文档，且理由里不含文件正文", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  writeFileSync(file, `{"rev":3,"items":[{"title":"${NICK_A}${SECRETISH}"},`, "utf8");
  const read = readRundownDoc(file);
  assert.deepEqual(read.doc, emptyRundownDoc());
  assert.equal(read.invalid, "invalid-json");
  assert.equal(read.invalid.includes(NICK_A), false, "Node 的 JSON 错误消息会带原文片段");
  assert.equal(read.invalid.includes(SECRETISH), false);
});

test("超出字节上界的清单按不可用服务，不去解析它", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  writeFileSync(file, " ".repeat(PERSIST_LIMITS.rundownMaxBytes + 1), "utf8");
  const read = readRundownDoc(file);
  assert.equal(read.doc.rev, 0);
  assert.equal(read.invalid.startsWith("doc-too-large"), true, read.invalid);
});

test("形状不对的清单逐条给码：rev / items / savedTs", () => {
  const root = tempRoot();
  const cases = [
    ["doc-shape: 顶层不是对象", "[1,2]"],
    ["doc-shape: rev 不是非负整数", '{"rev":"3","items":[]}'],
    ["items-shape", '{"rev":3,"items":{"a":1}}'],
    ["item-shape", '{"rev":3,"items":[{"time":"20:00"}]}'],
    ["doc-shape: savedTs 不是有限数或 null", '{"rev":3,"items":[],"savedTs":"昨天"}'],
  ];
  for (const [expect, text] of cases) {
    const file = join(root, `bad-${expect.replace(/[^a-z]/g, "")}.local.json`);
    writeFileSync(file, text, "utf8");
    const read = readRundownDoc(file);
    assert.equal(read.doc.items.length, 0, `${expect} 应退化为空文档`);
    assert.equal(read.invalid.startsWith(expect), true, `${expect} 实际得到 ${read.invalid}`);
  }
});

/* ------------------------------------------------------------------ *
 * 整表保存：乐观并发 + 上界 + 被拒不改盘
 * ------------------------------------------------------------------ */

test("首次保存把 rev 推进到 1 并落注入时钟，条目字段被规整", () => {
  const root = tempRoot();
  const file = join(root, "data", "rundown.local.json");
  const result = saveRundown(
    file,
    {
      rev: 0,
      items: [
        { time: "  21:00  ", title: "压轴", note: null, done: undefined },
        { time: "21:30", title: "收尾" },
      ],
    },
    now,
  );
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.doc.rev, 1);
  assert.equal(result.doc.savedTs, CLOCK);
  assert.deepEqual(result.doc.items[0], { time: "21:00", title: "压轴", note: "", done: false });
  assert.deepEqual(result.doc.items[1], { time: "21:30", title: "收尾", note: "", done: false });
  const text = readFileSync(file, "utf8");
  assert.equal(text.endsWith("\n"), true, "文件末尾换行（POSIX 文本形制）");
  assert.equal(result.backup, null, "首次保存没有上一份");
});

test("第二次保存留下上一份副本，副本可原样读回", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  assert.equal(saveRundown(file, { rev: 0, items: ITEMS }, now).ok, true);
  const second = saveRundown(file, { rev: 1, items: [ITEM] }, now);
  assert.equal(second.ok, true, second.detail);
  assert.equal(second.backup, backupPathFor(file));
  const backup = readRundownDoc(second.backup);
  assert.equal(backup.invalid, null, "副本必须是**可读**的上一份，不是残迹");
  assert.deepEqual(backup.doc.items, ITEMS);
  assert.deepEqual(readRundownDoc(file).doc.items, [ITEM]);
});

test("rev 与在盘不符 → 拒绝、回在盘文档、一个字节都不写", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  assert.equal(saveRundown(file, { rev: 0, items: ITEMS }, now).ok, true);
  const before = readFileSync(file, "utf8");
  const stale = saveRundown(file, { rev: 0, items: [{ time: "22:00", title: "覆盖" }] }, now);
  assert.equal(stale.ok, false);
  assert.equal(stale.reasonCode, "rev-conflict");
  assert.deepEqual(stale.doc.items, ITEMS, "冲突时要回**在盘**那份，让页面收敛而不是猜");
  assert.equal(readFileSync(file, "utf8"), before, "冲突保存动了盘 = 乐观并发形同虚设");
  assert.equal(existsSync(backupPathFor(file)), false, "被拒的写不该顺手产出副本");
});

test("rev 形制不对 → rev-shape，detail 只给类型不给载荷", () => {
  const root = tempRoot();
  const result = saveRundown(join(root, "rundown.local.json"), { rev: "1", items: ITEMS }, now);
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, "rev-shape");
  assert.equal(result.detail.includes("string"), true, result.detail);
});

test("条目数与单字段长度各自有上界，超限按整帧拒", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  const tooMany = saveRundown(
    file,
    {
      rev: 0,
      items: Array.from({ length: PERSIST_LIMITS.rundownMaxItems + 1 }, (_, i) => ({
        time: "20:00",
        title: `环节${i}`,
      })),
    },
    now,
  );
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.reasonCode, "too-many-items");
  assert.equal(existsSync(file), false, "超限的一帧不该建出文件");

  const tooLong = saveRundown(
    file,
    {
      rev: 0,
      items: [{ time: "20:00", title: "长".repeat(PERSIST_LIMITS.rundownTextMaxChars + 1) }],
    },
    now,
  );
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.reasonCode, "item-shape");
  assert.equal(tooLong.detail.includes("长".repeat(20)), false, "detail 不得回显条目正文");
  assert.equal(tooLong.detail.includes(String(PERSIST_LIMITS.rundownTextMaxChars)), true);
});

test("items 不是数组 / 条目不是对象：给得出是哪一层不对", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  assert.equal(
    saveRundown(file, { rev: 0, items: "全部" }, now).reasonCode,
    "items-shape",
    "整表形制错应报 items-shape",
  );
  assert.equal(
    saveRundown(file, { rev: 0, items: [null] }, now).reasonCode,
    "item-shape",
    "单条形制错应报 item-shape",
  );
});

/* ------------------------------------------------------------------ *
 * time 收成 HH:MM（DEC-51 定稿）：整帧拒、给码、不静默丢
 * ------------------------------------------------------------------ */

test("合法时间照常落盘：00:00 / 07:30 / 23:59 都在形制内", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  const times = ["00:00", "07:30", "23:59", "20:00"];
  const result = saveRundown(
    file,
    { rev: 0, items: times.map((time) => ({ time, title: "环节" })) },
    now,
  );
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(
    result.doc.items.map((i) => i.time),
    times,
  );
});

test("非法时间整帧被拒并给独立原因码：既不静默丢那条，也不就地补零", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  const bad = ["24:00", "7:30", "20:5", "20:60", "20:00:00", "昨晚八点", "２０:００"];
  for (const time of bad) {
    const result = saveRundown(file, { rev: 0, items: [{ time, title: ITEM_TITLE }] }, now);
    assert.equal(result.ok, false, `${time} 居然被收下`);
    assert.equal(result.reasonCode, "time-format", `${time} 应报 time-format`);
    assert.equal(result.detail.includes("第 1 条"), true, "理由要指得出是哪一条");
    assert.equal(result.detail.includes(ITEM_TITLE), false, "理由不得回显别的字段正文");
    assert.equal(result.doc.items.length, 0, "被拒时回的应是在盘那份（这里还没有）");
  }
  // 空 / 全空白是「没有这个字段」，属形制拒而非钟点拒 —— 两条码不许混用
  assert.equal(
    saveRundown(file, { rev: 0, items: [{ time: "  ", title: ITEM_TITLE }] }, now).reasonCode,
    "item-shape",
  );
  assert.equal(existsSync(file), false, "被拒的一帧建出了文件");
});

test("合法条目 + 一条非法时间：整帧拒，不会只写进合法那几条", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  assert.equal(saveRundown(file, { rev: 0, items: ITEMS }, now).ok, true);
  const before = readFileSync(file, "utf8");
  const mixed = saveRundown(
    file,
    {
      rev: 1,
      items: [
        { time: "21:00", title: "正常" },
        { time: "7:30", title: "越界" },
      ],
    },
    now,
  );
  assert.equal(mixed.ok, false);
  assert.equal(mixed.reasonCode, "time-format");
  assert.equal(mixed.detail.includes("第 2 条"), true, mixed.detail);
  assert.equal(readFileSync(file, "utf8"), before, "部分写入 = 悄悄改掉了操作者的当日计划");
});

test("手改进程里的非 HH:MM 时间让整份文件按不可用服务（裁决接受的代价）", () => {
  const root = tempRoot();
  const file = join(root, "rundown.local.json");
  writeFileSync(file, '{"rev":3,"items":[{"time":"7:30","title":"手改写法"}]}', "utf8");
  const read = readRundownDoc(file);
  assert.equal(read.invalid, "time-format");
  assert.deepEqual(read.doc, emptyRundownDoc());
});

test("时间上界仍走长度闸门：先判形制再判超长，超长给 item-shape", () => {
  const root = tempRoot();
  const result = saveRundown(
    root + "/rundown.local.json",
    {
      rev: 0,
      items: [{ time: "2".repeat(PERSIST_LIMITS.rundownTextMaxChars + 1), title: "环节" }],
    },
    now,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, "item-shape", "超长应先在形制层被拦，不必再谈钟点形制");
});

/* ------------------------------------------------------------------ *
 * 名单的**写盘侧**（DEC-85 内联形制 / DEC-108 并行载体）
 *
 * 退役前这一节测的是 `appendFilterLine(path, raw, {configDir})`：名单正文在一个由路径指定的
 * 文件里，所以写侧要自己再算一遍 `confineFilterPath`（那条路没走 validatePatch）。DEC-85 把
 * 正文内联进 `config/config.local.yaml` 的 `filter.rules` 之后，追加拆成两步——纯判定
 * `planFilterAppend`（与 Go `persist.PlanFilterAppend` 同序）＋本机覆盖层的 YAML 就地改写
 * `stageLocalYamlPatch` / `setLocalYamlPath`，于是三条旧臂按现盘形制处理：
 *   - 「目标路径在配置目录外 → path-outside」**整条删除**：路径输入面随该形制消失，
 *     realpath 限域机器（REQ-46 / DEC-37 / AC-A-53 的那一支）没有作用对象；
 *   - 「载荷形制逐条给码」「单行上界与装载侧同源」是**判定**臂，与网关侧名单装载同源，
 *     改由 gateway-filter.test.mjs 逐条锁；
 *   - 留在本文件的只有持久化层该管的事：只动目标键、secrets 与注释原样保留、副本与原子
 *     改名、失败一个字节都不写、拒绝理由不回显正文。
 * ------------------------------------------------------------------ */

test("判定步不碰盘：planFilterAppend 只算出「追加后的正文」，落盘是调用方的另一步", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  writeFileSync(file, `filter:\n  rules: |\n    ${NICK_A}\n`, "utf8");
  const before = readFileSync(file, "utf8");
  const plan = planFilterAppend(`${NICK_A}\n`, NICK_B);
  assert.equal(plan.ok, true, plan.ok ? "" : plan.detail);
  assert.equal(plan.nextRules, `${NICK_A}\n${NICK_B}\n`);
  assert.equal(plan.bytes, Buffer.byteLength(plan.nextRules, "utf8"));
  assert.equal(readFileSync(file, "utf8"), before, "判定步就写了盘 = 拒写路径与落盘路径再也分不开");
  assert.equal(existsSync(backupPathFor(file)), false, "只是判定一下，副本却先落盘了");
});

test("本机覆盖层不存在时首次写建出目录与文件：created 为真、无上一份故不留副本，写完即装载得出", () => {
  const root = tempRoot();
  // 刻意用一个**还不存在**的目录：首次追加不要求调用方先建好 config/
  const dir = join(root, "fresh");
  const file = join(dir, "config.local.yaml");
  assert.equal(existsSync(dir), false, "夹具失效：目录已存在就证不出「顺带建目录」");
  const wrote = setLocalYamlPath(file, ["filter", "rules"], `${NICK_A}\n`, { literal: true });
  assert.equal(wrote.ok, true, wrote.ok ? "" : wrote.detail);
  assert.equal(wrote.created, true);
  assert.equal(wrote.backup, null, "上一份都不存在，副本字段却是别的值");
  const text = readFileSync(file, "utf8");
  assert.deepEqual(
    parse(text),
    { filter: { rules: `${NICK_A}\n` } },
    "新建的本机覆盖层写进了别的键",
  );
  assert.equal(
    text.includes("rules: |"),
    true,
    "名单正文没编成字面块 = 运维在编辑器里看到折成一行",
  );
  // 目录由原子写顺带建出，且不剩临时件
  assert.deepEqual(readdirSync(dir), ["config.local.yaml"]);
  assert.equal(wrote.bytes, Buffer.byteLength(text, "utf8"));
  const loaded = loadFilterList(parse(text).filter.rules, { now });
  assert.deepEqual(loaded.terms, [NICK_A], "写完装载侧读不出条目 = 追加静默失效");
  assert.equal(loaded.parseErrors.length, 0, `上界那条行被装载侧跳过了：${loaded.detail}`);
});

test("就地改写只动 filter.rules：其余覆盖键、secrets、注释与键序原样保留，上一份留成 .local.bak", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  const roomId = "7".repeat(8);
  const source =
    [
      "# 手写的本机覆盖（文档头注释要活过就地改写）",
      "feed:",
      "  maxItems: 6",
      "filter:",
      "  # rules 上方那行说明也要留着",
      "  rules: |",
      `    ${NICK_A}`,
      "secrets:",
      "  rooms:",
      `    primary: "${roomId}"`,
    ].join("\n") + "\n";
  writeFileSync(file, source, "utf8");
  const wrote = setLocalYamlPath(file, ["filter", "rules"], `${NICK_A}\n${NICK_B}\n`, {
    literal: true,
  });
  assert.equal(wrote.ok, true, wrote.ok ? "" : wrote.detail);
  assert.equal(wrote.created, false);
  const after = readFileSync(file, "utf8");
  assert.equal(after.includes("# 手写的本机覆盖"), true, "就地改写抹掉了文档头注释");
  assert.equal(
    after.includes("# rules 上方那行说明也要留着"),
    true,
    "setIn 换新节点时没把旧节点注释搬过去",
  );
  const back = parse(after);
  assert.deepEqual(Object.keys(back), ["feed", "filter", "secrets"], "就地改写重排了键序");
  assert.deepEqual(back.feed, { maxItems: 6 }, "只该动 filter，feed 被顺带改写了");
  assert.deepEqual(back.secrets, { rooms: { primary: roomId } }, "一次名单追加能让本机凭据消失");
  assert.equal(back.filter.rules, `${NICK_A}\n${NICK_B}\n`);
  assert.equal(after.includes(roomId), true, "secrets 的值在文本层就不见了");
  assert.equal(after.includes(SECRETISH), false, "夹具里的凭据形制串到了别处");
  // 写侧的副本纪律（T-2b.2 第 3 项）：目标改名前必须留下上一份可读副本
  assert.equal(typeof wrote.backup, "string", "第二次写该留下上一份");
  assert.equal(wrote.backup, backupPathFor(file));
  assert.equal(readFileSync(wrote.backup, "utf8"), source, "副本内容不是上一次那份");
  assert.equal(basename(wrote.backup), "config.local.bak", "副本名要落进既有 gitignore 词段");
  assert.deepEqual(readdirSync(join(root, "config")).sort(), [
    "config.local.bak",
    "config.local.yaml",
  ]);
});

test("既有 CRLF 的本机覆盖层被就地改写后统一成 LF——值语义不变，代价按 DEC-85 登记", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  writeFileSync(file, "feed:\r\n  maxItems: 6\r\n", "utf8");
  const wrote = setLocalYamlPath(file, ["filter", "rules"], `${NICK_A}\n`, { literal: true });
  assert.equal(wrote.ok, true, wrote.ok ? "" : wrote.detail);
  const after = readFileSync(file, "utf8");
  assert.equal(after.includes("\r"), false, "doc.toString() 恒输出 LF，混用换行的覆盖层会被统一");
  assert.deepEqual(parse(after), { feed: { maxItems: 6 }, filter: { rules: `${NICK_A}\n` } });
});

test("本机覆盖层解析不了 → read-failed：暂存与整写都一个字节不写、不留副本，detail 不含原正文", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  const broken = `filter: "未闭合的引号\nfeed:\n  maxItems: 6\nsecrets:\n  rooms: ${SECRETISH}\n`;
  writeFileSync(file, broken, "utf8");
  for (const [label, run] of [
    [
      "stageLocalYamlPatch",
      () => stageLocalYamlPatch(file, ["filter", "rules"], `${NICK_B}\n`, { literal: true }),
    ],
    [
      "setLocalYamlPath",
      () => setLocalYamlPath(file, ["filter", "rules"], `${NICK_B}\n`, { literal: true }),
    ],
  ]) {
    const result = run();
    assert.equal(result.ok, false, `${label} 在解析不了的覆盖层上居然成功了`);
    assert.equal(result.reasonCode, "read-failed", `${label} 给错了原因码：${result.detail}`);
    assert.equal(result.detail.includes(SECRETISH), false, `${label} 的理由带出了本机正文`);
    assert.equal(result.detail.includes("未闭合的引号"), false, `${label} 的理由回显了配置行本身`);
    assert.match(
      result.detail,
      /at line \d+, column \d+/,
      `${label} 把行列定位也抹掉了 = 运维没法改文件`,
    );
    assert.equal(readFileSync(file, "utf8"), broken, `${label} 改写了坏文件本体`);
    assert.equal(existsSync(backupPathFor(file)), false, `${label} 失败前留下了副本`);
  }
});

test("拒掉的追加不改在盘现状：总量上界码叫 rules-too-large，detail 只报数值不回显昵称", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  const source = `filter:\n  rules: |\n    ${NICK_A}\n`;
  writeFileSync(file, source, "utf8");

  const over = planFilterAppend(
    `${NICK_A}\n`,
    NICK_B.repeat(PERSIST_LIMITS.filterLineMaxChars + 1),
  );
  assert.equal(over.ok, false);
  assert.equal(over.reasonCode, "line-too-long");
  assert.equal(over.detail.includes(NICK_B), false, "detail 会经 lastError 落到状态端点（REQ-34）");

  // 单条行本身合法、只是总量装不下：旧码 `file-too-large` 随「名单是个文件」一起退役
  const row = "规".repeat(FILTER_RULE_MAX_CHARS);
  const rowBytes = Buffer.byteLength(`${row}\n`, "utf8");
  const rows = Math.floor(PERSIST_LIMITS.filterRulesMaxBytes / rowBytes);
  const inside = planFilterAppend(`${row}\n`.repeat(rows - 1), row);
  assert.equal(inside.ok, true, `对照臂本该放行：${inside.ok ? "" : inside.detail}`);
  assert.equal(inside.bytes, rows * rowBytes);
  const total = planFilterAppend(`${row}\n`.repeat(rows), row);
  assert.equal(total.ok, false);
  assert.equal(total.reasonCode, "rules-too-large");
  assert.equal(
    total.detail.includes(String(PERSIST_LIMITS.filterRulesMaxBytes)),
    true,
    "理由该给出是哪道闸拦的",
  );
  assert.equal(readFileSync(file, "utf8"), source, "被拒的追加动了盘");
  assert.equal(existsSync(backupPathFor(file)), false, "被拒的追加留下了副本");
});

test("上界集中在 PERSIST_LIMITS 一处，五枚键都取得出理由", () => {
  assert.deepEqual(Object.keys(PERSIST_LIMITS), [
    "rundownMaxItems",
    "rundownTextMaxChars",
    "rundownMaxBytes",
    "filterLineMaxChars",
    "filterRulesMaxBytes",
  ]);
  // 尺寸走算术形制：既是可读性，也避开仓库扫描里「6 位以上连续数字」的房间号形制
  assert.equal(PERSIST_LIMITS.rundownMaxBytes, 64 * 1024);
  assert.equal(PERSIST_LIMITS.filterRulesMaxBytes, 256 * 1024);
  assert.equal(PERSIST_LIMITS.filterLineMaxChars, FILTER_RULE_MAX_CHARS);
  for (const [key, value] of Object.entries(PERSIST_LIMITS)) {
    assert.equal(Number.isInteger(value) && value > 0, true, `${key} 不是正整数`);
  }
});

/* ------------------------------------------------------------------ *
 * DEC-112 轮的写侧底座：多键暂存与凭据三格暂存
 *
 * `storage.save` / `secrets.set` 两条通路在 gateway 层已有端到端臂（gateway-storage /
 * gateway-secrets），这里只补它们够不到的装载侧形制：暂存**不落盘**、空改写集按接线错误拒、
 * 非映射的中间层升级时把值节点注释搬过去、新建文档的注释形制逐字对齐 Go 的 yaml.v3 输出。
 * ------------------------------------------------------------------ */

const SECRETISH_ROOM = "7".repeat(8);
const SECRETISH_CODE = ["live", "-tok", "en-9", "f"].join("");
const SECRETISH_AUTH = ["bi", "d3f", "ca7", "d90"].join("");
const SECRETS_REFS = { idRef: "primary", codeRef: "host", credRef: "default" };

test("stageLocalYamlEdits 空改写集按接线错误拒掉：detail 有名、什么也不返回", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  writeFileSync(file, "feed:\n  maxItems: 6\n", "utf8");
  const before = readFileSync(file, "utf8");
  const staged = stageLocalYamlEdits(file, []);
  assert.equal(staged.ok, false, "空改写集被当成 no-op 放行了");
  assert.equal(staged.reasonCode, "write-failed");
  assert.equal(staged.detail, "改写集为空");
  assert.equal(readFileSync(file, "utf8"), before, "一次被拒的暂存动了盘");
  // 真按 no-op 返回会写出一份内容不变但换行/键序都可能变的本机层（`doc.toString()` 恒输出 LF）
  assert.equal(staged.text, undefined);
});

test("stageLocalYamlEdits 只暂存不落盘：新建文档也一样，文件保持不存在", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  const staged = stageLocalYamlEdits(file, [{ path: ["persist", "enabled"], value: true }], {
    headComment: "落库开关写通道",
  });
  assert.equal(staged.ok, true, staged.ok ? "" : staged.detail);
  assert.equal(staged.created, true, "文件不存在却报「就地改写」");
  assert.equal(existsSync(file), false, "暂存步自己写了盘 = 调用方的「先校验再写」被绕过");
  assert.equal(staged.text, "# 落库开关写通道\npersist:\n  enabled: true\n");
  assert.deepEqual(staged.value, { persist: { enabled: true } }, "合并校验吃的是解析值");
});

test("stageLocalYamlEdits 把非映射的中间层升级成映射，值节点上的注释跟着搬过去", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  const source = [
    "# 手写的本机覆盖",
    'persist: "" # 手滑写成了空串',
    "feed:",
    "  maxItems: 6",
    "",
  ].join("\n");
  writeFileSync(file, source, "utf8");
  const staged = stageLocalYamlEdits(file, [{ path: ["persist", "enabled"], value: false }]);
  assert.equal(staged.ok, true, staged.ok ? "" : staged.detail);
  assert.equal(staged.created, false);
  assert.deepEqual(parse(staged.text), { persist: { enabled: false }, feed: { maxItems: 6 } });
  assert.equal(Object.keys(parse(staged.text)).join(","), "persist,feed", "升级顺手重排了键序");
  assert.equal(staged.text.includes("# 手写的本机覆盖"), true, "文档头注释被吃掉了");
  assert.equal(
    staged.text.includes("# 手滑写成了空串"),
    true,
    "替换节点时没把旧节点的注释搬过去（Go 的 setIn 会搬）",
  );
});

test("stageLocalYamlSecrets 新建本机层：三格分落 + 两条键注释按 Go 的「# 」形制输出", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  const staged = stageLocalYamlSecrets(file, SECRETS_REFS, {
    room: SECRETISH_ROOM,
    sessdata: SECRETISH_CODE,
    authCode: SECRETISH_AUTH,
  });
  assert.equal(staged.ok, true, staged.ok ? "" : staged.detail);
  assert.equal(staged.created, true);
  assert.equal(existsSync(file), false, "凭据暂存自己写了盘");
  const back = parse(staged.text);
  assert.deepEqual(Object.keys(back), ["secrets"], "本机层多写了一段没被要求的覆盖");
  assert.deepEqual(back.secrets.rooms, { primary: SECRETISH_ROOM });
  assert.deepEqual(back.secrets.codes, { host: SECRETISH_CODE });
  assert.deepEqual(back.secrets.credentials, { default: { authCode: SECRETISH_AUTH } });
  assert.notEqual(
    back.secrets.codes.host,
    SECRETISH_AUTH,
    "身份码与观众态 SESSDATA 共用一格（DEC-100 的落点错误）",
  );
  // Go 的 yaml.v3 在注释文本不以 `#` 开头时补 `#` + 空格（emitterc.go:2001）；
  // JS 的 yaml 包只补 `#`，所以这枚空格得由本层补出来，否则两侧产出文件差一个空格
  assert.equal(
    staged.text.includes("\n  # secrets.set 写入（DEC-95 卡 A）"),
    true,
    "rooms 那条键注释缺失或形制不对（裸键没提上来当节点，注释会静默消失）",
  );
  assert.equal(staged.text.includes("\n  # 官方通道身份码由运营面写入（REQ-26）"), true);
  assert.equal(
    (staged.text.match(/\n  # /g) ?? []).length,
    2,
    "codes 那一格在 Go 的新建文档里没有注释，多出来的一行同样是不一致",
  );
});

test("stageLocalYamlSecrets 空值 = 这一枚不动；三枚都空按接线错误整段拒", () => {
  const root = tempRoot();
  const file = join(root, "config", "config.local.yaml");
  const onlyRoom = stageLocalYamlSecrets(file, SECRETS_REFS, {
    room: SECRETISH_ROOM,
    sessdata: "",
    authCode: "",
  });
  assert.equal(onlyRoom.ok, true, onlyRoom.ok ? "" : onlyRoom.detail);
  assert.deepEqual(Object.keys(parse(onlyRoom.text).secrets), ["rooms"]);
  const empty = stageLocalYamlSecrets(file, SECRETS_REFS, {
    room: "",
    sessdata: "",
    authCode: "",
  });
  assert.equal(empty.ok, false, "三枚都空仍产出了一份文档");
  assert.equal(empty.reasonCode, "write-failed");
  assert.equal(empty.detail, "没有要写的凭据键");
  assert.equal(existsSync(file), false, "被拒的凭据暂存把本机层建出来了");
});

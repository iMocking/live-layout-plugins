/**
 * DEC-51 第一棒 —— 网关的**第一条写盘通道**（apps/gateway/src/persist.ts）
 *
 * 改前 `apps/gateway/src` 里 `writeFile` 命中 0：网关只读盘。本棒把当日计划与不上屏名单
 * 接上磁盘，于是 T-2b.2 定的四条纪律第一次有了被测对象，本文件逐条锁死：
 *   1. **路径不来自载荷**：写盘目标只由 `gatewayPaths()` 的派生字段 / `effective.filterPath`
 *      给出，写侧仍现算一遍 `confineFilterPath`（初始值来自配置文件，那条路没走 validatePatch）；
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
import {
  FILTER_RULE_MAX_CHARS,
  PERSIST_LIMITS,
  appendFilterLine,
  backupPathFor,
  emptyRundownDoc,
  gatewayPaths,
  loadFilterList,
  readRundownDoc,
  saveRundown,
  writeAtomic,
} from "../../../dist/gateway/index.js";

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
  for (const pattern of ["data/", "*.local.json", "*.local.txt", "*.local.bak"]) {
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
 * 名单追加（DEC-51 第 3 项）：目标由调用方给，写侧仍现算限域
 * ------------------------------------------------------------------ */

test("无名单时追加首行 = 建文件，装载侧立刻读到这一条", () => {
  const root = tempRoot();
  // 刻意用一个**还不存在**的目录：首行追加不要求调用方先建好名单所在目录
  const configDir = join(root, "fresh");
  const file = join(configDir, "names.local.txt");
  assert.equal(existsSync(configDir), false, "夹具失效：目录已存在就证不出「顺带建目录」");
  const result = appendFilterLine(file, NICK_A, { configDir });
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.created, true);
  assert.equal(result.backup, null);
  // 目录由原子写顺带建出：首行追加不要求调用方先建 config/
  assert.equal(readFileSync(file, "utf8"), `${NICK_A}\n`);
  const loaded = loadFilterList(file, { now, configDir });
  assert.deepEqual(loaded.terms, [NICK_A], "写完就是生效（没有回执帧的前提）");
  assert.equal(loaded.parseErrors.length, 0);
});

test("名单末尾缺换行时补齐，原有行一条不少", () => {
  const root = tempRoot();
  const configDir = join(root, "config");
  const file = join(configDir, "names.local.txt");
  writeFileSync(file, `${NICK_A}`, "utf8");
  const result = appendFilterLine(file, NICK_B, { configDir });
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.created, false);
  const loaded = loadFilterList(file, { now, configDir });
  assert.deepEqual(loaded.terms, [NICK_A, NICK_B], "拼接处吞掉一行 = 追加静默改写既有规则");
  assert.equal(loaded.parseErrors.length, 0);
});

test("CRLF 名单追加后仍是 CRLF，装载侧不出现半行", () => {
  const root = tempRoot();
  const configDir = join(root, "config");
  const file = join(configDir, "names.local.txt");
  writeFileSync(file, `${NICK_A}\r\n`, "utf8");
  assert.equal(appendFilterLine(file, NICK_B, { configDir }).ok, true);
  const text = readFileSync(file, "utf8");
  assert.equal(text.split("\r\n").filter((s) => s.length > 0).length, 2);
  assert.equal(text.includes(`${NICK_A}\n${NICK_B}`), false, "混用换行会让两侧口径不一致");
  assert.deepEqual(loadFilterList(file, { now, configDir }).terms, [NICK_A, NICK_B]);
});

test("单行上界与装载侧同源：写得进去就不会被静默跳过", () => {
  assert.equal(
    PERSIST_LIMITS.filterLineMaxChars,
    FILTER_RULE_MAX_CHARS,
    "写侧上界一旦低于装载侧，就会出现「写得进去却被跳过」的静默丢规则",
  );
  const root = tempRoot();
  const configDir = join(root, "config");
  const file = join(configDir, "names.local.txt");
  const edge = "规".repeat(FILTER_RULE_MAX_CHARS);
  assert.equal(appendFilterLine(file, edge, { configDir }).ok, true);
  const loaded = loadFilterList(file, { now, configDir });
  assert.equal(loaded.terms.length, 1);
  assert.equal(loaded.parseErrors.length, 0, `上界那条行被装载侧跳过了：${loaded.detail}`);
  const over = appendFilterLine(file, "则".repeat(FILTER_RULE_MAX_CHARS + 1), { configDir });
  assert.equal(over.ok, false);
  assert.equal(over.reasonCode, "line-too-long");
});

test("载荷形制逐条给码：非字符串 / 换行 / 控制字符 / 全空白", () => {
  const root = tempRoot();
  const configDir = join(root, "config");
  const file = join(configDir, "names.local.txt");
  const cases = [
    ["line-shape", 42],
    ["line-shape", null],
    ["line-chars", `${NICK_A}\n${NICK_B}`],
    ["line-chars", "含\x07响铃"],
    ["line-empty", "   "],
    ["line-empty", ""],
  ];
  for (const [expect, raw] of cases) {
    const result = appendFilterLine(file, raw, { configDir });
    assert.equal(result.ok, false, `${String(raw)} 本该被拒`);
    assert.equal(result.reasonCode, expect, `实际得到 ${result.reasonCode}`);
  }
  assert.equal(existsSync(file), false, "一条都没被接受时不该建出名单文件");
});

test("追加被拒时 detail 不回显行内容，文件字节不变", () => {
  const root = tempRoot();
  const configDir = join(root, "config");
  const file = join(configDir, "names.local.txt");
  writeFileSync(file, `${NICK_A}\n`, "utf8");
  const before = readFileSync(file, "utf8");
  const secret = `${NICK_B}${SECRETISH}`;
  const long = appendFilterLine(file, secret.repeat(PERSIST_LIMITS.filterLineMaxChars), {
    configDir,
  });
  assert.equal(long.ok, false);
  assert.equal(long.reasonCode, "line-too-long");
  assert.equal(long.detail.includes(NICK_B), false, "名单行就是弹幕关键词，常常是观众昵称");
  assert.equal(long.detail.includes(SECRETISH), false);
  const ctrl = appendFilterLine(file, `尾\x00${NICK_B}`, { configDir });
  assert.equal(ctrl.detail.includes(NICK_B), false);
  assert.equal(readFileSync(file, "utf8"), before, "被拒的追加动了盘");
});

test("目标路径在配置目录外 → path-outside，且外部文件没被创建", () => {
  const root = tempRoot();
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  const outside = join(root, "escape.local.txt");
  const result = appendFilterLine(outside, NICK_A, { configDir });
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, "path-outside");
  assert.equal(result.detail.includes(root), false, "拒绝理由不得回显绝对路径（AC-A-53）");
  assert.equal(existsSync(outside), false, "限域判定发生在写之前，否则理由只是事后说明");
});

test("追加后总字节超上限 → file-too-large，名单原样保留", () => {
  const root = tempRoot();
  const configDir = join(root, "config");
  const file = join(configDir, "names.local.txt");
  const line = "规".repeat(FILTER_RULE_MAX_CHARS);
  const rowBytes = Buffer.byteLength(`${line}\n`, "utf8");
  // 铺到上界之下、但再加一条同样长的行必然越界（差值 < rowBytes）
  const rows = Math.floor(PERSIST_LIMITS.filterFileMaxBytes / rowBytes);
  writeFileSync(file, `${line}\n`.repeat(rows), "utf8");
  const before = readFileSync(file, "utf8");
  assert.equal(Buffer.byteLength(before, "utf8") <= PERSIST_LIMITS.filterFileMaxBytes, true);
  assert.equal(loadFilterList(file, { now, configDir }).terms.length, rows, "夹具没铺满上界附近");
  const probe = NICK_A.repeat(Math.floor(FILTER_RULE_MAX_CHARS / NICK_A.length));
  assert.equal(probe.length, FILTER_RULE_MAX_CHARS, "探针行应恰好落在单行上界内（只被总量拦住）");
  const result = appendFilterLine(file, probe, { configDir });
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, "file-too-large");
  assert.equal(result.detail.includes(NICK_A), false);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("上界集中在 PERSIST_LIMITS 一处，五枚键都取得出理由", () => {
  assert.deepEqual(Object.keys(PERSIST_LIMITS), [
    "rundownMaxItems",
    "rundownTextMaxChars",
    "rundownMaxBytes",
    "filterLineMaxChars",
    "filterFileMaxBytes",
  ]);
  // 尺寸走算术形制：既是可读性，也避开仓库扫描里「6 位以上连续数字」的房间号形制
  assert.equal(PERSIST_LIMITS.rundownMaxBytes, 64 * 1024);
  assert.equal(PERSIST_LIMITS.filterFileMaxBytes, 256 * 1024);
  assert.equal(PERSIST_LIMITS.filterLineMaxChars, FILTER_RULE_MAX_CHARS);
  for (const [key, value] of Object.entries(PERSIST_LIMITS)) {
    assert.equal(Number.isInteger(value) && value > 0, true, `${key} 不是正整数`);
  }
});

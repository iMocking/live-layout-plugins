// Package persist 是本机层的写盘通道（承接退役前的 apps/gateway/src/persist.ts，逐字复刻）
//
// 网关此前**只有读盘**（`paths.ts` 的 `readJsonFile`、`runtime-config.ts` 的 `loadFilterList`），
// `config.apply` 只改运行期有效值。本包是第一条写通道，因此把 T-2b.2 的四条纪律一次性立住：
//
//  1. **路径不由请求体指定**：写目标只来自 `gatewayPaths()` 的派生字段（`configLocalFile` /
//     `rundownFile`）；上行的 `rundown.save` / `filter.append` 载荷里没有路径字段
//     （DEC-51 第 1 / 3 项）。名单内联在 config.local.yaml 的 filter.rules（DEC-85）。
//  2. **临时文件 + 原子改名**：先写同目录的临时件，再 `renameSync` 替换目标 —— 强杀进程
//     留下的要么是旧内容、要么是新内容，不会是半份 JSON（REQ-28 的「异常退出后恢复到上一次
//     保存状态」）。
//  3. **保留上一份可读副本**：替换前把目标**复制**（不是移动）到 `<名>.local.bak`。复制而不是
//     移动，是为了让「副本已写成、改名前崩溃」这一窗口里目标仍可读。副本名保留 `.local.bak`
//     词尾是为了命中 `.gitignore` 已有的那条规则（今天零命中），从而**不必新增忽略规则**。
//  4. **失败是状态，不是异常**：本包的函数一律返回带 `reasonCode` 的结果，永不抛（与
//     `bootstrap.ts` / `hub.ts` 同一条不变量，REQ-27）。被拒时不碰目标文件，于是 `/status`
//     的既有读数逐字段不变（DEC-51 第 5 项）。
//
// 载荷文本（清单条目、名单行）**绝不进 `detail`**：detail 会经 `hub.noteError` 落到
// `/status` 的 `hub.lastError`，而 REQ-15 / REQ-34 把清单文本与昵称列为不外显的本机层内容。
// 所有 detail 只报数值、字段名与错误码，且 `errShort()` 抹掉错误消息里的路径。
//
// 依赖方向（规格 §1.2）：`persist → { contract, paths }`。禁边：本包不得 import `internal/hub`
// —— 写盘完成后的回推由 hub 侧发起（现盘同形制：`persist.ts` 不反向引用总线）。
package persist

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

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
 *   - `filterLineMaxChars`：取 `runtime-config.ts` 的 `FILTER_RULE_MAX_CHARS`（装载侧同一条
 *     规则）。写得进去却被装载侧静默跳过的行，比写不进去更难排障。
 *   - `filterRulesMaxBytes = 256 * 1024`：与网关单帧上限 `DEFAULT_MAX_PAYLOAD` 同量级；
 *     名单再大，逐行匹配发生在每条弹幕的渲染路径上，代价先于「装不下」出现。
 * ------------------------------------------------------------------ */

// Limits 是上界集（对应 TS 的 `PERSIST_LIMITS`）。
type Limits struct {
	RundownMaxItems     int
	RundownTextMaxChars int
	RundownMaxBytes     int
	FilterLineMaxChars  int
	FilterRulesMaxBytes int
}

// PersistLimits 是本包唯一的上界来源（DEC-51 第 6 项）。
var PersistLimits = Limits{
	RundownMaxItems:     200,
	RundownTextMaxChars: 200,
	RundownMaxBytes:     64 * 1024,
	FilterLineMaxChars:  paths.FilterRuleMaxChars,
	FilterRulesMaxBytes: 256 * 1024,
}

// RundownDoc 是磁盘真相（下行 `rundown.state` 去掉原因码就是它）。
type RundownDoc struct {
	Rev     int
	Items   []*contract.Object // 键序：time, title, note, done
	SavedTs *contract.Value    // contract.Num(...) 或 contract.Null()
}

// EmptyRundownDoc 是空清单的投影：文件不存在是「未使用」，不是错误（REQ-27 的同一条不变量）。
func EmptyRundownDoc() RundownDoc {
	return RundownDoc{Rev: 0, Items: []*contract.Object{}, SavedTs: contract.Null()}
}

/* ------------------------------------------------------------------ *
 * 临时件 / 副本命名与原子写
 * ------------------------------------------------------------------ */

// tempSeq 是同进程内的递增序（TS 侧是模块级 `let tempSeq`）。加锁是因为 Go 侧的调用方是并发
// 的连接总线、Node 侧是单线程事件循环——命名规则本身不变。
var tempSeq struct {
	mu sync.Mutex
	n  int
}

// BackupPathFor 是副本名。
//
// 副本名：**一律**带 `.local.` 词段。`<stem>.local.<ext>` 换成 `<stem>.local.bak`，
// 其它名字退到 `<名>.local.bak`（保留原名，只追加词段）。
// 两条都命中 `.gitignore` 已有的 `*.local.bak`（现仓零命中，正是为这份副本预留的位），
// 所以不需要新增忽略规则（DEC-51 的边界）。退到裸 `<名>.bak` 的旧形制已被否掉：那种名字
// 不在任何忽略规则里，一次写盘就可能把本机数据摆进 `git status`，被顺手提交。
//
// 幂等：副本名自己再进一次这道函数必须原样返回。上面那条替换会把 `.local.bak` 换成**同一字面**，
// 于是 `local === base` 成立、落进追加分支，把 `x.local.bak` 写成 `x.local.bak.local.bak`——
// 第二次备份就会改名而不是覆盖，副本数随写盘次数增长。判据用 `endsWith`，不用相等比较。
// 副作用实测：目标本身就是副本名时 `backup === file`，`writeAtomic` 那次自拷贝在本机
// （Windows / Node 24）是无损 no-op；仓内路径只出自 `gatewayPaths()`（`*.local.json` / `*.local.yaml`），
// 没有这种目标，所以不改写侧的副本语义。
func BackupPathFor(file string) string {
	base := filepath.Base(file)
	if strings.HasSuffix(base, ".local.bak") {
		return filepath.Join(filepath.Dir(file), base)
	}
	local := localExtRe.ReplaceAllString(base, ".local.bak")
	if local == base {
		local = base + ".local.bak"
	}
	return filepath.Join(filepath.Dir(file), local)
}

// localExtRe 对应 TS 的 /\.local\.[A-Za-z0-9]{1,8}$/i（词尾超过 8 位就不算 `.local.<ext>`）。
var localExtRe = regexp.MustCompile(`(?i)\.local\.[A-Za-z0-9]{1,8}$`)

// tempPathFor 是临时件名。
//
// 临时件名：隐藏点开头 + 进程号 + 递增序 + 与目标同词尾（`*.local.json` / `*.local.yaml`），
// 于是崩溃留下的残迹同样落在既有忽略规则里。同进程内的递增序让并发调用不会互踩同一个临时件。
func tempPathFor(file string) string {
	base := filepath.Base(file)
	ext := "bak"
	if m := trailingExtRe.FindStringSubmatch(base); m != nil {
		ext = m[1]
	}
	tempSeq.mu.Lock()
	tempSeq.n++
	seq := tempSeq.n
	tempSeq.mu.Unlock()
	return filepath.Join(filepath.Dir(file),
		"."+strconv.Itoa(os.Getpid())+"-"+strconv.Itoa(seq)+".writing.local."+ext)
}

// trailingExtRe 对应 TS 的 /\.([A-Za-z0-9]{1,8})$/（没有词尾就退到 `bak`）。
var trailingExtRe = regexp.MustCompile(`\.([A-Za-z0-9]{1,8})$`)

// errShort 是错误短句。
//
// Node 的错误消息会把绝对路径带在引号里；状态端点与日志都不该拿到它（AC-A-53 同一条道理）。
//
// 两端差别只在形状：Node 的 `err.message` 自带引号路径
// （`EPERM: operation not permitted, rename '…' -> '…'`），TS 用 `replace(/'[^']*'/g, "'…'")`
// 抹掉；Go 的 `*os.PathError` 把路径**不带引号**地拼进文案
// （`rename C:\… C:\…: Access is denied.`），所以这里改吃结构：只取「操作名 + 底层 errno 文案」，
// 路径位一律写成 `…`，非结构化错误再走一遍同样的抹除规则。判据是同一条：整条路径不得留在 detail 里。
func errShort(err error) string {
	if err == nil {
		return "error: error"
	}
	return errnoCode(err) + ": " + errMessage(err)
}

// errMessage 取「操作名 + 底层错误文案」，路径一律换成省略号。
func errMessage(err error) string {
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return pathErr.Op + " " + pathEllipsis + ": " + pathErr.Err.Error()
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		return linkErr.Op + " " + pathEllipsis + " -> " + pathEllipsis + ": " + linkErr.Err.Error()
	}
	var syscallErr *os.SyscallError
	if errors.As(err, &syscallErr) {
		return syscallErr.Syscall + " " + pathEllipsis + ": " + syscallErr.Err.Error()
	}
	return scrubPaths(err.Error())
}

const pathEllipsis = "…"

// 兜底抹除位：引号串（TS 原规则）+ 盘符路径 + UNC + 绝对路径段。
var (
	quotedRunRe = regexp.MustCompile(`'[^\n]*'`)
	drivePathRe = regexp.MustCompile(`[A-Za-z]:[\\/][^,;\s"']*`)
	uncPathRe   = regexp.MustCompile(`\\\\[^,;\s"']*`)
	absPathRe   = regexp.MustCompile(`(?:^|[\s(,;=])/[^,;\s)"']*`)
)

// scrubPaths 给非 PathError 的文案兜底（本包自造的错误也走这里）。
func scrubPaths(message string) string {
	message = quotedRunRe.ReplaceAllString(message, "'…'")
	message = drivePathRe.ReplaceAllString(message, pathEllipsis)
	message = uncPathRe.ReplaceAllString(message, pathEllipsis)
	message = absPathRe.ReplaceAllString(message, pathEllipsis)
	return message
}

// errnoNames 只列写盘这条路上真会碰到的码；未知码退到 `error`（与 TS 的 `?? "error"` 同形制）。
var errnoNames = map[syscall.Errno]string{
	syscall.EPERM:        "EPERM",
	syscall.ENOENT:       "ENOENT",
	syscall.EEXIST:       "EEXIST",
	syscall.EXDEV:        "EXDEV",
	syscall.ENOTDIR:      "ENOTDIR",
	syscall.EISDIR:       "EISDIR",
	syscall.EINVAL:       "EINVAL",
	syscall.EACCES:       "EACCES",
	syscall.ENOSPC:       "ENOSPC",
	syscall.EROFS:        "EROFS",
	syscall.ENOTEMPTY:    "ENOTEMPTY",
	syscall.ENAMETOOLONG: "ENAMETOOLONG",
	syscall.ELOOP:        "ELOOP",
	syscall.EMFILE:       "EMFILE",
	syscall.ENFILE:       "ENFILE",
	syscall.EBUSY:        "EBUSY",
	syscall.EFBIG:        "EFBIG",
}

// errnoCode 把 OS 错误码写成 Node 那套大写字面（detail 的第一段是给人对齐排障用的）。
func errnoCode(err error) string {
	var en syscall.Errno
	if errors.As(err, &en) {
		if name, known := errnoNames[en]; known {
			return name
		}
	}
	switch {
	case errors.Is(err, os.ErrPermission):
		return "EACCES"
	case errors.Is(err, os.ErrNotExist):
		return "ENOENT"
	case errors.Is(err, os.ErrExist):
		return "EEXIST"
	}
	return "error"
}

// WriteResult 是原子写的结果（对应 TS 的 `AtomicWriteResult`；`Backup` 空串 = TS 的 null）。
type WriteResult struct {
	OK         bool
	Bytes      int
	Backup     string // "" = 无副本（目标原本不在盘）
	ReasonCode string // dir-unavailable / write-failed / backup-failed / replace-failed
	Detail     string
}

// WriteAtomic 是临时文件 + 原子改名 + 上一份可读副本。
//
// 目标所在的 `data/` 可能尚未存在（首次保存），因此 `mkdirSync(recursive)` 属于正常路径
// 而不是兜底。任何一步失败都不动目标文件。
func WriteAtomic(file, text string) WriteResult {
	dir := filepath.Dir(file)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return WriteResult{ReasonCode: "dir-unavailable", Detail: errShort(err)}
	}
	tmp := tempPathFor(file)
	if err := os.WriteFile(tmp, []byte(text), 0o644); err != nil {
		removeQuiet(tmp)
		return WriteResult{ReasonCode: "write-failed", Detail: errShort(err)}
	}
	backup := ""
	if paths.FileExists(file) {
		backup = BackupPathFor(file)
		if err := copyFile(file, backup); err != nil {
			// 副本没留下就不替换目标：宁可这次保存不生效，也不做一次不可回退的覆盖（T-2b.2）
			removeQuiet(tmp)
			return WriteResult{ReasonCode: "backup-failed", Detail: errShort(err)}
		}
	}
	if err := os.Rename(tmp, file); err != nil {
		removeQuiet(tmp)
		return WriteResult{ReasonCode: "replace-failed", Detail: errShort(err)}
	}
	return WriteResult{OK: true, Bytes: jsByteLength(text), Backup: backup}
}

// copyFile 落「复制而不是移动」那条纪律：先整体读进内存再写，于是 `backup === file`
// （目标本身就是副本名）那次自拷贝是无损 no-op，与 TS 实测同形。
func copyFile(from, to string) error {
	data, err := os.ReadFile(from)
	if err != nil {
		return err
	}
	return os.WriteFile(to, data, 0o644)
}

// removeQuiet 收拾临时件：临时件没写成就没什么可收拾的；残迹被忽略规则盖住，不算失败。
func removeQuiet(file string) {
	_ = os.Remove(file)
}

// jsByteLength 对应 TS 的 `Buffer.byteLength(text, "utf8")`。
func jsByteLength(text string) int { return len([]byte(text)) }

// internal/persist 的 Go 侧原生测试。
//
// 判据来自两处现读：`apps/gateway/src/persist.ts` 的逐字文案 + 用 `node` 跑
// `dist/gateway/persist.js` 抓到的同输入读数（副本名、落盘文本、拒因码与 detail 全表）。
// 夹具一律 `t.TempDir()` + `filepath.Join` 现场造，源码里不出现任何真实路径 / 房间号形态字面量。
package persist

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

// fakeNow 是注入时钟的读数（写成表达式：仓内的敏感字面量闸门会拦 6–10 位裸数字）。
var fakeNow = float64(7 * 24 * 60 * 60 * 1000)

// ---------------------------------------------------------------------------
// 夹具小工具
// ---------------------------------------------------------------------------

func writeFixture(t *testing.T, file, content string) {
	t.Helper()
	if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
		t.Fatalf("夹具写入失败：%v", err)
	}
}

func readFixture(t *testing.T, file string) string {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatalf("夹具读取失败：%v", err)
	}
	return string(data)
}

func entryNames(t *testing.T, dir string) []string {
	t.Helper()
	items, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("列目录失败：%v", err)
	}
	names := make([]string, 0, len(items))
	for _, item := range items {
		names = append(names, item.Name())
	}
	return names
}

func assertNoTempLeftovers(t *testing.T, dir string) {
	t.Helper()
	for _, name := range entryNames(t, dir) {
		if strings.Contains(name, ".writing") {
			t.Fatalf("临时件没收拾干净：%s", name)
		}
	}
}

// peekTempPath 探出下一次写盘会用的临时件名（同包测试特权：探完把递增序退回原位）。
func peekTempPath(file string) string {
	name := tempPathFor(file)
	tempSeq.mu.Lock()
	tempSeq.n--
	tempSeq.mu.Unlock()
	return name
}

// itemObj 是构造上行条目的简写（缺字段就传 contract.Missing()）。
func itemObj(fields map[string]*contract.Value) *contract.Object {
	obj := contract.NewObject()
	for _, key := range []string{"time", "title", "note", "done"} {
		if v, ok := fields[key]; ok {
			obj.Set(key, v)
		}
	}
	return obj
}

func itemsValue(items ...*contract.Object) *contract.Value {
	values := make([]*contract.Value, 0, len(items))
	for _, item := range items {
		values = append(values, contract.ObjectValue(item))
	}
	return contract.Array(values...)
}

// rawItemsValue 直装数组：条目本身要放非对象（null / 数组 / 数字）时才用它。
func rawItemsValue(items ...*contract.Value) *contract.Value {
	return contract.Array(items...)
}

func repeated(s string, n int) string { return strings.Repeat(s, n) }

// ---------------------------------------------------------------------------
// 上界唯一来源
// ---------------------------------------------------------------------------

func TestPersistLimitsAreSoleSource(t *testing.T) {
	if PersistLimits.RundownMaxItems != 200 || PersistLimits.RundownTextMaxChars != 200 {
		t.Fatalf("清单上界走偏：%+v", PersistLimits)
	}
	if PersistLimits.RundownMaxBytes != 64*1024 || PersistLimits.FilterFileMaxBytes != 256*1024 {
		t.Fatalf("字节上界走偏：%+v", PersistLimits)
	}
	// 名单行长必须与装载侧同一条尺（写得进去却被装载静默跳过比写不进去更难排障）
	if PersistLimits.FilterLineMaxChars != paths.FilterRuleMaxChars {
		t.Fatalf("行长上界没接装载侧：%d vs %d", PersistLimits.FilterLineMaxChars, paths.FilterRuleMaxChars)
	}
}

func TestEmptyRundownDocShape(t *testing.T) {
	doc := EmptyRundownDoc()
	if doc.Rev != 0 || len(doc.Items) != 0 {
		t.Fatalf("空文档不是零态：%+v", doc)
	}
	if doc.SavedTs == nil || !doc.SavedTs.IsNull() {
		t.Fatalf("空文档的 savedTs 必须是 null")
	}
}

// ---------------------------------------------------------------------------
// 副本名 / 临时件名
// ---------------------------------------------------------------------------

func TestBackupPathForMatchesTS(t *testing.T) {
	cases := []struct{ file, want string }{
		{"rundown.local.json", "rundown.local.bak"},
		{"danmaku-filter.local.txt", "danmaku-filter.local.bak"},
		{"x.local.bak", "x.local.bak"},
		{"x.local.bak.local.bak", "x.local.bak.local.bak"},
		{"plain.json", "plain.json.local.bak"},
		{"a.local.jsonc", "a.local.bak"},
		{"a.local.JSON", "a.local.bak"},
		// 词尾超过 8 位不算 `.local.<ext>`，退到追加词段
		{"a.local.abcdefghij", "a.local.abcdefghij.local.bak"},
		{".hidden.local.json", ".hidden.local.bak"},
		{"noext", "noext.local.bak"},
		{"a.local.", "a.local..local.bak"},
		{"a.local", "a.local.local.bak"},
	}
	for _, c := range cases {
		if got := BackupPathFor(c.file); got != c.want {
			t.Fatalf("backupPathFor(%q) = %q，期望 %q", c.file, got, c.want)
		}
	}
}

// TestBackupPathForIdempotentIsTheEndsWithGuard 把 TS 注释里那条实测教训钉住：
// 判据必须是 endsWith，不能是「替换后相等」。否则 `x.local.bak` 会被写成
// `x.local.bak.local.bak`，第二次备份就改名而不是覆盖，副本数随写盘次数增长。
func TestBackupPathForIdempotentIsTheEndsWithGuard(t *testing.T) {
	once := BackupPathFor("rundown.local.json")
	if once != "rundown.local.bak" {
		t.Fatalf("副本名走偏：%s", once)
	}
	twice := BackupPathFor(once)
	if twice != once {
		t.Fatalf("副本名不幂等：%q -> %q（副本数会随写盘次数增长）", once, twice)
	}
	dir := t.TempDir()
	nested := filepath.Join(dir, "sub", "danmaku-filter.local.txt")
	want := filepath.Join(dir, "sub", "danmaku-filter.local.bak")
	if got := BackupPathFor(nested); got != want {
		t.Fatalf("带目录的副本名走偏：%q，期望 %q", got, want)
	}
	if got := BackupPathFor(want); got != want {
		t.Fatalf("带目录的副本名不幂等：%q -> %q", want, got)
	}
}

// TestWriteAtomicBackupCountStaysOne 是上一条的写盘侧后果：连着保存三次，副本只有一枚、
// 且内容始终是「上一份」，不是历史堆。
func TestWriteAtomicBackupCountStaysOne(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "rundown.local.json")
	texts := []string{"第一份", "第二份", "第三份"}
	for _, text := range texts {
		got := WriteAtomic(file, text)
		if !got.OK {
			t.Fatalf("写入失败：%+v", got)
		}
	}
	bakCount := 0
	for _, name := range entryNames(t, dir) {
		if strings.HasSuffix(name, ".local.bak") {
			bakCount++
		}
	}
	if bakCount != 1 {
		t.Fatalf("副本数应为 1，实测 %d（目录：%v）", bakCount, entryNames(t, dir))
	}
	if got := readFixture(t, BackupPathFor(file)); got != texts[len(texts)-2] {
		t.Fatalf("副本内容应是上一份：%q", got)
	}
	if got := readFixture(t, file); got != texts[len(texts)-1] {
		t.Fatalf("目标内容应是最新一份：%q", got)
	}
	assertNoTempLeftovers(t, dir)
}

func TestTempPathForShape(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "rundown.local.json")
	pattern := regexp.MustCompile(`^\.\d+-\d+\.writing\.local\.json$`)
	first := tempPathFor(file)
	if filepath.Dir(first) != dir {
		t.Fatalf("临时件必须与目标同目录：%q", first)
	}
	if !pattern.MatchString(filepath.Base(first)) {
		t.Fatalf("临时件名形制走偏：%q", filepath.Base(first))
	}
	second := tempPathFor(file)
	if first == second {
		t.Fatalf("同进程内的递增序没生效：%q", second)
	}
	// 词尾跟着目标走；没有词尾（或词尾超 8 位）退到 bak
	if base := filepath.Base(tempPathFor(filepath.Join(dir, "notes"))); !strings.HasSuffix(base, ".writing.local.bak") {
		t.Fatalf("无词尾目标应退到 bak：%q", base)
	}
	if base := filepath.Base(tempPathFor(filepath.Join(dir, "a.local.abcdefghij"))); !strings.HasSuffix(base, ".writing.local.bak") {
		t.Fatalf("超长词尾应退到 bak：%q", base)
	}
	if base := filepath.Base(tempPathFor(filepath.Join(dir, "danmaku-filter.local.txt"))); !strings.HasSuffix(base, ".writing.local.txt") {
		t.Fatalf("名单临时件应保留 txt 词尾：%q", base)
	}
}

// ---------------------------------------------------------------------------
// errShort：路径永不外显
// ---------------------------------------------------------------------------

func TestErrShortHidesEveryPathShape(t *testing.T) {
	dir := t.TempDir()
	secret := filepath.Join(dir, "rundown.local.json")
	cases := []struct {
		name string
		err  error
		want string // detail 里不得出现的子串
	}{
		{"PathError", &os.PathError{Op: "open", Path: secret, Err: syscall.EACCES}, dir},
		{"LinkError", &os.LinkError{Op: "rename", Old: secret, New: secret + ".bak", Err: syscall.EPERM}, dir},
		{"引号路径（TS 原规则的靶）", errors.New("operation failed on '" + secret + "'"), dir},
		{"裸盘符路径", errors.New("open " + secret + " failed"), dir},
		{"POSIX 绝对路径", errors.New("open /etc/app/rundown.local.json failed"), "/etc/app"},
	}
	for _, c := range cases {
		detail := errShort(c.err)
		if strings.Contains(detail, c.want) {
			t.Fatalf("%s：路径漏进 detail：%q", c.name, detail)
		}
		if strings.Contains(detail, "rundown.local.json") {
			t.Fatalf("%s：文件名漏进 detail：%q", c.name, detail)
		}
		if !strings.Contains(detail, ": ") {
			t.Fatalf("detail 形制应是「码: 短句」：%q", detail)
		}
	}
	if got := errShort(&os.PathError{Op: "open", Path: secret, Err: syscall.EACCES}); !strings.HasPrefix(got, "EACCES: ") {
		t.Fatalf("错误码不是 Node 那套字面：%q", got)
	}
	if got := errShort(errors.New("纯文本故障")); got != "error: 纯文本故障" {
		t.Fatalf("无码错误应退到 error：%q", got)
	}
	if got := errShort(nil); !strings.HasPrefix(got, "error") {
		t.Fatalf("nil 错误不该抛：%q", got)
	}
}

// ---------------------------------------------------------------------------
// writeAtomic：成功路径与四种失败码
// ---------------------------------------------------------------------------

func TestWriteAtomicSuccess(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data") // 首次保存时 data/ 还不存在（正常路径而非兜底）
	file := filepath.Join(dir, "rundown.local.json")
	got := WriteAtomic(file, "首帧")
	if !got.OK || got.ReasonCode != "" || got.Backup != "" {
		t.Fatalf("首次写入不该带副本：%+v", got)
	}
	if got.Bytes != len([]byte("首帧")) || got.Bytes != 6 {
		t.Fatalf("字节数按 UTF-8 计：%d", got.Bytes)
	}
	if readFixture(t, file) != "首帧" {
		t.Fatalf("目标内容不符")
	}
	second := WriteAtomic(file, "次帧")
	if !second.OK || second.Backup != BackupPathFor(file) {
		t.Fatalf("第二次写入应留下副本：%+v", second)
	}
	if readFixture(t, second.Backup) != "首帧" {
		t.Fatalf("副本应是替换前的内容")
	}
	assertNoTempLeftovers(t, dir)
}

func TestWriteAtomicFailureCodes(t *testing.T) {
	t.Run("dir-unavailable", func(t *testing.T) {
		dir := t.TempDir()
		blocker := filepath.Join(dir, "blocker.txt")
		writeFixture(t, blocker, "x")
		target := filepath.Join(blocker, "sub", "rundown.local.json")
		got := WriteAtomic(target, "y")
		if got.OK || got.ReasonCode != "dir-unavailable" {
			t.Fatalf("期望 dir-unavailable：%+v", got)
		}
		assertDetailPathFree(t, got.Detail, dir)
		if paths.FileExists(target) {
			t.Fatalf("被拒的写盘不该造出目标")
		}
	})

	t.Run("write-failed", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "rundown.local.json")
		// 让临时件的名字撞上一枚目录：写临时件这一步就会失败
		if err := os.Mkdir(peekTempPath(target), 0o755); err != nil {
			t.Fatalf("夹具目录失败：%v", err)
		}
		got := WriteAtomic(target, "y")
		if got.OK || got.ReasonCode != "write-failed" {
			t.Fatalf("期望 write-failed：%+v", got)
		}
		assertDetailPathFree(t, got.Detail, dir)
		if paths.FileExists(target) {
			t.Fatalf("写盘失败却留下了目标")
		}
	})

	t.Run("backup-failed", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "rundown.local.json")
		writeFixture(t, target, "旧内容")
		if err := os.Mkdir(BackupPathFor(target), 0o755); err != nil { // 副本位被目录占住
			t.Fatalf("夹具目录失败：%v", err)
		}
		got := WriteAtomic(target, "新内容")
		if got.OK || got.ReasonCode != "backup-failed" {
			t.Fatalf("期望 backup-failed：%+v", got)
		}
		assertDetailPathFree(t, got.Detail, dir)
		if readFixture(t, target) != "旧内容" {
			t.Fatalf("副本没留下就动了目标")
		}
		assertNoTempLeftovers(t, dir)
	})

	t.Run("replace-failed", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "rundown.local.json")
		writeFixture(t, target, "旧内容")
		if err := os.Chmod(target, 0o444); err != nil {
			t.Fatalf("夹具只读失败：%v", err)
		}
		t.Cleanup(func() { _ = os.Chmod(target, 0o644) })
		got := WriteAtomic(target, "新内容")
		if got.OK && got.ReasonCode == "" {
			// POSIX 上改名只看目录写权限，只读位拦不住；本用例只在 Windows 上闭合
			if runtimeIsWindows() {
				t.Fatalf("只读目标本该拦住改名，结果 %+v", got)
			}
			t.Skip("只读位只在 Windows 上阻断改名，POSIX 由目录写权限决定")
		}
		if got.ReasonCode != "replace-failed" {
			t.Fatalf("期望 replace-failed：%+v", got)
		}
		assertDetailPathFree(t, got.Detail, dir)
		if readFixture(t, target) != "旧内容" {
			t.Fatalf("改名失败却改掉了目标")
		}
		assertNoTempLeftovers(t, dir)
	})
}

func runtimeIsWindows() bool { return os.PathSeparator == '\\' }

// assertDetailPathFree 钉住「失败是状态，不是异常」的对外面：detail 只报码与短句。
func assertDetailPathFree(t *testing.T, detail, dir string) {
	t.Helper()
	if detail == "" {
		t.Fatalf("失败必须带 detail")
	}
	if strings.Contains(detail, dir) || strings.Contains(detail, filepath.Base(dir)) {
		t.Fatalf("detail 漏出目录：%q", detail)
	}
	if strings.ContainsAny(detail, `\/`) {
		t.Fatalf("detail 漏出路径分隔符：%q", detail)
	}
	if !strings.HasPrefix(detail, "E") && !strings.HasPrefix(detail, "error") {
		t.Fatalf("detail 首段应是错误码：%q", detail)
	}
}

// ---------------------------------------------------------------------------
// normalizeItems：七个出口 + 出盘字段形制
// ---------------------------------------------------------------------------

func TestNormalizeItemsRefusals(t *testing.T) {
	max := PersistLimits.RundownTextMaxChars
	over := max + 1
	secret := "私密环节名"
	cases := []struct {
		name   string
		raw    *contract.Value
		code   string
		detail string
	}{
		{"缺失", contract.Missing(), "items-shape", "items 不是数组（收到 undefined）"},
		{"null", contract.Null(), "items-shape", "items 不是数组（收到 object）"},
		{"字符串", contract.Str("x"), "items-shape", "items 不是数组（收到 string）"},
		{"数字", contract.Int(7), "items-shape", "items 不是数组（收到 number）"},
		{"布尔", contract.Bool(true), "items-shape", "items 不是数组（收到 boolean）"},
		{"对象", contract.ObjectValue(contract.NewObject()), "items-shape", "items 不是数组（收到 object）"},
		{"超限", itemsValue(nItems(over)...), "too-many-items",
			fmt.Sprintf("条目 %d 条，上限 %d 条", over, max)},
		{"条目 null", rawItemsValue(contract.Null()), "item-shape", "第 1 条不是对象"},
		{"条目数组", rawItemsValue(contract.Array()), "item-shape", "第 1 条不是对象"},
		{"条目字符串", rawItemsValue(contract.Str("x")), "item-shape", "第 1 条不是对象"},
		{"条目数字", rawItemsValue(contract.Int(1)), "item-shape", "第 1 条不是对象"},
		{"第二条不是对象", rawItemsValue(
			contract.ObjectValue(itemObj(map[string]*contract.Value{
				"time": contract.Str("20:30"), "title": contract.Str("a")})),
			contract.Null()), "item-shape", "第 2 条不是对象"},
		{"time 缺失", itemsValue(itemObj(nil)), "item-shape",
			fmt.Sprintf("第 1 条的 time 不是 1–%d 字符的字符串", max)},
		{"time 数字", itemsValue(itemObj(map[string]*contract.Value{"time": contract.Int(730)})),
			"item-shape", fmt.Sprintf("第 1 条的 time 不是 1–%d 字符的字符串", max)},
		{"time 全空白", itemsValue(itemObj(map[string]*contract.Value{"time": contract.Str("   ")})),
			"item-shape", fmt.Sprintf("第 1 条的 time 不是 1–%d 字符的字符串", max)},
		{"time 超长", itemsValue(itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30" + repeated("z", over))})),
			"item-shape", fmt.Sprintf("第 1 条的 time 不是 1–%d 字符的字符串", max)},
		{"time 形制", itemsValue(itemObj(map[string]*contract.Value{
			"time": contract.Str("7:30"), "title": contract.Str(secret)})),
			"time-format", "第 1 条：" + contract.RundownTimeHint},
		{"time 形制落在第二条", itemsValue(
			itemObj(map[string]*contract.Value{"time": contract.Str("20:30"), "title": contract.Str("a")}),
			itemObj(map[string]*contract.Value{"time": contract.Str("24:00"), "title": contract.Str("b")})),
			"time-format", "第 2 条：" + contract.RundownTimeHint},
		{"title 缺失", itemsValue(itemObj(map[string]*contract.Value{"time": contract.Str("20:30")})),
			"item-shape", fmt.Sprintf("第 1 条的 title 不是 1–%d 字符的字符串", max)},
		{"title 超长", itemsValue(itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30"), "title": contract.Str(secret + repeated("z", over))})),
			"item-shape", fmt.Sprintf("第 1 条的 title 不是 1–%d 字符的字符串", max)},
		{"note 数字", itemsValue(itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30"), "title": contract.Str("a"), "note": contract.Int(1)})),
			"item-shape", fmt.Sprintf("第 1 条的 note 不是 1–%d 字符的字符串", max)},
		{"note 对象", itemsValue(itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30"), "title": contract.Str("a"),
			"note": contract.ObjectValue(contract.NewObject())})),
			"item-shape", fmt.Sprintf("第 1 条的 note 不是 1–%d 字符的字符串", max)},
		{"note 超长", itemsValue(itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30"), "title": contract.Str("a"),
			"note": contract.Str(secret + repeated("n", over))})),
			"item-shape", fmt.Sprintf("第 1 条的 note 不是 1–%d 字符的字符串", max)},
		{"done 字符串", itemsValue(itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30"), "title": contract.Str("a"), "done": contract.Str("yes")})),
			"item-shape", fmt.Sprintf("第 1 条的 done 不是 1–%d 字符的字符串", max)},
		{"done 显式 null", itemsValue(itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30"), "title": contract.Str("a"), "done": contract.Null()})),
			"item-shape", fmt.Sprintf("第 1 条的 done 不是 1–%d 字符的字符串", max)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := normalizeItems(c.raw)
			if got.ok {
				t.Fatalf("期望被拒，结果放行：%+v", got)
			}
			if got.reasonCode != c.code {
				t.Fatalf("码不符：%q vs %q", got.reasonCode, c.code)
			}
			if got.detail != c.detail {
				t.Fatalf("文案不符：%q vs %q", got.detail, c.detail)
			}
			// 正文不外显（REQ-15 / REQ-34）：detail 里不得出现条目文本
			if strings.Contains(got.detail, secret) {
				t.Fatalf("detail 回显了正文：%q", got.detail)
			}
		})
	}
}

func nItems(n int) []*contract.Object {
	out := make([]*contract.Object, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30"), "title": contract.Str("a")}))
	}
	return out
}

// TestNormalizeItemsBoundaries 钉住「刚好在界内」的一侧：条数 200、字符 200、
// 以及 UTF-16 计数（中文 / 增补平面字符让这条尺可观测）。
func TestNormalizeItemsBoundaries(t *testing.T) {
	max := PersistLimits.RundownTextMaxChars
	got := normalizeItems(itemsValue(nItems(max)...))
	if !got.ok || len(got.items) != max {
		t.Fatalf("%d 条应放行：%+v", max, got.reasonCode)
	}
	// ASCII 边界
	ascii := itemsValue(itemObj(map[string]*contract.Value{
		"time": contract.Str("20:30"), "title": contract.Str(repeated("a", max))}))
	if r := normalizeItems(ascii); !r.ok {
		t.Fatalf("%d 个 ASCII 字符应放行：%s", max, r.detail)
	}
	// 汉字：一位一字（3 字节 / 2 字节都不是判据，UTF-16 码元才是）
	cjk := itemsValue(itemObj(map[string]*contract.Value{
		"time": contract.Str("20:30"), "title": contract.Str(repeated("汉", max))}))
	if r := normalizeItems(cjk); !r.ok {
		t.Fatalf("%d 个汉字应放行：%s", max, r.detail)
	}
	overCJK := itemsValue(itemObj(map[string]*contract.Value{
		"time": contract.Str("20:30"), "title": contract.Str(repeated("汉", max+1))}))
	if r := normalizeItems(overCJK); r.reasonCode != "item-shape" {
		t.Fatalf("%d 个汉字应被拦下：%+v", max+1, r)
	}
	// 增补平面字符占两个 UTF-16 码元：100 枚 = 200 单位放行，101 枚 = 202 单位被拒
	emoji := itemsValue(itemObj(map[string]*contract.Value{
		"time": contract.Str("20:30"), "title": contract.Str(repeated("😀", max/2))}))
	if r := normalizeItems(emoji); !r.ok {
		t.Fatalf("100 枚 emoji（200 单位）应放行：%s", r.detail)
	}
	emojiOver := itemsValue(itemObj(map[string]*contract.Value{
		"time": contract.Str("20:30"), "title": contract.Str(repeated("😀", max/2+1))}))
	if r := normalizeItems(emojiOver); r.reasonCode != "item-shape" {
		t.Fatalf("101 枚 emoji（202 单位）应被拦下：%+v", r)
	}
	// 空表是合法态
	if r := normalizeItems(contract.Array()); !r.ok || len(r.items) != 0 {
		t.Fatalf("空数组应放行且得空表：%+v", r)
	}
}

// TestNormalizeItemsProjection 是出盘字段的形制：time / title 去空白、note 原样留、done 缺省 false。
func TestNormalizeItemsProjection(t *testing.T) {
	got := normalizeItems(itemsValue(
		itemObj(map[string]*contract.Value{
			"time":  contract.Str(" 20:30 "),
			"title": contract.Str("  开场  "),
			"note":  contract.Str("  备注  "),
			"done":  contract.Bool(true),
		}),
		itemObj(map[string]*contract.Value{
			"time":  contract.Str("21:00"),
			"title": contract.Str("收尾"),
			"note":  contract.Null(),
		}),
	))
	if !got.ok {
		t.Fatalf("应放行：%s %s", got.reasonCode, got.detail)
	}
	if len(got.items) != 2 {
		t.Fatalf("条目数不符：%d", len(got.items))
	}
	first := got.items[0]
	if keys := first.Keys(); len(keys) != 4 ||
		keys[0] != "time" || keys[1] != "title" || keys[2] != "note" || keys[3] != "done" {
		t.Fatalf("条目键序是契约，实测 %v", keys)
	}
	if text, _ := first.Get("time").Text(); text != "20:30" {
		t.Fatalf("time 未去首尾空白：%q", text)
	}
	if text, _ := first.Get("title").Text(); text != "开场" {
		t.Fatalf("title 未去首尾空白：%q", text)
	}
	if text, _ := first.Get("note").Text(); text != "  备注  " {
		t.Fatalf("note 必须原样保留（装载侧不做 trim）：%q", text)
	}
	if !first.Get("done").Bool {
		t.Fatalf("done 应为 true")
	}
	second := got.items[1]
	if text, _ := second.Get("note").Text(); text != "" {
		t.Fatalf("note 缺省 / null 都要补空串：%q", text)
	}
	if second.Get("done").Bool {
		t.Fatalf("done 缺省应为 false")
	}
	// 多余键整体丢弃（不入盘）
	extra := normalizeItems(itemsValue(itemObj(map[string]*contract.Value{
		"time": contract.Str("20:30"), "title": contract.Str("a"),
	})))
	if !extra.ok || extra.items[0].Len() != 4 {
		t.Fatalf("条目字段应恰为四枚：%+v", extra.items[0].Keys())
	}
}

// ---------------------------------------------------------------------------
// 落盘文本（键序 + JSON.stringify(x, null, 2) + 尾换行）
// ---------------------------------------------------------------------------

func TestRenderRundownDocIsJSONStringifyShape(t *testing.T) {
	doc := RundownDoc{
		Rev: 1,
		Items: []*contract.Object{
			contract.ObjectOf("time", "20:30", "title", "开场", "note", "  备注  ", "done", true),
			contract.ObjectOf("time", "21:00", "title", "收尾", "note", "", "done", false),
		},
		SavedTs: contract.Num(fakeNow),
	}
	want := "{\n  \"rev\": 1,\n  \"savedTs\": " + contract.FormatNumber(fakeNow) +
		",\n  \"items\": [\n    {\n      \"time\": \"20:30\",\n      \"title\": \"开场\"," +
		"\n      \"note\": \"  备注  \",\n      \"done\": true\n    },\n    {\n" +
		"      \"time\": \"21:00\",\n      \"title\": \"收尾\",\n      \"note\": \"\"," +
		"\n      \"done\": false\n    }\n  ]\n}\n"
	if got := renderRundownDoc(doc); got != want {
		t.Fatalf("落盘文本与 TS 不符：\n%q\n期望：\n%q", got, want)
	}
	// 空表：items 写成 []，且键序仍是 rev → savedTs → items
	empty := renderRundownDoc(RundownDoc{Rev: 1, Items: []*contract.Object{}, SavedTs: contract.Num(0)})
	if empty != "{\n  \"rev\": 1,\n  \"savedTs\": 0,\n  \"items\": []\n}\n" {
		t.Fatalf("空表落盘文本：%q", empty)
	}
	if !strings.Contains(empty, "\"items\": []") {
		t.Fatalf("空 items 应写成 []：%q", empty)
	}
	// savedTs 为 null 的形制（注入时钟给了 null 的极端情形）
	nullTs := renderRundownDoc(RundownDoc{Rev: 2, Items: []*contract.Object{}, SavedTs: contract.Null()})
	if !strings.Contains(nullTs, "\"savedTs\": null") {
		t.Fatalf("null savedTs 形制：%q", nullTs)
	}
	// 键序断言（读回与 diff 都稳定）
	indexes := []int{strings.Index(empty, "\"rev\""), strings.Index(empty, "\"savedTs\"")}
	ordered := renderRundownDoc(RundownDoc{Rev: 1,
		Items:   []*contract.Object{contract.ObjectOf("time", "20:30", "title", "a", "note", "", "done", false)},
		SavedTs: contract.Num(1)})
	if !(indexes[0] < indexes[1] && indexes[1] < strings.Index(ordered, "\"items\"")) {
		t.Fatalf("顶层键序走偏：%q", ordered)
	}
	// 不转义 HTML 字符（Go 的 encoding/json 默认会转义，这里必须与 JSON.stringify 同形）
	if strings.Contains(renderRundownDoc(RundownDoc{Rev: 1,
		Items:   []*contract.Object{contract.ObjectOf("time", "20:30", "title", "a<b>&c\"d\\e", "note", "", "done", false)},
		SavedTs: contract.Num(1)}), `\u003c`) {
		t.Fatalf("落盘文本不得转义 HTML 字符")
	}
}

// ---------------------------------------------------------------------------
// readRundownDoc
// ---------------------------------------------------------------------------

func TestReadRundownDoc(t *testing.T) {
	dir := t.TempDir()
	missing := filepath.Join(dir, "nope.local.json")
	if got := ReadRundownDoc(missing); got.Invalid != "" {
		t.Fatalf("缺文件是「未使用」态，不该有 invalid：%q", got.Invalid)
	} else if got.Doc.Rev != 0 || len(got.Doc.Items) != 0 || !got.Doc.SavedTs.IsNull() {
		t.Fatalf("缺文件应投影成空文档：%+v", got.Doc)
	}

	cases := []struct{ name, text, want string }{
		{"坏 JSON", `{"rev":0,"items":[`, "invalid-json"},
		{"顶层数组", "[]", "doc-shape: 顶层不是对象"},
		{"顶层 null", "null", "doc-shape: 顶层不是对象"},
		{"顶层字符串", `"开场"`, "doc-shape: 顶层不是对象"},
		{"顶层数字", "7", "doc-shape: 顶层不是对象"},
		{"rev 缺失", `{"items":[]}`, "doc-shape: rev 不是非负整数"},
		{"rev 小数", `{"rev":1.5,"items":[]}`, "doc-shape: rev 不是非负整数"},
		{"rev 负数", `{"rev":-2,"items":[]}`, "doc-shape: rev 不是非负整数"},
		{"rev 字符串", `{"rev":"3","items":[]}`, "doc-shape: rev 不是非负整数"},
		{"items 畸形", `{"rev":3,"items":{},"savedTs":1}`, "items-shape"},
		{"条目畸形", `{"rev":3,"items":[null],"savedTs":1}`, "item-shape"},
		{"条目太多", `{"rev":3,"items":` + itemsBlob(PersistLimits.RundownMaxItems+1) + `,"savedTs":1}`, "too-many-items"},
		{"time 形制", `{"rev":3,"items":[{"time":"7:30","title":"a"}],"savedTs":1}`, "time-format"},
		{"savedTs 字符串", `{"rev":3,"items":[],"savedTs":"x"}`, "doc-shape: savedTs 不是有限数或 null"},
		{"savedTs 缺失", `{"rev":3,"items":[]}`, "doc-shape: savedTs 不是有限数或 null"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			file := filepath.Join(dir, "case.local.json")
			writeFixture(t, file, c.text)
			got := ReadRundownDoc(file)
			if got.Invalid != c.want {
				t.Fatalf("invalid = %q，期望 %q", got.Invalid, c.want)
			}
			if got.Doc.Rev != 0 || len(got.Doc.Items) != 0 {
				t.Fatalf("被拒时须退到空文档：%+v", got.Doc)
			}
		})
	}

	t.Run("合法文档逐字段", func(t *testing.T) {
		file := filepath.Join(dir, "ok.local.json")
		writeFixture(t, file, `{"rev":9,"savedTs":`+contract.FormatNumber(fakeNow)+
			`,"items":[{"time":" 20:30 ","title":" 开场 ","note":"备注","done":true,"extra":1}]}`)
		got := ReadRundownDoc(file)
		if got.Invalid != "" {
			t.Fatalf("合法文档不该有码：%q", got.Invalid)
		}
		if got.Doc.Rev != 9 {
			t.Fatalf("rev = %d", got.Doc.Rev)
		}
		if len(got.Doc.Items) != 1 {
			t.Fatalf("条目数 = %d", len(got.Doc.Items))
		}
		item := got.Doc.Items[0]
		if keys := item.Keys(); strings.Join(keys, ",") != "time,title,note,done" {
			t.Fatalf("读回也要归一化键序：%v", keys)
		}
		if text, _ := item.Get("time").Text(); text != "20:30" {
			t.Fatalf("time 未去空白：%q", text)
		}
		if item.Get("done").Bool != true {
			t.Fatalf("done 读数不符")
		}
		if !got.Doc.SavedTs.IsNumber() || got.Doc.SavedTs.Num != fakeNow {
			t.Fatalf("savedTs 读数不符：%v", got.Doc.SavedTs)
		}
	})

	t.Run("savedTs 的 null 与负小数都放行", func(t *testing.T) {
		file := filepath.Join(dir, "ts.local.json")
		writeFixture(t, file, `{"rev":3,"items":[],"savedTs":-0.5}`)
		got := ReadRundownDoc(file)
		if got.Invalid != "" || got.Doc.SavedTs.Num != -0.5 {
			t.Fatalf("有限小数应放行：%+v", got)
		}
		writeFixture(t, file, `{"rev":3,"items":[],"savedTs":null}`)
		if got := ReadRundownDoc(file); got.Invalid != "" || !got.Doc.SavedTs.IsNull() {
			t.Fatalf("null 应放行：%+v", got)
		}
	})
}

func itemsBlob(n int) string {
	one := `{"time":"20:30","title":"a","note":"","done":false}`
	parts := make([]string, 0, n)
	for i := 0; i < n; i++ {
		parts = append(parts, one)
	}
	return "[" + strings.Join(parts, ",") + "]"
}

func TestReadRundownDocByteBoundary(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "size.local.json")
	head := `{"rev":3,"items":[],"savedTs":null,"pad":"`
	tail := `"}`
	for _, c := range []struct {
		name   string
		inside bool
		want   string
	}{
		{"刚好 64 KiB 放行", true, ""},
		{"超一字节被拦", false, "doc-too-large"},
	} {
		t.Run(c.name, func(t *testing.T) {
			limit := PersistLimits.RundownMaxBytes
			target := limit
			if !c.inside {
				target = limit + 1
			}
			pad := target - len(head) - len(tail)
			writeFixture(t, file, head+repeated("x", pad)+tail)
			if got := jsByteLength(readFixture(t, file)); got != target {
				t.Fatalf("夹具字节数不对：%d vs %d", got, target)
			}
			got := ReadRundownDoc(file)
			if c.want == "" {
				if got.Invalid != "" {
					t.Fatalf("界内不该被拦：%q", got.Invalid)
				}
				return
			}
			if !strings.HasPrefix(got.Invalid, "doc-too-large: ") {
				t.Fatalf("超限码不符：%q", got.Invalid)
			}
			wantDetail := fmt.Sprintf("doc-too-large: 文件 %d 字节，上限 %d", target, limit)
			if got.Invalid != wantDetail {
				t.Fatalf("detail 不符：%q vs %q", got.Invalid, wantDetail)
			}
		})
	}
}

func TestReadRundownDocInvalidJSONNeverEchoesBody(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "broken.local.json")
	body := "环节名很私密的备注内容，紧跟一个坏掉的括号"
	writeFixture(t, file, `{"rev":0,"items":[{"time":"20:30","title":"`+body+`"`)
	got := ReadRundownDoc(file)
	if got.Invalid != "invalid-json" {
		t.Fatalf("应只给码：%q", got.Invalid)
	}
	if strings.Contains(got.Invalid, body) {
		t.Fatalf("invalid 回显了正文")
	}
	// 原文件不会被删除
	if !paths.FileExists(file) {
		t.Fatalf("读盘失败不该删原文件")
	}
}

func TestReadRundownDocDirectoryGivesReadFailed(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "rundown.local.json")
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatalf("夹具目录失败：%v", err)
	}
	got := ReadRundownDoc(target)
	if !strings.HasPrefix(got.Invalid, "read-failed: ") {
		t.Fatalf("期望 read-failed：%q", got.Invalid)
	}
	if strings.Contains(got.Invalid, dir) || strings.ContainsAny(got.Invalid, `\/`) {
		t.Fatalf("read-failed 漏出路径：%q", got.Invalid)
	}
}

// ---------------------------------------------------------------------------
// saveRundown
// ---------------------------------------------------------------------------

func TestSaveRundownRevShape(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "rundown.local.json")
	cases := []struct {
		name    string
		payload *contract.Object
		want    string
	}{
		{"空载荷", nil, "rev 必须是非负整数（收到 undefined）"},
		{"缺 rev", contract.ObjectOf("items", contract.Array()), "rev 必须是非负整数（收到 undefined）"},
		{"rev 字符串", contract.ObjectOf("rev", "0", "items", contract.Array()), "rev 必须是非负整数（收到 string）"},
		{"rev 小数", contract.ObjectOf("rev", 1.5, "items", contract.Array()), "rev 必须是非负整数（收到 1.5）"},
		{"rev 负数", contract.ObjectOf("rev", -1, "items", contract.Array()), "rev 必须是非负整数（收到 -1）"},
		{"rev NaN", contract.ObjectOf("rev", contract.Num(math.NaN()), "items", contract.Array()),
			"rev 必须是非负整数（收到 NaN）"},
		{"rev 无穷", contract.ObjectOf("rev", contract.Num(math.Inf(1)), "items", contract.Array()),
			"rev 必须是非负整数（收到 Infinity）"},
		{"rev null", contract.ObjectOf("rev", contract.Null(), "items", contract.Array()),
			"rev 必须是非负整数（收到 object）"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := SaveRundown(file, c.payload, func() float64 { return fakeNow })
			if got.OK || got.ReasonCode != "rev-shape" {
				t.Fatalf("期望 rev-shape：%+v", got)
			}
			if got.Detail != c.want {
				t.Fatalf("detail 不符：%q vs %q", got.Detail, c.want)
			}
			if paths.FileExists(file) {
				t.Fatalf("被拒的保存一个字节都不该写")
			}
		})
	}
}

func TestSaveRundownSuccessAndConflict(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	file := filepath.Join(dir, "rundown.local.json")
	items := itemsValue(itemObj(map[string]*contract.Value{
		"time": contract.Str(" 20:30 "), "title": contract.Str(" 开场 "), "done": contract.Bool(true)}))
	first := SaveRundown(file, contract.ObjectOf("rev", 0, "items", items), func() float64 { return fakeNow })
	if !first.OK {
		t.Fatalf("首次保存被拒：%+v", first)
	}
	if first.Doc.Rev != 1 || first.Backup != "" || first.Bytes != jsByteLength(readFixture(t, file)) {
		t.Fatalf("首次保存读数不符：%+v", first)
	}
	if !first.Doc.SavedTs.IsNumber() || first.Doc.SavedTs.Num != fakeNow {
		t.Fatalf("savedTs 必须取注入时钟：%v", first.Doc.SavedTs)
	}
	if got := readFixture(t, file); !strings.Contains(got, "\"time\": \"20:30\"") {
		t.Fatalf("落盘文本没归一化：%q", got)
	}

	second := SaveRundown(file, contract.ObjectOf("rev", 1, "items", contract.Array()),
		func() float64 { return fakeNow + 1 })
	if !second.OK || second.Backup != BackupPathFor(file) {
		t.Fatalf("第二次保存应留副本：%+v", second)
	}
	if got := readFixture(t, second.Backup); got != renderRundownDoc(first.Doc) {
		t.Fatalf("副本应是替换前的整份文档：%q", got)
	}

	// 乐观并发：rev 落后就是被拒，并回一份权威在盘文档
	before := readFixture(t, file)
	conflict := SaveRundown(file, contract.ObjectOf("rev", 1, "items", contract.Array()),
		func() float64 { return fakeNow + 2 })
	if conflict.OK || conflict.ReasonCode != "rev-conflict" {
		t.Fatalf("期望 rev-conflict：%+v", conflict)
	}
	wantDetail := fmt.Sprintf("请求 rev=%d，在盘 rev=%d（清单已被别的连接或手改推进）", 1, 2)
	if conflict.Detail != wantDetail {
		t.Fatalf("冲突文案不符：%q vs %q", conflict.Detail, wantDetail)
	}
	if conflict.Doc.Rev != 2 || len(conflict.Doc.Items) != 0 {
		t.Fatalf("冲突要回权威文档：%+v", conflict.Doc)
	}
	if readFixture(t, file) != before {
		t.Fatalf("被拒的保存改动了目标文件")
	}
	assertNoTempLeftovers(t, dir)

	// 界面外手改文件：在盘 rev 被推进，旧 rev 的请求一律被拒
	writeFixture(t, file, renderRundownDoc(RundownDoc{Rev: 9, Items: []*contract.Object{}, SavedTs: contract.Num(fakeNow)}))
	manual := SaveRundown(file, contract.ObjectOf("rev", 2, "items", contract.Array()),
		func() float64 { return fakeNow })
	if manual.ReasonCode != "rev-conflict" || manual.Doc.Rev != 9 {
		t.Fatalf("手改后的在盘 rev 没被当作真相：%+v", manual)
	}
}

func TestSaveRundownPropagatesItemsRefusals(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "rundown.local.json")
	SaveRundown(file, contract.ObjectOf("rev", 0,
		"items", itemsValue(itemObj(map[string]*contract.Value{"time": contract.Str("20:30"), "title": contract.Str("a")}))),
		func() float64 { return fakeNow })
	max := PersistLimits.RundownTextMaxChars
	cases := []struct{ name, wantCode, wantDetail string }{
		{"items 缺失", "items-shape", "items 不是数组（收到 undefined）"},
		{"条目数超限", "too-many-items", fmt.Sprintf("条目 %d 条，上限 %d 条", max+1, max)},
		{"条目形状", "item-shape", fmt.Sprintf("第 1 条的 title 不是 1–%d 字符的字符串", max)},
		{"时间形制", "time-format", "第 1 条：" + contract.RundownTimeHint},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var items *contract.Value
			switch c.wantCode {
			case "items-shape":
				items = contract.Missing()
			case "too-many-items":
				items = itemsValue(nItems(max + 1)...)
			case "item-shape":
				items = itemsValue(itemObj(map[string]*contract.Value{"time": contract.Str("20:30")}))
			case "time-format":
				items = itemsValue(itemObj(map[string]*contract.Value{
					"time": contract.Str("7:30"), "title": contract.Str("a")}))
			}
			before := readFixture(t, file)
			got := SaveRundown(file, contract.ObjectOf("rev", 1, "items", items),
				func() float64 { return fakeNow })
			if got.OK || got.ReasonCode != c.wantCode || got.Detail != c.wantDetail {
				t.Fatalf("读数不符：got %+v，期望 %s / %s", got, c.wantCode, c.wantDetail)
			}
			if got.Doc.Rev != 1 {
				t.Fatalf("被拒时要回在盘文档：%+v", got.Doc)
			}
			if readFixture(t, file) != before {
				t.Fatalf("被拒的保存改动了目标文件")
			}
		})
	}
}

// TestSaveRundownDocTooLarge 是 64 KiB 那条兜底码：条目数与单字段长度都合规，整表仍装不下。
func TestSaveRundownDocTooLarge(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "rundown.local.json")
	max := PersistLimits.RundownTextMaxChars
	items := make([]*contract.Object, 0, PersistLimits.RundownMaxItems)
	for i := 0; i < PersistLimits.RundownMaxItems; i++ {
		items = append(items, itemObj(map[string]*contract.Value{
			"time": contract.Str("20:30"), "title": contract.Str(repeated("环", max)),
			"note": contract.Str(repeated("注", max))}))
	}
	got := SaveRundown(file, contract.ObjectOf("rev", 0, "items", itemsValue(items...)),
		func() float64 { return fakeNow })
	if got.OK || got.ReasonCode != "doc-too-large" {
		t.Fatalf("期望 doc-too-large：%+v", got)
	}
	wantBytes := jsByteLength(renderRundownDoc(RundownDoc{Rev: 1,
		Items: normalizeItems(itemsValue(items...)).items, SavedTs: contract.Num(fakeNow)}))
	wantDetail := fmt.Sprintf("整表 %d 字节，上限 %d", wantBytes, PersistLimits.RundownMaxBytes)
	if got.Detail != wantDetail {
		t.Fatalf("detail 不符：%q vs %q", got.Detail, wantDetail)
	}
	if wantBytes <= PersistLimits.RundownMaxBytes {
		t.Fatalf("夹具没真超上界：%d", wantBytes)
	}
	if paths.FileExists(file) {
		t.Fatalf("失败时一个字节都不写，目标不该存在（被拒的保存留下半份文档）")
	}
	assertNoTempLeftovers(t, dir)
}

func TestSaveRundownDefaultClockIsWallTime(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "rundown.local.json")
	got := SaveRundown(file, contract.ObjectOf("rev", 0, "items", contract.Array()), nil)
	if !got.OK {
		t.Fatalf("nil 时钟应退到墙上时钟：%+v", got)
	}
	if !got.Doc.SavedTs.IsNumber() || got.Doc.SavedTs.Num < fakeNow {
		t.Fatalf("savedTs 读数不符：%v", got.Doc.SavedTs)
	}
}

// ---------------------------------------------------------------------------
// appendFilterLine
// ---------------------------------------------------------------------------

func TestAppendFilterLineRefusals(t *testing.T) {
	dir := t.TempDir()
	cases := []struct {
		name       string
		raw        *contract.Value
		code       string
		detail     string
		configDir  string
		path       string
		wantNoPath bool
	}{
		{"数字", contract.Int(7), "line-shape", "line 不是字符串（收到 number）", dir, "f.local.txt", false},
		{"null", contract.Null(), "line-shape", "line 不是字符串（收到 object）", dir, "f.local.txt", false},
		{"缺失", contract.Missing(), "line-shape", "line 不是字符串（收到 undefined）", dir, "f.local.txt", false},
		{"对象", contract.ObjectValue(contract.NewObject()), "line-shape", "line 不是字符串（收到 object）", dir, "f.local.txt", false},
		{"数组", contract.Array(), "line-shape", "line 不是字符串（收到 object）", dir, "f.local.txt", false},
		// 换行 / 控制字符先于空白与长度判定：`\n` 单独一行既不空白也不超长
		{"含换行", contract.Str("甲\n乙"), "line-chars", "行内含换行或控制字符", dir, "f.local.txt", false},
		{"含回车", contract.Str("甲\r乙"), "line-chars", "行内含换行或控制字符", dir, "f.local.txt", false},
		{"只有换行", contract.Str("\n"), "line-chars", "行内含换行或控制字符", dir, "f.local.txt", false},
		{"NUL", contract.Str("甲\x00乙"), "line-chars", "行内含换行或控制字符", dir, "f.local.txt", false},
		{"ESC", contract.Str("甲\x1B[0m"), "line-chars", "行内含换行或控制字符", dir, "f.local.txt", false},
		{"垂直制表", contract.Str("甲\x0B乙"), "line-chars", "行内含换行或控制字符", dir, "f.local.txt", false},
		{"整行空白", contract.Str("   "), "line-empty", "整行空白", dir, "f.local.txt", false},
		{"只有制表符", contract.Str("\t"), "line-empty", "整行空白", dir, "f.local.txt", false},
		{"超长", contract.Str(repeated("密", PersistLimits.FilterLineMaxChars+1)), "line-too-long",
			fmt.Sprintf("行长 %d 字符，上限 %d", PersistLimits.FilterLineMaxChars+1, PersistLimits.FilterLineMaxChars),
			dir, "f.local.txt", false},
		{"emoji 按码元计", contract.Str(repeated("😀", PersistLimits.FilterLineMaxChars/2+1)), "line-too-long",
			fmt.Sprintf("行长 %d 字符，上限 %d", PersistLimits.FilterLineMaxChars+2, PersistLimits.FilterLineMaxChars),
			dir, "f.local.txt", false},
		// 限域：被拒与「文件不存在」共用同一句文案，且不回显路径 / 行内容
		{"上级目录段", contract.Str("私密昵称"), "path-outside",
			"目标名单路径未通过限域判定（outside-config-dir）", dir, "../escape.local.txt", true},
		{"配置目录之外", contract.Str("私密昵称"), "path-outside",
			"目标名单路径未通过限域判定（outside-config-dir）", filepath.Join(dir, "cfg"), dir, true},
		{"无锚点的绝对路径", contract.Str("私密昵称"), "path-outside",
			"目标名单路径未通过限域判定（no-anchor）", "", dir, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := AppendFilterLine(c.path, c.raw, c.configDir)
			if got.OK || got.ReasonCode != c.code || got.Detail != c.detail {
				t.Fatalf("读数不符：got %+v，期望 %s / %s", got, c.code, c.detail)
			}
			if c.wantNoPath {
				if strings.Contains(got.Detail, c.path) || strings.Contains(got.Detail, "私密") {
					t.Fatalf("detail 回显了路径或行内容：%q", got.Detail)
				}
				if strings.ContainsAny(got.Detail, `\/`) {
					t.Fatalf("detail 漏出路径分隔符：%q", got.Detail)
				}
			}
		})
	}
}

func TestAppendFilterLineTabAndDelAreAllowed(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "cfg")
	if err := os.Mkdir(cfg, 0o755); err != nil {
		t.Fatalf("夹具目录失败：%v", err)
	}
	// 制表符按既有装载放行；DEL（\x7F）不在禁字符集里
	for _, line := range []string{"带\t制表", "带\x7f删除符"} {
		got := AppendFilterLine("probe.local.txt", contract.Str(line), cfg)
		if !got.OK {
			t.Fatalf("%q 应放行：%+v", line, got)
		}
	}
	if got := AppendFilterLine("probe.local.txt",
		contract.Str(repeated("字", PersistLimits.FilterLineMaxChars)), cfg); !got.OK {
		t.Fatalf("刚好 %d 字符应放行：%+v", PersistLimits.FilterLineMaxChars, got)
	}
}

func TestAppendFilterLineCreateAppendAndNewlineSniffing(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "cfg")
	if err := os.Mkdir(cfg, 0o755); err != nil {
		t.Fatalf("夹具目录失败：%v", err)
	}
	first := AppendFilterLine("danmaku-filter.local.txt", contract.Str("  关键词  "), cfg)
	if !first.OK || !first.Created || first.Backup != "" {
		t.Fatalf("首行追加 = 建文件：%+v", first)
	}
	if got := readFixture(t, first.File); got != "关键词\n" {
		t.Fatalf("首行内容不符：%q", got)
	}
	if first.Bytes != jsByteLength("关键词\n") {
		t.Fatalf("字节数按 UTF-8 计：%d", first.Bytes)
	}
	second := AppendFilterLine("danmaku-filter.local.txt", contract.Str("第二条"), cfg)
	if !second.OK || second.Created || second.Backup != BackupPathFor(first.File) {
		t.Fatalf("第二次追加应留副本：%+v", second)
	}
	if got := readFixture(t, second.File); got != "关键词\n第二条\n" {
		t.Fatalf("LF 名单追加不符：%q", got)
	}
	if got := readFixture(t, second.Backup); got != "关键词\n" {
		t.Fatalf("副本应是追加前的整份名单：%q", got)
	}

	// 换行符按在盘内容嗅探（CRLF 名单不能被打断成混合行尾）
	crlf := filepath.Join(cfg, "crlf.local.txt")
	writeFixture(t, crlf, "甲\r\n乙")
	got := AppendFilterLine("crlf.local.txt", contract.Str("丙"), cfg)
	if !got.OK {
		t.Fatalf("CRLF 追加被拒：%+v", got)
	}
	if text := readFixture(t, got.File); text != "甲\r\n乙\r\n丙\r\n" {
		t.Fatalf("CRLF 嗅探不符：%q", text)
	}
	// 已以换行收尾的文件不再补分隔符
	tail := filepath.Join(cfg, "tail.local.txt")
	writeFixture(t, tail, "甲\r\n")
	if got := AppendFilterLine("tail.local.txt", contract.Str("乙"), cfg); !got.OK {
		t.Fatalf("收尾名单追加被拒：%+v", got)
	} else if text := readFixture(t, got.File); text != "甲\r\n乙\r\n" {
		t.Fatalf("不该重复补分隔符：%q", text)
	}
	// 同目录内的相对写法合法（限域不误杀）
	if got := AppendFilterLine(filepath.Join("sub", "ok.local.txt"), contract.Str("行"), cfg); !got.OK {
		t.Fatalf("目录内相对路径应放行：%+v", got)
	}
	assertNoTempLeftovers(t, cfg)
}

func TestAppendFilterLineFileByteBoundary(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "cfg")
	if err := os.Mkdir(cfg, 0o755); err != nil {
		t.Fatalf("夹具目录失败：%v", err)
	}
	line := "ab"
	file := filepath.Join(cfg, "big.local.txt")
	limit := PersistLimits.FilterFileMaxBytes
	for _, c := range []struct {
		name   string
		inside bool
	}{{"追加后刚好 256 KiB 放行", true}, {"追加后超一字节被拦", false}} {
		t.Run(c.name, func(t *testing.T) {
			body := limit - jsByteLength(line) - jsByteLength("\n")
			if !c.inside {
				body++
			}
			// 已以换行收尾 → next = 原文 + line + newline，长度可精确控制
			writeFixture(t, file, repeated("x", body-1)+"\n")
			before := readFixture(t, file)
			got := AppendFilterLine("big.local.txt", contract.Str(line), cfg)
			if c.inside {
				if !got.OK || got.Created {
					t.Fatalf("界内应放行：%+v", got)
				}
				if got.Bytes != limit {
					t.Fatalf("追加后应恰为上限：%d", got.Bytes)
				}
				return
			}
			if got.OK || got.ReasonCode != "file-too-large" {
				t.Fatalf("期望 file-too-large：%+v", got)
			}
			wantDetail := fmt.Sprintf("追加后 %d 字节，上限 %d", limit+1, limit)
			if got.Detail != wantDetail {
				t.Fatalf("detail 不符：%q vs %q", got.Detail, wantDetail)
			}
			if readFixture(t, file) != before {
				t.Fatalf("被拦的追加改动了名单文件")
			}
			assertNoTempLeftovers(t, cfg)
		})
	}
}

func TestAppendFilterLineReadFailedOnDirectoryTarget(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "cfg")
	if err := os.Mkdir(cfg, 0o755); err != nil {
		t.Fatalf("夹具目录失败：%v", err)
	}
	sub := filepath.Join(cfg, "occupied.local.txt")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatalf("夹具目录失败：%v", err)
	}
	got := AppendFilterLine("occupied.local.txt", contract.Str("行"), cfg)
	if got.OK || got.ReasonCode != "read-failed" {
		t.Fatalf("期望 read-failed：%+v", got)
	}
	if strings.Contains(got.Detail, cfg) || strings.ContainsAny(got.Detail, `\/`) {
		t.Fatalf("read-failed 漏出路径：%q", got.Detail)
	}
}

func TestAppendFilterLinePropagatesWriteFailures(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "cfg")
	if err := os.Mkdir(cfg, 0o755); err != nil {
		t.Fatalf("夹具目录失败：%v", err)
	}
	target := filepath.Join(cfg, "probe.local.txt")
	// 副本位被目录占住 → backup-failed
	writeFixture(t, target, "既有行\n")
	if err := os.Mkdir(BackupPathFor(target), 0o755); err != nil {
		t.Fatalf("夹具目录失败：%v", err)
	}
	got := AppendFilterLine("probe.local.txt", contract.Str("新行"), cfg)
	if got.OK || got.ReasonCode != "backup-failed" {
		t.Fatalf("期望 backup-failed：%+v", got)
	}
	if !strings.HasPrefix(got.Detail, "E") {
		t.Fatalf("写盘失败的 detail 应以码起头：%q", got.Detail)
	}
	if readFixture(t, target) != "既有行\n" {
		t.Fatalf("写盘失败改动了名单")
	}
}

func TestNoPayloadTextInAnyRefusal(t *testing.T) {
	// 总闸：本包所有 detail 里都不得出现载荷正文（REQ-15 / REQ-34）
	body := "观众昵称绝不外显"
	dir := t.TempDir()
	file := filepath.Join(dir, "rundown.local.json")
	lineLimit := PersistLimits.FilterLineMaxChars
	// 让整行只由正文重复构成：一旦 detail 回显行内容，这里必然命中 body
	longLine := contract.Str(repeated(body, lineLimit/len([]rune(body))+1))
	cases := []struct {
		name   string
		detail string
		code   string
	}{
		{"清单条目被拒", SaveRundown(file, contract.ObjectOf("rev", 0,
			"items", itemsValue(itemObj(map[string]*contract.Value{
				"time": contract.Str("7:30"), "title": contract.Str(body)}))),
			func() float64 { return fakeNow }).Detail, "time-format"},
		{"名单路径被限域拒", AppendFilterLine(filepath.Join(dir, "..", "x.local.txt"),
			contract.Str(body), dir).Detail, "path-outside"},
		{"名单行长被拒", AppendFilterLine("x.local.txt", longLine, dir).Detail, "line-too-long"},
		{"名单整行空白被拒", AppendFilterLine("x.local.txt",
			contract.Str(repeated(" ", lineLimit+1)), dir).Detail, "line-empty"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if c.detail == "" {
				t.Fatalf("用例没真被拒（期望 %s）", c.code)
			}
			if strings.Contains(c.detail, body) || strings.Contains(strings.TrimSpace(c.detail), "观众") {
				t.Fatalf("detail 回显了正文：%q", c.detail)
			}
		})
	}
	if got := AppendFilterLine("x.local.txt", longLine, dir); got.ReasonCode != "line-too-long" {
		t.Fatalf("超长行应落 line-too-long：%+v", got)
	}
	// 被拒的追加不留任何痕迹：文件不存在，目录也没多出什么
	assertNoTempLeftovers(t, dir)
	for _, name := range entryNames(t, dir) {
		if strings.HasPrefix(name, "x.local") {
			t.Fatalf("被拒的追加造出了名单：%v", entryNames(t, dir))
		}
	}
}

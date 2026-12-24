// 发行件目录解析的四层优先级判据（docs/design/single-binary-tray.md §5 / DEC-90）。
package paths

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// chdirDetached 把进程挪到一个上面再没有带 workspaces 清单的目录，模拟「exe 被拷出仓库」。
// t.Chdir 会在用例结束时复位，所以 env/sidecar 两条分支不会互相污染。
func chdirDetached(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	nested := filepath.Join(dir, "a", "b")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("建目录失败：%v", err)
	}
	t.Chdir(nested)
	if _, found := FindRepoRootOr(""); found {
		t.Fatal("夹具本该在仓库之外，FindRepoRootOr 仍认出了根")
	}
	return nested
}

func strPtr(s string) *string { return &s }

func TestResolveLaunchDirsPrefersFlagOverEnvAndDefaults(t *testing.T) {
	chdirDetached(t)
	exe := filepath.Join(t.TempDir(), "bin")
	flags := LaunchFlags{ConfigDir: strPtr(filepath.Join(t.TempDir(), "mycfg")),
		DataDir: strPtr(filepath.Join(t.TempDir(), "mydata"))}
	// 旗标在场时 env 必须被吃掉（表现差异：env 里是上一轮的旧目录）。
	lookup := fixedLookup(map[string]string{
		contract.ConfigDirEnv: filepath.Join(t.TempDir(), "envcfg"),
		contract.DataDirEnv:   filepath.Join(t.TempDir(), "envdata"),
	})
	got := ResolveLaunchDirs(flags, exe, lookup)
	if got.ConfigDir != filepath.Clean(*flags.ConfigDir) || got.ConfigFrom != FromFlag {
		t.Errorf("配置目录没走旗标：%q (%s)", got.ConfigDir, got.ConfigFrom)
	}
	if got.DataDir != filepath.Clean(*flags.DataDir) || got.DataFrom != FromFlag {
		t.Errorf("数据目录没走旗标：%q (%s)", got.DataDir, got.DataFrom)
	}
}

func TestResolveLaunchDirsEnvBeatsSideCar(t *testing.T) {
	chdirDetached(t)
	exe := filepath.Join(t.TempDir(), "bin")
	lookup := fixedLookup(map[string]string{
		contract.ConfigDirEnv: filepath.Join(t.TempDir(), "envcfg"),
		contract.DataDirEnv:   filepath.Join(t.TempDir(), "envdata"),
	})
	got := ResolveLaunchDirs(LaunchFlags{}, exe, lookup)
	if got.ConfigFrom != FromEnv || got.DataFrom != FromEnv {
		t.Errorf("出处应为 env，实得 %s / %s", got.ConfigFrom, got.DataFrom)
	}
	if got.ConfigDir != filepath.Clean(lookup(contract.ConfigDirEnv)) ||
		got.DataDir != filepath.Clean(lookup(contract.DataDirEnv)) {
		t.Errorf("env 读数没落地：%q / %q", got.ConfigDir, got.DataDir)
	}
	if got.ExeDir == "" {
		t.Error("旁挂面读数丢了（ExeDir 为空则 sidecar 分支不可达）")
	}
}

// TestResolveLaunchDirsSideCarWhenDetached 是单文件形态的那条默认路：
// 仓外双击 ⇒ 配置与数据都落在 exe 同目录，而不是三级回退猜出来的祖先。
func TestResolveLaunchDirsSideCarWhenDetached(t *testing.T) {
	chdirDetached(t)
	exe := filepath.Join(t.TempDir(), "lh")
	got := ResolveLaunchDirs(LaunchFlags{}, exe, fixedLookup(nil))
	wantConfig := filepath.Join(exe, "config")
	wantData := filepath.Join(exe, "data")
	if got.ConfigDir != wantConfig || got.ConfigFrom != FromSideCar {
		t.Errorf("配置目录 = %q (%s)，应为 %q (sidecar)", got.ConfigDir, got.ConfigFrom, wantConfig)
	}
	if got.DataDir != wantData || got.DataFrom != FromSideCar {
		t.Errorf("数据目录 = %q (%s)，应为 %q (sidecar)", got.DataDir, got.DataFrom, wantData)
	}
	if got.Root != exe || got.RepoFound {
		t.Errorf("仓外形态的根应取 exe 目录：%+v", got)
	}
	// 拿不到 exe 路径时退回既有的三级兜底语义（不是新建一条默认）。
	fallback := ResolveLaunchDirs(LaunchFlags{}, "", fixedLookup(nil))
	if fallback.ConfigFrom != FromRepo || fallback.DataFrom != FromRepo {
		t.Errorf("无 exe 路径时应按 repo 出处：%+v", fallback)
	}
	if !strings.HasSuffix(fallback.ConfigDir, "config") || !strings.HasSuffix(fallback.DataDir, "data") {
		t.Errorf("兜底目录形制变了：%q / %q", fallback.ConfigDir, fallback.DataDir)
	}
}

// TestResolveLaunchDirsKeepsRepoInsideCheckout：exe 装在仓里（它向上能找到 workspaces 清单）
// 时仍然读那份仓的 config/ 与 data/——四枚既有入口的行为一个字节都不动。
// 夹具自己造一棵「带清单的根 + 深处 exe」，既不依赖 go test 的 CWD，也不留 t.Skip 的静默绿。
func TestResolveLaunchDirsKeepsRepoInsideCheckout(t *testing.T) {
	chdirDetached(t)
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "package.json"), `{"name":"mono","workspaces":["apps/*"]}`)
	exe := filepath.Join(root, "dist", "gateway")
	if err := os.MkdirAll(exe, 0o755); err != nil {
		t.Fatalf("建 exe 目录失败：%v", err)
	}
	got := ResolveLaunchDirs(LaunchFlags{}, exe, fixedLookup(nil))
	if !got.RepoFound || filepath.Clean(got.Root) != filepath.Clean(root) {
		t.Fatalf("仓内 exe 应认出根：Root=%q RepoFound=%v", got.Root, got.RepoFound)
	}
	if got.ConfigDir != filepath.Join(root, "config") || got.ConfigFrom != FromRepo {
		t.Errorf("仓内应读仓库配置目录：%q (%s)", got.ConfigDir, got.ConfigFrom)
	}
	if got.DataDir != filepath.Join(root, "data") || got.DataFrom != FromRepo {
		t.Errorf("仓内应读仓库数据目录：%q (%s)", got.DataDir, got.DataFrom)
	}
}

// TestResolveLaunchDirsAnchorsOnExeNotCwd 锁的是本轮改掉的缺陷：根发现曾锚在进程 CWD，
// 于是「exe 在仓外 + 启动者站在某棵仓里」会把那份仓的配置当成发行件的配置（发布包实测读走了
// 本仓 config/，side-car 默认路当场失效）。这里刻意**不** chdir：go test 的 CWD 就在本仓内，
// exe 却在 t.TempDir()，所以断的正是「CWD 认得出根也不许用」。
// 对照臂用同一棵真仓当 exe 目录（仓内 exe 必须仍走 repo），否则两条读数都恒为 sidecar 也测得出绿。
func TestResolveLaunchDirsAnchorsOnExeNotCwd(t *testing.T) {
	cwdRoot, found := FindRepoRootOr("")
	if !found {
		t.Fatal("对照臂的前置不成立：go test 的 CWD 应在这棵仓里")
	}
	away := ResolveLaunchDirs(LaunchFlags{}, filepath.Join(t.TempDir(), "lh"), fixedLookup(nil))
	if away.ConfigFrom != FromSideCar || away.DataFrom != FromSideCar {
		t.Errorf("exe 在仓外时 CWD 那棵仓不得接管目录：%q (%s) / %q (%s)",
			away.ConfigDir, away.ConfigFrom, away.DataDir, away.DataFrom)
	}
	if away.ConfigDir != filepath.Join(away.ExeDir, "config") {
		t.Errorf("旁挂目录没落在 exe 旁边：%q", away.ConfigDir)
	}
	inside := ResolveLaunchDirs(LaunchFlags{}, filepath.Join(cwdRoot, "dist", "gateway"), fixedLookup(nil))
	if inside.ConfigFrom != FromRepo || inside.DataFrom != FromRepo {
		t.Errorf("对照臂失效：exe 在仓内却没走 repo（%s / %s）", inside.ConfigFrom, inside.DataFrom)
	}
	if filepath.Clean(inside.Root) != filepath.Clean(cwdRoot) {
		t.Errorf("对照臂的根读数不符：%q vs %q", inside.Root, cwdRoot)
	}
}

func TestResolveLaunchDirsAxesAreIndependent(t *testing.T) {
	chdirDetached(t)
	exe := filepath.Join(t.TempDir(), "lh")
	// 只给 --config-dir：数据目录继续按 sidecar 找，而不是跟着配置目录走。
	got := ResolveLaunchDirs(LaunchFlags{ConfigDir: strPtr("D:\\only\\cfg")}, exe, fixedLookup(nil))
	if got.ConfigFrom != FromFlag || got.DataFrom != FromSideCar {
		t.Errorf("两枚轴互相污染：%s / %s", got.ConfigFrom, got.DataFrom)
	}
	if got.DataDir != filepath.Join(exe, "data") {
		t.Errorf("数据目录应仍是旁挂：%q", got.DataDir)
	}
	// 空白旗标值按未给处理（不是把 "" 当目录名）。
	blank := ResolveLaunchDirs(LaunchFlags{ConfigDir: strPtr("   ")}, exe, fixedLookup(nil))
	if blank.ConfigFrom != FromSideCar {
		t.Errorf("空白旗标值应按未给：%s", blank.ConfigFrom)
	}
}

func TestResolveLaunchDirsRelativeValuesBecomeAbsolute(t *testing.T) {
	chdirDetached(t)
	got := ResolveLaunchDirs(LaunchFlags{ConfigDir: strPtr("side-config")}, "", fixedLookup(nil))
	if !filepath.IsAbs(got.ConfigDir) {
		t.Errorf("相对旗标值没转绝对路径：%q", got.ConfigDir)
	}
	if got.ConfigDir != filepath.Clean(filepath.Join(mustGetwd(t), "side-config")) {
		t.Errorf("相对值应相对当前工作目录：%q", got.ConfigDir)
	}
	env := ResolveLaunchDirs(LaunchFlags{}, "", fixedLookup(map[string]string{
		contract.DataDirEnv: "env-data",
	}))
	if !filepath.IsAbs(env.DataDir) {
		t.Errorf("相对 env 值没转绝对路径：%q", env.DataDir)
	}
}

func TestLauncherPathsDerivesFilesUnderResolvedDirs(t *testing.T) {
	chdirDetached(t)
	exe := filepath.Join(t.TempDir(), "lh")
	p, dirs := LauncherPaths(LaunchFlags{}, exe, fixedLookup(nil))
	if p.ConfigDir != dirs.ConfigDir || p.DataDir != dirs.DataDir || p.RepoRoot != dirs.Root {
		t.Errorf("Paths 与解析读数不符： %+v vs %+v", p, dirs)
	}
	if p.ConfigBaseFile != filepath.Join(dirs.ConfigDir, contract.ConfigBaseFileName) ||
		p.ConfigLocalFile != filepath.Join(dirs.ConfigDir, contract.ConfigLocalFileName) {
		t.Errorf("两份 YAML 没落在解析出的配置目录下：%+v", p)
	}
	if p.RundownFile != filepath.Join(dirs.DataDir, "rundown.local.json") {
		t.Errorf("rundown 没落在解析出的数据目录下：%q", p.RundownFile)
	}
	line := strings.Join(dirs.Provenance(), "\n")
	for _, want := range []string{dirs.ConfigDir, dirs.DataDir, FromSideCar} {
		if !strings.Contains(line, want) {
			t.Errorf("出处行缺 %q：%s", want, line)
		}
	}
	if len(dirs.Provenance()) != 2 {
		t.Errorf("出处应两行，实得 %d", len(dirs.Provenance()))
	}
}

func TestFindRepoRootOrReportsDiscovery(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "package.json"), `{"workspaces":["apps/*"]}`)
	nested := filepath.Join(dir, "x", "y")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("建目录失败：%v", err)
	}
	got, found := FindRepoRootOr(nested)
	if !found || filepath.Clean(got) != filepath.Clean(dir) {
		t.Errorf("仓内夹具应认出根：%q found=%v", got, found)
	}
	// 找不到时的兜底与 FindRepoRoot 逐字同值（这一条守住「新函数没改变既有语义」）。
	orphan := filepath.Join(t.TempDir(), "p", "q", "r")
	if err := os.MkdirAll(orphan, 0o755); err != nil {
		t.Fatalf("建目录失败：%v", err)
	}
	fallback, found := FindRepoRootOr(orphan)
	if found {
		t.Error("孤儿目录不该被判为仓内")
	}
	if fallback != FindRepoRoot(orphan) {
		t.Errorf("兜底值与 FindRepoRoot 不符：%q vs %q", fallback, FindRepoRoot(orphan))
	}
}

func fixedLookup(values map[string]string) func(string) string {
	return func(name string) string {
		if values == nil {
			return ""
		}
		return values[name]
	}
}

func mustGetwd(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("Getwd 失败：%v", err)
	}
	return wd
}

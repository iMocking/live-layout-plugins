// 发行件（单文件）形态的目录解析（docs/design/single-binary-tray.md §5 / DEC-90）。
//
// 为什么单开一层而不是改 GatewayPaths：仓库根派生那套规则是四枚既有入口的既有行为，
// 并被 internal/paths 的测试逐字锁着（含「找不到清单就退三级」那条兜底）。单文件形态要的
// 「离开仓库也能跑」只在**根发现失败**时才与既有语义分叉，所以这一层只补分叉的那一段。
package paths

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// 目录出处：横幅与 `--status` 得说清这次读的是哪一份配置——仓库根与旁挂目录两条默认路极易混，
// 混了的表现是「改了配置没生效」，只能靠出处读数倒推。
const (
	FromFlag    = "flag"
	FromEnv     = "env"
	FromSideCar = "sidecar"
	FromRepo    = "repo"
)

// LaunchFlags 是入口的两枚带值旗标读数（nil = 未给，与 ServeFlags 的指针轴同形制）。
type LaunchFlags struct {
	ConfigDir *string
	DataDir   *string
}

// LaunchDirs 是一次目录解析的读数。
type LaunchDirs struct {
	ConfigDir  string
	DataDir    string
	ConfigFrom string
	DataFrom   string
	Root       string // 两枚目录共同的「根」（/status 与横幅展示用）
	RepoFound  bool
	ExeDir     string
}

// ExeDir 是当前可执行文件所在目录；拿不到就给空串，调用方按「没有旁挂面」处理而不是猜一枚。
// 不做 EvalSymlinks：用户拷走的是哪一枚文件，配置就该落在哪一枚旁边。
func ExeDir() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return filepath.Dir(exe)
}

// ResolveLaunchDirs 按「旗标 > 环境变量 > 仓库根（exe 所在仓被认出来时）> exe 同目录」定两枚目录。
//
// 仓库根排在旁挂之前，是为了让**装在仓里**的 exe 继续读仓内配置——那是四枚既有入口的既有行为，
// 逐字节不变；把 exe 拷出仓库（它上面再没有带 workspaces 的 package.json）时才落旁挂目录，
// 那才是单文件形态的「随身」。两枚目录各按这四层独立定：只给 `--config-dir` 时数据目录继续往下找。
//
// 根发现的起点是 **exe 所在目录**，不是进程 CWD。发行件的配置必须跟着 exe 走：双击哪一份就读
// 哪一份旁边的配置，用户才可能在两处目录之间建立因果。锚在 CWD 时这条因果归调用者所有——
// 2026-12-24 用发布包实测：exe 在临时目录、启动者的 CWD 在本仓，横幅直接报
// `config: <仓库>/config （repo）`，「side-car 是单文件默认」当场不成立；换个 CWD 是别的
// 带 workspaces 的工程时，读的是那份工程的 config。代价说清楚：`go run ./cmd/lh-app` 的 exe
// 落在 go-build 临时目录，因此要读仓内配置得显式给 `--config-dir config --data-dir data`
// （相对 CWD 解析），或改跑 dist/gateway 里的产物。lookup 为 nil 时取 `os.Getenv`（测试注入点）。
func ResolveLaunchDirs(f LaunchFlags, exeDir string, lookup func(string) string) LaunchDirs {
	if lookup == nil {
		lookup = os.Getenv
	}
	repoRoot, found := FindRepoRootOr(exeDir)
	sideCar := func(name string) string {
		if exeDir == "" {
			return ""
		}
		return filepath.Join(exeDir, name)
	}
	configDir, configFrom := resolveLaunchDir(f.ConfigDir, contract.ConfigDirEnv,
		filepath.Join(repoRoot, "config"), sideCar("config"), found, lookup)
	dataDir, dataFrom := resolveLaunchDir(f.DataDir, contract.DataDirEnv,
		filepath.Join(repoRoot, "data"), sideCar("data"), found, lookup)
	root := repoRoot
	if !found && exeDir != "" {
		// 旁挂形态下 /status 里那个「根」应当是用户真能看见的目录，而不是三级回退猜出来的祖先。
		root = exeDir
	}
	return LaunchDirs{
		ConfigDir: configDir, DataDir: dataDir,
		ConfigFrom: configFrom, DataFrom: dataFrom,
		Root: root, RepoFound: found, ExeDir: exeDir,
	}
}

func resolveLaunchDir(
	flag *string, envKey string,
	repoDir string, sideCarDir string,
	repoFound bool, lookup func(string) string,
) (string, string) {
	if flag != nil && strings.TrimSpace(*flag) != "" {
		return absOr(filepath.Clean(strings.TrimSpace(*flag))), FromFlag
	}
	if value := strings.TrimSpace(lookup(envKey)); value != "" {
		return absOr(filepath.Clean(value)), FromEnv
	}
	if !repoFound && sideCarDir != "" {
		return sideCarDir, FromSideCar
	}
	return repoDir, FromRepo
}

// LauncherPaths 把解析结果落成网关用的路径集（文件名派生仍只走 GatewayPaths 那一条路）。
func LauncherPaths(f LaunchFlags, exeDir string, lookup func(string) string) (Paths, LaunchDirs) {
	dirs := ResolveLaunchDirs(f, exeDir, lookup)
	return GatewayPaths(Overrides{
		RepoRoot:  dirs.Root,
		ConfigDir: dirs.ConfigDir,
		DataDir:   dirs.DataDir,
	}), dirs
}

// Provenance 是给横幅与 doctor 的读数行（每枚目录一行，带出处）。
func (d LaunchDirs) Provenance() []string {
	return []string{
		"  config: " + d.ConfigDir + " （" + d.ConfigFrom + "）",
		"  data:   " + d.DataDir + " （" + d.DataFrom + "）",
	}
}

// 端口占用与子进程收尾（对应 scripts/lib/proc.mjs，规格 §9.3 的 10 枚导出）
//
// 本包是 dev / stop 链上**唯一碰系统**的一层：探端口、查归属、结束进程树、读写账本。
// 与之相对的 `internal/launch` 只算不碰（§9.2 第二条），所以「转发形制对不对、横幅串从哪来」
// 这类判据能在纯函数层跑，而这里的东西只在实跑臂与真起真停里被验。
//
// Windows 陷阱（JS 侧实测过，搬到 Go 仍要记着）：在 Git Bash 里敲 `taskkill /PID …` 会被 MSYS
// 当路径转换（报「无效参数/选项 - 'C:/Program Files/Git/PID'」且进程仍在）。Go 的 exec 不经 shell、
// argv 原样传 ⇒ 不会被改写；但**判「端口是否已释放」仍然只信复测**，不信 taskkill 的 rc。
//
// 平台差异落在 proc_windows.go / proc_unix.go 两个带约束的文件里（`syscall.Kill` 与 `syscall.SIGKILL`
// 在 Windows 上不存在，用运行期 if 是编不过的）。只用标准库，无第三方依赖。
package proc

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// 时限与截断宽度（毫秒 / 字符），与 JS 侧同源。
const (
	ProbeTimeoutMs   = 5000
	CommandTimeoutMs = 20000
	WaitTimeoutMs    = 8000
	WaitStepMs       = 250
	listenTimeoutMs  = 15000

	// CommandLineBudget 是播报里念出的命令行长度上限（归属只念不杀，够认人即可）。
	CommandLineBudget = 150
)

// IsWindows 是本包按平台分叉的判据（与 internal/paths/confine.go 同一口径）。
func IsWindows() bool { return runtime.GOOS == "windows" }

// Target 是「要探哪枚端口」。
type Target struct {
	Port int
	Host string
}

// Check 是一次端口试探的结果；Code 留给报错文案（free 时为空）。
type Check struct {
	Port int
	Host string
	Free bool
	Code string
}

// ProbePort 试探端口是否可绑（free = 能绑）。
//
// 与 JS 侧同为 **bind 试探**而不是 connect：connect 判不出「别人只绑了别的地址」，
// 而占用播报要的就是「我这台现在起不来」这个事实。
func ProbePort(port int, host string) Check {
	ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return Check{Port: port, Host: host, Free: false, Code: errnoCode(err)}
	}
	_ = ln.Close()
	return Check{Port: port, Host: host, Free: true}
}

// ProbePorts 并发探多枚端口，返回顺序与入参一致。
func ProbePorts(list []Target) []Check {
	out := make([]Check, len(list))
	var wg sync.WaitGroup
	for i, t := range list {
		wg.Add(1)
		go func(i int, t Target) {
			defer wg.Done()
			out[i] = ProbePort(t.Port, t.Host)
		}(i, t)
	}
	wg.Wait()
	return out
}

// errnoCode 把 bind 失败映射成 JS 那个 error.code 形制，让「被占」与「没权限」在面上还是两回事。
func errnoCode(err error) string {
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		return "ERR"
	}
	switch errno {
	case syscall.EADDRINUSE:
		return "EADDRINUSE"
	case syscall.EACCES:
		return "EACCES"
	case syscall.EADDRNOTAVAIL:
		return "EADDRNOTAVAIL"
	}
	if code, ok := platformErrnoCode(errno); ok {
		return code
	}
	return "ERR"
}

// ListeningPids 返回占着该端口的 PID（升序去重）。
// 空数组的含义是**「查不到」而不是「没人占」**——调用方据此降级为给出自查命令。
func ListeningPids(port int) []int { return listeningPidsSys(port) }

// ProcessCommand 回进程命令行，拿不到回空串（调用方必须降级为「不确定就别杀」）。
//
// 编码前提：zh-CN 控制台的重定向输出是 OEM 代码页，非 ASCII 路径不保证可读；指纹比对只在
// ASCII 产物路径上可靠，本仓的 `dist/gateway/…` 落在那之内（与 JS 侧同一前提，不是新增假设）。
func ProcessCommand(pid int) string {
	if pid <= 0 {
		return ""
	}
	out, ok := processCommandSys(pid)
	if !ok {
		return ""
	}
	return strings.TrimSpace(out)
}

// PidAlive 判该 PID 是否还活着。
//
// Windows 上先问 CommandLine（顺带给归属），再退到 tasklist 兜底：把「查不到」读成「还活着」
// 会让 stop 拒绝清理，反过来读成「已退」会把还占着的端口写成释放了。
func PidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	alive, known := pidAliveSignal(pid)
	if known {
		return alive
	}
	if ProcessCommand(pid) != "" {
		return true
	}
	return pidListed(pid)
}

// KillResult 是结束进程树的读数。**rc 不是端口释放的证据**，调用方必须复测。
type KillResult struct {
	OK     bool
	Detail string
}

// KillTree 结束一棵进程树（force = 强杀）。对应 JS 的 killTree(pid,{force})。
func KillTree(pid int, force bool) KillResult { return killSys(pid, force) }

// WaitPortsFree 等端口真的空出来（杀进程是异步的，收尾判据只能复测）。
// timeoutMs / stepMs 传 0 = 默认 8000 / 250。
func WaitPortsFree(list []Target, timeoutMs, stepMs int) []Check {
	if timeoutMs <= 0 {
		timeoutMs = WaitTimeoutMs
	}
	if stepMs <= 0 {
		stepMs = WaitStepMs
	}
	deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond)
	last := ProbePorts(list)
	for time.Now().Before(deadline) && AnyBusy(last) {
		time.Sleep(time.Duration(stepMs) * time.Millisecond)
		last = ProbePorts(list)
	}
	return last
}

// AnyBusy 判读数里是否还有没空出来的端口。
func AnyBusy(list []Check) bool {
	for _, c := range list {
		if !c.Free {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------- 账本

// Record 是账本里的一条进程登记（键序 = 契约件 launchers.ledger.procKeys）。
type Record struct {
	Kind        string `json:"kind"`
	PID         int    `json:"pid"`
	Port        int    `json:"port"`
	Fingerprint string `json:"fingerprint"`
}

// State 是 dev 账本的写入形制（键序 = 契约件 launchers.ledger.topKeys）。
// `command` 不在账本里：归属由 stop 侧按 PID 现查，再与 Fingerprint 比对。
type State struct {
	Version   int      `json:"version"`
	Host      string   `json:"host"`
	StartedAt string   `json:"startedAt"`
	Root      string   `json:"root"`
	Procs     []Record `json:"procs"`
}

// RawRecord 是读取侧的宽松形制：账本可能来自别的 runner 或被手改，非数字 PID 要在这里就被挡掉
// （对应 JS 的 `Number.isFinite(p.pid) && p.pid > 0`），不能让整个解析失败退化成「无账本」。
type RawRecord struct {
	Kind        string `json:"kind"`
	PID         any    `json:"pid"`
	Port        any    `json:"port"`
	Fingerprint string `json:"fingerprint"`
}

// RawState 是读取侧的账本形制。
type RawState struct {
	Host      string      `json:"host"`
	StartedAt string      `json:"startedAt"`
	Procs     []RawRecord `json:"procs"`
}

// ReadState 读账本；文件不在 / 非法 JSON / 顶层不是对象一律回 nil（调用方降级为「无账本」）。
func ReadState(abs string) *RawState {
	data, err := os.ReadFile(abs)
	if err != nil {
		return nil
	}
	var st RawState
	if err := json.Unmarshal(data, &st); err != nil {
		return nil
	}
	return &st
}

// WriteState 写账本：自建上级目录、缩进两空格、尾换行——与 JS 的 JSON.stringify(…,null,2)+"\n" 同形。
func WriteState(abs string, payload any) error {
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(abs, append(data, '\n'), 0o644)
}

// ClearState 删账本；不存在不算错（收尾要幂等）。
func ClearState(abs string) error {
	err := os.Remove(abs)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// PositiveInt 把账本里的 any 读数收成合法 PID / 端口（非数字、非正、带小数一律不通过）。
func PositiveInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		if n <= 0 || n != float64(int64(n)) {
			return 0, false
		}
		return int(n), true
	case int:
		if n > 0 {
			return n, true
		}
		return 0, false
	case json.Number:
		i, err := n.Int64()
		if err != nil || i <= 0 {
			return 0, false
		}
		return int(i), true
	}
	return 0, false
}

// Clip 截断到 n 个字符（命令行与错误明细都只念前一段）。
func Clip(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

// sortedKeys 把去重集合收成升序清单（归属只念不杀，但序要稳定：同一现场两次跑出两种读数
// 会让人怀疑整段播报）。
func sortedKeys(set map[int]bool) []int {
	out := make([]int, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Ints(out)
	return out
}

// run 跑一条外部命令，返回 stdout / stderr / rc / 「是否跑起来了」。
// 命令不存在或超时都算没跑起来 ⇒ 调用方按「查不到」降级，不得当成「没有占用」。
func run(name string, args []string, timeoutMs int) (string, string, int, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		return stdout.String(), stderr.String(), 0, true
	}
	if ctx.Err() != nil {
		return stdout.String(), "超时 " + strconv.Itoa(timeoutMs) + "ms", -1, false
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return stdout.String(), stderr.String(), ee.ExitCode(), true
	}
	return stdout.String(), err.Error(), -1, false
}

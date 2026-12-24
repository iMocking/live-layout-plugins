//go:build !windows

// POSIX 侧的系统调用（承接退役前 scripts/lib/proc.mjs 的非 IS_WIN 分支）
//
// 本机是 Windows，这一半不会被 CI 之外跑到，但它守的是「同一套语义在两个平台都成立」：
// signal-0 判活着、`lsof` 查归属、`ps -o command=` 取命令行、`kill -9` 收尾。
// 保留它而不是删掉，是因为 dev/stop 的判据（复测才算释放、查不到不等于没人占）在两侧同形。
package proc

import (
	"strconv"
	"strings"
	"syscall"
)

func listeningPidsSys(port int) []int {
	out, _, _, ran := run("lsof", []string{"-nP", "-iTCP:" + strconv.Itoa(port), "-sTCP:LISTEN", "-t"}, listenTimeoutMs)
	if !ran {
		return []int{}
	}
	seen := map[int]bool{}
	for _, line := range strings.Split(out, "\n") {
		if n, err := strconv.Atoi(strings.TrimSpace(line)); err == nil && n > 0 {
			seen[n] = true
		}
	}
	return sortedKeys(seen)
}

func processCommandSys(pid int) (string, bool) {
	out, _, _, ran := run("ps", []string{"-p", strconv.Itoa(pid), "-o", "command="}, listenTimeoutMs)
	if !ran {
		return "", false
	}
	return out, true
}

// pidAliveSignal 用 signal 0 探活：EPERM 说明进程在、只是不归本用户（与 JS 同判）。
func pidAliveSignal(pid int) (bool, bool) {
	err := syscall.Kill(pid, 0)
	if err == nil {
		return true, true
	}
	if err == syscall.EPERM {
		return true, true
	}
	if err == syscall.ESRCH {
		return false, true
	}
	return false, false
}

func pidListed(pid int) bool { return false }

// platformErrnoCode：POSIX 上 net.Listen 的错误码就是 syscall.EADDRINUSE 那一族，
// 不需要额外映射。
func platformErrnoCode(errno syscall.Errno) (string, bool) { return "", false }

func killSys(pid int, force bool) KillResult {
	sig, name := syscall.SIGTERM, "SIGTERM"
	if force {
		sig, name = syscall.SIGKILL, "SIGKILL"
	}
	if err := syscall.Kill(pid, sig); err != nil {
		return KillResult{OK: false, Detail: err.Error()}
	}
	return KillResult{OK: true, Detail: "kill -" + name + " " + strconv.Itoa(pid)}
}

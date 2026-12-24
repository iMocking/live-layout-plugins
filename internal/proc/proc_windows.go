//go:build windows

// Windows 侧的系统调用（承接退役前 scripts/lib/proc.mjs 的 IS_WIN 分支）
//
// 三条实测过的形制：
//  1. 端口归属只能问 `netstat -ano -p TCP` 的 LISTENING 行——Go 的 bind 试探给不出「谁占着」。
//  2. 命令行走 `Get-CimInstance Win32_Process`：tasklist 不含 CommandLine 列。
//  3. 结束进程树走 `taskkill /PID n /T /F`：不带 shell ⇒ MSYS 不会把 `/PID` 改写成路径。
package proc

import (
	"regexp"
	"strconv"
	"strings"
	"syscall"
)

// platformErrnoCode 吃掉 Winsock 错误码：net.Listen 的绑定失败给的是 WSA 码（10048 等），
// 不总是等于 Go 常量表里的 syscall.Errno 族——不对上这张表，占用原因码会退成 "ERR"。
func platformErrnoCode(errno syscall.Errno) (string, bool) {
	switch int(errno) {
	case 10048: // WSAEADDRINUSE
		return "EADDRINUSE", true
	case 10013: // WSAEACCES
		return "EACCES", true
	case 10049: // WSAEADDRNOTAVAIL
		return "EADDRNOTAVAIL", true
	}
	return "", false
}

var netstatLine = regexp.MustCompile(`(?i)^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$`)

func listeningPidsSys(port int) []int {
	out, _, _, ran := run("netstat", []string{"-ano", "-p", "TCP"}, listenTimeoutMs)
	if !ran {
		return []int{}
	}
	want := strconv.Itoa(port)
	seen := map[int]bool{}
	for _, line := range strings.Split(out, "\n") {
		m := netstatLine.FindStringSubmatch(strings.TrimRight(line, "\r"))
		if m == nil || m[1] != want {
			continue
		}
		if n, err := strconv.Atoi(m[2]); err == nil {
			seen[n] = true
		}
	}
	return sortedKeys(seen)
}

func processCommandSys(pid int) (string, bool) {
	ps := `(Get-CimInstance Win32_Process -Filter "ProcessId=` + strconv.Itoa(pid) + `").CommandLine`
	out, _, _, ran := run("powershell", []string{"-NoProfile", "-Command", ps}, CommandTimeoutMs)
	if !ran {
		return "", false
	}
	return out, true
}

// pidAliveSignal 在 Windows 上没有可靠的 signal-0 语义（OpenProcess 需要额外权限判定），
// 所以一律回「不知道」，由 PidAlive 退到 CommandLine / tasklist。
func pidAliveSignal(pid int) (bool, bool) { return false, false }

// pidListed 是 tasklist 兜底：命令行读不到（权限或已退）时仍要能判活着。
func pidListed(pid int) bool {
	out, _, _, ran := run("tasklist", []string{"/FI", "PID eq " + strconv.Itoa(pid), "/NH"}, listenTimeoutMs)
	if !ran {
		return false
	}
	return strings.Contains(out, strconv.Itoa(pid))
}

func killSys(pid int, force bool) KillResult {
	args := []string{"/PID", strconv.Itoa(pid), "/T"}
	if force {
		args = append(args, "/F")
	}
	out, errText, status, ran := run("taskkill", args, CommandTimeoutMs)
	if !ran {
		return KillResult{OK: false, Detail: "taskkill 不可执行：" + strings.TrimSpace(errText)}
	}
	if status == 0 {
		return KillResult{OK: true, Detail: "taskkill " + strings.Join(args, " ") + " rc=0"}
	}
	why := Clip(strings.TrimSpace(errText+" "+out), 140)
	return KillResult{OK: false, Detail: "taskkill rc=" + strconv.Itoa(status) + " " + why}
}

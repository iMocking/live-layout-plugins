// Package main 是 `lh-stop`：按 dev 账本收尾并复测端口释放（承接退役前的 scripts/stop.mjs，DEC-89 已删）。
//
// 两条纪律从 JS 侧原样搬过来，都是有意为之：
//  1. **只按账本动手**。账本里没有的 PID，即使占着端口也不杀——只报「谁占着 + 怎么释放」。
//     现盘上就有别人手起的 vite 占着默认 dev 端口，一条敢按端口乱杀的 stop 会把它连带杀掉。
//     同一理由，杀之前还要用 CommandLine 指纹复核（PID 会被复用，账本里的 PID 可能已是别的进程）。
//  2. **端口释放只信复测**，不信 taskkill / kill 的 rc（Windows 上 rc=0 也可能仍在监听）。
//
// 与 `lh-dev` 的绑定：账本路径、kind→指纹、指纹归一化三件事都必须与 dev 同源（`internal/launch`）。
// 各写一份的后果是「dev 记的账 stop 认不出来」——那不是收尾失败，而是端口留着、进程没人管。
//
// 与 JS 侧的一处**收敛**：JS 里 `shared` 导不进来时端口项只能降级报错，Go 侧端点来自编译期常量
// （`internal/contract/ports.go`），所以那条分支在这里不存在——不是删了保护，是保护变成了不可能。
package main

import (
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/launch"
	"github.com/iMocking/live-layout-plugins/internal/proc"
)

var usageLines = []string{
	"用法：npm run stop",
	"  收尾 npm run dev 记在账本里的进程（网关 + live / console 两枚 vite dev server），并复测端口是否释放。",
	"  账本外的占用进程一律不动手，只报归属；--help 打本段。",
}

// deps 是可注入面：真实实现全走 `internal/proc`，测试换成假件，
// 于是「指纹不符拒绝动手」「无账本只念不杀」两条不起真进程也能判。
type deps struct {
	statePath string
	read      func(string) *proc.RawState
	alive     func(int) bool
	command   func(int) string
	kill      func(int, bool) proc.KillResult
	probe     func([]proc.Target) []proc.Check
	listening func(int) []int
	wait      func([]proc.Target, int, int) []proc.Check
	clear     func(string) error
}

func realDeps() deps {
	return deps{
		statePath: launch.DevStatePath(""),
		read:      proc.ReadState,
		alive:     proc.PidAlive,
		command:   proc.ProcessCommand,
		kill:      proc.KillTree,
		probe:     proc.ProbePorts,
		listening: proc.ListeningPids,
		wait:      proc.WaitPortsFree,
		clear:     proc.ClearState,
	}
}

type printer struct{ out io.Writer }

func (p printer) log(lines ...string) {
	for _, l := range lines {
		_, _ = io.WriteString(p.out, l+"\n")
	}
}

func (p printer) ok(lines ...string) {
	for _, l := range lines {
		_, _ = io.WriteString(p.out, "✓ "+l+"\n")
	}
}

func (p printer) fail(lines ...string) {
	for _, l := range lines {
		_, _ = io.WriteString(p.out, "✗ "+l+"\n")
	}
}

// run 返回退出码：0 收尾闭合 / 1 有端口没释放或有条目拒绝动手 / 2 旗标用法错。
//
// rc 的这条判据是 AC-A-56 第 ⑤ 步的硬要求：什么都没结束却退 0，会被下一条命令读成「已收尾」。
func run(d deps, argv []string, out io.Writer) int {
	p := printer{out: out}
	if hasHelp(argv) {
		p.log(usageLines...)
		return 0
	}
	var unknown []string
	for _, a := range argv {
		if strings.HasPrefix(a, "-") {
			unknown = append(unknown, a)
		}
	}
	if len(unknown) > 0 {
		p.fail("stop 不认识旗标 " + strings.Join(unknown, " ") + "（只支持 --help）")
		p.log(append([]string{""}, usageLines...)...)
		return 2
	}

	p.log("本机收尾（npm run stop · 账本 " + d.statePath + "）")
	st := d.read(d.statePath)
	recorded := validProcs(st)
	if len(recorded) == 0 {
		if st != nil {
			p.log("· 账本在，但里面没有一条可用的 PID 记录（按无账本处理）")
		}
		return reportOrphans(p, d)
	}
	p.log("· 账本记录：started " + st.StartedAt + "，" + describe(recorded))

	host := st.Host
	if host == "" {
		host = contract.LoopbackHost
	}
	refused := 0
	kinds := make([]string, 0, len(recorded))
	for _, r := range recorded {
		kinds = append(kinds, fmt.Sprintf("%s:%d", r.Kind, r.PID))
		if !d.alive(r.PID) {
			p.log(fmt.Sprintf("   %s pid=%d 已不在 —— 无需结束（端口仍要复测）", r.Kind, r.PID))
			continue
		}
		want := launch.PidFingerprint(r.Kind)
		cmd := d.command(r.PID)
		if cmd != "" && !launch.CommandMatchesFingerprint(cmd, want) {
			refused++
			p.fail(fmt.Sprintf("   pid=%d 的命令行不含「%s」—— PID 可能已被复用，stop 拒绝动手", r.PID, want),
				"   现命令行："+proc.Clip(cmd, proc.CommandLineBudget),
				"   请人工确认后处置该 PID，别把这条读成「已收尾」")
			continue
		}
		if cmd == "" {
			p.log(fmt.Sprintf("   %s pid=%d 命令行读不到（权限或已退）—— 按账本仍执行结束，端口以复测为准",
				r.Kind, r.PID))
		}
		res := d.kill(r.PID, true)
		if !res.OK {
			// lh-dev 与 stop 并存时，网关先被结束会让 dev 立即收掉其余子进程并删账本；
			// stop 随后对这些 PID 的结束调用会报「找不到进程」——进程已不在不是拒绝动手。
			if !d.alive(r.PID) {
				p.log(fmt.Sprintf("   %s pid=%d 已不在 —— 无需结束（端口仍要复测）", r.Kind, r.PID))
				continue
			}
			refused++
			p.log(fmt.Sprintf("   %s pid=%d → 结束失败：%s", r.Kind, r.PID, res.Detail))
			continue
		}
		p.log(fmt.Sprintf("   %s pid=%d → 已结束", r.Kind, r.PID))
	}

	ports := uniquePorts(recorded)
	targets := make([]proc.Target, 0, len(ports))
	for _, port := range ports {
		targets = append(targets, proc.Target{Port: port, Host: host})
	}
	final := d.wait(targets, 0, 0)
	allFree := true
	for _, c := range final {
		if c.Free {
			p.ok(fmt.Sprintf("端口 %d 已释放", c.Port))
			continue
		}
		allFree = false
		owners := d.listening(c.Port)
		who := "归属未读出"
		if len(owners) > 0 {
			who = "占用 PID " + joinInts(owners, ",")
		}
		p.fail(fmt.Sprintf("端口 %d 仍在监听（%s）", c.Port, who))
	}

	_ = d.clear(d.statePath)
	closed := allFree && refused == 0
	note := "；收尾未闭合，按实登记（端口未全释放或有条目拒绝动手）"
	if closed {
		note = ""
	}
	p.log("· 账本已删除" + note)
	if !allFree {
		p.log("下一步：上面点名的 PID 不是账本里的进程，请人工处置后复跑 npm run doctor（现跑现取）")
	}
	if refused > 0 {
		p.log(fmt.Sprintf("下一步：%d 条目因指纹不符未结束，请按上面点名的 PID 人工处置", refused))
	}
	if allFree && refused == 0 {
		return 0
	}
	return 1
}

// reportOrphans 是「无账本」支路：把默认端口的占用者念出来让用户自己处置（不猜、不杀）。
// 念到了东西就退非 0——否则下一条命令会把「什么都没结束」读成「已收尾」。
func reportOrphans(p printer, d deps) int {
	wanted := []launch.Role{
		{Port: contract.DefaultDevServerPort, Host: contract.LoopbackHost, Role: "live dev server"},
		{Port: contract.DefaultConsolePort, Host: contract.LoopbackHost, Role: "console dev server"},
		{Port: contract.DefaultGatewayPort, Host: contract.LoopbackHost, Role: "网关 WS"},
	}
	targets := make([]proc.Target, 0, len(wanted))
	for _, w := range wanted {
		targets = append(targets, proc.Target{Port: w.Port, Host: w.Host})
	}
	probed := d.probe(targets)
	checks := make([]launch.Probe, 0, len(probed))
	for _, c := range probed {
		checks = append(checks, launch.Probe{Port: c.Port, Host: c.Host, Free: c.Free})
	}
	busy := launch.OccupiedWithRole(wanted, checks)
	if len(busy) == 0 {
		p.ok("默认端口本就空闲，没有 dev 账本可收尾（三条服务都没在跑）")
		return 0
	}
	for _, o := range busy {
		p.fail(fmt.Sprintf("端口 %d 被占（%s），但不在 dev 账本里 —— 那不是本脚本起的，stop 不动手",
			o.Port, o.Role))
		owners := d.listening(o.Port)
		if len(owners) == 0 {
			p.log(fmt.Sprintf("   归属未能读出；自查：netstat -ano | findstr :%d", o.Port))
			continue
		}
		for _, pid := range owners {
			cmd := d.command(pid)
			if cmd == "" {
				p.log(fmt.Sprintf("   占用者 PID %d · CommandLine 读不到（权限或已退）", pid))
				continue
			}
			p.log(fmt.Sprintf("   占用者 PID %d · %s", pid, proc.Clip(cmd, proc.CommandLineBudget)))
		}
		p.log(fmt.Sprintf("   要释放请在 PowerShell 里 Stop-Process -Id %d"+
			"（Git Bash 的 taskkill /PID 会被路径转换）", owners[0]))
	}
	p.log("", "按实登记：本脚本未结束任何进程，故 rc 非 0——别把它读成「已收尾」。")
	return 1
}

// ---------------------------------------------------------------- 账本读数

type record struct {
	Kind string
	PID  int
	Port int
}

// validProcs 把账本收成「PID 是正整数」的清单（对应 JS 的 Number.isFinite(p.pid) && p.pid > 0）。
// 非数字 PID 是被手改或旧版留下的行，必须挡在这里：拿它动手就是按垃圾读数杀进程。
func validProcs(st *proc.RawState) []record {
	if st == nil {
		return nil
	}
	out := []record{}
	for _, r := range st.Procs {
		pid, ok := proc.PositiveInt(r.PID)
		if !ok {
			continue
		}
		port, _ := proc.PositiveInt(r.Port)
		out = append(out, record{Kind: r.Kind, PID: pid, Port: port})
	}
	return out
}

func describe(list []record) string {
	parts := make([]string, 0, len(list))
	for _, r := range list {
		parts = append(parts, fmt.Sprintf("%s:%d", r.Kind, r.Port))
	}
	return strings.Join(parts, " / ")
}

func uniquePorts(list []record) []int {
	seen := map[int]bool{}
	out := []int{}
	for _, r := range list {
		if r.Port > 0 && !seen[r.Port] {
			seen[r.Port] = true
			out = append(out, r.Port)
		}
	}
	return out
}

func joinInts(list []int, sep string) string {
	parts := make([]string, 0, len(list))
	for _, n := range list {
		parts = append(parts, strconv.Itoa(n))
	}
	return strings.Join(parts, sep)
}

func hasHelp(argv []string) bool {
	for _, a := range argv {
		if a == "--help" || a == "-h" {
			return true
		}
	}
	return false
}

// main 是**唯一**一处退出（与 cmd/lh-gateway 同形制，由机检锁住 os.Exit 只出现一次）。
func main() {
	os.Exit(run(realDeps(), os.Args[1:], os.Stdout))
}

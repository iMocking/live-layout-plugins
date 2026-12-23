// cmd/lh-stop 的判据：只按账本动手、指纹复核、端口释放只信复测、rc 的语义。
//
// 「指纹不符拒绝动手」既用假件判，也起一条真诱饵进程（旧 Node 侧同条臂搬过来，§9.6 项 1）。
package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/launch"
	"github.com/iMocking/live-layout-plugins/internal/proc"
)

// fakeStop 建一份默认全「空闲 / 无账本」的假 deps，测试按需覆盖。
func fakeStop() (deps, *[]int, *int, *bool) {
	killed := &[]int{}
	cleared := 0
	clearCalled := &cleared
	clearedFlag := new(bool)
	d := deps{
		statePath: "/tmp/stop-test/state.json",
		read:      func(string) *proc.RawState { return nil },
		alive:     func(int) bool { return false },
		command:   func(int) string { return "" },
		kill: func(pid int, force bool) proc.KillResult {
			*killed = append(*killed, pid)
			return proc.KillResult{OK: true, Detail: "fake kill"}
		},
		probe: func(list []proc.Target) []proc.Check {
			res := make([]proc.Check, len(list))
			for i, t := range list {
				res[i] = proc.Check{Port: t.Port, Host: t.Host, Free: true}
			}
			return res
		},
		listening: func(int) []int { return nil },
		wait: func(list []proc.Target, _, _ int) []proc.Check {
			res := make([]proc.Check, len(list))
			for i, t := range list {
				res[i] = proc.Check{Port: t.Port, Host: t.Host, Free: true}
			}
			return res
		},
		clear: func(string) error {
			*clearCalled++
			*clearedFlag = true
			return nil
		},
	}
	return d, killed, clearCalled, clearedFlag
}

func ledgerState(procs ...proc.RawRecord) *proc.RawState {
	return &proc.RawState{Host: "127.0.0.1", StartedAt: "2026-12-23T00:00:00.000Z", Procs: procs}
}

func TestStopHelpAndUnknownFlag(t *testing.T) {
	d, killed, _, _ := fakeStop()
	var out bytes.Buffer
	if rc := run(d, []string{"--help"}, &out); rc != 0 {
		t.Errorf("--help 应退 0，实得 %d", rc)
	}
	if !strings.Contains(out.String(), "用法：npm run stop") || !strings.Contains(out.String(), "账本外的占用进程一律不动手") {
		t.Errorf("--help 文案缺用法面：%s", out.String())
	}
	out.Reset()
	if rc := run(d, []string{"--nope"}, &out); rc != 2 {
		t.Errorf("未知旗标应退 2，实得 %d", rc)
	}
	if !strings.Contains(out.String(), "不认识旗标 --nope") {
		t.Errorf("未知旗标文案不符：%s", out.String())
	}
	if len(*killed) != 0 {
		t.Error("旗标错时不应动手")
	}
}

func TestStopNoLedgerPortsFree(t *testing.T) {
	d, killed, _, _ := fakeStop()
	var out bytes.Buffer
	rc := run(d, nil, &out)
	if rc != 0 {
		t.Errorf("默认端口空闲且无账本应退 0，实得 %d：%s", rc, out.String())
	}
	if !strings.Contains(out.String(), "默认端口本就空闲") {
		t.Errorf("缺「默认端口本就空闲」：%s", out.String())
	}
	if len(*killed) != 0 {
		t.Error("无账本时不应结束任何进程")
	}
}

func TestStopNoLedgerBusyPortReportsOwnerOnly(t *testing.T) {
	d, killed, _, _ := fakeStop()
	d.probe = func(list []proc.Target) []proc.Check {
		res := make([]proc.Check, len(list))
		for i, t := range list {
			// 只让网关那枚忙，另两枚空闲
			busy := t.Port == contract.DefaultGatewayPort
			res[i] = proc.Check{Port: t.Port, Host: t.Host, Free: !busy}
			if busy {
				res[i].Code = "EADDRINUSE"
			}
		}
		return res
	}
	d.listening = func(port int) []int {
		if port == contract.DefaultGatewayPort {
			return []int{4321}
		}
		return nil
	}
	d.command = func(pid int) string { return "node scripts/dev.mjs --serve" }
	var out bytes.Buffer
	rc := run(d, nil, &out)
	if rc != 1 {
		t.Errorf("无账本但端口被占应退 1，实得 %d", rc)
	}
	text := out.String()
	for _, needle := range []string{
		"不在 dev 账本里", "stop 不动手", "占用者 PID 4321", "Stop-Process -Id 4321",
		"未结束任何进程", "网关 WS",
	} {
		if !strings.Contains(text, needle) {
			t.Errorf("无账本占用播报缺 %q：%s", needle, text)
		}
	}
	if len(*killed) != 0 {
		t.Error("账本外的占用进程一律不动手")
	}
}

func TestStopLedgerKillsAndVerifiesPorts(t *testing.T) {
	d, killed, clearCalled, cleared := fakeStop()
	d.read = func(string) *proc.RawState {
		return ledgerState(
			proc.RawRecord{Kind: launch.KindGateway, PID: float64(111), Port: float64(5175), Fingerprint: launch.PidFingerprint(launch.KindGateway)},
			proc.RawRecord{Kind: launch.KindOverlay, PID: float64(222), Port: float64(5174), Fingerprint: launch.PidFingerprint(launch.KindOverlay)},
			proc.RawRecord{Kind: launch.KindConsole, PID: float64(333), Port: float64(5176), Fingerprint: launch.PidFingerprint(launch.KindConsole)},
		)
	}
	d.alive = func(int) bool { return true }
	cmdLines := map[int]string{
		111: `D:\repo\dist\gateway\lh-gateway.exe --serve --port 5175`,
		222: `node D:\repo\node_modules\vite\bin\vite.js --port 5174`,
		333: `node D:\repo\node_modules\vite\bin\vite.js --port 5176`,
	}
	d.command = func(pid int) string { return cmdLines[pid] }
	var out bytes.Buffer
	rc := run(d, nil, &out)
	if rc != 0 {
		t.Fatalf("账本收尾闭合应退 0，实得 %d：%s", rc, out.String())
	}
	if len(*killed) != 3 {
		t.Errorf("应结束 3 个账本进程，实得 %d", len(*killed))
	}
	if *clearCalled == 0 || !*cleared {
		t.Error("收尾后应删账本")
	}
	text := out.String()
	for _, needle := range []string{"已结束", "端口 5175 已释放", "端口 5174 已释放", "端口 5176 已释放", "账本已删除"} {
		if !strings.Contains(text, needle) {
			t.Errorf("收尾输出缺 %q：%s", needle, text)
		}
	}
	if strings.Contains(text, "未闭合") {
		t.Errorf("闭合的收尾不应写未闭合：%s", text)
	}
}

func TestStopFingerprintMismatchRefuses(t *testing.T) {
	d, killed, clearCalled, _ := fakeStop()
	d.read = func(string) *proc.RawState {
		return ledgerState(
			proc.RawRecord{Kind: launch.KindGateway, PID: float64(333), Port: float64(5175), Fingerprint: launch.PidFingerprint(launch.KindGateway)},
		)
	}
	d.alive = func(int) bool { return true }
	d.command = func(int) string { return "some unrelated process --flag" }
	var out bytes.Buffer
	rc := run(d, nil, &out)
	if rc != 1 {
		t.Errorf("指纹不符应退 1，实得 %d：%s", rc, out.String())
	}
	if len(*killed) != 0 {
		t.Error("指纹不符时绝不动手")
	}
	if *clearCalled == 0 {
		t.Error("账本应被删（拒绝条目已登记）")
	}
	text := out.String()
	for _, needle := range []string{"拒绝动手", "PID 可能已被复用", "命令行不含", "1 条目因指纹不符"} {
		if !strings.Contains(text, needle) {
			t.Errorf("拒绝文案缺 %q：%s", needle, text)
		}
	}
	if strings.Contains(text, "→ 已结束") {
		t.Errorf("拒绝时不应出现「→ 已结束」：%s", text)
	}
}

func TestStopDeadPidSkipsKill(t *testing.T) {
	d, killed, _, _ := fakeStop()
	d.read = func(string) *proc.RawState {
		return ledgerState(
			proc.RawRecord{Kind: launch.KindOverlay, PID: float64(404), Port: float64(5174), Fingerprint: "vite"},
		)
	}
	d.alive = func(int) bool { return false }
	var out bytes.Buffer
	rc := run(d, nil, &out)
	if rc != 0 {
		t.Errorf("账本进程已不在且端口空闲应退 0，实得 %d：%s", rc, out.String())
	}
	if len(*killed) != 0 {
		t.Error("已不在的 PID 不应再杀")
	}
	if !strings.Contains(out.String(), "无需结束") {
		t.Errorf("缺「无需结束」：%s", out.String())
	}
}

func TestStopLedgerWithInvalidPidsTreatedAsNoLedger(t *testing.T) {
	d, killed, clearCalled, _ := fakeStop()
	d.read = func(string) *proc.RawState {
		return ledgerState(
			proc.RawRecord{Kind: launch.KindGateway, PID: "abc", Port: float64(5175)},
			proc.RawRecord{Kind: launch.KindOverlay, PID: float64(0), Port: float64(5174)},
		)
	}
	var out bytes.Buffer
	rc := run(d, nil, &out)
	if rc != 0 {
		t.Errorf("无可用的 PID 记录按无账本处理、端口空闲应退 0，实得 %d：%s", rc, out.String())
	}
	if len(*killed) != 0 {
		t.Error("垃圾 PID 不得用于动手")
	}
	if !strings.Contains(out.String(), "按无账本处理") {
		t.Errorf("缺「按无账本处理」：%s", out.String())
	}
	_ = clearCalled
}

func TestStopKillFailureAfterProcessGoneIsNotRefusal(t *testing.T) {
	d, _, _, _ := fakeStop()
	d.read = func(string) *proc.RawState {
		return ledgerState(
			proc.RawRecord{Kind: launch.KindOverlay, PID: float64(555), Port: float64(5174), Fingerprint: launch.PidFingerprint(launch.KindOverlay)},
		)
	}
	aliveCalls := 0
	d.alive = func(int) bool {
		aliveCalls++
		return aliveCalls == 1 // 预检时还在，kill 前被 lh-dev 的连带收尾带走
	}
	d.command = func(int) string { return `node D:\repo\node_modules\vite\bin\vite.js --port 5174` }
	d.kill = func(int, bool) proc.KillResult {
		return proc.KillResult{OK: false, Detail: "taskkill rc=128: 没有找到进程"}
	}
	var out bytes.Buffer
	rc := run(d, nil, &out)
	if rc != 0 {
		t.Errorf("进程已不在且端口已释放应退 0，实得 %d：%s", rc, out.String())
	}
	text := out.String()
	for _, needle := range []string{"已不在 —— 无需结束", "端口 5174 已释放"} {
		if !strings.Contains(text, needle) {
			t.Errorf("缺 %q：%s", needle, text)
		}
	}
	if strings.Contains(text, "拒绝动手") || strings.Contains(text, "未闭合") {
		t.Errorf("进程已不在不应记成拒绝动手或未闭合：%s", text)
	}
}

func TestStopStillListeningAfterKillIsNotClosed(t *testing.T) {
	d, killed, _, _ := fakeStop()
	d.read = func(string) *proc.RawState {
		return ledgerState(
			proc.RawRecord{Kind: launch.KindGateway, PID: float64(555), Port: float64(5175), Fingerprint: launch.PidFingerprint(launch.KindGateway)},
		)
	}
	d.alive = func(int) bool { return true }
	d.command = func(int) string { return `D:\repo\dist\gateway\lh-gateway.exe --serve` }
	d.wait = func(list []proc.Target, _, _ int) []proc.Check {
		res := make([]proc.Check, len(list))
		for i, t := range list {
			res[i] = proc.Check{Port: t.Port, Host: t.Host, Free: false, Code: "EADDRINUSE"}
		}
		return res
	}
	d.listening = func(int) []int { return []int{999} }
	var out bytes.Buffer
	rc := run(d, nil, &out)
	if rc != 1 {
		t.Errorf("端口未释放应退 1，实得 %d", rc)
	}
	if len(*killed) != 1 {
		t.Error("账本里的进程仍应按账本结束")
	}
	text := out.String()
	for _, needle := range []string{"端口 5175 仍在监听", "占用 PID 999", "未闭合", "不是账本里的进程"} {
		if !strings.Contains(text, needle) {
			t.Errorf("未闭合登记缺 %q：%s", needle, text)
		}
	}
}

// ---------------------------------------------------------------- 真诱饵进程

// TestStopHelperDecoy 是被 TestStopRefusesDecoyProcess 拉起来的诱饵（它不在 dev 账本里）。
func TestStopHelperDecoy(t *testing.T) {
	if os.Getenv("STOP_TEST_DECOY") != "1" {
		return
	}
	time.Sleep(60 * time.Second)
}

// 账本里记一枚别的 PID（真在跑的诱饵进程）+ overlay 指纹：stop 必须按指纹复核拒绝动手，
// 不得出现「→ 已结束」，诱饵进程仍活着，且 rc 非 0。
func TestStopRefusesDecoyProcess(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "state.json")
	cmd := exec.Command(os.Args[0], "-test.run=^TestStopHelperDecoy$")
	cmd.Env = append(os.Environ(), "STOP_TEST_DECOY=1")
	if err := cmd.Start(); err != nil {
		t.Fatalf("起诱饵进程失败：%v", err)
	}
	decoyPid := cmd.Process.Pid
	defer func() {
		_ = proc.KillTree(decoyPid, true)
		_ = cmd.Wait()
		_ = proc.ClearState(statePath)
	}()
	// 等诱饵真的起来（命令行读得到）
	deadline := time.Now().Add(5 * time.Second)
	for proc.ProcessCommand(decoyPid) == "" && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	st := proc.State{
		Version: 1, Host: "127.0.0.1", StartedAt: "2026-12-23T00:00:00.000Z", Root: "C:/repo",
		Procs: []proc.Record{{Kind: launch.KindOverlay, PID: decoyPid, Port: 5174, Fingerprint: launch.PidFingerprint(launch.KindOverlay)}},
	}
	if err := proc.WriteState(statePath, st); err != nil {
		t.Fatalf("写账本失败：%v", err)
	}

	d := realDeps()
	d.statePath = statePath
	// 端口阶段用假件：本臂只判「归属不符拒绝动手」，不依赖本机默认端口状态
	d.wait = func(list []proc.Target, _, _ int) []proc.Check {
		res := make([]proc.Check, len(list))
		for i, t := range list {
			res[i] = proc.Check{Port: t.Port, Host: t.Host, Free: true}
		}
		return res
	}
	var out bytes.Buffer
	rc := run(d, nil, &out)
	text := out.String()
	if rc == 0 {
		t.Errorf("拒绝动手时 rc 不应为 0：%s", text)
	}
	if !strings.Contains(text, "拒绝动手") && !strings.Contains(text, "命令行不含") {
		t.Errorf("输出缺拒绝文案：%s", text)
	}
	if strings.Contains(text, "→ 已结束") {
		t.Errorf("拒绝动手却出现「→ 已结束」：%s", text)
	}
	if !proc.PidAlive(decoyPid) {
		t.Error("诱饵进程被误杀了")
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		t.Error("拒绝条目登记后账本应被删")
	}
}

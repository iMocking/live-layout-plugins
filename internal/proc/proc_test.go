// internal/proc 的系统面判据：端口试探、账本读写、PID 读数、结束进程树。
//
// 真实系统面（net.Listen / taskkill / netstat）只在少数几条里碰：其余全是纯函数
// （PositiveInt / Clip / AnyBusy / 账本编解码）。
package proc

import (
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestProbePortAndProbePorts(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("起监听失败：%v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	busy := ProbePort(port, "127.0.0.1")
	if busy.Free {
		t.Fatalf("端口 %d 正被本测试监听，却报空闲", port)
	}
	if busy.Code != "EADDRINUSE" {
		t.Errorf("占用原因码 = %q，应为 EADDRINUSE", busy.Code)
	}
	_ = ln.Close()

	// 关掉监听后同一端口应空闲（bind 试探只认实际可绑性）
	deadline := time.Now().Add(2 * time.Second)
	var free Check
	for {
		free = ProbePort(port, "127.0.0.1")
		if free.Free || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !free.Free {
		t.Fatalf("关闭监听后端口 %d 仍报占用：%+v", port, free)
	}
	if free.Code != "" {
		t.Errorf("空闲时 Code 应为空串，实得 %q", free.Code)
	}

	// ProbePorts 返回顺序与入参一致（并发探多枚）
	ln2, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("起监听失败：%v", err)
	}
	defer func() { _ = ln2.Close() }()
	busyPort := ln2.Addr().(*net.TCPAddr).Port
	got := ProbePorts([]Target{
		{Port: port, Host: "127.0.0.1"},
		{Port: busyPort, Host: "127.0.0.1"},
	})
	if len(got) != 2 || got[0].Port != port || got[1].Port != busyPort {
		t.Fatalf("ProbePorts 顺序或条数不符：%+v", got)
	}
	if !got[0].Free || got[1].Free {
		t.Errorf("ProbePorts 读数不符：%+v", got)
	}
}

func TestWaitPortsFreeAndAnyBusy(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("起监听失败：%v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	targets := []Target{{Port: port, Host: "127.0.0.1"}}
	if WaitPortsFree(targets, 250, 50)[0].Free {
		t.Fatal("监听未关时 WaitPortsFree 应报占用")
	}
	if !AnyBusy([]Check{{Port: 1, Host: "127.0.0.1", Free: false}}) {
		t.Error("AnyBusy 应认得占用项")
	}
	if AnyBusy([]Check{{Port: 1, Host: "127.0.0.1", Free: true}}) {
		t.Error("全空闲时 AnyBusy 应为 false")
	}
	// 关监听后 WaitPortsFree 应在超时内等到释放
	_ = ln.Close()
	if !WaitPortsFree(targets, 2000, 50)[0].Free {
		t.Error("监听关闭后 WaitPortsFree 仍未等到释放")
	}
}

func TestLedgerRoundTripAndKeyOrder(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "nested", "live-layout-dev", "state.json")
	if ReadState(path) != nil {
		t.Fatal("不存在的账本应读成 nil")
	}
	st := State{
		Version:   1,
		Host:      "127.0.0.1",
		StartedAt: "2026-12-23T00:00:00.000Z",
		Root:      "C:/repo",
		Procs: []Record{
			{Kind: "gateway", PID: 111, Port: 5175, Fingerprint: "dist/gateway/lh-gateway"},
			{Kind: "overlay", PID: 222, Port: 5174, Fingerprint: "vite"},
		},
	}
	if err := WriteState(path, st); err != nil {
		t.Fatalf("WriteState 失败：%v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读账本失败：%v", err)
	}
	if !strings.HasSuffix(string(raw), "\n") {
		t.Error("账本应以换行收尾（与 JSON.stringify(…,null,2)+\"\\n\" 同形）")
	}
	// 键序是契约：顶层 version,host,startedAt,root,procs；条目 kind,pid,port,fingerprint
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("账本 JSON 不可解：%v", err)
	}
	if got := orderedKeys(t, raw, []string{"version", "host", "startedAt", "root", "procs"}); !reflect.DeepEqual(got, []string{"version", "host", "startedAt", "root", "procs"}) {
		t.Errorf("顶层键序 = %v", got)
	}
	if got := orderedKeys(t, raw, []string{"kind", "pid", "port", "fingerprint"}); !reflect.DeepEqual(got, []string{"kind", "pid", "port", "fingerprint"}) {
		t.Errorf("条目键序 = %v", got)
	}

	back := ReadState(path)
	if back == nil || back.Host != "127.0.0.1" || back.StartedAt != st.StartedAt || len(back.Procs) != 2 {
		t.Fatalf("ReadState 读回不符：%+v", back)
	}
	if pid, ok := PositiveInt(back.Procs[0].PID); !ok || pid != 111 {
		t.Errorf("读回 pid = %d ok=%v", pid, ok)
	}

	// 非法 JSON / 非对象 / 非数字 PID 的宽松读取
	bad := filepath.Join(dir, "bad.json")
	_ = os.WriteFile(bad, []byte("{not json"), 0o644)
	if ReadState(bad) != nil {
		t.Error("非法 JSON 应读成 nil")
	}
	mixed := filepath.Join(dir, "mixed.json")
	_ = os.WriteFile(mixed, []byte(`{"procs":[{"kind":"gateway","pid":"abc","port":5175},{"kind":"overlay","pid":222,"port":5174}]}`), 0o644)
	ms := ReadState(mixed)
	if ms == nil || len(ms.Procs) != 2 {
		t.Fatalf("宽松读取不应因单条畸形整份失败：%+v", ms)
	}
	if _, ok := PositiveInt(ms.Procs[0].PID); ok {
		t.Error("非数字 PID 应被 PositiveInt 挡下")
	}

	if err := ClearState(path); err != nil {
		t.Errorf("ClearState 失败：%v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Error("ClearState 后账本仍在盘上")
	}
	if err := ClearState(path); err != nil {
		t.Errorf("ClearState 应幂等：%v", err)
	}
	if err := ClearState(filepath.Join(dir, "never", "there.json")); err != nil {
		t.Errorf("删不存在的账本不算错：%v", err)
	}
}

// orderedKeys 按给定候选键在原始 JSON 里**依次**出现的先后判定（每个键的第一次出现必须晚于上一个）。
func orderedKeys(t *testing.T, raw []byte, want []string) []string {
	t.Helper()
	s := string(raw)
	out := []string{}
	from := 0
	for len(want) > 0 {
		best := -1
		bestAt := len(s) + 1
		for i, k := range want {
			at := strings.Index(s[from:], `"`+k+`"`)
			if at < 0 {
				t.Fatalf("账本里缺键 %q：%s", k, s)
			}
			if from+at < bestAt {
				bestAt = from + at
				best = i
			}
		}
		out = append(out, want[best])
		from = bestAt + len(want[best]) + 2
		want = append(want[:best], want[best+1:]...)
	}
	return out
}

func TestPositiveIntAndClip(t *testing.T) {
	cases := []struct {
		v  any
		n  int
		ok bool
	}{
		{float64(5), 5, true},
		{float64(0), 0, false},
		{float64(-3), 0, false},
		{float64(5.5), 0, false},
		{int(9), 9, true},
		{int(-1), 0, false},
		{json.Number("42"), 42, true},
		{json.Number("0"), 0, false},
		{"abc", 0, false},
		{nil, 0, false},
	}
	for _, c := range cases {
		n, ok := PositiveInt(c.v)
		if n != c.n || ok != c.ok {
			t.Errorf("PositiveInt(%#v) = (%d,%v)，应为 (%d,%v)", c.v, n, ok, c.n, c.ok)
		}
	}
	if Clip("abcdef", 3) != "abc" || Clip("abc", 10) != "abc" {
		t.Error("Clip 截断不符")
	}
	if Clip("中文字", 2) != "中文" {
		t.Errorf("Clip 按字符（rune）截断：%q", Clip("中文字", 2))
	}
}

func TestSortedKeys(t *testing.T) {
	got := sortedKeys(map[int]bool{30: true, 5: true, 17: true})
	if !reflect.DeepEqual(got, []int{5, 17, 30}) {
		t.Errorf("sortedKeys = %v", got)
	}
	if len(sortedKeys(map[int]bool{})) != 0 {
		t.Error("空集应回空表")
	}
}

// TestProcHelperSleep 是子进程用的睡眠靶（被 TestPidAliveListeningAndKill 拉起来）。
func TestProcHelperSleep(t *testing.T) {
	if os.Getenv("PROC_TEST_SLEEP") != "1" {
		return
	}
	time.Sleep(60 * time.Second)
}

func TestPidAliveListeningAndKill(t *testing.T) {
	if PidAlive(0) || PidAlive(-1) {
		t.Error("非正 PID 应判不活着")
	}
	if !PidAlive(os.Getpid()) {
		t.Error("本进程 PID 应判活着")
	}
	// 自己监听一枚端口，归属读出应包含本进程
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("起监听失败：%v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	owners := ListeningPids(port)
	found := false
	for _, p := range owners {
		if p == os.Getpid() {
			found = true
		}
	}
	_ = ln.Close()
	if !found {
		t.Errorf("ListeningPids(%d) = %v，不含本进程 %d", port, owners, os.Getpid())
	}

	// 真起一条子进程，用 KillTree 结束，PidAlive 转 false
	cmd := exec.Command(os.Args[0], "-test.run=^TestProcHelperSleep$")
	cmd.Env = append(os.Environ(), "PROC_TEST_SLEEP=1")
	if err := cmd.Start(); err != nil {
		t.Fatalf("起睡眠子进程失败：%v", err)
	}
	pid := cmd.Process.Pid
	defer func() { _ = cmd.Process.Kill() }()
	if !PidAlive(pid) {
		t.Fatalf("刚起的子进程 pid=%d 应判活着", pid)
	}
	res := KillTree(pid, true)
	if !res.OK {
		t.Fatalf("KillTree 失败：%s", res.Detail)
	}
	_ = cmd.Wait()
	deadline := time.Now().Add(5 * time.Second)
	for PidAlive(pid) && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	if PidAlive(pid) {
		t.Errorf("KillTree 后 pid=%d 仍判活着", pid)
	}
	if cmd := ProcessCommand(pid); cmd != "" {
		t.Logf("已退进程仍能读到命令行（属平台缓存，不断言）：%s", Clip(cmd, 80))
	}
}

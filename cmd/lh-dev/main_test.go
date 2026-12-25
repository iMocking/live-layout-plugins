// cmd/lh-dev 的判据：拒收、占用播报、账本冲突/陈旧、旗标转发、照抄区逐字取横幅，
// 以及一条真起三条进程（网关 + live/console 两枚 vite）的实跑臂（§9.6 项 1 / DEC-86）。
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/launch"
	"github.com/iMocking/live-layout-plugins/internal/proc"
)

const miniViteConfig = `export default {
  build: {
    rollupOptions: {
      input: {
        index: "index.html",
        probe: "probe.html",
      },
    },
  },
}
`

const miniConsoleViteConfig = `export default {
  build: {
    rollupOptions: {
      input: {
        index: "index.html",
      },
    },
  },
}
`

const miniConsoleRoutes = `export const routes = [
  { path: "/", element: null },
  { path: "/editor", element: null },
  { path: "/ops", element: null },
  { path: "/preview", element: null },
  { path: "*", element: null },
]
`

// fakeEnv 是假 deps 场景：网关横幅里的 ws/status 指到一枚真 httptest 服务，
// 所以 wsHandshake 与 fetchConfigOrigins 走真网络；其余全为假件。
type fakeEnv struct {
	t           *testing.T
	d           deps
	reqs        *[]childReq
	killed      *[]int
	root        string
	statePath   string
	wsURL       string
	statusURL   string
	ledgerRaw   *[]byte
	devPort     int
	gatewayPort int
	consolePort int
}

func newFakeEnv(t *testing.T, devPort, gatewayPort, consolePort int) *fakeEnv {
	t.Helper()
	const defaultOrigins = `["http://127.0.0.1:5173","http://127.0.0.1:5174"]`
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/status":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"transport":{"configOrigins":`+defaultOrigins+`}}`)
		case "/ws":
			hj, ok := w.(http.Hijacker)
			if !ok {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			conn, buf, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = buf.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
			_ = buf.Flush()
			_ = conn.Close()
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(ts.Close)
	host := strings.TrimPrefix(ts.URL, "http://")
	banner := "gateway · 已启动（只绑环回，Ctrl-C 结束）\n" +
		"  ws:     ws://" + host + "/ws\n" +
		"  status: " + ts.URL + "/status\n" +
		"  logs:   http://" + host + "/logs/export\n" +
		"  source: stub · 配置状态 ready\n" +
		"  桩事件源在跑\n"

	dir := t.TempDir()
	env := &fakeEnv{
		t:           t,
		root:        filepath.Join(dir, "repo"),
		statePath:   filepath.Join(dir, "state.json"),
		wsURL:       "ws://" + host + "/ws",
		statusURL:   ts.URL + "/status",
		devPort:     devPort,
		gatewayPort: gatewayPort,
		consolePort: consolePort,
	}
	reqs := []childReq{}
	killed := []int{}
	ledgerRaw := []byte{}
	env.reqs, env.killed, env.ledgerRaw = &reqs, &killed, &ledgerRaw
	env.d = deps{
		root:      env.root,
		overlay:   filepath.Join(env.root, "apps", "live"),
		console:   filepath.Join(env.root, "apps", "console"),
		statePath: env.statePath,
		exists:    func(string) bool { return true },
		readText: func(p string) (string, error) {
			slash := filepath.ToSlash(p)
			switch {
			case strings.HasSuffix(slash, "/apps/console/src/routes.tsx"):
				return miniConsoleRoutes, nil
			case strings.HasSuffix(slash, "/apps/console/vite.config.ts"):
				return miniConsoleViteConfig, nil
			default:
				return miniViteConfig, nil
			}
		},
		probe: func(list []proc.Target) []proc.Check {
			res := make([]proc.Check, len(list))
			for i, t2 := range list {
				res[i] = proc.Check{Port: t2.Port, Host: t2.Host, Free: true}
			}
			return res
		},
		alive:     func(int) bool { return false },
		listening: func(int) []int { return nil },
		command:   func(int) string { return "" },
		kill: func(pid int, _ bool) proc.KillResult {
			killed = append(killed, pid)
			return proc.KillResult{OK: true, Detail: "fake kill"}
		},
		spawn: func(r childReq) *child {
			reqs = append(reqs, r)
			c := &child{kind: r.kind}
			switch r.kind {
			case launch.KindGateway:
				c.pid = 111
				c.write([]byte(banner))
			case launch.KindConsole:
				c.pid = 333
				c.setExit("退出码 0") // 让 waitResident 立刻返回（本臂只判到照抄区）
			default:
				c.pid = 222
				c.setExit("退出码 0")
			}
			return c
		},
		build: func(io.Writer) error { return nil },
		get: func(string) (int, int, error) {
			// 照抄区渲染时账本已落盘（recordLedger 在 u.get 之前调用），在这里快照一份
			if raw, err := os.ReadFile(env.statePath); err == nil {
				ledgerRaw = raw
			}
			return 200, 1234, nil
		},
		now: func() time.Time { return time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC) },
	}
	return env
}

func TestDevHelpAndRejections(t *testing.T) {
	env := newFakeEnv(t, 5174, 5175, 5176)
	var out bytes.Buffer
	if rc := run(env.d, []string{"--help"}, &out); rc != 0 {
		t.Errorf("--help 应退 0，实得 %d", rc)
	}
	text := out.String()
	for _, needle := range []string{"用法：npm run dev -- [flags]", "别名 --port", "npm run stop", "--no-gateway", "--source", "--console-port", "--only"} {
		if !strings.Contains(text, needle) {
			t.Errorf("--help 文案缺 %q：%s", needle, text)
		}
	}
	// 单端两枚 npm 键用的旗标必须能在 --help 面上抄到（照 `--help` 抄不到 = 能用但没人知道）
	if !strings.Contains(text, "--only <live|console>") {
		t.Errorf("--help 没写 --only 的取值集：%s", text)
	}
	for _, argv := range [][]string{
		{"5174"},
		{"--host", "0.0.0.0"},
		{"--dev-port", "abc"},
		{"--console-port"},
		{"--console-port", "abc"},
		{"--console-port", "0"},
		{"--dev-port", "5174", "--console-port", "5174"},
		{"--gateway-port", "5175", "--console-port", "5175"},
		// 显式值撞另一枚的默认端口：缺省端口同样生效（5173 dev / 5310 gateway / 5174 console）
		{"--console-port", "5173"},
		{"--dev-port", "5310"},
		{"--gateway-port", "5174"},
		// --only 面：缺值 / 取值集 / 被排除那一端仍给端口旗标（别名同轴）
		{"--only"},
		{"--only", "overlay"},
		{"--only", "live", "--console-port", "5176"},
		{"--only", "console", "--port", "5176"},
	} {
		out.Reset()
		rc := run(env.d, argv, &out)
		if rc != 2 {
			t.Errorf("argv %v 应退 2，实得 %d：%s", argv, rc, out.String())
		}
		if !strings.Contains(out.String(), "用法：npm run dev -- [flags]") {
			t.Errorf("argv %v 拒收后应回显用法：%s", argv, out.String())
		}
		if !strings.Contains(out.String(), "✗") {
			t.Errorf("argv %v 拒收应以 ✗ 报出：%s", argv, out.String())
		}
	}
	if len(*env.reqs) != 0 {
		t.Errorf("旗标被拒时不应 spawn：%d", len(*env.reqs))
	}
	if _, err := os.Stat(env.statePath); !os.IsNotExist(err) {
		t.Error("旗标被拒时不应写账本")
	}
}

func TestDevOccupiedPortReportedWithoutSpawning(t *testing.T) {
	env := newFakeEnv(t, 5174, 5175, 5176)
	env.d.probe = func(list []proc.Target) []proc.Check {
		res := make([]proc.Check, len(list))
		for i, t2 := range list {
			busy := t2.Port == 5175
			res[i] = proc.Check{Port: t2.Port, Host: t2.Host, Free: !busy}
			if busy {
				res[i].Code = "EADDRINUSE"
			}
		}
		return res
	}
	env.d.listening = func(port int) []int {
		if port == 5175 {
			return []int{4321}
		}
		return nil
	}
	env.d.command = func(int) string { return "node scripts/dev.mjs --serve" }
	var out bytes.Buffer
	rc := run(env.d, []string{"--dev-port", "5174", "--gateway-port", "5175", "--console-port", "5176"}, &out)
	if rc != 1 {
		t.Errorf("端口被占应退 1，实得 %d", rc)
	}
	text := out.String()
	for _, needle := range []string{
		"端口 5175 已被占用（网关 WS，绑 127.0.0.1）", "dev 不顺延端口", "占用者 PID 4321",
		"Stop-Process -Id 4321", "npm run stop",
	} {
		if !strings.Contains(text, needle) {
			t.Errorf("占用播报缺 %q：%s", needle, text)
		}
	}
	if len(*env.reqs) != 0 {
		t.Errorf("端口被占时不应 spawn 任何子进程：%d", len(*env.reqs))
	}
	if _, err := os.Stat(env.statePath); !os.IsNotExist(err) {
		t.Error("端口被占时不应写账本")
	}
}

func TestDevLiveLedgerBlocksStart(t *testing.T) {
	env := newFakeEnv(t, 5174, 5175, 5176)
	if err := proc.WriteState(env.statePath, proc.State{
		Version: 1, Host: "127.0.0.1", StartedAt: "2026-12-23T00:00:00.000Z", Root: "C:/repo",
		Procs: []proc.Record{{Kind: launch.KindGateway, PID: 777, Port: 5175, Fingerprint: launch.PidFingerprint(launch.KindGateway)}},
	}); err != nil {
		t.Fatalf("写账本失败：%v", err)
	}
	env.d.alive = func(pid int) bool { return pid == 777 }
	var out bytes.Buffer
	rc := run(env.d, []string{"--dev-port", "5174", "--gateway-port", "5175", "--console-port", "5176"}, &out)
	if rc != 1 {
		t.Errorf("已有活账本应退 1，实得 %d：%s", rc, out.String())
	}
	text := out.String()
	for _, needle := range []string{"已有一组 dev 在跑", "gateway pid=777 :5175", "npm run stop"} {
		if !strings.Contains(text, needle) {
			t.Errorf("账本冲突播报缺 %q：%s", needle, text)
		}
	}
	if len(*env.reqs) != 0 {
		t.Errorf("账本冲突时不应 spawn：%d", len(*env.reqs))
	}
	if _, err := os.Stat(env.statePath); err != nil {
		t.Error("账本冲突时不应删现有账本")
	}
}

func TestDevHappyPathWritesLedgerAndCopyArea(t *testing.T) {
	env := newFakeEnv(t, 5199, 5175, 5198)
	// 陈旧账本（PID 已不在）：应被清掉并按新进程重写，不挡启动
	if err := proc.WriteState(env.statePath, proc.State{
		Version: 1, Host: "127.0.0.1", StartedAt: "old", Root: "C:/old",
		Procs: []proc.Record{{Kind: launch.KindGateway, PID: 999, Port: 5175, Fingerprint: launch.PidFingerprint(launch.KindGateway)}},
	}); err != nil {
		t.Fatalf("写陈旧账本失败：%v", err)
	}
	var out bytes.Buffer
	rc := run(env.d, []string{"--dev-port", "5199", "--gateway-port", "5175", "--console-port", "5198", "--source", "stub"}, &out)
	if rc != 0 {
		t.Fatalf("happy path 应退 0，实得 %d：%s", rc, out.String())
	}
	text := out.String()

	if len(*env.reqs) != 3 {
		t.Fatalf("应 spawn 3 条子进程（网关 + 两枚 vite），实得 %d", len(*env.reqs))
	}
	gw, ov, cs := (*env.reqs)[0], (*env.reqs)[1], (*env.reqs)[2]
	if gw.kind != launch.KindGateway {
		t.Errorf("第一条应是 gateway：%s", gw.kind)
	}
	wantGwExe := filepath.Join(env.root, "dist", "gateway", "lh-gateway"+exeSuffix())
	if gw.exe != wantGwExe {
		t.Errorf("网关 exe = %q，应为 %q", gw.exe, wantGwExe)
	}
	wantGwArgs := []string{"--serve", "--port", "5175", "--source", "stub"}
	if strings.Join(gw.args, " ") != strings.Join(wantGwArgs, " ") {
		t.Errorf("网关 argv = %v，应为 %v", gw.args, wantGwArgs)
	}
	if gw.cwd != env.root {
		t.Errorf("网关 cwd = %q，应为 %q", gw.cwd, env.root)
	}
	if ov.kind != launch.KindOverlay || ov.exe != "node" {
		t.Errorf("第二条应是 overlay/node：%+v", ov)
	}
	viteBin := filepath.Join(env.root, "node_modules", "vite", "bin", "vite.js")
	wantViteArgs := []string{viteBin, "--host", "127.0.0.1", "--port", "5199", "--strictPort"}
	if strings.Join(ov.args, " ") != strings.Join(wantViteArgs, " ") {
		t.Errorf("live vite argv = %v，应为 %v", ov.args, wantViteArgs)
	}
	if ov.cwd != env.d.overlay {
		t.Errorf("live vite cwd = %q，应为 %q", ov.cwd, env.d.overlay)
	}
	foundEnv := false
	for _, e := range ov.env {
		if e == contract.GatewayPortEnv+"=5175" {
			foundEnv = true
		}
	}
	if !foundEnv {
		t.Errorf("live vite env 缺 %s=5175", contract.GatewayPortEnv)
	}
	if cs.kind != launch.KindConsole || cs.exe != "node" {
		t.Errorf("第三条应是 console/node：%+v", cs)
	}
	wantConsoleArgs := []string{viteBin, "--host", "127.0.0.1", "--port", "5198", "--strictPort"}
	if strings.Join(cs.args, " ") != strings.Join(wantConsoleArgs, " ") {
		t.Errorf("console vite argv = %v，应为 %v", cs.args, wantConsoleArgs)
	}
	if cs.cwd != env.d.console {
		t.Errorf("console vite cwd = %q，应为 %q", cs.cwd, env.d.console)
	}
	foundConsoleEnv := false
	for _, e := range cs.env {
		if e == contract.GatewayPortEnv+"=5175" {
			foundConsoleEnv = true
		}
	}
	if !foundConsoleEnv {
		t.Errorf("console vite env 缺 %s=5175", contract.GatewayPortEnv)
	}

	// 账本快照（照抄区渲染时抓的）
	if len(*env.ledgerRaw) == 0 {
		t.Fatal("照抄区渲染时账本还没落盘")
	}
	var st proc.State
	if err := json.Unmarshal(*env.ledgerRaw, &st); err != nil {
		t.Fatalf("账本 JSON 不可解：%v", err)
	}
	if st.Version != 1 || st.Host != "127.0.0.1" || st.StartedAt != "2026-12-23T00:00:00.000Z" || len(st.Procs) != 3 {
		t.Errorf("账本头不符：%+v", st)
	}
	wantProcs := []proc.Record{
		{Kind: launch.KindGateway, PID: 111, Port: 5175, Fingerprint: launch.PidFingerprint(launch.KindGateway)},
		{Kind: launch.KindOverlay, PID: 222, Port: 5199, Fingerprint: launch.PidFingerprint(launch.KindOverlay)},
		{Kind: launch.KindConsole, PID: 333, Port: 5198, Fingerprint: launch.PidFingerprint(launch.KindConsole)},
	}
	if len(st.Procs) == 3 {
		for i := range wantProcs {
			if st.Procs[i] != wantProcs[i] {
				t.Errorf("账本条目[%d] = %+v，应为 %+v", i, st.Procs[i], wantProcs[i])
			}
		}
	}

	for _, needle := range []string{
		"本机一键启动（npm run dev · " + filepath.ToSlash(env.root) + "）",
		"· 两枚 vite 均绑 127.0.0.1：live dev server :5199（2 枚入口）/ console dev server :5198（3 个路由，DEC-86）",
		"· 网关已就绪：" + env.wsURL,
		"──── 照抄区（直播姬「素材 → 添加素材 → 浏览器」逐字抄，别手拼路径） ────",
		"✓ http://127.0.0.1:5199/index.html   观众可见层画面（200 · 1234 B）",
		"✓ http://127.0.0.1:5199/probe.html   B-1 alpha 探针（200 · 1234 B）",
		"✓ http://127.0.0.1:5198/#/editor   主题编辑器（console #/editor）（200 · 1234 B）",
		"✓ http://127.0.0.1:5198/#/ops   运营台（console #/ops）（200 · 1234 B）",
		"✓ http://127.0.0.1:5198/#/preview   主题预览（console #/preview）（200 · 1234 B）",
		"✓ " + env.wsURL + "   网关事件流 ws（逐字取自下方网关横幅；握手成功",
		"✓ " + env.statusURL + "   状态端点（configOrigins http://127.0.0.1:5173 / http://127.0.0.1:5174）",
		"网关自带横幅原文（ws: / status: / logs: / source: 就是照抄区的出处）：",
		"  ws:     " + env.wsURL,
		"  status: " + env.statusURL,
		"⚠ 当前 dev 源 http://127.0.0.1:5199 不在网关的 config.apply 白名单里（现读 http://127.0.0.1:5173 / http://127.0.0.1:5174）",
		"⚠ 当前 dev 源 http://127.0.0.1:5198 不在网关的 config.apply 白名单里（现读 http://127.0.0.1:5173 / http://127.0.0.1:5174）",
		"dev 账本",
		"· 子进程的输出会接在这里",
	} {
		if !strings.Contains(text, needle) {
			t.Errorf("输出缺 %q：\n%s", needle, text)
		}
	}
	if len(*env.killed) != 1 || (*env.killed)[0] != 111 {
		t.Errorf("收尾应只结束未退出的网关（111），实得 %v", *env.killed)
	}
	if _, err := os.Stat(env.statePath); !os.IsNotExist(err) {
		t.Error("dev 收尾后账本应被删")
	}
}

func TestDevNoGatewaySkipsGatewayChild(t *testing.T) {
	env := newFakeEnv(t, 5198, 5310, 5197)
	var out bytes.Buffer
	rc := run(env.d, []string{"--no-gateway", "--dev-port", "5198", "--console-port", "5197"}, &out)
	if rc != 0 {
		t.Fatalf("--no-gateway 应退 0，实得 %d：%s", rc, out.String())
	}
	if len(*env.reqs) != 2 || (*env.reqs)[0].kind != launch.KindOverlay || (*env.reqs)[1].kind != launch.KindConsole {
		t.Fatalf("--no-gateway 应 spawn overlay + console 两枚 vite：%+v", *env.reqs)
	}
	text := out.String()
	for _, needle := range []string{
		"网关未起（--no-gateway）",
		"✓ http://127.0.0.1:5198/index.html",
		"✓ http://127.0.0.1:5197/#/ops",
	} {
		if !strings.Contains(text, needle) {
			t.Errorf("输出缺 %q：%s", needle, text)
		}
	}
	if strings.Contains(text, "网关已就绪") {
		t.Errorf("--no-gateway 不应有「网关已就绪」：%s", text)
	}
	if len(*env.ledgerRaw) == 0 {
		t.Fatal("--no-gateway 也应写账本")
	}
	var st proc.State
	if err := json.Unmarshal(*env.ledgerRaw, &st); err != nil {
		t.Fatalf("账本 JSON 不可解：%v", err)
	}
	if len(st.Procs) != 2 ||
		st.Procs[0].Kind != launch.KindOverlay || st.Procs[0].Port != 5198 ||
		st.Procs[1].Kind != launch.KindConsole || st.Procs[1].Port != 5197 {
		t.Errorf("--no-gateway 账本应记 overlay + console：%+v", st.Procs)
	}
}

func TestDevOnlySingleApp(t *testing.T) {
	// 把 console 的默认端口标成被占：整栈跑必须红，单端跑必须照起——这才证明 --only
	// 真的把那枚进程从预检与 spawn 里拿掉了，而不是起了两枚只藏一行输出。
	busyConsole := func(list []proc.Target) []proc.Check {
		res := make([]proc.Check, len(list))
		for i, target := range list {
			res[i] = proc.Check{
				Port: target.Port, Host: target.Host, Free: target.Port != contract.DefaultConsolePort,
			}
		}
		return res
	}
	ctl := newFakeEnv(t, contract.DefaultDevServerPort, contract.DefaultGatewayPort, contract.DefaultConsolePort)
	ctl.d.probe = busyConsole
	var ctlOut bytes.Buffer
	if rc := run(ctl.d, nil, &ctlOut); rc != 1 {
		t.Fatalf("对照臂：console 端口被占时整栈应退 1，实得 %d：%s", rc, ctlOut.String())
	}
	if len(*ctl.reqs) != 0 {
		t.Errorf("对照臂预检失败时不应 spawn：%+v", *ctl.reqs)
	}
	if !strings.Contains(ctlOut.String(), "console dev server") {
		t.Errorf("对照臂应点名被占的是 console 那枚：%s", ctlOut.String())
	}

	env := newFakeEnv(t, contract.DefaultDevServerPort, contract.DefaultGatewayPort, contract.DefaultConsolePort)
	env.d.probe = busyConsole
	var out bytes.Buffer
	if rc := run(env.d, []string{"--only", "live"}, &out); rc != 0 {
		t.Fatalf("--only live 应退 0（未起那一端不参与预检），实得 %d：%s", rc, out.String())
	}
	if len(*env.reqs) != 2 ||
		(*env.reqs)[0].kind != launch.KindGateway || (*env.reqs)[1].kind != launch.KindOverlay {
		t.Fatalf("--only live 应只 spawn 网关 + live vite：%+v", *env.reqs)
	}
	if got := (*env.reqs)[1].cwd; !strings.HasSuffix(filepath.ToSlash(got), "/apps/live") {
		t.Errorf("--only live 的 vite root 应是 apps/live，实得 %s", got)
	}
	text := out.String()
	for _, needle := range []string{
		"单端 vite 绑（--only live）127.0.0.1：live dev server :5173（2 枚入口）",
		"✓ http://127.0.0.1:5173/index.html   观众可见层画面",
		"dev 账本",
	} {
		if !strings.Contains(text, needle) {
			t.Errorf("输出缺 %q：%s", needle, text)
		}
	}
	for _, absent := range []string{"两枚 vite 均绑", "5174/#/", "运营台（console #/ops）"} {
		if strings.Contains(text, absent) {
			t.Errorf("--only live 的面上不该出现 %q：%s", absent, text)
		}
	}
	var st proc.State
	if err := json.Unmarshal(*env.ledgerRaw, &st); err != nil {
		t.Fatalf("账本 JSON 不可解：%v", err)
	}
	if len(st.Procs) != 2 || st.Procs[0].Kind != launch.KindGateway || st.Procs[1].Kind != launch.KindOverlay {
		t.Errorf("--only live 的账本应只记网关 + overlay：%+v", st.Procs)
	}

	// 另一端 + --no-gateway：只剩一枚 vite，网关那行横幅与白名单播报都不该出现
	env2 := newFakeEnv(t, contract.DefaultDevServerPort, contract.DefaultGatewayPort, contract.DefaultConsolePort)
	var out2 bytes.Buffer
	if rc := run(env2.d, []string{"--only", "console", "--no-gateway"}, &out2); rc != 0 {
		t.Fatalf("--only console --no-gateway 应退 0，实得 %d：%s", rc, out2.String())
	}
	if len(*env2.reqs) != 1 || (*env2.reqs)[0].kind != launch.KindConsole {
		t.Fatalf("--only console --no-gateway 应只 spawn console vite：%+v", *env2.reqs)
	}
	if got := (*env2.reqs)[0].cwd; !strings.HasSuffix(filepath.ToSlash(got), "/apps/console") {
		t.Errorf("--only console 的 vite root 应是 apps/console，实得 %s", got)
	}
	text2 := out2.String()
	for _, needle := range []string{
		"单端 vite 绑（--only console）127.0.0.1：console dev server :5174（3 个路由，DEC-86）",
		"✓ http://127.0.0.1:5174/#/ops   运营台（console #/ops）",
		"网关未起（--no-gateway）",
	} {
		if !strings.Contains(text2, needle) {
			t.Errorf("输出缺 %q：%s", needle, text2)
		}
	}
	if strings.Contains(text2, "5173/") {
		t.Errorf("--only console 的照抄区不该出现 live 那枚入口：%s", text2)
	}
}

func TestEnsureGatewayArtifactArms(t *testing.T) {
	env := newFakeEnv(t, 5174, 5175, 5176)
	gatewayBin := filepath.Join(env.root, "dist", "gateway", "lh-gateway"+exeSuffix())
	var out bytes.Buffer

	env.d.build = func(io.Writer) error { return errors.New("boom") }
	if err := ensureGatewayArtifact(env.d, &out, gatewayBin); err == nil {
		t.Error("build 失败应回错")
	}
	for _, needle := range []string{"网关产物缺失", "npm run build 没成", "boom"} {
		if !strings.Contains(out.String(), needle) {
			t.Errorf("build 失败播报缺 %q：%s", needle, out.String())
		}
	}

	out.Reset()
	env.d.build = func(io.Writer) error { return nil }
	env.d.exists = func(string) bool { return false }
	if err := ensureGatewayArtifact(env.d, &out, gatewayBin); err == nil {
		t.Error("build rc=0 但产物仍不在应回错")
	}
	for _, needle := range []string{"build rc=0", "仍不在", "GO_BUILD_TARGETS"} {
		if !strings.Contains(out.String(), needle) {
			t.Errorf("产物仍缺失播报缺 %q：%s", needle, out.String())
		}
	}

	out.Reset()
	env.d.exists = func(string) bool { return true }
	if err := ensureGatewayArtifact(env.d, &out, gatewayBin); err != nil {
		t.Errorf("产物在时应回 nil：%v", err)
	}
	if !strings.Contains(out.String(), "先跑一次 npm run build") {
		t.Errorf("缺「先跑一次 npm run build」：%s", out.String())
	}
}

func TestFetchConfigOriginsAndWsHandshake(t *testing.T) {
	env := newFakeEnv(t, 5174, 5175, 5176)
	origins, err := fetchConfigOrigins(env.statusURL)
	if err != nil {
		t.Fatalf("fetchConfigOrigins 失败：%v", err)
	}
	if strings.Join(origins, " ") != "http://127.0.0.1:5173 http://127.0.0.1:5174" {
		t.Errorf("configOrigins = %v", origins)
	}
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "not json")
	}))
	t.Cleanup(bad.Close)
	if _, err := fetchConfigOrigins(bad.URL); err == nil {
		t.Error("非 JSON 的 /status 应回错")
	}

	ok, note := wsHandshake(env.wsURL)
	if !ok || !strings.Contains(note, "握手成功") {
		t.Errorf("wsHandshake(横幅 ws) = (%v, %q)，应 101 成功", ok, note)
	}
	if ok, note := wsHandshake(bad.URL + "/ws"); ok {
		t.Errorf("普通 HTTP 200 不应算握手成功：%q", note)
	}
	if ok, _ := wsHandshake("://bad"); ok {
		t.Error("非法 URL 应判失败")
	}
}

// ---------------------------------------------------------------- 实跑臂（§9.6 项 1）

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func freeTestPort(t *testing.T, avoid ...int) int {
	t.Helper()
	for i := 0; i < 30; i++ {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("试探空闲端口失败：%v", err)
		}
		port := ln.Addr().(*net.TCPAddr).Port
		_ = ln.Close()
		skip := false
		for _, a := range avoid {
			if port == a {
				skip = true
			}
		}
		if !skip {
			return port
		}
	}
	t.Fatal("拿不到空闲端口")
	return 0
}

func uniqueStrings(list []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, s := range list {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func repoRoot(t *testing.T) string {
	t.Helper()
	abs, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("解析仓库根失败：%v", err)
	}
	return abs
}

// TestDevRealRunWithStop 是一条真起三条进程（网关 + live/console 两枚 vite）的实跑：
// 照抄区每串都可达，ws 与网关横幅字面相同，lh-stop 释放三枚端口并退 0。
func TestDevRealRunWithStop(t *testing.T) {
	root := repoRoot(t)
	if _, err := os.Stat(filepath.Join(root, "node_modules", "vite", "bin", "vite.js")); err != nil {
		t.Fatalf("node_modules/vite 不在（先 npm install）：%v", err)
	}
	tmp := t.TempDir()
	devBin := filepath.Join(tmp, "lh-dev"+exeSuffix())
	stopBin := filepath.Join(tmp, "lh-stop"+exeSuffix())
	buildOne := func(out, pkg string) {
		t.Helper()
		cmd := exec.Command("go", "build", "-o", out, pkg)
		cmd.Dir = root
		if b, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("go build %s 失败：%v\n%s", pkg, err, b)
		}
	}
	buildOne(devBin, "./cmd/lh-dev")
	buildOne(stopBin, "./cmd/lh-stop")
	gwBin := filepath.Join(root, filepath.FromSlash(launch.GatewayArtifact())) + exeSuffix()
	if _, err := os.Stat(gwBin); err != nil {
		buildOne(gwBin, "./cmd/lh-gateway")
	}

	devPort := freeTestPort(t, contract.DefaultDevServerPort, contract.DefaultGatewayPort, contract.DefaultConsolePort)
	gatewayPort := freeTestPort(t, contract.DefaultDevServerPort, contract.DefaultGatewayPort, contract.DefaultConsolePort, devPort)
	consolePort := freeTestPort(t, contract.DefaultDevServerPort, contract.DefaultGatewayPort, contract.DefaultConsolePort, devPort, gatewayPort)
	statePath := launch.DevStatePath("")
	_ = proc.ClearState(statePath)

	cmd := exec.Command(devBin, "--dev-port", strconv.Itoa(devPort), "--gateway-port", strconv.Itoa(gatewayPort),
		"--console-port", strconv.Itoa(consolePort), "--source", "stub")
	cmd.Dir = root
	buf := &lockedBuffer{}
	cmd.Stdout = buf
	cmd.Stderr = buf
	if err := cmd.Start(); err != nil {
		t.Fatalf("起 lh-dev 失败：%v", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	exited := false
	defer func() {
		if !exited {
			_ = proc.KillTree(cmd.Process.Pid, true)
			<-done
		}
		if st := proc.ReadState(statePath); st != nil {
			for _, r := range st.Procs {
				if pid, ok := proc.PositiveInt(r.PID); ok {
					_ = proc.KillTree(pid, true)
				}
			}
		}
		_ = proc.ClearState(statePath)
	}()

	deadline := time.Now().Add(120 * time.Second)
	ready := false
	for time.Now().Before(deadline) {
		text := buf.String()
		if strings.Contains(text, "· 子进程的输出会接在这里") {
			ready = true
			break
		}
		select {
		case err := <-done:
			exited = true
			t.Fatalf("lh-dev 提前退出：%v\n%s", err, tailLines(text, 30))
		default:
		}
		time.Sleep(300 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("120s 内没打完照抄区：\n%s", tailLines(buf.String(), 30))
	}
	out := buf.String()

	// 账本：三条进程（网关 + live/console 两枚 vite）、端口、指纹、活着、命令行复核
	st := proc.ReadState(statePath)
	if st == nil {
		t.Fatalf("dev 起来了却没写账本：\n%s", out)
	}
	if len(st.Procs) != 3 {
		t.Fatalf("账本应记 3 条：%+v", st.Procs)
	}
	seen := map[string]bool{}
	for _, r := range st.Procs {
		seen[r.Kind] = true
		pid, ok := proc.PositiveInt(r.PID)
		if !ok || !proc.PidAlive(pid) {
			t.Errorf("%s pid 读不到或不活着：%v", r.Kind, r.PID)
			continue
		}
		port, _ := proc.PositiveInt(r.Port)
		wantPort := devPort
		switch r.Kind {
		case launch.KindGateway:
			wantPort = gatewayPort
		case launch.KindConsole:
			wantPort = consolePort
		}
		if port != wantPort {
			t.Errorf("%s 端口 %d ≠ %d", r.Kind, port, wantPort)
		}
		if r.Fingerprint != launch.PidFingerprint(r.Kind) {
			t.Errorf("%s 指纹 %q ≠ %q", r.Kind, r.Fingerprint, launch.PidFingerprint(r.Kind))
		}
		if cl := proc.ProcessCommand(pid); cl != "" && !launch.CommandMatchesFingerprint(cl, launch.PidFingerprint(r.Kind)) {
			t.Errorf("%s 命令行与指纹不匹配：%s", r.Kind, cl)
		}
	}
	if !seen[launch.KindGateway] || !seen[launch.KindOverlay] || !seen[launch.KindConsole] {
		t.Errorf("账本缺 kind：%v", seen)
	}

	// 照抄区：每串可达，ws 与横幅字面相同
	lines := strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n")
	copyLines := []string{}
	for _, l := range lines {
		if strings.ContainsAny(l, "✓✗") && strings.Contains(l, "://") {
			copyLines = append(copyLines, l)
		}
	}
	// 五枚入口（live index/probe + console editor/ops/preview）+ ws + status = **7 行**（DEC-86）
	if len(copyLines) < 7 {
		t.Errorf("照抄区只有 %d 行可抄地址：\n%s", len(copyLines), strings.Join(copyLines, "\n"))
	}
	baseDev := "http://127.0.0.1:" + strconv.Itoa(devPort)
	baseConsole := "http://127.0.0.1:" + strconv.Itoa(consolePort)
	for _, want := range []string{
		baseDev + "/index.html",
		baseDev + "/probe.html",
		baseConsole + "/#/editor",
		baseConsole + "/#/ops",
		baseConsole + "/#/preview",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("照抄区缺入口地址 %s：\n%s", want, out)
		}
	}
	portAlt := strconv.Itoa(devPort) + "|" + strconv.Itoa(gatewayPort) + "|" + strconv.Itoa(consolePort)
	stopClass := `[^\s（）)"'，,]*`
	httpRe := regexp.MustCompile(`https?://127\.0\.0\.1:(?:` + portAlt + `)/` + stopClass)
	httpUrls := uniqueStrings(httpRe.FindAllString(out, -1))
	// 五枚入口 + status = 至少 6 枚本端口对上的 http 地址。
	if len(httpUrls) < 6 {
		t.Errorf("只提取到 %d 枚本端口对上的 http 地址：%v", len(httpUrls), httpUrls)
	}
	client := &http.Client{Timeout: 10 * time.Second}
	for _, u := range httpUrls {
		res, err := client.Get(u)
		if err != nil {
			t.Errorf("横幅地址 %s 打不开：%v", u, err)
			continue
		}
		_ = res.Body.Close()
		if res.StatusCode < 200 || res.StatusCode >= 400 {
			t.Errorf("横幅地址 %s 实际返回 %d", u, res.StatusCode)
		}
	}
	wsRe := regexp.MustCompile(`ws://127\.0\.0\.1:` + strconv.Itoa(gatewayPort) + `/` + stopClass)
	wsUrls := uniqueStrings(wsRe.FindAllString(out, -1))
	banner := launch.ParseGatewayBanner(out)
	if banner == nil || banner.WS == nil {
		t.Fatalf("输出里没有网关自带横幅的 ws: 行：\n%s", out)
	}
	bannerWS := *banner.WS
	var copyWs []string
	for _, l := range copyLines {
		copyWs = append(copyWs, wsRe.FindAllString(l, -1)...)
	}
	copyWs = uniqueStrings(copyWs)
	if len(copyWs) == 0 {
		t.Errorf("照抄区里没有 ws 地址：%s", strings.Join(copyLines, "\n"))
	} else if len(copyWs) != 1 || copyWs[0] != bannerWS {
		t.Errorf("照抄区 ws %v 与横幅 ws %q 不逐字相同", copyWs, bannerWS)
	}
	if len(wsUrls) != 1 || wsUrls[0] != bannerWS {
		t.Errorf("输出里出现别形 ws 地址：%v（横幅 %q）", wsUrls, bannerWS)
	}
	if strings.Count(bannerWS, "/ws") != 1 {
		t.Errorf("ws 串里出现了 %d 枚 /ws 尾段：%s", strings.Count(bannerWS, "/ws"), bannerWS)
	}
	if !strings.Contains(out, "  ws:     "+bannerWS) {
		t.Errorf("网关横幅原文 `  ws:     %s` 不在输出里", bannerWS)
	}
	if banner.Status == nil || !strings.Contains(out, "  status: "+*banner.Status) {
		t.Error("网关横幅原文 status 行不在输出里")
	}
	if !regexp.MustCompile(`白名单|来源`).MatchString(out) {
		t.Error("换端口时没点名 config.apply 来源白名单的代价")
	}
	if !strings.Contains(out, "不在网关的 config.apply 白名单里") {
		t.Errorf("非默认 dev 端口应点名白名单代价：\n%s", out)
	}
	if !strings.Contains(out, "⚠ 当前 dev 源 "+baseConsole+" 不在网关的 config.apply 白名单里") {
		t.Errorf("非默认 console 端口应点名白名单代价：\n%s", out)
	}

	// 收尾交给 lh-stop
	stopCtx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	stopCmd := exec.CommandContext(stopCtx, stopBin)
	stopCmd.Dir = root
	stopOut, stopErr := stopCmd.CombinedOutput()
	if stopErr != nil {
		t.Fatalf("stop 应 rc=0，实得 %v\n%s", stopErr, stopOut)
	}
	if !regexp.MustCompile(`已释放`).MatchString(string(stopOut)) {
		t.Errorf("stop 输出缺「已释放」：%s", stopOut)
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		t.Error("stop 跑完账本还在")
	}
	checks := proc.ProbePorts([]proc.Target{
		{Port: devPort, Host: contract.LoopbackHost},
		{Port: gatewayPort, Host: contract.LoopbackHost},
		{Port: consolePort, Host: contract.LoopbackHost},
	})
	for _, c := range checks {
		if !c.Free {
			t.Errorf("端口 %d 收尾后仍在监听（stop 说释放了，实测没有）", c.Port)
		}
	}
	select {
	case err := <-done:
		exited = true
		if err != nil {
			t.Errorf("stop 后 lh-dev 应以 rc=0 退出：%v", err)
		}
	case <-time.After(15 * time.Second):
		t.Error("stop 后 15s 内 lh-dev 未退出")
	}
}

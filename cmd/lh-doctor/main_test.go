// cmd/lh-doctor 的旗标面与环境项判据（§9.2 / §9.6 项 4）。
//
// 真实环境项（node_modules / 端口）在单测里换成假件，确保读数不随本机端口状态变化；
// 真机 `npm run doctor` 的绿由交付时的实跑臂给。
package main

import (
	"bytes"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/proc"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	abs, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("解析仓库根失败：%v", err)
	}
	return abs
}

func fakeDoctor(now time.Time) *doctor {
	d := &doctor{
		root:  "C:/repo",
		out:   &bytes.Buffer{},
		probe: func(list []proc.Target) []proc.Check { return nil },
		now:   func() time.Time { return now },
	}
	return d
}

func TestRunRejectsAnyArgv(t *testing.T) {
	for _, argv := range [][]string{{"--serve"}, {"--help"}, {"--port", "9"}, {"doctor"}} {
		var out bytes.Buffer
		rc := run(argv, &out)
		if rc != 2 {
			t.Errorf("argv %v 的退出码 = %d，应为 2", argv, rc)
		}
		text := out.String()
		if !strings.Contains(text, "不接受任何参数") {
			t.Errorf("argv %v 的报错文案不含「不接受任何参数」：%s", argv, text)
		}
		for _, a := range argv {
			if !strings.Contains(text, a) {
				t.Errorf("argv %v 的回显里丢了参数 %q：%s", argv, a, text)
			}
		}
	}
}

func TestEnginesFloorAndCmpVersion(t *testing.T) {
	if enginesFloor(">=22.0.0") != "22.0.0" {
		t.Errorf("enginesFloor(>=22.0.0) = %q", enginesFloor(">=22.0.0"))
	}
	if enginesFloor("^22.0.0") != "" {
		t.Errorf("没有 >= 时应取不到：%q", enginesFloor("^22.0.0"))
	}
	cases := []struct {
		a, b string
		want int
	}{
		{"24.22.1", "22.0.0", 1},
		{"22.0.0", "22.0.0", 0},
		{"20.1.9", "22.0.0", -1},
		{"10.9.0", "10.9", 0},
		{"1.2.3.4", "1.2.3", 1},
	}
	for _, c := range cases {
		got := cmpVersion(c.a, c.b)
		if (got < 0) != (c.want < 0) || (got > 0) != (c.want > 0) {
			t.Errorf("cmpVersion(%s,%s) = %d，应为 %d", c.a, c.b, got, c.want)
		}
	}
}

// checkNode / checkNpm 的上下限判定用假 tool 跑，不依赖本机装了什么。
func TestCheckNodeAndNpmFloors(t *testing.T) {
	now := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	// 版本低于下限 ⇒ FAIL（engines 从真实 package.json 读，仓库根向上找得到）
	d := fakeDoctor(now)
	d.root = repoRoot(t)
	d.tool = func(name string, args []string) (string, bool) {
		switch name {
		case "node":
			return "v10.0.0", true
		case "npm":
			return "4.0.0\n", true
		}
		return "", false
	}
	d.readJSON("package.json")
	d.checkNode()
	d.checkNpm()
	if len(d.res) != 2 {
		t.Fatalf("应记 2 条：%+v", d.res)
	}
	for _, r := range d.res {
		if r.status != "FAIL" {
			t.Errorf("%s 低于下限应 FAIL，实得 %s（%s）", r.label, r.status, r.detail)
		}
	}

	d2 := fakeDoctor(now)
	d2.root = repoRoot(t)
	d2.tool = func(name string, args []string) (string, bool) {
		switch name {
		case "node":
			return "v24.22.1", true
		case "npm":
			return "10.9.0\n", true
		case "pnpm":
			return "", false
		}
		return "", false
	}
	d2.checkNode()
	d2.checkNpm()
	for _, r := range d2.res {
		if r.status != "PASS" {
			t.Errorf("%s 高于下限应 PASS，实得 %s（%s）", r.label, r.status, r.detail)
		}
	}

	// node 不可执行 ⇒ FAIL 且不 panic
	d3 := fakeDoctor(now)
	d3.root = repoRoot(t)
	d3.tool = func(name string, args []string) (string, bool) { return "", false }
	d3.checkNode()
	if len(d3.res) != 1 || d3.res[0].status != "FAIL" {
		t.Errorf("node 不可执行应 FAIL：%+v", d3.res)
	}
}

// Go 下限来自 go.mod 的 go 行（§9.7 项 f）：低于下限或缺工具链都 FAIL，且带下一步动作。
func TestCheckGoFloor(t *testing.T) {
	now := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	low := fakeDoctor(now)
	low.root = repoRoot(t)
	low.tool = func(string, []string) (string, bool) { return "go version go1.20.0 windows/amd64", true }
	low.checkGo()
	if len(low.res) != 1 || low.res[0].status != "FAIL" || !strings.Contains(low.res[0].next, "升级 Go") {
		t.Errorf("低于 go.mod 下限应 FAIL 并给下一步：%+v", low.res)
	}
	missing := fakeDoctor(now)
	missing.root = repoRoot(t)
	missing.tool = func(string, []string) (string, bool) { return "", false }
	missing.checkGo()
	if len(missing.res) != 1 || missing.res[0].status != "FAIL" || !strings.Contains(missing.res[0].next, "装 Go") {
		t.Errorf("缺 go 工具链应 FAIL 并指路装 Go：%+v", missing.res)
	}
	ok := fakeDoctor(now)
	ok.root = repoRoot(t)
	ok.tool = func(string, []string) (string, bool) { return "go version go1.27.1 windows/amd64", true }
	ok.checkGo()
	if len(ok.res) != 1 || ok.res[0].status != "PASS" || !strings.Contains(ok.res[0].detail, "go1.27.1") {
		t.Errorf("满足下限应 PASS：%+v", ok.res)
	}
}

// doctor 的 workspaces 期望表：TS 网关退役（DEC-89）后恰三枚，且不得再出现网关包——
// 这条是「撤行必须与删包同批」的反向锁：留着那一行，doctor 会在不存在的目录上报 FAIL。
func TestWorkspaceExpectedMatchesLiveApps(t *testing.T) {
	seen := map[string]string{}
	for _, w := range workspaceExpected {
		seen[w.name] = w.dir
	}
	if _, stale := seen["@soforge/live-layout-gateway"]; stale {
		t.Errorf("workspaces 期望表还留着已退役的网关包：%v", seen)
	}
	if len(seen) != 3 {
		t.Errorf("期望表应恰三枚（shared / overlay / console），实得 %d：%v", len(seen), seen)
	}
	if seen["@soforge/live-layout-overlay"] != "apps/live" ||
		seen["@soforge/live-layout-shared"] != "packages/shared" ||
		seen["@soforge/live-layout-console"] != "apps/console" {
		t.Errorf("workspaces 期望表与 DEC-14 / DEC-86 / DEC-89 不符：%v", seen)
	}
}

func TestDoctorPassesWithFakeEnvironment(t *testing.T) {
	// 在真实仓库根上跑一遍（文件系统项是真的），但版本与端口用假件 —— 不依赖本机 Node 版本与端口状态。
	var out bytes.Buffer
	now := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	d := &doctor{
		root: repoRoot(t),
		out:  &out,
		probe: func(list []proc.Target) []proc.Check {
			res := make([]proc.Check, len(list))
			for i, t := range list {
				res[i] = proc.Check{Port: t.Port, Host: t.Host, Free: true}
			}
			return res
		},
		tool: func(name string, args []string) (string, bool) {
			switch name {
			case "node":
				return "v24.22.1", true
			case "npm":
				return "10.9.0\n", true
			case "go":
				return "go version go1.27.1 windows/amd64", true
			}
			return "", false
		},
		now: func() time.Time { return now },
	}
	d.checkNode()
	d.checkNpm()
	d.checkGo()
	d.checkPnpm()
	d.checkPorts()
	d.checkWorkspaces()
	d.checkTooling()
	d.checkContract()
	for _, r := range d.res {
		if r.status == "FAIL" {
			t.Errorf("%s 不应 FAIL：%s（下一步 %s）", r.label, r.detail, r.next)
		}
	}
	// 契约常量读数来自 Go 侧常量（§9.6 项 4 的「搬不过来」那一面）
	joined := ""
	for _, r := range d.res {
		joined += r.label + " " + r.detail + "\n"
	}
	for _, needle := range []string{"envelope v", "指标", "槽位", "safeInset"} {
		if !strings.Contains(joined, needle) {
			t.Errorf("契约常量行缺 %q：%s", needle, joined)
		}
	}
	if !strings.Contains(joined, "pnpm 可用性") {
		t.Error("缺 pnpm 可用性这一条环境事实记录")
	}
}

// Package main 是 `lh-doctor`：本机运行环境自检（承接退役前的 scripts/doctor.mjs，DEC-89 已删；docs-04 P-1）。
//
// 旗标面是空的（§9.2：`lh-doctor` 无旗标）——任何参数都被拒并退 2，这条判据落进契约件的
// `launchers.doctorFlags: []`，两侧各跑一遍。
//
// 四枚「必须逐字搬」的面（§9.6 项 3）都在这里：节点/npm 版本下限的比较形制、workspaces 的
// 期望表、工具依赖名单、产物落点与存在性探针。它们逐字搬是因为**判据本身是环境事实的口径**，
// 换了措辞就等于换了一条闸门。
//
// 一处**搬不过来**的面（已在回报里点名）：JS 侧的 `loadShared()` + `checkContract()` 靠
// import 共享包来读契约常量；Go 侧不 import TS 包，改由 §6.3 的三臂对账承载（`go test` 断
// Go 常量 == 契约件、`test/contract-pack.test.mjs` 断 TS 常量 == 契约件、`npm run gen:check`
// 断件本身没漂）。所以这里的「契约常量可读」一行报的是 Go 侧常量 + 指路那三道闸，
// 不是把 shared 的读数假装复述一遍。
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/launch"
	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/proc"
)

// workspaceExpected 是 npm workspaces 的期望表（包名 → 目录），本表即唯一真相。
//
// §9.6 项 4 的因果：撤掉某一行必须与删包同批，否则 doctor 会在仍然存在的包上报 FAIL。
// `@soforge/live-layout-gateway` 那一行随 apps/gateway 一起撤（DEC-89 的 switch-4 退役批），
// 由 TestWorkspaceExpectedMatchesLiveApps 反向守住——它现在断的是「表里没有网关包且恰三枚」。
// 旧 Node 侧 `scripts/doctor.mjs` 同批删除，本表不再需要与第二份表逐字对表。
var workspaceExpected = []struct{ name, dir string }{
	{"@soforge/live-layout-shared", "packages/shared"},
	{"@soforge/live-layout-overlay", "apps/live"},
	{"@soforge/live-layout-console", "apps/console"},
}

// tooling 是「装齐了才谈得上构建」的三枚依赖与它们支撑的命令。
var tooling = []struct{ name, note string }{
	{"typescript", "npm run build / npm run typecheck"},
	{"prettier", "npm run lint:format"},
	{"vite", "npm run build:live / npm run build:console / npm run dev -- --no-gateway"},
}

// writableOuts 是产物落点（2026-12-15 裁决：apps 侧集中在仓库根 dist/，shared 原地不动）。
var writableOuts = []string{"packages/shared/dist", "dist/gateway", "dist/live", "dist/console", "config"}

type result struct {
	status string
	label  string
	detail string
	next   string
}

type doctor struct {
	root  string
	out   io.Writer
	res   []result
	probe func([]proc.Target) []proc.Check
	tool  func(string, []string) (string, bool)
	now   func() time.Time
}

func (d *doctor) record(status, label, detail, next string) {
	d.res = append(d.res, result{status: status, label: label, detail: detail, next: next})
}
func (d *doctor) pass(label, detail string) { d.record("PASS", label, detail, "") }
func (d *doctor) info(label, detail string) { d.record("INFO", label, detail, "") }
func (d *doctor) fail(label, detail, next string) {
	d.record("FAIL", label, detail, next)
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout))
}

// run 返回退出码：0 全绿 / 1 有 FAIL / 2 给了旗标。
func run(argv []string, out io.Writer) int {
	if len(argv) > 0 {
		_, _ = io.WriteString(out, "✗ doctor 不接受任何参数（实得 "+strings.Join(argv, " ")+
			"）；要修环境请按上一轮 npm run build 的输出逐项处理\n")
		return 2
	}
	root := paths.FindRepoRoot(mustWd())
	if root == "" {
		root = mustWd()
	}
	d := &doctor{root: root, out: out, probe: proc.ProbePorts, tool: runTool, now: time.Now}
	started := d.now()
	d.checkNode()
	d.checkNpm()
	d.checkGo()
	d.checkPnpm()
	d.checkPorts()
	d.checkWorkspaces()
	d.checkTooling()
	d.checkWritable()
	d.checkContract()

	fmt.Fprintf(out, "本机环境自检（npm run doctor · %s）\n", filepath.ToSlash(d.root))
	fmt.Fprintf(out, "\n")
	for _, r := range d.res {
		fmt.Fprintf(out, "  [%s] %s — %s\n", r.status, r.label, r.detail)
		if r.next != "" {
			fmt.Fprintf(out, "         下一步：%s\n", r.next)
		}
	}
	fails, passes, infos := 0, 0, 0
	for _, r := range d.res {
		switch r.status {
		case "FAIL":
			fails++
		case "PASS":
			passes++
		case "INFO":
			infos++
		}
	}
	fmt.Fprintf(out, "\n")
	fmt.Fprintf(out, "结果：%d 通过 / %d 失败 / %d 记录，耗时 %.1fs\n",
		passes, fails, infos, d.now().Sub(started).Seconds())
	if fails > 0 {
		fmt.Fprintf(out, "G0 未达成：按上面的「下一步」逐条修复后重跑 npm run doctor。\n")
		return 1
	}
	fmt.Fprintf(out, "G0 环境项通过（doctor 全绿）。\n")
	return 0
}

// ---------------------------------------------------------------- 各项检查

func (d *doctor) checkNode() {
	pkg := d.readJSON("package.json")
	wanted := enginesFloor(pkg.enginesNode())
	cur, ok := d.tool("node", []string{"--version"})
	if !ok {
		d.fail("Node 版本", "node 不可执行", "确认 Node 已安装并在 PATH 中（engines 下限 "+or(wanted, "未声明")+"）")
		return
	}
	if wanted == "" {
		d.info("Node 版本", cur+"（package.json engines 未声明下限）")
		return
	}
	if cmpVersion(strings.TrimPrefix(cur, "v"), wanted) >= 0 {
		d.pass("Node 版本", cur+" ≥ engines 下限 "+wanted)
	} else {
		d.fail("Node 版本", "当前 "+cur+"，低于 engines 下限 "+wanted,
			"切到 Node "+wanted+" 或更高后重跑 npm run doctor")
	}
}

func (d *doctor) checkNpm() {
	wanted := enginesFloor(d.readJSON("package.json").enginesNpm())
	cur, ok := d.tool("npm", []string{"--version"})
	if !ok {
		d.fail("npm 版本", "npm 不可执行", "确认 npm 随 Node 安装并在 PATH 中，再重跑本脚本")
		return
	}
	first := strings.SplitN(cur, "\n", 2)[0]
	if wanted == "" || cmpVersion(first, wanted) >= 0 {
		d.pass("npm 版本", first+"（engines 下限 "+or(wanted, "未声明")+"）")
		return
	}
	d.fail("npm 版本", "当前 "+first+"，低于 engines 下限 "+wanted, "升级 npm 到 "+wanted+"+")
}

// checkGo 是 §8 项 4 / §9.7 项 f 的 Go 工具链下限：下限只读 go.mod 的 go 行（不在 Go 侧
// 再抄一份版本数），`go version` 的实得版本从 `go version go1.27.1 windows/amd64` 里取。
func (d *doctor) checkGo() {
	wanted := d.goModFloor()
	cur, ok := d.tool("go", []string{"version"})
	if !ok {
		d.fail("Go 版本", "go 不可执行", "装 Go "+or(wanted, "（版本要求见 go.mod）")+" 或以上并重开终端后重跑 npm run doctor")
		return
	}
	ver := goVersionRe.FindStringSubmatch(cur)
	if ver == nil {
		d.fail("Go 版本", "无法从 `go version` 读数解析版本："+firstLine(cur),
			"确认 go 在 PATH 中且 `go version` 输出形如 `go version goX.Y.Z ...`")
		return
	}
	if wanted == "" || cmpVersion(ver[1], wanted) >= 0 {
		d.pass("Go 版本", ver[0]+"（go.mod 下限 "+or(wanted, "未声明")+"）")
		return
	}
	d.fail("Go 版本", "当前 "+ver[0]+"，低于 go.mod 下限 "+wanted,
		"升级 Go 到 "+wanted+"+ 并重开终端后重跑 npm run doctor")
}

// goVersionRe 从 `go version go1.27.1 windows/amd64` 取 `go1.27.1`；`go1.27` 这类无补丁号也收。
var goVersionRe = regexp.MustCompile(`go([0-9]+\.[0-9]+(?:\.[0-9]+)?)`)

func (d *doctor) goModFloor() string {
	raw, err := os.ReadFile(filepath.Join(d.root, "go.mod"))
	if err != nil {
		return ""
	}
	m := regexp.MustCompile(`(?m)^go\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)\s*$`).FindSubmatch(raw)
	if m == nil {
		return ""
	}
	return string(m[1])
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexAny(s, "\r\n"); i >= 0 {
		return s[:i]
	}
	return s
}

// checkPnpm 只把 pnpm 记成**环境事实**：本工程安装与启动都只用 npm workspaces（DEC-14），
// 所以这里绝不输出「请安装 pnpm」之类的动作；但脚本面或仓库根出现 pnpm 痕迹是硬 FAIL。
func (d *doctor) checkPnpm() {
	pkg := d.readJSON("package.json")
	var offending []string
	for _, name := range pkg.scriptNames() {
		if regexp.MustCompile(`\bpnpm\b`).MatchString(pkg.Scripts[name]) {
			offending = append(offending, name)
		}
	}
	if len(offending) > 0 {
		d.fail("包管理器", "根 package.json 脚本引用了 pnpm："+strings.Join(offending, ", "),
			"删掉这些脚本内容：本工程只用 npm workspaces（docs/02 DEC-14）")
		return
	}
	for _, junk := range []string{"pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs"} {
		if d.exists(junk) {
			d.fail("包管理器", "仓库根存在 "+junk, "删除它：npm workspaces 的锁文件是 package-lock.json")
			return
		}
	}
	out, ok := d.tool("pnpm", []string{"--version"})
	known := "本机不可用"
	if ok {
		known = "本机存在 " + out
	}
	d.info("pnpm 可用性", known+" —— 记录为环境事实，安装与启动都不需要它（A-9）")
}

// checkPorts 探默认端口（值只取自 internal/contract/ports.go，这里不写第二份表）。
func (d *doctor) checkPorts() {
	list := []proc.Target{
		{Port: contract.DefaultGatewayPort, Host: contract.LoopbackHost},
		{Port: contract.DefaultDevServerPort, Host: contract.LoopbackHost},
		{Port: contract.DefaultConsolePort, Host: contract.LoopbackHost},
	}
	for _, c := range d.probe(list) {
		role := "live dev server"
		switch c.Port {
		case contract.DefaultGatewayPort:
			role = "网关 WS"
		case contract.DefaultConsolePort:
			role = "console dev server"
		}
		if c.Free {
			d.pass(fmt.Sprintf("端口 %d", c.Port), fmt.Sprintf("空闲（%s，只绑 %s）", role, c.Host))
			continue
		}
		d.fail(fmt.Sprintf("端口 %d", c.Port), fmt.Sprintf("被占用（%s）", c.Code),
			fmt.Sprintf("查占用进程并停掉：netstat -ano | findstr :%d", c.Port))
	}
}

func (d *doctor) checkWorkspaces() {
	pkg := d.readJSON("package.json")
	declared := strings.Join(pkg.Workspaces, ",")
	if pkg.hasWorkspace("apps/*") && pkg.hasWorkspace("packages/*") {
		d.pass("workspaces 声明", declared+"（DEC-14）")
	} else {
		d.fail("workspaces 声明", "["+declared+"]", "根 package.json 需声明 apps/* 与 packages/*")
	}
	for _, w := range workspaceExpected {
		link := filepath.Join(append([]string{d.root, "node_modules"}, strings.Split(w.name, "/")...)...)
		if !d.existsAbs(link) {
			d.fail("workspace "+w.name, "node_modules 下没有链接",
				"执行 npm install（npm workspaces 会建立 workspace 链接）")
			continue
		}
		target := link
		if real, err := filepath.EvalSymlinks(link); err == nil && !samePath(real, link) {
			target = real
		} else if dest, err := os.Readlink(link); err == nil {
			// 本机实测：npm 在 Windows 上建的是目录符号链 / junction，EvalSymlinks 有时原样返回，
			// 这时用 Readlink 直接读目标（相对目标按链接所在目录解析）。
			if !filepath.IsAbs(dest) {
				dest = filepath.Join(filepath.Dir(link), dest)
			}
			target = dest
		}
		if samePath(target, filepath.Join(d.root, filepath.FromSlash(w.dir))) {
			d.pass("workspace "+w.name, "→ "+w.dir+"/（"+d.relPOSIX(target)+"）")
			continue
		}
		d.fail("workspace "+w.name, "链接指向 "+d.relPOSIX(target)+"，与 "+w.dir+"/ 不符",
			"删除 node_modules 与 package-lock.json 后重新 npm install")
	}
}

func (d *doctor) checkTooling() {
	for _, t := range tooling {
		dir := filepath.Join(d.root, "node_modules", t.name)
		if !d.existsAbs(dir) {
			d.fail(t.name+" 已安装", "依赖缺失",
				"执行 npm install；本工程不使用 npm 之外的包管理器（DEC-14）")
			continue
		}
		ver := d.readJSON(filepath.Join("node_modules", t.name, "package.json")).Version
		if ver == "" {
			ver = "?"
		}
		d.pass(t.name+" 可解析", ver+" —— "+t.note)
	}
}

// checkWritable 既验「能写」（构建要落盘）也验「在不在」（产物是否已出）。
// 存在性探针里的网关那一枚换成 Go 产物名——§9.6 项 3 的第四条面，换名不改判据形制。
func (d *doctor) checkWritable() {
	for _, rel := range writableOuts {
		abs := filepath.Join(d.root, filepath.FromSlash(rel))
		probe := filepath.Join(abs, ".doctor-probe.txt")
		if err := os.MkdirAll(abs, 0o755); err != nil {
			d.fail(rel+"/ 可产出", "写入失败："+err.Error(), "确认目录权限与杀软白名单后重跑")
			continue
		}
		if err := os.WriteFile(probe, []byte("probe\n"), 0o644); err != nil {
			d.fail(rel+"/ 可产出", "写入失败："+err.Error(), "确认目录权限与杀软白名单后重跑")
			continue
		}
		_ = os.Remove(probe)
		d.pass(rel+"/ 可产出", "目录可写，构建产物能落盘")
	}
	artifacts := []string{"packages/shared/dist/index.js",
		filepath.ToSlash(launch.GatewayArtifact()) + gatewayExeSuffix(), "dist/live/index.html", "dist/console/index.html"}
	for _, rel := range artifacts {
		if d.exists(rel) {
			d.info(rel, "已存在（npm run build 的产物）")
			continue
		}
		d.info(rel, "尚不存在 —— 跑 npm run build 之后应出现")
	}
}

// checkContract 报的是 Go 侧契约常量的读数。
//
// 为什么不再是「shared 能不能 import」：契约常量的唯一真源是 `contract/gateway-v1.json`，
// 三臂各锁一头（Go 漂移 → `go test ./internal/contract`；TS 漂移 → `test/contract-pack.test.mjs`；
// 两侧同向漂移 → `npm run gen:check`）。doctor 复述 shared 只会把「闸门跑没跑」混进环境自检里，
// 所以这里点名常量来自闸门，不来自本次进程的任何跨语言装载。
func (d *doctor) checkContract() {
	d.pass("契约常量可读", fmt.Sprintf(
		"envelope v%d · 指标 %d 项 · 槽位 %s · 画布 %s · safeInset %.0f%%（Go 侧常量，与契约件由 §6.3 三臂对账）",
		contract.EnvelopeVersion, len(contract.MetricKeys), strings.Join(contract.SlotNames, "/"),
		contract.DefaultGeomTokens.CanvasLabel, contract.DefaultGeomTokens.SafeInset*100))
}

// ---------------------------------------------------------------- 小工具

func gatewayExeSuffix() string {
	if proc.IsWindows() {
		return ".exe"
	}
	return ""
}

func mustWd() string {
	p, err := os.Getwd()
	if err != nil {
		return "."
	}
	return p
}

// runTool 跑一条版本查询命令。Go 的 exec.Command 走 LookPath，而 LookPath 在 Windows 上按
// PATHEXT 解析，所以 npm 那枚 `.cmd` 垫片能直接命中、不需要经 shell（JS 侧必须经 shell 或
// 显式带后缀，是 spawn 的 DEP0190 限制，不是这里判据的一部分）。
// 命令字符串全是写死的字面量，没有注入面。
func runTool(name string, args []string) (string, bool) {
	cmd := exec.Command(name, args...)
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return strings.TrimSpace(stderr.String()), false
	}
	return strings.TrimSpace(stdout.String()), true
}

// enginesFloorRe 取 engines 区间里的下限（对应 JS 的 />=\s*(\d+\.\d+\.\d+)/）。
var enginesFloorRe = regexp.MustCompile(`>=\s*([0-9]+\.[0-9]+\.[0-9]+)`)

// enginesFloor 从 `>=22.0.0` 这类 engines 区间里取下限（取不到 = 未声明）。
// `range` 是 Go 关键字，参数名用 `expr`——形制与 JS 侧一致，只是语言约束。
func enginesFloor(expr string) string {
	m := enginesFloorRe.FindStringSubmatch(expr)
	if m == nil {
		return ""
	}
	return m[1]
}

// cmpVersion 点分数字比较：a < b 回 -1（与 JS 侧同形制，缺位补 0）。
func cmpVersion(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	n := max(len(pa), len(pb))
	for i := 0; i < n; i++ {
		x, y := at(pa, i), at(pb, i)
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}

func at(parts []string, i int) int {
	if i >= len(parts) {
		return 0
	}
	n, err := strconv.Atoi(parts[i])
	if err != nil {
		return 0
	}
	return n
}

func or(v, fallback string) string {
	if v == "" {
		return fallback
	}
	return v
}

func samePath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}

// ---------------------------------------------------------------- package.json 读数

type pkgInfo struct {
	Scripts    map[string]string `json:"scripts"`
	Engines    map[string]string `json:"engines"`
	Workspaces []string          `json:"workspaces"`
	Version    string            `json:"version"`
}

func (p pkgInfo) enginesNode() string { return p.Engines["node"] }
func (p pkgInfo) enginesNpm() string  { return p.Engines["npm"] }

// scriptNames 是 scripts 键的**升序**清单：Go 的 map 遍历序随机，不排序的话
// 「哪些脚本引用了 pnpm」这条 FAIL 行的内容会在两次运行之间变化。
func (p pkgInfo) scriptNames() []string {
	out := make([]string, 0, len(p.Scripts))
	for k := range p.Scripts {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (p pkgInfo) hasWorkspace(w string) bool {
	for _, x := range p.Workspaces {
		if x == w {
			return true
		}
	}
	return false
}

func (d *doctor) readJSON(rel string) pkgInfo {
	raw, err := os.ReadFile(filepath.Join(d.root, filepath.FromSlash(rel)))
	out := pkgInfo{Scripts: map[string]string{}}
	if err != nil {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out.Scripts == nil {
		out.Scripts = map[string]string{}
	}
	return out
}

func (d *doctor) relPOSIX(abs string) string {
	r := filepath.ToSlash(abs)
	base := filepath.ToSlash(d.root)
	if strings.HasPrefix(r, base+"/") {
		return strings.TrimPrefix(r, base+"/")
	}
	return r
}

func (d *doctor) exists(rel string) bool {
	return d.existsAbs(filepath.Join(d.root, filepath.FromSlash(rel)))
}

func (d *doctor) existsAbs(abs string) bool {
	_, err := os.Stat(abs)
	return err == nil
}

// Package main 是 `lh-dev`：一键起「网关 + live / console 两枚 vite dev server」并打照抄区；
// `--only <live|console>` 收成单端（根 `package.json` 的 dev:live / dev:console 两枚键）。
//
// 承接退役前的 scripts/dev.mjs（DEC-89 的 switch-4 已删；规格 §9.2 / §9.5 / §9.6）。三件事决定它的形制：
//  1. **旗标与消息是契约**：拒收清单与文案落进 `contract/gateway-v1.json` 的 rejections 族，
//     两侧跑同一批向量（§6.3）。增删旗标必须同批改 `internal/launch` 的旗标表、
//     `scripts/lib/dev.mjs`、生成器里的向量与「可用：…」那一串——漏一侧就是两侧读数分叉。
//  2. **端口只来自一张表**：`internal/contract/ports.go`；本文件不出现端口字面量
//     （DEC-44 的扩面机检把 `.go` 也算进 runner 面，写死就红）。
//  3. **账本与指纹与 `lh-stop` 同源**：两枚入口共用 `internal/launch` 的 devStatePath /
//     pidFingerprint / commandMatchesFingerprint（§9.2 第二条）。各写一份的后果是 dev 记的账
//     stop 认不出来——那不是「收尾失败」，而是「端口留着、进程没人管」。
//
// 与 JS 侧的**有意差异**（都写在回报里，不是静默漂移）：
//   - 网关产物缺失时这里跑一次 `npm run build`（§9.7 项 e：AC-A-02 要「干净克隆两条命令起得来」），
//     产物已在则不重建——dev 用 vite dev server，不需要 dist/live。
//   - 旗标解析失败退 2、预检失败退 1，与 JS 的 process.exitCode 同值。
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/launch"
	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/proc"
)

// 就绪时限（毫秒）。GATEWAY_WAIT_MS 那枚是本跳要实测的对象：网关换成 Go 二进制后，
// 冷启动不再含 tsc 产物加载与 node 启动，余量是否还该留 20s 由实跑读数说话。
const (
	gatewayWaitMs  = 20000
	viteWaitMs     = 40000
	probeTimeoutMs = 5000
	buildTimeoutMs = 15 * 60 * 1000
	ledgerVersion  = 1
)

// usageLines 是 `--help` 与报错后回显的用法面。
//
// `--port` 那一枚别名必须出现在这里（§9.7 项 i）：文档与旧习惯用的都是 `--port`，
// 只藏在 splitArgs 里等于「能用但没人知道」，而不知道的人下一步就是塞裸位置参数——那是旧缺陷。
var usageLines = []string{
	"用法：npm run dev -- [flags]",
	"  --dev-port <n>      live dev server 端口（默认 DEFAULT_PORTS.devServer）；别名 --port 同义；换端口会点名白名单代价",
	"  --console-port <n>  console dev server 端口（默认 DEFAULT_PORTS.console；DEC-86 第二枚 vite）",
	"  --gateway-port <n>  网关端口（默认 DEFAULT_PORTS.gateway）",
	"  --source <s>        事件源 stub | open | enhancer，透传给网关（docs/03 T-4.4 的「仅桩」即 --source stub）",
	// 取值集从 launch.AppKinds 现拼（与 usageFlagList 同一把尺）：写死的话，旗标表加了名、
	// 用法面还停在旧名单，正是 §9.7 项 i 记过的「能用但照 --help 抄不到」。
	"  --only <" + strings.Join(launch.AppKinds, "|") + ">  只起一端 vite：live = 观众可见层（npm run dev:live），" +
		"console = 控制台（npm run dev:console）；网关照旧，另加 --no-gateway 就是单端裸 vite",
	"  --no-gateway        只起 live / console 两枚 vite dev server（npm run dev -- --no-gateway 就是这个形制）",
	"  --help              本段",
	"收尾：本终端 Ctrl-C，或另开终端 npm run stop。",
	"不接受 --host 与裸位置参数：dev 只按 docs/02 §6 的端口表绑环回（DEC-18），且裸数字会被 vite 当成项目 root。",
}

// roleByKey 是入口 key → 角色的对照（播报用）。清单仍只从两枚 vite 的 input 表与 console 路由表现读，这里不另写名单。
// DEC-86：live 两枚（index / probe）+ console 四路由（overview / editor / ops / preview）；键是入口 key（file 不再唯一）。
var roleByKey = map[string]string{
	"index":    "观众可见层画面",
	"probe":    "B-1 alpha 探针",
	"editor":   "主题编辑器（console #/editor）",
	"ops":      "运营台（console #/ops）",
	"overview": "工作台总览（console #/overview）",
	"preview":  "主题预览（console #/preview）",
}

// child 是一条被托管的子进程：输出进缓冲（横幅要从里面逐字取），退出被记账。
type child struct {
	kind string
	pid  int

	mu     sync.Mutex
	chunks []string
	exit   string
}

func (c *child) write(b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.chunks = append(c.chunks, string(b))
}

func (c *child) text() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Join(c.chunks, "")
}

func (c *child) exitText() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.exit
}

func (c *child) setExit(text string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.exit = text
}

func (c *child) exited() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.exit != ""
}

// childReq 是一次 spawn 的入参（抽出来是为了让「argv 逐字抵达」在测试里可比对）。
type childReq struct {
	kind string
	exe  string
	args []string
	cwd  string
	env  []string
}

// deps 是入口的可注入面。默认全走真实实现；测试只替换「会碰系统」的那几枚，
// 于是拒收、占用播报、账本冲突三条能在不起进程的前提下判（与 cmd/lh-gateway 同一分层）。
type deps struct {
	root      string
	overlay   string
	console   string
	statePath string
	exists    func(string) bool
	readText  func(string) (string, error)
	probe     func([]proc.Target) []proc.Check
	alive     func(int) bool
	listening func(int) []int
	command   func(int) string
	kill      func(int, bool) proc.KillResult
	spawn     func(childReq) *child
	build     func(io.Writer) error
	get       func(string) (int, int, error)
	now       func() time.Time
}

func realDeps() deps {
	root := paths.FindRepoRoot(cwd())
	if root == "" {
		root = cwd()
	}
	return deps{
		root:      root,
		overlay:   filepath.Join(root, "apps", "live"),
		console:   filepath.Join(root, "apps", "console"),
		statePath: launch.DevStatePath(""),
		exists:    func(p string) bool { _, err := os.Stat(p); return err == nil },
		readText: func(p string) (string, error) {
			b, err := os.ReadFile(p)
			return string(b), err
		},
		probe:     proc.ProbePorts,
		alive:     proc.PidAlive,
		listening: proc.ListeningPids,
		command:   proc.ProcessCommand,
		kill:      proc.KillTree,
		spawn:     realSpawn,
		build:     realBuild,
		get:       httpStatus,
		now:       time.Now,
	}
}

func cwd() string {
	p, err := os.Getwd()
	if err != nil {
		return "."
	}
	return p
}

// realBuild 跑一次 `npm run build`（产物缺失时的唯一补救路径，只此一次）。
func realBuild(out io.Writer) error {
	cmd := exec.Command("npm", "run", "build")
	cmd.Dir = cwd()
	cmd.Stdout = out
	cmd.Stderr = out
	return cmd.Run()
}

// realSpawn 起一条子进程并把它的输出接进缓冲（**不转发**到 dev 自己的 stdout：
// 照抄区要的是逐字取自横幅的那一段，转发会变成两份输出交错）。
func realSpawn(r childReq) *child {
	c := &child{kind: r.kind}
	cmd := exec.Command(r.exe, r.args...)
	cmd.Dir = r.cwd
	if len(r.env) > 0 {
		cmd.Env = r.env
	}
	stdout, err1 := cmd.StdoutPipe()
	stderr, err2 := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		c.setExit("spawn 失败：" + err.Error())
		return c
	}
	c.pid = cmd.Process.Pid
	var wg sync.WaitGroup
	for _, rd := range []io.Reader{stdout, stderr} {
		if rd == nil {
			continue
		}
		wg.Add(1)
		go func(rd io.Reader) {
			defer wg.Done()
			buf := make([]byte, 8192)
			for {
				n, err := rd.Read(buf)
				if n > 0 {
					c.write(buf[:n])
				}
				if err != nil {
					return
				}
			}
		}(rd)
	}
	go func() {
		err := cmd.Wait()
		wg.Wait()
		if err1 != nil || err2 != nil {
			c.setExit("管道接管失败")
			return
		}
		if err != nil {
			c.setExit(err.Error())
			return
		}
		c.setExit("退出码 0")
	}()
	return c
}

// httpStatus 量一次 URL，回 (状态码, 字节数, 错误名)。ok 由调用方按 2xx/3xx 判。
func httpStatus(raw string) (int, int, error) {
	client := &http.Client{Timeout: time.Duration(probeTimeoutMs) * time.Millisecond}
	res, err := client.Get(raw)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = res.Body.Close() }()
	buf := make([]byte, 4096)
	total := 0
	for {
		n, err := res.Body.Read(buf)
		total += n
		if err != nil {
			break
		}
	}
	return res.StatusCode, total, nil
}

type printer struct {
	out io.Writer
}

func (p printer) log(lines ...string) {
	for _, l := range lines {
		_, _ = io.WriteString(p.out, l+"\n")
	}
}

func (p printer) fail(lines ...string) {
	for _, l := range lines {
		_, _ = io.WriteString(p.out, "✗ "+l+"\n")
	}
}

// run 是主流程，返回退出码（0 正常收尾 / 1 预检或起服务失败 / 2 旗标用法错）。
func run(d deps, argv []string, out io.Writer) int {
	p := printer{out: out}
	args, err := launch.SplitArgs(argv)
	if err != nil {
		p.fail(err.Error())
		p.log(append([]string{""}, usageLines...)...)
		return 2
	}
	if args.Help {
		p.log(usageLines...)
		return 0
	}

	host := contract.LoopbackHost
	devPort := derefInt(args.DevPort, contract.DefaultDevServerPort)
	gatewayPort := derefInt(args.GatewayPort, contract.DefaultGatewayPort)
	consolePort := derefInt(args.ConsolePort, contract.DefaultConsolePort)

	// 入口清单只从两枚 vite 的 input 表与 console 路由表读（DEC-86；T-4.4「不得各写一份」）
	viteConfig := filepath.Join(d.overlay, "vite.config.ts")
	liveText, err := d.readText(viteConfig)
	if err != nil {
		p.fail("读不到 "+rel(d.root, viteConfig)+"："+err.Error(), "下一步：确认 apps/live/vite.config.ts 存在")
		return 1
	}
	consoleConfig := filepath.Join(d.console, "vite.config.ts")
	consoleText, err := d.readText(consoleConfig)
	if err != nil {
		p.fail("读不到 "+rel(d.root, consoleConfig)+"："+err.Error(), "下一步：确认 apps/console/vite.config.ts 存在")
		return 1
	}
	consoleRoutes := filepath.Join(d.console, "src", "routes.tsx")
	routesText, err := d.readText(consoleRoutes)
	if err != nil {
		p.fail("读不到 "+rel(d.root, consoleRoutes)+"："+err.Error(), "下一步：确认 apps/console/src/routes.tsx 存在")
		return 1
	}
	entries, err := launch.BuildEntries(liveText, consoleText, routesText)
	if err != nil {
		p.fail(err.Error(), "下一步：确认两枚 vite.config.ts 的 input 表与 apps/console/src/routes.tsx 路由形制未改")
		return 1
	}
	urls := launch.EntryURLs(host, devPort, consolePort, entries)
	// --only 只收成「起不起那一端」这一个判定（launch.StartsApp），下面每一处都问它，不再各判一次
	startLive := launch.StartsApp(args.Only, launch.AppLive)
	startConsole := launch.StartsApp(args.Only, launch.AppConsole)
	liveCount, consoleCount := 0, 0
	consoleHome, liveHome := "", ""
	for _, u := range urls {
		if u.App == launch.AppConsole {
			consoleCount++
			if consoleHome == "" {
				consoleHome = u.URL
			}
		} else {
			liveCount++
			if liveHome == "" {
				liveHome = u.URL
			}
		}
	}
	shown := make([]launch.Addr, 0, len(urls))
	for _, u := range urls {
		if u.App == launch.AppConsole {
			if startConsole {
				shown = append(shown, u)
			}
		} else if startLive {
			shown = append(shown, u)
		}
	}

	if st := proc.ReadState(d.statePath); st != nil {
		var live []string
		for _, r := range st.Procs {
			pid, ok := proc.PositiveInt(r.PID)
			if !ok || !d.alive(pid) {
				continue
			}
			port, _ := proc.PositiveInt(r.Port)
			live = append(live, fmt.Sprintf("%s pid=%d :%d", r.Kind, pid, port))
		}
		if len(live) > 0 {
			p.fail("已有一组 dev 在跑（"+strings.Join(live, "、")+"）",
				"下一步：npm run stop 后再起，或直接沿用那个实例")
			return 1
		}
		_ = proc.ClearState(d.statePath)
	}

	var wanted []launch.Role
	if startLive {
		wanted = append(wanted, launch.Role{Port: devPort, Host: host, Role: "live dev server"})
	}
	if startConsole {
		wanted = append(wanted, launch.Role{Port: consolePort, Host: host, Role: "console dev server"})
	}
	if !args.NoGateway {
		wanted = append(wanted, launch.Role{Port: gatewayPort, Host: host, Role: "网关 WS"})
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
	if occupied := launch.OccupiedWithRole(wanted, checks); len(occupied) > 0 {
		reportOccupied(p, d, occupied)
		return 1
	}

	viteBin := filepath.Join(d.root, "node_modules", "vite", "bin", "vite.js")
	if !d.exists(viteBin) {
		p.fail("找不到 "+rel(d.root, viteBin), "下一步：npm install（本工程只用 npm workspaces，DEC-14）")
		return 1
	}
	var gatewayBin string
	if !args.NoGateway {
		gatewayBin = filepath.Join(d.root, filepath.FromSlash(launch.GatewayArtifact())) + exeSuffix()
		if !d.exists(gatewayBin) {
			if err := ensureGatewayArtifact(d, out, gatewayBin); err != nil {
				return 1
			}
		}
	}

	p.log("本机一键启动（npm run dev · " + filepath.ToSlash(d.root) + "）")
	// 端数与那句的措辞都从 startLive / startConsole 现算，不另写一份「两枚」文案（--only 时会假话）
	ends := []string{}
	if startLive {
		ends = append(ends, fmt.Sprintf("live dev server :%d（%d 枚入口）", devPort, liveCount))
	}
	if startConsole {
		ends = append(ends, fmt.Sprintf("console dev server :%d（%d 个路由，DEC-86）", consolePort, consoleCount))
	}
	label := "两枚 vite 均绑 "
	if len(ends) == 1 {
		label = "单端 vite 绑（--only " + *args.Only + "）"
	}
	p.log("· " + label + host + "：" + strings.Join(ends, "/ "))

	children := []*child{}
	defer func() {
		for i := len(children) - 1; i >= 0; i-- {
			if children[i].exited() || children[i].pid == 0 {
				continue
			}
			r := d.kill(children[i].pid, true)
			p.log("   " + children[i].kind + " pid=" + strconv.Itoa(children[i].pid) + " → " + r.Detail)
		}
		_ = proc.ClearState(d.statePath)
	}()

	var banner *launch.Banner
	if !args.NoGateway {
		started := d.now()
		g := d.spawn(childReq{kind: launch.KindGateway, exe: gatewayBin,
			args: launch.GatewayServeArgs(&gatewayPort, args.Source), cwd: d.root})
		children = append(children, g)
		banner = waitForBanner(func() *launch.Banner { return launch.ParseGatewayBanner(g.text()) }, gatewayWaitMs, func() bool { return g.exited() })
		if banner == nil {
			tail := tailLines(g.text(), 8)
			p.fail(fmt.Sprintf("网关在 %ds 内没打印横幅（pid=%d，exit=%s）", gatewayWaitMs/1000, g.pid, g.exitText()),
				"其输出尾部：", tail,
				"下一步：npm run doctor（端口与产物项现跑现取），或直接 node scripts/run-go.mjs gateway --serve 复现")
			return 1
		}
		p.log(fmt.Sprintf("· 网关已就绪：%s（横幅耗时 %.1fs，上限 %ds）", *banner.WS,
			d.now().Sub(started).Seconds(), gatewayWaitMs/1000))
	}

	if startLive {
		v := d.spawn(childReq{
			kind: launch.KindOverlay,
			exe:  "node",
			args: append([]string{viteBin}, launch.ViteServeArgs(host, devPort)...),
			cwd:  d.overlay,
			env:  append(os.Environ(), contract.GatewayPortEnv+"="+strconv.Itoa(gatewayPort)),
		})
		children = append(children, v)
		ready := waitFor(func() bool {
			code, _, err := d.get(liveHome)
			return err == nil && code >= 200 && code < 400
		}, func() bool { return v.exited() }, viteWaitMs)
		if !ready {
			tail := tailLines(v.text(), 8)
			p.fail(fmt.Sprintf("live dev server 在 %ds 内没在 %s:%d 上应答（exit=%s）", viteWaitMs/1000, host, devPort, v.exitText()),
				"其输出尾部：", tail,
				"下一步：npm run doctor 看端口；被别的 vite 占着就 npm run dev -- --dev-port <n>（白名单代价会打在面上）")
			return 1
		}
	}

	if startConsole {
		cv := d.spawn(childReq{
			kind: launch.KindConsole,
			exe:  "node",
			args: append([]string{viteBin}, launch.ViteServeArgs(host, consolePort)...),
			cwd:  d.console,
			env:  append(os.Environ(), contract.GatewayPortEnv+"="+strconv.Itoa(gatewayPort)),
		})
		children = append(children, cv)
		ready := waitFor(func() bool {
			code, _, err := d.get(consoleHome)
			return err == nil && code >= 200 && code < 400
		}, func() bool { return cv.exited() }, viteWaitMs)
		if !ready {
			tail := tailLines(cv.text(), 8)
			p.fail(fmt.Sprintf("console dev server 在 %ds 内没在 %s:%d 上应答（exit=%s）", viteWaitMs/1000, host, consolePort, cv.exitText()),
				"其输出尾部：", tail,
				"下一步：npm run doctor 看端口；被别的 vite 占着就 npm run dev -- --console-port <n>（白名单代价会打在面上）")
			return 1
		}
	}

	recordLedger(p, d, host, devPort, gatewayPort, consolePort, children)

	var configOrigins []string
	if banner != nil {
		if origins, err := fetchConfigOrigins(*banner.Status); err == nil {
			configOrigins = origins
		}
	}

	p.log("")
	p.log("──── 照抄区（直播姬「素材 → 添加素材 → 浏览器」逐字抄，别手拼路径） ────")
	for _, u := range shown {
		code, bytes, err := d.get(u.URL)
		role := roleByKey[u.Key]
		if role == "" {
			role = "入口"
		}
		if err == nil && code >= 200 && code < 400 {
			p.log(fmt.Sprintf("  ✓ %s   %s（%d · %d B）", u.URL, role, code, bytes))
		} else {
			why := "ERROR"
			if err != nil {
				why = err.Error()
			} else {
				why = strconv.Itoa(code)
			}
			p.log(fmt.Sprintf("  ✗ %s   %s（%s）", u.URL, role, why))
		}
	}
	if banner != nil {
		ok, note := wsHandshake(*banner.WS)
		line := fmt.Sprintf("  ✓ %s   网关事件流 ws（逐字取自下方网关横幅；", *banner.WS)
		if ok {
			line += note + "）"
		} else {
			line += "握手失败：" + note + "）"
		}
		p.log(line)
		origins := "现读失败"
		if len(configOrigins) > 0 {
			origins = strings.Join(configOrigins, " / ")
		}
		p.log(fmt.Sprintf("  ✓ %s   状态端点（configOrigins %s）", *banner.Status, origins))
		p.log("")
		p.log("网关自带横幅原文（ws: / status: / logs: / source: 就是照抄区的出处）：")
		p.log(strings.TrimRight(childText(children, launch.KindGateway), "\n"))
	} else {
		p.log("  · 网关未起（--no-gateway）：要事件流请另开终端跑 node scripts/run-go.mjs gateway --serve")
	}
	if len(configOrigins) > 0 {
		if startLive {
			p.log(launch.OriginMismatchNotice(host, devPort, configOrigins)...)
		}
		if startConsole {
			p.log(launch.OriginMismatchNotice(host, consolePort, configOrigins)...)
		}
	} else if !args.NoGateway && (startLive && devPort != contract.DefaultDevServerPort ||
		startConsole && consolePort != contract.DefaultConsolePort) {
		p.log("⚠ 未能核对 config.apply 来源白名单（/status 现读失败）——console 页保存被帧级拒时先查这一项")
	}
	p.log("")
	p.log("· 子进程的输出会接在这里（前台常驻，Ctrl-C 收尾；另开终端可跑 npm run stop）")

	waitResident(children)
	return 0
}

// ---------------------------------------------------------------- 预检支路

// ensureGatewayArtifact 是「缺产物先 build」的落点（§9.7 项 e：不在薄壳里写业务，所以放这里）。
// build rc=0 但产物仍不在 ⇒ 报错退 1，不在产物红的情况下继续起服务。
func ensureGatewayArtifact(d deps, out io.Writer, gatewayBin string) error {
	printer{out: out}.log("· 网关产物缺失，先跑一次 npm run build（只此一次，后续 dev 复用现有产物）")
	if err := d.build(out); err != nil {
		printer{out: out}.fail("npm run build 没成："+err.Error(),
			"下一步：手动跑 npm run build 看完整输出")
		return err
	}
	if !d.exists(gatewayBin) {
		printer{out: out}.fail("build rc=0 但 "+rel(d.root, gatewayBin)+" 仍不在",
			"下一步：查 build:gateway 的落点（scripts/lib/go.mjs 的 GO_BUILD_TARGETS）")
		return os.ErrNotExist
	}
	return nil
}

// reportOccupied 报「谁占着 + 怎么释放」。归属查不到也如实说查不到，不得写成「没人占」；
// 更不得顺延端口——换端口等于把 ops 的合法补丁推到 config.apply 白名单外（AC-A-54）。
func reportOccupied(p printer, d deps, occupied []launch.Occupied) {
	for _, o := range occupied {
		p.fail(fmt.Sprintf("端口 %d 已被占用（%s，绑 %s）—— dev 不顺延端口，理由见本文件头第 2 条",
			o.Port, o.Role, o.Host))
		owners := d.listening(o.Port)
		if len(owners) == 0 {
			p.log(fmt.Sprintf("   归属未能读出（netstat 没给出该端口的 LISTENING 行）；自查：netstat -ano | findstr :%d", o.Port))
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
		p.log("   释放：若是本仓 dev 起的 → npm run stop")
		p.log(fmt.Sprintf("   否则在 PowerShell 里 Stop-Process -Id %d；"+
			"别在 Git Bash 里用 taskkill /PID（会被 MSYS 当路径转换，rc=1 且进程仍在）", owners[0]))
		p.log("   或显式换端口：npm run dev -- --dev-port <n>（换了端口 ops 的 config.apply 会落在白名单外，启动面会点名）")
	}
}

// recordLedger 写 dev 账本（键序与路径都是契约：lh-stop 按同一份读）。
func recordLedger(p printer, d deps, host string, devPort, gatewayPort, consolePort int, children []*child) {
	recs := make([]proc.Record, 0, len(children))
	for _, c := range children {
		port := devPort
		switch c.kind {
		case launch.KindGateway:
			port = gatewayPort
		case launch.KindConsole:
			port = consolePort
		}
		recs = append(recs, proc.Record{Kind: c.kind, PID: c.pid, Port: port,
			Fingerprint: launch.PidFingerprint(c.kind)})
	}
	st := proc.State{Version: ledgerVersion, Host: host,
		StartedAt: d.now().UTC().Format("2006-01-02T15:04:05.000Z"),
		Root:      filepath.ToSlash(d.root), Procs: recs}
	if err := proc.WriteState(d.statePath, st); err != nil {
		p.fail("dev 账本写不进 "+d.statePath+"："+err.Error(),
			"后果：npm run stop 无从按账本收尾，只能在本终端 Ctrl-C")
		return
	}
	p.log("· dev 账本：" + d.statePath + "（npm run stop 按它收尾；本仓不落 pidfile）")
}

// fetchConfigOrigins 从活进程读 config.apply 来源白名单——白名单从 /status 现读，不抄第二份。
func fetchConfigOrigins(statusURL string) ([]string, error) {
	client := &http.Client{Timeout: time.Duration(probeTimeoutMs) * time.Millisecond}
	res, err := client.Get(statusURL)
	if err != nil {
		return nil, err
	}
	defer func() { _ = res.Body.Close() }()
	var payload struct {
		Transport struct {
			ConfigOrigins []string `json:"configOrigins"`
		} `json:"transport"`
	}
	if err := json.NewDecoder(res.Body).Decode(&payload); err != nil {
		return nil, err
	}
	return payload.Transport.ConfigOrigins, nil
}

// ---------------------------------------------------------------- 小工具

func waitForBanner(probe func() *launch.Banner, timeoutMs int, dead func() bool) *launch.Banner {
	deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond)
	for {
		if b := probe(); b != nil {
			return b
		}
		if dead() {
			return nil
		}
		if time.Now().After(deadline) {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func waitFor(probe func() bool, dead func() bool, timeoutMs int) bool {
	deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond)
	for {
		if probe() {
			return true
		}
		if dead() || time.Now().After(deadline) {
			return false
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// waitResident 前台常驻：任一子进程退出即收尾（与 JS 侧同语义——dev 不是守护进程，
// 它跟着子进程一起退，收尾时把账本删掉）。Ctrl-C / SIGTERM 走同一条路。
func waitResident(children []*child) {
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(stop)
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-stop:
			return
		case <-tick.C:
			for _, c := range children {
				if c.exited() {
					return
				}
			}
		}
	}
}

func childText(children []*child, kind string) string {
	for _, c := range children {
		if c.kind == kind {
			return c.text()
		}
	}
	return ""
}

func tailLines(text string, n int) string {
	lines := strings.Split(strings.TrimRight(text, "\r\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

func derefInt(v *int, def int) int {
	if v == nil {
		return def
	}
	return *v
}

func rel(root, abs string) string {
	r := filepath.ToSlash(abs)
	base := filepath.ToSlash(root)
	if strings.HasPrefix(r, base+"/") {
		return strings.TrimPrefix(r, base+"/")
	}
	return r
}

func exeSuffix() string {
	if proc.IsWindows() {
		return ".exe"
	}
	return ""
}

// wsHandshake 只证「抄到的那根 URL 连得上」：手发一次 Upgrade 请求、只认 101，
// 不代证据收帧（AC-A-56 第 ③ 步要的是收到帧，那是 overlay 侧用例的事）。
// 这里不引第三方 ws 库（边界：Go 侧只用标准库）。
func wsHandshake(raw string) (bool, string) {
	u, err := url.Parse(raw)
	if err != nil {
		return false, "URL 解析失败：" + err.Error()
	}
	host := u.Host
	if !strings.Contains(host, ":") {
		host += ":80"
	}
	conn, err := net.DialTimeout("tcp", host, time.Duration(probeTimeoutMs)*time.Millisecond)
	if err != nil {
		return false, err.Error()
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(time.Duration(probeTimeoutMs) * time.Millisecond))
	path := u.RequestURI()
	req := "GET " + path + " HTTP/1.1\r\n" +
		"Host: " + u.Host + "\r\n" +
		"Upgrade: websocket\r\nConnection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
	if _, err := io.WriteString(conn, req); err != nil {
		return false, err.Error()
	}
	status, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil && status == "" {
		return false, err.Error()
	}
	if strings.Contains(status, " 101") {
		return true, "握手成功；未声明视图，收帧另计"
	}
	return false, strings.TrimSpace(status)
}

// 入口分派：与 cmd/lh-gateway 同形制——唯一一处 os.Exit 在 main 里（机检锁住）。
func main() {
	os.Exit(run(realDeps(), os.Args[1:], os.Stdout))
}

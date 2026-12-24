// 单文件桌面入口（docs/design/single-binary-tray.md §5 / DEC-90 / 形态 F1～F5）。
//
// 与 lh-gateway 的分工写死在这里：lh-gateway 是 runner 逐字抄横幅的无头 CLI，本枚是
// 「双击起全部」—— 前端由 go:embed 经同一端口发出（transport.Options.Bundle），Windows
// 发布构建带 `-ldflags -H=windowsgui` 故不弹控制台黑窗，收尾靠托盘菜单而不是 Ctrl-C。
// `ServeBanner` 那六行仍只归 lh-gateway：本入口的输出面不对 runner 承诺任何东西。
//
// 调试用 console 态（`go run ./cmd/lh-app --config-dir config --data-dir data`，不经链接开关那张表，
// 故不带 windowsgui；两枚旗标是必需的：根发现锚在 exe 所在目录，而 `go run` 的 exe 在 go-build 临时目录）：
// 那时横幅照打 stdout；GUI 态下 stdout 无人读，日志仍从 /logs/export 取（托盘菜单「日志导出」就是它）。
//
// 入口原则同其余四枚：不抛、os.Exit 只在 main 一处（本包用例锁死计数）。
package main

import (
	"context"
	"io"
	"math"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/eventstore"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
	"github.com/iMocking/live-layout-plugins/internal/transport"
	"github.com/iMocking/live-layout-plugins/internal/tray"
	"github.com/iMocking/live-layout-plugins/internal/webfs"
)

// AppFlags 是本入口自己的旗标读数（指针 = 未给）。
//
// 刻意不与 cmd/lh-gateway 的 ParseServeFlags 共抽一层：那套解析的形制是为对齐 TS 才存在的
// （`Number("5310abc")` = NaN ⇒ 按未给、`--port 5.5` 按未给），本入口没有那份历史包袱，
// 端口只认 1…65535 的整数。两处各留一份解析、共用同一条目录优先级链（internal/paths）。
type AppFlags struct {
	ConfigDir  *string
	DataDir    *string
	Host       *string
	Port       *int
	Source     *string
	StrictPort bool
	NoTray     bool
	Help       bool
}

func contains(list []string, name string) bool {
	for _, item := range list {
		if item == name {
			return true
		}
	}
	return false
}

// afterFlag 取该旗标后面的那枚参数（末端无值 ⇒ 未给，与 lh-gateway 的 after 同语义）。
func afterFlag(argv []string, name string) (string, bool) {
	for i, item := range argv {
		if item == name && i+1 < len(argv) {
			return argv[i+1], true
		}
	}
	return "", false
}

func hasFlag(argv []string, name string) bool { return contains(argv, name) }

// flagValue 取非空白的带值旗标：空白按未给处理。把 "   " 当目录名的表现是
// 「配置突然读不到」，比当场报错更难倒推。
func flagValue(argv []string, name string) *string {
	raw, ok := afterFlag(argv, name)
	if !ok {
		return nil
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

// ParseAppFlags 解析七枚旗标。非法值一律按未给而不是报错：GUI 态下没有可读的控制台，
// 报错等于没说，而「未给」会退回配置里的值——那是用户本来就想看到的默认。
func ParseAppFlags(argv []string) AppFlags {
	flags := AppFlags{
		ConfigDir:  flagValue(argv, "--config-dir"),
		DataDir:    flagValue(argv, "--data-dir"),
		Host:       flagValue(argv, "--host"),
		StrictPort: !hasFlag(argv, "--loose-port"),
		NoTray:     hasFlag(argv, "--no-tray"),
		Help:       hasFlag(argv, "--help") || hasFlag(argv, "-h"),
	}
	if raw := flagValue(argv, "--port"); raw != nil {
		if port, err := strconv.Atoi(*raw); err == nil && port >= 1 && port <= 65535 {
			flags.Port = &port
		}
	}
	if kind := flagValue(argv, "--source"); kind != nil &&
		contract.ContainsAny(contract.SourceKinds, *kind) {
		flags.Source = kind
	}
	return flags
}

// appDeps 是本入口的可注入面：起服务、挂托盘、开浏览器都是接缝，
// 用例不占端口也不碰通知区，就能验失败分支的退出码与收尾顺序。
type appDeps struct {
	paths     paths.Paths
	dirs      paths.LaunchDirs
	bootstrap runtimecfg.Bootstrap
	bundle    *webfs.Bundle
	start     func(transport.Options) (*transport.Server, *transport.StartFailure)
	runTray   func(context.Context, tray.Options) error
	openURL   func(string) error
}

// realDeps 装配真进程的依赖。内嵌面不完整时**不带病启动**：掏空 pack/ 之后起一枚
// 「有服务、点进去 404」的 exe，比在控制台里红一条更难查（§8 P0 红证①的运行面对偶）。
func realDeps(argv []string) (appDeps, error) {
	flags := ParseAppFlags(argv)
	loaded, dirs := paths.LauncherPaths(
		paths.LaunchFlags{ConfigDir: flags.ConfigDir, DataDir: flags.DataDir},
		paths.ExeDir(), nil)
	bundle, err := webfs.FromEmbed()
	if err != nil {
		return appDeps{}, err
	}
	if err := bundle.Validate(); err != nil {
		return appDeps{}, err
	}
	return appDeps{
		paths:     loaded,
		dirs:      dirs,
		bootstrap: runtimecfg.LoadBootstrap(loaded),
		bundle:    bundle,
		start:     transport.Start,
		runTray:   tray.Run,
		openURL:   tray.OpenURL,
	}, nil
}

// AppURLs 是本入口对外可见的地址集（托盘菜单与横幅共用，别在两处各拼一次）。
type AppURLs struct {
	Base    string
	Live    string
	Console string
	Status  string
	Logs    string
	WS      string
}

func appURLsOf(bound transport.Bound) AppURLs {
	base := "http://" + bound.Host + ":" + strconv.Itoa(bound.Port)
	return AppURLs{
		Base:    base,
		Live:    base + "/" + webfs.KindLive + "/",
		Console: base + "/" + webfs.KindConsole + "/",
		Status:  bound.StatusUrl,
		Logs:    base + transport.LogExportPath,
		WS:      bound.WSUrl,
	}
}

// AppBanner 是本入口自己的读数行。出处（flag / env / sidecar / repo）必须显式打出来：
// 「改了配置没生效」的唯一可诊断证据就是那两行，靠倒推猜不出来。
func AppBanner(urls AppURLs, dirs paths.LaunchDirs, kind, state, message string) []string {
	provenance := dirs.Provenance()
	return []string{
		"lh-app · 已启动（只绑环回，托盘菜单收尾）",
		"  live:    " + urls.Live,
		"  console: " + urls.Console,
		"  status:  " + urls.Status,
		"  ws:      " + urls.WS,
		provenance[0],
		provenance[1],
		"  source:  " + kind + " · 配置状态 " + state,
		"  " + message,
	}
}

// trayOptions 是托盘的一次性输入。菜单项**全部映射既有端点**（§5），不新造语义；
// 「退出」走 tray.Quit ⇒ Run 返回 ⇒ 走与 Ctrl-C 完全相同的那条收尾链，
// 而不是在这里另建第二套 kill 逻辑（DEC-90 那条「不得新增 kill 路径」的约束）。
func trayOptions(d appDeps, urls AppURLs, dirs paths.LaunchDirs) tray.Options {
	open := func(url string) func() {
		return func() {
			// Select 跑在托盘的消息循环线程上。ShellExecuteW 只是派单，不在这里等浏览器起来，
			// 所以直接调用；失败没有可读的去处（GUI 态），返回值按 §5 的代价项丢弃。
			if d.openURL != nil {
				_ = d.openURL(url)
			}
		}
	}
	return tray.Options{
		Tooltip: "直播排版网关 · " + urls.Base + " · 配置 " + dirs.ConfigFrom,
		Icon:    TrayIcon(),
		OnOpen:  open(urls.Console),
		Menu: []tray.Item{
			{Label: "打开配置台", Select: open(urls.Console)},
			{Label: "打开直播画面", Select: open(urls.Live)},
			{Label: ""},
			{Label: "状态（JSON）", Select: open(urls.Status)},
			{Label: "日志导出", Select: open(urls.Logs)},
			{Label: ""},
			{Label: "退出", Select: func() { _ = tray.Quit() }},
		},
	}
}

// runApp 是入口主体。返回退出码（0 = 正常收尾，1 = 内嵌面未装配 / 绑定被拒）。
// 收尾上下文由调用方给：双击态是 signal.NotifyContext，用例给一枚可取消的 ctx ——
// 否则「托盘挂不上但服务要继续」这条分支在测试里根本走不完（拿不到常驻态就没法验它）。
func runApp(d appDeps, ctx context.Context, flags AppFlags, out io.Writer) int {
	if d.bundle == nil {
		writeLine(out, "lh-app · 内嵌前端未装配：先跑 npm run build（embed 暂存面由 build:gateway 拷入）")
		return 1
	}

	logger := logging.New(logging.Options{})
	var (
		sink  transport.EventSink
		query transport.EventQuery
		store *eventstore.Store
	)
	// 落库仍是旁路（DEC-88）：enabled=false 时连 Open 都不调，单文件形态不因此多建目录。
	if d.bootstrap.Config != nil {
		cfg := eventstore.ParseConfig(d.bootstrap.Config)
		if cfg.Enabled {
			kind := d.bootstrap.Config.Get("source").Get("active").StringOr("stub")
			if flags.Source != nil {
				kind = *flags.Source
			}
			store = eventstore.Open(cfg, d.bootstrap.Secrets, d.paths.DataDir,
				eventstore.WithLogger(logger), eventstore.WithSourceKind(kind))
			sink, query = store, store
		}
	}

	result, failure := d.start(transport.Options{
		Host:       flags.Host,
		Port:       flags.Port,
		StrictPort: &flags.StrictPort,
		Source:     flags.Source,
		Paths:      &d.paths,
		Bootstrap:  &d.bootstrap,
		Logger:     logger,
		EventSink:  sink,
		EventQuery: query,
		Bundle:     d.bundle,
	})
	if failure != nil {
		if store != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = store.Close(ctx)
			cancel()
		}
		writeLine(out, "lh-app · 启动被拒："+failure.Code+" · "+failure.Reason)
		return 1
	}
	defer result.Close()

	urls := appURLsOf(result.Bound())
	for _, line := range AppBanner(urls, d.dirs, result.Registry().Kind(),
		string(result.Bootstrap().State), result.Bootstrap().Message) {
		writeLine(out, line)
	}

	if flags.NoTray || d.runTray == nil {
		<-ctx.Done()
	} else if err := d.runTray(ctx, trayOptions(d, urls, d.dirs)); err != nil && ctx.Err() == nil {
		// 托盘挂不上（非 Windows 落码 / 单例被占 / proc 缺失）⇒ **不退服务**，退回 Ctrl-C 收尾。
		// 把托盘失败升级成进程失败，会让一次图标问题看起来像网关崩了。
		logger.Warn("gateway", "托盘未挂上，改由 Ctrl-C 收尾", logging.Fields("err", err.Error()))
		<-ctx.Done()
	}
	// 上下文的生死归调用方（run 里 defer stop()）：本函数只等它结束，不自行解除信号挂接。

	// 收尾有界：Close 内部自带兜底时限，这里再给一条硬时限防挂死（与 cmd/lh-gateway 同形制）。
	done := make(chan struct{})
	go func() {
		result.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
	}
	return 0
}

func writeLine(out io.Writer, line string) {
	_, _ = io.WriteString(out, line+"\n")
}

// Usage 是本入口自己的帮助面。不复用契约件 cli.flags：那张表描述的是 lh-gateway
// 对外承诺的旗标面（runner 抄它），本入口多了 --no-tray、少了 --json / --seed / --pace。
func Usage() string {
	return strings.Join([]string{
		"用法：lh-app [旗标]",
		"  --config-dir <目录>   配置目录（仓内跑读 config/，exe 拷出仓库读同目录 config/）",
		"  --data-dir <目录>     数据目录（与 --config-dir 各按 旗标 > env > 仓根 > 旁挂 独立定）",
		"  --host <环回地址>     只接受环回；非环回在 listen 之前被拒（DEC-18）",
		"  --port <1..65535>     非法值按未给，退回配置里的端口",
		"  --loose-port          端口被占时顺延，而不是判红",
		"  --source <通道>       只认契约里的通道名，别的按未给",
		"  --no-tray             不起托盘，前台常驻（调试用；Ctrl-C 结束）",
		"  --help, -h            打这份用法",
	}, "\n")
}

func run(d appDeps, argv []string, out io.Writer) int {
	flags := ParseAppFlags(argv)
	if flags.Help {
		writeLine(out, Usage())
		return 0
	}
	// Ctrl-C / 进程信号在这里收成 ctx，与托盘菜单「退出」用的是同一条收尾链（tray.Quit ⇒
	// Run 返回 ⇒ 同一个有界 Close），不存在第二套 kill 逻辑。
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return runApp(d, ctx, flags, out)
}

// TrayIcon 程序化画一枚 32×32 的托盘图：不引 .syso 资源件，也不引第三方图标库。
//
// 只画灰阶：本仓的色值单一来源是 packages/shared/src/tokens.ts，而托盘不属于上屏面。
// 在这里发明一枚品牌色，要么绕过那道「色值只出现在令牌里」的闸门，要么把它顶红——两条都不是
// 我该在本入口里做的决定。深底 + 浅环是刻意的：通知区有浅有深，单色图在另一种底色上会看不见。
func TrayIcon() []tray.Pixel {
	const center = (tray.IconSide - 1) / 2.0
	pixels := make([]tray.Pixel, tray.IconPixels)
	for y := 0; y < tray.IconSide; y++ {
		for x := 0; x < tray.IconSide; x++ {
			dx, dy := float64(x)-center, float64(y)-center
			r := math.Sqrt(dx*dx + dy*dy)
			switch {
			case r > 14.5:
				// 外圈透明：留给 shell 自己的圆角/阴影
			case r >= 11.5:
				pixels[y*tray.IconSide+x] = tray.Pixel{R: 46, G: 52, B: 64, A: 255}
			case r >= 9.5:
				pixels[y*tray.IconSide+x] = tray.Pixel{R: 236, G: 240, B: 246, A: 255}
			case r <= 5.5:
				pixels[y*tray.IconSide+x] = tray.Pixel{R: 236, G: 240, B: 246, A: 255}
			default:
				pixels[y*tray.IconSide+x] = tray.Pixel{R: 46, G: 52, B: 64, A: 235}
			}
		}
	}
	return pixels
}

// entry 是 main 与用例共用的那一段真装配：错误写 stderr 后**返回码**而不是就地退出，
// 这样 os.Exit 全仓只有一枚（同 cmd/lh-gateway 的 `TestEntrypointHasSingleExit` 口径），
// 用例也能验「内嵌面不完整 ⇒ 1」而不必 fork 子进程。
func entry(argv []string, out, errOut io.Writer) int {
	d, err := realDeps(argv)
	if err != nil {
		// GUI 态下这行没有读者——那是 -H=windowsgui 的既有代价（§5 F4），不是本入口的兜底面：
		// 真要知道为什么起不来，用 console 态跑一次（go run ./cmd/lh-app）。
		writeLine(errOut, "lh-app · 无法启动："+err.Error())
		return 1
	}
	return run(d, argv, out)
}

func main() {
	os.Exit(entry(os.Args[1:], os.Stdout, os.Stderr))
}

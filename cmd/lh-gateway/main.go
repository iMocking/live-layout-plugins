// 网关入口（承接退役前的 apps/gateway/src/main.ts，DEC-89 已删；§4.6 的 CLI 与横幅靶）
//
// 两种模式（同一条不变量：**不抛、不调用 os.Exit**，只回传退出码）：
//   - 默认：打一次配置状态后返回（M0 行为，原样保留）
//   - `--serve`：真正起 WS + 状态端点，前台常驻，Ctrl-C / SIGTERM 收尾
//
// 绑定只能来自 `config.transport.gateway` 或 `--host/--port`，且必须是环回地址：
// 拒绝非环回绑定发生在 listen 之前（DEC-18 / AC-A-23），判定在 transport 层。
//
// 配置与数据目录走 `--config-dir` / `--data-dir`（或同名 env），优先级都交给 internal/paths
// 的那一条链（DEC-90）：本入口在仓内跑时仍落仓根的 config/ 与 data/，与切换前逐字同值。
//
// 旗标解析刻意不用 `flag` 包：现盘 TS 是「取后一个值 + 未知旗标忽略 + 非数字退化为未给」，
// 换成标准库的严格解析会把 `--port abc` 变成一条错误输出（对外行为差异）。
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
)

// ServeFlags 是旗标解析结果（对应 TS 的 ServeFlags；指针字段 = TS 的 undefined）。
type ServeFlags struct {
	Host        *string
	Port        *int
	StrictPort  bool
	HeartbeatMs *float64
	Seed        *float64
	Source      *string
	PaceScale   *float64
	JSON        bool
	ConfigDir   *string
	DataDir     *string
}

// after 对应 TS 的 `after(argv, flag)`：取该旗标后面的那枚参数（没有则空）。
func after(argv []string, name string) (string, bool) {
	for i, item := range argv {
		if item == name && i+1 < len(argv) {
			return argv[i+1], true
		}
	}
	return "", false
}

func has(argv []string, name string) bool {
	_, ok := after(argv, name)
	if ok {
		return true
	}
	for _, item := range argv {
		if item == name {
			return true
		}
	}
	return false
}

// parseNumber 对应 TS 的 `Number.isFinite(Number(v))`：非数字、NaN、±Infinity 一律当作未给。
func parseNumber(argv []string, name string) *float64 {
	raw, ok := after(argv, name)
	if !ok {
		return nil
	}
	value, finite := jsNumber(raw)
	if !finite {
		return nil
	}
	return &value
}

// jsNumber 复刻 `Number(v)` 的可观测子集：空串/纯空白退 0、`0x` 前缀按 16 进制、
// 其余走十进制；NaN 与 ±Infinity（含 `1e999` 这种溢出）判为「不是有限数」。
func jsNumber(raw string) (float64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, true
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "0x") {
		parsed, err := strconv.ParseUint(strings.TrimSpace(strings.TrimPrefix(trimmed, trimmed[:2])), 16, 64)
		if err != nil {
			return 0, false
		}
		return float64(parsed), true
	}
	value, err := strconv.ParseFloat(trimmed, 64)
	if err != nil {
		return 0, false
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, false
	}
	return value, true
}

func parseInt(argv []string, name string) *int {
	value := parseNumber(argv, name)
	if value == nil {
		return nil
	}
	// TS 的 `Number("5310abc")` 是 NaN，而 ParseFloat 会带 err，故这里只接受整数值
	port := int(*value)
	if float64(port) != *value {
		return nil
	}
	return &port
}

func parseString(argv []string, name string) *string {
	raw, ok := after(argv, name)
	if !ok {
		return nil
	}
	return &raw
}

// parseDir 取目录旗标：首尾空白剥掉，全空白按未给处理（把 "   " 当目录名的表现是
// 「配置突然读不到」，比报错更难查）。绝对化与 Clean 交给 paths 层，这里只做「给没给」。
func parseDir(argv []string, name string) *string {
	raw := parseString(argv, name)
	if raw == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*raw)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

// ParseServeFlags 解析十一枚旗标（`--source` 只认三枚合法值，其它按未给处理）。
func ParseServeFlags(argv []string) ServeFlags {
	flags := ServeFlags{
		Host:        parseString(argv, "--host"),
		Port:        parseInt(argv, "--port"),
		StrictPort:  !has(argv, "--loose-port"),
		HeartbeatMs: parseNumber(argv, "--heartbeat"),
		Seed:        parseNumber(argv, "--seed"),
		Source:      parseString(argv, "--source"),
		PaceScale:   parseNumber(argv, "--pace"),
		JSON:        has(argv, "--json"),
		ConfigDir:   parseDir(argv, "--config-dir"),
		DataDir:     parseDir(argv, "--data-dir"),
	}
	if flags.Source != nil && !contract.ContainsAny(contract.SourceKinds, *flags.Source) {
		flags.Source = nil
	}
	return flags
}

// deps 是入口的可注入面：装载与起服务都是接缝，测试不占端口也能验失败分支的退出码。
type deps struct {
	paths     paths.Paths
	dirs      paths.LaunchDirs
	bootstrap runtimecfg.Bootstrap
	start     func(transport.Options) (*transport.Server, *transport.StartFailure)
}

// resolveDirs 是入口的目录解析接缝：旗标读数交给 paths 层（旗标 > env > 仓根 > exe 旁挂，
// 见 internal/paths/launch.go）。exeDir / lookup 可注入，用例不必依赖 exe 的真实位置。
func resolveDirs(flags ServeFlags, exeDir string, lookup func(string) string) (paths.Paths, paths.LaunchDirs) {
	return paths.LauncherPaths(
		paths.LaunchFlags{ConfigDir: flags.ConfigDir, DataDir: flags.DataDir}, exeDir, lookup)
}

// realDeps 装配真进程用的依赖。目录解析带 argv：`--config-dir` / `--data-dir` 必须在装载
// 之前生效，否则旗标只改得动横幅改不动读哪份配置。在仓内跑时 dirs 落仓根，读数与
// 原先的 GatewayPaths(Overrides{}) 逐字同值。
func realDeps(argv []string) deps {
	loaded, dirs := resolveDirs(ParseServeFlags(argv), paths.ExeDir(), nil)
	return deps{
		paths:     loaded,
		dirs:      dirs,
		bootstrap: runtimecfg.LoadBootstrap(loaded),
		start:     transport.Start,
	}
}

// runStatusCLI 打一次状态（不绑端、rc=0，对应 runStatusCli）。
func runStatusCLI(d deps, argv []string, out io.Writer) int {
	if has(argv, "--json") {
		writeLine(out, contract.EncodeIndent(runtimecfg.RedactedStatus(d.bootstrap)))
		return 0
	}

	writeLine(out, "gateway · 配置状态："+string(d.bootstrap.State))
	writeLine(out, "  "+d.bootstrap.Message)
	for _, issue := range d.bootstrap.Issues {
		writeLine(out, "  ["+issue.Code+"] "+issue.Path+" — "+issue.Message)
	}
	writeLine(out, "  契约：envelope v"+strconv.Itoa(contract.EnvelopeVersion)+
		" · 指标白名单 "+strconv.Itoa(len(contract.MetricKeys))+" 项 · 槽位 "+
		strings.Join(contract.SlotNames, "/"))
	if !has(argv, "--serve") {
		writeLine(out, "  未启动服务；加 --serve 起 WebSocket 与状态端点（docs/03 T-1.2）")
	}
	return 0
}

// ServeBanner 是启动横幅的六行（键名、缩进、单值、行序都是契约：runner 逐字抄这四行）。
//
// ws 那一格只能直接取 `bound.WSUrl`：它**已含** `/ws`，再拼一次就成了 `…/ws/ws`，
// 用户照横幅抄地址填浏览器源必然连不上。同一份地址在本进程里另有两处出口
// （/status 的 bind.wsUrl 不带路径、/ 索引页那行带路径），拼法差异与 TS 同源。
func ServeBanner(bound transport.Bound, logExportPath, kind, state, message string) []string {
	return []string{
		"gateway · 已启动（只绑环回，Ctrl-C 结束）",
		"  ws:     " + bound.WSUrl,
		"  status: " + bound.StatusUrl,
		"  logs:   http://" + bound.Host + ":" + strconv.Itoa(bound.Port) + logExportPath,
		"  source: " + kind + " · 配置状态 " + state,
		"  " + message,
	}
}

// runServe 起服务并常驻。返回退出码（0 = 正常收尾，1 = 绑定被拒 / 端口占用）。
func runServe(d deps, argv []string, out io.Writer) int {
	flags := ParseServeFlags(argv)
	bootstrap := d.bootstrap

	// 落库是旁路注入：enabled=false 时连 eventstore.Open 都不调（不建目录、不碰驱动）。
	// 失败隔离：开库/迁移失败只让 store 处于 unavailable，不影响网关启动。
	var (
		sink  transport.EventSink
		query transport.EventQuery
		store *eventstore.Store
	)
	logger := (*logging.Logger)(nil)
	if bootstrap.Config != nil {
		cfg := eventstore.ParseConfig(bootstrap.Config)
		if cfg.Enabled {
			logger = logging.New(logging.Options{})
			sourceKind := bootstrap.Config.Get("source").Get("active").StringOr("stub")
			if flags.Source != nil {
				sourceKind = *flags.Source
			}
			store = eventstore.Open(cfg, bootstrap.Secrets, d.paths.DataDir,
				eventstore.WithLogger(logger), eventstore.WithSourceKind(sourceKind))
			sink, query = store, store
		}
	}

	result, failure := d.start(transport.Options{
		Host:        flags.Host,
		Port:        flags.Port,
		StrictPort:  &flags.StrictPort,
		HeartbeatMs: flags.HeartbeatMs,
		Seed:        flags.Seed,
		Source:      flags.Source,
		PaceScale:   flags.PaceScale,
		Paths:       &d.paths,
		Bootstrap:   &bootstrap,
		Logger:      logger,
		EventSink:   sink,
		EventQuery:  query,
	})
	if failure != nil {
		if store != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = store.Close(ctx)
			cancel()
		}
		writeLine(out, contract.EncodeIndent(contract.ObjectOf(
			"ok", false, "code", failure.Code, "reason", failure.Reason,
		)))
		return 1
	}
	defer func() {
		if result != nil {
			result.Close()
		}
	}()

	if flags.JSON {
		writeLine(out, contract.EncodeIndent(result.StatusPayload()))
	} else {
		for _, line := range ServeBanner(result.Bound(), transport.LogExportPath,
			result.Registry().Kind(), string(result.Bootstrap().State), result.Bootstrap().Message) {
			writeLine(out, line)
		}
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	signal.Stop(stop)
	// 收尾有界：Close 内部自带兜底时限，这里再给一条硬时限防挂死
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

// run 是入口分派：带 --serve 起服务，否则打一次状态（DEC-43 堵「假成功」的那条判据）。
func run(d deps, argv []string, out io.Writer) int {
	if has(argv, "--serve") {
		return runServe(d, argv, out)
	}
	return runStatusCLI(d, argv, out)
}

func writeLine(out io.Writer, line string) {
	_, _ = io.WriteString(out, line+"\n")
}

// main 是**唯一**一处退出（TS 侧同款机检：入口不得出现 `process.exit(`；
// Go 等价物 = `os.Exit` 只在 main 里出现一次，由 cmd_test.go 锁住）。
func main() {
	argv := os.Args[1:]
	os.Exit(run(realDeps(argv), argv, os.Stdout))
}

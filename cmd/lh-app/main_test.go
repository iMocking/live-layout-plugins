package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
	"github.com/iMocking/live-layout-plugins/internal/transport"
	"github.com/iMocking/live-layout-plugins/internal/tray"
	"github.com/iMocking/live-layout-plugins/internal/webfs"
)

// stubBundle 用 fstest 的两棵树装配，不读 internal/webfs/pack/。
//
// 刻意不走 webfs.FromEmbed()：那会让本包的用例结果取决于「暂存面这一轮填没填」——
// 一个 mtime 型的开关，绿的时候证明不了任何事（§8 的判据要能独立复现）。
func stubBundle() *webfs.Bundle {
	page := func(kind string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte("<!doctype html><title>" + kind + "</title>")}
	}
	return webfs.New(
		fstest.MapFS{"index.html": page(webfs.KindLive)},
		fstest.MapFS{"index.html": page(webfs.KindConsole)},
	)
}

func stubDirs() paths.LaunchDirs {
	return paths.LaunchDirs{
		ConfigDir:  `D:\sidecar\config`,
		DataDir:    `D:\sidecar\data`,
		ConfigFrom: paths.FromSideCar,
		DataFrom:   paths.FromFlag,
		Root:       `D:\sidecar`,
		ExeDir:     `D:\sidecar`,
	}
}

// syncOut 给常驻臂用：横幅在主 goroutine 里写，断言在测试 goroutine 里读。
type syncOut struct {
	mu   sync.Mutex
	buf  bytes.Buffer
	seen []string
}

func (w *syncOut) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Write(p)
}

func (w *syncOut) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}

func (w *syncOut) has(sub string) bool { return strings.Contains(w.String(), sub) }

// freePort 让系统挑一枚空闲端口，随后立刻释放；用例要的是「真在监听、真被关掉」。
func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("取空闲端口失败：%v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		t.Fatalf("释放探针端口失败：%v", err)
	}
	return port
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, why string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("等待超时（%s）：%s", timeout, why)
}

// mustSource 供两处源码面锁使用：只认盘上实物，不认注释里的宣称。
func mustSource(t *testing.T) string {
	t.Helper()
	source, err := os.ReadFile(filepath.Join(".", "main.go"))
	if err != nil {
		t.Fatalf("读不到入口源码：%v", err)
	}
	return string(source)
}

func TestEntrypointHasSingleExit(t *testing.T) {
	source := mustSource(t)
	if hits := strings.Count(source, "os.Exit("); hits != 1 {
		t.Errorf("os.Exit( 出现 %d 次，应恰为 main() 里那一次", hits)
	}
	if hits := strings.Count(source, "panic("); hits != 0 {
		t.Errorf("入口出现 panic( %d 次，违反「永不抛」", hits)
	}
	if hits := strings.Count(source, "func main("); hits != 1 {
		t.Errorf("入口出现 func main( %d 次，应只有唯一 main 包且只装一层 entry", hits)
	}
}

// TestUsageAdvertisesOnlyParsedFlags 防的是 Usage() 与解析面分叉：写了却认不出（用户照抄无效），
// 或加了旗标没写说明书。用法面是本入口唯一的对外说明，它说谎比没有更难倒推。
func TestUsageAdvertisesOnlyParsedFlags(t *testing.T) {
	usage := Usage()
	source := mustSource(t)
	for _, flag := range []string{
		"--config-dir", "--data-dir", "--host", "--port",
		"--loose-port", "--source", "--no-tray", "--help", "-h",
	} {
		if !strings.Contains(usage, flag) {
			t.Errorf("Usage() 未列出 %s", flag)
		}
		if !strings.Contains(source, `"`+flag+`"`) {
			t.Errorf("解析面里没有 %s 的字面，Usage() 在指一枚不存在的旗标", flag)
		}
	}
	// --json / --seed / --pace 属于 lh-gateway 的对外契约面（runner 抄那张表），本入口刻意不承诺。
	for _, flag := range []string{"--json", "--seed", "--pace", "--status"} {
		if strings.Contains(usage, flag) {
			t.Errorf("Usage() 出现了 %s：那是 lh-gateway 的契约旗标，不该写进这份说明书", flag)
		}
	}
}

func TestParseAppFlagsDefaults(t *testing.T) {
	got := ParseAppFlags(nil)
	if got.ConfigDir != nil || got.DataDir != nil || got.Host != nil || got.Port != nil || got.Source != nil {
		t.Errorf("空 argv 应全为未给，实得 %+v", got)
	}
	// 严格端口是缺省：双击启动的人要的是「起不来就告诉我」，不是静默换一个端口号
	// ——换了端口，直播姬里填的地址就对不上，而那正是最难倒推的「有进程、没画面」。
	if !got.StrictPort {
		t.Error("缺省应严格端口")
	}
	if got.NoTray || got.Help {
		t.Errorf("缺省不应是关闭托盘态或帮助态：%+v", got)
	}
}

func TestParseAppFlagsCarriesEveryFlag(t *testing.T) {
	got := ParseAppFlags([]string{
		"--config-dir", `D:\somewhere\config`,
		"--data-dir", `D:\somewhere\data`,
		"--host", "127.0.0.1",
		"--port", "5311",
		"--source", "stub",
		"--loose-port",
		"--no-tray",
	})
	if got.ConfigDir == nil || *got.ConfigDir != `D:\somewhere\config` {
		t.Errorf("--config-dir 未透传：%v", got.ConfigDir)
	}
	if got.DataDir == nil || *got.DataDir != `D:\somewhere\data` {
		t.Errorf("--data-dir 未透传：%v", got.DataDir)
	}
	if got.Host == nil || *got.Host != "127.0.0.1" {
		t.Errorf("--host 未透传：%v", got.Host)
	}
	if got.Port == nil || *got.Port != 5311 {
		t.Errorf("--port 未透传：%v", got.Port)
	}
	if got.Source == nil || *got.Source != "stub" {
		t.Errorf("--source 未透传：%v", got.Source)
	}
	if got.StrictPort {
		t.Error("--loose-port 应把严格端口关掉")
	}
	if !got.NoTray {
		t.Error("--no-tray 未生效")
	}
}

// TestParseAppFlagsTreatsIllegalAsUnset 是本入口与 lh-gateway 的形制分歧点：端口只认整数，
// 非法值按「未给」而不是报错（GUI 态没有可读控制台），最终退回配置里的端口。
func TestParseAppFlagsTreatsIllegalAsUnset(t *testing.T) {
	for _, arm := range []struct {
		name string
		argv []string
	}{
		{"端口越下界", []string{"--port", "0"}},
		{"端口越上界", []string{"--port", "65536"}},
		{"端口非整数", []string{"--port", "5310abc"}},
		{"端口带小数", []string{"--port", "5310.5"}},
		{"端口空白", []string{"--port", "   "}},
		{"端口在末尾无值", []string{"--port"}},
		{"通道不在契约名单", []string{"--source", "bilibili-live"}},
		{"通道空白", []string{"--source", " "}},
		{"配置目录空白", []string{"--config-dir", "   "}},
		{"数据目录空白", []string{"--data-dir", ""}},
		{"数据目录在末尾无值", []string{"--data-dir"}},
		{"宿主空白", []string{"--host", "  "}},
	} {
		t.Run(arm.name, func(t *testing.T) {
			got := ParseAppFlags(arm.argv)
			if got.Port != nil || got.Source != nil || got.ConfigDir != nil ||
				got.DataDir != nil || got.Host != nil {
				t.Errorf("%v 应全部按未给，实得 %+v", arm.argv, got)
			}
		})
	}
	// 边界两枚合法值：证明上面那批红不是因为「解析器根本不认 --port」。
	if got := ParseAppFlags([]string{"--port", "1"}); got.Port == nil || *got.Port != 1 {
		t.Error("--port 1 应合法")
	}
	if got := ParseAppFlags([]string{"--port", "65535"}); got.Port == nil || *got.Port != 65535 {
		t.Error("--port 65535 应合法")
	}
	// 契约名单里的通道必须认（否则上面的反例臂是假的：什么都按未给也照样绿）。
	if got := ParseAppFlags([]string{"--source", "stub"}); got.Source == nil || *got.Source != "stub" {
		t.Error("--source stub 应合法")
	}
}

func TestHelpFormShortCircuitsBeforeStart(t *testing.T) {
	if !ParseAppFlags([]string{"--help"}).Help {
		t.Error("--help 未识别")
	}
	if !ParseAppFlags([]string{"-h"}).Help {
		t.Error("-h 未识别")
	}
	// 帮助态不得顺带把服务起来：run() 在装配依赖之后、起服务之前分流。
	out := &bytes.Buffer{}
	started := false
	d := appDeps{bundle: stubBundle(), start: func(transport.Options) (*transport.Server, *transport.StartFailure) {
		started = true
		return nil, nil
	}}
	if code := run(d, []string{"--help"}, out); code != 0 {
		t.Errorf("--help 退出码 %d，应为 0", code)
	}
	if started {
		t.Error("--help 仍去起服务了")
	}
	if !strings.Contains(out.String(), "用法：lh-app") {
		t.Errorf("--help 未打用法面：%q", out.String())
	}
}

// TestMenuItemsPointAtTheirEndpoints 是 docs/design/single-binary-tray.md §8 的 P2 红证：
// 菜单项 URL 生成函数逐条断（状态 / 日志 / 配置台三枚）。逐条断而不是数条数——
// 「日志导出」误指 /status 时条数不变，用户点了才发现，而那时产物已经发出去了。
func TestMenuItemsPointAtTheirEndpoints(t *testing.T) {
	dirs := stubDirs()
	urls := appURLsOf(transport.Bound{
		Host:      "127.0.0.1",
		Port:      5310,
		WSUrl:     "ws://127.0.0.1:5310/ws",
		StatusUrl: "http://127.0.0.1:5310/status",
	})
	var opened []string
	d := appDeps{openURL: func(url string) error {
		opened = append(opened, url)
		return nil
	}}
	opts := trayOptions(d, urls, dirs)

	wants := []struct{ label, url string }{
		{"打开配置台", urls.Console},
		{"打开直播画面", urls.Live},
		{"", ""}, // 分隔线
		{"状态（JSON）", urls.Status},
		{"日志导出", urls.Logs},
		{"", ""}, // 分隔线
		{"退出", ""},
	}
	if len(opts.Menu) != len(wants) {
		t.Fatalf("菜单 %d 项，预期 %d：%s", len(opts.Menu), len(wants), labels(opts.Menu))
	}
	for i, want := range wants {
		item := opts.Menu[i]
		if item.Label != want.label {
			t.Fatalf("第 %d 项标签是「%s」，应为「%s」", i, item.Label, want.label)
		}
		if want.label == "" {
			continue
		}
		if item.Select == nil {
			t.Fatalf("「%s」没有动作", want.label)
		}
		before := len(opened)
		item.Select()
		if want.url == "" {
			// 退出：不得开浏览器——它走 tray.Quit，与 Ctrl-C 同一条收尾链。
			if len(opened) != before {
				t.Errorf("「退出」打开了页面：%v", opened[before:])
			}
			continue
		}
		if len(opened) != before+1 {
			t.Errorf("点「%s」新增 %d 条打开记录，应为 1", want.label, len(opened)-before)
			continue
		}
		if opened[before] != want.url {
			t.Errorf("「%s」打开的是 %s，应为 %s", want.label, opened[before], want.url)
		}
	}
	if opts.OnOpen == nil {
		t.Fatal("双击（OnOpen）没有动作")
	}
	before := len(opened)
	opts.OnOpen()
	if len(opened) != before+1 || opened[before] != urls.Console {
		t.Errorf("双击应打开配置台，实得 %v", opened[before:])
	}
	// 提示语要能把「哪一枚 exe、读哪一份配置」说清：这是改了配置没生效时唯一的现场读数。
	for _, want := range []string{urls.Base, dirs.ConfigFrom} {
		if !strings.Contains(opts.Tooltip, want) {
			t.Errorf("Tooltip 未含 %q：%q", want, opts.Tooltip)
		}
	}
	if len(opts.Icon) != tray.IconPixels {
		t.Errorf("托盘图标 %d 枚像素，tray.Run 要求恰为 %d（形状不对直接判错）", len(opts.Icon), tray.IconPixels)
	}
}

func labels(items []tray.Item) string {
	names := make([]string, 0, len(items))
	for _, item := range items {
		if item.Label == "" {
			names = append(names, "─")
			continue
		}
		names = append(names, item.Label)
	}
	return strings.Join(names, " / ")
}

// TestAddressSetIsSingleSourced 断「同一枚端口在两处各拼一次」这类分叉：
// 提示、横幅、菜单三处必须共用 appURLsOf 的那一份读数。
func TestAddressSetIsSingleSourced(t *testing.T) {
	urls := appURLsOf(transport.Bound{
		Host: "127.0.0.1", Port: 5310,
		WSUrl: "ws://127.0.0.1:5310/ws", StatusUrl: "http://127.0.0.1:5310/status",
	})
	for _, arm := range []struct{ name, got, want string }{
		{"base", urls.Base, "http://127.0.0.1:5310"},
		{"live", urls.Live, "http://127.0.0.1:5310/live/"},
		{"console", urls.Console, "http://127.0.0.1:5310/console/"},
		{"logs", urls.Logs, "http://127.0.0.1:5310" + transport.LogExportPath},
		{"status 取自 Bound", urls.Status, "http://127.0.0.1:5310/status"},
		{"ws 取自 Bound", urls.WS, "ws://127.0.0.1:5310/ws"},
	} {
		if arm.got != arm.want {
			t.Errorf("%s = %q，应为 %q", arm.name, arm.got, arm.want)
		}
	}
	// 重复斜杠的地址照样能在浏览器打开，所以没人会当场发现它。
	for _, u := range []string{urls.Live, urls.Console, urls.Logs} {
		body := strings.TrimPrefix(u, "http://")
		if strings.Contains(body, "//") {
			t.Errorf("地址里有重复斜杠：%s", u)
		}
	}
}

func TestBannerCarriesProvenanceVerbatim(t *testing.T) {
	dirs := stubDirs()
	urls := appURLsOf(transport.Bound{Host: "127.0.0.1", Port: 5310,
		WSUrl: "ws://127.0.0.1:5310/ws", StatusUrl: "http://127.0.0.1:5310/status"})
	lines := AppBanner(urls, dirs, "stub", "ok", "配置已加载")

	// 出处两行逐字来自 internal/paths，本入口不复述它的措辞（复述即第二份真相）。
	provenance := dirs.Provenance()
	if len(provenance) != 2 {
		t.Fatalf("出处读数应为两行，实得 %d", len(provenance))
	}
	if lines[5] != provenance[0] || lines[6] != provenance[1] {
		t.Errorf("横幅第 6/7 行不是逐字出处：%q / %q", lines[5], lines[6])
	}
	for _, want := range []string{urls.Live, urls.Console, urls.Status, urls.WS, "配置已加载", "stub", paths.FromSideCar, paths.FromFlag} {
		found := false
		for _, line := range lines {
			if strings.Contains(line, want) {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("横幅缺读数 %q：%v", want, lines)
		}
	}
	// 首行点名本入口：双击态没有 runner 抄输出，读者要能从一行字里认出这是 lh-app 而不是 lh-gateway。
	if !strings.HasPrefix(lines[0], "lh-app") {
		t.Errorf("首行未点名入口：%q", lines[0])
	}
	if len(lines) != 9 {
		t.Errorf("横幅 %d 行：%v", len(lines), lines)
	}
}

// TestRunAppRefusesWithoutBundle：掏空 embed 暂存面之后，起一枚「有服务、点进去 404」的 exe
// 比在控制台里红一条更难查，所以缺面直接拒起，且一次都不 start。
func TestRunAppRefusesWithoutBundle(t *testing.T) {
	started := false
	out := &bytes.Buffer{}
	code := runApp(appDeps{start: func(transport.Options) (*transport.Server, *transport.StartFailure) {
		started = true
		return nil, nil
	}}, context.Background(), ParseAppFlags(nil), out)
	if code != 1 {
		t.Errorf("缺内嵌面退出码 %d，应为 1", code)
	}
	if started {
		t.Error("缺内嵌面仍去起服务")
	}
	if !strings.Contains(out.String(), "内嵌前端未装配") {
		t.Errorf("没说明成因：%q", out.String())
	}
	// 对照臂：同一份依赖只把 bundle 补上，就必须走到 start（否则上面那条红是「永不 start」的假绿）。
	reached := false
	_ = runApp(appDeps{bundle: stubBundle(), start: func(transport.Options) (*transport.Server, *transport.StartFailure) {
		reached = true
		return nil, &transport.StartFailure{Code: transport.CodeBindRejected, Reason: "探针"}
	}}, context.Background(), ParseAppFlags(nil), &bytes.Buffer{})
	if !reached {
		t.Error("补上 bundle 后仍不调 start：缺面臂断的是别的东西")
	}
}

// TestRunAppReportsStartRejection：端口被占且没给 --loose-port 时，出口是一条可读拒绝，
// 而不是静默换端口（换端口 = 直播姬里配的地址对不上）。
func TestRunAppReportsStartRejection(t *testing.T) {
	out := &bytes.Buffer{}
	code := runApp(appDeps{
		bundle: stubBundle(),
		dirs:   stubDirs(),
		start: func(transport.Options) (*transport.Server, *transport.StartFailure) {
			return nil, &transport.StartFailure{
				Code: transport.CodeBindRejected, Reason: "端口被占", Host: "127.0.0.1", Port: 5310,
			}
		},
	}, context.Background(), ParseAppFlags([]string{"--port", "5310"}), out)
	if code != 1 {
		t.Errorf("绑定被拒退出码 %d，应为 1", code)
	}
	text := out.String()
	if !strings.Contains(text, transport.CodeBindRejected) || !strings.Contains(text, "端口被占") {
		t.Errorf("拒绝码与成因没落到输出面：%q", text)
	}
	if strings.Contains(text, "已启动") {
		t.Errorf("服务没起来却打了启动横幅：%q", text)
	}
}

// TestRunAppOptionsCarryEmbeddedBundle：Bundle 没接进 transport.Options 时，服务照样起得来、
// 页面却全是 404 —— P0 那条红证的运行面对偶，只有直接断传参才抓得到。
func TestRunAppOptionsCarryEmbeddedBundle(t *testing.T) {
	bundle := stubBundle()
	root := filepath.ToSlash(t.TempDir())
	p := paths.GatewayPaths(paths.Overrides{RepoRoot: root})
	var got transport.Options
	out := &bytes.Buffer{}
	d := appDeps{
		paths:     p,
		bundle:    bundle,
		bootstrap: runtimecfg.Bootstrap{State: runtimecfg.StateUnconfigured, Message: "探针", Paths: p},
		start: func(o transport.Options) (*transport.Server, *transport.StartFailure) {
			got = o
			return nil, &transport.StartFailure{Code: transport.CodeBindRejected, Reason: "探针"}
		},
	}
	runApp(d, context.Background(), ParseAppFlags([]string{"--host", "127.0.0.1", "--no-tray"}), out)
	if got.Bundle != bundle {
		t.Error("内嵌前端没传给 transport（Bundle 为空 ⇒ 页面全 404）")
	}
	if got.Paths == nil || *got.Paths != p {
		t.Error("目录解析结果没透传：旗标/env/仓根/旁挂那四层会在这里断掉")
	}
	if got.Bootstrap == nil {
		t.Error("引导读数没透传")
	}
	if got.StrictPort == nil || !*got.StrictPort {
		t.Error("缺省应把严格端口带给 transport")
	}
	// 落库仍是旁路（DEC-88）：Config 缺席时连 Open 都不调，单文件形态不因此多建目录。
	if got.EventSink != nil || got.EventQuery != nil {
		t.Error("bootstrap 无配置时不该挂上落库面")
	}
	// --loose-port 的另一态：证明 StrictPort 不是恒真（恒真的注入在这条断言里是绿的）。
	loose := transport.Options{}
	d.start = func(o transport.Options) (*transport.Server, *transport.StartFailure) {
		loose = o
		return nil, &transport.StartFailure{Code: transport.CodeBindRejected, Reason: "探针"}
	}
	runApp(d, context.Background(), ParseAppFlags([]string{"--loose-port"}), &bytes.Buffer{})
	if loose.StrictPort == nil || *loose.StrictPort {
		t.Error("--loose-port 没透传成 StrictPort=false")
	}
}

// TestTrayFailureKeepsServingAndReleasesPort：托盘挂不上（本平台未落码 / 单例被占 / proc 缺失）
// 时进程必须继续服务，取消信号才是唯一的收尾；且服务真被关掉（端口回得来）。
//
// 这一臂走真 transport.Start：假件只会证明我的假件被调了，而这条链的缺陷是「listener 没释放」
// 和「横幅在报错之后才打」——两者都要实物才看得见。
func TestTrayFailureKeepsServingAndReleasesPort(t *testing.T) {
	port := freePort(t)
	root := filepath.ToSlash(t.TempDir())
	p := paths.GatewayPaths(paths.Overrides{RepoRoot: root})
	dirs := stubDirs()
	bundle := stubBundle()
	out := &syncOut{}
	var trayCtx context.Context
	var menuSeen int
	d := appDeps{
		paths:     p,
		dirs:      dirs,
		bundle:    bundle,
		bootstrap: runtimecfg.Bootstrap{State: runtimecfg.StateUnconfigured, Message: "探针", Paths: p},
		start:     transport.Start,
		runTray: func(ctx context.Context, o tray.Options) error {
			trayCtx = ctx
			menuSeen = len(o.Menu)
			return errors.New("探针：本平台的托盘未落码")
		},
		openURL: func(string) error { return nil },
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan int, 1)
	go func() {
		done <- runApp(d, ctx, ParseAppFlags([]string{"--host", "127.0.0.1", "--port", fmt.Sprint(port)}), out)
	}()
	waitUntil(t, 5*time.Second, func() bool { return out.has("已启动") }, "横幅没打出来："+out.String())
	if trayCtx == nil {
		t.Fatal("托盘接缝没被调用")
	}
	if menuSeen == 0 {
		t.Error("托盘没拿到菜单项")
	}
	// 报错之后 200ms 内不得退出：退出 = 一次图标问题看起来像网关崩了。
	select {
	case code := <-done:
		t.Fatalf("托盘报错被升级成进程失败（退出码 %d），输出：%s", code, out.String())
	case <-time.After(200 * time.Millisecond):
	}
	// 真在监听：页面能开（这一条同时证 Bundle 接上了、前缀剥离找得到 index.html）。
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/live/", port))
	if err != nil {
		t.Fatalf("托盘报错后服务不可达：%v", err)
	}
	status := resp.StatusCode
	_ = resp.Body.Close()
	if status != 200 {
		t.Errorf("/live/ 状态码 %d，应为 200", status)
	}
	// 取消 = Ctrl-C 那条链：应当有界收尾并释放端口。
	cancel()
	select {
	case code := <-done:
		if code != 0 {
			t.Errorf("正常收尾退出码 %d，应为 0", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("取消后未在 5s 内收尾")
	}
	if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port)); err != nil {
		t.Errorf("收尾后端口仍被占：%v", err)
	} else {
		_ = ln.Close()
	}
}

// 入口面用例（§4.6：旗标、状态文本、横幅、退出码，以及「入口只退一次」的机检）
//
// 断的是**对外可见形制**：runner 的 parseGatewayBanner 逐字抄横幅各行，DEC-43 靠「不带 --serve
// 就绝不绑端」这条判据活着，所以这几处一旦漂形制，测试必须当场响。
package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
	"github.com/iMocking/live-layout-plugins/internal/transport"
)

// sampleBootstrap 刻意用非法态：它会同时驱动 issues 行与计数行两条输出分支。
// 房间/密钥一律用引用名形制，避免本文件落进敏感面扫描（§1.3 + 仓库文本门）。
func sampleBootstrap() runtimecfg.Bootstrap {
	return runtimecfg.Bootstrap{
		State:   runtimecfg.StateInvalid,
		Message: "配置字段非法，已按未配置运行",
		Issues: []contract.Issue{{
			Path: "source.seed", Code: "max", Message: "取值超过上限", Expected: "上限 1e9", Received: "1e999",
		}},
		Missing: []string{"config.local.yaml"},
		Room: &contract.RoomResolution{
			IDRef: "room.room_id", CodeRef: "live_codes[0]", Summary: "尾 4 位 ****",
		},
		Paths: paths.Paths{ConfigDir: filepath.ToSlash(filepath.Join("x:", "config"))},
	}
}

func TestParseServeFlagsLeavesUnsetFlagsNil(t *testing.T) {
	flags := ParseServeFlags([]string{})
	if !flags.StrictPort || flags.JSON {
		t.Errorf("默认应为严格端口且非 JSON，得到 %+v", flags)
	}
	if flags.Host != nil || flags.Port != nil || flags.HeartbeatMs != nil ||
		flags.Seed != nil || flags.Source != nil || flags.PaceScale != nil {
		t.Error("未给的旗标必须留 nil（TS 的 undefined 语义），否则 ?? 回落被吃掉")
	}
}

func TestParseServeFlagsLoosePortAndValues(t *testing.T) {
	flags := ParseServeFlags([]string{"--loose-port", "--host", "127.0.0.1", "--port", "5310",
		"--heartbeat", "0", "--seed", "42", "--pace", "0.5", "--json"})
	if flags.StrictPort {
		t.Error("--loose-port 必须把 strictPort 关掉")
	}
	if flags.Host == nil || *flags.Host != "127.0.0.1" {
		t.Errorf("--host 未生效：%v", flags.Host)
	}
	if flags.Port == nil || *flags.Port != 5310 {
		t.Errorf("--port 未生效：%v", flags.Port)
	}
	// `--heartbeat 0` 是「关心跳」，与「未给」在 TS 里靠 ?? 区分，绝不能都塌成 nil
	if flags.HeartbeatMs == nil || *flags.HeartbeatMs != 0 {
		t.Errorf("--heartbeat 0 应保留为 0，得到 %v", flags.HeartbeatMs)
	}
	if flags.Seed == nil || *flags.Seed != 42 {
		t.Errorf("--seed 未生效：%v", flags.Seed)
	}
	if flags.PaceScale == nil || *flags.PaceScale != 0.5 {
		t.Errorf("--pace 未生效：%v", flags.PaceScale)
	}
	if !flags.JSON {
		t.Error("--json 未识别")
	}
}

func TestParseServeFlagsUnknownFlagsIgnored(t *testing.T) {
	// TS 侧对未知旗标静默忽略（不报错、不影响退出码），换 flag 包就变行为差异
	flags := ParseServeFlags([]string{"--nope", "--port", "5310", "--serve"})
	if flags.Port == nil || *flags.Port != 5310 {
		t.Error("未知旗标混入不应影响后续取值")
	}
	if flags.Host != nil {
		t.Errorf("--nope 的值被误当成 --host：%v", *flags.Host)
	}
}

func TestParseServeFlagsValueAtTailIsUnset(t *testing.T) {
	// `--port` 是最后一枚 ⇒ 后面没有值 ⇒ 按未给处理（TS 的 argv[i+1] === undefined）
	if got := ParseServeFlags([]string{"--port"}).Port; got != nil {
		t.Errorf("末端旗标应视为未给，得到 %d", *got)
	}
}

func TestParseServeFlagsRejectsNonFiniteNumbers(t *testing.T) {
	// Number("abc") = NaN、Number("1e999") = Infinity ⇒ 都按「未给」处理，回落配置值
	bad := [][]string{{"--port", "abc"}, {"--port", "5.5"}, {"--port", "5310abc"},
		{"--seed", "NaN"}, {"--seed", "1e999"}, {"--pace", "-Infinity"}, {"--pace", "Infinity"}}
	for _, argv := range bad {
		flags := ParseServeFlags(argv)
		switch argv[0] {
		case "--port":
			if flags.Port != nil {
				t.Errorf("%v 应被拒，得到 %d", argv, *flags.Port)
			}
		case "--seed":
			if flags.Seed != nil {
				t.Errorf("%v 应被拒，得到 %v", argv, *flags.Seed)
			}
		case "--pace":
			if flags.PaceScale != nil {
				t.Errorf("%v 应被拒", argv)
			}
		}
	}
	// 反证：合法数仍然生效（否则上面的「全 nil」是恒真断言）
	if got := ParseServeFlags([]string{"--port", "0"}).Port; got == nil || *got != 0 {
		t.Error("--port 0 是合法整数，不能与非法值一起被拒")
	}
}

func TestParseServeFlagsSourceOnlyContractKinds(t *testing.T) {
	if got := ParseServeFlags([]string{"--source", "official"}).Source; got != nil {
		t.Errorf("非契约通道名应被忽略，得到 %q", *got)
	}
	for _, kind := range contract.SourceKinds {
		got := ParseServeFlags([]string{"--source", kind}).Source
		if got == nil || *got != kind {
			t.Errorf("--source %s 未生效", kind)
		}
	}
}

func TestRunStatusCLITextShapeAndZeroExit(t *testing.T) {
	var out bytes.Buffer
	code := runStatusCLI(deps{bootstrap: sampleBootstrap()}, []string{}, &out)
	if code != 0 {
		t.Fatalf("状态模式退出码应为 0，得到 %d", code)
	}
	lines := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	want := []string{
		"gateway · 配置状态：invalid",
		"  配置字段非法，已按未配置运行",
		"  [max] source.seed — 取值超过上限",
		"  契约：envelope v" + strconv.Itoa(contract.EnvelopeVersion) + " · 指标白名单 " +
			strconv.Itoa(len(contract.MetricKeys)) + " 项 · 槽位 " + strings.Join(contract.SlotNames, "/"),
		"  未启动服务；加 --serve 起 WebSocket 与状态端点（docs/03 T-1.2）",
	}
	if len(lines) != len(want) {
		t.Fatalf("行数 %d，应为 %d：\n%q", len(lines), len(want), lines)
	}
	for i := range want {
		if lines[i] != want[i] {
			t.Errorf("第 %d 行不符：\n got  %q\n want %q", i+1, lines[i], want[i])
		}
	}
	// 文本态与 JSON 态同源：状态行只出 state/message/issues/契约，不得带出配置正文
	if strings.Contains(out.String(), "source.seed") && strings.Contains(out.String(), "1e999") {
		t.Error("文本态不应回显 issue 的 received 原值")
	}
}

func TestRunStatusCLIIssuesAreOnePerLine(t *testing.T) {
	d := deps{bootstrap: runtimecfg.Bootstrap{
		State:   runtimecfg.StateInvalid,
		Message: "多项非法",
		Issues: []contract.Issue{
			{Path: "a.b", Code: "type", Message: "类型不符"},
			{Path: "c", Code: "unknown-key", Message: "未知字段"},
		},
	}}
	var out bytes.Buffer
	runStatusCLI(d, []string{}, &out)
	if got := strings.Count(out.String(), "\n  ["); got != 2 {
		t.Errorf("issue 应逐条一行，得到 %d 行：\n%s", got, out.String())
	}
}

func TestRunStatusCLIWithServeFlagSuppressesHint(t *testing.T) {
	var out bytes.Buffer
	runStatusCLI(deps{bootstrap: sampleBootstrap()}, []string{"--serve"}, &out)
	if strings.Contains(out.String(), "未启动服务") {
		t.Error("带 --serve 时仍打「未启动服务」提示，会误导 runner")
	}
}

func TestRunStatusCLIJSONIsRedactedAndParses(t *testing.T) {
	var out bytes.Buffer
	if code := runStatusCLI(deps{bootstrap: sampleBootstrap()}, []string{"--json"}, &out); code != 0 {
		t.Fatalf("rc = %d", code)
	}
	var parsed map[string]any
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		t.Fatalf("--json 产物不可解析：%v", err)
	}
	if parsed["state"] != "invalid" {
		t.Errorf("state = %v，应为 invalid", parsed["state"])
	}
	if _, ok := parsed["message"]; !ok {
		t.Error("缺 message 键")
	}
	missing, ok := parsed["missing"].([]any)
	if !ok || len(missing) != 1 {
		t.Errorf("missing 键形制不符：%v", parsed["missing"])
	}
	// issues 出线上只带 path/code/message：expected/received 属脱敏面之外的细节
	issues, ok := parsed["issues"].([]any)
	if !ok || len(issues) != 1 {
		t.Fatalf("issues 键形制不符：%v", parsed["issues"])
	}
	if first, ok := issues[0].(map[string]any); !ok || len(first) != 3 {
		t.Errorf("issue 键数应为 3（path/code/message），得到 %v", issues[0])
	}
	// 文本面不得带出任何凭据键名（room 只投影 ref 名与摘要）
	for _, forbidden := range []string{"access_key", "access_secret", "sessdata", "bearer"} {
		if strings.Contains(out.String(), forbidden) {
			t.Errorf("--json 里出现凭据键名 %q", forbidden)
		}
	}
}

func mustAbs(t *testing.T, p string) string {
	t.Helper()
	abs, err := filepath.Abs(p)
	if err != nil {
		t.Fatalf("Abs(%q) 失败：%v", p, err)
	}
	return filepath.Clean(abs)
}

func TestServeBannerKeyedLinesAndNoDoubleWSPath(t *testing.T) {
	bound := transport.Bound{
		Host: "127.0.0.1", Port: 5310,
		WSUrl: "ws://127.0.0.1:5310" + transport.WSPath, StatusUrl: "http://127.0.0.1:5310/status",
	}
	lines := ServeBanner(bound, transport.LogExportPath, "stub", "unconfigured", "未找到配置文件")
	want := []string{
		"gateway · 已启动（只绑环回，Ctrl-C 结束）",
		"  ws:     ws://127.0.0.1:5310/ws",
		"  status: http://127.0.0.1:5310/status",
		"  logs:   http://127.0.0.1:5310/logs/export",
		"  source: stub · 配置状态 unconfigured",
		"  未找到配置文件",
	}
	if len(lines) != len(want) {
		t.Fatalf("横幅行数 %d，应为 %d", len(lines), len(want))
	}
	for i := range want {
		if lines[i] != want[i] {
			t.Errorf("横幅第 %d 行：\n got  %q\n want %q", i+1, lines[i], want[i])
		}
	}
	if strings.Count(lines[1], "/ws") != 1 {
		t.Errorf("ws 行的 /ws 出现 %d 次（重复拼即用户照抄必然连不上）：%q",
			strings.Count(lines[1], "/ws"), lines[1])
	}
	// 键名后的对齐空格也是 runner 的抄写面
	if !strings.HasPrefix(lines[1], "  ws:     ") {
		t.Errorf("ws 行缩进/空格数漂移：%q", lines[1])
	}
}

func TestServeFailurePrintsJSONAndExitsOne(t *testing.T) {
	var out bytes.Buffer
	d := deps{
		bootstrap: sampleBootstrap(),
		start: func(transport.Options) (*transport.Server, *transport.StartFailure) {
			return nil, &transport.StartFailure{
				Code: transport.CodeBindRejected, Reason: "只允许环回地址", Host: "0.0.0.0", Port: 5310,
			}
		},
	}
	if code := run(d, []string{"--serve", "--host", "0.0.0.0"}, &out); code != 1 {
		t.Fatalf("绑定被拒应返回 1，得到 %d", code)
	}
	var parsed map[string]any
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		t.Fatalf("失败输出不是 JSON：%q", out.String())
	}
	if parsed["ok"] != false || parsed["code"] != "bind-rejected" || parsed["reason"] != "只允许环回地址" {
		t.Errorf("失败载荷不符：%v", parsed)
	}
	if strings.Contains(out.String(), "已启动") {
		t.Error("失败路径仍打启动横幅，runner 会误判成功")
	}
}

func TestServeOptionsCarryFlagsAndPaths(t *testing.T) {
	var got transport.Options
	d := deps{
		bootstrap: sampleBootstrap(),
		start: func(o transport.Options) (*transport.Server, *transport.StartFailure) {
			got = o
			return nil, &transport.StartFailure{Code: transport.CodeBindRejected, Reason: "探针"}
		},
	}
	var out bytes.Buffer
	run(d, []string{"--serve", "--port", "5311", "--heartbeat", "0", "--seed", "7",
		"--source", "enhancer", "--pace", "2"}, &out)
	if got.Port == nil || *got.Port != 5311 {
		t.Errorf("port 未透传：%v", got.Port)
	}
	if got.StrictPort == nil || !*got.StrictPort {
		t.Error("未给 --loose-port 时 strictPort 必须为 true 且非 nil（指针 = 显式给了）")
	}
	if got.HeartbeatMs == nil || *got.HeartbeatMs != 0 {
		t.Errorf("heartbeat 未透传：%v", got.HeartbeatMs)
	}
	if got.Seed == nil || *got.Seed != 7 {
		t.Errorf("seed 未透传：%v", got.Seed)
	}
	if got.Source == nil || *got.Source != "enhancer" {
		t.Errorf("source 未透传：%v", got.Source)
	}
	if got.PaceScale == nil || *got.PaceScale != 2 {
		t.Errorf("pace 未透传：%v", got.PaceScale)
	}
	if got.Paths == nil || got.Bootstrap == nil {
		t.Error("paths / bootstrap 必须随 Options 下传（服务侧要落盘与回显状态）")
	}
}

func TestResolveDirsCarriesDirectoryFlags(t *testing.T) {
	// 旗标必须在装载之前抵达解析层：否则 --config-dir 只改得动横幅、改不动读哪份配置。
	// lookup 显式给空表，避免本机恰好设了 LH_CONFIG_DIR 时把「未给」那一臂读成 env。
	emptyEnv := func(string) string { return "" }
	flags := ParseServeFlags([]string{"--config-dir", "side-cfg", "--data-dir", "side-data"})
	loaded, dirs := resolveDirs(flags, "", emptyEnv)
	if dirs.ConfigFrom != paths.FromFlag || dirs.DataFrom != paths.FromFlag {
		t.Errorf("出处应为 flag / flag，实得 %s / %s", dirs.ConfigFrom, dirs.DataFrom)
	}
	wantCfg := mustAbs(t, "side-cfg")
	wantData := mustAbs(t, "side-data")
	if filepath.Clean(loaded.ConfigDir) != filepath.Clean(wantCfg) ||
		filepath.Clean(loaded.DataDir) != filepath.Clean(wantData) {
		t.Errorf("目录没落进 Paths：%q / %q（应为 %q / %q）",
			loaded.ConfigDir, loaded.DataDir, wantCfg, wantData)
	}
	// 文件名派生仍走唯一那条路（不是入口自己拼的）
	if loaded.ConfigBaseFile != filepath.Join(loaded.ConfigDir, contract.ConfigBaseFileName) {
		t.Errorf("ConfigBaseFile 没落在覆写目录下：%q", loaded.ConfigBaseFile)
	}
	// 反证：未给旗标时不硬造一个 flag 出处（仓内跑 ⇒ repo）
	plain, plainDirs := resolveDirs(ParseServeFlags(nil), "", emptyEnv)
	if plainDirs.ConfigFrom != paths.FromRepo || plain.ConfigDir != filepath.Join(plainDirs.Root, "config") {
		t.Errorf("仓内无旗标时应按 repo 读仓库目录：%+v / %q", plainDirs, plain.ConfigDir)
	}
}

// TestResolveDirsSideCarWhenDetached 是单文件形态的那条默认路：exe 被拷出仓库后
// （CWD 向上再没有带 workspaces 的清单）配置与数据都落 exe 同目录，而不是三级回退猜的祖先。
func TestResolveDirsSideCarWhenDetached(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "a", "b")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("建目录失败：%v", err)
	}
	t.Chdir(dir)
	if _, found := paths.FindRepoRootOr(""); found {
		t.Fatal("夹具本该在仓库之外，FindRepoRootOr 仍认出了根")
	}
	exe := filepath.Join(t.TempDir(), "lh-gateway")
	_, dirs := resolveDirs(ParseServeFlags(nil), exe, func(string) string { return "" })
	if dirs.ConfigFrom != paths.FromSideCar || dirs.DataFrom != paths.FromSideCar {
		t.Errorf("仓外应落旁挂目录，实得 %s / %s", dirs.ConfigFrom, dirs.DataFrom)
	}
	if dirs.ConfigDir != filepath.Join(exe, "config") || dirs.DataDir != filepath.Join(exe, "data") {
		t.Errorf("旁挂目录不符：%q / %q", dirs.ConfigDir, dirs.DataDir)
	}
}

func TestDispatchWithoutServeNeverStarts(t *testing.T) {
	started := false
	d := deps{
		bootstrap: sampleBootstrap(),
		start: func(transport.Options) (*transport.Server, *transport.StartFailure) {
			started = true
			return nil, nil
		},
	}
	var out bytes.Buffer
	if code := run(d, []string{"--json"}, &out); code != 0 {
		t.Fatalf("rc = %d", code)
	}
	if started {
		t.Error("不带 --serve 却起了服务（DEC-43 的假成功面）")
	}
}

// TestEntrypointHasSingleExit 是 TS 侧「入口源码不得出现 process.exit(」的 Go 等价物：
// 只允许 main() 里那一处 os.Exit，其它地方一律不得退出进程（REQ-27）。
func TestEntrypointHasSingleExit(t *testing.T) {
	source, err := os.ReadFile(filepath.Join(".", "main.go"))
	if err != nil {
		t.Fatalf("读不到入口源码：%v", err)
	}
	if hits := strings.Count(string(source), "os.Exit("); hits != 1 {
		t.Errorf("os.Exit( 出现 %d 次，应恰为 main() 里那一次", hits)
	}
	if hits := strings.Count(string(source), "panic("); hits != 0 {
		t.Errorf("入口出现 panic( %d 次，违反「永不抛」", hits)
	}
	if hits := strings.Count(string(source), "func main("); hits != 1 {
		t.Errorf("入口出现 func main( %d 次，本仓只允许唯一 main 包", hits)
	}
}

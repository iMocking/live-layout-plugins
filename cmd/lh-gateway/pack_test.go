// cli 族的契约件判据（原 test/contract-pack.test.mjs 的 checkCli，§9.6 第 5 项搬进 Go）。
package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
	"github.com/iMocking/live-layout-plugins/internal/transport"
)

type cliPack struct {
	Flags []struct {
		Name string `json:"name"`
		Kind string `json:"kind"`
		Note string `json:"note"`
	} `json:"flags"`
	FlagCount          int      `json:"flagCount"`
	ValueFlags         []string `json:"valueFlags"`
	BoolFlags          []string `json:"boolFlags"`
	SourceValues       []string `json:"sourceValues"`
	States             []string `json:"states"`
	StatusTextLines    []string `json:"statusTextLines"`
	StatusJSONKeys     []string `json:"statusJsonKeys"`
	IssueKeys          []string `json:"issueKeys"`
	RoomProjectionKeys []string `json:"roomProjectionKeys"`
	Banner             struct {
		Lines []string `json:"lines"`
		Keys  []string `json:"keys"`
	} `json:"banner"`
	FailurePayload struct {
		ServeKeys []string `json:"serveKeys"`
		OkIsFalse bool     `json:"okIsFalse"`
		Note      string   `json:"note"`
	} `json:"failurePayload"`
	EntryLock struct {
		Go struct {
			File     string `json:"file"`
			OsExit   int    `json:"osExit"`
			Panic    int    `json:"panic"`
			FuncMain int    `json:"funcMain"`
		} `json:"go"`
	} `json:"entryLock"`
}

func readCLIPack(t *testing.T) cliPack {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if err != nil {
		t.Fatalf("读契约件失败：%v", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("契约件不是 JSON 对象：%v", err)
	}
	family, ok := top["cli"]
	if !ok {
		t.Fatal("契约件缺 cli 族")
	}
	var p cliPack
	if err := json.Unmarshal(family, &p); err != nil {
		t.Fatalf("cli 族解析失败：%v", err)
	}
	return p
}

func TestPackCLIFlagsAndUnsetSemantics(t *testing.T) {
	p := readCLIPack(t)
	if p.FlagCount != len(p.Flags) {
		t.Errorf("flagCount = %d，flags 条数 = %d", p.FlagCount, len(p.Flags))
	}
	valueNames := []string{}
	boolNames := []string{}
	seen := map[string]bool{}
	for _, f := range p.Flags {
		if !strings.HasPrefix(f.Name, "--") {
			t.Errorf("旗标形制变了：%q", f.Name)
		}
		if seen[f.Name] {
			t.Errorf("旗标名重复：%q", f.Name)
		}
		seen[f.Name] = true
		switch f.Kind {
		case "value":
			valueNames = append(valueNames, f.Name)
		case "bool":
			boolNames = append(boolNames, f.Name)
		default:
			t.Errorf("未知 kind %q（%s）", f.Kind, f.Name)
		}
	}
	if !reflect.DeepEqual(valueNames, p.ValueFlags) {
		t.Errorf("valueFlags = %v，flags 表推导 = %v", p.ValueFlags, valueNames)
	}
	if !reflect.DeepEqual(boolNames, p.BoolFlags) {
		t.Errorf("boolFlags = %v，flags 表推导 = %v", p.BoolFlags, boolNames)
	}
	if !reflect.DeepEqual(p.SourceValues, contract.SourceKinds) {
		t.Errorf("sourceValues = %v，SourceKinds = %v", p.SourceValues, contract.SourceKinds)
	}
	// 未给的带值旗标必须留 nil（否则 ?? 回落被吃掉）
	empty := ParseServeFlags(nil)
	axisNil := map[string]bool{
		"--host":       empty.Host == nil,
		"--port":       empty.Port == nil,
		"--source":     empty.Source == nil,
		"--seed":       empty.Seed == nil,
		"--pace":       empty.PaceScale == nil,
		"--heartbeat":  empty.HeartbeatMs == nil,
		"--config-dir": empty.ConfigDir == nil,
		"--data-dir":   empty.DataDir == nil,
	}
	for _, name := range p.ValueFlags {
		isNil, known := axisNil[name]
		if !known {
			t.Errorf("契约件里的带值旗标 %s 在入口没有对应读数轴", name)
			continue
		}
		if !isNil {
			t.Errorf("%s 未给时必须留 nil", name)
		}
	}
	// 未给语义：非有限数按未给 / 末尾无值按未给 / --loose-port 关 strictPort / --source 越界按未给 / 心跳 0 与未给可区分
	if flags := ParseServeFlags([]string{"--port", "abc", "--seed", "1.5"}); flags.Port != nil {
		t.Errorf("--port abc 应按未给，实得 %v", *flags.Port)
	}
	if flags := ParseServeFlags([]string{"--port"}); flags.Port != nil {
		t.Errorf("末尾无值的 --port 应按未给，实得 %v", *flags.Port)
	}
	if flags := ParseServeFlags([]string{"--loose-port"}); flags.StrictPort {
		t.Error("--loose-port 必须关掉 strictPort")
	}
	if flags := ParseServeFlags([]string{"--source", "nope"}); flags.Source != nil {
		t.Errorf("SOURCE_KINDS 之外的 source 应按未给，实得 %q", *flags.Source)
	}
	if flags := ParseServeFlags([]string{"--heartbeat", "0"}); flags.HeartbeatMs == nil || *flags.HeartbeatMs != 0 {
		t.Errorf("--heartbeat 0 应与未给可区分：%v", flags.HeartbeatMs)
	}
	// 每枚带值旗标真的被读到（往实现里注一个坏字面会在这里响）
	if flags := ParseServeFlags([]string{"--host", "h", "--port", "9", "--source", "stub", "--seed", "2",
		"--pace", "0.5", "--heartbeat", "7", "--config-dir", "c", "--data-dir", "d"}); flags.Host == nil || *flags.Host != "h" ||
		flags.Port == nil || *flags.Port != 9 || flags.Source == nil || *flags.Source != "stub" ||
		flags.Seed == nil || *flags.Seed != 2 || flags.PaceScale == nil || *flags.PaceScale != 0.5 ||
		flags.HeartbeatMs == nil || *flags.HeartbeatMs != 7 || flags.ConfigDir == nil || *flags.ConfigDir != "c" ||
		flags.DataDir == nil || *flags.DataDir != "d" {
		t.Errorf("带值旗标读数不全：%+v", flags)
	}
	// 空白值按未给（不是把 "" 或 "   " 当目录名）——单文件形态下这枚判错会让配置静默读不到
	blank := ParseServeFlags([]string{"--config-dir", "   ", "--data-dir", ""})
	if blank.ConfigDir != nil || blank.DataDir != nil {
		t.Errorf("空白目录值应按未给：%+v", blank)
	}
}

func TestPackCLIBannerAndStatusProjection(t *testing.T) {
	p := readCLIPack(t)
	// 横幅六行：首行逐字，各行的对齐前缀与四键名
	bound := transport.Bound{Host: "127.0.0.1", Port: 9,
		WSUrl: "ws://127.0.0.1:9/ws", StatusUrl: "http://127.0.0.1:9/status"}
	banner := ServeBanner(bound, "/logs/export", "stub", "ready", "配置就绪")
	if len(banner) != len(p.Banner.Lines) {
		t.Fatalf("横幅行数 = %d，契约件 %d", len(banner), len(p.Banner.Lines))
	}
	if banner[0] != p.Banner.Lines[0] {
		t.Errorf("横幅首行 = %q，契约件 %q", banner[0], p.Banner.Lines[0])
	}
	for i, tpl := range p.Banner.Lines {
		prefix := strings.SplitN(tpl, "{", 2)[0]
		if !strings.HasPrefix(banner[i], prefix) {
			t.Errorf("横幅第 %d 行的对齐前缀变了：%q 应以前缀 %q 开头", i+1, banner[i], prefix)
		}
	}
	for _, key := range p.Banner.Keys {
		found := false
		for _, line := range p.Banner.Lines {
			if strings.Contains(line, key+":") {
				found = true
			}
		}
		if !found {
			t.Errorf("横幅四键里 %q 不再出现", key)
		}
	}
	// 状态文本各行前缀必须还出现在入口源码里
	entry, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("读入口源码失败：%v", err)
	}
	entryText := string(entry)
	for _, tpl := range p.StatusTextLines {
		prefix := strings.TrimSpace(strings.SplitN(tpl, "{", 2)[0])
		if prefix != "" && !strings.Contains(entryText, prefix) {
			t.Errorf("状态文本行的前缀不再出现在入口里：%q", prefix)
		}
	}
	// 状态 JSON 投影：键序 / issue 三键 / room 投影键 / 状态机三枚
	cfg := contract.ObjectOf(
		"source", contract.ObjectOf("kind", "stub"),
		"thresholds", contract.ObjectOf("giftCoin", contract.Int(contract.DefaultGiftCoin)),
	)
	fixture := runtimecfg.Bootstrap{
		State:   runtimecfg.StateInvalid,
		Message: "配置不合法",
		Missing: []string{"room.idRef"},
		Issues: []contract.Issue{{
			Path: "room.idRef", Code: "missing-ref", Message: "密钥文件里没有这一项",
			Expected: "非空引用名", Received: "",
		}},
		Config: cfg,
		Room:   &contract.RoomResolution{IDRef: "primary", CodeRef: "host", Summary: "房间 主"},
	}
	payload := runtimecfg.RedactedStatus(fixture)
	if got := payload.Keys(); !reflect.DeepEqual(got, p.StatusJSONKeys) {
		t.Errorf("状态 JSON 载荷键序 = %v，契约件 %v", got, p.StatusJSONKeys)
	}
	issues := payload.Get("issues")
	if !issues.IsArray() || len(issues.Arr) != 1 {
		t.Fatalf("issues 形状不符：%s", contract.Encode(issues))
	}
	issueObj := issues.Index(0).ObjOrEmpty()
	if got := issueObj.Keys(); !reflect.DeepEqual(got, p.IssueKeys) {
		t.Errorf("issue 键集 = %v，契约件 %v", got, p.IssueKeys)
	}
	if issueObj.Get("expected").Kind != contract.KindMissing {
		t.Error("脱敏投影没把 expected 摘掉——契约件说线上只带三键")
	}
	roomKeys := payload.Get("room").ObjOrEmpty().Keys()
	wantRoom := append([]string{}, p.RoomProjectionKeys...)
	sort.Strings(roomKeys)
	sort.Strings(wantRoom)
	if !reflect.DeepEqual(roomKeys, wantRoom) {
		t.Errorf("房间投影键集 = %v，契约件 %v", roomKeys, p.RoomProjectionKeys)
	}
	stateValues := []string{string(runtimecfg.StateReady), string(runtimecfg.StateUnconfigured), string(runtimecfg.StateInvalid)}
	wantStates := append([]string{}, p.States...)
	sort.Strings(stateValues)
	sort.Strings(wantStates)
	if !reflect.DeepEqual(stateValues, wantStates) {
		t.Errorf("状态机三枚 = %v，契约件 %v", stateValues, p.States)
	}
}

// TestPackCLIFailurePayloadKeys 把 `--serve` 失败路径真跑出来的 JSON 键集与契约件
// `cli.failurePayload.serveKeys` 对账（DEC-81 欠账①：契约曾写 5 键含 host/port，实装只出 3 键）。
// 只比键集不够——`ok` 必须真是布尔 false，且不依赖真实端口（失败由注入的 start 造出）。
func TestPackCLIFailurePayloadKeys(t *testing.T) {
	p := readCLIPack(t)
	if !p.FailurePayload.OkIsFalse {
		t.Error("契约件 cli.failurePayload.okIsFalse 应为 true")
	}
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
		t.Fatalf("失败路径退出码 = %d，应为 1", code)
	}
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
		t.Fatalf("失败输出不是 JSON 对象：%q", out.String())
	}
	got := make([]string, 0, len(payload))
	for k := range payload {
		got = append(got, k)
	}
	want := append([]string{}, p.FailurePayload.ServeKeys...)
	sort.Strings(got)
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("失败 JSON 实际键集 = %v，契约件 cli.failurePayload.serveKeys = %v（契约漂移：改契约跟实装，别给实装凑键）", got, want)
	}
	rawOK, hasOK := payload["ok"]
	if !hasOK {
		t.Fatal("失败 JSON 缺 ok 键")
	}
	var ok bool
	if err := json.Unmarshal(rawOK, &ok); err != nil || ok {
		t.Errorf("失败 JSON 的 ok 必须为布尔 false，实得 %s", rawOK)
	}
}

// TestPackCLIEntryLock 锁「入口只退一次」：Go 入口 os.Exit 一次、无 panic、唯一 main。
// 契约件旧形制另有 ts 一臂（TS 入口源码不出现 process.exit(）；apps/gateway 随 DEC-89 退役后
// 运行路径上只剩 Go 一枚入口，本测试改为断「entryLock 只准有 go 一臂」，防止第二份入口真相长回来。
func TestPackCLIEntryLock(t *testing.T) {
	p := readCLIPack(t)
	repoRoot := filepath.Join("..", "..")
	goSrc, err := os.ReadFile(filepath.Join(repoRoot, p.EntryLock.Go.File))
	if err != nil {
		t.Fatalf("读 Go 入口 %s 失败：%v", p.EntryLock.Go.File, err)
	}
	goText := string(goSrc)
	if got := strings.Count(goText, "os.Exit("); got != p.EntryLock.Go.OsExit {
		t.Errorf("Go 入口 os.Exit( 次数 = %d，契约件 %d", got, p.EntryLock.Go.OsExit)
	}
	if got := len(regexp.MustCompile(`\bpanic\(`).FindAllStringIndex(goText, -1)); got != p.EntryLock.Go.Panic {
		t.Errorf("Go 入口 panic( 次数 = %d，契约件 %d", got, p.EntryLock.Go.Panic)
	}
	if got := len(regexp.MustCompile(`(?m)^func main\(\)`).FindAllStringIndex(goText, -1)); got != p.EntryLock.Go.FuncMain {
		t.Errorf("Go 入口 func main 条数 = %d，契约件 %d", got, p.EntryLock.Go.FuncMain)
	}
	// 反空臂：entryLock 只准有 go 一臂。TS 树已退役，契约件里再长出第二个入口面就是第二份真相。
	raw, rawErr := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if rawErr != nil {
		t.Fatalf("读契约件失败：%v", rawErr)
	}
	var shaped struct {
		CLI struct {
			EntryLock map[string]json.RawMessage `json:"entryLock"`
		} `json:"cli"`
	}
	if err := json.Unmarshal(raw, &shaped); err != nil {
		t.Fatalf("契约件 cli 族解析失败：%v", err)
	}
	if len(shaped.CLI.EntryLock) != 1 {
		names := []string{}
		for k := range shaped.CLI.EntryLock {
			names = append(names, k)
		}
		t.Errorf("entryLock 只该有 go 一臂，实得 %v", names)
	}
	if _, hasGo := shaped.CLI.EntryLock["go"]; !hasGo {
		t.Error("entryLock 丢了 go 臂")
	}
}

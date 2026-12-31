// 契约件消费面：Go 侧对同一份 contract/gateway-v1.json 对账（§6.2 十一族 / §6.3 三臂）
//
// 本文件**不写产物**（产物的唯一持有者是 `npm run gen`，见 scripts/generate.mjs），只读它，
// 再把 `internal/` 的实际读数逐条喂回去。三臂各管一头：Go 侧漂移 → 本文件报红；TS 侧漂移 →
// `test/contract-pack.test.mjs` 报红；两侧同向漂移 → `npm run gen:check` 报红。
//
// 为什么落在 `contract_test`（外部测试包）而不是 `contract`：Origin 与 NDJSON 两臂要读
// `internal/transport` 与 `internal/logging`，而这两个包都 import `internal/contract` ——
// 内部测试包引它们会成编译环。外部测试包是同一目录里的独立包，不成环。
package contract_test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/transport"
)

// 只声明本文件用到的那部分：件里多余的键由 encoding/json 忽略，
// 缺了用到的键会在下面的解码断言里响（不是静默零值）。
type contractPack struct {
	Meta struct {
		Schema      string   `json:"schema"`
		Marker      string   `json:"marker"`
		FamilyOrder []string `json:"familyOrder"`
		Provenance  struct {
			Derive []string `json:"derive"`
			Pin    []string `json:"pin"`
		} `json:"provenance"`
	} `json:"meta"`
	Envelope struct {
		Version           float64      `json:"version"`
		SupportedVersions []float64    `json:"supportedVersions"`
		Sources           []string     `json:"sources"`
		Fields            []string     `json:"fields"`
		Vectors           []packVector `json:"vectors"`
	} `json:"envelope"`
	Events struct {
		Vectors      []packVector `json:"vectors"`
		EventTypes   []string     `json:"eventTypes"`
		ControlTypes []string     `json:"controlTypes"`
		WireTypes    []string     `json:"wireTypes"`
	} `json:"events"`
	Metrics struct {
		Keys                []string               `json:"keys"`
		Definitions         []packMetricDefinition `json:"definitions"`
		OverlayKeys         []string               `json:"overlayKeys"`
		EnhancerOnlyKeys    []string               `json:"enhancerOnlyKeys"`
		OverlayDefaultOrder []string               `json:"overlayDefaultOrder"`
		OverlayForbidden    []string               `json:"overlayForbiddenKeys"`
	} `json:"metrics"`
	ConfigFields struct {
		SlotNames []string `json:"slotNames"`
	} `json:"configFields"`
	Ports struct {
		Defaults struct {
			Gateway   int `json:"gateway"`
			DevServer int `json:"devServer"`
			Console   int `json:"console"`
		} `json:"defaults"`
		LoopbackHost       string `json:"loopbackHost"`
		WsURLTemplate      string `json:"wsUrlTemplate"`
		DevURLTemplate     string `json:"devUrlTemplate"`
		ConsoleURLTemplate string `json:"consoleUrlTemplate"`
	} `json:"ports"`
	Launchers struct {
		Names          []string `json:"names"`
		BuildTargets   []string `json:"buildTargets"`
		OutputDir      string   `json:"outputDir"`
		PlatformSuffix struct {
			Win32 string `json:"win32"`
			Posix string `json:"posix"`
		} `json:"platformSuffix"`
		ArtifactRel struct {
			Win32 []string `json:"win32"`
			Posix []string `json:"posix"`
		} `json:"artifactRel"`
	} `json:"launchers"`
	Transport struct {
		Paths struct {
			WS           string   `json:"ws"`
			Status       string   `json:"status"`
			StatusStream string   `json:"statusStream"`
			LogsExport   string   `json:"logsExport"`
			Index        []string `json:"index"`
		} `json:"paths"`
		StartFailureCodes []string `json:"startFailureCodes"`
		CloseCodes        struct {
			Normal        int `json:"normal"`
			GoingAway     int `json:"goingAway"`
			ProtocolError int `json:"protocolError"`
			Policy        int `json:"policy"`
			TooLarge      int `json:"tooLarge"`
		} `json:"closeCodes"`
		Budgets struct {
			HeartbeatMs     json.Number `json:"heartbeatMs"`
			PongTimeoutMs   int         `json:"pongTimeoutMs"`
			MaxPayload      packBytes   `json:"maxPayload"`
			HubRingCapacity int         `json:"hubRingCapacity"`
		} `json:"budgets"`
		Origin struct {
			StaticOrigins []string `json:"staticOrigins"`
			EvaluatedAt   struct {
				Port int    `json:"port"`
				Host string `json:"host"`
			} `json:"evaluatedAgainst"`
			SameOriginInvariant []packSameOrigin   `json:"sameOriginInvariant"`
			Vectors             []packOriginVector `json:"vectors"`
		} `json:"origin"`
		LogShape struct {
			FixedKeys    []string `json:"fixedKeys"`
			Levels       []string `json:"levels"`
			DefaultLevel string   `json:"defaultLevel"`
			Layers       []string `json:"layers"`
			LayerCount   int      `json:"layerCount"`
		} `json:"logShape"`
	} `json:"transport"`
	Persist struct {
		Files struct {
			ConfigBaseFile  string `json:"configBaseFile"`
			ConfigLocalFile string `json:"configLocalFile"`
			RundownFile     string `json:"rundownFile"`
		} `json:"files"`
	} `json:"persist"`
	CLI struct {
		SourceValues []string `json:"sourceValues"`
	} `json:"cli"`
}

type packBytes struct {
	KiB  int    `json:"KiB"`
	Rule string `json:"assert"`
}

type packMetricDefinition struct {
	Key          string  `json:"key"`
	Label        string  `json:"label"`
	OfficialType *string `json:"officialType"`
	EnhancerType *string `json:"enhancerType"`
	EnhancerOnly bool    `json:"enhancerOnly"`
	DefaultOn    bool    `json:"defaultOn"`
	Layer        string  `json:"layer"`
	EmptyForm    string  `json:"emptyForm"`
}

type packSameOrigin struct {
	Host           string `json:"host"`
	ExpectSameAs   string `json:"expectSameAs"`
	ExpectTemplate string `json:"expectTemplate"`
}

type packOriginVector struct {
	Origin *string `json:"origin"`
	Expect bool    `json:"expect"`
}

type packVector struct {
	Name   string          `json:"name"`
	Input  json.RawMessage `json:"input"`
	Expect struct {
		Accepted bool            `json:"accepted"`
		Reason   string          `json:"reason"`
		Detail   string          `json:"detail"`
		OK       bool            `json:"ok"`
		Ignored  string          `json:"ignored"`
		Event    json.RawMessage `json:"event"`
	} `json:"expect"`
}

// loadPack 读盘并解码。件不在磁盘上＝上一棒的 `npm run gen` 没跑，这必须是红而不是跳过：
// §6.4 甲的取向是「缺工具链与代码不通过都判红」，缺契约件同理（跳过会把闸门说成没这回事）。
func loadPack(t *testing.T) (*contractPack, map[string]json.RawMessage) {
	t.Helper()
	path := filepath.Join("..", "..", "contract", "gateway-v1.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读不到契约件 %s：%v（先跑 npm run gen）", path, err)
	}
	var typed contractPack
	if err := json.Unmarshal(raw, &typed); err != nil {
		t.Fatalf("契约件解码失败：%v", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("契约件顶层解码失败：%v", err)
	}
	return &typed, top
}

// TestPackFamilySurface 锁的是「件还是那十二族」：族序表、来源分档、每族都在盘上有一块。
func TestPackFamilySurface(t *testing.T) {
	p, top := loadPack(t)
	if p.Meta.Schema != "gateway-contract-pack/v1" {
		t.Errorf("meta.schema = %q，应为 gateway-contract-pack/v1", p.Meta.Schema)
	}
	if !strings.Contains(p.Meta.Marker, "GENERATED") {
		t.Errorf("meta.marker 丢了 GENERATED 字样（%q）——产物会被当手工件改", p.Meta.Marker)
	}
	if len(p.Meta.FamilyOrder) != 12 {
		t.Fatalf("meta.familyOrder 有 %d 族，§6.2 定的是 12 族", len(p.Meta.FamilyOrder))
	}
	for _, name := range p.Meta.FamilyOrder {
		if _, ok := top[name]; !ok {
			t.Errorf("族 %s 在族序表里，产物却没有这一块", name)
		}
	}
	seen := map[string]bool{}
	for _, name := range append(append([]string{}, p.Meta.Provenance.Derive...), p.Meta.Provenance.Pin...) {
		seen[name] = true
	}
	for _, name := range p.Meta.FamilyOrder {
		if !seen[name] {
			t.Errorf("族 %s 没被 derive / pin 任一档认领——「这一族由谁对账」失去依据", name)
		}
	}
	if len(p.Meta.Provenance.Derive)+len(p.Meta.Provenance.Pin) != len(p.Meta.FamilyOrder) {
		t.Errorf("derive(%d) + pin(%d) ≠ 族数(%d)，有族被重复认领或漏认领",
			len(p.Meta.Provenance.Derive), len(p.Meta.Provenance.Pin), len(p.Meta.FamilyOrder))
	}
}

// TestPackEnvelopeVectors 把件里 16 枚信封向量喂回 Go 的 classifyEnvelope。
// 判定轴与 TS 侧同形制：未给的 reason / detail 读成空串（parity_golden_test.go 同一口径）。
func TestPackEnvelopeVectors(t *testing.T) {
	p, _ := loadPack(t)
	if len(p.Envelope.Vectors) == 0 {
		t.Fatal("envelope.vectors 空——这一臂没有可判读数")
	}
	for _, v := range p.Envelope.Vectors {
		raw, err := contract.Parse(string(v.Input))
		if err != nil {
			t.Fatalf("envelope 向量 %q 的输入不可解析 %q: %v", v.Name, string(v.Input), err)
		}
		got := contract.ClassifyEnvelope(raw)
		if got.Accepted != v.Expect.Accepted {
			t.Errorf("envelope %q accepted = %v，件内 %v", v.Name, got.Accepted, v.Expect.Accepted)
		}
		if got.Reason != v.Expect.Reason {
			t.Errorf("envelope %q reason = %q，件内 %q", v.Name, got.Reason, v.Expect.Reason)
		}
		if got.Detail != v.Expect.Detail {
			t.Errorf("envelope %q detail = %q，件内 %q", v.Name, got.Detail, v.Expect.Detail)
		}
		if v.Expect.Accepted && got.Envelope == nil {
			t.Errorf("envelope %q 放行却没带回信封（TS 侧同条向量带回了）", v.Name)
		}
	}
}

// TestPackEventVectors 重跑解析向量；放行时连规范化后的键序一起比（键序是线上形制的一部分，
// 两侧都用 contract.Encode 的插入序，不比 map 语义）。
func TestPackEventVectors(t *testing.T) {
	p, _ := loadPack(t)
	if len(p.Events.Vectors) == 0 {
		t.Fatal("events.vectors 空——这一臂没有可判读数")
	}
	for _, v := range p.Events.Vectors {
		raw, err := contract.Parse(string(v.Input))
		if err != nil {
			t.Fatalf("events 向量 %q 的输入不可解析 %q: %v", v.Name, string(v.Input), err)
		}
		got := contract.ParseNormalized(raw)
		if (got.Event != nil) != v.Expect.OK {
			t.Errorf("events %q ok = %v，件内 %v", v.Name, got.Event != nil, v.Expect.OK)
		}
		if got.Ignored != v.Expect.Ignored {
			t.Errorf("events %q ignored = %q，件内 %q", v.Name, got.Ignored, v.Expect.Ignored)
		}
		if got.Detail != v.Expect.Detail {
			t.Errorf("events %q detail = %q，件内 %q", v.Name, got.Detail, v.Expect.Detail)
		}
		if !v.Expect.OK || len(v.Expect.Event) == 0 {
			continue
		}
		want, err := contract.Parse(string(v.Expect.Event))
		if err != nil {
			t.Fatalf("events 向量 %q 的期望事件不可解析: %v", v.Name, err)
		}
		if gotLine, wantLine := contract.Encode(got.Event), contract.Encode(want); gotLine != wantLine {
			t.Errorf("events %q 规范化结果与件内不同形制\n got  %s\n want %s", v.Name, gotLine, wantLine)
		}
	}
}

// TestPackGoConstants 逐枚对 Go 侧的常量：件里写的是契约，这里读的是实现。
func TestPackGoConstants(t *testing.T) {
	p, _ := loadPack(t)

	if p.Envelope.Version != float64(contract.EnvelopeVersion) {
		t.Errorf("envelope.version 件内 %v，Go 常量 %d", p.Envelope.Version, contract.EnvelopeVersion)
	}
	if fmt.Sprint(p.Envelope.SupportedVersions) != fmt.Sprint(contract.SupportedEnvelopeVersions) {
		t.Errorf("supportedVersions 件内 %v，Go %v", p.Envelope.SupportedVersions, contract.SupportedEnvelopeVersions)
	}
	if strings.Join(p.Envelope.Sources, ",") != strings.Join(append(append([]string{}, contract.SourceKinds...), contract.EnvelopeSourceKind), ",") {
		t.Errorf("允许的上行 source 件内 %v，Go 的 SourceKinds ∪ gateway 不同", p.Envelope.Sources)
	}
	if strings.Join(p.CLI.SourceValues, ",") != strings.Join(contract.SourceKinds, ",") {
		t.Errorf("cli 的 --source 取值件内 %v，Go 的 SourceKinds %v", p.CLI.SourceValues, contract.SourceKinds)
	}
	if strings.Join(p.ConfigFields.SlotNames, ",") != strings.Join(contract.SlotNames, ",") {
		t.Errorf("槽位名件内 %v，Go %v", p.ConfigFields.SlotNames, contract.SlotNames)
	}
	if p.Persist.Files.ConfigBaseFile != contract.ConfigBaseFileName {
		t.Errorf("入库配置模板文件名件内 %q，Go %q", p.Persist.Files.ConfigBaseFile, contract.ConfigBaseFileName)
	}
	if p.Persist.Files.ConfigLocalFile != contract.ConfigLocalFileName {
		t.Errorf("本机覆盖配置文件名件内 %q，Go %q", p.Persist.Files.ConfigLocalFile, contract.ConfigLocalFileName)
	}

	if len(p.Metrics.Definitions) != len(contract.MetricWhitelist) {
		t.Fatalf("指标定义条数件内 %d，Go %d", len(p.Metrics.Definitions), len(contract.MetricWhitelist))
	}
	for i, want := range p.Metrics.Definitions {
		got := contract.MetricWhitelist[i]
		if want.Key != got.Key || want.Label != got.Label || want.Layer != got.Layer ||
			want.EnhancerOnly != got.EnhancerOnly || want.DefaultOn != got.DefaultOn ||
			want.EmptyForm != got.EmptyForm || !sameOptional(want.OfficialType, got.OfficialType) ||
			!sameOptional(want.EnhancerType, got.EnhancerType) {
			t.Errorf("指标 %s 的白名单条目与件内不符：件内 %+v，现盘 %+v", want.Key, want, got)
		}
	}
	joinKeys := func(keys []contract.MetricKey) string { return strings.Join(keys, ",") }
	if strings.Join(p.Metrics.Keys, ",") != joinKeys(contract.MetricKeys) {
		t.Errorf("METRIC_KEYS 件内 %v，Go %v", p.Metrics.Keys, contract.MetricKeys)
	}
	if strings.Join(p.Metrics.OverlayKeys, ",") != joinKeys(contract.OverlayMetricKeys) {
		t.Errorf("overlay 键集件内与 Go 不符")
	}
	if strings.Join(p.Metrics.EnhancerOnlyKeys, ",") != joinKeys(contract.EnhancerOnlyKeys()) {
		t.Errorf("enhancer-only 键集件内与 Go 不符")
	}
	if strings.Join(p.Metrics.OverlayDefaultOrder, ",") != joinKeys(contract.OverlayDefaultMetricKeys()) {
		t.Errorf("默认序件内与 Go 不符")
	}
	if strings.Join(p.Metrics.OverlayForbidden, ",") != joinKeys(contract.OverlayForbiddenMetricKeys()) {
		t.Errorf("禁列键集件内与 Go 不符")
	}

	if p.Ports.Defaults.Gateway != contract.DefaultGatewayPort ||
		p.Ports.Defaults.DevServer != contract.DefaultDevServerPort ||
		p.Ports.Defaults.Console != contract.DefaultConsolePort {
		t.Errorf("默认端口件内 %d/%d/%d，Go %d/%d/%d", p.Ports.Defaults.Gateway, p.Ports.Defaults.DevServer,
			p.Ports.Defaults.Console, contract.DefaultGatewayPort, contract.DefaultDevServerPort, contract.DefaultConsolePort)
	}
	if p.Ports.LoopbackHost != contract.LoopbackHost {
		t.Errorf("环回主机件内 %q，Go %q", p.Ports.LoopbackHost, contract.LoopbackHost)
	}
	// 模板里的 {port} 换成实现算出的读数：拼法函数只许有一处（§5.2 的单源点）
	if strings.ReplaceAll(p.Ports.WsURLTemplate, "{port}", "9") != contract.GatewayWsURL(9) {
		t.Errorf("ws URL 模板件内 %q，Go 现算 %q", p.Ports.WsURLTemplate, contract.GatewayWsURL(9))
	}
	if strings.ReplaceAll(p.Ports.DevURLTemplate, "{port}", "9") != contract.DevServerURL(9) {
		t.Errorf("dev URL 模板件内 %q，Go 现算 %q", p.Ports.DevURLTemplate, contract.DevServerURL(9))
	}
	if strings.ReplaceAll(p.Ports.ConsoleURLTemplate, "{port}", "9") != contract.ConsoleURL(9) {
		t.Errorf("console URL 模板件内 %q，Go 现算 %q", p.Ports.ConsoleURLTemplate, contract.ConsoleURL(9))
	}

	tp := p.Transport.Paths
	if tp.WS != transport.WSPath || tp.Status != transport.StatusPath ||
		tp.StatusStream != transport.StatusStreamPath || tp.LogsExport != transport.LogExportPath {
		t.Errorf("HTTP 路径件内 %v，Go %v/%v/%v/%v", tp, transport.WSPath, transport.StatusPath,
			transport.StatusStreamPath, transport.LogExportPath)
	}
	if hb, err := strconvOf(p.Transport.Budgets.HeartbeatMs); err != nil || hb != transport.DefaultHeartbeatMs {
		t.Errorf("心跳间隔件内 %v，Go %d（err=%v）", p.Transport.Budgets.HeartbeatMs, transport.DefaultHeartbeatMs, err)
	}
	if p.Transport.Budgets.PongTimeoutMs != transport.DefaultPongTimeoutMs {
		t.Errorf("pong 超时件内 %d，Go %d", p.Transport.Budgets.PongTimeoutMs, transport.DefaultPongTimeoutMs)
	}
	if p.Transport.Budgets.MaxPayload.KiB*1024 != transport.DefaultMaxPayload {
		t.Errorf("单帧上限件内 %d KiB，Go %d 字节", p.Transport.Budgets.MaxPayload.KiB, transport.DefaultMaxPayload)
	}
	cc := p.Transport.CloseCodes
	if cc.Normal != transport.CloseNormal || cc.GoingAway != transport.CloseGoingAway ||
		cc.ProtocolError != transport.CloseProtocolError || cc.Policy != transport.ClosePolicy ||
		cc.TooLarge != transport.CloseTooLarge {
		t.Errorf("关闭码件内 %+v，Go 1000/1001/1002/1008/1009", cc)
	}
	if strings.Join(p.Transport.StartFailureCodes, ",") !=
		strings.Join([]string{transport.CodeBindRejected, transport.CodePortInUse, transport.CodeListenFailed}, ",") {
		t.Errorf("启动失败原因码件内 %v，Go %v", p.Transport.StartFailureCodes,
			[]string{transport.CodeBindRejected, transport.CodePortInUse, transport.CodeListenFailed})
	}
}

func sameOptional(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func strconvOf(n json.Number) (int, error) {
	i, err := n.Int64()
	return int(i), err
}

// TestPackWireTypeSets 是 Go 侧对账型集的锁（DEC-118 闭掉的欠账：此前本文件对 ControlTypes /
// WireTypes 零命中，型集两侧的漂移防线只有 `npm run gen` + `gen:check`）。
//
// 三面一起判，缺一面就念不出「两侧同序」这句话：
//  1. **逐字名单**（写死在本用例里，声明序照 Go）：改 Go 的名单、序、枚数都当场红；
//  2. **枚数与尾两枚**：17 / 28 与尾两枚 `config.save` / `config.state`（DEC-92 那两枚是
//     最近一次扩容，序错了这里先红，不靠第 1 面的整表比对才被发现）；
//  3. **件内对照**：`events.controlTypes` / `events.wireTypes` / `events.eventTypes` 与 Go 逐字同序。
//
// 本用例的盲区（明写，别读成「Go↔TS 双向都锁住了」）：
//   - 它**不读 TS 源**（`packages/shared/src/events.ts`）。第 3 面吃的是 `contract/gateway-v1.json`，
//     而那件是 `npm run gen` 从 TS 的 `CONTROL_TYPES` / `WIRE_TYPES` **clone** 出来的
//     （`scripts/lib/contract-pack.mjs:256`–`:257`），所以这条锁对 TS 的效力是**间接**的：
//     改 TS 且重跑 `gen` ⇒ 第 3 面红（Go 没跟着改）；改 TS 但**不跑** `gen` ⇒ 本用例照绿，
//     只有 `gen:check` 红。也就是说「改 TS 不咬」这句要收窄成「改 TS 且绕过 gen/gen:check 才咬不住」。
//   - 改 Go ⇒ 三面同红（本文件正是登记在册的那条防线）。
//   - 它不锁 Node 载体的 `HubCounters` 之类的**旁路**分母，也不锁 TS 编译期类型（typecheck 归 TS 面）。
func TestPackWireTypeSets(t *testing.T) {
	p, _ := loadPack(t)

	// 面 1：逐字名单（声明序 = Go 的 ControlTypes，也是 shared 的 CONTROL_TYPES）
	wantControl := []string{
		"session.hello",
		"session.snapshot",
		"session.end",
		"link.status",
		"config.apply",
		"action.pin",
		"rundown.save",
		"rundown.state",
		"filter.append",
		"theme.save",
		"theme.state",
		"storage.save",
		"storage.state",
		"secrets.set",
		"secrets.state",
		"config.save",
		"config.state",
	}
	if got := strings.Join(contract.ControlTypes, ","); got != strings.Join(wantControl, ",") {
		t.Errorf("Go 的 ControlTypes 与逐字名单不符：\n got: %s\nwant: %s", got, strings.Join(wantControl, ","))
	}

	// 面 2：枚数 17 / 28、尾两枚、WireTypes = 事件 + 控制
	if len(contract.ControlTypes) != 17 {
		t.Errorf("Go 的 ControlTypes 枚数 = %d, want 17", len(contract.ControlTypes))
	}
	if len(contract.WireTypes) != 28 {
		t.Errorf("Go 的 WireTypes 枚数 = %d, want 28（事件 %d + 控制 %d）",
			len(contract.WireTypes), len(contract.EventTypes), len(contract.ControlTypes))
	}
	if len(contract.WireTypes) != len(contract.EventTypes)+len(contract.ControlTypes) {
		t.Errorf("WireTypes 不是「事件 + 控制」的拼接：%d ≠ %d + %d",
			len(contract.WireTypes), len(contract.EventTypes), len(contract.ControlTypes))
	}
	if n := len(contract.ControlTypes); n >= 2 {
		tail := contract.ControlTypes[n-2:]
		if strings.Join(tail, ",") != "config.save,config.state" {
			t.Errorf("ControlTypes 的尾两枚 = %v，want [config.save config.state]（DEC-92 那两枚排在末位）", tail)
		}
	}

	// 面 3：件内（= gen 从 TS clone 的读数）与 Go 逐字同序
	if got := strings.Join(p.Events.ControlTypes, ","); got != strings.Join(contract.ControlTypes, ",") {
		t.Errorf("型集控制类两侧不同序：件内 %s，Go %s", got, strings.Join(contract.ControlTypes, ","))
	}
	if got := strings.Join(p.Events.WireTypes, ","); got != strings.Join(contract.WireTypes, ",") {
		t.Errorf("型集全集两侧不同序：件内 %s，Go %s", got, strings.Join(contract.WireTypes, ","))
	}
	if got := strings.Join(p.Events.EventTypes, ","); got != strings.Join(contract.EventTypes, ",") {
		t.Errorf("型集事件类两侧不同序：件内 %s，Go %s", got, strings.Join(contract.EventTypes, ","))
	}
}

// TestPackOriginVectors 重跑 Origin 向量 + 同源不变量：判定发生在帧级，名单由现端口算。
func TestPackOriginVectors(t *testing.T) {
	p, _ := loadPack(t)
	at := p.Transport.Origin.EvaluatedAt
	origins := transport.ConfigWriteOrigins(at.Port, at.Host)
	if strings.Join(transport.ConfigWriteStaticOrigins(), ",") != strings.Join(p.Transport.Origin.StaticOrigins, ",") {
		t.Errorf("静态 Origin 成员件内 %v，Go %v", p.Transport.Origin.StaticOrigins, transport.ConfigWriteStaticOrigins())
	}
	for _, v := range p.Transport.Origin.Vectors {
		if got := transport.ConfigWriteAllowed(v.Origin, origins); got != v.Expect {
			t.Errorf("Origin 向量 %v = %v，件内 %v", deref(v.Origin), got, v.Expect)
		}
	}
	for _, inv := range p.Transport.Origin.SameOriginInvariant {
		a := transport.GatewayConfigOrigin(at.Port, inv.Host)
		b := transport.GatewayConfigOrigin(at.Port, inv.ExpectSameAs)
		if a != b {
			t.Errorf("同源不变量破了：%q 与 %q 产出 %q / %q", inv.Host, inv.ExpectSameAs, a, b)
		}
		if a != strings.ReplaceAll(inv.ExpectTemplate, "{port}", fmt.Sprint(at.Port)) {
			t.Errorf("host %q 的源 = %q，件内模板 %q 算出的不是它", inv.Host, a, inv.ExpectTemplate)
		}
	}
}

// TestPackNDJSONShape 锁日志行的键序与层名表：NDJSON 的层名键是 `layer`，不是 `kind`。
func TestPackNDJSONShape(t *testing.T) {
	p, _ := loadPack(t)
	shape := p.Transport.LogShape
	if strings.Join(shape.Layers, ",") != strings.Join(logging.LogLayers, ",") {
		t.Errorf("日志层名件内 %v，Go %v", shape.Layers, logging.LogLayers)
	}
	if shape.LayerCount != len(logging.LogLayers) {
		t.Errorf("件内自述 %d 层，Go 实有 %d 层", shape.LayerCount, len(logging.LogLayers))
	}
	if shape.DefaultLevel != logging.DefaultLogLevel {
		t.Errorf("默认级别件内 %q，Go %q", shape.DefaultLevel, logging.DefaultLogLevel)
	}
	if strings.Join(shape.Levels, ",") != strings.Join([]string{logging.LevelDebug, logging.LevelInfo, logging.LevelWarn, logging.LevelError}, ",") {
		t.Errorf("级别序件内 %v，Go debug/info/warn/error", shape.Levels)
	}
	line := logging.Serialize(logging.Record{
		Level:  logging.LevelInfo,
		Ts:     1700000000000,
		Layer:  "hub",
		Msg:    "层名键断言",
		Fields: contract.ObjectOf("biz", contract.Num(1)),
	})
	v, err := contract.Parse(line)
	if err != nil {
		t.Fatalf("Serialize 产物不可解析：%v", err)
	}
	keys := v.ObjOrNil().Keys()
	if len(keys) < 4 {
		t.Fatalf("日志行只剩 %d 个键：%s", len(keys), line)
	}
	tail := keys[len(keys)-4:]
	want := make([]string, 0, 4)
	for _, k := range shape.FixedKeys {
		if k != "fields" {
			want = append(want, k)
		}
	}
	if strings.Join(tail, ",") != strings.Join(want, ",") {
		t.Errorf("固定键的键名与序：现盘 %v，件内 %v", tail, want)
	}
	for _, k := range keys {
		if k == "kind" {
			t.Errorf("NDJSON 里出现了 kind 键（%s）——层名键该是 layer", line)
		}
	}
}

// TestPackLauncherTree 锁 Go 入口的落点形制：产物名由件给，`cmd/` 目录由现盘给，两者必须互推得出。
// 不写死入口条数——switch-2 / switch-3 补齐另外三枚时这里不用改：新增 buildTarget 却没建 cmd 目录才响。
func TestPackLauncherTree(t *testing.T) {
	p, _ := loadPack(t)
	if len(p.Launchers.BuildTargets) == 0 {
		t.Fatal("launchers.buildTargets 空——一条 Go 入口都没有")
	}
	targets := map[string]bool{}
	for _, name := range p.Launchers.BuildTargets {
		targets[name] = true
		if _, err := os.Stat(filepath.Join("..", "..", "cmd", name, "main.go")); err != nil {
			t.Errorf("buildTarget %s 没有 cmd/%s/main.go：%v", name, name, err)
		}
	}
	for _, name := range p.Launchers.Names {
		if !targets[name] {
			continue
		}
		want := p.Launchers.OutputDir + "/" + name + p.Launchers.PlatformSuffix.Win32
		if idx := indexOf(p.Launchers.ArtifactRel.Win32, want); idx < 0 {
			t.Errorf("入口 %s 的 win32 产物路径 %q 不在件内清单里", name, want)
		}
		posix := p.Launchers.OutputDir + "/" + name + p.Launchers.PlatformSuffix.Posix
		if indexOf(p.Launchers.ArtifactRel.Posix, posix) < 0 {
			t.Errorf("入口 %s 的 posix 产物路径 %q 不在件内清单里", name, posix)
		}
	}
}

func indexOf(list []string, want string) int {
	for i, v := range list {
		if v == want {
			return i
		}
	}
	return -1
}

func deref(s *string) string {
	if s == nil {
		return "<无 Origin 头>"
	}
	return *s
}

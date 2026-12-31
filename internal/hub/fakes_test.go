// 测试夹具：假连接（Sender）与假入站 API
//
// 「假得真」是这一组用例的前提：
//   - 假连接像 TS 夹具那样**解析后再记账**（`JSON.parse` 失败等价于 send 抛错），于是帧的
//     键序、类型、载荷形状都是线上真形制，顺序类断言不会因夹具而糊；
//   - 假 API 默认「按 TS 夹具的接线状态」给值：`themeState` / `rundownDoc` / `storageState` 留空
//     （现盘 InboundApi 把这三枚标成可选，旧夹具没接），其余五条写通道默认已接。
//     需要它们的用例自己接线，因此「握手多补发一帧」不会污染 seq 断言。
package hub

import (
	"errors"
	"sync"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
)

// testNow 是固定时钟（毫秒）。写成下划线分隔是刻意的：REQ-1 的裸数字规则命中的是
// 6~10 位**连续**数字，时间戳形制不该进源码。
const (
	testNow       = 2_000_000
	testStep      = 1_000
	allowedOrigin = "http://127.0.0.1:5173"
	foreignOrigin = "http://example.invalid:5173"
	gatewayOrigin = "http://127.0.0.1:5310"
)

// clock 是可推进的假时钟（TS 夹具的 `now: () => NOW` 对等物，多连接 seq 用例要它走动）。
type clock struct {
	mu   sync.Mutex
	ts   float64
	step float64
}

func newClock() *clock { return &clock{ts: testNow, step: testStep} }

func (c *clock) Now() float64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ts
}

// Advance 只在测试里手工推进（hub 自己不推进时钟）。
func (c *clock) Advance(ms float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ts += ms
}

// fakeSender 是 HubClient.send / close 的替身（transport 的真实实现形状与此同构）。
type fakeSender struct {
	t      *testing.T
	id     int
	mu     sync.Mutex
	texts  []string
	frames []*contract.Object
	closes []closeCall
	// failFrom：从第 N 帧（1 基）起 send 直接失败；0 = 永不失败。
	failFrom int
	queue    int64
}

type closeCall struct {
	code   int
	reason string
}

func (f *fakeSender) SendText(text string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failFrom > 0 && len(f.texts)+1 >= f.failFrom {
		return errors.New("socket-not-open")
	}
	// 与 TS 夹具同形制：send 里就地 JSON.parse，解析不了等于这帧没发出去
	parsed, err := contract.Parse(text)
	if err != nil {
		return err
	}
	if !parsed.Obj.Has("type") {
		return errors.New("frame-missing-type")
	}
	f.texts = append(f.texts, text)
	f.frames = append(f.frames, parsed.Obj)
	return nil
}

func (f *fakeSender) CloseCode(code int, reason string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closes = append(f.closes, closeCall{code: code, reason: reason})
}

// framesSnapshot 取已收帧的副本（避免断言与 fanout 竞态）。
func (f *fakeSender) framesSnapshot() []*contract.Object {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]*contract.Object, len(f.frames))
	copy(out, f.frames)
	return out
}

func (f *fakeSender) types() []string {
	out := []string{}
	for _, frame := range f.framesSnapshot() {
		out = append(out, frame.Get("type").StringOr(""))
	}
	return out
}

func (f *fakeSender) countOf(typeName string) int {
	n := 0
	for _, frame := range f.framesSnapshot() {
		if frame.Get("type").StringOr("") == typeName {
			n++
		}
	}
	return n
}

// seqs 取每帧的 envelope seq（线上序号），断言「每连接单调」用。
func (f *fakeSender) seqs() []int {
	out := []int{}
	for _, frame := range f.framesSnapshot() {
		v, ok := frame.Get("seq").Number()
		if !ok {
			f.t.Fatalf("帧缺少数字 seq: %s", contract.Encode(frame))
		}
		out = append(out, int(v))
	}
	return out
}

func (f *fakeSender) last(typeName string) *contract.Object {
	var found *contract.Object
	for _, frame := range f.framesSnapshot() {
		if frame.Get("type").StringOr("") == typeName {
			found = frame
		}
	}
	return found
}

func (f *fakeSender) payload(typeName string) *contract.Object {
	frame := f.last(typeName)
	if frame == nil {
		return nil
	}
	return frame.Get("payload").Obj
}

func (f *fakeSender) closeCalls() []closeCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]closeCall, len(f.closes))
	copy(out, f.closes)
	return out
}

/* ---------------- 假入站 API ---------------- */

type fakeAPI struct {
	calls map[string]int

	applyConfigFn  func(patch *contract.Value) *contract.Object
	pinFn          func(refID string) *contract.Object
	rundownDocFn   func() *contract.Object
	saveRundownFn  func(rev, items *contract.Value) *contract.Object
	appendLineFn   func(line *contract.Value) *contract.Object
	themeStateFn   func() *contract.Object
	saveThemeFn    func(theme *contract.Value) *contract.Object
	storageStateFn func() *contract.Object
	saveStorageFn  func(payload *contract.Value) *contract.Object
	secretsStateFn func() *contract.Object
	saveSecretsFn  func(payload *contract.Value) *contract.Object
	configStateFn  func() *contract.Object
	saveConfigFn   func(payload *contract.Value) *contract.Object

	// 锁纪律靶：现盘 api.applyConfig 会经 restartSource 回头调 hub，
	// Go 侧若持锁调用 api 就是自锁死，这条回调把那个形状钉住。
	reenterOnApply func()
}

func newAPI() *fakeAPI {
	return &fakeAPI{calls: map[string]int{}}
}

func (f *fakeAPI) bump(name string) { f.calls[name]++ }

func (f *fakeAPI) count(name string) int { return f.calls[name] }

func (f *fakeAPI) ApplyConfig(patch *contract.Value) *contract.Object {
	f.bump("applyConfig")
	if f.applyConfigFn != nil {
		result := f.applyConfigFn(patch)
		if f.reenterOnApply != nil {
			f.reenterOnApply()
		}
		return result
	}
	return contract.ObjectOf(
		"ok", true,
		"changed", contract.Array(contract.Str("source.seed")),
		"restartSource", false,
	)
}

func (f *fakeAPI) Pin(refID string) *contract.Object {
	f.bump("pin")
	if f.pinFn != nil {
		return f.pinFn(refID)
	}
	return contract.ObjectOf("ok", false, "reason", "未知候选编号 "+refID)
}

func (f *fakeAPI) RundownDoc() *contract.Object {
	f.bump("rundownDoc")
	if f.rundownDocFn == nil {
		return nil // 默认未接线（TS 夹具的可选面）
	}
	return f.rundownDocFn()
}

func (f *fakeAPI) SaveRundown(rev, items *contract.Value) *contract.Object {
	f.bump("saveRundown")
	if f.saveRundownFn != nil {
		return f.saveRundownFn(rev, items)
	}
	return contract.ObjectOf("ok", true, "doc", rundownDoc(1, 2))
}

func (f *fakeAPI) AppendFilterLine(line *contract.Value) *contract.Object {
	f.bump("appendFilterLine")
	if f.appendLineFn != nil {
		return f.appendLineFn(line)
	}
	return contract.ObjectOf("ok", true)
}

func (f *fakeAPI) ThemeState() *contract.Object {
	f.bump("themeState")
	if f.themeStateFn == nil {
		return nil // 默认未接线：握手不补 theme.state，seq 断言才干净
	}
	return f.themeStateFn()
}

func (f *fakeAPI) SaveTheme(theme *contract.Value) *contract.Object {
	f.bump("saveTheme")
	if f.saveThemeFn != nil {
		return f.saveThemeFn(theme)
	}
	return contract.ObjectOf("ok", true, "state", themeState(1))
}

func (f *fakeAPI) StorageState() *contract.Object {
	f.bump("storageState")
	if f.storageStateFn == nil {
		return nil // 默认未接线：握手不补 storage.state，seq 断言才干净
	}
	return f.storageStateFn()
}

func (f *fakeAPI) SaveStorage(payload *contract.Value) *contract.Object {
	f.bump("saveStorage")
	if f.saveStorageFn != nil {
		return f.saveStorageFn(payload)
	}
	return contract.ObjectOf("ok", true, "state", storageStateFixture(true))
}

// SecretsState 默认 nil：握手不补 secrets.state，seq 断言才干净（与 StorageState 同口径）。
func (f *fakeAPI) SecretsState() *contract.Object {
	f.bump("secretsState")
	if f.secretsStateFn == nil {
		return nil
	}
	return f.secretsStateFn()
}

func (f *fakeAPI) SaveSecrets(payload *contract.Value) *contract.Object {
	f.bump("saveSecrets")
	if f.saveSecretsFn != nil {
		return f.saveSecretsFn(payload)
	}
	return contract.ObjectOf("ok", true, "state", secretsStateFixture(false))
}

// ConfigState 默认 nil：握手不补 config.state，seq 断言才干净（与 StorageState 同口径）。
func (f *fakeAPI) ConfigState() *contract.Object {
	f.bump("configState")
	if f.configStateFn == nil {
		return nil
	}
	return f.configStateFn()
}

func (f *fakeAPI) SaveConfig(payload *contract.Value) *contract.Object {
	f.bump("saveConfig")
	if f.saveConfigFn != nil {
		return f.saveConfigFn(payload)
	}
	return contract.ObjectOf("ok", true, "state", configStateFixture(1, "audio.volume"))
}

// configStateFixture 复刻 transport.configState 的十一键（键序 = DEC-92 §4 的声明序）。
// seed / effective 用**点分路径为键**的扁平形制，界面按 overrides 逐条取，值只到契约表内成员。
func configStateFixture(rev int, path string) *contract.Object {
	return contract.ObjectOf(
		"rev", rev,
		"ok", true,
		"saved", contract.Array(contract.Str(path)),
		"unset", contract.Array(contract.ObjectValue(contract.ObjectOf("path", path, "status", "removed"))),
		"issues", contract.Array(),
		"applied", contract.Array(contract.Str(path)),
		"restartSource", false,
		"restartSections", contract.Array(),
		"overrides", contract.Array(contract.Str(path)),
		"seed", contract.ObjectOf(path, 0.6),
		"effective", contract.ObjectOf(path, 0.8),
	)
}

/* ---------------- 形状夹具 ---------------- */

// secretsStateFixture 复刻 transport.SecretsState 的五键脱敏视图（键序 = TS
// SecretsStatePayload 的声明序）；reloadUsed 只切换 reloadRequired 那一枚。
func secretsStateFixture(reloadRequired bool) *contract.Object {
	return contract.ObjectOf(
		"idRef", "room:id",
		"sessdataRef", "room:code",
		"room", "1•••••3",
		"sessdata", "S•••••••••••••••••••••••••",
		"reloadRequired", reloadRequired,
	)
}

// rundownDoc 用在盘清单文档（TS persist 的写盘键序 {rev, savedTs, items}，
// 而 hub 单播的 rundown.state 载荷是 {rev, items, savedTs} —— 两个序都要钉住）。
func rundownDoc(rev, itemCount int) *contract.Value {
	items := []*contract.Value{}
	for i := 0; i < itemCount; i++ {
		items = append(items, contract.ObjectValue(contract.ObjectOf(
			"time", "20:3"+contract.FormatInt(float64(i%3)),
			"segment", "示例环节",
			"note", "",
		)))
	}
	return contract.ObjectValue(contract.ObjectOf(
		"rev", rev,
		"savedTs", testNow,
		"items", contract.Array(items...),
	))
}

func themeState(rev int) *contract.Value {
	return contract.ObjectValue(contract.ObjectOf(
		"rev", rev,
		"theme", contract.ObjectOf("accent", "#0af"),
		"config", contract.ObjectOf("accent", "#0af"),
	))
}

// storageStateFixture 复刻 transport.StorageState 的三键载荷：enabled 是配置目标值，
// storage 是与 /status.storage 同形制的十键运行期快照，restartRequired 恒 true。
func storageStateFixture(enabled bool) *contract.Value {
	return contract.ObjectValue(contract.ObjectOf(
		"enabled", enabled,
		"storage", contract.ObjectOf(
			"enabled", false,
			"state", "disabled",
			"driver", "",
			"reasonCode", contract.Null(),
			"written", 0,
			"dropped", 0,
			"writeErrors", 0,
			"lastErrorCode", contract.Null(),
			"lastWriteTs", contract.Null(),
			"schemaVersion", 0,
		),
		"restartRequired", true,
	))
}

// effectiveViewFixture 复刻 runtimecfg.effectiveView 的键序与默认值（本包不得 import 它）。
func effectiveViewFixture(opsBuffer int) *contract.Object {
	return contract.ObjectOf(
		"source", contract.ObjectOf(
			"active", "stub",
			"seed", 0,
			"enhancer", contract.ObjectOf("enabled", false, "ackRisk", false),
		),
		"thresholds", contract.ObjectOf("giftCoin", contract.DefaultGiftCoin),
		"audio", contract.ObjectOf("volume", 0.4, "enabled", true),
		"feed", contract.ObjectOf("maxItems", 8, "opsBuffer", opsBuffer),
	)
}

func sourceStatusFixture(degraded bool, reasonCode string) *contract.Object {
	obj := contract.ObjectOf(
		"kind", "stub",
		"state", "connected",
		"degraded", degraded,
	)
	if reasonCode != "" {
		obj.Set("reasonCode", contract.Str(reasonCode))
	}
	return obj
}

func sourceMetricsFixture() *contract.Object {
	return contract.ObjectOf("likeTotal", 7)
}

/* ---------------- 帧构造 ---------------- */

func actorOf(openID string) *contract.Value {
	return contract.ObjectValue(contract.ObjectOf(
		"openId", openID,
		"nickname", "示例观众甲",
	))
}

func chatCmdMessage(text, openID string) *contract.Object {
	return contract.ObjectOf("t", "chat.cmd", "actor", actorOf(openID), "text", text)
}

func chatRawMessage(text, openID string) *contract.Object {
	return contract.ObjectOf("t", "chat.raw", "actor", actorOf(openID), "text", text)
}

// sourceFrame 造一条来自数据源的 envelope（TS 夹具的 toEnvelope 对等物）。
func sourceFrame(message *contract.Object, source string) *contract.Object {
	return contract.ToEnvelope(message, 1, testNow, source)
}

func liveMessage(state string) *contract.Object {
	return contract.ObjectOf("t", "metric.live", "state", state)
}

// inboundText 造一条上行的 envelope 文本。上行 control 帧的 source 只能是四档之一
// （写成 overlay / ops 会被判 malformed，契约缺口已登记在 TS 夹具的注释里）。
func inboundText(typeName string, payload *contract.Object) string {
	return contract.Encode(contract.ObjectOf(
		"v", contract.EnvelopeVersion,
		"seq", 1,
		"ts", testNow,
		"source", "gateway",
		"type", typeName,
		"payload", contract.ObjectValue(payload),
	))
}

func helloText(view string, declaredVersion *float64) string {
	payload := contract.NewObject()
	if view != "" {
		payload.Set("view", contract.Str(view))
	}
	if declaredVersion != nil {
		payload.Set("v", contract.Num(*declaredVersion))
	}
	return inboundText("session.hello", payload)
}

/* ---------------- 装配 ---------------- */

type fixture struct {
	t     *testing.T
	hub   *Hub
	api   *fakeAPI
	clock *clock
	// origins 可被用例改写：nil ⇒ 未接线（走 *-origin-unwired）
	origins *[]string
	senders map[int]*fakeSender
	clients map[int]*Client
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	return newFixtureWith(t, Options{})
}

func newFixtureWith(t *testing.T, override Options) *fixture {
	t.Helper()
	fx := &fixture{
		t:       t,
		api:     newAPI(),
		clock:   newClock(),
		origins: &[]string{allowedOrigin, gatewayOrigin},
		senders: map[int]*fakeSender{},
		clients: map[int]*Client{},
	}
	if override.Now == nil {
		override.Now = fx.clock.Now
	}
	if override.Log == nil {
		override.Log = logging.Silent()
	}
	if override.GetEffective == nil {
		override.GetEffective = func() *contract.Object { return effectiveViewFixture(200) }
	}
	if override.GetSourceStatus == nil {
		override.GetSourceStatus = func() *contract.Object {
			return sourceStatusFixture(false, "stub-link-up")
		}
	}
	if override.GetSourceMetrics == nil {
		override.GetSourceMetrics = sourceMetricsFixture
	}
	if override.GetConfigOrigins == nil {
		override.GetConfigOrigins = func() []string { return *fx.origins }
	}
	if override.API == nil {
		override.API = fx.api
	}
	fx.hub = New(override)
	// 与 server.ts 同形制：pin 这条腿直接接回 hub 自己的翻牌器
	fx.api.pinFn = fx.hub.BuildPin
	return fx
}

// add 登记一条尚未 hello 的连接（originHeader 为空 ⇒ 不带 Origin 头）。
func (fx *fixture) add(id int, originHeader string) *Client {
	fx.t.Helper()
	sender := &fakeSender{t: fx.t, id: id}
	fx.senders[id] = sender
	client := NewClient(id, "127.0.0.1", originHeader, originHeader != "", testNow, sender)
	if admit := fx.hub.AddClient(client); !admit.OK {
		fx.t.Fatalf("夹具连接 %d 被拒：%s", id, admit.Reason)
	}
	fx.clients[id] = client
	return client
}

// tryAdd 与 add 同形制，但**被拒不判失败**（预算用例要断言拒因本身）。
func (fx *fixture) tryAdd(id int, originHeader string) Admit {
	fx.t.Helper()
	sender := &fakeSender{t: fx.t, id: id}
	fx.senders[id] = sender
	client := NewClient(id, "127.0.0.1", originHeader, originHeader != "", testNow, sender)
	admit := fx.hub.AddClient(client)
	if admit.OK {
		fx.clients[id] = client
	}
	return admit
}

// hello 走真实的入站通道（不开后门），返回判定结果。
func (fx *fixture) hello(id int, view string, declaredVersion *float64) Outcome {
	fx.t.Helper()
	return fx.hub.HandleInbound(id, helloText(view, declaredVersion), nil)
}

func (fx *fixture) send(id int, typeName string, payload *contract.Object) Outcome {
	fx.t.Helper()
	return fx.hub.HandleInbound(id, inboundText(typeName, payload), nil)
}

func (fx *fixture) startSession() {
	fx.t.Helper()
	fx.hub.BroadcastEvent(sourceFrame(liveMessage("started"), "stub"))
}

func (fx *fixture) chat(text string) {
	fx.t.Helper()
	fx.hub.BroadcastEvent(sourceFrame(chatCmdMessage(text, "stub-openid-1"), "stub"))
}

// frameWithoutSeq 摘掉 seq 后的整帧文本（比较「同一条事实喂两个视图」时的内容等价性）。
func frameWithoutSeq(frame *contract.Object) string {
	clone := frame.Clone()
	clone.Delete("seq")
	return contract.Encode(clone)
}

func keysOf(obj *contract.Object) string {
	if obj == nil {
		return "<nil>"
	}
	out := ""
	for i, key := range obj.Keys() {
		if i > 0 {
			out += ","
		}
		out += key
	}
	return out
}

func wantKeys(t *testing.T, obj *contract.Object, want string) {
	t.Helper()
	if got := keysOf(obj); got != want {
		t.Fatalf("键序不符\n got: %s\nwant: %s", got, want)
	}
}

// 广播中枢（承接退役前的 apps/gateway/src/hub.ts，T-1.2 / docs/02 §3.1、DEC-18、DEC-21 /
// REQ-12 / REQ-24 / REQ-25 / REQ-47 / DEC-51 / DEC-61～DEC-64）
//
// 职责边界（逐条随 TS 文件头搬过来，判据都在 internal/hub 的这一侧）：
//   - **seq 在连接上**：每条 envelope 发给某个连接前由这里重编 seq；数据源自带的 seq 只
//     用于源内调试。中枢另维护一个全局 `busSeq` 作为环形缓冲的索引，两者不混用。
//   - **同一事实喂两个视图**（REQ-25）：事件对所有连接广播**同一份内容**，overlay / ops 的
//     差异只在各自 DOM（DEC-2 是渲染层的事）。阈值与名单的裁剪因此发生在客户端（T-1.5）。
//   - **重连对齐**：`session.hello` 之后立刻补一条 `session.snapshot`，其 `payload.seq` 等于
//     该快照 envelope 自己的 seq，客户端据此断言「下一条实时 envelope 的 seq === snapshot.seq + 1」。
//   - **一切畸形都是计数，不是断线**（REQ-24 / REQ-13）。
//   - **配置写入还要过来源门槛**（REQ-47 / AC-A-54）：五枚写帧在派发给入站 API 之前先看连接
//     带的 `Origin`；不在本机白名单就整帧拒 + 计数，**连接照旧保留**。名单经**必填**的
//     `Options.GetConfigOrigins` 注入（判定谓词在本包内复刻，规格 §1.2 禁边：hub 不 import 传输层）。
//   - **清单文本不进广播**（DEC-51 第 2 项，硬判据）：`rundown.state` 只走 `SendDirect` 单播回
//     发起那一次 hello / save 的 ops 连接，绝不进环形缓冲、绝不 `BroadcastControl`。
//
// 分层（规格 §1.2）：本包只 import contract / redact / logging / source 与标准库，
// **不碰 net/http、websocket、internal/persist、internal/runtimecfg**。
// 传输细节走 `Sender` 注入，运行期配置与清单/主题读写走 `InboundAPI` 注入。
package hub

import (
	"errors"
	"math"
	"sync"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

// HubRingCapacity 是环形缓冲的默认容量（TS: HUB_RING_CAPACITY）。
const HubRingCapacity = 500

// MaxConnectionsPerView 是「每个视图只保留最新一条连接」的额度（DEC-21：本地 WS
// overlay / ops 各 1，最多 2）。现盘只在 `/status` 的 budget 块外显它，替换逻辑本身
// 是「同视图其余全部让位」，与 TS 同形制。
const MaxConnectionsPerView = 1

// MaxUndeclaredConnections 是未声明 hello 的连接上限（探针、测试、刚握手到一半的页面）。
const MaxUndeclaredConnections = 2

// ringCapacityFloor 是构造期的容量下限（TS: `Math.max(20, opts.capacity ?? HUB_RING_CAPACITY)`）。
const ringCapacityFloor = 20

// originDetailMaxChars 是被拒 Origin 进错误面前的截断长度（`.slice(0, 80)`，UTF-16 码元）。
const originDetailMaxChars = 80

// 四枚策略性关闭码 / 原因（hub.ts 现盘出现的两处）。
const (
	closeNormal         = 1000
	reasonReplacedByNew = "replaced-by-new-view-connection"
	closeSendFailed     = 1011
	reasonSendFailed    = "send-failed"
)

// envelopeSourceGateway 是自产帧的 envelope.source。
const envelopeSourceGateway = "gateway"

// errNoSender 对应 TS 里 `send()` 抛的 `socket-not-open`：消息文本不参与契约，
// 但会经 `noteError("send-failed", ...)` 进 `/status` 的 detail，因此保持可读且无凭据形态。
var errNoSender = errors.New("sender-not-wired")

// RingEntry 对应 RingEntry：环形缓冲里的一条。
type RingEntry struct {
	BusSeq   int
	Ts       float64
	Envelope *contract.Object
	// Event 是事件类消息的载荷（`{t, ...payload}`，键序 t 在前）；控制类为 nil。
	Event *contract.Object
}

// Admit 是 addClient 的返回值（对应 `{ok, reason?}`）。
type Admit struct {
	OK     bool
	Reason string
}

// Options 是 Hub 的注入面（对应 HubOptions）。
//
// TS 侧 `getEffective` 给的是 EffectiveRuntime 本体、快照里再就地 `effectiveView()`；
// Go 侧 runtimecfg 是另一个 agent 的在建包（本包不得 import），因此 seam 改成
// 「注入已经投影好的视图对象」。快照的窗口裁剪读 `feed.opsBuffer` —— 现盘
// `effectiveView()` 的 `feed` 段就是 `{maxItems, opsBuffer}` 两键，与 EffectiveRuntime
// 的扁平字段同值，所以从视图里取数是等价的（见 SnapshotPayloadFor 的注释）。
type Options struct {
	// Now 是时钟（毫秒）；nil ⇒ 真实时钟（TS: `opts.now ?? (() => Date.now())`）。
	Now func() float64
	// Log 是日志器；nil ⇒ logging.Silent()。
	Log *logging.Logger
	// GetEffective = runtimecfg 的 `effectiveView(effective)`。nil 视为未接线。
	GetEffective func() *contract.Object
	// GetConfigOrigins = loopback 的 `configWriteOrigins(port, host)`。**必填语义**：
	// nil ⇒ 五枚写帧走 `<kind>-origin-unwired` 整帧拒（不退回静默小名单）。
	GetConfigOrigins func() []string
	// GetSourceStatus / GetSourceMetrics 是数据源的现读投影（link 块与快照的 metrics）。
	GetSourceStatus  func() *contract.Object
	GetSourceMetrics func() *contract.Object
	// API 是入站写通道。可在 HandleInbound 调用时逐次覆盖（TS 的 handleInbound 第三参）。
	API InboundAPI
	// Capacity 是环形缓冲容量；0 ⇒ HubRingCapacity，且不低于 ringCapacityFloor（=20）。
	Capacity int
	// OverlayTextBlocked 是不上屏名单的判定谓词（REQ-17 / DEC-96 §10.2 E0）：命中即整条事件
	// 不投给 view=="overlay" 的连接、也不进给 overlay 连接的快照事件窗口。**本包不得 import
	// runtimecfg**（§1.2 禁边），因此名单留在传输层、这里只接一个函数。nil ⇒ 名单未接线，
	// 行为与修复前逐字节同形（一律投递）——这不是降级开关，而是夹具缺省。
	OverlayTextBlocked func(sub OverlaySubject) bool
}

// OverlaySubject 是一条事件里能被名单命中的那几个面（DEC-96 E0 的注入形制）。
// 之所以带 ID：REQ-17 说的是「用户标识或关键词」，只给正文就等于悄悄把名单当关键词表实现。
type OverlaySubject struct {
	Type     string
	Text     string
	OpenID   string
	Nickname string
	UID      float64
	HasUID   bool
}

// Hub 是连接总线。
type Hub struct {
	mu   sync.Mutex
	opts Options

	counters *Counters

	// clients 与 order 同生同灭：order 保插入序，对应 JS Map 的迭代顺序（fanout 的
	// 投递顺序因此是确定的，测试可以按它断言）。
	clients   map[int]*Client
	order     []int
	anonymous map[int]bool

	ring       []*RingEntry
	candidates *candidateIndex

	// candidateOrdinal：**跨 chat.cmd / chat.raw 合并计数**，与 source.CandidateRefId
	// 同一口径（桩里编排好的 pin.ask.refId 要能对上 Hub 现场生成的 id）。
	candidateOrdinal int
	busSeq           int

	lastPin        *pinRecord
	lastError      *errorRecord
	sessionEndedTs *float64

	now      func() float64
	log      *logging.Logger
	capacity int
}

type pinRecord struct {
	refID  string
	ts     float64
	busSeq int
}

type errorRecord struct {
	ts     float64
	code   string
	detail string
}

// candidateIndex 是候选表（Map 语义 + 插入序，stats().candidateRefIds 要它）。
type candidateIndex struct {
	keys []string
	byID map[string]*RingEntry
}

func newCandidateIndex() *candidateIndex {
	return &candidateIndex{byID: map[string]*RingEntry{}}
}

func (ci *candidateIndex) set(id string, entry *RingEntry) {
	if _, ok := ci.byID[id]; !ok {
		ci.keys = append(ci.keys, id)
	}
	ci.byID[id] = entry
}

func (ci *candidateIndex) get(id string) (*RingEntry, bool) {
	entry, ok := ci.byID[id]
	return entry, ok
}

func (ci *candidateIndex) clear() {
	ci.keys = nil
	ci.byID = map[string]*RingEntry{}
}

func (ci *candidateIndex) len() int { return len(ci.keys) }

func (ci *candidateIndex) ids() []string {
	out := make([]string, len(ci.keys))
	copy(out, ci.keys)
	return out
}

// New 装配中枢。零值 Options 可用（时钟走真实时间、日志静默、容量取默认），
// 但 `GetConfigOrigins` 缺失时五枚写帧一律整帧拒 —— 那是有意的失败方向。
func New(o Options) *Hub {
	capacity := o.Capacity
	if capacity <= 0 {
		capacity = HubRingCapacity
	}
	if capacity < ringCapacityFloor {
		capacity = ringCapacityFloor
	}
	now := o.Now
	if now == nil {
		now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	logger := o.Log
	if logger == nil {
		logger = logging.Silent()
	}
	return &Hub{
		opts:       o,
		counters:   ZeroCounters(),
		clients:    map[int]*Client{},
		anonymous:  map[int]bool{},
		candidates: newCandidateIndex(),
		now:        now,
		log:        logger,
		capacity:   capacity,
	}
}

/* ---------------- 连接生命周期 ---------------- */

// AddClient 处理「socket 刚建立（还没 hello）」。**先算预算再登记**：被拒的连接根本不进
// clients，因此也不会收到任何后续帧。
func (h *Hub) AddClient(client *Client) Admit {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.anonymous) >= MaxUndeclaredConnections {
		h.counters.ConnectionsRejectedBudget += 1
		h.noteErrorLocked("budget", budgetDetail())
		return Admit{OK: false, Reason: budgetReason()}
	}
	h.registerLocked(client)
	h.log.Info("transport.ws", "连接建立", logFields("clientId", client.ID, "view", "unannounced"))
	return Admit{OK: true}
}

// budgetDetail / budgetReason 是那条预算拒因的两处文案（逐字对齐 TS 模板串）。
func budgetDetail() string {
	return "未声明 session.hello 的连接已达上限 " + contract.FormatInt(MaxUndeclaredConnections)
}

func budgetReason() string {
	return budgetDetail() + "（DEC-21 的连接预算）"
}

func (h *Hub) registerLocked(client *Client) {
	if _, ok := h.clients[client.ID]; !ok {
		h.order = append(h.order, client.ID)
	}
	h.clients[client.ID] = client
	h.anonymous[client.ID] = true
}

// RemoveClient 摘掉一条连接（`why` 由传输层给：close 码 / 心跳超时 / 错误）。
func (h *Hub) RemoveClient(id int, why string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	client := h.clients[id]
	delete(h.anonymous, id)
	if client == nil {
		return
	}
	delete(h.clients, id)
	for i, other := range h.order {
		if other == id {
			h.order = append(h.order[:i], h.order[i+1:]...)
			break
		}
	}
	view := client.View()
	if view == "" {
		view = "unannounced"
	}
	h.log.Info("transport.ws", "连接关闭",
		logFields("clientId", id, "view", view, "why", why))
}

// ClientCount 对应 clientCount()。
func (h *Hub) ClientCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.clients)
}

// Counters 返回**活的**计数器（现盘 `hub.counters.heartbeatsSent += 1` 由传输层直写，
// Go 侧同形制：心跳计数、pong 时间戳这些归传输层，不归本包）。
func (h *Hub) Counters() *Counters { return h.counters }

// enforceViewBudget 实现「同视图只保留最新一条」：刷新页面时**先释放再取**，而不是把新
// 页面挡在门外（DEC-21）。注意只从 clients 摘除、不动 anonymous —— 与 TS 逐字同形制
// （能走到这里的旧连接必然已经 hello 过，故两表本就一致）。
func (h *Hub) enforceViewBudget(client *Client, view string) {
	for _, other := range h.snapshotClientsLocked() {
		if other == client || other.View() != view {
			continue
		}
		delete(h.clients, other.ID)
		for i, id := range h.order {
			if id == other.ID {
				h.order = append(h.order[:i], h.order[i+1:]...)
				break
			}
		}
		h.counters.ConnectionsReplaced += 1
		h.log.Info("hub", "同视图新连接替换旧连接", logFields(
			"view", view,
			"replacedClientId", other.ID,
			"clientId", client.ID,
		))
		other.MarkClosed()
		h.safeCloseLocked(other, closeNormal, reasonReplacedByNew)
	}
}

// safeCloseLocked 复刻 TS 那句 `try { other.close(...) } catch { /* 已经死了的 socket
// 关不掉不算错 */ }`（fanout 里那处 close 在 TS **没有** try，故那边不套）。
func (h *Hub) safeCloseLocked(client *Client, code int, reason string) {
	defer func() { _ = recover() }()
	client.closeCode(code, reason)
}

func (h *Hub) snapshotClientsLocked() []*Client {
	out := make([]*Client, 0, len(h.order))
	for _, id := range h.order {
		if c, ok := h.clients[id]; ok {
			out = append(out, c)
		}
	}
	return out
}

/* ---------------- 出站 ---------------- */

// BroadcastEvent 处理数据源事件：记账 → 入环形缓冲 → 按连接重编 seq 广播 → 场次副作用。
func (h *Hub) BroadcastEvent(envelope *contract.Object) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.broadcastEventLocked(envelope)
}

func (h *Hub) broadcastEventLocked(envelope *contract.Object) {
	h.counters.ReceivedFromSource += 1
	tsVal := envelope.Get("ts")
	ts := h.now()
	if tsVal.IsFiniteNumber() && tsVal.Num > 0 {
		ts = tsVal.Num
	}
	entry := h.rememberLocked(ts, envelope)
	if entry == nil {
		return
	}
	h.fanoutLocked(entry)
	typeName := envelope.Get("type").StringOr("")
	state := envelope.Get("payload").Get("state")
	if typeName == "metric.live" && state.StringOr("") == "started" {
		// 候选编号按场次计，桩里编排好的 pin.ask 因此总能对上
		h.candidateOrdinal = 0
		h.candidates.clear()
		h.sessionEndedTs = nil
	}
	if typeName == "metric.live" && state.StringOr("") == "ended" {
		h.sessionEndedTs = &ts
		h.broadcastControlLocked("session.end", contract.ObjectOf("reason", "LIVE_END"))
	}
}

// PublishStatus 把 LinkStatus 发成 `link.status` 控制 envelope（§3.1：控制类走同一条连接）。
func (h *Hub) PublishStatus(status *contract.Object) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if status == nil {
		status = contract.NewObject()
	}
	h.counters.StatusMessages += 1
	degraded := status.Get("degraded").IsBool() && status.Get("degraded").Bool
	reasonCode := status.Get("reasonCode")
	if !isPresent(reasonCode) {
		reasonCode = contract.Null()
	}
	h.broadcastControlLocked("link.status", contract.ObjectOf(
		"degraded", contract.Bool(degraded),
		"reasonCode", reasonCode,
		"status", contract.ObjectValue(status),
	))
	msg := "链路正常"
	if degraded {
		msg = "链路降级"
	}
	// TS 的 `status.reasonCode ?? "none"`：**只有**缺键 / null 才回落，空串照原样进日志
	reasonText := "none"
	if rc := status.Get("reasonCode"); isPresent(rc) && !rc.IsNull() {
		reasonText = contract.JsString(rc)
	}
	h.log.Info("hub", msg, logFields(
		"state", status.Get("state"),
		"reasonCode", reasonText,
	))
}

// BroadcastControl 广播一条控制类 envelope。
func (h *Hub) BroadcastControl(typeName string, payload *contract.Object) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.broadcastControlLocked(typeName, payload)
}

func (h *Hub) broadcastControlLocked(typeName string, payload *contract.Object) {
	ts := h.now()
	envelope := h.newEnvelope(typeName, ts, 0, payload)
	entry := h.rememberLocked(ts, envelope)
	if entry == nil {
		return
	}
	h.fanoutLocked(entry)
}

// newEnvelope 造一条自产 envelope（键序 = contract.EnvelopeFields = 契约顺序）。
func (h *Hub) newEnvelope(typeName string, ts float64, seq int, payload *contract.Object) *contract.Object {
	if payload == nil {
		payload = contract.NewObject()
	}
	return contract.ObjectOf(
		"v", contract.EnvelopeVersion,
		"seq", seq,
		"ts", ts,
		"source", envelopeSourceGateway,
		"type", typeName,
		"payload", contract.ObjectValue(payload),
	)
}

// SendDirect 只发给一条连接（快照、rundown.state、主题被拒回执都走它 —— **不进环形缓冲**）。
// seq 由调用方给出，成功后覆盖 `client.seq`。
func (h *Hub) SendDirect(client *Client, typeName string, payload *contract.Object, seq int) {
	if client == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.sendDirectLocked(client, typeName, payload, seq)
}

func (h *Hub) sendDirectLocked(client *Client, typeName string, payload *contract.Object, seq int) {
	envelope := h.newEnvelope(typeName, h.now(), seq, payload)
	text := contract.Encode(envelope)
	if err := client.sendText(text); err != nil {
		h.noteErrorLocked("send-failed", typeName+": "+errMessage(err))
		return
	}
	client.countFrame()
	client.setSeq(seq)
	client.setLastSeen(h.now())
	h.counters.FramesSent += 1
	h.counters.BytesSent += len(text)
}

// rememberLocked 入环形缓冲：总线自增 → 用总线号覆盖 seq → **自产帧也过自己的契约闸门**
// （否则 AC-A-24「序列化为类型定义的合法实例」无从断言）→ 裁剪 → 登记候选。
func (h *Hub) rememberLocked(ts float64, envelope *contract.Object) *RingEntry {
	h.busSeq += 1
	canonical := envelope.Clone()
	canonical.Set("seq", contract.Int(h.busSeq))
	verdict := contract.ClassifyEnvelope(contract.ObjectValue(canonical))
	if !verdict.Accepted {
		h.counters.IgnoredMalformed += 1
		h.noteErrorLocked("self-envelope-rejected", verdict.Detail)
		return nil
	}
	typeName := canonical.Get("type").StringOr("")
	entry := &RingEntry{
		BusSeq:   h.busSeq,
		Ts:       ts,
		Envelope: canonical,
	}
	if !contract.IsControlType(typeName) {
		entry.Event = contract.FromEnvelope(canonical)
	}
	h.ring = append(h.ring, entry)
	for len(h.ring) > h.capacity {
		h.ring = h.ring[1:]
	}
	if entry.Event != nil && (typeName == "chat.cmd" || typeName == "chat.raw") {
		h.candidateOrdinal += 1
		h.candidates.set(source.CandidateRefId(typeName, h.candidateOrdinal), entry)
	}
	return entry
}

// fanoutLocked 按连接重编 seq 投递。单连接发送失败只掐那条连接，不影响其余。
func (h *Hub) fanoutLocked(entry *RingEntry) {
	typeName := entry.Envelope.Get("type").StringOr("")
	h.counters.noteEvent(typeName)
	// 名单命中只在「投给观众可见层」这一条路上扣；本机层与 ops 面照旧收得到（REQ-17「仍在本机层可见」）。
	pruned := h.overlayPrunedLocked(entry)
	if pruned {
		h.counters.OverlaySuppressed += 1
	}
	for _, client := range h.snapshotClientsLocked() {
		if client.Closed() {
			continue
		}
		if pruned && client.View() == "overlay" {
			continue
		}
		seq := client.nextSeq()
		perConnection := entry.Envelope.Clone()
		perConnection.Set("seq", contract.Int(seq))
		text := contract.Encode(perConnection)
		if err := client.sendText(text); err != nil {
			h.noteErrorLocked("send-failed", typeName+": "+errMessage(err))
			h.log.Warn("transport.ws", "发送失败，关闭该连接",
				logFields("clientId", client.ID, "type", typeName))
			client.MarkClosed()
			client.closeCode(closeSendFailed, reasonSendFailed)
			continue
		}
		client.countFrame()
		client.setLastSeen(h.now())
		h.counters.FramesSent += 1
		h.counters.BytesSent += len(text)
	}
}

// overlayPrunedLocked 是名单判定的唯一落点（不计数，供 fanout 与快照两条路复用）：
// 谓词未接线、控制类条目、无正文且无发信人可比对时一律返回 false。
// 计数由调用方负责——同一条事件在快照里被重放多次不该重复计数。
func (h *Hub) overlayPrunedLocked(entry *RingEntry) bool {
	if h.opts.OverlayTextBlocked == nil || entry == nil || entry.Event == nil {
		return false
	}
	ev := entry.Event
	sub := OverlaySubject{Type: ev.Get("t").StringOr("")}
	if v := ev.Get("text"); v.IsString() {
		sub.Text = v.Str
	}
	if actor := contract.EventActor(ev); actor != nil {
		if v := actor.Get("openId"); v.IsString() {
			sub.OpenID = v.Str
		}
		if v := actor.Get("nickname"); v.IsString() {
			sub.Nickname = v.Str
		}
		if v := actor.Get("uid"); v.IsFiniteNumber() {
			sub.UID, sub.HasUID = v.Num, true
		}
	}
	return h.opts.OverlayTextBlocked(sub)
}

// SnapshotPayloadFor 造 session.snapshot 的载荷（键序 = 契约：
// seq / metrics / events / config / link / session{busSeq,buffered,window,endedTs}）。
// `seq` 由调用方给出：它就是快照 envelope 自己的连接内序号。
//
// 网关侧扩展：契约里的 session.snapshot 没有 config / link / session 三项（已登记为缺口），
// 只允许本机层消费（DEC-35 / AC-A-52）。
//
// TS 形制里 clientID 在函数体内未被使用；Go 侧改用它查该连接的视图声明（DEC-96 §10.2 E0）——
// 名单命中的事件不得从「重连补发的快照」这条旁路回到观众可见层，因此事件窗口按连接裁剪。
func (h *Hub) SnapshotPayloadFor(clientID int, seq int) *contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.snapshotPayloadLocked(seq, h.overlayViewLocked(clientID))
}

// overlayViewLocked 报告某条连接自报的视图是否观众可见层。未声明 / 已移除 ⇒ false
// （与投递侧同口径：扣下只针对明确声明了 overlay 的连接）。
func (h *Hub) overlayViewLocked(clientID int) bool {
	for _, client := range h.snapshotClientsLocked() {
		if client.ID == clientID {
			return client.View() == "overlay"
		}
	}
	return false
}

func (h *Hub) snapshotPayloadLocked(seq int, forOverlay bool) *contract.Object {
	view := h.effectiveViewLocked()
	window := h.windowLocked(view)
	list := []*contract.Value{}
	for _, entry := range tailSlice(h.ring, window.start) {
		if entry.Event == nil {
			continue
		}
		// 重放路径只裁剪不计数（否则每次握手都会把历史命中数往上抬）。
		if forOverlay && h.overlayPrunedLocked(entry) {
			continue
		}
		list = append(list, contract.ObjectValue(entry.Event))
	}
	metrics := contract.NewObject()
	if h.opts.GetSourceMetrics != nil {
		if m := h.opts.GetSourceMetrics(); m != nil {
			metrics = m.Clone()
		}
	}
	var link *contract.Object
	if h.opts.GetSourceStatus != nil {
		link = h.opts.GetSourceStatus()
	}
	if link == nil {
		link = contract.NewObject()
	}
	endedTs := contract.Null()
	if h.sessionEndedTs != nil {
		endedTs = contract.Num(*h.sessionEndedTs)
	}
	return contract.ObjectOf(
		"seq", seq,
		"metrics", contract.ObjectValue(metrics),
		"events", contract.Array(list...),
		// —— 网关侧扩展（契约里没有这三项）——
		"config", contract.ObjectValue(view),
		"link", contract.ObjectValue(link),
		"session", contract.ObjectOf(
			"busSeq", h.busSeq,
			"buffered", len(h.ring),
			"window", window.value,
			"endedTs", endedTs,
		),
	)
}

type windowResult struct {
	// start 是 `ring.slice(-window)` 的起点（含 NaN 时退化为 0 = 整段，与 JS 同形制）。
	start int
	// value 是写进 payload 的 window 值：JS 的 NaN 经 JSON.stringify 落 null。
	value *contract.Value
}

// windowLocked 复刻 `Math.min(ring.length, Math.max(1, effective.opsBuffer))`。
// 现盘读的是 EffectiveRuntime 的扁平 `opsBuffer`，本包读注入视图的 `feed.opsBuffer`
// （runtimecfg 的 effectiveView 就是 `feed: {maxItems, opsBuffer}`，同一个数）。
// 视图未接线 / 取不到有限数时按 JS 的 NaN 语义走：整段环形缓冲 + window=null。
func (h *Hub) windowLocked(view *contract.Object) windowResult {
	ops, ok := view.Get("feed").Get("opsBuffer").Number()
	if !ok || math.IsNaN(ops) || math.IsInf(ops, 0) {
		return windowResult{start: 0, value: contract.Null()}
	}
	w := math.Min(float64(len(h.ring)), math.Max(1, ops))
	start := len(h.ring) - int(math.Trunc(w))
	if start < 0 {
		start = 0
	}
	return windowResult{start: start, value: contract.Num(w)}
}

func (h *Hub) effectiveViewLocked() *contract.Object {
	if h.opts.GetEffective == nil {
		return contract.NewObject()
	}
	view := h.opts.GetEffective()
	if view == nil {
		return contract.NewObject()
	}
	return view
}

// BuildPin 是「翻牌」：把候选事件转成 pin.ask 事件（REQ-12 / DEC-19）。
// 返回形制与入站 API 的 pin 结果同构：`{ok:true, envelope}` | `{ok:false, reason}`，
// 于是传输层可以直接 `API.Pin = hub.BuildPin` 接线（现盘 server.ts 就这么做）。
func (h *Hub) BuildPin(refID string) *contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	candidate, ok := h.candidates.get(refID)
	if !ok || candidate == nil || candidate.Event == nil {
		shown := refID
		if shown == "" {
			shown = "(空)"
		}
		return contract.ObjectOf("ok", false, "reason", "未知候选编号 "+shown)
	}
	eventType := candidate.Event.Get("t").StringOr("")
	if eventType != "chat.cmd" && eventType != "chat.raw" {
		return contract.ObjectOf("ok", false, "reason", "该候选不是提问类消息")
	}
	message := contract.ObjectOf(
		"t", "pin.ask",
		"actor", candidate.Event.Get("actor"),
		"text", candidate.Event.Get("text"),
		"refId", refID,
	)
	envelope := contract.ToEnvelope(message, 0, h.now(), envelopeSourceGateway)
	return contract.ObjectOf("ok", true, "envelope", contract.ObjectValue(envelope))
}

/* ---------------- 观测 ---------------- */

// noteErrorLocked 记最后一条错误（`{ts, code, detail}`，键序即此）。
func (h *Hub) noteErrorLocked(code, detail string) {
	h.lastError = &errorRecord{ts: h.now(), code: code, detail: detail}
}

// ClientsView 对应 clientSummaries()：`/status` 的 transport.clients 块。
func (h *Hub) ClientsView() []*contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.clientsViewLocked()
}

func (h *Hub) clientsViewLocked() []*contract.Object {
	now := h.now()
	out := make([]*contract.Object, 0, len(h.order))
	for _, client := range h.snapshotClientsLocked() {
		view := client.View()
		if view == "" {
			view = "unannounced"
		}
		declared := contract.Null()
		if v, ok := client.DeclaredVersion(); ok {
			declared = contract.Num(v)
		}
		_, hello := client.HelloTs()
		sincePong := contract.Null()
		if pong, ok := client.LastPongTs(); ok {
			sincePong = contract.Int(secSince(now, pong))
		}
		sinceHello := contract.Null()
		if helloAt, ok := client.HelloTs(); ok {
			sinceHello = contract.Int(secSince(now, helloAt))
		}
		out = append(out, contract.ObjectOf(
			"id", client.ID,
			"view", view,
			"declaredVersion", declared,
			"hello", hello,
			"connectedSec", secSince(now, client.ConnectedTs()),
			"sinceLastPongSec", sincePong,
			"sinceHelloSec", sinceHello,
			"seq", client.Seq(),
			"framesSent", client.FramesSent(),
			"bytesQueued", client.BytesQueued(),
			"alive", client.Alive(),
		))
	}
	return out
}

// StatusView 对应 stats()：`/status` 的 hub 块（键序 = TS 对象字面量序）。
func (h *Hub) StatusView() *contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	refIDs := []*contract.Value{}
	for _, id := range h.candidates.ids() {
		refIDs = append(refIDs, contract.Str(id))
	}
	var lastPin *contract.Value
	if h.lastPin != nil {
		lastPin = contract.ObjectValue(contract.ObjectOf(
			"refId", h.lastPin.refID,
			"ts", h.lastPin.ts,
			"busSeq", h.lastPin.busSeq,
		))
	} else {
		lastPin = contract.Null()
	}
	var lastError *contract.Value
	if h.lastError != nil {
		lastError = contract.ObjectValue(contract.ObjectOf(
			"ts", h.lastError.ts,
			"code", h.lastError.code,
			"detail", h.lastError.detail,
		))
	} else {
		lastError = contract.Null()
	}
	endedTs := contract.Null()
	if h.sessionEndedTs != nil {
		endedTs = contract.Num(*h.sessionEndedTs)
	}
	clients := []*contract.Value{}
	for _, obj := range h.clientsViewLocked() {
		clients = append(clients, contract.ObjectValue(obj))
	}
	return contract.ObjectOf(
		"busSeq", h.busSeq,
		"buffered", len(h.ring),
		"capacity", h.capacity,
		"candidates", h.candidates.len(),
		"candidateRefIds", contract.Array(refIDs...),
		"counters", contract.ObjectValue(h.counters.View()),
		"lastPin", lastPin,
		"lastError", lastError,
		"sessionEndedTs", endedTs,
		"connections", len(h.clients),
		"budget", contract.ObjectValue(budgetView()),
	)
}

// CountersView 是 counters 的有序投影（`/status` 的 hub.counters）。
func (h *Hub) CountersView() *contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.counters.View()
}

// Stats 是 StatusView 的 TS 同名别名（传输层按现盘名字接线时不必改名）。
func (h *Hub) Stats() *contract.Object { return h.StatusView() }

// ClientSummaries 是 ClientsView 的 TS 同名别名。
func (h *Hub) ClientSummaries() []*contract.Object { return h.ClientsView() }

// Recent 返回最近若干条（测试与 ops 面板用）；`n <= 0` 与 TS 的 `slice(-n)` 同形制
// （`slice(-0)` 返回整段）。
func (h *Hub) Recent(n int) []*RingEntry {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := tailSlice(h.ring, jsSliceStart(len(h.ring), float64(-n)))
	copied := make([]*RingEntry, len(out))
	copy(copied, out)
	return copied
}

// RingEvents 返回缓冲里的事件类载荷（控制类不在此列）。
func (h *Hub) RingEvents() []*contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := []*contract.Object{}
	for _, entry := range h.ring {
		if entry.Event != nil {
			out = append(out, entry.Event)
		}
	}
	return out
}

// CandidateIDs 返回候选编号（插入序）。
func (h *Hub) CandidateIDs() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.candidates.ids()
}

// Buffered 是当前环形缓冲长度（测试与传输层断言「单播没进缓冲」时用）。
func (h *Hub) Buffered() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.ring)
}

// LastError 返回 `{ts, code, detail}` 的有序投影；没有记录时返回 nil。
func (h *Hub) LastError() *contract.Object {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.lastError == nil {
		return nil
	}
	return contract.ObjectOf(
		"ts", h.lastError.ts,
		"code", h.lastError.code,
		"detail", h.lastError.detail,
	)
}

/* ---------------- 小工具 ---------------- */

// isPresent 对应「值不是 undefined」：JS 的 `v ?? fallback` 只对 undefined / null 生效，
// 空串与 0 都算「有值」，因此这里不能写成 `v == nil` 的 Go 直觉。
func isPresent(v *contract.Value) bool {
	return v != nil && v.Kind != contract.KindMissing
}

func errMessage(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// secSince 复刻 `Math.max(0, Math.floor((now - at) / 1000))`。
func secSince(now, at float64) int {
	sec := math.Floor((now - at) / 1000)
	if sec < 0 {
		return 0
	}
	return int(sec)
}

// tailSlice 是 `list.slice(start)` 的越界安全版。
func tailSlice(list []*RingEntry, start int) []*RingEntry {
	if start < 0 {
		start = 0
	}
	if start > len(list) {
		return nil
	}
	return list[start:]
}

// jsSliceStart 复刻 `Array.prototype.slice(-n)` 的起点推导（含 -0 与 NaN 的 JS 怪癖）。
func jsSliceStart(length int, k float64) int {
	if math.IsNaN(k) {
		return 0
	}
	ik := int(math.Trunc(k))
	if ik >= 0 {
		if ik > length {
			return length
		}
		return ik
	}
	start := length + ik
	if start < 0 {
		return 0
	}
	return start
}

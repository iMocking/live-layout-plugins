// 中枢行为对齐（承接退役前的 test/gateway-hub.test.mjs 的判据面，DEC-89 已删；
// REQ-24 / REQ-25 / DEC-21 / DEC-51）
//
// 每条「忽略」都断言三件事（退役前那份 TS 文件头的纪律，判据不空转）：
//
//	① 该项没进环形缓冲、没发给任何连接；② 状态里有对应计数；③ 连接照旧可用。
package hub

import (
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// seq 在连接上：两条连接各自从 1 开始单调递增，互不影响（§3.1 / 规格 §4.2）。
func TestSeqIsPerConnection(t *testing.T) {
	fx := newFixture(t)
	a := fx.add(1, "")
	b := fx.add(2, "")

	fx.chat("第一条")
	fx.chat("第二条")
	fx.chat("第三条")

	for _, id := range []int{1, 2} {
		got := fx.senders[id].seqs()
		want := []int{1, 2, 3}
		if len(got) != len(want) {
			t.Fatalf("连接 %d 帧数 = %d, want %d", id, len(got), len(want))
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("连接 %d 第 %d 帧 seq = %d, want %d", id, i+1, got[i], want[i])
			}
		}
	}

	// 同一事实喂两个视图（REQ-25）：除 seq 外整帧逐字相同
	left := fx.senders[1].framesSnapshot()
	right := fx.senders[2].framesSnapshot()
	for i := range left {
		if frameWithoutSeq(left[i]) != frameWithoutSeq(right[i]) {
			t.Fatalf("第 %d 帧内容按连接分叉了:\n%s\n%s", i+1,
				frameWithoutSeq(left[i]), frameWithoutSeq(right[i]))
		}
	}
	if got := left[0].Get("payload").Obj.Get("text").Str; got != "第一条" {
		t.Fatalf("首帧文本 = %q", got)
	}
	if a.Seq() != 3 || b.Seq() != 3 {
		t.Fatalf("连接内 seq 未对齐: a=%d b=%d", a.Seq(), b.Seq())
	}
	if got := fx.hub.CountersView().Get("framesSent").Num; got != 6 {
		t.Fatalf("framesSent = %v, want 6", got)
	}
	if got := fx.hub.CountersView().Get("bytesSent").Num; got <= 0 {
		t.Fatalf("bytesSent = %v, want > 0", got)
	}
}

// session.hello 之后立刻补快照，且 payload.seq === 该 envelope 自己的 seq；
// 下一条实时帧的 seq 恰为 snapshot.seq + 1（REQ-25 的客户端断言）。
func TestHelloSnapshotAligns(t *testing.T) {
	fx := newFixture(t)
	fx.chat("先有一条事件")
	fx.chat("再有第二条")

	client := fx.add(9, "")
	outcome := fx.hello(9, "overlay", nil)
	if outcome.Kind != OutcomeSnapshotSent {
		t.Fatalf("握手结局 = %q, want %q", outcome.Kind, OutcomeSnapshotSent)
	}
	sender := fx.senders[9]
	snapshot := sender.last("session.snapshot")
	if snapshot == nil {
		t.Fatalf("握手没有补发快照，收到的是 %v", sender.types())
	}
	if snapshot.Get("seq").Num != float64(outcome.Seq) {
		t.Fatalf("envelope.seq = %v, outcome.Seq = %d", snapshot.Get("seq").Num, outcome.Seq)
	}
	payload := snapshot.Get("payload").Obj
	if payload.Get("seq").Num != snapshot.Get("seq").Num {
		t.Fatalf("payload.seq = %v != envelope.seq = %v", payload.Get("seq").Num, snapshot.Get("seq").Num)
	}
	wantKeys(t, payload, "seq,metrics,events,config,link,session")
	wantKeys(t, payload.Get("session").Obj, "busSeq,buffered,window,endedTs")
	if got := payload.Get("session").Obj.Get("busSeq").Num; got != 2 {
		t.Fatalf("session.busSeq = %v, want 2（总线只数过那两条事件）", got)
	}
	if payload.Get("metrics").Obj.Get("likeTotal").Num != 7 {
		t.Fatal("snapshot.metrics 不是注入源的读数")
	}
	if payload.Get("link").Obj.Get("state").Str != "connected" {
		t.Fatal("snapshot.link 不是注入状态的读数")
	}
	if got := keysOf(payload.Get("config").Obj); got != keysOf(effectiveViewFixture(200)) {
		t.Fatalf("snapshot.config 未按注入视图的键序上线: %s", got)
	}
	if !payload.Get("session").Obj.Get("endedTs").IsNull() {
		t.Fatal("未下播时 session.endedTs 该是 null")
	}
	// 快照里的事件 = 环形缓冲尾部（控制类不进 events）
	events := payload.Get("events").Arr
	if len(events) != 2 || events[0].Obj.Get("t").Str != "chat.cmd" {
		t.Fatalf("snapshot.events = %d 条，want 2 条事件类", len(events))
	}
	// 事件是 `{t, ...payload}` 的原始形态（键序 t 在前）
	wantKeys(t, events[0].Obj, "t,actor,text")

	// 下一条实时帧紧接其后
	fx.chat("第三条")
	frames := sender.framesSnapshot()
	last := frames[len(frames)-1]
	if last.Get("type").Str != "chat.cmd" {
		t.Fatalf("最后一帧是 %s, want chat.cmd", last.Get("type").Str)
	}
	if last.Get("seq").Num != snapshot.Get("seq").Num+1 {
		t.Fatalf("重连对齐失败：下一条 seq = %v, want %v", last.Get("seq").Num, snapshot.Get("seq").Num+1)
	}
	if client.View() != "overlay" || !client.HasView() {
		t.Fatalf("视图未落到连接上: %q", client.View())
	}
	if _, ok := client.HelloTs(); !ok {
		t.Fatal("helloTs 未记录")
	}
	if got := fx.hub.CountersView().Get("helloMissing").Num; got != 0 {
		t.Fatal("正常握手不该计 helloMissing")
	}
}

// 环形缓冲裁剪：默认 500、构造下限 20、Capacity 覆盖生效；总线号不因裁剪回退。
func TestRingCapacityTrimAndFloor(t *testing.T) {
	fx := newFixtureWith(t, Options{Capacity: 25})
	fx.add(1, "")
	for i := 0; i < 30; i++ {
		fx.chat("事件")
	}
	stats := fx.hub.StatusView()
	wantKeys(t, stats, "busSeq,buffered,capacity,candidates,candidateRefIds,counters,"+
		"lastPin,lastError,sessionEndedTs,connections,budget")
	if stats.Get("buffered").Num != 25 || stats.Get("capacity").Num != 25 {
		t.Fatalf("buffered/capacity = %v/%v, want 25/25",
			stats.Get("buffered").Num, stats.Get("capacity").Num)
	}
	if stats.Get("busSeq").Num != 30 {
		t.Fatalf("busSeq = %v, want 30（裁剪不动总线序号）", stats.Get("busSeq").Num)
	}
	if len(fx.hub.Recent(5)) != 5 || len(fx.hub.Recent(1000)) != 25 {
		t.Fatal("Recent 的尾部窗口不对")
	}
	// slice(-0) 在 JS 里等于 slice(0)：整段
	if len(fx.hub.Recent(0)) != 25 {
		t.Fatalf("Recent(0) = %d 条, want 25（JS slice(-0) 的怪癖）", len(fx.hub.Recent(0)))
	}

	floor := New(Options{Capacity: 5, Now: func() float64 { return testNow }})
	if got := floor.StatusView().Get("capacity").Num; got != ringCapacityFloor {
		t.Fatalf("capacity = %v, want 下限 %d", got, ringCapacityFloor)
	}
	def := New(Options{})
	if got := def.StatusView().Get("capacity").Num; got != HubRingCapacity {
		t.Fatalf("默认 capacity = %v, want %d", got, HubRingCapacity)
	}
}

// 候选编号跨 chat.cmd / chat.raw **合并计数**，且桩编排好的 refId 能翻牌（T-2.5 同口径）。
func TestCandidatesMergeAcrossCmdRaw(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "") // 让 pin.ask 有广播对象
	fx.startSession()
	fx.hub.BroadcastEvent(sourceFrame(chatCmdMessage("提问一", "stub-openid-1"), "stub"))
	fx.hub.BroadcastEvent(sourceFrame(chatRawMessage("闲聊一", "stub-openid-2"), "stub"))
	fx.hub.BroadcastEvent(sourceFrame(chatCmdMessage("提问二", "stub-openid-3"), "stub"))

	// 编号跨两类**合并计数**（这正是分开数会翻车的地方）：cmd 数到 1、raw 数到 2、cmd 数到 3
	want := []string{"ask-cmd-1", "ask-raw-2", "ask-cmd-3"}
	got := fx.hub.CandidateIDs()
	if len(got) != len(want) {
		t.Fatalf("candidateIds = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("候选顺序 = %v, want %v", got, want)
		}
	}
	idsVal := fx.hub.StatusView().Get("candidateRefIds").Arr
	if len(idsVal) != 3 || idsVal[1].Str != "ask-raw-2" {
		t.Fatalf("stats.candidateRefIds 与 CandidateIDs 不同源: %s", contract.Encode(idsVal))
	}

	// 跨类编号也能翻牌
	pin := fx.hub.BuildPin("ask-raw-2")
	if !pin.Get("ok").Bool {
		t.Fatalf("ask-raw-2 翻牌失败: %s", contract.Encode(pin))
	}
	envelope := pin.Get("envelope").Obj
	if envelope.Get("type").Str != "pin.ask" || envelope.Get("source").Str != "gateway" {
		t.Fatalf("翻牌 envelope 形制不对: %s", contract.Encode(envelope))
	}
	wantKeys(t, envelope, "v,seq,ts,source,type,payload")
	// toEnvelope 把 t 抬到 type ⇒ payload 里没有 t（契约的回环不变量）
	wantKeys(t, envelope.Get("payload").Obj, "actor,text,refId")
	if envelope.Get("payload").Obj.Get("refId").Str != "ask-raw-2" {
		t.Fatal("pin.ask 载荷的 refId 与请求不符")
	}

	unknown := fx.hub.BuildPin("ask-cmd-9")
	if unknown.Get("ok").Bool || unknown.Get("reason").Str != "未知候选编号 ask-cmd-9" {
		t.Fatalf("未知候选的拒因不对: %s", contract.Encode(unknown))
	}
	if empty := fx.hub.BuildPin(""); empty.Get("reason").Str != "未知候选编号 (空)" {
		t.Fatalf("空编号的拒因不对: %s", contract.Encode(empty))
	}

	// 上行 action.pin：成功走 broadcastEvent（进环、广播给所有连接）
	outcome := fx.send(1, "action.pin", contract.ObjectOf("refId", "ask-cmd-3"))
	if outcome.Kind != OutcomePin || !outcome.OK {
		t.Fatalf("pin 结局 = %+v", outcome)
	}
	counters := fx.hub.CountersView()
	if counters.Get("pinsApplied").Num != 1 {
		t.Fatalf("pinsApplied = %v", counters.Get("pinsApplied").Num)
	}
	if fx.senders[1].countOf("pin.ask") != 1 {
		t.Fatalf("pin.ask 没广播回连接: %v", fx.senders[1].types())
	}
	lastPin := fx.hub.StatusView().Get("lastPin").Obj
	wantKeys(t, lastPin, "refId,ts,busSeq")
	if lastPin.Get("refId").Str != "ask-cmd-3" {
		t.Fatalf("stats.lastPin = %s, want ask-cmd-3", contract.Encode(lastPin))
	}
	// lastPin.busSeq 记的是**翻牌帧入环之前**的总线号（TS 先记再 broadcastEvent）
	if lastPin.Get("busSeq").Num+1 != fx.hub.StatusView().Get("busSeq").Num {
		t.Fatalf("lastPin.busSeq = %v, stats.busSeq = %v",
			lastPin.Get("busSeq").Num, fx.hub.StatusView().Get("busSeq").Num)
	}
	// 翻牌帧走该连接自己的序号，且它就是 fanout 后的连接内末号
	pinFrame := fx.senders[1].last("pin.ask")
	if pinFrame.Get("seq").Num != float64(fx.clients[1].Seq()) || fx.clients[1].Seq() < 5 {
		t.Fatalf("pin.ask 没占连接内序号: %v / client.seq = %d",
			pinFrame.Get("seq").Num, fx.clients[1].Seq())
	}

	fx.send(1, "action.pin", contract.ObjectOf("refId", "ask-cmd-97"))
	if fx.hub.CountersView().Get("pinsUnknownRef").Num != 1 {
		t.Fatal("未知候选该计 pinsUnknownRef")
	}
	if err := fx.hub.LastError(); err == nil || err.Get("code").Str != "pin-unknown-ref" {
		t.Fatalf("lastError = %s, want pin-unknown-ref", contract.Encode(err))
	}

	// 新的一开场：候选按场次清零（桩编排因此总能对上）
	fx.startSession()
	if len(fx.hub.CandidateIDs()) != 0 {
		t.Fatal("开场没清候选表")
	}
	if fx.hub.CountersView().Get("pinsApplied").Num != 1 {
		t.Fatal("开场重置不该动计数器")
	}
}

// **硬判据**：rundown.state 只单播给发起的那条 ops 连接，绝不进环形缓冲、绝不广播。
func TestRundownStateIsUnicastOnly(t *testing.T) {
	fx := newFixture(t)
	fx.api.rundownDocFn = func() *contract.Object {
		return contract.ObjectOf("ok", true, "doc", rundownDoc(3, 4))
	}
	overlay := fx.add(1, "")
	ops := fx.add(2, "")
	fx.chat("先攒一条进环")
	bufferedBefore := fx.hub.Buffered()

	if out := fx.hello(1, "overlay", nil); out.Kind != OutcomeSnapshotSent {
		t.Fatalf("overlay 握手结局 = %+v", out)
	}
	if out := fx.hello(2, "ops", nil); out.Kind != OutcomeSnapshotSent {
		t.Fatalf("ops 握手结局 = %+v", out)
	}

	if fx.senders[2].countOf("rundown.state") != 1 {
		t.Fatalf("ops 没拿到 rundown.state: %v", fx.senders[2].types())
	}
	if fx.senders[1].countOf("rundown.state") != 0 {
		t.Fatalf("overlay 竟然收到了清单文本: %v", fx.senders[1].types())
	}
	if got := fx.hub.CountersView().Get("rundownStatesSent").Num; got != 1 {
		t.Fatalf("rundownStatesSent = %v, want 1（只有 ops 那一条）", got)
	}
	// 不进环形缓冲：长度与内容都不变
	if fx.hub.Buffered() != bufferedBefore {
		t.Fatalf("环形缓冲被单播帧撑大了: %d -> %d", bufferedBefore, fx.hub.Buffered())
	}
	for _, entry := range fx.hub.Recent(100) {
		if entry.Envelope.Get("type").Str == "rundown.state" {
			t.Fatal("rundown.state 进了环形缓冲")
		}
	}
	// 载荷键序 {rev, items, savedTs}（与落盘文档的 {rev, savedTs, items} 不同序）
	state := fx.senders[2].last("rundown.state")
	wantKeys(t, state.Get("payload").Obj, "rev,items,savedTs")
	if state.Get("payload").Obj.Get("rev").Num != 3 {
		t.Fatal("rundown.state.rev 不对")
	}
	// 单播帧占该连接的序号，且两条连接的序号互不相干
	// （先攒的那条广播已各占 1 号：快照 2 号、清单单播 3 号）
	if state.Get("seq").Num != 3 || ops.Seq() != 3 {
		t.Fatalf("单播帧序号 = %v, client.seq = %d", state.Get("seq").Num, ops.Seq())
	}
	if overlay.Seq() != 2 || state.Get("seq").Num == float64(overlay.Seq()) {
		t.Fatalf("overlay 序号 = %d，不该与 ops 混用", overlay.Seq())
	}
	// 快照里也没有清单帧（同一条硬判据的另一个面）
	snapshotFirst := fx.senders[1].last("session.snapshot")
	if snapshotFirst.Get("seq").Num != 2 {
		t.Fatalf("overlay 快照序号 = %v, want 2", snapshotFirst.Get("seq").Num)
	}
	for _, ev := range snapshotFirst.Get("payload").Obj.Get("events").Arr {
		if ev.Get("t").Str == "rundown.state" {
			t.Fatal("overlay 快照事件列里混进了清单")
		}
	}

	// 后来接入的连接也不能从快照里翻出清单文本
	fx.add(3, "")
	fx.hello(3, "overlay", nil)
	if fx.senders[3].countOf("rundown.state") != 0 {
		t.Fatal("新连接收到了清单")
	}
	snapshot := fx.senders[3].last("session.snapshot")
	if got := len(snapshot.Get("payload").Obj.Get("events").Arr); got != 1 {
		t.Fatalf("新连接快照事件数 = %d, want 1", got)
	}

	// 保存成功后同样只单播给发起方，并且 +1 的是 rundownSaved
	fx.api.saveRundownFn = func(rev, items *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", true, "doc", rundownDoc(4, 5))
	}
	fx.chat("再攒一条")
	outcome := fx.send(2, "rundown.save", contract.ObjectOf("rev", 3, "items", contract.Array()))
	if !outcome.OK {
		t.Fatalf("保存结局 = %+v", outcome)
	}
	counters := fx.hub.CountersView()
	if counters.Get("rundownSaved").Num != 1 {
		t.Fatalf("rundownSaved = %v", counters.Get("rundownSaved").Num)
	}
	if counters.Get("rundownStatesSent").Num != 2 {
		t.Fatalf("rundownStatesSent = %v, want 2", counters.Get("rundownStatesSent").Num)
	}
	if fx.senders[1].countOf("rundown.state") != 0 || fx.senders[3].countOf("rundown.state") != 0 {
		t.Fatal("保存后的权威状态泄漏给了别的连接")
	}
	if fx.senders[2].countOf("rundown.state") != 2 {
		t.Fatal("保存方没收到回推状态")
	}
	// 被 rev 冲突拒时也要回一份在盘状态（唯一收敛通道），且 reasonCode 落在末键
	fx.api.saveRundownFn = func(rev, items *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "doc", rundownDoc(4, 5),
			"reasonCode", "rev-conflict", "detail", "在盘修订号已变")
	}
	conflict := fx.send(2, "rundown.save", contract.ObjectOf("rev", 1, "items", contract.Array()))
	if conflict.OK || conflict.ReasonCode != "rev-conflict" {
		t.Fatalf("rev 冲突结局 = %+v", conflict)
	}
	conflictFrame := fx.senders[2].last("rundown.state")
	wantKeys(t, conflictFrame.Get("payload").Obj, "rev,items,savedTs,reasonCode")
	if fx.hub.CountersView().Get("rundownRejected").Num != 1 {
		t.Fatal("rundownRejected 未计数")
	}
	if err := fx.hub.LastError(); err.Get("code").Str != "rundown-rev-conflict" ||
		err.Get("detail").Str != "在盘修订号已变" {
		t.Fatalf("lastError = %s", contract.Encode(err))
	}
	if fx.hub.Buffered() != bufferedBefore+1 {
		t.Fatalf("清单相关的帧进了环形缓冲: %d", fx.hub.Buffered())
	}
}

// 同视图预算：**先释放再取**，旧连接被 1000 替换掉而不是新页面被拒（DEC-21）。
func TestViewBudgetReplaceThenAdmit(t *testing.T) {
	fx := newFixture(t)
	old := fx.add(1, "")
	fx.hello(1, "ops", nil)
	fx.add(2, "")
	fx.hello(2, "ops", nil)

	if got := fx.hub.CountersView().Get("connectionsReplaced").Num; got != 1 {
		t.Fatalf("connectionsReplaced = %v, want 1", got)
	}
	if !old.Closed() {
		t.Fatal("旧连接未被标记关闭")
	}
	closes := fx.senders[1].closeCalls()
	if len(closes) != 1 || closes[0].code != closeNormal || closes[0].reason != reasonReplacedByNew {
		t.Fatalf("旧连接的关闭不对: %+v", closes)
	}
	if fx.hub.ClientCount() != 1 {
		t.Fatalf("clients 仍有 %d 条", fx.hub.ClientCount())
	}
	fx.chat("替换之后的一条")
	if fx.senders[1].countOf("chat.cmd") != 0 {
		t.Fatal("被替换的旧连接还在收广播")
	}
	if fx.senders[2].countOf("chat.cmd") != 1 {
		t.Fatal("新连接没收到广播")
	}
	// 未声明预算与视图预算互不相干：两条已声明视图的连接不占预算 ⇒ 还能再接两条探针
	fx.add(3, "")
	fx.add(4, "")
	if rejected := fx.tryAdd(5, ""); rejected.OK {
		t.Fatal("第三条未声明探针居然进了")
	}
	if fx.hub.CountersView().Get("connectionsRejectedBudget").Num != 1 {
		t.Fatal("已声明视图的连接不该占未声明预算（拒了 1 条才算住对）")
	}
	// 腾出预算后再接不同视图：视图之间互不替换
	fx.hello(3, "preview", nil)
	fx.add(5, "")
	fx.hello(5, "overlay", nil)
	if fx.hub.CountersView().Get("connectionsReplaced").Num != 1 {
		t.Fatal("跨视图握手不该触发替换")
	}
	if fx.hub.ClientCount() != 4 {
		t.Fatalf("clients = %d, want 4", fx.hub.ClientCount())
	}
}

// 未声明预算：拒的是第三根探针，拒因逐字对齐，预算内的两条照旧保留。
func TestBudgetRejectionVerbatim(t *testing.T) {
	fx := newFixture(t)
	if !fx.tryAdd(1, "").OK {
		t.Fatal("第一条未声明连接该被接受")
	}
	if !fx.tryAdd(2, "").OK {
		t.Fatal("第二条未声明连接该被接受")
	}
	admit := fx.tryAdd(3, "")
	if admit.OK {
		t.Fatal("第三条未声明连接居然进了")
	}
	wantReason := "未声明 session.hello 的连接已达上限 2（DEC-21 的连接预算）"
	if admit.Reason != wantReason {
		t.Fatalf("拒因不符\n got: %s\nwant: %s", admit.Reason, wantReason)
	}
	counters := fx.hub.CountersView()
	if counters.Get("connectionsRejectedBudget").Num != 1 {
		t.Fatalf("connectionsRejectedBudget = %v", counters.Get("connectionsRejectedBudget").Num)
	}
	err := fx.hub.LastError()
	wantKeys(t, err, "ts,code,detail")
	if err.Get("code").Str != "budget" {
		t.Fatalf("lastError.code = %s, want budget", err.Get("code").Str)
	}
	if err.Get("detail").Str != "未声明 session.hello 的连接已达上限 2" {
		t.Fatalf("lastError.detail = %s", err.Get("detail").Str)
	}
	// 被拒的连接根本不进 clients
	if fx.hub.ClientCount() != 2 {
		t.Fatalf("clients = %d, want 2", fx.hub.ClientCount())
	}
	fx.chat("广播一条")
	if len(fx.senders[3].framesSnapshot()) != 0 {
		t.Fatal("被拒连接收到了帧")
	}
	// 脏消息也被预算挡在外面
	if out := fx.hub.HandleInbound(3, helloText("ops", nil), nil); out.Reason != "client-gone" {
		t.Fatalf("被拒连接的入站结局 = %+v", out)
	}
	// 腾出预算后新连接才进得来
	fx.hello(1, "overlay", nil)
	if !fx.tryAdd(4, "").OK {
		t.Fatal("已声明视图后仍占着未声明预算")
	}
}

// 入站容错：非 JSON / 未知 type / 高版本 / 结构畸形 / 方向不符 —— 全是计数，不断线。
func TestInboundFaultsAreCounters(t *testing.T) {
	cases := []struct {
		name       string
		raw        string
		wantKind   string
		wantReason string
		counter    string
	}{
		{"非 JSON", "{不是 JSON", OutcomeMalformed, "not-json", "inboundMalformedJson"},
		{"根是数组", "[]", OutcomeIgnored, "malformed", "inboundMalformedJson"},
		{"根是标量", "7", OutcomeIgnored, "malformed", "inboundMalformedJson"},
		{"seq 不是数字", `{"v":1,"seq":"x","ts":1,"source":"gateway","type":"session.hello","payload":{}}`,
			OutcomeIgnored, "malformed", "inboundMalformedJson"},
		{"ts 不是数字", `{"v":1,"seq":1,"ts":"x","source":"gateway","type":"session.hello","payload":{}}`,
			OutcomeIgnored, "malformed", "inboundMalformedJson"},
		{"source 非法", `{"v":1,"seq":1,"ts":1,"source":"overlay","type":"session.hello","payload":{}}`,
			OutcomeIgnored, "malformed", "inboundMalformedJson"},
		{"payload 不是对象", `{"v":1,"seq":1,"ts":1,"source":"gateway","type":"session.hello","payload":null}`,
			OutcomeIgnored, "malformed", "inboundMalformedJson"},
		{"高于支持表", `{"v":99,"seq":1,"ts":1,"source":"gateway","type":"session.hello","payload":{}}`,
			OutcomeIgnored, "unsupported-version", "ignoredBadVersion"},
		{"非整数版本", `{"v":1.5,"seq":1,"ts":1,"source":"gateway","type":"session.hello","payload":{}}`,
			OutcomeIgnored, "unsupported-version", "ignoredBadVersion"},
		{"未知 type", inboundText("bogus.type", contract.NewObject()),
			OutcomeIgnored, "unknown-type", "inboundUnknownType"},
		{"事件类载荷不符契约", `{"v":1,"seq":1,"ts":1,"source":"stub","type":"metric.live","payload":{"state":"broken"}}`,
			OutcomeIgnored, "unknown-type", "inboundUnknownType"},
		{"方向不符的下行帧", `{"v":1,"seq":1,"ts":1,"source":"stub","type":"metric.live","payload":{"state":"started"}}`,
			OutcomeIgnored, "wrong-direction", "inboundUnknownType"},
		{"方向不符的控制帧", inboundText("session.end", contract.NewObject()),
			OutcomeIgnored, "wrong-direction", "inboundUnknownType"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newFixture(t)
			fx.add(1, "")
			before := fx.hub.CountersView().Get(tc.counter).Num
			out := fx.hub.HandleInbound(1, tc.raw, nil)
			if out.Kind != tc.wantKind || out.Reason != tc.wantReason {
				t.Fatalf("结局 = %+v, want kind=%s reason=%s", out, tc.wantKind, tc.wantReason)
			}
			after := fx.hub.CountersView().Get(tc.counter).Num
			if after != before+1 {
				t.Fatalf("%s = %v, want %v", tc.counter, after, before+1)
			}
			// ③ 连接照旧可用，① 且不进缓冲
			if out := fx.hello(1, "ops", nil); out.Kind != OutcomeSnapshotSent {
				t.Fatalf("脏消息之后握手失败: %+v", out)
			}
			if got := fx.hub.CountersView().Get("ignoredUnknownType").Num; got != 0 {
				t.Fatal("入站容错不该动广播侧的 ignoredUnknownType")
			}
		})
	}
}

// 不存在的连接：ignored/client-gone，不触碰 api、不动任何计数器。
func TestHandleInboundForGoneClient(t *testing.T) {
	fx := newFixture(t)
	before := fx.hub.CountersView()
	out := fx.hub.HandleInbound(42, helloText("ops", nil), nil)
	if out.Kind != OutcomeIgnored || out.Reason != "client-gone" {
		t.Fatalf("结局 = %+v, want ignored/client-gone", out)
	}
	if fx.api.count("applyConfig")+fx.api.count("pin")+fx.api.count("saveRundown") != 0 {
		t.Fatal("client-gone 不该触碰 api")
	}
	if contract.Encode(before) != contract.Encode(fx.hub.CountersView()) {
		t.Fatal("client-gone 动了计数器")
	}
	fx.hub.RemoveClient(42, "close:1000:")
	if fx.hub.ClientCount() != 0 {
		t.Fatal("摘除不存在的连接不该有副作用")
	}
}

// 自产帧也要过自己的闸门（AC-A-24）：被拒的帧不上屏、进 ignoredMalformed、留 lastError。
func TestSelfEnvelopeRejectedCounts(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	buffered := fx.hub.Buffered()
	busSeq := fx.hub.StatusView().Get("busSeq").Num

	// payload.state 不在 {started, ended} ⇒ parseNormalized 拒 ⇒ classify 拒
	broken := contract.ToEnvelope(
		contract.ObjectOf("t", "metric.live", "state", "broken"), 1, testNow, "stub")
	fx.hub.BroadcastEvent(broken)

	counters := fx.hub.CountersView()
	if counters.Get("ignoredMalformed").Num != 1 {
		t.Fatalf("ignoredMalformed = %v, want 1", counters.Get("ignoredMalformed").Num)
	}
	if counters.Get("receivedFromSource").Num != 1 {
		t.Fatal("receivedFromSource 该先 +1（记账在闸门之前）")
	}
	if fx.hub.Buffered() != buffered {
		t.Fatal("被拒的自产帧进了环形缓冲")
	}
	if got := fx.hub.StatusView().Get("busSeq").Num; got != busSeq+1 {
		t.Fatalf("busSeq = %v, want %v（自增在闸门之前）", got, busSeq+1)
	}
	if len(fx.senders[1].framesSnapshot()) != 0 {
		t.Fatal("被拒的自产帧发给了连接")
	}
	err := fx.hub.LastError()
	if err.Get("code").Str != "self-envelope-rejected" {
		t.Fatalf("lastError.code = %s", err.Get("code").Str)
	}
	if err.Get("detail").Str == "" {
		t.Fatal("self-envelope-rejected 该带上判定 detail")
	}
	// 控制类自产帧不经 parseNormalized，畸形只可能来自字段本身
	fx.hub.BroadcastControl("session.end", contract.NewObject())
	if fx.hub.CountersView().Get("ignoredMalformed").Num != 1 {
		t.Fatal("合法控制帧不该被闸门拒")
	}
	fx.chat("脏帧之后照常可用")
	if fx.senders[1].countOf("chat.cmd") != 1 {
		t.Fatal("脏帧把连接打断了")
	}
}

// 快照窗口 = `min(ring.length, max(1, effective.feed.opsBuffer))`，effective 来自注入。
func TestSnapshotWindowClamp(t *testing.T) {
	cases := []struct {
		name       string
		opsBuffer  int
		ringEvents int
		wantEvents int
		wantWindow float64
		noView     bool
	}{
		{"缓冲小于窗口", 200, 3, 3, 3, false},
		{"缓冲大于窗口", 2, 5, 2, 2, false},
		{"opsBuffer 为 0 取 1", 0, 4, 1, 1, false},
		{"opsBuffer 为负取 1", -5, 4, 1, 1, false},
		{"视图取不到时走 NaN 语义", 0, 4, 4, 0, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			override := Options{}
			if tc.noView {
				// 注入在但读不到视图（TS 侧不可能，Go 侧的失败方向要与「未接线」同形）
				override.GetEffective = func() *contract.Object { return nil }
			} else {
				override.GetEffective = func() *contract.Object { return effectiveViewFixture(tc.opsBuffer) }
			}
			fx := newFixtureWith(t, override)
			for i := 0; i < tc.ringEvents; i++ {
				fx.chat("第" + contract.FormatInt(float64(i+1)) + "条")
			}
			fx.add(1, "")
			fx.hello(1, "ops", nil)
			payload := fx.senders[1].last("session.snapshot").Get("payload").Obj
			events := payload.Get("events").Arr
			if got := len(events); got != tc.wantEvents {
				t.Fatalf("events = %d, want %d", got, tc.wantEvents)
			}
			session := payload.Get("session").Obj
			if tc.noView {
				if !session.Get("window").IsNull() {
					t.Fatalf("window = %s, want null（JS NaN 经 JSON.stringify 落 null）",
						contract.Encode(session.Get("window")))
				}
				if keysOf(payload.Get("config").Obj) != "" {
					t.Fatal("视图取不到时 config 该是空对象")
				}
			} else if session.Get("window").Num != tc.wantWindow {
				t.Fatalf("window = %v, want %v", session.Get("window").Num, tc.wantWindow)
			}
			if session.Get("buffered").Num != float64(tc.ringEvents) {
				t.Fatalf("buffered = %v", session.Get("buffered").Num)
			}
			// 尾部对齐：给的是最近 N 条，不是最前 N 条（夹具按序写入，条数即可判）
			wantFirst := tc.ringEvents - tc.wantEvents + 1
			if got := events[0].Obj.Get("text").Str; got != "第"+contract.FormatInt(float64(wantFirst))+"条" {
				t.Fatalf("事件列起点 = %s, want 第 %d 条（尾部窗口）", got, wantFirst)
			}
			if got := events[len(events)-1].Obj.Get("text").Str; got !=
				"第"+contract.FormatInt(float64(tc.ringEvents))+"条" {
				t.Fatalf("事件列终点 = %s", got)
			}
		})
	}
}

// 发送失败只掐那条连接：noteError + warn + close(1011, send-failed)，其余连接照旧。
func TestSendFailureClosesOnlyThatConnection(t *testing.T) {
	fx := newFixture(t)
	bad := fx.add(1, "")
	fx.hello(1, "overlay", nil)
	fx.add(2, "")
	fx.hello(2, "ops", nil)
	fx.senders[1].failFrom = len(fx.senders[1].framesSnapshot()) + 1

	fx.chat("广播一条")

	if !bad.Closed() {
		t.Fatal("发送失败的连接未被标记关闭")
	}
	closes := fx.senders[1].closeCalls()
	if len(closes) == 0 || closes[len(closes)-1].code != closeSendFailed ||
		closes[len(closes)-1].reason != reasonSendFailed {
		t.Fatalf("关闭形制不对: %+v", closes)
	}
	err := fx.hub.LastError()
	if err.Get("code").Str != "send-failed" {
		t.Fatalf("lastError.code = %s, want send-failed", err.Get("code").Str)
	}
	if err.Get("detail").Str != "chat.cmd: socket-not-open" {
		t.Fatalf("lastError.detail = %q", err.Get("detail").Str)
	}
	if fx.senders[2].countOf("chat.cmd") != 1 {
		t.Fatal("另一条连接被这次失败连坐了")
	}
	if fx.senders[1].countOf("chat.cmd") != 0 {
		t.Fatal("失败的帧被记成了已投递")
	}
	// 失败帧不计数，但已经吃掉该连接的一个序号（TS 同形制：seq 在发送前自增）
	if bad.Seq() != 2 {
		t.Fatalf("失败连接的 seq = %d, want 2", bad.Seq())
	}
	fx.chat("再来一条")
	if fx.senders[1].countOf("chat.cmd") != 0 {
		t.Fatal("已关闭的连接还在被投递")
	}
	// 两条快照 + 两条广播（失败那次不计数）
	if got := fx.hub.CountersView().Get("framesSent").Num; got != 4 {
		t.Fatalf("framesSent = %v, want 4", got)
	}
}

// PublishStatus：一条 link.status 控制帧 + 一次 statusMessages 记账，载荷键序固定。
func TestPublishStatusFrame(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.hub.PublishStatus(sourceStatusFixture(true, "stub-link-down"))

	counters := fx.hub.CountersView()
	if counters.Get("statusMessages").Num != 1 {
		t.Fatalf("statusMessages = %v", counters.Get("statusMessages").Num)
	}
	frame := fx.senders[1].last("link.status")
	if frame == nil {
		t.Fatalf("没收到 link.status: %v", fx.senders[1].types())
	}
	payload := frame.Get("payload").Obj
	wantKeys(t, payload, "degraded,reasonCode,status")
	if !payload.Get("degraded").Bool {
		t.Fatal("degraded 未透传")
	}
	if payload.Get("reasonCode").Str != "stub-link-down" {
		t.Fatalf("reasonCode = %s", payload.Get("reasonCode").Str)
	}
	if payload.Get("status").Obj.Get("state").Str != "connected" {
		t.Fatal("status 整块未透传")
	}
	// 控制帧也进环（它是 envelope 流的一部分），但不进 events
	if fx.hub.Buffered() != 1 || len(fx.hub.RingEvents()) != 0 {
		t.Fatalf("控制帧的缓冲记账不对: buffered=%d events=%d", fx.hub.Buffered(), len(fx.hub.RingEvents()))
	}
	if fx.senders[1].last("link.status").Get("seq").Num != 1 {
		t.Fatal("控制帧没走连接内 seq")
	}

	// reasonCode 缺省 ⇒ 显式 null（不是键缺失）
	fx.hub.PublishStatus(contract.ObjectOf("kind", "stub", "state", "degraded", "degraded", true))
	second := fx.senders[1].last("link.status").Get("payload").Obj
	if !second.Get("reasonCode").IsNull() {
		t.Fatal("缺省 reasonCode 该落 null")
	}
	if keysOf(second) != "degraded,reasonCode,status" {
		t.Fatal("null 也不能把键挤掉")
	}
}

// theme.save：成功广播（进环、所有连接都收），失败单播回执（不进环）。
func TestThemeSaveBroadcastAndRejectUnicast(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.hello(1, "overlay", nil)
	fx.add(2, "")
	fx.hello(2, "editor", nil)
	buffered := fx.hub.Buffered()

	fx.api.saveThemeFn = func(theme *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", true, "state", themeState(9))
	}
	fx.api.themeStateFn = func() *contract.Object { return themeState(9).Obj }
	out := fx.send(2, "theme.save", contract.ObjectOf("theme", contract.ObjectOf("accent", "#0af")))
	if !out.OK {
		t.Fatalf("主题保存结局 = %+v", out)
	}
	counters := fx.hub.CountersView()
	if counters.Get("themeSaved").Num != 1 || counters.Get("themeStatesSent").Num != 1 {
		t.Fatalf("theme 计数 = saved %v sent %v",
			counters.Get("themeSaved").Num, counters.Get("themeStatesSent").Num)
	}
	// 广播：两条连接都拿到，并且进了环形缓冲
	for _, id := range []int{1, 2} {
		frame := fx.senders[id].last("theme.state")
		if frame == nil {
			t.Fatalf("连接 %d 没收到主题广播", id)
		}
		wantKeys(t, frame.Get("payload").Obj, "rev,theme,config")
	}
	if fx.hub.Buffered() != buffered+1 {
		t.Fatalf("theme.state 广播应当进环: %d -> %d", buffered, fx.hub.Buffered())
	}

	fx.api.saveThemeFn = func(theme *contract.Value) *contract.Object {
		return contract.ObjectOf(
			"ok", false,
			"reasonCode", "theme-invalid",
			"issues", contract.Array(
				contract.ObjectValue(contract.ObjectOf("path", "theme.accent", "message", "颜色形制不对"))),
		)
	}
	rejected := fx.send(1, "theme.save", contract.ObjectOf("theme", contract.ObjectOf("accent", "x")))
	if rejected.OK || rejected.ReasonCode != "theme-invalid" {
		t.Fatalf("被拒主题结局 = %+v", rejected)
	}
	counters = fx.hub.CountersView()
	if counters.Get("themeRejected").Num != 1 {
		t.Fatalf("themeRejected = %v", counters.Get("themeRejected").Num)
	}
	if counters.Get("themeStatesSent").Num != 2 {
		t.Fatalf("themeStatesSent = %v, want 2", counters.Get("themeStatesSent").Num)
	}
	if counters.Get("themeSaved").Num != 1 {
		t.Fatal("被拒的保存不该计 themeSaved")
	}
	if fx.hub.Buffered() != buffered+1 {
		t.Fatalf("单播回执不该进环形缓冲: %d", fx.hub.Buffered())
	}
	ack := fx.senders[1].last("theme.state").Get("payload").Obj
	wantKeys(t, ack, "rev,theme,reasonCode,issues,config")
	issue := ack.Get("issues").Arr[0].Obj
	wantKeys(t, issue, "path,message")
	if issue.Get("message").Str != "颜色形制不对" {
		t.Fatal("issue.message 未透传")
	}
	// 只有发起方拿到被拒回执
	for _, id := range []int{2} {
		for _, frame := range fx.senders[id].framesSnapshot() {
			if frame.Get("type").Str != "theme.state" {
				continue
			}
			if frame.Get("payload").Obj.Has("reasonCode") {
				t.Fatalf("连接 %d 收到了别人的被拒回执", id)
			}
		}
	}
	err := fx.hub.LastError()
	if err.Get("code").Str != "theme-theme-invalid" {
		t.Fatalf("lastError.code = %s, want theme-theme-invalid", err.Get("code").Str)
	}
	if err.Get("detail").Str != "theme.accent" {
		t.Fatalf("lastError.detail = %s, want 字段路径", err.Get("detail").Str)
	}
}

// 主题被拒但 api 未接 ThemeState 时不发回执帧（TS 的 typeof 判定面）。
func TestThemeRejectWithoutStateIsSilent(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.api.saveThemeFn = func(theme *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	out := fx.send(1, "theme.save", contract.NewObject())
	if out.OK || out.ReasonCode != "config-invalid" {
		t.Fatalf("结局 = %+v", out)
	}
	if fx.senders[1].countOf("theme.state") != 0 {
		t.Fatal("没接 ThemeState 却发了回执")
	}
	if fx.hub.CountersView().Get("themeStatesSent").Num != 0 {
		t.Fatal("没发帧不该计数")
	}
	// issues 缺省时 detail 回落 reasonCode
	if err := fx.hub.LastError(); err.Get("detail").Str != "config-invalid" {
		t.Fatalf("lastError.detail = %s, want config-invalid", err.Get("detail").Str)
	}
}

// storage.save：成功/被拒都只单播回发起方；ops/editor 握手补 storage.state，overlay/preview 不补。
func TestStorageSaveUnicastAndHelloPush(t *testing.T) {
	fx := newFixture(t)
	enabled := false
	fx.api.storageStateFn = func() *contract.Object { return storageStateFixture(enabled).Obj }
	fx.api.saveStorageFn = func(payload *contract.Value) *contract.Object {
		if !payload.Get("enabled").IsBool() {
			return contract.ObjectOf("ok", false, "reasonCode", "invalid-payload",
				"issues", contract.Array(contract.ObjectValue(contract.ObjectOf(
					"path", "enabled", "message", "enabled 必须是布尔值"))))
		}
		enabled = payload.Get("enabled").Bool
		return contract.ObjectOf("ok", true, "state", storageStateFixture(enabled))
	}
	fx.add(1, "")
	fx.hello(1, "ops", nil)
	fx.add(2, "")
	fx.hello(2, "editor", nil)
	fx.add(3, "")
	fx.hello(3, "overlay", nil)
	fx.add(4, "")
	fx.hello(4, "preview", nil)

	// 握手补发：ops / editor 各一条，payload 三键，且不是广播（不进环）
	opsFrame := fx.senders[1].last("storage.state")
	editorFrame := fx.senders[2].last("storage.state")
	if opsFrame == nil || editorFrame == nil {
		t.Fatal("ops/editor 握手缺 storage.state")
	}
	wantKeys(t, opsFrame.Get("payload").Obj, "enabled,storage,restartRequired")
	if fx.senders[3].countOf("storage.state") != 0 || fx.senders[4].countOf("storage.state") != 0 {
		t.Fatal("overlay/preview 握手不该收到 storage.state")
	}
	if got := fx.hub.CountersView().Get("storageStatesSent").Num; got != 2 {
		t.Fatalf("storageStatesSent = %v, want 2", got)
	}
	buffered := fx.hub.Buffered()

	out := fx.send(1, "storage.save", contract.ObjectOf("enabled", true))
	if !out.OK {
		t.Fatalf("落库开关保存结局 = %+v", out)
	}
	counters := fx.hub.CountersView()
	if counters.Get("storageSaved").Num != 1 || counters.Get("storageStatesSent").Num != 3 {
		t.Fatalf("storage 计数 = saved %v sent %v",
			counters.Get("storageSaved").Num, counters.Get("storageStatesSent").Num)
	}
	if fx.hub.Buffered() != buffered {
		t.Fatalf("storage.state 单播不该进环形缓冲: %d -> %d", buffered, fx.hub.Buffered())
	}
	if fx.senders[1].countOf("storage.state") != 2 {
		t.Fatal("发起方没收到 storage.state 回执")
	}
	if fx.senders[2].countOf("storage.state") != 1 || fx.senders[3].countOf("storage.state") != 0 {
		t.Fatal("回执串到了别的连接")
	}
	ack := fx.senders[1].last("storage.state").Get("payload").Obj
	wantKeys(t, ack, "enabled,storage,restartRequired")
	if !ack.Get("enabled").Bool || !ack.Get("restartRequired").Bool {
		t.Fatalf("成功回执内容不对: %s", contract.Encode(ack))
	}

	// 被拒：只单播回发起方，带当前状态 + reasonCode + issues
	out = fx.send(1, "storage.save", contract.NewObject())
	if out.OK || out.ReasonCode != "invalid-payload" {
		t.Fatalf("被拒结局 = %+v", out)
	}
	counters = fx.hub.CountersView()
	if counters.Get("storageRejected").Num != 1 || counters.Get("storageStatesSent").Num != 4 {
		t.Fatalf("被拒计数 = rejected %v sent %v",
			counters.Get("storageRejected").Num, counters.Get("storageStatesSent").Num)
	}
	if fx.hub.Buffered() != buffered {
		t.Fatal("被拒回执不该进环")
	}
	if fx.senders[1].countOf("storage.state") != 3 || fx.senders[2].countOf("storage.state") != 1 {
		t.Fatal("被拒回执不该发给别人")
	}
	rejectAck := fx.senders[1].last("storage.state").Get("payload").Obj
	wantKeys(t, rejectAck, "enabled,storage,restartRequired,reasonCode,issues")
	issue := rejectAck.Get("issues").Arr[0].Obj
	wantKeys(t, issue, "path,message")
	if err := fx.hub.LastError(); err.Get("code").Str != "storage-invalid-payload" ||
		err.Get("detail").Str != "enabled" {
		t.Fatalf("lastError = %s, want code=storage-invalid-payload detail=enabled", contract.Encode(err))
	}
}

// storage.save 未接线 api：计 storageRejected + storage-api-missing，不发回执帧。
func TestStorageSaveAPIMissing(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.hub.opts.API = nil
	out := fx.send(1, "storage.save", contract.ObjectOf("enabled", true))
	if out.OK || out.ReasonCode != "api-missing" {
		t.Fatalf("结局 = %+v", out)
	}
	if fx.hub.CountersView().Get("storageRejected").Num != 1 {
		t.Fatal("api 未接线未计 storageRejected")
	}
	if fx.senders[1].countOf("storage.state") != 0 {
		t.Fatal("api 未接线却发了回执帧")
	}
	if err := fx.hub.LastError(); err.Get("code").Str != "storage-api-missing" {
		t.Fatalf("lastError.code = %s", err.Get("code").Str)
	}
}

// filter.append 没有回执帧：成败只看计数与 /status 的 filter 读数。
func TestFilterAppendHasNoAckFrame(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	out := fx.send(1, "filter.append", contract.ObjectOf("line", "示例关键词"))
	if !out.OK {
		t.Fatalf("追加结局 = %+v", out)
	}
	if fx.hub.CountersView().Get("filterAppended").Num != 1 {
		t.Fatal("filterAppended 未计数")
	}
	if len(fx.senders[1].framesSnapshot()) != 0 {
		t.Fatalf("名单追加发了回执帧: %v", fx.senders[1].types())
	}

	fx.api.appendLineFn = func(line *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "reasonCode", "line-too-long", "detail", "行长度超上限")
	}
	rejected := fx.send(1, "filter.append", contract.ObjectOf("line", "太长"))
	if rejected.OK || rejected.ReasonCode != "line-too-long" {
		t.Fatalf("被拒结局 = %+v", rejected)
	}
	if fx.hub.CountersView().Get("filterRejected").Num != 1 {
		t.Fatal("filterRejected 未计数")
	}
	if fx.hub.CountersView().Get("filterAppended").Num != 1 {
		t.Fatal("被拒不该再加成功计数")
	}
	if err := fx.hub.LastError(); err.Get("code").Str != "filter-line-too-long" ||
		err.Get("detail").Str != "行长度超上限" {
		t.Fatalf("lastError = %s", contract.Encode(err))
	}
	if len(fx.senders[1].framesSnapshot()) != 0 {
		t.Fatal("被拒追加也不该发帧")
	}
}

// config.apply：应用/拒绝两档计数、filter 段顺带计 filterReloaded、lastError 只带字段路径。
func TestConfigApplyCounters(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")

	out := fx.send(1, "config.apply", contract.ObjectOf("patch", contract.ObjectOf(
		"source", contract.ObjectOf("seed", 7),
		"filter", contract.ObjectOf("reload", true),
	)))
	if !out.OK {
		t.Fatalf("配置结局 = %+v", out)
	}
	counters := fx.hub.CountersView()
	if counters.Get("configApplied").Num != 1 || counters.Get("filterReloaded").Num != 1 {
		t.Fatalf("configApplied/filterReloaded = %v/%v",
			counters.Get("configApplied").Num, counters.Get("filterReloaded").Num)
	}

	fx.api.applyConfigFn = func(patch *contract.Value) *contract.Object {
		return contract.ObjectOf("ok", false, "issues", contract.Array(
			contract.ObjectValue(contract.ObjectOf("path", "thresholds.giftCoin", "code", "min")),
			contract.ObjectValue(contract.ObjectOf("path", "audio.volume")),
		))
	}
	rejected := fx.send(1, "config.apply", contract.ObjectOf("patch",
		contract.ObjectOf("audio", contract.ObjectOf("volume", 3))))
	if rejected.OK {
		t.Fatal("被拒补丁不该 ok")
	}
	if fx.hub.CountersView().Get("configRejected").Num != 1 {
		t.Fatal("configRejected 未计数")
	}
	if fx.hub.CountersView().Get("configApplied").Num != 1 {
		t.Fatal("被拒补丁不该再加 applied")
	}
	err := fx.hub.LastError()
	if err.Get("code").Str != "config-apply" ||
		err.Get("detail").Str != "thresholds.giftCoin,audio.volume" {
		t.Fatalf("lastError = %s", contract.Encode(err))
	}
	// 补丁里没有 filter 段 ⇒ 不该计 reloaded
	fx.send(1, "config.apply", contract.ObjectOf("patch",
		contract.ObjectOf("source", contract.ObjectOf("seed", 8))))
	if fx.hub.CountersView().Get("filterReloaded").Num != 1 {
		t.Fatal("filterReloaded 被无端加了")
	}
	// filter.reload=false（以及只有 filter 对象）不该计 reloaded（DEC-85）
	fx.send(1, "config.apply", contract.ObjectOf("patch",
		contract.ObjectOf("filter", contract.ObjectOf("reload", false))))
	fx.send(1, "config.apply", contract.ObjectOf("patch",
		contract.ObjectOf("filter", contract.NewObject())))
	if fx.hub.CountersView().Get("filterReloaded").Num != 1 {
		t.Fatal("filter.reload 非 true 也计了 filterReloaded")
	}
	// patch 缺省 ⇒ 按空对象派发（TS 的 `payload.patch ?? {}`），不是不派发
	fx.api.calls = map[string]int{}
	fx.send(1, "config.apply", contract.NewObject())
	if fx.api.count("applyConfig") != 1 {
		t.Fatal("patch 缺省时没派发空补丁")
	}
	// 补丁不是对象（数组）也要原样派给 api：现盘的 patch/type 判据在 runtimecfg 那一侧
	fx.api.calls = map[string]int{}
	fx.hub.HandleInbound(1,
		`{"v":1,"seq":1,"ts":1500,"source":"gateway","type":"config.apply","payload":{"patch":[1,2]}}`, nil)
	if fx.api.count("applyConfig") != 1 {
		t.Fatal("非对象补丁被 hub 吃掉了")
	}
	// api 未接（返回 nil）也要有独立原因码，而不是静默成功
	fx.api.applyConfigFn = func(patch *contract.Value) *contract.Object { return nil }
	unwired := fx.send(1, "config.apply", contract.NewObject())
	if unwired.OK {
		t.Fatal("未接线不该报成功")
	}
	if err := fx.hub.LastError(); err.Get("code").Str != "config-api-missing" {
		t.Fatalf("lastError.code = %s, want config-api-missing", err.Get("code").Str)
	}
}

// 握手容错：view 认不出 ⇒ 按未声明计；声明高版本 ⇒ 只计数不断线。
func TestHelloViewAndVersionCounters(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, allowedOrigin)
	fx.hub.HandleInbound(1, helloText("不存在的视图", nil), nil)
	counters := fx.hub.CountersView()
	if counters.Get("helloMissing").Num != 1 {
		t.Fatalf("helloMissing = %v", counters.Get("helloMissing").Num)
	}
	err := fx.hub.LastError()
	if err.Get("code").Str != "hello-view" {
		t.Fatalf("lastError.code = %s", err.Get("code").Str)
	}
	wantDetail := "session.hello 的 view 不是 " + contract.JoinSlash(contract.ViewKinds)
	if err.Get("detail").Str != wantDetail {
		t.Fatalf("detail = %q, want %q", err.Get("detail").Str, wantDetail)
	}
	if fx.senders[1].countOf("session.snapshot") != 1 {
		t.Fatal("view 认不出也要补快照（REQ-24 的保持可用）")
	}
	if fx.clients[1].View() != "" || fx.clients[1].HasView() {
		t.Fatal("认不出的 view 不该落到连接上")
	}
	// 没声明成功的连接仍占未声明预算
	if !fx.tryAdd(2, "").OK || fx.tryAdd(3, "").OK {
		t.Fatal("未声明预算没把住认不出 view 的连接")
	}
	// 腾出预算给后面的用例（视图与未声明两把尺各管各的）
	fx.hello(2, "overlay", nil)

	high := 99.0
	fx.add(4, "")
	fx.hello(4, "ops", &high)
	counters = fx.hub.CountersView()
	if counters.Get("helloUnsupportedVersion").Num != 1 {
		t.Fatalf("helloUnsupportedVersion = %v", counters.Get("helloUnsupportedVersion").Num)
	}
	if got, ok := fx.clients[4].DeclaredVersion(); !ok || got != high {
		t.Fatalf("declaredVersion = %v/%v", got, ok)
	}
	if fx.senders[4].countOf("session.snapshot") != 1 {
		t.Fatal("高版本声明的连接没被继续服务")
	}
	// 支持的版本不计数，并且原样记下来
	fx.add(5, "")
	supported := float64(contract.EnvelopeVersion)
	fx.hello(5, "preview", &supported)
	if got := fx.hub.CountersView().Get("helloUnsupportedVersion").Num; got != 1 {
		t.Fatalf("helloUnsupportedVersion = %v, want 仍是 1", got)
	}
	if got, ok := fx.clients[5].DeclaredVersion(); !ok || got != supported {
		t.Fatal("支持的声明版本没记上")
	}
	// 非数字的 v ⇒ null（TS 的 typeof 判定）
	fx.add(6, "")
	fx.hub.HandleInbound(6,
		`{"v":1,"seq":1,"ts":1500,"source":"gateway","type":"session.hello","payload":{"view":"editor","v":"1"}}`, nil)
	if _, ok := fx.clients[6].DeclaredVersion(); ok {
		t.Fatal("字符串 v 不该被当成声明版本")
	}
	if got := fx.hub.CountersView().Get("helloUnsupportedVersion").Num; got != 1 {
		t.Fatal("字符串 v 不该抬 helloUnsupportedVersion")
	}
	// 连接摘要：声明过高版本的连接照常在线，declaredVersion 原样外显
	summary := summaryOf(t, fx.hub.ClientsView(), 4)
	if summary.Get("view").Str != "ops" || !summary.Get("hello").Bool {
		t.Fatalf("ops 连接摘要: %s", contract.Encode(summary))
	}
	if summary.Get("declaredVersion").Num != high {
		t.Fatalf("declaredVersion = %s, want %v", contract.Encode(summary.Get("declaredVersion")), high)
	}
	// 没声明的连接在摘要里显式落 null
	if !summaryOf(t, fx.hub.ClientsView(), 1).Get("declaredVersion").IsNull() {
		t.Fatal("未声明版本的连接摘要里 declaredVersion 该是 null")
	}
}

// summaryOf 按 id 取连接摘要（ ClientsView 走插入序，用例不该依赖它）。
func summaryOf(t *testing.T, views []*contract.Object, id int) *contract.Object {
	t.Helper()
	for _, view := range views {
		if int(view.Get("id").Num) == id {
			return view
		}
	}
	t.Fatalf("连接摘要里没有 id=%d（共 %d 条）", id, len(views))
	return nil
}

// /status 的三个投影：键序即契约，eventsByType 走首现序而不是字典序。
func TestStatusProjectionsKeyOrder(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.hello(1, "ops", nil)
	fx.chat("一条聊天")
	fx.hub.PublishStatus(sourceStatusFixture(false, "stub-link-up"))
	fx.hub.Counters().HeartbeatsSent += 1 // 现盘由传输层直写

	wantKeys(t, fx.hub.CountersView(), "receivedFromSource,framesSent,bytesSent,eventsByType,"+
		"ignoredUnknownType,ignoredBadVersion,ignoredMalformed,inboundMalformedJson,inboundUnknownType,"+
		"helloMissing,helloUnsupportedVersion,connectionsReplaced,connectionsRejectedBudget,"+
		"configApplied,configRejected,configRejectedOrigin,filterReloaded,"+
		"rundownSaved,rundownRejected,rundownRejectedOrigin,rundownStatesSent,"+
		"filterAppended,filterRejected,filterRejectedOrigin,"+
		"themeSaved,themeRejected,themeRejectedOrigin,themeStatesSent,"+
		"storageSaved,storageRejected,storageRejectedOrigin,storageStatesSent,"+
		"secretsSaved,secretsRejected,secretsRejectedOrigin,secretsStatesSent,"+
		"configSaveSaved,configSaveRejected,configSaveStatesSent,"+
		"overlaySuppressed,"+
		"pinsApplied,pinsUnknownRef,heartbeatsSent,statusMessages")
	if fx.hub.CountersView().Len() != 44 {
		t.Fatalf("counters 键数 = %d, want 44", fx.hub.CountersView().Len())
	}
	events := fx.hub.CountersView().Get("eventsByType").Obj
	wantKeys(t, events, "chat.cmd,link.status")
	if events.Get("chat.cmd").Num != 1 || events.Get("link.status").Num != 1 {
		t.Fatalf("eventsByType 读数不对: %s", contract.Encode(events))
	}
	if fx.hub.CountersView().Get("heartbeatsSent").Num != 1 {
		t.Fatal("传输层直写的心跳计数没进投影")
	}

	clients := fx.hub.ClientsView()
	if len(clients) != 1 {
		t.Fatalf("clients = %d", len(clients))
	}
	wantKeys(t, clients[0], "id,view,declaredVersion,hello,connectedSec,sinceLastPongSec,"+
		"sinceHelloSec,seq,framesSent,bytesQueued,alive")
	if clients[0].Get("hello").Bool != true || clients[0].Get("view").Str != "ops" {
		t.Fatalf("连接摘要不对: %s", contract.Encode(clients[0]))
	}
	if !clients[0].Get("declaredVersion").IsNull() {
		t.Fatal("未声明版本该显式 null")
	}
	if !clients[0].Get("sinceLastPongSec").IsNull() {
		t.Fatal("没回过 pong 时 sinceLastPongSec 该是 null")
	}
	if clients[0].Get("sinceHelloSec").Num != 0 || clients[0].Get("connectedSec").Num != 0 {
		t.Fatal("固定时钟下秒数该为 0")
	}
	if clients[0].Get("seq").Num != 3 {
		t.Fatalf("seq = %v, want 3（快照 1 + 广播 1 + 状态帧 1）", clients[0].Get("seq").Num)
	}
	if clients[0].Get("framesSent").Num != 3 {
		t.Fatalf("framesSent = %v, want 3", clients[0].Get("framesSent").Num)
	}

	// 未声明视图的连接在摘要里显式回落 unannounced
	fx.add(2, "")
	unannounced := fx.hub.ClientsView()[1]
	if unannounced.Get("view").Str != "unannounced" || unannounced.Get("hello").Bool {
		t.Fatalf("未声明连接的摘要: %s", contract.Encode(unannounced))
	}

	stats := fx.hub.StatusView()
	wantKeys(t, stats.Get("budget").Obj, "perView,undeclared")
	if stats.Get("budget").Obj.Get("perView").Num != MaxConnectionsPerView ||
		stats.Get("budget").Obj.Get("undeclared").Num != MaxUndeclaredConnections {
		t.Fatal("budget 外显与常量脱钩")
	}
	if stats.Get("connections").Num != 2 || stats.Get("candidates").Num != 1 {
		t.Fatalf("stats 读数: connections %v candidates %v",
			stats.Get("connections").Num, stats.Get("candidates").Num)
	}
	if !stats.Get("sessionEndedTs").IsNull() {
		t.Fatal("未下播时 sessionEndedTs 该是 null")
	}
	if contract.Encode(stats) == "" {
		t.Fatal("投影序列化失败")
	}
	// Stats / ClientSummaries 与投影函数同源
	if contract.Encode(fx.hub.Stats()) != contract.Encode(fx.hub.StatusView()) {
		t.Fatal("Stats 与 StatusView 不同源")
	}
	if len(fx.hub.ClientSummaries()) != len(fx.hub.ClientsView()) {
		t.Fatal("ClientSummaries 与 ClientsView 不同源")
	}
}

// 下播与开场：metric.live ended 记 sessionEndedTs 并补一条 session.end；started 清场次。
func TestLiveSessionEdges(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.startSession()
	fx.hub.BroadcastEvent(sourceFrame(chatCmdMessage("提问", "stub-openid-1"), "stub"))
	if len(fx.hub.CandidateIDs()) != 1 {
		t.Fatal("开场后候选登记不对")
	}
	if fx.senders[1].countOf("session.end") != 0 {
		t.Fatal("开场不该有 session.end")
	}

	fx.hub.BroadcastEvent(sourceFrame(liveMessage("ended"), "stub"))
	if got := fx.hub.StatusView().Get("sessionEndedTs").Num; got != testNow {
		t.Fatalf("sessionEndedTs = %v, want %v", got, testNow)
	}
	if fx.senders[1].countOf("session.end") != 1 {
		t.Fatalf("下播没补 session.end: %v", fx.senders[1].types())
	}
	end := fx.senders[1].last("session.end")
	if end.Get("payload").Obj.Get("reason").Str != "LIVE_END" {
		t.Fatal("session.end 载荷不对")
	}
	// 顺序：下播事件本身在前，控制帧在后（同一条连接内 seq 连续）
	types := fx.senders[1].types()
	if types[len(types)-2] != "metric.live" || types[len(types)-1] != "session.end" {
		t.Fatalf("下播两帧的先后不对: %v", types)
	}
	if seqs := fx.senders[1].seqs(); seqs[len(seqs)-1] != seqs[len(seqs)-2]+1 {
		t.Fatal("下播两帧的序号不连续")
	}

	fx.startSession()
	if !fx.hub.StatusView().Get("sessionEndedTs").IsNull() {
		t.Fatal("新开场没清掉 sessionEndedTs")
	}
	if len(fx.hub.CandidateIDs()) != 0 {
		t.Fatal("新开场没清掉候选表")
	}
	// 清的是编号表，环形缓冲照旧留痕
	if fx.hub.Buffered() == 0 {
		t.Fatal("开场重置不该清空环形缓冲")
	}
	// 新场次的候选编号从 1 重新开始
	fx.hub.BroadcastEvent(sourceFrame(chatCmdMessage("新提问", "stub-openid-1"), "stub"))
	if got := fx.hub.CandidateIDs(); len(got) != 1 || got[0] != "ask-cmd-1" {
		t.Fatalf("新场次候选编号 = %v, want [ask-cmd-1]", got)
	}
}

// ts 不可用的源帧：入环用当前时钟；ts 非有限数的帧过不了自己的闸门。
func TestBroadcastEventTsFallback(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")

	// ts = 0（有限数，但不 > 0）⇒ 入环时间用当前时钟，envelope 自身的时间戳不被改写
	zero := contract.ToEnvelope(chatCmdMessage("文本", "stub-openid-1"), 1, 0, "stub")
	fx.hub.BroadcastEvent(zero)
	if fx.hub.Buffered() != 1 {
		t.Fatalf("ts=0 的合法帧被拒: %s", contract.Encode(fx.hub.LastError()))
	}
	if got := fx.hub.Recent(1)[0].Ts; got != testNow {
		t.Fatalf("入环时间 = %v, want 当前时钟 %v", got, testNow)
	}
	if got := fx.hub.Recent(1)[0].Envelope.Get("ts").Num; got != 0 {
		t.Fatalf("envelope.ts 被改写了: %v", got)
	}

	// ts 是字符串 ⇒ classifyEnvelope 当场拒（自产帧同闸门）
	broken := contract.ToEnvelope(chatCmdMessage("文本", "stub-openid-1"), 1, testNow, "stub")
	broken.Set("ts", contract.Str("非数字"))
	fx.hub.BroadcastEvent(broken)
	if fx.hub.Buffered() != 1 {
		t.Fatal("ts 非有限数的帧该被闸门拒")
	}
	if got := fx.hub.CountersView().Get("ignoredMalformed").Num; got != 1 {
		t.Fatalf("ignoredMalformed = %v, want 1", got)
	}
}

// 传输层要的三个投影方法在并发投递下不该互相踩状态（Go 独有的靶，TS 单线程没有）。
func TestConcurrentBroadcastIsRaceFree(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.hello(1, "overlay", nil)
	done := make(chan struct{})
	for i := 0; i < 4; i++ {
		go func() {
			for j := 0; j < 25; j++ {
				fx.chat("并发帧")
			}
			done <- struct{}{}
		}()
	}
	for i := 0; i < 4; i++ {
		<-done
	}
	if got := fx.hub.CountersView().Get("receivedFromSource").Num; got != 100 {
		t.Fatalf("receivedFromSource = %v, want 100", got)
	}
	if got := len(fx.senders[1].framesSnapshot()); got != 101 {
		t.Fatalf("已投帧数 = %d, want 101（含握手快照）", got)
	}
	// 序号严格连续，没有因为并发而跳号或重号
	for i, seq := range fx.senders[1].seqs() {
		if seq != i+1 {
			t.Fatalf("第 %d 帧 seq = %d", i+1, seq)
		}
	}
}

/* ===================== 本机凭据帧（DEC-95 卡 A / DEC-96 E1） ===================== */

// secrets.set：成功与被拒都只单播回发起方；ops/editor 握手补 secrets.state，overlay/preview 不补。
// 另钉一条 REQ-34：api 若误把原文键塞进返回值，白名单投影必须在出网前把它丢掉。
func TestSecretsSetUnicastAndHelloPush(t *testing.T) {
	fx := newFixture(t)
	room := ""
	fx.api.secretsStateFn = func() *contract.Object {
		state := secretsStateFixture(false)
		state.Set("sessdataPlain", contract.Str("漏了就该红的原文"))
		state.Set("roomPlain", contract.Str(room))
		return state
	}
	fx.api.saveSecretsFn = func(payload *contract.Value) *contract.Object {
		if !payload.Get("room").IsString() {
			return contract.ObjectOf("ok", false, "reasonCode", "invalid-payload",
				"issues", contract.Array(contract.ObjectValue(contract.ObjectOf(
					"path", "room", "message", "房间号只能是 1～15 位数字"))))
		}
		room = payload.Get("room").Str
		return contract.ObjectOf("ok", true, "state", secretsStateFixture(false))
	}
	fx.add(1, "")
	fx.hello(1, "ops", nil)
	fx.add(2, "")
	fx.hello(2, "editor", nil)
	fx.add(3, "")
	fx.hello(3, "overlay", nil)
	fx.add(4, "")
	fx.hello(4, "preview", nil)

	opsFrame := fx.senders[1].last("secrets.state")
	if opsFrame == nil || fx.senders[2].last("secrets.state") == nil {
		t.Fatal("ops/editor 握手缺 secrets.state")
	}
	wantKeys(t, opsFrame.Get("payload").Obj,
		"idRef,sessdataRef,room,sessdata,reloadRequired")
	if fx.senders[3].countOf("secrets.state") != 0 || fx.senders[4].countOf("secrets.state") != 0 {
		t.Fatal("overlay/preview 握手不该收到 secrets.state")
	}
	if got := fx.hub.CountersView().Get("secretsStatesSent").Num; got != 2 {
		t.Fatalf("secretsStatesSent = %v, want 2", got)
	}
	buffered := fx.hub.Buffered()

	out := fx.send(1, "secrets.set", contract.ObjectOf("room", "8642"))
	if !out.OK {
		t.Fatalf("凭据保存结局 = %+v", out)
	}
	counters := fx.hub.CountersView()
	if counters.Get("secretsSaved").Num != 1 || counters.Get("secretsStatesSent").Num != 3 {
		t.Fatalf("secrets 计数 = saved %v sent %v",
			counters.Get("secretsSaved").Num, counters.Get("secretsStatesSent").Num)
	}
	if fx.hub.Buffered() != buffered {
		t.Fatalf("secrets.state 单播不该进环形缓冲: %d -> %d", buffered, fx.hub.Buffered())
	}
	if fx.senders[1].countOf("secrets.state") != 2 {
		t.Fatal("发起方没收到 secrets.state 回执")
	}
	if fx.senders[2].countOf("secrets.state") != 1 || fx.senders[3].countOf("secrets.state") != 0 {
		t.Fatal("凭据回执串到了别的连接")
	}
	// REQ-34 的白名单锁：上面 wantKeys 钉的是「恰好这五枚」，api 多给的 sessdataPlain /
	// roomPlain 两键若漏到线上，键集断言当场就红——这里再念一次原文不外泄的下限。
	ack := fx.senders[1].last("secrets.state").Get("payload").Obj
	if strings.Contains(contract.Encode(ack), "漏了就该红的原文") {
		t.Fatalf("secrets.state 漏出凭据原文：%s", contract.Encode(ack))
	}

	// 被拒：只单播回发起方，带 reasonCode + issues，并计 secretsRejected
	out = fx.send(1, "secrets.set", contract.ObjectOf("room", true))
	if out.OK || out.ReasonCode != "invalid-payload" {
		t.Fatalf("被拒结局 = %+v", out)
	}
	counters = fx.hub.CountersView()
	if counters.Get("secretsRejected").Num != 1 || counters.Get("secretsStatesSent").Num != 4 {
		t.Fatalf("被拒计数 = rejected %v sent %v",
			counters.Get("secretsRejected").Num, counters.Get("secretsStatesSent").Num)
	}
	if fx.hub.Buffered() != buffered {
		t.Fatal("被拒回执不该进环")
	}
	rejectAck := fx.senders[1].last("secrets.state").Get("payload").Obj
	wantKeys(t, rejectAck, "idRef,sessdataRef,room,sessdata,reloadRequired,reasonCode,issues")
	issue := rejectAck.Get("issues").Arr[0].Obj
	wantKeys(t, issue, "path,message")
	if err := fx.hub.LastError(); err.Get("code").Str != "secrets-invalid-payload" ||
		err.Get("detail").Str != "room" {
		t.Fatalf("lastError = %s, want code=secrets-invalid-payload detail=room", contract.Encode(err))
	}
}

// secrets.set 未接线 api：计 secretsRejected + secrets-api-missing，不发回执帧。
func TestSecretsSetAPIMissing(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.hub.opts.API = nil
	out := fx.send(1, "secrets.set", contract.ObjectOf("room", "8642"))
	if out.OK || out.ReasonCode != "api-missing" {
		t.Fatalf("结局 = %+v", out)
	}
	if fx.hub.CountersView().Get("secretsRejected").Num != 1 {
		t.Fatal("api 未接线未计 secretsRejected")
	}
	if fx.senders[1].countOf("secrets.state") != 0 {
		t.Fatal("api 未接线却发了回执帧")
	}
	if err := fx.hub.LastError(); err.Get("code").Str != "secrets-api-missing" {
		t.Fatalf("lastError.code = %s", err.Get("code").Str)
	}
}

/* ===================== 不上屏名单的强制点（REQ-17 / DEC-96 E0） ===================== */

// 名单命中只剪观众可见层：overlay 收不到、ops 照收，且 overlaySuppressed 只在广播腿计一次。
// 这条是 REQ-25 的具名例外（同一事实、两种视图），判据必须两侧并测——只断 overlay 收不到
// 无法区分「裁剪生效」与「事件根本没广播」。
func TestOverlayPruneKeepsLocalView(t *testing.T) {
	fx := newFixtureWith(t, Options{OverlayTextBlocked: func(sub OverlaySubject) bool {
		if sub.Type != "chat.raw" {
			return false
		}
		return sub.Text == "含关键词的正文" || sub.OpenID == "stub-openid-blocked"
	}})
	fx.add(1, "")
	fx.hello(1, "overlay", nil)
	fx.add(2, "")
	fx.hello(2, "ops", nil)

	fx.hub.BroadcastEvent(sourceFrame(chatRawMessage("含关键词的正文", "stub-openid-1"), "enhancer"))
	fx.hub.BroadcastEvent(sourceFrame(chatRawMessage("普通正文", "stub-openid-blocked"), "enhancer"))
	fx.hub.BroadcastEvent(sourceFrame(chatRawMessage("要上屏的正文", "stub-openid-3"), "enhancer"))

	if got := fx.senders[1].countOf("chat.raw"); got != 1 {
		t.Fatalf("overlay 收到 %v 条 chat.raw, want 1", got)
	}
	if got := fx.senders[2].countOf("chat.raw"); got != 3 {
		t.Fatalf("ops 收到 %v 条 chat.raw, want 3（本机层必须是全量）", got)
	}
	if got := fx.hub.CountersView().Get("overlaySuppressed").Num; got != 2 {
		t.Fatalf("overlaySuppressed = %v, want 2", got)
	}
	// 环形缓冲仍是全量（本机层的历史查询不吃裁剪）
	if got := fx.hub.Buffered(); got != 3 {
		t.Fatalf("缓冲条数 = %v, want 3", got)
	}

	// 快照重放：同一份环，overlay 连接少两条，ops 连接全量；重放不重复计数
	overlaySnap := fx.hub.SnapshotPayloadFor(1, 0).Get("events").Arr
	opsSnap := fx.hub.SnapshotPayloadFor(2, 0).Get("events").Arr
	if len(overlaySnap) != 1 || len(opsSnap) != 3 {
		t.Fatalf("快照事件数 overlay/ops = %d/%d, want 1/3", len(overlaySnap), len(opsSnap))
	}
	if got := fx.hub.CountersView().Get("overlaySuppressed").Num; got != 2 {
		t.Fatalf("快照重放不该重复计数：overlaySuppressed = %v, want 2", got)
	}
}

// 谓词未接线 = 完全不裁（零名单不变量：判定失败绝不能变成「什么都不上屏」）。
func TestOverlayPruneWithoutPredicate(t *testing.T) {
	fx := newFixture(t)
	fx.add(1, "")
	fx.hello(1, "overlay", nil)
	fx.hub.BroadcastEvent(sourceFrame(chatRawMessage("含关键词的正文", "stub-openid-1"), "enhancer"))
	if got := fx.senders[1].countOf("chat.raw"); got != 1 {
		t.Fatalf("未接谓词时 overlay 收到 %v 条, want 1", got)
	}
	if got := fx.hub.CountersView().Get("overlaySuppressed").Num; got != 0 {
		t.Fatalf("未接谓词仍计数：overlaySuppressed = %v", got)
	}
}

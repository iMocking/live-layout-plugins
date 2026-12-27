// 官方通道下行业务包 → 归一化事件的映射与去重（T-3.3 / REQ-10 / REQ-16 / REQ-26）。
//
// 字段路径的取证档位写在各分支注释里，**没证到的一律不猜**：宁可计入 unparsed / malformed
// 让状态面可见（与 `internal/enhancer/mapping.go` 同一姿势），也不要造出一条看起来正常、
// 语义却错的事件——后者会直接进 REQ-17 的名单与台账。
//
// 与增强链路的三点差异：
//  1. 正文在 `data` 下（弹幕那侧 `DANMU_MSG` 是顶层 `info`），且 `cmd` 名带
//     `LIVE_OPEN_PLATFORM_` 前缀；
//  2. 身份键是**开放平台 open_id**（应用维度、非全站 uid），因此必须自带命名空间前缀，
//     否则同一张台账里 `bilibili:123`（enhancer 的 uid）与 open_id 恰好同数时会并成一个人；
//  3. `LIVE_OPEN_PLATFORM_INTERACTION_END` 不是事件而是**控制信号**（服务端停推），
//     由会话层按 game_id 比对后处置，本文件只负责把它认出来。
package openlive

import (
	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// 本通道消费的下行 cmd（前缀 LIVE_OPEN_PLATFORM_ 省略在常量名里，取值写全）。
const (
	cmdPrefix       = "LIVE_OPEN_PLATFORM_"
	cmdDM           = cmdPrefix + "DM"
	cmdGift         = cmdPrefix + "SEND_GIFT"
	cmdGuard        = cmdPrefix + "GUARD"
	cmdSuperChat    = cmdPrefix + "SUPER_CHAT"
	cmdLike         = cmdPrefix + "LIKE"
	cmdRoomEnter    = cmdPrefix + "LIVE_ROOM_ENTER"
	cmdLiveStart    = cmdPrefix + "LIVE_START"
	cmdLiveEnd      = cmdPrefix + "LIVE_END"
	cmdInteraction  = cmdPrefix + "INTERACTION_END"
	cmdVerify       = cmdPrefix + "VERIFY"
	cmdLottery      = cmdPrefix + "LOTTERY"
	cmdLotteryEnd   = cmdPrefix + "LOTTERY_END"
	cmdPunish       = cmdPrefix + "PUNISH"
	cmdAnchorCancel = cmdPrefix + "ANCHOR_CANCEL"
	cmdAnchorDelete = cmdPrefix + "ANCHOR_DELETE"
	cmdLivePaused   = cmdPrefix + "LIVE_PAUSED"
	cmdLiveResumed  = cmdPrefix + "LIVE_RESUMED"
	cmdLiveStopped  = cmdPrefix + "LIVE_STOPPED"
)

// mapNote 是「本包为什么没出事件」的内部分档（进状态面，不进事件）。
const (
	noteMapped  = ""
	noteOther   = "unparsed-cmd"
	noteBad     = "malformed-payload"
	noteDup     = "duplicate"
	noteControl = "control-cmd"
)

// defaultDedupCapacity 是去重窗口容量（形制与取值同 enhancer：4096 条约盖一分钟真房频率，
// 环形 FIFO 不做访问重排 ⇒ 超窗后的极老重复推送仍可能二次上屏，代价点名在此）。
const defaultDedupCapacity = 4096

// dedupRing 是有上限的去重集合。
type dedupRing struct {
	cap   int
	seen  map[string]bool
	order []string
}

func newDedupRing(cap int) *dedupRing {
	if cap <= 0 {
		cap = defaultDedupCapacity
	}
	return &dedupRing{cap: cap, seen: make(map[string]bool, cap), order: make([]string, 0, cap)}
}

// add 记录一枚 id 并报告它是否**已经**见过（true = 重复，调用方应丢弃）。
func (d *dedupRing) add(id string) bool {
	if id == "" {
		return false // 没有去重键时不拦：宁可重复上屏也不要漏弹幕
	}
	if d.seen[id] {
		return true
	}
	d.seen[id] = true
	d.order = append(d.order, id)
	if len(d.order) > d.cap {
		drop := d.order[0]
		d.order = d.order[1:]
		delete(d.seen, drop)
	}
	return false
}

// Len 是当前窗口内的键数（测试读）。
func (d *dedupRing) Len() int { return len(d.seen) }

// bizMessage 是一枚已解析的下行业务包（解析只做一次，控制信号与事件映射共用）。
type bizMessage struct {
	cmd  string
	data *contract.Object
}

// parseMessage 解析一枚 op=5 正文。非对象 / 无 cmd 一律 false（调用方计 malformed）。
func parseMessage(body []byte) (bizMessage, bool) {
	raw, err := contract.ParseBytes(body)
	if err != nil || !raw.IsObjectLike() || raw.IsArray() {
		return bizMessage{}, false
	}
	cmd, ok := raw.Get("cmd").Text()
	if !ok || cmd == "" {
		return bizMessage{}, false
	}
	return bizMessage{cmd: cmd, data: raw.Get("data").ObjOrEmpty()}, true
}

// interactionEndGame 取 INTERACTION_END 的 `data.game_id`（服务端停推的控制信号）。
//
// 返回形制：`(gameID, ended)` —— ended=false 表示这枚包不是停推信号；ended=true 而 gameID 为空
// 表示**信号成立但无法归因**（缺字段），调用方要把它单独计数，不能当成「没收到停推」。
//
// 会话层必须拿 game_id 跟**在场场次**比对再决定重开：同一 app_id 下并发两场时，
// 不比对就重开会把另一场的推送抢过来（T-3.4 验收点名的这条）。
func (m bizMessage) interactionEndGame() (string, bool) {
	if m.cmd != cmdInteraction {
		return "", false
	}
	v, _ := m.data.Get("game_id").Text()
	return v, true
}

// feed 是一条连接的事件流水（去重窗口按连接建，重连后重新开始）。
type feed struct {
	dedup *dedupRing

	unparsed  int
	malformed int
	dupes     int
	// control 是被认出来但**不该上屏**的包数（INTERACTION_END / VERIFY 一类）。
	control int
}

func newFeed(cap int) *feed { return &feed{dedup: newDedupRing(cap)} }

// Map 把一枚业务包映射成归一化事件载荷。event == nil 时 note 说明原因（调用方按 note 累加计数）。
func (f *feed) Map(m bizMessage) (event *contract.Object, note string) {
	switch m.cmd {
	case cmdDM:
		return f.danmu(m.data)
	case cmdGift:
		return f.gift(m.data)
	case cmdGuard:
		return f.guard(m.data)
	case cmdSuperChat:
		return f.superChat(m.data)
	case cmdLike:
		return f.like(m.data)
	case cmdRoomEnter:
		// 进场提示**不上屏**（REQ-10 把它归到干扰项，只进台账），所以是 enter.note 而不是 chat.raw。
		return f.enter(m.data)
	case cmdLiveStart:
		return liveState("started")
	case cmdLiveEnd:
		return liveState("ended")
	case cmdInteraction, cmdVerify:
		// 控制信号：认得、不当事件（INTERACTION_END 的处置在 source.go，已在此之前截走）。
		f.control++
		return nil, noteControl
	case cmdLivePaused, cmdLiveResumed, cmdLottery, cmdLotteryEnd, cmdPunish,
		cmdAnchorCancel, cmdAnchorDelete, cmdLiveStopped:
		// 本批**明确不消费**：抽奖与处罚属运营提示（无契约事件类型可落），
		// LIVE_PAUSED / LIVE_RESUMED 与 metric.live 的 started / ended 不是同一件事
		// （暂停 ≠ 关播，落到 ended 会把场次时长冻错）。计入 unparsed 而不是静默丢。
		f.unparsed++
		return nil, noteOther
	default:
		f.unparsed++
		return nil, noteOther
	}
}

func liveState(state string) (*contract.Object, string) {
	return contract.ObjectOf("t", "metric.live", "state", contract.Str(state)), noteMapped
}

// actorID 是开放平台身份键形制：`bilibili:open:<open_id>`。
//
// 为什么加前缀而不用裸 open_id：官方通道的 open_id 是**应用维度**串，与 enhancer 那路的
// `bilibili:<uid>` 不同源；两条通道在同一天里先后用过时（切源、或官方拒了改跑非官方），
// 台账与名单都按 openId 聚合，裸串会让两个 id 空间有机会撞名。
// 为什么不用 `bilibili:<uid>`：官方通道**可能不下发 uid**（文档把 uid 列为兼容字段），
// 拿它当主键就会在缺字段时整条丢；open_id 才是这一路的必填位。
func actorID(openID string) (string, bool) {
	if openID == "" {
		return "", false
	}
	return "bilibili:open:" + openID, true
}

// actorOf 从 data 取公共身份四件套（键序 = ParseActor 的输出序：openId, uid, nickname, face）。
// hasUID=false 时不写 uid 键（契约侧 Actor.uid 是可选位，写 0 会变成「有 uid 且为 0」的假账）。
func (f *feed) actorOf(d *contract.Object) (*contract.Object, bool) {
	raw, _ := d.Get("open_id").Text()
	key, ok := actorID(raw)
	if !ok {
		return nil, false
	}
	uid, hasUID := d.Get("uid").Number()
	nickname, _ := d.Get("uname").Text()
	face, _ := d.Get("face").Text()
	obj := contract.ObjectOf("openId", key)
	if hasUID && uid > 0 {
		obj.Set("uid", contract.Num(uid))
	}
	if nickname != "" {
		obj.Set("nickname", contract.Str(nickname))
	}
	if face != "" {
		obj.Set("face", contract.Str(face))
	}
	return obj, true
}

// danmu 处理 LIVE_OPEN_PLATFORM_DM。
//
// 正文键按 `text` 取；官方文档另有把内容放在 `content` 的接口族（未在本通道证到），
// 因此留第二档但**顺序不能反**：先 text 后 content。
// origin 恒 "open"（REQ-16 的两值之一，且这条链路的合规标记就是它）。
func (f *feed) danmu(d *contract.Object) (*contract.Object, string) {
	if f.dedup.add(idText(d, "msg_id", "id")) {
		f.dupes++
		return nil, noteDup
	}
	actor, ok := f.actorOf(d)
	if !ok {
		// open_id 缺失时**不**退化成 uid：两枚键不同源，退化会让同一个人出现两个身份。
		f.malformed++
		return nil, noteBad
	}
	text, ok := textField(d, "text", "content")
	if !ok {
		f.malformed++
		return nil, noteBad
	}
	return contract.ObjectOf(
		"t", "chat.raw",
		"actor", contract.ObjectValue(actor),
		"text", contract.Str(text),
		"origin", "open",
	), noteMapped
}

// gift 处理 LIVE_OPEN_PLATFORM_SEND_GIFT。
//
// coinValue 取 `gift_price`（官方文档口径「礼物价格」）；单位**未做真机联调证实**，
// 因此只透传不换算——在这里除以 100 等于把没证到的东西当成事实写进契约，
// 而 REQ-13 的达标判定直接吃它。count 取 `gift_num`，缺省按 1（连击分片会省掉这一枚）。
func (f *feed) gift(d *contract.Object) (*contract.Object, string) {
	name, ok := textField(d, "gift_name", "giftName")
	if !ok {
		f.malformed++
		return nil, noteBad
	}
	coin, hasCoin := numberField(d, "gift_price", "price", "coin_value")
	if !hasCoin {
		f.malformed++
		return nil, noteBad
	}
	count, hasCount := numberField(d, "gift_num", "num")
	if !hasCount {
		count = 1
	}
	actor, ok := f.actorOf(d)
	if !ok {
		f.malformed++
		return nil, noteBad
	}
	// ParseNormalized 对 event.gift **不要求** actor（TS 侧那列 requireActor 里没有它），
	// 带上会被契约层剥掉；留着是为了与 enhancer 同形制，也让未来的礼物台账改动不必两处改。
	return contract.ObjectOf(
		"t", "event.gift",
		"actor", contract.ObjectValue(actor),
		"giftName", contract.Str(name),
		"coinValue", contract.Num(coin),
		"count", contract.Num(count),
	), noteMapped
}

// guard 处理 LIVE_OPEN_PLATFORM_GUARD：档位词沿用现盘三档（timeline.go 同一套），
// 表外的 guard_level 一律不发——tier 是契约必填非空串，猜一档会把风控数据画成上舰。
func (f *feed) guard(d *contract.Object) (*contract.Object, string) {
	level, ok := d.Get("guard_level").Number()
	tier := guardTier(level)
	if !ok || tier == "" {
		f.malformed++
		return nil, noteBad
	}
	actor, ok := f.actorOf(d)
	if !ok {
		f.malformed++
		return nil, noteBad
	}
	ev := contract.ObjectOf(
		"t", "event.guard",
		"actor", contract.ObjectValue(actor),
		"tier", contract.Str(tier),
	)
	if months, ok := numberField(d, "num", "month"); ok && months > 0 {
		ev.Set("months", contract.Num(months))
	}
	// 官方 GUARD 不带留言；留这一枚可选位是为「同一个人上舰时带了备注」的形制变化，
	// 取不到就不写键（ParseNormalized 允许 text 缺席）。
	if text, ok := textField(d, "msg", "text"); ok {
		ev.Set("text", contract.Str(text))
	}
	return ev, noteMapped
}

// guardTier 与 enhancer 侧同表（同一套现盘档位词，两处各自声明是为了摘除构建互不影响）。
func guardTier(level float64) string {
	switch int(level) {
	case 3:
		return "舰长"
	case 2:
		return "提督"
	case 1:
		return "总督"
	default:
		return ""
	}
}

// superChat 处理 LIVE_OPEN_PLATFORM_SUPER_CHAT（amount 取 price，单位同上：透传不换算）。
func (f *feed) superChat(d *contract.Object) (*contract.Object, string) {
	amount, ok := numberField(d, "price", "amount")
	if !ok {
		f.malformed++
		return nil, noteBad
	}
	text, ok := textField(d, "message", "text")
	if !ok {
		f.malformed++
		return nil, noteBad
	}
	actor, ok := f.actorOf(d)
	if !ok {
		f.malformed++
		return nil, noteBad
	}
	return contract.ObjectOf(
		"t", "event.sc",
		"actor", contract.ObjectValue(actor),
		"amount", contract.Num(amount),
		"text", contract.Str(text),
	), noteMapped
}

// like 处理 LIVE_OPEN_PLATFORM_LIKE → metric.like（契约只要 total，且它是**累计**语义）。
//
// 官方给的是 `total_count`（本场累计点赞数），而桩源那路发的是增量口径的 total：
// 这里按「透传服务端给的累计数」处理，不做差分——差分要维护上一次读数，
// 而重连后那条基线就不可信了（宁可显示平台自己的累计数）。
func (f *feed) like(d *contract.Object) (*contract.Object, string) {
	total, ok := numberField(d, "total_count", "count", "total")
	if !ok {
		f.malformed++
		return nil, noteBad
	}
	return contract.ObjectOf("t", "metric.like", "total", contract.Num(total)), noteMapped
}

// enter 处理 LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER → enter.note（不上屏，REQ-10）。
// 解不出身份键就计入 unparsed 而不是发空壳：enter.note 要求 actor.openId 非空。
func (f *feed) enter(d *contract.Object) (*contract.Object, string) {
	if f.dedup.add(idText(d, "msg_id", "id")) {
		f.dupes++
		return nil, noteDup
	}
	actor, ok := f.actorOf(d)
	if !ok {
		f.unparsed++
		return nil, noteOther
	}
	return contract.ObjectOf("t", "enter.note", "actor", contract.ObjectValue(actor)), noteMapped
}

// idText 取去重键：官方把 msg_id 在部分接口族里发成数字、另一些发成串，
// 因此两档都吃（numberText 只认非负有限数，串则原样 trim）。
func idText(d *contract.Object, keys ...string) string {
	for _, key := range keys {
		v := d.Get(key)
		if text, ok := v.Text(); ok && text != "" {
			return text
		}
		if text := numberText(v); text != "" {
			return text
		}
	}
	return ""
}

// textField 按给定顺序取第一个非空字符串（与 numberField 同一口径：空串算缺省）。
func textField(d *contract.Object, keys ...string) (string, bool) {
	for _, key := range keys {
		if v := d.Get(key); v.IsString() && v.Str != "" {
			return v.Str, true
		}
	}
	return "", false
}

// numberField 按给定顺序取第一个有限数字字段（JS 的 `a || b` 口径：0 视作缺省——
// 指标 0 与「字段不在」在快照侧都渲染成 em dash，不必区分）。
func numberField(d *contract.Object, keys ...string) (float64, bool) {
	for _, key := range keys {
		if v := d.Get(key); v.IsFiniteNumber() && v.Num != 0 {
			return v.Num, true
		}
	}
	for _, key := range keys {
		if v := d.Get(key); v.IsFiniteNumber() {
			return v.Num, true
		}
	}
	return 0, false
}

// authReplyCode 读 AUTH_REPLY（op=8）正文里的信封 `code`。
// 正文不是 JSON 信封时返回 ok=false —— 调用方按「回执不可读」处理，不当认证成功。
func authReplyCode(body []byte) (float64, bool) {
	raw, err := contract.ParseBytes(body)
	if err != nil || !raw.IsObjectLike() {
		return 0, false
	}
	return raw.Get("code").Number()
}

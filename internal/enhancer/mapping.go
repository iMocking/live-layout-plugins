// cmd → 归一化事件的映射与去重（DEC-96 §2.7 / §2.8）
//
// 映射表只列 §2.7 逐字证到字段路径的那几枚 cmd。字段路径**没有**一手证据的一律不猜：
// 宁可计入 unparsed / malformed 让状态面可见（§2.8 取 Danmist 姿势：记下未消费的原文条数，
// 字段漂移时不静默失效），也不要造出一条看起来正常但语义错的事件。
package enhancer

import (
	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// 本批消费的 cmd 名（§2.7：弹幕是 `DANMU_MSG`，**不是** `DM`）。
const (
	cmdDanmu      = "DANMU_MSG"
	cmdGift       = "SEND_GIFT"
	cmdGiftV2     = "SEND_GIFT_V2"
	cmdGuard      = "GUARD_BUY"
	cmdUserToast  = "USER_TOAST_MSG"
	cmdSuperChat  = "SUPER_CHAT_MESSAGE"
	cmdWatched    = "WATCHED_CHANGE"
	cmdOnlineRank = "ONLINE_RANK_COUNT"
	cmdRoomFans   = "ROOM_REAL_TIME_MESSAGE_UPDATE"
	cmdInteract   = "INTERACT_WORD"
	cmdInteractV2 = "INTERACT_WORD_V2"
)

// mapNote 是「本包为什么没出事件」的内部分档（进状态面，不进事件）。
const (
	noteMapped    = ""
	noteUnparsed  = "unparsed-cmd"
	noteMalformed = "malformed-payload"
	noteDuplicate = "duplicate"
)

// defaultDedupCapacity 是去重窗口容量。
//
// 代价点名：环形 FIFO 不是 LRU（不做访问重排），4096 条 × 约 32 字节的串 ≈ 两三百 KiB 常驻；
// 超出容量后最旧那条被挤掉，于是「一条极老的重复推送」仍可能二次上屏。
// 取 4096 是因为真房弹幕频率下它能盖住约一分钟，而 comet 的重发只在断线重连时成批出现（§2.7）。
const defaultDedupCapacity = 4096

// dedupRing 是有上限的去重集合（§2.7 的去重键 = info[0][15].extra 里的 id_str）。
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

// feed 是一条连接的事件流水（去重窗口按连接建，重连后重新开始）。
type feed struct {
	dedup *dedupRing

	unparsed  int
	malformed int
	dupes     int
}

func newFeed(cap int) *feed { return &feed{dedup: newDedupRing(cap)} }

// Map 把一枚 op=5 的业务包映射成归一化事件载荷。
// 返回 event == nil 时 note 说明原因（调用方按 note 累加计数，不发事件）。
func (f *feed) Map(body []byte) (event *contract.Object, note string) {
	raw, err := contract.ParseBytes(body)
	if err != nil || !raw.IsObjectLike() || raw.IsArray() {
		f.malformed++
		return nil, noteMalformed
	}
	cmd, _ := raw.Get("cmd").Text()
	data := raw.Get("data")
	switch cmd {
	case cmdDanmu:
		return f.danmuMsg(raw)
	case cmdGift:
		return f.gift(data)
	case cmdGuard:
		return f.guard(data)
	case cmdSuperChat:
		return f.superChat(data)
	case cmdInteract:
		return f.enter(data)
	case cmdWatched:
		return f.extended(data, "watched", "num")
	case cmdOnlineRank:
		// §2.7：`ONLINE_RANK_COUNT.online_count || count`（两棒逐字吻合）。
		return f.extended(data, "online", "online_count", "count")
	case cmdRoomFans:
		// §2.7：这枚 cmd 两棒约 140s 抓包 0 次 ⇒ 现网是否还下发**未证**。
		// 这里「有就吃」：字段在且是数字才发，不做任何轮询替代（轮询在 enhancer.go 里另有一路）。
		return f.extended(data, "fans", "fans")
	case cmdGiftV2, cmdInteractV2, cmdUserToast:
		// V2 载荷只有 base64 protobuf，一手 .proto 随上游 issue #1332 一起不可读（§2.7）⇒
		// 本批不引 protobuf、不接 V2。USER_TOAST_MSG 与 GUARD_BUY 是同一件事的两次播报，
		// 接了会让上舰双计，因此明确不消费而不是「没写到表里」。
		f.unparsed++
		return nil, noteUnparsed
	default:
		f.unparsed++
		return nil, noteUnparsed
	}
}

// actor 造契约形制的 actor（键序 = ParseNormalized 的输出序：openId, uid, nickname, face）。
func actor(openID string, uid float64, hasUID bool, nickname, face string) *contract.Object {
	obj := contract.ObjectOf("openId", openID)
	if hasUID && uid > 0 {
		obj.Set("uid", contract.Num(uid))
	}
	if nickname != "" {
		obj.Set("nickname", contract.Str(nickname))
	}
	if face != "" {
		obj.Set("face", contract.Str(face))
	}
	return obj
}

// openID 是增强链路的身份键形制：`bilibili:<uid>`，游客态 `bilibili:anon:<id_str>`。
//
// 为什么不用 `"u-" + uid`（§2.7 的实测：游客态 info[2][0] **真为 0**）：
//  1. `u-0` 会把所有游客折叠成同一个人，REQ-17 的名单与台账匹配因此必然失真；
//  2. `bilibili:` 前缀让 openId 自带来源域——官方通道给的是 open_id，同一张台账里不得撞名；
//  3. 游客态退化到 id_str（每条弹幕唯一的稳定串）而不是打码昵称：昵称是**掩码显示串**，
//     拿它当身份键会让两个「爱***」变成同一人，比「同一游客出现两次键」更坏。
func openID(uid float64, idStr string) (string, bool) {
	if uid > 0 {
		return "bilibili:" + contract.FormatNumber(uid), true
	}
	if idStr != "" {
		return "bilibili:anon:" + idStr, true
	}
	return "", false
}

// danmuMsg 处理 DANMU_MSG（§2.7 的字段路径，逐条照抄，不用旧协议口径）：
// 正文 = info[1]（直接是串；`info[1][0]` 是旧协议），发送者 = info[2][0] / info[2][1]，
// 去重键 = info[0][15].extra（**字符串化的 JSON**）里的 id_str，表情在同一个 extra.emots。
func (f *feed) danmuMsg(raw *contract.Value) (*contract.Object, string) {
	// 一手形制是**顶层** info（§2.7：正文 = info[1]、发送者 = info[2]）；
	// 少数中转会把整包塞进 data 下，故留一层兜底，但顺序不能反——反过来就会把真包判成畸形。
	info := raw.Get("info")
	if !info.IsArray() {
		info = raw.Get("data").ObjOrEmpty().Get("info")
	}
	if !info.IsArray() {
		f.malformed++
		return nil, noteMalformed
	}
	text, ok := info.Index(1).Text()
	if !ok {
		f.malformed++
		return nil, noteMalformed
	}
	who := info.Index(2)
	uid, hasUID := who.Index(0).Number()
	nickname, _ := who.Index(1).Text()

	idStr := danmuIDStr(info)
	if f.dedup.add(idStr) {
		f.dupes++
		return nil, noteDuplicate
	}
	key, ok := openID(uid, idStr)
	if !ok {
		// uid=0 且无 id_str ⇒ actor.openId 无法满足 ParseActive 的非空要求（宁可漏一条也不发空键）。
		f.malformed++
		return nil, noteMalformed
	}
	// origin 只有 open / unofficial 两个合法值，本链路恒 unofficial（§3 / REQ-16）。
	return contract.ObjectOf(
		"t", "chat.raw",
		"actor", contract.ObjectValue(actor(key, uid, hasUID, nickname, "")),
		"text", contract.Str(text),
		"origin", "unofficial",
	), noteMapped
}

// danmuIDStr 取 info[0][15].extra 里的 id_str。
// extra 是**字符串化的 JSON**（§2.7），所以要二次 Parse——这是本包最容易写错的一处。
func danmuIDStr(info *contract.Value) string {
	extra, ok := info.Index(0).Index(15).ObjOrEmpty().Get("extra").Text()
	if !ok {
		return ""
	}
	v, err := contract.Parse(extra)
	if err != nil {
		return ""
	}
	id, _ := v.Get("id_str").Text()
	return id
}

// gift 处理 SEND_GIFT（**不**处理 SEND_GIFT_V2：那里只有 pb）。
//
// coinValue / count 必须给全，否则 ParseNormalized 直接把 event.gift 判 malformed；
// 阈值判定不在本包做（DEC-96：礼物达标在 hub/stage 侧走 IsGiftQualified），这里只保证载荷齐。
func (f *feed) gift(data *contract.Value) (*contract.Object, string) {
	d := data.ObjOrEmpty()
	name, ok := d.Get("giftName").Text()
	if !ok || name == "" {
		f.malformed++
		return nil, noteMalformed
	}
	coin, hasCoin := numberField(d, "coin_value", "price")
	count, hasCount := numberField(d, "num")
	if !hasCoin {
		f.malformed++
		return nil, noteMalformed
	}
	if !hasCount {
		count = 1 // 旧包在某些连击分片里省掉 num；缺省按单件（不影响达标判定的一次计数口径）
	}
	uid, hasUID := d.Get("uid").Number()
	uname, _ := d.Get("uname").Text()
	face, _ := d.Get("face").Text()
	key, ok2 := openID(numOr(uid, hasUID), "")
	if !ok2 {
		f.malformed++
		return nil, noteMalformed
	}
	return contract.ObjectOf(
		"t", "event.gift",
		"actor", contract.ObjectValue(actor(key, uid, hasUID, uname, face)),
		"giftName", contract.Str(name),
		"coinValue", contract.Num(coin),
		"count", contract.Num(count),
	), noteMapped
}

func numOr(v float64, ok bool) float64 {
	if ok {
		return v
	}
	return 0
}

// guard 处理 GUARD_BUY：tier 取 guard_level 换成现盘的中文档位词（timeline.go:52 同一套词）。
func (f *feed) guard(data *contract.Value) (*contract.Object, string) {
	d := data.ObjOrEmpty()
	level, ok := d.Get("guard_level").Number()
	tier := guardTier(level)
	if !ok || tier == "" {
		// tier 是 ParseNormalized 的必填非空串；档位词表外的一律不发（不猜新档位）。
		f.malformed++
		return nil, noteMalformed
	}
	uid, hasUID := d.Get("uid").Number()
	uname, _ := d.Get("username").Text()
	face, _ := nestedText(d, "user", "face")
	key, ok2 := openID(numOr(uid, hasUID), "")
	if !ok2 {
		f.malformed++
		return nil, noteMalformed
	}
	ev := contract.ObjectOf(
		"t", "event.guard",
		"actor", contract.ObjectValue(actor(key, uid, hasUID, uname, face)),
		"tier", contract.Str(tier),
	)
	if months, ok := d.Get("num").Number(); ok && months > 0 {
		ev.Set("months", contract.Num(months))
	}
	if text, ok := d.Get("msg").Text(); ok && text != "" {
		ev.Set("text", contract.Str(text))
	}
	return ev, noteMapped
}

// guardTier 是 §2.7 未给字段路径的地方，只按现盘已有的三档词映射，其它值返回空串（= 不发）。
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

// superChat 处理 SUPER_CHAT_MESSAGE（要 amount + text 才过得了解析）。
//
// amount 的单位**本批未证**（§2.7 没给 SC 的字段路径）⇒ 只做透传、不做换算：
// 换算是显示层的裁决，在这里除以 100 等于把没证到的东西当成事实写进契约。
func (f *feed) superChat(data *contract.Value) (*contract.Object, string) {
	d := data.ObjOrEmpty()
	amount, ok := numberField(d, "amount", "price")
	if !ok {
		f.malformed++
		return nil, noteMalformed
	}
	text, ok := d.Get("message").Text()
	if !ok {
		text, ok = d.Get("text").Text()
	}
	if !ok {
		f.malformed++
		return nil, noteMalformed
	}
	uid, hasUID := d.Get("uid").Number()
	uname, _ := d.Get("username").Text()
	face, _ := nestedText(d, "user", "face", "face_url")
	key, ok2 := openID(numOr(uid, hasUID), "")
	if !ok2 {
		f.malformed++
		return nil, noteMalformed
	}
	return contract.ObjectOf(
		"t", "event.sc",
		"actor", contract.ObjectValue(actor(key, uid, hasUID, uname, face)),
		"amount", contract.Num(amount),
		"text", contract.Str(text),
	), noteMapped
}

// enter 处理旧版 INTERACT_WORD（V2 只有 pb ⇒ 见 Map 的分支）。
//
// 选「解不出就不发」而不是发一条空壳 enter.note：enter.note 要求 actor.openId 非空，
// 拿 msg_type 当身份键会造出一个**所有人共用**的假键（§2.7 的身份键纪律），
// 而 enter.note 本来就不上屏（REQ-10 的干扰项），漏它的代价是零。
func (f *feed) enter(data *contract.Value) (*contract.Object, string) {
	d := data.ObjOrEmpty()
	uid, hasUID := d.Get("uid").Number()
	key, ok := openID(numOr(uid, hasUID), "")
	if !ok {
		f.unparsed++
		return nil, noteUnparsed
	}
	uname, _ := d.Get("uname").Text()
	face, _ := nestedText(d, "u", "face")
	return contract.ObjectOf(
		"t", "enter.note",
		"actor", contract.ObjectValue(actor(key, uid, hasUID, uname, face)),
	), noteMapped
}

// extended 造 metric.extended（key 只允许 watched/online/fans，别的 key 一律不发——
// ParseNormalized 对表外的 key 直接 bad-metric-key）。
func (f *feed) extended(data *contract.Value, key string, fields ...string) (*contract.Object, string) {
	value, ok := numberField(data.ObjOrEmpty(), fields...)
	if !ok {
		f.malformed++
		return nil, noteMalformed
	}
	return contract.ObjectOf(
		"t", "metric.extended",
		"key", contract.Str(key),
		"value", contract.Num(value),
	), noteMapped
}

// numberField 按给定顺序取第一个有限数字字段（JS 的 `a || b` 口径：0 视作缺省，
// 因为指标 0 与「字段不在」在快照侧都渲染成 em dash，不必区分）。
func numberField(obj *contract.Object, fields ...string) (float64, bool) {
	for _, key := range fields {
		if v := obj.Get(key); v.IsFiniteNumber() && v.Num != 0 {
			return v.Num, true
		}
	}
	for _, key := range fields {
		if v := obj.Get(key); v.IsFiniteNumber() {
			return v.Num, true
		}
	}
	return 0, false
}

// nestedText 沿给定键链取第一个非空字符串。
//
// B站的 actor 嵌套形制在不同 cmd 里是 user.face / u.face 两套（§2.7 只逐字证到 DANMU_MSG 的
// info[2]），这里按「取到就用、取不到就省掉该字段」处理：face 是 Actor 的可选位（REQ-35），
// 把它当成判定条件就会让整条事件被丢。
func nestedText(obj *contract.Object, keys ...string) (string, bool) {
	var v = contract.ObjectValue(obj)
	for _, key := range keys {
		v = v.Get(key)
		if text, ok := v.Text(); ok && text != "" {
			return text, true
		}
		if !v.IsObjectLike() {
			return "", false
		}
	}
	return "", false
}

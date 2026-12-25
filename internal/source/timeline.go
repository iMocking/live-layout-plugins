// 桩时间线（承接退役前的 apps/gateway/src/timeline.ts，docs/02 §4.3 / T-1.1 / REQ-25 / REQ-10 / REQ-11 / DEC-7）
//
// **纯函数**：给定 (seed, giftCoin) 就得到完全确定的步骤数组。时钟、调度、socket 都不在这里。
//
// 骨架与内容分离：骨架 = 各角色出现次数与先后（写死在下面的 *_STEPS 常量，与种子无关）；
// 内容 = 昵称 / 文本 / 数值 / 每步之间的毫秒间隔（由种子决定）。
//
// 数值纪律：源码里不出现 6~10 位裸数字（REQ-1 的字面量扫描面含 .go，由 switch 棒接线），
// 所有边界值都由 giftCoin 算出来；uid 用小整数表达「兼容位存在与否」而不是真 uid。
package source

import (
	"strconv"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// StubRoles 是 17 枚时间线角色（顺序 = ROLE_ORDER = TS 联合类型声明序）。
var StubRoles = []string{
	"live-start", "chat-raw", "chat-cmd", "guard", "gift-under", "gift-at", "gift-over",
	"gift-batch", "follow", "enter", "super-chat", "like", "extended", "degraded",
	"recovered", "pin", "live-end",
}

// 骨架常量（出现次数与节奏基数）。
const (
	ChatRawSteps   = 4
	ChatCmdSteps   = 3
	EnterSteps     = 2
	LikeSteps      = 3
	DegradedStepMS = 1000
	RecoveryGapMS  = 400
)

// 假素材：一眼假，绝不可能是真昵称 / 真房间号 / 真身份码（REQ-1）。
var viewerNicknames = []string{
	"示例观众甲", "示例观众乙", "示例观众丙", "示例观众丁", "示例观众戊", "示例观众己",
}

var giftNames = []string{"小心心", "小电视", "辣条", "大会员卡"}

var chatTexts = []string{
	"主播这局打得稳", "求讲解一下出装", "画面边框好帅", "刚进来，现在打到哪了", "这个布局是新的吗",
}

var askTexts = []string{
	"能把刚才那波复盘一下吗", "边框颜色能不能换成青色", "下一首放什么歌", "求介绍一下插件怎么用",
}

var scTexts = []string{"支持主播，一直看你打", "祝直播顺利，上舰了", "这段太精彩了"}
var guardTiers = []string{"总督", "提督", "舰长"}

// ExtendedKeys 是 §3.3 里只能来自非官方通道的三项；桩按此顺序各发一条。
var ExtendedKeys = []string{"watched", "online", "fans"}

var tagLetters = []string{"v", "k", "m", "t", "m", "q"}
var tagDigits = []string{"1", "2", "3", "4", "7", "8"}

// Step 是时间线的一步（kind 区分事件帧与链路状态帧）。
type Step struct {
	Kind             string // event / status
	AtMs             int
	Role             string
	Message          *contract.Object // kind=event
	CandidateOrdinal int              // 0 = 未设置（对应 TS 的 undefined）
	HasCandidate     bool
	Status           *contract.Object // kind=status
}

// Timeline 是一次场次的时间线。
type Timeline struct {
	Seed       float64
	GiftCoin   float64
	Steps      []Step
	SpanMs     int
	Degraded   DegradedWindow
	RoleCounts map[string]int
}

// DegradedWindow 是「至少一次断链窗口」的断言靶。
type DegradedWindow struct {
	FromMs int
	ToMs   int
}

// CandidateRefId 是候选翻牌的稳定编号；**编号跨 chat.cmd / chat.raw 合并计数**。
func CandidateRefId(kind string, ordinal int) string {
	short := "raw"
	if kind == "chat.cmd" {
		short = "cmd"
	}
	return "ask-" + short + "-" + strconv.Itoa(ordinal)
}

// ParseCandidateRefId 解析 CandidateRefId 的产物；不是候选编号时返回 (\"\", 0, false)。
func ParseCandidateRefId(refID string) (string, int, bool) {
	const prefix = "ask-"
	if !strings.HasPrefix(refID, prefix) {
		return "", 0, false
	}
	rest := refID[len(prefix):]
	for _, pair := range [][2]string{{"cmd", "chat.cmd"}, {"raw", "chat.raw"}} {
		tag := pair[0] + "-"
		if strings.HasPrefix(rest, tag) {
			digits := rest[len(tag):]
			if len(digits) < 1 || len(digits) > 4 {
				return "", 0, false
			}
			for i := 0; i < len(digits); i++ {
				if digits[i] < '0' || digits[i] > '9' {
					return "", 0, false
				}
			}
			n, err := strconv.Atoi(digits)
			if err != nil {
				return "", 0, false
			}
			return pair[1], n, true
		}
	}
	return "", 0, false
}

func makeActor(rng Rng, index int) *contract.Object {
	openID := "stub-openid-" + rngTagPair(rng, index)
	actor := contract.ObjectOf("openId", openID)
	if index%3 != 0 {
		actor.Set("uid", contract.Int(1000+index*7))
	}
	if index%4 != 3 {
		actor.Set("nickname", contract.Str(RngPick(rng, viewerNicknames)))
	}
	return actor
}

func rngTagPair(rng Rng, index int) string {
	a := RngPick(rng, tagLetters)
	b := ToString36(index + 1)
	c := RngPick(rng, tagDigits)
	return a + b + c
}

type cursor struct{ value int }

func (c *cursor) advance(rng Rng, min, max int) int {
	c.value += RngInt(rng, min, max)
	return c.value
}

func (c *cursor) set(value int) int {
	if value > c.value {
		c.value = value
	}
	return c.value
}

// BuildStubTimeline 构造桩时间线：同一个 (seed, giftCoin) 永远返回同样的步骤序列。
func BuildStubTimeline(seed, giftCoin float64) *Timeline {
	rng := CreateRng(seed)
	steps := []Step{}
	counts := map[string]int{}
	for _, role := range StubRoles {
		counts[role] = 0
	}
	cur := &cursor{}
	actorIndex := 0

	push := func(role string, atMs int, message *contract.Object, candidateOrdinal int, hasCandidate bool) {
		steps = append(steps, Step{Kind: "event", AtMs: atMs, Role: role,
			Message: message, CandidateOrdinal: candidateOrdinal, HasCandidate: hasCandidate})
		counts[role]++
	}

	/* 1) LIVE_START */
	push("live-start", cur.set(0),
		contract.ObjectOf("t", "metric.live", "state", "started"), 0, false)

	/* 2) 若干普通弹幕（干扰消息 + 翻牌候选来源，REQ-16 / DEC-19）
	   候选编号跨 chat.cmd / chat.raw 合并计数，与 Hub 的候选集合同一口径。 */
	type candidate struct {
		message *contract.Object
		ordinal int
	}
	askCandidates := []candidate{}
	askOrdinal := 0
	for i := 0; i < ChatRawSteps; i++ {
		actorIndex++
		askOrdinal++
		// 默认 enhancer 关闭，所以普通弹幕标 open；最后一条留给 unofficial 演示来源标注（REQ-16）
		origin := "open"
		if i == ChatRawSteps-1 {
			origin = "unofficial"
		}
		message := contract.ObjectOf(
			"t", "chat.raw",
			"actor", ObjectValueOf(makeActor(rng, actorIndex)),
			"text", RngPick(rng, chatTexts),
			"origin", origin,
		)
		push("chat-raw", cur.advance(rng, 600, 1800), message, askOrdinal, true)
		askCandidates = append(askCandidates, candidate{message: message, ordinal: askOrdinal})
	}
	for i := 0; i < ChatCmdSteps; i++ {
		actorIndex++
		askOrdinal++
		message := contract.ObjectOf(
			"t", "chat.cmd",
			"actor", ObjectValueOf(makeActor(rng, actorIndex)),
			"text", RngPick(rng, askTexts),
		)
		push("chat-cmd", cur.advance(rng, 500, 1500), message, askOrdinal, true)
		askCandidates = append(askCandidates, candidate{message: message, ordinal: askOrdinal})
	}

	/* 3) 上舰（四类之一，REQ-10） */
	actorIndex++
	push("guard", cur.advance(rng, 900, 2200), contract.ObjectOf(
		"t", "event.guard",
		"actor", ObjectValueOf(makeActor(rng, actorIndex)),
		"tier", RngPick(rng, guardTiers),
		"months", RngInt(rng, 1, 12),
		"text", "示例上舰留言",
	), 0, false)

	/* 3b) 新关注（DEC-20：真实通道给不了，桩里完整演示） */
	actorIndex++
	push("follow", cur.advance(rng, 600, 1600), contract.ObjectOf(
		"t", "event.follow",
		"actor", ObjectValueOf(makeActor(rng, actorIndex)),
	), 0, false)

	/* 4) 边界值礼物：阈值-1 / 阈值 / 阈值+1（REQ-11 的三条判定边界） */
	for _, boundary := range []struct {
		role string
		coin float64
	}{{"gift-under", giftCoin - 1}, {"gift-at", giftCoin}, {"gift-over", giftCoin + 1}} {
		coinValue := boundary.coin
		actorIndex++
		if coinValue < 0 {
			coinValue = 0
		}
		push(boundary.role, cur.advance(rng, 400, 1200), contract.ObjectOf(
			"t", "event.gift",
			"actor", ObjectValueOf(makeActor(rng, actorIndex)),
			"giftName", RngPick(rng, giftNames),
			// count 恒为 1：让「单件价值」与「批量总价值」两种阈值口径重合
			"coinValue", coinValue,
			"count", 1,
		), 0, false)
	}

	/* 4b) 多件礼物：单价与总价在 AC-A-12 的三档阈值下判定一致 */
	actorIndex++
	push("gift-batch", cur.advance(rng, 400, 1200), contract.ObjectOf(
		"t", "event.gift",
		"actor", ObjectValueOf(makeActor(rng, actorIndex)),
		"giftName", RngPick(rng, giftNames),
		"coinValue", 6000,
		"count", 2,
	), 0, false)

	/* 5) 进场提示（官方 LIVE_ROOM_ENTER，不上屏，REQ-10 的干扰项） */
	for i := 0; i < EnterSteps; i++ {
		actorIndex++
		push("enter", cur.advance(rng, 300, 1100), contract.ObjectOf(
			"t", "enter.note",
			"actor", ObjectValueOf(makeActor(rng, actorIndex)),
		), 0, false)
	}

	/* 6) Super Chat */
	actorIndex++
	push("super-chat", cur.advance(rng, 900, 2400), contract.ObjectOf(
		"t", "event.sc",
		"actor", ObjectValueOf(makeActor(rng, actorIndex)),
		"amount", RngInt(rng, 30, 400)*10,
		"text", RngPick(rng, scTexts),
	), 0, false)

	/* 6b) 扩展指标（§3.3 的 enhancer 三项，各一条）。
	   桩**照发**：ops 层要演示这三行必须有数据前提（AC-A-26）；
	   是否进入快照由 enhancer.enabled 门控（REQ-19 的「默认关」= 快照里是 null）。 */
	for _, key := range ExtendedKeys {
		// 抽数顺序照抄 TS：push 的实参从左到右求值 ⇒ 先走 atMs，再走 value，
		// 且 value 只抽一次（三元在 rngInt 之外，不是「先抽 880 档再抽 12 档」）。
		at := cur.advance(rng, 500, 1600)
		value := 0
		if key == "online" {
			value = RngInt(rng, 12, 300)
		} else {
			value = RngInt(rng, 880, 9999)
		}
		push("extended", at, contract.ObjectOf(
			"t", "metric.extended",
			"key", key,
			// 数值刻意保持 5 位以内：6~10 位裸数字是房间号形态（REQ-1 的扫描形态）
			"value", value,
		), 0, false)
	}

	/* 7) 点赞累计增长（严格递增的累计值，REQ-9） */
	likeTotal := RngInt(rng, 20, 200)
	for i := 0; i < LikeSteps; i++ {
		likeTotal += RngInt(rng, 5, 80)
		push("like", cur.advance(rng, 400, 1400),
			contract.ObjectOf("t", "metric.like", "total", likeTotal), 0, false)
	}

	/* 8) 一段 degraded 窗口：窗口内**不发任何事件**，这正是「最后已知值」要演示的东西（DEC-12） */
	degradedFrom := cur.advance(rng, 1200, 2600)
	degradedSpan := RngInt(rng, 4, 9) * DegradedStepMS
	steps = append(steps, Step{Kind: "status", AtMs: degradedFrom, Role: "degraded",
		Status: contract.ObjectOf(
			"kind", "stub", "state", "degraded", "degraded", true,
			"reasonCode", "stub-link-drop",
			"sinceTs", degradedFrom, "lastEventTs", degradedFrom,
		)})
	counts["degraded"]++

	/* 9) 恢复：先回 status，再补一条点赞累计，证明「恢复后自动回到实时值」（T-1.7） */
	recoveredAt := degradedFrom + degradedSpan
	steps = append(steps, Step{Kind: "status", AtMs: recoveredAt, Role: "recovered",
		Status: contract.ObjectOf(
			"kind", "stub", "state", "connected", "degraded", false,
			"reasonCode", "stub-link-restored",
			"sinceTs", recoveredAt, "lastEventTs", recoveredAt,
		)})
	counts["recovered"]++
	likeTotal += RngInt(rng, 10, 90)
	push("like", cur.set(recoveredAt+RecoveryGapMS),
		contract.ObjectOf("t", "metric.like", "total", likeTotal), 0, false)

	/* 10) 编排好的翻牌（REQ-12 / DEC-19）：目标取自真实候选表，
	   于是 refId 一定落在候选编号空间内，actor / text 与那条弹幕逐字一致。 */
	target := askCandidates[RngPickIndex(rng, len(askCandidates))]
	targetType, _ := target.message.Get("t").Text()
	push("pin", cur.advance(rng, 700, 1800), contract.ObjectOf(
		"t", "pin.ask",
		"actor", target.message.Get("actor").DeepClone(),
		"text", target.message.Get("text").DeepClone(),
		"refId", CandidateRefId(targetType, target.ordinal),
	), 0, false)

	/* 11) LIVE_END（§3.1 的 session.end 由网关在这个事件之后广播） */
	push("live-end", cur.advance(rng, 900, 2400),
		contract.ObjectOf("t", "metric.live", "state", "ended"), 0, false)

	span := 0
	if len(steps) > 0 {
		span = steps[len(steps)-1].AtMs
	}
	return &Timeline{
		Seed: seed, GiftCoin: giftCoin, Steps: steps, SpanMs: span,
		Degraded:   DegradedWindow{FromMs: degradedFrom, ToMs: recoveredAt},
		RoleCounts: counts,
	}
}

// ObjectValueOf 把 *Object 包成 *Value（nil 安全）。
func ObjectValueOf(o *contract.Object) *contract.Value { return contract.ObjectValue(o) }

// TimelineEvents 是时间线里所有事件的载荷投影（忽略时刻）。
func (t *Timeline) TimelineEvents() []*contract.Object {
	out := []*contract.Object{}
	for _, s := range t.Steps {
		if s.Kind == "event" {
			out = append(out, s.Message)
		}
	}
	return out
}

// TimelineDigest 是断言用的稳定序列化：`<atMs>#<kind>#<role>` 以 `|` 连接，不含任何随机源。
func (t *Timeline) TimelineDigest() string {
	parts := make([]string, 0, len(t.Steps))
	for _, s := range t.Steps {
		parts = append(parts, strconv.Itoa(s.AtMs)+"#"+s.Kind+"#"+s.Role)
	}
	return strings.Join(parts, "|")
}

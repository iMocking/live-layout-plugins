// 官方通道下行包 → 归一化事件的机检（T-3.3 验收方法：逐 cmd 映射 / 缺字段处置 / 去重）。
//
// 夹具用 JSON 原文而不是 Go 对象：本层要证的正是「官方 `data` 里的字段名与键序读不读得对」，
// 换成手工装配的 Object 就等于把被测对象替换成自己的假设（同 enhancer 侧 mapping 的取证姿势）。
//
// 数字一律取五位数以内：`lint:repo` 的 room-id-literal 会把 6～10 位裸数字判成房间号
// （先例见 client_test.go:26），而这里的 uid / room_id 只是形制样本，不需要真值。
package openlive

import (
	"strconv"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// msgOf 解析一枚下行正文（多数用例断的是「能不能映射」，所以解析失败直接 Fatal）。
func msgOf(t *testing.T, body string) bizMessage {
	t.Helper()
	m, ok := parseMessage([]byte(body))
	if !ok {
		t.Fatalf("夹具正文不可解析: %s", body)
	}
	return m
}

// mustMap 映射并断言成功，返回事件对象。
func mustMap(t *testing.T, f *feed, body string) *contract.Object {
	t.Helper()
	ev, note := f.Map(msgOf(t, body))
	if ev == nil {
		t.Fatalf("正文未映射: note=%q body=%s", note, body)
	}
	if note != noteMapped {
		t.Errorf("映射成功却带 note=%q", note)
	}
	return ev
}

// actorOf 取事件里的 actor 子对象（缺失时返回空对象，让断言写成「键不存在」而不是 panic）。
func actorOf(ev *contract.Object) *contract.Object {
	return ev.Get("actor").ObjOrEmpty()
}

func num(t *testing.T, v *contract.Value, key string) float64 {
	t.Helper()
	n, ok := v.Number()
	if !ok {
		t.Fatalf("%s 不是数字: %v", key, v)
	}
	return n
}

/* ------------------------------------------------------------------ *
 * 1. 逐 cmd 映射
 * ------------------------------------------------------------------ */

func TestDanmuMapsToChatRawWithNamespacedActor(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{
		"msg_id":"m-1","open_id":"open-9","uid":99887,"uname":"小张","face":"https://x/f.jpg",
		"text":"你好"}}`)
	if got := ev.Get("t").StringOr(""); got != "chat.raw" {
		t.Errorf("t = %q, want chat.raw", got)
	}
	// 身份键必须带 open 命名空间：官方 open_id 是应用维度串，与 enhancer 那路的 uid 不同源
	if got := actorOf(ev).Get("openId").StringOr(""); got != "bilibili:open:open-9" {
		t.Errorf("actor.openId = %q, want bilibili:open:open-9", got)
	}
	if got := num(t, actorOf(ev).Get("uid"), "uid"); got != 99887 {
		t.Errorf("actor.uid = %v, want 99887", got)
	}
	if got := actorOf(ev).Get("nickname").StringOr(""); got != "小张" {
		t.Errorf("actor.nickname = %q", got)
	}
	// origin 恒 "open"：REQ-16 的两值之一，也是这条链路的合规标记
	if got := ev.Get("origin").StringOr(""); got != "open" {
		t.Errorf("origin = %q, want open", got)
	}
	if got := ev.Get("text").StringOr(""); got != "你好" {
		t.Errorf("text = %q", got)
	}
}

// TestDanmuWithoutUIDStillMaps 锁「缺 uid 样本要能过」：官方把 uid 列为兼容字段，
// 拿它当必填就会在现网整条丢弹幕。
func TestDanmuWithoutUIDStillMaps(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-2","text":"hi"}}`)
	actor := actorOf(ev)
	if actor.Get("uid").Kind != contract.KindMissing {
		t.Errorf("缺 uid 时不该写出 uid 键（写 0 会变成「有 uid 且为 0」的假账）: %v", actor.Get("uid"))
	}
	if got := actor.Get("openId").StringOr(""); got != "bilibili:open:o-2" {
		t.Errorf("openId = %q", got)
	}
}

// TestDanmuRequiresOpenIDNotUID 锁那条「不退化」的判据：只有 uid 时计 malformed，
// 不退化成 uid —— 退化会让同一个人出现两个身份键。
func TestDanmuRequiresOpenIDNotUID(t *testing.T) {
	f := newFeed(0)
	ev, note := f.Map(msgOf(t, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"uid":99887,"text":"hi"}}`))
	if ev != nil || note != noteBad {
		t.Errorf("缺 open_id 应判 malformed, got ev=%v note=%q", ev, note)
	}
	if f.malformed != 1 {
		t.Errorf("feed.malformed = %d, want 1", f.malformed)
	}
}

// TestDanmuTextFieldOrder 锁 text → content 的取值顺序与「空串算缺省」。
func TestDanmuTextFieldOrder(t *testing.T) {
	base := `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-3"%s}}`
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"只有 text", `,"text":"甲"`, "甲"},
		{"只有 content", `,"content":"乙"`, "乙"},
		{"两枚都在时 text 优先", `,"text":"甲","content":"乙"`, "甲"},
		{"text 空串时退回 content", `,"text":"","content":"乙"`, "乙"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFeed(0)
			ev := mustMap(t, f, strings.Replace(base, "%s", tc.in, 1))
			if got := ev.Get("text").StringOr(""); got != tc.want {
				t.Errorf("text = %q, want %q", got, tc.want)
			}
		})
	}
	// 两枚都缺 ⇒ 不发正文为空的事件
	f := newFeed(0)
	if ev, note := f.Map(msgOf(t, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-4"}}`)); ev != nil || note != noteBad {
		t.Errorf("无正文的 DM 应判 malformed, got ev=%v note=%q", ev, note)
	}
}

// TestGiftPassesPriceThroughUnscaled 是 REQ-13 的取证档位：
// 官方 gift_price 的**单位未做真机联调证实**，所以本包只透传不换算。
// 若有人在这里除以 100，这条断言必须红（达标判定直接吃它）。
func TestGiftPassesPriceThroughUnscaled(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT","data":{
		"open_id":"o-5","gift_name":"小电视","gift_price":300,"gift_num":2}}`)
	if got := num(t, ev.Get("coinValue"), "coinValue"); got != 300 {
		t.Errorf("coinValue = %v, want 原样透传 300", got)
	}
	if got := num(t, ev.Get("count"), "count"); got != 2 {
		t.Errorf("count = %v, want 2", got)
	}
	if got := ev.Get("giftName").StringOr(""); got != "小电视" {
		t.Errorf("giftName = %q", got)
	}
}

func TestGiftCountDefaultsToOne(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT","data":{
		"open_id":"o-6","gift_name":"小花","gift_price":1}}`)
	if got := num(t, ev.Get("count"), "count"); got != 1 {
		t.Errorf("缺 gift_num 时 count = %v, want 1（连击分片会省掉这一枚）", got)
	}
}

func TestGiftNeedsNameAndPrice(t *testing.T) {
	cases := map[string]string{
		"无礼物名": `{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT","data":{"open_id":"o-7","gift_price":1}}`,
		"无价格":  `{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT","data":{"open_id":"o-8","gift_name":"x"}}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFeed(0)
			if ev, note := f.Map(msgOf(t, body)); ev != nil || note != noteBad {
				t.Errorf("got ev=%v note=%q", ev, note)
			}
		})
	}
}

// TestPriceZeroCountsAsPresentButZero 锁 numberField 的两趟口径：
// 第一趟按 JS 的 `a || b` 跳过 0，第二趟放行 0 —— 「字段在但为 0」不能当成缺字段丢整条。
func TestPriceZeroCountsAsPresentButZero(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT","data":{
		"open_id":"o-9","gift_name":"免费票","gift_price":0,"gift_num":1}}`)
	if got := num(t, ev.Get("coinValue"), "coinValue"); got != 0 {
		t.Errorf("coinValue = %v, want 0", got)
	}
}

func TestGuardTierTable(t *testing.T) {
	cases := []struct {
		level float64
		tier  string
	}{
		{3, "舰长"}, {2, "提督"}, {1, "总督"},
	}
	for _, tc := range cases {
		f := newFeed(0)
		body := `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{"open_id":"o-10","guard_level":` +
			guardLevelText(tc.level) + `,"num":3,"msg":"上舰"}}`
		ev := mustMap(t, f, body)
		if got := ev.Get("t").StringOr(""); got != "event.guard" {
			t.Errorf("t = %q", got)
		}
		if got := ev.Get("tier").StringOr(""); got != tc.tier {
			t.Errorf("guard_level %v → tier = %q, want %q", tc.level, got, tc.tier)
		}
		if got := num(t, ev.Get("months"), "months"); got != 3 {
			t.Errorf("months = %v, want 3", got)
		}
		if got := ev.Get("text").StringOr(""); got != "上舰" {
			t.Errorf("text = %q", got)
		}
	}
}

// guardLevelText 把档位写成 JSON 数（形制照 mapping 的现网读法，不写成裸多位数字）。
func guardLevelText(level float64) string {
	return strconv.Itoa(int(level))
}

func TestGuardRejectsUnknownLevel(t *testing.T) {
	// tier 是契约必填且非空串：猜一档会把风控数据画成上舰
	for _, body := range []string{
		`{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{"open_id":"o-11","guard_level":4}}`,
		`{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{"open_id":"o-12"}}`,
	} {
		f := newFeed(0)
		if ev, note := f.Map(msgOf(t, body)); ev != nil || note != noteBad {
			t.Errorf("表外档位应判 malformed: %s got ev=%v note=%q", body, ev, note)
		}
	}
}

func TestGuardOmitsOptionalKeysWhenAbsent(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{"open_id":"o-13","guard_level":3}}`)
	for _, key := range []string{"months", "text"} {
		if ev.Get(key).Kind != contract.KindMissing {
			t.Errorf("取不到的可选键 %s 不该出现在事件里: %v", key, ev.Get(key))
		}
	}
}

func TestSuperChatMapsAmountAndText(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_SUPER_CHAT","data":{
		"open_id":"o-14","price":68,"message":"打榜"}}`)
	if ev.Get("t").StringOr("") != "event.sc" {
		t.Errorf("t = %q", ev.Get("t").StringOr(""))
	}
	if got := num(t, ev.Get("amount"), "amount"); got != 68 {
		t.Errorf("amount = %v, want 68（同样是透传，不换算单位）", got)
	}
	if got := ev.Get("text").StringOr(""); got != "打榜" {
		t.Errorf("text = %q", got)
	}
	// amount 与 message 都是契约必填位，缺一即 malformed
	broken := newFeed(0)
	if ev, note := broken.Map(msgOf(t, `{"cmd":"LIVE_OPEN_PLATFORM_SUPER_CHAT","data":{"open_id":"o-15","price":1}}`)); ev != nil || note != noteBad {
		t.Errorf("无 message 的 SC 应判 malformed, got ev=%v note=%q", ev, note)
	}
}

func TestLikeTakesCumulativeTotal(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{"total_count":128}}`)
	if ev.Get("t").StringOr("") != "metric.like" {
		t.Errorf("t = %q", ev.Get("t").StringOr(""))
	}
	// 官方给的是**本场累计**数，本包按透传处理（差分要存基线，重连后基线不可信）
	if got := num(t, ev.Get("total"), "total"); got != 128 {
		t.Errorf("total = %v, want 128", got)
	}
	// 键序优先级：total_count > count > total
	second := newFeed(0)
	ev2 := mustMap(t, second, `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{"count":7,"total":9}}`)
	if got := num(t, ev2.Get("total"), "total"); got != 7 {
		t.Errorf("count 优先于 total 的次序没生效: %v", got)
	}
	if _, note := newFeed(0).Map(msgOf(t, `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{}}`)); note != noteBad {
		t.Errorf("无计数的 LIKE 应判 malformed, got note=%q", note)
	}
}

/* ------------------------------------------------------------------ *
 * 1b. DEC-113 的七处线上键位（一手形制 = blivedm `models/open_live.py`）
 *
 * 上面那批旧臂在「两档回落」里都能过——夹具本来就没放真键，所以它们只锁得住回落顺序、
 * 锁不住主键位。而现网那轮「链路健康而 `events` 恒 0」的成因恰恰是主键位读错，
 * 因此这一组把「只有真键的包」与「真键和回落位同时在场时的优先级」各钉一次。
 * ------------------------------------------------------------------ */

// TestDanmuReadsMsgKey 锁第 1 处：现网正文只在 `msg`（`open_live.py:72` 取用的就是它）。
func TestDanmuReadsMsgKey(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-21","msg":"真包形制"}}`)
	if got := ev.Get("text").StringOr(""); got != "真包形制" {
		t.Errorf("只有 msg 的 DM 应映射成功：text = %q, want 真包形制", got)
	}
	// msg 与两枚回落位同时在场 → msg 优先（顺序反了就读成回落值）
	order := newFeed(0)
	ev2 := mustMap(t, order, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{
		"open_id":"o-22","msg":"甲","text":"乙","content":"丙"}}`)
	if got := ev2.Get("text").StringOr(""); got != "甲" {
		t.Errorf("msg 优先没生效：text = %q, want 甲", got)
	}
	// msg 是空串时按缺省处理、退回 text（textField 的口径：空串算缺省）
	empty := newFeed(0)
	ev3 := mustMap(t, empty, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-23","msg":"","text":"乙"}}`)
	if got := ev3.Get("text").StringOr(""); got != "乙" {
		t.Errorf("空 msg 应退回 text：text = %q, want 乙", got)
	}
}

// TestActorUsesUfaceAndDrillsUserInfo 锁第 2、3 处：头像 `uface` 在前（`:30` 声明 / `:69` 取用），
// 而 GUARD 的身份整组在 `data.user_info` 里（`:316-322`），顶层那三枚**都不存在**——
// 改前这种包在 Go 侧一律判 malformed，等于上舰事件全丢。
func TestActorUsesUfaceAndDrillsUserInfo(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{
		"open_id":"o-24","msg":"头像档","uname":"甲","uface":"https://x/u.jpg","face":"https://x/f.jpg"}}`)
	if got := actorOf(ev).Get("face").StringOr(""); got != "https://x/u.jpg" {
		t.Errorf("uface 优先没生效：face = %q", got)
	}
	only := newFeed(0)
	ev2 := mustMap(t, only, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{
		"open_id":"o-25","msg":"回落档","face":"https://x/f.jpg"}}`)
	if got := actorOf(ev2).Get("face").StringOr(""); got != "https://x/f.jpg" {
		t.Errorf("uface 缺席时应回落 face：face = %q", got)
	}
	g := newFeed(0)
	ev3 := mustMap(t, g, `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{
		"guard_level":3,"guard_num":1,"guard_unit":"月",
		"user_info":{"open_id":"o-26","uid":1234,"uname":"乙","uface":"https://x/n.jpg"}}}`)
	actor := actorOf(ev3)
	if got := actor.Get("openId").StringOr(""); got != "bilibili:open:o-26" {
		t.Errorf("下钻 user_info 没生效：openId = %q", got)
	}
	if got := actor.Get("nickname").StringOr(""); got != "乙" {
		t.Errorf("nickname = %q, want 乙", got)
	}
	if got := actor.Get("face").StringOr(""); got != "https://x/n.jpg" {
		t.Errorf("face = %q, want 下钻后的 uface", got)
	}
	if got := num(t, actor.Get("uid"), "actor.uid"); got != 1234 {
		t.Errorf("uid = %v, want 1234", got)
	}
	// 顶层 open_id 在时**不**下钻：两枚来源同时在场以顶层为准（否则同一个人会出现两个身份键）
	top := newFeed(0)
	ev4 := mustMap(t, top, `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{
		"open_id":"o-27","guard_level":3,"user_info":{"open_id":"o-28"}}}`)
	if got := actorOf(ev4).Get("openId").StringOr(""); got != "bilibili:open:o-27" {
		t.Errorf("顶层 open_id 应优先于 user_info：openId = %q", got)
	}
}

// TestGuardMonthsHonorsUnit 锁第 4 处：`guard_unit` 非「月」时**无视** `guard_num`
// （上游字段说明把这条优先级写死了：「正常单位为“月”，如为其他内容，无视 guard_num」），
// 那一支只认显式的 month / months——把「*3天」当成月数会直接画错档位时长。
func TestGuardMonthsHonorsUnit(t *testing.T) {
	month := newFeed(0)
	ev := mustMap(t, month, `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{
		"open_id":"o-29","guard_level":3,"guard_num":7,"guard_unit":"月"}}`)
	if got := num(t, ev.Get("months"), "months"); got != 7 {
		t.Errorf("单位「月」时 months = %v, want 取 guard_num 7", got)
	}
	day := newFeed(0)
	ev2 := mustMap(t, day, `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{
		"open_id":"o-30","guard_level":3,"guard_num":7,"guard_unit":"*3天"}}`)
	if ev2.Get("months").Kind != contract.KindMissing {
		t.Errorf("单位非「月」时不该写 months: %v", ev2.Get("months"))
	}
	explicit := newFeed(0)
	ev3 := mustMap(t, explicit, `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{
		"open_id":"o-31","guard_level":3,"guard_num":7,"guard_unit":"*3天","month":2}}`)
	if got := num(t, ev3.Get("months"), "months"); got != 2 {
		t.Errorf("非月单位时只认显式 month：months = %v, want 2", got)
	}
	// guard_unit 缺席按「月」处理——这一支现网未证到（DEC-113 未证 ②），先按上游声明钉住
	absent := newFeed(0)
	ev4 := mustMap(t, absent, `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{
		"open_id":"o-32","guard_level":3,"guard_num":3}}`)
	if got := num(t, ev4.Get("months"), "months"); got != 3 {
		t.Errorf("缺 guard_unit 时 months = %v, want 3", got)
	}
}

// TestGiftAndSuperChatPrimaryKeys 锁第 5、6 处：礼物 `price`（`:244`）与 SC `rmb`（`:381`）在前。
// 两路都只透传不换算，所以读错键不只是数值错，还会把**元**读成**金瓜子**（量纲差 1000 倍）。
func TestGiftAndSuperChatPrimaryKeys(t *testing.T) {
	g := newFeed(0)
	ev := mustMap(t, g, `{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT","data":{
		"open_id":"o-33","gift_name":"小电视","price":100,"gift_price":200,"gift_num":1}}`)
	if got := num(t, ev.Get("coinValue"), "coinValue"); got != 100 {
		t.Errorf("礼物 price 优先没生效：coinValue = %v, want 100", got)
	}
	only := newFeed(0)
	ev2 := mustMap(t, only, `{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT","data":{
		"open_id":"o-34","gift_name":"小花","price":2000}}`)
	if got := num(t, ev2.Get("coinValue"), "coinValue"); got != 2000 {
		t.Errorf("只有 price 的礼物包应映射成功：coinValue = %v", got)
	}
	sc := newFeed(0)
	ev3 := mustMap(t, sc, `{"cmd":"LIVE_OPEN_PLATFORM_SUPER_CHAT","data":{
		"open_id":"o-35","rmb":68,"price":3000,"message":"打榜"}}`)
	if got := num(t, ev3.Get("amount"), "amount"); got != 68 {
		t.Errorf("SC 的 rmb 优先没生效：amount = %v, want 68（单位是元）", got)
	}
	scOnly := newFeed(0)
	ev4 := mustMap(t, scOnly, `{"cmd":"LIVE_OPEN_PLATFORM_SUPER_CHAT","data":{
		"open_id":"o-36","rmb":30,"message":"x"}}`)
	if got := num(t, ev4.Get("amount"), "amount"); got != 30 {
		t.Errorf("只有 rmb 的 SC 包应映射成功：amount = %v", got)
	}
}

// TestLikeAccumulatesDeltas 锁第 7 处：`like_count` 是**对单个用户最近 2 秒的点赞次数聚合**
// （`:440-441` 声明 / `:462` 取用），即增量；把它当累计数外显会把点赞数打回窗口大小。
func TestLikeAccumulatesDeltas(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{"like_count":5}}`)
	if got := num(t, ev.Get("total"), "total"); got != 5 {
		t.Errorf("首条增量：total = %v, want 5", got)
	}
	ev2 := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{"like_count":7}}`)
	if got := num(t, ev2.Get("total"), "total"); got != 12 {
		t.Errorf("第二条增量应进同一条流水：total = %v, want 12", got)
	}
	ev3 := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{"total_count":3}}`)
	if got := num(t, ev3.Get("total"), "total"); got != 12 {
		t.Errorf("比流水小的绝对数按陈旧读数处理：total = %v, want 12", got)
	}
	ev4 := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{"total_count":30}}`)
	if got := num(t, ev4.Get("total"), "total"); got != 30 {
		t.Errorf("更大的绝对数应被采纳：total = %v, want 30", got)
	}
	// 窗口里 0 个赞：流水不动，但事件照发（不是 malformed）
	before := f.likeTotal
	ev5 := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{"like_count":0}}`)
	if got := num(t, ev5.Get("total"), "total"); got != before {
		t.Errorf("like_count 0 不该改动流水：total = %v, want %v", got, before)
	}
}

// TestRoomEnterMapsToNonOnScreenNote 锁 REQ-10 的那条归类：进场提示**不上屏**，
// 所以它是 enter.note 而不是 chat.raw——落到 chat.raw 就等于把干扰项推给观众。
func TestRoomEnterMapsToNonOnScreenNote(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER","data":{"open_id":"o-16","uid":99887}}`)
	if got := ev.Get("t").StringOr(""); got != "enter.note" {
		t.Errorf("t = %q, want enter.note", got)
	}
	if got := actorOf(ev).Get("openId").StringOr(""); got != "bilibili:open:o-16" {
		t.Errorf("openId = %q", got)
	}
}

// TestEnterWithoutActorCountsUnparsed 与 DM 的处置不同：enter.note 要求 actor.openId 非空，
// 解不出身份键就发空壳会被契约判 bad-actor 静默丢掉，这里计入 unparsed 让它可见。
func TestEnterWithoutActorCountsUnparsed(t *testing.T) {
	f := newFeed(0)
	ev, note := f.Map(msgOf(t, `{"cmd":"LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER","data":{"uid":99887}}`))
	if ev != nil || note != noteOther {
		t.Errorf("got ev=%v note=%q, want nil/unparsed", ev, note)
	}
	if f.unparsed != 1 {
		t.Errorf("feed.unparsed = %d, want 1", f.unparsed)
	}
}

func TestLiveStartEndMapToMetricLive(t *testing.T) {
	for cmd, want := range map[string]string{"LIVE_START": "started", "LIVE_END": "ended"} {
		f := newFeed(0)
		ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_`+cmd+`","data":{}}`)
		if ev.Get("t").StringOr("") != "metric.live" || ev.Get("state").StringOr("") != want {
			t.Errorf("%s → %q/%q, want metric.live/%s", cmd, ev.Get("t").StringOr(""), ev.Get("state").StringOr(""), want)
		}
	}
}

/* ------------------------------------------------------------------ *
 * 2. 控制信号与明确不消费的 cmd
 * ------------------------------------------------------------------ */

func TestControlCmdsAreNotEvents(t *testing.T) {
	f := newFeed(0)
	for _, cmd := range []string{cmdInteraction, cmdVerify} {
		ev, note := f.Map(msgOf(t, `{"cmd":"`+cmd+`","data":{"game_id":"g-1"}}`))
		if ev != nil || note != noteControl {
			t.Errorf("%s 应作控制信号, got ev=%v note=%q", cmd, ev, note)
		}
	}
	if f.control != 2 {
		t.Errorf("feed.control = %d, want 2", f.control)
	}
}

// TestUnconsumedCmdsAreCounted 锁「不计入静默丢」：这些 cmd 本批明确不消费，
// 但必须进 unparsed 计数，否则 ops 看不出「收到了但我们没处理」。
func TestUnconsumedCmdsAreCounted(t *testing.T) {
	f := newFeed(0)
	list := []string{cmdLivePaused, cmdLiveResumed, cmdLottery, cmdLotteryEnd, cmdPunish,
		cmdAnchorCancel, cmdAnchorDelete, cmdLiveStopped}
	for _, cmd := range list {
		ev, note := f.Map(msgOf(t, `{"cmd":"`+cmd+`","data":{}}`))
		if ev != nil || note != noteOther {
			t.Errorf("%s → ev=%v note=%q", cmd, ev, note)
		}
	}
	// 表外 cmd 同档
	if ev, note := f.Map(msgOf(t, `{"cmd":"LIVE_OPEN_PLATFORM_SOMETHING_NEW","data":{}}`)); ev != nil || note != noteOther {
		t.Errorf("未知 cmd → ev=%v note=%q", ev, note)
	}
	if f.unparsed != len(list)+1 {
		t.Errorf("feed.unparsed = %d, want %d", f.unparsed, len(list)+1)
	}
}

// TestInteractionEndGameTriState 是用户裁决 3 的映射面：
// 「信号成立但无法归因」（缺 game_id）必须是第三种读数，不能读成「没收到停推」。
func TestInteractionEndGameTriState(t *testing.T) {
	cases := []struct {
		name      string
		body      string
		wantGame  string
		wantEnded bool
	}{
		{"非停推信号", `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"game_id":"g-1"}}`, "", false},
		{"停推且带 game_id", `{"cmd":"` + cmdInteraction + `","data":{"game_id":"g-1"}}`, "g-1", true},
		{"停推但缺 game_id", `{"cmd":"` + cmdInteraction + `","data":{}}`, "", true},
		{"停推但 game_id 非串", `{"cmd":"` + cmdInteraction + `","data":{"game_id":null}}`, "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			game, ended := msgOf(t, tc.body).interactionEndGame()
			if game != tc.wantGame || ended != tc.wantEnded {
				t.Errorf("got (%q,%v), want (%q,%v)", game, ended, tc.wantGame, tc.wantEnded)
			}
		})
	}
}

/* ------------------------------------------------------------------ *
 * 3. 正文解析与去重
 * ------------------------------------------------------------------ */

func TestParseMessageRejectsJunk(t *testing.T) {
	cases := map[string]string{
		"非 JSON":   `not json`,
		"数组":       `[1,2]`,
		"标量":       `7`,
		"无 cmd":    `{"data":{}}`,
		"cmd 为空串":  `{"cmd":"","data":{}}`,
		"cmd 非字符串": `{"cmd":7,"data":{}}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			if m, ok := parseMessage([]byte(body)); ok || m.cmd != "" {
				t.Errorf("畸形正文被接受: %+v", m)
			}
		})
	}
	// data 缺失时仍算解析成功（cmd 才是路由依据），由各映射自己判字段
	if _, ok := parseMessage([]byte(`{"cmd":"LIVE_OPEN_PLATFORM_LIKE"}`)); !ok {
		t.Errorf("缺 data 的正文不该整体拒掉")
	}
}

func TestDedupBlocksSecondPush(t *testing.T) {
	f := newFeed(0)
	body := `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"msg_id":"same","open_id":"o-17","text":"一条"}}`
	if _, note := f.Map(msgOf(t, body)); note != noteMapped {
		t.Fatalf("首次推送未映射: %q", note)
	}
	ev, note := f.Map(msgOf(t, body))
	if ev != nil || note != noteDup {
		t.Errorf("重复推送应判 dup, got ev=%v note=%q", ev, note)
	}
	if f.dupes != 1 {
		t.Errorf("feed.dupes = %d, want 1", f.dupes)
	}
	// 不同 msg_id 不受影响
	if _, note := f.Map(msgOf(t, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"msg_id":"other","open_id":"o-17","text":"另一条"}}`)); note != noteMapped {
		t.Errorf("不同 msg_id 被误判重复: %q", note)
	}
}

// TestNumericMsgIDAlsoDedups 锁 idText 的两档：官方在部分接口族把 msg_id 发成数字。
func TestNumericMsgIDAlsoDedups(t *testing.T) {
	f := newFeed(0)
	body := `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"msg_id":4277,"open_id":"o-18","text":"数字键"}}`
	if _, note := f.Map(msgOf(t, body)); note != noteMapped {
		t.Fatalf("首次未映射: %q", note)
	}
	if _, note := f.Map(msgOf(t, body)); note != noteDup {
		t.Errorf("数字形 msg_id 未去重: %q", note)
	}
}

// TestEmptyDedupKeyNeverBlocks 锁那条刻意的宽松：没有去重键时不拦
// （宁可重复上屏也不要漏弹幕）。
func TestEmptyDedupKeyNeverBlocks(t *testing.T) {
	f := newFeed(0)
	body := `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-19","text":"无键"}}`
	for i := 0; i < 2; i++ {
		if _, note := f.Map(msgOf(t, body)); note != noteMapped {
			t.Errorf("第 %d 次被拦: %q", i+1, note)
		}
	}
}

func TestDedupRingEviction(t *testing.T) {
	d := newDedupRing(2)
	if d.add("a") || d.add("b") {
		t.Fatal("首两次不应判重复")
	}
	if !d.add("a") {
		t.Fatal("窗口内的键应判重复")
	}
	// 容量 2 ⇒ 写入 c 时挤掉 a，于是 a 又成「新键」（代价点名在 dedupRing 注释）
	if d.add("c") {
		t.Fatal("c 是新键")
	}
	if d.Len() != 2 {
		t.Errorf("窗口大小 = %d, want 2", d.Len())
	}
	if d.add("a") {
		t.Errorf("被挤出的 a 应重新算新键（超窗后的极老重复推送仍可能二次上屏）")
	}
	// 空串永不入窗
	if d.add("") {
		t.Errorf("空去重键被拦下")
	}
}

func TestNewFeedCapacityZeroFallsBack(t *testing.T) {
	f := newFeed(0)
	if f.dedup.cap != defaultDedupCapacity {
		t.Errorf("cap = %d, want 默认 %d", f.dedup.cap, defaultDedupCapacity)
	}
}

func TestActorIDNamespacing(t *testing.T) {
	if got, ok := actorID("o-1"); !ok || got != "bilibili:open:o-1" {
		t.Errorf("actorID = %q ok=%v", got, ok)
	}
	if got, ok := actorID(""); ok || got != "" {
		t.Errorf("空 open_id 应判不可用, got %q/%v", got, ok)
	}
}

func TestAuthReplyCodeShape(t *testing.T) {
	if code, ok := authReplyCode([]byte(`{"code":0,"message":"ok"}`)); !ok || code != 0 {
		t.Errorf("正常信封 = (%v,%v)", code, ok)
	}
	if code, ok := authReplyCode([]byte(`{"code":7007,"message":"x"}`)); !ok || code != 7007 {
		t.Errorf("拒绝信封 = (%v,%v)", code, ok)
	}
	// 非 JSON / 非对象 / 无 code 都返回 ok=false：调用方按「回执不可读」处理，不当认证成功
	for _, body := range []string{`code=0`, `[{"code":0}]`, `{"message":"no code"}`} {
		if _, ok := authReplyCode([]byte(body)); ok {
			t.Errorf("不可读回执被当成有 code: %s", body)
		}
	}
}

/* ------------------------------------------------------------------ *
 * 4. 端到端：本包产出的事件必须过自己的契约
 * ------------------------------------------------------------------ */

// TestMappedEventsPassContract 是本包最要紧的一条离线断言：
// 过不了 ParseNormalized 的载荷会被 hub 按 malformed **静默丢掉**，界面上表现为
// 「链路连着、弹幕为零」。会话层在 emit 前也做同一道自校验（session.go），
// 这里独立再跑一遍，是为了让映射改动在单测层就红，而不是等到联调。
func TestMappedEventsPassContract(t *testing.T) {
	cases := []struct {
		name string
		body string
		want string
	}{
		{"弹幕", `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-20","text":"过契约","msg_id":"k-1"}}`, "chat.raw"},
		{"礼物", `{"cmd":"LIVE_OPEN_PLATFORM_SEND_GIFT","data":{"open_id":"o-21","gift_name":"小电视","gift_price":30,"gift_num":1}}`, "event.gift"},
		{"上舰", `{"cmd":"LIVE_OPEN_PLATFORM_GUARD","data":{"open_id":"o-22","guard_level":3}}`, "event.guard"},
		{"SC", `{"cmd":"LIVE_OPEN_PLATFORM_SUPER_CHAT","data":{"open_id":"o-23","price":120,"message":"榜一"}}`, "event.sc"},
		{"点赞", `{"cmd":"LIVE_OPEN_PLATFORM_LIKE","data":{"total_count":9}}`, "metric.like"},
		{"进场", `{"cmd":"LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER","data":{"open_id":"o-24"}}`, "enter.note"},
		{"开播", `{"cmd":"LIVE_OPEN_PLATFORM_LIVE_START","data":{}}`, "metric.live"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFeed(0)
			ev := mustMap(t, f, tc.body)
			res := contract.ParseNormalized(contract.ObjectValue(ev))
			if !res.OK() {
				t.Fatalf("本包自产事件被契约拒绝: ignored=%q detail=%q", res.Ignored, res.Detail)
			}
			if got := res.Event.Get("t").StringOr(""); got != tc.want {
				t.Errorf("契约侧 t = %q, want %q", got, tc.want)
			}
			// 契约输出必须带 actor 的事件真的带（gift 例外：TS 侧 requireActor 不含它）
			if tc.want != "event.gift" && tc.want != "metric.like" && tc.want != "metric.live" {
				if got := res.Event.Get("actor").ObjOrEmpty().Get("openId").StringOr(""); !strings.HasPrefix(got, "bilibili:open:") {
					t.Errorf("契约侧 actor.openId = %q", got)
				}
			}
			if tc.want == "event.gift" && res.Event.Get("actor").Kind != contract.KindMissing {
				t.Errorf("契约不该给 event.gift 写 actor 键（TS 那列 requireActor 里没有它）")
			}
		})
	}
}

// TestEventsRoundTripThroughEnvelope 锁 emit 那一步的形制：t 落到 type、payload 里不再有 t。
func TestEventsRoundTripThroughEnvelope(t *testing.T) {
	f := newFeed(0)
	ev := mustMap(t, f, `{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{"open_id":"o-25","text":"包络","msg_id":"k-2"}}`)
	envelope := contract.ToEnvelope(ev, 3, 1000, Kind)
	if got := envelope.Get("type").StringOr(""); got != "chat.raw" {
		t.Errorf("envelope.type = %q", got)
	}
	payload := envelope.Get("payload").ObjOrEmpty()
	if payload.Get("t").Kind != contract.KindMissing {
		t.Errorf("payload 里仍有 t 键（违反 §3.1 的回环不变量）")
	}
	if got := payload.Get("origin").StringOr(""); got != "open" {
		t.Errorf("payload.origin = %q", got)
	}
	if got := num(t, envelope.Get("seq"), "seq"); got != 3 {
		t.Errorf("envelope.seq = %v", got)
	}
	if got := envelope.Get("source").StringOr(""); got != Kind {
		t.Errorf("envelope.source = %q, want %q", got, Kind)
	}
}

func TestNumberFieldAndTextFieldPriority(t *testing.T) {
	v, err := contract.ParseBytes([]byte(`{"a":5,"b":7,"s":"x","n":0}`))
	if err != nil {
		t.Fatalf("夹具解析失败: %v", err)
	}
	d := v.ObjOrEmpty()
	if got, ok := numberField(d, "missing", "a", "b"); !ok || got != 5 {
		t.Errorf("numberField 优先级错: (%v,%v)", got, ok)
	}
	if _, ok := numberField(d, "missing"); ok {
		t.Errorf("不存在的键应报缺省")
	}
	if got, ok := numberField(d, "n"); !ok || got != 0 {
		t.Errorf("值为 0 的键应走第二趟放行: (%v,%v)", got, ok)
	}
	if got, ok := textField(d, "missing", "s"); !ok || got != "x" {
		t.Errorf("textField 优先级错: (%q,%v)", got, ok)
	}
	// 数字键不是字符串 ⇒ textField 不吃（避免把 uid 当昵称上屏）
	if _, ok := textField(d, "a"); ok {
		t.Errorf("textField 把数字读成了文本")
	}
}

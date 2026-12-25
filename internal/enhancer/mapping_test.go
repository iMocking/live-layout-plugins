package enhancer

import (
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

/* --------------------------- 夹具（真包形制） --------------------------- */

// danmuBody 造一枚 DANMU_MSG 的**业务包正文**（字段路径逐字照 §2.7：
// 正文在顶层 info[1]、发送者在 info[2]、去重键在 info[0][15].extra 的**字符串化 JSON** 里）。
func danmuBody(uid int, uname, text, idStr string) []byte {
	extra := contract.ObjectOf("id_str", contract.Str(idStr), "emots", contract.ObjectOf())
	slot := contract.ObjectOf("extra", contract.Str(contract.Encode(extra)))
	info0 := contract.Array(
		contract.Num(1), contract.Num(0), contract.Num(25), contract.Num(167),
		contract.Num(1600000000000), contract.Str(""), contract.Num(0), contract.Num(0),
		contract.Num(0), contract.Num(0), contract.Str(""), contract.Num(0),
		contract.ObjectValue(contract.ObjectOf()), contract.ObjectValue(contract.ObjectOf()),
		contract.ObjectValue(contract.ObjectOf()),
		contract.ObjectValue(slot), // ← index 15：去重键在这枚对象里，且值是字符串化 JSON
	)
	info2 := contract.Array(
		contract.Num(float64(uid)), contract.Str(uname),
		contract.Str("https://face.example/f.png"), contract.Num(0), contract.Num(0),
	)
	body := contract.ObjectOf(
		"cmd", "DANMU_MSG",
		"info", contract.Array(info0, contract.Str(text), info2),
	)
	return []byte(contract.Encode(body))
}

func giftBody(name string, coin, count, uid int, uname string) []byte {
	return []byte(contract.Encode(contract.ObjectOf(
		"cmd", "SEND_GIFT",
		"data", contract.ObjectOf(
			"giftName", contract.Str(name),
			"coin_value", contract.Num(float64(coin)),
			"num", contract.Num(float64(count)),
			"uid", contract.Num(float64(uid)),
			"uname", contract.Str(uname),
			"action", contract.Str("投喂"),
		),
	)))
}

func guardBody(uid int, uname string, level, months int, msg string) []byte {
	return []byte(contract.Encode(contract.ObjectOf(
		"cmd", "GUARD_BUY",
		"data", contract.ObjectOf(
			"uid", contract.Num(float64(uid)),
			"username", contract.Str(uname),
			"guard_level", contract.Num(float64(level)),
			"num", contract.Num(float64(months)),
			"msg", contract.Str(msg),
			"user", contract.ObjectOf("face", contract.Str("https://face.example/g.png")),
		),
	)))
}

func scBody(uid int, uname string, amount int, msg string) []byte {
	return []byte(contract.Encode(contract.ObjectOf(
		"cmd", "SUPER_CHAT_MESSAGE",
		"data", contract.ObjectOf(
			"uid", contract.Num(float64(uid)),
			"username", contract.Str(uname),
			"amount", contract.Num(float64(amount)),
			"message", contract.Str(msg),
			"user", contract.ObjectOf("face", contract.Str("https://face.example/s.png")),
		),
	)))
}

func interactBody(uid int, uname string) []byte {
	return []byte(contract.Encode(contract.ObjectOf(
		"cmd", "INTERACT_WORD",
		"data", contract.ObjectOf(
			"uid", contract.Num(float64(uid)),
			"uname", contract.Str(uname),
			"msg_type", contract.Num(1),
			"u", contract.ObjectOf("face", contract.Str("https://face.example/i.png")),
		),
	)))
}

func simpleCmdBody(cmd string, data *contract.Object) []byte {
	return []byte(contract.Encode(contract.ObjectOf("cmd", contract.Str(cmd), "data", contract.ObjectValue(data))))
}

/* ------------------------------- 断言辅助 ------------------------------- */

// mustNormalized 断一枚事件**原样**过 ParseNormalized（契约的键序与必填位都由它把关）。
func mustNormalized(t *testing.T, event *contract.Object) {
	t.Helper()
	if event == nil {
		t.Fatal("事件为空")
	}
	res := contract.ParseNormalized(contract.ObjectValue(event))
	if !res.OK() {
		t.Fatalf("契约拒收：%v / %s / %+v", res.Ignored, res.Detail, event)
	}
}

func assertKeys(t *testing.T, obj *contract.Object, want string) {
	t.Helper()
	if got := strings.Join(obj.Keys(), ","); got != want {
		t.Fatalf("键序 = %s, 期望 %s", got, want)
	}
}

/* --------------------------------- 用例 --------------------------------- */

// §2.7 实测：游客态 info[2][0] **真为 0**，昵称是掩码串「爱***」。
func TestDanmuGuestPassesContractWithStableKey(t *testing.T) {
	f := newFeed(0)
	event, note := f.Map(danmuBody(0, "爱***", "晚上好", "7350123456789012"))
	if note != noteMapped {
		t.Fatalf("note = %q, 期望出事件", note)
	}
	mustNormalized(t, event)
	if got := event.Get("origin").Str; got != "unofficial" {
		t.Fatalf("origin = %q, 本链路只能给 unofficial", got)
	}
	actorObj := event.Get("actor").Obj
	// 游客 uid=0 时**不许**折叠成 u-0（那会让全体游客变成同一人，REQ-17 的台账必然失真）。
	key := actorObj.Get("openId").Str
	if !strings.HasPrefix(key, "bilibili:anon:") || !strings.Contains(key, "7350123456789012") {
		t.Fatalf("游客身份键 = %q, 期望 bilibili:anon:<id_str>", key)
	}
	if actorObj.Has("uid") {
		t.Fatalf("uid=0 不该写进 actor（契约里 uid 是可选位）：%s", actorObj)
	}
	if actorObj.Get("nickname").Str != "爱***" {
		t.Fatalf("昵称 = %q", actorObj.Get("nickname").Str)
	}
	// chat.raw 的载荷键序 = ParseNormalized 的输出序。
	assertKeys(t, event, "t,actor,text,origin")
	// face 在弹幕这一路**未证**（§2.7 只逐字给到 info[2][0] 与 info[2][1]）⇒ 宁缺不猜，
	// 键直接省略（REQ-35：actor 的 nickname / face 都是可选位）。
	assertKeys(t, actorObj, "openId,nickname")
}

func TestDanmuLoginUserUsesDomainPrefixedUID(t *testing.T) {
	f := newFeed(0)
	event, _ := f.Map(danmuBody(2233, "某某", "第一条", "7350123456789013"))
	mustNormalized(t, event)
	actorObj := event.Get("actor").Obj
	if got := actorObj.Get("openId").Str; got != "bilibili:2233" {
		t.Fatalf("openId = %q, 期望 bilibili:2233（带来源域前缀，防与官方 open_id 撞名）", got)
	}
	if uid, ok := actorObj.Get("uid").Number(); !ok || uid != 2233 {
		t.Fatalf("actor.uid = %v/%v", uid, ok)
	}
}

// 去重：同一 id_str 只上一次屏（§2.7 的重放窗口）。
func TestDanmuDedupByIDStr(t *testing.T) {
	f := newFeed(0)
	first, note := f.Map(danmuBody(2233, "甲", "同一句", "7350123456789020"))
	if first == nil || note != noteMapped {
		t.Fatalf("第一条就该出事件：%v %q", first, note)
	}
	second, note := f.Map(danmuBody(2233, "甲", "同一句", "7350123456789020"))
	if second != nil {
		t.Fatal("重复 id_str 又出了一次事件")
	}
	if note != noteDuplicate {
		t.Fatalf("note = %q, 期望 duplicate", note)
	}
	if f.dupes != 1 {
		t.Fatalf("dupes = %d", f.dupes)
	}
	third, _ := f.Map(danmuBody(2233, "甲", "换一句", "7350123456789021"))
	if third == nil {
		t.Fatal("不同 id_str 被误去重")
	}
}

// 没有去重键时**不拦**（宁可重复上屏也不要漏弹幕）。
func TestDanmuWithoutIDStrIsNotDropped(t *testing.T) {
	f := newFeed(0)
	one, noteA := f.Map(danmuBody(2233, "甲", "无键", ""))
	two, noteB := f.Map(danmuBody(2233, "甲", "无键", ""))
	if one == nil || two == nil {
		t.Fatalf("无 id_str 时两条都该放行：%v / %v (%s %s)", one, two, noteA, noteB)
	}
	if got := one.Get("actor").Obj.Get("openId").Str; !strings.HasPrefix(got, "bilibili:") {
		t.Fatalf("登录态无 id_str 时的键 = %q", got)
	}
}

func TestGiftCarriesCoinAndCount(t *testing.T) {
	f := newFeed(0)
	event, note := f.Map(giftBody("小心心", 100, 3, 2233, "甲"))
	if note != noteMapped {
		t.Fatalf("note = %q", note)
	}
	mustNormalized(t, event)
	coin, ok := event.Get("coinValue").Number()
	if !ok || coin != 100 {
		t.Fatalf("coinValue = %v/%v（阈值判定在 hub 侧，但载荷必须齐）", coin, ok)
	}
	count, ok := event.Get("count").Number()
	if !ok || count != 3 {
		t.Fatalf("count = %v/%v", count, ok)
	}
}

func TestGuardTierWordsComeFromExistingVocabulary(t *testing.T) {
	f := newFeed(0)
	for _, tc := range []struct {
		level int
		want  string
	}{
		{3, "舰长"}, {2, "提督"}, {1, "总督"},
	} {
		event, _ := f.Map(guardBody(2233+tc.level, "甲", tc.level, 1, "上舰"))
		mustNormalized(t, event)
		if got := event.Get("tier").Str; got != tc.want {
			t.Fatalf("guard_level=%d → tier=%q, 期望 %q", tc.level, got, tc.want)
		}
		assertKeys(t, event, "t,actor,tier,months,text")
	}
	// 表外档位不猜新词（ParseNormalized 只吃现盘档位）。
	if event, note := f.Map(guardBody(2233, "甲", 9, 1, "")); event != nil {
		t.Fatalf("未知档位出了事件：%s", event)
	} else if note != noteMalformed {
		t.Fatalf("note = %q", note)
	}
}

func TestSuperChatKeepsAmountAndText(t *testing.T) {
	f := newFeed(0)
	event, _ := f.Map(scBody(2233, "甲", 30, "SC 正文"))
	mustNormalized(t, event)
	if amount, ok := event.Get("amount").Number(); !ok || amount != 30 {
		t.Fatalf("amount = %v/%v（单位未证 ⇒ 只透传不换算）", amount, ok)
	}
	if got := event.Get("text").Str; got != "SC 正文" {
		t.Fatalf("text = %q", got)
	}
}

func TestInteractWordLegacyBecomesEnterNoteOnly(t *testing.T) {
	f := newFeed(0)
	event, _ := f.Map(interactBody(2233, "甲"))
	mustNormalized(t, event)
	if got := event.Get("t").Str; got != "enter.note" {
		t.Fatalf("t = %q", got)
	}
	// enter.note 只要 actor（REQ-10：它不上屏，是名单/台账的干扰项）。
	assertKeys(t, event, "t,actor")
}

func TestExtendedMetricsUseOnlyContractKeys(t *testing.T) {
	f := newFeed(0)
	watched, _ := f.Map(simpleCmdBody(cmdWatched, contract.ObjectOf("num", contract.Num(1234))))
	mustNormalized(t, watched)
	if watched.Get("key").Str != "watched" {
		t.Fatalf("watched key = %q", watched.Get("key").Str)
	}
	// §2.7：online_count || count 两棒逐字吻合 ⇒ 两个字段名都要吃。
	online, _ := f.Map(simpleCmdBody(cmdOnlineRank, contract.ObjectOf("count", contract.Num(456))))
	mustNormalized(t, online)
	if got := online.Get("key").Str; got != "online" {
		t.Fatalf("online key = %q", got)
	}
	// 表外 key 一律不发（ParseNormalized 直接 bad-metric-key）。
	other, note := f.Map(simpleCmdBody("POPULARITY_CHANGED", contract.ObjectOf("num", contract.Num(9))))
	if other != nil || note != noteUnparsed {
		t.Fatalf("未知 cmd 出了事件：%v %q", other, note)
	}
}

// §2.7：V2 载荷只有 base64 protobuf，一手 .proto 不可读 ⇒ 本批明确不消费（计入未解析，不猜）。
func TestVersionedCmdsAreCountedNotGuessed(t *testing.T) {
	f := newFeed(0)
	for _, cmd := range []string{cmdInteractV2, cmdGiftV2, cmdUserToast} {
		body := simpleCmdBody(cmd, contract.ObjectOf("pb", contract.Str("CjAABggKEgZpbmZv")))
		event, note := f.Map([]byte(body))
		if event != nil {
			t.Fatalf("%s 出了事件，违背「不猜 protobuf」：%s", cmd, event)
		}
		if note != noteUnparsed {
			t.Fatalf("%s note = %q, 期望 unparsed-cmd", cmd, note)
		}
	}
	if f.unparsed != 3 {
		t.Fatalf("unparsed = %d, 期望 3", f.unparsed)
	}
}

func TestMalformedBodiesAreClassified(t *testing.T) {
	f := newFeed(0)
	if event, note := f.Map([]byte("not json at all")); event != nil || note != noteMalformed {
		t.Fatalf("非 JSON 正文 = %v/%q", event, note)
	}
	if event, note := f.Map([]byte(`[1,2]`)); event != nil || note != noteMalformed {
		t.Fatalf("顶层数组 = %v/%q", event, note)
	}
	// DANMU_MSG 缺 info 数组（旧口径 info[1][0] 的形制在这一路必须被判畸形）。
	if event, note := f.Map([]byte(`{"cmd":"DANMU_MSG","data":{"info":{"1":"x"}}}`)); event != nil || note != noteMalformed {
		t.Fatalf("info 非数组 = %v/%q", event, note)
	}
	if f.malformed != 3 {
		t.Fatalf("malformed = %d, 期望 3", f.malformed)
	}
}

// extra 是字符串化 JSON，所以要去掉引号转义后才能取到 id_str——这条是 §2.7 最易写错的一处。
func TestDanmuIDStrReadsDoubleEncodedExtra(t *testing.T) {
	info := contract.Array(
		contract.Array(
			contract.Num(1), contract.Num(0), contract.Num(0), contract.Num(0), contract.Num(0),
			contract.Num(0), contract.Num(0), contract.Num(0), contract.Num(0), contract.Num(0),
			contract.Num(0), contract.Num(0), contract.Num(0), contract.Num(0), contract.Num(0),
			contract.ObjectValue(contract.ObjectOf("extra",
				contract.Str(`{"id_str":"7350123456789099","emots":{}}`))),
		),
		contract.Str("正文"),
	)
	if got := danmuIDStr(info); got != "7350123456789099" {
		t.Fatalf("id_str = %q（extra 是字符串化 JSON，必须二次 Parse）", got)
	}
	// extra 缺失 / 不是 JSON 时返回空串，不 panic。
	bare := contract.Array(contract.Array(contract.Num(1)))
	if got := danmuIDStr(bare); got != "" {
		t.Fatalf("缺 extra 时应给空串，得到 %q", got)
	}
}

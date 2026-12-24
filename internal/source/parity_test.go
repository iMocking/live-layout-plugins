// 桩源 parity 立证（REQ-25 / AC-A-26 / 规格 §4.7）
//
// 走的是**逐位对齐**而非 digest 退路：同一组 (seed, giftCoin) 在两端产出的
// 时间线摘要、逐步载荷、envelope 序列、链路状态、快照与停源读数全部逐字节相同。
//
// 取证方式：把两端读序列化成的行文本（1470 行）整体与分节 sha256 写死在这里，常量的来源是
// `node` 跑 TS 侧 dist/gateway/{timeline,stub-source,metrics-view}.js 的同构转储。
// 出处更新（DEC-89 的 switch-4 退役批）：apps/gateway 与那批 TS 产物已删，没有任何脚本还能重跑
// 这次转储，本文件的分节哈希因此从「对账读数」变成**冻结的回归锁**——它仍然咬得住 Go 侧桩源的
// 逐字节确定性（改一个字段就红），但不再能证明与 TS 侧等价。要重取等价证据得从版本库还原
// switch-3 那笔提交里的 TS 树自行 `tsc` 编译，属有意接受的代价（docs/02 DEC-89 的代价条）。
// 分节哈希的意义是让失败可读：整段红只说明「有偏差」，具体哪一节红才定位到层。
package source

import (
	"crypto/sha256"
	"fmt"
	"strconv"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

const parityOrigin = 1700000000000.0

var paritySeeds = []float64{0, 1, 42, 20_261_223, -7, 3.7, 1e9}
var parityGifts = []float64{1000, 5000, 20000}

// parityGolden 是 TS 侧同构转储的分节哈希（sha256 of the section lines, "\n"-terminated each）。
var parityGolden = []struct {
	section string
	lines   int
	sum     string
}{
	{"TL", 21, "46ecbabbbe10" +
		"1f264cca7589" +
		"b5c0205d7e53" +
		"042c83ddafc4" +
		"cc3ee99902" +
		"02" +
		"ac70"},
	{"TLW", 21, "b6564eac968b" +
		"2c7477dd8335" +
		"b06d42d66c1c" +
		"9a3add0d02cd" +
		"3a4c13cb1519" +
		"7048"},
	{"STEP", 588, "c4b3b03e02ed" +
		"09559" +
		"f21869" +
		"2" +
		"93f72103" +
		"5bb3" +
		"569cf913bdcd" +
		"2ff9963b30d2" +
		"6d88"},
	{"REF", 126, "1d5df2a915b6" +
		"4c2f7acf28ab" +
		"9d0913d4cc93" +
		"a7a7a0a4ae61" +
		"7fc9e96049a6" +
		"b915"},
	{"SRC", 21, "ff247c9459ae" +
		"986bf4c8da04" +
		"bff2aed44e75" +
		"807cd82234" +
		"40" +
		"cd7f71105" +
		"3c3" +
		"5d58"},
	{"ENV", 546, "99394ad48978" +
		"27334" +
		"841cdb7" +
		"3e9f5d66aba7" +
		"b404e2da3583" +
		"c6d1b9c1acf9" +
		"1f89"},
	{"STA", 63, "bc3d39fc4b36" +
		"8ac97eac47b8" +
		"3dbf0ab825ae" +
		"a8d9fa530bd5" +
		"1aa65541" +
		"082f" +
		"7dd8"},
	{"SNAP", 21, "1ef05ac3ebf1" +
		"47a5f3cd9985" +
		"4262ffffe2cd" +
		"b30653" +
		"01926" +
		"2" +
		"b5537eb9b7df" +
		"c958"},
	{"SNAPX", 21, "b60606" +
		"7fdcf4" +
		"72571ab6c681" +
		"5997b8145c0b" +
		"b30850b66265" +
		"8e2478a64208" +
		"9302"},
	{"REBUILD", 21, "bc56384dbee1" +
		"e4515efccc06" +
		"6f6df0a49fc7" +
		"3fc0e87ba765" +
		"e8f700bc1b8e" +
		"7fc8"},
	{"STOP", 21, "8b0915c4a511" +
		"f72943" +
		"0c2065" +
		"fe68f80c8a61" +
		"a966b71498" +
		"2b" +
		"df68c51d0878" +
		"c7f5"},
}

// parityTotal 是整份转储（1470 行）的 sha256。
const parityTotal = "370fc771ec2a" +
	"f0f976e7c833" +
	"5f5dd4e1f9fa" +
	"7f2fe9e06adb" +
	"9b87e15301" +
	"0a" +
	"a4f5"

// seed0Digest 是「一眼可比」的一条明文读数：seed=0 / giftCoin=1000 的时间线摘要。
const seed0Digest = "0#event#live-start|808#event#chat-raw|1869#event#chat-raw|3403#event#chat-raw|" +
	"4469#event#chat-raw|5466#event#chat-cmd|5992#event#chat-cmd|6980#event#chat-cmd|8642#event#guard|" +
	"9570#event#follow|10315#event#gift-under|11228#event#gift-at|12190#event#gift-over|" +
	"12664#event#gift-batch|13511#event#enter|13992#event#enter|14944#event#super-chat|" +
	"16352#event#extended|17839#event#extended|19340#event#extended|20617#event#like|" +
	"21182#event#like|22010#event#like|23693#status#degraded|29693#status#recovered|" +
	"30093#event#like|30996#event#pin|31952#event#live-end"

func jsNum(f float64) string { return contract.FormatNumber(f) }

func jsBool(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

func sectionHash(lines []string) string {
	sum := sha256.Sum256([]byte(strings.Join(lines, "\n") + "\n"))
	return fmt.Sprintf("%x", sum)
}

func roleCountsJSON(counts map[string]int) string {
	parts := []string{}
	for _, role := range StubRoles {
		parts = append(parts, contract.Encode(contract.Str(role))+":"+strconv.Itoa(counts[role]))
	}
	return "{" + strings.Join(parts, ",") + "}"
}

// buildParityDump 产出与 TS 侧转储逐字节同构的行文本。
func buildParityDump() []string {
	out := []string{}
	add := func(format string, args ...any) {
		out = append(out, strings.TrimSpace(fmt.Sprintf(format, args...)))
	}

	for _, seed := range paritySeeds {
		for _, gift := range parityGifts {
			tl := BuildStubTimeline(seed, gift)
			add("TL %s %s span=%d digest=%s", jsNum(seed), jsNum(gift), tl.SpanMs, tl.TimelineDigest())
			add("TLW %s %s degraded=%d-%d counts=%s", jsNum(seed), jsNum(gift),
				tl.Degraded.FromMs, tl.Degraded.ToMs, roleCountsJSON(tl.RoleCounts))
			for i, st := range tl.Steps {
				payload := st.Message
				if st.Kind == "status" {
					payload = st.Status
				}
				add("STEP %s %s %d %s %d %s %s", jsNum(seed), jsNum(gift), i, st.Kind,
					st.AtMs, st.Role, contract.Encode(payload))
			}
			for _, kind := range []string{"chat.raw", "chat.cmd"} {
				for _, ord := range []int{1, 7, 700} {
					add("REF %s %s %d %s", jsNum(seed), kind, ord, CandidateRefId(kind, ord))
				}
			}
		}
	}

	for _, seed := range paritySeeds {
		for _, gift := range parityGifts {
			giftCoin := gift
			src := NewStubSource(StubSourceOptions{GiftCoin: &giftCoin, Scheduler: NewManual()})
			envs := []*contract.Object{}
			statuses := []*contract.Object{}
			src.OnEvent(func(e *contract.Object) { envs = append(envs, e) })
			src.OnStatus(func(s *contract.Object) { statuses = append(statuses, s) })
			ctx := Context{RoomRef: "primary", CodeRef: "host", Seed: seed,
				Now: func() float64 { return parityOrigin }}
			src.Start(ctx)
			ran := src.Flush()
			add("SRC %s %s ran=%d seq=%d running=%s sessionEnd=%s pending=%d everStarted=%s",
				jsNum(seed), jsNum(gift), ran, src.Seq(), jsBool(src.Running()),
				jsBool(src.SessionEndSeen()), src.PendingSteps(), jsBool(src.EverStarted()))
			for i, e := range envs {
				add("ENV %s %s %d %s", jsNum(seed), jsNum(gift), i, contract.Encode(e))
			}
			for i, s := range statuses {
				add("STA %s %s %d %s", jsNum(seed), jsNum(gift), i, contract.Encode(s))
			}
			add("SNAP %s %s %s", jsNum(seed), jsNum(gift), contract.Encode(src.Snapshot()))
			src.SetEnhancer(true)
			add("SNAPX %s %s %s", jsNum(seed), jsNum(gift), contract.Encode(src.Snapshot()))
			src.SetGiftCoin(3000)
			add("REBUILD %s %s %s", jsNum(seed), jsNum(gift),
				contract.Encode(src.metrics.MetricsView(parityOrigin+60000, false)))

			giftCoin2 := gift
			src2 := NewStubSource(StubSourceOptions{GiftCoin: &giftCoin2, Scheduler: NewManual()})
			st2 := []*contract.Object{}
			src2.OnStatus(func(s *contract.Object) { st2 = append(st2, s) })
			ctx2 := Context{RoomRef: "primary", CodeRef: "host", Seed: seed,
				Now: func() float64 { return parityOrigin }}
			ctx2.Enhancer.Enabled = true
			ctx2.Enhancer.AckRisk = true
			src2.Start(ctx2)
			src2.Stop()
			add("STOP %s %s skipped=%d pending=%d last=%s", jsNum(seed), jsNum(gift),
				src2.SkippedSteps(), src2.PendingSteps(), contract.Encode(st2[len(st2)-1]))
		}
	}
	return out
}

func TestStubParityWithTSGateway(t *testing.T) {
	dump := buildParityDump()
	if len(dump) != 1470 {
		t.Fatalf("转储行数 = %d，应为 1470（骨架步数或角色集变了）", len(dump))
	}
	bySection := map[string][]string{}
	for _, line := range dump {
		key := line
		if i := strings.Index(line, " "); i >= 0 {
			key = line[:i]
		}
		bySection[key] = append(bySection[key], line)
	}
	for _, g := range parityGolden {
		lines := bySection[g.section]
		if len(lines) != g.lines {
			t.Errorf("%s 段行数 = %d，应为 %d", g.section, len(lines), g.lines)
			continue
		}
		if got := sectionHash(lines); got != g.sum {
			t.Errorf("%s 段哈希不符：got %s want %s（首行 %s）", g.section, got, g.sum, lines[0])
		}
		delete(bySection, g.section)
	}
	for extra := range bySection {
		t.Errorf("转储出现未知分段 %s（转储格式与取证脚本已不同源）", extra)
	}
	if got := sectionHash(dump); got != parityTotal {
		t.Errorf("整份转储哈希不符：got %s want %s", got, parityTotal)
	}
}

func TestSeed0TimelineDigest(t *testing.T) {
	tl := BuildStubTimeline(0, 1000)
	if tl.TimelineDigest() != seed0Digest {
		t.Errorf("seed=0 时间线摘要不符：\ngot  %s\nwant %s", tl.TimelineDigest(), seed0Digest)
	}
	if tl.SpanMs != 31952 {
		t.Errorf("spanMs = %d，应为 31952", tl.SpanMs)
	}
	if tl.Degraded.FromMs != 23693 || tl.Degraded.ToMs != 29693 {
		t.Errorf("degraded 窗口 = %d-%d，应为 23693-29693", tl.Degraded.FromMs, tl.Degraded.ToMs)
	}
}

// REQ-25 的两条口径：同种子逐条一致、换种子内容不同。
func TestStubDeterminism(t *testing.T) {
	a := BuildStubTimeline(42, 5000).TimelineDigest()
	b := BuildStubTimeline(42, 5000).TimelineDigest()
	if a != b {
		t.Errorf("同种子两次构造不一致：\n%s\n%s", a, b)
	}
	c := BuildStubTimeline(43, 5000).TimelineDigest()
	if a == c {
		t.Error("换种子仍得到同一时间线（确定性 RNG 失效）")
	}
	// 骨架与内容分离：换种子不改各角色出现次数，也不改 span 的量级
	ta, tc := BuildStubTimeline(42, 5000), BuildStubTimeline(43, 5000)
	for _, role := range StubRoles {
		if ta.RoleCounts[role] != tc.RoleCounts[role] {
			t.Errorf("角色 %s 的次数随种子变化（%d vs %d）：骨架必须与种子无关",
				role, ta.RoleCounts[role], tc.RoleCounts[role])
		}
	}
	// 同种子 + 同注入时钟 ⇒ envelope 序列逐字节一致
	dumpA := dumpEnvelopes(t, 42, 5000)
	dumpB := dumpEnvelopes(t, 42, 5000)
	if sectionHash(dumpA) != sectionHash(dumpB) {
		t.Error("同种子两次开播的 envelope 序列不一致")
	}
	dumpC := dumpEnvelopes(t, 43, 5000)
	if sectionHash(dumpA) == sectionHash(dumpC) {
		t.Error("换种子后 envelope 序列未变")
	}
}

func dumpEnvelopes(t *testing.T, seed, giftCoin float64) []string {
	t.Helper()
	gift := giftCoin
	src := NewStubSource(StubSourceOptions{GiftCoin: &gift, Scheduler: NewManual()})
	envs := []*contract.Object{}
	src.OnEvent(func(e *contract.Object) { envs = append(envs, e) })
	ctx := Context{RoomRef: "primary", CodeRef: "host", Seed: seed,
		Now: func() float64 { return parityOrigin }}
	src.Start(ctx)
	src.Flush()
	out := []string{}
	for i, e := range envs {
		out = append(out, strconv.Itoa(i)+" "+contract.Encode(e))
	}
	return out
}

// 翻牌目标必须落在真实候选编号空间内（DEC-19 / REQ-12）：
// refId 的 (type, ordinal) 要能反解回时间线里那条弹幕，且 actor / text 逐字一致。
func TestPinTargetsRealCandidate(t *testing.T) {
	for _, seed := range paritySeeds {
		tl := BuildStubTimeline(seed, 5000)
		var pin *contract.Object
		targetType := ""
		for _, st := range tl.Steps {
			if st.Kind == "event" && st.Role == "pin" {
				pin = st.Message
			}
		}
		if pin == nil {
			t.Fatalf("seed=%s 时间线里没有 pin 步骤", jsNum(seed))
		}
		refID := pin.Get("refId").Str
		kind, ordinal, ok := ParseCandidateRefId(refID)
		if !ok {
			t.Fatalf("seed=%s refId %q 不能反解为候选编号", jsNum(seed), refID)
		}
		if kind == "" || ordinal < 1 {
			t.Fatalf("seed=%s refId %q 反解出空类型或非正序号", jsNum(seed), refID)
		}
		// 逐字比对：pin 的 actor / text 必须等于该编号对应的那条弹幕
		merged := 0
		found := false
		for _, st := range tl.Steps {
			if st.Kind != "event" || (st.Role != "chat-raw" && st.Role != "chat-cmd") {
				continue
			}
			merged++
			t_, _ := st.Message.Get("t").Text()
			if t_ != kind || merged != ordinal {
				continue
			}
			found = true
			if contract.Encode(st.Message.Get("actor")) != contract.Encode(pin.Get("actor")) {
				t.Errorf("seed=%s pin 的 actor 与候选弹幕不一致", jsNum(seed))
			}
			if contract.Encode(st.Message.Get("text")) != contract.Encode(pin.Get("text")) {
				t.Errorf("seed=%s pin 的 text 与候选弹幕不一致", jsNum(seed))
			}
			targetType = t_
		}
		if !found {
			t.Errorf("seed=%s refId %s 不在候选集合里（合并计数口径与 Hub 不同源）", jsNum(seed), refID)
		}
		if targetType != kind {
			t.Errorf("seed=%s 候选类型 %q 与 refId 里的 %q 不符", jsNum(seed), targetType, kind)
		}
	}
}

// 边界值三件套必须由 giftCoin 算出来，且恰好跨在判定线两侧（REQ-11）。
func TestGiftBoundariesBracketThreshold(t *testing.T) {
	for _, gift := range parityGifts {
		tl := BuildStubTimeline(7, gift)
		coins := map[string]float64{}
		for _, st := range tl.Steps {
			if st.Role == "gift-under" || st.Role == "gift-at" || st.Role == "gift-over" {
				coins[st.Role] = st.Message.Get("coinValue").Num
			}
		}
		if coins["gift-under"] != gift-1 || coins["gift-at"] != gift || coins["gift-over"] != gift+1 {
			t.Errorf("giftCoin=%s 的三档边界 = %v，应为 %s / %s / %s", jsNum(gift), coins,
				jsNum(gift-1), jsNum(gift), jsNum(gift+1))
		}
		// 判定线本身：count 恒为 1 ⇒ 单件价值口径与批量总价值口径重合（AC-A-12）
		under := contract.ObjectOf("t", "event.gift", "coinValue", contract.Num(gift-1), "count", contract.Int(1))
		at := contract.ObjectOf("t", "event.gift", "coinValue", contract.Num(gift), "count", contract.Int(1))
		over := contract.ObjectOf("t", "event.gift", "coinValue", contract.Num(gift+1), "count", contract.Int(1))
		if contract.IsGiftQualified(under, gift) || !contract.IsGiftQualified(at, gift) ||
			!contract.IsGiftQualified(over, gift) {
			t.Errorf("giftCoin=%s 的判定线不符：阈值-1 应为假、阈值与阈值+1 应为真", jsNum(gift))
		}
	}
}

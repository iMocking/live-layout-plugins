// 日志面用例（§4.5 的 NDJSON 形制 + REQ-34 / AC-A-28 的「进环之前就已脱敏」）
//
// 断的是对外可见形制：`/logs/export` 把 Lines() 逐行拼接落盘，runner 与 ops 面板按
// 「键序 + 末行换行」抄写；级别下限与环容量决定面板能看到多少历史；脱敏顺序决定
// 「日志不落密钥」这条闸门是真成立还是只在落盘时成立。
package logging

import (
	"strconv"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// collector 是内存 sink（默认 sink 写 stdout，用例里绝不能用）。
type collector struct {
	lines []string
}

func (c *collector) sink(line string) { c.lines = append(c.lines, line) }

// newTestLogger 固定假钟：ts 是断言面，不能取墙钟。
func newTestLogger(t *testing.T, opts Options) (*Logger, *collector) {
	t.Helper()
	got := &collector{}
	if opts.Sink == nil {
		opts.Sink = got.sink
	}
	if opts.Now == nil {
		opts.Now = func() float64 { return 1_700_000_000_000 }
	}
	return New(opts), got
}

func TestSerializeLaysBusinessFieldsBeforeFixedKeys(t *testing.T) {
	rec := Record{
		Level: LevelInfo, Ts: 1_700_000_000_000, Layer: "hub", Msg: "就绪",
		Fields: Fields("clientId", 3, "level", "伪造的下限"),
	}
	line := Serialize(rec)
	if strings.HasSuffix(line, "\n") {
		t.Errorf("Serialize 不该自带换行（换行由 sink / 导出层加）：%q", line)
	}
	value, err := contract.Parse(line)
	if err != nil {
		t.Fatalf("产物不是合法 JSON：%v", err)
	}
	obj := value.Obj
	want := []string{"clientId", "level", "ts", "layer", "msg"}
	keys := obj.Keys()
	if len(keys) != len(want) {
		t.Fatalf("键数 %d，应为 %d：%v", len(keys), len(want), keys)
	}
	for i := range want {
		if keys[i] != want[i] {
			t.Errorf("第 %d 个键 = %q，应为 %q（JS 展开保位：撞名键留在原位）", i, keys[i], want[i])
		}
	}
	// 撞名键取固定键的值，且只出现一次 —— 调用方伪造不了 level / ts / layer / msg
	if got := obj.Get("level").Str; got != LevelInfo {
		t.Errorf("level = %q，固定键必须压过业务字段", got)
	}
	if got := strings.Count(line, `"level"`); got != 1 {
		t.Errorf(`"level" 出现 %d 次，应恰为 1`, got)
	}
	// ts 必须是十进制整形制（1.7e12 会让面板与 grep 双失效）
	if !strings.Contains(line, `"ts":1700000000000`) {
		t.Errorf("ts 形制漂移：%q", line)
	}
	if got := FormatNumber(1_700_000_000_000); got != "1700000000000" {
		t.Errorf("FormatNumber = %q", got)
	}
}

func TestLevelFloorSuppressesLineButStillCounts(t *testing.T) {
	lg, got := newTestLogger(t, Options{Level: LevelWarn})
	lg.Debug("hub", "调试", nil)
	lg.Info("hub", "信息", nil)
	lg.Warn("hub", "告警", nil)
	lg.Error("hub", "错误", nil)
	if len(got.lines) != 2 {
		t.Fatalf("下限 warn 应只落两行，得到 %d 行：%v", len(got.lines), got.lines)
	}
	counts := lg.LevelCounts()
	for _, level := range levelOrder {
		if counts[level] != 1 {
			t.Errorf("%s 计数 = %d，被下限挡掉的仍须计数（否则面板的「零条」分不清没发生还是没记）",
				level, counts[level])
		}
	}
	if len(lg.Lines()) != 2 {
		t.Errorf("环里行数 %d，应与落盘一致", len(lg.Lines()))
	}
	desc := lg.Describe()
	if desc.Get("minLevel").Str != LevelWarn {
		t.Errorf("Describe.minLevel = %v", desc.Get("minLevel").Str)
	}
	if desc.Get("keptInMemory").Num != 2 {
		t.Errorf("Describe.keptInMemory = %v", desc.Get("keptInMemory").Num)
	}
}

func TestDefaultLevelIsInfoAndUnknownLevelFallsToZeroRank(t *testing.T) {
	lg, got := newTestLogger(t, Options{})
	lg.Debug("hub", "调试", nil)
	lg.Info("hub", "信息", nil)
	if len(got.lines) != 1 {
		t.Errorf("默认级别应为 info，得到 %d 行", len(got.lines))
	}
	if got := lg.Describe().Get("minLevel").Str; got != LevelInfo {
		t.Errorf("未给级别时 minLevel = %q", got)
	}
	// 未登记级别名：rank 0 ⇒ 恒低于下限，仍然计数但不进环
	lg.Log("trace", "hub", "未知级别", nil)
	if lg.LevelCounts()["trace"] != 1 {
		t.Error("未知级别名未计数")
	}
	if len(lg.Lines()) != 1 {
		t.Errorf("未知级别名进了环：%v", lg.Lines())
	}
}

func TestRingCapacityClampsToEightAndDropsOldest(t *testing.T) {
	lg, got := newTestLogger(t, Options{Level: LevelDebug, KeepLines: 1})
	if capacity := lg.Describe().Get("capacity").Num; capacity != 8 {
		t.Errorf("KeepLines=1 应被夹到下限 8，得到 %v", capacity)
	}
	for i := 1; i <= 10; i++ {
		lg.Debug("hub", "第"+strconv.Itoa(i)+"条", nil)
	}
	lines := lg.Lines()
	if len(lines) != 8 {
		t.Fatalf("环长 %d，应为 8", len(lines))
	}
	if len(got.lines) != 10 {
		t.Errorf("sink 收到 %d 行，落盘不受环长限制", len(got.lines))
	}
	if !strings.Contains(lines[0], "第3条") {
		t.Errorf("环未按丢弃最旧收口，首行 = %q", lines[0])
	}
	if !strings.Contains(lines[7], "第10条") {
		t.Errorf("环尾不是最新，末行 = %q", lines[7])
	}
	// 未给 KeepLines ⇒ 默认 200
	def, _ := newTestLogger(t, Options{Level: LevelDebug})
	if capacity := def.Describe().Get("capacity").Num; capacity != 200 {
		t.Errorf("默认容量 = %v，应为 200", capacity)
	}
}

func TestRedactionHappensBeforeRing(t *testing.T) {
	lg, got := newTestLogger(t, Options{Level: LevelDebug})
	secret := "opaquestubvalue"
	lg.Info("hub", "带 cookie 的行: Cookie: sessdata="+secret,
		Fields("sessdata", secret, "accessKey", secret, "count", 7))

	if len(got.lines) != 1 {
		t.Fatalf("行数 %d", len(got.lines))
	}
	for _, surface := range []struct {
		name string
		text string
	}{
		{"sink", got.lines[0]},
		{"Lines", strings.Join(lg.Lines(), "\n")},
		{"Records", serializeRecords(lg.Records())},
	} {
		if strings.Contains(surface.text, secret) {
			t.Errorf("%s 面回显了原值：%q", surface.name, surface.text)
		}
	}
	if !strings.Contains(got.lines[0], "Cookie=[redacted]") {
		t.Errorf("cookie 头未按形制清洗：%q", got.lines[0])
	}
	rec := lg.Records()[0]
	if got := rec.Fields.Get("sessdata").Str; got != "set(len=15)" {
		t.Errorf("凭据键应只留在在与长度，得到 %q", got)
	}
	if got := rec.Fields.Get("accessKey").Str; got != "set(len=15)" {
		t.Errorf("partial 命中的键未脱敏，得到 %q", got)
	}
	// 非敏感数字键原样保留（过度清洗会让 ops 面板失去读数）
	if rec.Fields.Get("count").Num != 7 {
		t.Errorf("count 被误清洗：%v", rec.Fields.Get("count"))
	}
	audit := lg.Audit()
	if audit.Checked != 1 {
		t.Errorf("Audit.checked = %d，应为环行数 1", audit.Checked)
	}
	if len(audit.Leaks) != 0 {
		t.Errorf("审计仍报泄露：%v", audit.Leaks)
	}
	lg.NoteRedaction()
	lg.NoteRedaction()
	if lg.Redactions() != 2 {
		t.Errorf("Redactions = %d", lg.Redactions())
	}
}

func TestRecordsAreCopiesAndByLayerFilters(t *testing.T) {
	lg, _ := newTestLogger(t, Options{Level: LevelDebug})
	lg.Info("hub", "集线", Fields("note", "n1"))
	lg.Info("filter", "名单", nil)
	if got := len(lg.ByLayer("hub")); got != 1 {
		t.Errorf("ByLayer(hub) = %d 条", got)
	}
	if got := len(lg.ByLayer("nope")); got != 0 {
		t.Errorf("未登记层名返回 %d 条", got)
	}
	// 取回的是副本：改它不得污染环
	recs := lg.Records()
	recs[0].Fields.Set("note", contract.Str("改了"))
	recs[0].Msg = "改了"
	if again := lg.Records(); again[0].Fields.Get("note").Str != "n1" || again[0].Msg != "集线" {
		t.Errorf("Records 未隔离：%v / %q", again[0].Fields.Get("note").Str, again[0].Msg)
	}
}

func TestSilentLoggerWritesNothingButKeepsErrorRank(t *testing.T) {
	lg := Silent()
	for _, level := range levelOrder {
		lg.Log(level, "hub", "静默", nil)
	}
	// Silent 的 sink 是空函数（stdout 一行都不该有），环里只留 error 级
	lines := lg.Lines()
	if len(lines) != 1 || !strings.Contains(lines[0], `"level":"error"`) {
		t.Errorf("Silent 的可见面应只剩 error 级，得到 %v", lines)
	}
	for _, level := range []string{LevelDebug, LevelInfo, LevelWarn} {
		if lg.LevelCounts()[level] != 1 {
			t.Errorf("Silent 的 %s 计数丢失", level)
		}
	}
	if got := lg.Describe().Get("minLevel").Str; got != LevelError {
		t.Errorf("Silent 的 minLevel = %q", got)
	}
}

func TestIsLogLayerMatchesDeclaredSet(t *testing.T) {
	for _, layer := range LogLayers {
		if !IsLogLayer(layer) {
			t.Errorf("层名 %q 未被识别", layer)
		}
	}
	for _, layer := range []string{"", "HUB", "transport", "transport.udp"} {
		if IsLogLayer(layer) {
			t.Errorf("非法层名 %q 被放行", layer)
		}
	}
}

func serializeRecords(recs []Record) string {
	out := make([]string, 0, len(recs))
	for _, r := range recs {
		out = append(out, Serialize(r))
	}
	return strings.Join(out, "\n")
}

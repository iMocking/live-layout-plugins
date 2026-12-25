// Package logging 是结构化日志（承接退役前的 apps/gateway/src/logging.ts，T-1.2 / DEC-26 / REQ-34 / AC-A-28）。
//
// 一行一条 JSON（NDJSON）：业务字段**先铺**、固定键（level / ts / layer / msg）后写，
// 于是字段名撞车时调用方覆盖不了那四枚。
//
// **写进内存之前就已脱敏**（redactRecord + scrubText 都在 ring 之前），否则「日志不落密钥」
// 会变成「日志在内存里落密钥」。不接任何远端上报（DEC-26）。
package logging

import (
	"fmt"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/redact"
)

// 级别名（与 TS 的 LogLevel 逐字一致）。
const (
	LevelDebug = "debug"
	LevelInfo  = "info"
	LevelWarn  = "warn"
	LevelError = "error"
)

// DefaultLogLevel 是默认级别下限。
const DefaultLogLevel = LevelInfo

// levelRank 是级别排序（debug10 / info20 / warn30 / error40）。
var levelRank = map[string]int{LevelDebug: 10, LevelInfo: 20, LevelWarn: 30, LevelError: 40}

// levelOrder 是 describe() 里 minLevel 的反查顺序（Object.keys(LEVEL_RANK) 序）。
var levelOrder = []string{LevelDebug, LevelInfo, LevelWarn, LevelError}

// LogLayers 是 12 枚层名（现读 LogLayer 联合成员，顺序 = 声明序）。
var LogLayers = []string{
	"config", "bind", "transport.ws", "transport.http", "source.stub", "hub", "pin",
	"rundown", "filter", "theme", "redact", "gateway",
}

// IsLogLayer 判定层名。
func IsLogLayer(layer string) bool { return contract.ContainsAny(LogLayers, layer) }

// Record 是一条已脱敏日志。
type Record struct {
	Level  string
	Ts     float64
	Layer  string
	Msg    string
	Fields *contract.Object
}

// Options 是构造参数（Now / Sink 是确定性注入点，测试用内存 sink）。
type Options struct {
	Now       func() float64
	Sink      func(line string)
	Level     string
	KeepLines int
}

// Logger 是网关日志器。
type Logger struct {
	mu       sync.Mutex
	now      func() float64
	sink     func(line string)
	minRank  int
	keep     int
	ring     []Record
	counts   map[string]int
	redactN  int
	levelSet string
}

// New 构造日志器（keepLines 下限 8、默认 200）。
func New(opts Options) *Logger {
	keep := 200
	if opts.KeepLines != 0 {
		keep = opts.KeepLines
	}
	if keep < 8 {
		keep = 8
	}
	level := opts.Level
	if level == "" {
		level = DefaultLogLevel
	}
	lg := &Logger{
		now: func() float64 {
			if opts.Now != nil {
				return opts.Now()
			}
			return float64(nowMillis())
		},
		sink: func(line string) {
			if opts.Sink != nil {
				opts.Sink(line)
				return
			}
			fmt.Fprint(os.Stdout, line+"\n")
		},
		minRank:  levelRank[level],
		keep:     keep,
		counts:   map[string]int{LevelDebug: 0, LevelInfo: 0, LevelWarn: 0, LevelError: 0},
		levelSet: level,
	}
	return lg
}

// Silent 是空日志器：库函数默认参数用，绝不写 stdout。
func Silent() *Logger { return New(Options{Sink: func(string) {}, Level: LevelError}) }

func nowMillis() int64 { return time.Now().UnixMilli() }

// Log 写一条（级别不足下限仍然计数，与 TS 同形制）。
func (l *Logger) Log(level, layer, msg string, fields *contract.Object) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.counts[level]++
	if levelRank[level] < l.minRank {
		return
	}
	if fields == nil {
		fields = contract.NewObject()
	}
	safeFields := redact.RedactValue(contract.ObjectValue(fields), 0).Obj
	record := Record{
		Level:  level,
		Ts:     l.now(),
		Layer:  layer,
		Msg:    redact.ScrubText(msg),
		Fields: safeFields,
	}
	l.ring = append(l.ring, record)
	for len(l.ring) > l.keep {
		l.ring = l.ring[1:]
	}
	l.sink(Serialize(record))
}

// Debug / Info / Warn / Error 是层内快捷入口。
func (l *Logger) Debug(layer, msg string, fields *contract.Object) {
	l.Log(LevelDebug, layer, msg, fields)
}
func (l *Logger) Info(layer, msg string, fields *contract.Object) {
	l.Log(LevelInfo, layer, msg, fields)
}
func (l *Logger) Warn(layer, msg string, fields *contract.Object) {
	l.Log(LevelWarn, layer, msg, fields)
}
func (l *Logger) Error(layer, msg string, fields *contract.Object) {
	l.Log(LevelError, layer, msg, fields)
}

// Fields 便于就地拼业务字段（键序 = 调用序）。
func Fields(pairs ...any) *contract.Object { return contract.ObjectOf(pairs...) }

// Lines 返回已脱敏的日志行（状态端点与测试读这个，不读原始入参）。
func (l *Logger) Lines() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]string, 0, len(l.ring))
	for _, r := range l.ring {
		out = append(out, Serialize(r))
	}
	return out
}

// Records 返回环里的记录副本。
func (l *Logger) Records() []Record {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]Record, 0, len(l.ring))
	for _, r := range l.ring {
		cp := r
		cp.Fields = r.Fields.Clone()
		out = append(out, cp)
	}
	return out
}

// ByLayer 按层筛。
func (l *Logger) ByLayer(layer string) []Record {
	out := []Record{}
	for _, r := range l.Records() {
		if r.Layer == layer {
			out = append(out, r)
		}
	}
	return out
}

// LevelCounts 是各级别条数（含被级别下限挡掉的）。
func (l *Logger) LevelCounts() map[string]int {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := map[string]int{}
	for k, v := range l.counts {
		out[k] = v
	}
	return out
}

// Audit 是自检：内存里的日志是否还有敏感形态（AC-A-28 的可执行部分）。
func (l *Logger) Audit() redact.AuditResult {
	lines := l.Lines()
	return redact.AuditLines(lines)
}

// NoteRedaction 记录脱敏层丢掉的字段值数（闸门也要能被审计）。
func (l *Logger) NoteRedaction() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.redactN++
}

// Redactions 报告脱敏计数。
func (l *Logger) Redactions() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.redactN
}

// Describe 是供 ops 面板展示的日志格式与体量（不含内容），键序 = TS 声明序。
func (l *Logger) Describe() *contract.Object {
	l.mu.Lock()
	defer l.mu.Unlock()
	minLevel := ""
	for _, k := range levelOrder {
		if levelRank[k] == l.minRank {
			minLevel = k
			break
		}
	}
	counts := contract.NewObject()
	for _, k := range levelOrder {
		counts.Set(k, contract.Int(l.counts[k]))
	}
	return contract.ObjectOf(
		"format", "ndjson",
		"keptInMemory", len(l.ring),
		"capacity", l.keep,
		"levelCounts", contract.ObjectValue(counts),
		"minLevel", minLevel,
	)
}

// Serialize 是一条记录的 NDJSON 形制：业务字段先铺，固定键后写。
func Serialize(r Record) string {
	obj := r.Fields.Clone()
	obj.Set("level", contract.Str(r.Level))
	obj.Set("ts", contract.Num(r.Ts))
	obj.Set("layer", contract.Str(r.Layer))
	obj.Set("msg", contract.Str(r.Msg))
	return contract.Encode(obj)
}

// FormatNumber 暴露给上层拼 ts（避免各处重复实现）。
func FormatNumber(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

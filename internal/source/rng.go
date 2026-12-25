// Package source 是数据源侧：种子随机、桩时间线、桩源、指标累加器与源注册表
// （承接退役前的 apps/gateway/src/{rng,timeline,metrics-view,stub-source,sources}.ts）。
//
// 确定性是这里的唯一硬要求（REQ-25 / AC-A-26）：同种子 → 逐条一致，换种子 → 内容不同。
// 因此 rng 逐位复刻 JS 的 32 位无符号溢出语义（Math.imul / >>> 0 ↔ Go uint32），
// 且本包不读时钟、不读环境（时刻一律由 ctx.now() 注入）。
package source

import "math"

// Rng 是 [0,1) 的确定性伪随机流。
type Rng func() float64

// uint32Span 是 32 位无符号数的取值跨度（2**32）。
// 与 TS 同规：不写成裸十进制字面量，6~10 位纯数字正是房间号形态（REQ-1 的扫描面含源码）。
var uint32Span = math.Pow(2, 32)

// HashSeed 把任意整数（含负数、超 32 位）压成 32 位无符号种子。
func HashSeed(seed float64) uint32 {
	s := 0.0
	if !math.IsNaN(seed) && !math.IsInf(seed, 0) {
		s = math.Trunc(seed)
	}
	// ((s % SPAN) + SPAN) % SPAN —— JS 的 % 与被除数同号，Go 的 math.Mod 同形制
	base := math.Mod(math.Mod(s, uint32Span)+uint32Span, uint32Span)
	h := uint32(base) ^ 0x9e3779b9
	h = imul(h^(h>>16), 0x85ebca6b)
	h = imul(h^(h>>13), 0xc2b2ae35)
	return h ^ (h >> 16)
}

// imul 复刻 Math.imul（32 位有符号乘积的低 32 位）。
func imul(a, b uint32) uint32 {
	return uint32(int32(a) * int32(b))
}

// CreateRng 是 mulberry32：同种子 → 同序列（REQ-25 的根）。
func CreateRng(seed float64) Rng {
	state := HashSeed(seed)
	if state == 0 {
		state = 0x6d2b79f5
	}
	return func() float64 {
		state = state + 0x6d2b79f5
		t := state
		t = imul(t^(t>>15), t|1)
		t ^= t + imul(t^(t>>7), t|61)
		return float64(t^(t>>14)) / uint32Span
	}
}

// RngInt 取 [min, max] 闭区间整数。
func RngInt(rng Rng, min, max int) int {
	if max < min {
		return min
	}
	return min + int(math.Floor(rng()*float64(max-min+1)))
}

// RngPick 从表里确定性地取一项（空表 panic，对应 TS 的 throw）。
func RngPick(rng Rng, table []string) string {
	if len(table) == 0 {
		panic("rngPick 不接受空表")
	}
	return table[int(math.Floor(rng()*float64(len(table))))%len(table)]
}

// RngPickIndex 是 RngPick 的下标版（供非字符串表复用同一枚随机口径）。
func RngPickIndex(rng Rng, n int) int {
	if n == 0 {
		panic("rngPick 不接受空表")
	}
	return int(math.Floor(rng()*float64(n))) % n
}

// ToString36 复刻 Number.prototype.toString(36)（时间线只用它拼小整数）。
func ToString36(v int) string {
	if v == 0 {
		return "0"
	}
	digits := "01234" + "56789" + "abcdefghijklmnop" + "qrstuvwxyz"
	neg := v < 0
	if neg {
		v = -v
	}
	out := ""
	for v > 0 {
		out = string(digits[v%36]) + out
		v /= 36
	}
	if neg {
		out = "-" + out
	}
	return out
}

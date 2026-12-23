// HUD 槽位几何（对应 packages/shared/src/slots.ts 的几何推导 + tokens.ts 的几何输入）
//
// 归属：用户已裁定 Go 侧**保留** `layout.slots` 越界校验（规格 §8 项 6），因此槽名集、
// 默认几何与内容包络推导规则要同源。这里只镜像参与几何推导的令牌（线宽 thin / 圆角 /
// 字号阶梯 / 画布 / 安全区比例）；颜色、字体、动效令牌与网关无关，刻意不搬（规格 §2 项 10）。
//
// 推导式照抄 slots.ts 的 `computeHudSlots`：改令牌槽位跟着走，坐标不散落成 style。
package contract

// Rect 是画布像素矩形。
type Rect struct{ X, Y, W, H int }

// SlotBox 是带叠放次序的槽位包围盒。
type SlotBox struct{ X, Y, W, H, Z int }

// GeomTokens 是参与槽位几何推导的令牌子集（默认值取自 tokens.ts 现盘）。
type GeomTokens struct {
	CanvasWidth  int
	CanvasHeight int
	CanvasLabel  string
	SafeInset    float64
	LineThin     int
	RadiusSM     int
	RadiusMD     int
	RadiusLG     int
	FontStepMD   int
	FontStepXL   int
	FontStepXXL  int
}

// DefaultGeomTokens 是 tokens.ts 的现盘取值（thin=2 / 6,12,20 / 28,48,64 / 1920x1080 / 0.05）。
var DefaultGeomTokens = GeomTokens{
	CanvasWidth:  1920,
	CanvasHeight: 1080,
	CanvasLabel:  "1920x1080",
	SafeInset:    0.05,
	LineThin:     2,
	RadiusSM:     6,
	RadiusMD:     12,
	RadiusLG:     20,
	FontStepMD:   28,
	FontStepXL:   48,
	FontStepXXL:  64,
}

// SlotNames 是六枚槽位名（顺序 = 契约顺序）。
var SlotNames = []string{"frame", "title", "metrics", "feed", "figure", "status"}

// SlotCoords 是槽位可覆写的属性集（合并、校验共用这一枚表；DEC-79）。
var SlotCoords = []string{"x", "y", "w", "h", "z"}

// IsSlotName 判定槽名。
func IsSlotName(key string) bool { return ContainsAny(SlotNames, key) }

// IsSlotCoord 判定槽位属性名。
func IsSlotCoord(coord string) bool { return ContainsAny(SlotCoords, coord) }

// JS Math.round 的形制（正数半程进位）。
func jsRound(f float64) int {
	if f >= 0 {
		return int(floorFloat(f + 0.5))
	}
	return int(floorFloat(f - 0.5))
}

func floorFloat(f float64) float64 {
	i := int64(f)
	if float64(i) > f {
		i--
	}
	return float64(i)
}

// SafeRect 复刻 tokens.ts 的 safeRect（5% 内缩）。
func (t GeomTokens) SafeRect() Rect {
	x := jsRound(float64(t.CanvasWidth) * t.SafeInset)
	y := jsRound(float64(t.CanvasHeight) * t.SafeInset)
	return Rect{X: x, Y: y, W: t.CanvasWidth - x*2, H: t.CanvasHeight - y*2}
}

// SafeRect 用默认令牌算安全区。
func SafeRect() Rect { return DefaultGeomTokens.SafeRect() }

// HudContentRect 是 HUD 内容包络：外框外边距取既有线宽 thin 令牌（DEC-72）+ 内侧 gutter（DEC-69）。
func (t GeomTokens) HudContentRect() Rect {
	inset := t.LineThin + t.RadiusLG*2
	return Rect{
		X: inset,
		Y: inset,
		W: t.CanvasWidth - inset*2,
		H: t.CanvasHeight - inset*2,
	}
}

// HudContentRect 用默认令牌算内容包络（默认 42 / 42 / 1836 / 996）。
func HudContentRect() Rect { return DefaultGeomTokens.HudContentRect() }

// ComputeHudSlots 按给定令牌表计算槽位（DEC-69 / DEC-71 / DEC-72 / DEC-74 / DEC-77 的推导式）。
func ComputeHudSlots(t GeomTokens) map[string]SlotBox {
	gutter := t.RadiusLG * 2
	railWidth := t.FontStepXXL * 6
	content := t.HudContentRect()
	contentBottom := content.Y + content.H
	rowGap := t.RadiusMD * 2

	titleHeight := t.FontStepXL + t.RadiusSM*2
	metricsHeight := t.FontStepXL + t.RadiusLG + t.RadiusSM
	statusHeight := t.FontStepMD + t.RadiusMD*2
	railLeft := content.X + content.W - railWidth
	mainWidth := content.W - railWidth - gutter
	statusTop := contentBottom - statusHeight
	metricsTop := contentBottom - metricsHeight
	figureHeight := t.FontStepXXL * 8
	figureTop := statusTop - rowGap - figureHeight
	frameInset := content.X - gutter

	return map[string]SlotBox{
		"frame":   {X: frameInset, Y: frameInset, W: content.W + gutter*2, H: content.H + gutter*2, Z: 0},
		"title":   {X: content.X, Y: content.Y, W: mainWidth, H: titleHeight, Z: 2},
		"metrics": {X: content.X, Y: metricsTop, W: mainWidth, H: metricsHeight, Z: 3},
		"feed":    {X: railLeft, Y: content.Y, W: railWidth, H: figureTop - rowGap - content.Y, Z: 4},
		"figure":  {X: railLeft, Y: figureTop, W: railWidth, H: figureHeight, Z: 1},
		"status":  {X: railLeft, Y: statusTop, W: railWidth, H: statusHeight, Z: 5},
	}
}

// HudSlots 是默认槽位表。
func HudSlots() map[string]SlotBox { return ComputeHudSlots(DefaultGeomTokens) }

// IsInsideSafe 判定包围盒是否整体落在给定矩形内。
func IsInsideSafe(box Rect, rect Rect) bool {
	return box.X >= rect.X &&
		box.Y >= rect.Y &&
		box.X+box.W <= rect.X+rect.W &&
		box.Y+box.H <= rect.Y+rect.H
}

// SlotBoxObject 把槽位投影成 JSON（键序 x,y,w,h,z）。
func (b SlotBox) SlotBoxObject() *Object {
	return ObjectOf("x", b.X, "y", b.Y, "w", b.W, "h", b.H, "z", b.Z)
}

// mergeBox 逐坐标叠覆写：只有 number 形制的覆写生效（对应 slots.ts 的 mergeBox）。
func mergeBox(base SlotBox, patch *Value) SlotBox {
	out := base
	if patch == nil || !patch.IsObjectLike() || patch.IsArray() {
		return out
	}
	for _, coord := range SlotCoords {
		v := patch.Obj.Get(coord)
		if !v.IsNumber() {
			continue
		}
		switch coord {
		case "x":
			out.X = int(v.Num)
		case "y":
			out.Y = int(v.Num)
		case "w":
			out.W = int(v.Num)
		case "h":
			out.H = int(v.Num)
		case "z":
			out.Z = int(v.Num)
		}
	}
	return out
}

// MergeSlotOverrides 是覆写的**唯一合并函数**（DEC-79）：resolveSlots 与配置校验都只能经这里。
func MergeSlotOverrides(base map[string]SlotBox, overrides *Value) map[string]SlotBox {
	out := map[string]SlotBox{}
	for _, name := range SlotNames {
		var patch *Value
		if overrides != nil && overrides.IsObjectLike() && !overrides.IsArray() {
			patch = overrides.Obj.Get(name)
		}
		out[name] = mergeBox(base[name], patch)
	}
	return out
}

// ResolveSlots 把配置里的槽位覆写叠到默认基表（REQ-27）。
func ResolveSlots(overrides *Value) map[string]SlotBox {
	return MergeSlotOverrides(HudSlots(), overrides)
}

// DefaultSlotZ 是各槽的默认叠放次序。
func DefaultSlotZ() map[string]int {
	slots := HudSlots()
	out := map[string]int{}
	for _, name := range SlotNames {
		out[name] = slots[name].Z
	}
	return out
}

// SafeAreaViolations 返回越出给定矩形（默认 5% 安全区）的槽位描述（T-0.2 的断言入口）。
//
// 注意：HUD 默认信息槽按 DEC-69 / DEC-72 落在内容包络，较 5% 安全区四边**外扩**，
// 因此按默认安全区调用会报出几乎全部槽位（预期现态，条数随槽位数走，不是不变量）。
func SafeAreaViolations(slots map[string]SlotBox, rect Rect) []string {
	out := []string{}
	for _, name := range SlotNames {
		box, ok := slots[name]
		if !ok {
			out = append(out, name+": 坐标不是有限数值")
			continue
		}
		if box.X < 0 || box.Y < 0 || box.W < 0 || box.H < 0 {
			out = append(out, name+": 坐标必须是非负整数")
			continue
		}
		if box.W <= 0 || box.H <= 0 {
			out = append(out, name+": 宽高必须为正")
			continue
		}
		if !IsInsideSafe(Rect{X: box.X, Y: box.Y, W: box.W, H: box.H}, rect) {
			out = append(out, name+": 包围盒越出安全区")
		}
	}
	return out
}

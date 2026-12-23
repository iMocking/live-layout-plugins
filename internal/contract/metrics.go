// 指标白名单（对应 packages/shared/src/metrics.ts，REQ-9 / REQ-14 / REQ-19 / DEC-10 / DEC-20 / DEC-79）
//
// 归属：两端各有一份需同源。顺序即 HUD 展示顺序；三枚派生集**由字段表过滤得到**，
// 不另抄结果名单（规格 §3.4 的「派生关系也要写进去」）。
//
// TS 侧 `OVERLAY_METRIC_KEYS ... as const satisfies readonly MetricKey[]` 的编译期锁在 Go
// 没有等价物（规格 §2 项 3）⇒ 这里靠下面的测试对账，不得声称 Go 也有编译期挡禁集。
package contract

// MetricKey 是白名单键的类型别名（Go 侧只是 string，判定走 IsMetricKey）。
type MetricKey = string

// MetricKeys 是白名单十项的**键序**（= 展示顺序 = snapshot 的键序）。
var MetricKeys = []MetricKey{
	"likeTotal",
	"guardCount",
	"giftQualifiedCount",
	"superChatCount",
	"liveDuration",
	"pinText",
	"followCount",
	"watched",
	"online",
	"fans",
}

// OverlayMetricKeys 是观众可见层**允许**出现的七项（REQ-19 的类型面）。
// 它与 MetricWhitelist 的 layer 字段必须逐项一致，由本包测试对账。
var OverlayMetricKeys = []MetricKey{
	"likeTotal",
	"guardCount",
	"giftQualifiedCount",
	"superChatCount",
	"liveDuration",
	"pinText",
	"followCount",
}

// OfficialMessageTypes 是官方长连消息类型名（仅作映射标注，不代表已联调）。
var OfficialMessageTypes = []string{
	"LIVE_OPEN_PLATFORM_DM",
	"SEND_GIFT",
	"GUARD",
	"SUPER_CHAT",
	"LIKE",
	"LIVE_ROOM_ENTER",
	"LIVE_START",
	"LIVE_END",
}

// EnhancerEventTypes 是非官方通道事件名（enhancer 专用，默认关）。
var EnhancerEventTypes = []string{
	"WATCHED_CHANGE",
	"ONLINE_RANK_COUNT",
	"ROOM_REAL_TIME_MESSAGE_UPDATE",
}

// MetricDefinition 是白名单的一行（九字段，字段序与 TS 接口声明一致）。
type MetricDefinition struct {
	Key          MetricKey
	Label        string
	OfficialType *string
	EnhancerType *string
	EnhancerOnly bool
	DefaultOn    bool
	Layer        string
	EmptyForm    string
	Note         string
}

func str(s string) *string { return &s }

// MetricWhitelist 是白名单本体（顺序即 HUD 展示顺序）。
var MetricWhitelist = []MetricDefinition{
	{
		Key:          "likeTotal",
		Label:        "点赞累计",
		OfficialType: str("LIKE"),
		EnhancerType: nil,
		EnhancerOnly: false,
		DefaultOn:    true,
		Layer:        "overlay",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "官方长连累计值（REQ-9）",
	},
	{
		Key:          "guardCount",
		Label:        "上舰事件数",
		OfficialType: str("GUARD"),
		EnhancerType: nil,
		EnhancerOnly: false,
		DefaultOn:    true,
		Layer:        "overlay",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "按事件计数",
	},
	{
		Key:          "giftQualifiedCount",
		Label:        "达标礼物数",
		OfficialType: str("SEND_GIFT"),
		EnhancerType: nil,
		EnhancerOnly: false,
		DefaultOn:    true,
		Layer:        "overlay",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "按 thresholds.giftCoin 以 ≥ 过滤后计数（REQ-11）",
	},
	{
		Key:          "superChatCount",
		Label:        "Super Chat 数",
		OfficialType: str("SUPER_CHAT"),
		EnhancerType: nil,
		EnhancerOnly: false,
		DefaultOn:    true,
		Layer:        "overlay",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "按事件计数",
	},
	{
		Key:          "liveDuration",
		Label:        "直播进行时长",
		OfficialType: str("LIVE_START / LIVE_END"),
		EnhancerType: nil,
		EnhancerOnly: false,
		DefaultOn:    true,
		Layer:        "overlay",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "由 metric.live 状态推进（docs/02 §3.2）",
	},
	{
		Key:          "pinText",
		Label:        "翻牌提问文本",
		OfficialType: str("LIVE_OPEN_PLATFORM_DM"),
		EnhancerType: nil,
		EnhancerOnly: false,
		DefaultOn:    false,
		Layer:        "overlay",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "默认关闭（DEC-65：HUD 只留六格图标指标）；置顶事件仍走 feed 的 pin 行；候选来源随模式而变，受限原因见 DEC-19",
	},
	{
		Key:          "followCount",
		Label:        "新关注",
		OfficialType: nil,
		EnhancerType: str("ROOM_REAL_TIME_MESSAGE_UPDATE"),
		EnhancerOnly: false,
		DefaultOn:    true,
		Layer:        "overlay",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "官方类型清单中无关注事件；真实运行时 enhancer 关闭则该类型不产生（DEC-20）",
	},
	{
		Key:          "watched",
		Label:        "看过",
		OfficialType: nil,
		EnhancerType: str("WATCHED_CHANGE"),
		EnhancerOnly: true,
		DefaultOn:    false,
		Layer:        "ops",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "仅非官方来源，默认关闭，且开启后也只在本机层显示（REQ-19）",
	},
	{
		Key:          "online",
		Label:        "在线",
		OfficialType: nil,
		EnhancerType: str("ONLINE_RANK_COUNT"),
		EnhancerOnly: true,
		DefaultOn:    false,
		Layer:        "ops",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "有上限截断，即便开启也不是真在线数（DEC-10）",
	},
	{
		Key:          "fans",
		Label:        "粉丝数",
		OfficialType: nil,
		EnhancerType: str("ROOM_REAL_TIME_MESSAGE_UPDATE"),
		EnhancerOnly: true,
		DefaultOn:    false,
		Layer:        "ops",
		EmptyForm:    EmptyValuePlaceholder,
		Note:         "仅非官方来源，默认关闭（REQ-19）",
	},
}

// EnhancerOnlyKeys 是 enhancer 专属且默认关闭的三项（由 enhancerOnly 过滤派生）。
func EnhancerOnlyKeys() []MetricKey {
	out := []MetricKey{}
	for _, m := range MetricWhitelist {
		if m.EnhancerOnly {
			out = append(out, m.Key)
		}
	}
	return out
}

// OverlayDefaultMetricKeys 是默认配置下观众可见层应当渲染的指标项（AC-A-10 的比对基准）。
func OverlayDefaultMetricKeys() []MetricKey {
	out := []MetricKey{}
	for _, m := range MetricWhitelist {
		if m.Layer == "overlay" && m.DefaultOn {
			out = append(out, m.Key)
		}
	}
	return out
}

// OverlayForbiddenMetricKeys 是任何情况下都不允许进入观众可见层的指标项（REQ-19）。
func OverlayForbiddenMetricKeys() []MetricKey {
	out := []MetricKey{}
	for _, m := range MetricWhitelist {
		if m.Layer != "overlay" {
			out = append(out, m.Key)
		}
	}
	return out
}

// MetricByKey 查白名单一行，未命中返回 nil。
func MetricByKey(key string) *MetricDefinition {
	for i := range MetricWhitelist {
		if MetricWhitelist[i].Key == key {
			return &MetricWhitelist[i]
		}
	}
	return nil
}

// IsMetricKey 判定键名是否在白名单内。
func IsMetricKey(v *Value) bool {
	return v.IsString() && ContainsAny(MetricKeys, v.Str)
}

// MetricValue 是白名单一项的取值（number | string | null）。
type MetricValue = *Value

// EmptyMetricMap 是全 null 的指标映射（键序 = MetricKeys）；无值不写 0 占位（REQ-14）。
func EmptyMetricMap() *Object {
	return emptyMetricMap()
}

func emptyMetricMap() *Object {
	obj := NewObject()
	for _, key := range MetricKeys {
		obj.Set(key, Null())
	}
	return obj
}

// NewMetricMap 复制一份既有映射（对应 TS 的 `{ ...map }`）。
func NewMetricMap(src *Object) *Object {
	return src.Clone()
}

// DefinitionObject 把白名单一行投影成 JSON 形制（null 显式写 null，字段序同 TS 接口）。
func (m MetricDefinition) DefinitionObject() *Object {
	return ObjectOf(
		"key", m.Key,
		"label", m.Label,
		"officialType", optString(m.OfficialType),
		"enhancerType", optString(m.EnhancerType),
		"enhancerOnly", m.EnhancerOnly,
		"defaultOn", m.DefaultOn,
		"layer", m.Layer,
		"emptyForm", m.EmptyForm,
		"note", m.Note,
	)
}

func optString(p *string) *Value {
	if p == nil {
		return Null()
	}
	return Str(*p)
}

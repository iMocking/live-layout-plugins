// 计数器与状态端点投影（承接退役前的 apps/gateway/src/hub.ts 的 HubCounters / zeroCounters /
// stats / clientSummaries）
//
// **键序即契约**：`/status` 的 hub 块直接内嵌 `stats()`，而 `stats().counters` 是
// `{...this.counters}` 的展开 —— 于是 `zeroCounters()` 那段对象字面量的书写顺序就是
// 线上键序。Go 的 map 无序，因此这里用「结构化字段 + 逐字段投影函数」：字段名给调用方
// 类型安全的自增（现盘 `hub.counters.heartbeatsSent += 1` 由传输层写），投影函数把唯一
// 一处顺序声明锁在 `View()` 里。`eventsByType` 存成 `*contract.Object`，因为它是
// 「首现序」（fanout 逐型赋值出来的），不是字典序。
package hub

import "github.com/iMocking/live-layout-plugins/internal/contract"

// Counters 对应 HubCounters（共 44 项；DEC-88 增 storage 四条腿、DEC-95 增 secrets 四条腿、
// DEC-96 增名单扣下一项、DEC-92 增参数配置三条腿）。
// 字段声明顺序 = TS 对象字面量顺序 = `/status` 的键序。
type Counters struct {
	ReceivedFromSource   int
	FramesSent           int
	BytesSent            int
	EventsByType         *contract.Object
	IgnoredUnknownType   int
	IgnoredBadVersion    int
	IgnoredMalformed     int
	InboundMalformedJson int
	InboundUnknownType   int
	HelloMissing         int
	// helloUnsupportedVersion：客户端声明了高于支持表的契约版本（REQ-24「忽略并保持可用」）。
	HelloUnsupportedVersion   int
	ConnectionsReplaced       int
	ConnectionsRejectedBudget int
	ConfigApplied             int
	ConfigRejected            int
	// ConfigRejectedOrigin 只数「形状合法但页面来源不在本机白名单」（REQ-47 / AC-A-54），
	// 与 ConfigRejected（形状/取值不合法，AC-A-53 的判据按它断）分列。
	ConfigRejectedOrigin int
	FilterReloaded       int
	// 当日计划的三条腿（DEC-51 / T-2.2）：RundownSaved 只在落盘成功后 +1（先落盘后热推），
	// RundownStatesSent 是**单播下行**帧数 —— 只该随 ops 侧的 hello / save 增长。
	RundownSaved          int
	RundownRejected       int
	RundownRejectedOrigin int
	RundownStatesSent     int
	// 名单追加（DEC-51 第 3 项）：无回执帧，成败就看这两条 + `/status` 的 filter 读数。
	FilterAppended       int
	FilterRejected       int
	FilterRejectedOrigin int
	ThemeSaved           int
	ThemeRejected        int
	ThemeRejectedOrigin  int
	ThemeStatesSent      int
	// 数据落库开关（DEC-88）：SaveStorage 成功/被拒各一条，StatesSent 含单播回执与握手补发。
	StorageSaved          int
	StorageRejected       int
	StorageRejectedOrigin int
	StorageStatesSent     int
	// 本机凭据写盘（DEC-95 卡 A）：与 storage 同四条腿，SecretsStatesSent 含被拒回执与握手补发。
	// 计数里**没有任何房间号形态**——这条面是 /status 的公开段（REQ-34）。
	SecretsSaved          int
	SecretsRejected       int
	SecretsRejectedOrigin int
	SecretsStatesSent     int
	// 参数配置写盘（DEC-92）：SaveConfig 成功/被拒各一条，ConfigSaveStatesSent 含单播回执与握手补发。
	// 来源被拒另计 `configRejectedOrigin`——`config.save` 与 `config.apply` 同属 `config` 帧种
	// （DEC-92 明写不新增帧种），因此共用同一条写权限计数，不再分列第三枚 origin 桶。
	// 计数里只有帧数，被写的键值一律不上（REQ-34）。
	ConfigSaveSaved      int
	ConfigSaveRejected   int
	ConfigSaveStatesSent int
	// OverlaySuppressed 数「命中不上屏名单、因此没投给观众可见层连接」的事件条数（REQ-17 的
	// 强制点外显，DEC-96 §10.2 E0）。本机层可见面不受影响，因此这个数只可能来自上屏那一条路。
	OverlaySuppressed int
	PinsApplied       int
	PinsUnknownRef    int
	HeartbeatsSent    int
	StatusMessages    int
}

// ZeroCounters 是 zeroCounters() 的对应物（Hub 构造时的初值）。
func ZeroCounters() *Counters {
	return &Counters{EventsByType: contract.NewObject()}
}

// View 产出有序 counters 对象（键序 = 上面 44 项的声明序）。
func (c *Counters) View() *contract.Object {
	if c == nil {
		c = ZeroCounters()
	}
	events := c.EventsByType
	if events == nil {
		events = contract.NewObject()
	}
	return contract.ObjectOf(
		"receivedFromSource", c.ReceivedFromSource,
		"framesSent", c.FramesSent,
		"bytesSent", c.BytesSent,
		// TS 是 `{...eventsByType}` 的一份副本：这里同样克隆，免得调用方拿到活对象
		"eventsByType", contract.ObjectValue(events.Clone()),
		"ignoredUnknownType", c.IgnoredUnknownType,
		"ignoredBadVersion", c.IgnoredBadVersion,
		"ignoredMalformed", c.IgnoredMalformed,
		"inboundMalformedJson", c.InboundMalformedJson,
		"inboundUnknownType", c.InboundUnknownType,
		"helloMissing", c.HelloMissing,
		"helloUnsupportedVersion", c.HelloUnsupportedVersion,
		"connectionsReplaced", c.ConnectionsReplaced,
		"connectionsRejectedBudget", c.ConnectionsRejectedBudget,
		"configApplied", c.ConfigApplied,
		"configRejected", c.ConfigRejected,
		"configRejectedOrigin", c.ConfigRejectedOrigin,
		"filterReloaded", c.FilterReloaded,
		"rundownSaved", c.RundownSaved,
		"rundownRejected", c.RundownRejected,
		"rundownRejectedOrigin", c.RundownRejectedOrigin,
		"rundownStatesSent", c.RundownStatesSent,
		"filterAppended", c.FilterAppended,
		"filterRejected", c.FilterRejected,
		"filterRejectedOrigin", c.FilterRejectedOrigin,
		"themeSaved", c.ThemeSaved,
		"themeRejected", c.ThemeRejected,
		"themeRejectedOrigin", c.ThemeRejectedOrigin,
		"themeStatesSent", c.ThemeStatesSent,
		"storageSaved", c.StorageSaved,
		"storageRejected", c.StorageRejected,
		"storageRejectedOrigin", c.StorageRejectedOrigin,
		"storageStatesSent", c.StorageStatesSent,
		"secretsSaved", c.SecretsSaved,
		"secretsRejected", c.SecretsRejected,
		"secretsRejectedOrigin", c.SecretsRejectedOrigin,
		"secretsStatesSent", c.SecretsStatesSent,
		// 参数配置的三条腿（DEC-92）：键序与上面的声明序同源，插在 secrets 之后、overlaySuppressed 之前。
		"configSaveSaved", c.ConfigSaveSaved,
		"configSaveRejected", c.ConfigSaveRejected,
		"configSaveStatesSent", c.ConfigSaveStatesSent,
		"overlaySuppressed", c.OverlaySuppressed,
		"pinsApplied", c.PinsApplied,
		"pinsUnknownRef", c.PinsUnknownRef,
		"heartbeatsSent", c.HeartbeatsSent,
		"statusMessages", c.StatusMessages,
	)
}

// bumpOrigin 是 ORIGIN_COUNTERS 的对应物：帧种决定被来源拒时走哪条计数（DEC-51 第 4 项，
// 各帧种**分列**，共用一条会让「配置写不进去」与「清单写不进去」在状态端点上是同一个数）。
func (c *Counters) bumpOrigin(kind string) {
	switch kind {
	case FrameConfig:
		c.ConfigRejectedOrigin += 1
	case FrameRundown:
		c.RundownRejectedOrigin += 1
	case FrameFilter:
		c.FilterRejectedOrigin += 1
	case FrameTheme:
		c.ThemeRejectedOrigin += 1
	case FrameStorage:
		c.StorageRejectedOrigin += 1
	case FrameSecrets:
		c.SecretsRejectedOrigin += 1
	}
}

// noteEvent 复刻 `counters.eventsByType[type] = (counters.eventsByType[type] ?? 0) + 1`，
// 键序按首现（JS 对象插入序）。
func (c *Counters) noteEvent(typeName string) {
	if c.EventsByType == nil {
		c.EventsByType = contract.NewObject()
	}
	cur := c.EventsByType.Get(typeName)
	next := 1
	if cur.IsNumber() {
		next = int(cur.Num) + 1
	}
	c.EventsByType.Set(typeName, contract.Int(next))
}

// budgetView 是 stats().budget（键序 perView, undeclared）。
func budgetView() *contract.Object {
	return contract.ObjectOf(
		"perView", MaxConnectionsPerView,
		"undeclared", MaxUndeclaredConnections,
	)
}

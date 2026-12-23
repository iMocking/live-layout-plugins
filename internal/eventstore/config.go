// 数据落库配置面（DEC-87 / REQ-56 / docs/02 §6）
//
// 配置来自已校验的 overlay 配置 `persist` 段；本包不读文件，由 cmd 注入。
package eventstore

import (
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// 驱动名（运行期只认两枚；非法值配置校验即拒）。
const (
	DriverSQLite   = "sqlite"
	DriverPostgres = "postgres"
)

// 状态机四态（docs/design/react-split-persistence.md §5.8）。
const (
	StateDisabled    = "disabled"
	StateReady       = "ready"
	StateDegraded    = "degraded"
	StateUnavailable = "unavailable"
)

// reasonCode 全集（七枚；ready/disabled 为 null）。
const (
	ReasonOpenFailed     = "open-failed"
	ReasonMigrateFailed  = "migrate-failed"
	ReasonDsnMissing     = "dsn-missing"
	ReasonDsnPlaceholder = "dsn-placeholder"
	ReasonDriverUnknown  = "driver-unknown"
	ReasonWriteFailed    = "write-failed"
	ReasonPruneFailed    = "prune-failed"
)

// SQLiteFileName 是 sqlite 落库文件名（固定放在 paths.DataDir 下，v1 不做路径配置键）。
const SQLiteFileName = "events.local.sqlite"

// msPerDay 是一天毫秒数（retentionDays 换算用）。
const msPerDay = 24 * 60 * 60 * 1000

// DefaultQueueSize / BatchSize / FlushInterval 是写入路径的固定参数（§5.7）。
const (
	DefaultQueueSize = 1024
	BatchSize        = 64
	FlushInterval    = 500 * time.Millisecond
	PruneInterval    = time.Hour
)

// Categories 是八类事件开关。
type Categories struct {
	Chat      bool
	Gift      bool
	Superchat bool
	Guard     bool
	Follow    bool
	Enter     bool
	Metrics   bool
	Pin       bool
}

// Config 是 `persist` 段解析后的配置。
type Config struct {
	Enabled       bool
	Driver        string
	DSNRef        string
	RetentionDays int
	Categories    Categories
}

// DefaultConfig 返回缺省配置（enabled=false，driver=sqlite，默认类别）。
func DefaultConfig() Config {
	return Config{
		Enabled: false,
		Driver:  DriverSQLite,
		Categories: Categories{
			Chat: true, Gift: true, Superchat: true, Guard: true, Follow: true,
			Enter: false, Metrics: false, Pin: true,
		},
	}
}

// ParseConfig 从已校验的配置对象读取 `persist` 段（缺省按默认值）。
func ParseConfig(config *contract.Object) Config {
	cfg := DefaultConfig()
	if config == nil {
		return cfg
	}
	raw := config.Get("persist").ObjOrNil()
	if raw == nil {
		return cfg
	}
	if v := raw.Get("enabled"); v.Kind == contract.KindBool {
		cfg.Enabled = v.Bool
	}
	if v := raw.Get("driver"); v.IsString() {
		cfg.Driver = v.Str
	}
	if v := raw.Get("dsnRef"); v.IsString() {
		cfg.DSNRef = v.Str
	}
	if v := raw.Get("retentionDays"); v.IsFiniteNumber() {
		cfg.RetentionDays = int(v.Num)
	}
	if cats := raw.Get("categories").ObjOrNil(); cats != nil {
		read := func(name string, dst *bool) {
			if v := cats.Get(name); v.Kind == contract.KindBool {
				*dst = v.Bool
			}
		}
		read("chat", &cfg.Categories.Chat)
		read("gift", &cfg.Categories.Gift)
		read("superchat", &cfg.Categories.Superchat)
		read("guard", &cfg.Categories.Guard)
		read("follow", &cfg.Categories.Follow)
		read("enter", &cfg.Categories.Enter)
		read("metrics", &cfg.Categories.Metrics)
		read("pin", &cfg.Categories.Pin)
	}
	return cfg
}

// Allows 判定某事件型是否按类别开关入库（非事件型一律不入库）。
func (c Categories) Allows(eventType string) bool {
	switch eventType {
	case "chat.raw", "chat.cmd":
		return c.Chat
	case "event.gift":
		return c.Gift
	case "event.sc":
		return c.Superchat
	case "event.guard":
		return c.Guard
	case "event.follow":
		return c.Follow
	case "enter.note":
		return c.Enter
	case "metric.like", "metric.live", "metric.extended":
		return c.Metrics
	case "pin.ask":
		return c.Pin
	default:
		return false
	}
}

// CategoryNames 是八类开关名（顺序 = 契约顺序）。
func CategoryNames() []string {
	return []string{"chat", "gift", "superchat", "guard", "follow", "enter", "metrics", "pin"}
}

// StateNames / ReasonCodeNames 是契约顺序全集。
func StateNames() []string {
	return []string{StateDisabled, StateReady, StateDegraded, StateUnavailable}
}

func ReasonCodeNames() []string {
	return []string{
		ReasonOpenFailed, ReasonMigrateFailed, ReasonDsnMissing, ReasonDsnPlaceholder,
		ReasonDriverUnknown, ReasonWriteFailed, ReasonPruneFailed,
	}
}

// StatusBlockKeys 是 `/status.storage` 的键序（十枚）。
func StatusBlockKeys() []string {
	return []string{
		"enabled", "state", "driver", "reasonCode", "written", "dropped",
		"writeErrors", "lastErrorCode", "lastWriteTs", "schemaVersion",
	}
}

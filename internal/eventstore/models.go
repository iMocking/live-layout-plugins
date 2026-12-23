// GORM 模型（三张表；时间一律 int64 Unix 毫秒，docs/design/react-split-persistence.md §5.4）
package eventstore

// Event 是 events 表的一行（单表存 11 型事件）。
type Event struct {
	ID            uint64 `gorm:"column:id;primaryKey;autoIncrement"`
	SessionID     string `gorm:"column:session_id;size:32;not null;uniqueIndex:uq_events_session_seq,priority:1"`
	Seq           int64  `gorm:"column:seq;not null;uniqueIndex:uq_events_session_seq,priority:2"`
	Ts            int64  `gorm:"column:ts;not null;index:idx_events_ts;index:idx_events_type_ts,priority:2"`
	ReceivedAt    int64  `gorm:"column:received_at;not null"`
	Type          string `gorm:"column:type;size:32;not null;index:idx_events_type_ts,priority:1"`
	ActorOpenID   string `gorm:"column:actor_open_id;size:255;not null;default:'';index:idx_events_actor"`
	ActorUID      *int64 `gorm:"column:actor_uid"`
	ActorNickname string `gorm:"column:actor_nickname;type:text;default:''"`
	Text          string `gorm:"column:text;type:text;default:''"`
	Payload       string `gorm:"column:payload;type:text;not null"`
}

// TableName 固定表名 events。
func (Event) TableName() string { return "events" }

// Session 是 sessions 表的一行：一次数据源挂载周期 = 一个 session（源重启轮换，旧行补 ended_at）。
type Session struct {
	ID        string `gorm:"column:id;size:32;primaryKey"`
	StartedAt int64  `gorm:"column:started_at;not null"`
	EndedAt   *int64 `gorm:"column:ended_at"`
	Source    string `gorm:"column:source;size:16;not null"`
}

// TableName 固定表名 sessions。
func (Session) TableName() string { return "sessions" }

// SchemaMigration 是 schema_migrations 表的一行。
type SchemaMigration struct {
	Version   int    `gorm:"column:version;primaryKey;autoIncrement:false"`
	Name      string `gorm:"column:name;size:128;not null"`
	AppliedAt int64  `gorm:"column:applied_at;not null"`
}

// TableName 固定表名 schema_migrations。
func (SchemaMigration) TableName() string { return "schema_migrations" }

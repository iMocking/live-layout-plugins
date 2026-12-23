// 版本化自带迁移（裁决：不是裸 AutoMigrate；§5.5）
//
// 每版一个事务：Up + 插 schema_migrations 行同生共死；失败回滚，不留半套表。
package eventstore

import (
	"gorm.io/gorm"
)

// Migration 是一版迁移。
type Migration struct {
	Version int
	Name    string
	Up      func(tx *gorm.DB) error
}

// DefaultMigrations 是 v1 的唯一一版：三张表 + 索引。
func DefaultMigrations() []Migration {
	return []Migration{{
		Version: 1,
		Name:    "init_events_sessions_schema_migrations",
		Up: func(tx *gorm.DB) error {
			return tx.Migrator().CreateTable(&SchemaMigration{}, &Event{}, &Session{})
		},
	}}
}

// migrate 读到当前最大 version，只跑更高版本；返回最新版本号。
func migrate(db *gorm.DB, now func() int64, migrations []Migration) (int, error) {
	current := 0
	if db.Migrator().HasTable("schema_migrations") {
		var max int
		row := db.Raw("SELECT COALESCE(MAX(version), 0) FROM schema_migrations").Row()
		if err := row.Scan(&max); err != nil {
			return 0, err
		}
		current = max
	}
	for _, m := range migrations {
		if m.Version <= current {
			continue
		}
		err := db.Transaction(func(tx *gorm.DB) error {
			if m.Up != nil {
				if err := m.Up(tx); err != nil {
					return err
				}
			}
			return tx.Create(&SchemaMigration{
				Version:   m.Version,
				Name:      m.Name,
				AppliedAt: now(),
			}).Error
		})
		if err != nil {
			return current, err
		}
		current = m.Version
	}
	return current, nil
}

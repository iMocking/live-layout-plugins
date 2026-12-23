// 事件落库存储（DEC-87 / REQ-56 / REQ-57 / REQ-58）
//
// 边界：本包不 import hub / transport（由 cmd 组装注入）；transport 通过窄接口调用。
// 失败隔离：开库 / 迁移 / 写失败都不 panic、不影响网关启动与播出面。
package eventstore

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"gorm.io/driver/postgres"
	gormlogger "gorm.io/gorm/logger"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
)

// Store 是落库存储本体：实现 transport 的 EventSink / EventQuery 窄接口。
type Store struct {
	cfg        Config
	enabled    bool
	secrets    *contract.Object
	now        func() int64
	migrations []Migration
	// flushInterval / sourceKind / logger 是构造期注入。
	flushInterval time.Duration
	sourceKind    string
	log           *logging.Logger

	stateMu       sync.Mutex
	state         string
	driver        string
	reasonCode    string
	lastErrorCode string
	lastWriteTs   *int64
	schemaVersion int

	written     atomic.Uint64
	dropped     atomic.Uint64
	writeErrors atomic.Uint64
	accepting   atomic.Bool

	db    *gorm.DB
	sqlDB *sql.DB
	// sessionID 是当前事件写入的持久化会话（一次数据源挂载周期一个 session）：
	// RotateSession 在源重启时换新，Enqueue / finish 都必须经 sessionMu 读写。
	sessionMu sync.RWMutex
	rotateMu  sync.Mutex
	sessionID string

	queue       chan Event
	queueMu     sync.RWMutex
	queueClosed bool

	workerStarted bool
	closeOnce     sync.Once
	done          chan struct{}
}

type storeOptions struct {
	queueSize     int
	now           func() int64
	migrations    []Migration
	flushInterval time.Duration
	log           *logging.Logger
	withoutWorker bool
	sourceKind    string
}

// Option 是构造注入点（测试用）。
type Option func(*storeOptions)

// WithQueueSize 覆盖队列容量（默认 1024）。
func WithQueueSize(n int) Option { return func(o *storeOptions) { o.queueSize = n } }

// WithNow 注入毫秒时钟（retention / received_at / lastWriteTs 测试用）。
func WithNow(now func() int64) Option { return func(o *storeOptions) { o.now = now } }

// WithMigrations 覆盖迁移表（迁移失败注入用）。
func WithMigrations(ms []Migration) Option { return func(o *storeOptions) { o.migrations = ms } }

// WithFlushInterval 覆盖批写间隔（测试加速用）。
func WithFlushInterval(d time.Duration) Option {
	return func(o *storeOptions) { o.flushInterval = d }
}

// WithLogger 注入日志器（队列丢弃告警用）。
func WithLogger(l *logging.Logger) Option { return func(o *storeOptions) { o.log = l } }

// WithoutWorker 不起批写 goroutine（队列背压测试用；Close 同步排水）。
func WithoutWorker() Option { return func(o *storeOptions) { o.withoutWorker = true } }

// WithSourceKind 指定 sessions.source（当前生效源 kind）。
func WithSourceKind(kind string) Option { return func(o *storeOptions) { o.sourceKind = kind } }

// Open 按配置打开数据库并迁移；任何失败都收成 unavailable 状态，不 panic、不阻塞。
// disabled 时不建目录、不读驱动、不碰文件系统。返回的 Store 永不为 nil。
func Open(cfg Config, secrets *contract.Object, dataDir string, opts ...Option) *Store {
	o := storeOptions{
		queueSize:     DefaultQueueSize,
		now:           func() int64 { return time.Now().UnixMilli() },
		migrations:    DefaultMigrations(),
		flushInterval: FlushInterval,
		sourceKind:    "stub",
	}
	for _, opt := range opts {
		opt(&o)
	}
	if o.queueSize < 1 {
		o.queueSize = DefaultQueueSize
	}
	if o.flushInterval <= 0 {
		o.flushInterval = FlushInterval
	}
	if o.sourceKind == "" {
		o.sourceKind = "stub"
	}
	s := &Store{
		cfg:           cfg,
		secrets:       secrets,
		now:           o.now,
		migrations:    o.migrations,
		flushInterval: o.flushInterval,
		sourceKind:    o.sourceKind,
		log:           o.log,
		state:         StateDisabled,
		done:          make(chan struct{}),
	}
	if !cfg.Enabled {
		return s
	}
	s.enabled = true
	s.queue = make(chan Event, o.queueSize)

	driver := cfg.Driver
	if driver != DriverSQLite && driver != DriverPostgres {
		s.setUnavailable("", ReasonDriverUnknown)
		return s
	}

	var (
		db    *gorm.DB
		sqlDB *sql.DB
	)
	switch driver {
	case DriverSQLite:
		db, sqlDB = s.openSQLite(dataDir)
	case DriverPostgres:
		db, sqlDB = s.openPostgres()
	}
	if db == nil || sqlDB == nil {
		if sqlDB != nil {
			_ = sqlDB.Close()
		}
		return s
	}

	version, err := migrate(db, s.now, s.migrations)
	if err != nil {
		_ = sqlDB.Close()
		s.setUnavailable(driver, ReasonMigrateFailed)
		return s
	}

	sid, err := newSessionID()
	if err != nil {
		_ = sqlDB.Close()
		s.setUnavailable(driver, ReasonOpenFailed)
		return s
	}
	startedAt := s.now()
	if err := db.Create(&Session{
		ID:        sid,
		StartedAt: startedAt,
		Source:    s.sourceKind,
	}).Error; err != nil {
		_ = sqlDB.Close()
		s.setUnavailable(driver, ReasonOpenFailed)
		return s
	}

	s.db = db
	s.sqlDB = sqlDB
	s.setSessionID(sid)
	s.stateMu.Lock()
	s.state = StateReady
	s.driver = driver
	s.reasonCode = ""
	s.schemaVersion = version
	s.stateMu.Unlock()
	s.accepting.Store(true)

	if cfg.RetentionDays > 0 {
		s.prune()
	}
	if !o.withoutWorker {
		s.workerStarted = true
		go s.runWorker()
	}
	return s
}

func (s *Store) setUnavailable(driver, reason string) {
	s.accepting.Store(false)
	s.stateMu.Lock()
	s.state = StateUnavailable
	s.driver = driver
	s.reasonCode = reason
	s.stateMu.Unlock()
}

func gormOptions() *gorm.Config {
	return &gorm.Config{Logger: gormlogger.Discard}
}

func (s *Store) openSQLite(dataDir string) (*gorm.DB, *sql.DB) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		s.setUnavailable(DriverSQLite, ReasonOpenFailed)
		return nil, nil
	}
	abs, err := filepath.Abs(filepath.Join(dataDir, SQLiteFileName))
	if err != nil {
		s.setUnavailable(DriverSQLite, ReasonOpenFailed)
		return nil, nil
	}
	dsn := "file:" + abs + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)"
	db, err := gorm.Open(sqlite.Open(dsn), gormOptions())
	if err != nil {
		s.setUnavailable(DriverSQLite, ReasonOpenFailed)
		return nil, nil
	}
	sqlDB, err := db.DB()
	if err != nil {
		s.setUnavailable(DriverSQLite, ReasonOpenFailed)
		return nil, nil
	}
	sqlDB.SetMaxOpenConns(1)
	return db, sqlDB
}

func (s *Store) openPostgres() (*gorm.DB, *sql.DB) {
	state, val := contract.ResolveDsn(s.secrets, s.cfg.DSNRef)
	switch state {
	case contract.RefMissing:
		s.setUnavailable(DriverPostgres, ReasonDsnMissing)
		return nil, nil
	case contract.RefPlaceholder:
		s.setUnavailable(DriverPostgres, ReasonDsnPlaceholder)
		return nil, nil
	}
	dsn := val.Str
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sqlDB, err := sql.Open("pgx", dsn)
	if err != nil {
		s.setUnavailable(DriverPostgres, ReasonOpenFailed)
		return nil, nil
	}
	if err := sqlDB.PingContext(ctx); err != nil {
		_ = sqlDB.Close()
		s.setUnavailable(DriverPostgres, ReasonOpenFailed)
		return nil, nil
	}
	db, err := gorm.Open(postgres.New(postgres.Config{Conn: sqlDB}), gormOptions())
	if err != nil {
		_ = sqlDB.Close()
		s.setUnavailable(DriverPostgres, ReasonOpenFailed)
		return nil, nil
	}
	return db, sqlDB
}

func newSessionID() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// runWorker 批写：每 500ms 或攒够 64 行 flush；队列关闭后排空并收尾。
func (s *Store) runWorker() {
	defer close(s.done)
	flushTicker := time.NewTicker(s.flushInterval)
	defer flushTicker.Stop()
	pruneTicker := time.NewTicker(PruneInterval)
	defer pruneTicker.Stop()
	pending := make([]Event, 0, BatchSize)
	flush := func() {
		if len(pending) == 0 {
			return
		}
		s.flushBatch(pending)
		pending = pending[:0]
	}
	for {
		select {
		case row, ok := <-s.queue:
			if !ok {
				flush()
				s.finish()
				return
			}
			pending = append(pending, row)
			if len(pending) >= BatchSize {
				flush()
			}
		case <-flushTicker.C:
			flush()
		case <-pruneTicker.C:
			if s.cfg.RetentionDays > 0 {
				s.prune()
			}
		}
	}
}

func (s *Store) flushBatch(rows []Event) {
	if len(rows) == 0 || s.db == nil {
		return
	}
	res := s.db.Clauses(clause.OnConflict{DoNothing: true}).CreateInBatches(&rows, BatchSize)
	if res.Error != nil {
		s.writeErrors.Add(1)
		s.dropped.Add(uint64(len(rows)))
		s.stateMu.Lock()
		s.state = StateDegraded
		s.reasonCode = ReasonWriteFailed
		s.lastErrorCode = ReasonWriteFailed
		s.stateMu.Unlock()
		return
	}
	affected := int(res.RowsAffected)
	if affected < len(rows) {
		// 同 (session_id, seq) 的重复行被 ON CONFLICT 静默跳过：计进 dropped，别让读数谎报全部落库
		s.dropped.Add(uint64(len(rows) - affected))
	}
	if affected > 0 {
		s.written.Add(uint64(affected))
		now := s.now()
		s.stateMu.Lock()
		s.lastWriteTs = &now
		s.stateMu.Unlock()
	}
}

// currentSessionID / setSessionID 串行化 sessionID 的读写（Enqueue 盖戳、finish 补 ended_at、
// RotateSession 换会话三处并发面）。
func (s *Store) currentSessionID() string {
	s.sessionMu.RLock()
	defer s.sessionMu.RUnlock()
	return s.sessionID
}

func (s *Store) setSessionID(id string) {
	s.sessionMu.Lock()
	s.sessionID = id
	s.sessionMu.Unlock()
}

// RotateSession 在数据源重启时结束旧会话并新建一行（§5.4）：源内 seq 会从 1 重放，
// 不换 session 就会撞 uq_events_session_seq 被静默丢光。事务成功后才切换内存 sessionID；
// disabled / unavailable / 已关闭为 no-op，任何失败只记日志并保留旧会话，绝不阻塞网关。
func (s *Store) RotateSession(source string) {
	if s == nil {
		return
	}
	s.rotateMu.Lock()
	defer s.rotateMu.Unlock()
	if s.db == nil || !s.accepting.Load() {
		return
	}
	oldID := s.currentSessionID()
	if oldID == "" {
		return
	}
	newID, err := newSessionID()
	if err != nil {
		s.warnRotate("生成会话 ID 失败", err)
		return
	}
	now := s.now()
	tx := s.db.Begin()
	if tx.Error != nil {
		s.warnRotate("开启事务失败", tx.Error)
		return
	}
	res := tx.Model(&Session{}).Where("id = ?", oldID).Update("ended_at", now)
	if res.Error != nil {
		_ = tx.Rollback()
		s.warnRotate("结束旧会话失败", res.Error)
		return
	}
	if res.RowsAffected != 1 {
		_ = tx.Rollback()
		s.warnRotate("旧会话未找到", errors.New("rows affected = "+strconv.FormatInt(res.RowsAffected, 10)))
		return
	}
	if err := tx.Create(&Session{ID: newID, StartedAt: now, Source: source}).Error; err != nil {
		_ = tx.Rollback()
		s.warnRotate("新建会话失败", err)
		return
	}
	if err := tx.Commit().Error; err != nil {
		s.warnRotate("提交会话轮换失败", err)
		return
	}
	s.setSessionID(newID)
	if s.log != nil {
		s.log.Info("gateway", "数据源重启，落库会话已轮换", logging.Fields(
			"sessionId", newID, "source", source))
	}
}

func (s *Store) warnRotate(detail string, err error) {
	if s.log == nil {
		return
	}
	s.log.Warn("gateway", "轮换落库会话失败（保留旧会话继续运行）："+detail,
		logging.Fields("detail", fmt.Sprint(err)))
}

// prune 按 ts 删除早于保留窗口的事件；失败只记 lastErrorCode（不算 writeErrors）。
func (s *Store) prune() {
	if s.db == nil || s.cfg.RetentionDays <= 0 {
		return
	}
	cutoff := s.now() - int64(s.cfg.RetentionDays)*msPerDay
	if err := s.db.Exec("DELETE FROM events WHERE ts < ?", cutoff).Error; err != nil {
		s.stateMu.Lock()
		s.lastErrorCode = ReasonPruneFailed
		s.stateMu.Unlock()
	}
}

func (s *Store) warnDrop(n uint64) {
	if s.log == nil {
		return
	}
	s.log.Warn("gateway", "事件落库队列已满，丢弃事件",
		contract.ObjectOf("dropped", contract.Num(float64(n))))
}

func (s *Store) finish() {
	// 与 RotateSession 串行：补 ended_at 与关 DB 不能在轮换事务中途发生
	s.rotateMu.Lock()
	defer s.rotateMu.Unlock()
	sid := s.currentSessionID()
	if s.db != nil && sid != "" {
		ended := s.now()
		_ = s.db.Model(&Session{}).Where("id = ?", sid).Update("ended_at", ended).Error
	}
	if s.sqlDB != nil {
		_ = s.sqlDB.Close()
	}
}

// Close 关闭队列并排水（最多 2s），补 sessions.ended_at，关 DB。可重复调用。
func (s *Store) Close(ctx context.Context) error {
	if s == nil || !s.enabled {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	s.closeOnce.Do(func() {
		s.accepting.Store(false)
		s.queueMu.Lock()
		if !s.queueClosed && s.queue != nil {
			s.queueClosed = true
			close(s.queue)
		}
		s.queueMu.Unlock()
		if !s.workerStarted {
			if s.queue != nil {
				pending := make([]Event, 0, BatchSize)
				for row := range s.queue {
					pending = append(pending, row)
					if len(pending) >= BatchSize {
						s.flushBatch(pending)
						pending = pending[:0]
					}
				}
				if len(pending) > 0 {
					s.flushBatch(pending)
				}
			}
			s.finish()
			close(s.done)
		}
	})
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return errors.New("eventstore: close timed out")
	}
}

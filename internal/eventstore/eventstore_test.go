// 事件落库测试（§5.12）：sqlite 真集成、失败/背压、状态面、retention
package eventstore

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
)

func enabledConfig() Config {
	cfg := DefaultConfig()
	cfg.Enabled = true
	cfg.Driver = DriverSQLite
	cfg.Categories = Categories{
		Chat: true, Gift: true, Superchat: true, Guard: true,
		Follow: true, Enter: true, Metrics: true, Pin: true,
	}
	return cfg
}

func actorEnvelope(typ string, seq, ts int64, payload *contract.Object) *contract.Object {
	return contract.ObjectOf(
		"v", 1, "seq", seq, "ts", ts, "source", "stub", "type", typ,
		"payload", contract.ObjectValue(payload),
	)
}

func sampleEnvelopes(baseTs int64) []*contract.Object {
	actor := func(openID string, uid int64, nick string) *contract.Object {
		return contract.ObjectOf("openId", openID, "uid", uid, "nickname", nick)
	}
	return []*contract.Object{
		actorEnvelope("event.guard", 1, baseTs+1*1000, contract.ObjectOf(
			"tier", "舰长", "months", 1, "actor", actor("u-guard", 1001, "舰长甲"))),
		actorEnvelope("event.gift", 2, baseTs+2*1000, contract.ObjectOf(
			"giftName", "辣条", "coinValue", 1, "count", 2)),
		actorEnvelope("event.follow", 3, baseTs+3*1000, contract.ObjectOf(
			"actor", actor("u-follow", 1002, "关注乙"))),
		actorEnvelope("event.sc", 4, baseTs+4*1000, contract.ObjectOf(
			"actor", actor("u-sc", 1003, "醒目丙"), "amount", 30, "text", "醒目留言")),
		actorEnvelope("chat.raw", 5, baseTs+5*1000, contract.ObjectOf(
			"actor", actor("u-chat", 1004, "弹幕丁"), "text", "普通弹幕", "origin", "open")),
		actorEnvelope("chat.cmd", 6, baseTs+6*1000, contract.ObjectOf(
			"actor", actor("u-chat", 1004, "弹幕丁"), "text", "点歌一首")),
		actorEnvelope("enter.note", 7, baseTs+7*1000, contract.ObjectOf(
			"actor", actor("u-enter", 1005, "进场戊"))),
		actorEnvelope("metric.like", 8, baseTs+8*1000, contract.ObjectOf("total", 10)),
		actorEnvelope("metric.live", 9, baseTs+9*1000, contract.ObjectOf("state", "started")),
		actorEnvelope("metric.extended", 10, baseTs+10*1000, contract.ObjectOf("key", "watched", "value", 5)),
		actorEnvelope("pin.ask", 11, baseTs+11*1000, contract.ObjectOf(
			"actor", actor("u-pin", 1006, "点歌己"), "text", "求翻牌", "refId", "ask-1")),
	}
}

func waitWritten(t *testing.T, s *Store, want uint64) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if s.written.Load() >= want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待 written=%d 超时（当前 %d）", want, s.written.Load())
}

func TestSQLiteIntegrationQueryCursorAndReopen(t *testing.T) {
	dir := t.TempDir()
	now := int64(1700000000000)
	shape := int64(1000)
	clock := func() int64 { return now }
	store := Open(enabledConfig(), nil, dir, WithQueueSize(128), WithFlushInterval(5*time.Millisecond),
		WithNow(clock), WithSourceKind("stub"))
	if status := store.Status(); status.Get("state").Str != StateReady {
		t.Fatalf("open state = %s (%s)", status.Get("state").Str, contract.Encode(status))
	}
	if _, err := os.Stat(filepath.Join(dir, SQLiteFileName)); err != nil {
		t.Fatalf("sqlite 文件未创建：%v", err)
	}

	base := int64(1700000000000 - 11*shape)
	for _, env := range sampleEnvelopes(base) {
		store.Enqueue(env)
	}
	waitWritten(t, store, 11)
	// 重复 (session_id, seq) 幂等：不重复入库
	store.Enqueue(sampleEnvelopes(base)[0])
	time.Sleep(30 * time.Millisecond)
	if got := store.written.Load(); got != 11 {
		t.Fatalf("重复 (session_id,seq) 后 written=%d，应为 11", got)
	}

	// 11 型样本查询：ORDER BY id DESC
	all, err := store.QueryEvents(200, nil, "", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	items := all.Get("items").Arr
	if len(items) != 11 {
		t.Fatalf("items=%d，应为 11", len(items))
	}
	if all.Get("nextCursor").Kind != contract.KindNull {
		t.Errorf("当页不足 limit 时 nextCursor 应为 null：%s", contract.Encode(all.Get("nextCursor")))
	}
	first := items[0].Obj
	if first.Get("type").Str != "pin.ask" || first.Get("text").Str != "求翻牌" {
		t.Errorf("首项应为最新 pin.ask：%s", contract.Encode(first))
	}
	lastItem := items[10].Obj
	if lastItem.Get("type").Str != "event.guard" || lastItem.Get("text").Str != "舰长" {
		t.Errorf("末项应为 event.guard 且 text 取 tier：%s", contract.Encode(lastItem))
	}
	guardActor := lastItem.Get("actor").Obj
	if guardActor.Get("openId").Str != "u-guard" || guardActor.Get("nickname").Str != "舰长甲" ||
		guardActor.Get("uid").Num != 1001 {
		t.Errorf("event.guard actor 不对：%s", contract.Encode(guardActor))
	}
	scItem := findItem(items, "event.sc")
	if scItem == nil || scItem.Get("text").Str != "醒目留言" {
		t.Errorf("event.sc text 不对：%v", scItem)
	}
	giftItem := findItem(items, "event.gift")
	if giftItem == nil || giftItem.Get("actor").Obj.Get("openId").Str != "" {
		t.Errorf("event.gift 无 actor 时 openId 应为空串：%v", giftItem)
	}
	if giftItem.Get("payload").Obj.Get("giftName").Str != "辣条" {
		t.Errorf("payload 原样字段丢失：%s", contract.Encode(giftItem.Get("payload")))
	}

	// 过滤：type csv / actor / session / since / until
	byType, err := store.QueryEvents(200, nil, "", []string{"chat.raw", "chat.cmd"}, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(byType.Get("items").Arr) != 2 {
		t.Errorf("type csv 过滤应得 2 条：%d", len(byType.Get("items").Arr))
	}
	byActor, err := store.QueryEvents(200, nil, "", nil, "u-chat", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(byActor.Get("items").Arr) != 2 {
		t.Errorf("actor 过滤应得 2 条：%d", len(byActor.Get("items").Arr))
	}
	bySession, err := store.QueryEvents(200, nil, store.currentSessionID(), nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(bySession.Get("items").Arr) != 11 {
		t.Errorf("session 过滤应得 11 条：%d", len(bySession.Get("items").Arr))
	}
	since := base + 9*shape
	until := base + 11*shape
	byRange, err := store.QueryEvents(200, nil, "", nil, "", &since, &until)
	if err != nil {
		t.Fatal(err)
	}
	if len(byRange.Get("items").Arr) != 3 {
		t.Errorf("since/until 闭区间应得 3 条：%d", len(byRange.Get("items").Arr))
	}

	// 游标分页：limit=5 三页（5/5/1），nextCursor 为字符串 id，末页 null
	page1, err := store.QueryEvents(5, nil, "", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(page1.Get("items").Arr) != 5 || page1.Get("nextCursor").Kind != contract.KindString {
		t.Fatalf("第一页应 5 条且带 nextCursor：%s", contract.Encode(page1))
	}
	cursor1 := page1.Get("nextCursor").Str
	before1, err := strconv.ParseUint(cursor1, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	page2, err := store.QueryEvents(5, &before1, "", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(page2.Get("items").Arr) != 5 {
		t.Fatalf("第二页应 5 条：%d", len(page2.Get("items").Arr))
	}
	before2, _ := strconv.ParseUint(page2.Get("nextCursor").Str, 10, 64)
	page3, err := store.QueryEvents(5, &before2, "", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(page3.Get("items").Arr) != 1 || page3.Get("nextCursor").Kind != contract.KindNull {
		t.Fatalf("第三页应 1 条且 nextCursor=null：%s", contract.Encode(page3))
	}

	// count：11 键恒定，total 与 byType 对账
	count, err := store.CountEvents("", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if count.Get("total").Num != 11 {
		t.Errorf("count.total=%v，应为 11", count.Get("total").Num)
	}
	byTypeObj := count.Get("byType").Obj
	if len(byTypeObj.Keys()) != 11 {
		t.Errorf("byType 应恒有 11 键：%v", byTypeObj.Keys())
	}
	for _, typ := range contract.EventTypes {
		if byTypeObj.Get(typ).Num != 1 {
			t.Errorf("byType[%s]=%v，应为 1", typ, byTypeObj.Get(typ))
		}
	}
	filteredCount, err := store.CountEvents("", []string{"chat.raw", "chat.cmd"}, "u-chat", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if filteredCount.Get("total").Num != 2 {
		t.Errorf("过滤 count.total=%v，应为 2", filteredCount.Get("total").Num)
	}

	// schema_migrations 记 version 1
	var migrations []SchemaMigration
	if err := store.db.Find(&migrations).Error; err != nil {
		t.Fatal(err)
	}
	if len(migrations) != 1 || migrations[0].Version != 1 {
		t.Fatalf("schema_migrations 应只有 version 1：%+v", migrations)
	}

	// sessions：本次运行中 endedAt=null；Close 后补 ended_at
	sessionsBefore, err := store.ListSessions(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(sessionsBefore.Get("items").Arr) != 1 {
		t.Fatalf("sessions 应 1 条：%s", contract.Encode(sessionsBefore))
	}
	if sessionsBefore.Get("items").Arr[0].Obj.Get("endedAt").Kind != contract.KindNull {
		t.Errorf("运行中 endedAt 应为 null：%s", contract.Encode(sessionsBefore))
	}
	if sessionsBefore.Get("items").Arr[0].Obj.Get("source").Str != "stub" {
		t.Errorf("sessions.source=%s", contract.Encode(sessionsBefore))
	}

	// Close 排水 + 补 ended_at；重开幂等：schema_migrations 仍 1 行、旧数据仍在
	if err := store.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	now += 5000
	reopened := Open(enabledConfig(), nil, dir, WithQueueSize(128), WithNow(clock), WithFlushInterval(5*time.Millisecond))
	if st := reopened.Status(); st.Get("state").Str != StateReady || st.Get("schemaVersion").Num != 1 {
		t.Fatalf("重开状态不对：%s", contract.Encode(st))
	}
	allAfter, err := reopened.QueryEvents(200, nil, "", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(allAfter.Get("items").Arr) != 11 {
		t.Errorf("重开后旧数据应仍在 11 条：%d", len(allAfter.Get("items").Arr))
	}
	sessionsAfter, err := reopened.ListSessions(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(sessionsAfter.Get("items").Arr) != 2 {
		t.Fatalf("重开后 sessions 应 2 条：%s", contract.Encode(sessionsAfter))
	}
	// started_at DESC：新会话在前且 endedAt=null；旧会话 endedAt 非 null
	newest := sessionsAfter.Get("items").Arr[0].Obj
	older := sessionsAfter.Get("items").Arr[1].Obj
	if newest.Get("endedAt").Kind != contract.KindNull {
		t.Errorf("新会话 endedAt 应为 null：%s", contract.Encode(newest))
	}
	if older.Get("endedAt").Kind != contract.KindNumber {
		t.Errorf("旧会话 endedAt 应已补：%s", contract.Encode(older))
	}
	var migrationsAfter []SchemaMigration
	if err := reopened.db.Find(&migrationsAfter).Error; err != nil {
		t.Fatal(err)
	}
	if len(migrationsAfter) != 1 {
		t.Errorf("重开不应重复迁移：%+v", migrationsAfter)
	}
	_ = reopened.Close(context.Background())
}

func findItem(items []*contract.Value, typ string) *contract.Object {
	for _, item := range items {
		if item.Obj.Get("type").Str == typ {
			return item.Obj
		}
	}
	return nil
}

func TestCloseDrainsImmediatelyQueuedRows(t *testing.T) {
	dir := t.TempDir()
	store := Open(enabledConfig(), nil, dir, WithQueueSize(64), WithFlushInterval(time.Second))
	for _, env := range sampleEnvelopes(1700000000000) {
		store.Enqueue(env)
	}
	if err := store.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	reopened := Open(enabledConfig(), nil, dir, WithQueueSize(64))
	defer reopened.Close(context.Background())
	page, err := reopened.QueryEvents(200, nil, "", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Get("items").Arr) != 11 {
		t.Errorf("Close 后应落盘 11 条，得到 %d", len(page.Get("items").Arr))
	}
}

func TestQueueBackpressureNonBlocking(t *testing.T) {
	dir := t.TempDir()
	store := Open(enabledConfig(), nil, dir, WithQueueSize(1), WithoutWorker())
	defer store.Close(context.Background())
	envs := sampleEnvelopes(1700000000000)
	start := time.Now()
	store.Enqueue(envs[0])
	store.Enqueue(envs[4])
	for i := 0; i < 50; i++ {
		store.Enqueue(envs[0])
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("Enqueue 阻塞了：%v", elapsed)
	}
	st := store.Status()
	if st.Get("dropped").Num != 51 {
		t.Errorf("dropped=%v，应为 51", st.Get("dropped"))
	}
	if st.Get("written").Num != 0 {
		t.Errorf("无 worker 时 written 应 0：%v", st.Get("written"))
	}
}

func TestQueueDropLoggingFirstThenEveryHundred(t *testing.T) {
	dir := t.TempDir()
	var lines []string
	lg := newTestLogger(&lines)
	store := Open(enabledConfig(), nil, dir, WithQueueSize(1), WithoutWorker(), WithLogger(lg))
	defer store.Close(context.Background())
	env := sampleEnvelopes(1700000000000)[0]
	for i := 0; i < 250; i++ {
		store.Enqueue(env)
	}
	st := store.Status()
	if st.Get("dropped").Num != 249 {
		t.Fatalf("dropped=%v，应为 249", st.Get("dropped"))
	}
	if len(lines) != 3 {
		t.Errorf("丢弃告警应 1+100+200 三条，得到 %d：%v", len(lines), lines)
	}
}

func TestWriteFailureDegradesState(t *testing.T) {
	dir := t.TempDir()
	store := Open(enabledConfig(), nil, dir, WithQueueSize(8), WithFlushInterval(5*time.Millisecond))
	defer store.Close(context.Background())
	// 弄坏 DB 句柄：下一条 flush 必然失败
	if err := store.sqlDB.Close(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	for i := 0; i < 6; i++ {
		store.Enqueue(sampleEnvelopes(1700000000000)[0])
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("坏 DB 下 Enqueue 阻塞了：%v", elapsed)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if store.writeErrors.Load() >= 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	st := store.Status()
	if st.Get("state").Str != StateDegraded {
		t.Errorf("坏 DB 后 state=%s，应为 degraded", st.Get("state").Str)
	}
	if st.Get("writeErrors").Num < 1 {
		t.Errorf("writeErrors=%v，应 >= 1", st.Get("writeErrors"))
	}
	if st.Get("dropped").Num < 1 {
		t.Errorf("失败批应计入 dropped：%v", st.Get("dropped"))
	}
	if st.Get("reasonCode").Str != ReasonWriteFailed || st.Get("lastErrorCode").Str != ReasonWriteFailed {
		t.Errorf("reasonCode/lastErrorCode 应为 write-failed：%s", contract.Encode(st))
	}
	// 降级后 Enqueue 仍不阻塞
	start = time.Now()
	store.Enqueue(sampleEnvelopes(1700000000000)[0])
	if time.Since(start) > 100*time.Millisecond {
		t.Errorf("降级后 Enqueue 不应阻塞")
	}
}

func TestMigrationFailureUnavailableAndRolledBack(t *testing.T) {
	dir := t.TempDir()
	store := Open(enabledConfig(), nil, dir, WithMigrations([]Migration{{
		Version: 1,
		Name:    "boom",
		Up: func(tx *gorm.DB) error {
			if err := tx.Migrator().CreateTable(&Event{}); err != nil {
				return err
			}
			return errors.New("boom")
		},
	}}))
	st := store.Status()
	if st.Get("state").Str != StateUnavailable || st.Get("reasonCode").Str != ReasonMigrateFailed {
		t.Fatalf("迁移失败应 unavailable/migrate-failed：%s", contract.Encode(st))
	}
	if st.Get("schemaVersion").Num != 0 {
		t.Errorf("迁移失败 schemaVersion 应为 0：%v", st.Get("schemaVersion"))
	}
	if store.accepting.Load() {
		t.Error("unavailable 时不应接受 Enqueue")
	}
	start := time.Now()
	store.Enqueue(sampleEnvelopes(1700000000000)[0])
	if time.Since(start) > 100*time.Millisecond {
		t.Error("unavailable 时 Enqueue 应立刻返回")
	}
	// 事务回滚：不留半套表（events 表不应存在）
	path := filepath.Join(dir, SQLiteFileName)
	raw, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	var count int
	if err := raw.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='events'").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Errorf("迁移失败后 events 表仍存在（事务未回滚）：count=%d", count)
	}
	if err := store.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestUnavailableReasonCodesAndDisabledShape(t *testing.T) {
	dir := t.TempDir()
	// disabled：不建目录、不碰文件系统、同形状计数 0
	disabledDir := filepath.Join(dir, "should-not-exist")
	disabled := Open(DefaultConfig(), nil, disabledDir, WithNow(func() int64 { return 1 }))
	st := disabled.Status()
	if keys := st.Keys(); !reflect.DeepEqual(keys, StatusBlockKeys()) {
		t.Errorf("disabled 状态键序 = %v，契约 %v", keys, StatusBlockKeys())
	}
	if st.Get("state").Str != StateDisabled || st.Get("enabled").Bool || st.Get("driver").Str != "" {
		t.Errorf("disabled 快照不对：%s", contract.Encode(st))
	}
	if st.Get("reasonCode").Kind != contract.KindNull || st.Get("lastErrorCode").Kind != contract.KindNull ||
		st.Get("lastWriteTs").Kind != contract.KindNull {
		t.Errorf("disabled 的 null 字段不对：%s", contract.Encode(st))
	}
	if _, err := os.Stat(disabledDir); !os.IsNotExist(err) {
		t.Errorf("disabled 时不应建目录：%v", err)
	}

	// unknown driver：不建目录
	unknownDir := filepath.Join(dir, "unknown-driver")
	unknownCfg := enabledConfig()
	unknownCfg.Driver = "mysql"
	unknown := Open(unknownCfg, nil, unknownDir)
	ust := unknown.Status()
	if ust.Get("state").Str != StateUnavailable || ust.Get("reasonCode").Str != ReasonDriverUnknown ||
		ust.Get("driver").Str != "" {
		t.Errorf("未知驱动应为 unavailable/driver-unknown：%s", contract.Encode(ust))
	}
	if _, err := os.Stat(unknownDir); !os.IsNotExist(err) {
		t.Errorf("未知驱动不应建目录：%v", err)
	}

	// postgres 缺 DSN / 占位 DSN
	pgCfg := DefaultConfig()
	pgCfg.Enabled = true
	pgCfg.Driver = DriverPostgres
	pgCfg.DSNRef = "events"
	missing := Open(pgCfg, nil, filepath.Join(dir, "pg1")).Status()
	if missing.Get("state").Str != StateUnavailable || missing.Get("reasonCode").Str != ReasonDsnMissing ||
		missing.Get("driver").Str != DriverPostgres || missing.Get("enabled").Bool != true {
		t.Errorf("dsn 缺失应为 unavailable/dsn-missing：%s", contract.Encode(missing))
	}
	secrets := contract.ObjectOf("databases", contract.ObjectOf(
		"events", contract.ObjectOf("dsn", "<postgres DSN>")))
	placeholder := Open(pgCfg, secrets, filepath.Join(dir, "pg2")).Status()
	if placeholder.Get("state").Str != StateUnavailable || placeholder.Get("reasonCode").Str != ReasonDsnPlaceholder {
		t.Errorf("dsn 占位应为 unavailable/dsn-placeholder：%s", contract.Encode(placeholder))
	}

	// sqlite 打不开（dataDir 其实是一个文件）→ open-failed
	blocker := filepath.Join(dir, "not-a-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	openFailed := Open(enabledConfig(), nil, blocker).Status()
	if openFailed.Get("state").Str != StateUnavailable || openFailed.Get("reasonCode").Str != ReasonOpenFailed {
		t.Errorf("建目录失败应为 unavailable/open-failed：%s", contract.Encode(openFailed))
	}
}

func TestRetentionPrunesOldEventsOnly(t *testing.T) {
	dir := t.TempDir()
	now := int64(1700000000000)
	day := int64(msPerDay)
	clock := func() int64 { return now }

	// 先不带保留写好旧/新两行
	seedCfg := enabledConfig()
	seedCfg.RetentionDays = 0
	seed := Open(seedCfg, nil, dir, WithNow(clock), WithFlushInterval(5*time.Millisecond))
	envs := []*contract.Object{
		actorEnvelope("chat.raw", 1, now-10*day, contract.ObjectOf(
			"actor", contract.ObjectOf("openId", "u-old"), "text", "旧弹幕", "origin", "open")),
		actorEnvelope("chat.raw", 2, now-2*day, contract.ObjectOf(
			"actor", contract.ObjectOf("openId", "u-new"), "text", "新弹幕", "origin", "open")),
	}
	for _, env := range envs {
		seed.Enqueue(env)
	}
	waitWritten(t, seed, 2)
	if err := seed.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	// 重开带保留 7 天：open 成功后立即清理旧行；sessions 不删
	cfg := enabledConfig()
	cfg.RetentionDays = 7
	store := Open(cfg, nil, dir, WithNow(clock), WithFlushInterval(5*time.Millisecond))
	if st := store.Status(); st.Get("state").Str != StateReady || st.Get("lastErrorCode").Kind != contract.KindNull {
		t.Fatalf("retention open 状态不对：%s", contract.Encode(st))
	}
	page, err := store.QueryEvents(200, nil, "", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Get("items").Arr) != 1 {
		t.Fatalf("prune 后应只剩 1 条新事件：%d", len(page.Get("items").Arr))
	}
	if page.Get("items").Arr[0].Obj.Get("text").Str != "新弹幕" {
		t.Errorf("剩余事件应是新弹幕：%s", contract.Encode(page.Get("items").Arr[0]))
	}
	sessions, err := store.ListSessions(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(sessions.Get("items").Arr) != 2 {
		t.Errorf("sessions 不应被 retention 删除：%d", len(sessions.Get("items").Arr))
	}
	_ = store.Close(context.Background())
}

func TestPruneFailureOnlyLastErrorCode(t *testing.T) {
	dir := t.TempDir()
	cfg := enabledConfig()
	cfg.RetentionDays = 7
	now := int64(1700000000000)
	store := Open(cfg, nil, dir, WithNow(func() int64 { return now }),
		WithFlushInterval(5*time.Millisecond))
	defer store.Close(context.Background())
	if err := store.sqlDB.Close(); err != nil {
		t.Fatal(err)
	}
	store.prune()
	st := store.Status()
	if st.Get("lastErrorCode").Str != ReasonPruneFailed {
		t.Errorf("prune 失败 lastErrorCode 应为 prune-failed：%s", contract.Encode(st))
	}
	if st.Get("writeErrors").Num != 0 {
		t.Errorf("prune 失败不应计入 writeErrors：%v", st.Get("writeErrors"))
	}
	if st.Get("state").Str != StateReady {
		t.Errorf("prune 失败状态仍应 ready：%s", st.Get("state").Str)
	}
}

func TestStatusReadyShape(t *testing.T) {
	dir := t.TempDir()
	store := Open(enabledConfig(), nil, dir)
	defer store.Close(context.Background())
	st := store.Status()
	if keys := st.Keys(); !reflect.DeepEqual(keys, StatusBlockKeys()) {
		t.Errorf("ready 状态键序 = %v，契约 %v", keys, StatusBlockKeys())
	}
	if !st.Get("enabled").Bool || st.Get("state").Str != StateReady ||
		st.Get("driver").Str != DriverSQLite || st.Get("schemaVersion").Num != 1 {
		t.Errorf("ready 快照不对：%s", contract.Encode(st))
	}
	if st.Get("reasonCode").Kind != contract.KindNull || st.Get("lastErrorCode").Kind != contract.KindNull ||
		st.Get("lastWriteTs").Kind != contract.KindNull {
		t.Errorf("初始 null 字段不对：%s", contract.Encode(st))
	}
	if st.Get("written").Num != 0 || st.Get("dropped").Num != 0 || st.Get("writeErrors").Num != 0 {
		t.Errorf("初始计数应 0：%s", contract.Encode(st))
	}
}

func TestParseConfigDefaultsAndOverrides(t *testing.T) {
	cfg := ParseConfig(nil)
	if cfg.Enabled || cfg.Driver != DriverSQLite || cfg.DSNRef != "" || cfg.RetentionDays != 0 {
		t.Errorf("默认配置不对：%+v", cfg)
	}
	if !cfg.Categories.Chat || !cfg.Categories.Gift || !cfg.Categories.Superchat ||
		!cfg.Categories.Guard || !cfg.Categories.Follow || !cfg.Categories.Pin ||
		cfg.Categories.Enter || cfg.Categories.Metrics {
		t.Errorf("默认类别不对：%+v", cfg.Categories)
	}
	raw := contract.ObjectOf(
		"persist", contract.ObjectOf(
			"enabled", true, "driver", "postgres", "dsnRef", "events", "retentionDays", 3,
			"categories", contract.ObjectOf("enter", true, "metrics", true, "pin", false),
		),
	)
	parsed := ParseConfig(raw)
	if !parsed.Enabled || parsed.Driver != DriverPostgres || parsed.DSNRef != "events" ||
		parsed.RetentionDays != 3 || !parsed.Categories.Enter || !parsed.Categories.Metrics ||
		parsed.Categories.Pin {
		t.Errorf("覆盖解析不对：%+v", parsed)
	}
}

func TestTextForRule(t *testing.T) {
	if got := textFor("event.guard", contract.ObjectOf("tier", "舰长", "text", "上舰感言")); got != "上舰感言" {
		t.Errorf("payload.text 非空应优先：%q", got)
	}
	if got := textFor("event.guard", contract.ObjectOf("tier", "舰长", "text", "")); got != "舰长" {
		t.Errorf("guard 无 text 应取 tier：%q", got)
	}
	if got := textFor("event.gift", contract.ObjectOf("giftName", "辣条")); got != "" {
		t.Errorf("其余型无 text 应为空串：%q", got)
	}
}

func TestDuplicateSeqCountsDroppedAndKeepsLastWriteTs(t *testing.T) {
	dir := t.TempDir()
	now := int64(1700000000000)
	store := Open(enabledConfig(), nil, dir, WithQueueSize(64), WithFlushInterval(5*time.Millisecond),
		WithNow(func() int64 { return now }), WithSourceKind("stub"))
	defer store.Close(context.Background())

	env := sampleEnvelopes(1700000000000)[0] // seq=1
	store.Enqueue(env)
	st := waitStatus(t, store, func(st *contract.Object) bool {
		return st.Get("written").Num >= 1 && st.Get("lastWriteTs").Kind == contract.KindNumber
	}, "首条落库并写 lastWriteTs")
	firstLastWrite := st.Get("lastWriteTs").Num
	if firstLastWrite != float64(now) {
		t.Fatalf("首条 lastWriteTs = %v，应为 %d", firstLastWrite, now)
	}

	now += 2500
	store.Enqueue(env) // 同 session、同 seq：ON CONFLICT 静默跳过
	st = waitStatus(t, store, func(st *contract.Object) bool {
		return st.Get("dropped").Num >= 1
	}, "同 (session_id, seq) 重复行计入 dropped")
	if got := st.Get("written").Num; got != 1 {
		t.Errorf("重复行后 written = %v，应为 1", got)
	}
	if got := st.Get("dropped").Num; got != 1 {
		t.Errorf("重复行后 dropped = %v，应为 1", got)
	}
	if got := st.Get("lastWriteTs").Num; got != firstLastWrite {
		t.Errorf("重复行不应推进 lastWriteTs：得 %v，原值 %v", got, firstLastWrite)
	}

	// 后续真的新行仍要推进 lastWriteTs（别把「不发假推进」写成永不推进）
	next := sampleEnvelopes(1700000000000)[1] // seq=2
	store.Enqueue(next)
	st = waitStatus(t, store, func(st *contract.Object) bool {
		return st.Get("written").Num >= 2
	}, "新行落库")
	if got := st.Get("lastWriteTs").Num; got != float64(now) {
		t.Errorf("新行 lastWriteTs = %v，应为 %d", got, now)
	}
	if got := st.Get("dropped").Num; got != 1 {
		t.Errorf("新行不应计入 dropped：%v", got)
	}
}

func waitStatus(t *testing.T, s *Store, cond func(*contract.Object) bool, what string) *contract.Object {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st := s.Status()
		if cond(st) {
			return st
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待「%s」超时，当前状态：%s", what, contract.Encode(s.Status()))
	return nil
}

func TestRotateSessionEndsOldAndPersistsRestartedSeq(t *testing.T) {
	dir := t.TempDir()
	now := int64(1700000000000)
	store := Open(enabledConfig(), nil, dir, WithQueueSize(64), WithFlushInterval(5*time.Millisecond),
		WithNow(func() int64 { return now }), WithSourceKind("stub"))
	defer store.Close(context.Background())

	oldID := store.currentSessionID()
	if len(oldID) != 32 {
		t.Fatalf("初始 sessionID = %q，应为 32 位 hex", oldID)
	}
	base := int64(1700000000000 - 11*1000)
	for _, env := range sampleEnvelopes(base) {
		store.Enqueue(env)
	}
	waitWritten(t, store, 11)

	now += 5000
	rotateAt := now
	store.RotateSession("open")
	newID := store.currentSessionID()
	if newID == oldID || len(newID) != 32 {
		t.Fatalf("轮换后 sessionID = %q（旧 %q），应为新 32 位 hex", newID, oldID)
	}
	sessions, err := store.ListSessions(10)
	if err != nil {
		t.Fatal(err)
	}
	items := sessions.Get("items").Arr
	if len(items) != 2 {
		t.Fatalf("轮换后 sessions 应 2 条：%s", contract.Encode(sessions))
	}
	newest, older := items[0].Obj, items[1].Obj
	if newest.Get("id").Str != newID || newest.Get("source").Str != "open" ||
		newest.Get("endedAt").Kind != contract.KindNull ||
		newest.Get("startedAt").Num != float64(rotateAt) {
		t.Errorf("新会话行不对：%s", contract.Encode(newest))
	}
	if older.Get("id").Str != oldID || older.Get("source").Str != "stub" ||
		older.Get("endedAt").Kind != contract.KindNumber ||
		older.Get("endedAt").Num != float64(rotateAt) {
		t.Errorf("旧会话行应补 ended_at=%d：%s", rotateAt, contract.Encode(older))
	}

	// 模拟源重启后 seq 从 1 重新开始：新 session 下必须全部落库，不再撞 uq_events_session_seq
	now += 1000
	restartBase := int64(1700000000000 + 1000)
	for _, env := range sampleEnvelopes(restartBase)[:4] {
		store.Enqueue(env)
	}
	waitWritten(t, store, 15)
	st := store.Status()
	if got := st.Get("dropped").Num; got != 0 {
		t.Errorf("重启重放后 dropped = %v，应为 0", got)
	}
	if got := st.Get("written").Num; got != 15 {
		t.Errorf("重启重放后 written = %v，应为 15", got)
	}
	oldEvents, err := store.QueryEvents(200, nil, oldID, nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(oldEvents.Get("items").Arr) != 11 {
		t.Errorf("旧 session 事件应仍为 11 条：%d", len(oldEvents.Get("items").Arr))
	}
	newEvents, err := store.QueryEvents(200, nil, newID, nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(newEvents.Get("items").Arr) != 4 {
		t.Errorf("新 session 事件应为 4 条：%d", len(newEvents.Get("items").Arr))
	}
	sessions, err = store.ListSessions(10)
	if err != nil {
		t.Fatal(err)
	}
	older = sessions.Get("items").Arr[1].Obj
	if older.Get("endedAt").Num != float64(rotateAt) {
		t.Errorf("旧会话 ended_at 不应被后续写入改写：%s", contract.Encode(older))
	}
}

func TestRotateSessionNoOpWhenDisabledOrUnavailable(t *testing.T) {
	dir := t.TempDir()
	disabledDir := filepath.Join(dir, "disabled")
	disabled := Open(DefaultConfig(), nil, disabledDir)
	disabled.RotateSession("open") // no-op，不 panic
	if st := disabled.Status(); st.Get("state").Str != StateDisabled {
		t.Errorf("disabled 轮换后状态变了：%s", contract.Encode(st))
	}
	if _, err := os.Stat(disabledDir); !os.IsNotExist(err) {
		t.Errorf("disabled 轮换不应建目录：%v", err)
	}

	unknownCfg := enabledConfig()
	unknownCfg.Driver = "mysql"
	unavailableDir := filepath.Join(dir, "unknown")
	unavailable := Open(unknownCfg, nil, unavailableDir)
	unavailable.RotateSession("open") // no-op，不 panic
	if st := unavailable.Status(); st.Get("state").Str != StateUnavailable ||
		st.Get("reasonCode").Str != ReasonDriverUnknown {
		t.Errorf("unavailable 轮换后状态变了：%s", contract.Encode(st))
	}
	if _, err := os.Stat(unavailableDir); !os.IsNotExist(err) {
		t.Errorf("unavailable 轮换不应建目录：%v", err)
	}
}

func TestRotateSessionFailureKeepsOldSessionAndLogs(t *testing.T) {
	dir := t.TempDir()
	var lines []string
	store := Open(enabledConfig(), nil, dir, WithoutWorker(), WithLogger(newTestLogger(&lines)))
	oldID := store.currentSessionID()
	if err := store.sqlDB.Close(); err != nil {
		t.Fatal(err)
	}
	store.RotateSession("open") // 失败隔离：不 panic、不阻塞
	if got := store.currentSessionID(); got != oldID {
		t.Errorf("轮换失败后 sessionID = %q，应保留旧会话 %q", got, oldID)
	}
	if !strings.Contains(strings.Join(lines, "\n"), "轮换落库会话失败") {
		t.Errorf("轮换失败应记告警日志：%v", lines)
	}
	_ = store.Close(context.Background())
}

func newTestLogger(lines *[]string) *logging.Logger {
	return logging.New(logging.Options{
		Sink: func(line string) { *lines = append(*lines, line) },
	})
}

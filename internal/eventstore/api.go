// 只读查询响应构造（§5.9）：/api/events、/api/events/count、/api/sessions
package eventstore

import (
	"errors"
	"strconv"

	"gorm.io/gorm"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// eventFilter 是 events 两个端点的共同过滤条件（limit / before 只在 QueryEvents 生效）。
type eventFilter struct {
	Session string
	Types   []string
	Actor   string
	Since   *int64
	Until   *int64
}

func applyFilters(q *gorm.DB, filter eventFilter) *gorm.DB {
	if filter.Session != "" {
		q = q.Where("session_id = ?", filter.Session)
	}
	if len(filter.Types) > 0 {
		q = q.Where("type IN ?", filter.Types)
	}
	if filter.Actor != "" {
		q = q.Where("actor_open_id = ?", filter.Actor)
	}
	if filter.Since != nil {
		q = q.Where("ts >= ?", *filter.Since)
	}
	if filter.Until != nil {
		q = q.Where("ts <= ?", *filter.Until)
	}
	return q
}

// QueryEvents 返回一页事件（ORDER BY id DESC）。
func (s *Store) QueryEvents(limit int, before *uint64, session string, types []string, actor string, since, until *int64) (*contract.Object, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("eventstore: database not open")
	}
	filter := eventFilter{Session: session, Types: types, Actor: actor, Since: since, Until: until}
	q := applyFilters(s.db.Model(&Event{}), filter)
	if before != nil {
		q = q.Where("id < ?", *before)
	}
	var rows []Event
	if err := q.Order("id DESC").Limit(limit).Find(&rows).Error; err != nil {
		return nil, err
	}
	items := make([]*contract.Value, 0, len(rows))
	for i := range rows {
		items = append(items, eventItem(&rows[i]))
	}
	var nextCursor *contract.Value = contract.Null()
	if len(rows) == limit && len(rows) > 0 {
		nextCursor = contract.Str(strconv.FormatUint(rows[len(rows)-1].ID, 10))
	}
	return contract.ObjectOf(
		"ok", contract.Bool(true),
		"items", contract.Array(items...),
		"nextCursor", nextCursor,
	), nil
}

// CountEvents 返回同过滤条件下的总数与 11 型分布（0 也写）。
func (s *Store) CountEvents(session string, types []string, actor string, since, until *int64) (*contract.Object, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("eventstore: database not open")
	}
	filter := eventFilter{Session: session, Types: types, Actor: actor, Since: since, Until: until}
	counts := make(map[string]int64, len(contract.EventTypes))
	for _, typ := range contract.EventTypes {
		counts[typ] = 0
	}
	var grouped []struct {
		Type  string
		Count int64
	}
	q := applyFilters(s.db.Model(&Event{}), filter)
	if err := q.Select("type, COUNT(*) AS count").Group("type").Scan(&grouped).Error; err != nil {
		return nil, err
	}
	var total int64
	for _, row := range grouped {
		counts[row.Type] = row.Count
		total += row.Count
	}
	byTypePairs := make([]any, 0, len(contract.EventTypes)*2)
	for _, typ := range contract.EventTypes {
		byTypePairs = append(byTypePairs, typ, contract.Num(float64(counts[typ])))
	}
	return contract.ObjectOf(
		"ok", contract.Bool(true),
		"total", contract.Num(float64(total)),
		"byType", contract.ObjectOf(byTypePairs...),
	), nil
}

// ListSessions 返回最近会话（started_at DESC）。
func (s *Store) ListSessions(limit int) (*contract.Object, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("eventstore: database not open")
	}
	var rows []Session
	if err := s.db.Model(&Session{}).Order("started_at DESC, id DESC").Limit(limit).Find(&rows).Error; err != nil {
		return nil, err
	}
	items := make([]*contract.Value, 0, len(rows))
	for _, row := range rows {
		var ended *contract.Value = contract.Null()
		if row.EndedAt != nil {
			ended = contract.Num(float64(*row.EndedAt))
		}
		items = append(items, contract.ObjectValue(contract.ObjectOf(
			"id", contract.Str(row.ID),
			"startedAt", contract.Num(float64(row.StartedAt)),
			"endedAt", ended,
			"source", contract.Str(row.Source),
		)))
	}
	return contract.ObjectOf(
		"ok", contract.Bool(true),
		"items", contract.Array(items...),
	), nil
}

func eventItem(row *Event) *contract.Value {
	actorPairs := make([]any, 0, 6)
	actorPairs = append(actorPairs, "openId", contract.Str(row.ActorOpenID))
	if row.ActorUID != nil {
		actorPairs = append(actorPairs, "uid", contract.Num(float64(*row.ActorUID)))
	}
	if row.ActorNickname != "" {
		actorPairs = append(actorPairs, "nickname", contract.Str(row.ActorNickname))
	}
	var payload *contract.Value = contract.ObjectValue(contract.NewObject())
	if parsed, err := contract.Parse(row.Payload); err == nil && parsed != nil {
		payload = parsed
	}
	return contract.ObjectValue(contract.ObjectOf(
		"id", contract.Num(float64(row.ID)),
		"sessionId", contract.Str(row.SessionID),
		"seq", contract.Num(float64(row.Seq)),
		"ts", contract.Num(float64(row.Ts)),
		"receivedAt", contract.Num(float64(row.ReceivedAt)),
		"type", contract.Str(row.Type),
		"actor", contract.ObjectValue(contract.ObjectOf(actorPairs...)),
		"text", contract.Str(row.Text),
		"payload", payload,
	))
}

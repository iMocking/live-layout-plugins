// 只读查询 API 与 CORS（DEC-87 / REQ-57；§5.9 / §5.10）
//
// 挂 /api/ 前缀，与 /status 走同一条 handleHTTP 准入链（环回、方法、CORS、参数）。
package transport

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// 查询 API 路径（契约顺序）。
const (
	EventsPath      = "/api/events"
	EventsCountPath = "/api/events/count"
	SessionsPath    = "/api/sessions"
)

// EventSink 是落库写入的窄接口（transport 不 import eventstore，由 cmd 组装注入）。
type EventSink interface {
	Enqueue(envelope *contract.Object)
	Status() *contract.Object
	Close(ctx context.Context) error
}

// EventQuery 是只读查询的窄接口（与 EventSink 同一注入点）。
type EventQuery interface {
	QueryEvents(limit int, before *uint64, session string, types []string, actor string, since, until *int64) (*contract.Object, error)
	CountEvents(session string, types []string, actor string, since, until *int64) (*contract.Object, error)
	ListSessions(limit int) (*contract.Object, error)
}

// 分页限额（契约 storage.api.limits 的单一来源；transport/pack_test.go 对账）。
const (
	EventsLimitDefault   = 50
	EventsLimitMin       = 1
	EventsLimitMax       = 200
	SessionsLimitDefault = 20
	SessionsLimitMin     = 1
	SessionsLimitMax     = 100
)

// APIPaths 是 /api/* 三路径（契约顺序）。
func APIPaths() []string { return []string{EventsPath, EventsCountPath, SessionsPath} }

// KnownPaths 是 404 not-found 的 known 清单（与契约 transport.http.notFoundKnown 同序）。
func KnownPaths() []string {
	out := []string{"/", StatusPath, StatusStreamPath, LogExportPath, WSPath + " (websocket)"}
	return append(out, APIPaths()...)
}

func isAPIPath(path string) bool {
	return path == "/api" || strings.HasPrefix(path, "/api/")
}

// disabledStorageStatus 是未注入 sink 时的固定快照（与 eventstore disabled 同形制）。
func disabledStorageStatus() *contract.Object {
	return contract.ObjectOf(
		"enabled", false,
		"state", "disabled",
		"driver", "",
		"reasonCode", contract.Null(),
		"written", 0,
		"dropped", 0,
		"writeErrors", 0,
		"lastErrorCode", contract.Null(),
		"lastWriteTs", contract.Null(),
		"schemaVersion", 0,
	)
}

func (s *Server) storageStatus() *contract.Object {
	if s.sink != nil {
		if status := s.sink.Status(); status != nil {
			return status
		}
	}
	return disabledStorageStatus()
}

// admitAPIOrigin 实现 §5.10：带 Origin 必须在 ConfigWriteOrigins 内，否则 403 fail closed；
// 无 Origin 放行；放行时回 Access-Control-Allow-Origin + Vary: Origin（不发 Allow-Credentials）。
func (s *Server) admitAPIOrigin(w http.ResponseWriter, r *http.Request) bool {
	vals, present := r.Header["Origin"]
	if !present {
		return true
	}
	origin := ""
	if len(vals) == 1 {
		origin = vals[0]
	}
	allowed := origin != "" && origin != "null"
	if allowed {
		found := false
		for _, candidate := range ConfigWriteOrigins(s.servedPort, s.servedHost) {
			if origin == candidate {
				found = true
				break
			}
		}
		allowed = found
	}
	if !allowed {
		s.log.Warn("transport.http", "API 来源不在白名单，已拒绝", contract.ObjectOf(
			"path", r.URL.Path,
		))
		s.writeJSON(w, 403, contract.ObjectOf(
			"ok", false, "error", "origin-not-allowed",
			"message", "来源不在允许的白名单内（CORS 只放行本机 console 与网关源）",
		))
		return false
	}
	w.Header().Set("Access-Control-Allow-Origin", origin)
	w.Header().Add("Vary", "Origin")
	return true
}

func (s *Server) handleAPI(w http.ResponseWriter, r *http.Request, path string) {
	if !s.admitAPIOrigin(w, r) {
		return
	}
	switch path {
	case EventsPath:
		s.handleEventsAPI(w, r)
	case EventsCountPath:
		s.handleEventsCountAPI(w, r)
	case SessionsPath:
		s.handleSessionsAPI(w, r)
	default:
		s.writeJSON(w, 404, contract.ObjectOf(
			"ok", false, "error", "not-found", "message", "未知路径 "+path,
			"known", stringsValue(KnownPaths()),
		))
	}
}

func (s *Server) apiStorageReady(w http.ResponseWriter) bool {
	status := s.storageStatus()
	state, _ := status.Get("state").Text()
	switch state {
	case "disabled":
		s.writeJSON(w, 503, contract.ObjectOf(
			"ok", false, "error", "storage-disabled",
			"message", "数据落库未开启（config/config.local.yaml 的 persist.enabled）",
		))
		return false
	case "unavailable":
		reason := status.Get("reasonCode")
		if reason == nil {
			reason = contract.Null()
		}
		s.writeJSON(w, 503, contract.ObjectOf(
			"ok", false, "error", "storage-unavailable", "reasonCode", reason,
		))
		return false
	}
	return true
}

func (s *Server) badParams(w http.ResponseWriter, param, message string) {
	s.writeJSON(w, 400, contract.ObjectOf(
		"ok", false, "error", "bad-params", "param", param, "message", message,
	))
}

func (s *Server) parseQueryParams(w http.ResponseWriter, r *http.Request, allowed []string) (url.Values, bool) {
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		s.badParams(w, "", "查询串无法解析")
		return nil, false
	}
	allowedSet := make(map[string]bool, len(allowed))
	for _, name := range allowed {
		allowedSet[name] = true
	}
	for name, vals := range values {
		if !allowedSet[name] {
			s.badParams(w, name, "未知参数 "+name)
			return nil, false
		}
		if len(vals) != 1 {
			s.badParams(w, name, "参数重复 "+name)
			return nil, false
		}
	}
	return values, true
}

func (s *Server) parseLimit(w http.ResponseWriter, values url.Values, def, min, max int) (int, bool) {
	vals, ok := values["limit"]
	if !ok {
		return def, true
	}
	n, err := strconv.Atoi(vals[0])
	if err != nil || n < min || n > max {
		s.badParams(w, "limit", "limit 必须是 "+strconv.Itoa(min)+".."+strconv.Itoa(max)+" 的整数")
		return 0, false
	}
	return n, true
}

func (s *Server) parseBefore(w http.ResponseWriter, values url.Values) (*uint64, bool) {
	vals, ok := values["before"]
	if !ok {
		return nil, true
	}
	n, err := strconv.ParseUint(vals[0], 10, 64)
	if err != nil || n == 0 {
		s.badParams(w, "before", "before 必须是正整数游标（上一页最后一条 id）")
		return nil, false
	}
	return &n, true
}

func (s *Server) parseMs(w http.ResponseWriter, values url.Values, name string) (*int64, bool) {
	vals, ok := values[name]
	if !ok {
		return nil, true
	}
	n, err := strconv.ParseInt(vals[0], 10, 64)
	if err != nil || n < 0 {
		s.badParams(w, name, name+" 必须是非负整数毫秒时间戳")
		return nil, false
	}
	return &n, true
}

func (s *Server) parseTypes(w http.ResponseWriter, values url.Values) ([]string, bool) {
	vals, ok := values["type"]
	if !ok {
		return nil, true
	}
	raw := vals[0]
	if raw == "" {
		s.badParams(w, "type", "type 必须是 11 型事件的逗号分隔子集")
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]string, 0, 4)
	for _, part := range strings.Split(raw, ",") {
		if !contract.IsEventType(part) {
			s.badParams(w, "type", "未知事件类型 "+part)
			return nil, false
		}
		if !seen[part] {
			seen[part] = true
			out = append(out, part)
		}
	}
	return out, true
}

func (s *Server) eventFilters(w http.ResponseWriter, values url.Values) (session string, types []string, actor string, since, until *int64, ok bool) {
	if vals, exists := values["session"]; exists {
		session = vals[0]
	}
	if vals, exists := values["actor"]; exists {
		actor = vals[0]
	}
	var parsed bool
	types, parsed = s.parseTypes(w, values)
	if !parsed {
		return "", nil, "", nil, nil, false
	}
	since, parsed = s.parseMs(w, values, "since")
	if !parsed {
		return "", nil, "", nil, nil, false
	}
	until, parsed = s.parseMs(w, values, "until")
	if !parsed {
		return "", nil, "", nil, nil, false
	}
	return session, types, actor, since, until, true
}

func (s *Server) handleEventsAPI(w http.ResponseWriter, r *http.Request) {
	if !s.apiStorageReady(w) {
		return
	}
	values, ok := s.parseQueryParams(w, r, []string{"limit", "before", "session", "type", "actor", "since", "until"})
	if !ok {
		return
	}
	limit, ok := s.parseLimit(w, values, EventsLimitDefault, EventsLimitMin, EventsLimitMax)
	if !ok {
		return
	}
	before, ok := s.parseBefore(w, values)
	if !ok {
		return
	}
	session, types, actor, since, until, ok := s.eventFilters(w, values)
	if !ok {
		return
	}
	if s.query == nil {
		s.writeJSON(w, 500, contract.ObjectOf("ok", false, "error", "query-failed"))
		return
	}
	result, err := s.query.QueryEvents(limit, before, session, types, actor, since, until)
	if err != nil || result == nil {
		s.writeJSON(w, 500, contract.ObjectOf("ok", false, "error", "query-failed"))
		return
	}
	s.writeJSON(w, 200, result)
}

func (s *Server) handleEventsCountAPI(w http.ResponseWriter, r *http.Request) {
	if !s.apiStorageReady(w) {
		return
	}
	values, ok := s.parseQueryParams(w, r, []string{"session", "type", "actor", "since", "until"})
	if !ok {
		return
	}
	session, types, actor, since, until, ok := s.eventFilters(w, values)
	if !ok {
		return
	}
	if s.query == nil {
		s.writeJSON(w, 500, contract.ObjectOf("ok", false, "error", "query-failed"))
		return
	}
	result, err := s.query.CountEvents(session, types, actor, since, until)
	if err != nil || result == nil {
		s.writeJSON(w, 500, contract.ObjectOf("ok", false, "error", "query-failed"))
		return
	}
	s.writeJSON(w, 200, result)
}

func (s *Server) handleSessionsAPI(w http.ResponseWriter, r *http.Request) {
	if !s.apiStorageReady(w) {
		return
	}
	values, ok := s.parseQueryParams(w, r, []string{"limit"})
	if !ok {
		return
	}
	limit, ok := s.parseLimit(w, values, SessionsLimitDefault, SessionsLimitMin, SessionsLimitMax)
	if !ok {
		return
	}
	if s.query == nil {
		s.writeJSON(w, 500, contract.ObjectOf("ok", false, "error", "query-failed"))
		return
	}
	result, err := s.query.ListSessions(limit)
	if err != nil || result == nil {
		s.writeJSON(w, 500, contract.ObjectOf("ok", false, "error", "query-failed"))
		return
	}
	s.writeJSON(w, 200, result)
}

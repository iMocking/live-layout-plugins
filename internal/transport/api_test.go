// 只读查询 API 与 CORS 用例（DEC-87 / REQ-57；§5.9 / §5.10 / §5.12）。
//
// 分两层：httptest 直调 handleHTTP 锁参数校验、503 门与 CORS 判定；
// 末条真 socket + 真 eventstore（sqlite）臂把 /status.storage 与 /api/* 端到端串一遍。
package transport

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/eventstore"
)

type apiStubSink struct {
	status   *contract.Object
	enqueued int
	closed   bool
}

func (f *apiStubSink) Enqueue(_ *contract.Object)  { f.enqueued++ }
func (f *apiStubSink) Status() *contract.Object    { return f.status }
func (f *apiStubSink) Close(context.Context) error { f.closed = true; return nil }

type apiStubQuery struct {
	eventsResult   *contract.Object
	countResult    *contract.Object
	sessionsResult *contract.Object
	err            error

	eventsCalled  bool
	evLimit       int
	evBefore      *uint64
	evSession     string
	evTypes       []string
	evActor       string
	evSince       *int64
	evUntil       *int64
	countCalled   bool
	countSession  string
	countTypes    []string
	countActor    string
	countSince    *int64
	countUntil    *int64
	sessionCalled bool
	sessionsLimit int
}

func (q *apiStubQuery) QueryEvents(limit int, before *uint64, session string, types []string, actor string, since, until *int64) (*contract.Object, error) {
	q.eventsCalled = true
	q.evLimit, q.evBefore, q.evSession, q.evTypes, q.evActor, q.evSince, q.evUntil = limit, before, session, types, actor, since, until
	return q.eventsResult, q.err
}

func (q *apiStubQuery) CountEvents(session string, types []string, actor string, since, until *int64) (*contract.Object, error) {
	q.countCalled = true
	q.countSession, q.countTypes, q.countActor, q.countSince, q.countUntil = session, types, actor, since, until
	return q.countResult, q.err
}

func (q *apiStubQuery) ListSessions(limit int) (*contract.Object, error) {
	q.sessionCalled = true
	q.sessionsLimit = limit
	return q.sessionsResult, q.err
}

func apiStatus(state, reason string) *contract.Object {
	var reasonVal *contract.Value = contract.Null()
	if reason != "" {
		reasonVal = contract.Str(reason)
	}
	return contract.ObjectOf(
		"enabled", true,
		"state", state,
		"driver", "sqlite",
		"reasonCode", reasonVal,
		"written", 3,
		"dropped", 0,
		"writeErrors", 0,
		"lastErrorCode", contract.Null(),
		"lastWriteTs", contract.Num(1700000000000),
		"schemaVersion", 1,
	)
}

func newStubQuery() *apiStubQuery {
	return &apiStubQuery{
		eventsResult: contract.ObjectOf(
			"ok", true,
			"items", contract.Array(contract.ObjectValue(contract.ObjectOf("id", 7))),
			"nextCursor", contract.Null(),
		),
		countResult: contract.ObjectOf(
			"ok", true,
			"total", 9,
			"byType", contract.ObjectValue(contract.ObjectOf("chat.raw", 9)),
		),
		sessionsResult: contract.ObjectOf("ok", true, "items", contract.Array()),
	}
}

func startAPIServer(t *testing.T, sink *apiStubSink, query *apiStubQuery) *Server {
	t.Helper()
	return startTestServer(t, nil, func(o *Options) {
		if sink != nil {
			o.EventSink = sink
		}
		if query != nil {
			o.EventQuery = query
		}
	})
}

// callAPI 直调 handleHTTP（httptest 臂）：origin=nil 表示不带 Origin 头。
func callAPI(t *testing.T, s *Server, target string, origin *string) (*httptest.ResponseRecorder, *contract.Object) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, target, nil)
	req.RemoteAddr = "127.0.0.1:54321"
	if origin != nil {
		req.Header["Origin"] = []string{*origin}
	}
	rec := httptest.NewRecorder()
	s.handleHTTP(rec, req)
	body := strings.TrimSpace(rec.Body.String())
	if body == "" {
		return rec, nil
	}
	v, err := contract.Parse(body)
	if err != nil {
		t.Fatalf("%s 响应不是合法 JSON（%q）：%v", target, rec.Body.String(), err)
	}
	return rec, v.ObjOrNil()
}

func TestAPIQueryArgsAndParams(t *testing.T) {
	sink := &apiStubSink{status: apiStatus("ready", "")}
	query := newStubQuery()
	s := startAPIServer(t, sink, query)

	rec, body := callAPI(t, s, "/api/events?limit=2&before=9&session=s1&type=chat.raw,event.gift,chat.raw&actor=u1&since=100&until=200", nil)
	if rec.Code != 200 {
		t.Fatalf("/api/events 状态码 = %d：%s", rec.Code, rec.Body.String())
	}
	if !query.eventsCalled || query.evLimit != 2 || query.evBefore == nil || *query.evBefore != 9 ||
		query.evSession != "s1" || query.evActor != "u1" ||
		query.evSince == nil || *query.evSince != 100 || query.evUntil == nil || *query.evUntil != 200 {
		t.Fatalf("查询参数解析不符：%+v", query)
	}
	if strings.Join(query.evTypes, ",") != "chat.raw,event.gift" {
		t.Errorf("type 应去重并保序：%v", query.evTypes)
	}
	if body.Get("ok").Bool != true || len(body.Get("items").Arr) != 1 {
		t.Errorf("响应未透传查询结果：%s", contract.Encode(body))
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Errorf("无 Origin 请求不得回 ACAO：%q", got)
	}
	if got := rec.Header().Get("Vary"); got != "" {
		t.Errorf("无 Origin 请求不得加 Vary：%q", got)
	}

	// 缺省值：events limit=50，count 无 limit，sessions limit=20。
	rec, _ = callAPI(t, s, "/api/events", nil)
	if rec.Code != 200 || query.evLimit != 50 || query.evBefore != nil || query.evSession != "" ||
		len(query.evTypes) != 0 || query.evActor != "" || query.evSince != nil || query.evUntil != nil {
		t.Errorf("events 缺省参数不符：code=%d q=%+v", rec.Code, query)
	}
	rec, body = callAPI(t, s, "/api/events/count?type=event.gift&session=s2&actor=u2&since=0&until=300", nil)
	if rec.Code != 200 || !query.countCalled || query.countSession != "s2" || query.countActor != "u2" ||
		strings.Join(query.countTypes, ",") != "event.gift" ||
		query.countSince == nil || *query.countSince != 0 || query.countUntil == nil || *query.countUntil != 300 {
		t.Errorf("count 参数解析不符：code=%d q=%+v", rec.Code, query)
	}
	if body.Get("total").Num != 9 {
		t.Errorf("count 响应未透传：%s", contract.Encode(body))
	}
	rec, _ = callAPI(t, s, "/api/sessions?limit=5", nil)
	if rec.Code != 200 || !query.sessionCalled || query.sessionsLimit != 5 {
		t.Errorf("sessions limit 解析不符：code=%d q=%+v", rec.Code, query)
	}
	rec, _ = callAPI(t, s, "/api/sessions", nil)
	if rec.Code != 200 || query.sessionsLimit != 20 {
		t.Errorf("sessions 缺省 limit 应为 20：code=%d got=%d", rec.Code, query.sessionsLimit)
	}

	badCases := []struct{ target, param string }{
		{"/api/events?limit=0", "limit"},
		{"/api/events?limit=201", "limit"},
		{"/api/events?limit=x", "limit"},
		{"/api/events?before=0", "before"},
		{"/api/events?before=-1", "before"},
		{"/api/events?before=x", "before"},
		{"/api/events?since=-1", "since"},
		{"/api/events?until=x", "until"},
		{"/api/events?type=", "type"},
		{"/api/events?type=chat.raw,nope", "type"},
		{"/api/events?limit=1&limit=2", "limit"},
		{"/api/events?foo=1", "foo"},
		{"/api/events?session=a&session=b", "session"},
		{"/api/events?type=chat.raw&type=event.gift", "type"},
		{"/api/events/count?limit=1", "limit"},
		{"/api/events/count?type=x", "type"},
		{"/api/sessions?session=s1", "session"},
		{"/api/sessions?limit=0", "limit"},
		{"/api/sessions?limit=101", "limit"},
	}
	beforeCalls := struct{ e, c, s int }{boolInt(query.eventsCalled), boolInt(query.countCalled), boolInt(query.sessionCalled)}
	for _, c := range badCases {
		rec, body := callAPI(t, s, c.target, nil)
		if rec.Code != 400 {
			t.Errorf("%s 状态码 = %d（望 400）", c.target, rec.Code)
			continue
		}
		if body == nil || body.Get("error").Str != "bad-params" {
			t.Errorf("%s error 应为 bad-params：%s", c.target, rec.Body.String())
			continue
		}
		if body.Get("param").Str != c.param {
			t.Errorf("%s param = %q（望 %q）", c.target, body.Get("param").Str, c.param)
		}
		if body.Get("message").Str == "" {
			t.Errorf("%s 缺 message", c.target)
		}
	}
	if boolInt(query.eventsCalled) != beforeCalls.e || boolInt(query.countCalled) != beforeCalls.c || boolInt(query.sessionCalled) != beforeCalls.s {
		t.Error("坏参数不得触达查询层")
	}

	for _, target := range []string{"/api/nope", "/api"} {
		rec, body := callAPI(t, s, target, nil)
		if rec.Code != 404 || body.Get("error").Str != "not-found" {
			t.Errorf("%s 应 404 not-found：code=%d body=%s", target, rec.Code, rec.Body.String())
			continue
		}
		known := body.Get("known").Arr
		joined := make([]string, 0, len(known))
		for _, v := range known {
			joined = append(joined, v.Str)
		}
		all := strings.Join(joined, ",")
		for _, p := range APIPaths() {
			if !strings.Contains(all, p) {
				t.Errorf("%s 的 known 缺 %s：%v", target, p, joined)
			}
		}
	}

	req := httptest.NewRequest(http.MethodPost, "/api/events", strings.NewReader("{}"))
	req.RemoteAddr = "127.0.0.1:54321"
	rec = httptest.NewRecorder()
	s.handleHTTP(rec, req)
	if rec.Code != 405 {
		t.Errorf("POST /api/events 状态码 = %d（望 405）", rec.Code)
	}
}

func boolInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func TestAPIStorageGates(t *testing.T) {
	// 未注入 sink：三路径都 503 storage-disabled。
	disabled := startAPIServer(t, nil, newStubQuery())
	for _, target := range []string{"/api/events", "/api/events/count", "/api/sessions"} {
		rec, body := callAPI(t, disabled, target, nil)
		if rec.Code != 503 || body.Get("error").Str != "storage-disabled" {
			t.Errorf("%s disabled 应 503 storage-disabled：code=%d body=%s", target, rec.Code, rec.Body.String())
		}
	}

	// unavailable：503 storage-unavailable + reasonCode，且不触达查询层。
	query := newStubQuery()
	unavailable := startAPIServer(t, &apiStubSink{status: apiStatus("unavailable", "dsn-missing")}, query)
	for _, target := range []string{"/api/events", "/api/events/count", "/api/sessions"} {
		rec, body := callAPI(t, unavailable, target, nil)
		if rec.Code != 503 || body.Get("error").Str != "storage-unavailable" || body.Get("reasonCode").Str != "dsn-missing" {
			t.Errorf("%s unavailable 应 503+reasonCode：code=%d body=%s", target, rec.Code, rec.Body.String())
		}
	}
	if query.eventsCalled || query.countCalled || query.sessionCalled {
		t.Error("503 门必须在参数校验与查询之前")
	}
	// 503 先于坏参数：带非法参数也仍是 503。
	rec, body := callAPI(t, unavailable, "/api/events?limit=0", nil)
	if rec.Code != 503 || body.Get("error").Str != "storage-unavailable" {
		t.Errorf("unavailable 时坏参数不得先报 400：code=%d body=%s", rec.Code, rec.Body.String())
	}

	// 查询层出错：500 query-failed。
	qErr := newStubQuery()
	qErr.err = errors.New("boom")
	broken := startAPIServer(t, &apiStubSink{status: apiStatus("ready", "")}, qErr)
	for _, target := range []string{"/api/events", "/api/events/count", "/api/sessions"} {
		rec, body := callAPI(t, broken, target, nil)
		if rec.Code != 500 || body.Get("error").Str != "query-failed" {
			t.Errorf("%s 查询出错应 500 query-failed：code=%d body=%s", target, rec.Code, rec.Body.String())
		}
	}

	// degraded 仍可读（读路径不因写降级被关）。
	q2 := newStubQuery()
	degraded := startAPIServer(t, &apiStubSink{status: apiStatus("degraded", "write-failed")}, q2)
	rec, body = callAPI(t, degraded, "/api/events", nil)
	if rec.Code != 200 || body.Get("ok").Bool != true || !q2.eventsCalled {
		t.Errorf("degraded 应放行只读查询：code=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestAPICORS(t *testing.T) {
	sink := &apiStubSink{status: apiStatus("ready", "")}
	query := newStubQuery()
	s := startAPIServer(t, sink, query)
	allowed := originURL(s)

	// 白名单内：回显 ACAO + Vary: Origin，无凭据头。
	rec, _ := callAPI(t, s, "/api/events", &allowed)
	if rec.Code != 200 {
		t.Fatalf("白名单源应 200：%d %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != allowed {
		t.Errorf("ACAO = %q（望 %q）", got, allowed)
	}
	if !strings.Contains(strings.Join(rec.Header().Values("Vary"), ","), "Origin") {
		t.Errorf("缺 Vary: Origin：%v", rec.Header().Values("Vary"))
	}
	for _, h := range []string{"Access-Control-Allow-Credentials", "Access-Control-Allow-Methods", "Access-Control-Allow-Headers"} {
		if got := rec.Header().Get(h); got != "" {
			t.Errorf("不应发 %s：%q", h, got)
		}
	}

	// 白名单外 / null / 空串：403 origin-not-allowed，不回 ACAO，不触达查询层。
	for _, origin := range []string{"http://evil.example", "null", "", "http://127.0.0.1:1"} {
		query.eventsCalled = false
		rec, body := callAPI(t, s, "/api/events", &origin)
		if rec.Code != 403 || body.Get("error").Str != "origin-not-allowed" {
			t.Errorf("Origin=%q 应 403 origin-not-allowed：code=%d body=%s", origin, rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Errorf("被拒源不得回 ACAO：%q", got)
		}
		if query.eventsCalled {
			t.Errorf("Origin=%q 被拒却触达查询层", origin)
		}
	}
	// CORS 判定先于参数校验。
	evil := "http://evil.example"
	rec, body := callAPI(t, s, "/api/events?limit=0", &evil)
	if rec.Code != 403 || body.Get("error").Str != "origin-not-allowed" {
		t.Errorf("坏源+坏参数应先 403：code=%d body=%s", rec.Code, rec.Body.String())
	}

	// CORS 只作用于 /api/*：/status 带坏源仍 200 且无 ACAO。
	rec, body = callAPI(t, s, "/status", &evil)
	if rec.Code != 200 || body == nil {
		t.Errorf("/status 不该被 API CORS 拦：code=%d", rec.Code)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Errorf("/status 不该回 ACAO：%q", got)
	}

	// 不做预检：OPTIONS 落方法门 405。
	req := httptest.NewRequest(http.MethodOptions, "/api/events", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header["Origin"] = []string{allowed}
	rec = httptest.NewRecorder()
	s.handleHTTP(rec, req)
	if rec.Code != 405 {
		t.Errorf("OPTIONS /api/events 状态码 = %d（望 405）", rec.Code)
	}
}

// TestAPIRealSocketWithEventstore 走真 TCP + 真 sqlite eventstore：
// 入队 → worker 落盘 → /api/events、/api/events/count、/api/sessions 与 /status.storage 端到端。
func TestAPIRealSocketWithEventstore(t *testing.T) {
	dir := t.TempDir()
	cfg := eventstore.DefaultConfig()
	cfg.Enabled = true
	store := eventstore.Open(cfg, nil, dir, eventstore.WithFlushInterval(10*time.Millisecond))
	if st := store.Status(); st.Get("state").Str != eventstore.StateReady {
		t.Fatalf("eventstore 未 ready：%s", contract.Encode(st))
	}
	s := startTestServer(t, nil, func(o *Options) {
		o.EventSink = store
		o.EventQuery = store
	})

	nowMs := time.Now().UnixMilli()
	env := contract.ObjectOf(
		"v", 1, "seq", 1, "ts", contract.Num(float64(nowMs)), "source", "stub", "type", "chat.raw",
		"payload", contract.ObjectValue(contract.ObjectOf(
			"text", "真实套接字弹幕",
			"origin", "open",
			"actor", contract.ObjectValue(contract.ObjectOf("openId", "u-sock", "uid", 1001, "nickname", "套接字甲")),
		)),
	)
	store.Enqueue(env)

	deadline := time.Now().Add(3 * time.Second)
	for {
		if v := store.Status().Get("written"); v.IsFiniteNumber() && v.Num >= 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("等待落盘超时：%s", contract.Encode(store.Status()))
		}
		time.Sleep(5 * time.Millisecond)
	}

	get := func(target string, origin *string) (*http.Response, *contract.Object) {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, originURL(s)+target, nil)
		if err != nil {
			t.Fatalf("构造请求失败：%v", err)
		}
		if origin != nil {
			req.Header["Origin"] = []string{*origin}
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s 失败：%v", target, err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("读 %s 响应失败：%v", target, err)
		}
		v, err := contract.Parse(strings.TrimSpace(string(raw)))
		if err != nil {
			t.Fatalf("%s 响应不是合法 JSON（%q）：%v", target, raw, err)
		}
		return resp, v.ObjOrNil()
	}

	resp, body := get("/api/events?limit=10", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("/api/events 状态码 = %d body=%s", resp.StatusCode, contract.Encode(body))
	}
	items := body.Get("items").Arr
	if len(items) != 1 {
		t.Fatalf("items 应 1 条：%s", contract.Encode(body))
	}
	item := items[0].Obj
	if item.Get("seq").Num != 1 || item.Get("type").Str != "chat.raw" || item.Get("text").Str != "真实套接字弹幕" {
		t.Errorf("item 基本字段不符：%s", contract.Encode(item))
	}
	if item.Get("sessionId").Str == "" || item.Get("receivedAt").Num <= 0 || item.Get("id").Num <= 0 {
		t.Errorf("item 缺 sessionId/receivedAt/id：%s", contract.Encode(item))
	}
	actor := item.Get("actor").Obj
	if actor.Get("openId").Str != "u-sock" || actor.Get("uid").Num != 1001 || actor.Get("nickname").Str != "套接字甲" {
		t.Errorf("actor 不符：%s", contract.Encode(actor))
	}
	if item.Get("payload").Obj.Get("text").Str != "真实套接字弹幕" {
		t.Errorf("payload 未按原样回读：%s", contract.Encode(item.Get("payload")))
	}
	if body.Get("nextCursor").Kind != contract.KindNull {
		t.Errorf("不足一页 nextCursor 应 null：%s", contract.Encode(body))
	}

	resp, body = get("/api/events/count", nil)
	if resp.StatusCode != 200 || body.Get("total").Num != 1 {
		t.Fatalf("/api/events/count 不符：code=%d body=%s", resp.StatusCode, contract.Encode(body))
	}
	byType := body.Get("byType").Obj
	if len(byType.Keys()) != len(contract.EventTypes) || byType.Get("chat.raw").Num != 1 {
		t.Errorf("byType 应为 11 型且 chat.raw=1：%s", contract.Encode(byType))
	}

	resp, body = get("/api/sessions?limit=5", nil)
	if resp.StatusCode != 200 || len(body.Get("items").Arr) != 1 {
		t.Fatalf("/api/sessions 不符：code=%d body=%s", resp.StatusCode, contract.Encode(body))
	}
	sessionRow := body.Get("items").Arr[0].Obj
	if sessionRow.Get("source").Str != "stub" || sessionRow.Get("endedAt").Kind != contract.KindNull || sessionRow.Get("id").Str == "" {
		t.Errorf("session 行不符：%s", contract.Encode(sessionRow))
	}

	resp, body = get("/status", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("/status 状态码 = %d", resp.StatusCode)
	}
	storage := body.Get("storage")
	if storage == nil || storage.Kind != contract.KindObject {
		t.Fatalf("/status 缺 storage：%s", contract.Encode(body))
	}
	block := storage.Obj
	if strings.Join(block.Keys(), ",") != strings.Join(eventstore.StatusBlockKeys(), ",") {
		t.Errorf("storage 键序不符：%v", block.Keys())
	}
	if block.Get("state").Str != "ready" || block.Get("enabled").Bool != true || block.Get("driver").Str != "sqlite" ||
		block.Get("written").Num < 1 || block.Get("schemaVersion").Num != 1 {
		t.Errorf("/status.storage 快照不符：%s", contract.Encode(block))
	}

	// 真 socket 的 CORS 三态：白名单回显、坏源/ null 拒绝。
	allowed := originURL(s)
	resp, _ = get("/api/events", &allowed)
	if resp.StatusCode != 200 || resp.Header.Get("Access-Control-Allow-Origin") != allowed {
		t.Errorf("白名单源真请求不符：code=%d acao=%q", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}
	for _, origin := range []string{"http://evil.example", "null"} {
		o := origin
		resp, body = get("/api/events?limit=0", &o)
		if resp.StatusCode != 403 || body.Get("error").Str != "origin-not-allowed" {
			t.Errorf("Origin=%s 应 403：code=%d body=%s", origin, resp.StatusCode, contract.Encode(body))
		}
	}
}

// TestSourceRestartRotatesEventSession 走真 stubsource + ApplyConfig 换 seed 的重启链：
// 首次挂载不多建 session；重启时先结束旧会话并新建，seq 从 1 重放的事件仍全部落库。
func TestSourceRestartRotatesEventSession(t *testing.T) {
	dir := t.TempDir()
	cfg := eventstore.DefaultConfig()
	cfg.Enabled = true
	cfg.Categories = eventstore.Categories{
		Chat: true, Gift: true, Superchat: true, Guard: true,
		Follow: true, Enter: true, Metrics: true, Pin: true,
	}
	store := eventstore.Open(cfg, nil, dir, eventstore.WithFlushInterval(5*time.Millisecond))
	if st := store.Status(); st.Get("state").Str != eventstore.StateReady {
		t.Fatalf("eventstore 未 ready：%s", contract.Encode(st))
	}
	t.Cleanup(func() { _ = store.Close(context.Background()) })
	sched := &manualScheduler{}
	s := startTestServer(t, nil, func(o *Options) {
		o.Scheduler = sched
		o.AutoStart = ptrBool(true)
		o.EventSink = store
		o.EventQuery = store
	})

	wrap, err := store.ListSessions(10)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(wrap.Get("items").Arr); got != 1 {
		t.Fatalf("首次挂载后 sessions 应 1 条（不得多建）：%s", contract.Encode(wrap))
	}
	oldID := wrap.Get("items").Arr[0].Obj.Get("id").Str
	if oldID == "" || wrap.Get("items").Arr[0].Obj.Get("endedAt").Kind != contract.KindNull {
		t.Fatalf("初始会话行不对：%s", contract.Encode(wrap))
	}

	scriptedCount := func() int {
		sp, ok := s.currentSource().(interface{ ScriptedEvents() []*contract.Object })
		if !ok {
			t.Fatal("当前源没有 ScriptedEvents（桩源形制变了）")
		}
		return len(sp.ScriptedEvents())
	}
	waitFlushed := func(want float64) *contract.Object {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			st := store.Status()
			if st.Get("written").Num >= want && st.Get("lastWriteTs").Kind == contract.KindNumber {
				return st
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("等待 written>=%v 超时：%s", want, contract.Encode(store.Status()))
		return nil
	}

	if sched.tick() == 0 {
		t.Fatal("首轮没有可驱动的桩源步骤")
	}
	expected := float64(scriptedCount())
	if expected == 0 {
		t.Fatal("桩时间线没有事件步骤")
	}
	st := waitFlushed(expected)
	if st.Get("dropped").Num != 0 {
		t.Fatalf("首轮 dropped = %v，应为 0", st.Get("dropped"))
	}

	result := inboundAPI{s: s}.ApplyConfig(contract.ObjectValue(contract.ObjectOf(
		"source", contract.ObjectOf("seed", 7),
	)))
	if result == nil || !result.Get("ok").Bool || !result.Get("restartSource").Bool {
		t.Fatalf("换 seed 的补丁应成功且要求重放：%s", contract.Encode(result))
	}
	wrap, err = store.ListSessions(10)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(wrap.Get("items").Arr); got != 2 {
		t.Fatalf("源重启后 sessions 应 2 条：%s", contract.Encode(wrap))
	}
	newest := wrap.Get("items").Arr[0].Obj
	older := wrap.Get("items").Arr[1].Obj
	newID := newest.Get("id").Str
	if newID == "" || newID == oldID || newest.Get("endedAt").Kind != contract.KindNull {
		t.Errorf("新会话行不对：%s", contract.Encode(newest))
	}
	if older.Get("id").Str != oldID || older.Get("endedAt").Kind != contract.KindNumber {
		t.Errorf("旧会话应补 ended_at：%s", contract.Encode(older))
	}

	if sched.tick() == 0 {
		t.Fatal("重启后没有可驱动的桩源步骤")
	}
	second := float64(scriptedCount())
	if second == 0 {
		t.Fatal("重启后时间线没有事件步骤")
	}
	st = waitFlushed(expected + second)
	if st.Get("dropped").Num != 0 {
		t.Errorf("重启重放后 dropped = %v，应为 0（撞 uq_events_session_seq 会丢事件）", st.Get("dropped"))
	}
	if st.Get("written").Num != expected+second {
		t.Errorf("重启前后 written = %v，应为 %v", st.Get("written"), expected+second)
	}

	oldCount, err := store.CountEvents(oldID, nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	newCount, err := store.CountEvents(newID, nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if oldCount.Get("total").Num != expected || newCount.Get("total").Num != second {
		t.Errorf("按会话计数不符：旧 %v（望 %v）新 %v（望 %v）",
			oldCount.Get("total"), expected, newCount.Get("total"), second)
	}
}

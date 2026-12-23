// transport 族的契约件判据（原 test/contract-pack.test.mjs 的 checkTransportConstants /
// checkTransportRuntime 里尚未被迁走的那部分，§9.6 第 5 项）。
package transport

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/hub"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/redact"
)

type transportPack struct {
	HTTP struct {
		AllowedMethods []string `json:"allowedMethods"`
		Rejections     []struct {
			Status int    `json:"status"`
			Error  string `json:"error"`
			When   string `json:"when"`
		} `json:"rejections"`
		NotFoundKnown []string `json:"notFoundKnown"`
		CORS          struct {
			Methods      []string `json:"methods"`
			AllowOrigins string   `json:"allowOrigins"`
			RejectStatus int      `json:"rejectStatus"`
			Vary         []string `json:"vary"`
			Preflight    string   `json:"preflight"`
			NullOrigin   string   `json:"nullOrigin"`
		} `json:"cors"`
		SSE struct {
			Event         string `json:"event"`
			MinIntervalMs int    `json:"minIntervalMs"`
		} `json:"sse"`
	} `json:"http"`
	StatusShape struct {
		Top       []string `json:"top"`
		Bind      []string `json:"bind"`
		Heartbeat []string `json:"heartbeat"`
		Filter    []string `json:"filter"`
		Rundown   []string `json:"rundown"`
		Redaction []string `json:"redaction"`
		Storage   []string `json:"storage"`
	} `json:"statusShape"`
	Budgets struct {
		ConnectionsPerView    int `json:"connectionsPerView"`
		UndeclaredConnections int `json:"undeclaredConnections"`
		LogRingLines          int `json:"logRingLines"`
		LogRingFloor          int `json:"logRingFloor"`
		HubRingCapacity       int `json:"hubRingCapacity"`
		HubRingFloor          int `json:"hubRingFloor"`
		HubRingZeroValue      struct {
			TS int `json:"ts"`
			Go int `json:"go"`
		} `json:"hubRingZeroValue"`
		CloseFallbackMs int `json:"closeFallbackMs"`
		RedactMaxDepth  int `json:"redactMaxDepth"`
	} `json:"budgets"`
	LogShape struct {
		Levels       []string `json:"levels"`
		DefaultLevel string   `json:"defaultLevel"`
		Layers       []string `json:"layers"`
		LayerCount   int      `json:"layerCount"`
	} `json:"logShape"`
}

func readTransportPack(t *testing.T) transportPack {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if err != nil {
		t.Fatalf("读契约件失败：%v", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("契约件不是 JSON 对象：%v", err)
	}
	family, ok := top["transport"]
	if !ok {
		t.Fatal("契约件缺 transport 族")
	}
	var p transportPack
	if err := json.Unmarshal(family, &p); err != nil {
		t.Fatalf("transport 族解析失败：%v", err)
	}
	return p
}

// storage.api 族（DEC-87）：/api/* 路径与分页限额的 Go 常量对账。
func TestPackStorageAPI(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if err != nil {
		t.Fatalf("读契约件失败：%v", err)
	}
	var top struct {
		Storage struct {
			API struct {
				Paths  []string `json:"paths"`
				Limits struct {
					Events struct {
						Default int `json:"default"`
						Min     int `json:"min"`
						Max     int `json:"max"`
					} `json:"events"`
					Sessions struct {
						Default int `json:"default"`
						Min     int `json:"min"`
						Max     int `json:"max"`
					} `json:"sessions"`
				} `json:"limits"`
			} `json:"api"`
		} `json:"storage"`
	}
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("契约件解析失败：%v", err)
	}
	if !reflect.DeepEqual(APIPaths(), top.Storage.API.Paths) {
		t.Errorf("APIPaths = %v，契约件 %v", APIPaths(), top.Storage.API.Paths)
	}
	for _, p := range top.Storage.API.Paths {
		if !strings.Contains(strings.Join(KnownPaths(), ","), p) {
			t.Errorf("KnownPaths 缺 %s：%v", p, KnownPaths())
		}
	}
	ev := top.Storage.API.Limits.Events
	if EventsLimitDefault != ev.Default || EventsLimitMin != ev.Min || EventsLimitMax != ev.Max {
		t.Errorf("events 限额 = %d/%d/%d，契约件 %d/%d/%d",
			EventsLimitDefault, EventsLimitMin, EventsLimitMax, ev.Default, ev.Min, ev.Max)
	}
	ss := top.Storage.API.Limits.Sessions
	if SessionsLimitDefault != ss.Default || SessionsLimitMin != ss.Min || SessionsLimitMax != ss.Max {
		t.Errorf("sessions 限额 = %d/%d/%d，契约件 %d/%d/%d",
			SessionsLimitDefault, SessionsLimitMin, SessionsLimitMax, ss.Default, ss.Min, ss.Max)
	}
}

func TestPackTransportCORSContract(t *testing.T) {
	p := readTransportPack(t)
	if p.HTTP.CORS.RejectStatus != 403 {
		t.Errorf("CORS rejectStatus = %d，契约件 %d", 403, p.HTTP.CORS.RejectStatus)
	}
	if !reflect.DeepEqual(p.HTTP.CORS.Methods, p.HTTP.AllowedMethods) {
		t.Errorf("CORS methods = %v，与 allowedMethods %v 不一致", p.HTTP.CORS.Methods, p.HTTP.AllowedMethods)
	}
	if !reflect.DeepEqual(p.HTTP.CORS.Vary, []string{"Origin"}) {
		t.Errorf("CORS vary = %v，契约件应为 [Origin]", p.HTTP.CORS.Vary)
	}
	if p.HTTP.CORS.NullOrigin != "rejected" || p.HTTP.CORS.Preflight != "not-supported" {
		t.Errorf("CORS 口径字段不符：%+v", p.HTTP.CORS)
	}
}

func TestPackTransportBudgetsAndLogShape(t *testing.T) {
	p := readTransportPack(t)
	b := p.Budgets
	if hub.MaxConnectionsPerView != b.ConnectionsPerView {
		t.Errorf("MaxConnectionsPerView = %d，契约件 %d", hub.MaxConnectionsPerView, b.ConnectionsPerView)
	}
	if hub.MaxUndeclaredConnections != b.UndeclaredConnections {
		t.Errorf("MaxUndeclaredConnections = %d，契约件 %d", hub.MaxUndeclaredConnections, b.UndeclaredConnections)
	}
	if hub.HubRingCapacity != b.HubRingCapacity {
		t.Errorf("HubRingCapacity = %d，契约件 %d", hub.HubRingCapacity, b.HubRingCapacity)
	}
	// 环容量：未给退默认；给低于下限的数钳到 floor；Go 的零值只能读成「未设」→ 默认
	capOf := func(h *hub.Hub) float64 {
		return h.StatusView().Get("capacity").Num
	}
	if got := capOf(hub.New(hub.Options{})); got != float64(b.HubRingCapacity) {
		t.Errorf("未给容量退默认 = %v，契约件 %d", got, b.HubRingCapacity)
	}
	if got := capOf(hub.New(hub.Options{Capacity: 1})); got != float64(b.HubRingFloor) {
		t.Errorf("容量下限钳制 = %v，契约件 %d", got, b.HubRingFloor)
	}
	if got := capOf(hub.New(hub.Options{Capacity: 0})); got != float64(b.HubRingZeroValue.Go) {
		t.Errorf("Go 侧显式 0 的读数 = %v，契约件 hubRingZeroValue.go=%d", got, b.HubRingZeroValue.Go)
	}
	// 日志环：默认 keepLines / 下限 8
	loggerKeep := func(opts logging.Options) float64 {
		opts.Sink = func(string) {}
		opts.Now = func() float64 { return 0 }
		return logging.New(opts).Describe().Get("capacity").Num
	}
	if got := loggerKeep(logging.Options{}); got != float64(b.LogRingLines) {
		t.Errorf("日志环默认容量 = %v，契约件 %d", got, b.LogRingLines)
	}
	if got := loggerKeep(logging.Options{KeepLines: 1}); got != float64(b.LogRingFloor) {
		t.Errorf("日志环下限钳制 = %v，契约件 %d", got, b.LogRingFloor)
	}
	if got := closeFallbackWait; got != time.Duration(b.CloseFallbackMs)*time.Millisecond {
		t.Errorf("closeFallbackWait = %v，契约件 %dms", got, b.CloseFallbackMs)
	}
	if sseMinIntervalMs != p.HTTP.SSE.MinIntervalMs {
		t.Errorf("sseMinIntervalMs = %d，契约件 %d", sseMinIntervalMs, p.HTTP.SSE.MinIntervalMs)
	}
	// 脱敏深度行为探：d == redactMaxDepth 不替换，d+1 整棵换 mark
	probe := contract.ObjectValue(contract.ObjectOf("token", contract.Str("x")))
	if res := redact.RedactValue(probe, b.RedactMaxDepth); res.IsString() {
		t.Errorf("深度 %d 就被整棵替换，契约件 redactMaxDepth=%d", b.RedactMaxDepth, b.RedactMaxDepth)
	}
	if res := redact.RedactValue(probe, b.RedactMaxDepth+1); !res.IsString() || res.Str != redact.RedactedMark {
		t.Errorf("深度 %d 应整棵换 %s：%s", b.RedactMaxDepth+1, redact.RedactedMark, contract.Encode(res))
	}
	// logShape
	if !reflect.DeepEqual(logging.LogLayers, p.LogShape.Layers) {
		t.Errorf("LogLayers = %v，契约件 %v", logging.LogLayers, p.LogShape.Layers)
	}
	if len(logging.LogLayers) != p.LogShape.LayerCount {
		t.Errorf("layerCount = %d，LogLayers len = %d", p.LogShape.LayerCount, len(logging.LogLayers))
	}
	if logging.DefaultLogLevel != p.LogShape.DefaultLevel {
		t.Errorf("DefaultLogLevel = %q，契约件 %q", logging.DefaultLogLevel, p.LogShape.DefaultLevel)
	}
	levels := []string{logging.LevelDebug, logging.LevelInfo, logging.LevelWarn, logging.LevelError}
	if !reflect.DeepEqual(levels, p.LogShape.Levels) {
		t.Errorf("levels = %v，契约件 %v", levels, p.LogShape.Levels)
	}
}

func TestPackTransportStatusShapeLive(t *testing.T) {
	p := readTransportPack(t)
	s := startTestServer(t, nil, nil)
	payload := s.StatusPayload()
	if got := payload.Keys(); !reflect.DeepEqual(got, p.StatusShape.Top) {
		t.Errorf("状态载荷顶层键序 = %v，契约件 %v", got, p.StatusShape.Top)
	}
	blocks := []struct {
		name string
		keys []string
	}{
		{"bind", p.StatusShape.Bind},
		{"heartbeat", p.StatusShape.Heartbeat},
		{"filter", p.StatusShape.Filter},
		{"rundown", p.StatusShape.Rundown},
		{"redaction", p.StatusShape.Redaction},
		{"storage", p.StatusShape.Storage},
	}
	for _, b := range blocks {
		sub := payload.Get(b.name)
		if !sub.IsObjectLike() {
			t.Errorf("状态载荷缺子块 %q：%s", b.name, contract.Encode(payload))
			continue
		}
		got := sub.ObjOrEmpty().Keys()
		if !reflect.DeepEqual(got, b.keys) {
			t.Errorf("状态载荷 %q 子块键序 = %v，契约件 %v", b.name, got, b.keys)
		}
	}
}

func TestPackTransportHTTPRejections(t *testing.T) {
	p := readTransportPack(t)
	s := startTestServer(t, nil, nil)
	rejection := func(status int) (int, string) {
		for _, r := range p.HTTP.Rejections {
			if r.Status == status {
				return r.Status, r.Error
			}
		}
		return 0, ""
	}
	loopback := net.JoinHostPort(contract.LoopbackHost, "54321")

	// 允许的方法：GET / HEAD 都要 200
	for _, method := range p.HTTP.AllowedMethods {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, StatusPath, nil)
		req.RemoteAddr = loopback
		s.handleHTTP(rec, req)
		if rec.Code != 200 {
			t.Errorf("%s %s = %d，契约件允许方法应 200", method, StatusPath, rec.Code)
		}
	}
	// 405：方法不是 GET / HEAD，载荷 error 逐字取自契约件
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, StatusPath, strings.NewReader("{}"))
	req.RemoteAddr = loopback
	s.handleHTTP(rec, req)
	wantStatus, wantError := rejection(405)
	var parsed struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("405 载荷不可解析：%q", rec.Body.String())
	}
	if rec.Code != wantStatus || parsed.Error != wantError || parsed.OK {
		t.Errorf("POST %s = %d %v，契约件 %d / %q", StatusPath, rec.Code, parsed, wantStatus, wantError)
	}
	// 404：路径不在表里，known 清单逐字取自契约件
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/nope", nil)
	req.RemoteAddr = loopback
	s.handleHTTP(rec, req)
	wantStatus, wantError = rejection(404)
	var notFound struct {
		OK    bool     `json:"ok"`
		Error string   `json:"error"`
		Known []string `json:"known"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &notFound); err != nil {
		t.Fatalf("404 载荷不可解析：%q", rec.Body.String())
	}
	if rec.Code != wantStatus || notFound.Error != wantError {
		t.Errorf("GET /nope = %d %q，契约件 %d / %q", rec.Code, notFound.Error, wantStatus, wantError)
	}
	if !reflect.DeepEqual(notFound.Known, p.HTTP.NotFoundKnown) {
		t.Errorf("404 known = %v，契约件 %v", notFound.Known, p.HTTP.NotFoundKnown)
	}
	// 403：非环回对端（GET 与 POST 都先拒 403）
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, StatusPath, nil)
	req.RemoteAddr = "203.0.113.9:12345"
	s.handleHTTP(rec, req)
	wantStatus, wantError = rejection(403)
	var denied struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &denied); err != nil {
		t.Fatalf("403 载荷不可解析：%q", rec.Body.String())
	}
	if rec.Code != wantStatus || denied.Error != wantError {
		t.Errorf("非环回 GET = %d %q，契约件 %d / %q", rec.Code, denied.Error, wantStatus, wantError)
	}
}

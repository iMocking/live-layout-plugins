// 装配层用例（§4.1 / §4.2 / §4.4 / §4.5：状态载荷键序、三种 HTTP 门、升级门、
// 心跳陈旧判定、关停帧，以及走真套接字的握手→hello→快照往返）。
//
// 这里刻意用**裸 TCP + 手写掩码帧**做客户端：本仓的 WebSocket 是自实现的服务端最小集，
// 若改用第三方客户端库，测到的只是「库能连上库」；裸帧同时把「客户端必须发掩码帧」与
// 「服务端发出的必须是非掩码帧」两端一起锁住。
package transport

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/hub"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
)

/* =============================== 夹具 =============================== */

// testClock 给出可推进的假钟（毫秒）：心跳与 uptime 两条判定都靠它才不用真等。
type testClock struct {
	mu sync.Mutex
	ms int64
}

func (c *testClock) Now() float64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return float64(c.ms)
}

func (c *testClock) Advance(delta int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ms += delta
}

// collectedSink 吞掉日志出口，避免测试输出被 NDJSON 淹没（环内仍然留痕，/logs/export 照旧可用）。
func collectedSink(sink *[]string) func(string) {
	var mu sync.Mutex
	return func(line string) {
		mu.Lock()
		defer mu.Unlock()
		*sink = append(*sink, line)
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", net.JoinHostPort(contract.LoopbackHost, "0"))
	if err != nil {
		t.Fatalf("取空闲端口失败：%v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		t.Fatalf("释放探针监听失败：%v", err)
	}
	return port
}

// startTestServer 起一台真监听但**不起源**的网关：仓库根指向临时目录，落盘面全在仓外。
// 心跳计时器关掉（HeartbeatMs=0），由测试自己调 Beat()，避免计时与断言抢跑。
func startTestServer(t *testing.T, clock *testClock, tune func(*Options)) *Server {
	t.Helper()
	if clock == nil {
		clock = &testClock{ms: time.Now().UnixMilli()}
	}
	root := t.TempDir()
	p := paths.GatewayPaths(paths.Overrides{RepoRoot: filepath.ToSlash(root)})
	port := freePort(t)
	host := contract.LoopbackHost
	sink := &[]string{}
	boot := runtimecfg.Bootstrap{
		State:   runtimecfg.StateUnconfigured,
		Message: "未配置：装配层用例探针",
		Missing: []string{p.ConfigLocalFile},
		Paths:   p,
	}
	o := Options{
		Host: &host, Port: &port, HeartbeatMs: ptrFloat(0),
		Paths: &p, Bootstrap: &boot, Now: clock.Now,
		Logger:    logging.New(logging.Options{Now: clock.Now, Sink: collectedSink(sink), KeepLines: 64}),
		AutoStart: ptrBool(false),
	}
	if tune != nil {
		tune(&o)
	}
	s, failure := Start(o)
	if failure != nil {
		t.Fatalf("起网关失败：%s / %s", failure.Code, failure.Reason)
	}
	t.Cleanup(s.Close)
	return s
}

func ptrFloat(v float64) *float64 { return &v }
func ptrInt(v int) *int           { return &v }
func ptrBool(v bool) *bool        { return &v }

/* =============================== 裸 WS 客户端 =============================== */

// wsClient 是测试侧的最小 RFC6455 客户端：只发掩码帧、只读非掩码帧。
type wsClient struct {
	conn net.Conn
	br   *bufio.Reader
	last []byte
}

func gatewayAddr(s *Server) string {
	bound := s.Bound()
	return net.JoinHostPort(bound.Host, strconv.Itoa(bound.Port))
}

func originURL(s *Server) string { return "http://" + gatewayAddr(s) }

// dialGateway 发一次真升级请求，返回响应头原文与已握手的客户端。
func dialGateway(t *testing.T, s *Server, path string, key string, origin string) (*wsClient, string) {
	t.Helper()
	addr := gatewayAddr(s)
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("连不上网关：%v", err)
	}
	var head bytes.Buffer
	head.WriteString("GET " + path + " HTTP/1.1\r\n")
	head.WriteString("Host: " + addr + "\r\n")
	head.WriteString("Upgrade: websocket\r\nConnection: Upgrade\r\n")
	head.WriteString("Sec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n")
	if origin != "" {
		head.WriteString("Origin: " + origin + "\r\n")
	}
	head.WriteString("\r\n")
	if _, err := conn.Write(head.Bytes()); err != nil {
		t.Fatalf("发升级请求失败：%v", err)
	}
	br := bufio.NewReader(conn)
	var raw strings.Builder
	for {
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		line, readErr := br.ReadString('\n')
		raw.WriteString(line)
		if readErr != nil {
			t.Fatalf("读不到升级响应（得到 %q）：%v", raw.String(), readErr)
		}
		if line == "\r\n" || line == "\n" {
			break
		}
	}
	c := &wsClient{conn: conn, br: br}
	t.Cleanup(func() { _ = c.conn.Close() })
	return c, raw.String()
}

func (c *wsClient) sendText(t *testing.T, text string) {
	t.Helper()
	if _, err := c.conn.Write(maskedFrame(OpText, []byte(text))); err != nil {
		t.Fatalf("发文本帧失败：%v", err)
	}
}

func (c *wsClient) sendPing(t *testing.T) {
	t.Helper()
	if _, err := c.conn.Write(maskedFrame(OpPing, []byte("q"))); err != nil {
		t.Fatalf("发 ping 失败：%v", err)
	}
}

// nextFrame 读一条服务端帧；掩码位为 1 说明服务端自己写坏了（浏览器会立刻断开）。
func (c *wsClient) nextFrame(t *testing.T) (int, []byte) {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	first, err := c.br.ReadByte()
	if err != nil {
		t.Fatalf("读帧首字节失败：%v", err)
	}
	if first&0x80 == 0 {
		t.Fatalf("FIN 位丢失：%08b", first)
	}
	opcode := int(first & 0x0f)
	second, err := c.br.ReadByte()
	if err != nil {
		t.Fatalf("读第二字节失败：%v", err)
	}
	if second&0x80 != 0 {
		t.Fatalf("服务端发出了掩码帧（第二字节=%08b）", second)
	}
	length := int(second & 0x7f)
	switch length {
	case 126:
		var buf [2]byte
		if _, err := io.ReadFull(c.br, buf[:]); err != nil {
			t.Fatalf("读 16 位长度失败：%v", err)
		}
		length = int(binary.BigEndian.Uint16(buf[:]))
	case 127:
		var buf [8]byte
		if _, err := io.ReadFull(c.br, buf[:]); err != nil {
			t.Fatalf("读 64 位长度失败：%v", err)
		}
		length = int(binary.BigEndian.Uint64(buf[:]))
	}
	payload := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(c.br, payload); err != nil {
			t.Fatalf("读载荷失败：%v", err)
		}
	}
	c.last = payload
	return opcode, payload
}

// nextEnvelope 读到指定 type 的出站帧，中间帧（广播事件等）跳过；原文留在 c.last 供键序断言。
func (c *wsClient) nextEnvelope(t *testing.T, typ string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		opcode, payload := c.nextFrame(t)
		if opcode != OpText {
			continue
		}
		var parsed map[string]any
		if err := json.Unmarshal(payload, &parsed); err != nil {
			t.Fatalf("出站帧不是 JSON：%q", payload)
		}
		if parsed["type"] == typ {
			return parsed
		}
	}
	t.Fatalf("没等到 %s 帧", typ)
	return nil
}

// awaitOpcode 跳到目标操作码的帧（hello 之后 hub 会单播状态帧，逐帧判定才不被它们干扰）。
func awaitOpcode(t *testing.T, c *wsClient, want int) []byte {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		opcode, payload := c.nextFrame(t)
		if opcode == want {
			return payload
		}
	}
	t.Fatalf("没等到 opcode=%d 的帧", want)
	return nil
}

// maskedFrame 造一条掩码帧（掩码 key 取 RFC6455 §5.3 示例值，纯形制、无凭据语义）。
func maskedFrame(opcode int, payload []byte) []byte {
	key := [4]byte{0x37, 0xfa, 0x13, 0x7e}
	out := bytes.NewBuffer(nil)
	out.WriteByte(byte(0x80 | opcode))
	n := len(payload)
	switch {
	case n < 126:
		out.WriteByte(byte(0x80 | n))
	case n <= 0xffff:
		out.WriteByte(0x80 | 126)
		var b [2]byte
		binary.BigEndian.PutUint16(b[:], uint16(n))
		out.Write(b[:])
	default:
		out.WriteByte(0x80 | 127)
		var b [8]byte
		binary.BigEndian.PutUint64(b[:], uint64(n))
		out.Write(b[:])
	}
	out.Write(key[:])
	masked := make([]byte, n)
	for i := range payload {
		masked[i] = payload[i] ^ key[i%4]
	}
	out.Write(masked)
	return out.Bytes()
}

func helloText(seq int, view string) string {
	if view == "" {
		return fmt.Sprintf(`{"v":1,"seq":%d,"ts":%d,"source":"gateway","type":"session.hello","payload":{}}`, seq, seq)
	}
	return fmt.Sprintf(`{"v":1,"seq":%d,"ts":%d,"source":"gateway","type":"session.hello","payload":{"view":%q}}`,
		seq, seq, view)
}

/* =============================== 状态载荷 =============================== */

// TestStatusPayloadTopLevelKeyOrder 断 §4.1.3 的十六段键序（线上是有序 JSON，键序即契约）。
func TestStatusPayloadTopLevelKeyOrder(t *testing.T) {
	s := startTestServer(t, nil, nil)
	payload := s.StatusPayload()
	want := []string{
		"ok", "ts", "uptimeMs", "contract", "bind", "source", "transport", "heartbeat",
		"hub", "config", "bootstrap", "filter", "rundown", "logs", "redaction", "storage",
	}
	got := payload.Keys()
	if len(got) != len(want) {
		t.Fatalf("顶层键数 %d，应为 %d：%v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("第 %d 个顶层键 = %q，应为 %q", i+1, got[i], want[i])
		}
	}
	if !payload.Get("ok").Bool {
		t.Error("ok 必须为 true（起不来时根本不会有这份载荷）")
	}
	if payload.Get("uptimeMs").Num < 0 {
		t.Errorf("uptimeMs 为负：%v", payload.Get("uptimeMs").Num)
	}
	if got := payload.Get("source").Get("implementation").Str; got != "StubSource" {
		t.Errorf("implementation = %q，桩源应为 StubSource", got)
	}
	if got := payload.Get("contract").Get("envelopeVersion").Num; got != float64(contract.EnvelopeVersion) {
		t.Errorf("contract.envelopeVersion = %v", got)
	}
}

// TestBoundWSUrlCarriesPathButBindDoesNot 锁那处**故意的**不对称：横幅地址带 /ws、
// 状态端点的 bind.wsUrl 不带。合并成一个常量会让 runner 或状态消费方之一拿错地址。
func TestBoundWSUrlCarriesPathButBindDoesNot(t *testing.T) {
	s := startTestServer(t, nil, nil)
	bound := s.Bound()
	if !strings.HasSuffix(bound.WSUrl, WSPath) {
		t.Errorf("Bound().WSUrl = %q，应以 /ws 结尾", bound.WSUrl)
	}
	if strings.Count(bound.WSUrl, WSPath) != 1 {
		t.Errorf("Bound().WSUrl 重复拼了 /ws：%q", bound.WSUrl)
	}
	bind := s.StatusPayload().Get("bind")
	if strings.HasSuffix(bind.Get("wsUrl").Str, WSPath) {
		t.Errorf("bind.wsUrl = %q，不应带 /ws（与 TS 的 statusPayload 同形制）", bind.Get("wsUrl").Str)
	}
	if bind.Get("wsUrl").Str+WSPath != bound.WSUrl {
		t.Errorf("两处出口不同源：bind.wsUrl=%q vs bound.wsUrl=%q", bind.Get("wsUrl").Str, bound.WSUrl)
	}
	if bind.Get("statusUrl").Str != bound.StatusUrl {
		t.Errorf("statusUrl 两处不一致：%q vs %q", bind.Get("statusUrl").Str, bound.StatusUrl)
	}
	// bind.port 报**请求**端口，来源白名单按**实际**端口算：两口径都断住
	if got := bind.Get("port").Num; got != float64(bound.Port) {
		t.Errorf("bind.port = %v，与 Bound 不符", got)
	}
	if !bind.Get("loopbackOnly").Bool {
		t.Error("bind.loopbackOnly 必须为 true")
	}
	if bind.Get("note").Str != LoopbackOnlyNote {
		t.Error("bind.note 未逐字用 LoopbackOnlyNote")
	}
}

func TestStatusPayloadSectionsAndFilterPrivacy(t *testing.T) {
	s := startTestServer(t, nil, nil)
	payload := s.StatusPayload()
	for _, key := range []string{"transport", "heartbeat", "filter", "rundown", "logs", "redaction"} {
		if payload.Get(key).Kind != contract.KindObject {
			t.Errorf("%s 段缺失或不是对象：kind=%v", key, payload.Get(key).Kind)
		}
	}
	transport := payload.Get("transport")
	if transport.Get("perView").Num != float64(hub.MaxConnectionsPerView) {
		t.Errorf("transport.perView = %v，应为 hub 的常量", transport.Get("perView").Num)
	}
	if transport.Get("undeclaredBudget").Num != float64(hub.MaxUndeclaredConnections) {
		t.Errorf("transport.undeclaredBudget = %v", transport.Get("undeclaredBudget").Num)
	}
	if transport.Get("connections").Num != 0 {
		t.Errorf("未连接时 connections = %v", transport.Get("connections").Num)
	}
	origins := transport.Get("configOrigins")
	if origins.Kind != contract.KindArray || len(origins.Arr) == 0 {
		t.Fatalf("configOrigins 应为非空数组，kind=%v", origins.Kind)
	}
	// 网关自己的源必须在白名单里，否则同源页面的热改被自己写的名单全拒
	found := false
	for _, item := range origins.Arr {
		if item.Str == originURL(s) {
			found = true
		}
	}
	if !found {
		t.Errorf("configOrigins %v 未含本进程源 %q", valueStrings(origins.Arr), originURL(s))
	}
	for _, section := range []struct {
		key  string
		want []string
	}{
		{"filter", []string{"exists", "rules", "skipped", "parseErrors", "loadedTs", "detail"}},
		{"heartbeat", []string{"intervalMs", "pongTimeoutMs", "lastBeatTs", "heartbeatsSent", "terminatedStale"}},
		{"rundown", []string{"items", "rev", "savedTs", "detail"}},
		{"redaction", []string{"checked", "leaks", "note"}},
	} {
		sec := payload.Get(section.key).Obj
		got := sec.Keys()
		if len(got) != len(section.want) {
			t.Errorf("%s 段键数 %d，应为 %d：%v", section.key, len(got), len(section.want), got)
			continue
		}
		for i, want := range section.want {
			if got[i] != want {
				t.Errorf("%s 段第 %d 键 = %q，应为 %q", section.key, i+1, got[i], want)
			}
		}
	}
	// REQ-34：名单内容不进状态端点（规则文本可能含观众昵称）
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("载荷不可 JSON 化：%v", err)
	}
	for _, forbidden := range []string{"access_key", "access_secret", "sessdata", "\"rulesText\""} {
		if bytes.Contains(raw, []byte(forbidden)) {
			t.Errorf("状态端点出现不该有的键名 %q", forbidden)
		}
	}
}

func valueStrings(items []*contract.Value) []string {
	out := make([]string, 0, len(items))
	for _, item := range items {
		out = append(out, item.Str)
	}
	return out
}

/* =============================== HTTP 门 =============================== */

func TestHTTPStatusOverRealListener(t *testing.T) {
	s := startTestServer(t, nil, nil)
	resp, err := http.Get(s.Bound().StatusUrl)
	if err != nil {
		t.Fatalf("GET /status 失败：%v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("读响应失败：%v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("状态码 %d，应为 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Type"); got != "application/json; charset=utf-8" {
		t.Errorf("Content-Type = %q", got)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q（状态端点带缓存会看到过期连接表）", got)
	}
	if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q", got)
	}
	// 探针结论落码处：正文**不**带尾换行，且 Content-Length 与之等长
	if len(body) > 0 && body[len(body)-1] == '\n' {
		t.Error("JSON 正文带了尾换行（TS 侧 Node 按 content-length 截断，尾换行不可见）")
	}
	declared, convErr := strconv.Atoi(resp.Header.Get("Content-Length"))
	if convErr != nil || declared != len(body) {
		t.Errorf("Content-Length=%q 与实际 %d 字节不符", resp.Header.Get("Content-Length"), len(body))
	}
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatalf("/status 产物不可解析：%v", err)
	}
	if parsed["ok"] != true {
		t.Errorf("ok = %v", parsed["ok"])
	}
}

func TestLogExportIsNDJSONWithTrailingNewline(t *testing.T) {
	clock := &testClock{ms: 1_700_000_000_000}
	s := startTestServer(t, clock, nil)
	s.Logger().Info("probe", "导出面探针", logging.Fields("n", 1))
	s.Logger().Warn("probe", "第二条", logging.Fields("detail", "x"))

	resp, err := http.Get(originURL(s) + LogExportPath)
	if err != nil {
		t.Fatalf("GET /logs/export 失败：%v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	if got := resp.Header.Get("Content-Type"); got != "text/plain; charset=utf-8" {
		t.Errorf("Content-Type = %q", got)
	}
	if !bytes.HasSuffix(body, []byte("\n")) {
		t.Fatalf("NDJSON 缺尾换行：%q", body)
	}
	lines := strings.Split(strings.TrimSuffix(string(body), "\n"), "\n")
	if len(lines) < 3 {
		t.Fatalf("行数 %d，应含两条探针 + 启动行", len(lines))
	}
	for i, line := range lines {
		var record map[string]any
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("第 %d 行不是合法 JSON：%q", i+1, line)
		}
		for _, key := range []string{"ts", "level", "layer", "msg"} {
			if _, ok := record[key]; !ok {
				t.Errorf("第 %d 行缺键 %s：%v", i+1, key, record)
			}
		}
	}
	// 业务字段先铺、固定键后写（TS serialize 的键序）：撞名字段不得吃掉固定键
	probeLine := ""
	for _, line := range lines {
		if strings.Contains(line, "导出面探针") {
			probeLine = line
		}
	}
	if probeLine == "" {
		t.Fatal("没找到 info 探针行")
	}
	at := -1
	for _, key := range []string{`"n"`, `"level"`, `"ts"`, `"layer"`, `"msg"`} {
		next := strings.Index(probeLine, key)
		if next < 0 {
			t.Fatalf("探针行缺键 %s：%s", key, probeLine)
		}
		if next < at {
			t.Errorf("键序不符（%s 落在前一个键之前）：%s", key, probeLine)
		}
		at = next
	}
	if !strings.Contains(probeLine, `"level":"info"`) {
		t.Errorf("level 形制不符：%s", probeLine)
	}
	if !strings.Contains(string(body), "导出面探针") {
		t.Error("info 级记录没进导出")
	}
	// 导出面同样过脱敏：不得带出键名字面
	for _, forbidden := range []string{"access_key", "sessdata"} {
		if strings.Contains(string(body), forbidden+"\":\"") {
			t.Errorf("日志导出出现疑似凭据赋值 %q", forbidden)
		}
	}
}

func TestHTTPGate405OnNonGet(t *testing.T) {
	s := startTestServer(t, nil, nil)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, StatusPath, strings.NewReader("{}"))
	req.RemoteAddr = net.JoinHostPort(contract.LoopbackHost, "54321")
	s.handleHTTP(rec, req)
	if rec.Code != 405 {
		t.Fatalf("POST /status 应 405，得到 %d", rec.Code)
	}
	var parsed map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("405 载荷不可解析：%q", rec.Body.String())
	}
	if parsed["error"] != "method-not-allowed" || parsed["ok"] != false {
		t.Errorf("405 载荷不符：%v", parsed)
	}
}

func TestHTTPGateNotFoundListsKnownPaths(t *testing.T) {
	s := startTestServer(t, nil, nil)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/nope", nil)
	req.RemoteAddr = net.JoinHostPort(contract.LoopbackHost, "54321")
	s.handleHTTP(rec, req)
	if rec.Code != 404 {
		t.Fatalf("未知路径应 404，得到 %d", rec.Code)
	}
	var parsed struct {
		OK    bool     `json:"ok"`
		Error string   `json:"error"`
		Known []string `json:"known"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("404 载荷不可解析：%q", rec.Body.String())
	}
	if parsed.Error != "not-found" {
		t.Errorf("error = %q", parsed.Error)
	}
	want := []string{
		"/", "/status", "/status/stream", "/logs/export", "/ws (websocket)",
		"/api/events", "/api/events/count", "/api/sessions",
	}
	if len(parsed.Known) != len(want) {
		t.Fatalf("known 项数 %d，应为 %d：%v", len(parsed.Known), len(want), parsed.Known)
	}
	for i := range want {
		if parsed.Known[i] != want[i] {
			t.Errorf("known[%d] = %q，应为 %q", i, parsed.Known[i], want[i])
		}
	}
}

// TestHTTPRejectsNonLoopbackPeer 是 AC-A-23 的入口面：五个面都要 403 且不回显对端地址。
func TestHTTPRejectsNonLoopbackPeer(t *testing.T) {
	s := startTestServer(t, nil, nil)
	for _, url := range []string{"/", "/index.html", StatusPath, StatusStreamPath, LogExportPath} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, url, nil)
		req.RemoteAddr = "10.20.30.40:54321"
		s.handleHTTP(rec, req)
		if rec.Code != 403 {
			t.Errorf("%s 非环回应 403，得到 %d", url, rec.Code)
			continue
		}
		if strings.Contains(rec.Body.String(), "10.20.30.40") {
			t.Errorf("%s 的 403 载荷回显了对端地址，状态端点成了地址枚举器", url)
		}
		var parsed map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
			t.Errorf("%s 的 403 载荷不可解析：%q", url, rec.Body.String())
			continue
		}
		if parsed["error"] != "loopback-only" {
			t.Errorf("%s 的 403 error = %v", url, parsed["error"])
		}
	}
	// 反证：同一路径环回放行（否则上面五条 403 是恒真断言）
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = net.JoinHostPort(contract.LoopbackHost, "54321")
	s.handleHTTP(rec, req)
	if rec.Code != 200 {
		t.Errorf("环回 GET / 应 200，得到 %d", rec.Code)
	}
}

func TestIndexPageShapeAndSingleWSPath(t *testing.T) {
	s := startTestServer(t, nil, nil)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = net.JoinHostPort(contract.LoopbackHost, "54321")
	s.handleHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("索引页应 200，得到 %d", rec.Code)
	}
	body := rec.Body.String()
	if !strings.HasSuffix(body, "\n") {
		t.Error("索引页缺尾换行")
	}
	lines := strings.Split(strings.TrimSuffix(body, "\n"), "\n")
	if len(lines) != 6 {
		t.Fatalf("索引页行数 %d，应为 6：\n%q", len(lines), lines)
	}
	if !strings.HasPrefix(lines[1], "  ws: ws://"+contract.LoopbackHost) || strings.Count(lines[1], WSPath) != 1 {
		t.Errorf("ws 行形制不符：%q", lines[1])
	}
	if want := "  status: " + s.Bound().StatusUrl; lines[2] != want {
		t.Errorf("status 行 = %q，应为 %q", lines[2], want)
	}
	if !strings.HasPrefix(lines[3], "  source: stub (available)") {
		t.Errorf("source 行形制不符：%q", lines[3])
	}
	if !strings.HasPrefix(lines[4], "  connections: 0") {
		t.Errorf("connections 行形制不符：%q", lines[4])
	}
	if lines[5] != "  "+LoopbackOnlyNote {
		t.Errorf("末行未按两空格缩进带 LoopbackOnlyNote：%q", lines[5])
	}
}

// TestBindRejectedBeforeListen 断 DEC-18 的时序：拒绑发生在 listen 之前，端口没被占用过。
func TestBindRejectedBeforeListen(t *testing.T) {
	clock := &testClock{ms: 1_700_000_000_000}
	root := t.TempDir()
	p := paths.GatewayPaths(paths.Overrides{RepoRoot: filepath.ToSlash(root)})
	boot := runtimecfg.Bootstrap{State: runtimecfg.StateUnconfigured, Message: "探针", Paths: p}
	host := "0.0.0.0"
	port := freePort(t)
	sink := &[]string{}
	s, failure := Start(Options{
		Host: &host, Port: &port, Paths: &p, Bootstrap: &boot, Now: clock.Now,
		Logger: logging.New(logging.Options{Now: clock.Now, Sink: collectedSink(sink)}),
	})
	if failure == nil {
		if s != nil {
			s.Close()
		}
		t.Fatal("非环回绑定必须失败")
	}
	if failure.Code != CodeBindRejected || failure.Host != "0.0.0.0" || failure.Port != port {
		t.Errorf("失败结果不符：%+v", failure)
	}
	joined := strings.Join(*sink, "\n")
	if !strings.Contains(joined, "绑定被拒绝") {
		t.Errorf("绑定被拒应留日志，得到 %q", joined)
	}
	if strings.Contains(joined, "网关已监听") {
		t.Error("被拒的绑定不得再打「已监听」")
	}
	// 端口从未被占：探针仍能listen 上它
	ln, err := net.Listen("tcp", net.JoinHostPort(contract.LoopbackHost, strconv.Itoa(port)))
	if err != nil {
		t.Errorf("拒绑却留下了占用：%v", err)
		return
	}
	_ = ln.Close()
}

func TestStartFailureOnTakenPort(t *testing.T) {
	root := t.TempDir()
	p := paths.GatewayPaths(paths.Overrides{RepoRoot: filepath.ToSlash(root)})
	boot := runtimecfg.Bootstrap{State: runtimecfg.StateUnconfigured, Message: "探针", Paths: p}
	clock := &testClock{ms: 1_700_000_000_000}

	ln, err := net.Listen("tcp", net.JoinHostPort(contract.LoopbackHost, "0"))
	if err != nil {
		t.Fatalf("占位监听失败：%v", err)
	}
	defer func() { _ = ln.Close() }()
	port := ln.Addr().(*net.TCPAddr).Port
	host := contract.LoopbackHost
	sink := &[]string{}
	s, failure := Start(Options{
		Host: &host, Port: ptrInt(port), Paths: &p, Bootstrap: &boot, Now: clock.Now,
		Logger: logging.New(logging.Options{Now: clock.Now, Sink: collectedSink(sink)}),
	})
	if failure == nil {
		if s != nil {
			s.Close()
		}
		t.Fatal("端口被占时应当失败（TS 同：strictPort 只影响告警，不做顺延）")
	}
	if failure.Code != CodePortInUse {
		t.Errorf("失败码 = %q，应为 %q（完整失败 %+v）", failure.Code, CodePortInUse, failure)
	}
	if !strings.Contains(failure.Reason, "已被占用") {
		t.Errorf("拒因未逐字对齐：%q", failure.Reason)
	}
	if !strings.Contains(strings.Join(*sink, "\n"), "网关未监听") {
		t.Error("端口占用应留「网关未监听」日志")
	}
}

/* =============================== 升级门 =============================== */

// TestUpgradeGateShapes 断三处裸响应（403 / 404 / 400），都发生在 HTTP 分发之前。
// httptest.ResponseRecorder 不可劫持 ⇒ writeRawStatus 走退化分支，状态码语义不变、正文为空。
func TestUpgradeGateShapes(t *testing.T) {
	s := startTestServer(t, nil, nil)
	loopback := net.JoinHostPort(contract.LoopbackHost, "1")
	cases := []struct {
		name, path, peer, key string
		want                  int
	}{
		{"非环回", WSPath, "10.20.30.40:1", "dGhlIHNhbXBsZSBub25jZQ==", 403},
		{"路径不对", "/wsx", loopback, "dGhlIHNhbXBsZSBub25jZQ==", 404},
		{"缺 key", WSPath, loopback, "", 400},
	}
	for _, c := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, c.path, nil)
		req.RemoteAddr = c.peer
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "websocket")
		if c.key != "" {
			req.Header.Set("Sec-Websocket-Key", c.key)
		}
		req.Header.Set("Sec-Websocket-Version", "13")
		s.handleHTTP(rec, req)
		if rec.Code != c.want {
			t.Errorf("%s：应 %d，得到 %d（body %q）", c.name, c.want, rec.Code, rec.Body.String())
		}
		if rec.Body.Len() != 0 {
			t.Errorf("%s：裸响应不该有正文：%q", c.name, rec.Body.String())
		}
	}
	// 反证：环回 + 正确路径 + 有 key 时不会打出上述任一门（会走到劫持失败分支）
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, WSPath, nil)
	req.RemoteAddr = loopback
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-Websocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	req.Header.Set("Sec-Websocket-Version", "13")
	s.handleHTTP(rec, req)
	if rec.Code == 403 || rec.Code == 404 || rec.Code == 400 {
		t.Errorf("合法升级请求被门挡下（%d），三门判定过宽", rec.Code)
	}
}

/* =============================== 真套接字往返 =============================== */

func TestUpgradeHandshakeAcceptToken(t *testing.T) {
	s := startTestServer(t, nil, nil)
	key := "dGhlIHNhbXBsZSBub25jZQ=="
	client, head := dialGateway(t, s, WSPath, key, "")
	if !strings.HasPrefix(head, "HTTP/1.1 101") {
		t.Fatalf("未升级：%q", head)
	}
	for _, want := range []string{"Upgrade: websocket", "Connection: Upgrade",
		"Sec-WebSocket-Accept: " + AcceptToken(key)} {
		if !strings.Contains(head, want) {
			t.Errorf("101 响应缺头 %q：%q", want, head)
		}
	}
	// 101 已发出但登记在其后（TS 同序）⇒ 等待而不是假定
	waitFor(t, func() bool { return s.Connections() == 1 })
	if got := s.Connections(); got != 1 {
		t.Fatalf("在册连接数 = %d，应为 1", got)
	}
	// 无 Origin 头 = 本机脚本面：view 记 unannounced、hello 为 false
	summary := s.Hub().ClientSummaries()
	if len(summary) != 1 {
		t.Fatalf("hub 侧连接摘要数 = %d", len(summary))
	}
	if got := summary[0].Get("view").Str; got != "unannounced" {
		t.Errorf("view = %q，未 hello 前应记 unannounced", got)
	}
	if summary[0].Get("hello").Bool {
		t.Error("未 hello 却记了 hello=true")
	}
	if !summary[0].Get("alive").Bool {
		t.Error("新连接的 alive 应为 true")
	}
	if want := []string{"id", "view", "declaredVersion", "hello", "connectedSec"}; !prefixKeys(summary[0], want) {
		t.Errorf("连接摘要键序不符：%v（应前缀 %v）", summary[0].Keys(), want)
	}
	if got := s.StatusPayload().Get("transport").Get("clients").Arr; len(got) != 1 {
		t.Errorf("状态端点的 clients 数组长度 = %d", len(got))
	}
	// 握手本身不推帧：快照只在 session.hello 之后补（§4.2）
	noFrameYet(t, client)
	if got := s.Connections(); got != 1 {
		t.Errorf("探测后在册数变化：%d", got)
	}
}

// prefixKeys 断对象键序的前缀（后缀太长不便逐枚抄全时的最小锁）。
func prefixKeys(o *contract.Object, want []string) bool {
	got := o.Keys()
	if len(got) < len(want) {
		return false
	}
	for i := range want {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

func TestHelloOverSocketGetsSnapshot(t *testing.T) {
	s := startTestServer(t, nil, nil)
	client, _ := dialGateway(t, s, WSPath, "dGhlIHNhbXBsZQ==", originURL(s))
	client.sendText(t, helloText(7, "ops"))
	frame := client.nextEnvelope(t, "session.snapshot")

	// 线上 envelope 的键序来自契约（§3.1），不是 map 遍历序
	wire := string(client.last)
	order := []string{`"v"`, `"seq"`, `"ts"`, `"source"`, `"type"`, `"payload"`}
	at := -1
	for _, key := range order {
		at = strings.Index(wire, key)
		if at < 0 {
			t.Fatalf("快照帧缺键 %s：%s", key, head(wire, 240))
		}
		wire = wire[at+1:]
	}
	if frame["v"] != float64(contract.EnvelopeVersion) {
		t.Errorf("v = %v", frame["v"])
	}
	if frame["source"] != "gateway" {
		t.Errorf("出站 source = %v，应为 gateway", frame["source"])
	}
	if frame["seq"] == nil {
		t.Error("快照缺 seq")
	}
	payload, ok := frame["payload"].(map[string]any)
	if !ok {
		t.Fatalf("payload 不是对象：%T", frame["payload"])
	}
	// 生效值段是 ops 界面唯一的真值来源（DEC：不补 config.applied 回显帧）
	if _, ok := payload["config"]; !ok {
		t.Errorf("快照 payload 缺 config 段：%v", keysOf(payload))
	}
	if got := s.StatusPayload().Get("transport").Get("connections").Num; got != 1 {
		t.Errorf("状态端点看到的连接数 = %v", got)
	}
}

// TestUnknownFrameTypeKeepsConnectionAlive 是 REQ-24 的传输侧体现：坏帧只计数，不关连接、不抛。
func TestUnknownFrameTypeKeepsConnectionAlive(t *testing.T) {
	s := startTestServer(t, nil, nil)
	client, _ := dialGateway(t, s, WSPath, "a2V5LTE=", "")
	counters := s.Hub().Counters()
	before := counters.InboundUnknownType
	client.sendText(t, `{"v":1,"seq":1,"ts":1,"source":"gateway","type":"no.such.type","payload":{}}`)
	waitFor(t, func() bool { return s.Hub().Counters().InboundUnknownType > before })
	if s.Connections() != 1 {
		t.Fatalf("未知帧把连接搞掉了：connections=%d", s.Connections())
	}

	malformed := s.Hub().Counters().InboundMalformedJson
	client.sendText(t, "{not json")
	waitFor(t, func() bool { return s.Hub().Counters().InboundMalformedJson > malformed })
	if s.Connections() != 1 {
		t.Errorf("坏 JSON 后连接数 = %d，应仍为 1", s.Connections())
	}

	// 高于支持表：忽略并保持可用（DEC-12）
	badVer := s.Hub().Counters().IgnoredBadVersion
	client.sendText(t, `{"v":99,"seq":2,"ts":2,"source":"gateway","type":"session.hello","payload":{}}`)
	waitFor(t, func() bool { return s.Hub().Counters().IgnoredBadVersion > badVer })
	if s.Connections() != 1 {
		t.Errorf("高版本帧后连接数 = %d", s.Connections())
	}
}

func TestConnectionBudgetClosesExtraPeer(t *testing.T) {
	s := startTestServer(t, nil, nil)
	for i := 0; i < hub.MaxUndeclaredConnections; i++ {
		mustDial(t, s, "key-"+strconv.Itoa(i))
	}
	// 反证：额度内的连接仍在册（否则下面的关闭帧可能是恒真）
	waitFor(t, func() bool { return s.Connections() == hub.MaxUndeclaredConnections })
	if got := s.Connections(); got != hub.MaxUndeclaredConnections {
		t.Fatalf("额度内连接数 = %d，应为 %d", got, hub.MaxUndeclaredConnections)
	}
	overflow := mustDial(t, s, "key-overflow")
	opcode, payload := overflow.nextFrame(t)
	if opcode != OpClose {
		t.Fatalf("超预算的连接应收到关闭帧，得到 opcode=%d", opcode)
	}
	if len(payload) < 2 {
		t.Fatalf("关闭帧缺状态码：%v", payload)
	}
	if code := int(binary.BigEndian.Uint16(payload)); code != ClosePolicy {
		t.Errorf("关闭码 = %d，应为 %d（policy）", code, ClosePolicy)
	}
	if reason := string(payload[2:]); reason != reasonBudget {
		t.Errorf("关闭原因 = %q，应为 %q", reason, reasonBudget)
	}
	if got := s.Hub().Counters().ConnectionsRejectedBudget; got == 0 {
		t.Error("预算拒计零次，说明没走到 hub 的准入门")
	}
	if got := s.StatusPayload().Get("transport").Get("connections").Num; got != float64(hub.MaxUndeclaredConnections) {
		t.Errorf("被拒连接进了在册表：connections=%v", got)
	}
}

func TestHeartbeatPingsThenTerminatesStale(t *testing.T) {
	clock := &testClock{ms: 1_700_000_000_000}
	s := startTestServer(t, clock, func(o *Options) { o.PongTimeoutMs = ptrFloat(1_000) })
	client, _ := dialGateway(t, s, WSPath, "a2V5LWhi", "")
	client.sendText(t, helloText(1, "hud"))
	client.nextEnvelope(t, "session.snapshot")

	// 第一拍：发 ping + 置未回执，不判陈旧（hello 之后还可能有状态单播帧，按 opcode 等）
	s.Beat()
	awaitOpcode(t, client, OpPing)
	heart := s.StatusPayload().Get("heartbeat")
	if heart.Get("terminatedStale").Num != 0 {
		t.Errorf("一拍就判陈旧：terminatedStale=%v", heart.Get("terminatedStale").Num)
	}
	if heart.Get("lastBeatTs").Num != clock.Now() {
		t.Errorf("lastBeatTs=%v，应为当前钟点 %v", heart.Get("lastBeatTs").Num, clock.Now())
	}
	if heart.Get("heartbeatsSent").Num != 1 {
		t.Errorf("heartbeatsSent=%v，应为 1", heart.Get("heartbeatsSent").Num)
	}
	if heart.Get("pongTimeoutMs").Num != 1_000 {
		t.Errorf("pongTimeoutMs=%v，覆写未生效", heart.Get("pongTimeoutMs").Num)
	}

	// 宽限期内的入站回执刷新存活位 ⇒ 第二拍不断连（谓词里 `!alive` 那一支被这枚 ping 关掉）。
	// 必须等读循环真处理完它再 Beat：否则存活位翻转与节拍抢跑，第三拍看到的仍是 alive=true，
	// 陈旧分支永不进（TS 侧 `ws.on("pong")` 同样是异步回调，runner 用真墙钟不会撞这个窗口）。
	client.sendPing(t)
	clock.Advance(500)
	waitFor(t, func() bool { return soleClientAlive(s) })
	s.Beat()
	if s.Connections() != 1 {
		t.Fatalf("宽限期内的第二拍不该断连：connections=%d", s.Connections())
	}

	// 静默超过 pongTimeout ⇒ 第二拍判陈旧，按 terminate 直接断（不发关闭帧）
	clock.Advance(2_000)
	s.Beat()
	waitFor(t, func() bool { return s.Connections() == 0 })
	heart = s.StatusPayload().Get("heartbeat")
	if heart.Get("terminatedStale").Num != 1 {
		t.Errorf("terminatedStale=%v，应为 1", heart.Get("terminatedStale").Num)
	}
	if got := s.Hub().Counters().HeartbeatsSent; got < 2 {
		t.Errorf("heartbeatsSent=%v，两拍都没计", got)
	}
	if !drainUntilEnd(t, client) {
		t.Error("陈旧连接的服务端侧未关闭")
	}
}

func TestCloseSendsGoingAwayFrameAndIsIdempotent(t *testing.T) {
	s := startTestServer(t, nil, nil)
	client, _ := dialGateway(t, s, WSPath, "a2V5LWNs", "")
	client.sendText(t, helloText(1, "ops"))
	client.nextEnvelope(t, "session.snapshot")
	addr := gatewayAddr(s)

	s.Close()
	// hello 之后 hub 还会单播 rundown.state / theme.state，关停帧排在它们后面 ⇒ 按 opcode 等
	payload := awaitOpcode(t, client, OpClose)
	if len(payload) < 2 {
		t.Fatalf("关闭帧缺状态码：%v", payload)
	}
	if code := int(binary.BigEndian.Uint16(payload)); code != CloseGoingAway {
		t.Errorf("关闭码 = %d，应为 %d", code, CloseGoingAway)
	}
	if reason := string(payload[2:]); reason != reasonShutdown {
		t.Errorf("关闭原因 = %q，应为 %q", reason, reasonShutdown)
	}
	if !s.IsClosed() {
		t.Error("Close 后 IsClosed 仍为 false")
	}
	s.Close() // 幂等：二次调用不得 panic、不得重复 close(channel)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Errorf("Close 后端口未释放：%v", err)
		return
	}
	_ = ln.Close()
}

func TestOversizedFrameClosesWithTooLarge(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.MaxPayload = ptrInt(64) })
	client, _ := dialGateway(t, s, WSPath, "a2V5LW1heA==", "")
	if got := s.StatusPayload().Get("transport").Get("connections").Num; got != 1 {
		t.Fatalf("连接未在册：%v", got)
	}
	client.sendText(t, strings.Repeat("x", 200))
	opcode, payload := client.nextFrame(t)
	if opcode != OpClose {
		t.Fatalf("超上限应发关闭帧，得到 opcode=%d", opcode)
	}
	if len(payload) >= 2 {
		if code := int(binary.BigEndian.Uint16(payload)); code != CloseTooLarge {
			t.Errorf("关闭码 = %d，应为 %d（too-large）", code, CloseTooLarge)
		}
	}
	waitFor(t, func() bool { return s.StatusPayload().Get("transport").Get("connections").Num == 0 })
}

func TestStatusStreamPushesSSEThenEnds(t *testing.T) {
	clock := &testClock{ms: 1_700_000_000_000}
	s := startTestServer(t, clock, nil)
	resp, err := http.Get(originURL(s) + StatusStreamPath)
	if err != nil {
		t.Fatalf("订阅状态流失败：%v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if got := resp.Header.Get("Content-Type"); !strings.HasPrefix(got, "text/event-stream") {
		t.Errorf("Content-Type = %q", got)
	}
	br := bufio.NewReader(resp.Body)
	_ = br
	line, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("读不到首帧：%v", err)
	}
	if !strings.HasPrefix(line, "event: status") {
		t.Errorf("首行 = %q，应为 event: status", line)
	}
	data, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("读不到 data 行：%v", err)
	}
	if !strings.HasPrefix(data, "data: {") {
		t.Errorf("data 行形制不符：%q", head(data, 60))
	}
	// 关停后收尾：客户端看到流结束，而不是半截事件
	s.Close()
	if err := drainUntilEOF(br); err != nil {
		t.Errorf("Close 后状态流未按预期收尾：%v", err)
	}
}

func drainUntilEOF(br *bufio.Reader) error {
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := br.ReadString('\n'); err != nil {
			if err == io.EOF {
				return nil
			}
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				continue
			}
			return err
		}
	}
	return fmt.Errorf("两秒内流未结束")
}

/* =============================== 入站写面（inboundAPI 九条腿） =============================== */

func writeServerFile(t *testing.T, file, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatalf("建目录失败：%v", err)
	}
	if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
		t.Fatalf("写夹具文件失败：%v", err)
	}
}

// writeThemeBase 落一份入库模板（JSON 是 YAML 1.2 子集，yaml.v3 可直接读）。
func writeThemeBase(t *testing.T, s *Server) {
	t.Helper()
	writeServerFile(t, s.paths.ConfigBaseFile, contract.Encode(contract.ExampleConfigDocument()))
}

// writeBaseConfigWithRules 落一份 filter.rules=规则正文 的入库模板（其余字段与入库模板同值）。
func writeBaseConfigWithRules(t *testing.T, file, rules string) {
	t.Helper()
	raw, err := contract.Parse(contract.Encode(contract.ExampleConfigDocument()))
	if err != nil {
		t.Fatalf("造模板夹具失败：%v", err)
	}
	raw.Obj.Get("filter").Obj.Set("rules", contract.Str(rules))
	writeServerFile(t, file, contract.Encode(raw.Obj))
}

func readYAMLObject(t *testing.T, file string) *contract.Object {
	t.Helper()
	res := paths.ReadYAMLFile(file)
	if !res.OK {
		t.Fatalf("读 YAML 失败（%s）：%+v", file, res)
	}
	if res.Value == nil || res.Value.Kind != contract.KindObject || res.Value.Obj == nil {
		t.Fatalf("YAML 根不是对象：%s", contract.Encode(res.Value))
	}
	return res.Value.Obj
}

// TestThemeSaveCreatesLocalYAMLWhenAbsent 断 DEC-84 的主路径：模板在盘、本机覆盖原本不存在时，
// SaveTheme 新建 config.local.yaml 且只写 theme 键（不把整份默认配置复制进去）。
func TestThemeSaveCreatesLocalYAMLWhenAbsent(t *testing.T) {
	s := startTestServer(t, nil, nil)
	writeThemeBase(t, s)
	baseBefore, err := os.ReadFile(s.paths.ConfigBaseFile)
	if err != nil {
		t.Fatalf("读模板失败：%v", err)
	}
	if _, err := os.Stat(s.paths.ConfigLocalFile); !os.IsNotExist(err) {
		t.Fatalf("夹具前提：本机覆盖本应不存在（%v）", err)
	}
	api := inboundAPI{s: s}
	before := api.ThemeState()
	if before.Get("rev").Num != 0 {
		t.Fatalf("初值 rev = %v，应为 0", before.Get("rev").Num)
	}
	if got := before.Get("config").Get("template").Str; got != "cyber" {
		t.Errorf("出厂主题 template = %q，应为 cyber（与 shared 的 DEFAULT_THEME_CONFIG 同值）", got)
	}
	result := api.SaveTheme(contract.ObjectValue(contract.ObjectOf("template", "classic", "style", "ink")))
	if result == nil || !result.Get("ok").Bool {
		t.Fatalf("主题保存未成功：%v", result)
	}
	after := api.ThemeState()
	if after.Get("rev").Num != 1 {
		t.Errorf("保存后 rev = %v，应为 1", after.Get("rev").Num)
	}
	if got := after.Get("config").Get("template").Str; got != "classic" {
		t.Errorf("回显 config.template = %q", got)
	}
	written, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("本机覆盖未落盘：%v", err)
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if keys := doc.Keys(); len(keys) != 1 || keys[0] != "theme" {
		t.Errorf("新建的覆盖文件应只含 theme 键，得到 %v", keys)
	}
	if got := doc.Get("theme").Get("template").Str; got != "classic" {
		t.Errorf("落盘 theme.template = %q", got)
	}
	if got := doc.Get("theme").Get("style").Str; got != "ink" {
		t.Errorf("落盘 theme.style = %q", got)
	}
	if !strings.Contains(string(written), "theme:") || doc.Has("secrets") {
		t.Errorf("落盘正文形制不符：%s", head(string(written), 300))
	}
	if !bytes.HasSuffix(written, []byte("\n")) {
		t.Error("YAML 应以换行结尾")
	}
	if backup := filepath.Join(s.paths.ConfigDir, "config.local.bak"); fileExists(backup) {
		t.Error("本机覆盖原本不存在，不该凭空留下备份")
	}
	baseAfter, err := os.ReadFile(s.paths.ConfigBaseFile)
	if err != nil || !bytes.Equal(baseBefore, baseAfter) {
		t.Error("SaveTheme 动了入库模板 config.yaml")
	}
	// 非法主题必须拒写，且不得覆盖既有本机覆盖
	bad := api.SaveTheme(contract.ObjectValue(contract.ObjectOf("template", 42)))
	if bad != nil && bad.Get("ok").Bool {
		t.Errorf("非法主题应被拒，得到 %v", bad)
	}
	again, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("复读本机覆盖失败：%v", err)
	}
	if string(again) != string(written) {
		t.Error("被拒的写入动了本机覆盖")
	}
}

// TestThemeSavePreservesLocalOverridesSecretsAndBackup 断 SaveTheme 只改 theme 键：
// 其它覆盖键、secrets 段、键序与注释保留；原子写留下 config.local.bak。
func TestThemeSavePreservesLocalOverridesSecretsAndBackup(t *testing.T) {
	s := startTestServer(t, nil, nil)
	writeThemeBase(t, s)
	localBefore := "" +
		"# 手写注释：阈值与密钥\n" +
		"thresholds:\n" +
		"  giftCoin: 123\n" +
		"theme:\n" +
		"  template: cyber\n" +
		"  style: cyber\n" +
		"secrets:\n" +
		"  rooms:\n" +
		"    primary: \"<占位房间>\"\n" +
		"  codes:\n" +
		"    host: \"<占位身份码>\"\n"
	writeServerFile(t, s.paths.ConfigLocalFile, localBefore)

	api := inboundAPI{s: s}
	result := api.SaveTheme(contract.ObjectValue(contract.ObjectOf("template", "classic", "style", "ink")))
	if result == nil || !result.Get("ok").Bool {
		t.Fatalf("主题保存未成功：%v", result)
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if keys := doc.Keys(); len(keys) != 3 || keys[0] != "thresholds" || keys[1] != "theme" || keys[2] != "secrets" {
		t.Errorf("键序或其它覆盖键未保留：%v", keys)
	}
	if got := doc.Get("thresholds").Get("giftCoin").Num; got != 123 {
		t.Errorf("其它覆盖键被改动：%v", got)
	}
	if got := doc.Get("theme").Get("template").Str; got != "classic" {
		t.Errorf("theme 未更新：%s", contract.Encode(doc.Get("theme")))
	}
	if got := doc.Get("secrets").Get("rooms").Get("primary").Str; got != "<占位房间>" {
		t.Errorf("secrets.rooms 丢失：%s", contract.Encode(doc.Get("secrets")))
	}
	if got := doc.Get("secrets").Get("codes").Get("host").Str; got != "<占位身份码>" {
		t.Errorf("secrets.codes 丢失：%s", contract.Encode(doc.Get("secrets")))
	}
	raw, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("读本机覆盖失败：%v", err)
	}
	if !strings.Contains(string(raw), "# 手写注释：阈值与密钥") {
		t.Errorf("其它键的注释被抹掉：%s", head(string(raw), 300))
	}
	backupPath := filepath.Join(s.paths.ConfigDir, "config.local.bak")
	if filepath.Base(backupPath) != "config.local.bak" {
		t.Fatalf("备份命名漂移：%q", backupPath)
	}
	backup, err := os.ReadFile(backupPath)
	if err != nil {
		t.Fatalf("未留下 config.local.bak 备份：%v", err)
	}
	if string(backup) != localBefore {
		t.Error("备份不是写入前的原文")
	}
	if got := api.ThemeState().Get("rev").Num; got != 1 {
		t.Errorf("保存后 rev = %v，应为 1", got)
	}
}

// TestThemeSaveRejectsWhenDiskConfigInvalid 断拒绝面：模板缺失/坏 YAML/不可读/字段非法、
// 本机覆盖坏 YAML/合出字段非法都整帧拒（config-invalid），且不落盘、不产生备份。
func TestThemeSaveRejectsWhenDiskConfigInvalid(t *testing.T) {
	theme := func() *contract.Value {
		return contract.ObjectValue(contract.ObjectOf("template", "classic", "style", "ink"))
	}
	t.Run("模板缺失", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		result := inboundAPI{s: s}.SaveTheme(theme())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("缺模板应 config-invalid：%s", contract.Encode(result))
		}
		if fileExists(s.paths.ConfigLocalFile) {
			t.Error("模板缺失时不得创建本机覆盖")
		}
	})
	t.Run("模板坏 YAML", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		writeServerFile(t, s.paths.ConfigBaseFile, "theme: [oops\n")
		result := inboundAPI{s: s}.SaveTheme(theme())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("模板坏 YAML 应 config-invalid：%s", contract.Encode(result))
		}
		if fileExists(s.paths.ConfigLocalFile) {
			t.Error("模板坏 YAML 时不得创建本机覆盖")
		}
	})
	t.Run("模板不可读", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		if err := os.MkdirAll(s.paths.ConfigBaseFile, 0o755); err != nil {
			t.Fatalf("造模板目录夹具失败：%v", err)
		}
		result := inboundAPI{s: s}.SaveTheme(theme())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("模板不可读应 config-invalid：%s", contract.Encode(result))
		}
	})
	t.Run("模板字段非法", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		raw, err := contract.Parse(contract.Encode(contract.ExampleConfigDocument()))
		if err != nil {
			t.Fatalf("夹具解析失败：%v", err)
		}
		raw.Obj.Get("audio").Obj.Set("volume", contract.Num(42))
		writeServerFile(t, s.paths.ConfigBaseFile, contract.Encode(raw.Obj))
		result := inboundAPI{s: s}.SaveTheme(theme())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("模板字段非法应 config-invalid：%s", contract.Encode(result))
		}
		if !strings.Contains(contract.Encode(result), "audio.volume") {
			t.Errorf("拒因应带字段级 issue：%s", contract.Encode(result))
		}
		if fileExists(s.paths.ConfigLocalFile) {
			t.Error("校验失败时不得创建本机覆盖")
		}
	})
	t.Run("本机覆盖坏 YAML", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		writeThemeBase(t, s)
		localBefore := "theme: [oops\n"
		writeServerFile(t, s.paths.ConfigLocalFile, localBefore)
		result := inboundAPI{s: s}.SaveTheme(theme())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("本机覆盖坏 YAML 应 config-invalid：%s", contract.Encode(result))
		}
		if raw, _ := os.ReadFile(s.paths.ConfigLocalFile); string(raw) != localBefore {
			t.Error("被拒的写入动了本机覆盖")
		}
		if fileExists(filepath.Join(s.paths.ConfigDir, "config.local.bak")) {
			t.Error("被拒的写入不该产生备份")
		}
	})
	t.Run("合出字段非法", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		writeThemeBase(t, s)
		localBefore := "audio:\n  volume: 42\n"
		writeServerFile(t, s.paths.ConfigLocalFile, localBefore)
		result := inboundAPI{s: s}.SaveTheme(theme())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("合并后字段非法应 config-invalid：%s", contract.Encode(result))
		}
		if !strings.Contains(contract.Encode(result), "audio.volume") {
			t.Errorf("拒因应带字段级 issue：%s", contract.Encode(result))
		}
		if raw, _ := os.ReadFile(s.paths.ConfigLocalFile); string(raw) != localBefore {
			t.Error("被拒的写入动了本机覆盖")
		}
		if fileExists(filepath.Join(s.paths.ConfigDir, "config.local.bak")) {
			t.Error("被拒的写入不该产生备份")
		}
	})
}

// TestStorageSaveCreatesLocalYAMLWhenAbsent 断 DEC-88 主路径：模板在盘、本机覆盖原本不存在时，
// SaveStorage 新建 config.local.yaml 且只写 persist.enabled 键；不热启停运行期存储。
func TestStorageSaveCreatesLocalYAMLWhenAbsent(t *testing.T) {
	s := startTestServer(t, nil, nil)
	writeThemeBase(t, s)
	baseBefore, err := os.ReadFile(s.paths.ConfigBaseFile)
	if err != nil {
		t.Fatalf("读模板失败：%v", err)
	}
	if _, err := os.Stat(s.paths.ConfigLocalFile); !os.IsNotExist(err) {
		t.Fatalf("夹具前提：本机覆盖本应不存在（%v）", err)
	}
	api := inboundAPI{s: s}
	before := api.StorageState()
	wantObjKeys(t, before, "enabled,storage,restartRequired")
	if before.Get("enabled").Bool || !before.Get("restartRequired").Bool {
		t.Fatalf("初值不符：%s", contract.Encode(before))
	}
	if before.Get("storage").Get("state").Str != "disabled" {
		t.Fatalf("未注入 sink 时应为 disabled：%s", contract.Encode(before.Get("storage")))
	}
	result := api.SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", true)))
	if result == nil || !result.Get("ok").Bool {
		t.Fatalf("落库开关保存未成功：%v", result)
	}
	state := result.Get("state").Obj
	wantObjKeys(t, state, "enabled,storage,restartRequired")
	if !state.Get("enabled").Bool || !state.Get("restartRequired").Bool {
		t.Errorf("回执状态不符：%s", contract.Encode(state))
	}
	if state.Get("storage").Get("enabled").Bool || state.Get("storage").Get("state").Str != "disabled" {
		t.Errorf("写配置不应热启停存储：%s", contract.Encode(state.Get("storage")))
	}
	if got := api.StorageState().Get("enabled").Bool; !got {
		t.Error("保存后配置目标值未更新")
	}
	written, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("本机覆盖未落盘：%v", err)
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if keys := doc.Keys(); len(keys) != 1 || keys[0] != "persist" {
		t.Errorf("新建的覆盖文件应只含 persist 键，得到 %v", keys)
	}
	persist := doc.Get("persist").Obj
	if pkeys := persist.Keys(); len(pkeys) != 1 || pkeys[0] != "enabled" {
		t.Errorf("persist 应只含 enabled 键，得到 %v", pkeys)
	}
	if !persist.Get("enabled").Bool {
		t.Error("落盘 persist.enabled 应为 true")
	}
	if !bytes.Contains(written, []byte("persist:")) || !bytes.Contains(written, []byte("enabled: true")) ||
		doc.Has("secrets") {
		t.Errorf("落盘正文形制不符：%s", head(string(written), 300))
	}
	if !bytes.HasSuffix(written, []byte("\n")) {
		t.Error("YAML 应以换行结尾")
	}
	if backup := filepath.Join(s.paths.ConfigDir, "config.local.bak"); fileExists(backup) {
		t.Error("本机覆盖原本不存在，不该凭空留下备份")
	}
	baseAfter, err := os.ReadFile(s.paths.ConfigBaseFile)
	if err != nil || !bytes.Equal(baseBefore, baseAfter) {
		t.Error("SaveStorage 动了入库模板 config.yaml")
	}
	// 非法载荷必须拒写，且不得覆盖既有本机覆盖
	bad := []struct {
		name    string
		payload *contract.Value
	}{
		{"nil", nil},
		{"非对象", contract.Num(42)},
		{"数组", contract.Array(contract.Bool(true))},
		{"缺 enabled", contract.ObjectValue(contract.NewObject())},
		{"非布尔", contract.ObjectValue(contract.ObjectOf("enabled", "yes"))},
		{"未知键", contract.ObjectValue(contract.ObjectOf("enabled", true, "extra", 1))},
	}
	for _, b := range bad {
		out := api.SaveStorage(b.payload)
		if out == nil || out.Get("ok").Bool || out.Get("reasonCode").Str != "invalid-payload" {
			t.Errorf("%s 载荷应 invalid-payload：%s", b.name, contract.Encode(out))
			continue
		}
		if issues := out.Get("issues"); !issues.IsArray() || len(issues.Arr) == 0 {
			t.Errorf("%s 载荷被拒应带字段级 issues：%s", b.name, contract.Encode(out))
		}
	}
	again, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("复读本机覆盖失败：%v", err)
	}
	if string(again) != string(written) {
		t.Error("被拒的写入动了本机覆盖")
	}
}

// TestStorageSavePreservesLocalOverridesSecretsAndBackup 断 SaveStorage 只改 persist.enabled：
// 其它覆盖键、secrets 段、键序与注释保留；原子写留下 config.local.bak。
func TestStorageSavePreservesLocalOverridesSecretsAndBackup(t *testing.T) {
	s := startTestServer(t, nil, nil)
	writeThemeBase(t, s)
	localBefore := "" +
		"# 手写注释：阈值与密钥\n" +
		"thresholds:\n" +
		"  giftCoin: 123\n" +
		"persist:\n" +
		"  # 开关注释\n" +
		"  enabled: false\n" +
		"  retentionDays: 30\n" +
		"theme:\n" +
		"  template: cyber\n" +
		"  style: cyber\n" +
		"secrets:\n" +
		"  rooms:\n" +
		"    primary: \"<占位房间>\"\n" +
		"  codes:\n" +
		"    host: \"<占位身份码>\"\n" +
		"  databases:\n" +
		"    events:\n" +
		"      dsn: \"<占位 DSN>\"\n"
	writeServerFile(t, s.paths.ConfigLocalFile, localBefore)

	api := inboundAPI{s: s}
	result := api.SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", true)))
	if result == nil || !result.Get("ok").Bool {
		t.Fatalf("落库开关保存未成功：%s", contract.Encode(result))
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if keys := doc.Keys(); len(keys) != 4 || keys[0] != "thresholds" || keys[1] != "persist" ||
		keys[2] != "theme" || keys[3] != "secrets" {
		t.Errorf("键序或其它覆盖键未保留：%v", keys)
	}
	if got := doc.Get("thresholds").Get("giftCoin").Num; got != 123 {
		t.Errorf("其它覆盖键被改动：%v", got)
	}
	persist := doc.Get("persist").Obj
	if pkeys := persist.Keys(); len(pkeys) != 2 || pkeys[0] != "enabled" || pkeys[1] != "retentionDays" {
		t.Errorf("persist 键序或其它键未保留：%v", pkeys)
	}
	if !persist.Get("enabled").Bool || persist.Get("retentionDays").Num != 30 {
		t.Errorf("persist 内容不对：%s", contract.Encode(persist))
	}
	if got := doc.Get("secrets").Get("rooms").Get("primary").Str; got != "<占位房间>" {
		t.Errorf("secrets 丢失：%s", contract.Encode(doc.Get("secrets")))
	}
	if got := doc.Get("secrets").Get("databases").Get("events").Get("dsn").Str; got != "<占位 DSN>" {
		t.Errorf("secrets.databases 丢失：%s", contract.Encode(doc.Get("secrets")))
	}
	raw, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("读本机覆盖失败：%v", err)
	}
	for _, comment := range []string{"# 手写注释：阈值与密钥", "# 开关注释"} {
		if !strings.Contains(string(raw), comment) {
			t.Errorf("注释 %q 被抹掉：%s", comment, head(string(raw), 300))
		}
	}
	backupPath := filepath.Join(s.paths.ConfigDir, "config.local.bak")
	backup, err := os.ReadFile(backupPath)
	if err != nil {
		t.Fatalf("未留下 config.local.bak 备份：%v", err)
	}
	if string(backup) != localBefore {
		t.Error("备份不是写入前的原文")
	}
	// 再写回 false：只改值，保留结构
	second := api.SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", false)))
	if second == nil || !second.Get("ok").Bool {
		t.Fatalf("落库开关写 false 未成功：%s", contract.Encode(second))
	}
	reloaded := readYAMLObject(t, s.paths.ConfigLocalFile)
	if reloaded.Get("persist").Get("enabled").Bool || reloaded.Get("persist").Get("retentionDays").Num != 30 {
		t.Errorf("写 false 后内容不对：%s", contract.Encode(reloaded.Get("persist")))
	}

	// 本机覆盖存在但无 persist 键：追加 persist 映射，保留既有键序
	s2 := startTestServer(t, nil, nil)
	writeThemeBase(t, s2)
	writeServerFile(t, s2.paths.ConfigLocalFile, "thresholds:\n  giftCoin: 123\n")
	out := inboundAPI{s: s2}.SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", true)))
	if out == nil || !out.Get("ok").Bool {
		t.Fatalf("无 persist 键时保存未成功：%s", contract.Encode(out))
	}
	doc2 := readYAMLObject(t, s2.paths.ConfigLocalFile)
	if keys := doc2.Keys(); len(keys) != 2 || keys[0] != "thresholds" || keys[1] != "persist" {
		t.Errorf("缺 persist 时应追加在末尾：%v", keys)
	}
	if !doc2.Get("persist").Get("enabled").Bool || doc2.Get("thresholds").Get("giftCoin").Num != 123 {
		t.Errorf("追加后内容不对：%s", contract.Encode(doc2))
	}

	// persist 存在但缺 enabled：追加 enabled，保留同段其它键
	s3 := startTestServer(t, nil, nil)
	writeThemeBase(t, s3)
	writeServerFile(t, s3.paths.ConfigLocalFile, "persist:\n  retentionDays: 30\n")
	out = inboundAPI{s: s3}.SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", false)))
	if out == nil || !out.Get("ok").Bool {
		t.Fatalf("persist 缺 enabled 时保存未成功：%s", contract.Encode(out))
	}
	doc3 := readYAMLObject(t, s3.paths.ConfigLocalFile)
	pkeys := doc3.Get("persist").Obj.Keys()
	if len(pkeys) != 2 || pkeys[0] != "retentionDays" || pkeys[1] != "enabled" {
		t.Errorf("persist 缺 enabled 时应追加在末尾：%v", pkeys)
	}
	if doc3.Get("persist").Get("enabled").Bool || doc3.Get("persist").Get("retentionDays").Num != 30 {
		t.Errorf("追加 enabled 后内容不对：%s", contract.Encode(doc3))
	}
}

// TestStorageSaveRejectsWhenDiskConfigInvalid 断拒绝面：模板缺失/坏 YAML/不可读/字段非法、
// 本机覆盖坏 YAML/非映射 persist/合出字段非法都整帧拒（config-invalid），且不落盘、不备份。
func TestStorageSaveRejectsWhenDiskConfigInvalid(t *testing.T) {
	save := func() *contract.Value {
		return contract.ObjectValue(contract.ObjectOf("enabled", true))
	}
	t.Run("模板缺失", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		result := inboundAPI{s: s}.SaveStorage(save())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("缺模板应 config-invalid：%s", contract.Encode(result))
		}
		if fileExists(s.paths.ConfigLocalFile) {
			t.Error("模板缺失时不得创建本机覆盖")
		}
	})
	t.Run("模板坏 YAML", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		writeServerFile(t, s.paths.ConfigBaseFile, "theme: [oops\n")
		result := inboundAPI{s: s}.SaveStorage(save())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("模板坏 YAML 应 config-invalid：%s", contract.Encode(result))
		}
		if fileExists(s.paths.ConfigLocalFile) {
			t.Error("模板坏 YAML 时不得创建本机覆盖")
		}
	})
	t.Run("模板不可读", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		if err := os.MkdirAll(s.paths.ConfigBaseFile, 0o755); err != nil {
			t.Fatalf("造模板目录夹具失败：%v", err)
		}
		result := inboundAPI{s: s}.SaveStorage(save())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("模板不可读应 config-invalid：%s", contract.Encode(result))
		}
	})
	t.Run("模板字段非法", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		raw, err := contract.Parse(contract.Encode(contract.ExampleConfigDocument()))
		if err != nil {
			t.Fatalf("夹具解析失败：%v", err)
		}
		raw.Obj.Get("audio").Obj.Set("volume", contract.Num(42))
		writeServerFile(t, s.paths.ConfigBaseFile, contract.Encode(raw.Obj))
		result := inboundAPI{s: s}.SaveStorage(save())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("模板字段非法应 config-invalid：%s", contract.Encode(result))
		}
		if !strings.Contains(contract.Encode(result), "audio.volume") {
			t.Errorf("拒因应带字段级 issue：%s", contract.Encode(result))
		}
		if fileExists(s.paths.ConfigLocalFile) {
			t.Error("校验失败时不得创建本机覆盖")
		}
	})
	t.Run("本机覆盖坏 YAML", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		writeThemeBase(t, s)
		localBefore := "persist: [oops\n"
		writeServerFile(t, s.paths.ConfigLocalFile, localBefore)
		result := inboundAPI{s: s}.SaveStorage(save())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("本机覆盖坏 YAML 应 config-invalid：%s", contract.Encode(result))
		}
		if raw, _ := os.ReadFile(s.paths.ConfigLocalFile); string(raw) != localBefore {
			t.Error("被拒的写入动了本机覆盖")
		}
		if fileExists(filepath.Join(s.paths.ConfigDir, "config.local.bak")) {
			t.Error("被拒的写入不该产生备份")
		}
	})
	t.Run("本机覆盖 persist 非映射", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		writeThemeBase(t, s)
		localBefore := "persist: true\n"
		writeServerFile(t, s.paths.ConfigLocalFile, localBefore)
		result := inboundAPI{s: s}.SaveStorage(save())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("persist 非映射应 config-invalid：%s", contract.Encode(result))
		}
		if raw, _ := os.ReadFile(s.paths.ConfigLocalFile); string(raw) != localBefore {
			t.Error("被拒的写入动了本机覆盖")
		}
		if fileExists(filepath.Join(s.paths.ConfigDir, "config.local.bak")) {
			t.Error("被拒的写入不该产生备份")
		}
	})
	t.Run("合出字段非法", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		writeThemeBase(t, s)
		localBefore := "audio:\n  volume: 42\n"
		writeServerFile(t, s.paths.ConfigLocalFile, localBefore)
		result := inboundAPI{s: s}.SaveStorage(save())
		if result == nil || result.Get("ok").Bool || result.Get("reasonCode").Str != "config-invalid" {
			t.Fatalf("合并后字段非法应 config-invalid：%s", contract.Encode(result))
		}
		if !strings.Contains(contract.Encode(result), "audio.volume") {
			t.Errorf("拒因应带字段级 issue：%s", contract.Encode(result))
		}
		if raw, _ := os.ReadFile(s.paths.ConfigLocalFile); string(raw) != localBefore {
			t.Error("被拒的写入动了本机覆盖")
		}
		if fileExists(filepath.Join(s.paths.ConfigDir, "config.local.bak")) {
			t.Error("被拒的写入不该产生备份")
		}
	})
}

// TestStorageStateSnapshots 断 disabled / ready / degraded / unavailable 四种运行期快照原样进
// storage.state 的 storage 块；配置目标值与运行期状态分列。
func TestStorageStateSnapshots(t *testing.T) {
	s := startTestServer(t, nil, nil)
	disabled := inboundAPI{s: s}.StorageState()
	wantObjKeys(t, disabled, "enabled,storage,restartRequired")
	wantObjKeys(t, disabled.Get("storage").Obj,
		"enabled,state,driver,reasonCode,written,dropped,writeErrors,lastErrorCode,lastWriteTs,schemaVersion")
	if disabled.Get("enabled").Bool || !disabled.Get("restartRequired").Bool {
		t.Errorf("disabled 态顶层字段不符：%s", contract.Encode(disabled))
	}
	for _, state := range []string{"ready", "degraded", "unavailable"} {
		reason := ""
		if state != "ready" {
			reason = state + "-probe"
		}
		status := apiStatus(state, reason)
		s := startAPIServer(t, &apiStubSink{status: status}, nil)
		writeThemeBase(t, s)
		got := inboundAPI{s: s}.StorageState()
		wantObjKeys(t, got, "enabled,storage,restartRequired")
		if got.Get("enabled").Bool || got.Get("storage").Get("state").Str != state {
			t.Errorf("%s 快照字段不符：%s", state, contract.Encode(got))
		}
		if contract.Encode(got.Get("storage")) != contract.Encode(status) {
			t.Errorf("%s 快照未原样搬运：%s", state, contract.Encode(got.Get("storage")))
		}
		// 写配置不改运行期快照（顶层 enabled 变、storage 仍是 sink 现状）
		result := inboundAPI{s: s}.SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", true)))
		if result == nil || !result.Get("ok").Bool {
			t.Fatalf("%s 态保存未成功：%s", state, contract.Encode(result))
		}
		after := result.Get("state").Obj
		if !after.Get("enabled").Bool || after.Get("storage").Get("state").Str != state {
			t.Errorf("%s 态保存后回执不符：%s", state, contract.Encode(after))
		}
	}
}

// TestStorageSaveOverSocketUnicastState 走真帧：ops 握手补 storage.state、保存单播回执、
// 非法载荷被拒带回执、跨源 storage.save 只计 storageRejectedOrigin 且不改盘。
func TestStorageSaveOverSocketUnicastState(t *testing.T) {
	s := startTestServer(t, nil, nil)
	writeThemeBase(t, s)
	client, _ := dialGateway(t, s, WSPath, "a2V5LXN0b3JhZ2U=", originURL(s))
	client.sendText(t, helloText(1, "ops"))
	client.nextEnvelope(t, "session.snapshot")
	initial := client.nextEnvelope(t, "storage.state")
	payload := initial["payload"].(map[string]any)
	if payload["enabled"].(bool) || payload["restartRequired"].(bool) != true {
		t.Fatalf("握手 storage.state 初值不符：%v", payload)
	}
	if payload["storage"].(map[string]any)["state"].(string) != "disabled" {
		t.Fatalf("握手 storage.state 运行期快照不符：%v", payload["storage"])
	}
	client.sendText(t, `{"v":1,"seq":2,"ts":2,"source":"gateway","type":"storage.save",`+
		`"payload":{"enabled":true}}`)
	saved := client.nextEnvelope(t, "storage.state")
	sp := saved["payload"].(map[string]any)
	if saved["payload"] == nil || sp["enabled"].(bool) != true {
		t.Fatalf("保存回执不符：%v", saved)
	}
	if sp["storage"].(map[string]any)["enabled"].(bool) {
		t.Fatal("保存后运行期 storage.enabled 应变（不热启停）")
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if !doc.Get("persist").Get("enabled").Bool {
		t.Error("本机覆盖 persist.enabled 未写 true")
	}
	stored, _ := os.ReadFile(s.paths.ConfigLocalFile)
	counters := s.Hub().Counters()
	if counters.StorageSaved != 1 || counters.StorageStatesSent != 2 {
		t.Fatalf("保存后计数 storageSaved=%d storageStatesSent=%d", counters.StorageSaved, counters.StorageStatesSent)
	}

	// 非法载荷：回执带 reasonCode + issues，盘不变
	client.sendText(t, `{"v":1,"seq":3,"ts":3,"source":"gateway","type":"storage.save",`+
		`"payload":{"enabled":"yes"}}`)
	rejected := client.nextEnvelope(t, "storage.state")
	rp := rejected["payload"].(map[string]any)
	if rp["reasonCode"].(string) != "invalid-payload" {
		t.Fatalf("非法载荷回执缺 reasonCode：%v", rp)
	}
	if issues, ok := rp["issues"].([]any); !ok || len(issues) == 0 {
		t.Fatalf("非法载荷回执缺 issues：%v", rp)
	}
	if after, _ := os.ReadFile(s.paths.ConfigLocalFile); string(after) != string(stored) {
		t.Error("被拒的载荷动了本机覆盖")
	}
	if counters = s.Hub().Counters(); counters.StorageRejected != 1 || counters.StorageStatesSent != 3 {
		t.Fatalf("拒后计数 rejected=%d sent=%d", counters.StorageRejected, counters.StorageStatesSent)
	}

	// 跨源：帧级门槛拒，计数分列，盘不变
	foreign, _ := dialGateway(t, s, WSPath, "a2V5LWZvcmVpZ24=", "http://127.0.0.1:9009")
	foreign.sendText(t, helloText(1, "editor"))
	foreign.nextEnvelope(t, "session.snapshot")
	foreign.sendText(t, `{"v":1,"seq":2,"ts":2,"source":"gateway","type":"storage.save",`+
		`"payload":{"enabled":false}}`)
	waitFor(t, func() bool { return s.Hub().Counters().StorageRejectedOrigin >= 1 })
	if got := s.Hub().Counters().StorageSaved; got != 1 {
		t.Errorf("跨源被拒却计了 storageSaved=%d", got)
	}
	after, _ := os.ReadFile(s.paths.ConfigLocalFile)
	if string(after) != string(stored) {
		t.Error("跨源 storage.save 动了本机覆盖")
	}
	if s.Connections() != 2 {
		t.Errorf("被拒后连接被关掉了：connections=%d", s.Connections())
	}
}

func wantObjKeys(t *testing.T, obj *contract.Object, want string) {
	t.Helper()
	if obj == nil {
		t.Fatalf("对象为 nil，want keys %s", want)
	}
	if got := strings.Join(obj.Keys(), ","); got != want {
		t.Fatalf("键序不符\n got: %s\nwant: %s", got, want)
	}
}

func fileExists(file string) bool {
	_, err := os.Stat(file)
	return err == nil
}

// TestConfigApplyOverSocketChangesEffective 走真帧而非直调 api：Origin 命中白名单才放行，
// 这条链路一次断到「握手带 Origin → hub 帧级准入 → inboundAPI 落生效值」。
func TestConfigApplyOverSocketChangesEffective(t *testing.T) {
	s := startTestServer(t, nil, nil)
	if got := s.Effective().MaxItems; got != runtimecfg.EffectiveFromConfig(nil).MaxItems {
		t.Fatalf("出厂 maxItems = %v，夹具前提不成立", got)
	}
	client, _ := dialGateway(t, s, WSPath, "a2V5LWFwcA==", originURL(s))
	client.sendText(t, helloText(1, "ops"))
	client.nextEnvelope(t, "session.snapshot")
	client.sendText(t, `{"v":1,"seq":2,"ts":2,"source":"gateway","type":"config.apply",`+
		`"payload":{"patch":{"feed":{"maxItems":3}}}}`)
	waitFor(t, func() bool { return s.Effective().MaxItems == 3 })
	if got := s.StatusPayload().Get("hub").Get("counters").Get("configApplied").Num; got != 1 {
		t.Errorf("configApplied = %v，应为 1", got)
	}
}

// TestConfigApplyFromForeignOriginIsRejected 是 DEC 的帧级来源门（AC-A-54）：
// 同机另一个页面的热改必须被拒，且连接保持可用（握手期直拒的形制已被驳回）。
func TestConfigApplyFromForeignOriginIsRejected(t *testing.T) {
	s := startTestServer(t, nil, nil)
	client, _ := dialGateway(t, s, WSPath, "a2V5LWZvcm4=", "http://127.0.0.1:9009")
	client.sendText(t, helloText(1, "ops"))
	client.nextEnvelope(t, "session.snapshot")
	client.sendText(t, `{"v":1,"seq":2,"ts":2,"source":"gateway","type":"config.apply",`+
		`"payload":{"patch":{"feed":{"maxItems":5}}}}`)
	waitFor(t, func() bool { return s.Hub().Counters().ConfigRejectedOrigin >= 1 })
	if got := s.Hub().Counters().ConfigApplied; got != 0 {
		t.Errorf("白名单外的来源却计了 configApplied=%v", got)
	}
	if got := s.Hub().Counters().ConfigRejected; got != 0 {
		t.Errorf("来源拒串了形状拒计数：configRejected=%v", got)
	}
	if got := s.Effective().MaxItems; got == 5 {
		t.Error("白名单外的 Origin 改动了生效值")
	}
	if s.Connections() != 1 {
		t.Errorf("被拒后连接被关掉了：connections=%d（应保活，只拒帧）", s.Connections())
	}
}

func TestRundownSaveOverSocketPersists(t *testing.T) {
	s := startTestServer(t, nil, nil)
	api := inboundAPI{s: s}
	// 空清单的 rev 是 0：保存必须带上在盘 rev（乐观锁），否则整帧按 rev-conflict 拒
	if got := api.RundownDoc().Get("doc").Get("rev").Num; got != 0 {
		t.Fatalf("夹具前提：空清单 rev = %v，应为 0", got)
	}
	items := contract.Array(
		contract.ObjectValue(contract.ObjectOf("time", "07:30", "title", "开场", "note", "")),
		contract.ObjectValue(contract.ObjectOf("time", "08:00", "title", "抽奖")),
	)
	result := api.SaveRundown(contract.Num(0), items)
	if result == nil || !result.Get("ok").Bool {
		t.Fatalf("清单保存未成功：%s", contract.EncodeIndent(result))
	}
	if _, err := os.Stat(s.paths.RundownFile); err != nil {
		t.Fatalf("清单未落盘：%v", err)
	}
	doc := api.RundownDoc()
	if !doc.Get("ok").Bool {
		t.Errorf("复读清单未成功：%s", contract.EncodeIndent(doc))
	}
	if got := doc.Get("doc").Get("rev").Num; got != 1 {
		t.Errorf("落盘后 rev = %v，应为 1", got)
	}
	if got := doc.Get("doc").Get("items").Arr; len(got) != 2 {
		t.Errorf("落盘条目数 = %d", len(got))
	}
	// 陈旧 rev 的第二次写必须被拒（乐观锁在 Go 侧同样生效）
	stale := api.SaveRundown(contract.Num(0), contract.Array())
	if stale == nil {
		t.Fatal("rev 冲突应给结构化结果")
	}
	if stale.Get("ok").Bool {
		t.Error("rev 冲突的写入被放行")
	}
	if got := stale.Get("reasonCode").Str; got != "rev-conflict" {
		t.Errorf("reasonCode = %q，应为 rev-conflict", got)
	}
	if got := s.StatusPayload().Get("rundown").Get("items").Num; got != 2 {
		t.Errorf("状态端点看到的 items = %v", got)
	}
	if detail := s.StatusPayload().Get("rundown").Get("detail").Str; !strings.HasPrefix(detail, "已保存 2 条") {
		t.Errorf("detail = %q，已保存态应按条数说话", detail)
	}
	// 非法时间格式整帧拒（REQ-15：不静默丢那条、也不就地补零）
	bad := api.SaveRundown(contract.Num(1), contract.Array(
		contract.ObjectValue(contract.ObjectOf("time", "7:30", "title", "缺位")),
	))
	if bad == nil || bad.Get("ok").Bool {
		t.Error("时间格式非法的清单被放行")
	} else if got := bad.Get("reasonCode").Str; got != "time-format" {
		t.Errorf("reasonCode = %q，应为 time-format", got)
	}
}

// TestFilterAppendOverSocketReloads 断 DEC-85 的追加主路径：写本机覆盖（literal block）→
// 重读 → /status.filter 六键；规则正文不进 /status 与 session.snapshot。
func TestFilterAppendOverSocketReloads(t *testing.T) {
	s := startTestServer(t, nil, nil)
	writeThemeBase(t, s)
	api := inboundAPI{s: s}
	initial := s.StatusPayload().Get("filter")
	if initial.Get("exists").Bool || initial.Get("rules").Num != 0 {
		t.Fatalf("夹具前提：初始名单应为空，得到 %s", contract.Encode(initial))
	}
	if got := initial.Get("detail").Str; got != "无名单：按「无名单」运行" {
		t.Errorf("空名单 detail = %q", got)
	}
	result := api.AppendFilterLine(contract.Str("观众甲"))
	if result == nil || !result.Get("ok").Bool {
		t.Fatalf("名单追加未成功：%v", result)
	}
	rawLocal, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("本机覆盖未落盘：%v", err)
	}
	text := string(rawLocal)
	for _, needle := range []string{"filter:", "rules: |", "观众甲"} {
		if !strings.Contains(text, needle) {
			t.Errorf("本机覆盖缺 %q：%s", needle, head(text, 300))
		}
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if got := doc.Get("filter").Get("rules").Str; got != "观众甲\n" {
		t.Errorf("落盘 rules = %q，应为带换行的字面块", got)
	}
	filter := s.StatusPayload().Get("filter")
	if !filter.Get("exists").Bool {
		t.Error("追加后 exists 仍为 false，说明没重读")
	}
	if filter.Get("rules").Num != 1 {
		t.Errorf("rules = %v，应为 1", filter.Get("rules").Num)
	}
	if filter.Get("skipped").Num != 0 || len(filter.Get("parseErrors").Arr) != 0 {
		t.Errorf("追加后不应有跳行：%s", contract.Encode(filter))
	}
	if got := filter.Get("detail").Str; got != "已载入 1 条规则" {
		t.Errorf("detail = %q", got)
	}
	if !filter.Get("loadedTs").IsNumber() {
		t.Error("loadedTs 应为数字")
	}
	// REQ-34：规则正文不进状态端点（含 config 段）
	raw, err := json.Marshal(s.StatusPayload())
	if err != nil {
		t.Fatalf("状态载荷不可 JSON 化：%v", err)
	}
	if bytes.Contains(raw, []byte("观众甲")) {
		t.Error("状态端点带出了名单规则正文")
	}
	config := s.StatusPayload().Get("config")
	if strings.Contains(contract.Encode(config), "\"filter\"") || strings.Contains(contract.Encode(config), "观众甲") {
		t.Errorf("/status.config 带出了 filter：%s", contract.Encode(config))
	}
	// 快照同样只带不透明投影，不带 filter.rules
	client, _ := dialGateway(t, s, WSPath, "a2V5LWFwcA==", originURL(s))
	client.sendText(t, helloText(1, "ops"))
	frame := client.nextEnvelope(t, "session.snapshot")
	payload, ok := frame["payload"].(map[string]any)
	if !ok {
		t.Fatalf("快照缺 payload：%v", frame)
	}
	snapConfig, ok := payload["config"].(map[string]any)
	if !ok {
		t.Fatalf("快照缺 config 段：%v", keysOf(payload))
	}
	if _, has := snapConfig["filter"]; has {
		t.Errorf("快照 config 带出了 filter：%v", snapConfig)
	}
	snapRaw, err := json.Marshal(frame)
	if err != nil {
		t.Fatalf("快照不可 JSON 化：%v", err)
	}
	if bytes.Contains(snapRaw, []byte("观众甲")) {
		t.Error("快照带出了名单规则正文")
	}
}

// TestFilterAppendPreservesLocalKeysAndMaterializesRules 断追加只改 filter.rules：
// 其它覆盖键、secrets、注释保留；生效规则（含模板里的）整体物化写回本机覆盖；留备份。
func TestFilterAppendPreservesLocalKeysAndMaterializesRules(t *testing.T) {
	localBefore := "" +
		"# 手写注释：阈值与密钥\n" +
		"thresholds:\n" +
		"  giftCoin: 123\n" +
		"secrets:\n" +
		"  rooms:\n" +
		"    primary: \"<占位房间>\"\n"
	s := startTestServer(t, nil, func(o *Options) {
		writeBaseConfigWithRules(t, o.Paths.ConfigBaseFile, "甲\n# 注释\n")
		writeServerFile(t, o.Paths.ConfigLocalFile, localBefore)
		o.Bootstrap = nil
	})
	if got := s.StatusPayload().Get("filter").Get("rules").Num; got != 1 {
		t.Fatalf("夹具前提：启动应载入 1 条规则，得到 %v", got)
	}
	result := inboundAPI{s: s}.AppendFilterLine(contract.Str("乙"))
	if result == nil || !result.Get("ok").Bool {
		t.Fatalf("名单追加未成功：%v", result)
	}
	raw, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		t.Fatalf("读本机覆盖失败：%v", err)
	}
	text := string(raw)
	for _, needle := range []string{"# 手写注释：阈值与密钥", "filter:", "rules: |", "甲", "# 注释", "乙"} {
		if !strings.Contains(text, needle) {
			t.Errorf("本机覆盖缺 %q：%s", needle, head(text, 400))
		}
	}
	doc := readYAMLObject(t, s.paths.ConfigLocalFile)
	if got := strings.Join(doc.Keys(), ","); got != "thresholds,secrets,filter" {
		t.Errorf("键序或其它覆盖键未保留：%s", got)
	}
	if got := doc.Get("thresholds").Get("giftCoin").Num; got != 123 {
		t.Errorf("其它覆盖键被改动：%v", got)
	}
	if got := doc.Get("secrets").Get("rooms").Get("primary").Str; got != "<占位房间>" {
		t.Errorf("secrets 丢失：%s", contract.Encode(doc.Get("secrets")))
	}
	if got := doc.Get("filter").Get("rules").Str; got != "甲\n# 注释\n乙\n" {
		t.Errorf("物化后的 rules = %q", got)
	}
	backup, err := os.ReadFile(filepath.Join(s.paths.ConfigDir, "config.local.bak"))
	if err != nil {
		t.Fatalf("未留下 config.local.bak 备份：%v", err)
	}
	if string(backup) != localBefore {
		t.Error("备份不是写入前的原文")
	}
	filter := s.StatusPayload().Get("filter")
	if got := filter.Get("rules").Num; got != 2 {
		t.Errorf("重读后 rules = %v，应为 2", got)
	}
	if got := filter.Get("detail").Str; got != "已载入 2 条规则" {
		t.Errorf("detail = %q", got)
	}
}

// TestFilterAppendRefusalsLeaveDiskUntouched 断行级拒绝与超限拒绝都不写盘。
func TestFilterAppendRefusalsLeaveDiskUntouched(t *testing.T) {
	t.Run("行级拒绝", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		api := inboundAPI{s: s}
		for _, c := range []struct {
			line string
			code string
		}{
			{"   ", "line-empty"},
			{strings.Repeat("x", 121), "line-too-long"},
			{"a\x01b", "line-chars"},
		} {
			result := api.AppendFilterLine(contract.Str(c.line))
			if result == nil || result.Get("ok").Bool {
				t.Fatalf("%s 应被拒：%v", c.code, result)
			}
			if got := result.Get("reasonCode").Str; got != c.code {
				t.Errorf("reasonCode = %q，应为 %q", got, c.code)
			}
			if fileExists(s.paths.ConfigLocalFile) {
				t.Errorf("%s 被拒却创建了本机覆盖", c.code)
			}
		}
	})
	t.Run("rules-too-large", func(t *testing.T) {
		hugeRules := strings.Repeat("规", 90000)
		localBefore := "filter:\n  rules: |\n    " + hugeRules + "\n"
		s := startTestServer(t, nil, func(o *Options) {
			writeBaseConfigWithRules(t, o.Paths.ConfigBaseFile, "")
			writeServerFile(t, o.Paths.ConfigLocalFile, localBefore)
			o.Bootstrap = nil
		})
		result := inboundAPI{s: s}.AppendFilterLine(contract.Str("新规则"))
		if result == nil || result.Get("ok").Bool {
			t.Fatalf("超过 256 KiB 应被拒：%v", result)
		}
		if got := result.Get("reasonCode").Str; got != "rules-too-large" {
			t.Errorf("reasonCode = %q，应为 rules-too-large", got)
		}
		raw, err := os.ReadFile(s.paths.ConfigLocalFile)
		if err != nil || string(raw) != localBefore {
			t.Error("rules-too-large 被拒却改动了本机覆盖")
		}
	})
}

// TestFilterReloadOverSocket 断 filter.reload 只认严格 true：先重读在盘名单，
// reload:false 不重读、不计数。
func TestFilterReloadOverSocket(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) {
		writeBaseConfigWithRules(t, o.Paths.ConfigBaseFile, "")
		writeServerFile(t, o.Paths.ConfigLocalFile, "filter:\n  rules: |\n    一号\n    二号\n")
		o.Bootstrap = nil
	})
	if got := s.StatusPayload().Get("filter").Get("rules").Num; got != 2 {
		t.Fatalf("夹具前提：启动应载入 2 条规则，得到 %v", got)
	}
	client, _ := dialGateway(t, s, WSPath, "a2V5LWFwcA==", originURL(s))
	client.sendText(t, helloText(1, "ops"))
	client.nextEnvelope(t, "session.snapshot")

	writeServerFile(t, s.paths.ConfigLocalFile, "filter:\n  rules: |\n    三号\n")
	client.sendText(t, `{"v":1,"seq":2,"ts":2,"source":"gateway","type":"config.apply",`+
		`"payload":{"patch":{"filter":{"reload":true}}}}`)
	waitFor(t, func() bool {
		return s.StatusPayload().Get("filter").Get("rules").Num == 1 &&
			s.Hub().Counters().FilterReloaded == 1
	})
	if got := s.StatusPayload().Get("filter").Get("detail").Str; got != "已载入 1 条规则" {
		t.Errorf("重读后 detail = %q", got)
	}

	writeServerFile(t, s.paths.ConfigLocalFile, "filter:\n  rules: |\n    四号\n    五号\n")
	client.sendText(t, `{"v":1,"seq":3,"ts":3,"source":"gateway","type":"config.apply",`+
		`"payload":{"patch":{"filter":{"reload":false}}}}`)
	waitFor(t, func() bool { return s.Hub().Counters().ConfigApplied == 2 })
	if got := s.StatusPayload().Get("filter").Get("rules").Num; got != 1 {
		t.Errorf("reload:false 却重读了名单：rules = %v", got)
	}
	if got := s.Hub().Counters().FilterReloaded; got != 1 {
		t.Errorf("reload:false 计了 filterReloaded = %v", got)
	}

	client.sendText(t, `{"v":1,"seq":4,"ts":4,"source":"gateway","type":"config.apply",`+
		`"payload":{"patch":{"filter":{"reload":true}}}}`)
	waitFor(t, func() bool {
		return s.StatusPayload().Get("filter").Get("rules").Num == 2 &&
			s.Hub().Counters().FilterReloaded == 2
	})
}

// TestFilterReloadRejectsBadDiskKeepsOldState 断重读失败整帧拒：旧生效值与旧名单都不动。
func TestFilterReloadRejectsBadDiskKeepsOldState(t *testing.T) {
	t.Run("缺模板", func(t *testing.T) {
		s := startTestServer(t, nil, nil)
		result := inboundAPI{s: s}.ApplyConfig(contract.ObjectValue(contract.ObjectOf(
			"filter", contract.ObjectOf("reload", true),
		)))
		if result == nil || result.Get("ok").Bool {
			t.Fatalf("模板缺失应整帧拒：%v", result)
		}
		if issues := result.Get("issues"); issues.Kind != contract.KindArray || len(issues.Arr) == 0 {
			t.Errorf("拒因应带 issues：%s", contract.Encode(result))
		}
		filter := s.StatusPayload().Get("filter")
		if filter.Get("exists").Bool || filter.Get("rules").Num != 0 {
			t.Errorf("被拒后旧名单被改动：%s", contract.Encode(filter))
		}
	})
	t.Run("坏 YAML 与字段非法", func(t *testing.T) {
		s := startTestServer(t, nil, func(o *Options) {
			writeBaseConfigWithRules(t, o.Paths.ConfigBaseFile, "")
			writeServerFile(t, o.Paths.ConfigLocalFile,
				"feed:\n  maxItems: 4\nfilter:\n  rules: |\n    一号\n    二号\n")
			o.Bootstrap = nil
		})
		api := inboundAPI{s: s}
		if got := s.Effective().MaxItems; got != 4 {
			t.Fatalf("夹具前提：maxItems 应为 4，得到 %v", got)
		}
		bad := "filter: [oops\n"
		writeServerFile(t, s.paths.ConfigLocalFile, bad)
		result := api.ApplyConfig(contract.ObjectValue(contract.ObjectOf(
			"feed", contract.ObjectOf("maxItems", 5),
			"filter", contract.ObjectOf("reload", true),
		)))
		if result == nil || result.Get("ok").Bool {
			t.Fatalf("坏 YAML 重读应整帧拒：%v", result)
		}
		if issues := result.Get("issues"); issues.Kind != contract.KindArray || len(issues.Arr) == 0 {
			t.Errorf("拒因应带 issues：%s", contract.Encode(result))
		}
		if got := s.Effective().MaxItems; got != 4 {
			t.Errorf("重读被拒却改了生效值：maxItems = %v", got)
		}
		if got := s.StatusPayload().Get("filter").Get("rules").Num; got != 2 {
			t.Errorf("重读被拒却改了旧名单：rules = %v", got)
		}
		writeServerFile(t, s.paths.ConfigLocalFile,
			"feed:\n  maxItems: 999\nfilter:\n  rules: |\n    三号\n")
		result = api.ApplyConfig(contract.ObjectValue(contract.ObjectOf(
			"feed", contract.ObjectOf("maxItems", 5),
			"filter", contract.ObjectOf("reload", true),
		)))
		if result == nil || result.Get("ok").Bool {
			t.Fatalf("合出字段非法应整帧拒：%v", result)
		}
		if !strings.Contains(contract.Encode(result), "feed.maxItems") {
			t.Errorf("拒因应带字段级 issue：%s", contract.Encode(result))
		}
		if got := s.Effective().MaxItems; got != 4 {
			t.Errorf("字段非法重读却改了生效值：maxItems = %v", got)
		}
		if got := s.StatusPayload().Get("filter").Get("rules").Num; got != 2 {
			t.Errorf("字段非法重读却改了旧名单：rules = %v", got)
		}
	})
}

// TestPinLegWiredToHubCandidates 断 inboundAPI.Pin 这条腿真的接在 hub 的候选集合上：
// 未知编号结构化拒绝，桩源推出提问类候选后按 hub 的编号给成功帧。
func TestPinLegWiredToHubCandidates(t *testing.T) {
	sched := &manualScheduler{}
	s := startTestServer(t, nil, func(o *Options) { o.Scheduler = sched; o.AutoStart = ptrBool(true) })
	api := inboundAPI{s: s}

	unknown := api.Pin("no-such-ref")
	if unknown == nil || unknown.Get("ok").Bool {
		t.Fatalf("未知候选应结构化拒绝，得到 %v", unknown)
	}
	if got := unknown.Get("reason").Str; !strings.Contains(got, "未知候选编号") {
		t.Errorf("拒因 = %q", got)
	}
	if got := unknown.Keys(); len(got) != 2 || got[0] != "ok" || got[1] != "reason" {
		t.Errorf("拒绝载荷键序不符：%v", got)
	}

	ref := ""
	for round := 0; round < 80 && ref == ""; round++ {
		if sched.tick() == 0 {
			break
		}
		ids := s.Hub().CandidateIDs()
		if len(ids) > 0 {
			ref = ids[0]
		}
	}
	if ref == "" {
		t.Fatal("驱动桩源 80 拍仍未产生提问类候选，翻牌成功腿没被验到")
	}
	pinned := api.Pin(ref)
	if pinned == nil || !pinned.Get("ok").Bool {
		t.Fatalf("Pin(%q) 未成功：%v", ref, pinned)
	}
	envelope := pinned.Get("envelope").Obj
	if envelope == nil {
		t.Fatalf("成功帧缺 envelope 段：%v", pinned.Keys())
	}
	if got := envelope.Get("type").Str; got != "pin.ask" {
		t.Errorf("type = %q，应为 pin.ask", got)
	}
	if got := envelope.Get("payload").Get("refId").Str; got != ref {
		t.Errorf("refId = %q，应为 %q", got, ref)
	}
	// 计数在 hub 的 action.pin 分支（这里直调 api 只验装配），换一条走真帧的腿验计数
	if got := s.Hub().Counters().PinsApplied; got != 0 {
		t.Errorf("直调 api.Pin 不应动 pinsApplied，得到 %v", got)
	}
}

// TestConfigWritesSerializeThemeAndStorage 并发打 theme.save 与 storage.save：
// 两者都是「读盘 → 改 YAML → 校验 → 原子写 → 更新内存」整段，没串行就会互相冲掉对方刚写的键，
// 且双方都回 ok:true。锁序纪律要求终态两个键都在盘、rev 与配置状态都对齐。
func TestConfigWritesSerializeThemeAndStorage(t *testing.T) {
	s := startTestServer(t, nil, nil)
	writeThemeBase(t, s)
	api := inboundAPI{s: s}
	backup := filepath.Join(s.paths.ConfigDir, "config.local.bak")
	const rounds = 30
	for round := 1; round <= rounds; round++ {
		_ = os.Remove(s.paths.ConfigLocalFile)
		_ = os.Remove(backup)
		start := make(chan struct{})
		var themeRes, storageRes *contract.Object
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			themeRes = api.SaveTheme(contract.ObjectValue(contract.ObjectOf("template", "classic", "style", "ink")))
		}()
		go func() {
			defer wg.Done()
			<-start
			storageRes = api.SaveStorage(contract.ObjectValue(contract.ObjectOf("enabled", true)))
		}()
		close(start)
		wg.Wait()
		if themeRes == nil || !themeRes.Get("ok").Bool {
			t.Fatalf("第 %d 轮 theme.save 失败：%s", round, contract.Encode(themeRes))
		}
		if storageRes == nil || !storageRes.Get("ok").Bool {
			t.Fatalf("第 %d 轮 storage.save 失败：%s", round, contract.Encode(storageRes))
		}
		doc := readYAMLObject(t, s.paths.ConfigLocalFile)
		if !doc.Has("theme") {
			t.Fatalf("第 %d 轮 theme 键被 storage.save 冲掉（ok:true 的丢更新）：%s", round, contract.Encode(doc))
		}
		if !doc.Get("persist").Get("enabled").Bool {
			t.Fatalf("第 %d 轮 persist.enabled 被 theme.save 冲掉（ok:true 的丢更新）：%s", round, contract.Encode(doc))
		}
	}
	if got := api.ThemeState().Get("rev").Num; got != float64(rounds) {
		t.Errorf("并发保存后主题 rev = %v，应为 %d", got, rounds)
	}
	if st := api.StorageState(); !st.Get("enabled").Bool {
		t.Errorf("并发保存后 storage 配置目标 = %v，应为 true：%s", st.Get("enabled"), contract.Encode(st))
	}
}

// manualScheduler 让桩源的定时回调由测试同步驱动（节拍与断言不抢跑）。
type manualScheduler struct {
	mu      sync.Mutex
	next    int
	pending map[int]func()
}

func (m *manualScheduler) SetTimeout(fn func(), ms float64) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.next++
	if m.pending == nil {
		m.pending = map[int]func(){}
	}
	m.pending[m.next] = fn
	return m.next
}

func (m *manualScheduler) ClearTimeout(handle int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.pending, handle)
}

// tick 跑掉当前全部待办并返回跑了几个（按登记序，即时间线步骤序；回调可能再排新的，由外层循环继续推）。
// 不能直接 range map：Go 的随机遍历会让 metric.live started 落在部分 chat 之后，把候选表清空（假红）。
func (m *manualScheduler) tick() int {
	m.mu.Lock()
	handles := make([]int, 0, len(m.pending))
	for h := range m.pending {
		handles = append(handles, h)
	}
	sort.Ints(handles)
	fns := make([]func(), 0, len(handles))
	for _, h := range handles {
		fns = append(fns, m.pending[h])
	}
	m.pending = map[int]func(){}
	m.mu.Unlock()
	for _, fn := range fns {
		fn()
	}
	return len(fns)
}

/* =============================== 辅助 =============================== */

func mustDial(t *testing.T, s *Server, key string) *wsClient {
	t.Helper()
	client, _ := dialGateway(t, s, WSPath, key, "")
	return client
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Error("等待条件超时")
}

// noFrameYet 断言探测窗内服务端一个字节都没发（握手后不该有出站帧）。
func noFrameYet(t *testing.T, c *wsClient) {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	buf := make([]byte, 1)
	n, err := c.conn.Read(buf)
	if n > 0 {
		t.Fatalf("未 hello 就收到出站数据：%q", buf[:n])
	}
	if ne, ok := err.(net.Error); ok && ne.Timeout() {
		return
	}
	t.Fatalf("握手后连接被服务端断开：%v", err)
}

// drainUntilEnd 读到对端结束为止（先跳过仍在缓冲里的 ping 帧）。
func drainUntilEnd(t *testing.T, c *wsClient) bool {
	t.Helper()
	deadline := time.Now().Add(1500 * time.Millisecond)
	for time.Now().Before(deadline) {
		_ = c.conn.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
		if _, err := c.br.ReadString('\n'); err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				continue
			}
			return true
		}
	}
	return false
}

// soleClientAlive 读「在册唯一连接」的存活位（线上键与 hub 摘要同源，不另开测试接缝）。
func soleClientAlive(s *Server) bool {
	sums := s.Hub().ClientSummaries()
	return len(sums) == 1 && sums[0].Get("alive").Bool
}

func keysOf(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func head(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

/* ==================== 首挂载通道选择（DEC-96 E4） ==================== */

// TestFirstAttachHonorsConfiguredChannel 钉住「在盘配置选通道」这条接线落到首次挂载。
//
// 起因（2026-12-25 现网实测）：Start 原先直接 attach `registry.Current()`，而注册表的初值是
// stub、`source.active` 只在 restartSource 里被读过一次。后果与协议缺陷长得一模一样：三项配置
// 全绿、界面报「链接成功」（那是桩链路的成功），观众可见层一条真弹幕都收不到。
// 用 enhancer 而不是 open 做靶：只有这一枚会连带证明工厂注入了真实现（UnofficialEnhancer），
// 且它在未 ack 风险时**不出网**（下面第三条断言就是这条纪律），因此用例本身是 hermetic 的。
func TestFirstAttachHonorsConfiguredChannel(t *testing.T) {
	build := func(active string) *Server {
		t.Helper()
		source := contract.NewObject()
		if active != "" {
			source.Set("active", contract.Str(active))
		}
		boot := runtimecfg.Bootstrap{
			State:  runtimecfg.StateReady,
			Config: contract.ObjectOf("source", contract.ObjectValue(source)),
		}
		return startTestServer(t, nil, func(o *Options) {
			o.Bootstrap = &boot
			o.AutoStart = ptrBool(true)
		})
	}

	s := build("enhancer")
	if got := s.registry.Kind(); got != "enhancer" {
		t.Fatalf("首挂载通道 = %q, 期望按配置取 enhancer", got)
	}
	src := s.StatusPayload().Get("source")
	if got := src.Get("implementation").StringOr(""); got != "UnofficialEnhancer" {
		t.Fatalf("首挂载实现 = %q, 期望注入的 UnofficialEnhancer（占位源说明工厂没接上）", got)
	}
	link := src.Get("link")
	if got := link.Get("state").StringOr(""); got != "unconfigured" ||
		link.Get("reasonCode").StringOr("") != "enhancer-disabled" {
		t.Fatalf("未 ack 风险时不该建连，实际状态 = %s/%s",
			link.Get("state").StringOr(""), link.Get("reasonCode").StringOr(""))
	}

	// 对照臂：配置没给 active 时仍按出厂默认起桩源（本用例断的是「读配置」，不是「一律 enhancer」）。
	if got := build("").registry.Kind(); got != "stub" {
		t.Fatalf("未配置时的通道 = %q, 期望出厂默认 stub", got)
	}
}

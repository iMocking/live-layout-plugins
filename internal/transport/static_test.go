// 静态派发面（内嵌前端产物）的入口判据（docs/design/single-binary-tray.md §3.1 / §8 P0）。
package transport

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/webfs"
)

const injectedPage = `<html><head><script>window.__LH_GATEWAY__="ws://127.0.0.1:5310/ws";</script>` +
	`</head><body>页面正文</body></html>`

func mapFile(body string) *fstest.MapFile { return &fstest.MapFile{Data: []byte(body)} }

// staticBundle 是一对合成产物树（真产物属于本机落盘面，断言只能跑在入库面上）。
// 两棵树的 assets/ 里刻意各放一枚不同名的 hash 件，跨树命中要能分辨。
func staticBundle() *webfs.Bundle {
	live := fstest.MapFS{
		"index.html":         mapFile(injectedPage),
		"probe.html":         mapFile(`probe <script>window.__LH_GATEWAY__="ws://127.0.0.1:5310/ws";</script>`),
		"plain.html":         mapFile(`<html>没有注入位</html>`),
		"assets/live-aa.js":  mapFile(`export const live = 1`),
		"assets/live-bb.css": mapFile(`:root{--live:red}`),
	}
	console := fstest.MapFS{
		"index.html":           mapFile(injectedPage),
		"assets/console-cc.js": mapFile(`export const box = 2`),
	}
	return webfs.New(live, console)
}

func getStatic(t *testing.T, s *Server, url string, peer string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, url, nil)
	if peer == "" {
		peer = contract.LoopbackHost
	}
	req.RemoteAddr = peer + ":54321"
	s.handleHTTP(rec, req)
	return rec
}

// TestStaticAbsentKeepsDispatchFace 是「四枚既有入口逐字节不变」的那道锁：
// bundle 为 nil 时静态路径仍走 404，且 404 正文不出现 static 键、横幅不出现入口行。
func TestStaticAbsentKeepsDispatchFace(t *testing.T) {
	s := startTestServer(t, nil, nil)
	if s.bundle != nil {
		t.Fatal("默认注入面不该带 bundle")
	}
	for _, url := range []string{"/live", "/live/", "/console/", "/assets/live-aa.js", "/live/probe.html"} {
		rec := getStatic(t, s, url, contract.LoopbackHost)
		if rec.Code != http.StatusNotFound {
			t.Errorf("无 bundle 时 %s 应 404，实得 %d", url, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "static") {
			t.Errorf("无 bundle 的 404 正文出现了 static 键：%s", rec.Body.String())
		}
	}
	banner := getStatic(t, s, "/", contract.LoopbackHost).Body.String()
	if strings.Contains(banner, "live:") || strings.Contains(banner, "console:") {
		t.Errorf("无 bundle 的横幅列出了不存在的入口：%q", banner)
	}
	// 无 bundle 时 KnownPaths() 不变（契约件对账面）。
	if got := strings.Join(KnownPaths(), ","); !strings.Contains(got, "/ws (websocket)") {
		t.Errorf("KnownPaths() 变了：%s", got)
	}
}

func TestStaticServesPagesWithRewrittenGateway(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.Bundle = staticBundle() })
	ws := s.wsURL() // 实际绑定地址（端口由 freePort 取，构建期的 5310 必须被换掉）
	if ws == "" {
		t.Fatal("wsURL 为空，改写断言会成恒真")
	}
	cases := []struct {
		url  string
		want string // 正文里必须出现的片段
	}{
		{"/live", "页面正文"},
		{"/live/", "页面正文"},
		{"/live/index.html", "页面正文"},
		{"/live/probe.html", "probe "},
		{"/console", "页面正文"},
		{"/console/", "页面正文"},
	}
	for _, c := range cases {
		rec := getStatic(t, s, c.url, contract.LoopbackHost)
		if rec.Code != http.StatusOK {
			t.Errorf("GET %s = %d，应 200（body=%q）", c.url, rec.Code, rec.Body.String())
			continue
		}
		body := rec.Body.String()
		if !strings.Contains(body, c.want) {
			t.Errorf("GET %s 正文缺片段 %q：%q", c.url, c.want, body)
		}
		if !strings.Contains(body, ws) || strings.Contains(body, "5310") {
			t.Errorf("GET %s 的注入位没跟到实际绑定 %q：%q", c.url, ws, body)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
			t.Errorf("GET %s 的 Content-Type = %q", c.url, ct)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Errorf("GET %s 的 Cache-Control = %q（端口会漂，缓存旧页面即连错地址）", c.url, cc)
		}
	}
	// 缺注入位的页面照常发，不因为改不动就藏起来。
	rec := getStatic(t, s, "/live/plain.html", contract.LoopbackHost)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "没有注入位") {
		t.Errorf("无注入位页面应原样发：%d %q", rec.Code, rec.Body.String())
	}
}

func TestStaticServesAssetsFromBothTrees(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.Bundle = staticBundle() })
	cases := []struct {
		url  string
		ext  string
		body string
	}{
		{"/assets/live-aa.js", "text/javascript", "export const live = 1"},
		{"/assets/live-bb.css", "text/css", "--live"},
		{"/assets/console-cc.js", "text/javascript", "export const box = 2"},
	}
	for _, c := range cases {
		rec := getStatic(t, s, c.url, contract.LoopbackHost)
		if rec.Code != http.StatusOK {
			t.Errorf("GET %s = %d", c.url, rec.Code)
			continue
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, c.ext) {
			t.Errorf("GET %s 的 Content-Type = %q，应以 %q 开头", c.url, ct, c.ext)
		}
		if !strings.Contains(rec.Body.String(), c.body) {
			t.Errorf("GET %s 正文 = %q", c.url, rec.Body.String())
		}
	}
	// 未命中 / 带路径段 / 空的资源名都落回 404，不去猜另一棵树的路径。
	for _, url := range []string{"/assets", "/assets/", "/assets/nope.js", "/assets/../index.html",
		"/assets/live-aa.js/x", "/live/assets/live-aa.js"} {
		rec := getStatic(t, s, url, contract.LoopbackHost)
		if url == "/live/assets/live-aa.js" {
			// 页面面按文件取，这条能命中 live 树里的同名件——不是跨树猜测。
			if rec.Code != http.StatusOK {
				t.Errorf("GET %s = %d，应 200", url, rec.Code)
			}
			continue
		}
		if rec.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d，应 404：%q", url, rec.Code, rec.Body.String())
		}
	}
}

// TestStaticNoSPAFallback 锁住「未知段不回落到首页」：回落会把 404 变成一屏空白页。
func TestStaticNoSPAFallback(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.Bundle = staticBundle() })
	for _, url := range []string{"/live/hash/routed", "/console/unknown.js", "/liveprobe", "/live/index.html.bak"} {
		if rec := getStatic(t, s, url, contract.LoopbackHost); rec.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d，应 404（SPA 兜底漏进来了）", url, rec.Code)
		}
	}
}

// TestStaticNotFoundAdvertisesStaticFace：注入 bundle 后 404 才列出静态前缀，
// KnownPaths()（契约件对账面）不受影响。
func TestStaticNotFoundAdvertisesStaticFace(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.Bundle = staticBundle() })
	rec := getStatic(t, s, "/nope", contract.LoopbackHost)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("未知路径应 404，实得 %d", rec.Code)
	}
	var parsed struct {
		Error  string   `json:"error"`
		Known  []string `json:"known"`
		Static []string `json:"static"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("404 载荷不可解析：%q", rec.Body.String())
	}
	if parsed.Error != "not-found" {
		t.Errorf("error = %q", parsed.Error)
	}
	want := []string{"/" + webfs.KindLive + "/", "/" + webfs.KindConsole + "/", "/" + webfs.AssetsDir + "/"}
	if strings.Join(parsed.Static, ",") != strings.Join(want, ",") {
		t.Errorf("static = %v，应为 %v（与 StaticPrefixes() 同源）", parsed.Static, want)
	}
	if got := strings.Join(StaticPrefixes(), ","); got != strings.Join(want, ",") {
		t.Errorf("StaticPrefixes() = %q", got)
	}
	if len(parsed.Known) != len(KnownPaths()) {
		t.Errorf("known 项数被静态面改动了：%v", parsed.Known)
	}
	for _, p := range parsed.Known {
		if strings.HasPrefix(p, "/live") || strings.HasPrefix(p, "/console") {
			t.Errorf("KnownPaths() 里出现了静态前缀（契约件不同步）：%s", p)
		}
	}
}

// TestStaticRejectsNonLoopbackPeer：静态页与状态面同守环回（AC-A-23），不因新面开口子。
func TestStaticRejectsNonLoopbackPeer(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.Bundle = staticBundle() })
	for _, url := range []string{"/live/", "/console/", "/assets/live-aa.js"} {
		rec := getStatic(t, s, url, "10.20.30.40")
		if rec.Code != http.StatusForbidden {
			t.Errorf("非环回对端 GET %s = %d，应 403", url, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "页面正文") {
			t.Errorf("非环回对端读到了产物正文：%s", url)
		}
	}
}

// TestStaticNonGetRejected：静态面不新开放写方法。
func TestStaticNonGetRejected(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.Bundle = staticBundle() })
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/live/", strings.NewReader("{}"))
	req.RemoteAddr = contract.LoopbackHost + ":54321"
	s.handleHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST /live/ = %d，应 405", rec.Code)
	}
}

// TestStaticHeadCarriesContentLength：HEAD 由 net/http 丢正文，长度头必须已设，
// 否则浏览器看到的是空响应（vite 预取与探测走这条）。
func TestStaticHeadCarriesContentLength(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.Bundle = staticBundle() })
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodHead, "/assets/live-aa.js", nil)
	req.RemoteAddr = contract.LoopbackHost + ":54321"
	s.handleHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HEAD = %d", rec.Code)
	}
	body := rec.Body.String()
	if got := rec.Header().Get("Content-Length"); got != strconv.Itoa(len(body)) {
		t.Errorf("Content-Length = %q，正文实长 %d", got, len(body))
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Error("静态件缺 nosniff 头")
	}
}

// TestStaticBannerListsEntries：单文件双击后用户只能从横幅找到入口。
func TestStaticBannerListsEntries(t *testing.T) {
	s := startTestServer(t, nil, func(o *Options) { o.Bundle = staticBundle() })
	banner := getStatic(t, s, "/", contract.LoopbackHost).Body.String()
	origin := s.staticOrigin()
	if !strings.HasPrefix(origin, "http://") {
		t.Fatalf("staticOrigin = %q，应由 wsBase 换成 http 协议", origin)
	}
	for _, kind := range webfs.Kinds() {
		if !strings.Contains(banner, origin+"/"+kind+"/") {
			t.Errorf("横幅缺 %s 入口行：%q", kind, banner)
		}
	}
	if !strings.HasSuffix(banner, "\n") {
		t.Error("横幅尾换行没了（与既有正文形制不一致）")
	}
	// 端口轴同源：横幅里的地址与注入位里的地址必须同一枚端口。
	if !strings.Contains(banner, s.wsURL()) {
		t.Errorf("横幅的 ws 行与 wsURL 不同源：%q vs %q", banner, s.wsURL())
	}
}

// 内嵌前端产物面的 HTTP 派发（docs/design/single-binary-tray.md §3.1 形制 (a)）。
//
// 只有注入 `Options.Bundle` 的入口（`cmd/lh-app`）会走到这里；四枚既有入口 bundle 为 nil，
// `/` 的横幅、404 正文与 `KnownPaths()` 因此逐字节不变——静态面不改动已有派发面。
//
// 前缀剥离 + 两棵树共用一枚 `/assets` 是形制 (a) 的取舍：vite 侧的 `base` 一个字都不改，
// 代价是重名资源无法判定谁在应答，那条由构建侧的 basename 对账拦红（`scripts/build-go.mjs`）。
package transport

import (
	"net/http"
	"path"
	"strconv"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/webfs"
)

// StaticPrefixes 是静态面认得的 URL 前缀（404 正文的 static 键与横幅的入口行都取它，
// 免得两处各写一遍树名——那会变成第三份真相）。
func StaticPrefixes() []string {
	out := make([]string, 0, len(webfs.Kinds())+1)
	for _, kind := range webfs.Kinds() {
		out = append(out, "/"+kind+"/")
	}
	return append(out, "/"+webfs.AssetsDir+"/")
}

// wsURL 读当前绑定的 websocket 地址（`bound` 在 mu 下写，注入位改写与横幅都从这里取）。
func (s *Server) wsURL() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bound.WSUrl
}

// staticOrigin 是静态页面的同源 http 地址——由 `wsBase` 换协议得到，不在这里再拼一次端口：
// 端口会漂（`--loose-port`），拼出来的第二个真相迟早和实际绑定不符。
func (s *Server) staticOrigin() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.Replace(s.wsBase, "ws://", "http://", 1)
}

// serveStatic 把 URL 映射到内嵌产物；返回 false 表示静态面不管这条路径（交回调用方出 404）。
//
// 不给 SPA 兜底：未知段回落到 index.html 会把 404 变成一屏「看起来正常」的空白页。
func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request, url string) bool {
	if s.bundle == nil {
		return false
	}
	if name, hit := strings.CutPrefix(url, "/"+webfs.AssetsDir+"/"); hit {
		if name == "" {
			return false
		}
		asset, ok := s.bundle.Asset(name)
		if !ok {
			s.log.Debug("transport.static", "内嵌资源未命中", logging.Fields("path", url))
			return false
		}
		s.writeStatic(w, asset.Body, webfs.ContentType(asset.Ext))
		return true
	}
	for _, kind := range webfs.Kinds() {
		if url != "/"+kind && !strings.HasPrefix(url, "/"+kind+"/") {
			continue
		}
		page, ok, err := s.bundle.Page(kind, url)
		if err != nil {
			s.log.Warn("transport.static", "内嵌产物树不可读",
				logging.Fields("kind", kind, "path", url, "detail", err.Error()))
			return false
		}
		if !ok {
			return false
		}
		body := page.Body
		ext := path.Ext(page.FilePath)
		if ext == ".html" {
			// 注入位按实际绑定地址改写：构建期只有默认端口，`--port` / `--loose-port` 会漂（§3.3）。
			if rewritten, hit := webfs.RewriteGateway(body, s.wsURL()); hit {
				body = rewritten
			} else {
				s.log.Warn("transport.static", "页面缺网关注入位，按原样发",
					logging.Fields("file", page.FilePath))
			}
		}
		s.writeStatic(w, body, webfs.ContentType(ext))
		return true
	}
	return false
}

// writeStatic 发内嵌产物。`Cache-Control` 一律 `no-store`：端口会漂，缓存下来的旧 index.html
// 带着上一枚绑定地址，表现是「页面在、连不上」——省一次本机内存读不值得换这类缺陷。
func (s *Server) writeStatic(w http.ResponseWriter, body []byte, contentType string) {
	head := w.Header()
	head.Set("Content-Type", contentType)
	head.Set("Content-Length", strconv.Itoa(len(body)))
	head.Set("Cache-Control", "no-store")
	head.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

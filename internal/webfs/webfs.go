// Package webfs 是发行件内嵌前端产物的唯一读取面（docs/design/single-binary-tray.md §3.1 形制 (a)）。
//
// 两棵产物树由 `node scripts/build-go.mjs` 在 `go build` 之前从 `dist/live` / `dist/console` 拷进
// `internal/webfs/pack/`（整目录 gitignore，落盘件的主人始终是 vite）。本包只读，不写。
//
// 为什么解析逻辑挂在 `fs.FS` 上而不是直接读 embed：embed 的形制锁（§8 P0 的红证）要能在**合成树**上
// 逐条断，而合成树属于入库面；真产物属于本机落盘面，换一台没跑过前端构建的机器就不在。
package webfs

import (
	"bytes"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"strconv"
	"strings"
)

//go:embed all:pack
var packFS embed.FS

// PackDir 是暂存面相对仓库根的位置（构建脚本与 .gitignore 用它对表）。
const PackDir = "internal/webfs/pack"

// 两棵内嵌树的键名，同时也是 URL 前缀（`/live/`、`/console/`）。
const (
	KindLive    = "live"
	KindConsole = "console"
)

// PlaceholderSentinel 是合成占位页里的标记串。带它 = 这棵树不是真产物，
// Validate 判错，`cmd/lh-app` 因此不可能静默发布一枚「没有页面的 exe」。
const PlaceholderSentinel = "LH_WEBFS_PLACEHOLDER"

// AssetsDir 是两棵树共用的资源目录名（vite 的 assetsDir 缺省值）。
const AssetsDir = "assets"

// ErrTreeMissing 是某棵树压根没被内嵌（pack/<kind> 不存在）。
var ErrTreeMissing = errors.New("前端产物树未内嵌")

// Kinds 是本包认得的两枚键（顺序就是 `/assets` 的查找顺序：先 live 再 console）。
func Kinds() []string { return []string{KindLive, KindConsole} }

// Page 是一个已解析的 HTML 页面。
type Page struct {
	Kind     string
	FilePath string
	Body     []byte
}

// Asset 是一个已解析的资源文件。
type Asset struct {
	Kind     string
	FilePath string
	Body     []byte
	Ext      string
}

// Bundle 是一对可读的产物树。
type Bundle struct {
	trees map[string]fs.FS
}

// FromEmbed 取内嵌的那一对树。任何一棵取不到都返回错误（而不是给一枚半可用的 Bundle）：
// 半可用会让 `/live/` 能开、`/console/` 全 404，而那是最难从现象倒推的发布缺陷。
func FromEmbed() (*Bundle, error) {
	trees := map[string]fs.FS{}
	for _, kind := range Kinds() {
		sub, err := fs.Sub(packFS, path.Join("pack", kind))
		if err != nil {
			return nil, fmt.Errorf("%s：%w（%s）", kind, ErrTreeMissing, err)
		}
		if _, err := fs.Stat(sub, "."); err != nil {
			return nil, fmt.Errorf("%s：%w（pack/%s 目录不在，先跑 npm run build）", kind, ErrTreeMissing, kind)
		}
		trees[kind] = sub
	}
	return &Bundle{trees: trees}, nil
}

// New 用现成的两棵树装配（测试入口；键名与 FromEmbed 一致）。
func New(live, console fs.FS) *Bundle {
	return &Bundle{trees: map[string]fs.FS{KindLive: live, KindConsole: console}}
}

// Tree 返回某棵树的 fs.FS（未知键名给 nil）。
func (b *Bundle) Tree(kind string) fs.FS {
	if b == nil {
		return nil
	}
	return b.trees[kind]
}

// read 在两棵树里按键名取文件；不存在返回 ok=false 而不是错误。
func (b *Bundle) read(kind, name string) ([]byte, bool, error) {
	tree, ok := b.trees[kind]
	if !ok {
		return nil, false, fmt.Errorf("%s：%w", kind, ErrTreeMissing)
	}
	if !fs.ValidPath(name) {
		return nil, false, nil
	}
	body, err := fs.ReadFile(tree, name)
	if err != nil {
		return nil, false, nil
	}
	return body, true, nil
}

// Page 按 URL 路径取页面：`/live`、`/live/`、`/live/probe.html`、`/console/`。
//
// 目录→`index.html` 的补全只做**精确**这一层（不给 SPA 兜底）：console 走 hash 路由，
// 真出现「未知段回落到 index.html」会把 404 变成一屏看起来正常的空白页。
// 前缀判定要求 `/live` 之后是边界（串尾或 `/`）：否则调用方一次路由写错就能让 `/liveprobe`
// 取到 live 的 index.html——那是「页面在、内容不对」这一类最难倒推的发布缺陷。
func (b *Bundle) Page(kind, urlPath string) (*Page, bool, error) {
	if b == nil {
		return nil, false, fmt.Errorf("%s：%w（Bundle 未装配）", kind, ErrTreeMissing)
	}
	prefix := "/" + kind
	if urlPath != prefix && !strings.HasPrefix(urlPath, prefix+"/") {
		return nil, false, nil
	}
	if _, has := b.trees[kind]; !has {
		return nil, false, fmt.Errorf("%s：%w", kind, ErrTreeMissing)
	}
	rest := strings.Trim(urlPath[len(prefix):], "/")
	name := rest
	if name == "" {
		name = "index.html"
	}
	if !fs.ValidPath(name) {
		return nil, false, nil
	}
	body, ok, err := b.read(kind, name)
	if err != nil || !ok {
		return nil, ok, err
	}
	return &Page{Kind: kind, FilePath: path.Join(kind, name), Body: body}, true, nil
}

// Asset 按 basename 取 `/assets/<name>`：先查 live 再查 console。
//
// 两棵树共用一枚 `/assets` URL 命名空间是形制 (a) 的代价（§3.1 代价 ①），重名由构建侧
// 的 basename 对账拦红（scripts/build-go.mjs 的 assetCollisions），所以这里**首个命中即返回**
// 是安全的；名字里带路径段一律不认（那等于允许跨树猜路径）。
func (b *Bundle) Asset(name string) (*Asset, bool) {
	if b == nil {
		return nil, false
	}
	if name == "" || strings.ContainsAny(name, `/\`) || !fs.ValidPath(path.Join(AssetsDir, name)) {
		return nil, false
	}
	for _, kind := range Kinds() {
		body, ok, err := b.read(kind, path.Join(AssetsDir, name))
		if err != nil {
			continue
		}
		if ok {
			return &Asset{Kind: kind, FilePath: path.Join(kind, AssetsDir, name), Body: body,
				Ext: strings.ToLower(path.Ext(name))}, true
		}
	}
	return nil, false
}

// Validate 断「两棵树都是真产物」：每棵都要有 index.html，且正文不含占位标记。
// nil Bundle 视为「未内嵌」——静态面缺席时发行件不能启动，而不是启动成一枚空白页的 exe。
func (b *Bundle) Validate() error {
	if b == nil {
		return fmt.Errorf("%w（Bundle 未装配）", ErrTreeMissing)
	}
	for _, kind := range Kinds() {
		body, ok, err := b.read(kind, "index.html")
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("%s：%w（pack/%s/index.html 不在）", kind, ErrTreeMissing, kind)
		}
		if strings.Contains(string(body), PlaceholderSentinel) {
			return fmt.Errorf("%s：内嵌的是占位页（构建脚本在缺 dist 产物时的合成态）；"+
				"先跑 npm run build:live && npm run build:console 再重编本入口", kind)
		}
	}
	return nil
}

// GatewayGlobal 是注入位的全局名（与 `packages/stage/src/vite/gateway-inject.ts` 的
// `GATEWAY_GLOBAL` 同值；四处字面漂移由 internal/transport 的那条对账臂咬住）。
const GatewayGlobal = "__LH_GATEWAY__"

// RewriteGateway 把 HTML 里的 `window.__LH_GATEWAY__="<…>";` 换成实际绑定地址（出现几处换几处）。
//
// 为什么在发的时候改而不是在构建期烤进去：构建期只有默认端口，而 `--port` / `--loose-port`
// 会漂（§3.3）。不改写的话，页面连的还是 5310，用户看到的是一屏「网关没起」。
// 值走 JSON 字符串转义（引号/反斜杠），URL 由调用方给，本函数不拼端口也不补路径。
// 逐处替换而不是只换第一处：JS 按赋值顺序执行，若同一页里出现两次赋值而只改了前面那处，
// 生效的是后面那枚过期地址——「改了但没生效」比「没改」更难查。
func RewriteGateway(body []byte, wsURL string) ([]byte, bool) {
	marker := []byte("window." + GatewayGlobal + "=")
	replacement := append(append([]byte{}, marker...), strconv.Quote(wsURL)...)
	replacement = append(replacement, ';')
	out := make([]byte, 0, len(body))
	at, hits := 0, 0
	for {
		i := bytes.Index(body[at:], marker)
		if i < 0 {
			break
		}
		i += at
		end := bytes.IndexByte(body[i+len(marker):], ';')
		if end < 0 {
			break
		}
		out = append(out, body[at:i]...)
		out = append(out, replacement...)
		at = i + len(marker) + end + 1
		hits++
	}
	if hits == 0 {
		return body, false
	}
	return append(out, body[at:]...), true
}

// ContentType 是资源扩展名到 MIME 的映射（静态面唯一持有者）。
//
// `.js` 必须是 text/javascript：浏览器按 `<script type="module">` 的 MIME 嗅探拒绝执行
// `application/javascript` 之外的形制，写错就是「页面框架在、行为全无」的静默缺陷。
func ContentType(ext string) string {
	switch ext {
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json", ".map":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".woff2":
		return "font/woff2"
	case ".png":
		return "image/png"
	default:
		return "application/octet-stream"
	}
}

// KindStat 是单棵树的读数。
type KindStat struct {
	Kind        string
	Files       int
	Assets      int
	HasIndex    bool
	Placeholder bool
}

// Status 走一遍两棵树给出读数（`fs.WalkDir`，不解析内容以外的语义）。
func (b *Bundle) Status() []KindStat {
	if b == nil {
		return nil
	}
	out := make([]KindStat, 0, len(b.trees))
	for _, kind := range Kinds() {
		tree, has := b.trees[kind]
		if !has {
			out = append(out, KindStat{Kind: kind})
			continue
		}
		stat := KindStat{Kind: kind}
		_ = fs.WalkDir(tree, ".", func(p string, d fs.DirEntry, err error) error {
			if err != nil || d == nil || d.IsDir() {
				return nil
			}
			stat.Files++
			if strings.HasPrefix(p, AssetsDir+"/") {
				stat.Assets++
			}
			if p == "index.html" {
				stat.HasIndex = true
				if body, err := fs.ReadFile(tree, p); err == nil &&
					strings.Contains(string(body), PlaceholderSentinel) {
					stat.Placeholder = true
				}
			}
			return nil
		})
		out = append(out, stat)
	}
	return out
}

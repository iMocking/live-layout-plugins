// 内嵌前端产物面的解析判据（docs/design/single-binary-tray.md §3.1 形制 (a) / §8 P0）。
//
// 这些断言全部跑在 `fstest.MapFS` 合成树上，而不是 `dist/live` 的真产物：真产物属于本机落盘面，
// 换一台没跑过前端构建的机器就不在（§8 的那条红证因此必须是「合成树上的行为」）。
package webfs

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

func mapFile(body string) *fstest.MapFile {
	return &fstest.MapFile{Data: []byte(body)}
}

// trees 是一对干净的两棵合成树：live 独有 probe，两棵的 assets/ 里有一枚同名件（重名对在真产物
// 里由构建侧拦红，这里要的是「运行时查到的那一枚确定是谁」的行为锁）。
func trees() (live, console fstest.MapFS) {
	live = fstest.MapFS{
		"index.html":      mapFile("<html>live 首页</html>"),
		"probe.html":      mapFile("<html>probe</html>"),
		"assets/app.css":  mapFile(":root{--x:red}"),
		"assets/app.JS":   mapFile("1"),
		"assets/only.js":  mapFile("live"),
		"nested/deep.txt": mapFile("不被 URL 面认"),
	}
	console = fstest.MapFS{
		"index.html":       mapFile("<html>console 首页</html>"),
		"assets/app.css":   mapFile(":root{--x:blue}"),
		"assets/cbox.js":   mapFile("console"),
		"assets/app-23.js": mapFile("带数字的常规 hash 名，不该被任何形制闸当凭据"),
	}
	return live, console
}

func TestPageResolution(t *testing.T) {
	live, console := trees()
	b := New(live, console)
	cases := []struct {
		kind string
		url  string
		want string // "" 表示应未命中
	}{
		{KindLive, "/live", "live/index.html"},
		{KindLive, "/live/", "live/index.html"},
		{KindLive, "/live/probe.html", "live/probe.html"},
		{KindLive, "/live/nope.html", ""},
		{KindLive, "/liveprobe", ""}, // 前缀后必须是边界
		{KindLive, "/live/../index.html", ""},
		{KindLive, "/live/nested", ""}, // 只有根补 index.html，子目录不补
		{KindConsole, "/console", "console/index.html"},
		{KindConsole, "/console/", "console/index.html"},
		{KindConsole, "/console/index.html", "console/index.html"},
		{KindConsole, "/console/probe.html", ""},
	}
	for _, c := range cases {
		page, ok, err := b.Page(c.kind, c.url)
		if err != nil {
			t.Errorf("Page(%s,%s) 报错：%v", c.kind, c.url, err)
			continue
		}
		if c.want == "" {
			if ok {
				t.Errorf("Page(%s,%s) 应未命中，实得 %s", c.kind, c.url, page.FilePath)
			}
			continue
		}
		if !ok {
			t.Errorf("Page(%s,%s) 应命中 %s，实为未命中", c.kind, c.url, c.want)
			continue
		}
		if page.FilePath != c.want {
			t.Errorf("Page(%s,%s) 命中 %s，应为 %s", c.kind, c.url, page.FilePath, c.want)
		}
		if page.Kind != c.kind {
			t.Errorf("Page(%s,%s) 的 Kind = %q", c.kind, c.url, page.Kind)
		}
	}
}

// TestPageNoSPAFallback 是「未知段回落 index.html」这条捷径的反证：真发生的话 404 会变成一屏空白页。
func TestPageNoSPAFallback(t *testing.T) {
	live, console := trees()
	b := New(live, console)
	page, ok, err := b.Page(KindLive, "/live/hash/routed/deep")
	if err != nil {
		t.Fatalf("未命中也该是 ok=false 而不是错误：%v", err)
	}
	if ok {
		t.Fatalf("未知段回落到首页了：%s", page.FilePath)
	}
	if _, indexOk, _ := b.Page(KindLive, "/live"); !indexOk {
		t.Fatal("对照臂失效：首页本身取不到，未命中就成了恒真断言")
	}
}

func TestPageUnknownKind(t *testing.T) {
	live, console := trees()
	_, ok, err := New(live, console).Page("stage", "/stage")
	if !errors.Is(err, ErrTreeMissing) {
		t.Errorf("未知键名应报 ErrTreeMissing，实得 ok=%v err=%v", ok, err)
	}
}

func TestAssetLookup(t *testing.T) {
	live, console := trees()
	b := New(live, console)

	// 重名对：查找顺序就是 Kinds() 的顺序（先 live），首个命中即返回。
	asset, ok := b.Asset("app.css")
	if !ok {
		t.Fatal("重名 assets/app.css 未命中")
	}
	if asset.Kind != KindLive || asset.FilePath != "live/assets/app.css" {
		t.Errorf("重名 assets/app.css 应归 live，实得 %+v", asset)
	}
	if string(asset.Body) != ":root{--x:red}" {
		t.Errorf("重名件取到了另一棵的字节：%s", asset.Body)
	}
	if got := Kinds()[0]; got != KindLive {
		t.Errorf("Kinds() 首位应是 %s（/assets 的查找顺序）", KindLive)
	}

	// 只在另一棵里：回落 console，且 FilePath 带树的键名。
	if asset, ok := b.Asset("cbox.js"); !ok || asset.Kind != KindConsole ||
		asset.FilePath != "console/assets/cbox.js" {
		t.Errorf("console 独有件解析不符：ok=%v %+v", ok, asset)
	}

	// 扩展名统一小写（MIME 查表用）。
	if asset, ok := b.Asset("app.JS"); !ok || asset.Ext != ".js" ||
		!strings.HasPrefix(ContentType(asset.Ext), "text/javascript") {
		t.Errorf("大写扩展名件：ok=%v %+v", ok, asset)
	}

	for _, name := range []string{
		"", "app.css/", "nested/../app.css", `..\app.css`, "assets/app.css",
		"/assets/app.css", "deep/app.css",
	} {
		if _, ok := b.Asset(name); ok {
			t.Errorf("带路径段的资源名 %q 不该被认（那等于允许跨树猜路径）", name)
		}
	}
	for _, name := range []string{"missing.js", "index.html", "only.txt"} {
		if _, ok := b.Asset(name); ok {
			t.Errorf("资源名 %q 不该命中 assets/ 下的件", name)
		}
	}
}

func TestValidate(t *testing.T) {
	live, console := trees()
	if err := New(live, console).Validate(); err != nil {
		t.Errorf("两棵干净树应通过 Validate：%v", err)
	}

	// 任一棵是占位态都必须报错——这是「不可能静默发布一枚没有页面的 exe」的那道锁。
	phLive, phConsole := trees()
	phLive["index.html"] = mapFile("<p>" + PlaceholderSentinel + "</p>")
	err := New(phLive, phConsole).Validate()
	if err == nil || !strings.Contains(err.Error(), KindLive) ||
		!strings.Contains(err.Error(), "占位") {
		t.Errorf("live 占位态应报到含键名与「占位」成因：%v", err)
	}

	phLive2, phConsole2 := trees()
	phConsole2["index.html"] = mapFile("<!--" + PlaceholderSentinel + "-->")
	if err := New(phLive2, phConsole2).Validate(); err == nil ||
		!strings.Contains(err.Error(), KindConsole) {
		t.Errorf("console 占位态应报 console：%v", err)
	}

	// 缺 index.html 报 ErrTreeMissing（可被 errors.Is 判定，供上层分开说「没内嵌」与「是占位」）。
	bareLive, bareConsole := trees()
	delete(bareConsole, "index.html")
	if err := New(bareLive, bareConsole).Validate(); !errors.Is(err, ErrTreeMissing) {
		t.Errorf("缺 index.html 应报 ErrTreeMissing，实得 %v", err)
	}
}

func TestRewriteGateway(t *testing.T) {
	const injected = `<script>window.__LH_GATEWAY__="ws://127.0.0.1:5310/ws";</script><body>x</body>`
	out, ok := RewriteGateway([]byte(injected), "ws://127.0.0.1:5311/ws")
	if !ok {
		t.Fatal("注入位存在却没改写")
	}
	want := `<script>window.__LH_GATEWAY__="ws://127.0.0.1:5311/ws";</script><body>x</body>`
	if string(out) != want {
		t.Errorf("改写结果 =\n%s\n应为\n%s", out, want)
	}
	// 旧端口不能在正文里留残影（页面按最后一次赋值取值，残留即连错端口）。
	if strings.Contains(string(out), "5310") {
		t.Errorf("改写后正文仍含旧端口：%s", out)
	}

	// 两处赋值都要改：只改第一处会让第二枚过期地址生效。
	twice := injected + injected
	out, ok = RewriteGateway([]byte(twice), "ws://127.0.0.1:5312/ws")
	if !ok {
		t.Fatal("两处赋值应改写成功")
	}
	if n := strings.Count(string(out), "5312"); n != 2 {
		t.Errorf("两处赋值只改了 %d 处：%s", n, out)
	}
	if strings.Contains(string(out), "5310") {
		t.Errorf("两处赋值有残留：%s", out)
	}

	// 值里的引号与反斜杠走 JSON 转义，不破坏 JS 语法。
	out, ok = RewriteGateway([]byte(injected), `ws://x/a"b\c`)
	if !ok || !strings.Contains(string(out), `"ws://x/a\"b\\c"`) {
		t.Errorf("特殊字符未转义：ok=%v %s", ok, out)
	}

	// 无标记 / 有标记无终结符：都返回 (原样, false)，交调用方按未改写处理。
	plain := []byte("<html>无注入位</html>")
	if out, ok := RewriteGateway(plain, "ws://127.0.0.1:5310/ws"); ok || string(out) != string(plain) {
		t.Errorf("无标记时应原样返回，实得 ok=%v %s", ok, out)
	}
	broken := []byte(`window.__LH_GATEWAY__="ws://a/b"`)
	if out, ok := RewriteGateway(broken, "ws://c/d"); ok || string(out) != string(broken) {
		t.Errorf("缺分号时应原样返回，实得 ok=%v %s", ok, out)
	}

	// 重复改写幂等到最后一个地址。
	once, _ := RewriteGateway([]byte(injected), "ws://127.0.0.1:5313/ws")
	twiceOut, _ := RewriteGateway(once, "ws://127.0.0.1:5314/ws")
	if n := strings.Count(string(twiceOut), "__LH_GATEWAY__"); n != 1 {
		t.Errorf("改写把注入位复制了（出现 %d 次）：%s", n, twiceOut)
	}
	if !strings.Contains(string(twiceOut), "5314") || strings.Contains(string(twiceOut), "5313") {
		t.Errorf("二次改写没落到新地址：%s", twiceOut)
	}
}

func TestContentType(t *testing.T) {
	cases := map[string]string{
		".html":  "text/html; charset=utf-8",
		".js":    "text/javascript; charset=utf-8",
		".mjs":   "text/javascript; charset=utf-8",
		".css":   "text/css; charset=utf-8",
		".json":  "application/json; charset=utf-8",
		".map":   "application/json; charset=utf-8",
		".svg":   "image/svg+xml",
		".woff2": "font/woff2",
		".png":   "image/png",
		".woff":  "application/octet-stream",
		"":       "application/octet-stream",
		"html":   "application/octet-stream",
	}
	for ext, want := range cases {
		if got := ContentType(ext); got != want {
			t.Errorf("ContentType(%q) = %q，应为 %q", ext, got, want)
		}
	}
	// .js 的 MIME 形制单独锁：写成 application/javascript 时浏览器拒绝执行 module 脚本，
	// 表现是「页面框架在、行为全无」的静默缺陷（上面查表在 map 改值后仍会绿，这条不会）。
	if got := ContentType(".js"); !strings.HasPrefix(got, "text/javascript") {
		t.Errorf(".js 必须是 text/javascript，实得 %q", got)
	}
}

func TestStatus(t *testing.T) {
	live, console := trees()
	stats := New(live, console).Status()
	if len(stats) != len(Kinds()) {
		t.Fatalf("Status 每棵一行，实得 %d 行", len(stats))
	}
	byKind := map[string]KindStat{}
	for _, s := range stats {
		byKind[s.Kind] = s
	}
	if s := byKind[KindLive]; s.Files != len(live) || s.Assets != 3 || !s.HasIndex || s.Placeholder {
		t.Errorf("live 读数不符：%+v（源 %d 件，assets/ 下 3 件）", s, len(live))
	}
	if s := byKind[KindConsole]; s.Files != len(console) || s.Assets != 3 ||
		!s.HasIndex || s.Placeholder {
		t.Errorf("console 读数不符：%+v（源 %d 件，assets/ 下 3 件）", s, len(console))
	}

	live["index.html"] = mapFile("<p>" + PlaceholderSentinel + "</p>")
	if s := New(live, console).Status()[0]; s.Kind != KindLive || !s.Placeholder {
		t.Errorf("占位态要能从 Status 读出：%+v", s)
	}

	empty := New(fstest.MapFS{}, console)
	if s := empty.Status()[0]; s.Files != 0 || s.Assets != 0 || s.HasIndex || s.Placeholder {
		t.Errorf("空树读数应全零：%+v", s)
	}
}

func TestTreeAccessor(t *testing.T) {
	live, console := trees()
	b := New(live, console)
	if _, err := fs.Stat(b.Tree(KindConsole), "assets/cbox.js"); err != nil {
		t.Errorf("Tree(console) 取不到已知件：%v", err)
	}
	if b.Tree("stage") != nil {
		t.Error("未知键名应给 nil（上层据此判未内嵌）")
	}
	var nilBundle *Bundle
	if nilBundle.Tree(KindLive) != nil {
		t.Error("nil Bundle 不该给出树")
	}
	if _, ok, err := nilBundle.Page(KindLive, "/live"); ok || err == nil {
		t.Errorf("nil Bundle 的 Page 应报未内嵌：ok=%v err=%v", ok, err)
	}
	if _, ok := nilBundle.Asset("app.css"); ok {
		t.Error("nil Bundle 的 Asset 应未命中")
	}
	if err := nilBundle.Validate(); !errors.Is(err, ErrTreeMissing) {
		t.Errorf("nil Bundle 的 Validate 应报 ErrTreeMissing：%v", err)
	}
	if len(nilBundle.Status()) != 0 {
		t.Error("nil Bundle 的 Status 应为空")
	}
}

// TestEmbeddedPackFace 跑在真 `//go:embed` 面上：pack 目录是 gitignore 的暂存面，
// 所以这里只断「两种可能态都自洽」的不变量，而不是件数（件数在合成占位态下是 1）。
func TestEmbeddedPackFace(t *testing.T) {
	bundle, err := FromEmbed()
	if err != nil {
		t.Fatalf("FromEmbed 失败（先跑 node scripts/build-go.mjs --vet 填暂存面）：%v", err)
	}
	stats := bundle.Status()
	if len(stats) != 2 {
		t.Fatalf("内嵌面应有两棵树，实得 %d", len(stats))
	}
	placeholder := false
	for _, s := range stats {
		if !s.HasIndex {
			t.Errorf("%s 树没有 index.html：%+v", s.Kind, s)
		}
		if s.Placeholder {
			placeholder = true
		}
	}
	// 双向锁：占位标记在场 ⟺ Validate 判错。任一方向漏了都可能静默发出一枚没页面的 exe。
	if err := bundle.Validate(); (err == nil) == placeholder {
		t.Errorf("Validate 与占位读数不符：placeholder=%v err=%v", placeholder, err)
	}
	if !placeholder {
		if _, ok := bundle.Asset("nonexistent.js"); ok {
			t.Error("真产物态下不存在的资源名命中了")
		}
	}
}

// TestBuildScriptLiteralLock 锁住 Go 侧常量与构建脚本字面同源（docs/design/single-binary-tray.md §6）：
// 脚本合成的占位页标记一旦与 PlaceholderSentinel 漂移，Validate 就永远放行占位态。
func TestBuildScriptLiteralLock(t *testing.T) {
	root := filepath.Join("..", "..")
	sync, err := os.ReadFile(filepath.Join(root, "scripts", "build-go.mjs"))
	if err != nil {
		t.Fatalf("读 scripts/build-go.mjs 失败：%v", err)
	}
	if !strings.Contains(string(sync), `const PLACEHOLDER_SENTINEL = "`+PlaceholderSentinel+`"`) {
		t.Errorf("构建脚本里的占位标记与 Go 常量 %q 不同源", PlaceholderSentinel)
	}

	goLib, err := os.ReadFile(filepath.Join(root, "scripts", "lib", "go.mjs"))
	if err != nil {
		t.Fatalf("读 scripts/lib/go.mjs 失败：%v", err)
	}
	text := string(goLib)
	if !strings.Contains(text, `export const WEBFS_PACK_DIR = "`+PackDir+`"`) {
		t.Errorf("构建侧的暂存面落点与 Go 常量 %q 不同源（.gitignore 也按这条对表）", PackDir)
	}
	kinds := Kinds()
	for i, kind := range kinds {
		needle := `{ kind: "` + kind + `", from: "dist/` + kind + `" },`
		if !strings.Contains(text, needle) {
			t.Errorf("WEBFS_TREES 缺第 %d 棵 %q 的声明：%s", i+1, kind, needle)
		}
		// 暂存面按 pack/<kind> 落盘，键名与目录名必须一致，否则 embed 与解析各说各话。
		if _, err := os.Stat(filepath.Join(root, PackDir, kind)); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			t.Errorf("探测 %s/%s 失败：%v", PackDir, kind, err)
		}
	}
	if len(kinds) != 2 {
		t.Errorf("Kinds() 现读 %d 枚，与两棵树的设定不符", len(kinds))
	}
}

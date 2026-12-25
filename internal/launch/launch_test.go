// internal/launch 的对账与纯函数判据。
//
// 向量从 contract/gateway-v1.json 的 launchers 族现读（§6.2 / §6.3）：同一批 rejections /
// acceptVectors / serveArgs / ledger / fingerprint 向量，TS 侧曾由 test/contract-pack.test.mjs
// 跑过；switch-3 退出 TS 运行期后由本文件承接（§9.6 项 1）。
package launch

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// consoleDefault / gatewayDefault 取自唯一常量点 internal/contract（本文件不写端口字面量）。
var (
	consoleDefault = strconv.Itoa(contract.DefaultConsolePort)
	gatewayDefault = strconv.Itoa(contract.DefaultGatewayPort)
)

type launchPack struct {
	Launchers struct {
		Names        []string `json:"names"`
		BuildTargets []string `json:"buildTargets"`
		OutputDir    string   `json:"outputDir"`
		DevFlags     struct {
			Value        []string          `json:"value"`
			Bool         []string          `json:"bool"`
			PortAlias    map[string]string `json:"portAlias"`
			SourceValues []string          `json:"sourceValues"`
			AppValues    []string          `json:"appValues"`
		} `json:"devFlags"`
		StopFlags  []string `json:"stopFlags"`
		Rejections []struct {
			Argv   []string `json:"argv"`
			Expect struct {
				Rejected        bool   `json:"rejected"`
				MessageIncludes string `json:"messageIncludes"`
			} `json:"expect"`
		} `json:"rejections"`
		AcceptVectors []struct {
			Argv   []string       `json:"argv"`
			Expect map[string]any `json:"expect"`
		} `json:"acceptVectors"`
		GatewayServeArgs struct {
			Empty    []string `json:"empty"`
			WithPort []string `json:"withPort"`
		} `json:"gatewayServeArgs"`
		ViteServeArgs []string `json:"viteServeArgs"`
		Ledger        struct {
			PathTemplate string   `json:"pathTemplate"`
			RelativePath string   `json:"relativePath"`
			TopKeys      []string `json:"topKeys"`
			ProcKeys     []string `json:"procKeys"`
			Kinds        []string `json:"kinds"`
		} `json:"ledger"`
		PidFingerprint struct {
			Gateway string `json:"gateway"`
			Overlay string `json:"overlay"`
			Console string `json:"console"`
		} `json:"pidFingerprint"`
		FingerprintNormalization struct {
			Vectors []struct {
				Command string `json:"command"`
				Expect  bool   `json:"expect"`
			} `json:"vectors"`
		} `json:"fingerprintNormalization"`
		OverlayEntries []struct {
			Key     string `json:"key"`
			File    string `json:"file"`
			App     string `json:"app"`
			URLPath string `json:"urlPath"`
		} `json:"overlayEntries"`
		EntryRoles []struct {
			Key  string `json:"key"`
			Role string `json:"role"`
		} `json:"entryRoles"`
		EntryCountFloor int `json:"entryCountFloor"`
	} `json:"launchers"`
}

func loadLaunchPack(t *testing.T) *launchPack {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if err != nil {
		t.Fatalf("读不到契约件：%v（先跑 npm run gen）", err)
	}
	var p launchPack
	if err := json.Unmarshal(raw, &p); err != nil {
		t.Fatalf("契约件解码失败：%v", err)
	}
	return &p
}

func TestSplitArgsRejectionsFromPack(t *testing.T) {
	p := loadLaunchPack(t)
	if len(p.Launchers.Rejections) < 23 {
		t.Fatalf("rejections 只有 %d 条，DEC-86 扩到 23 条（含 --console-port 与有效默认端口撞值向量）", len(p.Launchers.Rejections))
	}
	for _, v := range p.Launchers.Rejections {
		_, err := SplitArgs(v.Argv)
		if err == nil {
			t.Errorf("argv %v 应被拒，却解析成功", v.Argv)
			continue
		}
		if !IsUsage(err) {
			t.Errorf("argv %v 的错误不是用法错误：%v", v.Argv, err)
		}
		if !strings.Contains(err.Error(), v.Expect.MessageIncludes) {
			t.Errorf("argv %v 的报错 %q 不含 %q", v.Argv, err.Error(), v.Expect.MessageIncludes)
		}
	}
}

func projectionOf(a *Args) map[string]any {
	out := map[string]any{
		"devPort": nil, "gatewayPort": nil, "consolePort": nil, "source": nil, "only": nil,
		"noGateway": a.NoGateway, "help": a.Help,
	}
	if a.DevPort != nil {
		out["devPort"] = float64(*a.DevPort)
	}
	if a.GatewayPort != nil {
		out["gatewayPort"] = float64(*a.GatewayPort)
	}
	if a.ConsolePort != nil {
		out["consolePort"] = float64(*a.ConsolePort)
	}
	if a.Source != nil {
		out["source"] = *a.Source
	}
	if a.Only != nil {
		out["only"] = *a.Only
	}
	return out
}

func TestSplitArgsAcceptVectorsFromPack(t *testing.T) {
	p := loadLaunchPack(t)
	if len(p.Launchers.AcceptVectors) == 0 {
		t.Fatal("acceptVectors 空——这一臂没有可判读数")
	}
	for _, v := range p.Launchers.AcceptVectors {
		got, err := SplitArgs(v.Argv)
		if err != nil {
			t.Errorf("argv %v 应被接受，却报错：%v", v.Argv, err)
			continue
		}
		if !reflect.DeepEqual(projectionOf(got), v.Expect) {
			t.Errorf("argv %v 投影 = %v，件内 %v", v.Argv, projectionOf(got), v.Expect)
		}
	}
	// 别名必须出现在用法面（§9.7 项 i）
	if !strings.Contains(strings.Join(usageLinesForTest(), "\n"), "--port") ||
		!strings.Contains(usageFlagList(), "--port") {
		t.Error("用法面没有 --port 别名")
	}
}

func usageLinesForTest() []string { return []string{usageFlagList()} }

func TestDevFlagTablesMatchPack(t *testing.T) {
	p := loadLaunchPack(t)
	if !reflect.DeepEqual(ValueFlags, p.Launchers.DevFlags.Value) {
		t.Errorf("ValueFlags = %v，件内 %v", ValueFlags, p.Launchers.DevFlags.Value)
	}
	if !reflect.DeepEqual(BoolFlags, p.Launchers.DevFlags.Bool) {
		t.Errorf("BoolFlags = %v，件内 %v", BoolFlags, p.Launchers.DevFlags.Bool)
	}
	if !reflect.DeepEqual(PortAlias, p.Launchers.DevFlags.PortAlias) {
		t.Errorf("PortAlias = %v，件内 %v", PortAlias, p.Launchers.DevFlags.PortAlias)
	}
	// `--only` 的取值集：件里那份由生成器从 scripts/lib/dev.mjs 的 APP_KINDS 现算，这里比 Go 侧同名表
	if !reflect.DeepEqual(AppKinds, p.Launchers.DevFlags.AppValues) {
		t.Errorf("AppKinds = %v，件内 %v", AppKinds, p.Launchers.DevFlags.AppValues)
	}
	for _, app := range p.Launchers.DevFlags.AppValues {
		if _, err := SplitArgs([]string{"--only", app}); err != nil {
			t.Errorf("--only %s 应被接受：%v", app, err)
		}
		// StartsApp 的真值表：未给 --only 时两端都起，给了只起那一枚
		if !StartsApp(nil, app) || !StartsApp(strPtr(app), app) {
			t.Errorf("StartsApp 在 app=%s 上判错（nil / 同值都必须起）", app)
		}
		for _, other := range AppKinds {
			if other != app && StartsApp(strPtr(app), other) {
				t.Errorf("--only %s 下 %s 不该参与启动", app, other)
			}
		}
	}
	if _, err := SplitArgs([]string{"--only", "nope"}); err == nil {
		t.Error("--only nope 应被拒")
	}
	// 被排除那一端的端口旗标必须拒（静默收下等于「以为换了端口」）
	if _, err := SplitArgs([]string{"--only", "live", "--console-port", "5199"}); err == nil {
		t.Error("--only live --console-port 应被拒")
	}
	// 未起的那端不再占端口：撞它的默认值不算撞；起着的两枚同值照拒
	if _, err := SplitArgs([]string{"--only", "live", "--gateway-port", consoleDefault}); err != nil {
		t.Errorf("--only live 时网关可以用 console 的默认端口（%s）：%v", consoleDefault, err)
	}
	if _, err := SplitArgs([]string{"--only", "live", "--dev-port", gatewayDefault}); err == nil {
		t.Errorf("--only live 下 dev 与网关同值（%s）应被拒", gatewayDefault)
	}
	// 合法取值不在本包另写一份：SplitArgs 读的是 contract.SourceKinds
	for _, s := range p.Launchers.DevFlags.SourceValues {
		if _, err := SplitArgs([]string{"--source", s}); err != nil {
			t.Errorf("--source %s 应被接受：%v", s, err)
		}
	}
	if _, err := SplitArgs([]string{"--source", "nope"}); err == nil {
		t.Error("--source nope 应被拒")
	}
}

func TestGatewayAndViteServeArgsFromPack(t *testing.T) {
	p := loadLaunchPack(t)
	if got := GatewayServeArgs(nil, nil); !reflect.DeepEqual(got, p.Launchers.GatewayServeArgs.Empty) {
		t.Errorf("GatewayServeArgs(nil,nil) = %v，件内 %v", got, p.Launchers.GatewayServeArgs.Empty)
	}
	if len(p.Launchers.GatewayServeArgs.WithPort) < 3 {
		t.Fatal("gatewayServeArgs.withPort 形制变了")
	}
	port, err := strconv.Atoi(p.Launchers.GatewayServeArgs.WithPort[2])
	if err != nil {
		t.Fatalf("withPort 第三格不是端口：%v", err)
	}
	if got := GatewayServeArgs(&port, nil); !reflect.DeepEqual(got, p.Launchers.GatewayServeArgs.WithPort) {
		t.Errorf("GatewayServeArgs(&port,nil) = %v，件内 %v", got, p.Launchers.GatewayServeArgs.WithPort)
	}
	// 带 source 时尾部追加 --source
	if got := GatewayServeArgs(nil, strPtr("stub")); !reflect.DeepEqual(got, []string{"--serve", "--source", "stub"}) {
		t.Errorf("GatewayServeArgs(nil,&stub) = %v", got)
	}

	v := p.Launchers.ViteServeArgs
	if len(v) != 5 {
		t.Fatalf("viteServeArgs 形制变了：%v", v)
	}
	vPort, err := strconv.Atoi(v[3])
	if err != nil {
		t.Fatalf("viteServeArgs[3] 不是端口：%v", err)
	}
	if got := ViteServeArgs(v[1], vPort); !reflect.DeepEqual(got, v) {
		t.Errorf("ViteServeArgs = %v，件内 %v", got, v)
	}
	for _, a := range ViteServeArgs("127.0.0.1", 5174) {
		if strings.Contains(a, "apps") || strings.Contains(a, "overlay") {
			t.Errorf("ViteServeArgs 里出现了项目路径段 %q（root 由 cwd 决定）", a)
		}
	}
}

func strPtr(s string) *string { return &s }

func TestLedgerShapeFromPack(t *testing.T) {
	p := loadLaunchPack(t)
	l := p.Launchers.Ledger
	if LedgerRelativePath != l.RelativePath {
		t.Errorf("LedgerRelativePath = %q，件内 %q", LedgerRelativePath, l.RelativePath)
	}
	tmp := "/tmp/probe"
	if got, want := DevStatePath(tmp), strings.Replace(l.PathTemplate, "{tmp}", tmp, 1); got != want {
		t.Errorf("DevStatePath(%q) = %q，件内模板算得 %q", tmp, got, want)
	}
	if !reflect.DeepEqual([]string{KindGateway, KindOverlay, KindConsole}, l.Kinds) {
		t.Errorf("账本 kind 取值 = %v，件内 %v", []string{KindGateway, KindOverlay, KindConsole}, l.Kinds)
	}
	// 账本键序：与 internal/proc 的写入形制比对（同字段名不同文件）在这里只锁路径与相对形制
	_ = l.TopKeys
	_ = l.ProcKeys
}

// 账本落在系统临时目录而不是仓库：工作区状态是评审面。
func TestDevStatePathOutsideRepo(t *testing.T) {
	tmp := t.TempDir()
	got := DevStatePath(tmp)
	want := strings.TrimRight(filepath.ToSlash(tmp), "/") + "/" + LedgerRelativePath
	if filepath.ToSlash(got) != want {
		t.Errorf("DevStatePath = %q，应为 %q", got, want)
	}
	if DevStatePath(tmp+string(os.PathSeparator)) != got {
		t.Error("尾部分隔符应被剥掉")
	}
	// 反空臂：不能退化成相对路径或空串
	if got == "" || got == LedgerRelativePath || strings.HasPrefix(got, "/live-layout-dev") {
		t.Errorf("DevStatePath 产出了非绝对形制：%q", got)
	}
	if !filepath.IsAbs(filepath.FromSlash(got)) {
		t.Errorf("DevStatePath 不是绝对路径：%q", got)
	}
}

func TestPidFingerprintAndNormalizationFromPack(t *testing.T) {
	p := loadLaunchPack(t)
	fp := p.Launchers.PidFingerprint
	if PidFingerprint(KindGateway) != fp.Gateway {
		t.Errorf("PidFingerprint(gateway) = %q，件内 %q", PidFingerprint(KindGateway), fp.Gateway)
	}
	if PidFingerprint(KindGateway) == "dist/gateway/main.js" {
		t.Error("网关指纹还是 TS 旧产物名")
	}
	if PidFingerprint(KindOverlay) != fp.Overlay {
		t.Errorf("PidFingerprint(overlay) = %q，件内 %q", PidFingerprint(KindOverlay), fp.Overlay)
	}
	if PidFingerprint(KindConsole) != fp.Console {
		t.Errorf("PidFingerprint(console) = %q，件内 %q", PidFingerprint(KindConsole), fp.Console)
	}
	if fp.Console != fp.Overlay {
		t.Errorf("两枚 vite 的指纹应同为 %q，件内 console=%q", fp.Overlay, fp.Console)
	}
	if PidFingerprint("别的") != fp.Overlay {
		t.Error("未知 kind 应落到 overlay 指纹")
	}
	if GatewayArtifact() != fp.Gateway {
		t.Errorf("GatewayArtifact() = %q 与网关指纹 %q 不同源", GatewayArtifact(), fp.Gateway)
	}
	if !strings.HasSuffix(fp.Gateway, "/"+p.Launchers.Names[0]) {
		t.Errorf("网关指纹 %q 不是产物名 %q", fp.Gateway, p.Launchers.Names[0])
	}
	if len(p.Launchers.FingerprintNormalization.Vectors) < 3 {
		t.Fatal("fingerprintNormalization.vectors 少于 3 条（缺 .exe / posix / 反例 任一轴）")
	}
	for _, v := range p.Launchers.FingerprintNormalization.Vectors {
		if got := CommandMatchesFingerprint(v.Command, PidFingerprint(KindGateway)); got != v.Expect {
			t.Errorf("CommandMatchesFingerprint(%q, gateway) = %v，件内 %v", v.Command, got, v.Expect)
		}
	}
	// 带 / 不带 .exe 同一枚产物命中同一指纹
	if !CommandMatchesFingerprint(`D:\repo\dist\gateway\lh-gateway.exe --serve --port 9`, PidFingerprint(KindGateway)) {
		t.Error("Windows 反斜杠路径 + .exe 未命中网关指纹")
	}
	if !CommandMatchesFingerprint(`/repo/dist/gateway/lh-gateway --serve`, PidFingerprint(KindGateway)) {
		t.Error("POSIX 路径未命中网关指纹")
	}
	if CommandMatchesFingerprint(`node /repo/dist/gateway/other.js`, PidFingerprint(KindGateway)) {
		t.Error("别的进程不应命中网关指纹")
	}
	// 匹配是包含（不是相等）：同名前缀的另一种产物也按指纹命中，这正是「包含」口径
	if !CommandMatchesFingerprint(`node /repo/dist/gateway/lh-gateway-helper.js`, PidFingerprint(KindGateway)) {
		t.Error("包含口径被改成了相等比较")
	}
	// 空命令行 / 空指纹一律不匹配
	if CommandMatchesFingerprint("", PidFingerprint(KindGateway)) || CommandMatchesFingerprint("x", "") {
		t.Error("空串应判不匹配")
	}
	if normalizeFingerprint("C:\\A\\lh-gateway.EXE") != "c:/a/lh-gateway" {
		t.Errorf("normalizeFingerprint = %q", normalizeFingerprint("C:\\A\\lh-gateway.EXE"))
	}
}

func TestOverlayEntriesFromViteConfigMatchPack(t *testing.T) {
	p := loadLaunchPack(t)
	live, err := os.ReadFile(filepath.Join("..", "..", "apps", "live", "vite.config.ts"))
	if err != nil {
		t.Fatalf("读不到 live vite.config.ts：%v", err)
	}
	console, err := os.ReadFile(filepath.Join("..", "..", "apps", "console", "vite.config.ts"))
	if err != nil {
		t.Fatalf("读不到 console vite.config.ts：%v", err)
	}
	routes, err := os.ReadFile(filepath.Join("..", "..", "apps", "console", "src", "routes.tsx"))
	if err != nil {
		t.Fatalf("读不到 console routes.tsx：%v", err)
	}
	entries, err := BuildEntries(string(live), string(console), string(routes))
	if err != nil {
		t.Fatalf("BuildEntries 报错：%v", err)
	}
	if len(entries) < p.Launchers.EntryCountFloor {
		t.Fatalf("入口表只有 %d 条，下限 %d", len(entries), p.Launchers.EntryCountFloor)
	}
	if len(entries) != len(p.Launchers.OverlayEntries) {
		t.Fatalf("入口表 %d 条，件内 %d 条", len(entries), len(p.Launchers.OverlayEntries))
	}
	for i, want := range p.Launchers.OverlayEntries {
		got := entries[i]
		if got.Key != want.Key || got.File != want.File || got.App != want.App || got.URLPath != want.URLPath {
			t.Errorf("入口[%d] = %+v，件内 %+v", i, got, want)
		}
	}
	urls := EntryURLs("127.0.0.1", 5173, 5174, entries)
	for i, u := range urls {
		want := p.Launchers.OverlayEntries[i]
		wantURL := "http://127.0.0.1:5173/" + want.URLPath
		if want.App == AppConsole {
			wantURL = "http://127.0.0.1:5174/" + want.URLPath
		}
		if u.URL != wantURL {
			t.Errorf("入口 URL = %q，应为 %q", u.URL, wantURL)
		}
		if strings.Contains(u.URL, "apps/") {
			t.Errorf("URL 里出现 apps/ 前缀：%q", u.URL)
		}
	}
}

func TestEntryRolesMatchPack(t *testing.T) {
	p := loadLaunchPack(t)
	raw, err := os.ReadFile(filepath.Join("..", "..", "cmd", "lh-dev", "main.go"))
	if err != nil {
		t.Fatalf("读不到 cmd/lh-dev/main.go：%v", err)
	}
	block := regexp.MustCompile(`(?s)var roleByKey = map\[string\]string\{(.*?)\n\}`).FindStringSubmatch(string(raw))
	if block == nil {
		t.Fatal("cmd/lh-dev/main.go 里找不到 roleByKey 映射块")
	}
	re := regexp.MustCompile(`"([a-z]+)":\s*"([^"]+)"`)
	got := map[string]string{}
	for _, m := range re.FindAllStringSubmatch(block[1], -1) {
		got[m[1]] = m[2]
	}
	if len(got) != len(p.Launchers.EntryRoles) {
		t.Fatalf("cmd/lh-dev 角色表 %d 条，件内 %d 条", len(got), len(p.Launchers.EntryRoles))
	}
	for _, want := range p.Launchers.EntryRoles {
		if got[want.Key] != want.Role {
			t.Errorf("角色[%s] = %q，件内 %q", want.Key, got[want.Key], want.Role)
		}
	}
}

func TestParseOverlayEntriesAntiThrows(t *testing.T) {
	cases := []string{
		"export default { build: { rollupOptions: { } } }",
		"input: { a: \"index.html\" }\ninput: { b: \"ops.html\" }\n",
		"export default { build: { rollupOptions: { input: { main: \"src/main.ts\" } } } }",
	}
	for i, text := range cases {
		if entries, err := ParseOverlayEntries(text); err == nil {
			t.Errorf("反控 %d 应报错，却返回 %v", i, entries)
		}
	}
}

func TestParseConsoleRoutesDropsDynamicSegments(t *testing.T) {
	fixture := `
{ path: "/preview", lazy: () => import("./pages/PreviewPage.tsx") },
{ path: "/", element: <ConsoleLayout /> },
{ path: "editor", loader: () => redirect("/editor/colors") },
{ path: "editor/:section", lazy: () => import("./pages/EditorPage.tsx") },
{ path: "ops", lazy: () => import("./pages/OpsPage.tsx") },
{ path: "*", Component: NotFoundPage },
`
	got, err := ParseConsoleRoutes(fixture)
	if err != nil {
		t.Fatalf("ParseConsoleRoutes 报错：%v", err)
	}
	// 与 JS 侧 parseConsoleRoutes 同一形制（test/dev-entrypoint.test.mjs 的同轴用例）：
	// 丢含 ":" 的动态段，留静态 editor（横幅行是给人照抄的地址，#/editor/:section 打开是 404 页）
	if len(got) != 3 || got[0] != "editor" || got[1] != "ops" || got[2] != "preview" {
		t.Fatalf("动态段过滤读数 = %v，应为 [editor ops preview]", got)
	}
	// 反证（谓词不恒真）：换成静态名后同一谓词必须把它收进来
	static := strings.Replace(fixture, "editor/:section", "editor-fixed", 1)
	again, err := ParseConsoleRoutes(static)
	if err != nil {
		t.Fatalf("ParseConsoleRoutes(静态夹具) 报错：%v", err)
	}
	if len(again) != 4 || !contains(again, "editor-fixed") {
		t.Errorf("夹具改静态名后仍得 %v——过滤位是恒丢，不是按形制丢", again)
	}
	// 现盘确实有动态段：否则上面两条只是夹具自证，过滤位在真源上无事可做
	raw, err := os.ReadFile(filepath.Join("..", "..", "apps", "console", "src", "routes.tsx"))
	if err != nil {
		t.Fatalf("读不到 console routes.tsx：%v", err)
	}
	if !strings.Contains(string(raw), `path: "editor/:section"`) {
		t.Error("现盘 routes.tsx 里没有 editor/:section 动态段——本用例该随之改写")
	}
	live, err := ParseConsoleRoutes(string(raw))
	if err != nil {
		t.Fatalf("ParseConsoleRoutes(现盘) 报错：%v", err)
	}
	for _, r := range live {
		if strings.Contains(r, ":") {
			t.Errorf("现盘入口清单混进动态段 %q——横幅照抄会开到 404 页", r)
		}
	}
}

func TestParseGatewayBannerVariants(t *testing.T) {
	banner := "gateway · 已启动（只绑环回，Ctrl-C 结束）\n" +
		"  ws:     ws://127.0.0.1:5175/ws\n" +
		"  status: http://127.0.0.1:5175/status\n" +
		"  logs:   http://127.0.0.1:5175/logs/export\n" +
		"  source: stub · 配置状态 ready\n"
	b := ParseGatewayBanner(banner)
	if b == nil || b.WS == nil || b.Status == nil || b.Logs == nil {
		t.Fatalf("横幅三格没提齐：%+v", b)
	}
	if *b.WS != "ws://127.0.0.1:5175/ws" || *b.Status != "http://127.0.0.1:5175/status" ||
		*b.Logs != "http://127.0.0.1:5175/logs/export" {
		t.Errorf("横幅格值不逐字：%q %q %q", *b.WS, *b.Status, *b.Logs)
	}
	// source 行带「· 配置状态 …」尾段，(\S+)[ \t]*$ 提不到（与 JS 侧同一形制，dev 也不消费 source 格）
	if b.Source != nil {
		t.Errorf("source 格带尾段时应为 nil（与 JS 同形制）：%q", *b.Source)
	}
	if one := ParseGatewayBanner("  ws: w\n  status: s\n  source: stub\n"); one == nil || one.Source == nil || *one.Source != "stub" {
		t.Errorf("单值 source 行提不到：%+v", one)
	}
	// CRLF 落地后仍提得到（Go 的 (?m)$ 不只认 \r）
	crlf := strings.ReplaceAll(banner, "\n", "\r\n")
	cb := ParseGatewayBanner(crlf)
	if cb == nil || cb.WS == nil || *cb.WS != *b.WS || *cb.Status != *b.Status {
		t.Errorf("CRLF 横幅提值不同：%+v", cb)
	}
	// 散文里的 `ws:` 不算横幅
	prose := "说明文档里写着 ws: 不在行首空白键位\n这里 status: 也不算\n"
	if ParseGatewayBanner(prose) != nil {
		t.Error("散文被当成了横幅")
	}
	// 只有 ws / status 都没有才算没横幅
	if ParseGatewayBanner("  logs:   http://x/logs/export\n") != nil {
		t.Error("只有 logs 格时应判无横幅（dev 要的是 ws 与 status）")
	}
	if ParseGatewayBanner("") != nil {
		t.Error("空文本应判无横幅")
	}
}

func TestOriginMismatchNoticeVariants(t *testing.T) {
	origins := []string{"http://127.0.0.1:5175", "http://127.0.0.1:5175/"}
	if n := OriginMismatchNotice("127.0.0.1", 5175, origins); n != nil {
		t.Errorf("在名单内的源不应出提示：%v", n)
	}
	// 真实形制：默认端口 dev 源不在白名单
	notIn := []string{"http://127.0.0.1:5175"}
	n := OriginMismatchNotice("127.0.0.1", 5199, notIn)
	if len(n) < 2 {
		t.Fatalf("名单外源的提示太短：%v", n)
	}
	joined := strings.Join(n, "\n")
	for _, needle := range []string{"http://127.0.0.1:5199", "帧级拒", "白名单", "http://127.0.0.1:5175"} {
		if !strings.Contains(joined, needle) {
			t.Errorf("提示缺 %q：%s", needle, joined)
		}
	}
	// 白名单读成空也必须出声，不得静默放行
	empty := OriginMismatchNotice("127.0.0.1", 5174, nil)
	if len(empty) == 0 || !strings.Contains(strings.Join(empty, "\n"), "空") {
		t.Errorf("空名单提示没有点名「空」：%v", empty)
	}
}

func TestOccupiedWithRoleVariants(t *testing.T) {
	wanted := []Role{
		{Port: 5174, Host: "127.0.0.1", Role: "Vite dev server"},
		{Port: 5175, Host: "127.0.0.1", Role: "网关 WS"},
	}
	probed := []Probe{
		{Port: 5174, Host: "127.0.0.1", Free: true},
		{Port: 5175, Host: "127.0.0.1", Free: false},
		{Port: 5175, Host: "::1", Free: false},
		{Port: 6000, Host: "127.0.0.1", Free: false},
	}
	got := OccupiedWithRole(wanted, probed)
	if len(got) != 2 {
		t.Fatalf("占用条数 = %d，应为 2（只含占用者，且同端口按端口去重）：%+v", len(got), got)
	}
	if got[0].Port != 5175 || got[0].Role != "网关 WS" {
		t.Errorf("占用[0] = %+v", got[0])
	}
	if got[1].Port != 6000 || got[1].Role != "未命名服务" {
		t.Errorf("表外端口应有兜底名而不是空角色：%+v", got[1])
	}
	for _, o := range got {
		if o.Role == "" {
			t.Errorf("占用播报出现空角色：%+v", o)
		}
	}
	if all := OccupiedWithRole(wanted, []Probe{{Port: 5174, Host: "127.0.0.1", Free: true}}); len(all) != 0 {
		t.Errorf("全空闲应回空表：%+v", all)
	}
}

func TestParsePort(t *testing.T) {
	for _, raw := range []string{"1", "5174", "65535"} {
		if _, err := ParsePort("--dev-port", raw); err != nil {
			t.Errorf("合法端口 %s 被拒：%v", raw, err)
		}
	}
	for _, raw := range []string{"0", "65536", "-1", "51.74", "abc", ""} {
		if _, err := ParsePort("--dev-port", raw); err == nil {
			t.Errorf("非法端口 %q 被接受", raw)
		}
	}
}

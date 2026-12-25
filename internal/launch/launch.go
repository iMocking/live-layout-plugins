// 一键启动 / 收尾的**纯函数面**（对应 scripts/lib/dev.mjs，规格 §9.3 的 13 枚导出）
//
// 分层纪律（§9.2 三条里的第二条）：本包只做「输入 → 判定 / 字符串」，**不起进程、不碰文件系统、
// 不占端口**——碰系统的那一面全在 `internal/proc`。这样 `go test ./internal/launch` 在任何机器、
// 任何端口状态下都能判，不会把环境项写成回归（旧 JS 侧把逻辑抽进 lib/dev.mjs 的同一理由）。
//
// 禁边（规格 §1.2）：本包不得 import `internal/hub` 与 `internal/transport`。dev 入口要的是
// 「转发与播报」，不是网关内部；一旦 import 它们，纯函数层的「跑得动」前提就没了。
// `internal/contract` 不在禁列——`--source` 的取值集只能取自那里的单源清单，不得在本包再写一份。
//
// 单一来源纪律（与 JS 侧同源）：
//   - 端口与主机：`internal/contract/ports.go`（本包**不出现端口字面量**，由 DEC-44 那条扩面机检锁住）；
//   - 入口清单：`apps/live/vite.config.ts` 与 `apps/console/vite.config.ts` 的
//     `build.rollupOptions.input` 表 × `apps/console/src/routes.tsx`（现读，不另写名单；DEC-86）；
//   - 网关地址串：子进程自己那行横幅（`cmd/lh-gateway` 的 ServeBanner 产物），本包只逐字搬运。
package launch

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// ValueFlags 是带值旗标（值必须在它后面一位）。
var ValueFlags = []string{"--port", "--dev-port", "--gateway-port", "--console-port", "--source", "--only"}

// BoolFlags 是本入口认的开关旗标；其余 `--*` 一律拒，不静默忽略（静默忽略正是旧缺陷的一半）。
var BoolFlags = []string{"--no-gateway", "--help", "-h"}

// PortAlias 是 `--port` → `--dev-port` 的别名表（§9.7 项 i：别名保留，但要出现在用法面上）。
var PortAlias = map[string]string{"--port": "--dev-port"}

// LedgerRelativePath 是账本在临时目录下的相对路径（dev 与 stop 共用，§9.6 项 4）。
const LedgerRelativePath = "live-layout-dev/state.json"

// 账本里 kind 的三枚合法取值。
const (
	KindGateway = "gateway"
	KindOverlay = "overlay"
	KindConsole = "console"
)

// 入口所属应用（DEC-86：两枚 vite 共用一套启动器）。
const (
	AppLive    = "live"
	AppConsole = "console"
)

// AppKinds 是 `--only` 的取值集，与 BuildEntries 写进 Entry.App 的那两枚同一把尺
// （npm 侧同名表在 scripts/lib/dev.mjs 的 APP_KINDS，两侧由契约件
// launchers.devFlags.appValues 对账；此处不另写第三份名单）。
var AppKinds = []string{AppLive, AppConsole}

// ErrUsage 标记「可执行报错」（对应 JS 的 DevUsageError）：调用方据此打用法并退 2，
// 而不是把任意异常当成参数问题。判定用 IsUsage（errors.Is），不比字符串。
var ErrUsage = errors.New("usage")

// UsageError 是带中文说明的用法错误，消息文本本身面向终端用户。
type UsageError struct{ Message string }

func (e *UsageError) Error() string { return e.Message }
func (e *UsageError) Unwrap() error { return ErrUsage }

// IsUsage 判定 err 是否为用法错误（含包装）。
func IsUsage(err error) bool { return errors.Is(err, ErrUsage) }

func usage(format string, args ...any) error {
	return &UsageError{Message: fmt.Sprintf(format, args...)}
}

// Args 是旗标解析结果（指针字段 = JS 的 undefined，未给）。
type Args struct {
	DevPort     *int
	GatewayPort *int
	ConsolePort *int
	Source      *string
	Only        *string
	NoGateway   bool
	Help        bool
}

// StartsApp 判定某枚 vite 是否参与本次启动（cmd 侧只问不判；JS 侧同名函数 startsApp）。
func StartsApp(only *string, app string) bool {
	return only == nil || *only == app
}

// Entry 是 vite input 表（或 console 路由表）里的一枚可抄入口。
// App 为 live|console；URLPath 是相对各 vite root 的路径（文件或 `#/route`）。
type Entry struct {
	Key     string
	File    string
	App     string
	URLPath string
}

// Addr 是入口 + 可直接抄的完整地址。
type Addr struct {
	Entry
	URL string
}

// Banner 是网关横幅里被逐字搬运的四格（ws 与 status 都提不到时整条为 nil）。
type Banner struct {
	WS     *string
	Status *string
	Logs   *string
	Source *string
}

// Role 是「这枚端口是给谁用的」——占用播报的角色侧输入。
type Role struct {
	Port int
	Host string
	Role string
}

// Probe 是端口探测结果。本包自定义输入形制而不是 import internal/proc，
// 为的是守住「纯函数层不碰系统」这条分层（§9.2 第二条）。
type Probe struct {
	Port int
	Host string
	Free bool
}

// Occupied 是「占用者 + 可念出的角色」，面上不得出现 undefined / 空角色。
type Occupied struct {
	Port int
	Host string
	Role string
}

// SplitArgs 解析 `npm run dev -- …` 转发过来的参数（对应 JS 的 splitArgs）。
//
// 四种必须响的输入：① 裸位置参数（旧缺陷是它被 vite 当成项目 root，换端口静默失败）；
// ② 未知旗标 / 带值旗标缺值；③ `--host`（dev 只按端口表绑环回，DEC-18）；
// ④ `--only <live|console>` 与被它排除的那枚端口旗标同时出现（那一端根本不起，收下等于静默忽略）。
func SplitArgs(argv []string) (*Args, error) {
	out := &Args{}
	for i := 0; i < len(argv); i++ {
		a := argv[i]
		if !strings.HasPrefix(a, "-") {
			return nil, usage("dev 不接受位置参数 %s（端口号会被 vite 当成项目 root，换端口请写 --dev-port <n>，见 docs/03 T-4.4）", jsonQuote(a))
		}
		if a == "--host" || strings.HasPrefix(a, "--host=") {
			return nil, usage("dev 不接受 --host：只按 LOOPBACK_HOST 绑环回（docs/02 DEC-18）；要换绑法请直接跑 dist/gateway/lh-gateway --serve --host <地址>")
		}
		if contains(BoolFlags, a) {
			if a == "--no-gateway" {
				out.NoGateway = true
			}
			if a == "--help" || a == "-h" {
				out.Help = true
			}
			continue
		}
		if !contains(ValueFlags, a) {
			return nil, usage("dev 不认识旗标 %s；可用：%s", a, usageFlagList())
		}
		if i+1 >= len(argv) || strings.HasPrefix(argv[i+1], "-") {
			return nil, usage("%s 缺值（%s 后面要跟一个值）", a, a)
		}
		value := argv[i+1]
		i++
		switch a {
		case "--port", "--dev-port":
			n, err := ParsePort(a, value)
			if err != nil {
				return nil, err
			}
			out.DevPort = &n
		case "--gateway-port":
			n, err := ParsePort(a, value)
			if err != nil {
				return nil, err
			}
			out.GatewayPort = &n
		case "--console-port":
			n, err := ParsePort(a, value)
			if err != nil {
				return nil, err
			}
			out.ConsolePort = &n
		case "--source":
			if !contract.ContainsAny(contract.SourceKinds, value) {
				return nil, usage("--source 只认 %s，实得 %s", strings.Join(contract.SourceKinds, " / "), jsonQuote(value))
			}
			v := value
			out.Source = &v
		case "--only":
			if !contains(AppKinds, value) {
				return nil, usage("--only 只认 %s，实得 %s", strings.Join(AppKinds, " / "), jsonQuote(value))
			}
			v := value
			out.Only = &v
		}
	}
	// 不起那一端 vite 时，它的端口旗标也不接受：静默收下等于让「以为换了端口」的人继续以为换了
	var excluded []string
	if out.Only != nil {
		if out.DevPort != nil && !StartsApp(out.Only, AppLive) {
			excluded = append(excluded, "--dev-port")
		}
		if out.ConsolePort != nil && !StartsApp(out.Only, AppConsole) {
			excluded = append(excluded, "--console-port")
		}
		if len(excluded) > 0 {
			return nil, usage("%s 不参与启动：--only %s 只起那一端 vite，换端口请直接去掉这枚旗标",
				strings.Join(excluded, " / "), *out.Only)
		}
	}
	type portArg struct {
		flag     string
		value    *int
		fallback int
	}
	// 默认端口也是生效端口：只给一枚显式旗标、另一枚走缺省时同样会撞端口（未起的那端不占端口）
	ports := []portArg{
		{"--dev-port", out.DevPort, contract.DefaultDevServerPort},
		{"--gateway-port", out.GatewayPort, contract.DefaultGatewayPort},
		{"--console-port", out.ConsolePort, contract.DefaultConsolePort},
	}
	kept := ports[:0]
	for _, p := range ports {
		switch p.flag {
		case "--dev-port":
			if StartsApp(out.Only, AppLive) {
				kept = append(kept, p)
			}
		case "--console-port":
			if StartsApp(out.Only, AppConsole) {
				kept = append(kept, p)
			}
		case "--gateway-port":
			if !out.NoGateway {
				kept = append(kept, p)
			}
		}
	}
	ports = kept
	for i := 0; i < len(ports); i++ {
		for j := i + 1; j < len(ports); j++ {
			// 默认端口也是生效端口：只给一枚显式旗标、另一枚走缺省时同样会撞端口
			valueA, valueB := ports[i].fallback, ports[j].fallback
			if ports[i].value != nil {
				valueA = *ports[i].value
			}
			if ports[j].value != nil {
				valueB = *ports[j].value
			}
			if valueA == valueB {
				return nil, usage("%s 与 %s 不能同值（%d）：%d 条进程要各占一枚端口",
					ports[i].flag, ports[j].flag, valueA, len(ports))
			}
		}
	}
	return out, nil
}

// usageFlagList 是「可用：…」那一串，从旗标表与取值单源拼出来（不另写清单，§9.7 项 i）。
func usageFlagList() string {
	alias := "（别名 --port）"
	if _, ok := PortAlias["--port"]; !ok {
		alias = ""
	}
	return "--dev-port" + alias + " <n> / --console-port <n> / --gateway-port <n> / --source <" +
		strings.Join(contract.SourceKinds, "|") + "> / --only <" + strings.Join(AppKinds, "|") +
		"> / --no-gateway / --help"
}

var portDigits = regexp.MustCompile(`^[0-9]+$`)

// ParsePort 校验端口取值：只认纯数字且在 1–65535 内（非法形制与越界是两个错因，文案不同）。
func ParsePort(flag, raw string) (int, error) {
	if !portDigits.MatchString(raw) {
		return 0, usage("%s 要的是纯数字端口，实得 %s", flag, jsonQuote(raw))
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0, usage("%s 要的是纯数字端口，实得 %s", flag, jsonQuote(raw))
	}
	if n < 1 || n > 65535 {
		return 0, usage("%s 越界：%d 不在 1–65535", flag, n)
	}
	return n, nil
}

// ---------------------------------------------------------------- 入口清单

var inputDecl = regexp.MustCompile(`(?m)^[ \t]*input:[ \t]*\{([^}]*)\}`)
var entryPair = regexp.MustCompile(`([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*:[ \t]*"([^"]+\.html)"`)
var routePath = regexp.MustCompile(`\bpath:[ \t]*"([^"]+)"`)

// ParseOverlayEntries 从 vite.config.ts 的文本里取 HTML 入口表。
//
// 只认**行首（可缩进）**的 `input: { … }` 声明、只认双引号字面量：注释里提到 input 不会被算成入口。
// 命中 0 条一律报错而不是返回空表——空清单会让横幅静默少一行，而那正是「用户照抄抄不到」的成因。
func ParseOverlayEntries(viteConfigText string) ([]Entry, error) {
	decls := inputDecl.FindAllStringSubmatch(viteConfigText, -1)
	if len(decls) != 1 {
		return nil, usage("vite.config.ts 应恰有一条行首 input 声明，实得 %d 条——0 条说明声明换了形制，提取谓词已过期", len(decls))
	}
	pairs := entryPair.FindAllStringSubmatch(decls[0][1], -1)
	if len(pairs) < 1 {
		return nil, usage("input 表里提取不到任何 .html 入口，横幅会一行地址都打不出来")
	}
	entries := make([]Entry, 0, len(pairs))
	for _, m := range pairs {
		entries = append(entries, Entry{Key: m[1], File: m[2]})
	}
	return entries, nil
}

// ParseConsoleRoutes 从 console 路由表（routes.tsx）里取页面路径：去掉 `/` 根与 `*` 404 与含 `:` 的
// 动态段（`#/editor/:section` 照抄打开是 404 页，静态的 `editor` 那条 loader 已接上默认分区），
// 去前导斜杠后排序作稳定顺序（与 JS 侧 parseConsoleRoutes 同一形制）。
func ParseConsoleRoutes(routesText string) ([]string, error) {
	seen := map[string]bool{}
	routes := []string{}
	for _, m := range routePath.FindAllStringSubmatch(routesText, -1) {
		p := m[1]
		if p == "/" || p == "*" {
			continue
		}
		p = strings.TrimLeft(p, "/")
		if p == "" || strings.Contains(p, ":") || seen[p] {
			continue
		}
		seen[p] = true
		routes = append(routes, p)
	}
	if len(routes) < 1 {
		return nil, usage("console 路由表里提取不到任何页面路径，第二枚 vite 的地址会静默少行")
	}
	sort.Strings(routes)
	return routes, nil
}

// BuildEntries 把两枚 vite 配置与 console 路由表拼成统一的入口表（DEC-86）：
// live 的 input 表保持声明序；console 的 SPA 单入口按路由展开成 `#/route` 三枚。
func BuildEntries(liveViteText, consoleViteText, consoleRoutesText string) ([]Entry, error) {
	live, err := ParseOverlayEntries(liveViteText)
	if err != nil {
		return nil, err
	}
	entries := make([]Entry, 0, len(live)+3)
	for _, e := range live {
		e.App = AppLive
		e.URLPath = e.File
		entries = append(entries, e)
	}
	console, err := ParseOverlayEntries(consoleViteText)
	if err != nil {
		return nil, err
	}
	if len(console) != 1 {
		return nil, usage("console vite.config.ts 应恰有一枚 HTML 入口（SPA 单页），实得 %d 枚", len(console))
	}
	routes, err := ParseConsoleRoutes(consoleRoutesText)
	if err != nil {
		return nil, err
	}
	for _, r := range routes {
		entries = append(entries, Entry{
			Key:     r,
			File:    console[0].File,
			App:     AppConsole,
			URLPath: "#/" + r,
		})
	}
	return entries, nil
}

func entryPath(e Entry) string {
	raw := e.URLPath
	if raw == "" {
		raw = e.File
	}
	if strings.HasPrefix(raw, "#") {
		return "/" + raw
	}
	return "/" + strings.TrimLeft(raw, "/")
}

// EntryURL 把一枚入口算成可抄地址（console 路由用 `/#/editor` 形制）。
func EntryURL(host string, port int, e Entry) string {
	return "http://" + host + ":" + strconv.Itoa(port) + entryPath(e)
}

// OverlayURLs 把入口表算成同一端口下的可抄地址（`file` / `urlPath` 前缀只加一次斜杠）。
func OverlayURLs(host string, port int, entries []Entry) []Addr {
	out := make([]Addr, 0, len(entries))
	for _, e := range entries {
		out = append(out, Addr{Entry: e, URL: EntryURL(host, port, e)})
	}
	return out
}

// EntryURLs 按 entry.App 选端口：live 用 devPort，console 用 consolePort（DEC-86 两枚 vite）。
func EntryURLs(host string, devPort, consolePort int, entries []Entry) []Addr {
	out := make([]Addr, 0, len(entries))
	for _, e := range entries {
		port := devPort
		if e.App == AppConsole {
			port = consolePort
		}
		out = append(out, Addr{Entry: e, URL: EntryURL(host, port, e)})
	}
	return out
}

// ---------------------------------------------------------------- 网关横幅

// ParseGatewayBanner 逐字取出子进程横幅里的 ws / status / logs / source 四格。
// 只认「行首空白 + 键 + 冒号 + 非空白值」的实形制（散文里出现 `ws:` 不会被当成横幅）。
//
// 换行轴：JS 的 `$` 在 `m` 模式下也认 `\r` 边界，Go 的 `(?m)$` 只认 `\n`。子进程自己写的是 `\n`，
// 但输出一旦经 CRLF 落地，Go 会静默提不到值——所以先剥 `\r`，让两侧在同一输入上同形。
func ParseGatewayBanner(text string) *Banner {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	grab := func(key string) *string {
		re := regexp.MustCompile(`(?m)^[ \t]+` + regexp.QuoteMeta(key) + `:[ \t]*(\S+)[ \t]*$`)
		m := re.FindStringSubmatch(text)
		if m == nil {
			return nil
		}
		v := m[1]
		return &v
	}
	out := &Banner{WS: grab("ws"), Status: grab("status"), Logs: grab("logs"), Source: grab("source")}
	if out.WS == nil && out.Status == nil {
		return nil
	}
	return out
}

// GatewayServeArgs 是网关子进程 argv（`--serve` 常驻是 DEC-43 之后的语义，dev 不指望它自己退）。
// 不给覆盖值时**只给 --serve**：塞 `--port undefined` 会把配置里的端口表读数顶掉。
func GatewayServeArgs(port *int, source *string) []string {
	out := []string{"--serve"}
	if port != nil {
		out = append(out, "--port", strconv.Itoa(*port))
	}
	if source != nil {
		out = append(out, "--source", *source)
	}
	return out
}

// ViteServeArgs 是 dev server 的 argv。root 由 cwd 决定，所以这里**不传位置参数**
// （把路径或端口塞在首位正是「端口被当成 root」的旧缺陷形制）。
func ViteServeArgs(host string, port int) []string {
	return []string{"--host", host, "--port", strconv.Itoa(port), "--strictPort"}
}

// ---------------------------------------------------------------- 来源白名单提示

// OriginMismatchNotice 点名换 dev 端口的**代价**：config.apply 的来源白名单只有环回默认源与
// 网关自托管源（现读 /status 的 transport.configOrigins），非名单源的合法补丁会被帧级拒
// （AC-A-54 三臂实测）。白名单从活进程读，这里不抄第二份；读成空也必须出声，不得静默放行。
func OriginMismatchNotice(host string, port int, configOrigins []string) []string {
	origin := "http://" + host + ":" + strconv.Itoa(port)
	for _, o := range configOrigins {
		if o == origin {
			return nil
		}
	}
	list := "空"
	if len(configOrigins) > 0 {
		list = strings.Join(configOrigins, " / ")
	}
	return []string{
		"⚠ 当前 dev 源 " + origin + " 不在网关的 config.apply 白名单里（现读 " + list + "）",
		"  后果：ops 页的合法补丁会被**帧级拒**（连接不断、计数进 configRejectedOrigin），不是保存失败于校验。",
		"  要么用默认端口起 dev，要么把该源按 docs/04 AC-A-54 的裁决加进 CONFIG_WRITE_ORIGINS 再跑。",
	}
}

// ---------------------------------------------------------------- 占用播报

// OccupiedWithRole 把探测结果 × 期望角色表配成「只含占用者且每行都带角色」。
// 这条配对之所以是函数：探测只回 `{port, host, free}`，角色是脚本侧语义；忘了配对，
// 面上就打出「端口 <n> 被占（undefined）」（本批实跑 `npm run stop` 第一次就撞上）。
// 表外的端口给兜底名而不是留空：播报里出现占位符会让人怀疑整段读数的可信度。
func OccupiedWithRole(wanted []Role, probed []Probe) []Occupied {
	out := []Occupied{}
	seen := map[int]bool{}
	for _, p := range probed {
		if p.Free || seen[p.Port] {
			continue
		}
		seen[p.Port] = true
		role := "未命名服务"
		for _, w := range wanted {
			if w.Port == p.Port {
				role = w.Role
				break
			}
		}
		out = append(out, Occupied{Port: p.Port, Host: p.Host, Role: role})
	}
	return out
}

// ---------------------------------------------------------------- 状态文件与指纹

// DevStatePath 是 dev 账本的绝对路径（对应 JS 的 devStatePath；tmpRoot 传空 = 用 os.TempDir()）。
//
// 落**系统临时目录**而不是仓库：工作区状态是评审面（别的会话在同一棵树上提交），
// 且账本里的 PID 对本机以外没有意义。单文件固定名 ⇒ 同一时刻只守一个 dev 实例；
// 多实例并发收尾会互相误杀。
//
// 跨 runner 互通的前提（§9.6 项 4）：Node 的 os.tmpdir() 与 Go 的 os.TempDir() 在 Windows 上
// 解析到同一目录，所以旧 dev 写的账本新 stop 仍读得到；会分叉的是**指纹**那一轴。
func DevStatePath(tmpRoot string) string {
	base := tmpRoot
	if base == "" {
		base = os.TempDir()
	}
	base = strings.TrimRight(base, `/\`)
	return base + "/" + LedgerRelativePath
}

// 网关产物的相对路径（**不带扩展名**）与 overlay 的指纹字面。
//
// 归属说清楚：产物目录与命名的唯一持有者是 `scripts/lib/go.mjs`，契约件的
// `launchers.outputDir` / `names` 是它的现读结果（§9.4）。这里之所以落字面而不是运行期读件：
// 指纹要写进 dev 账本，而账本形制不能依赖「契约件在不在、cwd 对不对」。代价是这块字面
// 成了 go.mjs 的抄本 ⇒ 由 §6.3 的 Go 对账臂锁住（`TestPackPidFingerprint`：Go 侧现算值必须
// 等于件内值），换名不改件就红，不会出现「两份表各说各话」。
const (
	gatewayArtifactRel = "dist/gateway/lh-gateway"
	overlayFingerprint = "vite"
	consoleFingerprint = "vite"
)

// GatewayArtifact 是网关产物的仓库相对路径（不含扩展名）。dev 入口用它拼出要 spawn 的那条二进制，
// 指纹用它取值——同一个名，两处必须同源（§9.6 项 1）。
func GatewayArtifact() string { return gatewayArtifactRel }

// PidFingerprint 是账本里的进程指纹：收尾前用它确认「这枚 PID 还是我起的那条」，防 PID 复用误杀。
//
// switch-2 换轴（§9.6 项 1）：网关那一枚从 TS 产物名改成 **Go 产物名**，且**不带扩展名**——
// Windows 实跑产物是 `lh-gateway.exe`、POSIX 上没有后缀，写死任一种都会让另一侧的复核失效，
// 所以扩展名交给 CommandMatchesFingerprint 的归一化轴吃掉。live / console 两枚 vite 共用 "vite"。
func PidFingerprint(kind string) string {
	if kind == KindGateway {
		return gatewayArtifactRel
	}
	if kind == KindConsole {
		return consoleFingerprint
	}
	return overlayFingerprint
}

// exeSuffix 只吃掉「段尾的 .exe」：后面必须跟空白或斜杠（或整串结束），
// 免得把 `vite.exe-loader` 这类含 exe 的词误剥。JS 侧同一规则（那边用前瞻，Go 的 RE2 没有前瞻）。
var exeSuffix = regexp.MustCompile(`\.exe([\s/]|$)`)

// normalizeFingerprint 归一命令行 / 指纹：反斜杠 → 正斜杠、转小写、剥段尾 `.exe`。
func normalizeFingerprint(s string) string {
	lowered := strings.ToLower(strings.ReplaceAll(s, "\\", "/"))
	return exeSuffix.ReplaceAllString(lowered, "$1")
}

// CommandMatchesFingerprint 判「这枚 PID 的命令行像不像我起的那条」。
//
// 归一是必需的而非锦上添花：Windows 的 Win3_Process.CommandLine 回反斜杠路径，账本里的指纹
// 是正斜杠字面；不归一，stop 会把自己刚起的网关读成「别人的进程」而拒绝收尾（本批实跑第一次
// 就撞上）。空命令行 / 空指纹一律判不匹配——宁可不动手，否则 stop 退化成按 PID 乱杀。
func CommandMatchesFingerprint(command, fingerprint string) bool {
	if command == "" || fingerprint == "" {
		return false
	}
	return strings.Contains(normalizeFingerprint(command), normalizeFingerprint(fingerprint))
}

// ---------------------------------------------------------------- 小工具

func contains(list []string, v string) bool { return contract.ContainsAny(list, v) }

func jsonQuote(v string) string {
	b, err := json.Marshal(v)
	if err != nil {
		return strconv.Quote(v)
	}
	return string(b)
}

// 环回绑定闸门（承接退役前的 apps/gateway/src/loopback.ts，T-1.2 / DEC-18 / DEC-26 / REQ-21 / REQ-30 / AC-A-23）
//
// 两道**本机准入**，同一口径的两个面：
//   - 地址面：EvaluateBind / StatusAllowed —— 谁能连上来（只允许环回）；
//   - 来源面：ConfigWriteOrigins / ConfigWriteAllowed —— 连上来之后，哪个页面来源允许写配置
//     （REQ-47 / AC-A-54，帧级判定，不在握手上打死连接）。
//
// 明确拒绝：`0.0.0.0`、`::`（全网卡）、任何局域网/公网地址，以及 `localhost` 这种「取决于 hosts
// 文件」的名字 —— 直播现场要的是可复现的绑定，不是 DNS 运气。
package transport

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// BindTarget 是绑定请求（host 允许是 `::1` / `[::1]` 两种形制，见 GatewayConfigOrigin 的注释）。
type BindTarget struct {
	Host string
	Port int
}

// BindDecision 是判定结果。失败时给「为什么不行 + 应该填什么」，永不抛
// （「未配置」与「配错了」都必须是可读状态，同 bootstrap 的不变量）。
type BindDecision struct {
	OK     bool
	Host   string
	Port   int
	Reason string
	// Field 是失败字段（"host" / "port"，成功时空串）。
	Field string
}

var (
	loopbackV4Re     = regexp.MustCompile(`^127\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$`)
	vprefixRe        = regexp.MustCompile(`(?i)^v[0-9]:`)
	leadingBracketRe = regexp.MustCompile(`^\[`)
	trailingBracketR = regexp.MustCompile(`\]$`)
	bothBracketsRe   = regexp.MustCompile(`^\[|\]$`)
	mappedV4Re       = regexp.MustCompile(`(?i)^::ffff:(.+)$`)
	gatewayURLRe     = regexp.MustCompile(`^wss?://([^:/[\]]+|\[[0-9a-fA-F:]+\]):([0-9]{1,5})/?$`)
)

// IsLoopbackIPv4 判定点分四段且首段为 127 的 IPv4 环回整段（127.0.0.0/8）。
// 后三段各自 ≤255（TS 用 Number(part) <= 255，`127.999.1.1` 因此被拒）。
func IsLoopbackIPv4(host string) bool {
	m := loopbackV4Re.FindStringSubmatch(host)
	if m == nil {
		return false
	}
	for _, part := range m[1:] {
		if !atMost255(part) {
			return false
		}
	}
	return true
}

func atMost255(digits string) bool {
	if len(digits) == 0 {
		return false
	}
	n := 0
	for _, r := range digits {
		if r < '0' || r > '9' {
			return false
		}
		n = n*10 + int(r-'0')
		if n > 255 {
			return false
		}
	}
	return true
}

// IsLoopbackAddress 判 socket 上看到的对端地址。运行时会给出 `127.0.0.1` /
// `::ffff:127.0.0.1` / `::1` / `[::1]` / `v6:::1` 好几种形态（双栈监听时 IPv4 对端带
// `::ffff:` 前缀），全部归一到裸主机名再判：闸门漏认任何一种，就等于把那一类对端当成本机放过。
func IsLoopbackAddress(address string) bool {
	if address == "" {
		return false
	}
	host := trailingBracketR.ReplaceAllString(
		leadingBracketRe.ReplaceAllString(
			vprefixRe.ReplaceAllString(strings.TrimSpace(address), ""), ""), "")
	mapped := host
	if m := mappedV4Re.FindStringSubmatch(host); m != nil {
		mapped = m[1]
	}
	if mapped == "::1" {
		return true
	}
	return IsLoopbackIPv4(mapped)
}

// IsLoopbackHost 判主机名形态：只接受环回字面量，不接受 `localhost` 这类需要解析的名字。
func IsLoopbackHost(host string) bool {
	value := bothBracketsRe.ReplaceAllString(strings.TrimSpace(host), "")
	if value == "" {
		return false
	}
	return IsLoopbackIPv4(value) || value == "::1"
}

// IsValidBindPort 复刻 Number.isInteger(port) && 1–65535。
func IsValidBindPort(port int) bool { return port >= 1 && port <= 65535 }

// EvaluateBind 判定一次绑定请求。
func EvaluateBind(target BindTarget) BindDecision {
	if !IsLoopbackHost(target.Host) {
		shown := target.Host
		if shown == "" {
			shown = "(空)"
		}
		return BindDecision{
			OK:    false,
			Field: "host",
			Reason: "只允许绑定环回地址（127.0.0.1 或 ::1），收到 " + shown +
				"。网关持密钥与本机控制权，绝不暴露到局域网或公网（REQ-21 / DEC-18）。",
		}
	}
	if !IsValidBindPort(target.Port) {
		return BindDecision{
			OK:     false,
			Field:  "port",
			Reason: "端口必须是 1–65535 的整数，收到 " + strconv.Itoa(target.Port),
		}
	}
	return BindDecision{OK: true, Host: target.Host, Port: target.Port}
}

// AssertLoopbackBind 给测试与内部调用点用：不合法返回错误（错误文本是可读原因，不是裸错误）。
func AssertLoopbackBind(target BindTarget) error {
	d := EvaluateBind(target)
	if !d.OK {
		return errorString(d.Reason)
	}
	return nil
}

// BindFromGatewayURL 从 `transport.gateway`（形如 `ws://127.0.0.1:5310`，docs/02 §6）解析绑定目标。
// 端口来自配置而不是代码常量（REQ-30 的意图），缺省或不合形制都退回环回默认端口。
func BindFromGatewayURL(url string) BindTarget {
	fallback := BindTarget{Host: contract.LoopbackHost, Port: contract.DefaultGatewayPort}
	if url == "" {
		return fallback
	}
	m := gatewayURLRe.FindStringSubmatch(strings.TrimSpace(url))
	if m == nil {
		return fallback
	}
	host := bothBracketsRe.ReplaceAllString(m[1], "")
	port, ok := parsePort(m[2])
	if !ok || !IsLoopbackHost(host) || !IsValidBindPort(port) {
		return fallback
	}
	return BindTarget{Host: host, Port: port}
}

func parsePort(digits string) (int, bool) {
	if digits == "" {
		return 0, false
	}
	n := 0
	for _, r := range digits {
		if r < '0' || r > '9' {
			return 0, false
		}
		n = n*10 + int(r-'0')
		if n > 65535 {
			return 0, false
		}
	}
	return n, true
}

// StatusAllowed 判状态端点是否允许该对端读取（REQ-34：只本机可访问）。
// 环回之外一律 403 —— 家庭网络里的其他设备不该读到直播间运营信息。
func StatusAllowed(remoteAddress string) bool { return IsLoopbackAddress(remoteAddress) }

// LoopbackOnlyNote 是状态端点与索引页上那句限定说明（逐字）。
const LoopbackOnlyNote = "本端点只绑 127.0.0.1；非环回对端一律拒绝（docs/04 AC-A-23 / AC-A-28）"

/* ---------------- 配置写入的来源准入（REQ-47 / DEC-37 / DEC-86 / AC-A-54） ---------------- */

// ConfigWriteStaticOrigins 是允许发 `config.apply` 的静态来源白名单 —— 增删成员只在这里做。
//
// 为什么环回绑定挡不住这件事：DEC-18 只保证「不在本机之外」，挡不住「在同一台机器上的另一个页面」。
// 浏览器发起 WebSocket 握手时**一定**带 Origin（且页面无法伪造），所以同机任意网页原本都能往网关
// 打热改补丁。本名单把写权限收窄到本机自己的页面来源。
//
// 判定发生在**帧级**（hub 的 config.apply 分支），不在握手/升级阶段打死连接 —— 「握手期直拒」会
// 改动 REQ-23 的三档视图与 MAX_UNDECLARED_CONNECTIONS 那套既有判据，用户 2026-12-15 已驳回该备选
// （docs/04 AC-A-54 记着两条被驳的形制）。
//
// DEC-86（修订 DEC-44）：ops / editor / preview 随 console 迁到 5174，静态名单两枚：
// live 的 Vite 源 + console 的 Vite 源，顺序即对账顺序。
//
// 与 DEC-18 同一口径：只认环回字面量，`http://localhost:5173` / `http://localhost:5174` 不在名单内。
//
// ⚠ 清单已知不全：直播姬内嵌页那个 Origin 尚未实测（A-2 / A-12 一族）。实测到之后往这里加一条，
// 别在别处再抄一份字面量；在它进名单之前 AC-A-54 按未闭合处理。
func ConfigWriteStaticOrigins() []string {
	return []string{
		contract.DevServerURL(contract.DefaultDevServerPort),
		contract.ConsoleURL(contract.DefaultConsolePort),
	}
}

// GatewayConfigOrigin 拼本进程自己托管页面的源（`/` 索引页与探针与实际服务端口同源，
// 所以按端口算而不是写死默认值 —— `--port` / `--loose-port` 换了落点，名单要跟着走）。
//
// host 允许是绑定形制（`::1` 或 `[::1]`）：IsLoopbackHost 先剥括号才判定，EvaluateBind 又原样带出，
// 于是这里可能带着方括号进来。**必须先剥再按需补** —— 浏览器发的 IPv6 源是 `http://[::1]:5310`，
// 二次包裹会得到 `http://[[::1]]:5310` 这串任何浏览器都发不出的成员，结果同源页面的 config.apply
// 被自己写的名单全拒，而 /status 显示的还是那枚畸形源。
// 不变量：**同一地址的两种写法产出同一个源**。
func GatewayConfigOrigin(port int, host string) string {
	if host == "" {
		host = contract.LoopbackHost
	}
	bare := bothBracketsRe.ReplaceAllString(strings.TrimSpace(host), "")
	if strings.Contains(bare, ":") {
		bare = "[" + bare + "]"
	}
	return "http://" + bare + ":" + strconv.Itoa(port)
}

// ConfigWriteOrigins 是白名单全集 = 静态成员 + 本进程的网关源
// （一处装配，帧级判定与 /status 共用同一份）。
func ConfigWriteOrigins(port int, host string) []string {
	return append(ConfigWriteStaticOrigins(), GatewayConfigOrigin(port, host))
}

// ConfigWriteAllowed 是帧级来源判定。origin == nil（没有 Origin 头）= **不是浏览器**
// （ws 客户端、测试脚本、本机 CLI 都不带这个头）→ 放行。这不是留口子：Origin 对非浏览器客户端
// 毫无防伪性，本机任何进程都能自称白名单里的源，而本机进程本来就有本机权限。
// 这条闸门挡的是「同机的另一个网页」，那里的 Origin 由浏览器强制带上、页面改不了。
func ConfigWriteAllowed(origin *string, origins []string) bool {
	if origin == nil {
		return true
	}
	if origins == nil {
		origins = ConfigWriteStaticOrigins()
	}
	for _, o := range origins {
		if o == *origin {
			return true
		}
	}
	return false
}

// errorString 是最小的 error 载体（本包不新增错误类型）。
type errorString string

func (e errorString) Error() string { return string(e) }

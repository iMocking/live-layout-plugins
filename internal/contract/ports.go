// 本机端点与端口（对应 packages/shared/src/ports.ts，docs/02 §6）
//
// 归属：两端各有一份需同源，且这是「仓内只有一份端口表」纪律在 Go 化后新增的
// 唯一分裂点（规格 §2 项 7）⇒ 必须进 §6 契约件对账。
// 注意：模块路径与端口都不许出现在闸门谓词里（规格 §1.1 的不变量）。
package contract

import "fmt"

// DefaultGatewayPort 是网关本地 WebSocket 端口（DEC-18：只绑环回）。
const DefaultGatewayPort = 5310

// DefaultDevServerPort 是直播（live）开发服务器端口（直播姬「素材 → 浏览器」填它）。
const DefaultDevServerPort = 5173

// DefaultConsolePort 是控制台 SPA（editor / ops / preview）开发服务器端口（DEC-44 修订 / DEC-86）。
const DefaultConsolePort = 5174

// LoopbackHost 是唯一的绑定地址字面量；`localhost` 不被接受（DEC-18 同口径）。
const LoopbackHost = "127.0.0.1"

// GatewayWsURL 复刻 gatewayWsUrl(port)：`ws://127.0.0.1:<port>`。
func GatewayWsURL(port int) string { return fmt.Sprintf("ws://%s:%d", LoopbackHost, port) }

// DevServerURL 复刻 devServerUrl(port)：`http://127.0.0.1:<port>`。
func DevServerURL(port int) string { return fmt.Sprintf("http://%s:%d", LoopbackHost, port) }

// ConsoleURL 复刻 consoleUrl(port)：`http://127.0.0.1:<port>`。
func ConsoleURL(port int) string { return fmt.Sprintf("http://%s:%d", LoopbackHost, port) }

// DefaultPorts 是给契约件与调用方用的端口表（顺序即字段序）。
func DefaultPorts() *Object {
	return ObjectOf("gateway", DefaultGatewayPort, "devServer", DefaultDevServerPort, "console", DefaultConsolePort)
}

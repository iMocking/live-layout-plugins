// Package tray 把一枚程序化生成的图标挂到 Windows 通知区，并跑它自己的消息循环。
//
// 这是单文件交付形态（docs/design/single-binary-tray.md §5）的托盘腿，Windows 先行。
// 只用标准库 + 运行期 `syscall.NewLazyDLL` 按 System32 绝对路径取 proc：不引第三方 systray、
// 不引 x/sys，本仓 `CGO_ENABLED=0` 一条交叉链因此不受影响。非 Windows 侧只有编译面成立
// （tray_other.go 返回 unsupported platform 错误），运行面未取证，别读成「三平台已支持」。
//
// 一个进程只允许一枚托盘：包级单例被占时 Run 直接判错。所有失败以 error 返回，本包
// 不 panic、不调用 os.Exit；调用方回调里的 panic 被就地收成 Run 的返回错误——否则半个
// 收尾路径没跑完，通知区会留下一枚点不动的幽灵图标。
package tray

// Pixel 是一枚 8 位/通道的 RGBA 像素，A=0 为全透明。
// 字段顺序按字面读；落进 Win32 图标时要反成 BGRA，见 win_api.go 的 iconBits。
type Pixel struct {
	R, G, B, A uint8
}

const (
	// IconSide 是 Options.Icon 的边长。通知区在 100% DPI 画 16、高 DPI 画 32，
	// 本包统一收一张 32×32，16×16 由它整数倍盒式降采样得来（不额外要调用方备两版）。
	IconSide = 32
	// IconPixels 是 Options.Icon 必需的像素个数（行主序、自顶向下、无行间填充）。
	IconPixels = IconSide * IconSide
)

// Item 是菜单里的一行。Label 为空 ⇒ 分隔线（此时 Select / Disabled / Checked 全被忽略）。
type Item struct {
	Label    string
	Disabled bool
	Checked  bool

	// Select 在消息循环所在线程上执行：阻塞它 = 阻塞托盘自己（菜单不消失、双击不响应）。
	// 要干活就自己起 goroutine。
	Select func()
}

// Options 是 Run 的一次性输入。菜单在每次右键时按这里的内容重建，所以调用方原地改
// Menu 的 Disabled / Checked 切面能生效——本包不提供更新菜单的额外 API。
type Options struct {
	// Tooltip 是悬停文本；超过 63 个字符（UTF-16 单元）的部分被截断。
	Tooltip string
	// Icon 恰为 IconPixels 枚 Pixel，形状不对 Run 直接判错而不是静默画黑块。
	Icon []Pixel
	Menu []Item
	// OnOpen 是双击（版本 4 下为 NIN_SELECT）的动作，也是菜单「打开」项该指向的同一动作。
	OnOpen func()
}

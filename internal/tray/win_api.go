//go:build windows

package tray

import (
	"strings"
	"syscall"
	"unsafe"
)

// 发行形态是「用户下载一枚 exe 到任意目录双击」⇒ 裸名的 LoadLibrary 搜索序会把 exe 同目录
// 排在 System32 前面，一枚假的 user32.dll 就能劫持本进程（Go 的 stdlib 只把 shell32 / kernel32
// 这类它自己用到的名字钉在 System32，user32 不在那张表里）。所以先问 GetSystemDirectoryW 拿
// 绝对路径再取模块；问不到才退回裸名。std 里没有 NewLazySystemDLL（那是 x/sys 的），本包不许
// 引 x/sys，这一层是自己搭的。
var (
	modKernel32       = syscall.NewLazyDLL("kernel32.dll")
	procGetSystemDirW = modKernel32.NewProc("GetSystemDirectoryW")
	system32          = resolveSystem32()
	modShell32        = systemDLL("shell32.dll")
	modUser32         = systemDLL("user32.dll")

	procShellNotifyIconW = modShell32.NewProc("Shell_NotifyIconW")
	procShellExecuteW    = modShell32.NewProc("ShellExecuteW")

	procRegisterClassExW       = modUser32.NewProc("RegisterClassExW")
	procUnregisterClassW       = modUser32.NewProc("UnregisterClassW")
	procCreateWindowExW        = modUser32.NewProc("CreateWindowExW")
	procDestroyWindow          = modUser32.NewProc("DestroyWindow")
	procDefWindowProcW         = modUser32.NewProc("DefWindowProcW")
	procGetMessageW            = modUser32.NewProc("GetMessageW")
	procTranslateMessage       = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW       = modUser32.NewProc("DispatchMessageW")
	procPostMessageW           = modUser32.NewProc("PostMessageW")
	procRegisterWindowMessageW = modUser32.NewProc("RegisterWindowMessageW")
	procSetForegroundWindow    = modUser32.NewProc("SetForegroundWindow")
	procGetCursorPos           = modUser32.NewProc("GetCursorPos")
	procCreateIcon             = modUser32.NewProc("CreateIcon")
	procDestroyIcon            = modUser32.NewProc("DestroyIcon")
	procCreatePopupMenu        = modUser32.NewProc("CreatePopupMenu")
	procAppendMenuW            = modUser32.NewProc("AppendMenuW")
	procTrackPopupMenu         = modUser32.NewProc("TrackPopupMenu")
	procDestroyMenu            = modUser32.NewProc("DestroyMenu")

	procGetLastError     = modKernel32.NewProc("GetLastError")
	procGetModuleHandleW = modKernel32.NewProc("GetModuleHandleW")
)

// systemDLL 把 System32 的绝对路径拼上模块名；拼不出路径时退回裸名（宁可少一层防护，
// 也不要在托盘起来之前就报错——路径问不到在正常安装的系统上不会发生）。
func systemDLL(name string) *syscall.LazyDLL {
	if system32 == "" {
		return syscall.NewLazyDLL(name)
	}
	return syscall.NewLazyDLL(system32 + `\` + name)
}

func resolveSystem32() string {
	// 缓冲按宽路径余量给；返回值不含终止符。LazyProc.Call 在符号缺失时是 panic，
	// 这条跑在包初始化期，必须先 Find。
	if err := procGetSystemDirW.Find(); err != nil {
		return ""
	}
	var buf [512]uint16
	r, _, _ := procGetSystemDirW.Call(ptrArg(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	n := uint32(r)
	if n == 0 || n >= uint32(len(buf)) {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

// requiredProcs 是「本包能不能跑」的清单；新增 proc 时把它一起列进来。Run 与 OpenURL 的第一
// 件事都是 Find 这些符号：LazyProc.Call 在模块或符号缺失时 panic，而本包的纪律是不 panic。
var requiredProcs = []*syscall.LazyProc{
	procShellNotifyIconW, procShellExecuteW,
	procRegisterClassExW, procUnregisterClassW, procCreateWindowExW, procDestroyWindow,
	procDefWindowProcW, procGetMessageW, procTranslateMessage, procDispatchMessageW,
	procPostMessageW, procRegisterWindowMessageW, procSetForegroundWindow, procGetCursorPos,
	procCreateIcon, procDestroyIcon, procCreatePopupMenu, procAppendMenuW,
	procTrackPopupMenu, procDestroyMenu, procGetLastError, procGetModuleHandleW,
}

// Shell_NotifyIconW 的操作码与 NOTIFYICONDATA.uFlags 位。
const (
	nimAdd        = 0x0
	nimModify     = 0x1
	nimDelete     = 0x2
	nimSetVersion = 0x4

	nifMessage = 0x1
	nifIcon    = 0x2
	nifTip     = 0x4
	// nifVersion 必须随 NIM_ADD 一起给：不给版本位，Win10/11 会把 32 位图标按不带
	// alpha 的老路径合成，典型症状就是一枚不透亮的黑方块。
	nifVersion = 0x400

	// notifyVersion4 即 SDK 里的 NOTIFYICON_VERSION_4（值 5）：回调把事件码放在
	// lParam 低字、将触发的鼠标消息放在高字。
	notifyVersion4 = 0x5

	iconID = 0x1
)

// 窗口消息、图标槽位、菜单标志。
const (
	wmNull          = 0x0
	wmDestroy       = 0x0002
	wmContextMenu   = 0x007b
	wmGetIcon       = 0x007f
	wmLButtonDblClk = 0x0203
	wmRButtonUp     = 0x0205

	ninSelect    = 0x0400
	ninKeySelect = 0x0401

	iconSmall  = 0x0
	iconBig    = 0x1
	iconSmall2 = 0x2

	mfString    = 0x0
	mfGrayed    = 0x1
	mfChecked   = 0x8
	mfSeparator = 0x20

	// tpmRetCmd 让 TrackPopupMenu 直接返回选中的菜单 id，省掉 WM_COMMAND 那条路由。
	tpmRetCmd      = 0x100
	tpmRightButton = 0x2

	wsPopup = 0x8000_0000

	swShowNormal = 0x1

	// shellExecOkay 是 ShellExecuteW 的成功下界：返回值 ≤ 此值是 SE_ERR_* 码。
	shellExecOkay = 32

	// tooltipUnits 是 szTip 能装的 UTF-16 单元数（数组 64 格，末格留终止符）。
	tooltipUnits = 63

	// menuIDBase 是菜单 id 的起点：0 是 TrackPopupMenu 的「无选择」哨兵，不能占。
	menuIDBase = 1

	// iconPlanes 恒为 1，iconBitsPixel 取 32 才有 alpha 通道可谈（CreateIcon 的两个 BYTE 参数）。
	iconPlanes    = 1
	iconBitsPixel = 32
)

// winGUID 是 guidItem 的槽位；本包用 uID 寻址，不用它，但 cbSize 要把这 16 字节算全。
type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]uint8
}

type winPoint struct {
	x, y int32
}

// notifyIconData 镜像 shellapi.h 的 NOTIFYICONDATAW。两处匿名 union 各按「同槽」建模成
// 单枚字段（uVersionWide 是第二个 union 的 uVersion，只在 NIM_SETVERSION 时被读到）。
// cbSize 一律取 unsafe.Sizeof，别手抄——偏移与尺寸的对照见 tray_test.go。
type notifyIconData struct {
	cbSize       uint32
	hWnd         uintptr
	uID          uint32
	uFlags       uint32
	uCallback    uint32
	hIcon        uintptr
	uVersion     uint16 // union { WORD uTimeout; WORD uVersion; }
	szTip        [64]uint16
	dwState      uint32
	dwStateMask  uint32
	szInfo       [256]uint16
	uVersionWide uint32 // union { UINT uTimeout; UINT uVersion; }
	szInfoTitle  [64]uint16
	dwInfoFlags  uint32
	guidItem     winGUID
	hBalloonIcon uintptr
}

type wndClassEx struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

// msg 镜像 Win32 MSG；GetMessageW 往里写。
type msg struct {
	hWnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      winPoint
}

// action 是一次托盘通知要做的事。
type action uint8

const (
	actionNone action = iota
	actionOpen
	actionMenu
)

// classifyNotify 把通知消息的两个候选事件码归一成动作。
//
// 版本 ≤3 时事件码整个在 lParam 低字；切到 NOTIFYICON_VERSION_4 后低字换成 NIN_* 事件、
// 触发的鼠标消息被推到高字。两个位置都查一遍，本包就不依赖「版本切换一定生效」这件事。
// 右键优先于左键：同一次物理右键可能同时递来 WM_CONTEXTMENU 与 WM_RBUTTONUP。
func classifyNotify(lParam uintptr) action {
	lo := uint32(lParam) & 0xffff
	hi := uint32(lParam>>16) & 0xffff
	for _, ev := range [2]uint32{lo, hi} {
		switch ev {
		case wmContextMenu, wmRButtonUp:
			return actionMenu
		}
	}
	for _, ev := range [2]uint32{lo, hi} {
		switch ev {
		case ninSelect, ninKeySelect, wmLButtonDblClk:
			return actionOpen
		}
	}
	return actionNone
}

// shrinkPixels 按整数倍盒式平均降采样。透明像素不贡献颜色（预乘口径），否则缩完的图标
// 会在透明边缘糊出一圈灰边。长度不符或倍数不整时返回 nil，由调用方退到主图。
func shrinkPixels(src []Pixel, srcSide, dstSide int) []Pixel {
	if srcSide <= 0 || dstSide <= 0 || srcSide%dstSide != 0 {
		return nil
	}
	if len(src) != srcSide*srcSide {
		return nil
	}
	step := srcSide / dstSide
	out := make([]Pixel, dstSide*dstSide)
	for y := 0; y < dstSide; y++ {
		for x := 0; x < dstSide; x++ {
			var sumA, sumR, sumG, sumB int
			for dy := 0; dy < step; dy++ {
				for dx := 0; dx < step; dx++ {
					p := src[(y*step+dy)*srcSide+x*step+dx]
					sumA += int(p.A)
					sumR += int(p.R) * int(p.A)
					sumG += int(p.G) * int(p.A)
					sumB += int(p.B) * int(p.A)
				}
			}
			cell := step * step
			if sumA == 0 {
				out[y*dstSide+x] = Pixel{}
				continue
			}
			out[y*dstSide+x] = Pixel{
				R: avgChannel(sumR, sumA),
				G: avgChannel(sumG, sumA),
				B: avgChannel(sumB, sumA),
				A: uint8((sumA + cell/2) / cell),
			}
		}
	}
	return out
}

// avgChannel 回除预乘和：sum 是「通道值 × alpha」之和，除以 alpha 总和即非预乘通道。
func avgChannel(sum, alphaSum int) uint8 {
	v := sum / alphaSum
	if v > 255 {
		v = 255
	}
	if v < 0 {
		return 0
	}
	return uint8(v)
}

// iconBits 把 RGBA 像素摊成 CreateIcon 要的两块缓冲：32 位 BGRA、自底向上的 XOR 位图，
// 以及全 0 的 AND 掩码（每行按 DWORD 对齐）。AND 全 0 是「透明交给 alpha」的写法；
// AND 里有 1 会把对应像素压成不透明。
func iconBits(px []Pixel, side int) (xor []byte, and []byte) {
	if side <= 0 || len(px) != side*side {
		return nil, nil
	}
	rowBytes := ((side + 31) / 32) * 4
	xor = make([]byte, side*side*4)
	and = make([]byte, side*rowBytes)
	for row := 0; row < side; row++ {
		srcRow := side - 1 - row // 位图自底向上
		for col := 0; col < side; col++ {
			p := px[srcRow*side+col]
			at := (row*side + col) * 4
			xor[at] = p.B
			xor[at+1] = p.G
			xor[at+2] = p.R
			xor[at+3] = p.A
		}
	}
	return xor, and
}

// clipUnits 按 UTF-16 单元数截断：BMP 内的中文一个 rune 占一格，非 BMP（emoji）占两格。
func clipUnits(s string, units int) string {
	used := 0
	for i, r := range s {
		w := 1
		if r > 0xffff {
			w = 2
		}
		if used+w > units {
			return s[:i]
		}
		used += w
	}
	return s
}

// lastErrText 把 GetLastError 的读数写成十进制码 + 系统短语；0 也要照实写，
// 因为「返回 FALSE 但错误码是 0」本身就是要看的信息。
func lastErrText() string {
	if err := procGetLastError.Find(); err != nil {
		return "GetLastError 不可用"
	}
	r, _, _ := procGetLastError.Call()
	code := int32(r)
	e := syscall.Errno(code)
	text := e.Error()
	if code == 0 || text == "" || strings.HasPrefix(text, "Unknown error") {
		return itoa(code)
	}
	return itoa(code) + " " + text
}

// itoa 避免为此再拉 strconv。
func itoa(v int32) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [12]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// utf16Ptr 是 syscall.UTF16PtrFromString 的薄封装：把「串里有 NUL」这类错误也翻成 error。
func utf16Ptr(s string) (*uint16, error) {
	p, err := syscall.UTF16PtrFromString(s)
	if err != nil {
		return nil, err
	}
	return p, nil
}

// ptrArg 把 *uint16 / *byte 一类的缓冲指针转成 Call 的实参。空切片必须由调用方挡住，
// 这里不做 nil 检查——静默传 0 会让 Win32 拿 NULL 当缓冲用。
func ptrArg(p unsafe.Pointer) uintptr {
	return uintptr(p)
}

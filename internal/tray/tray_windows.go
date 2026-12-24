//go:build windows

package tray

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

// smallSide 是交给「小图标槽位」的边长：窗口类 hIconSm 与 WM_GETICON(ICON_SMALL*) 用它。
// 通知区本身仍交主图，shell 需要 16 时按 DPI 自选。
const smallSide = IconSide / 2

const (
	msgNameNotify = "LH.Tray.Notify"
	msgNameQuit   = "LH.Tray.Quit"
)

var (
	stateMu sync.Mutex
	single  *host
)

// host 是一枚托盘的全部状态。msgNotify / msgQuit 在占单例前写好、此后只读；hWnd 会随建窗与
// 销毁变，由 stateMu 护（Quit 从别的 goroutine 读它）；cbErr 由 errMu 护。其余句柄字段只在
// 消息循环所在线程上读写。
type host struct {
	opts Options

	hInst     uintptr
	class     *uint16
	msgNotify uintptr
	msgQuit   uintptr

	hWnd  uintptr // 只经 handle / setHandle 碰
	big   uintptr
	small uintptr

	registered bool
	nidOn      bool
	quitting   bool

	closed chan struct{}

	errMu sync.Mutex
	cbErr error
}

func (h *host) handle() uintptr {
	stateMu.Lock()
	defer stateMu.Unlock()
	return h.hWnd
}

func (h *host) setHandle(v uintptr) {
	stateMu.Lock()
	defer stateMu.Unlock()
	h.hWnd = v
}

// Run 阻塞跑托盘消息循环，直到 ctx 被取消、Quit() 被调用，或某次收尾失败。
// 正常收尾返回 nil；失败一律以 error 给出，本函数不 panic、不调用 os.Exit。
func Run(ctx context.Context, o Options) error {
	if len(o.Icon) != IconPixels {
		return fmt.Errorf("tray: Options.Icon 需 %d 枚像素（%d×%d，行主序），实得 %d",
			IconPixels, IconSide, IconSide, len(o.Icon))
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := checkProcs(); err != nil {
		return err
	}
	// 两枚自定义消息在占单例之前登记：msgNotify / msgQuit 于是「发布后只读」，别的 goroutine
	// 读它们不必加锁。会事后变的只有 hWnd，走 handle / setHandle 这对护住的方法。
	notify, err := regWindowMessage(msgNameNotify)
	if err != nil {
		return err
	}
	quit, err := regWindowMessage(msgNameQuit)
	if err != nil {
		return err
	}
	h := &host{opts: o, closed: make(chan struct{}), msgNotify: notify, msgQuit: quit}
	if err := claim(h); err != nil {
		return err
	}
	defer close(h.closed)

	// 窗口与消息队列绑 OS 线程：Go 的调度器会在系统调用之间迁移 goroutine，不锁线程就可能
	// 出现「窗口建在线程 A、GetMessage 跑在线程 B」，通知消息永远投不到。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	err = h.startup(ctx)
	if err == nil {
		err = h.loop()
	}
	return errors.Join(err, h.shutdown(), h.fail())
}

// Quit 从任意 goroutine 结束 Run：向消息窗口投递一条自定义退出消息，让收尾仍在循环线程上跑。
// 托盘没在跑时返回 error（不 panic），调用方可直接忽略。
func Quit() error {
	h := current()
	if h == nil {
		return errors.New("tray: 本进程没有正在运行的托盘")
	}
	return h.postQuit()
}

// OpenURL 用 shell 的 open 动词把地址交给系统默认程序。URL 逐字来自调用方：本包不解析、
// 不拼接、不校验协议，也不判断它是不是环回地址。
func OpenURL(url string) error {
	if strings.TrimSpace(url) == "" {
		return errors.New("tray: 要打开的地址是空串")
	}
	// OpenURL 可以不经 Run 被调到，所以自己挡一次符号缺失（Call 在缺失时是 panic）。
	if err := procShellExecuteW.Find(); err != nil {
		return fmt.Errorf("tray: shell32!ShellExecuteW 不可用：%w", err)
	}
	verb, err := utf16Ptr("open")
	if err != nil {
		return err
	}
	file, err := utf16Ptr(url)
	if err != nil {
		return fmt.Errorf("tray: 地址含 NUL 之类不可转换字符：%w", err)
	}
	// nShow 原样透传给被起的程序：给 SW_HIDE 就可能拉起一个不显形的浏览器，故给 SW_SHOWNORMAL。
	r, _, _ := procShellExecuteW.Call(0,
		ptrArg(unsafe.Pointer(verb)), ptrArg(unsafe.Pointer(file)),
		0, 0, uintptr(swShowNormal))
	if r > shellExecOkay {
		return nil
	}
	return fmt.Errorf("tray: ShellExecuteW 打开失败，返回码 %d（≤%d 即 SE_ERR_*）", uint64(r), shellExecOkay)
}

func checkProcs() error {
	for _, p := range requiredProcs {
		if err := p.Find(); err != nil {
			return fmt.Errorf("tray: 系统符号不可用 %s：%w", p.Name, err)
		}
	}
	return nil
}

func claim(h *host) error {
	stateMu.Lock()
	defer stateMu.Unlock()
	if single != nil {
		return errors.New("tray: 本进程已有一枚托盘在跑（一个进程只挂一枚）")
	}
	single = h
	return nil
}

func current() *host {
	stateMu.Lock()
	defer stateMu.Unlock()
	return single
}

func release(h *host) {
	stateMu.Lock()
	defer stateMu.Unlock()
	if single == h {
		single = nil
	}
}

func (h *host) note(err error) {
	if err == nil {
		return
	}
	h.errMu.Lock()
	defer h.errMu.Unlock()
	if h.cbErr == nil {
		h.cbErr = err
	}
}

func (h *host) fail() error {
	h.errMu.Lock()
	defer h.errMu.Unlock()
	return h.cbErr
}

// startup 的每步都只在成功时置位，好让 shutdown 能精确收拾「建到一半」的状态。
func (h *host) startup(ctx context.Context) error {
	h.hInst, _, _ = procGetModuleHandleW.Call(0)
	if err := h.buildIcons(); err != nil {
		return err
	}
	if err := h.registerClass(); err != nil {
		return err
	}
	if err := h.createWindow(); err != nil {
		return err
	}
	if err := h.addNotifyIcon(); err != nil {
		return err
	}
	go h.watch(ctx)
	return nil
}

func regWindowMessage(name string) (uintptr, error) {
	p, err := utf16Ptr(name)
	if err != nil {
		return 0, err
	}
	// 用 RegisterWindowMessageW 而不是硬编 WM_USER+n：跨进程同串同 id，也不会和别人的
	// 用户消息区间撞号。
	r, _, _ := procRegisterWindowMessageW.Call(ptrArg(unsafe.Pointer(p)))
	if r == 0 {
		return 0, fmt.Errorf("tray: RegisterWindowMessageW(%s) 失败：%s", name, lastErrText())
	}
	return r, nil
}

func (h *host) buildIcons() error {
	xor, and := iconBits(h.opts.Icon, IconSide)
	big, err := h.createIcon(IconSide, xor, and)
	if err != nil {
		return err
	}
	h.big = big
	smallPixels := shrinkPixels(h.opts.Icon, IconSide, smallSide)
	if smallPixels == nil {
		h.small = big
		return nil
	}
	sxor, sand := iconBits(smallPixels, smallSide)
	small, err := h.createIcon(smallSide, sxor, sand)
	if err != nil {
		h.small = big
		return nil
	}
	h.small = small
	return nil
}

func (h *host) createIcon(side int, xor, and []byte) (uintptr, error) {
	// CreateIcon 的真实形制是 (hInst, w, h, cPlanes, cBitsPixel, AND, XOR)，没有 fIcon 位
	// ——那是 CreateIconIndirect 的成员；多塞一个实参会把两块位图指针整体错位。
	// 32 位色配「AND 掩码全 0」＝透明度完全交给 XOR 的 alpha 通道。
	r, _, _ := procCreateIcon.Call(h.hInst, uintptr(side), uintptr(side),
		uintptr(iconPlanes), uintptr(iconBitsPixel),
		ptrArg(unsafe.Pointer(&and[0])), ptrArg(unsafe.Pointer(&xor[0])))
	if r == 0 {
		return 0, fmt.Errorf("tray: CreateIcon(%d) 失败：%s", side, lastErrText())
	}
	return r, nil
}

func (h *host) registerClass() error {
	// 类名带 pid：类对象按「进程 + 桌面」存，同名的第二次注册会判 ERROR_CLASS_OBJECT_EXISTS，
	// 把重试和真冲突混在一起。前缀沿用本仓的 lh-。
	name := "lh-tray-" + itoa(int32(os.Getpid()))
	p, err := utf16Ptr(name)
	if err != nil {
		return err
	}
	h.class = p
	wc := wndClassEx{
		lpfnWndProc:   syscall.NewCallback(wndProc),
		hInstance:     h.hInst,
		hIcon:         h.big,
		hIconSm:       h.small,
		lpszClassName: p,
	}
	wc.cbSize = uint32(unsafe.Sizeof(wc))
	r, _, _ := procRegisterClassExW.Call(ptrArg(unsafe.Pointer(&wc)))
	if r == 0 {
		return fmt.Errorf("tray: RegisterClassExW 失败：%s", lastErrText())
	}
	h.registered = true
	return nil
}

func (h *host) createWindow() error {
	title, err := utf16Ptr("lh-tray-window-" + itoa(int32(os.Getpid())))
	if err != nil {
		return err
	}
	// 不用 HWND_MESSAGE：TrackPopupMenu 的收尾要靠 SetForegroundWindow，而 message-only
	// 窗口拿不到前台，正是「菜单点完不散、第二次右键没反应」那条坑的成因。WS_POPUP 且不设
	// WS_VISIBLE ⇒ 窗口不出现、不进任务栏与 Alt-Tab，可见面与 message-only 等价。
	r, _, _ := procCreateWindowExW.Call(0,
		ptrArg(unsafe.Pointer(h.class)), ptrArg(unsafe.Pointer(title)),
		uintptr(wsPopup),
		0, 0, 0, 0,
		0, 0, h.hInst, 0)
	if r == 0 {
		return fmt.Errorf("tray: CreateWindowExW 失败：%s", lastErrText())
	}
	h.setHandle(r)
	return nil
}

// pushIcon 是 Shell_NotifyIconW 的唯一入口，cbSize 恒取 unsafe.Sizeof。
func (h *host) pushIcon(op uint32, flags uint32) error {
	nid := notifyIconData{
		hWnd:      h.handle(),
		uID:       iconID,
		uFlags:    flags,
		uCallback: uint32(h.msgNotify),
		hIcon:     h.big,
	}
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	// 结构体里有两处版本槽：窄槽（与 uTimeout 同位）随 ADD / MODIFY 被读，宽槽随 SETVERSION
	// 被读。留一处为 0 就等于把那一趟调用退回默认版本语义。
	nid.uVersion = notifyVersion4
	nid.uVersionWide = notifyVersion4
	if flags&nifTip != 0 {
		putTip(&nid, h.opts.Tooltip)
	}
	r, _, _ := procShellNotifyIconW.Call(uintptr(op), ptrArg(unsafe.Pointer(&nid)))
	if r == 0 {
		return fmt.Errorf("tray: Shell_NotifyIconW(op=%s) 失败：%s", itoa(int32(op)), lastErrText())
	}
	return nil
}

func (h *host) addNotifyIcon() error {
	flags := uint32(nifMessage | nifIcon | nifTip | nifVersion)
	if err := h.pushIcon(nimAdd, flags); err != nil {
		return err
	}
	h.nidOn = true
	// NIM_ADD 之后再显式压一次版本：不显式 SETVERSION，Win10/11 仍按旧版语义投递回调，
	// 32 位 alpha 不参与合成（黑方块），NIN_SELECT 也收不到。
	if err := h.pushIcon(nimSetVersion, uint32(nifMessage|nifVersion)); err != nil {
		return err
	}
	// 版本切换不改已登记的位图，紧跟一次 NIM_MODIFY 让 shell 按新版本规则重取图标与提示。
	return h.pushIcon(nimModify, uint32(nifMessage|nifIcon|nifTip|nifVersion))
}

func (h *host) watch(ctx context.Context) {
	select {
	case <-ctx.Done():
		h.note(h.postQuit())
	case <-h.closed:
	}
}

func (h *host) postQuit() error {
	hWnd := h.handle()
	if hWnd == 0 || h.msgQuit == 0 {
		return errors.New("tray: 托盘窗口还没起来，无从投递退出消息")
	}
	r, _, _ := procPostMessageW.Call(hWnd, uintptr(h.msgQuit), 0, 0)
	if r == 0 {
		return fmt.Errorf("tray: PostMessageW(退出) 失败：%s", lastErrText())
	}
	return nil
}

func (h *host) loop() error {
	var m msg
	for {
		r, _, _ := procGetMessageW.Call(ptrArg(unsafe.Pointer(&m)), 0, 0, 0)
		if r == ^uintptr(0) {
			return fmt.Errorf("tray: GetMessageW 失败：%s", lastErrText())
		}
		if int32(r) == 0 {
			// WM_QUIT 只该由 PostQuitMessage 产生；本包不投它，收到即按「别人要收摊」处理。
			h.quitting = true
		}
		if m.message == uint32(h.msgQuit) {
			h.quitting = true
		}
		procTranslateMessage.Call(ptrArg(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(ptrArg(unsafe.Pointer(&m)))
		if h.quitting {
			return nil
		}
	}
}

// wndProc 必须是包级函数而不是闭包：syscall.NewCallback 按函数值分配回调槽，闭包会让每次
// Run 都占一枚新槽（每进程槽数有限）。宿主经包级单例找回。
func wndProc(hwnd, message, wParam, lParam uintptr) uintptr {
	h := current()
	if h != nil && h.handle() == hwnd {
		switch uint32(message) {
		case uint32(h.msgNotify):
			h.onNotify(wParam, lParam)
			return 0
		case wmGetIcon:
			if got := h.iconFor(wParam); got != 0 {
				return got
			}
		case wmDestroy:
			h.quitting = true
		}
	}
	r, _, _ := procDefWindowProcW.Call(hwnd, message, wParam, lParam)
	return r
}

func (h *host) iconFor(which uintptr) uintptr {
	switch uint32(which) {
	case iconSmall, iconSmall2:
		if h.small != 0 {
			return h.small
		}
	}
	return h.big
}

func (h *host) onNotify(wParam, lParam uintptr) {
	switch classifyNotify(lParam) {
	case actionOpen:
		h.invoke(h.opts.OnOpen)
	case actionMenu:
		h.popupMenu()
	}
}

// popupMenu 每次右键按 Options.Menu 重建菜单，弹完即毁：菜单项状态（Checked / Disabled）
// 因而总是当前值，代价是几次 user32 调用。
func (h *host) popupMenu() {
	if len(h.opts.Menu) == 0 {
		return
	}
	hWnd := h.handle()
	if hWnd == 0 {
		h.note(errors.New("tray: 消息窗口不在，菜单无从挂起"))
		return
	}
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		h.note(fmt.Errorf("tray: CreatePopupMenu 失败：%s", lastErrText()))
		return
	}
	for i, it := range h.opts.Menu {
		if it.Label == "" {
			if r, _, _ := procAppendMenuW.Call(menu, uintptr(mfSeparator), 0, 0); r == 0 {
				h.note(fmt.Errorf("tray: 分隔线追加失败（第 %d 项）：%s", i+1, lastErrText()))
			}
			continue
		}
		label, err := utf16Ptr(it.Label)
		if err != nil {
			h.note(fmt.Errorf("tray: 菜单第 %d 项标签不可编码：%w", i+1, err))
			continue
		}
		flags := uint32(mfString)
		if it.Disabled {
			flags |= mfGrayed
		}
		if it.Checked {
			flags |= mfChecked
		}
		// id 从 menuIDBase 起且与下标一一对应，选中项因此能原样映射回 Options.Menu。
		id := uint32(menuIDBase + i)
		if r, _, _ := procAppendMenuW.Call(menu, uintptr(flags), uintptr(id),
			ptrArg(unsafe.Pointer(label))); r == 0 {
			h.note(fmt.Errorf("tray: 菜单项追加失败（%s）：%s", it.Label, lastErrText()))
		}
	}

	// 窗口不会在半路消失：DestroyWindow 只由本线程（即消息循环）调，这里跑在它上面。
	// Win32 托盘的著名坑：菜单归 shell 拥有，宿主窗口不在前台时它既不会点完即散、也会把
	// 第二次右键吞掉。定式是弹出前 SetForegroundWindow、返回后补一条 WM_NULL 把模态循环踢一把。
	procSetForegroundWindow.Call(hWnd)
	var pt winPoint
	if r, _, _ := procGetCursorPos.Call(ptrArg(unsafe.Pointer(&pt))); r == 0 {
		h.note(fmt.Errorf("tray: GetCursorPos 失败：%s", lastErrText()))
	}
	// TPM_RETURNCMD：TrackPopupMenu 直接返回选中的 id，省掉 WM_COMMAND 那条路由。
	r, _, _ := procTrackPopupMenu.Call(menu, uintptr(tpmRetCmd|tpmRightButton),
		uintptr(pt.x), uintptr(pt.y), 0, hWnd, 0)
	procPostMessageW.Call(hWnd, wmNull, 0, 0)
	procDestroyMenu.Call(menu)
	if r == 0 {
		return
	}
	idx := int(r) - menuIDBase
	if idx < 0 || idx >= len(h.opts.Menu) {
		return
	}
	if h.opts.Menu[idx].Disabled {
		return
	}
	h.invoke(h.opts.Menu[idx].Select)
}

// invoke 把调用方的回调裹一层 recover：回调 panic 若不接住，进程带着没摘的图标一起没 ⇒
// 通知区会留下一枚点不动的幽灵图标。接住之后把错误交给 Run 的返回值，并就地收摊。
func (h *host) invoke(fn func()) {
	if fn == nil {
		return
	}
	defer func() {
		if p := recover(); p != nil {
			h.note(fmt.Errorf("tray: 托盘回调 panic：%v", p))
			h.quitting = true
		}
	}()
	fn()
}

func putTip(nid *notifyIconData, s string) {
	u, err := syscall.UTF16FromString(clipUnits(s, tooltipUnits))
	if err != nil {
		// 提示里含 NUL：宁可没有提示，也不能把整块 szTip 交出去。
		return
	}
	copy(nid.szTip[:], u)
}

// shutdown 是「不留幽灵图标」那条的落点：NIM_DELETE 必须在 DestroyWindow 之前、在本线程上跑。
func (h *host) shutdown() error {
	var errs []error
	// 顺序有讲究：NIM_DELETE 要在 DestroyWindow 之前。通知区按 (hWnd, uID) 认图标，窗口先没
	// 了就摘不掉，图标会留在托盘上直到用户去点它（那一下才被判死）。
	if h.nidOn {
		if err := h.pushIcon(nimDelete, uint32(nifMessage|nifIcon)); err != nil {
			errs = append(errs, fmt.Errorf("%w ⇒ 通知区可能残留幽灵图标", err))
		}
		h.nidOn = false
	}
	if hWnd := h.handle(); hWnd != 0 {
		if r, _, _ := procDestroyWindow.Call(hWnd); r == 0 {
			errs = append(errs, fmt.Errorf("tray: DestroyWindow 失败：%s", lastErrText()))
		}
		h.setHandle(0)
	}
	if h.registered {
		if r, _, _ := procUnregisterClassW.Call(ptrArg(unsafe.Pointer(h.class)), h.hInst); r == 0 {
			errs = append(errs, fmt.Errorf("tray: UnregisterClassW 失败：%s", lastErrText()))
		}
		h.registered = false
	}
	// 小图可能直接复用主图句柄（降采样失败时），那样只能毁一次。
	small, big := h.small, h.big
	h.small, h.big = 0, 0
	if small != 0 {
		if r, _, _ := procDestroyIcon.Call(small); r == 0 {
			errs = append(errs, fmt.Errorf("tray: DestroyIcon(小图) 失败：%s", lastErrText()))
		}
	}
	if big != 0 && big != small {
		if r, _, _ := procDestroyIcon.Call(big); r == 0 {
			errs = append(errs, fmt.Errorf("tray: DestroyIcon(主图) 失败：%s", lastErrText()))
		}
	}
	release(h)
	return errors.Join(errs...)
}

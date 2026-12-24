//go:build windows

package tray

import (
	"context"
	"os"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"
)

// probeHold 是探针把图标留在通知区的时长：够肉眼核一次 alpha 合成与悬停提示。
const probeHold = 3 * time.Second

// 32 位 Windows 上指针槽位是 4 字节，下面几张偏移表按 amd64 记（SDK 里也分这两种位宽）。
func requireAmd64(t *testing.T) {
	t.Helper()
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skipf("结构体偏移表按 64 位记，当前指针宽 %d 字节", unsafe.Sizeof(uintptr(0)))
	}
}

// cbSize 一律取 unsafe.Sizeof，这里把「手抄的 SDK 尺寸与逐字段偏移」和它对上：将来加字段、
// 改 union 建模或换编译器布局时，这条会先红，而不是让 Shell_NotifyIconW 静默收下错尺寸。
func TestNotifyIconDataLayout(t *testing.T) {
	requireAmd64(t)
	var n notifyIconData
	const sdkSize = 856
	if got := unsafe.Sizeof(n); got != sdkSize {
		t.Errorf("NOTIFYICONDATAW 尺寸：unsafe.Sizeof = %d，文档值 = %d", got, sdkSize)
	}
	cases := []struct {
		field string
		got   uintptr
		want  int
	}{
		{"cbSize", unsafe.Offsetof(n.cbSize), 0},
		{"hWnd", unsafe.Offsetof(n.hWnd), 8},
		{"uID", unsafe.Offsetof(n.uID), 16},
		{"uFlags", unsafe.Offsetof(n.uFlags), 20},
		{"uCallbackMessage", unsafe.Offsetof(n.uCallback), 24},
		{"hIcon", unsafe.Offsetof(n.hIcon), 32},
		{"uVersion(WORD union)", unsafe.Offsetof(n.uVersion), 40},
		{"szTip", unsafe.Offsetof(n.szTip), 42},
		{"dwState", unsafe.Offsetof(n.dwState), 172},
		{"dwStateMask", unsafe.Offsetof(n.dwStateMask), 176},
		{"szInfo", unsafe.Offsetof(n.szInfo), 180},
		{"uVersion(UINT union)", unsafe.Offsetof(n.uVersionWide), 692},
		{"szInfoTitle", unsafe.Offsetof(n.szInfoTitle), 696},
		{"dwInfoFlags", unsafe.Offsetof(n.dwInfoFlags), 824},
		{"guidItem", unsafe.Offsetof(n.guidItem), 828},
		{"hBalloonIcon", unsafe.Offsetof(n.hBalloonIcon), 848},
	}
	for _, c := range cases {
		if int(c.got) != c.want {
			t.Errorf("NOTIFYICONDATAW.%s 偏移 = %d，文档值 = %d", c.field, c.got, c.want)
		}
	}
	// 数组宽度是尺寸的组成项，单独钉一下：填错会连带把后面的字段全挪位。
	if unsafe.Sizeof(n.szTip) != 64*2 || unsafe.Sizeof(n.szInfo) != 256*2 ||
		unsafe.Sizeof(n.szInfoTitle) != 64*2 || unsafe.Sizeof(n.guidItem) != 16 {
		t.Error("NOTIFYICONDATAW 的字符数组 / GUID 宽度与 SDK 不符")
	}
}

func TestWndClassExAndMsgLayout(t *testing.T) {
	requireAmd64(t)
	var wc wndClassEx
	if got := unsafe.Sizeof(wc); got != 80 {
		t.Errorf("WNDCLASSEXW 尺寸 = %d，文档值 = 80", got)
	}
	if unsafe.Offsetof(wc.lpfnWndProc) != 8 || unsafe.Offsetof(wc.hIconSm) != 72 ||
		unsafe.Offsetof(wc.lpszClassName) != 64 {
		t.Errorf("WNDCLASSEXW 偏移错位：wndProc=%d className=%d hIconSm=%d",
			unsafe.Offsetof(wc.lpfnWndProc), unsafe.Offsetof(wc.lpszClassName),
			unsafe.Offsetof(wc.hIconSm))
	}
	var m msg
	if got := unsafe.Sizeof(m); got != 48 {
		t.Errorf("MSG 尺寸 = %d，文档值 = 48", got)
	}
	if unsafe.Offsetof(m.message) != 8 || unsafe.Offsetof(m.wParam) != 16 ||
		unsafe.Offsetof(m.lParam) != 24 || unsafe.Offsetof(m.time) != 32 ||
		unsafe.Offsetof(m.pt) != 36 {
		t.Error("MSG 偏移错位，GetMessageW 会往错的槽里写")
	}
}

// RegisterWindowMessageW 的契约：同串同 id（跨进程也同 id），且落在系统分配区间。
// 落在 0xC000 之外说明它没真登记这个名字，自定义消息就会和别人的窗口消息撞号。
func TestRegisterWindowMessageStable(t *testing.T) {
	const name = "LH.Tray.TestOnly"
	first, err := regWindowMessage(name)
	if err != nil {
		t.Fatalf("首次登记失败：%v", err)
	}
	second, err := regWindowMessage(name)
	if err != nil {
		t.Fatalf("二次登记失败：%v", err)
	}
	if first != second {
		t.Errorf("同名两次返回不同 id：%#x vs %#x", first, second)
	}
	if first < 0xc000 || first > 0xffff {
		t.Errorf("id %#x 不在系统分配区间", first)
	}
	notify, err := regWindowMessage(msgNameNotify)
	if err != nil {
		t.Fatal(err)
	}
	quit, err := regWindowMessage(msgNameQuit)
	if err != nil {
		t.Fatal(err)
	}
	if notify == quit {
		t.Error("两枚自定义消息拿到同一枚 id")
	}
}

func TestIconBitsShape(t *testing.T) {
	px := make([]Pixel, IconSide*IconSide)
	for i := range px {
		px[i] = Pixel{R: 0x11, G: 0x22, B: 0x33, A: 0x44}
	}
	topLeft := Pixel{R: 0x10, G: 0x20, B: 0x30, A: 0x40}
	bottomRight := Pixel{R: 0xf0, G: 0x0f, B: 0xa5, A: 0x00}
	px[0] = topLeft
	px[len(px)-1] = bottomRight
	xor, and := iconBits(px, IconSide)
	if got := len(xor); got != IconSide*IconSide*4 {
		t.Errorf("XOR 缓冲 %d 字节，应为 %d×%d×4 = %d", got, IconSide, IconSide, IconSide*IconSide*4)
	}
	rowBytes := ((IconSide + 31) / 32) * 4
	if got := len(and); got != IconSide*rowBytes {
		t.Errorf("AND 掩码 %d 字节，应为 %d 行 × %d", got, IconSide, rowBytes)
	}
	for i, b := range and {
		if b != 0 {
			t.Fatalf("AND 掩码第 %d 字节非 0：%02x（非 0 会把该像素压成不透明）", i, b)
		}
	}
	// 通道序 B,G,R,A + 行序自底向上：源图右下角落进位图首行末列，左上角落进末行首列。
	dstFirstRowLastCol := (0*IconSide + IconSide - 1) * 4
	if got := xor[dstFirstRowLastCol : dstFirstRowLastCol+4]; !sameBytes(got, []byte{0xa5, 0x0f, 0xf0, 0x00}) {
		t.Errorf("位图首行末列 = %02x，应为 BGRA a5 0f f0 00（源图右下角）", got)
	}
	dstLastRowFirstCol := ((IconSide-1)*IconSide + 0) * 4
	if got := xor[dstLastRowFirstCol : dstLastRowFirstCol+4]; !sameBytes(got, []byte{0x30, 0x20, 0x10, 0x40}) {
		t.Errorf("位图末行首列 = %02x，应为 BGRA 30 20 10 40（源图左上角）", got)
	}
	if bad, _ := iconBits(px[:IconSide*IconSide-1], IconSide); bad != nil {
		t.Error("像素数不足时也给出了缓冲")
	}
}

func sameBytes(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestShrinkPixels(t *testing.T) {
	const half = IconSide / 2
	src := make([]Pixel, IconSide*IconSide)
	for i := range src {
		src[i] = Pixel{R: 200, G: 100, B: 50, A: 255}
	}
	out := shrinkPixels(src, IconSide, half)
	if len(out) != half*half {
		t.Fatalf("降采样给了 %d 像素，应为 %d", len(out), half*half)
	}
	if out[0] != (Pixel{R: 200, G: 100, B: 50, A: 255}) {
		t.Errorf("纯色降采样后变色：%+v", out[0])
	}

	// 预乘口径：一格 4 像素里只有一枚不透明，颜色不该被三枚透明像素糊淡。
	mixed := make([]Pixel, IconSide*IconSide)
	mixed[0] = Pixel{R: 255, G: 0, B: 0, A: 255}
	out = shrinkPixels(mixed, IconSide, half)
	if out[0].R != 255 {
		t.Errorf("透明像素参与了颜色平均：R = %d（应为 255）", out[0].R)
	}
	if out[0].A <= 0 || out[0].A > 64 {
		t.Errorf("四枚里一枚不透明，alpha 应远小于满值，实得 %d", out[0].A)
	}
	if out[half] != (Pixel{}) {
		t.Error("全透明格没有保持全透明")
	}
	if shrinkPixels(src, IconSide, IconSide+1) != nil {
		t.Error("倍数不整时没退回 nil")
	}
	if shrinkPixels(src[:IconPixels-1], IconSide, half) != nil {
		t.Error("源长度不符时没退回 nil")
	}
}

func TestClassifyNotify(t *testing.T) {
	const (
		wmLButtonUp   = 0x0202
		wmMouseMove   = 0x0200
		ninPopupClose = 0x0407
	)
	cases := []struct {
		name   string
		lParam uintptr
		want   action
	}{
		{"版本4 左键单击", ninSelect, actionOpen},
		{"版本4 键盘选择", ninKeySelect, actionOpen},
		{"版本4 高字带双击", uintptr(wmLButtonDblClk)<<16 | ninSelect, actionOpen},
		{"≤版本3 双击", wmLButtonDblClk, actionOpen},
		{"≤版本3 右键抬起", wmRButtonUp, actionMenu},
		{"版本4 上下文菜单", uintptr(wmRButtonUp)<<16 | ninSelect, actionMenu},
		{"同一次右键两种投递", uintptr(wmRButtonUp)<<16 | wmContextMenu, actionMenu},
		{"左键单击（≤3 不算开）", wmLButtonUp, actionNone},
		{"鼠标移动", wmMouseMove, actionNone},
		{"气泡关闭", ninPopupClose, actionNone},
		{"空", 0, actionNone},
	}
	for _, c := range cases {
		if got := classifyNotify(c.lParam); got != c.want {
			t.Errorf("%s：lParam=%#x 判成 %d，应为 %d", c.name, c.lParam, got, c.want)
		}
	}
}

func TestClipUnits(t *testing.T) {
	if got := clipUnits("abcdef", 3); got != "abc" {
		t.Errorf("截断结果 %q，应为 abc", got)
	}
	if got := clipUnits("短提示", 3); got != "短提示" {
		t.Errorf("刚好等长被截：%q", got)
	}
	// emoji 在 UTF-16 里占两格，越界时必须整枚丢而不是劈成半个代理对。
	if got := clipUnits("a😀b", 2); got != "a" {
		t.Errorf("代理对处理错：%q", got)
	}
	if got := clipUnits("😀", 2); got != "😀" {
		t.Errorf("满格代理对被丢：%q", got)
	}
	long := strings.Repeat("指", tooltipUnits+10)
	if got := clipUnits(long, tooltipUnits); got != strings.Repeat("指", tooltipUnits) {
		t.Errorf("超长提示没截到 %d 格（实得 %d 格）", tooltipUnits, len([]rune(got)))
	}
}

func TestPutTipReservesTerminator(t *testing.T) {
	nid := notifyIconData{}
	putTip(&nid, strings.Repeat("x", tooltipUnits+20))
	if nid.szTip[tooltipUnits] != 0 {
		t.Error("提示写满了 szTip，末格终止符被挤掉")
	}
	nid = notifyIconData{}
	putTip(&nid, "含\x00NUL")
	if nid.szTip[0] != 0 {
		t.Error("含 NUL 的提示不该被写进去")
	}
}

func TestRunRejectsBadIconBeforeTouchingSystem(t *testing.T) {
	for _, n := range []int{0, IconPixels - 1, IconPixels + 1} {
		err := Run(context.Background(), Options{Icon: make([]Pixel, n)})
		if err == nil {
			t.Fatalf("像素数 %d 竟被接受", n)
		}
		if !strings.Contains(err.Error(), "像素") {
			t.Errorf("错误没点名像素： %v", err)
		}
	}
	if current() != nil {
		t.Error("被拒的 Run 仍然占了包级单例")
	}
}

func TestSingletonClaimRelease(t *testing.T) {
	a := &host{closed: make(chan struct{})}
	if err := claim(a); err != nil {
		t.Fatalf("首次占用失败：%v", err)
	}
	if err := claim(&host{closed: make(chan struct{})}); err == nil {
		t.Error("第二枚托盘被接受了")
	}
	if current() != a {
		t.Error("current 没指回占用者")
	}
	release(a)
	if current() != nil {
		t.Error("release 之后单例没清空")
	}
	release(a) // 重复释放不该把别人的占位抹掉
}

func TestQuitAndOpenURLErrorsWithoutUI(t *testing.T) {
	if current() != nil {
		t.Fatal("前面有用例漏了释放单例")
	}
	if err := Quit(); err == nil {
		t.Error("没有托盘时 Quit 该报错")
	} else if !strings.Contains(err.Error(), "没有正在运行") {
		t.Errorf("Quit 错误不明确：%v", err)
	}
	for _, u := range []string{"", "   ", "\t"} {
		if err := OpenURL(u); err == nil {
			t.Errorf("空地址 %q 被送给了 shell", u)
		}
	}
	if err := OpenURL("含\x00的串"); err == nil {
		t.Error("含 NUL 的地址该在编码阶段就判错")
	}
}

// 符号名写错时 LazyProc.Call 会 panic，而本包的纪律是不 panic —— 这条把「清单里每个符号
// 都能在本机解析」钉住，并保证清单没有重复项。
func TestCheckProcsResolvesEverySymbol(t *testing.T) {
	if err := checkProcs(); err != nil {
		t.Fatalf("checkProcs：%v", err)
	}
	seen := map[string]int{}
	for _, p := range requiredProcs {
		seen[p.Name]++
	}
	for name, n := range seen {
		if n > 1 {
			t.Errorf("%s 在 requiredProcs 里列了 %d 次", name, n)
		}
	}
	if len(requiredProcs) != len(seen) {
		t.Errorf("清单 %d 项、去重后 %d 项", len(requiredProcs), len(seen))
	}
}

func probeIcon() []Pixel {
	px := make([]Pixel, IconPixels)
	for y := 0; y < IconSide; y++ {
		for x := 0; x < IconSide; x++ {
			i := y*IconSide + x
			switch {
			case x < 2 || y < 2 || x >= IconSide-2 || y >= IconSide-2:
				px[i] = Pixel{} // 一圈全透明：alpha 有没有被合成，肉眼一眼分辨
			case x == y || x == IconSide-1-y:
				px[i] = Pixel{R: 0xff, G: 0xff, B: 0xff, A: 0xff}
			default:
				px[i] = Pixel{R: 0x2a, G: 0x6c, B: 0xb0, A: 0xd0}
			}
		}
	}
	return px
}

// TestProbe 是**需要交互会话**的真探针，默认 skip。跑法：
//
//	LH_TRAY_PROBE=1 go test ./internal/tray -count=1 -v -run TestProbe
//
// lifecycle 逐枚记 Shell_NotifyIconW 的返回值与 GetLastError 读数；runReturnsNil 走完整的
// Run + ctx 取消路径，Run 返回 nil 本身就证明 ADD / SETVERSION / MODIFY / DELETE 全都返回
// TRUE 且收尾没漏（任一步失败都会被并进返回的 error）。图标在通知区滞留数秒，供肉眼核 alpha。
func TestProbe(t *testing.T) {
	if os.Getenv("LH_TRAY_PROBE") != "1" {
		t.Skip("真探针会在通知区挂上图标，需 LH_TRAY_PROBE=1 显式开启")
	}
	t.Run("lifecycle", probeLifecycle)
	t.Run("runReturnsNil", probeRun)
	t.Run("notifyDispatch", probeNotifyDispatch)
}

func probeLifecycle(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	notify, err := regWindowMessage(msgNameNotify)
	if err != nil {
		t.Fatal(err)
	}
	quit, err := regWindowMessage(msgNameQuit)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("RegisterWindowMessageW：notify=%#x quit=%#x", notify, quit)

	h := &host{
		opts:      Options{Tooltip: "lh 托盘探针（数秒后自动摘除）", Icon: probeIcon()},
		closed:    make(chan struct{}),
		msgNotify: notify,
		msgQuit:   quit,
	}
	if err := claim(h); err != nil {
		t.Fatal(err)
	}
	defer release(h)
	defer func() {
		if err := h.shutdown(); err != nil {
			t.Errorf("收尾：%v", err)
		}
	}()

	h.hInst, _, _ = procGetModuleHandleW.Call(0)

	if err := h.buildIcons(); err != nil {
		t.Fatal(err)
	}
	t.Logf("CreateIcon：主图 %#x 小图 %#x", h.big, h.small)
	if err := h.registerClass(); err != nil {
		t.Fatal(err)
	}
	if err := h.createWindow(); err != nil {
		t.Fatal(err)
	}
	t.Logf("CreateWindowExW：hwnd=%#x", h.handle())

	add := uint32(nifMessage | nifIcon | nifTip | nifVersion)
	if err := h.pushIcon(nimAdd, add); err != nil {
		t.Fatalf("NIM_ADD：%v", err)
	}
	h.nidOn = true
	t.Logf("NIM_ADD = TRUE，cbSize = %d，GetLastError 读数：%s",
		uint32(unsafe.Sizeof(notifyIconData{})), lastErrText())
	if err := h.pushIcon(nimSetVersion, uint32(nifMessage|nifVersion)); err != nil {
		t.Fatalf("NIM_SETVERSION（版本 %d）：%v", notifyVersion4, err)
	}
	t.Logf("NIM_SETVERSION = TRUE，读数：%s", lastErrText())
	if err := h.pushIcon(nimModify, add); err != nil {
		t.Fatalf("NIM_MODIFY：%v", err)
	}
	t.Logf("NIM_MODIFY = TRUE，读数：%s", lastErrText())

	t.Logf("图标滞留通知区 %v，请核：是否透亮（无黑方块）、悬停提示是否截断正确", probeHold)
	time.Sleep(probeHold)

	if err := h.pushIcon(nimDelete, uint32(nifMessage|nifIcon)); err != nil {
		t.Fatalf("NIM_DELETE：%v", err)
	}
	h.nidOn = false
	t.Logf("NIM_DELETE = TRUE，读数：%s；此刻图标应已从通知区消失", lastErrText())
}

func probeRun(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Options{
			Tooltip: "lh 托盘探针 · Run 全路径",
			Icon:    probeIcon(),
		})
	}()

	time.Sleep(probeHold)
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run 返回非 nil：%v", err)
		}
		t.Log("ctx 取消后 Run 返回 nil（ADD / SETVERSION / MODIFY / DELETE 全 TRUE）")
	case <-time.After(20 * time.Second):
		t.Fatal("取消 ctx 后消息循环没退出——会留幽灵图标")
	}
	if current() != nil {
		t.Error("Run 返回后包级单例没释放")
	}
}

// probeNotifyDispatch 证的是回调链本身：从另一个 goroutine 合成一条版本 4 形制的通知消息投给
// 消息窗口，看 OnOpen 有没有真的在循环线程上被调起。左键路径不弹任何 UI，因此这条即便没人盯
// 屏也不会卡住；右键菜单那条会阻塞在 TrackPopupMenu 里，只能靠人手点，不在探针内。
func probeNotifyDispatch(t *testing.T) {
	var mu sync.Mutex
	hits := 0
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Options{
			Tooltip: "lh 托盘探针 · 回调投递",
			Icon:    probeIcon(),
			OnOpen:  func() { mu.Lock(); hits++; mu.Unlock() },
		})
	}()
	defer func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("Run 收尾：%v", err)
			}
		case <-time.After(20 * time.Second):
			t.Error("退出时限超时")
		}
	}()

	h := waitLive(t)
	if h == nil {
		return
	}
	r, _, _ := procPostMessageW.Call(h.handle(), uintptr(h.msgNotify), uintptr(iconID),
		uintptr(uint32(wmLButtonDblClk)<<16|uint32(ninSelect)))
	if r == 0 {
		t.Fatalf("PostMessageW 投递失败：%s", lastErrText())
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		got := hits
		mu.Unlock()
		if got > 0 {
			t.Logf("合成 NIN_SELECT 投递后 OnOpen 被调起 %d 次", got)
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Error("投了 NIN_SELECT 而 OnOpen 没被调起：回调链没通")
}

// waitLive 只读同步过的那两个量（单例指针与 hWnd）；nidOn 是循环线程的私有字段，跨线程读它
// 就是竞态，所以「NIM_ADD 成没成」由 Run 的错误返回承担，不在这儿窥探。
func waitLive(t *testing.T) *host {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if h := current(); h != nil && h.handle() != 0 {
			return h
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("10 秒内托盘消息窗口没起来")
	return nil
}

func TestQuitStopsRunWithoutContext(t *testing.T) {
	if os.Getenv("LH_TRAY_PROBE") != "1" {
		t.Skip("同 TestProbe：需要交互会话")
	}
	done := make(chan error, 1)
	go func() {
		done <- Run(context.Background(), Options{Tooltip: "lh 托盘探针 · Quit", Icon: probeIcon()})
	}()
	time.Sleep(2 * time.Second)
	if err := Quit(); err != nil {
		t.Fatalf("Quit：%v", err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run 返回非 nil：%v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("Quit 没能结束消息循环")
	}
}

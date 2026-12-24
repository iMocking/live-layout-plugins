//go:build !windows

package tray

import (
	"context"
	"errors"
)

// ErrUnsupported 是非 Windows 平台的固定答复。macOS / Linux 侧本件只保证编译面成立：
// 托盘的运行面（macOS 主线程 run loop、Linux 的 libappindicator 前置）按
// docs/design/single-binary-tray.md §5 记为未验证，别把它读成「三平台已支持」。
var ErrUnsupported = errors.New("tray: 系统托盘仅在 Windows 上落码并取证，当前平台不支持")

// Run 在非 Windows 上不碰任何系统状态，直接返回 ErrUnsupported。
func Run(ctx context.Context, o Options) error {
	return ErrUnsupported
}

// Quit 与 OpenURL 同形制：错误而不是 panic，好让调用方的收尾链不必为平台分叉。
func Quit() error {
	return ErrUnsupported
}

func OpenURL(url string) error {
	return ErrUnsupported
}

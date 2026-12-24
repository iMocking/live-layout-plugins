//go:build !windows

package tray

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// 非 Windows 分支只保证编译面成立（macOS / Linux 的运行面按规格 §5 记未验证）。
// 这条断的是「unsupported platform」这句承诺本身，跑法：GOOS=linux go test -c ./internal/tray。
func TestUnsupportedBranch(t *testing.T) {
	for name, err := range map[string]error{
		"Run":     Run(context.Background(), Options{Icon: make([]Pixel, IconPixels)}),
		"Quit":    Quit(),
		"OpenURL": OpenURL("http://127.0.0.1/console/"),
	} {
		if err == nil {
			t.Fatalf("%s 在非 Windows 上竟然返回 nil", name)
		}
		if !errors.Is(err, ErrUnsupported) {
			t.Errorf("%s 没返回 ErrUnsupported：%v", name, err)
		}
		if !strings.Contains(err.Error(), "不支持") {
			t.Errorf("%s 的错误文案没点明不支持：%v", name, err)
		}
	}
}

//go:build lh_no_enhancer

// 摘除档（`go build -tags lh_no_enhancer`）：enhancer 通道不接线，注册表拿到 nil 工厂后
// 继续给占位源（`source.RegistryOptions.EnhancerFactory` 的 nil 分支）。
//
// 状态面因此仍然诚实：`/status.source.built.enhancer` 念的是 unavailable，
// 而不是「已装但连不上」（DEC-96 §5 的可摘除断言）。
package transport

import (
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

func enhancerFactory(_ *logging.Logger, _ func() float64) func() source.Source {
	return nil
}

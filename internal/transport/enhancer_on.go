//go:build !lh_no_enhancer

// 非官方增强通道的接入面（DEC-96 Q1 = A 档：反向构建门，默认**含** enhancer）。
//
// 全仓只有本文件 import `internal/enhancer`。摘除构建（`-tags lh_no_enhancer`）时本文件整体
// 不参与编译，`enhancer_off.go` 把工厂换成常量 nil ⇒ 注册表继续给占位源、`internal/enhancer`
// 的代码与 brotli 依赖一起从产物里消失。这条边界是「可摘除性」的全部落点，别把它挪进 server.go。
package transport

import (
	"sync"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/enhancer"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

// enhancerFactory 返回**闭包持有的单例**工厂：注册表按通道缓存实例，但每次都调工厂，
// 造两份连接会违反「一条连接只允许一次 AUTH」之外的另一条纪律——同一房号只该有一条链路。
//
// now 只用于状态面的时间戳（本包不把自己的落盘位置告诉通道，DEC-96 §3 的禁边）。
func enhancerFactory(log *logging.Logger, now func() float64) func() source.Source {
	var once sync.Once
	var made *enhancer.Enhancer
	return func() source.Source {
		once.Do(func() {
			made = enhancer.New(enhancer.Options{
				Now: now,
				Log: func(level, msg string, fields *contract.Object) {
					if fields == nil {
						fields = contract.NewObject()
					}
					switch level {
					case "debug":
						log.Debug("enhancer", msg, fields)
					case "error":
						log.Error("enhancer", msg, fields)
					case "warn":
						log.Warn("enhancer", msg, fields)
					default:
						log.Info("enhancer", msg, fields)
					}
				},
			})
		})
		return made
	}
}

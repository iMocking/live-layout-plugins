// 启动器侧的单源常量（契约件 launchers.envKeys 族的 Go 镜像）
//
// 为什么落在这里而不是 `cmd/lh-dev` 里：dev 往 vite 子进程转发的那枚 env 键名与
// `apps/overlay/gateway-inject.ts` 的 `GATEWAY_PORT_ENV` 必须是同一件事——写成两份的话
// `--gateway-port` 与注入位就会分叉，而分叉是静默的（页面指回默认端口，横幅仍指着另一个数）。
// 漂移由 §6.3 的 Go 对账臂报红（`TestPackLauncherEnvKeys`）。
package contract

// GatewayPortEnv 是 dev → vite 的网关端口转发键名（对应契约件 launchers.envKeys.gatewayPort）。
const GatewayPortEnv = "LH_GATEWAY_PORT"

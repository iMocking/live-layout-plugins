// 启动器侧的单源常量（契约件 launchers.envKeys 族的 Go 镜像）
//
// 为什么落在这里而不是 `cmd/lh-dev` 里：dev 往 vite 子进程转发的那枚 env 键名与
// `packages/stage/src/vite/gateway-inject.ts` 的 `GATEWAY_PORT_ENV` 必须是同一件事——写成两份的话
// `--gateway-port` 与注入位就会分叉，而分叉是静默的（页面指回默认端口，横幅仍指着另一个数）。
// 漂移由 §6.3 的 Go 对账臂报红（`TestPackLauncherEnvKeys`）。
package contract

// GatewayPortEnv 是 dev → vite 的网关端口转发键名（对应契约件 launchers.envKeys.gatewayPort）。
const GatewayPortEnv = "LH_GATEWAY_PORT"

// ConfigDirEnv / DataDirEnv 是发行件形态覆写两枚目录的环境变量名
// （对应契约件 launchers.envKeys.configDir / dataDir）。
//
// 有了旗标为什么还要这两枚：服务账户、计划任务、以及同一个 exe 并跑两实例时，改命令行要动
// 快捷方式或 unit 文件，改 env 只要动一处；两条路的优先级写在 `paths.ResolveLaunchDirs` 里
// （旗标 > env > 仓库根 > exe 旁挂）。
const (
	ConfigDirEnv = "LH_CONFIG_DIR"
	DataDirEnv   = "LH_DATA_DIR"
)

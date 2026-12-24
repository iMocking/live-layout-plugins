# 单文件交付与系统托盘规格（草案 · **DEC-90 待签核，未落码**）

读者与用途：本件回答「打包结果是单文件启动 + 托盘常驻」这一形态要怎么在现盘落、会动到哪几处既有锁、哪些必须用户拍板。**本件不给代码、不改任何既有文件**；§8 的阶段与 §9 的未决项是签核轮的唯一议题清单。

- 现读基准：HEAD `392b507`（switch-4 docs 笔），`git status --porcelain` 为空；本机 `go version` = `go1.27.1 windows/amd64`本机为 Windows 单机（mac / Linux 的运行面在本机取不到证），`go.mod` 是 `module github.com/iMocking/live-layout-plugins` + `go 1.27`。取证时点 2026-12-24T09:1x–09:3xZ，产物 `dist/` 的构建时间是 2026-12-24T00:48Z（`lh-gateway.exe` 28,383,744 B）。
- 用户 2026-12-24 已裁的三项输入（AskUserQuestion 选项原形）：① 覆盖 **Windows / macOS / Linux 三平台**；② 配置与数据 **默认 side-car + 旗标可改**；③ 画面 **嵌进单文件、由网关 5310 发**。本件不得把这三项当待决项重复提问。
- 编号纪律：本件出现的 DEC / REQ / AC / T 号只作「本件写作时点的现读最大值 + 拟用号」，**引用前必须重算**（现读最大值：DEC 89、REQ 58、AC-A 71、`docs/03` 任务号到 T-5.4）。§9 的拍板项按本件自身编号（9.1…9.6）指代，不占仓内序列。

---

## 1. 「ollama 式」拆成六条可验证形态

| # | 形态 | 现盘差多少 |
|---|---|---|
| F1 | 一个可执行文件起全部服务，不要求 clone / Node / npm | 部分成立：`dist/gateway/lh-gateway.exe --serve` 已自包含（sqlite 走纯 Go 转译），**缺前端** |
| F2 | 直播姬里只填一个本机地址就能看到画面 | 不成立：网关不发前端，画面今天靠 vite 5173 / 5174 或外部静态托管 |
| F3 | 起完在系统托盘留图标（打开配置台 / 状态 / 日志 / 退出） | 完全不成立：仓内无任何托盘代码，`docs/` 全文 `托盘\|单文件\|systray\|go:embed` 0 命中 |
| F4 | Windows 上不弹控制台黑窗，日志仍可读 | 不成立：现产物是控制台子系统，横幅写 stdout；日志面已有 `LogExportPath` 可复用 |
| F5 | 配置/数据落在用户可预期位置，换目录不丢 | 不成立：路径锚在**仓库根发现**（§4） |
| F6 | 一条命令出三平台产物 + 可核对的产物清单 | 不成立：`scripts/build-go.mjs` 无 `--os/--arch`，且无 hash 清单判据（`docs/03` T-4.2 明写这条轴未落） |

## 2. 现盘事实（本轮逐字读过，不是推断）

- **HTTP 面只有一个挂载点**：`internal/transport/server.go` 的 `handleHTTP` 按 `isUpgradeRequest` → `/ws`、`isAPIPath` → `/api/*`、再进 `case StatusPath / LogExportPath / StatusStreamPath / "/" / "/index.html"` 的 switch，其余落 404 且回 `known: KnownPaths()`（`internal/transport/api.go` 的 `KnownPaths()` 手工列 `/`、status 三枚、`/ws (websocket)` + `APIPaths()`）。**`/` 与 `/index.html` 已被那五行纯文本横幅占住**，且 runner 侧 `parseGatewayBanner` 逐字抄横幅、`cmd/lh-gateway/cmd_test.go` 断其行 ⇒ 前端页**不得**占用 `/`。
- **非环回对端在所有 GET 路径前就被挡**（`handleHTTP` 在 switch 前调 `denyNonLoopback`），静态面天然继承这条。
- **Origin 白名单已经含本进程源**：`ConfigWriteStaticOrigins()` 是 live 5173 + console 5174 两枚，但 `ConfigWriteOrigins(port, host)` = 静态两枚 **+ `GatewayConfigOrigin(port, host)`**，而运行期与 `/status` 用的都是后者（`internal/transport/server.go`、`internal/transport/api.go` 各一处）。⇒ **页面搬进 5310 同源后 `config.apply` 不需要新增任何名单成员**；`internal/contract/contract_pack_test.go` 的对账臂也是按 `ConfigWriteOrigins` 取数，不受影响。本件推翻了起草前一轮我在口头回报里「必须扩白名单」的说法。
- **注入位是构建期写死的**：`dist/live/index.html` 与 `dist/console/index.html` 第 4 行都是 `<script>window.__LH_GATEWAY__="ws://127.0.0.1:5310/ws";</script>`，由 `packages/stage/src/vite/gateway-inject.ts` 产出（端口取 `packages/shared/src/ports.ts`，可用 `LH_GATEWAY_PORT` 覆写）。运行期解析顺序是 `?gw=` → 注入位 → `null`（`packages/stage/src/link/endpoint.ts`）。⇒ 端口漂移（`--port` / `--loose-port`）时**嵌入页面会连错端口**，这是本件 §3.3 要解决的唯一真新问题。
- **`base` 只有 live 一侧有**：`apps/live/vite.config.ts` 有 `const base = process.env.OVERLAY_BASE ?? "/"`，`apps/console/vite.config.ts` 无 `base` 配置；两侧 `outDir` 分别是 `../../dist/live`、`../../dist/console`。两棵树的 HTML 都用**绝对** `/assets/…` 引用产物。
- **播出面预算不吃 `base`**（本轮实测，反直觉但重要）：`dist/live/assets/` 四块 JS 里 `/assets/` 字面出现 **0 次**，资产路径只存在于 HTML（`index.html` 5 处、`probe.html` 4 处）；而 `test/bundle-purity.test.mjs` 的 `ON_AIR_LIMIT = 40960` 只量自有 JS chunk。本轮现读自有面 = `index-BIdWTuiz.js` 30,692 + `geometry-DTCLW9sy.js` 9,976 = **40,668 B（余 292 B）**，探针块 3,223 B 对 `PROBE_LIMIT = 4096`。
- **路径锚点是仓库根发现**：`internal/paths/paths.go` 的 `FindRepoRoot` 向上最多 8 级找带 `workspaces` 的 `package.json`，找不到就从起点退三级；`GatewayPaths()` 据此拼 `config/` 与 `data/`，`Overrides` 结构体的头注释明写「**无 CLI 开关能改配置目录，只有测试与 runner 注入**」。
- **启动器表是四枚**：`scripts/lib/go.mjs` 的 `GO_OUTPUT_DIR = "dist/gateway"`、`GO_COMMANDS = ["lh-gateway","lh-dev","lh-stop","lh-doctor"]`，`GO_BUILD_TARGETS` 由它展开；契约件 `launchers` 族（buildTargets / names / artifactRel / platformSuffix）与 `cmd/lh-doctor` 的 `workspaceExpected` 三枚表都按这套写死。
- **根 `build` 链的顺序是 shared → gateway → live → console**；`go:embed` 的硬约束是**模式不能越出包目录**（不接受 `..`），所以「embed `../../dist/live`」这种写法不存在，必须先拷进模块内。
- **没有任何 hash 清单类判据**：`test/*.mjs` 里 `sha256` / `createHash` 0 命中（只有两处同名 token 字面），所谓「9 件 / 16 件字节冻结」是测试注释里的基线读数而不是校验锁 —— 与 `docs/03` T-4.2 那句「『交付后 `dist` 被人改过』这条轴要 hash 清单类判据才咬得住」一致。

## 3. 静态面（F1 / F2）：两种形制，推荐 (a)

### 3.1 形制 (a)：前缀剥离 + 共享 `/assets` 解析（零改前端构建）

- `go:embed` 一个模块内目录（建议 `internal/webfs/pack/`，内含 `live/`、`console/` 两棵拷贝，整目录进 `.gitignore`），新增 `internal/webfs` 包对外给 `Resolve(kind, path)`。
- 路由：`/live/…` 与 `/console/…` 走目录→`index.html` 的补全（页面内引用是绝对 `/assets/…`，所以 `/assets/<name>` 单独一条：**先查 live 再查 console**，两棵拷贝的 basename 若重名即构建失败）；其余路径维持 §2 那条 switch 不动，`/` 仍是横幅。
- 产物字节不变 ⇒ `dist/live` / `dist/console` 的基线、`bundle-purity`、`live-dist` / `console-dist` 三件测试全不用重算。
- **代价（要点名）**：① 两个应用共用一个 URL 命名空间，靠内容哈希名不撞——这条必须由一条新机检兜（重名即红），而不是靠「哈希名很难撞」的直觉；② `KnownPaths()` 那枚 404 提示要新增成员，而它进契约件 `transport.knownPaths` 族 ⇒ 三值对账面要同步；③ embed 目录是构建期拷贝物，忘了先跑前端构建就会**静默发布一个没有页面的 exe**（§8 P0 的第一条红证就是打这一枪）。

### 3.2 形制 (b)：给两侧都设 `base`（`/live/`、`/console/`）

- 语义最干净（无跨树命名空间共享），且 `docs/03` T-4.1「base path 可配的静态构建」本来就是这条，只是那条的验收腿至今无人跑过（`docs/03` M4 现读段自陈）。
- **代价比看上去的小但不在预算上**：本轮实测播出面不吃 `base`（§2），但 HTML 字节会变、且 `test/console-dist.test.mjs` 与 `test/live-dist.test.mjs` 里按 `^assets/…` 写的正则要改成带前缀形制 —— 是测试面机械改动，不是预算争用。起草前一轮我把这条说成「可能吃掉 292 B 余量」，按本轮实测更正。
- 结论：**签核轮二选一即可，不必都做**；若只求「双击即用」，(a) 改动面更小且不动前端构建；若顺带想把 T-4.1 那一腿真正闭掉，(b) 更值。

### 3.3 端口漂移的注入位改写（两形制共用）

- Go 侧发 HTML 时把 `window.__LH_GATEWAY__=…` 那一行按 `servedPort` / `servedHost` 重写（`GatewayConfigOrigin` 已有剥括号/补括号的同一套 host 归一逻辑可复用），这样 `--loose-port` 之后页面连的还是真端口。
- 这条让「落盘产物」与「交付字节」在 HTML 一处不再逐字相等 ⇒ 必须在 `docs/04` 写清「冻结基线指落盘 JS/CSS，HTML 的运行期重写是有意行为」，否则将来某个字节比对判据会把它读成产物被篡改。

## 4. 路径面（F5）：仓库根 → side-car + 旗标

解析顺序（自上而下第一个命中生效）：

1. `--data-dir <目录>`（新增 CLI 旗标，进契约件 `cli` 族；同时给 `--config-dir` 留不留要拍板，见 §9.2）
2. 环境变量（键名进契约件 `launchers.envKeys` 族，与 `LH_GATEWAY_PORT` 同侧）
3. **exe 同目录**的 `config/` `data/`（`os.Executable()` 取目录；side-car 默认，符合用户 2026-12-24 裁决）
4. 现有的 `FindRepoRoot` 仓库根发现 —— **保留**，dev / 测试态靠它，撤掉会让 `go test ./...` 把配置写进临时目录之外

配套事实与代价：

- `internal/paths/Overrides` 已经有 `RepoRoot` / `ConfigDir` / `DataDir` / `RundownFile` 四个覆写位，本件只是给它接上真实入口，**不新增路径概念**。
- 首启动一次性迁移：exe 旁没有 `config/config.yaml` 而仓库根那份存在 → 复制过去并在日志里写明来源；已有则**绝不覆盖**（DEC-84/85 的原子写与 `config.local.bak` 语义照搬）。
- 需要改锚的面（逐条现读定位，落码时按符号名重找）：`test/ignore-face.test.mjs` 的仓内相对忽略判据、`.gitignore` / `.prettierignore` 里 `config/` 与 `data/` 那几条、`cmd/lh-doctor` 的配置面检查表、README 的「配置文件落点」节、`docs/02` DEC-84 / DEC-85 / DEC-87 里「仓根」措辞（这三条要按**修订**写而不是重写历史读数，遵循本仓「就地加注」纪律）。

## 5. 托盘面（F3 / F4）

- **入口形制**：拟新增第五枚 `cmd/lh-app`，而不是给 `lh-gateway` 加 `--tray`。理由：① macOS 的托盘要求主线程 run loop，`lh-gateway` 现在是「signal.Notify 前台常驻」模型，两者同进程会把无头 CLI 也拖进 GUI 线程约束；② Windows 消黑窗要靠 `-ldflags "-H windowsgui"`，那是**构建期子系统开关**，加在 `lh-gateway` 上会把 runner 逐字抄横幅那条链一起废掉。`lh-app` 出两个 flavor（GUI 发布版 / 控制台调试版），`lh-gateway` 一字不动。
- **依赖选型**：三平台已裁 ⇒ 需要 `github.com/energye/systray`（`fyne.io/systray` 的活跃分叉）。Windows 侧是纯 syscall，macOS 侧要 cgo + AppKit，Linux 侧要 cgo + `libappindicator`。⇒ **现在成立的「`CGO_ENABLED=0` 一处交叉编译三平台」这条纪律要按平台分裂**：Windows 仍可交叉，mac/Linux 必须各自本机（或对应 runner）编译。这条是本件最实质的代价，必须在 `docs/02` 与 README 同时写明，不得只写收益。
- 菜单项一律映射既有端点，不新造语义：打开配置台 → `/console/`（dev 态仍是 5174）、状态 → `StatusPath`、日志 → `LogExportPath`、退出 → 复用 `internal/proc` 账本 + graceful shutdown（`cmd/lh-stop` 的语义，**不得**新增第二套 kill 逻辑）。
- 未在本机验证（本机只有 Windows）：macOS 裸二进制的激活策略与图标显示、Linux 的 `libappindicator` 运行前置。按真机项登记进 `docs/04` B 组，不写「已支持三平台」。

## 6. 构建、embed 与产物命名（F6）

- `scripts/build-go.mjs` 扩 `--os/--arch/--flavor`，`GO_COMMANDS` 加 `lh-app`（→ 五枚，`test/build-outdir.test.mjs` 的计数锁与契约件 `launchers` 族同批改）。
- 前端构建必须**先于** Go 构建（embed 拷贝步在 `go build` 前把 `dist/live` `dist/console` 拷进 `internal/webfs/pack/`）⇒ 根 `build` 链从 shared → gateway → live → console 改成 shared → live → console → go。**这条顺序变更要单独登记**：现有 `npm run build` 的四段顺序在多处文档里被当现值引用，改序不能只改 `package.json`。
- 新脚本键拟名 `build:dist`（三平台发行件）+ `dist:check`（hash 清单校验），顺带闭掉 `docs/03` T-4.2 欠账里的「hash 清单」与「`npm run audit:bundle` 这个键仍未加」两条。
- 产物命名按仓内既有的 `release-packaging` 纪律走 desktop 轨：`desktop_<domain>_<os>_<arch>_<flavor>[_v<version>].<ext>`，落 `dist/desktop/`；**构建产物仍留 `dist/gateway`**，发行件与构建产物分两枚落点，docs 里不得混写。
- 版本注入 `-ldflags -X`，`lh-app --version` 与 `cmd/lh-doctor` 的指纹行同源。

## 7. 受影响的既有锁（签核轮请逐条确认，落码轮按符号名重找）

| 面 | 现读位置 | 影响 |
|---|---|---|
| `/` 横幅与 `parseGatewayBanner` | `internal/transport/server.go` + `cmd/lh-dev` / `cmd/lh-gateway` 测试 | 前端不得占 `/`；横幅行序不变 |
| `KnownPaths()` ↔ 契约件 `transport.knownPaths` | `internal/transport/api.go`、`internal/contract/contract_pack_test.go` | 新增静态路由成员要三值对账 |
| `ConfigWriteStaticOrigins` 恰两枚字面 | `internal/transport/loopback_test.go` | **不需要改**（§2 已述），本件不动白名单 |
| `GO_COMMANDS` 四枚计数锁 | `scripts/lib/go.mjs`、`test/build-outdir.test.mjs`、契约件 `launchers` | 第五枚入口 ⇒ 四处同批 |
| `cmd/lh-doctor` 的 `workspaceExpected` 三枚表 | `cmd/lh-doctor/main.go` + `main_test.go` | 单文件形态无 workspaces ⇒ doctor 要分「仓内模式 / 发行模式」两种读数 |
| `dist/live` 9 件 / `dist/console` 16 件基线 | `test/live-dist.test.mjs`、`test/console-dist.test.mjs`、`test/bundle-purity.test.mjs` | 形制 (a) 全不动；形制 (b) 改测试里的路径正则 |
| 播出面 292 B 余量 | `test/bundle-purity.test.mjs`（`ON_AIR_LIMIT`） | 本件两条形制都不吃它（§2 实测）；仍不得顺手抬上限 |
| 忽略面 `config/` `data/` `*.log` | `.gitignore`、`test/ignore-face.test.mjs` | side-car 后仓内仍跟踪模板，判据按 §4 改锚 |
| DEC-24 / DEC-41 的交付形式句 | `docs/02`（「不是 copy-and-run 交付包」「不得把根 `dist/` 写成可脱离仓库的交付物」） | 本件**修订**该结论：脱离仓库的交付物由 `dist/desktop/` 的 embed 发行件构成，仓内 `dist/` 仍不是 |

## 8. 分阶段落码（每阶段末尾跑全六道门 + 该阶段的注入红证）

- **P0 embed + 静态路由**（形制 (a) + §3.3 重写）：新包 `internal/webfs`、`handleHTTP` 两条 case、embed 拷贝步 + `build` 链换序。红证：① 掏空 embed 目录 ⇒ 构建必须**红**而不是静默出无页面的 exe；② 在两棵拷贝里造同名 basename ⇒ 冲突机检红；③ 把 `--port` 改成漂移值 ⇒ HTML 注入位断言随 `servedPort` 变。
- **P1 路径面**：`--data-dir` + env + side-car 默认 + 仓内回落，`cmd/lh-gateway` 的 flag 解析与契约件 `cli` 族同步。红证：把 exe 放临时目录、旁边无 config ⇒ 读不到配置要报 `missing`（不是崩）；仓内 dev 态仍能读到 `config/config.local.yaml`。
- **P2 `cmd/lh-app` + 托盘**：Windows 先行（纯 syscall 路径），mac/Linux 只保证**编译面**、运行面按 §5 记未验证。红证：菜单项 URL 生成函数逐条断（状态 / 日志 / 配置台三枚）。
- **P3 构建矩阵与发行件**：`--os/--arch/--flavor`、`dist/desktop/`、hash 清单、`npm run audit:bundle` 键落地。红证：手改一个产物字节 ⇒ `dist:check` 红。
- **P4 docs 面**：DEC-90 落 `docs/02`（含对 DEC-24 / DEC-41 的修订句）、REQ 新增「单文件交付」条、`docs/03` 新任务号（建议并到 M4 之后的 M6「桌面发行」而不是塞 T-4.x）、`docs/04` 新 AC + B 组真机项（mac/Linux 托盘）、README 启动面重写。

## 9. 待用户拍板

1. **§3 选形制 (a) 还是 (b)**（(a) 不动前端构建、(b) 顺带闭 T-4.1；二选一，不做两个）。
2. 是否给 `--config-dir` 单独开一枚旗标，还是 `--data-dir` 一个根目录管住 config + data + logs 三样（后者 CLI 面更小，本件默认后者）。
3. 托盘入口名：拟 `lh-app`（子命令 `lh-app` 默认起服务+托盘、`lh-app serve` 无头）。要不要同时保留 npm 薄壳键（`npm run app`）。
4. 三平台的**交付承诺强度**：macOS 未签名产物会被 Gatekeeper 拦，Linux 需 `libappindicator` 运行前置 —— 「三平台都出包」还是「Windows 出可用包、mac/Linux 出源码级产物并登记未验证」。
5. 单文件里 `persist`（P5b 的落库开关）默认值：发行态默认关（只本机清单）还是默认开。
6. 是否要开机自启 / 注册为系统服务（ollama 不做，本件默认**不做**）。

## 10. 明确不做

- 不引入 Electron / Tauri 壳：画面宿主是直播姬，托盘不需要自带浏览器内核。
- 不做安装器（MSI / pkg / deb）：先发 zip 形态的 side-car 目录。
- 不改 `ON_AIR_LIMIT` / `VENDOR_LIMIT`（只能用户拍板），不放宽任何现有扫描谓词。
- 不把 cgo 依赖带进 `lh-gateway`：GUI 约束只落在 `lh-app` 一枚。
- 不改 `ConfigWriteStaticOrigins` 的白名单成员（§2 已证不需要）。

## 11. 本件顺带发现的过期锚（登记，不在本件修）

- `packages/stage/src/link/endpoint.ts` 的头注释两处写 `apps/live/vite.config.ts` + `gateway-inject.ts`，而注入实现的现盘位置是 `packages/stage/src/vite/gateway-inject.ts`（`apps/live/` 下无该文件）。按 DEC-89 那条「派生出处注释」口径，这属**指向不存在文件的注释**，不是派生出处，应在下一轮 docs/注释批里改锚；本件不改。

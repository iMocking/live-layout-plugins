# live-layout-plugins · B 站直播姬排版插件

自用优先的直播姬排版插件：一层**透明叠加边框** + **实时房间数据 HUD** + **本机操作面**（当日计划清单、弹幕滚动、翻牌、阈值与音量、诊断）。观众可见层由直播姬的「素材 → 浏览器」承载，本机层只在主播这台机器上可见，不进入推流画面。

- 载体：npm workspaces 单仓，**只用 npm**（不使用 pnpm）。
- 前置工具链（`npm run doctor` 现查）：Node ≥ `package.json` 的 `engines` 下限、npm、以及 **Go ≥ `go.mod` 的 `go` 行**（现读 `1.27`）；除语言工具链外不需要全局安装别的工具。
- 数据通道：v1 只用**桩数据**跑通整条画面线；官方开放平台通道与非官方增强尚未落码（见「当前状态」）。
- 唯一需求与验收口径来源：`docs/01-需求说明.md`（`REQ-NN`）与 `docs/04-验收清单.md`（`AC-A-NN` / `B-N`）。本文件只写「怎么跑起来」和「现在到底有什么」，不复述需求。

## 目录构成

| 路径               | 角色                                                                                                                                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/live`        | 播出面（Vite + React 19 壳，DEC-82 / DEC-83）。`dist/live` 产物两枚实体入口：`index.html`（观众可见层，React 只包 `#stage` 容器）与 `probe.html`（alpha 探针）；源文件只留这两枚入口（`src/main.tsx`、`src/probe/`），旧 `ops` / `preview` / `editor` 已迁往 `apps/console`（DEC-86）                              |
| `apps/console`     | 本机操作面 SPA（Vite + React 19 + react-router 哈希数据路由，DEC-82 / DEC-86）。`dist/console/index.html` 一枚产物入口，三条 hash 路由 `#/editor`（主题编辑器）/ `#/ops`（本机运营面）/ `#/preview`（主题实时预览，整屏裸壳）；`/` 重定向 `#/editor`，未知 hash 404；dev 端口 5174，不进 `dist/live`、不进推流产物 |
| `apps/gateway`     | TS 原网关实现（**自 switch-3 起不在运行路径上**，源码与用例保留一个评审周期）；运行期网关是 Go 产物 `dist/gateway/lh-gateway`（源码在 `cmd/lh-gateway` + `internal/`）                                                                                                                                             |
| `cmd` / `internal` | Go 网关与四枚启动器：`cmd/lh-gateway`（网关）、`cmd/lh-dev`（整栈）、`cmd/lh-stop`（收尾）、`cmd/lh-doctor`（自检）；共用逻辑在 `internal/`（`launch` / `proc` / `contract` / `persist` / `eventstore` 等）                                                                                                        |
| `packages/stage`   | 共享渲染核 `@soforge/live-layout-stage`（P1，源码直出、`exports` 深路径）：播出面 / 探针 / 本机运营面 / 预览 / 编辑器共用的渲染与几何、HUD、主题、link 客户端，以及构建助手 `vite/gateway-inject.ts` 与 `vite/vendor-chunks.ts`（DEC-83 manualChunks）；CSS 不进 barrel，由各入口按深路径显式 import               |
| `packages/shared`  | 单一来源：设计令牌、槽位表、指标白名单、主题契约（`theme` 子路径）、配置 schema、事件 envelope、扫描规则；定义面 1 份、运行期 Go 实现按契约件对账                                                                                                                                                                  |
| `scripts`          | `build-go.mjs`（Go 四枚产物构建 / `--vet` / `--test`）、`run-go.mjs`（npm 薄壳转发）、`clean.mjs`、`generate.mjs`（含 `contract/gateway-v1.json`）、`lint.mjs`；旧 `dev.mjs` / `stop.mjs` / `doctor.mjs` 及 `lib/{dev,proc}.mjs` 只留一个评审周期、不在命令链上                                                    |
| `config`           | 本机配置与不上屏名单（见「配置」）                                                                                                                                                                                                                                                                                 |
| `docs`             | 四份治理文档：需求 / 技术方案 / 任务分解 / 验收清单                                                                                                                                                                                                                                                                |
| `test`             | 跨单元的 Node 自动化用例（契约件对账、产物纯净性、构建落点、薄壳、仓库扫描）；Go 侧用例在 `cmd/` 与 `internal/` 各包（`go test ./...`）                                                                                                                                                                            |

## 快速开始

```bash
npm install
npm run dev                           # 网关 + live / console 两枚 vite dev server 一起起（只绑 127.0.0.1:5173 / :5174 / :5310）
npm run stop                          # 收尾：只按账本结束自己起的进程，并复测端口是否释放
```

`npm run dev` 是 T-4.4 的启动面，现由 npm 薄壳 `node scripts/run-go.mjs dev` 转发到 Go 启动器 `dist/gateway/lh-dev.exe`：缺产物时先自动跑一次 `npm run build`，起完后在终端打一段**照抄区**——五枚入口（live 两枚 + console 三路由）+ `ws:` + `status:` 七行地址（DEC-83 起 live 只有 `index.html` / `probe.html` 两枚产物入口；DEC-86 起 console 三路由在 5174），逐字抄用。只想起页面用 `npm run dev:overlay`（起 live / console 两枚 vite、不起网关），只想起桩源用 `npm run stub`。不经 runner 的手工形制照旧可用：`npm run build` → `npm run start:gateway`（薄壳转发到 `lh-gateway --serve`）→ `npm run dev:overlay`。

在直播姬里添加「素材 → 浏览器」，地址填 `http://127.0.0.1:5173`。透明叠加只有**浏览器源**这条路（虚拟摄像头源没有 alpha 通道），这是本仓选型的起点，也是真机项 B-1 要决定性观测的东西。

起服务后本机可读的几处（前两条来自网关，后五条来自 live / console 两枚 dev server；runner 的照抄区已把入口 / ws / status 逐行打好）：

- `http://127.0.0.1:5310/status` —— 数据源与连接态、最近错误、心跳计时、事件计数、名单装载结果；P5a 起顶层多一枚 `storage` 块（10 键：`enabled` / `state` / `driver` / `reasonCode` / `written` / `dropped` / `writeErrors` / `lastErrorCode` / `lastWriteTs` / `schemaVersion`，默认 `state:"disabled"`）。
- 启动横幅里的 `ws:` 行 —— 与日志里的 `bound.wsUrl` 字面相等，照抄即可，不要手拼（runner 的照抄区就是逐字取子进程自己那行，不再另拼 `/ws` 尾段）。
- `http://127.0.0.1:5173/index.html` —— 观众可见层产物入口（React 壳只包 `#stage` 容器，DEC-82 / DEC-83）；直播姬浏览器源填根地址 `http://127.0.0.1:5173` 也落到它。
- `http://127.0.0.1:5173/probe.html` —— alpha / 内核能力探针产物入口（B-1 用）。
- `http://127.0.0.1:5174/#/ops` —— 本机运营面（console SPA 的 hash 路由，DEC-86）：T-2.1 入口 + T-2.2 当日计划 + T-2.3 弹幕滚动已落，会建一条 `view:"ops"` 连接收帧并把面板画出来，仍不请求 `/status`——那枚「被拒来源」计数等 T-2.7。`/` 自动重定向到 `#/editor`，未知 hash 落 404 页。dev server 必须以 `apps/console` 为 root 起（`npm run dev` 与 `npm run dev:overlay` 都由 runner 直跑 vite 可执行文件，root 正确）。
- `http://127.0.0.1:5174/#/editor` —— 主题可视化编辑器（M2c）：左侧逐项改「版式模板（`cyber` / `classic`）× 六套风格预设（`cute` / `tech` / `warm` / `game` / `cyber` / `ink`）× 覆盖（9 色 / 6 透明度 / 4 圆角 / 4 线宽 / 2 字体 / 背景档与位图 / 三张贴图（左右立绘 + cyber 的形象站位）/ 5 分区填充 / 文案与胶囊标签）」，右侧 iframe 内嵌 `#/preview` 实时收草稿（`postMessage`，只在本页渲染、不写盘不广播），「保存并广播」经网关 `theme.save` 写回并推给所有视图。
- `http://127.0.0.1:5174/#/preview` —— 主题实时预览（编辑器 iframe 与独立打开共用，整屏裸壳）：嵌在编辑器里画编辑器推来的草稿；独立打开时跟随后台网关广播的 `theme.state`（与上屏页同一条 store 订阅、同一套渲染控制器）。

旧→新入口对照（DEC-86；旧三页源文件与产物均已不存在）：

| 旧                                                 | 新                                                      |
| -------------------------------------------------- | ------------------------------------------------------- |
| `http://127.0.0.1:5173/index.html`（上屏）         | 不变（live）                                            |
| `http://127.0.0.1:5173/probe.html`                 | 不变（live）                                            |
| `http://127.0.0.1:5173/ops.html`                   | `http://127.0.0.1:5174/#/ops`                           |
| `http://127.0.0.1:5173/preview.html`               | `http://127.0.0.1:5174/#/preview`                       |
| `http://127.0.0.1:5173/editor.html`                | `http://127.0.0.1:5174/#/editor`                        |
| `http://127.0.0.1:5173/`（vite root → index.html） | 不变（live 的 `/` 仍是上屏页）                          |
| `http://127.0.0.1:5174/`                           | 自动 redirect `#/editor`                                |
| `dist/overlay/{index,probe}.html`                  | `dist/live/{index,probe}.html`                          |
| `dist/overlay/{ops,preview,editor}.html`           | 不存在；`dist/console/index.html#/{ops,preview,editor}` |

旧三页 URL 的深链不做重定向（5173→5174 换端口，旧书签本来失效）。

跑不起来先跑一次自检（Node / npm / Go 版本、端口占用、产物落点、目录可写、契约常量）：

```bash
npm run doctor
```

`dist/gateway/lh-gateway`（或 `npm run start:gateway` 薄壳）**不带 `--serve` 时只打印一次状态快照**，不会起 WS 服务；npm 侧 start 入口已带 `--serve`。

## 脚本一览

| 命令                                | 作用                                                                                                                                                |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run build`                     | 依次构建 shared → gateway（Go 四枚产物）→ live（React 壳）→ console（SPA），产物集中到仓库根 `dist/`（`dist/gateway`、`dist/live`、`dist/console`） |
| `npm run build:live`                | 只构建 live 的 Vite 产物到 `dist/live`（`index.html` + `probe.html`；`manualChunks: vendorChunks` 拆出 `vendor-react-*.js`）                        |
| `npm run build:console`             | 只构建 console SPA 的 Vite 产物到 `dist/console`（`index.html` + 路由 lazy chunk + `vendor-react-*.js` / `vendor-router-*.js`）                     |
| `npm run clean`                     | 清理构建产物（根 `dist` 与两枚 tsbuildinfo）                                                                                                        |
| `npm run gen` / `npm run gen:check` | 从共享包派生令牌 CSS、字段表与 `contract/gateway-v1.json` / 只比对不改写                                                                            |
| `npm run typecheck`                 | shared / stage / live / console 的 `tsc --noEmit` + Go 侧 `go vet ./...`（`vet:go`）                                                                |
| `npm run typecheck:console`         | 只做 console 的 `tsc --noEmit`                                                                                                                      |
| `npm run lint`                      | `lint:format`（Prettier）+ `lint:repo`（`node scripts/lint.mjs`）                                                                                   |
| `npm test`                          | **先 `npm run build` 再跑 Go 用例与全部 Node 用例**（`go test ./...` + 五个测试目录的 glob 见根 `package.json`）                                    |
| `npm run test:only`                 | 只跑 Node 用例、不重建（`npm run test:go` 单跑 Go 用例）                                                                                            |
| `npm run test:go`                   | `go test ./...`（经 `scripts/build-go.mjs --test`）                                                                                                 |
| `npm run doctor`                    | 本机运行环境自检（Go 启动器 `lh-doctor`）                                                                                                           |
| `npm run dev`                       | 一键起网关 + live / console 两枚 vite dev server（Go 启动器 `lh-dev`），端口被占**报错退出不顺延**                                                  |
| `npm run dev:overlay`               | 只起 live / console 两枚 Vite 开发服务器（`node scripts/run-go.mjs dev --no-gateway`）                                                              |
| `npm run stub`                      | 同上但显式带 `--source stub`（默认值不等于意图）                                                                                                    |
| `npm run stop`                      | 收尾：读系统临时目录的账本 → 复核命令行指纹 → 结束进程 → 复测端口；账本外进程一律不动手（`lh-stop`）                                                |
| `npm run start:gateway`             | 起网关（`node scripts/run-go.mjs gateway --serve`，转发到 `lh-gateway`）                                                                            |

## 门禁六道

| 闸门     | 命令                    | 判据                                                                                |
| -------- | ----------------------- | ----------------------------------------------------------------------------------- |
| 构建     | `npm run build`         | shared → gateway（Go 四枚）→ live → console 全通过，产物落点是仓库根 `dist/<app>`   |
| 派生一致 | `npm run gen:check`     | 生成的令牌表与共享包单一来源逐字节一致                                              |
| 类型     | `npm run typecheck`     | shared / stage / live / console 的 `tsc --noEmit` 零错误 + Go `go vet ./...` 零告警 |
| 格式     | `npm run lint:format`   | Prettier（`docs/` 与生成物、锁文件在 `.prettierignore` 内）                         |
| 仓库机检 | `node scripts/lint.mjs` | 9 条扫描规则 + 表外的 `color-single-source` = **10 条检查**                         |
| 自动化   | `npm test`              | Go 用例 + 五目录 Node 用例全绿（现读 337 条 / 30 件，`node --test`）                |

用例数只在一个口径下有意义：Node 侧对五个测试目录（`test/`、`apps/live/test/`、`apps/console/test/`、`packages/stage/test/`、`packages/shared/test/`）数行首的 `test(` 声明，现读 84 + 12 + 67 + 117 + 57 = **337**（文件数 11 + 1 + 5 + 8 + 5 = 30），与 `node --test` 汇总行的 `tests` 同形。2026-12-23 P5a（persist 核心，DEC-87）新增 `test/gateway-persist.test.mjs` 1 条（`test/` 82 → 84）与 `packages/shared/test/config.test.mjs` 2 条（`packages/shared/test/` 55 → 57），总数 333 → **337**、29 → 30 件；Go 侧 `func Test` 现读 **266** 枚（P4 时点 244 枚，`grep -rn '^func Test' cmd internal | wc -l`）。2026-12-23 P3 / P4（console-react，DEC-86）之后：P3 新建 `apps/console` 并迁入 `ops-entry` 等测试（`apps/console/test/` 5 件 67 条），`apps/live/test/` 由 5 件 74 收缩为 1 件 12，`test/` 75 → 82（新增 `console-dist` 2、`onair-purity` 3 等），`packages/shared/test/` 53 → 55；总数 319（P2 记录）→ **333**、25 → 29 件。2026-12-23 P2（live-react 第二段，DEC-82 / DEC-83）新增 `packages/stage/test/react-shell-boundary.test.mjs` 1 条、`test/bundle-purity.test.mjs` 12→14 条（三面分组口径 + 结构根因 / router 字面前哨），总数 316 → **319**、24 → 25 件（`test/` 73→75，`packages/stage/test/` 116→117）且 `test/overlay-dist.test.mjs` 改名 `test/live-dist.test.mjs`（6 条不变）。2026-12-23 P1 抽 `packages/stage` 后，6 件用例随共享核从 `apps/live/test/` 搬到 `packages/stage/test/`（`apps/live/test/` 11 件 184 → 5 件 74），并新增 `vendor-chunks.test.mjs` 6 条（`packages/stage/test/` 7 件 116），总数 310 → **316**、23 → 24。2026-12-23 switch-2 / switch-3（DEC-81）把 Node 测试面从四目录收成三目录：8 件 `gateway-*` 用例原样搬到 `apps/gateway/test/`（93 条），连同该目录既有的 3 件 70 条（`bootstrap` 14 + `persist` 33 + `stub-source` 23）一起退出 `npm test` 的 glob——它们是 TS 原实现的用例，源码与用例留一个评审周期、仍可单跑；`test/contract-pack.test.mjs` 14→10（派生族改走契约件对账，余下探测并回 Go 侧）、`test/dev-entrypoint.test.mjs` 13→3（启动面判据改由 Go `cmd/lh-*` 承载）、新增 `test/run-go.test.mjs` 4 条（薄壳判据）。相对改动前 HEAD 实测 483 条 / 33 件（`test/` 15 件 176、`apps/gateway/test/` 3 件 70、`apps/live/test/` 11 件 184、`packages/shared/test/` 4 件 53；README 此前写的 469 / 32 已经过期），净变化 −93 − 70 − 4 − 10 + 4 = **−173**。Go 侧 `func Test` P2 时点 232 枚（2026-12-23 P5a 现读 266 枚，`grep -rn '^func Test' cmd internal | wc -l`）。数字随每批用例变动（版本链 218 → … → 466 → 469 → 483 → 310 → **316** → 319 → 333 → **337**；469 到 483 的两跳是 README 当时未同步的旧账，见 `docs/design/react-split-persistence.md` 的现场读数），引用前现读，别把它当不变量。

一条纪律：每道闸门都必须**能响**。新增判据要配一次注入红证与一条对照臂，绿 run 只证明当时的步骤表。为了让门禁变绿而放宽规则、加豁免、删断言或抬高阈值，一律视为缺陷而不是修复。

## 配置

配置目录固定在 `<仓库根>/config`（Go 运行期 `internal/paths` 持有；TS `apps/gateway/src/paths.ts` 仅历史实现，没有命令行开关能改它）：

| 文件                       | 说明                                                                                                                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `config/config.yaml`       | 入库默认配置模板（全字段默认值 + `_doc` 逐字段说明 + `secrets` 占位，由 `npm run gen` 生成；DEC-84）                                    |
| `config/config.local.yaml` | 本机覆盖（只写需要改的键 + 真实 `secrets` + 内联的 `filter.rules` 名单；已被 `.gitignore`，启动时与模板深合并；缺失时按模板默认值运行） |

删除本机覆盖 `config/config.local.yaml` 网关不退出（按模板默认值运行）；连入库模板 `config/config.yaml` 也缺失时进入「未配置」态并提示从版本库恢复。配置可热改（`config.apply`）；不上屏名单内联在 `config/config.local.yaml` 的 `filter.rules`（DEC-85，多行正文，每行一条、`#` 注释、空行容忍、单条 ≤120 字符，模板默认空串 = 无名单），`filter.append` 写回该键，`config.apply` 的 `{"filter":{"reload":true}}` 重读盘（其余 filter 键按 `unknown-key` 拒绝；重读失败保留旧生效值）。**落盘统一收敛在 Go 的 `internal/persist`**（临时文件 + 原子改名 + 保留上一份可读副本；TS 侧 `apps/gateway/src/persist.ts` 保留一个评审周期、不在运行路径上）：清单（`rundown.save`）、不上屏名单（`filter.append`）与主题（`theme.save`，M2c）三条写帧都会写盘。**`config.apply` 的补丁仍只改运行期有效值、不写回文件**（它的落盘与 `config.applied` 回显帧属 `docs/03` 的 T-2b.2 主体，尚未落码）——所以与主题无关的运行期补丁在重启后回到 `config/config.yaml` 与本机覆盖 `config/config.local.yaml` 深合并后的内容。**主题是例外：`theme.save` 只改 `config/config.local.yaml` 的 `theme` 键**（其他覆盖键与尽量多的注释 / 键序保留；本机文件缺失时创建只含 `theme` 的覆盖文件），写盘前与模板 `config/config.yaml` 深合并、剥离 `secrets` 后校验；模板或本机覆盖损坏 / 字段非法时整帧拒覆盖（`reasonCode: "config-invalid"`，字段非法另带 `issues`），不改盘。入库模板 `config/config.yaml` 已带一份 `theme` 块（缺省 `cyber` × `cyber`，与旧画面等价）。**配置目录 2026-12-23 起为 YAML（DEC-84 / DEC-85）**：示例模板 `config/config.yaml` 入库、真值只写被忽略的 `config/config.local.yaml`（含内联名单 `filter.rules`）；读取只认 YAML，旧 `overlay.config.local.json` 已在一次性迁移后删除，`filter.path`、路径限域与独立名单 txt 已退役。

## 数据落库（P5a，DEC-87；默认关闭）

- **开关与配置键**：`config/config.yaml` 的 `persist` 段（`persist` 是第 10 个顶层键，`configFields` 现为 41 行）——`enabled` 默认 `false`（opt-in；关闭时不建 `data/`、不加载驱动）、`driver` 默认 `sqlite`（`sqlite` / `postgres`）、`dsnRef` 默认空串、`retentionDays` 默认 `0`（0 = 永久保留，>0 按事件 `ts` 清理更早行，sessions 不删）、`categories` 默认 `chat / gift / superchat / guard / follow / pin = true`、`enter / metrics = false`。`enabled && driver === "postgres" && dsnRef === ""` 配置校验报 `persist-dsn-ref-missing`。`persist.*` **不支持热改**（`config.apply` 补丁按 unknown-key 拒），开 / 关落库一律**改配置 + 重启网关生效**；不用旧 JSON 文件名。**P5a 阶段开关入口只有编辑 `config/config.local.yaml` 并重启网关**；console 的落库开关 UI 与 `storage.save` / `storage.state` 写帧归 P5b（DEC-88，**待落，尚未实现**）。
- **真值位置**：postgres DSN 只写 `config/config.local.yaml` 的 `secrets.databases.<dsnRef>.dsn`；模板 `config/config.yaml` 的 `secrets.databases.events.dsn` 是占位 `<postgres DSN>`（`ResolveDsn` 三态 `present / missing / placeholder`，`Bootstrap.Secrets` 只在内部传递，不进 `/status`、日志或 `session.snapshot`）。
- **sqlite 位置**：开启 sqlite 时落 `<仓库根>/data/events.local.sqlite`（`data/` 已 gitignore，WAL 旁文件同目录，纯 Go 驱动无 CGO）；三表 `events` / `sessions` / `schema_migrations`（版本化迁移）。关闭不删数据，文件与表原样在盘。
- **只读查询 API 与 CORS**（只绑环回；GET / HEAD；不推 WS / SSE）：`GET /api/events`（`limit` 默认 50 / 1..200、`before` 游标、过滤 `session` / `type` / `actor` / `since` / `until` → `{ok, items, nextCursor}`，按 `id DESC`）、`GET /api/events/count`（同过滤 → `{ok, total, byType}`，`byType` 恒含 11 型键）、`GET /api/sessions`（`limit` 默认 20 / 1..100 → `{ok, items}`）。禁用态三路径 503 `storage-disabled`；不可用 503 `storage-unavailable` 带 `reasonCode`；未知 `/api/*` 404 `not-found` 并带 `known` 清单。CORS 只对 `/api/*`：有 `Origin` 且不在 `ConfigWriteOrigins`（含 `Origin: null`）→ 403 `origin-not-allowed`；放行时回 `Access-Control-Allow-Origin` + `Vary: Origin`，不发 credentials / methods / headers，不支持 preflight（`OPTIONS` 405）；`/status` 不设 CORS 头。`/status.storage` 十键（`enabled / state / driver / reasonCode / written / dropped / writeErrors / lastErrorCode / lastWriteTs / schemaVersion`；`state` = `disabled / ready / degraded / unavailable`），`/status` 顶层键 15 → 16。
- **查询示例**（本机 curl / 浏览器直开）：
  ```bash
  curl -s "http://127.0.0.1:5310/api/events?limit=20&type=chat,gift"
  curl -s "http://127.0.0.1:5310/api/events/count?since=0"
  curl -s "http://127.0.0.1:5310/api/sessions?limit=10"
  ```
- **postgres 配方（未实机实测，欠账）**：本机无 Docker，只落了代码路径（DSN 代入、5s ping、同三表迁移），未连真实例。复测步骤：先备份 `config/config.local.yaml` → 起一个本机 postgres 容器（如 `docker run --rm -e POSTGRES_PASSWORD=<本机口令> -p 5432:5432 postgres:16`）→ 在本机配置写 `persist: { enabled: true, driver: postgres, dsnRef: events }` 并在 `secrets.databases.events.dsn` 填本机实例 DSN（占位不入库）→ `npm run build:go` 后起 `dist/gateway/lh-gateway.exe --serve --source stub --host 127.0.0.1 --port <空闲端口> --heartbeat 0` → 期望 `/status.storage.state=ready`、`driver=postgres`、`schemaVersion=1`、`GET /api/events` 200，重启后同一实例仍可查到此前 session 与事件 → 验证完恢复备份并清理临时库。完整步骤与期望读数见 `docs/04-验收清单.md` AC-A-68。
- **实测尺寸（2026-12-23 现读，哈希名只作现场注、不作锁定物）**：`dist/gateway/` 四枚 Go 二进制 `lh-gateway.exe` 28,332,032 / `lh-dev.exe` 10,754,048 / `lh-stop.exe` 5,647,360 / `lh-doctor.exe` 5,688,832 字节（P5a 引入 GORM 驱动后明显变大，构建后请以现读为准）；`dist/live` 9 件与 P4 逐字节一致：`index.html` 1,592、`probe.html` 1,279、`geometry-DJo-sGem.css` 3,048、`geometry-DTCLW9sy.js` 9,976、`index-B9WZZHbb.css` 27,718、`index-BIdWTuiz.js` 30,692、`probe-eZ9J6ZGZ.css` 1,168、`probe-pWqZEUu5.js` 3,223、`vendor-react-CrowJ5J7.js` 221,699；`onAirOwn` 40,668 / `vendor-react` 221,699 / `probe` 3,223 未变（`ON_AIR_LIMIT` / `PROBE_LIMIT` 未改）。

## 本机安全边界

- **只绑环回**：网关与 dev server 都只监听 `127.0.0.1`；绑定地址在 `listen()` 之前过 `evaluateBind()`。
- **Origin 白名单（REQ-47 / AC-A-54）**：四条写帧（`config.apply` / `rundown.save` / `filter.append` / `theme.save`）按来源判定——白名单成员是 Go 侧 `internal/transport/loopback.go` 的 `ConfigWriteStaticOrigins`（本机 dev server 静态源两枚：live `http://127.0.0.1:5173` 与 console `http://127.0.0.1:5174`，DEC-86）加本进程的网关自托管源（`ConfigWriteOrigins`），其余来源在该帧级整帧拒，不断连接，并按帧种计入 `hub.counters.configRejectedOrigin` / `rundownRejectedOrigin` / `filterRejectedOrigin` / `themeRejectedOrigin`（经 `/status` 外显）。被驳回的两个备选：握手期直拒、一次性本机 token。
- **边界不止一条，别读成完整收口**：① 缺 `Origin` 头按放行处理（非浏览器客户端不带可防伪的 Origin，本机进程本来就有本机权限）——这道门挡的是「同机的另一个网页」；② 直播姬内嵌页实际发出的 Origin 尚未实测，清单不全时本条按未闭合计；`file://` 的 `"null"` 形制白名单也表达不了；自定义 `--dev-port` / `--console-port` 的页面源也不在静态名单。③ 来源门槛只覆盖上面四条写帧：`action.pin` 不过来源门（只经 `buildPin` 校验候选编号存在且为提问类消息），读侧同样不设来源门——声明 `view: "ops"` 的跨源连接接入时仍会收到 `rundown.state`（含清单正文）、`session.snapshot` 与握手补发的 `theme.state`（主题本身广播给所有视图），此不对称在 `docs/02-技术方案.md` §9 已登记为待裁决项（读到 ≠ 写得到）。
- **名单内联在本机覆盖配置（DEC-85）**：不上屏规则正文位于 `config/config.local.yaml` 的 `filter.rules`，没有独立名单文件、也没有可指向目录外文件的路径字段；`/status` 的 `filter` 块只回六键（`exists` / `rules` / `skipped` / `parseErrors` / `loadedTs` / `detail`），不回显规则原文与文件路径。
- **只读查询 HTTP 面的来源门（P5a，DEC-87）**：`/api` 与 `/api/*` 同样只允许环回对端；只放行 `GET` / `HEAD`（其它方法含 `OPTIONS` 一律 405）。CORS 只对这一路由生效：带 `Origin` 的请求必须命中 `ConfigWriteOrigins`（live 5173 / console 5174 / 网关自托管源），否则 403 `origin-not-allowed`（`Origin: null` 同样拒）；放行时只回 `Access-Control-Allow-Origin` + `Vary: Origin`，不发 credentials / methods / headers，不支持 preflight；无 `Origin` 的本机请求放行；`/status` 忽略 `Origin` 且不设 CORS 头。P5a 没有新增 WS 写帧（四条写帧仍只有 `config.apply` / `rundown.save` / `filter.append` / `theme.save`）。
- **仓库内不出现真实房间号与凭据**：夹具与测试同样受限；`room-id-literal` 会拦 6–10 位数字字面量，但该规则的档位**不含 `docs/`**——文档面这条只有人工纪律。

## 当前状态

诚实版，以现盘为准（引用前请复核，行号不是稳定锚）：

- **已落码**：M0 骨架与令牌 / 契约 / 配置 / 自检；M1 的播出面主链（边框静态层、HUD 指标格图标化、四类事件与阈值过滤、不上屏名单、事件脉冲、断链降级）——**这句在 M1 当时的真相是「由桩数据驱动」**（`docs/03` M1 产出边界原话），运行期真数据通道是 2026-12-16 的第二棒才补的（见下两条），别把 M1 读成"那时就能连网关"；M2 的**网关侧与契约侧**（WS 广播、状态端点、配置热改、名单热加载、桩数据确定性、日志脱敏）；本机准入的 Origin 门槛；M2 的 **ops 入口骨架（T-2.1）**——P3 起落在 console SPA 的 `#/ops` 路由（`apps/console/src/pages/OpsPage.tsx` + `src/legacy/ops/`，DEC-86），两条分区判据的机检在 `apps/console/test/ops-entry.test.mjs`（随 ops 入口那笔 feat 提交入库，哈希可在 `git log --oneline` 里现取——**本文件是 `source` 扫描面，短哈希里的数字段会被 `room-id-literal` 判成房间号形制**，所以 README 不写哈希字面）；M2 的**第一条网关写盘通道（T-2b.2 前置，2026-12-16）**——写盘全部收在 `apps/gateway/src/persist.ts` 一枚模块里（现读该文件之外 `apps/gateway/src` 无 `writeFileSync`），清单 `data/rundown.local.json`、名单 `config/config.local.yaml` 的 `filter.rules`，上行 `rundown.save` / `filter.append`、下行 `rundown.state` 走单播（DEC-51；名单落点由 DEC-85 迁移）；M2 的**画面侧运行数据通道（T-1.4 / T-1.7 的运行期那一半，2026-12-16）**——`packages/stage/src/link/`（P1 前在 `apps/live/src/link/`；端点解析、WS 客户端、store 侧去重与 seq/id 单调守卫、只写文本与类名的 bind）+ `packages/stage/src/feed/feed.ts`，`ops/main.ts` 另起了一条 `view:"ops"` 的收帧连接（**收帧已画面板**：当日计划与弹幕滚动两块随 `68887db` 落码，DEC-57 / DEC-58；DEC-53 里「注入优先」的旧顺序与「无宿主注入」那条代价已被 DEC-54 / DEC-55 覆盖）；M2c 的**版式模板 × 风格主题与可视化编辑器（2026-12-22）**——共享契约 `packages/shared/src/theme.ts`（子路径 `@soforge/live-layout-shared/theme`：2 模板 × 6 只读预设、9 色 / 6 透明度 / 4 圆角 / 4 线宽 / 2 字体 / 背景三档 / 三张贴图（左右立绘 + `decor.figure` 形象站位）/ 5 分区 / 文案覆盖，`validateThemeConfig` / `resolveTheme` / `toThemeConfig`）；`packages/stage/src/theme/runtime.ts`（35 枚 CSS 变量，含 9 枚颜色 `-rgb` 通道（DEC-68）+ `data-template` / `data-style`）、`packages/stage/src/theme/stage.ts`（`structureKey` 同键只刷变量、键变重建并回填当前数据）、`packages/stage/src/classic/classic.ts`（`CLASSIC_LAYOUT` 五分区冻结坐标与 `data-region` / `data-filled` / `data-bbox`，绑定锚点与 cyber 同形）、`editor/` 与 `preview/`（P3 起位于 `apps/console/src/legacy/{editor,preview}`，经 `#/editor` / `#/preview` 路由可达：草稿模型、位图上传压缩、本地校验、`postMessage` 推草稿到内嵌 `#/preview` iframe，DEC-86）；网关 `theme.save` / `theme.state`（写盘保留他字段、广播 + 单播回执、握手补发，DEC-64）；测试 39 条 = shared `theme` 8 + overlay `theme` 16 + `gateway-theme` 15（overlay theme：DEC-77 后 14 → 15、DEC-78 后 15 → 16）；M2b 的**槽位与指标渲染源同源接缝（T-2b.1 前半，2026-12-23，DEC-79）**——`packages/shared` 里 `mergeSlotOverrides` / `slotCssVars` / `SLOT_COORDS` 三枚单一来源点成形，CSS 生成路径改经 `resolveSlots(overrides, computeHudSlots(tokens))` 出槽位变量（对入库产物**字节恒等**，`gen:check` 绿），指标渲染源 `defaultMetricCells(keys?)` 一族可接收生效键序、ops 层键改由类型面 `OVERLAY_METRIC_KEYS` 挡在编译期而非运行期过滤；**播出面仍未接配置消费**（`config.apply` 仍进 `ignored`），那半属 T-2b.1 未落部分，字节前置与三臂注入红证见 `docs/02` DEC-79 / `docs/04` AC-A-64；M4 的**启动面（T-4.4，switch-2 / switch-3 换载体）**——根脚本键名不变，五枚入口改为 npm 薄壳 `scripts/run-go.mjs` 转发到 Go 四启动器（`cmd/lh-gateway` / `lh-dev` / `lh-stop` / `lh-doctor`，产物落 `dist/gateway/`）；端口与入口表由契约件 `contract/gateway-v1.json` 的 `ports` / `launchers` 两族对账（shared ↔ 契约件 ↔ Go 常量三值），照抄区的 `ws:` / `status:` 逐字取自子进程横幅，收尾只按系统临时目录账本并先复核命令行指纹；机检分布在 `go test ./...` 与 Node 侧 `test/dev-entrypoint.test.mjs` / `test/contract-pack.test.mjs` / `test/run-go.test.mjs`（DEC-81）。
- **2026-12-23 P2（live-react 第二段，DEC-82 / DEC-83）**：`apps/live` 加 React 19 壳（`react` / `react-dom` + `@vitejs/plugin-react`，vite 7.3.8 配 `^5.2.0`），`src/main.tsx` 只渲染无 children 的 `#stage` 容器（`StageRenderer` 仍持 `stage.innerHTML`，compose / hud / frame / classic 零改动，`packages/stage/test/react-shell-boundary.test.mjs` 1 条守边界）；`vite.config.ts` 两输入（`index` / `probe`）、`outDir ../../dist/live`、`manualChunks: vendorChunks`；`index.html` 改 `<div id="root">`；`dist/overlay` 旧目录删除；`test/bundle-purity.test.mjs` 换形制为「`onAirOwn` < 40960 硬判 / vendor 组只记账 + 下限（待用户拍板 `VENDOR_LIMIT`）/ `probe` < 4096 且引用集无 `vendor-*` / `onAirTotal` 只记录」，并加结构根因与「`dist/live` 无 router 字面」前哨、`test/live-dist.test.mjs` 改名；`scripts/doctor.mjs`、`cmd/lh-doctor`、`contract/gateway-v1.json`（`launchers.overlayEntries` 两枚）、根 `build:live` / `typecheck:live`、README / docs 全部同步。
- **2026-12-23 P3 / P4（console-react，DEC-86）**：新建 `apps/console`（单 SPA：react-router 哈希数据路由 `#/editor` / `#/ops` / `#/preview` + 未知 hash 404；`/` 重定向 `#/editor`；`preview` 整屏裸壳；`?mode=` 切换已无），旧 `apps/live/{ops,preview,editor}` 源与测试迁入，`dist/console`（`index.html` + 路由 lazy chunk + `vendor-react-*.js` / `vendor-router-*.js`）由 `npm run build:console` 产出；console 端口 5174 三处单一来源（`packages/shared/src/ports.ts` 的 `DEFAULT_PORTS.console` / `consoleUrl()` ↔ `internal/contract/ports.go` 同源常量 ↔ 契约件 `ports.defaults` + `consoleUrlTemplate`）；Origin 静态白名单扩为 live 5173 + console 5174 两枚（`ConfigWriteStaticOrigins`，修订 DEC-44）；`lh-dev` / `lh-stop` / `lh-doctor` 双 vite（`--console-port`，账本 `console` 类，5174 入释放复测），契约 `launchers` 五枚入口（live index/probe + console 三路由，由两枚 vite 配置与 console 路由表现算）；AC-A-44 机检 runner 落码 `test/onair-purity.test.mjs`（`dist/live` 10 枚 console 页面字面 0 命中含 vendor + 下限臂 + 注入反例臂，AC-A-66）；路由/产物机检 `test/console-dist.test.mjs` 与 `apps/console/test/*`（AC-A-67）。
- **2026-12-23 P5a（persist 核心，DEC-87）**：`internal/eventstore` GORM opt-in 落库核心（sqlite 默认真集成；postgres 代码路径同批落、实机未实测欠账），三表 + 版本化迁移、旁路队列（1024 / 64 / 500ms）、按 `ts` 的可选 retention、失败隔离（`degraded` / `unavailable` 与 reasonCode）、`/status.storage` 十键（`/status` 顶层 16 键）；只读 `/api/events` / `/api/events/count` / `/api/sessions`（GET / HEAD、游标分页与过滤、CORS、禁用态 503）；`persist` 配置段（`configFields` 41 行 / 10 顶层键）与 `secrets.databases` 占位、`ResolveDsn` 三态；`cmd/lh-gateway` 仅在 `persist.enabled` 为真时创建并注入 store；真产物禁用态黑盒 `test/gateway-persist.test.mjs` 1 条；`npm test` 337/337、Go 16 包 ok、六道门 rc 0；手动黑盒（启用 → ready + sqlite 建文件 + `/api/events` 200；改回禁用重启 → 文件保留 + `disabled` + 503）见 `docs/04` AC-A-68。**console 落库开关 UI 与 `storage.save` / `storage.state` 写帧属 P5b（DEC-88，未落码）**。
- **未落码**：**配置补丁的落盘与回显帧（`docs/03` 的 T-2b.2 主体）**——DEC-51 的清单 / 名单与 M2c 的 `theme.save` 都走落盘通道（Go `internal/persist`），但 `config.apply` 的补丁仍然是**只改运行期有效值、不写回文件**（Go 侧写盘集中在 `internal/persist`；TS `persist.ts` 仅历史实现），且 `config.applied` 回显帧在全仓代码 / 配置件（现读 132 件，口径同上：`.ts` / `.mjs` / `.css` / `.html` / `.json`，不含 `docs/`、`README.md`、`dist/`、`node_modules`；上轮记的 117 件之后新增了 M2c 的 15 枚源件）0 命中，DEC-34 的「生效双证」至今只有一半；`.gitignore` 预留的 `data/` 与 `logs/` 两枚目录**在盘上仍不存在**（写盘要等第一次真保存才建；落库开启时会建 `data/events.local.sqlite`，默认关闭时不建，见 P5a 条与 `docs/04` AC-A-68）；**console 落库开关 UI 与 `storage.save` / `storage.state` 写帧（P5b，DEC-88）**尚未落码——当前开关只有编辑 `config/config.local.yaml` 的 `persist.enabled` 并重启网关；**ops 界面层剩下的六块业务面板（`docs/03` 的 T-2.4～T-2.8）**——入口壳是顶栏、分区带、三列共 8 块面板位与日志条（现读 `apps/console/src/legacy/ops/ops.ts` 的 `title:` 恰 8 条；此前那句「渲染态 11 枚挂载点」是面板挂载**之前**的读数）；**当日计划与普通弹幕（本机滚动）两块已落**（随 `68887db`，形制见 DEC-57 / DEC-58 / DEC-59 / DEC-60），仍缺的是：不上屏名单、提示音与阈值、翻牌候选与上屏、链路与诊断、跨场次持久化与重启恢复、链路控制；`layer: "ops"` 的指标键仍不渲染，ops 页也不请求 `/status`（「被拒来源」那枚计数因此还刻意 `hidden`，只读外显归 T-2.7）；M2b 配置台（`apps/console` 已建：P3 落三路由 SPA、P4 落 5174 端口与白名单，配置台面板本身仍未落）；M3 通道实现（Go `internal/source` 只有 `StubSource` 是真的，`open` / `enhancer` 返回占位实现）；M4 剩下的产物面只有**纯净性扫描脚本**（`audit:bundle` 仍未定义——现读根 scripts 28 键里没有它，属 T-4.2；一键启动那侧的 `dev` / `dev:overlay` / `stub` / `stop` / `doctor` 已落（Go 薄壳），见上一条）；M5 真机交接。
- **明确未闭合的验收项**：`AC-A-25` 产物纯净性扫描（判据齐、**承载脚本 `npm run audit:bundle` 未定义**，现盘等价面是 `test/bundle-purity.test.mjs` 的 14 条（`54a6a4c` 起含「产物面按值形制扫描三族」与其尺子校验两条，DEC-68 另增产物 CSS 不依赖 color-mix 一条；DEC-83 起 12→14 条，覆盖 `dist/live` 并含三面分组 / 结构根因 / router 前哨））、`AC-A-51` 亮场可读性不达标（阻塞闸门 G1 总签核）、`AC-A-16` 双层隔离（入口已落、六道门绿，但注入红证只到成员自报那一层，DOM 判据跑在产物层而非真浏览器）、`AC-A-54` 本机端点授权面（形制已落，白名单/帧级拒/缺头放行三臂已在真进程上各跑通一次；DEC-86 起静态白名单扩为 live 5173 + console 5174 两枚，但清单仍不全——直播姬内嵌页那个 Origin 仍未实测、`Origin: null` 表达不了）、`AC-A-55` 构建落点机检（端到端未复现、`APPS` 覆盖表硬编码）、`AC-A-56` 横幅地址真连一次（本批已量到「抄 runner 照抄区的 ws → 握手成功」这一半，**收帧那一半仍无读数**，且真机填地址那腿归 B 组）。

## 已知限制

- 一次 `npm run build:live` 会清空整棵 `dist/live`，靠「落点必须带应用段」这条 test 级机检拦形制；**「少写一段就会互删产物」没有端到端复现记录**，只有配置文本层的红证。
- 真机项（`docs/04` 的 B 组）必须由用户在装有直播姬的机器上回填，自动化跑不出 alpha 结论。
- 非官方来源的三项指标（看过 / 在线 / 粉丝数）默认关闭、只在 ops 侧渲染，且属 `enhancerOnly`。
- **ops 页不再只是壳，但只有两块面板是真读数**：8 块面板位里，**当日计划**与**普通弹幕（本机滚动）**已落（随 `68887db`，形制见 DEC-57～DEC-60），其余六块写的仍是「这块将来放什么」的说明文案——看见那六块里的数字别当成运行状态。顶栏两枚 chip 现在一枚接了（脏计数「待提交 N 项」，只在顶栏一处外显）、另一枚（被拒来源）仍刻意 `hidden`，因为它唯一的可消费源是网关 `/status` 的拒绝计数，而 `/status` 的只读外显归 T-2.7（DEC-58）。
- **主题是一套「生效主题」而非命名主题库**：版式模板 2 枚（`cyber` / `classic`）× 6 套只读预设（`cute` / `tech` / `warm` / `game` / `cyber` / `ink`），用户修改以「预设 + 覆盖」存在 `config/config.local.yaml` 的 `theme` 键（DEC-84 起；缺省 `cyber` × `cyber`，与旧画面等价——`renderOverlayFor` 对 `cyber` / `null` 的逐字节相同由 overlay 用例锁住）；没有保存多套主题、导入导出或命名收藏（REQ-48 明列未做）。经典模板的几何坐标冻结在 `CLASSIC_LAYOUT`，**不消费 `layout.slots`**——改槽位不会移动经典分区（T-2b.1 尚未接线）。
- **主题的自动化验证止于单元 / 静态层**：草稿模型、`structureKey`、锚点同形、网关写通道共 39 条用例（shared `theme` 8 + overlay `theme` 16 + `gateway-theme` 15，均为 `node --test`）；**浏览器级点按 E2E（交互改草稿 → 预览跟随 → 保存 → 上屏热更）与直播姬内嵌内核实测均未做**——那是 `docs/04` 的 B-10 人工腿，未验证前不得写成端到端已验。
- **主题位图素材只收内嵌 base64 data URI**：png / jpeg / webp / gif 四种 MIME，单张上限 6 万字符（`THEME_ASSET_MAX_CHARS`）、背景 + 三张贴图（左右立绘 + 形象站位）四张**共用** 18 万字符总池（`THEME_ASSET_TOTAL_MAX_CHARS` = 单张 × 3，DEC-77 加第四枚槽位时未抬池）；超限、外链 URL 或别的 MIME 一律被 `isValidThemeAsset` / `validateThemeConfig` 拒。编辑器上传时原图已在单张上限内就原样收下（GIF 动图不被重编码），超限才用 canvas 逐档缩小（最长边 720 → 40 px，质量 0.9 / 0.75，先 WebP、浏览器不支持编码时回落 PNG）；素材不落文件、不进资产目录。**额度可见**（DEC-78）：编辑器「背景与立绘」分区顶部的额度条显示四张各自的池内字符数、合计与余量，读数与校验器共用共享包的 `themeAssetLengths`（不是界面另算一遍）；`classic` 不渲染形象站位但那枚仍占池，额度条把它单列成「不渲染仍占额度」的提示。
- **页面现在不用手写查询参数就能连上网关**：三枚入口 HTML 面（live 的 `index.html` / `probe.html` 两枚 + console 的 `index.html`，P4 起 console 三条 hash 路由共用这一枚 HTML；两枚 `vite.config.ts` 都走同一 gateway-inject 助手）由 vite 在构建期注入一行 `window.__LH_GATEWAY__`（DEC-54），解析优先级是 **`?gw=` 查询参数 > 注入值 > 不建连**（DEC-55）——手写参数是覆盖手段，不再是必经步骤。两级都拿不到时页面进 `unconfigured`、**根本不建连**（不是重试失败），画面仍是零数据的完整画面；看到"画面正常但一动不动"，先确认注入有没有落地（在产物 HTML 里搜 `__LH_GATEWAY__`），再看地址栏。**构建侧的端口只认环境变量 `LH_GATEWAY_PORT`**：`--gateway-port` 只在 dev 侧由 runner（Go `lh-dev`）自动转发，静态托管要连非默认网关得写 `LH_GATEWAY_PORT=<n> npm run build`，否则注入指默认端口且**无声**（DEC-54 代价①）。绕过 runner 的旁路（`npm run dev --workspace @soforge/live-layout-overlay`、`npm run preview --workspace …`）**不会转发注入位环境变量**，页面注入会指默认端口（§9.7 项 h）。
- **本条已闭（2026-12-16 T-4.4）**：上一版此处写「`npm run dev:overlay -- --port <n> --strictPort` 的参数转发是坏的（npm 把端口号当位置参数，vite 拿它当 root，仍落默认端口），换端口只能直接跑 `node node_modules/vite/bin/vite.js …`，修它属 M4 未落」——现盘 `dev:overlay` 由 Go 启动器 `lh-dev` 直跑 vite 可执行文件（拒裸位置参数与 `--host`），换端口的正路是 `npm run dev -- --dev-port <n> --gateway-port <m> [--console-port <k>]`（`--port` 是 `--dev-port` 的别名）。**但换端口的代价没被修掉，也不该被修掉**：非默认 5173 / 5174 的页面源不在 Go 侧 `ConfigWriteOrigins` 的静态名单里（自定义 `--dev-port` / `--console-port` 都不在），`config.apply` 会被帧级拒，所以 runner 是**播报代价 + 端口被占即报错退出不顺延**，而不是静默换个端口让你以为写得住配置。历史教训照留：曾有一次误起绑在 `::1:5173`，那台机器上页面的 Origin 是 `http://[::1]:5173`，同样不在名单里——排障时别把它读成门槛误拒。

- **数据落库（P5a，DEC-87）的已知限制**：默认 `persist.enabled=false`（不建 `data/`、不加载驱动）；开启后 sqlite 固定写 `<仓库根>/data/events.local.sqlite`（WAL 旁文件同目录，`data/` 已 gitignore，纯 Go 驱动无 CGO）；**postgres 路径未实机实测**（本机无 Docker，欠账与复测配方见 `docs/04` AC-A-68）；入队队列满 1024 时非阻塞丢弃并计入 `dropped`（无无限缓冲 / 降级重试）；`retentionDays` 只按 `events.ts` 清理事件行、不删 `sessions`；查询 API 只读（无 DELETE / 全文搜索 / by-actor 聚合 / WS 推送）；CORS 只放行 `ConfigWriteOrigins` 且不支持 preflight、`Origin: null` 403；**P5a 没有 live DB 启停**，开关一律改 `config/config.local.yaml` 的 `persist.enabled` 并重启网关生效；**console 开关 UI 与 `storage.save` / `storage.state` 写帧属 P5b（DEC-88，未落码）**；落库数据文件不在版本库内，长期运行占用随事件量增长，需手动清理或靠 `retentionDays`。

- **ops 面板这一层的四条已知欠账**：① 本仓**没有分页器原语**，弹幕滚动只靠内存态裁剪，DOM 节点数随 `windowState().limit` 走；② `perView: 1` 时第二枚 ops 页会把第一枚挤掉（既有网关口径，是否改属用户裁决）；③ `windowState().clamped` 在真实网关路径不可达（配置校验在前，非整数与越界都到不了 ops），那句「配置值未原样生效，按 N 生效」几乎恒不出现，属纵深防御（DEC-57 代价）；④ 代码评审棒提的 8 条已随 `70a8471` 落码（产物新鲜度清单两处、`/ws` 三处字面的源文本对表、构建侧端口的注释与现状锁、`configured` 语义、`.gitignore` 真匹配腿、副本名幂等、纯端口值域、一枚空转断言换成真变异夹具），那三条的活证读数已由验收棒 `65abaaf1` 取到（转述登记：真浏览器逐字文案与真网关恒不可达、真进程保存→副本→`check-ignore` rc=0→杀→重启回显、`LH_GATEWAY_PORT=5399` 构建对照）；仍未闭的是 `npm run dev` 转发链的活体对照、「目标名本身是副本名」那一支、服务端整帧拒的界面复现，以及 ops 面板像素观感的用户签核（无头 Chromium 截图已交，签核归用户）。

## 开发约定

- 提交、推送、发布、部署只在授权下进行；本仓已给出「**每个阶段收口即提交并推送**」的常任授权，其余动作（发布、部署、清理历史、改 git 配置）仍需逐项授权。历史 append-only，不改写已推送提交（要修就补一笔并点名缺陷）。
- 不放宽、豁免或删除任何 lint / 门禁规则来换取绿。
- 状态类文案写「现读于何时」，过期就按实测改写并留历史时点；`docs/` 四件按任务授权更新，并行写同一文档时由 Leader 合并。

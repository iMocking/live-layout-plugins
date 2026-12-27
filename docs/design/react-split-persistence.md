# React 双工程拆分与 GORM 持久化设计

- 状态：设计草案（需求分析棒产出；待 Team Leader 拆棒、用户签核）
- 日期：2026-12-23
- 关系件：`docs/design/go-gateway-migration.md`（Go 网关 / 启动器 / 契约件规格）。本件立在它旁边并复用其 §9 的规则：`cmd/` 四启动器是端口 / 入口 / env 三族的另一侧，三族以 `contract/gateway-v1.json` 为单一来源。
- 施工前提（现读，2026-12-23，HEAD `924427b`）：并行 go-switch 棒正在改 `scripts/`、`package.json`、`test/`、`cmd/`、`internal/`、`README`、`docs/02·03·04`（工作树有 `contract/gateway-v1.json`、`internal/contract/secrets.go`、`scripts/lib/contract-pack.mjs` 等 M 项与 `cmd/lh-{dev,doctor,stop}/`、`internal/{launch,proc,contract/launcher.go}` 等未跟踪项）。**本文引用这些路径的读数都是快照；施工棒动手前须以现盘重读为准，发现与本文不符以现盘为准并在回报里点名。**
- 编号：本文出现的 DEC-81…、REQ-56…、AC-A-65… 均为**预留号**；落文档时现算（写时生效最大：DEC-79，DEC-80 待签核；REQ-55；AC-A-64；B-12）。若 DEC-80 先签核，全部后移一号。
- 单位口径：字节一律指**未压缩磁盘字节**（`statSync().size`）；gzip 只作记录（`zlib.gzipSync`），不作判定。

## §0 结论速览

| 预留编号 | 主题 | 裁决 | 一句话要点 |
| --- | --- | --- | --- |
| DEC-81 | 双工程边界 | 拆两工程 | `apps/live` ＝ 播出面 index ＋ 探针 probe（2 个 HTML 入口、无路由）；`apps/console` ＝ editor / ops / preview 三页合成一个 SPA（单 HTML 入口 + Hash 路由）；`apps/overlay` 经 `git mv` 纯搬移变为 `apps/live`；产物 `dist/live` / `dist/console`，`dist/overlay` 退场 |
| DEC-81 | 共享渲染核 | 新包 `packages/stage` | `@soforge/live-layout-stage`（源码直出，不用 tsc 产物）承接 22 个渲染 / 链路模块 + 2 个 vite 构建助手（`gateway-inject`、`vendor-chunks`）；**网关客户端不进 `packages/shared`** |
| DEC-82 | 路由形制 | react-router v8 + Hash | console 用 `createHashRouter` 数据路由（集中 routes 表、`children` + `<Outlet/>`、`handle`、`lazy`、`loader` redirect）；live **不装路由**；probe 保持独立 HTML + 纯 TS（不加 React、不加路由） |
| DEC-83 | 体积门禁换形制 | 三面口径 | 自有面（**本件写作时**上限 40960、拍板权在用户、未动 → 2026-12-27 DEC-103 抬到 49152 并加「基线 + 单批涨幅」两臂）／ vendor 面（**新上限待用户拍板**，拍板前只记录 + 下限 → 同由 DEC-103 结案，现落 `320 * 1024`）／ 探针入口 chunk（上限 4096，未动）；同批补 AC-A-44 的机检 runner |
| DEC-84 | console 端口 | 5174 | 三处单一来源（`DEFAULT_PORTS.console`、Go `contract/ports.go`、契约件 `ports.defaults`）；白名单扩至含 `http://127.0.0.1:5174`；**修订 DEC-44**（ops / preview 随 console 迁出 5173，5173 只留 live 两页 + 网关）；`lh-dev` 起第二枚 vite |
| DEC-85 | GORM 持久化 | opt-in 默认不落库 | 配置在 overlay 配置第 10 个顶层键 `persist`（**改文件 + 重启生效**，不可热改）；sqlite 默认 `<dataDir>/events.local.sqlite`，PG 经 `secrets.local.json` 的 `databases.<ref>.dsn`；**自带版本化迁移**（不用裸 AutoMigrate）；单 `events` 表 + `sessions` + `schema_migrations` |
| DEC-86 | 写入与查询面 | hub 旁路 + 只读 GET `/api/*` | 有界队列满则丢弃计数，**绝不阻塞播出面**；`/status.storage` 状态块 + 契约新族 `storage`；`/api/events`、`/api/events/count`、`/api/sessions`；白名单 Origin 才发 ACAO，否则 403；不推 WS、不引第三方迁移库 |

读数底座（本文所有数字的来源，施工时须当轮重取）：

| 量 | 现读 | 口径 |
| --- | --- | --- |
| node 用例 | **483 条 / 33 件** | 行首 `test(` 计：`test/` 15 件 176、`apps/gateway/test` 3 件 70、`apps/overlay/test` 11 件 184、`packages/shared/test` 4 件 53。**README 仍写 469 / 32，已过期** |
| Go 用例 | 入库 168 条 `func Test`；含未跟踪 WIP 204 条 | 行首 `^func Test` 计；WIP ＝ `cmd/lh-dev` 5、`internal/launch` 14、`internal/proc` 7、`cmd/lh-stop` 10，共 36；switch-2 入库前会变 |
| 播出面 JS | **40891**（上限 40960，余 **69**） | 2026-12-23 20:30 构建的 `dist/overlay`：`index.html` 引用的 5 块之和 ＝ client 8152 + geometry 1168 + index 878 + letterbox 21779 + metrics 8914 |
| 探针入口 chunk | **3258**（上限 4096，余 **838**） | 只被 `probe.html` 引用的 `probe-*.js` 一块 |
| 配置契约 | 顶层 9 键，展开 27 行 | `OverlayConfigFields`（Go）/ `OVERLAY_CONFIG_FIELDS`（TS）两份同源 |
| 编号最大 | DEC-79 生效（80 待签核）、REQ-55、AC-A-64、B-12 | 写时现算 |
| `.gitignore` | 28 行，含 `data/` 条；**无 go.sum 条** | `git check-ignore go.sum` rc=1（未忽略）；规格 §9.6 / §9.8 的「go.sum 被忽略」是旧读数 |
| `go.mod` | 已入库：`module github.com/iMocking/live-layout-plugins`、`go 1.27`、无 require | `go.sum` 盘上不存在 |

---

## §1 双工程边界与目录分层（DEC-81 / DEC-84）

### 1.1 现状（现读）

- 单一 vite 工程 `apps/overlay`：5 个 HTML 入口（index / probe / ops / preview / editor）写在 `rollupOptions.input` 表里，`outDir` 是 `dist/overlay`；`node_modules` 里没有 react / @types/react。
- 三页本机面（ops / editor / preview）与播出面在同一构建图里，靠「入口之间不互相 import」隔离（`apps/overlay/test/ops-entry.test.mjs` 用可达模块图断）。
- 端口只有 `DEFAULT_PORTS`（gateway 5310 / devServer 5173）；ops 与上屏页共用 5173（DEC-44）。
- 根 `package.json`：`build = build:shared && build:gateway && build:overlay && build:go`；`typecheck` 含 `typecheck:overlay`；`test` 的 glob 含 `apps/overlay/test/*.test.mjs`；`clean`（`scripts/clean.mjs` 删 `dist`）与 `dev`、`dev:overlay`、`stop` 均在。

### 1.2 页面归属

| 页面 | 工程 | HTML 入口 | 路由 | 产物 |
| --- | --- | --- | --- | --- |
| 观众可见层（上屏） | `apps/live` | `index.html` | 无 | `dist/live/index.html` |
| B-1 alpha 探针 | `apps/live` | `probe.html`（独立） | 无 | `dist/live/probe.html` |
| 主题编辑器 | `apps/console` | 单入口 `index.html` | `#/editor` | `dist/console/index.html` |
| 本机层运营台 | `apps/console` | 同上 | `#/ops` | 同上 |
| 主题实时预览 | `apps/console` | 同上 | `#/preview`（整屏、无外壳） | 同上 |
| 404 | `apps/console` | 路由 `*` 兜底 | 任意未知 hash | 不出 HTML 文件 |

归属理由：

1. 「观众可见」只有 index 与 probe 两页；ops 是本机层（DEC-2）、editor / preview 是后台工具（DEC-61），DEC-45 已定 console 独立端。
2. 拆开后 live 的引用图只剩上屏两页；AC-A-44「配置台不进上屏产物」从「同工程内的可达图断言」升级为目录级事实 + 机检 runner（§4.6）。
3. preview 与上屏共用 `StageRenderer` 与 link 客户端 → 共用部分放 `packages/stage`（1.4），不造成跨 app 相对路径 import。

**DEC-44 修订**：原裁决「ops 共用 5173」成立的前提是 ops 与上屏同工程、同 vite 进程。拆成两个工程后 ops / editor / preview 都在 console 的 5174，5173 只剩 live 两页：`ConfigWriteStaticOrigins()` 从 `[DevServerURL(5173)]` 扩为 `[DevServerURL(5173), ConsoleURL(5174)]`（`ConfigWriteOrigins(port, host)` ＝ 静态表 + 网关 self origin，形状不变）。

**现读事实（别照记忆写）**：`internal/transport/loopback.go` 的 `ConfigWriteStaticOrigins()` 目前**只返回 5173**；`5174` 在 `packages/shared/src`、`internal` 生产代码、契约件 `ports.defaults` 里 0 命中。扩白名单前 5174 不是成员。

5174 字面现读普查（施工逐处复核，不要按本文盲改）：

- `contract/gateway-v1.json` 的 `launchers.rejections` 向量（`["5174"]`、`["--dev-port","5174",…]`、`["--dev-port","5174","--gateway-port","5174"]`）——拒收理由是「裸位置参数 / 同值」，与端口号是否在名单无关，**向量仍成立**；console-react 棒加 `--console-port` 后按 `launch.SplitArgs` 同一套形制复核是否补向量。
- `apps/overlay/test/gateway-inject.test.mjs` 与 `apps/overlay/test/link.test.mjs` 的「源码不得出现端口字面」扫描（含 `\b5174\b` 一档）——**保持**：源码引用 `DEFAULT_PORTS.console` 而不是字面 5174，扫描仍应 0 命中。
- `docs/02-技术方案.md`（npm 转发缺陷例、strictPort 例）：举例文本，按「加注不改写」处理。
- `docs/04-验收清单.md` AC-A-54 状态段：`http://127.0.0.1:5174` 曾是「名单外源被帧级拒」的实测 Origin。该读数在**当时**成立；5174 进名单后按本仓「就地加注作废、不抹历史读数」的规矩在状态段追加（自 DEC-84 起 5174 为名单内；名单外臂改换未列端口如 `http://127.0.0.1:5199`）。
- `internal/launch/launch_test.go`、`cmd/lh-dev/main_test.go`、`cmd/lh-stop/main_test.go`、`internal/proc/proc_test.go`、`test/dev-entrypoint.test.mjs`、`scripts/dev.mjs` 注释里的 5174：样本端口（任取一枚非默认端口），多半不改；只看 `--console-port` 新样本是否撞义。
- gateway 家族测试的「名单外 Origin」统一用 `http://127.0.0.1:60606`（`test/gateway-server.test.mjs` 的 `FOREIGN`、`test/gateway-hub.test.mjs`）——不涉 5174，**不要**动它们。

### 1.3 目标目录树（只列施工相关）

```
apps/live/
  index.html  probe.html  vite.config.ts  tsconfig.json  package.json
  src/main.tsx            ← 原 src/main.ts 的 React 壳（§3.5）
  src/probe/{main.ts,probe.ts,probe.css}
  test/                   ← 由 apps/overlay/test 按归属分家而来（§7）
apps/console/
  index.html              ← 单入口：<div id="root"></div> + 一条 module script
  vite.config.ts  tsconfig.json  package.json
  src/main.tsx            ← createRoot + RouterProvider
  src/routes.tsx          ← 集中路由表（§2.3）
  src/layouts/ConsoleLayout.tsx
  src/pages/{EditorPage,OpsPage,PreviewPage,NotFoundPage}.tsx
  src/shell/editor-shell.html   ← 原 editor.html 的 <body> 标记（?raw 引入）
  src/legacy/ops/*        ← 原 src/ops/*（8 件）
  src/legacy/editor/*     ← 原 src/editor/*（4 件）
  src/legacy/preview/main.ts
  src/services/gateway.ts ← console 的 HTTP 查询封装（§5.9；v1 只落函数，不建 UI）
  src/stores/  src/components/  ← v1 空或极少（状态仍在 stage 的 vanilla store）
  test/
packages/stage/
  package.json  tsconfig.json
  src/index.ts            ← barrel（纯 TS 再导出）
  src/{compose.ts,geometry.ts,letterbox.ts}
  src/{feed,frame,hud,classic,debug,theme,link,styles,tokens}/…
  src/vite/{gateway-inject.ts,vendor-chunks.ts}
  test/
packages/shared/          ← 不动（不接收网关客户端，见 1.4）
dist/{live,console,gateway}/
```

### 1.4 共享包裁决：`packages/stage` 与「网关客户端不进 shared」

- **`packages/stage`**（`@soforge/live-layout-stage@0.0.0`，`"private": true`，`"type": "module"`，版本约定同 shared）承接 39 个 `src` 文件里的 **22 个**：`compose.ts`、`geometry.ts`、`letterbox.ts`、`feed/feed.ts`、`frame/{frame.ts,frame.css}`、`hud/{hud.ts,hud.css,icons.ts}`、`classic/{classic.ts,classic.css}`、`debug/{debug.ts,debug.css}`、`theme/{runtime.ts,stage.ts}`、`link/{bind,client,endpoint,store,transport}.ts`、`styles/base.css`、`tokens/tokens.css`（仍由 `scripts/generate.mjs` 生成，落点改到本包）。另有 vite 构建助手 2 件：`vite/gateway-inject.ts`（从 `apps/overlay/gateway-inject.ts` 原样迁入）与新 `vite/vendor-chunks.ts`（§4.2）。
- **源码直出，不设 tsc 产物**：`exports` 为 `{".": {"types": "./src/index.ts", "default": "./src/index.ts"}, "./*": "./src/*"}`；`"sideEffects": false`（CSS 由各入口显式 `import "@soforge/live-layout-stage/tokens/tokens.css"` 这类深路径引入，不放进 barrel——与今天「CSS 只在入口 import」的形态一致）。不经 tsc 的理由：CSS 不能进 tsc 产物图，且两端 `moduleResolution: bundler` 的 tsconfig 能直接读 TS 源码类型；根 `typecheck` 新增 `typecheck:stage`（`tsc -p packages/stage/tsconfig.json`，`noEmit`，`lib` 含 DOM）把类型关补回来。
- **探针树摇**：probe 入口只从 stage 取 `geometry` 等纯函数；barrel 无副作用 + `sideEffects: false`，Rollup 只留被引用模块（与今天 geometry 共享 chunk 同形）。**判据**：`probe.html` 的引用集不得出现 `vendor-*` chunk（§4.3），探针入口 chunk 仍 < 4096。
- **网关客户端不进 `packages/shared`**：`apps/overlay/src/link/` 是 DOM 绑定的浏览器链路客户端（`bind.ts` 写 DOM、`store.ts` 读主题快照），与 shared 的定位（零 DOM 的协议 / 令牌 / 校验纯函数，TS+Go 同源）冲突；shared 的 exports 五键与 `bundle-purity` 的纯净性断言建立在「shared 不携带浏览器运行时」上。放 stage 后 preview（console）与上屏（live）共用的正是这一份。
- 否决：新建 `packages/gateway-client` 单独包（只有 stage 一个消费场景，再拆包徒增 workspace）；否决：两 app 各留一份 link（复制漂移、测试双份）。

### 1.5 `dist/overlay` → `dist/live` 过渡与消费方清单

裁决：**不留并存期**。`live-react` 棒在「React 壳 + 闸门换形制」同一个 commit 里把构建落点改成 `dist/live` 并把下列消费方全改到新路径；P0（搬目录）、P1（抽 stage）两个 commit 期间 `dist/overlay` 与旧口径闸门原样不动。现读消费方（施工以 grep 现扫为准）：

| 消费方 | 现状用法 | 迁移动作（哪一棒） |
| --- | --- | --- |
| `test/bundle-purity.test.mjs` | `OVERLAY_DIR`、`DIST_DIR=dist/overlay`、`ENTRY_FACES` 五键、`ON_AIR_LIMIT`/`PROBE_LIMIT` | `DIST` → `dist/live`；faces 改二入口 + vendor 组（§4）（live-react） |
| `test/overlay-dist.test.mjs` | `DIST`、两枚入口挂载点断言（index 断 `id="stage"`、probe 断 `lh-probe-stage`） | 改 `dist/live`；`id="stage"` 断言改到 React 壳判据（§7.1）（live-react） |
| `test/build-outdir.test.mjs` | `APPS` 硬编码（overlay vite / gateway tsconfig），`withinDist===app.name` | overlay 项改 `{name:"live", config:"apps/live/vite.config.ts"}`；新增 `{name:"console", config:"apps/console/vite.config.ts"}`（两棒各改各项） |
| `test/contract-pack.test.mjs` | 读 `apps/overlay/vite.config.ts`、`apps/overlay/gateway-inject.ts`；`configFields` 27 行断言；家族下限表 | 路径改两 vite 配置 + `packages/stage/src/vite/gateway-inject.ts`（live-react）；27→41 行属 persist-gorm；入口派生属 console-react |
| `test/dev-entrypoint.test.mjs` | 读 `apps/overlay/vite.config.ts`；URL 不得含 `/apps/overlay/` | 路径改 `apps/live`（P0）；console 启动 / 入口属 console-react |
| `test/repo-scan.test.mjs` | `dist/overlay`、`apps/overlay/src/main.ts` 等夹具 | 夹具改 `dist/live`、`apps/live`（P0）；`isBuildOutput` 前缀 `dist/` 判定不变 |
| `apps/overlay/test/{frame-static,geometry,link,theme,feed,gateway-inject}.test.mjs` | `../` 相对根读源码 / 产物 | 随文件搬 `packages/stage/test/`（P1），根锚重校 |
| `apps/overlay/test/{ops-entry,ops-feed,ops-rundown,ops-collect}.test.mjs` | 读 vite 配置、`dist/overlay` 产物、`src/ops` | 搬 `apps/console/test/` 并按 SPA 改写判据（§7.2） |
| `apps/overlay/test/lint-scan.test.mjs` | 浏览器面 lint + `apps/overlay/src/tokens/tokens.css` 路径 | 搬 `apps/live/test/`，tokens 路径改 `packages/stage/src/tokens/tokens.css`；扫描面扩三处（§7.1） |
| `scripts/generate.mjs` | `rel: "apps/overlay/src/tokens/tokens.css"` | → `packages/stage/src/tokens/tokens.css`（P1） |
| `scripts/doctor.mjs` | `"@soforge/live-layout-overlay": "apps/overlay"` 映射、outs 含 `dist/overlay`、产物探针 `dist/overlay/index.html` | 映射路径 → `apps/live`（P0）；outs / 探针 → `dist/live`、`dist/console`（各棒同批） |
| `scripts/lib/scan.mjs` | `BROWSER_SURFACE_PREFIX = "apps/overlay/src/"` | 改成前缀数组：`apps/live/src/`、`apps/console/src/`、`packages/stage/src/`（P1 起分批加） |
| `scripts/lib/contract-pack.mjs` | 读上面两份文件派生 `overlayEntries`、`entryRoles`、`envKeys` | 派生源改两 vite 配置 + stage 的 gateway-inject；条目加 `app` / `urlPath`（console-react） |
| `scripts/dev.mjs`、`scripts/lib/dev.mjs` | `ROLE_BY_FILE` 五键、解析单 vite 配置 | 两工程两进程（§1.7） |
| `scripts/lib/repo.mjs`、`scripts/clean.mjs` | 注释里的 `dist/overlay`；`targets: ["dist", …]` | 注释改新目录；clean 不变 |
| `cmd/lh-dev/main.go` | `deps.overlay="apps/overlay"`、`roleByFile` 五键 | `apps/live`（P0）；console 进程与角色键（console-react，与 switch-2 协调） |
| `cmd/lh-doctor/main.go` | `writableOuts` 含 `dist/overlay`、探针 `dist/overlay/index.html` | 改 `dist/live` / `dist/console` |
| `README.md` | 产物目录、入口 URL 表、测试计数 469/32 | 全部重算重写（§6） |
| 根 `package.json` | `build:overlay`、`typecheck:overlay`、`test` glob `apps/overlay/test/*.test.mjs` | `build:live` + `build:console`、`typecheck:live` + `typecheck:console` + `typecheck:stage`、globs 换 `apps/live/test` + `apps/console/test` + `packages/stage/test` |

包名 `@soforge/live-layout-overlay` 是否改名：P0 **不改**（减 churn，doctor 映射只改路径）；若 console-react 批顺手改 `@soforge/live-layout-live`，doctor 映射与根脚本同批改。

### 1.6 端口三处单一来源（DEC-84）

| 落点 | 现状 | 增量 |
| --- | --- | --- |
| `packages/shared/src/ports.ts` | `DEFAULT_PORTS = {gateway: 5310, devServer: 5173}`；`gatewayWsUrl`、`devServerUrl` | 加 `console: 5174`；新增 `consoleUrl(port?)`；仍 `Object.freeze` |
| Go `internal/contract/ports.go` | `DefaultGatewayPort`、`DefaultDevServerPort`、`LoopbackHost`、`GatewayWsURL`、`DevServerURL`、`DefaultPorts()` | 加 `DefaultConsolePort = 5174`、`ConsoleURL(port)`、`DefaultPorts()` 增键 |
| `contract/gateway-v1.json` `ports.defaults` | `{gateway: 5310, devServer: 5173}` | 加 `console: 5174`（派生或断言同源） |
| `internal/transport/loopback.go` | `ConfigWriteStaticOrigins()` → `[DevServerURL(5173)]` | → `[DevServerURL(5173), ConsoleURL(5174)]` |
| `apps/live/vite.config.ts` / `apps/console/vite.config.ts` | `DEFAULT_PORTS.devServer` | live 用 `devServer`、console 用 `console`；两处都 `strictPort: true`、`host: LOOPBACK_HOST` |

`ports.defaults.devServer` 的键改名**不做**：2026-12-16 起 `devServer` 的语义是「直播姬素材地址」，沿用；console 另起 `console` 键。

### 1.7 `lh-dev` 怎么起两枚 vite

- 进程：live vite（cwd `apps/live`，`--port <devPort>`）→ console vite（cwd `apps/console`，`--port <consolePort>`）→ gateway。任一失败：报错退出并收掉已起的子进程（沿用现行为），不顺延端口（`strictPort` 已是真）。
- 旗标：现有 `--dev-port`（别名 `--port`）指 live；新增 `--console-port <n>`（默认 `DEFAULT_PORTS.console`）；`--no-gateway` 同时管两枚 vite；`--source` 不变。拒收向量按 `launch.SplitArgs` 同一套形制补（console 端口 = dev 端口 / gateway 端口 时拒）。
- 环境：`LH_GATEWAY_PORT` 同一份转发给两枚 vite（两页都要注入 `window.__LH_GATEWAY__`；注入钩子来自 stage 的 `vite/gateway-inject.ts`，两套 `transformIndexHtml` 同一函数）。
- 账本与停止：`state.json` 现有 `KindOverlay` 记 live vite（指纹 `vite`）；新增 `KindConsole`（指纹同为 `vite`，按 cwd / 端口区分）；`lh-stop` 两枚都结束、端口释放清单加 console。
- 契约 `launchers` 增量（**不并行改**：在 switch-2 的 launcher 改动入库后追加）：`devFlags` 加 `--console-port`；`pidFingerprint` 加 `console: "vite"`；`overlayEntries` 每项带 `app`（`live`/`console`）与 `urlPath`（文件路径或 `#/route`）；`names` 不加启动器（console 无独自分发启动器，是 lh-dev 起的第二枚 vite）。

### 1.8 依赖版本（2026-12-23 现查 registry；写进各自 `package.json`，lockfile 自生）

| 包 | 版本（range） | 落点 | 依据与坑 |
| --- | --- | --- | --- |
| react | `^19.3.1` | apps/live、apps/console 的 `dependencies` | registry latest；react-router 8.5.5 peer 要 `>=19.2.7`；传递 `scheduler ^0.28.0` |
| react-dom | `^19.3.1` | 同上 | 同上 |
| react-router | `^8.5.5` | **仅** apps/console | latest；v8 ESM-only、发布说明 Node ≥22.22.0（现 24.22.1）、**已移除 `react-router-dom`**（DOM 版 `RouterProvider` 走 `react-router/dom` 子路径）；传递依赖 `cookie-es ^3.1.1`、`@remix-run/route-pattern ^0.22.1` |
| @types/react | `^19.3.4` | live + console devDeps | latest |
| @types/react-dom | `^19.3.0` | live + console devDeps | latest |
| @vitejs/plugin-react | `^5.2.0` | live + console devDeps | **6.4.0 的 peer 要 `vite ^8.0.0`，与现盘 vite 7.3.8 不兼容**；5.2.0 peer 含 `^7` 可用 |

不装：vue 系、`@types/react-router-dom`（v8 已无此包）、任何替代构建器（RSBuild / webpack）、状态库（§3.4）。

### 1.9 `apps/overlay` → `apps/live` 的迁移姿势（P0，可逐字撤销）

- 一个 commit：`git mv apps/overlay apps/live` + §1.5 表里标注「P0」的路径串更新（vite `outDir` 仍是 `dist/overlay`、5 个入口不动、包名不动、行为零变化）。
- 可撤销性：`git revert` 该 commit 即回原态（无数据迁移、无产物格式变化）；P0 与 P1 之间无交叉依赖，任一 commit 单独 revert 不要求重做。
- 验收读数（与搬前全等）：node 用例 483/483（现算）、`npm run lint`、`npm run typecheck` 绿、`npm run build` 后播出面 40891 / 探针 3258 不变、Go `vet`/`test` 绿（含当时工作树状态，回报写明）。

---

## §2 路由组织（DEC-82）

### 2.1 选型

- **console**：`react-router` v8 数据路由（`createHashRouter` + `RouterProvider`）。理由：v8 的 route 对象 + `children` + `handle` + `lazy` + `loader` 与 vue-router 4 的集中式 routes 表几乎一一对应（2.2）；Hash 不需要任何服务端 rewrite（dist 静态托管、`file://` 打开、iframe 内嵌都成立）。
- **live**：**不装路由**，`package.json` 里没有 react-router。两个入口都是打开即渲染的单页，参数走 `location.search`（`parseFlags` 已是现成形制：`?debug=1`、`?safe=1`、`?gw=`）。
- **probe**：独立 HTML 入口（不是 SPA 的一条路由）。并进 live 单页会让探针带上 React 与路由运行时（破 `PROBE_LIMIT 4096`，现 3258 余 838），也违背探针「尽可能笨：透明底、静态标记、无数据、无网络」的既有不变量。probe **保持纯 TS、无 React、无路由**。
- 一句话：**需要路由的只有 console**（三页 + `/` redirect + 404）；live 与 probe 都不需要。

### 2.2 vue-router 4 → react-router 8 对照（施工照此写）

| vue-router 4 | react-router 8（`createHashRouter` 数据路由） | 本仓用法 |
| --- | --- | --- |
| `createRouter({ history, routes })` | `createHashRouter(routes)` | 集中 routes 表只在 `apps/console/src/routes.tsx` |
| `routes: [{ path, children }]` | route objects `{ path, children }` | `ConsoleLayout` 为父路由 |
| `<router-view/>` | `<Outlet/>` | `ConsoleLayout` 里渲染 |
| `path: "/", redirect: "/editor"` | `{ index: true, loader: () => redirect("/editor") }` | `redirect` 是 react-router 导出 |
| `path: "*"` | `{ path: "*", Component: NotFoundPage }` | 404 |
| `meta: { title }` | `handle: { title, nav }`（`useMatches()` 读） | NavLink 标签 / 标题从路由表取，不散落 |
| `:id` 动态段 + `useRoute().params` | `:id` 同形 + `useParams()` | v1 路由树未用动态段；形制留用 |
| `<router-link>` | `<NavLink>`（`isActive` / `className` 函数） | 顶栏三枚导航 |
| 异步组件 `() => import()` | 路由 `lazy: () => import("./pages/OpsPage.tsx")`（返回 `{ Component }`） | 三页按路由拆 chunk |
| `beforeEach` / `beforeRouteEnter` 守卫 | `loader`（可 `redirect` / 读数据） | 本仓**无登录态、无权限体系**：v1 不用 loader 做守卫，只有 `/` redirect 用 loader |
| `errorCaptured` / 路由级错误页 | `errorElement` + `useRouteError()` + `isRouteErrorResponse()` | `ConsoleLayout` 上挂 `ConsoleError` |
| `useRouter().push` | `useNavigate()` | 程序化跳转（v1 极少） |
| `useRoute()` 全量 | `useLocation()` / `useMatches()` | 导航高亮用 `useLocation` |
| `scrollBehavior` | `<ScrollRestoration/>` | 应用壳 + 面板，v1 不启用 |
| alias / 命名路由 | 无对应，**不引入**：用 `path` 数组或 `redirect` | — |

导入路径提醒：v8 只有 `react-router`（`createHashRouter`、`redirect`、`NavLink`、`Outlet`、`useLocation`、`useMatches`、`useRouteError`、`isRouteErrorResponse`…），DOM 版 `RouterProvider` 在 `react-router/dom`。

### 2.3 console 路由树（构造形制，直接可抄）

```
createHashRouter([
  { path: "/preview", lazy: () => import("./pages/PreviewPage.tsx"), handle: { title: "主题预览", bare: true } },
  {
    path: "/",
    element: <ConsoleLayout />,
    errorElement: <ConsoleError />,
    handle: { title: "控制台" },
    children: [
      { index: true, loader: () => redirect("/editor") },
      { path: "editor", lazy: () => import("./pages/EditorPage.tsx"), handle: { title: "主题编辑器", nav: "editor" } },
      { path: "ops",    lazy: () => import("./pages/OpsPage.tsx"),    handle: { title: "运营台",   nav: "ops" } },
      { path: "*",      Component: NotFoundPage },
    ],
  },
])
```

- **`/preview` 在布局外**：预览页是 1920×1080 整屏舞台（原 `preview.html` 的 viewport meta 语义），不加顶栏 / 侧栏；被 editor 的 iframe 以 `#/preview` 内嵌时同样无外壳。
- **`/` → `/editor`**：console 根就是编辑器（原 `editor.html` 是主工作台，DEC-75 的三栏外壳）。
- **404 在布局内**：未知 hash 落 `*`，保留顶栏可跳回。
- **页面挂载形态（孤岛）**：§3.5——React 页只渲染容器、`useEffect` 里调 legacy 模块导出的 `mountXxx()`、清理函数里收尾。`EditorPage` 的容器内容来自 `editor-shell.html?raw`（原 `editor.html` 的 `<body>` 标记；确认 body 内无 `<script>`）；`OpsPage` 渲染 `<div className="lh-ops" id="ops-root" data-lh-surface="ops">`（原 `ops.html` 同一棵）；`PreviewPage` 渲染 `<div id="stage" data-layer="stage" data-viewbox="0 0 1920 1080">`（原 `preview.html` 同一棵）。
- **预览 iframe**：编辑器里 `<iframe id="editor-frame" class="stage-frame" src="#/preview" title="实时预览">`——Hash 下相对 `#/preview` 对 dev（`http://127.0.0.1:5174/`）、dist 静态（`file:///…/index.html` 或 http 根）都成立。postMessage 协议（`lh: "draft"`、`lh: "ready"` + `CLASSIC_LAYOUT`）**一字不改**。
- 路径名 `editor` / `ops` / `preview` 与旧文件名同词，便于对照（URL 对照见 2.6）。

### 2.4 Hash vs Browser（裁决：Hash）

1. 产物是 `dist/console/index.html` 静态文件：`file://` 打开时 BrowserRouter 的 pathname 是磁盘路径，直接坏；Hash 不依赖服务端 fallback。
2. Vite dev（5174）与任何静态服务器下，刷新 `/console/ops` 都会 404，除非加 rewrite；`…/index.html#/ops` 刷新任何一页都成立。
3. 预览 iframe 相对 `#/preview` 与父页同文档 URL，天然同源同文档。
4. 代价：无逐路由服务端 URL（本仓没有需要索引 / 直链的服务端）；`?gw=` 查询串在 `#` 之前（`http://127.0.0.1:5174/?gw=ws://…/ws#/ops`），`resolveGatewayUrl(location.search, __LH_GATEWAY__)` 原样可用（只读 `location.search`）。
5. 否决 BrowserRouter 的附带理由：WebView / 直播姬内嵌对 history 状态兼容未知，本仓不押。

### 2.5 需要路由 / 不需要路由的判据

- 需要：console 三页 + `/` redirect + `*` 404 → react-router；`index` 与 `probe` 不需要。
- 机检判据（console-react / live-react 批新增，§7）：
  - `dist/live/**`（HTML + JS + CSS）字面 0 命中 console 特征（§4.6 的 AC-A-44 runner：`#/ops`、`#/editor`、`#/preview`、`createHashRouter`、`react-router`、`data-lh-surface`、`lh-ops`、`ed-app`、`ops-root`、`id="editor-frame"`、`useSyncExternalStore`）；
  - `dist/live/**/*.js` 无 `react-router` 特征（live 不装路由）；
  - `dist/console/index.html` 含 `<div id="root">`；`dist/console/assets` 存在 `vendor-router-*.js`（下限：路由进了独立 vendor chunk 而非混进页面 chunk）；
  - 原 `ops-entry.test.mjs` 的「`?mode=ops` 一族在源码与产物 0 命中」判据在 console 上保留并改口径（hash 路由可达 + 查询串切换 0 命中）。

### 2.6 旧 URL 对照（README / docs 同表）

| 旧 | 新 |
| --- | --- |
| `http://127.0.0.1:5173/index.html`（上屏） | 不变（live） |
| `http://127.0.0.1:5173/probe.html` | 不变（live） |
| `http://127.0.0.1:5173/ops.html` | `http://127.0.0.1:5174/#/ops` |
| `http://127.0.0.1:5173/preview.html` | `http://127.0.0.1:5174/#/preview` |
| `http://127.0.0.1:5173/editor.html` | `http://127.0.0.1:5174/#/editor` |
| `http://127.0.0.1:5173/`（vite root → index.html） | 不变（live 的 `/` 仍是上屏页） |
| `http://127.0.0.1:5174/` | 自动 redirect `#/editor` |
| `dist/overlay/{index,probe}.html` | `dist/live/{index,probe}.html` |
| `dist/overlay/{ops,preview,editor}.html` | 不存在；`dist/console/index.html#/{ops,preview,editor}` |

旧三页 URL 的深链不做重定向（5173→5174 换端口，旧书签本来就失效）；文档换表即可。

---

## §3 React 迁移策略（DEC-27 / 28 / 29）

### 3.1 锚定约束（照既有裁决，不重议）

- DEC-27/28：两端 React；不引 SSR 元框架；不搞「播出面零框架」。
- DEC-29：结构锚逐字保留；**保留纯函数返回 HTML 字符串的拼装路径**；播出面 React 化不得先于 B-1 内核探针读数回填（docs/04 B-1 现读：B-1f / B-1g 读数待补）；被拒四条：播出面零框架、体积闸门加「React 产物特征串」禁 token、SSR 元框架、只留截图。
- 代价要报：`ON_AIR_LIMIT` 是用户所有的数（DEC-52），不得为跑绿自改；抬上限须报三实测读数 + 构建命令 + 产物时间戳（§4）。

### 3.2 结构锚逐字保留清单（以 `packages/stage/test/frame-static.test.mjs` 为权威集合；该件原样搬家后必须全绿）

- 槽位分区：`<section … data-slot="…" data-bbox="x,y,w,h">`（classic 用 `data-region`）；`data-bbox` 逐项等于 `HUD_SLOTS` 表。
- 指标：`data-metric="…"` 锚点；`<span class="lh-cell-value">…</span>`；未提供值保持 em dash（不是 0、不是空白）。
- 层与画布：`data-layer="stage"`（挂载点）、`data-layer="frame"`（恰好 1 枚）、`data-layer="debug-safe"` 默认不存在、`data-viewbox="0 0 1920 1080"`、`data-contract="pending"`（HTML `<html>`）、探针 `data-probe="b-1"` 与 `lh-probe-stage`、ops `id="ops-root"` `data-lh-surface="ops"`。
- 边框 SVG：零文本节点、`aria-hidden`、几何只引 `--lh-slot-*` / 令牌；观众可见层无 ops-only 指标键（`watched` / `online` / `fans`）的渲染入口。
- 模板身份：`data-template="cyber|classic"`。
- **React 不碰这些串**：结构由 stage 的纯函数输出（同今天）；React 只拥有容器节点本身（`#stage` 等外层 div 的属性在 JSX 里逐字抄）。

### 3.3 纯函数返回 HTML 字符串 与 React 的共存边界

- `compose.ts` 的 `renderOverlay(debug)` / `renderOverlayFor(theme, debug)` 仍返回 HTML 字符串，`StageRenderer.apply()` 仍 `stage.innerHTML = …`；`createBinder()` 仍在 `innerHTML` 之后重挂；`applyThemeToRoot` 仍改根上 class / dataset。**不把这些改写成 JSX**（本批不做，也不是目标）。
- 边界规则（写进 `theme/stage.ts` 顶部注释 + 测试）：
  1. React 只到 `#stage` 节点本身为止：live 的 `<OnAirStage/>` 渲染 `<div id="stage" data-layer="stage" data-viewbox="0 0 1920 1080" ref>`（**无 children**），`#stage` 的子树归 `StageRenderer`（`innerHTML`）所有；
  2. React 侧不得对该 div 写 children、不得把 state 映射成其属性（props 常量）；
  3. 字符串层（compose / hud / frame / classic）不得 querySelector 到 React 管的容器之外去改节点；
  4. 两边不得在同一文本节点上写（`lh-cell-value` 的文本归 binder）。
- 探针面零 React（§2.1）：probe 仍走 `probe/probe.ts` 的 `mountProbe(document, window)`。

### 3.4 状态层：保持 vanilla store + `useSyncExternalStore`

- `link/store.ts` 的 `createStore()` 订阅模型、`LinkStore` / `StatusView` 原样迁入 stage 不重写；**不引入** Redux / Zustand / Jotai / Context 全局态。
- React 需要读 store 时（v1 只有 console 可能显示网关相位徽标这类点，**可后置**）：`useSyncExternalStore(store.subscribe, () => 稳定快照)`，快照取原始值 / 稳定串（如 `readSnapshotCore(store)` 的 key），避免每次返回新对象触发重渲染。禁止在 hook 里 `useState` 镜像 store。
- 孤岛（ops / editor / preview）内部状态仍是各模块自己的变量；React 页面不镜像、不接管。
- **不使用 `<StrictMode>`**（写进约束 + 注释）：孤岛挂载与 live 的 `client.start()` 不是幂等的，StrictMode 的 dev 双调用会起两条 WS 连接 / 重复挂监听。

### 3.5 文件归属总表（39 个 src 文件 + 入口层，逐文件）

| 去向（数量） | 文件 | 动作 |
| --- | --- | --- |
| stage（22） | `compose.ts` `geometry.ts` `letterbox.ts` `feed/feed.ts` `frame/{frame.ts,frame.css}` `hud/{hud.ts,hud.css,icons.ts}` `classic/{classic.ts,classic.css}` `debug/{debug.ts,debug.css}` `theme/{runtime.ts,stage.ts}` `link/{bind,client,endpoint,store,transport}.ts` `styles/base.css` `tokens/tokens.css` | 原样搬（只改相对 import 为包内路径）；tokens.css 由生成器写新落点；`gateway-inject.ts` → `vite/gateway-inject.ts` 原样（另计） |
| live（1 + 3） | `main.ts` → `src/main.tsx`；`probe/{main.ts,probe.ts,probe.css}` | main 重写为 React 壳（下）；probe 三件原样，import 改 `@soforge/live-layout-stage/…` |
| console（13） | `ops/{collect.ts,dom.ts,feedlist.ts,ops.ts,panels.ts,rundown.ts,ops.css,main.ts}`、`editor/{draft.ts,editor.css,image.ts,main.ts}`、`preview/main.ts` | 搬 `src/legacy/…`；三个 `main.ts` 导出 `mountXxx(): () => void`（机械包装：把模块顶层代码放进导出函数，末尾调原 `boot()`；返回清理函数） |
| console 新 | `main.tsx` `routes.tsx` `layouts/ConsoleLayout.tsx` `pages/*.tsx` `shell/editor-shell.html` `services/gateway.ts` | 新写（§2.3 / §5.9） |

**live 的 React 壳（`apps/live/src/main.tsx`）**：

- `<OnAirStage/>`：渲染 `#stage` div（属性逐字）→ `useEffect` 内按原 `main.ts` `boot()` 的顺序：`annotateStage(document)` → `createStore()` → `createStageRenderer(stage, store, {safeAreaDebug})` → `renderer.apply(null)`（**先画再连，REQ-14**）→ `applyLetterbox(stage, window)` → 订阅主题 → `createLinkClient({view:"overlay", url: resolveGatewayUrl(location.search, __LH_GATEWAY__), …})` → `client.start()`；cleanup：`client.stop()`（接口有则调）/ `renderer.dispose()` / 退订。
- 入口：`createRoot(document.getElementById("root")!).render(<OnAirStage/>)`（无 StrictMode）。
- `index.html`：`<body>` 由 `#stage` 改 `<div id="root"></div>`（`<html data-contract="pending">`、`<head>` 注入钩子不变）。**挂载点判据随之改**：`test/overlay-dist.test.mjs` 的 `id="stage"` 断言改成 `id="root"` + 产物 JS 含 `data-layer` 字面锚；`frame-static` 那套对 compose 输出的 `data-layer="frame"` 断言一字不动。
- probe 路径：`probe/probe.ts` 被树摇只带 geometry；探针入口 chunk 预算不变。

**console 三页孤岛挂载契约**：

| 页 | 容器（React 渲染） | 挂载 | 清理 |
| --- | --- | --- | --- |
| EditorPage | `dangerouslySetInnerHTML={{__html: editorShell}}`（`editor-shell.html?raw`＝原 editor.html 的 `<body>` 标记） | `useEffect` 内 `await import("../legacy/editor/main.ts")` → `m.mountEditor()` | 返回 cleanup：`client.stop()`、`window.removeEventListener("message"/"resize")`、`ResizeObserver.disconnect()`、`clearTimeout(noticeTimer)` |
| OpsPage | `<div className="lh-ops" id="ops-root" data-lh-surface="ops">` | `import("../legacy/ops/main.ts")` → `mountOps(root)`（原顶层 `opsCollector` / `opsLink` / `opsPanels` 搬进函数） | cleanup：`opsLink.stop()`、解绑面板监听 |
| PreviewPage | `<div id="stage" data-layer="stage" data-viewbox="0 0 1920 1080">` | `import("../legacy/preview/main.ts")` → `mountPreview()`（原 `boot()`，含 `message` 监听与 `ready` 回告） | cleanup：`client.stop()`、`removeEventListener("message")` |

- 三页均须**可重入**（mount → unmount → mount 不重复监听）：这是把顶层副作用改导出函数的目的；editor 的 `byId` 顶层常量（28 处起）随函数体内移（机械 diff，`git diff -w` 可读）。
- 文案随路由形制：`editor/main.ts` 的 `DEFAULT_FOOT_MSG`（「预览由 preview.html 实时渲染草稿」）与 `ops/ops.ts` 头部 `ops.html · 独立入口` 文案改指 `#/preview` / `#/ops`；其余文案不动（v1 只改必要文案）。

### 3.6 本批 DoD 与全量用例影响面

- 每根棒 DoD：根 `npm run lint`、`npm run typecheck`、`npm run build`、`npm run test`（含 `test:go`）全绿；`node --test` 总数**现算上报**（不引本文 483）；搬移文件报「逐文件行数 + 字节 diffstat」口径。
- 现状 483 条（33 件）拆分后的归属：`packages/stage/test`（live 侧 6 件搬家 + 新增）、`apps/live/test`、`apps/console/test`（原 ops 4 件改写 + 新 SPA 断言）、`apps/gateway/test`、`packages/shared/test`、`test/`；**不删断言，只改路径与判据口径**；改写判据处要写「旧判据 → 新判据」对照，旧断言不再有意义须点名原因。
- 本批**必做**：§1 的 P0 / P1 / P2（live-react）、§2 的 console 工程 + 路由 + 三页孤岛（console-react）、§4 闸门换形制 + AC-A-44 runner、§5 的 persist-gorm v1。
- **可后置**（写进 docs/03 后续批）：compose / hud 字符串改 JSX、孤岛内部 UI 改 React 组件、状态升 hooks、console 查询页 UI（v1 只落 API 客户端函数）、PG 实机验证、retention UI、SSE / WS 推送。

### 3.7 与 B-1 阻塞的关系（风险条目，见 §8 拍板项 3）

docs/04 B-1 现读：「B-1f 至 B-1h 是 M2b 播出面搬迁的前置读数：任一项未回填前，不得改播出面渲染实现（DEC-29）；…B-1f / B-1g 的探针读数仍待补」。**live 的 React 壳不改渲染实现**（compose / 字符串层零字节），但按字面守 DEC-29 的推荐做法是：B-1 读数回填前只落 P0 / P1 + console 工程；live React 壳等回填后再落。

---

## §4 体积门禁换形制（DEC-83，AC-A-44）

### 4.1 现盘读数（口径同 §0）

- 播出面 **40891** < 40960（余 69）＝ client 8152 + geometry 1168 + index 878 + letterbox 21779 + metrics 8914；探针入口 chunk **3258** < 4096（余 838）。
- 现闸门结构（`test/bundle-purity.test.mjs`）：`ENTRY_FACES` 五键 → `entryRefs()` 从产物 HTML 现读 `/assets/*.js` → `classifyJs(rel, refs)` 分组（onAir / probe / ops / preview / editor / sharedOffscreen / orphan）→ 各面字节；`ON_AIR_LIMIT = 40960`、`PROBE_LIMIT = 4096`；ops / preview / editor 只记录不设限；`sharedOffscreen` 与 `orphan` 必须为空；分组非空下限。
- 另有：CSS `color-mix` 0 命中门、值形制三族扫描（`VALUE_SHAPE_RULE_IDS`）、禁 token 门（`EXPLICIT_FORBIDDEN` / `MODULE_FINGERPRINTS` / `NODE_ONLY` 推导 + 下限）、结构根因门（「浏览器入口不再转发开发期模块」）。

### 4.2 `manualChunks` 规则（`packages/stage/src/vite/vendor-chunks.ts`，两 vite 配置共用）

按**包名**匹配（不写死路径前缀 / 版本号），从 `id` 里取包名段（兼容 `\` 与 `/` 两种分隔）：

1. `node_modules` 之外（应用 / 共享源码）→ 返回 `undefined`，让 Rollup 按引用图拆。
2. 包名 ∈ `{"react","react-dom","scheduler"}` → `"vendor-react"`。
3. 包名 ∈ `{"react-router","cookie-es"}` 或以 `@remix-run/` 开头 → `"vendor-router"`（react-router 8.5.5 的传递依赖现查为 `cookie-es ^3.1.1`、`@remix-run/route-pattern ^0.22.1`；升级大版本后按 lock 现读复核）。
4. 其它任何 `node_modules` 包（目前应为空集）→ `"vendor"`，兜底不漏第三方。

包名集合写成常量数组 + 注释写现查日期与 `npm view` 命令；结构根因测试断「vite 配置文本出现 `manualChunks` 且来自 stage 助手」。live 的 vite 配置也挂同一 `manualChunks`（live 只会有 vendor-react；若 live 引用图出现 vendor-router → 说明 live 引了路由器 → 红，见 4.6）。

### 4.3 新断言分面口径（`test/bundle-purity.test.mjs` 换形制）

- `ENTRY_FACES = { index: "onAir", probe: "probe" }`（`dist/live` 只有两枚 HTML）。分组：
  - `onAirOwn`：被 `index.html` 引用且 chunk 名**不**匹配 `vendor-*` 的 chunk 之和 → **上限 `ON_AIR_LIMIT = 40960` 的判定对象**（口径注释同步：自 DEC-83 起上限只量自有面，vendor 另计）。
  - `vendor`：被 `index.html` 引用且 chunk 名前缀 `vendor-` 的 chunk 之和（分 `vendor-react` / `vendor-router` / `vendor` 三行记录）。
  - `onAirTotal` ＝ onAirOwn + vendor（**只记录**，供「传输全量」读数与将来评估）。
  - `probe`：只被 `probe.html` 引用的 chunk（仍为入口 chunk 单独）→ **上限 `PROBE_LIMIT = 4096` 不变**。
  - `orphan`、`sharedOffscreen` 仍**必须为空**。
- **防假绿下限**（每条都写反例臂）：
  1. `onAirOwn` 非空且含 `index.html` 的入口 chunk；
  2. `vendor` 组 ≥ 1 个 chunk 且含 `vendor-react-*`——manualChunks 若静默失效，vendor 代码混入 onAirOwn → 自有面超 40960 当场红（第一道防线）；
  3. `probe` 非空，且 `probe.html` 的引用集**不含任何 `vendor-*` chunk**（探针不许被 React 污染）；
  4. 每面字节 > 0；CSS 门、值形制门、禁 token 门对**全部** `dist/live/assets/*.js`（含 vendor chunk）照旧跑；
  5. 结构根因：`apps/live/vite.config.ts` 的 `build.rollupOptions` 文本含 `manualChunks` 且从 stage 助手导入；probe 引用集不含 `vendor-`。
- **console 面只记录**（同现行 ops / preview / editor 的待遇）：新 `test/console-dist.test.mjs` 记录 `dist/console/assets/*.js` 每块字节与 vendor 拆分结果，不设上限；同时是 4.6 runner 的落点之一。

### 4.4 vendor 上限数值：不写死；怎么量、量哪几个数、怎么上报

- **不写死**：`VENDOR_LIMIT` 常量**不在本批预设**。拍板前闸门对 vendor 面**只记录 + 下限**（4.3 的 2/3/4），不设上限。
- **怎么量**：`npm run build`（或 `npm run build:live`）后 Node `statSync().size` 读 `dist/live/assets/*.js`；分组用 `dist/live/index.html` 的 `/assets/...js` 引用现读（与现行同口径）；gzip 用 `zlib.gzipSync` 只记不算。量三枚数：**vendor 合计**、**自有面**、**自有 + vendor 传输全量**（外加逐块明细与文件名）。
- **怎么上报**：施工棒交付报告写「构建命令 + `dist/live` 产物 mtime + 每块文件名 / 字节 + 三面合计 + gzip」；`bundle-purity.test.mjs` 里按 DEC-52 先例在 `ON_AIR_LIMIT` 旁续写读数链注释（带日期 + 口径）；用户拍板后把数值填进 `VENDOR_LIMIT` 并写判据测试。
- **拍板前闸门怎么办**：宁缺勿假——由「下限 + 结构根因 + 禁 token + 值形制」兜底；`onAirOwn` 的 40960 仍硬判。

### 4.5 迁移期（`dist/overlay` → `dist/live`）的闸门

- P0（搬目录）与 P1（抽 stage）：闸门里 `DIST` 仍 `dist/overlay`，`ENTRY_FACES` 五键、`ON_AIR_LIMIT 40960`、`PROBE_LIMIT 4096` **一字不改**；读数应逐字节一致（40891 / 3258）。若 P1 因 import 路径变化导致 chunk 拆分变化，允许字节微变，**但须 ≤ 各自上限并在回报里报新旧读数**；超限即停手回报，不得抬上限。
- live-react 的 P2（React 壳）**同一 commit**：`DIST_DIR` → `dist/live`、`ENTRY_FACES` 两键 + vendor 组、`build:overlay` → `build:live`、doctor / outdir / globs 全改、`dist/overlay` 不再产出（`emptyOutDir` 生效；旧目录由 `scripts/clean.mjs` 或构建自清）。
- `OVERLAY_BASE` 环境变量（`apps/overlay/vite.config.ts` 的 `base`）随 live 保留原名不改（文档登记）。
- 旧 `ON_AIR_LIMIT` / `PROBE_LIMIT` 注释里的「五入口分组」段**不改写历史**，只追加 DEC-83 换形制新段。

### 4.6 AC-A-44 机检 runner（现读：**未落码**，机检至今无 runner）

- 新件 `test/onair-purity.test.mjs`（**落在 console-react 批**，live-react 批只补 4.3 的「probe 引用集无 vendor-*」与「dist/live 无 router 字面」两条前哨——否则 console 未落地时 console 命中下限臂会假绿）：
  - 面：`dist/live/**` 的 HTML + JS + CSS 文本；判据两层：
    (a) 产物字面：`#/ops`、`#/editor`、`#/preview`、`createHashRouter`、`react-router`、`data-lh-surface`、`lh-ops`、`ed-app`、`ops-root`、`id="editor-frame"`；
    (b) 禁 token 类：`react-router` 模块特征、`useSyncExternalStore`（live 壳不用）；
  - 下限 / 反例臂：① 同一谓词在 `dist/console/**` 上必须**命中** ≥ 1（否则谓词恒假）；② 向夹具行注一枚 `#/ops` → 红再撤；③ 覆盖面下限（`dist/live` 至少 2 HTML + N JS 实扫）。
  - **不新增「React 产物特征串」禁 token**（DEC-29 被拒②）：`vendor-react-*` 在 `dist/live` 里是**允许**的（live 自己就是 React），禁的只是 router 与 console 页面特征。
  - 断言在 `npm run test` 的 `test/*.test.mjs` glob 里自动被跑（不新增 `audit:*` 脚本键，除非用户另指，见 §8 R-9）。

---

## §5 GORM 持久化规格（DEC-85 / DEC-86）

### 5.1 目标与不变量

- 目标：用户可**主动开启**把弹幕、礼物等事件流落库（sqlite 本机文件，或 Docker 的 PG）；之后可查询。
- 不变量：
  1. **默认不落库**：`persist.enabled` 缺省 `false` → 不建目录、不建文件、不加载驱动、`/status.storage.state = "disabled"`、`/api/*` 503 `storage-disabled`；
  2. **不阻塞播出面**：写入在 hub 广播之后旁路，有界队列满即丢并计数；数据库慢 / 坏不影响 WS 广播、不影响 `/status`、不影响网关启动；
  3. **开启只影响后续**（开启前事件不补录）；**关闭不删数据**（文件 / 表原样在盘）；
  4. **最小面**：v1 不加写帧类型（不动 `hub` 的 `InboundAPI` 与 WS 帧形制）、不加 console 开关 UI、不加第三方迁移框架；
  5. **不混进 Go 迁移批**：`persist` 相关契约增量（`configFields` 行、`storage` 族、`statusShape.top`）由 persist-gorm 棒在 switch-2 入库后追加。

### 5.2 配置面（overlay 配置第 10 个顶层键 `persist`，重启生效）

现盘 9 顶层键 27 行（`OverlayConfigFields` Go / `OVERLAY_CONFIG_FIELDS` TS 两份同源）。新增子树叶与默认值：

| 字段路径 | kind | 默认 | 说明 |
| --- | --- | --- | --- |
| `persist` | object | 整段可缺省（按默认值） | 数据落库开关组 |
| `persist.enabled` | boolean | `false` | 总开关；**opt-in** |
| `persist.driver` | string | `"sqlite"` | 枚举 `sqlite` / `postgres`（用 `pattern` + hint 的既有形制） |
| `persist.dsnRef` | string | `""` | `driver=postgres` 时必填；指向 `secrets.local.json` 的 `databases` 表键名 |
| `persist.retentionDays` | integer | `0` | `0` ＝ 永久保留；`>0` 保留天数（按 `ts`） |
| `persist.categories.chat` | boolean | `true` | `chat.raw` / `chat.cmd` |
| `persist.categories.gift` | boolean | `true` | `event.gift` |
| `persist.categories.superchat` | boolean | `true` | `event.sc` |
| `persist.categories.guard` | boolean | `true` | `event.guard` |
| `persist.categories.follow` | boolean | `true` | `event.follow` |
| `persist.categories.enter` | boolean | `false` | `enter.note`（进场量大，默认关） |
| `persist.categories.metrics` | boolean | `false` | `metric.like` / `metric.live` / `metric.extended`（高频，默认关） |
| `persist.categories.pin` | boolean | `true` | `pin.ask` |

- 行数：新增 **14 行** → 合计 **41 行**、顶层 **10 键**（`rootOrder` 末位 `theme` 之后追加 `persist`）。`ExampleConfigObject` / `config/overlay.config.example.json` 补 `persist` 默认段；`ExampleSecretsDocument` / `config/secrets.example.json` 补 `databases: { events: { dsn: "<postgres DSN>" } }`；`packages/shared/src/{config,secrets}.ts` 同源镜像同批改（`contract` / `gateway-config` 系列测试是两源相等的闸门）。
- **不新建配置文件**（否决 `config/persist.local.json`：等于另起一套配置与校验；且 `/status` 的 `bootstrap.config` 已带整份配置，网关 / 编辑器同处读）。
- 校验：`ValidateOverlayConfig` / `crossFieldIssues` 加一条：`enabled && driver === "postgres" && dsnRef === ""` → issue（码 `persist-dsn-ref-missing`，进 `issueCodes`）。
- **热改被拒**：`runtimecfg.PatchablePaths()` 不含 `persist.*` → 现有 unknown-key 通路回「该字段不支持热改」；即**改开关 ＝ 改配置文件 + 重启网关**（5.6）。

### 5.3 驱动与连接

- **sqlite（默认）**：`github.com/glebarez/sqlite@v1.11.0`（纯 Go：`glebarez/go-sqlite` → `modernc.org/sqlite v1.23.1`，**无 CGO / gcc**）。路径固定 `<dataDir>/events.local.sqlite`（`paths.GatewayPaths` 的 `DataDir` ＝ `<repo>/data`；`data/` 已 gitignore）。**v1 不做路径配置键**（免增路径越界收敛面）。启用时才 `MkdirAll(dataDir)`。DSN 形制 `file:<abs>?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)`；`sqlDB.SetMaxOpenConns(1)`（单写者，免 SQLITE_BUSY 抖动）；WAL 的 `-wal` / `-shm` 旁文件随 `data/` 忽略；命名沿用 `.local.` 惯例。
- **postgres**：`gorm.io/driver/postgres@v1.6.3`（→ `pgx/v5 v5.10.0`）。DSN 来自 `secrets.local.json` 的 `databases.<dsnRef>.dsn`（新表；`IsPlaceholderValue` 同款判占位）；Go 侧新增 `contract.ResolveDsn(secrets, name)`（`present` / `missing` / `placeholder` 三态，同 `ResolveCredential` 形制），TS 侧 `shared/secrets.ts` 镜像；判定口径：缺键、非字符串或去空白后为空串都归 `missing`（`dsn-missing`），只有非空占位形态才归 `placeholder`（`dsn-placeholder`）。连接超时 5s；失败不致命（5.8）。
- `driver` 非法值配置校验即拒；运行期只认两枚。
- 不引：`gorm.io/datatypes`、`gorm.io/plugin/*`、任何迁移 CLI / 库。

### 5.4 数据模型（GORM 模型 → 三张表；`time` 一律 int64 Unix 毫秒，不用数据库 timestamp，回避方言时区差）

**表 1 `events`**（单表存 11 型；否决 11 张分表：11 套迁移 / 查询 / 分页 + 交叉查询复杂，v1 单表 + JSON 够用）：

| 列 | 类型 | 约束 / 索引 | 说明 |
| --- | --- | --- | --- |
| `id` | uint64 PK autoIncrement | — | sqlite `INTEGER PRIMARY KEY AUTOINCREMENT` / PG `bigserial`（GORM 自适配） |
| `session_id` | string(32) | NOT NULL；与 seq 联合唯一 | 本次数据源挂载周期的会话 id（16 字节 `crypto/rand` → 32 hex，不引 uuid 依赖）；源重启换新 id |
| `seq` | int64 | NOT NULL | 信封 `seq` |
| `ts` | int64 | NOT NULL；索引 | 信封 `ts`（事件时间 ms） |
| `received_at` | int64 | NOT NULL | 网关收到并入库的时钟 ms |
| `type` | string(32) | NOT NULL；`(type, ts)` 复合索引 | 11 型之一（`EVENT_TYPES`） |
| `actor_open_id` | string | NOT NULL，default `""`；索引 | `actor.openId`（规范字段，缺则 `""`） |
| `actor_uid` | *int64 | NULL | 可选兼容位 |
| `actor_nickname` | string | default `""` | 信封有时才写 |
| `text` | text | default `""` | 可读文本（逐型见下表） |
| `payload` | text | — | **原始载荷 JSON 原样**（信封 `payload` 的 JSON 文本），不丢字段 |

唯一索引 `uq_events_session_seq (session_id, seq)`（幂等：`ON CONFLICT DO NOTHING`）；普通索引 `idx_events_ts (ts)`、`idx_events_type_ts (type, ts)`、`idx_events_actor (actor_open_id)`。

**11 型逐型的 `text` 与 `payload` 表**（`Normalized` 现读于 `packages/shared/src/events.ts`）：

| type | `text` 取值 | 留在 `payload` JSON 的型别字段 |
| --- | --- | --- |
| `event.guard` | `tier` | `tier`、`months?`、`text?` |
| `event.gift` | `""` | `giftName`、`coinValue`、`count` |
| `event.follow` | `""` | — |
| `event.sc` | `text` | `amount` |
| `chat.raw` | `text` | `origin`（`open` / `unofficial`） |
| `chat.cmd` | `text` | — |
| `enter.note` | `""` | — |
| `metric.like` | `""` | `total` |
| `metric.live` | `""` | `state`（`started` / `ended`） |
| `metric.extended` | `""` | `key`（`watched` / `online` / `fans`）、`value` |
| `pin.ask` | `text` | `refId` |

`text` 统一规则：`payload.text` 是非空字符串就取它；否则 `event.guard` 取 `tier`；其余 `""`。施工以 `EVENT_TYPES` 现读逐型对照；非事件的控制类帧（`ControlMessage`）不入库。

**表 2 `sessions`**：`id` string(32) PK；`started_at` int64；`ended_at` *int64（NULL ＝ 运行中）；`source` string(16)（当前生效源 kind）。一次数据源挂载周期 ＝ 一个 session：storage ready 后写入首行；源重启（`RotateSession(source)`）在事务内把旧行补 `ended_at` 并插入新 32 位 hex id 行，随后新事件写新 session，避免重启后重放 `seq` 撞 `uq_events_session_seq` 而静默丢失；首次进程挂载不轮换。优雅关停补当前 session 的 `ended_at`；异常死掉留 NULL（查询按 open 呈现，不修数据）。

**表 3 `schema_migrations`**：`version` int PK；`name` string；`applied_at` int64。

### 5.5 迁移策略（裁决：**版本化自带迁移**，不是裸 `AutoMigrate`）

- 形制：`internal/eventstore/migrate.go` 定义 `[]Migration{{Version, Name, Up func(tx *gorm.DB) error}}`；每版一个函数（内部可用 `tx.Migrator()` 建表），执行前读 `schema_migrations` 最大 `version`，只跑更高版本，每版一个事务（`tx` 内同时插 `schema_migrations` 行）。v1 只有 version 1。
- 理由：`AutoMigrate` 每次全量启发式（加列 / 加索引），不能表达数据迁移、不能记录版本、无失败回滚事务；本仓「原地升级」要求可审计的版本表。不引 golang-migrate / atlas（新依赖 + CLI，违反离线最小面）。
- `Migrate` 失败 → `unavailable`（`reasonCode: "migrate-failed"`），网关继续服务，**不自动重试**，事务回滚不留半套表。
- 并发：单网关进程独占库（PG 上两个网关并发迁移属不支持，文档登记）。

### 5.6 开关语义（谁改、何时生效、最小面）

| 问题 | v1 裁决 |
| --- | --- |
| 谁改 | 用户手改 `config/config.local.yaml` 的 `persist.enabled`（YAML 化后现盘名；旧草稿名 `config/overlay.config.local.json` 已被 DEC-84 取代），或 console `#/ops` 的「数据落库」面板切换（**2026-12-23 用户拍板「console 加开关」**；P5b 已落 **DEC-88**：`storage.save` / `storage.state` 写帧，只写 `config/config.local.yaml` 的 `persist.enabled`，不扩 `config.apply`、不热启停数据库）；live 字节冻结，零 `persist` 字面约束落在 `dist/console` |
| 何时生效 | **重启网关**（`loadBootstrap` 时读 → 决定是否 `Open`；console 开关同样只改配置；若要热启停另立 DEC） |
| 开启时 | `Open` → 连接（5s 超时）→ 迁移 → `ready`；只写之后的新事件；`sessions` 写首行（源重启轮换见 §5.7） |
| 关闭时 | 不打开、不建目录、不读驱动；`/status.storage` 为 disabled 快照；`/api/*` → 503 `storage-disabled`；**已有数据原样在盘**，再次开启后可查（新 session 追加，旧数据仍可查） |
| 是否外显 | `persist` 在 overlay 配置里 → 随 `bootstrap.config` 出现在 `/status`；`dsnRef` 是引用名不是密钥，可外显（同 `room.idRef`）；**DSN 原文永不外显** |
| 产物 | `dist/console` 全产物零 `persist` 字面（P5b 实读；React 生产包内部空操作属性改写为同键名 Unicode 转义，运行期属性名不变）；`dist/live` 字节保持冻结基线，但 `vendor-react-CrowJ5J7.js` 内有一处 React 内部 `persist:function(){}` 字面（原本就存在，未改），旧句「live 产物天然不含」不成立 |

> 2026-12-23 用户拍板修订（本表按此生效）：原裁决「重启生效、无 console 开关按钮」改为**console 加开关**（用户明确选择）；「重启生效」与「产物不含 persist 字面」维持；开关写路径与落码归 persist-gorm 批。
>
> **2026-12-24 P5b 落地注（DEC-88 / AC-A-70）**：写路径定为新控制帧 `storage.save {enabled: boolean}`（ops / editor → 网关）与 `storage.state`（网关 → 单条 ops / editor 连接）；只写 `config/config.local.yaml` 的 `persist.enabled`（保留其它覆盖键 / `secrets` / 键序 / 注释，原子写 + `config.local.bak`），ops / editor 握手补发一条，**重启网关后生效**、不热启停数据库。`CONTROL_TYPES` 13 / `WIRE_TYPES` 24，跨源写帧由帧级来源门拒并只计 `storageRejectedOrigin`。测试与黑盒读数见 `docs/04` AC-A-70；`dist/console` 零 `persist` 字面，`dist/live` 字节不变。

### 5.7 写入路径与背压（不阻塞播出面是硬约束）

- 接入点：`internal/transport` 的 `attachSource`（`src.OnEvent → hub.BroadcastEvent` 的同一回调）：**先** `hub.BroadcastEvent(env)`，**再** `if s.sink != nil { s.sink.Enqueue(env) }`。`Enqueue` 永不阻塞：`select { case ch <- env: default: dropped.Add(1) }`（原子计数）。
- 解耦：`transport` 定义窄接口（`EventSink { Enqueue(…) }` + `Status()`），`eventstore.Store` 实现；`transport` 不 import `eventstore`（cmd 里组装注入）；`eventstore` 不 import `hub` / `transport`（同 `internal/persist` 的既有纪律）。
- 队列与批写：容量 **1024**（常量；`WithQueueSize(n)` 供测试注入）；worker goroutine 每 500ms 或攒够 **64** 行 flush 一次（64×10 参数 < 999 旧 SQLite 变量上限，留余量）；写用 `db.Clauses(clause.OnConflict{DoNothing: true}).CreateInBatches(rows, 64)`；`res.RowsAffected < len(rows)` 时把跳过行计入 `dropped`，仅当 `RowsAffected > 0` 时更新 `lastWriteTs`；同 session 重复 `(session_id, seq)` 仍幂等不重插。
- 数据源重启与会话轮换：`transport.restartSource` 在旧源 `Stop` 后、新源 `attachSource` 前，经窄可选接口 `interface{ RotateSession(string) }`（`transport` 不 import `eventstore`）调用一次 `RotateSession(src.Kind())`；首次进程挂载不调用。`RotateSession` 事务内把旧 session 行补 `ended_at=now` 并插入新 32 位 hex id 行，提交成功后再切内存 `sessionID`；`Enqueue` / `finish` 对 `sessionID` 同步。事务失败保留旧 session 继续运行并记日志，不阻塞网关；disabled / unavailable 为 no-op。
- 失败：一次 flush 报错 → `writeErrors++`、`lastErrorCode = "write-failed"`、`state = degraded`（继续处理后续批，不重试同一批——免毒批死循环；失败批的行计入 `dropped`）。
- 关闭排水：`Close(ctx)`（网关优雅关停时调）：关队列 → worker 排空（最多 2s）→ 写 `sessions.ended_at` → 关 DB。
- 可观测：`dropped` / `writeErrors` 是 `/status.storage` 常态字段；日志首丢一条、此后每 100 条一条 warn，不刷屏。

### 5.8 失败隔离与状态面

- 状态机：`disabled`（默认）/ `ready` / `degraded`（可写但出过错：`write-failed`）/ `unavailable`（开库或迁移失败：`open-failed` / `migrate-failed` / `dsn-missing` / `dsn-placeholder` / `driver-unknown`）。
- `/status` 新顶层块（`statusShape.top` 15 → **16** 键，追加在末位；以 `contract-pack` 现读的顺序约束为准）：

  `"storage": { "enabled": bool, "state": "disabled|ready|degraded|unavailable", "driver": "sqlite|postgres|", "reasonCode": null|string, "written": n, "dropped": n, "writeErrors": n, "lastErrorCode": null|string, "lastWriteTs": null|ms, "schemaVersion": n }`

  `disabled` 时同一形状（计数 0，`reasonCode: null`；`unavailable` / `degraded` 才带 reasonCode）。
- 失败不影响：网关启动返回码、WS 握手、广播、既有 `/status` 字段、`config.apply` 写盘、`rundown` / `filter` 写盘（`internal/persist` 是既有另一条路径，**不改**它）。
- 契约新增（persist-gorm 批）：`contract/gateway-v1.json` 新族 `storage`：`drivers`、`categories`、`eventTypes`（11）、`states`、`reasonCodes`、`sqliteFile`（`events.local.sqlite`）、`api`（paths、limit 上下限、错误码）、`statusBlockKeys`；`scripts/lib/contract-pack.mjs` 家族下限表加一行；`transport.http.notFoundKnown` 增 `/api/*` 三路径。

### 5.9 查询 API（GET / HEAD only；挂 `/api/` 前缀，走既有 `handleHTTP` 同一条准入链）

- 准入顺序沿用现盘：非环回 → 403 `loopback-only`；非 GET / HEAD → 405 `method-not-allowed`；未知 `/api/...` → 404 `not-found`（带 `known`）；`disabled` → 503 `{"ok":false,"error":"storage-disabled"}`；`unavailable` → 503 `{"ok":false,"error":"storage-unavailable","reasonCode":"…"}`；参数错 → 400 `bad-params`（带 `param` 名）。
- 响应形制：沿用 `writeJSON`（`contract.EncodeIndent` + Content-Length + `no-store` + `nosniff`）。
- `GET /api/events`：参数 `limit`（默认 50，1..200，越界 400）、`before`（游标 ＝ 上一页最后一条 `id`，取 `id < before`）、`session`、`type`（逗号分隔的 11 型子集）、`actor`（openId 精确）、`since` / `until`（`ts` 闭区间 ms）；**未知参数名 → 400**（契约漂移防御）。排序 `ORDER BY id DESC`。响应：`{ "ok": true, "items": [ { "id", "sessionId", "seq", "ts", "receivedAt", "type", "actor": { "openId", "uid"?, "nickname"? }, "text", "payload": {…原样…} } ], "nextCursor": "123" | null }`（`nextCursor` ＝ 本页最后一条 `id` 的字符串；当页不足 `limit` 时 `null`）。
- `GET /api/events/count`：同过滤参数（`limit` / `before` 除外）→ `{ "ok": true, "total": n, "byType": { "event.guard": 0, "event.gift": 0, … } }`（11 键恒定在场，0 也写；测试按解析后等价断）。
- `GET /api/sessions`：`limit`（默认 20，1..100）→ `{ "ok": true, "items": [ { "id", "startedAt", "endedAt": ms|null, "source" } ] }`，`started_at DESC`。
- **v1 不做**：全文搜索 `q`、`after` 游标（用 `since` 替代）、by-actor 聚合端点、DELETE、WS / SSE 推送（查询方轮询 `/api/events?since=<lastTs>`）。
- console 侧客户端 `apps/console/src/services/gateway.ts`：`fetch` 封装（base 从 `resolveGatewayUrl` 同源的端口推导 `http://127.0.0.1:<port>`；**不带自定义请求头**以保持 CORS 简单请求；`AbortSignal.timeout`）。v1 只落函数与类型，不建 UI。

### 5.10 CORS（只对 `/api/*`；不开预检）

- 带 `Origin` 头：∈ `ConfigWriteOrigins(servedPort, servedHost)`（含 5173、5174、网关 self origin）→ 响应 `Access-Control-Allow-Origin: <该 origin>` + `Vary: Origin`；否则 **403** `{"ok":false,"error":"origin-not-allowed"}`（fail closed，不只是「不回头」）。
- 无 `Origin` 头（curl、测试脚本、CLI）→ 放行（同 `ConfigWriteAllowed` 的既有哲学：挡的是同机另一个网页）。
- 仅简单请求：不发 `Access-Control-Allow-Credentials`；不实现 `OPTIONS`（`allowedMethods` 仍 `[GET, HEAD]` → OPTIONS 405）。console 的 fetch 不加自定义头。
- 已知限制：`Origin: null`（`file://` 打开的 console dist）**不放行** → file:// 下查询不可用（走 5174 dev 或 http 静态服务）；不为它放行 `null`（任意本地 html 都能读）。
- 契约：`transport.http.cors` 段（persist-gorm 批）：`methods: ["GET","HEAD"]`、`allowOrigins: "同 ConfigWriteOrigins"`、`rejectStatus: 403`、`vary: ["Origin"]`、`preflight: "not-supported"`、`nullOrigin: "rejected"`。

### 5.11 保留与清理

- 默认 `retentionDays: 0` ＝ 不清理。`>0`：open 成功后立即按 `ts < now - days*86400000` `DELETE FROM events`；worker 每小时检查一次（跨天再删）；`sessions` 不删；不做 `DROP` / `VACUUM`。清理失败只记 `lastErrorCode = "prune-failed"`（不算 writeErrors）。
- 不做体积上限自动截断（无 `maxEvents` 键）。

### 5.12 测试策略

- **sqlite 真集成**（`internal/eventstore/eventstore_test.go`，`t.TempDir()`）：open → migrate → 写 11 型样本 → 查（filter / since / until / limit / before 游标 / type csv / actor / session）；`schema_migrations` 记 version 1；重开同库幂等（不重复迁移、不丢数据）；重复 `(session_id, seq)` OnConflict 不重复入库；session start / end；`Close` 排水（入队后立即 Close，行落盘）；数据源重启回归：`TestRotateSessionEndsOldAndPersistsRestartedSeq`（旧行补 `ended_at`、新 session 行出现、重放 seq 仍落库且 `dropped=0`）、`TestDuplicateSeqCountsDroppedAndKeepsLastWriteTs`（同 session 重复 seq 计入 `dropped` 且不推进 `lastWriteTs`）、`TestRotateSessionNoOpWhenDisabledOrUnavailable`、`TestRotateSessionFailureKeepsOldSessionAndLogs`；transport 集成 `TestSourceRestartRotatesEventSession` 与 `TestConfigWritesSerializeThemeAndStorage`。
- **失败 / 背压**：`WithQueueSize(1)` + 未起 worker 时连续 Enqueue → `dropped` 递增且调用不阻塞（计时断言）；坏 DB（关闭句柄 / 只读目录）→ `writeErrors`↑、`state = degraded`、Enqueue 仍不阻塞；迁移失败注入 → `unavailable`。
- **状态面**：`/status.storage` 键形与顺序（Go transport 单测）+ disabled / ready 快照。
- **API handler**：`httptest` 臂（分页游标、过滤、400 各参数、503 disabled / unavailable、404 known、CORS 三臂：允许 / 拒 / 无 Origin）+ 至少一条真 socket 臂（放 Go 侧，与 `internal/transport` 现有真 socket 先例一致）。
- **retention**：注入 `WithNow` 时钟，造旧行 → prune 后计数。
- **PG：本机现读无 Docker → 登记未实测**（docs/04 新条 + 下面配方），不进 `npm run test`：
  1. `docker run --rm -d --name lh-pg -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=lh -p 127.0.0.1:5432:5432 postgres:17`
  2. `config/overlay.config.local.json` 的 `persist`：`{"enabled":true,"driver":"postgres","dsnRef":"events"}`；`config/secrets.local.json` 加 `"databases":{"events":{"dsn":"host=127.0.0.1 user=postgres password=dev dbname=lh port=5432 sslmode=disable"}}`
  3. `npm run build:gateway` → 起网关 → `curl -s http://127.0.0.1:5310/status` 读 `.storage` 应为 `state:"ready", driver:"postgres"`；`curl -s "http://127.0.0.1:5310/api/events?limit=5"` 应 200 `ok:true`；空库时应可 `\dt` 见到三表；
  4. `docker rm -f lh-pg`。
- **GORM dialect 差异**：`bigserial` vs `INTEGER PRIMARY KEY AUTOINCREMENT`；bool 存 `0/1` vs `boolean`（原生 SQL 过滤别写 `true`）；`type:text` 两方言皆可；索引名同名；`OnConflict{DoNothing}` 两方言都生成 `ON CONFLICT DO NOTHING`；批量参数上限（sqlite 999 → 批 64 安全；PG 更大）；时间列一律 int64 ms。

### 5.13 离线依赖约束与退路（2026-12-23 scratch 实测，产二进制后已删）

- Go module cache 现读（`C:\Users\jsong\go\pkg\mod`）：`gorm.io/gorm@v1.31.2`、`gorm.io/driver/postgres@v1.6.3`（require `pgx/v5 v5.10.0`、`gorm v1.31.2`）、`github.com/glebarez/sqlite@v1.11.0`（require `glebarez/go-sqlite v1.21.2`、`modernc.org/sqlite v1.23.1`）都在。
- **坑**：`GOPROXY=off go mod tidy` 直接跑**失败**——最小版本选择的传递依赖有三枚在缓存里没有 zip：`golang.org/x/text v0.29.0`、`github.com/google/uuid v1.3.0`、`github.com/mattn/go-isatty v0.0.17`。
- **实测配方**（`GOPROXY=off`，tidy rc=0、`go build ./...` rc=0）：
  1. `go get golang.org/x/text@v0.34.0 github.com/google/uuid@v1.6.0 github.com/mattn/go-isatty@v0.0.24 golang.org/x/sys@v0.51.0 golang.org/x/sync@v0.25.0`（取缓存里有 zip 的版本）
  2. `go mod tidy`
  3. `go build ./...`
- 结果 `go.mod` require：`github.com/glebarez/sqlite v1.11.0`、`gorm.io/driver/postgres v1.6.3`、`gorm.io/gorm v1.31.2` + 间接（`humanize v1.0.1`、`glebarez/go-sqlite v1.21.2`、`uuid v1.6.0`、`pgpassfile v1.0.0`、`pgservicefile v0.0.0-20240606120523-5a60cdf6a761`、`pgx/v5 v5.10.0`、`puddle/v2 v2.2.2`、`inflection v1.0.0`、`now v1.1.5`、`go-isatty v0.0.24`、`bigfft v0.0.0-20230129092748-24d4a6f8daec`、`x/sync v0.25.0`、`x/sys v0.51.0`、`x/text v0.34.0`、`modernc.org/libc v1.22.5`、`mathutil v1.5.0`、`memory v1.5.0`、`modernc.org/sqlite v1.23.1`）+ 新生成的 `go.sum`（scratch 实测 63 行）。
- **`go.sum` 必须随本批入库**：现读 `.gitignore` 28 行、无 go.sum 条，`git check-ignore go.sum` rc=1（**规格 §9.6 / §9.8 说它被忽略是旧读数**）；`scripts/lib/repo.mjs` 的 `SKIP_FILES` 已跳过 go.sum 的扫描。若现盘被谁改成忽略 → 以现盘为准回报。
- 有网时：`go get gorm.io/gorm@v1.31.2 gorm.io/driver/postgres@v1.6.3 github.com/glebarez/sqlite@v1.11.0 && go mod tidy` 亦可（GOPROXY 现配 `https://goproxy.cn,direct`）。
- **退路**：缓存 / 网络都缺 → 登记欠账停手回报，**不改** CGO sqlite（需 gcc）、不自写 SQL 驱动、不给 `glebarez/sqlite` 强加 `replace` 到缓存里其他 `modernc.org/sqlite` 版本（1.42 / 1.53 的 zip 在缓存，但属 hack，不进 v1）。
- 代价登记：三方驱动把最小 main 的产物撑到约 **11MB**（scratch `go build ./...` 实测，未含网关自身代码）；README / docs 若写尺寸，写时现测。

### 5.14 v1 不做（防 scope 蔓延）

PG 实机自动化测试、WS / SSE 推送、查询 UI、DELETE、全文搜索、by-actor 聚合、`persist.apply` 热改帧、~~console 开关按钮~~（**2026-12-23 用户拍板推翻**：console 落库开关要做，P5b 已落、DEC-88——`storage.save` / `storage.state` 写帧 + `#/ops`「数据落库」面板；只写 `config/config.local.yaml` 的 `persist.enabled` 并保留「重启网关后生效」，不做 live DB 启停；本条其余项仍不做）、多实例并发写同一库、迁移 down、`maxEvents`、加密落盘。

---

## §6 文档面与编号

### 6.1 预留编号（写时现算；若 DEC-80 先签核整体 +1）

**落地号注（2026-12-23，live-react P2）**：本表是设计草稿预留号，落地按 `docs/` 现读最大号 +1 取号——本批实际用 **DEC-82**（双工程边界，对应本表 DEC-81 行）与 **DEC-83**（体积门禁换形制，对应本表 DEC-83 行），另新增 **AC-A-65**（现读最大号 AC-A-64 + 1）；两枚 DEC 已写入 `docs/02-技术方案.md`，AC-A-65 已写入 `docs/04-验收清单.md`。后续 console / persist 批的 DEC / REQ / AC 号以开工时 `docs/` 现读最大号 +1 为准，不照抄本表（本表预留号自 DEC-82 起已整体错位）。

**落地号注（2026-12-23，console-react P4）**：P4 实际取 DEC-86 / AC-A-66 / AC-A-67（现盘开工时 DEC-84 / DEC-85 已被 YAML 化两批占用），已写入 `docs/02-技术方案.md` 与 `docs/04-验收清单.md`。

**落地号注（2026-12-23，persist-gorm P5a）**：P5a 实际取 **DEC-87**（原预留 DEC-85 / DEC-86 被 YAML 化与 console 批占用）、**REQ-56 / REQ-57 / REQ-58** 与 **AC-A-68**，已写入 `docs/01` / `docs/02` / `docs/04`；P5b console 开关的编号与落地见下方 2026-12-24 P5b 落地号注（**已落** DEC-88 / AC-A-70）。配置形制按用户 2026-12-23 纠正落为 YAML：`config/config.yaml` 模板 + `config/config.local.yaml` 覆盖与 `secrets.databases.<dsnRef>.dsn`；§5.2 / §5.3 / §5.6 / §5.12 / §7.3 出现的旧 JSON 名 `config/overlay.config.local.json` / `config/secrets.local.json` 为被 DEC-84 取代的历史草稿名，以现盘 YAML 名为准。P5a 实现偏差：CORS 未另开 `cors.go`，实现并入 `internal/transport/api.go`；PG 实机未实测（本机无 Docker，欠账与配方见 `docs/04` AC-A-68）。

**落地号注（2026-12-24，persist-gorm P5b）**：P5b 实际取 **DEC-88** 与 **AC-A-70**（现盘开工时最大号 DEC-87 / AC-A-69 + 1），已写入 `docs/02-技术方案.md` 与 `docs/04-验收清单.md`。console 落库开关（`storage.save` / `storage.state` 写帧 + `#/ops`「数据落库」面板，只写 `config/config.local.yaml` 的 `persist.enabled`、重启生效）与产物零 `persist` 字面约束落码；`dist/live` 9 件字节保持 `onAirOwn` 40,668 / `index` JS 30,692 / `vendor-react` 221,699 / `probe` JS 3,223 冻结基线（live 的 `vendor-react` 原本含一处 React 内部 `persist` 属性字面，冻结未改）；`dist/console` 16 件零该字面。

| 预留 | 归属批 | 标题（一句话） |
| --- | --- | --- |
| DEC-81 | live-react | 双工程边界：`apps/live`（index + probe）与 `apps/console`（SPA）；共享核 `packages/stage`；`dist/live` + `dist/console` |
| DEC-82 | console-react | console 路由：react-router v8 数据路由 + Hash；live / probe 无路由；probe 独立 HTML 纯 TS |
| DEC-83 | live-react | 体积门禁三面化（自有 40960 / vendor 待拍板 / 探针 4096）+ 下限 + AC-A-44 runner |
| DEC-84 | console-react | console 端口 5174 三处单一来源；白名单扩；**修订 DEC-44**；launchers 第二枚 vite |
| DEC-85 | persist-gorm | GORM 持久化 opt-in：`persist` 配置段（重启生效）、sqlite / PG 驱动、版本化迁移、三表模型 |
| DEC-86 | persist-gorm | 旁路写入 + `/status.storage` + 只读 `/api/*` + 白名单 CORS + 不推 WS |
| REQ-56 | persist-gorm | 落库默认关闭；开 / 关不影响播出面与广播；关闭不删数据 |
| REQ-57 | persist-gorm | 事件查询只读、分页、可按类型 / 会话 / 观众 / 时间过滤 |
| REQ-58 | persist-gorm | 存储失败隔离：打不开 / 迁移失败 / 写失败时网关照常启动服务（`/status.storage` 可观测） |
| AC-A-65 | live-react | 播出面 React 壳下结构锚不变（frame-static 全绿）+ 三面体积断言带下限 |
| AC-A-66 | console-react | AC-A-44 机检 runner：`dist/live` 产物 0 命中 console 特征（含反例臂） |
| AC-A-67 | console-react | console SPA：`/` → `#/editor`、三页可达、未知 hash 404、preview 整屏、无 `?mode=` |
| AC-A-68 | persist-gorm | 开关语义与查询 API：默认关（无文件 / 503 / disabled 状态）；sqlite 开启后落库可查；坏 DSN 下 `unavailable` 且网关仍服务 |

落文档时以现读最大号 +1 起算复核（**不要照抄本表编号**）：在 `docs/` 上 `grep -o 'DEC-[0-9]+'`、`REQ-`、`AC-A-` 现算。

### 6.2 文档改动清单（**只列，本棒不改**；括号里是批）

- **docs/02-技术方案.md**：
  - §6 配置字段表：27 行 → 41 行、顶层 9 → 10（加 `persist` 14 行）（persist-gorm）；
  - transport paths 加三枚 `/api/*`；`/status` 顶块 15 → 16（加 `storage`）；HTTP 准入表加 CORS 行（persist-gorm）；
  - 端口表加 5174；来源白名单段（`ConfigWriteStaticOrigins` 两枚）；DEC-44 的「ops 共用 5173」段按「写时加注：自 DEC-84 起 ops 随 console 迁 5174」（console-react）；
  - 构建 / 产物段：`dist/overlay` → `dist/live` / `dist/console`；`apps/overlay` → `apps/live`；入口表 5 文件 → 5 页（live 2 + console 3 路由）（live-react + console-react）；
  - 索引处引用 `docs/design/react-split-persistence.md`。
- **docs/03-开发计划.md**：任务表追加 P0–P5 批与依赖（P0 / P1 → P2；P1 → P3 / P4；P4 之后 P5）；`apps/overlay` 路径全量改 `apps/live`；测试计数口径改「现算」。
- **docs/04-验收清单.md**：
  - AC-A-44：口径改三面（自有 / vendor / 探针）+ 补机检 runner 落码状态（runner 未落前不得写「机检已绿」）（live-react / console-react）；
  - AC-A-54：状态段追加「5174 自 DEC-84 进名单；名单外臂改 5199」；判据里「5174 被拒」改「未列端口被拒」（console-react）；
  - AC-A-55 若涉 console 端口同步；新增 AC-A-65..68 行；
  - B-1 状态行：记「live React 壳等 B-1f–h 回填（拍板项 3）」；
  - 新增「PG 实机未实测」欠账条 + §5.12 配方。
- **README.md**：测试计数 469/32 → 写时现算（现读 483/33）；产物目录；本地地址表（5173 / 5174 / 5310）；入口 URL 对照（§2.6）；`build:overlay` → `build:live` / `build:console`；「已知限制」补 `Origin: null`。
- **docs/design/go-gateway-migration.md**：只在其「现行路径 / 清单」处追加迁移指针一行，**不回溯改历史段**。
- `scripts/lib/contract-pack.mjs` 的来源清单文字（现读含 `apps/overlay/vite.config.ts` 与 `apps/overlay/gateway-inject.ts` 两条）→ 两 vite 配置 + `packages/stage/src/vite/gateway-inject.ts`（文字清单改动）。

---

## §7 测试改动清单（三根后续棒的施工底稿）

约定：每根棒开工先 `git status` 现读 switch-2 是否已入库；凡 switch-2 正在改的 `scripts/lib/contract-pack.mjs`、`test/contract-pack.test.mjs`、`test/dev-entrypoint.test.mjs`、`cmd/lh-dev/*`、`internal/contract/launcher.go`、`internal/launch/*`，**先与 Team Leader 核对串行顺序**再动。行内计数一律现算，不引本表的旧数。

### 7.1 `live-react` 棒（P0 → P1 → P2 三个 commit）

**P0 搬目录（move-only，可 revert）**：`git mv apps/overlay apps/live` + 路径串：

- 改：`scripts/doctor.mjs`（映射路径）、`scripts/generate.mjs`（tokens rel）、`scripts/lib/scan.mjs`（`BROWSER_SURFACE_PREFIX`）、`scripts/lib/contract-pack.mjs`（两处源路径）、`scripts/lib/dev.mjs`、`scripts/dev.mjs`（注释 / 路径）、`cmd/lh-dev/main.go`（`deps.overlay`）、`test/build-outdir.test.mjs`（overlay 项路径）、`test/bundle-purity.test.mjs`（`OVERLAY_DIR`）、`test/contract-pack.test.mjs`（路径）、`test/dev-entrypoint.test.mjs`（路径）、`test/repo-scan.test.mjs`（夹具）、根 `package.json`（`typecheck:overlay` 的路径）。`dist/overlay` 不动。
- 验：node 483/483（现算）、`npm run build` 后 40891 / 3258 不变、`npm run lint`、`typecheck`、Go 全绿。

**P1 抽 `packages/stage`**：

- 新建：`packages/stage/{package.json,tsconfig.json}`、`src/index.ts`、`src/vite/vendor-chunks.ts`（§4.2；本步只导出规则 + 单测，不先挂进 vite 配置）；迁入 22 文件 + `vite/gateway-inject.ts`。
- 改：`apps/live` 入口 CSS / import 改包 specifier；`apps/live/package.json` 加依赖；根 `package.json` 加 `typecheck:stage`（并入 `typecheck`）与 `packages/stage/test/*.test.mjs` glob；`scripts/generate.mjs` 落点；`scripts/lib/scan.mjs` 前缀加 `packages/stage/src/`；`apps/overlay/test/{frame-static,geometry,link,theme,feed,gateway-inject}.test.mjs` → `packages/stage/test/`（基准路径重校）；`lint-scan.test.mjs` 留 `apps/live/test` 改 tokens 路径与扫描根。
- 新增：`packages/stage/test/vendor-chunks.test.mjs`（包名匹配：react / react-dom / scheduler → vendor-react；react-router / `@remix-run/…` / cookie-es → vendor-router；其它 node_modules → vendor；非 node_modules → undefined；`\` 与 `/` 两种路径样本；反例：未匹配包不得落 vendor-react）。
- 验：同上 + 探针 3258 不变（树摇）。

**P2 React 壳 + 三面闸门（同一 commit）**：

- 改：`apps/live/package.json`（react / react-dom / @types / plugin-react）；`apps/live/vite.config.ts`（2 入口、`outDir ../../dist/live`、`react()` 插件、`manualChunks: vendorChunks`）；`apps/live/index.html`（`<div id="root">`）；`apps/live/src/main.tsx` 新写 + 删 `src/main.ts`。
- 改 gates：`test/bundle-purity.test.mjs`（`DIST_DIR` → `dist/live`、`ENTRY_FACES` 两键、vendor 组 + `onAirOwn` + 下限 + 读数注释新段 + 「probe 引用集无 vendor-*」+「dist/live 无 router 字面」前哨）；`test/overlay-dist.test.mjs`（改 `dist/live`；`id="stage"` → `id="root"` + 产物 JS 含 `data-layer` 字面锚；建议改名 `test/live-dist.test.mjs`，glob 不变）；`test/build-outdir.test.mjs`（live 项改 `{name:"live",…}`；console 项由 console-react 批加）；`scripts/doctor.mjs`（outs / 探针 → `dist/live`）；`cmd/lh-doctor/main.go`（writableOuts / 探针）；根 `package.json`（`build:overlay` → `build:live`、`typecheck:overlay` → `typecheck:live`、测试 glob `apps/live/test`）。
- 不落：AC-A-44 runner（**放 console-react 批**，§4.6 理由）。
- 验：`npm run build` 全量；上报三面读数（自有 / vendor / 探针 + 每块）；`frame-static` 全绿；probe 入口 chunk < 4096 且引用集无 vendor；`dist/overlay` 已消失。

### 7.2 `console-react` 棒（P3 工程与路由 → P4 端口 5174 + 契约 / 启动器）

- 新建：`apps/console/{index.html,package.json,tsconfig.json,vite.config.ts}`、`src/{main.tsx,routes.tsx,layouts/ConsoleLayout.tsx,pages/*.tsx,shell/editor-shell.html}`、`apps/console/test/`；根 `package.json`（`build:console`、`typecheck:console`、test glob `apps/console/test`）。
- 迁入：`src/ops/*`、`src/editor/*`、`src/preview/main.ts` → `apps/console/src/legacy/…`（从 `apps/live/src` 删）；三个 `main.ts` 导出 `mountXxx(): () => void`；`apps/overlay/test/{ops-entry,ops-feed,ops-rundown,ops-collect}.test.mjs` → `apps/console/test/` 并改写：
  - `ops-entry.test.mjs`：①「五输入表」判据 → 「live vite 两输入（index / probe）+ console vite 单输入」；②「上屏 / 预览 / 编辑器入口可达图 ops 专有节点为 0」→ live 侧归 AC-A-44 runner，console 侧断「ops 路由 lazy chunk 独立」；③「分区壳挂载点齐备（T-2.2～T-2.8 各有一锚）」→ 改读 `legacy/ops` 源码 / 运行期输出（不再读 `ops.html` 产物）；④ 反例臂保留（`?mode=ops` 0 命中在 console 上照扫）；`GRAPH_FLOOR` 现算。
  - `ops-collect.test.mjs` / `ops-feed.test.mjs` / `ops-rundown.test.mjs`：读 `dist/overlay` 的改读 `apps/console/src/legacy/ops/…`（源码级）；每处改写写「旧判据 → 新判据」。
- 新测试：`apps/console/test/routes.test.mjs`（路径集 `["/", "editor", "ops", "preview", "*"]`、index redirect `/editor`、preview 在布局外、handle 标题、`react-router` 只出现在 console 的 package.json）；`test/console-dist.test.mjs`（`dist/console` 存在、`<div id="root">`、`vendor-router-*.js` 在场、记录各块字节不设限）。
- AC-A-44 runner 落此批：`test/onair-purity.test.mjs`（§4.6，含 console 命中下限臂 + 注入反例臂）。
- P4 端口：`packages/shared/src/ports.ts`（`console: 5174`、`consoleUrl`）、`internal/contract/ports.go`、契约 `ports.defaults.console`、`loopback.ConfigWriteStaticOrigins` 两枚（Go 单测：`ConfigWriteAllowed("http://127.0.0.1:5174")` 放行、5199 拒、`nil` 放行）；`test/gateway-loopback.test.mjs` / `gateway-server` / `gateway-config` / `contract-pack` 相应断言（`configOrigins` 含 5174）；`scripts/lib/contract-pack.mjs` 入口派生两配置（`overlayEntries` 加 `app` / `urlPath`）；`scripts/dev.mjs`、`scripts/lib/dev.mjs`、`cmd/lh-dev`（第二枚 vite、`--console-port`、账本新 kind）、`cmd/lh-stop`、`cmd/lh-doctor`（`dist/console`）、契约 `launchers` 增量、`test/dev-entrypoint.test.mjs`（console 臂：URL 表、`--console-port` 拒收向量）；`docs/04` AC-A-54 加注。
- 验收：`npm run dev` 两 vite 起、`lh-dev` 输出两套 URL（`http://127.0.0.1:5173/index.html`、`…/probe.html`、`http://127.0.0.1:5174/#/editor`、`#/ops`、`#/preview`）；`lh-stop` 两枚都停；从 5174 的 console 页 `config.apply` 被接受；从 5199 的页被帧级拒（新臂）。

### 7.3 `persist-gorm` 棒（P5；在 switch-2 入库、P4 落地之后）

- **P5a / P5b 落地更正**：下面第 687 行的旧配方名 `config/overlay.config.local.json` 已按用户 2026-12-23 纠正改为 YAML `config/config.yaml` / `config/config.local.yaml`，开关与 DSN 的实际启用配方以 `docs/04` AC-A-68 为准；`cors.go` 未新开，CORS 并入 `internal/transport/api.go`。P5a 已落 DEC-87 / AC-A-68；P5b 已落 **DEC-88 / AC-A-70**（console 开关 `storage.save` / `storage.state` + `#/ops`「数据落库」面板、只写 `config/config.local.yaml` 的 `persist.enabled` 并重启生效、`dist/console` 零 `persist` 字面、`dist/live` 字节冻结）。

- Go 新增：`internal/eventstore/{config.go,models.go,migrate.go,store.go,sink.go,api.go,status.go}` + `*_test.go`；`internal/contract/{config.go（rows 27→41）,secrets.go（ExampleSecretsDocument 加 databases、ResolveDsn）及对应 _test}`；`internal/transport/{server.go（Options.EventSink、/api/* 路由、/status.storage、CORS）, 新 cors.go 或 loopback.go, *_test.go}`；`cmd/lh-gateway/main.go`（组装）；`go.mod` / `go.sum`（§5.13 配方）。
- TS 镜像：`packages/shared/src/{config.ts（+14 行）,secrets.ts（databases 例 + resolveDsn）}`、`packages/shared/test/{config,contract}.test.mjs` 更新。
- 契约件：`contract/gateway-v1.json`（`configFields` 41 行 / 10 键、`statusShape.top` + `storage`、新族 `storage`、`transport.http.cors`、`notFoundKnown` 加 `/api/*`）；`scripts/lib/contract-pack.mjs`（家族下限表若需）；`test/contract-pack.test.mjs`（家族下限表、27→41 断言改）、`test/gateway-config.test.mjs`（6 用例的字段数 / 校验断言）、`test/gateway-server.test.mjs`（`/status` 键序 16、`/api/*` 404 known 列表）。
- 新 node 测 `test/gateway-persist.test.mjs`：**只测禁用态黑盒**（默认配置起网关 → `/status.storage.state === "disabled"`、`/api/events` 503、`data/` 下无新文件）；开启态 integ 全在 Go 侧（`internal/eventstore` + `internal/transport`）。若黑盒开启态需要 `--config-dir` / `--data-dir` 一类旗标：现读 `cmd/lh-gateway` 传的是空 `paths.Overrides{}`，**是否支持指目录须现读 `internal/paths` 定**，不要凭本文；若无支持也不自发明旗标，先 Go 侧测（R-6）。
- 验收：`npm run build`、`npm run test`（Go + node 全绿，总数现算）、`go vet`、`npm run lint`；默认配置下 `/status` 多一个 `storage` 块（disabled）。
- 必跑黑盒（手动，写进回报）：**先 `cp` 备份本地配置** → 临时在 `config/config.local.yaml` 本机覆盖里加 `persist.enabled=true` 起真实网关 → `/status.storage.state === "ready"`、`data/events.local.sqlite` 生成、`/api/events` 200 → 改回 false 重启 → 文件仍在 → 用后清理临时产物（`data/` 属忽略面但仍清）。

### 7.4 三棒共同 DoD 口径

- 每棒收口：`git status` 只含本棒背书路径；commit message 列「读数（命令 + 结果）与现算计数」；`node --test` 汇总行整行贴出（不按行首筛）；Go 侧 `go test ./...` 全包 rc。
- 禁止：为跑绿改 `ON_AIR_LIMIT` / `PROBE_LIMIT`；为跑绿加「React 特征串」禁 token；删断言（改写判据必须旧 → 新对照）；闸门外静默 skip（skip 必须报数）。
- 「存在 / 归零」类断言（文件在不在、命中 0 不 0）一律当轮现读，不引本文数字。

---

## §8 风险与待用户拍板项

### 8.1 已裁决（不再问；本文沿用）

两端 React（DEC-27 / 28）；结构锚逐字保留 + 纯函数 HTML 路径保留（DEC-29）；不引 SSR 元框架；体积闸门换形制与 React 同批（DEC-29）；`ON_AIR_LIMIT 40960` / `PROBE_LIMIT 4096` 用户所有（**2026-12-27 更正**：自有面现值 49152，抬限的授权来源与形制见 `docs/02` DEC-103；`PROBE_LIMIT 4096` 未动）；docs 四份 + 设计件并立；并行棒在改的 `scripts/…` 不得互踩。

### 8.2 待用户拍板（6 条；各带推荐）

| # | 问题 | 推荐 | 不选推荐的后果 |
| --- | --- | --- | --- |
| 1 | **vendor 面上限数值**（live 的 React vendor chunk，未压缩字节合计） | 先让 live-react 棒 `npm run build` 实测，再按「实测 vendor 合计 × 1.2，向上取整到 1024 整数倍」拍板；拍板前闸门只记录 + 下限（§4.4） | 不拍板则 vendor 无上限，React 依赖升级可无感膨胀（下限 / 结构根因仍在兜底） |
| 2 | **修订 DEC-44：ops / preview 归 console（5174），5173 只留 live** | 同意（DEC-81 / 84 的前提） | 若 ops 留 5173：console 只剩 editor + preview，「三页一 SPA」不成立，拆分收益大半作废 |
| 3 | **live React 壳与 B-1 阻塞**：docs/04 B-1f–B-1h 探针读数仍待补，DEC-29 写「任一项未回填前不得改播出面渲染实现」——React 壳（compose 输出零改动）算不算越线？ | 守字面：P0 / P1 + console 工程先落，**live React 壳等 B-1 读数回填后再落** | 现在放行可提前拿到 vendor 实测，但须用户明确写下「React 壳不改渲染实现」的解释 |
| 4 | **console 端口 5174 确认**（三处单一来源 + 白名单 + AC-A-54 的 5174 样本加注） | 确认 5174 | 换号则 §1.6 五处 + docs 文本同步换（须在 console-react 动工前定） |
| 5 | **PG 本批是否真机验证**（现读本机无 Docker） | 本批只 sqlite 真集成；PG 登记「未实测」欠账 + §5.12 配方 | 若要求本批实测：需先有 Docker 或可连 PG 实例，否则 persist-gorm 棒停在欠账 |
| 6 | **开关默认集合与 v1「重启生效、无 console 开关按钮」** | 默认集合 chat / gift / superchat / guard / follow / pin 开，enter / metrics 关（`persist.enabled` 默认 false）；改开关 ＝ 改配置 + 重启；不加写帧与按钮 | 若要 console 里可切换：得加新写帧（破「不混进 Go 迁移批」）或扩 `config.apply`（重审热改语义），工期 +1 批 |

**2026-12-23 用户拍板结果（已生效；本表 6 条逐项落定）**：
1. **vendor 上限数值**：待用户拍板。live-react P2 已实测并回报 `vendor-react` 合计 **221,699** 字节（gzip 68,959；`dist/live` 构建现读，2026-12-23），闸门在拍板前只记录 + 下限（`onAirOwn` 40,668 仍硬判 40,960），不设 `VENDOR_LIMIT`。
2. **修订 DEC-44（ops / preview 归 console 5174，5173 只留 live）**：同意。
3. **live React 壳与 B-1 阻塞**：放行 live React 壳——React 只包 `#stage` 容器，compose 等字符串拼装层零改动、结构锚逐字不变（DEC-29 加注修订）；B-1f / B-1g 真机探针读数仍待补（本机未装直播姬，未伪造读数）。
4. **console 端口 5174**：确认。
5. **PG 本批是否真机验证**：本批只 sqlite 真集成，PG 登记「未实测」欠账 + §5.12 配方。
6. **开关默认集合与 v1 开关形态**：用户选 **console 加开关** → 上文 §5.6 已按此修订（回调「重启生效无开关」句）；默认集合按推荐（chat / gift / superchat / guard / follow / pin 开，enter / metrics 关，`persist.enabled` 默认 false）；console 开关的写路径与落码归 persist-gorm 批。

### 8.3 风险登记

- R-1 **B-1 阻塞**（拍板 3）：缓释——P0 / P1 与 console 不涉渲染实现，可先落。
- R-2 **vendor 上限缺位**（拍板 1 前）：靠「vendor 混入自有面 → 自有面上限立刻红」+ 下限 + 结构根因 + 禁 token 兜底。**已随 DEC-103 结案**：`VENDOR_LIMIT` 现落 `320 * 1024`（本件写作时自有面是 40960，该值现为 49152——原句里的裸数保留作那一刻的历史读数）。
- R-3 **`@vitejs/plugin-react` 6.x 与 vite 7.3.8 不兼容**：锁 `^5.2.0`；将来升 vite 8 再升 6.x。
- R-4 **并行改冲突**：`scripts/lib/contract-pack.mjs`、`test/contract-pack.test.mjs`、`test/dev-entrypoint.test.mjs`、`cmd/lh-dev`、`internal/launch`、`internal/contract` 正被 switch-2 改。缓释：串行 P0 → P1 → P2 → P3 → P4 → P5，动前 `git status` / `git log` 现读。
- R-5 **editor 孤岛包装风险**（69KB 模块顶层 `byId` 常量内移）：机械包装可能漏清理（listener 重复挂）。缓释：`git diff -w` 审阅；清理函数逐条对 `addEventListener` 现扫；路由往返（editor → ops → editor）手测进回报。
- R-6 **`lh-gateway` 能否把 config / data 目录指到临时目录**：现读 `GatewayPaths(paths.Overrides{})` 传空结构，是否支持指目录须现读 `internal/paths` 定；裁决见 §7.3（Go 侧测为主），若不支持且确需 → 另立 DEC，不自发明旗标。
- R-7 **PG 方言差异 / 无 Docker**（拍板 5）：登记欠账不假绿；PG 测试不进默认 `test:go`，若写则默认 skip 并打印 skipped 计数。
- R-8 **数据丢失面**：队列满即丢是设计选择（不阻塞播出）；`dropped` 必须外显并进回报；`retentionDays` 默认 0 不删。
- R-9 **若用户要求显式 `audit` 脚本键**（docs/04 有 AC-A-25 提 `npm run audit:bundle` 未落码的先例）：本件新 runner 走 `node --test` glob（与现有闸门一致），不新增 `audit:*` 键，除非用户另指。
- R-10 **二进制体积**：纯 Go sqlite 依赖把最小 main 撑到约 11MB（scratch 实测）；README / docs 若写尺寸，写时现测。
- R-11 **`file://` 下 console 查询 API 不可用**（CORS 拒 `Origin: null`）：文档登记；需要的用户走 5174。
- R-12 **5174 旧读数的历史文本**：docs/04 AC-A-54 状态段与 docs/02 举例按「加注不改写」处理。

### 8.4 本棒现读推翻的旧读数（点名）

1. **测试计数 469 / 32 → 483 条 / 33 件**：README 仍写 469 / 32（过期）；现读 `test/` 15 件 176、`apps/gateway/test` 3 件 70、`apps/overlay/test` 11 件 184、`packages/shared/test` 4 件 53。
2. **规格 §9.6 / §9.8「`.gitignore` 忽略 go.sum」→ 不成立**：`.gitignore` 现 28 行、无 go.sum 条，`git check-ignore -v go.sum` rc=1（未忽略）；`data/` 照旧被忽略；盘上无 `go.sum`。
3. **探针余量「873」→ 现读探针入口 chunk 3258，余量 838**（上限 4096；`probe-*.js` 一块）；播出面 40891、余量 69（以 2026-12-23 20:30 构建现读为准）。
4. **`go.mod` 现读无 require、`go.sum` 不存在**：若别处读到「已加 sqlite / gorm 依赖」必是未跟踪草稿，不入库。
5. 附带：`contract/gateway-v1.json`、`internal/contract/secrets.go`、`scripts/lib/contract-pack.mjs` 等正被 switch-2 改写（HEAD `924427b`，工作树 M 若干 + 未跟踪 `cmd/lh-{dev,doctor,stop}/`、`internal/{launch,proc,contract/launcher.go}`、`internal/{persist,redact,source}/pack_test.go`）——本文引用的读数在该棒入库后若有出入，以件为准。

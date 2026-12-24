# console 统一分组左栏 + 直播数据源配置页 + enhancer 通道（DEC-91 起草，待签核）

样机：[docs/design/mockups/console-shell.html](./mockups/console-shell.html)（可直接双击打开；令牌来自生成的
`packages/stage/src/tokens/tokens.css`。样机描述的**左栏 + 去顶栏那部分已落码** `c8016b0`，
运营四页拆分 / 数据源页 / enhancer 通道**仍未落码**）。

## 0. 用户裁决（2026-12-24，七项）

| # | 议题 | 裁决 |
| --- | --- | --- |
| 1 | 顶栏整行 | **去掉**（`控制台 / 主题编辑器 / 运营台` 三枚 NavLink + 重复的当前页标题 `<h1>`） |
| 2 | 左栏归属 | **React 拥有统一左栏**，分「主题组 / 运营组」；editor 孤岛不再自绘导航 |
| 3 | 运营拆页粒度 | **3 块已落面板各成一页**（当日计划 / 普通弹幕 / 数据落库）+ 新增 1 页「直播数据源」 |
| 4 | 真实弹幕通道 | **本批连带落 enhancer 真实现**（T-3.7 从骨架改实体） |
| 5 | 依赖纪律 | **只引 brotli 一枚**（纯 Go、无 cgo）；WS 客户端复用 `internal/transport/ws.go` 的帧编解码 |
| 6 | 界面可填真值 | **房间号 + SESSDATA** 可在界面写入本机文件；buvid3/4 不进界面 |
| 7 | 生效方式 | **写盘 + 提示重启网关**，不自动重建数据源 |

## 1. 现盘事实（本轮实测，规划的前提）

1. **顶栏那行不是重复项**：前三枚来自 `CONSOLE_NAV`（`apps/console/src/routes.tsx:28-32`），第四枚粗体「主题编辑器」是
   `<h1 className="lh-console-title">` 渲染的当前页标题（`apps/console/src/layouts/ConsoleLayout.tsx:47`）。删整行＝同时删掉
   **唯一的跨页导航**，所以导航必须搬进新左栏——与裁决 1+2 自洽。该行为 `apps/console/test/routes.test.mjs:128` 锁着，同批改锁。
2. **左栏 9 项无分组概念**：`SECTIONS` 是扁平数组（`apps/console/src/legacy/editor/main.ts:163-173`），`buildNav()`
   （`:598`）直接把它摊成 `.ed-nav-item` 按钮写进 `nav`。分组要新增 `group` 字段并改渲染。
3. **运营台 9 个挂载点里只有 3 块真在画数据**：`OPS_COLUMNS`（`apps/console/src/legacy/ops/ops.ts:36-92`）共三列九块，
   已落面板为 `rundown` / `feed` / `storage`；其余 6 块（`filterlist` / `audio` / `pin` / `diag` / `recovery` / `control`）
   是 T-2.4～T-2.8 的留位骨架。**裁决 3 只拆已落的三块**，未落块不进菜单。
4. **enhancer 与 open 都是占位源**：`PlaceholderFor`（`internal/source/sources.go:121-133`）返回
   `UnavailableSource`，`Available()` 恒 false、`Snapshot()` 是全 null 空图。全仓搜
   `broadcastlv` / `getDanmuInfo` / `live-open` / `biliapi` / `bilibili.com` **0 命中**；`net/http` 只出现在
   `internal/transport/{api,server,static,ws}.go` 的**环回服务端**。**仓内没有任何对外网络客户端。**
5. **可热改路径只有 9 条**：`leafTargets`（`internal/runtimecfg/runtimecfg.go:329-340`）=
   `thresholds.giftCoin` / `audio.volume` / `audio.enabled` / `feed.maxItems` / `feed.opsBuffer` /
   `source.active` / `source.seed` / `source.enhancer.enabled` / `source.enhancer.ackRisk`。
   **`room.*` 与 `secrets` 不在其中**——房间号与身份码现在只能手改 `config/config.local.yaml` 并重启。
6. **secrets 是四表结构**：`rooms` / `codes` / `credentials` / `databases`
   （`packages/shared/src/secrets.ts:155-165`、`internal/contract/secrets.go:201-206`）。已有的三态与脱敏原语可直接复用：
   `MaskSecret` → `set(len=N)`（`internal/contract/secrets.go:60-69`）、`refState` →
   `present / missing / placeholder`（`:71-83`）、`IsPlaceholderValue`（`:40-57`）、`ResolveRoomRefs`（`:86`）。
7. **保留的单键改写形制有先例**：`internal/transport/theme_yaml.go` 的 `setYAMLTheme` / `setYAMLFilterRules` /
   `setYAMLStorageEnabled` 三件套 + `encodeYAMLDoc`，写盘点在 `internal/transport/server.go:678 / 802 / 966`——
   保留其余覆盖键与尽量多的注释 / 键序。**secrets 写通道沿用这套形制**（裁决 6 的最短路径）。
8. **写帧都过同一道 Origin 白名单**：`config.apply` / `rundown.save` / `filter.append` / `theme.save` 四枚
   （REQ-47 / DEC-37 / DEC-51 / REQ-51），被拒整帧拒不断线、各计独立计数。新增的 secrets 写帧必须进这张表。

## 2. 新壳形制

```
┌────────────┬──────────────────────────────────────────────┐
│ rail 208px │  page-top（各页自己的紧凑页头，44px）           │
│            ├──────────────────────────────────────────────┤
│ 主题   9   │                                              │
│  01 版式模板│         内容区（唯一滚动面）                    │
│  …         │                                              │
│  09 分区显示│                                              │
│ 运营   4   │                                              │
│  10 直播数据源                                            │
│  11 当日计划│                                              │
│  12 普通弹幕│                                              │
│  13 数据落库│                                              │
└────────────┴──────────────────────────────────────────────┘
```

- **一条左栏，无顶栏**（P1 已落码 `c8016b0`）。`ConsoleLayout` 只渲染 `<nav class="lh-rail">`（样机里基名是 `.rail`，落码统一补 `lh-` 前缀；
  现盘已有 `lh-console-outlet`，沿用）+ `<div class="lh-console-outlet">`；
  `document.title` 的副作用留在 `ConsoleLayout`（不依赖被删的 `<h1>`）。
- 左栏条目 = 路由条目。主题组的 9 项是 **同一路由 `/editor` 下的 section 切换**（不产生 9 条路由），运营组的 4 项是
  **4 条独立路由**。形制：`#/editor/:section` + `#/ops/<page>`，`CONSOLE_NAV` 退役为分组数据源 `CONSOLE_GROUPS`。
- **editor 孤岛的重构点**（裁决 2 的真实代价，别低估）：`legacy/editor/main.ts` 现在自持 `state.section` 并自绘导航
  （`buildNav` / `updateNav` / `:1183` 的切换入口）。改成：孤岛**订阅**外部 section（经 `mountEditor({ section, onSection })`
  注入 + React 侧路由变化推送），并把 `sectionDirtyCounts()` 与错误计数**回传**给左栏画徽标。
  孤岛自己的 `.ed-top`（rev 徽标 / 模板分段控件 / 连接态 chip / 撤销重做 / 保存并广播）**保留**，它是页头不是导航。
- **ops 孤岛**：`OPS_COLUMNS` 的三列九块布局拆成 4 个页面组件，每页保留 `lh-ops-top` 的精简版（视图声明 chip + 脏计数），
  其余 6 块留位骨架继续挂在 `#/ops` 的「未落地分区」总览页里（不进左栏菜单，避免 6 枚空条目）。
- 徽标语义沿用现盘：橙＝偏离预设 / 脏项数，红＝该组字段级错误数（落码档名 `.rail-badge` / `.rail-badge--err`，
  样机里的 `nav-badge` 一族随 `lh-` 前缀统一改成 `rail-`）。分组小字落码档名 `.lh-rail-caption`
  （11px / 600 / `0.14em` / `rgba(var(--lh-color-ink-dim-rgb), .72)` / `user-select: none`，不可点）。
  新增一枚 `nav-dot`：只给「直播数据源」用，表示凭据未配置（三态读数里 `missing` 或 `placeholder` 即亮）——**P3 落**。

## 3. 直播数据源页的字段表

分两卡，**按生效方式分卡而不是按业务分卡**——「改了没生效」的唯一可诊断证据就是这个分区。

### 卡 A · 通道（全部走 `config.apply`，热改即时生效）

➡️ DEC-92 草案（[console-config-editing.md](./console-config-editing.md) §3）把这张表的通道改成 `config.save`：本行说的「热改即时生效」仍然成立，多的一件事是**同时写本机覆盖**，否则重启即回 `config.yaml` 的种子值。该规格签核前，本表按现文执行。

| 界面项 | 配置路径 | 现盘状态 | 生效 |
| --- | --- | --- | --- |
| 当前通道 | `source.active` | 可热改 | 即时（会重建数据源，属预期） |
| 桩源种子 | `source.seed` | 可热改 | 即时 |
| 允许非官方连接 | `source.enhancer.enabled` | 可热改 | 即时 |
| 已确认存续与合规风险 | `source.enhancer.ackRisk` | 可热改 | 即时；两枚同真才连（DEC-11 摩擦设计） |

### 卡 B · 凭据（走新的 secrets 写帧，**写盘 + 重启网关才生效**）

| 界面项 | 落点 | 外显 | 备注 |
| --- | --- | --- | --- |
| 房间号 | `secrets.rooms.<idRef>` | `set(len=N)` / `missing` / `placeholder` | 真值只进本机文件，永不回显 |
| 登录态 SESSDATA | `secrets.credentials.<name>.sessdata`（**新键**） | 同上 | 留空＝匿名：昵称打码、`mid=0`、部分事件收不到 |
| 房间号引用名 | `room.idRef` | 明文 | 非密；配置里只存引用名 |
| 身份码引用 | `room.codeRef` | 明文 | 仅官方通道读；enhancer 不读它 |

页内右侧常驻**只读链路读数**（`kind / state / available / reasonCode / degraded / sinceTs` + `config 出处` +
`data 出处`），与 `/status` 同源，不在页内另算口径；外显由「帧到达 / 操作发生」驱动，无常驻定时器（REQ-8 / AC-A-09）。

## 4. enhancer 通道机制（本批最大块）

非官方增强路线（自用形态唯一不需 B 站审批的通道），四步：

1. `GET /room/v1/Room/get_info` → 真 `room_id`（短号→长号换算）。
2. `GET /x/web-interface/nav` 取 `wbi_img` 的 `img_key/sub_key` → 按固定置换表算 `wts` + `w_rid` 签名（纯 stdlib `crypto/md5`）。
3. `GET /xlive/web-room/v1/index/getDanmuInfo?id=<长号>` 带 `SESSDATA`（可选）→ 拿 `token` 与 host 池。
4. 连 `wss://<host>:443/sub`，5 秒内发 AUTH 包（`{roomid, protover, token}`，自定义包头：16 字节大端），
   下行按 `protover` 解压，30 秒心跳。

**依赖与纪律冲突的处理**：

- `protover:3` = brotli ⇒ 新增 `github.com/andybalholm/brotli`（纯 Go、无 cgo，`CGO_ENABLED=0` 交叉编译三平台不破）。
  直接依赖 4 → 5 枚。**这条要立 DEC 修订 `docs/02-技术方案.md` §1.1 那句「只用 Go 标准库」**，并同步
  `test/repo-scan.test.mjs` 里 go.mod 的扫描口径。
- WS 客户端**不引第三方**：`internal/transport/ws.go` 已有帧编解码，但它是**服务端子集**——明确不实现「客户端→服务端掩码」
  与 `Sec-WebSocket-Key` 握手。本批要补的正是这两块 + TLS 拨号（`net/http` 的 `Dial` 走 `wss` 需 `TLSClientConfig`）。
  复用点与新增点分开写，别把服务端 accept 路径改脏（`ws_test.go` 的既有锁不动）。
- **buvid3 不进界面**（裁决 6 只给两枚真值）：由客户端自动引导（`/x/frontend/finger/spi` 取 `b_3/b_4`）并缓存在内存，
  不写盘。若引导失败要报独立原因码，不得静默退回无 buvid 的请求。

**新增的不变量代价（签核时别淡化）**：

1. 网关第一次出现**对外网络请求**，且请求里带用户的 `SESSDATA`。REQ-21「密钥不出本机」的表述原本只覆盖「不进仓库、
   不进日志、不进 `/status`」，现在必须显式补一句：**允许把凭据发往 `api.live.bilibili.com` / `broadcastlv.chat.bilibili.com`
   两个白名单主机，其余出网一律禁止**，否则这条纪律读起来像被推翻了。
2. 非公开接口的存续风险由 `ackRisk` 承担（已有形制），但**新增一条**：出网失败 / 风控 412 / -352 要落可读降级态而不是重试打爆
   （REQ-26 的「available=false 是状态不是错误」同一口径）。
3. `internal/transport` 目前是「唯一碰 `net/http` 的地方」。enhancer 客户端不该放进 transport（那是服务端面），
   建议新包 `internal/enhancer`，并在 `docs/02` 的禁边表里登记它允许依赖什么、禁止依赖什么。

## 5. secrets 写通道形制（需立 DEC）

- 新帧 `secrets.set`（界面 → 网关）+ `secrets.state`（回执，只含三态与 `set(len=N)`，**不含原文**）。
  不复用 `config.apply`：那张表的可热改路径是 9 条叶子，把 secrets 塞进去会让「热改」与「重启才生效」两件事混在一个帧里，
  正是 §3 分卡要防的混淆。
- 落盘沿用 `theme_yaml.go` 那套单键改写（新增 `setYAMLSecret`），保留其余覆盖键与注释 / 键序，写 `config.local.bak` 备份。
- 必过的闸：Origin 白名单（第五枚写帧，`ORIGIN_COUNTERS` 加一条分列计数）、`internal/redact` 词表（`sessdata` /
  `buvid` / `cookie` 已在表内，`internal/redact/redact.go:29-32`）、`/status` 与日志零回显锁、
  契约件 `configFields` / `launchers` 族同步。
- **不做**：读取接口（界面永远看不到原文，只能看到三态与长度）、批量导入、把 secrets 写进 `config.yaml` 模板。

## 6. 分批落码顺序（每批收口就跑六道门）

| 批 | 内容 | 主要风险 |
| --- | --- | --- |
| P1 **已落** `c8016b0` | 统一分组左栏 + 去顶栏 + 路由改 `#/editor/:section` + `routes.test.mjs` 改锁 | editor 孤岛重构面最大，`main.ts` 1856 行；先只搬导航，不动属性面板 |
| P2 | ops 拆 4 页 + 未落块收进总览页 | `apps/console/test/ops-entry.test.mjs` 的机检锚（`data-lh-ops-mount` id）是跨文件契约，改名要同步 |
| P3 | 直播数据源页（只读面 + 卡 A 热改） | 卡 A 全部走既有 `config.apply`，零新增安全面，可先落地看到东西 |
| P4 | `secrets.set` 帧 + 落盘 + 脱敏锁 + 立 DEC | 本批唯一新增安全面，单独一批 |
| P5 | `internal/enhancer` 真实现 + brotli 依赖 + 立 DEC 修订 §1.1 + 出网白名单 | 依赖纪律破口；真机联调欠账（无凭据时只能测到形状） |

## 7. 待拍板（P4 / P5 之前需要用户裁）

1. **SESSDATA 的落点键名**：扩在现有 `secrets.credentials.<name>` 条目里加 `sessdata` 字段，还是新起一张
   `secrets.bilibili` 表？前者复用四表结构与 `resolveCredential` 形制，后者语义更干净但要改 `exampleSecretsDocument`
   与契约的 secrets 表清单。
2. **出网主机白名单写在哪**：入库常量表（可读、可机检，但改端点要发版）还是 `transport` 段可配（灵活，但等于给
   「把凭据发到哪」开了一条热改路径）。
3. **`source.active` 切到 `enhancer` 时，凭据未配置该判红还是判降级**：现盘 `UnavailableSource` 走的是
   「可读状态不是错误」（REQ-26），但本批之后 enhancer 是真实现，真实现拿不到凭据时的外显口径要重定。
4. **未落地的 6 块 ops 分区**要不要在总览页继续外显任务编号（T-2.4～T-2.8 / REQ-29）：外显是交接友好，
   但会让发布包里的界面读起来像半成品。

## 8. 样机核验与欠账（本轮实测）

- 已验（内置浏览器，视口 1707×928）：令牌真解析（`--lh-color-primary` 读出 `#35E0F2`、`body` 底色
  `rgb(11,18,32)`）；13 枚左栏条目 + 页脚常驻无需滚动；四页点切全部生效、`page-body` 横向溢出 **0**；
  当日计划 / 普通弹幕两表表头 `position: sticky` 生效。
- **修掉一处样机缺陷**：`.split` 两栏原本没有 `min-width: 0`，窄面板下按内容最小宽顶出横向溢出
  （shell 宽 1400 时溢出 307 px）。补 `min-width: 0` 后 shell 宽 1000 / 1200 / 1400 / 1707 溢出全 0。
- **未证**：`@media (max-width: 1180px)` 与 `820px` 两条堆叠分支**没验**——内置浏览器面板无法拖窄，
  而媒体查询按视口宽而不是容器宽生效，用「改 shell 宽度」的替身测法测不出它。落码时要按真实窄面板复验，
  别把这两条读成已验。
- 截图未取：`screenshot` 需要真正可见的表面（`activate()` 不解锁，报 `NATIVE_BROWSER_VIEWPORT_UNAVAILABLE`），
  上面所有读数来自结构化的 `evaluateScript` 实测，不是目测。

## 9. 本轮六道门读数与一条落码前发现（非本批引入）

- `npm run lint:repo` 10/10 PASS（245 文本件、85 产物排除、1 本机跳过）；两份新文件都在 `scopes:["doc"]`
  扫描面内、findings 0（色值闸另证：现文 `colorFindings` 空，内存注入 `#04121a` + `rgba(1,2,3,.4)` 得 2 命中）。
- `npm test` 352 用例 → **351 绿 1 红**。唯一红项 `test/gateway-persist.test.mjs:91`（断 `/status.storage=disabled`）
  ——成因不是本批、也不是文档：HEAD `77d6428` 把 `cmd/lh-gateway/main.go:177` 从
  `paths.GatewayPaths(paths.Overrides{})`（父提交 `:153`，锚进程 CWD）换成
  `paths.LauncherPaths(..., paths.ExeDir(), nil)`（锚 exe 目录，`internal/paths/launch.go:69`），于是该用例
  「铺临时根 + 只拷 `config.yaml`」的隔离失效：仓内产物向上仍找到**真仓**，读到 gitignore 的 `config/config.local.yaml`。
- 双臂读数（同源码、同 CWD=临时根）：跑 `dist/gateway/lh-gateway.exe` → `enabled=true / state=ready`；
  跑临时编到仓库外的同一入口 → `enabled=false / state=disabled`。差异只在产物落点，故机制坐实在 exe 锚定。
- 触发时机：2026-12-24 21:54 控制台「数据落库」开关写盘（`config.local.yaml` 与 `config.local.bak` 同分钟，
  现盘 `persist.enabled: true`）。提交时报 352/352 绿是当时本机覆盖里 persist 未开——所以这条在
  **任何用过那枚开关的机器上恒红**，且连带 `data/ 不生成` 与 `/api/* 503` 两条断言。
- 待裁的最小修法（本批未落码）：(a) 用例显式给 `--config-dir <临时根>/config`——一行、只动测试，让隔离回到断言的本意；
  (b) 给目录链保留 CWD 那一层——但会推翻 DEC-90「配置跟 exe 走」那条发布包实测结论。建议 (a)。
- 本批副作用已清：为定位起过两枚探针网关（5799 / 5798），进程已停、临时目录已删；
  `data/events.local.sqlite` 里那 `written: 2` 行**未删**（本机数据，处置归你）。

## 10. P1 落码轮读数（`c8016b0`，2026-12-24）

落码范围只到 P1：左栏分组 + 去顶栏 + 分区进 URL。条目数是 **10 枚**（主题 9 + 运营 1），
§8 样机里那 13 枚含运营组四页拆分的另外 3 枚，随 P2 落。

- 六道门（提交后工作树 `git status --porcelain` 空，读数即提交树）：`lint:format` 全绿；
  `lint:repo` 10/10 PASS；`test:go` PASS（含 `internal/launch` 新增用例）；`npm run typecheck:console` 干净；
  `npm run build` 通过（`dist/console` 16 件、五枚 Go 启动器全建）；`node --test` 五组 glob **353 用例 → 352 绿 1 红**，
  唯一红仍是 §9 那条 `test/gateway-persist.test.mjs:91`（本机 `persist.enabled: true`，先于本批，本批不修）。
- 真浏览器（内置浏览器，视口 1707×928，`http://127.0.0.1:5174`）实测：顶栏档名在 DOM 里 **0 命中**；
  `.lh-console` 的直接子元素 = `lh-rail` + `lh-console-outlet`，`rail.getBoundingClientRect().top === 0`；
  分组小字两枚 computed 读数 `11px / 600 / letter-spacing 1.54px / rgba(159,179,209,0.72) / user-select none / cursor auto`，
  AX 里是 `StaticText` 而不是 link（不可点）；10 枚条目**全部落在无需滚动的区间内**
  （`rail.scrollHeight === clientHeight === 928`），文档 `scrollWidth-clientWidth = 0`、outlet 横纵溢出均 0；
  `.ed-nav` 现 `hidden` 且 `display: none`（`display:flex` 会盖掉 UA 的 `[hidden]`，故补了那条规则）。
- 分区进 URL 的关键一条：地址改 `#/editor/metrics` 后孤岛 `h2` 跟着变「圆角与线宽」、左栏 active 同步，
  而 `.ed-app` 是**同一个节点**（`=== ` 前值）——挂载只做一次，闭包里的撤销栈没被路由切换冲掉。
  脏徽标跨分区存续：改 `input.num` 一枚 → `04 圆角与线宽` 外显 `[1]`，切到 05、再切回 04 仍读到 `1`。
  切 `#/ops` 后徽标清空（孤岛 `stop()` 生效、store 复位）、脚注图例消失、outlet 只剩 `.lh-ops`、
  active 与 `document.title` 都是「运营台」；`#/nope` 落布局内 404，`#/preview` 无左栏（bare 成立）。
- 连带改动（不是路由批自己的产物，登记在此）：横幅入口清单的**两端提取器一起丢含 `:` 的动态段**
  （`scripts/lib/dev.mjs:parseConsoleRoutes` / `internal/launch/launch.go:ParseConsoleRoutes`），
  否则 `#/editor/:section` 会作为「可照抄地址」进横幅而打开是 404 页。清单回到五枚，
  **`contract/gateway-v1.json` 未重生成**（现读与件内逐项相等，字节未变）。注入红证：把两侧过滤各去掉一枚
  → JS 两例（`dev-entrypoint` 的动态段例 + 同源例）与 Go 两例（`TestParseConsoleRoutesDropsDynamicSegments` +
  `TestOverlayEntriesFromViteConfigMatchPack`，后者报「入口表 6 条，件内 5 条」）同时转红；
  还原用注前 `cp` 副本，md5 `de7de53d…` / `216a4909…` 与注前逐字节吻合。
- `routes.tsx` 的静态依赖面从三枚放宽到四枚（新增 `./legacy/editor/sections.ts`），放行依据不是「它很小」而是
  它**零值导入**：整文件只有两行 `import type`，`ops-entry.test.mjs` 把这条钉成谓词并配反证夹具——
  真出现值导入就把 `main.ts` 的实现面一起拖进入口 chunk，lazy 独立性那条就废了。
- **未证（点名，不写成通过）**：
  1) 鼠标点按 `NavLink` 这条路径没测。内置浏览器面板未打开时 `ax.click` **静默无效果**
     （错误读数 `visible=false, attached=false`，两次 `activate()` 后仍如此），上面所有切换走的是地址变化——
     与收藏、后退键同一条路，但不是点按。
  2) 截图未取，同 §8 那条 `NATIVE_BROWSER_VIEWPORT_UNAVAILABLE`；视觉判据只剩 computed 读数。
  3) 红色那枚徽标 `.rail-badge--err`（该组字段级错误数）没造出触发条件，只测到脏计数。
  4) 孤岛**内部**跳组回灌 URL（`mountEditor({ onSection })`）没测：它的触发点在 `.ed-app` 的分区框叠加层点按，
     受限于同一件事（无可见面板即无指针输入）。
  5) `#/preview` 上 `document.title` 停在「控制台」而非「主题预览」——`document.title` 的副作用在 `ConsoleLayout` 内，
     bare 路由挂在布局外没人设它。`git show HEAD~1` 读到的旧件同样只在布局内设，**属先于本批的既有行为**，本批不改。
- 签核状态未翻：DEC-91 仍是**待签核**（标题行照此保留）。本轮落的是用户当场指示的裁决 1 与 2，
  裁决 3～6 与 §7 四条待拍板项都还没落码、也没被代签。

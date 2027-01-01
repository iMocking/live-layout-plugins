# console 统一分组左栏 + 直播数据源配置页 + enhancer 通道（DEC-91 起草，待签核 → **2027-01-01 翻正：已裁并已分批落码，见下方「状态注」**）

> **状态注（2027-01-01，DEC-91 登记批）**：原标题写作「DEC-91 起草，**待签核**」，§10 末另有一句「签核状态未翻：DEC-91 仍是待签核（标题行照此保留）」（原句现读 `:273-274`，工单给的 `:271-272` 是本注插入前的行号；两句保留不抹，就地加注）。两句按现盘已过期，**登记条目已于 2027-01-01 补进 `docs/02-技术方案.md` 的 DEC-91**（本号此前在全 docs 被引用 46 处却没有自己的 `### DEC-` 条目）。逐条归宿：**§0 七项全是 2026-12-24 的用户裁决**（`:12`–`:18`，不是草案）——裁决 1 + 2 随 **`c8016b0`**（2026-12-24 23:32，标题自署 DEC-91）入库；裁决 3 **被 DEC-93 推翻**（2026-12-25 改判「十块全部各成一页」，见本件 §11）；裁决 4 + 5 随 **DEC-96 批**落，入库点是快照提交 **`3abb6e0`**（2026-12-25 22:01，`internal/enhancer/` 13 件在其中；brotli = `github.com/andybalholm/brotli v1.3.0`，现读 `go.mod:6`）；裁决 6 的凭据写面 `secrets.set` / `secrets.state` 随**同一笔 `3abb6e0`** 落（规格在 DEC-95 稿；**DEC-100 不是这一帧的落码条目**，它只改就绪判定的通道位与 D7 外显）；裁决 7 随 **DEC-92 的 S1**（`46786f6`）落。**仍未裁的两项照实留着**：§7 项 2（出网主机白名单写在哪——实物按 DEC-96 稿改写后的形制落了入库常量表 + 后缀形态，现读 `internal/enhancer/api.go:37-40`，本稿给的两枚选项都没选，**不等于已裁**）与 §7 项 3（enhancer 凭据未配置判红还是判降级——**未裁**，DEC-100 答的是缺身份码那一格）。§7 项 1 / 4 / 5 有结论（项 1 随落码结案但两枚选项都没选、项 4 随 DEC-93 定、项 5 的「直播数据源」那一半随 DEC-94 取 **20** 结案，剩下「参数配置」那一半由 DEC-92 追加裁决第 6 条取 **21** 结案——该段正文那句「DEC-92 的『参数配置』页仍待裁」自此只对 2026-12-25 为真）。**本注不代用户签任何未裁项。**〔**2027-01-01 晚些时候（DEC-95 / DEC-96 / DEC-98 追认批）把本注的「仍未裁两项」翻正**：本注写下的「§7 项 2 / 项 3 仍未裁」自该日起过期，两项都有用户裁决了——**项 2 ＝ 按实物追认「入库常量表」这一支**（不是本稿两枚选项里被选中的那枚，而是实物自己定的：`internal/enhancer/api.go:37-40` 的四枚常量 + 热改表 `internal/runtimecfg/runtimecfg.go:329-340` 的 `leafTargets` 现读恰 **9 条且无主机键** ⇒ 「改端点要发版」这笔代价被追认为**有意的安全属性**，不是缺陷）；**项 3 ＝「只改角落词」**（既不是本稿问的「判红」也不是「判降级」：服务端置 `degraded=true` 判红那一案被**明确裁掉**，通道位也**不折进** `LinkState`，落码是 `packages/stage/src/link/store.ts:390-393` 在角落词组装处分流 + 显示层常量 `:159`）。⇒ 本注的「仍未裁的两项照实留着」现读为**§7 五格全有结论**；DEC-91 条目（`docs/02-技术方案.md`）的 §7 五格同步翻正，逐枚读数与红证在那条。**登记面不扩写裁决**，以上照裁录。〕

样机：[docs/design/mockups/console-shell.html](./mockups/console-shell.html)（可直接双击打开；令牌来自生成的
`packages/stage/src/tokens/tokens.css`。样机描述的**左栏 + 去顶栏那部分已落码** `c8016b0`，
**运营拆页已随 DEC-93 落码**（形制改成「一块一页」共十页，不是样机里那四页；见 §11），**数据源页的卡 A 已随 DEC-94 落码**（升到十一页，见 §12），
enhancer 通道**仍未落码**。

## 0. 用户裁决（2026-12-24，七项）

| # | 议题 | 裁决 |
| --- | --- | --- |
| 1 | 顶栏整行 | **去掉**（`控制台 / 主题编辑器 / 运营台` 三枚 NavLink + 重复的当前页标题 `<h1>`） |
| 2 | 左栏归属 | **React 拥有统一左栏**，分「主题组 / 运营组」；editor 孤岛不再自绘导航 |
| 3 | 运营拆页粒度 | ~~**3 块已落面板各成一页**（当日计划 / 普通弹幕 / 数据落库）+ 新增 1 页「直播数据源」~~ → **2026-12-25 用户改判：十块全部各成一页（含未落块的骨架），序号延续主题组从 10 起**，见 DEC-93 与本件 §11 |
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
   **2026-12-25 更正（DEC-93）**：`OPS_COLUMNS` 已随拆页退役，清单搬进 `apps/console/src/legacy/ops/pages.ts` 的
   `OPS_PAGES` 十枚条目（`log` 也成一页），上面那处行号与「三列九块」的形制只描述退役前；本项那句「只有 3 块真在画数据」
   `仍然为真（`landed: true` 恰 `rundown` / `feed` / `storage`）。
    **2026-12-25 再更正（DEC-94）**：清单升到 **十一枚**（新增 `source` 20），`landed: true` 自此是**四枚**
    `rundown` / `feed` / `storage` / `source`——上面那句「只有 3 块真在画数据」只描述 DEC-93 那轮的盘面。
4. **enhancer 与 open 都是占位源**：`PlaceholderFor`（`internal/source/sources.go:121-133`）返回
   `UnavailableSource`，`Available()` 恒 false、`Snapshot()` 是全 null 空图。全仓搜
   `broadcastlv` / `getDanmuInfo` / `live-open` / `biliapi` / `bilibili.com` **0 命中**；`net/http` 只出现在
   `internal/transport/{api,server,static,ws}.go` 的**环回服务端**。**仓内没有任何对外网络客户端。**
5. **可热改路径只有 9 条**：`leafTargets`（`internal/runtimecfg/runtimecfg.go:329-340`）=
   `thresholds.giftCoin` / `audio.volume` / `audio.enabled` / `feed.maxItems` / `feed.opsBuffer` /
   `source.active` / `source.seed` / `source.enhancer.enabled` / `source.enhancer.ackRisk`。
   **`room.*` 与 `secrets` 不在其中**——本件写作时房间号与身份码只能手改 `config/config.local.yaml` 并重启。
   **2026-12-27 现读更正**：§5 那条新帧已落码——`secrets.set` / `secrets.state` 两型在 `internal/contract/events.go:61-62`（`ControlTypes` 15 枚 / `WIRE_TYPES` 26 枚），入站点 `internal/hub/inbound.go:433`（Origin 门槛先于载荷校验），写盘后日志原话是「本机凭据已写入覆盖文件并重装载」（`internal/hub/inbound.go:457`）并回三态回执；
   所以「手改文件 + 重启」不再是唯一路径。`leafTargets` 仍是上面那 9 条不变——**热改面与凭据写面是两条通道**，别把这句读成 secrets 进了 `config.apply`。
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
│ 运营  10   │                                              │
│  10 当日计划│                                              │
│  11 不上屏名单                                            │
│  12 普通弹幕│                                              │
│  …（13～19，共十枚）                                       │
└────────────┴──────────────────────────────────────────────┘
```

（图为 **2026-12-25 DEC-93 落码后的现态**：运营组十枚、序号 10～19。**DEC-94 起再多一枚** `20 直播数据源`（共十一枚、序号 10～20），图未重画，现态见 §12。规划图原本写「运营 4」并把
「直播数据源」排在 10——该页现在只能取 **20**，见 §7 项 4 下方的编号后果。）

- **一条左栏，无顶栏**（P1 已落码 `c8016b0`）。`ConsoleLayout` 只渲染 `<nav class="lh-rail">`（样机里基名是 `.rail`，落码统一补 `lh-` 前缀；
  现盘已有 `lh-console-outlet`，沿用）+ `<div class="lh-console-outlet">`；
  `document.title` 的副作用留在 `ConsoleLayout`（不依赖被删的 `<h1>`）。
- 左栏条目 = 路由条目。主题组的 9 项是 **同一路由 `/editor` 下的 section 切换**（不产生 9 条路由），运营组的 10 项同理是
  **一条 `ops/:page` 路由下的换页**（DEC-93 落码；规划句原本写「4 项 = 4 条独立路由」）。形制：`#/editor/:section` +
  `#/ops/<page>`，`CONSOLE_NAV` 退役为分组数据源 `CONSOLE_GROUPS`，两组的条目分别派生自
  `legacy/editor/sections.ts` 与 `legacy/ops/pages.ts`。
- **editor 孤岛的重构点**（裁决 2 的真实代价，别低估）：`legacy/editor/main.ts` 现在自持 `state.section` 并自绘导航
  （`buildNav` / `updateNav` / `:1183` 的切换入口）。改成：孤岛**订阅**外部 section（经 `mountEditor({ section, onSection })`
  注入 + React 侧路由变化推送），并把 `sectionDirtyCounts()` 与错误计数**回传**给左栏画徽标。
  孤岛自己的 `.ed-top`（rev 徽标 / 模板分段控件 / 连接态 chip / 撤销重做 / 保存并广播）**保留**，它是页头不是导航。
- **ops 孤岛**（DEC-93 已落码，形制与本条规划不同）：**不是**拆成 4 个页面组件，而是把十块分区各写成一页、留在同一枚
  `pages/OpsPage.tsx` 与同一份壳里——壳一次把十段（**DEC-94 起十一段**）`<section data-lh-ops-page>` 写进 DOM，非当前页只打 `hidden`，
  换页只翻 `hidden`（面板层持有挂载点引用，重挂会冲掉未提交的当日计划草稿）。每页保留页头（序号 + 标题 + owner 标签 +
  可抄地址），未落码的七块靠「界面未落码」标签与小标 `未落码` 外显，**不再另设「未落地分区」总览页**。
- 徽标语义沿用现盘：橙＝偏离预设 / 脏项数，红＝该组字段级错误数（落码档名 `.rail-badge` / `.rail-badge--err`，
  样机里的 `nav-badge` 一族随 `lh-` 前缀统一改成 `rail-`）。分组小字落码档名 `.lh-rail-caption`
  （11px / 600 / `0.14em` / `rgba(var(--lh-color-ink-dim-rgb), .72)` / `user-select: none`，不可点）。
  新增一枚 `nav-dot`：只给「直播数据源」用，表示凭据未配置（三态读数里 `missing` 或 `placeholder` 即亮）——**P3 未落**：卡 B 那三态在 ops 这条 WS 上没有字段源（§3 已按实测更正），无凭据可读就没有可亮的点，随 P4 的 secrets 面一起落（DEC-94 登记）。

## 3. 直播数据源页的字段表

分两卡，**按生效方式分卡而不是按业务分卡**——「改了没生效」的唯一可诊断证据就是这个分区。

### 卡 A · 通道（全部走 `config.apply`，热改即时生效）

➡️ DEC-92 草案（[console-config-editing.md](./console-config-editing.md) §3）把这张表的通道改成 `config.save`：本行说的「热改即时生效」仍然成立，多的一件事是**同时写本机覆盖**，否则重启即回 `config.yaml` 的种子值。该规格签核前，本表按现文执行。

| 界面项 | 配置路径 | 现盘状态 | 生效 |
| --- | --- | --- | --- |
| 当前通道 | `source.active` | 可热改 | 即时（会重建数据源，属预期）；**控件自 DEC-105 起是「三档 tab 条 + 当前档说明面板」，不是下拉**——代价就写在切换件正下方，按下之前看得见 |
| 桩源种子 | `source.seed` | 可热改 | 即时 |
| 允许非官方连接 | `source.enhancer.enabled` | 可热改 | 即时 |
| 已确认存续与合规风险 | `source.enhancer.ackRisk` | 可热改 | 即时；两枚同真才连（DEC-11 摩擦设计） |

**四枚已按本表落码**（2026-12-25，DEC-94）：一控件一帧、单键路径、值现校，且**没收到 `session.snapshot` 就拒发**。落码时现读到三条事实，得和这张表一起看——① `config.apply` **既无回执帧也不广播**（`internal/hub/inbound.go:176-213` 只动计数；`internal/transport/server.go:1525` 的收帧循环只认 `OutcomeHello` / `OutcomeSnapshotSent`，`OutcomeConfig` 无下游消费者），所以页面把「已发出」与「已生效」拆成三档证据说；② 切 `source.active` 会**重启数据源**（`internal/transport/server.go:616-623`），`stub → enhancer` 未配凭据即断流，表里那句「即时」是有代价的；③ 热改**不过跨字段校验**（`crossFieldIssues` 只在装载期跑，`internal/contract/config.go:541`），只开 enhancer 一枚会被静默接受，故页内另设双开关点名句。

### 卡 B · 凭据（走新的 secrets 写帧，**写盘 + 重启网关才生效**）

| 界面项 | 落点 | 外显 | 备注 |
| --- | --- | --- | --- |
| 房间号 | `secrets.rooms.<idRef>` | `set(len=N)` / `missing` / `placeholder` | 真值只进本机文件，永不回显 |
| 登录态 SESSDATA | **实物**：`secrets.codes.<room.codeRef>`（既有一格，**不是**本行原写的 `secrets.credentials.<name>.sessdata` 新键） | 同上 | 留空＝匿名：昵称打码、`mid=0`、部分事件收不到。**2026-12-27 按实物翻正**：写入面 `internal/transport/secretscfg.go`、消费点 `internal/enhancer/enhancer.go`；`credentials` 表自 DEC-99 起只装官方通道的 `accessKey` / `accessSecret`。本行草案曾被 ops 回执页照抄成外显文案（缺陷 D7，已修，见 DEC-100 同批段） |
| 房间号引用名 | `room.idRef` | 明文 | 非密；配置里只存引用名 |
| 身份码引用 | `room.codeRef` | 明文 | 本行原句「仅官方通道读；enhancer 不读它」**已按实物更正（2026-12-27）**：`codeRef` 指的是 `secrets.codes.<codeRef>` 那一格，enhancer **读它**当观众态登录态（空值走匿名照常收流，2026-12-27 现网实测）；官方通道将来用的也是同一格——「一格两职」的落差与不迁移的理由见 `docs/02` DEC-100 |

页内右侧常驻**只读链路读数**：`kind / state / degraded / reasonCode / sinceTs`，**出处随行外显**——优先取
`link.status` 广播（真实形制是顶层 `degraded` / `reasonCode` 加内层 `status{kind,state,sinceTs}`，见
`internal/transport/server.go:166-168`，`sinceTs` 是 epoch 毫秒），回落握手快照的 `link` 扩展段，两者都无则空态点名。
**不是**「与 `/status` 同源」：本机层面板不请求 `/status`（REQ-8 / AC-A-09，`ops-sources.test.mjs` 有源文本锁），
读的是这条 ops WS 上已有的两类帧，口径由 `apps/console/src/legacy/ops/sources.ts:linkReadOf` 单源投影。
原规划里的 `available` 一格**已删**——网关的 `Available()` 只参与 Go 侧选择，status 帧里没有这一位，画出来就是编数。
外显由「帧到达 / 操作发生」驱动，无常驻定时器。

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
| P2 **已落码**（2026-12-25，DEC-93，随 `283b010` 入库） | ops **十块各成一页**（不是规划的「4 页 + 未落块总览页」：用户改判推翻裁决 3）+ 主题编辑器改上下两行 | `apps/console/test/ops-entry.test.mjs` 的机检锚（`data-lh-ops-mount` id）是跨文件契约，改名要同步；`pages.ts` 的 id ↔ 挂载点 ↔ 左栏序号三处同源，已由 `OPS_MOUNTS` 差集那条谓词钉住 |
| P3 **已落码**（2026-12-25，DEC-94，随 `283b010` 入库） | 直播数据源页（卡 A 四枚热改 + 链路只读面）；卡 B 与 `nav-dot` 留位，成因见 §3——**左栏序号只能取 20**，10～19 已被 DEC-93 占满 | 卡 A 全部走既有 `config.apply`，零新增安全面，可先落地看到东西 |
| P4 | `secrets.set` 帧 + 落盘 + 脱敏锁 + 立 DEC | 本批唯一新增安全面，单独一批 |
| P5 | `internal/enhancer` 真实现 + brotli 依赖 + 立 DEC 修订 §1.1 + 出网白名单 | 依赖纪律破口；真机联调欠账（无凭据时只能测到形状） |

## 7. 待拍板（P4 / P5 之前需要用户裁）

1. **SESSDATA 的落点键名**：扩在现有 `secrets.credentials.<name>` 条目里加 `sessdata` 字段，还是新起一张
   `secrets.bilibili` 表？前者复用四表结构与 `resolveCredential` 形制，后者语义更干净但要改 `exampleSecretsDocument`
   与契约的 secrets 表清单。
   → **已随落码结案（2026-12-27 追记，两枚选项都没选）**：实物写进既有的 `secrets.codes.<codeRef>` 一格（该格现盘装观众态 SESSDATA、契约语义是主播身份码＝DEC-100 点名的「一格两职」），**没有**在 `credentials` 条目里加 `sessdata` 字段，也**没有**新起 `secrets.bilibili` 表；改名与 schema 迁移在 DEC-100 的「被拒 / 未做」里点名留待后批。
2. **出网主机白名单写在哪**：入库常量表（可读、可机检，但改端点要发版）还是 `transport` 段可配（灵活，但等于给
   「把凭据发到哪」开了一条热改路径）。
   → **2027-01-01 用户裁决＝按实物追认「入库常量表」这一支**（原句的两枚选项保留不抹）。实物现读：`internal/enhancer/api.go:37-40`
   ＝ `apiHost` / `liveAPIHost` / `cometSuffix`（后缀 `.chat.bilibili.com`）/ `staticCometHo`（`broadcastlv` + 后缀，静态兜底），
   白名单判定是一枚闸门函数 `allowedHost`（`api.go:84-92`，判定形制＝三枚等值 + 一枚后缀，注释自署「§5 / REQ-21」）；热改面 `internal/runtimecfg/runtimecfg.go:329-340` 的 `leafTargets` 现读恰 **9 条**、
   **没有主机键** ⇒ 改端点必须重编译发版。本项原本把「改端点要发版」记作这一支的**代价**，追认后它改记为**有意的安全属性**
   （凭据外网目标不可热改）——裁决里没有附带的补偿措施，故不代拟。⇒ **项 2 已裁**，登记见 `docs/02-技术方案.md` **DEC-91**（§7 项 2 注）与 **DEC-96** 条目。
3. **`source.active` 切到 `enhancer` 时，凭据未配置该判红还是判降级**：现盘 `UnavailableSource` 走的是
   「可读状态不是错误」（REQ-26），但本批之后 enhancer 是真实现，真实现拿不到凭据时的外显口径要重定。
   → **2027-01-01 用户裁决＝「只改角落词」**（本项问的两案——判红 / 判降级——**都没采纳**，原句保留不抹）：① 服务端把
   `degraded` 置 `true` 来判红那一案被**明确裁掉**，实现层因此不碰 `gatewayDegraded`；② 把通道位折进 `LinkState` 档位（DEC-104
   的档②）也**不落**，`state` 取值域仍是四档；③ 落码只在角落词这一维分流——`packages/stage/src/link/store.ts:390-393` 在
   `connected` + 通道 `unconfigured` 时取显示层常量 `CHANNEL_UNCONFIGURED_CORNER_WORD`（「通道未就绪」，`:159`）而不是「实时」。
   本项问的「凭据未配置」由此归进同一格外显口径（缺凭据 ⇒ 网关报通道 `unconfigured` ⇒ 角落不宣称实时），**不是**链路红。
   ⇒ **项 3 已裁**；机检索引与四支对照臂见 `docs/02-技术方案.md` **DEC-91** 条目的「§7 项 3」两格与 `docs/04-验收清单.md` 的 AC-A-80（2027-01-01 注）。
4. ~~**未落地的 6 块 ops 分区**要不要在总览页继续外显任务编号（T-2.4～T-2.8 / REQ-29）：外显是交接友好，
   但会让发布包里的界面读起来像半成品。~~ → **已随 DEC-93 定（2026-12-25）**：未落块不再有总览页，各成一页后
   **编号继续外显**——每页页头带 owner 标签，另加「界面未落码」标签，左栏那枚小标 `未落码` 悬停说明「某任务的界面层未落码，
   本页只有挂载点与说明」。半成品感由标签挡，不靠隐藏。
5. **DEC-93 的编号后果（待用户认）**：运营组已占 10～19，P3 的「直播数据源」与 DEC-92 的「参数配置」若并入运营组
   只能取 20 起；若它们要另起一组（如「本机」），序号是否从头另算，属组内编号口径的新决策。→ **2026-12-25 对「直播数据源」页结案**：本批按用户裁决取 **20** 落码（DEC-94），运营组现 10～20 共十一枚；DEC-92 的「参数配置」页仍待裁——并入运营组就得取 21，另起一组则从头另算。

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
  **〔2027-01-01 翻正（DEC-91 登记批；原句保留，标题行按件头那条状态注同步翻正）〕**上面两句只对 `c8016b0`
  那一轮为真，其后的落码与裁决逐条如下——**裁决 1 + 2** = 本轮已落（`c8016b0`，2026-12-24 23:32，提交标题自署 DEC-91）；
  **裁决 3** = **被 DEC-93 推翻**，2026-12-25 用户改判「十块全部各成一页（含未落块的骨架）、序号从 10 起」，
  本件 §0 项 3 已划线作废、§11 记该轮读数，所以它不是「没落码」而是被换掉；**裁决 4 + 5** = 随 **DEC-96 批**落，
  入库点是快照提交 **`3abb6e0`**（2026-12-25 22:01，64 件 / +13,595 −172，`internal/enhancer/` 13 件在其中；
  brotli 落为 `github.com/andybalholm/brotli v1.3.0`，现读 `go.mod:6`，纯 Go 无 cgo，与裁决 5 一致）；
  **裁决 6** = 凭据写面 `secrets.set` / `secrets.state` 随**同一笔 `3abb6e0`** 落（三态 + `set(len=N)` 回执、无原文回显；
  规格在 DEC-95 稿 `danmaku-ledger-and-room-credentials.md`，其件头自述该写面「已随 DEC-96 批落码并在本机真跑过」；
  **DEC-100 不是这一帧的条目**——它裁的是就绪判定按当前通道取 + D7 外显缺陷，别把写面记到它名下）；
  **裁决 7** = 随 **DEC-92 的 S1**（`46786f6`，2027-01-01）落：`config.save` 写盘 + 回执带 `restartSource` /
  `restartSections`，不自动重启、不自动重建数据源。**§7 五项的现态**：项 1 已随落码结案但两枚选项都没选（实物进
  既有 `secrets.codes.<codeRef>` 一格，「一格两职」由 DEC-100 点名）；**项 2 仍未裁**——实物按 DEC-96 稿改写后的
  形制落了**入库常量表 + 主机名带后缀**（现读 `internal/enhancer/api.go:37-40` = `api.bilibili.com` /
  `api.live.bilibili.com` / 后缀 `.chat.bilibili.com` / 静态兜底 `broadcastlv.chat.bilibili.com`），本项给的两枚
  选项都没选，**「被后续批次按另一份规格落掉」不等于已裁**；**项 3 仍未裁**（DEC-100 答的是缺**身份码**的档位，
  不是本项问的缺**凭据**红 / 降级）；项 4 已随 DEC-93 定；项 5 的「直播数据源」那一半随 DEC-94 取 20 结案、
  「参数配置」那一半由 DEC-92 追加裁决第 6 条取 21 结案。**⇒ 本件此刻的准确说法是「DEC-91 已裁、①～⑦ 各有归宿、
  §7 项 2 与项 3 待用户拍板」；本注不代用户签这两项。**登记条目见 `docs/02-技术方案.md` **DEC-91**。
  〔**2027-01-01 晚些时候（DEC-95 / DEC-96 / DEC-98 追认批）把上面这段的两处「仍未裁」与末句翻正**（原句保留不抹）：
  **项 2 已裁＝按实物追认「入库常量表」**（`internal/enhancer/api.go:37-40` 四枚常量 + `allowedHost`（`:84-92`）三值一后缀的闸门，
  热改表 `internal/runtimecfg/runtimecfg.go:329-340` 的 `leafTargets` 现读恰 9 条且无主机键 ⇒「改端点要发版」被追认为**有意的安全属性**）；
  **项 3 已裁＝「只改角落词」**（服务端置 `degraded=true` 判红那一案**被裁掉**，通道位**不折进** `LinkState`，落码是
  `packages/stage/src/link/store.ts:390-393` 的分流 + 显示层常量 `:159`）。⇒ **本件此刻的准确说法改为「DEC-91 已裁、①～⑦ 各有归宿、
  §7 五格全有结论」**；本追认批只照裁登记、不扩写，裁决正文与红证在 `docs/02-技术方案.md` 的 DEC-91 / DEC-96 两条。〕

## 11. DEC-93 拆页轮读数（2026-12-25，运营组十页 + 主题组两行）

用户当场四项裁决（图一 / 图二 / 图三为验收参照件）：范围 = **十块全部各成一页（含未落块）**、编号 = **延续主题组从 10 起**、
底部带 = **参数面板整块搬进去并多列排布**、交付 = **直接落码 + 同批改机检与文档**。这条裁决把本件 §0 项 3 与 §2「ops 孤岛」条
**推翻**（不是照规划落地），形制与本 DEC 记录见 `docs/02` DEC-93。落码面 **12 件改 + 1 件新增**，全部在 `apps/console/` 内：
`legacy/ops/{pages.ts(新),ops.ts,ops.css,dom.ts,panels.ts,main.ts}`、`pages/OpsPage.tsx`、`routes.tsx`、
`layouts/ConsoleLayout.tsx`、`shell/editor-shell.html`、`legacy/editor/editor.css`，测试 `test/{routes,ops-entry}.test.mjs`。

- 六道门（本轮实跑，代码面已随 `283b010` 入库）：`lint:format` 绿、`lint:repo` **10/10 PASS**（250 文本件 / 85 产物排除 / 1 本机跳过）、
  `gen:check` PASS（3 件派生一致，`contract/gateway-v1.json` **未重生成**：入口清单仍五枚，含 `:` 的动态段被两端提取器丢掉）、
  `typecheck` 含 `vet:go` PASS、`npm run build` 通过（`dist/console` 16 件 / `dist/live` 9 件——未新增产物件（`test/onair-purity.test.mjs` 实扫），console 的 JS 字节随源改动、不声称未变）、
  `npm test` 五组 glob **356 用例 → 355 绿 1 红 / 0 skipped**。唯一红仍是 §9 那条环境项
  `test/gateway-persist.test.mjs:91`（本机 `config/config.local.yaml` 有 `persist.enabled: true`，先于本批、本批不修）。
- 用例数 353 → **356**（+3 = `routes.test.mjs` 5 → 7、`ops-entry.test.mjs` 7 → 8）；分面 `shared` 57 / `stage` 117 /
  `live` 12 / `console` 75 / 根 `test` 95 = 356，共 32 件（逐面 `node --test "<面>/test/*.test.mjs"` 现读，非推算）。
- 主题组那处错乱的根因**不是**左栏批的 CSS 写坏，而是 `.ed-main` 用三轨 auto-placement 却少了一枚可见子项：
  P1 之后 `.ed-nav` 在 `externalNav` 下被打成 `hidden`，auto-placement 整幅左移一轨（导航位空、属性面板顶到第三轨、舞台压窄）。
  改成**单列两行 + `grid-row` 显式放置**后，轨数与可见子项数解耦——这类「隐藏一枚子项就位移整幅」的形制在 editor 里还有别处，
  本批只修了被指出的这一处。
- 真浏览器读数（内置浏览器，视口 1707×928，dev 5174）：`.ed-main` 1499×878、行轨 `562.484 / 315.516`；
  `.ed-stage-wrap` y50 h562 与 `.ed-props` y612 h316 **相接不重叠**；`.prop-body` 三列各 496.33、三列行卡 x = 208 / 704 / 1201、
  整幅块宽 1489 与 1457、带内滚动 `scrollHeight 478 / clientHeight 251`；文档与 outlet 横纵溢出 **0**。
  ops 侧左栏 **19 枚**条目、五枚 `#/ops/<id>` hash 各只揭开同名一页、切走再切回 `storage` 面板未被重建。
- 注入红证四臂（注前 `cp` + md5、还原后逐字节吻合；细节见 `docs/02` DEC-93 的红证条）：A1/A2 各 **恰 1 枚红**（右边轨 /
  不是单列），A3 **恰 1 枚红**（揭开的不止默认页），A4 **恰 2 枚红**（缺挂载点 + 挂载点没落在同名页块里）。
- 仍未证（点名，别读成通过）：**真指针点按**没测——面板不可见时 `ax.click` 静默 no-op（本轮 `ax.click(59)` 无反应），
  上面所有切换走地址变化；**窄屏媒体查询与 `--ed-props-band` 短视口档没复验**——`.ed-app` 有 `min-width: 1180px`，
  用 iframe 替身测不出视口级断点（本轮先按此废掉了一版替身读数）；**截图未取**（`NATIVE_BROWSER_VIEWPORT_UNAVAILABLE`）；
  上屏 overlay 未动，本批不碰播出面字节。
- 一处**顺带修掉的用户可见假话**：ops 分区带那句把机检件写成 `apps/live/test/ops-entry.test.mjs`——P3 起该路径不存在，
  现改成 `apps/console/test/ops-entry.test.mjs`。同因（背来的旧读数写进界面文案 / 文档现状句）在本批一并改了
  `README.md` 的 ops 现态三句与 `docs/04` AC-A-67 / AC-A-70 的方法句；`docs/03` 只**新加了一段带日期的里程碑现状**去覆盖
  旧形制描述。**保留不动的是各处带日期的历史读数**（`docs/03` T-2.1 那条 2026-12-16 状态行、`docs/04` AC-A-16 的状态行、
  `docs/03` 的 P5 批次行、README 的 P5b 条目）——它们描述的是当时盘面，改它们等于抹掉证据链。

## 12. DEC-94 数据源页落码轮读数（2026-12-25，卡 A 四枚 + 弹幕页口径）

用户当场两项裁决：落点 = **本批直接落「直播数据源」页**（不是弹幕页挂只读带、不是 docs-only），左栏序号**只能取 20**；弹幕页那枚筛选器 = **改「按帧标注」口径**。§3 卡 A 与 §6 P3 行按此翻态，形制与代价记在 `docs/02` DEC-94。落码 **6 件代码 + 5 件机检**，全在 `apps/console/`、样式面零改动（新页复用既有 ops 类），**已随 `283b010` 入库**——该笔同时带走 DEC-93 那批未提交的代码面（两批共用 `ops.ts` / `pages.ts`，按路径拆不开），所以逐件归属是按内容判的、不是按提交面判的。

- 六道门（本轮实跑）：`lint:format` 绿（四件新改文件先 `prettier --write` 才转绿）、`lint:repo` **10/10 PASS**（252 文本件 / 85 产物排除 / 1 本机跳过）、`gen:check` PASS（契约件未重生成：复用 `config.apply`，入口仍五枚）、`typecheck` 含 `vet:go` PASS、`npm run build` 通过（`dist/console` 16 件 / `dist/live` 9 件，新页进的是既有 ops 岛 chunk）、`npm test` 五组 glob **370 用例 → 369 绿 1 红 / 0 skipped**。唯一红仍是 §9 那条环境项 `test/gateway-persist.test.mjs:91`——本轮再坐实一次：`internal/paths/launch.go:69` 用 `FindRepoRootOr(exeDir)` 锚 exe 目录，仓内产物向上仍找到真仓并读 gitignore 的 `config/config.local.yaml`（现盘 `persist.enabled: true`），与临时根无关。
- 用例 356 → **370**（+14 全在新增 `test/ops-sources.test.mjs`），分面 `packages/shared` 57 / `packages/stage` 117 / `apps/live` 12 / `apps/console` 89 / 根 `test/` 95 = 370。逐面 glob 是 `<面>/test/*.test.mjs`，**根面写成 `test/test/*.test.mjs` 会汇总报 0 用例**（本轮踩过：那是假绿，不是绿）。
- 机检锚四处同源已改齐：`OPS_PAGES` 十一枚（新增 `source` / num `20` / `landed: true`）、壳内 `data-lh-ops-mount="source"`、`ops-entry.test.mjs` 的 `OPS_MOUNTS`、`routes.test.mjs` 的序号集 `10…20` 与 landed 清单 `rundown / feed / storage / source`。另修一处**会漏检的谓词**：`ops-rundown.test.mjs` 那条锚点表普查原本要求 `PANEL_ANCHORS` 每枚都是 `[attr="value"]` 字面，函数形制的 `srcField` 会被直接判成非形制；改成按 `SOURCE_FIELD_LIST` 展开四枚并断「展开数 = 表键数 − 1 + 字段数」，否则新控件那一族恒不检。
- 注入红证四臂（注前 `cp` + md5，还原后逐字节吻合，复跑 69/69 绿）：B1 条目 id 改名 **3 枚红**；B2 面板体 seed 锚改名 **5 枚红**；B3 `align()` 旁证谓词退回 `current === link.kind`（把快照投影当作证）**恰 1 枚红**；B4 筛空文案退回旧字面 **2 枚红**。
- 仍未证（点名，别读成通过）：**原生指针点按与截图没做**——§11 那条「面板不可见时 `ax.click` 静默 no-op」本轮未解（同日补充轮把活体推到 `automation.fill` 那一档，见 §13）；**真网关「切 enhancer 后断流」的活体对照没跑**（本机无凭据、`config.local.yaml` 未开 enhancer），所以 enhancer 那两枚的外显只到形制级；**「切通道会重启数据源」未加二次确认弹窗**；`sinceTs` 跨时区格式化未测。播出面未动，上屏字节与徽标不在本批。
- §7 项 5 的编号后果**只对「直播数据源」页结案**（已按 20 落码）；DEC-92 的「参数配置」页仍待裁——并入运营组就得取 21，另起一组则要从头另算，那条决策没被本批代签。

## 13. DEC-94 补充轮（2026-12-25 同日）：真网关活体 + seed 控件补 `max`

本轮不新增页面、不新增契约面，只做两件事：把 §12 那句「全走假根 DOM」换成活体读数，以及修掉活体里撞出来的一处控件属性缺陷（代码面已随 `f530278` 入库）。`sinceTs` 一类时间读数是网关值按本机钟格式化的结果。

- **渲染面**：左栏十一枚条目 10～20 与 `source` 20 的卡 A 四控件、三块读数容器在真页面出现，无缺位锚点表现。
- **弱旁证 → 权威对齐各响一次**：seed `0 → 7` 发出后是 `待对齐 1 项` +「`source.seed`：链路已重启（同种子重放同一序列，REQ-25）」；刷新页面（重连取新快照）后是 `待对齐 0 项（无在途热改）`、控件现值仍 `7`，且右侧读数的出处行由「`link.status` 广播 · 本机收到于 …」换成「`session.snapshot` 的 link 段（网关侧扩展，只本机层消费）」——这两档的分工是文档写过的，本轮第一次在同一条链上各拿到一次真实读数，而不是只在假根 DOM 里排时序。
- **切通道的代价句有活体对应**：`stub → open` 后读数为 `kind=open（官方通道） / state=unconfigured（未就绪） / degraded=false / reasonCode=source-not-ready（该通道尚未实现，占位源不发事件） / sinceTs=01:50:40`，通道说明同步换成「本仓未接入（T-3.1～T-3.6 未落）：切过去会立刻变 unconfigured，普通弹幕停流」。也就是 `docs/02` DEC-94 代价 ① 那句「会断流」不是文案推测。
- **还原与收尾**：`open → stub` + seed 归 `0`（`待对齐 2`，两枚各出一句旁证），随后关掉临时页、按 PID 树收尾（`node scripts/run-go.mjs dev` → `lh-dev.exe` 8080 → 5173 / 5174 / 5310 三个子进程），`netstat` 复查三端口已无监听。`npm run stop` 自身按实登记 rc 非 0——它不动「不在 dev 账本里」的进程，那是它的既有纪律，不是失败。
- **热改不落盘的活体证据**：`config/config.yaml`（5,858 B / 2026-12-24T10:17:29Z）与 `config/config.local.yaml`（374 B / 2026-12-24T13:54:37Z，gitignore 件，`.gitignore:19`）在本轮改值后 mtime 一个都没动。
- **缺陷**：桩源种子控件只写了 `min="0"`，没有 `max`——真 AX 树因此报 `valuemax="0"`（`type="number"` 缺省上限被读成 0），越界值只剩 `plan()` 发帧前那道现校，spinner 与浏览器自带的范围提示都不成立。修法是把区间从常数算出来写进属性，**源码面不出现十位数字面量**（`sources.ts` 里 `1000000000` 字面 0 命中，`lint:repo` 的 `room-id-literal` 仍 PASS）。
- **判据**：加在 `ops-sources.test.mjs` 既有「壳」用例里（用例枚数不变，`npm test` 仍 370），断两件事——控件带 `min` / `max` 两枚属性；`SOURCE_SEED_MIN` / `SOURCE_SEED_MAX` 与 `contract/gateway-v1.json` 的 `configFields.rows` 中 `source.seed` 那行的 `min` / `max` 同值（契约里上限是字符串 `"1e9"`，故按 `Number()` 比），让页面常数不是脱离契约的第二份真值。
- **控制臂**：同一谓词作用在 `git show HEAD:apps/console/src/legacy/ops/sources.ts` 落出的临时件上得 `true|false`（min 在、max 缺），作用在工作树得 `true|true`；临时件与探针脚本本轮删净（`git status --porcelain` 只剩本批要改的文件）。
- **活体复测**：真 AX 树该 spinbutton 现为 `valuemin="0" valuemax="1000000000"`，页面值与快照对齐。
- **仍未证（本轮没解锁的）**：截图照旧 `NATIVE_BROWSER_VIEWPORT_UNAVAILABLE`（`visible=false / attached=false / visibilityState=hidden`，`activate()` 不解锁）；原生指针点按仍缺——对 `<option>` 的 `automation.click` 报 `HOST_CALL_FAILED: Node does not have a layout object`，上面所有改值走 `automation.fill` + `Enter`（UID 级操作，落到真实 DOM 元素，但不是指针点击）；真网关「切 enhancer 后断流」的凭据级对照没跑；`sinceTs` 跨时区格式化没测；二次确认弹窗没加。

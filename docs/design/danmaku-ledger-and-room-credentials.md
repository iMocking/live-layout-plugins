# 弹幕台账（12 页）与直播间凭据写面（20 页）· DEC-95

> **状态：起草，待整体签核；但「零落码」这句已被后续批次部分作废**——本稿的凭据写面（`secrets.set` / `secrets.state` 三态回执，DEC-95 卡 A/B）已随 DEC-96 批落码并在本机真跑过（写盘保留既有覆盖与注释、回执只念键名与三态、无真值回显），台账 12 页与 20 页的其余施工项仍未落。
> 现读判据见 DEC-96 稿 §12.2；`docs/01～04` 的连带面（REQ-10 五类 / AC-A-11 / AC-A-19 / AC-A-75）也已在同批翻正，不再等签核后统一改。
> §7 的四条主裁 + 三条小项**已于 2026-12-25 全部裁完**，本稿的施工项无待答；同日另裁「下一批主攻 T-3.7
> 非官方增强链路、压缩取 `protover: 3` + brotli」，那条的规格归 **DEC-96**（本稿只留 §0.10 / §0.11 的现盘事实）。
> **本轮因用户实测「配了房号仍无弹幕」新登记两条待裁**（都不在本批施工面内）：观众端空态文案的两个档位、
> 以及「普通弹幕在本仓没有实时滚动面」这条与 REQ-10 冲突的产品形态问题（同日实测坐实并**已裁甲 = 弹幕进现有面板**，落码面见 DEC-96 §10），见 §9 末两条。
> **状态翻正（2027-01-01，DEC-95 追认批）**：上面那句「起草，待整体签核」自该日起过期——**本号已有 `### DEC-` 条目**（`docs/02-技术方案.md` **DEC-95**，与 DEC-96 / DEC-98 同批补入；此前本号被全 docs 引用 **62** 处却没有自己的条目，口径＝跟踪面 + 带号边界 + 本批落文之前）。四条主裁与三条小项的**逐枚归宿**写在 §7 那张表的 2027-01-01 注里，要点三处：**裁决 2**（补 `offset` 与总页数）按实物改写成**游标分页**、**裁决 3**（数字房间号落进 `sessions`）由用户**撤销该裁跟实物**、**裁决 4**（SESSDATA 的键名）按实物改写为 `secrets.codes.<codeRef>`。另外两条与验收面有关：**`AC-A-74` 的预留随本批撤销、缺号作废不复用**（本稿不立验收条），`docs/03` 的未落项挂在既有 **T-2.3 一族**的带日期状态注上（不新立 `T-` 号）。
> 样机：[docs/design/mockups/console-ledger.html](./mockups/console-ledger.html)（可直接双击打开；活体读数见 §10）。
> 编号现算：2026-12-25 现读 docs 全集（**除本稿与本样机**）最大号 DEC-94 / REQ-59 / AC-A-73 / B-12，
> 本批新取 **DEC-95**、**REQ-60**、**AC-A-74**；下一份稿从 **DEC-96 / REQ-61 / AC-A-75** 起。
> 左栏序号不新增——12 与 20 都是**就地改造已落页**，21 仍归 DEC-92。

---

## 0. 本轮现读事实（设计前提，逐条可复算）

写这张稿前先把我打算改动的那几层的**现盘状态**读干净，避免按记忆设计。以下每条都给锚点。

1. **20 页看不到房间号配置项，是设计如此、不是渲染故障。**
   `apps/console/src/legacy/ops/sources.ts:588-601` 的 `renderSourceScopeRead()` 就是那三条「本页留位」说明行，
   原文写着「凭据（房间号 / SESSDATA / codeRef）…… 写帧归 DEC-92 的 `secrets.set`（P4）」。
   仓内入站写帧全集只有 hello / config.apply / rundown.save / filter.append / theme.save / storage.save / action.pin，
   **`secrets.set` 与 `config.save` 全仓 0 命中**。所以这一格今天不可能有控件，画了就是假按钮。
2. **配好房间号也拿不到真弹幕。** `internal/source/sources.go:3` 原文：「本批只有 `stub` 是真实现，
   `open` / `enhancer` 返回占位源」，`Available()` 恒 false；真实拉流是 **M3 的 T-3.1～T-3.6，整段未落**。
   本批交付的是「配置能存、能回执、能读回三态」，**不是**「弹幕进来了」。这条必须印在页面上（§2.6），
   否则下一轮测试又会把「没数据」当成配置写错。
3. **批量落库已经存在，本批不重造。**
   - `internal/eventstore/sink.go:12-43`：`Enqueue` 用 `select … default` 投递，队列满即 `dropped+1` 并**永不阻塞**
     调用方——上屏广播在 `internal/transport/server.go:464-468` 已经发生在这条旁路之前；
   - `internal/eventstore/store.go:295-336`：worker 每 `flushInterval` 或攒够 `BatchSize` 行才 `CreateInBatches`；
   - `internal/eventstore/config.go:43-48`：`DefaultQueueSize = 1024`、`BatchSize = 64`、`FlushInterval = 500ms`、`PruneInterval = 1h`。
   「先展示后落库、按频率批量写、数据多时不高频打库」这三条要求今天已被满足，只是**页面上没说出来**（§4.4 改成外显）。
4. **时间已是毫秒数值入库。** `internal/eventstore/models.go` 里 `Event.Ts` / `Event.ReceivedAt` / `Session.StartedAt`
   都是 `int64` Unix 毫秒，`api.go:149-150` 也按数字外显。缺的只有**显示层**：
   `apps/console/src/legacy/ops/dom.ts:114-135` 只有 `clockText`（HH:MM）与 `clockSecondsText`（HH:MM:SS），
   全仓没有任何 `YYYY-MM-DD` 形制的格式化器。
5. **id 现状决定了 ULID 只能是新增键。** `events.id` 是 `uint64` autoIncrement，且**同时是 HTTP 游标**——
   `api.go:61` 把末行 `ID` 外显成 `nextCursor`，`api.go:206-217` 把 `before` 解析回来做 `id < ?`；
   `sessions.id` 是 `store.go:287-293` 的 16 字节 crypto/rand hex（32 字符）。
   所以 ULID 是**第三把键**：新增列 + 唯一索引 + 外显优先，游标与外键一字不动。
6. **「按不同账号开播筛选」现在做不到。** `Session` 只有 `{ID, StartedAt, EndedAt, Source}`
   （`models.go:22-27`），`Source` 是通道 kind（stub/open/enhancer），**全仓没有任何地方把房间 / 主播身份写进 DB**。
   这条是本批唯一需要**改 schema** 的诉求。
7. **台账的读面已经建好，缺的是消费方。** REQ-57 的三端点（`internal/transport/api.go:18-20`）：
   `/api/events`（`limit` 默认 50 / 1..200、`before` 游标、`session` / `type`（11 型逗号子集）/ `actor` / `since` / `until` 毫秒闭区间、
   `ORDER BY id DESC`、返回 `{ok, items, nextCursor}`）、`/api/events/count`（**同一套过滤条件**下的 `total` + 11 型分布）、
   `/api/sessions`（`started_at DESC`，`limit` 默认 20 / 1..100）。
   `apps/console/src` 里 `fetch(` 0 命中、`api/events` 与 `5310` 也 0 命中——**消费侧一条都没接**。
   两处文本锁是**分文件**的，不是全仓禁令：`ops-collect.test.mjs:458-479` 管 `legacy/ops/main.ts`，
   `ops-sources.test.mjs:559-569` 管 `legacy/ops/sources.ts` + `panels.ts`。
8. **没有共享分页器。** 全仓唯一一枚 `<table>` 是 `apps/console/src/legacy/ops/rundown.ts:406-412`，
   样式在 `apps/console/src/legacy/ops/ops.css:331-367`（`thead th` 已 sticky，符合既有偏好）。
9. **左栏分组标题今天已经比菜单项小且淡**，本批是「再压一档」而不是「改成」：
   `apps/console/src/layouts/console.css:41-48` `.lh-rail-caption` = `11px / 600 / letter-spacing 0.14em / rgba(--lh-color-ink-dim-rgb, 0.72)`，
   对照 `:53-66` `.lh-rail-item` = `34px 高 / 12.5px / rgba(…, 0.92)`。镜像样机在
   `docs/design/mockups/console-config.html:61-68` 有一份同值副本要同步。
10. **真弹幕今天不可能出，且与配置无关**（2026-12-25 用户实测「配了房间号还是没弹幕」后现读复核）：
    - 通道层没有实现——`internal/source/sources.go:53` `Available()` 恒 false，`:122-134` `PlaceholderFor`
      点名 `open` 归 T-3.2 / T-3.3、`enhancer` 归 **T-3.7**（`docs/03-任务分解.md` 的 M3 段）。
    - 网关**没有任何出站网络客户端**：`internal/` + `cmd/` 里 `net.Dial` / `http.Get` / `DialContext` 合计
      1 命中，且在 `cmd/lh-dev/main.go:720`（本机端口探测）→ 物理上到不了 B 站。
    - 界面上**没有房间号输入控件**（全仓 `input` 含 room 语义者 0 命中），真值只能手填
      `config/config.local.yaml` 的 `secrets.rooms.<idRef>`；本机那份文件只有 `persist` 与 `theme` 两段，
      **连 `secrets:` 都没有**，而 `config/config.yaml:91` 仍是 `<你的房间号>` 占位
      （`git status --porcelain -- config/` 空 → 模板未被改过、真值未入库）。
    - 观众端把这件事**说反了**：占位源报 `state: unconfigured` 但 `degraded: false`（`sources.go:43`），
      而 stage 只在 `degraded === true` 才改链路词（`packages/stage/src/link/store.ts:348`）→ 链路仍显示「实时」，
      同时 `packages/stage/src/feed/feed.ts:160` 的空态写「暂无达标事件」，读起来像「连接正常、只是没人过阈值」。
      这条属 `packages/stage` 面、**不在本 DEC 范围**，登记待裁（见 §9）；同日裁了「下一批主攻 T-3.7」，
      本条最自然的落点是随 DEC-96 一起做（**只是我的建议，未获裁**）。
11. **起草时的结论是「就算 T-3.7 落了码，用户参照的那张图也不会变成那样」——形状不同不是 bug；同日裁甲 之后这句只对「甲 未落码的现盘」成立**：
    - 观众端 直播动态 只收四类上屏事件（`internal/contract/events.go:26-31` `OverlayEventTypes` =
      `event.guard` / `event.gift` / `event.follow` / `pin.ask`），`chat.raw` 在
      `packages/stage/src/feed/feed.ts:80-83` `feedKindOf` 就被判 `null` 挡掉（REQ-10 / DEC-3 的口径）。
      所以「测试弹幕」这种普通弹幕**按设计永远不进那块面板**，蓝框那种「逐条弹幕列表」是直播姬弹幕姬的形态。
    - 与之一致的是 T-3.7 自己的范围句（`docs/03:359`）：enhancer 只产出 `metric.extended` 三项与
      **ops 侧** `chat.raw`；REQ-19 又把这三项的展示位置限死在本机层（观众可见层不出现）。
    - 因此本批台账页（DEC-95 卡 B）才是「逐条弹幕 + 可筛选」的对应物，而它的验证动作应当是
      **发一条上舰 / 关注 / 达标礼物看 overlay，或看台账页**——不是「发普通弹幕看 直播动态」。
      这句要写进落码批的验收步骤，否则下一轮还会出现同样的误判。
    - **2026-12-25 裁甲 后的更正**：`chat.raw` 升为第五类上屏事件一旦落码，上面那句验证动作就反过来——
      「发普通弹幕看 overlay」成为合法验收路径，但**前提是名单强制点先落**（DEC-96 §10.2 / §10.5 的 E0）。
      两批不同序时，验收步骤要按当轮实际落码面写，不得提前引用甲 的行为。

---

## 1. 四条诉求 → 落点

| 诉求（用户原话口径） | 落点 | 本批动作 |
|---|---|---|
| 现有弹幕管理 → 「弹幕台账」，正常表格 + 分页器 + 筛选条件 | **12 页就地改造**（id 保留 `feed`，label/title 改） | 卡 B（§3） |
| 直播配置承载真实主播间 key 的必要信息，且**落在现有直播数据源界面** | **20 页卡 B 留位处替换成真写面** | 卡 A（§2） |
| 所有 id 用 ULID；时间毫秒入库、用时转年月日时分秒 | 新增唯一键（原字段保留）+ 显示层格式化器 | 卡 C（§4） |
| 弹幕先上观众端、再落库，可按频率批量写 | **已满足**（§0.3），本批只做外显与回归锁 | 卡 C §4.4 |
| 主题组与运营组标题更小更淡 | `console.css` + 两份样机镜像 | 卡 D（§5） |

「工作台归档台账与观众端滚动条无关」这条口径的落地形式（2026-12-25 已裁）：**观众端右侧滚动条属
`packages/stage` 的事件流区，本批零改动，也不搬到别的页**；12 页整块换成台账，页内定位写成
**主播自查自纠**（回看自己直播间里落库的弹幕与事件，调阈值、调名单、找漏放）。
分区纪律不变：卡 B 只读 DB，不读 `collect.ts` 的内存缓冲当数据源，也不写任何上屏连接（DEC-2 / AC-A-18 判定面）。

---

## 2. 卡 A｜20 页「直播间凭据」真写面（DEC-91 P4 的落地位置改到本页）

### 2.1 帧

- 新增入站写帧 `secrets.set` + 出站回执 `secrets.state`，形制照 `storage.save` / `storage.state`
  （`hub.ts` 来源门五条 + `hub.counters` 计数 + ops / editor 握手补发），**不复用** `config.apply`
  ——`inbound.go:176-213` 的 `config.apply` 只动计数器，且热改跳过 `crossFieldIssues`，语义是「生效配置」而不是「落盘真值」。
- 每对写帧让 `CONTROL_TYPES` 13 → 15、`WIRE_TYPES` 24 → 26。若与 DEC-92 的 `config.save` / `config.state` 同批落，
  就是 13 → **17** / 24 → **28**；分两批各自 +2。契约件（`contract/gateway-v1.json`）须重新生成（`npm run gen:check` 对账）。

### 2.2 控件与落点（只写本机 gitignored 文件）

| 控件 | 写进哪条引用 | 现盘来源 |
|---|---|---|
| 房间号（数字） | `secrets.rooms.<room.idRef>` | `config/config.yaml:47` `room.idRef: primary` |
| 主播身份码 | `secrets.codes.<room.codeRef>` | `config/config.yaml:48` `room.codeRef: host` |
| SESSDATA | `secrets.credentials.<name>.sessdata`（**新增字段**） | 现有 `credentials.<name>.{accessKey,accessSecret}` |
| SESSDATA 条目名（下拉，只在已声明条目里选） | 上述 `<name>`，**只作用于 SESSDATA 那一格** | 模板 `config.yaml:89-100` 四表占位 |

- **SESSDATA 落点是 DEC-91 §7.1 挂着没裁的那条，本 DEC 在此裁掉**：放进 `secrets.credentials.<name>` 与
  accessKey / accessSecret 同层，理由是「一条通道凭据的三部分」比再造第五张表更容易守脱敏面。
  代价登记在 §8：`credentials` 行的字段集变大，`configFields` 与契约要重出。
- 引用名由网关侧生效配置给出，**界面上不让用户自由填引用名**——填出一个没人引用的 key 等于配了个死值；
  页面把生效引用名念出来（`房间号键名：primary`），并在三态回执里点名它。
- 由此推论（样机原稿违反过，已改）：那枚条目名下拉**不能同时决定三格落点**。若切到 `host` 就把房间号写进
  `secrets.rooms.host`，用户配的正是网关不读的那条——死值。所以房间号 / 身份码两格的引用名固定读
  `room.idRef` / `room.codeRef`，下拉只管 SESSDATA 挂在哪个 `credentials.<name>` 下，且**回执行的键名跟着它变**
  （`secrets.credentials.<name>.sessdata`），让「写去哪条」在页面上可核对。
- 写盘复用 `persist.WriteAtomic` + `config.local.bak` 备份 + 保留注释/键序（与 `storage.save` 同一路子，
  `server.go:842` / `1006` 是同函数两个调用点）。**buvid3 / buvid4 不进界面**（沿用 DEC-91 裁决 6）。

### 2.3 真值纪律（这条最容易写坏）

- 回执三态只说 `missing | placeholder | set(len=N)`，**永不回显原文**；沿用 `contract.MaskSecret` 的形制。
- 输入框 `type="password"` + `autocomplete="off"`，提交后**清空控件**，值不进面板状态、不进 `collect.ts` 缓冲、不进快照。
- `Bootstrap.Secrets` 今天已经不进 `/status` / 日志 / 广播；本批新增机检锁：`secrets.state` 的载荷字段集固定，
  且 `EffectiveView` 投影面（`source` / `thresholds` / `audio` / `feed`）不扩，房间号不会被顺带投影出去。
- 写入 `secrets` 的是真值，**而台账与 `/api` 面按已裁口径会把数字房号也带出来**（`sessions.room_number`，见 §4.3）——
  所以「真值只进本机文件」这条在本批之后只剩**半真**：文件仍本机、DB 与响应面不再只有引用名。
  防线、代价与截图风险逐条点名在 §4.3，签核即等于接受它。

### 2.4 生效语义

无 SIGHUP、`Effective` 结构里没有房间字段 → **改完必须重启网关**。页面在写成功后直接把这句话打出来，
并把「已写入但本次进程未生效」作为回执的第四种外显态（区别于失败）。

### 2.5 与 `source.active` 的关系

20 页卡 A 的四枚热改控件（DEC-94 已落）与卡 A 的通道下拉决定「用哪条通道」，卡 B 决定「这条通道拿什么身份去连」。
`Enhancer.enabled` 与 `link.status` 的读数已经落页；本批把两者之间的**因果**写成人话：
`通道 = open 且 房间号 missing` → 一行 degraded 说明，指向 §2.6。

### 2.6 必须印在页面上的前置说明（本批最重要的一条文案）

> 凭据写进的是本机配置文件，**不代表弹幕已经能拉**。真实拉流通道（`open` / `enhancer`）在当前代码里是占位源
> （`internal/source/sources.go:53` `Available()` 恒 false）：`open` 归 T-3.2 / T-3.3，且需要已审核项目的
> `access_key` / `access_secret`；**弹幕这条实际要的是 T-3.7 `UnofficialEnhancer`**（`get_info` →
> `getDanmuInfo` → `broadcastlv` 长连，出厂默认关、需 `enabled` 与 `ackRisk` 双开）。两条都没落，
> 所以台账在这些通道落地之前只会有 `stub` 夹具数据。

---

## 3. 卡 B｜12 页就地改造为「弹幕台账」

### 3.1 页面身份

- `pages.ts:65-73` 的 `id: "feed"`、`num: "12"` **保留**（改 id 会连带 `data-lh-ops-mount` / `OPS_MOUNTS` /
  `routes.test.mjs` 的 landed 清单四处锚点，且让已发出去的 `#/ops/feed` 地址失效）；
  `label` 改「弹幕台账」、`title` 改「弹幕台账（落库归档）」、`owner` 补 DEC-95、`note` 重写。

### 3.2 表格列（`ORDER BY id DESC`，最新在上）

| 列 | 取值 | 说明 |
|---|---|---|
| 时刻 | `ts` → `YYYY-MM-DD HH:mm:ss` | 新格式化器 `dateTimeText(ms)`（§4.2）；本地时区 |
| 到库 | `receivedAt` → 同上 | 与 `ts` 分列，差值就是链路延迟的可见证据 |
| 帧型 | `type` | 11 型全集（不只 chat 两型——台账是全量归档） |
| 正文 | `text` | 空值走 `EMPTY_VALUE_PLACEHOLDER`，转义照 `escapeOpsText` |
| 发送者 | `actor.nickname` + `actor.openId`（小字第二行） | 昵称可缺（`chat.cmd` 无 actor 也照样列行） |
| UID | `actor.uid` | 缺项不写 0，写占位 |
| 标注 | `payload.origin` | `open` / `unofficial` / 缺 → 帧型退化（DEC-94 口径） |
| 场次 | `sessionId` 前 8 字符 + 复制全串 | ULID 落地后主显 `sessionUlid` 短形（§4.1） |
| ID | ULID 短显前 8 + 复制全串 | `events.id` 游标另存一行小字，供「复制游标」排查 |

样式复用 `.lh-ops-table`（`ops.css:331-367`，`thead th` 已 sticky，滚动时表头不丢），
新增类名只用现成令牌；**不引入第二处色值来源**（`color-single-source` 闸门）。

### 3.3 分页器：本批给服务端补 `offset` 与总页数（2026-12-25 已裁）

裁掉了我原稿的「只有上一页/下一页」方案。落地要动的是服务端，不是只画控件：

- **`/api/events` 新增 `offset` 参数**：`internal/transport/api.go:284` 的查询参数**白名单**加一枚，
  新解析函数 `parseOffset`（非负整数、带上限），`eventstore.QueryEvents` 签名加 `offset int`，
  查询尾部 `Order("id DESC").Limit(limit).Offset(offset)`。游标 `before` **保留**（既有 AC-A-68 读数与
  `nextCursor` 语义不动），两种分页形制并存但界面只用 offset。
- **响应体加 `total`**：`QueryEvents` 的返回从 `{ok, items, nextCursor}` 变成 `{ok, items, nextCursor, total}`，
  `total` 由同一次请求内复用 `CountEvents` 的谓词得到（`api.go:71-102` 已吃同一套过滤条件，
  所以「本筛选共 N 条」与「第 X / Y 页」是**同一个 filter 的两个读数**，不会互相打脸）。
- 控件因此可以真做：`共 N 条 · 第 X / Y 页` + `首页` / `上一页` / `下一页` / `尾页` + `跳到第 [ ] 页`。
- **代价点名（这是本批新增的每轮成本）**：每次翻页多跑一次 `COUNT(*)`；`config/config.yaml:79`
  的 `persist.retentionDays: 0` 是**永久保留**（`store.go:439` 只在 `>0` 时清理，且 sessions 从不删），
  所以累计行数只涨不落。守卫取两条：① `offset + limit ≤ OffsetWindowMax = 5000`，越界返回
  `bad-params` 并在页面上提示「请收窄时间范围」；② 台账页把「先按开播账号 / 场次 / 时间范围筛，再翻」写在筛选区旁。
  这两个数要进契约 `storage.api.limits.events`（新增 `offsetMax` / `windowMax`）并与
  `transport/pack_test.go` 对账、`npm run gen:check` 重出。
- 历史行（迁移 v2 之前入库的）没有 ULID，但 `id` 连续，offset 分页对它们同样成立——
  不因为「无 ULID」把行漏掉。
- 分页器抽成 `apps/console/src/legacy/ops/pager.ts`（纯模型 + 渲染，无状态泄漏，每页条数可选），
  供后续 11 / 17 页复用；仓内今天没有任何共享分页器（唯一一枚 `<table>` 在 `rundown.ts:406-412`）。

### 3.4 筛选条件

| 条件 | 参数 | 形制 |
|---|---|---|
| 开播账号 | `room`（**新增**） | 单选下拉，**外显数字房间号**（2026-12-25 已裁），选项来自 `/api/sessions` 的 `roomNumber` 集 |
| 场次 | `session` | 单选下拉：`YYYY-MM-DD HH:mm 起 · 通道 · 账号` |
| 帧型 | `type` | **单选下拉**，首项 `全部帧型` = 不传该参；四项夹具是 `chat.raw` / `chat.cmd` / `event.gift` / `event.sc` |
| 发送者 | `actor` | openId 文本输入（服务端等值匹配，非模糊） |
| 时间范围 | `since` / `until` | 两个日期时间输入 → 毫秒；闭区间 |
| 每页 | `limit` | 50 / 100 / 200 |

- 筛选控件按既有偏好：**全部六格都是紧凑单选下拉 / 文本框**，本页不用 chip 墙。帧型本来是服务端支持的
  多选（`api.go:232-254`：单参逗号分隔、按 `IsEventType` 逐值校验、去重、**无个数上限**），但界面这侧
  本批按单选落：多选要配一枚能显示「已选 N 项」的控件，而 ops 样式表里没有这种原语，硬画会造出第二套
  表单形制。逗号子集这条能力留在服务端，界面改多选是纯前端后续批。
- **载入态六格全空**（= 最宽条件）。样机原稿把账号 / 场次 / 帧型带 `selected`、时间窗预填两小时，
  于是首屏写着「本筛选 4,182 条」而筛选项是三条具体条件——**筛选态与计数互相打脸**，落码时照抄就成假话。
  载入态即「无筛选」，`state.total` 与表格同源，计数才可直接读作证据。
- **账号与场次联动**（样机活体抓到的情形）：先选场次再换账号会组出「不属于该账号的场次」这种矛盾条件，
  服务端老实返回 0 行，而用户读到的是「这个账号没弹幕」——假话。所以 `room` 一变就要用
  `/api/sessions` 的 `roomNumber` 把场次下拉的候选集收窄（只列该账号的场次），换账号时**清掉不匹配的场次选择**。
- **命中 0 行是第三种形态**，文案独立：`该组合下无落库行`，保留筛选条件与分页控件（别把 0 行画成落库关闭，
  也别把筛选重置掉——用户需要知道自己筛的是什么）。
- 页面上明写做不到的事：**无全文检索**（服务端无 LIKE / FTS），**无删除 / 无导出**（`/api/*` 只读，DELETE 0 命中）。
  「导出 CSV」若要，属新帧新端点，本批不做，登记欠账。

### 3.5 取数方式（要翻的一处不变量）

- 台账是**唯一允许 `fetch` 的 ops 面板**：新建 `legacy/ops/ledger.ts`，只请求 §3.4 那三路径。
- HTTP base 从已有的 WS 端点派生：`resolveGatewayUrl(window.location.search, window.__LH_GATEWAY__)`
  （`packages/stage/src/link/endpoint.ts:83`，返回 `ws://host:port/link`）→ 换协议为 `http(s)://host:port`。
  这条派生**不新增默认端点**，保持「不给本机层编一个默认地址」的既有裁决。
- **无定时器**（REQ-8 / AC-A-09 原样守住）：只在「进页首次、点筛选、点翻页、点刷新」四种动作下请求。
  台账是归档查询视图，不是实时面板——这一点和 §1 的「与观众端滚动无关」是同一件事。
- 文本锁改造：`ops-collect.test.mjs:461-462` 与 `ops-sources.test.mjs:559-569` **保持原禁令**（它们管的是 main.ts / sources.ts / panels.ts，
  不含 ledger.ts），另加**反向锁**：`legacy/ops/` 下含 `fetch(` 的文件集恰为 `{ledger.ts}`，
  且 `ledger.ts` 里的路径字面集 ⊆ `{"api/events", "api/events/count", "api/sessions"}`。
  这样「面板层不 fetch」从一条粗禁令升级成一条**点名豁免 + 独占证明**。
- 失败形态：401/403/404、`storage-disabled`、`storage-unavailable`、网络失败四种外显不同文案；
  落库关闭（`persist.enabled: false`，现盘默认就是 false）时台账整页是一条**可读说明**而不是空表——
  空表会被读成「今天没人发弹幕」，那是假话。

### 3.6 原滚动带怎么办

- 12 页的 `lh-ops-scroller--feed` 滚动区（`feedlist.ts` 全 500+ 行）**从 ops 页移除挂载**，
  按用户口径「实时滚动是观众端的形态」——观众端右侧滚动条由 `packages/stage` 的事件流区承担，本批不动。
  **但这条理由的范围要收紧**（现读更正，见 §0.11）：stage 事件流区只收四类达标事件
  （`feed.ts:34-39` `FEED_KIND_BY_TYPE` 与 `:80-83` 的门），`chat.raw` 在整个 `packages/stage/src` 是
  **0 命中** → 摘掉 ops 滚动带之后，本仓**没有任何一处**会实时滚动显示普通弹幕。
  若用户参照的其实是直播姬弹幕姬那种逐条滚动，需要另立一条观众端/本机层弹幕滚动面的 DEC，
  不在本 DEC 范围（登记见 §9）。
- **不留半套实现**：滚动带的控件与其模型函数一起摘（`feedlist.ts:56-80` 的 `FeedListModel` 里
  `paused / missed / togglePause / setSource / copyText` 失去消费方即删），只保留页脚要念的那三枚读数
  （`buffered / limit / dropped`）。删完按「被删标识符剩余出现数 = 0」自查，别只删挂载点把模型留在文件里。
- 内存态那套读数不丢：`buffered / limit / dropped / missed / paused` 折成台账页脚一行「本机缓冲健康」，
  仍读 `collect.ts` 现值（不 fetch），并点名它与台账行数的口径差：**缓冲是最近 200 条内存态，台账是库里全量**。
- 连带改写（**已裁：下线路线**，返工面点名如下）：AC-A-18（`docs/04:130-133`）的「ops 条数不超过设定容量且
  保留最新 / 暂停后滚动区不再更新」两半改成页脚读数形态；REQ-16 / REQ-20 / T-2.3 的文案同步；
  `apps/console/test/ops-feed.test.mjs` 的 16 条用例按新面重写（不是删掉就算完）；
  `pages.ts:70` 的 `owner` 从 `T-2.3` 改挂 DEC-95。

---

## 4. 卡 C｜落库增量（迁移 v2）

### 4.1 ULID

- 新列：`events.ulid`（`char(26)`, `not null`, `uniqueIndex`）、`sessions.ulid`（同）。
  `events.id` / `sessions.id` **原样保留**（游标与外键不换，理由见 §0.5）。
- 生成：新建 `internal/ulid`（约 30 行，`crypto/rand` + 48bit 毫秒 + 80bit 随机 + 同毫秒单调进位），
  **不引第三方依赖**；构造期在 `sink.go:45-73` 的 `rowFromEnvelope` 里赋值，`store.go:186-189` / `413` 写 session 行时赋值。
  无新增 I/O、无锁扩张（每行一次 rand 读 + 一次纯函数编码）。
- 外显：`api.go:145-155` 的 item 增 `ulid` 字段，`ListSessions` 增 `ulid` / `roomRef`。
  顺带把一条隐患说清：`id` 是 `contract.Num(float64(...))`，**超过 2^53 会掉精度**；ULID 是字符串，没有这个问题——
  这也是「外显优先用 ULID」的技术理由，不只是好看。
- 唯一索引让「按 ULID 定位一行」可查，但本批**不做**按 ULID 的查询参数（没有消费方），只落索引与外显。

### 4.2 时间

- 存储不动（已是 int64 毫秒，§0.4）。新增 `dateTimeText(ms)` 与 `dateText(ms)` 到 `apps/console/src/legacy/ops/dom.ts`，
  输出 `YYYY-MM-DD HH:mm:ss` / `YYYY-MM-DD`，本地时区、零补齐；`Invalid Date` → 空占位而不是 `NaN-NaN`。
- 反向：日期时间输入控件的 `value` → 毫秒用 `Date.parse` 系（新函数 `msFromDateTimeInput`），
  非法值**拒发请求**并点名是哪一格，而不是静默夹成 0（夹成 0 等于把筛选范围悄悄改成「1970 起」）。
- 播出面（`dist/live`）**不使用**这些格式化器：台账是工作台专用，`apps/live` 侧零改动，
  `frame-static` / `bundle-purity` / 40,960 余量三门不受影响。

### 4.3 开播账号身份

- 新列 `sessions.room_ref`（`string size:32`, `index`）：写生效的**引用名**（`primary` / `host`），
  取值来自 `cmd/lh-app/main.go:232-239` 那侧已握有的 `d.bootstrap.Config` → `room.idRef`，
  经新 Option `eventstore.WithRoomRef(ref)` 注入（与现有 `WithSourceKind` 同形制、同调用点）。
- 筛选实现：`/api/events` 与 `/api/events/count` 增 `room` 参数（值是**数字房号**）→
  `WHERE session_id IN (SELECT id FROM sessions WHERE room_number = ?)`；
  `api.go:284` / `316` 的**查询参数白名单**要加一枚，`transport/pack_test.go` 与契约 `storage.api` 段对账。
- **真值房号进 DB 已裁**（2026-12-25）：新列 `sessions.room_number`（`int64`, `index`）与 `sessions.room_ref` 并存。
  取值路径现成——`eventstore.Open(cfg, secrets, dataDir, …)`（`store.go:112`，调用点
  `cmd/lh-app/main.go:238` / `cmd/lh-gateway/main.go:252`）**已经握着 `Bootstrap.Secrets`**，
  所以启动时按生效的 `room.idRef` 解析出数值房号即可，无需新帧、无需新连接。两列都留的理由：
  `room_ref` 记「当时用的是哪条引用」，`room_number` 记「实际是哪个直播间」——secrets 事后改了值，
  历史场次仍然指认得清。筛选按 `room_number`，下拉外显也是它。
- **代价必须点名（本批唯一把敏感值放进响应面的改动）**：
  ① `internal/redact` 在生产里只有两个消费点（`internal/logging/logging.go:18` 与
  `internal/hub/inbound.go:17`，后者只洗错误详情），**`/api/*` 响应体不经脱敏** →
  房号会原样出现在 `/api/sessions` 与台账行里；
  ② 防线只剩 loopback-only + `admitAPIOrigin` 的 `ConfigWriteOrigins`（5173 / 5174 / 5310 已在名单），
  即**任何能在本机以这些 Origin 发请求的页面都能读到真值房号**——这条风险本批之前就存在，
  是响应内容从「引用名」变成「真值」让它变重，不是新开通道；
  ③ 台账截图 / 复制行 / 日志外显自此含真值，对外发图前要人工过一眼（登记进 §9 欠账与 README）；
  ④ 数据面仍在 `data/`（`.gitignore:22`）与 `config/config.local.yaml`（已 ignore），不进仓库；
  ⑤ `room-id-literal` 那条机检只扫 `docs/` 之外的源码面（`scripts/lib/scan.mjs:67` 给 `docs/` 打的是
  `doc` 档），所以**样机与文档不在它的射程内**，落码文件在——别拿「lint 绿」当样机没有真值的证据。
- 一场次 = 一次开播 = 一行 session，`source` 已有的 `RotateSession`（`store.go:387-413`）在源重启时换新行，
  所以「同一账号多次开播」天然是多行 session，按 `room_number + started_at` 就能列出「这个账号开过几场」，
  并支持点一场次直接筛该场全部事件。历史行两个新列都为空 → 外显占位，不猜值。

### 4.4 迁移与批写参数

- `migrate.go:18-26` 只有 v1 → 新增 **v2**：`add_ulid_room_ref_to_events_sessions`，
  每版一事务（`AddColumn` + `CreateIndex`）。旧库升上来后历史行 `ulid` 为空：
  **不回填**（回填要造确定性 ULID，等价于引入第二把 ID 派生规则），而是把「历史行无 ULID」外显成占位并在文档登记。
- 批写参数（`BatchSize` 64 / `FlushInterval` 500ms / 队列 1024 / 累计 `dropped`）**本批只做外显**：
  从 `/status.storage` 取读数印在台账页脚，**不改配置项**——`persist.batch_size` 若要可配，
  要动 `configFields` 行集与 26 型线上全集，属另一批。
- 观众端体验优先的回归锁（Go 侧，随 v2 一起落）：
  ① `Enqueue` 在队列满 / DB 句柄坏 / `persist.enabled=false` 三种情形下**都不阻塞**上屏路径（已有测试 `eventstore_test.go:303-433` 补断言形式）；
  ② 落库失败时 `/status` 只改 `storage` 段读数，事件帧照常外发；
  ③ `ulid` 生成失败（rand 注入错）时**该行照落**、`ulid` 留空——身份键缺失不能演变成丢数据。

---

## 5. 卡 D｜左栏分组标题再压一档

现值 → 拟值（`apps/console/src/layouts/console.css:41-48`）：

| 属性 | 现 | 拟 | 理由 |
|---|---|---|---|
| `font-size` | `11px` | `10px` | 与菜单项 12.5px 拉开约 2.5px 层级差 |
| `font-weight` | `600` | `500` | 粗体本身在抬权重，降字重比降字号更有效地「退到背景」 |
| `letter-spacing` | `0.14em` | `0.08em` | 10px 下 0.14em 的字距会让中文标题显散 |
| `color` alpha | `0.72` | `0.55` | 菜单项是 `0.92`，落差从 0.20 拉到 0.37 |

- **样机活体 computed 读数**（`console-ledger.html`，1707×928 视口）：caption =
  `10px / 500 / 0.8px（= 0.08em）/ rgba(159, 179, 209, 0.55)`，同屏菜单项 = `12.5px / rgba(159, 179, 209, 0.92)`；
  明暗差 0.37、字号差 2.5px，方向与「更小更淡」一致。
- 色值仍走 `rgba(var(--lh-color-ink-dim-rgb), α)`，**不新增色源**，`color-single-source` 与 `lint:format` 不受影响。
- 同步镜像：`docs/design/mockups/console-config.html:61-68` 与本批新样机取同一组值。
- 机检现状：`apps/console/test/routes.test.mjs:180` 只锁类名存在，**不锁数值** → 本条靠人工核对，
  不新增数值断言（数值锁会把「调一下观感」变成一次契约变更，收益不划算）。

---

## 6. 施工批次与依赖

| 批 | 内容 | 依赖 | 风险 / 返工面 |
|---|---|---|---|
| Q1 | 卡 D 左栏数值 + 两份样机同步 | 无 | 最小，纯样式，可单独签单独落 |
| Q2 | 卡 C：`internal/ulid`、迁移 v2、`WithRoomRef`、`room` 查询参数、`dateTimeText`、Go 回归 | 无 | 触 DB schema（**须用户点头才动迁移**）；旧库不回填 |
| Q3 | 卡 B：台账页 + 分页器 + 筛选 + `fetch` 独占锁改造 + 滚动带下线 | Q2（要 `ulid` / `roomRef` / `room` 参数） | 触 AC-A-18 / REQ-16 / T-2.3 文案；`ops-feed.test.mjs` 16 条用例须按新面重写（§3.6 已裁下线路线） |
| Q4 | 卡 A：`secrets.set` / `secrets.state` + 20 页卡 B 真写面 + 说明条 | 无（与 Q2/Q3 并行） | 真值面，脱敏风险最高；`CONTROL_TYPES` / 契约重生成 |

- §7 的四条主裁 + 三条小项已于 2026-12-25 全部裁完 → **Q1～Q4 之间只剩表内标出的依赖**：
  Q1 / Q2 / Q4 可并行先行，Q3 等 Q2 落 `ulid` / `roomRef` / `room` 参数。
- **Q1～Q4 不解决「弹幕拿不到」**。这批做的边界是「填得进去（Q4）+ 看得见落库（Q2/Q3）」，
  即把凭据面与台账面先修成可用形态；用户报的「配了房号仍无弹幕」根因在**取数链路本身没落码**
  （`internal/source/sources.go:53` `Available()` 恒 false，仓内零外发客户端），
  属同日已裁的下一批主攻 **T-3.7 非官方增强链路**，规格已起草：
  [unofficial-enhancer-t37.md](./unofficial-enhancer-t37.md)（DEC-96，同样待签核）。
- 排期关系点明：两批在 Go 面几乎不相交（Q4 动 `internal/transport/api.go` 的 `secrets.*` 帧型，
  DEC-96 按 DEC-91 已裁的位置新建 **`internal/enhancer`** 包并在 `docs/02` 禁边表登记它允许依赖什么
  （`console-shell-and-source-config.md:156-157`）+ `hub`/`server` 接线 + `go.mod` 依赖；而
  `metric.extended`、`source.enhancer.{enabled,ackRisk}`（`internal/contract/config.go:123-126`）、
  `enhancerType` 映射与 `chat.raw` 的 `origin: "open" | "unofficial"` **现盘已在契约里**，
  DEC-96 不需要新增事件型或动允许名单），
  但**共享三处文本面**：20 页 `apps/console/src/legacy/ops/sources.ts`（Q4 的凭据真写面 vs DEC-96 的
  enhancer 接入态读数）、`docs/02` 的 DEC 序号与 `docs/03` 的 T-3.7 状态行、以及
  `contract/gateway-v1.json` 的重新生成。故两批不宜同轮改同一张表；先后由用户定，本稿只登记冲突点。

---

## 7. 裁决记录与仍开放的小项

**2026-12-25 四条已裁**（原稿的推荐与实际裁决不同处已按裁决改写，改动落点逐条点名）：

| # | 裁决 | 稿内落点 |
|---|---|---|
| 1 | 台账与观众端无关，只做归档，定位是**主播自查自纠** | §1 尾段、§3.6（含 16 条用例重写与不留半套实现）〔**2027-01-01 追认：方向已落**——`apps/console/src/legacy/ops/ledger.ts:1-7` 的头注（判据句在 `:5`–`:6`）逐条自陈只读、失败念原因码、不把空表冒充「没有数据」；判据归 `docs/04` AC-A-73 / AC-A-79〕 |
| 2 | **本批给服务端补 `offset` 与总页数** | §3.3 整节重写（新参、`total` 同谓词、契约两枚新限额、COUNT 代价与 5000 窗口守卫）〔**2027-01-01 按实物改写追认：实物不是这一支**——`internal/transport/api.go` 非测试面 `offset` 与 `total` 现读各 **0 命中**，落的是**游标分页**（`EventQuery.before *uint64` 在 `:31-35`、`parseBefore` 在 `:206-217`、`EventsLimitMax = 200` 在 `:41`，不是本节那枚 5000 窗口）；界面侧 `ledger.ts:268-279` 只画「第 N 页／‹ 上一页／下一页 ›」，`legacy/ops/` 现读**无 `pager.ts`**。⇒ 追认游标形制，§3.3 整节按历史读数保留。〕 |
| 3 | **数字房间号也落进 `sessions` 并显示** | §2.3 尾条更正、§4.3 加 `room_number` 列 + 五条敏感面代价点名〔**2027-01-01 用户撤销该裁、跟实物**（不是「没来得及落」）：`room_number` 在 `internal`／`apps`／`packages`／`contract` 现读全 **0 命中**（该列从未建）；且这名字让「密钥引用名」占着——`roomRef` 整词在源码面 **6 处**、不区分大小写的族 **44 处**，语义全是引用名，真落此列必须先换名。⇒ 本格与 §4.3 的 `room_number` 段一并按**撤裁**读，别当漏改。〕 |
| 4 | SESSDATA 落 `secrets.credentials.<name>.sessdata` | §2.2 表格与「裁掉 DEC-91 §7.1」那条〔**2027-01-01 按实物改写追认：键名是 `secrets.codes.<codeRef>`**——`internal/transport/secretscfg.go:346-370` 的 `setYAMLSecrets` 只写 `secrets.rooms.<idRef>` / `secrets.codes.<codeRef>`（SESSDATA 落这格）/ `secrets.credentials.<credRef>.authCode`，注释在 `:111-113` 同口径；「一格两职」由 **DEC-100** 点名，schema 迁移仍欠。`docs/04` AC-A-79 有一条把草案键名注回去的注入红证（恰 1 红）。〕 |

**仍开放三条 → 2026-12-25 同日全部按稿内默认裁掉**：

1. **`offset + limit` 窗口上限 = 5000（已裁）**。接受「不筛时间就等于只看得见最近 5,000 条，更早的行只能靠
   时间窗 / 场次定位」这个使用姿势；要更大窗口就得同时接受每页一次全表 `COUNT`。
   样机活体已把代价形状读出来（§10：12,486 条夹具下每页 100 只能走到第 50 页）。
2. **历史行的 `room_number` / `ulid` 一律留空 + 占位文案，不回填、不猜值（已裁）**。
   台账里因此会出现「账号未知」的行——这是**诚实形态**，不是缺陷（§3.2 末条、§4.3）。
3. **`feedlist.ts` 里失去消费方的模型函数随控件一起删（已裁）**，不留未使用导出；
   14 页将来要复用就届时按新形状重写，不以「可能复用」为由留半套。

**〔2027-01-01 追认批给这三条逐枚记归宿（上面三句原文一律保留）〕**：
① **窗口上限 5000 的那格随实物换掉了**——`offset` 没落，就没有 `offset + limit` 窗口，也就没有 5000 守卫；现读替代物是游标分页 + `EventsLimitMax = 200`（`internal/transport/api.go:41`）与独立计数端点 `/api/events/count`（`:19` / `:312-334`）。⇒ 「接受只看得见最近 5,000 条」这句的使用姿势**不再对应任何实物**，§10 那组样机活体读数（12,486 条夹具、每页 100 走到第 50 页）也没有对应实物了。
② **`ulid` 那半照旧成立、`room_number` 那半随裁决 3 一并作废**——`internal/ulid` 包不存在（现读 `ls internal` 无此目录）、迁移只有 `Version: 1`（`internal/eventstore/migrate.go:20`），所以「历史行留空 + 占位文案」现读是**整列缺席**而不是留空。
③ **未落**：稿 §3.6 点名要摘的五枚（`paused` / `missed` / `togglePause` / `setSource` / `copyText`，稿给的位是 `feedlist.ts:56-80`）现读**全在**，且 `apps/console/src/legacy/ops/feedlist.ts:57` 起那枚 `FeedListModel` 接口体内的方法声明现读合计 **14 枚**，一枚没删。⇒ 三条里只有一条（② 的 ulid 侧）以「未落」形态保持原意，另两条被实物换掉或撤裁。对账面见 `docs/02-技术方案.md` **DEC-95**。

**同日另两条已裁，但落点在下一批（不在本 DEC）**：主攻 **T-3.7 非官方增强链路**（本批台账与凭据写面只是
「填得进去 + 看得见落库」，**不产生真数据**，见 §2.6 与 §0.10）；压缩取向定为 **`protover: 3` + brotli，
引 `github.com/andybalholm/brotli`**（现读 `go list -m -versions` 最新 `v1.3.0`，`GOPROXY=https://goproxy.cn,direct`
可达；纯 Go 无 cgo 需在落码时以 `go mod tidy` 后 `go build` 复核）。该取向的代价点名：`go.mod` 直接依赖从
4 枚变 5 枚，且 `protover: 2` 的 zlib 路线（标准库零依赖）被明确放弃——**换包体小与「与官方插件同形制」**。
WS 客户端仍自研（对齐 `internal/transport/ws.go` 的服务端先例）。规格与批次归新起的 DEC-96 稿。

---

## 8. 连带面清单（落码批要一并翻的）

- **契约**：`CONTROL_TYPES` 13→15、`WIRE_TYPES` 24→26、`configFields` 行集（`credentials` 字段 + `persist` 段）、
  `storage.api` 三处（`limits.events` 加 `offsetMax` / `windowMax`、参数名清单加 `offset` 与 `room`、
  `/api/sessions` 响应字段加 `ulid` / `roomRef` / `roomNumber`）→ `npm run gen:check` 与
  `transport/pack_test.go` 对账。`EventQuery` 接口（`internal/transport/api.go:31-34`）三个方法签名都要动。
- **hub 计数**：`hub.counters` 36 键基线上加 `secretsSaved` / `secretsRejected` / `secretsRejectedOrigin`（照 storage 那组形制）。
- **文本锁**：§3.5 的反向锁（`fetch` 独占 + 路径字面集）；`ops-sources.test.mjs:573` 那条
  「凭据路径字面属于卡 B 说明文，不在活代码里」要随之改写；`secrets` 相关新锁必须扫去注释再匹配（已入库教训）。
- **脱敏自证**：`internal/redact` 面 + AC-A-?? 的脱敏计数接线要补 `secrets.set` 载荷一条样本（不回显证明）。
- **docs 面**：01 加 REQ-60（台账归档与身份键）；02 加 DEC-95；03 加 Q1～Q4 批次行与 T-2.3 改写；
  04 加 AC-A-74（台账形制）并改写 AC-A-18；`console-shell-and-source-config.md` 的 §6 P4 行标注「落点改 20 页卡 B，归 DEC-95」；
  DEC-92 稿的凭据段与本批的分工要写清，否则两稿都声称自己管 secrets。
- **README** 的运营页清单：12 页标题、20 页能力描述。

---

## 9. 未证与欠账（代码面）

- 本批**未落码**，因此没有真网关、真库、真 `#/ops` 页面的活体读数。§0 的锚点全是本轮现读文件；
  §3 / §4 的形制都是**待验设计**。样机（`console-ledger.html`）有活体读数，见 §10——但样机绿不等于落码绿。
- 已知环境红项不在本批范围：`test/gateway-persist.test.mjs:91`（`internal/paths/launch.go:69` 把仓库根锚在 exe 目录，
  临时根测试会读到本机 `config/config.local.yaml`）。台账页一上真数据，这条隔离失效会直接污染台账读数——
  **建议在 Q3 之前先修**，否则「台账里看到的行」和「测试里写的行」对不上，且对不上的方向不可预测。
- PG 侧的 `char(26)` 唯一索引与 sqlite 的 `not null` 默认值差异未实测（P5 遗留的 PG 实机欠账会叠加一条）。
- 真实 B 站拉流（T-3.1～T-3.6 / T-3.7）未落 → 本批端到端只能证到「配置写进去 + 读回三态」与「stub 夹具行进台账」。
- **观众端空态文案造假（本批范围外，待裁）**：切到未接入通道后链路词仍是「实时」而 直播动态 写「暂无达标事件」，
  把「通道没数据源」说成「没人过阈值」（成因见 §0.10 末条）。修法有两个档位，都要用户先裁：
  ① 只改文案——空态按 `link.status.status.kind` 与通道就绪位分流出「通道未接入」一句；
  ② 加一档链路词——让 `state: unconfigured` 的通道态也参与 stage 相位（`store.ts:348` 现在只看 `degraded`）。
  ② 会动 `packages/stage` 的链路语义与既有 AC 读数，代价明显大于 ①。
  〔**2027-01-01 追认批翻正（原句保留）**：本条**已裁并已落码**，且两档的取舍与稿面的建议**反了一次**——
  **空态那一半**走 **DEC-104 的档①**（按通道位分流出「数据通道未接入」，判据 `docs/04` **AC-A-80**）；
  **链路词那一半**由 **DEC-91 §7 项 3** 的用户裁决「**只改角落词**」处理：`connected` + 通道 `unconfigured` 时角落不念「实时」，
  改念显示层常量 `CHANNEL_UNCONFIGURED_CORNER_WORD`（「通道未就绪」，现读 `packages/stage/src/link/store.ts:159`，分流在 `:390-393`）。
  稿面点名的 ② 那一档（让通道态参与 stage 相位推导）**被明确裁掉不落**——`state` 取值域仍是四档，本条上面那句「代价明显大于 ①」
  正是它被拒的理由之一。机检：`packages/stage/test/link.test.mjs:1304` 的旧锁已把 `/^实时/` 翻成反锁（原句留在 `:1314-1315` 的注释），
  新用例在 `:1351`（四支对照臂逐字对账）。⇒ 本格从「待裁」翻正为「已裁已落、② 被拒」；账在 `docs/02` 的 **DEC-104 / DEC-91**。〕
- **普通弹幕在本仓没有实时滚动面（已于 2026-12-25 裁：甲 = 弹幕进现有面板）**：用户参照图里的蓝框是直播姬弹幕姬的逐条滚动列表，
  而本仓观众端只有四类达标事件流（§3.6 的更正句 / §0.11），ops 侧滚动带本批还要摘掉。
  「要不要一条弹幕滚动带」是**产品形态问题**，不是 T-3.7 的实现细节：它要同时裁
  ① 落在哪一层（观众可见层 = 触 REQ-10「只四类上屏」的既有裁决，需 DEC 修订；本机层 = ops 或 20 页一块面板）；
  ② 与台账页的分工（滚动带只显最近 N 条内存态，台账是全量库里查）；③ 上屏文本转义与
  `escapeText` 那条唯一通道要不要为弹幕复用。本稿只登记，不代裁。
  **同日实测补记与裁决**：用户把通道停在桩数据、看到 overlay 已在滚桩源序列后，去真房间发普通弹幕，画面不滚——
  本条因此从「产品形态问题」升级成「用户预期与 REQ-10 的既有裁决直接冲突」，同日裁 **甲 = `chat.raw`
  升为第五类上屏事件**（三层成因与那条未闭合前提见 DEC-96 §7.1，落码面与三条硬代价见 DEC-96 §10）。
  **本稿的连带后果**：§3.6 摘掉 ops 滚动带的理由句要重读——弹幕一旦上屏，本机层的实时滚动带
  从「唯一可见面」降级成「与观众画面重复」，本条三问的 ② 因此变了形制，签核批一并裁。
- **T-3.7 的两条依赖已于 2026-12-25 裁完，规格归 DEC-96（本稿不留待答）**：压缩取 `protover: 3` + brotli、
  引 `github.com/andybalholm/brotli`（现读 `go list -m -versions` 最新 `v1.3.0`；`go.mod` 直接依赖
  从 4 枚〔sqlite / postgres / yaml / gorm〕变 5 枚），WS 客户端仍自研。
  这条裁决有个前置债要点名：DEC-91 稿 `console-shell-and-source-config.md:140-147` 已写明 brotli
  **需要修订 `docs/02` §1.1 的「只用 Go 标准库」**，并同步 `test/repo-scan.test.mjs` 对 `go.mod` 的扫描口径
  （`scripts/lib/scan.mjs:24-36` 把 `go.mod` 归 `manifest` 档，仍受 `room-id-literal` / `secret-shaped-literal` 扫）。
  WS 侧的现有先例只到服务端：`internal/transport/ws.go:1-10` 明确「不实现扩展协商、压缩、服务端→客户端掩码」，
  所以客户端要自己补握手 + 掩码帧 + TLS 拨号（`ws_test.go` 既有锁不动）。
  「删目录后仍可编译」的可摘断言（AC-A-21，`docs/04:145-148`）→ 独立目录 + 编译期不被引用是硬条件，
  而现盘**没有特性门先例**（`//go:build` 只用于 OS 分支），这一档要在 DEC-96 里新立。
  〔**2027-01-01 追认批的两处补记（原句保留）**：① 特性门**已立**，位置不在 `internal/enhancer/` 而在接入面——`internal/transport/enhancer_on.go`（`//go:build !lh_no_enhancer`，头注自陈「全仓只有本文件 import `internal/enhancer`」）与 `enhancer_off.go`（`lh_no_enhancer` ⇒ 工厂换 nil，`/status.source.built.enhancer` 念 `unavailable`），账在 `docs/02` **DEC-96** 的 Q1 格。② 本格引的 `docs/04:145-148` 是落文那一刻的行号，现读 AC-A-21 在 **`docs/04:147-150`**（该件后续批次插行所致，本批按原文回捞定位）；**那句判据的形制要按实物重读**——AC-A-21 现读的判据是「删除该目录后网关与 overlay 仍能编译通过」，而门在 `internal/transport/`：现读 `enhancer_on.go` 头注自陈「全仓只有本文件 import `internal/enhancer`」，⇒ 带 `lh_no_enhancer` 标签构建时该件被排除、删目录不影响编译（判据成立）；**不带标签**构建时 `enhancer_on.go` 仍 import 那枚目录，删了会编译失败（判据不成立）。该条措辞没有写标签条件 ⇒ 登记为**名实待翻**的过期面，留给动代码／动判据那一棒（本轮禁改 `docs/04` 的判据文本，只在 `docs/02` **DEC-96** 的「未闭的项」与本条点名，不自行改判据）。〕

---

## 10. 样机活体读数（2026-12-25 本轮跑，in-app Browser + `initScript` 挂 `window.onerror`）

件：`docs/design/mockups/console-ledger.html`（`file://` 装载 `packages/stage/src/tokens/tokens.css`
与已落码的 `apps/console/src/legacy/ops/ops.css`——样机不重抄面板样式）。本节每条都是本轮现读，
覆盖 §5 / §3.3 / §3.4 / §2.2 / §2.3 的形制主张。

- **结构 / 样式面**：视口 1707×928，`.lh-console-outlet` 1499px、`#ledger-table` 1480px、
  `.lh-ops-ledger-wrap` 的 `scrollWidth == clientWidth == 1480` → 该宽度下**无横向溢出**；
  `#ledger-table thead th` 的 computed `position` 是 `sticky`（表头随滚动留驻）；`tbody tr` 7 行全部在列；
  九列宽 = 时刻 83 / 到库 111 / 帧型 121 / 正文 411 / 发送者 137 / UID 135 / 标注 118 /
  场次·房间号 137 / ID（ULID）227。
- **列宽实测（第一轮 → 第二轮）**：ID 列整串 26 字符时 `ID=329 / 正文=372`；
  改成「前 8 字符 + `⧉` 复制、全串进 `title`」后 `ID=227 / 正文=411`（本轮复测，余列随筛选区文案微漂 1～3px）。
  这条读数是 §3.2「ID 短显」的直接依据——**整串外显会把正文列挤掉约 40px**。
- **卡 D 的 computed 对照（本轮复测）**：caption `主题` / `运营` 两枚都是
  `10px / 500 / 0.8px（= 0.08em）/ rgba(159, 179, 209, 0.55)`，同屏 9 枚菜单项全为
  `12.5px / rgba(159, 179, 209, 0.92)` → §5 表的四行拟值在样机上是生效的，不是纸面换算。
- **offset 分页器（§3.3 已裁形制的活体）**：夹具总数取 **12,486**，`totals` 表可逐格验算——
  账号轴 `12,486 = 11,784(23661001) + 702(23661002)`，场次轴 `12,486 = 9,528 + 2,256 + 702`，
  帧型轴 `12,486 = 10,861 raw + 1,294 cmd + 323 gift + 8 sc`，且每个账号 / 场次内的四值同样闭合到其总数。读数：
  载入 `12,486 条 · 第 1 / 125 页`、`跳至` 的 `valuemax="125"`、`« 首页` 与 `‹ 上一页` disabled；
  点 `尾页 »` → 页码不动并报 `第 125 页要读到第 12500 条，超窗口 5000：请收窄时间范围`；
  跳 50 → `50 / 125` 且四枚翻页钮全可用（`offset + limit = 5000` 落在边界记为**可用**）；
  再点 `下一页 ›` → 停在 50 并报同一句守卫（5,100 > 5,000）；`每页` 改 200 → `63 页`；
  重置 → `每页 100 / 125 页 / 第 1 页 / 12,486 条` 全部回到载入态。
  **窗口守卫在这组夹具下真能走到**，这就是把夹具从 4,182 放大到 12,486 的理由：4,182 条只有 42 页、
  最深 4,200 条，全落在窗口内，§3.3 那句「越界返回 `bad-params`」在样机上不可演示。
- **筛选联动（§3.4）**：载入态六格皆空（账号 / 场次 / 帧型 / openId / 起 / 止），页内挂一条样机口径声明
  「计数只随账号 / 场次 / 帧型联动，时间窗与 openId 只展示形制」——不把夹具表撑不满的轴写成活的。
  帧型选 `event.sc` → `8 条 / 1 页`，`下一页` 与 `尾页` 转 disabled；账号切 `23661002` → 场次候选从
  `[全部, 01JZJH8Q3Z, 01JZJ9WV2K, 01JZGZC55T]` 收窄到 `[全部, 01JZGZC55T]`，原先选中的 `01JZJH8Q3Z…`
  被清成空值，应用后 `702 条 / 8 页`；账号 `23661002` + 帧型 `event.sc` 这个**真 0 组合** →
  `0 条 / 1 页`，此时跳 2 页报 `本筛选只有 1 页（共 0 条）`——「无落库行」与「页数不足」两句文案分开。
- **凭据卡（§2.2 / §2.3）**：载入态键名行 `secrets.credentials.primary.sessdata = missing`、
  `secrets.rooms.primary = missing`、`secrets.codes.host = placeholder`、回执 `idle · 尚未提交`；
  三格都空时点「写入本机文件」→ 回执 `rejected(payload) · 三个输入都是空，未写盘`，**三态格一格都不翻**；
  房间号填 8 字符 + SESSDATA 填 16 字符后提交 → 对应两格翻成 `set(len=8)` / `set(len=16)`
  （**长度取自实际输入**）、未填的 codes 格保持 `placeholder`、三枚 `input.value.length` 归 0、回执
  `saved · 2 键已写 config.local.yaml（本进程未生效，需重启网关）`；条目名切 `host` → 键名行跟着变成
  `secrets.credentials.host.sessdata` 且状态翻 `placeholder`，切 `stub-local` → `set(len=164)`；
  点「清除该条」→ 三格全 `missing` + 回执 `saved · 该条已从本机文件移除（本进程仍持旧值，需重启网关）`。
  DOM 里三枚控件 `type` 均为 `password` 且带 `autocomplete="off"`（AX 树把 password 控件仍列作 `textbox`，
  故该结论取 DOM 属性而非 AX 角色）。
- **错误面**：六次带 `?v=` 的导航 / reload 与上述全部真指针点按之后，`window.__errs` 恒为 `[]`（含资源加载错误）。
- **本轮在样机上抓出并改掉七处缺陷**（①②属上一轮，一并留档）：
  ① `totals` 查表键写成 8 字符而 `session.slice(0, 10)` 是 10 字符 → 点应用显示 `0`（假「无数据」）；
  ② 引用了未定义类 `lh-ops-miss` 表达「历史行无 ULID」→ 删类名，改由 `（无 ULID）` 文案 + 小字游标 id 表达；
  ③ **载入态筛选控件带着具体 `selected` 与预填时间窗，而首屏计数是未筛选值** → 六格改全空；
  ④ 帧型写成 `multiple size="1"`（ops 样式表里没有能显示「已选 N 项」的多选原语，且 `applyFilters` 从不读它，
  纯装饰）→ 改单选下拉并把帧型接进 `totals` 轴，`§3.4` 记下服务端本就支持逗号子集；
  ⑤ `重置` 只把 `每页` 下拉写回 100 而不同步 `state.size` → 出现 `每页 100 / 共 63 页 / 12,486 条` 的自相矛盾；
  ⑥ 凭据卡写盘回执**硬编码 `set(len=7)`**、只翻第一枚 `--miss` 格，「清除该条」**没有处理函数**（死按钮），
  页尾还留着「台账与 `/api` 面出现的是引用名，不是数字房间号」——**按本轮已裁口径这句已是假话**
  （§4.3 要落 `sessions.room_number`），三处一并改写；
  ⑦ 我自己放大夹具时把「全部账号」那批键写成双竖线 `"||"`，实机点 `event.sc` 读出 `0 条`（应为 8）才暴露。
  **教训：改夹具本身也要过一遍活体点按**——静态读源码看不出错位的查表键。
- **未证（样机侧）**：**截图仍被 `NATIVE_BROWSER_VIEWPORT_UNAVAILABLE` 挡住**
  （`activate()` 后 `visible=false / attached=false / cdpAttached=true`，与 DEC-94 补充轮同一现象）→
  本轮只有 AX 结构 + computed 数值 + 点按后的 DOM 读数，没有像素级核对；窄窗口（< 1200px）下的
  横向溢出与列挤压**未测**；`<input type="datetime-local">` 的「上午 / 下午」两档在 AX 读数里呈
  `ä¸‹åç` 形制（同屏其余中文正常），按 harness 编码表现登记、**未采信为样机缺陷**；
  样机数据是夹具，不代表任何真库行。

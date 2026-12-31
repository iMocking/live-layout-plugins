# 控制台「参数配置」页 · 规格（DEC-92；**状态自 2027-01-01 起 = Go 侧 S1+S2 已落码、S3 界面层并行落码中**）

> **状态翻正（2027-01-01，DEC-115 批）**：本件原标题写「DEC-92 **待签核**，本批未落码」、原状态行写「仅规格 + 样机，未落码」，两句都是 2026-12-24 那一轮的读数，**按现盘已过期**（原句在此点名保留，不抹）。现读：Go 交付面的 S1 + S2 已随提交 `46786f6`（2027-01-01 00:39 入库）落地——`config.save` / `config.state` 两帧、`setYAMLPath` / `deleteYAMLPath` 两枚泛化助手、`/status.config.overrides` 读数、握手补发、三条 `configSave*` 计数；**S3 界面棒同日在落但未提交、且不是本轮所改，本件不替它写已过**（本轮收尾时读到的是工作树里 9 改 + 1 未跟踪、全在 `apps/console/**`，页落进 ops 岛的 `legacy/ops/`，不是本件 §8 预案的 `pages/ConfigPage.tsx`；真浏览器点「保存」零读数。甲 / 乙两段读数与逐件清单见 §10）。S4 只闭了一半：验收件 **AC-A-72 已按预留号立**（`docs/04`），**REQ-59 仍未立**（`docs/01` 现读最大号 REQ-58），且 **DEC-92 在 `docs/02` 从来没有自己的 `### DEC-` 条目**（现读 1～114 缺号 91 / 92 / 95 / 96 / 98，它只活在本件里）——那批的对账面写在 `docs/02` **DEC-115**。逐格读数与欠账见 DEC-115 与本件 §10。

状态：**S1 + S2 已在 Go 落码（`internal/transport/config_save.go` 等 11 件，全在 `internal/**`）；S3 界面棒同日在落、未提交且非本轮所改（详见 §10 的甲 / 乙两段读数）**。（原句：**仅规格 + 样机，未落码**——2026-12-24 那一轮的读数，自 DEC-115 起过期。）用户 2026-12-24 的原始要求：**config.yaml 中的配置信息作为启动时的初始参数，控制台支持在界面中修改。**
样机：[docs/design/mockups/console-config.html](./mockups/console-config.html)（可直接双击打开；令牌沿用生成的 `packages/stage/src/tokens/tokens.css`，与落码同一层色值来源）。
上游：DEC-91（统一分组左栏 + 直播数据源页，见 [console-shell-and-source-config.md](./console-shell-and-source-config.md)）、DEC-85 / DEC-86（配置分层与写盘准入）、DEC-88（`storage.save` / `storage.state` 这条先例的形状）。

## 1 · 四条当场裁决

| # | 裁决 | 落地含义 |
| --- | --- | --- |
| 1 | 生效口径 = **写盘 + 能热的立即生效** | 命中 9 枚热改路径的：既改运行期有效值、又写 `config.local.yaml`；命不中的：只写盘 + 点名「重启网关后生效」（沿用 DEC-91 裁决 7 的形制，不自动重启、不自动重建数据源） |
| 2 | 可改范围 = **四组全选** | `source.*`＋`thresholds`＋`audio`＋`feed`；`transport.*`＋`room` 引用名；`persist` 子项（driver／dsnRef／retentionDays／categories）；`layout.*`（画布／安全区／槽位） |
| 3 | 还原 = **要，逐键还原** | 每个键独立「还原到种子值」＝从 `config.local.yaml` 删掉那一条键路径（父映射被删空则一并删），回落到 `config/config.yaml` 的值 |
| 4 | 页面归属 = **新起一枚「参数配置」条目** | 不改 P3 的「直播数据源」页；左栏新增条目与路由 `#/config` |

### 1-B · 追加四条裁决（**用户 2027-01-01**，本轮登记；上面那四条 2026-12-24 的原表一字未改）

| # | 裁决 | 落地含义 / 现盘核对 |
| --- | --- | --- |
| 5 | **D／E 五枚死面 = 只读入页、且点名原因** | `layout.canvas` / `layout.safeInset` 标「契约 `const` 钉死，写别的值过不了校验」，`layout.slots` / `transport.gateway` / `transport.devServer` 标「本机暂无消费者，写了不改变任何东西」；**不为它们接线**（§9 项 1 那两个备选都不做）。服务端同批硬拒，界面不画控件只是第二层：现读 `internal/transport/config_save.go` 的 D 档走 `const-locked` 拒收、E 档走 `configNoConsumerPaths`（`:36` = `layout.slots` / `transport.gateway` / `transport.devServer`）。**注入实验的口径要点名**：抽掉这两道拒收只会让理由码换脸（`const-locked` → `type`/`const`），**不落盘那个性质的正证是「校验没过不写盘」与「删空父连父删」那两臂**（DEC-115 的反证四臂段）⇒ 本裁是纵深叠加，不是单点强制。 |
| 6 | **「参数配置」挂「互动与系统」组** | 现读 `apps/console/src/routes.tsx` 的 `CONSOLE_GROUPS` = 三组 **直播中控 / 画面设计 / 互动与系统**（2026-12-27 `0c31877` 的「直播工作台」重排，左栏**可见标签不带序号**）。**这条裁的是「分组」，没有把 ops 清单内部的序号轴取消**：同日界面棒把这一页落进 ops 岛时仍照 `OPS_PAGES.num` 续号取 **21**，且 `apps/console/test/routes.test.mjs` 把序号段钉成连续的 **10～21**（条目数 11 → 12）——也就是 §9 项 2 里「并入运营组即取 21」那一支照旧成立，两套形制并存：可见的分组标签归用户裁，清单内的 `num` 归机检。相邻缺口只登记不代改：`docs/design/console-workbench-redesign.md` 件头到本批仍写「待签核，未落码 / `apps/console/**` 一字未改」，而代码早已入库且 `docs/02` 无对应 DEC——那件不在本轮受改清单里。 |
| 7 | **整页一次保存** | 一次「保存」动作 = **一帧** `config.save`（`set` / `unset` 同帧 = 一次「保存并还原」），**不做逐行即时写盘、也不按节分帧**；一帧一次原子写，不存在部分落盘。「部分键被拒」的呈现靠回执的 `issues[]` 逐条落回行内徽标（§6 的徽标列），而不是靠拆帧。 |
| 8 | **C 档只给可复制的重启命令** | 不给「现在就重启」按钮：托盘代重启（DEC-90 桌面入口）不在本批射程，命令行阶段只把命令原文给到可复制。落码面已按此实现（回执带 `restartSource` / `restartSections`，界面据此画「N 项需重启网关后生效」条幅 + 复制项，**不自动重启、不自动重建数据源**）。 |

## 2 · 现盘事实（本轮逐条读盘，用前重读）

1. **分层已经存在**：`internal/runtimecfg/bootstrap.go:99-117` 读模板 + 本机覆盖再 `DeepMerge`（标量与数组整颗顶掉）。所以「config.yaml 只是初始参数」这句**在配置层已成立**，缺的是**修改面**。
2. **热改面已有、但没有写盘**：`internal/runtimecfg/runtimecfg.go:329-339` 的 `leafTargets` 恰 9 条（`thresholds.giftCoin` / `audio.{volume,enabled}` / `feed.{maxItems,opsBuffer}` / `source.{active,seed}` / `source.enhancer.{enabled,ackRisk}`）。`internal/hub/inbound.go:176-213` 的 `config.apply` 分支只调 `ApplyConfig`（`inbound.go:98` 明写「不写盘，见规格 §4.4」），且**既无回执帧也无广播**：`OutcomeConfig` 在 hub 内没有下游处理点，成败只在 `/status` 计数与日志里。**全仓没有任何发送方发 `config.apply`**（只有 stage 在收）。**〔2027-01-01 加注，DEC-115：本条对 `config.apply` 这一支仍全真——现读 `inbound.go:188` 起的分支在门槛之后只有 `throughAPI(func(){ api.ApplyConfig(patch) })`，链路里仍然没有写盘那一步，也仍然没有广播；那句「不写盘，见规格 §4.4」的注释现读在 `inbound.go:103`（原句写 `:98`，漂 5 行）；分支范围也早已不是 `176-213`。新落的是并排的第二条通道：`case "config.save":` 在 `inbound.go:507`，它有回执、但回执是「单播发起方」而非广播（DEC-92 的 `config.state`），所以「无广播」这半句合并两条通道读时要写成「`config.apply` 无回执、`config.save` 有单播回执、两者都不广播」。〕**
3. **写盘通道只有三条，且各管一枚键**：`internal/transport/server.go:675`（`filter.append` → `newLocalConfigDocForFilter`）、`:789`（`theme.save` → `newLocalConfigDoc`）、`:953`（`storage.save` → `newLocalConfigDocForStorage`）。三者都是 `internal/transport/theme_yaml.go` 的 `yaml.Node` 手术（保留其它键与注释）＋ `internal/persist/persist.go:255-285` 的 `WriteAtomic`（临时文件 + 可读备份 + rename）。**〔2026-12-24 读数，自 DEC-115 起过期：现读四条，第四条是 `internal/transport/config_save.go` 的 `SaveConfig`（`:439` 起，DEC-92 S1），它管 §3 那 25 枚进本页的键路径，复用同两枚泛化助手与同一个 `WriteAtomic`；三枚调用点锚点也已漂——现读 `server.go:718`（filter）/ `:832`（theme）/ `:996`（storage），比上面那句的 `675/789/953` 各晚 40 余行，漂幅大于 `46786f6` 在 `server.go` 的 ±15 行，说明上面那组锚点在本批之前就已过期，本轮只按实物登记、不改写那句历史读数。〕**
4. **读取面只覆盖四段**：`/status` 的 `config` 是 `runtimecfg.EffectiveView`（`runtimecfg.go:122-137`），只有 `source` / `thresholds` / `audio` / `feed`；`room` 走 `/status.bootstrap`（`bootstrap.go:200-206` 的 `idRef` / `codeRef` / `summary`），`persist` 走 `/status.storage`。**没有一处暴露「哪些键被本机覆盖」，也没有一处暴露种子值** —— 逐键还原的按钮态无从算起。**〔2027-01-01 加注，DEC-115：本条的后半句已闭、前半句要拆成两件事读。〕**「`EffectiveView` 只返回四段」**仍真**（现读 `internal/runtimecfg/runtimecfg.go:122-137` 依旧 `source` / `thresholds` / `audio` / `feed` 四段）；**过期的是从它推出去的「`/status.config` 只有四段」这个推论**——现读 `/status` 的 `config` 投影是**五键**，第五枚 `overrides`（被本机覆盖的键路径全集）由 `internal/transport/server.go:1100` 在 `configView`（`:1099`）里补上，不是 `EffectiveView` 自己涨的。「没有一处暴露种子值」这半句按现状仍成立：种子值走下行 `config.state` 的 `seed` 键，不在 `/status` 上。
5. **字段元数据已经成表，可直接喂界面**：契约件 `contract/gateway-v1.json` 的 `configFields.rows` 现读 **41 行**（11 枚 object + 30 枚叶子），每枚叶子带 `doc` / `kind` / `example` / 可选 `min` `max` `pattern` `patternHint` `enum` `const`。生成侧是 `internal/contract/config.go` 的 `ConfigField` 树，校验（`ValidateOverlayConfig`）与界面渲染可以共吃这一张表，不另写第二份清单。
6. **两类「可写但无效」的段**（这是本规格最需要签核人知情之处）：
   - `layout.canvas` 与 `layout.safeInset` 在校验表里是 **`const`**（`contract/gateway-v1.json` 的 `const: "1920x1080"` / `const: 0.05`；源在 `internal/contract/config.go:148-158` 取 `DefaultGeomTokens`）——写别的值会被 `ValidateOverlayConfig` 打死。
   - `layout.slots`、`transport.gateway`、`transport.devServer` **没有任何消费者**：`resolveLayout`（`packages/shared/src/config.ts:409`）在仓内**零调用方**；`apps/live` 与 `packages/stage` 的几何全部读静态令牌（`TOKENS.safeInset` / `HUD_SLOTS` / `canvasTokens`，见 `apps/live/src/main.tsx:43,53`、`packages/stage/src/geometry.ts:74`、`packages/shared/src/css.ts:121`）；`renderTokensCss` 只被测试调用。`transport` 在 TS/Go 两侧同样只有声明面（`packages/shared/src/config.ts:84`、`internal/contract/config.go:189`），网关的 Origin 白名单取自 `internal/transport/loopback.go:206-211` 的**契约常量**而不是 YAML 值。
     ⇒ 这三枚写进盘里今天**什么都不改变**。把它们做成可编辑控件等于让用户保存一个不生效的值。
7. **`persist.categories` 是活的、但要重启**：`internal/eventstore/config.go:106-125` 读八类开关，`internal/eventstore/sink.go:20` 用 `Categories.Allows()` 拦写入；`s.cfg` 在构造期定，之后没有重读点。`persist.enabled` 已有面板（DEC-88），本页面不重复它。

## 3 · 可改面分档（30 枚叶子逐枚归类）

| 档 | 含义 | 成员 |
| --- | --- | --- |
| **A 热改即生效 + 写盘** | 命中 `leafTargets`，`config.save` 内部顺带调 `ApplyConfig` | `thresholds.giftCoin`、`audio.volume`、`audio.enabled`、`feed.maxItems`、`feed.opsBuffer` |
| **B 热改 + 需重连数据源 + 写盘** | 同 A，但回执带 `restartSource: true`，界面点名「换数据源要重连，改这里不会自动重连」 | `source.active`、`source.seed`、`source.enhancer.enabled`、`source.enhancer.ackRisk` |
| **C 只写盘 + 提示重启网关** | 首启期读取，运行期无重读点 | `room.idRef`、`room.codeRef`、`persist.driver`、`persist.dsnRef`、`persist.retentionDays`、`persist.categories.{chat,gift,superchat,guard,follow,enter,metrics,pin}`（8 枚） |
| **D 只读（契约钉死）** | `const`，写别的值过不了校验 | `layout.canvas`、`layout.safeInset` |
| **E 只读（本机暂无消费者）** | 可写但今天不产生任何效果，本批**不开放编辑**，只把原因显示出来 | `layout.slots`、`transport.gateway`、`transport.devServer` |
| **不在本页** | 已有自己的面 | `theme.*`（编辑器孤岛，`theme.save`）、`filter.rules`（普通弹幕面板，`filter.append`）、`persist.enabled`（数据落库面板，`storage.save`） |

A+B = 9 枚，正对 `leafTargets` 的 9 条；C = 11 枚；D+E = 5 枚。合计 25 枚进本页，另有 5 枚属既有面。

**与 DEC-91 的一处冲突（签核时一并裁）**：[console-shell-and-source-config.md](./console-shell-and-source-config.md) §3 卡 A 现文写「`source.active` / `source.seed` / `source.enhancer.{enabled,ackRisk}` 全部走 `config.apply`，热改即时生效」。按本次裁决 1，那四枚必须**同时写盘**，否则关「允许非官方连接」再重启网关会静默回到种子的 `false`（出厂默认），页面上的读数与盘上的值不一致。建议把卡 A 的通道换成本规格的 `config.save`（内部仍调 `ApplyConfig`，热改语义不变），卡 A 的字段表与生效列不用改。

## 4 · 帧面：新增 `config.save` / `config.state` 一对

按 DEC-88 的 `storage.save` / `storage.state` 同形制扩，而不是给 `config.apply` 加写盘开关——理由：`config.apply` 的「无回执、成败靠 `/status`」是 AC-A-54 一族判据的对象，给它补回执要推翻既有描述；且它的路径白名单只有 9 条，与本页面需要的 25 条不重合。

- **上行 `config.save`**：`{ set?: {<点分路径>: 值, …}, unset?: [<点分路径>, …] }`。两个键可同时出现（一次「保存并还原」= 一帧）。一次页面上的保存动作发一帧，不做逐键逐帧（逐帧会让「部分成功」无处表达）。
- **准入**：复用 `admitWriteOriginLocked(client, FrameConfig)`（`internal/hub/inbound.go:469`）——同一族写权限、同一计数桶，不新增来源名单成员。**〔2027-01-01 现读，DEC-115：锚点漂到 `inbound.go:512`，其余照草案成立——用的就是 `config.apply`（`:190`）那枚 `FrameConfig` 常量（`inbound.go:22`），来源被拒计进与 `config.apply` 「同一条」 `configRejectedOrigin`（`internal/hub/counters.go:36` / View 键 `:110`），因此 `/status.counters` 里分不清是哪枚 `config` 帧被跨源拒的；这是本条「不新增来源名单成员」的直接后果，登记为已知口径限制。来源门槛的准入点现读七枚：`190 / 232 / 283 / 324 / 390 / 448 / 512`。〕**
- **路径校验**：`set`/`unset` 的每条路径必须逐段命中 `configFields` 的既有节点；首段必须 ∈ 契约 `docKeys` 的 11 个成员，**`secrets` 一律拒绝**（见 §7）。D/E 两档路径同样拒绝（服务端拒绝，不只是界面不画控件）。
- **值校验**：整份「种子 + 新覆盖」的合成文档过 `ValidateOverlayConfig`，不通过则**不落盘**、回执带 `issues`（复用 `runtimecfg.IssueObjects` 的线上形制）。
- **顺序**：校验 → 写盘（`WriteAtomic`）→ 重读并更新 `s.configDoc`（`server.go:134`）→ 若命中 `leafTargets` 则 `ApplyConfig` → 回执。写盘失败就停在写盘那步，运行期值不动（避免「界面说生效了、盘上没写」）。**〔2027-01-01 落码现读，DEC-115：次序与本句全同，锚点各自搬家——`parseConfigSavePayload` `config_save.go:441` → `checkConfigPaths` `:443` → 读在盘层 `:457` → YAML 手术 `:486-516` → `DeepMerge` + `Delete("secrets")` + `ValidateOverlayConfig` `:525-539` → `persist.WriteAtomic` `:545` → `runtimecfg.LoadBootstrap` 重读 `:554` → 命中热表才 `ApplyConfig` `:560-575` → 回执（成功 `:543` 走 hub 的 `inbound.go:543`、被拒 `inbound.go:563`）。本句的 `server.go:134` 是那一轮的重读点，落码走的是 `LoadBootstrap`，语义等价、函数不同名，按实物登记。〕**
- **下行 `config.state`**：`{ rev, ok, saved: [...], unset: [...], issues: [...], applied: [...], restartSource: bool, restartSections: [...], overrides: [...], seed: {…}, effective: {…} }`。`overrides` 是**被本机覆盖的键路径全集**，`seed` 是这些路径上的模板值——界面靠这两个字段算「已覆盖 / 可还原 / 还原后回落值」。握手时对 console 来源补发一次（与 `storage.state` 的握手补发同处理），页面因此不需要自己 fetch `/status`。**〔2027-01-01 落码现读，DEC-115：本句有一处名实差要按实物改口径——落码不是按「console 来源」判，而是按 `session.hello` 的视图档：`internal/hub/inbound.go:901-909` 对 `view == "ops" || view == "editor"` 各补一条 `config.state`，与 Origin 无关，未接线（`ConfigState` 返回 nil）时静默跳过、不顶 `lastError`（该分支的负例由 `internal/hub/config_save_test.go` 的 `TestConfigStateAbsentOnHelloWhenUnwired` 钉住）。所以「谁能拿到握手补发」的答案是「报了 ops 或 editor 视图的连接」，不是「同源 console 页面」；界面棒若只给 ops 页用，也要知道 editor 档同样会收到一帧。〕**

## 5 · 写盘与逐键还原的盘上语义

- 落点仍是 `config/config.local.yaml`（gitignore，含 `secrets` 段）；**`config/config.yaml` 模板永不由界面写**，它继续作为入库种子与 `_doc` 说明载体。
- 新增两个泛化助手（`theme_yaml.go` 同包，与既有三条并排）：`setYAMLPath(doc, path, value)` 逐段下钻、缺的中间映射按序新建；`deleteYAMLPath(doc, path) (removed bool)` 删叶子后若父映射变空则一并删，**保留相邻键的注释与键序**。
- 既有三条 `setYAML*` 不改行为，改为内部复用泛化助手时须逐字节对账（`theme.save` 的字面块标量、`filter.append` 的换行收尾是已锁形制）。
- 还原不存在的键：回执 `ok: true` + `unset` 里标 `absent`，不谎报删了东西。
- 并发：写盘在 `s.mu` 外做 IO、拿锁更新内存（沿用 `server.go:848-856` 的现有次序）；两人同页各改一键时后写覆盖前写的**那一条键**，不动其它键——这是路径级写入天然给的性质，界面不假装能检测冲突。

## 6 · 页面形态（对应样机）

- 左栏新增一组或一条：`CONSOLE_GROUPS`（`apps/console/src/routes.tsx`）在 DEC-91 P1 时现读 2 组（主题 9 + 运营 1），**2026-12-25 DEC-93 拆页后运营组已是 10 枚（序号 10～19）**——本页面按裁决 4 新增路由 `config` 与左栏条目「参数配置」，**并入运营组只能取 20**（**2026-12-25 DEC-94 已把 20 占给「直播数据源」页，本项自此只能取 21**），另起一组才可按样机里那个 11 续号（样机 `docs/design/mockups/console-config.html` 画的「运营 10 / 本机 11」是拆页前的形制，`10 运营台` 那一枚现在对应十枚条目）。归属组（并入「运营」还是新起「本机」组）仍留 §9 待拍板。**〔2027-01-01 结案，DEC-115：本项的「挂哪一组」按追加裁决 1-B 第 6 条定为「互动与系统组」，本句的「仍留 §9 待拍板」自此过期；但本段的编号语汇没有被取消——同日界面棒把这一页落进 ops 岛时照 `OPS_PAGES.num` 取了 21，`apps/console/test/routes.test.mjs` 现读把条目数钉为 12、序号段钉为连续的 10～21，所以「并入运营组即取 21」那一支照旧命中。今天并存两套形制：左栏可见标签（直播中控 / 画面设计 / 互动与系统，由 `routes.tsx` 的 `!LIVE_OPS_IDS.includes(p.id)` 负向谓推出、不带序号）归用户裁，ops 清单内部的 `num` 序列归机检。另记一处形制偏差：本段与 §8 预案的「新增路由 `#/config` + 新页 `pages/ConfigPage.tsx`」没被采用，页落在 `apps/console/src/legacy/ops/`（`routes.tsx` 未改），因此两端入口表（`scripts/lib/dev.mjs:parseConsoleRoutes` / `internal/launch/launch.go:ParseConsoleRoutes` 只吃 `routes.tsx` 的 `path:`）不受这一页影响，DEC-91 P1 那处「入口表 N 条 vs 件内 N-1 条」的风险面自此对本页不适用。真浏览器取证与 §6 四条界面形制（分节 + 徽标 + 脏计数 + C 档条幅）到本轮为止仍无读数。〕**
- 页面按 A/B/C/D/E 分节，节内一行一键：左侧路径 + `doc` 原文（取契约 `rows[].doc`，不另写文案）；中间控件按 `kind` 派生（`integer`／`number` → 数字框＋`min`/`max` 标注，`boolean` → 开关，`enum` → 单选下拉，`pattern` → 文本框＋`patternHint`）；右侧状态徽标（默认 / 已覆盖 / 热改已生效 / 需重启 / 已锁定 / 未接线）与「还原」按钮（仅覆盖项可点）。
- 顶栏一行说明「`config.yaml` 是启动种子，改动写入 `config.local.yaml`」；脏计数在页头，保存按钮按内容宽；C 档保存后出现「N 项需重启网关后生效」条幅并给可复制的重启动作，**不自动重启**。
- 紧凑度沿用既有外壳（左栏 208px、行高与 11px 分组小字同 `c8016b0` 落码形制）。

## 7 · 安全边界

- `secrets.*` 与任何首段为 `secrets` 的路径：服务端硬拒，且在拒绝文案里不复述被写的值。房间号／SESSDATA 真值的写面属 DEC-91 的 `secrets.set`（P4，只写不回显），不走这条通用通道。**〔2027-01-01 落码现读，DEC-115：本条落了，且比草案写的多做两件——① 拒收点在 `internal/transport/config_save.go:211-215`，码 `secrets-denied`，拒文只念路径与去向（「房间号与 SESSDATA 请用凭据页（secrets.set）写」），被写的值不进拒文、不进日志、不进 `lastError`；② 除了写侧，`secrets` 还从「三张投影」里都删掉：`merged` 在 `config_save.go:289` `Delete("secrets")`，`overrides` 由 `configOverridePaths`（`:309`）在 `:318` 跳过首段 `secrets`，`effective` 由 `configSeedEffective`（`:347-360`）从「已剥 secrets 的 merged」取值（`:358`），合成待写文档另有 `:531` 再剥一次才进校验——所以 REQ-34 在这条通道上的口径是「路径也不出现在三张投影里」，不只是「值不出现」。③ 注入实验（成员棒）显示：抽掉 ①的拒收分支后仍不落盘、仍不复述值，只是码换成 `unknown-path`，兜住第二层的是 `contract.ConfigRootNames()`（`internal/contract/config.go:259`，在 `:222` 拼期望值文案）与 `ValidateOverlayConfig` ⇒ 本条是纵深叠加，「唯一强制点」那种写法不成立。〕**
- 回执里的 `effective` / `seed` 只含 `configFields` 表内成员；`dsnRef` 是**引用名**，本通道不接受 DSN 原文（形制与 `pattern` 一致按引用名校验）。
- 日志：只写路径与档位（`saved` / `unset` / `restartSections`），不写值；`filter.rules` 那类正文继续不进状态面（DEC-85）。

## 8 · 连带改动清单（落码批次要一起收，否则机检红）

- `internal/contract/events.go`：`ControlTypes` 现读 **13** 型 → 15 型；线上型全集随之 24 → 26。契约件 `envelope` 族、`docs/02` 型表、以及所有写死「十三型」的文案与测试分母要同批翻。
- `contract/gateway-v1.json`：`configFields` 家族本身不改（表已够用），新增的是 `config.save` / `config.state` 的型与载荷面 → 按既有配方重生成并核对十二家族计数。
- hub：新增 `case "config.save"`、计数器（saved／rejected 分列，`internal/hub/counters.go:121-129` 同位置）、`api.go` 的 `SaveConfig` 接口方法与 `api-missing` 兜底；`/status` 新增 `config.overrides` 读数（供 lh-dev 横幅与 lh-doctor 现读，不抄第二份）。
- `internal/transport`：`SaveConfig` 实现 + 两个泛化 YAML 助手 + 重读 `configDoc`。
- 界面：`routes.tsx` 新路由与 `CONFIG_HANDLE`、新页 `pages/ConfigPage.tsx`、`console.css` 行/徽标类；`scripts/lib/dev.mjs:parseConsoleRoutes` 与 `internal/launch/launch.go:ParseConsoleRoutes` 两端会把它**自动展开成 `lh-dev` 横幅可照抄地址**（DEC-91 P1 踩过：只改一侧会报「入口表 6 条，件内 5 条」）。
- 播出面不受影响：本页面只动本机配置与网关进程，不改 `dist/live` 的字节；A-11 / 40,960 那组分母不应变（应变即说明越界写进了上屏层）。
- **落码状态（2027-01-01 现读，DEC-115；上面五格按 S1+S2 逐格对账，历史读数原样保留）**：① 型集那格写「`ControlTypes` 13 → 15、线上 24 → 26」是 2026-12-24 的读数，**实物是 15 → 17 与 26 → 28**（现读 `internal/contract/events.go:47` / `:68`，多的两枚正是这两帧）；「写死十三型的文案与分母」那一轮确实翻过、本轮不再重复翻。② **契约件那一格没做**：`contract/gateway-v1.json` 现读仍 `controlTypes` 15 / `wireTypes` 26，`configFields` 家族未动，`config.save` / `config.state` 的型与载荷面**没有进契约件**，而 `gen:check` 因 JSON 逐字节未变照样绿 ⇒ 登记为欠账（补齐要先动 `packages/shared/src/events.ts` 的 `CONTROL_TYPES` / `WIRE_TYPES`，那属 Node 载体那批，见 DEC-115 未证 ①④）。③ hub 那一格全落，但计数锚点搬家：本句写的 `internal/hub/counters.go:121-129` 现读为**字段 `:67-69` / View 键 `:132-134`**（同文件 secrets 族字段 `:61` 未动、其 View 键从 `:122` 漂到 `:129`），`SaveConfig` 与 `ConfigState` 在 `hub.InboundAPI`（`inbound.go:102`，现读 **13 枚**）尾部，`api-missing` 兜底在 `inbound.go:515-527`。④ `/status` 的 `config.overrides` 已落（`internal/transport/server.go:1100`）。⑤ `internal/transport` 那一格全落（`SaveConfig` + 两枚泛化助手进 `theme_yaml.go` + 走 `runtimecfg.LoadBootstrap` 重读，不是本句写的 `server.go:134`）。⑥ **界面那一格按本格的预案未动，但同日界面棒换了形制在落（非本轮所改、未提交）**：本轮收尾时工作树里 `apps/console/src/legacy/ops/pages.ts` 多了 `id: "config"` / `num: "21"`、新增未跟踪件 `legacy/ops/config.ts`（现读 939 行），而 `routes.tsx` 与 `pages/` 仍没动——页落在 ops 岛而不是本格的 `pages/ConfigPage.tsx` + 新路由。⇒ 本格末段那句「两端入口表要同改」对本页**不再触发**：`scripts/lib/dev.mjs:parseConsoleRoutes` 与 `internal/launch/launch.go:ParseConsoleRoutes` 只从 `routes.tsx` 抽 `path: "…"`，新增 ops 岛内页不产生新入口行（登记为形制偏差，不是漏改）。⑦ 播出面那一格本轮**未重测**：纯文档轮没跑 `npm run build`，且 `dist/gateway/*.exe` 五枚 mtime 现读 2026-12-30、早于 `46786f6`，单文件形态连「这两帧编译进去了」都还没有读数。

## 9 · 待拍板（**2027-01-01 结案：第 1 / 2 / 4 / 5 项已裁，第 3 项仍未拍板**；五项原文一律保留）

1. **D／E 五枚字段怎么外显**：建议按 §3 只读 + 点名原因（`const` / 「本机暂无消费者」）。备选的相反面是：本批顺带接线 `layout.slots`（要动 stage 的 CSS 变量注入与 DEC-69 包络校验）和把 Origin 白名单改成读 `transport.*`（动 AC-A-54 判据）——两条都超出「界面可改配置」本身。**→ 已裁（2027-01-01，用户，见 §1-B 第 5 条）：按建议做——只读入页 + 点名原因，两个备选都不做、不为它们接线。落码侧服务端同批硬拒，界面不画控件只是第二层；反证四臂显示这两道拒收是纵深叠加（抽掉只换理由码），所以「唯一强制点」那种写法不成立。**
2. **「参数配置」条目挂哪一组**：并入现有「运营」组，还是新起「本机」组（后续 `secrets.set`、单文件交付的托盘入口都可能落这组）。**2026-12-25 DEC-93 的连带影响**：运营组被 DEC-93 的十页占到 10～19、又被 DEC-94 的「直播数据源」占到 **20**（现 11 枚 / 10～20），并入即取 **21**、新起一组才能按样机里那枚 11 续号——编号口径本身要跟着这条一起裁。**→ 分组那一半已裁（2027-01-01，用户，见 §1-B 第 6 条）：挂「互动与系统」组。编号那一半没有被取消**——同日界面棒把这一页落进 ops 岛时照 `OPS_PAGES.num` 取 **21**，`apps/console/test/routes.test.mjs` 现读把 `OPS_PAGES` 钉为 12 枚、序号连续段 **10～21**，正是本项「并入运营组即取 21」那一支；左栏可见标签不带序号（由 `routes.tsx` 的 `!LIVE_OPS_IDS.includes(p.id)` 负向谓推分组，该用例同批钉「`config` 不在『直播中控』名单里」+「第三组标签仍叫『互动与系统』」）。⇒ 读这条时把「组」与「号」分开：组归用户裁，号归 ops 清单的机检轴。**
3. **`source.*` 与 P3「直播数据源」页的分工**：两页都要碰 `source.active` / `enhancer.*`。**2026-12-25 DEC-94 后 P3 已落码**，那一页走的是 `config.apply` **热改（不写盘）**＋链路只读读数，卡 B 的凭据 / 落点文件仍留位——所以本项的分工要改成「运行态 vs 落盘态」而不是「诊断页 vs 配置页」：同一枚 `source.active` 在两页各画一份控件仍是漂移面，但两页现在的写通道本就不同（`config.apply` 不写盘 / 本文件的 `config.save` 写盘），并列时须各自点名另一页的存在。建议「参数配置」管开关与阈值（写盘口径），P3 页管凭据与连接诊断并跳回本页；避免同一键在两页各画一份控件（两份必然漂）。**→ 仍未拍板（2027-01-01 现读复核：用户本轮只裁了 §1-B 那四条，没有对第 3 项给结论）。界面棒暂按设计稿兜底落地——即「参数配置」管开关与阈值的落盘口径、P3 页管凭据与连接诊断并跳回本页、同一枚 `source.active` 不在两页各画一份控件——该兜底「可逐字撤销」，它不是用户裁决，别在已裁四条里数到它。S5 那批（与 P3 的分工收敛）仍是这一项的收口处。**
4. **一次保存的粒度**：整页一次 `config.save`（含多键）还是逐行即时写盘。裁决 1 说「能热的立即生效」，多键一帧会让「部分键被拒」的呈现复杂化；样机画的是**逐节保存**。**→ 已裁（2027-01-01，用户，见 §1-B 第 7 条）：整页一次保存——一次「保存」动作 = 一帧 `config.save`（`set` / `unset` 同帧 = 一次「保存并还原」），不逐行即时写盘、也不按节分帧，样机那个「逐节保存」自本裁起不再适用；「部分键被拒」靠回执的 `issues[]` 逐条落回对应行的徽标。**
5. **C 档的重启提示要不要给「现在就重启」按钮**：桌面入口（DEC-90）之后可以由托盘代重启，命令行阶段只能给可复制的命令。**→ 已裁（2027-01-01，用户，见 §1-B 第 8 条）：只给可复制的重启命令，不给「现在就重启」按钮；托盘代重启不在本批射程，落码侧继续不自动重启、不自动重建数据源。**

## 10 · 落码顺序建议

S1 帧面与 YAML 泛化助手（Go + 契约件 + 双臂注入红证）→ S2 `/status.config.overrides` 与握手补发 → S3 页面与左栏条目 → S4 文档与验收件（REQ-59、DEC-92、AC-A-72 起）→ S5 与 P3 的分工收敛。S1 之前不动任何前端代码。

**逐格状态（2027-01-01 现读，DEC-115；上面那行原文保留）**：

- **S1 = 已落（Go 交付面，提交 `46786f6`）**，但**三格欠**：契约件没重生成（`contract/gateway-v1.json` 现读仍 15 / 26，Go 侧 17 / 28，`gen:check` 不咬这处落差）；「双臂注入红证」按成员报告只红了理由码那一面（抽掉 `secrets` 硬拒 → 码换 `unknown-path` 仍不落盘；抽掉 D 档 `const-locked` → 码换 `type`/`const`），证到「不落盘」这个性质的是另两臂（校验没过仍写盘、空父映射不跟删）；写盘取证没在真 `config/` 目录上跑（用例都在临时根目录）。
- **S2 = 已落**：`/status` 的 `config` 现读五键（第五枚 `overrides` 在 `internal/transport/server.go:1100`），握手补发按 `view == ops || editor` 各一帧（`internal/hub/inbound.go:901-909`）——与草案 §4 那句「对 console 来源补发」是名实差，见 §4 的加注。种子值只在下行 `config.state` 的 `seed` 里，`/status` 上没有。
- **S3 = 界面棒在落，本轮不替它记账**：**（甲）本轮起手时**工作树干净、`apps/console/src/pages/` 只有五件（`EditorPage / NotFoundPage / OpsPage / OverviewPage / PreviewPage`），界面上没有参数配置页；**（乙）本轮收尾时**（同日稍后，**非本轮所改、未提交**）`git status --porcelain` 是 9 枚已改 + 1 枚未跟踪、全在 `apps/console/**`：新页落进 **ops 岛**而不是 §8 预案的 `pages/ConfigPage.tsx`——`legacy/ops/pages.ts` 加 `id: "config"` / `num: "21"` / `landed: true`，新增未跟踪件 `legacy/ops/config.ts`（现读 939 行，文件头点名「线上契约以 Go 代码为准 / 字段表吃契约件 `configFields.rows` / D／E 只读入页 / 整页一次保存 / C 档只给可复制命令」，与 §1-B 那四条一致），`panels.ts` / `collect.ts` / `ops.css` 同批改，`routes.test.mjs` 把 `OPS_PAGES` 分母 11 → **12**、序号段 10～20 → **10～21**，并钉住「`config` 不进『直播中控』名单 + 第三组标签仍叫『互动与系统』」。**该棒自己欠的取证仍未跑**：真浏览器点一次「保存」、握手补发在真页面的消费、脏计数、逐键还原按钮态、C 档「N 项需重启」条幅——本轮读数**为零**，AC-A-72 也不含任何界面判据。文件头提到的对表用例 `apps/console/test/ops-config.test.mjs` 在本节落文时**已存在**（未跟踪、683 行，Leader 2027-01-01 现读、非本批所改）。上一稿那句「收尾时仍不存在」是按该棒尚未建出该件时的快照写的，现按实物更正；本节那四项界面取证（真页面点保存 / 握手补发的消费 / 脏计数 / C 档条幅）读数仍为零。
- **S4 = 闭了一半**：**AC-A-72 已按预留号立**（`docs/04`，判据只覆盖 S1+S2）；**REQ-59 未立**（`docs/01` 现读最大号 REQ-58，且该件不在本轮受改边界内）；**DEC-92 在 `docs/02` 没有自己的条目**（现读 1～114 缺号 91 / 92 / 95 / 96 / 98），它的对账面写在 `docs/02` **DEC-115**，本件的 §1-B / §9 / 本段即 DEC-92 的裁决与状态载体。
- **S5 = 未动**，且它的前置是 §9 第 3 项——那一项**仍未拍板**，界面棒按设计稿兜底、可逐字撤销。
- 另记一笔相邻的文档缺口（只登记不改）：`docs/design/console-workbench-redesign.md` 件头仍写「待签核，未落码 / `apps/console/**` 一字未改」，而三组导航早已随 `0c31877` 入库且 `docs/02` 无对应 DEC；该件不在本轮受改清单里。

# 控制台「参数配置」页 · 规格草案（DEC-92 **待签核**，本批未落码）

状态：**仅规格 + 样机，未落码**。用户 2026-12-24 的原始要求：**config.yaml 中的配置信息作为启动时的初始参数，控制台支持在界面中修改。**
样机：[docs/design/mockups/console-config.html](./mockups/console-config.html)（可直接双击打开；令牌沿用生成的 `packages/stage/src/tokens/tokens.css`，与落码同一层色值来源）。
上游：DEC-91（统一分组左栏 + 直播数据源页，见 [console-shell-and-source-config.md](./console-shell-and-source-config.md)）、DEC-85 / DEC-86（配置分层与写盘准入）、DEC-88（`storage.save` / `storage.state` 这条先例的形状）。

## 1 · 四条当场裁决

| # | 裁决 | 落地含义 |
| --- | --- | --- |
| 1 | 生效口径 = **写盘 + 能热的立即生效** | 命中 9 枚热改路径的：既改运行期有效值、又写 `config.local.yaml`；命不中的：只写盘 + 点名「重启网关后生效」（沿用 DEC-91 裁决 7 的形制，不自动重启、不自动重建数据源） |
| 2 | 可改范围 = **四组全选** | `source.*`＋`thresholds`＋`audio`＋`feed`；`transport.*`＋`room` 引用名；`persist` 子项（driver／dsnRef／retentionDays／categories）；`layout.*`（画布／安全区／槽位） |
| 3 | 还原 = **要，逐键还原** | 每个键独立「还原到种子值」＝从 `config.local.yaml` 删掉那一条键路径（父映射被删空则一并删），回落到 `config/config.yaml` 的值 |
| 4 | 页面归属 = **新起一枚「参数配置」条目** | 不改 P3 的「直播数据源」页；左栏新增条目与路由 `#/config` |

## 2 · 现盘事实（本轮逐条读盘，用前重读）

1. **分层已经存在**：`internal/runtimecfg/bootstrap.go:99-117` 读模板 + 本机覆盖再 `DeepMerge`（标量与数组整颗顶掉）。所以「config.yaml 只是初始参数」这句**在配置层已成立**，缺的是**修改面**。
2. **热改面已有、但没有写盘**：`internal/runtimecfg/runtimecfg.go:329-339` 的 `leafTargets` 恰 9 条（`thresholds.giftCoin` / `audio.{volume,enabled}` / `feed.{maxItems,opsBuffer}` / `source.{active,seed}` / `source.enhancer.{enabled,ackRisk}`）。`internal/hub/inbound.go:166-203` 的 `config.apply` 分支只调 `ApplyConfig`（`inbound.go:92` 明写「不写盘，见规格 §4.4」），且**既无回执帧也无广播**：`OutcomeConfig` 在 hub 内没有下游处理点，成败只在 `/status` 计数与日志里。**全仓没有任何发送方发 `config.apply`**（只有 stage 在收）。
3. **写盘通道只有三条，且各管一枚键**：`internal/transport/server.go:675`（`filter.append` → `newLocalConfigDocForFilter`）、`:789`（`theme.save` → `newLocalConfigDoc`）、`:953`（`storage.save` → `newLocalConfigDocForStorage`）。三者都是 `internal/transport/theme_yaml.go` 的 `yaml.Node` 手术（保留其它键与注释）＋ `internal/persist/persist.go:255-285` 的 `WriteAtomic`（临时文件 + 可读备份 + rename）。
4. **读取面只覆盖四段**：`/status` 的 `config` 是 `runtimecfg.EffectiveView`（`runtimecfg.go:122-137`），只有 `source` / `thresholds` / `audio` / `feed`；`room` 走 `/status.bootstrap`（`bootstrap.go:200-206` 的 `idRef` / `codeRef` / `summary`），`persist` 走 `/status.storage`。**没有一处暴露「哪些键被本机覆盖」，也没有一处暴露种子值** —— 逐键还原的按钮态无从算起。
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
- **准入**：复用 `admitWriteOriginLocked(client, FrameConfig)`（`internal/hub/inbound.go:469`）——同一族写权限、同一计数桶，不新增来源名单成员。
- **路径校验**：`set`/`unset` 的每条路径必须逐段命中 `configFields` 的既有节点；首段必须 ∈ 契约 `docKeys` 的 11 个成员，**`secrets` 一律拒绝**（见 §7）。D/E 两档路径同样拒绝（服务端拒绝，不只是界面不画控件）。
- **值校验**：整份「种子 + 新覆盖」的合成文档过 `ValidateOverlayConfig`，不通过则**不落盘**、回执带 `issues`（复用 `runtimecfg.IssueObjects` 的线上形制）。
- **顺序**：校验 → 写盘（`WriteAtomic`）→ 重读并更新 `s.configDoc`（`server.go:134`）→ 若命中 `leafTargets` 则 `ApplyConfig` → 回执。写盘失败就停在写盘那步，运行期值不动（避免「界面说生效了、盘上没写」）。
- **下行 `config.state`**：`{ rev, ok, saved: [...], unset: [...], issues: [...], applied: [...], restartSource: bool, restartSections: [...], overrides: [...], seed: {…}, effective: {…} }`。`overrides` 是**被本机覆盖的键路径全集**，`seed` 是这些路径上的模板值——界面靠这两个字段算「已覆盖 / 可还原 / 还原后回落值」。握手时对 console 来源补发一次（与 `storage.state` 的握手补发同处理），页面因此不需要自己 fetch `/status`。

## 5 · 写盘与逐键还原的盘上语义

- 落点仍是 `config/config.local.yaml`（gitignore，含 `secrets` 段）；**`config/config.yaml` 模板永不由界面写**，它继续作为入库种子与 `_doc` 说明载体。
- 新增两个泛化助手（`theme_yaml.go` 同包，与既有三条并排）：`setYAMLPath(doc, path, value)` 逐段下钻、缺的中间映射按序新建；`deleteYAMLPath(doc, path) (removed bool)` 删叶子后若父映射变空则一并删，**保留相邻键的注释与键序**。
- 既有三条 `setYAML*` 不改行为，改为内部复用泛化助手时须逐字节对账（`theme.save` 的字面块标量、`filter.append` 的换行收尾是已锁形制）。
- 还原不存在的键：回执 `ok: true` + `unset` 里标 `absent`，不谎报删了东西。
- 并发：写盘在 `s.mu` 外做 IO、拿锁更新内存（沿用 `server.go:848-856` 的现有次序）；两人同页各改一键时后写覆盖前写的**那一条键**，不动其它键——这是路径级写入天然给的性质，界面不假装能检测冲突。

## 6 · 页面形态（对应样机）

- 左栏新增一组或一条：`CONSOLE_GROUPS`（`apps/console/src/routes.tsx`）在 DEC-91 P1 时现读 2 组（主题 9 + 运营 1），**2026-12-25 DEC-93 拆页后运营组已是 10 枚（序号 10～19）**——本页面按裁决 4 新增路由 `config` 与左栏条目「参数配置」，**并入运营组只能取 20**（**2026-12-25 DEC-94 已把 20 占给「直播数据源」页，本项自此只能取 21**），另起一组才可按样机里那个 11 续号（样机 `docs/design/mockups/console-config.html` 画的「运营 10 / 本机 11」是拆页前的形制，`10 运营台` 那一枚现在对应十枚条目）。归属组（并入「运营」还是新起「本机」组）仍留 §9 待拍板。
- 页面按 A/B/C/D/E 分节，节内一行一键：左侧路径 + `doc` 原文（取契约 `rows[].doc`，不另写文案）；中间控件按 `kind` 派生（`integer`／`number` → 数字框＋`min`/`max` 标注，`boolean` → 开关，`enum` → 单选下拉，`pattern` → 文本框＋`patternHint`）；右侧状态徽标（默认 / 已覆盖 / 热改已生效 / 需重启 / 已锁定 / 未接线）与「还原」按钮（仅覆盖项可点）。
- 顶栏一行说明「`config.yaml` 是启动种子，改动写入 `config.local.yaml`」；脏计数在页头，保存按钮按内容宽；C 档保存后出现「N 项需重启网关后生效」条幅并给可复制的重启动作，**不自动重启**。
- 紧凑度沿用既有外壳（左栏 208px、行高与 11px 分组小字同 `c8016b0` 落码形制）。

## 7 · 安全边界

- `secrets.*` 与任何首段为 `secrets` 的路径：服务端硬拒，且在拒绝文案里不复述被写的值。房间号／SESSDATA 真值的写面属 DEC-91 的 `secrets.set`（P4，只写不回显），不走这条通用通道。
- 回执里的 `effective` / `seed` 只含 `configFields` 表内成员；`dsnRef` 是**引用名**，本通道不接受 DSN 原文（形制与 `pattern` 一致按引用名校验）。
- 日志：只写路径与档位（`saved` / `unset` / `restartSections`），不写值；`filter.rules` 那类正文继续不进状态面（DEC-85）。

## 8 · 连带改动清单（落码批次要一起收，否则机检红）

- `internal/contract/events.go`：`ControlTypes` 现读 **13** 型 → 15 型；线上型全集随之 24 → 26。契约件 `envelope` 族、`docs/02` 型表、以及所有写死「十三型」的文案与测试分母要同批翻。
- `contract/gateway-v1.json`：`configFields` 家族本身不改（表已够用），新增的是 `config.save` / `config.state` 的型与载荷面 → 按既有配方重生成并核对十二家族计数。
- hub：新增 `case "config.save"`、计数器（saved／rejected 分列，`internal/hub/counters.go:121-129` 同位置）、`api.go` 的 `SaveConfig` 接口方法与 `api-missing` 兜底；`/status` 新增 `config.overrides` 读数（供 lh-dev 横幅与 lh-doctor 现读，不抄第二份）。
- `internal/transport`：`SaveConfig` 实现 + 两个泛化 YAML 助手 + 重读 `configDoc`。
- 界面：`routes.tsx` 新路由与 `CONFIG_HANDLE`、新页 `pages/ConfigPage.tsx`、`console.css` 行/徽标类；`scripts/lib/dev.mjs:parseConsoleRoutes` 与 `internal/launch/launch.go:ParseConsoleRoutes` 两端会把它**自动展开成 `lh-dev` 横幅可照抄地址**（DEC-91 P1 踩过：只改一侧会报「入口表 6 条，件内 5 条」）。
- 播出面不受影响：本页面只动本机配置与网关进程，不改 `dist/live` 的字节；A-11 / 40,960 那组分母不应变（应变即说明越界写进了上屏层）。

## 9 · 待拍板（签核时请逐条给结论）

1. **D／E 五枚字段怎么外显**：建议按 §3 只读 + 点名原因（`const` / 「本机暂无消费者」）。备选的相反面是：本批顺带接线 `layout.slots`（要动 stage 的 CSS 变量注入与 DEC-69 包络校验）和把 Origin 白名单改成读 `transport.*`（动 AC-A-54 判据）——两条都超出「界面可改配置」本身。
2. **「参数配置」条目挂哪一组**：并入现有「运营」组，还是新起「本机」组（后续 `secrets.set`、单文件交付的托盘入口都可能落这组）。**2026-12-25 DEC-93 的连带影响**：运营组被 DEC-93 的十页占到 10～19、又被 DEC-94 的「直播数据源」占到 **20**（现 11 枚 / 10～20），并入即取 **21**、新起一组才能按样机里那枚 11 续号——编号口径本身要跟着这条一起裁。
3. **`source.*` 与 P3「直播数据源」页的分工**：两页都要碰 `source.active` / `enhancer.*`。**2026-12-25 DEC-94 后 P3 已落码**，那一页走的是 `config.apply` **热改（不写盘）**＋链路只读读数，卡 B 的凭据 / 落点文件仍留位——所以本项的分工要改成「运行态 vs 落盘态」而不是「诊断页 vs 配置页」：同一枚 `source.active` 在两页各画一份控件仍是漂移面，但两页现在的写通道本就不同（`config.apply` 不写盘 / 本文件的 `config.save` 写盘），并列时须各自点名另一页的存在。建议「参数配置」管开关与阈值（写盘口径），P3 页管凭据与连接诊断并跳回本页；避免同一键在两页各画一份控件（两份必然漂）。
4. **一次保存的粒度**：整页一次 `config.save`（含多键）还是逐行即时写盘。裁决 1 说「能热的立即生效」，多键一帧会让「部分键被拒」的呈现复杂化；样机画的是**逐节保存**。
5. **C 档的重启提示要不要给「现在就重启」按钮**：桌面入口（DEC-90）之后可以由托盘代重启，命令行阶段只能给可复制的命令。

## 10 · 落码顺序建议

S1 帧面与 YAML 泛化助手（Go + 契约件 + 双臂注入红证）→ S2 `/status.config.overrides` 与握手补发 → S3 页面与左栏条目 → S4 文档与验收件（REQ-59、DEC-92、AC-A-72 起）→ S5 与 P3 的分工收敛。S1 之前不动任何前端代码。

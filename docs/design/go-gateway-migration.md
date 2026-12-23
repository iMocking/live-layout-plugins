# 网关 Go 迁移规格（需求分析件）

读者与用途：本件是 Go 实现棒（impl）与入口切换棒（switch）的**唯一规格输入**，也是 review / accept 两棒的比对基准。它只回答四件事——Go 侧要建什么形状、哪些契约必须由两边共享、切换要动哪几处、怎么证明那道共享闸门真的会响。**它不给 Go 代码、不定实现细节、不改任何既有文件。**

- 现读基准：工作树 `57dacd3`（`git status --porcelain` 为空），读数取证时点 2026-12-23T08:3x–09:0xZ。产物 `dist/` 的构建时间是 2026-12-23T07:32:1xZ。
- 环境事实（本件实测，非假设）：本机 `go version go1.27.1 windows/amd64` 可用；仓内**不存在**任何 `go.mod` 或 `*.go`；`typescript` 现装版本 `7.0.2`（即 Go 原生编译器那一代 tsc，本仓已经在用 Go 写的构建工具）。
- 编号纪律：本件**不写**「下一可用 DEC/REQ/T-/AC 编号」的具体数字，也不写死任何会随轮次变化的计数（用例数、字节数、文件数）。凡是这类数只作「本件现读值」出现，并附取法；引用前必须重算。`docs/` 里已确立的这条纪律（DEC-41 / DEC-43 的「引用前现读」句）在本件同样适用。
- 锚点纪律：优先用**符号名**定位（导出常量名、函数名、脚本键名）。本件出现的少量 `file:line` 都是本轮逐字读过该行内容后才写的，且只用于「本件写作时点的证据」，不作为跨轮锚。

---

## 1. Go module 与目录分层

### 1.1 模块路径（需要拍板，见 §8 项 1）

现读的三个命名面互不相同，必须选一个：

| 现读来源 | 现值 |
|---|---|
| `git remote -v`（origin fetch/push） | `https://github.com/iMocking/live-layout-plugins.git` |
| 根 `package.json` 的 `name` | `soforge-live-plugins`（`private: true`） |
| 工作区包名 | `@soforge/live-layout-shared` / `@soforge/live-layout-gateway` / `@soforge/live-layout-overlay` |

| 候选 | 形制 | 代价（要点名，不许只写收益） |
|---|---|---|
| **(a) 与远端逐字一致（推荐）** | `github.com/iMocking/live-layout-plugins` | 把账号名写进每条 `import`；将来仓库搬家要改 import 前缀（改动面机械但成片）。大小写要与远端**逐字**一致（`iMocking` 含大写 M），Go 的模块路径大小写敏感、GitHub 不敏感，混写会在 `go get` 走 HTTPS 解析时留下坑。 |
| (b) 对齐 npm 作用域 | `github.com/soforge/live-layout-plugins` | 该组织下**没有**这个仓库（现读远端只有 `iMocking` 一条），任何按模块路径的外部解析都会 404；本仓不发布，代价低，但模块路径变成一句假话。 |
| (c) 中性自域 | `soforge.dev/gateway` 一类 | 需要 import path 元页面（`go-get=1` 重定向）才能被工具链解析，超出本批范围，且与 DEC-24 的交付形式（本机 clone）无收益。 |

推荐 (a)。理由：本仓的真相面是**本机 clone**（`private: true`、无 `prepublishOnly`、DEC-24 的交付形式是「本地跑通 + 真机清单」），模块路径不需要对外可解析，但需要让 `go build ./...` / `go vet ./...` / `go test ./...` 三条**零配置**跑通——只有与远端逐字一致能做到这一点而不用 `replace`。

不变量：**模块路径不得出现在任何闸门谓词里**（§6 的契约件对账只吃文件内容与命令 rc，不吃 import 前缀）。这样将来换路径不需要动门禁。

### 1.2 目录分层

现读事实（本件实测，两条都要读，别只读第一条）：

- `cmd/` 与 `internal/` 在**工作盘上存在且为空**。
- `git ls-files cmd internal` 输出为空 ⇒ 这两枚目录**没有入库**（git 不跟踪空目录）。所以「现盘已存在」不等于「干净克隆里存在」——clone 出来的仓库没有它们，impl 棒必须自己创建并让文件落进去才算存在。

```
cmd/lh-gateway/main.go        # 唯一 func main()：解析旗标 → 起服务 / 打状态，不含业务
internal/contract/            # envelope 判定、Normalized 解析、指标白名单、配置字段表、密钥引用、端口
internal/redact/              # 脱敏与泄漏自检（对应现 apps/gateway/src/redact.ts）
internal/logging/             # NDJSON 结构化日志 + ring buffer + audit（对应 logging.ts）
internal/paths/               # 仓库根发现与四个本机文件路径（对应 paths.ts）
internal/persist/             # 原子写盘：rundown / filter（对应 persist.ts）
internal/runtimecfg/          # 生效值、补丁校验、名单限域与装载（对应 runtime-config.ts）
internal/source/              # 源注册表 + 占位源 + 桩源（rng / timeline / stub-source）
internal/hub/                 # 连接总线、seq 重打、计数器、写帧来源门（对应 hub.ts）
internal/transport/           # HTTP(/status,/status/stream,/logs/export,/) + WS 升级 + 环回与 Origin 判定
```

依赖方向（**只允许自上而下单向**，出现环即视为设计缺陷，不做「先写再拆」的妥协）：

```
cmd → transport → hub → { source, persist, runtimecfg, contract, redact, logging }
transport → { contract, runtimecfg, persist, logging, redact, paths }
source → { contract, redact, logging }
runtimecfg → { contract, paths, redact }
persist → { contract, paths }
contract → (stdlib)
redact / logging / paths → (stdlib)
```

三条**禁边**（写进 impl 棒的评审判据，可机检）：

1. `internal/contract` 不得 import 任何其它 `internal/*` 包——它是叶子。这条一旦破，§6 的契约件对账就失去「一份 oracle 对两份实现」的意义。
2. `internal/persist` 不得 import `internal/hub`。写盘完成后的回推由 hub 侧发起（现盘同形制：`persist.ts` 不反向引用总线）。反向依赖会把「单播、不广播、不进环形缓冲」（DEC-51 第 ③ 项）这条契约搬进持久层，从而在下一次改动里丢掉。
3. `internal/hub` 不得直接碰 `net/http` / `websocket`。传输层细节只在 `internal/transport`，hub 只吃注入的「发一帧」回调。现盘 `hub.ts` 里看不到 `createServer`，同一形状。

包名的另一层意义：`internal/` 前缀在 Go 语义里**禁止外部模块 import**，这恰好把 DEC-41 那条「不得按裸包名加载网关入口」的可机检描述从「文档纪律」升级成「工具链强制」。impl 棒不必再为这条写守卫。

### 1.3 二进制落点（硬约束，由现盘闸门决定，不是偏好）

结论：**`dist/gateway/lh-gateway.exe`（POSIX 形态 `dist/gateway/lh-gateway`）**。三条现读依据：

1. `test/bundle-purity.test.mjs` 只走 `dist/overlay` 一面，且它的分组判据是「**产物引用图**」：从五枚 HTML 入口提取 `/assets/*.js` 引用，被 `index.html` 引用的算播出面。该件有一条 `assert.deepEqual(orphan.map(...), [])` 的断言，判据是「产物里有没被任何 HTML 引用的游离 JS chunk」当场红。⇒ 任何多余 JS 落进 `dist/overlay/assets` 会红；把网关产物落进 `dist/overlay` 更是禁区（那还是 vite `emptyOutDir: true` 的清空目标，DEC-41 点名的静默互删面）。
2. 仓库根 `dist/` 已被 `.gitignore` 的**不带前导斜杠的 `dist/`** 一条覆盖任意层级（DEC-41 用 `git check-ignore -v` 实测过四条同命中），`scripts/lib/repo.mjs` 的 `BUILD_OUTPUT_PATTERNS` 也含 `^dist\//` ⇒ 落在这里**不需要新增任何忽略规则**，也不会进 `npm run lint:repo` 的文本扫描面。
3. `scripts/clean.mjs` 的 targets 第一项是根 `dist` ⇒ Go 二进制随 `npm run clean` 一并被清，无需改该脚本。

反例（点名，避免 impl 棒踩）：落 `bin/` 或 `build/` 需要同时改 `.gitignore`、`BUILD_OUTPUT_PATTERNS`（否则 Go 源码目录里的产物会被 lint 当源码扫）、`scripts/clean.mjs`、`scripts/doctor.mjs` 的 `checkDistWritable` 清单，四处一起动才算落干净——比 `dist/gateway/` 多三个改动面，且每多一处就是「忘改即假绿」的新机会。

连带必改（见 §5）：`test/build-outdir.test.mjs` 的 `APPS` 表第二项把网关的落点判据锚在 `apps/gateway/tsconfig.json` 的 `outDir` 字面量上，Go 没有这枚文件。

---

## 2. 共享契约的归属表

**本件最重要的一张表。** 判据只有一条：**迁移后谁在运行期读它**（不是「谁 import 了它」，也不是「谁在类型里提到它」）。三档取值：`Go 拥有` / `TS 保留` / `两端各有一份需同源`。

先给三条决定全表的**现盘硬约束**（它们是这张表的边界，不是脚注）：

- **约束 A（TS 侧不能删）**：`test/bundle-purity.test.mjs` 的「反空断言」用例要求 `packages/shared/dist/{scan-rules,config,secrets}.js` **存在**且每份含 ≥3 枚禁止 token；同件的「结构根因」用例断言 `packages/shared/src/index.ts` 不得再导出 `./scan-rules.js`、`./config.js`、`./secrets.js`、`./theme.js`，而 `server.ts` **必须**再导出 `./config.js`、`./secrets.js`、`./theme.js`，`dev.ts` **必须**再导出 `./scan-rules.js`。⇒ 这三份 TS 源与它们的编译产物**必须原样留在仓内**。本表里凡标 `Go 拥有` 的，语义都只是「Go 是运行期真相」，**没有一项**意味着可以删 TS 那份。
- **约束 B（overlay 只吃 TS）**：本件现读 `apps/overlay/src` 共 30 个 `.ts/.tsx` 源文件，其中 24 个 import 该共享包——裸包名 `@soforge/live-layout-shared` 25 处、`/theme` 11 处，而 `/server` 的**唯一**出现处是 `apps/overlay/src/ops/collect.ts` 里的一句注释（原文即说明「`/server` 入口浏览器侧 import 不到」）。另有 `apps/overlay/gateway-inject.ts` 与 `apps/overlay/vite.config.ts` 从根入口取 `DEFAULT_PORTS` / `LOOPBACK_HOST` / `gatewayWsUrl`。⇒ overlay 运行期读的每一个 shared 导出都必须继续由 TS 提供。（这些计数是本轮快照，引用前重算。）
- **约束 C（工具链吃 TS）**：`scripts/generate.mjs` 从 `/server` 取三份示例派生器；`scripts/lint.mjs` 与 `scripts/lib/scan.mjs` 从 `/dev` 取规则表；`scripts/dev.mjs`、`scripts/doctor.mjs`、`scripts/stop.mjs` 动态 import 根入口取端口表。⇒ 端口、字段表、规则表这三族在 TS 侧继续是**工具链的单一来源**，即使 Go 运行期各持一份。

现读模块清单（`packages/shared/src` 共 **16** 件 = 13 个叶模块 + 3 个 barrel；工单写的「17」不符）：

| # | 模块 | 本件现读的迁移动机（谁在运行期读） | 归属 | 同源要求与判据 |
|---|---|---|---|---|
| 1 | `envelope.ts` | Go 生产 + Go 收（`remember()` 把自产帧也过一遍）；TS overlay 消费 | **两端各有一份需同源** | 版本常量、字段序、三档忽略原因、`classifyEnvelope` 的**判定顺序**与逐条 detail 文案全部进 §6 契约件。判定顺序是契约（见 §3.2）。 |
| 2 | `events.ts` | Go 解析 `Normalized` 与 11 型控制帧；overlay 渲染同一批类型；`DEFAULT_GIFT_COIN = 5000` 两边都要 | **两端各有一份需同源** | `parseNormalized` 每个 case 的拒绝条件与 `ignored` 码、`OVERLAY_EVENT_TYPES`(4) 与 `NON_OVERLAY_EVENT_TYPES`(6) 这两档（**二者之和 10 ≠ `EVENT_TYPES` 的 11，缺的是 `event.sc`**，详见 §3.3 末）、`RUNDOWN_TIME_PATTERN` 源码、`isGiftQualified` 用 `>=`、`applyEventToMetrics` 的键映射。 |
| 3 | `metrics.ts` | Go 决定 snapshot 里给不给某键；overlay 决定画不画；生成器不吃它 | **两端各有一份需同源** | 白名单 10 项的 `layer` / `defaultOn` / `enhancerOnly` / `officialType` / `enhancerType` / `emptyForm` 逐字段。**注意**：TS 侧那条 `OVERLAY_METRIC_KEYS ... as const satisfies readonly MetricKey[]` 的编译期锁在 Go 侧**没有等价物**，Go 只能靠契约件用例对账，不得在文档里写「Go 也有编译期挡禁集」。 |
| 4 | `config.ts` | Go 在 `config.apply` / 启动装载 / `theme.save` 基文档上跑校验；`npm run gen` 从它派生示例配置 | **两端各有一份需同源** | 27 行逐路径字段表（见 §3.4 实测导出）、`IssueCode` 十枚、`checkLeaf` 的判定次序、`crossFieldIssues` 的 enhancer 双开关冲突、`DOC_KEYS = ["_readme","_doc"]` 白名单。 |
| 5 | `secrets.ts` | Go 读 `config/secrets.local.json` 解引用；TS 侧 `npm run gen` 派生 `secrets.example.json`、`test/room-refs.test.mjs` 锁占位形制 | **两端各有一份需同源** | `SECRETS_FILE_NAME`、`isPlaceholderValue` 的占位判定、`maskSecret` 的输出形制、`resolveRoomRefs` 的三态 `RefState`。**值的流向是单向的**（真值只在运行期进 Go 进程，绝不进契约件）。 |
| 6 | `theme.ts` | Go 在 `theme.save` 上跑 `validateThemeConfig` 并按 `toThemeConfig` 归一化写盘；overlay 渲染解析后主题 | **两端各有一份需同源** | 字段键集（9 色 / 6 透明度 / 4 圆角 / 4 线宽 / 2 字体 / 背景档 / 三张贴图 / 5 分区 / 文案）、位图池上限（单张与总长的**字符**口径）、`structureKey` 的入键字段集。写盘形制必须逐字节可回读，否则「Go 写、下次 Go 读」之外还会让 TS 编辑器草稿比对漂移。 |
| 7 | `ports.ts` | Go 绑端口；`scripts/*` 与 vite 注入读同一枚 | **两端各有一份需同源** | `DEFAULT_PORTS{gateway,devServer}` + `LOOPBACK_HOST` + 两个 URL 拼法。这是「仓内只有一份端口表」这条纪律（DEC-44 / `test/dev-entrypoint.test.mjs` 的「runner 不写死端口」用例）在 Go 化之后**唯一新增的分裂点**，必须进 §6 契约件。 |
| 8 | `common.ts` | Go 需要 `SOURCE_KINDS`(3) / `VIEW_KINDS`(4) / `EMPTY_VALUE_PLACEHOLDER`(`—`) / `LinkState` 四档词表；overlay 需要同一批 | **两端各有一份需同源**（仅枚举集与那枚占位符） | 四族字面进契约件。其余是 TS 类型别名，无对账意义。 |
| 9 | `slots.ts` | overlay 直接读；**Go 只在保留 `layout.slots` 越界校验时才需要**（现盘 `config.ts` 的 `checkSlots` 把覆写合并到 `HUD_SLOTS` 后跑 `safeAreaViolations`） | **取决于 §8 项 6 的拍板** | 若 Go 保留这条校验 ⇒ 槽名集 + 默认几何 + 内容包络推导规则要同源；若裁掉 ⇒ 这是**行为差异**（`config.apply` 的补丁在 TS 侧会被拒、在 Go 侧会被收下），必须在 spec 里显式登记，不得当成「简化」。 |
| 10 | `tokens.ts` | 同上（`safeRect` / 画布 / `SAFE_INSET` 是越界校验的输入）；`npm run gen` 派生 `tokens.css` | **TS 保留**（+ 与项 9 同批拍板） | 颜色/字号/线宽令牌本身与网关无关。 |
| 11 | `css.ts` | overlay 与生成器 | **TS 保留** | 网关不产 CSS。 |
| 12 | `scan-rules.ts` | 只有 `scripts/lint.mjs` / `scripts/lib/scan.mjs` / `test/repo-scan.test.mjs` 读它 | **TS 保留** | 现盘 `apps/gateway/src/redact.ts` 的判定形制是**刻意复刻但不 import**（该文件头注释明写不复用 `/dev`，且全文 `/dev` 只出现在注释里）。Go 侧同理：**复刻判定、不复用规则表**，否则 `dist/` 里会出现规则表字面、破 bundle-purity 的禁集思路。 |
| 13 | `source.ts` | 纯接口 + `SOURCE_IMPLEMENTATIONS`(3) / `SOURCE_KIND_TO_IMPLEMENTATION` 映射；overlay 只取类型 | **Go 拥有**（接口语义）；映射表 **TS 保留** | Go 侧 `RoomEventSource` 等价物见 §3.5。`SOURCE_IMPLEMENTATIONS` 的可枚举性是 REQ-20 的验收口径，TS 那份不能丢。 |
| 14 | `index.ts`（barrel） | overlay 运行期 + 三个脚本 | **TS 保留**，且**不得新增任何再导出** | 约束 A + DEC-35/AC-A-52 的消费面口径。新增 `contract` 客户端代码进根入口＝把它内联进播出面＝bundle-purity 的禁集与字节闸门双红。 |
| 15 | `server.ts`（barrel） | `scripts/generate.mjs`、网关测试、overlay 少量用例 | **TS 保留** | 它 = 根入口 + config + secrets + theme（现盘三条 `export *`）。 |
| 16 | `dev.ts`（barrel） | `scripts/lint.mjs` / `lib/scan.mjs` / `repo-scan` / `bundle-purity` | **TS 保留** | 只 re-export scan-rules（约束 A 点名它必须如此）。 |

### 2.1 归属汇总（impl / switch 两棒按这张表施工）

- **Go 拥有（运行期唯一真相）**：`source.ts` 的适配接口语义；`apps/gateway/src` 全部 16 件的运行期职责（见 §4）。
- **两端各有一份需同源（= §6 契约件必须覆盖的集合）**：`envelope` / `events` / `metrics` / `config` / `secrets` / `theme` / `ports` / `common`（枚举集），条件性加 `slots`（§8 项 6）。
- **TS 保留（Go 侧不得出现等价物，也不得删 TS 那份）**：`scan-rules` / `css` / `tokens`（除项 6 拍板带出的几何）+ 三枚 barrel。

一句话把边界钉住：**迁移的是「谁在服务」，不是「谁在定义」**。定义面留在 TS 且被两条既有闸门钉死（约束 A / C），Go 只是新增第二份运行期实现，两份实现由 §6 的契约件对撞。

---

## 3. 版本化 envelope 契约的逐字段冻结清单

本节全部**逐字**来自本轮对 `packages/shared/src/envelope.ts`、`events.ts`、`metrics.ts`、`config.ts`、`source.ts` 的直读。Go 侧要对齐的是**判定 + 文案 + 顺序**三件事，缺一件都算行为差异。

### 3.1 envelope 字段冻结（v1）

```json
{ "v": 1, "seq": 4172, "ts": 1734000000000, "source": "stub", "type": "event.guard", "payload": {} }
```

| 字段 | TS 现读类型 | 必填 | 允许值 / 约束 | Go 侧对应 |
|---|---|---|---|---|
| `v` | `number` | 形态检查在**最后**（见 §3.2） | 整数且 ∈ `SUPPORTED_ENVELOPE_VERSIONS`；该表现读为 `[ENVELOPE_VERSION]`，`ENVELOPE_VERSION = 1` | `int`；高于表即忽略（REQ-24） |
| `seq` | `number` | 是 | `typeof === "number" && Number.isFinite` | `float64`（JSON 数字），拒绝 NaN/Inf |
| `ts` | `number` | 是 | 同上 | 同上 |
| `source` | `EnvelopeSource = SourceKind \| "gateway"` | 是 | `"stub" \| "open" \| "enhancer" \| "gateway"` | 字符串枚举 |
| `type` | `string` | 是 | 必须 ∈ `WIRE_TYPES`（= `EVENT_TYPES` 11 + `CONTROL_TYPES` 11 = 22） | 字符串 |
| `payload` | `object`（可空对象） | 是 | `!== null && typeof === "object"`（数组在 envelope 层**不被拒**，因为 `Array.isArray` 只在 raw 层判） | `map[string]any` |

字段名集 `ENVELOPE_FIELDS = ["v","seq","ts","source","type","payload"]`（顺序即契约顺序，现盘注释把它当可枚举验收面对待）。

构造与反解（现读 `toEnvelope` / `fromEnvelope`）：`WireMessage` 的 `t` 落到 `type`，其余字段整体落到 `payload`；反解是 `{ t: type, ...payload }`。⇒ **payload 里永不出现 `t` 键**，Go 侧编码也必须遵守，否则回环不一致。

兼容规则（本件把散在注释与 docs/02 §3.1 的口径收拢，Go 侧逐条照抄）：

1. 收到 `v` 高于支持表：**忽略并保持可用**不断连（REQ-24 / DEC-12），计 `unsupported-version` 一类原因。
2. 未知 `type`：**静默忽略 + 状态计数**（REQ-13），不断连、不白屏。
3. 控制类与事件类走**同一根连接、同一层 envelope**（docs/02 §3.1）。
4. `source` **不承载视图归属**（DEC-33）；视图在 `session.hello.view`。
5. `seq` 是**单连接内**单调递增；重连后由 `session.snapshot` 重新对齐（现盘 hub 对每条连接重打 `seq`，见 §4）。
6. `payload` 里的键**只增不改义**；删键或改类型必须抬 `v`。本条是本件为迁移**新增**的兼容规则（现盘只有前 5 条散在注释与 docs/02 §3.1），须随 §5.2 那条新 DEC 一并由用户签核；未签核前 impl 棒按前 5 条实现，第 6 条只作为文档约束存在。

### 3.2 `classifyEnvelope` 的拒绝条件（逐条、含顺序）

**顺序是契约**：畸形判定整体**先于**版本判定，控制类白名单**先于**事件类解析。现盘形制如下（Go 照此顺序实现，否则同一条畸形帧会得出不同 `reason`，§6 的对账用例直接红）：

| 序 | 条件 | `accepted` | `reason` | `detail`（逐字） |
|---|---|---|---|---|
| 1 | `raw` 为 null / 非 object / 数组 | false | `malformed` | `envelope 必须是对象` |
| 2 | `seq` 非有限数 | false | `malformed` | `seq 必须是数字` |
| 3 | `ts` 非有限数 | false | `malformed` | `ts 必须是数字`（第 2/3 条共用同一个 `${field} 必须是数字` 模板，按 `["seq","ts"]` 顺序取第一处命中） |
| 4 | `source` 不在 `SOURCE_KINDS` 且 ≠ `"gateway"` | false | `malformed` | `source 非法` |
| 5 | `type` 非字符串 | false | `malformed` | `type 必须是字符串` |
| 6 | `payload` 为 null 或非 object | false | `malformed` | `payload 必须是对象` |
| 7 | `v` 非整数或不在支持表 | false | `unsupported-version` | `v=<原值字符串形> 不在支持版本 <表内逗号拼接> 内` |
| 8 | `type` ∈ `CONTROL_TYPES` | **true** | — | （控制类整体放行，不再过 payload 结构校验） |
| 9 | `type` ∉ `EVENT_TYPES` | false | `unknown-type` | `未知 type=<type>` |
| 10 | `parseNormalized({t:type,...payload})` 失败 | false | `unknown-type` | `parsed.detail ?? "载荷不符合 <type> 的契约"`（**注意 reason 是 `unknown-type` 而不是 `malformed`**，这是现盘语义） |
| 11 | 其余 | true | — | — |

`IgnoreReason` 全集只有三枚：`unknown-type` / `unsupported-version` / `malformed`。Go 不得新增第四枚（新增即契约变更，要拍板）。

### 3.3 §3.2 归一化事件类型的逐型解析条件（`parseNormalized`，现盘 11 型）

要求带 `actor` 的七型：`event.guard` / `event.follow` / `event.sc` / `pin.ask` / `enter.note` / `chat.raw` / `chat.cmd`。`parseActor` 的拒绝：非对象 → `actor 必须是对象`；`openId` 非非空字符串 → `actor.openId 必填（规范字段）`（`ignored` 码 `bad-actor`）。`uid` 仅在接受有限数时保留，`nickname` / `face` 仅在接受字符串时保留——**多余键整体丢弃**（宽松解析，REQ-35）。

| `t` | 必填字段与拒绝条件（`ignored` 码 / `detail` 逐字） | 可选字段 |
|---|---|---|
| `event.guard` | `tier` 非非空串 → `malformed` / `tier` | `months`（仅有限数？现读为 `typeof === "number"`）、`text`（仅 string） |
| `event.gift` | `giftName` 非非空串 → `malformed` / `giftName`；`coinValue` 或 `count` 非 number → `malformed` / `coinValue/count` | — |
| `event.follow` | 仅需 actor | — |
| `event.sc` | `amount` 非 number 或 `text` 非 string → `malformed` / `amount/text` | — |
| `chat.raw` | `text` 非 string → `malformed` / `text` | `origin`：**只有 `"unofficial"` 保留，其余一律落 `"open"`**（现盘是三元折叠，不是枚举拒绝） |
| `chat.cmd` | `text` 非 string → `malformed` / `text` | — |
| `enter.note` | 仅需 actor | — |
| `metric.like` | `total` 非 number → `malformed` / `total` | — |
| `metric.live` | `state` ∉ {`started`,`ended`} → `malformed` / `state` | — |
| `metric.extended` | `key` ∉ `EXTENDED_METRIC_KEYS`(watched/online/fans) → **`bad-metric-key`** / `extended key <值>`；`value` 非 number → `malformed` / `value` | — |
| `pin.ask` | `refId` 非非空串 或 `text` 非 string → `malformed` / `refId/text` | — |

另有：raw 非对象 → `malformed` / `事件必须是对象`；`t` 非非空串或不在 `EVENT_TYPES` → `unknown-type` / `未知事件类型 <值>`；`default` 分支 → `unknown-type`（无 detail）。`ignored` 码全集四枚：`unknown-type` / `malformed` / `bad-actor` / `bad-metric-key`。

**上屏分档的现盘形制（Go 侧最容易翻错的一处，本件实测）**：运行期的闸门是**许可名单**——`isOverlayEventType(t)` 判的是 `t ∈ OVERLAY_EVENT_TYPES`（4 枚：`event.guard` / `event.gift` / `event.follow` / `pin.ask`）。另一枚 `NON_OVERLAY_EVENT_TYPES` 现读只有 **6** 枚（`chat.raw` / `chat.cmd` / `enter.note` / `metric.like` / `metric.live` / `metric.extended`），且**只被 `packages/shared/test/contract.test.mjs` 用作断言**（逐枚 `assert.equal(isOverlayEventType(t), false)`）。于是 `4 + 6 = 10 ≠ 11`，两表之差是 **`event.sc`**：它既不在许可名单也不在那份断言名单里。当前语义无漏洞（不在许可名单即不上屏），但 **Go 侧必须按许可名单实现，不得把那份 6 项表当成排除名单反向使用**——照抄成禁集会让 `event.sc` 直接进观众可见层事件流，是一次静默的行为变更。本件把这条差异登记为 impl 棒的必查项（若要顺带补全 `event.sc` 的归属，属契约变更，另批拍板）。

指标累加语义（`applyEventToMetrics`，Go 与 TS 必须同判）：`metric.like` **赋值**（不是自增）；`event.guard` / `event.follow` / `event.sc` 自增（当前值非 number 时按 0 起算）；`metric.extended` 仅当 key 是合法 `MetricKey` 才写；`pin.ask` 写 `pinText = text`。两项**不在**共享包里算、由网关侧补：`giftQualifiedCount`（需运行期阈值）与 `liveDuration`（需时钟），见现读 `apps/gateway/src/metrics-view.ts`；达标判定 `coinValue * count >= giftCoin`（`>=`，不是 `>`）。无值一律 `null`，**绝不写 0 占位**（REQ-14，渲染成 `—`）。

### 3.4 §3.3 指标白名单与配置字段表（当前值冻结）

指标白名单：现读 `METRIC_KEYS` 共 **10** 枚、`METRIC_WHITELIST` 十项定义逐字段见 `packages/shared/src/metrics.ts`；`OVERLAY_METRIC_KEYS` 七枚；`ENHANCER_ONLY_KEYS` 三项（watched / online / fans）由 `filter(m => m.enhancerOnly)` 派生，**不是**手写名单——Go 侧同理必须由字段表派生。默认上屏集由 `overlayDefaultMetricKeys()` 派生（现读默认 `pinText.defaultOn === false`，故默认六格，DEC-65）。本件刻意**不复制这十行的内容**：契约件（§6）才是复制品该待的地方，文档里抄一份表就是第三份来源。

配置字段表（本件用一段 Node 程序从 `@soforge/live-layout-shared/server` 的 `OVERLAY_CONFIG_FIELDS` 现导出，共 **27 行 / 9 个顶层键**；Go 的校验器按此逐路径对齐）：

```
room                     | object
room.idRef               | string   [pattern ^[a-z][a-z0-9_-]{0,31}$]
room.codeRef             | string   [pattern ^[a-z][a-z0-9_-]{0,31}$]
source                   | object
source.active            | string   [enum stub|open|enhancer]
source.seed              | integer  [min 0 max 1000000000]
source.enhancer          | object
source.enhancer.enabled  | boolean
source.enhancer.ackRisk  | boolean
thresholds               | object
thresholds.giftCoin      | integer  [min 1 max 10000000]
audio                    | object
audio.volume             | number   [min 0 max 1]
audio.enabled            | boolean
layout                   | object
layout.canvas            | string   [const "1920x1080"]
layout.safeInset         | number   [const 0.05]
layout.slots             | slots    （键取槽名表，值取 x/y/w/h/z 覆写）
feed                     | object
feed.maxItems            | integer  [min 1 max 64]
feed.opsBuffer           | integer  [min 20 max 5000]
filter                   | object
filter.path              | string   [pattern ^[A-Za-z0-9._/-]{1,120}\.txt$]
transport                | object
transport.gateway        | string   [pattern ^ws://127\.0\.0\.1:[0-9]{2,5}$]
transport.devServer      | string   [pattern ^http://127\.0\.0\.1:[0-9]{2,5}$]
theme                    | theme    （委托 validateThemeConfig）
```

`validateOverlayConfig` 的判定次序（Go 必须同序，否则同帧的 issue 集不同）：根非对象 → 单条 `type` 且**立即返回**；否则对 9 个顶层键逐一键做 `missing` 或递归 `walk`；再扫根上多余键给 `unknown-key`（`_readme` / `_doc` 由 `DOC_KEYS` 豁免）；**只要 issue 非空就返回，不做跨字段检查**；最后才跑 `crossFieldIssues`。`IssueCode` 十枚：`missing` / `type` / `const` / `enum` / `min` / `max` / `pattern` / `unknown-key` / `out-of-safe-area` / `conflict`。叶子判定次序（`checkLeaf`）：string 走 `type → const → enum → pattern`；boolean 走 `type → const`；number/integer 走 `type(有限数) → type(整数) → const → min → max`。跨字段唯一一条：`source.active === "enhancer"` 且非（`enabled && ackRisk`）→ `conflict`，path 固定在 `source.enhancer.ackRisk`。

### 3.5 §3.4 数据源适配接口的当前值

现盘 `packages/shared/src/source.ts`：`RoomEventSource` 六件成员（`kind` / `available` / `start(SourceContext)` / `stop()` / `onEvent` / `onStatus` / `snapshot()`，其中后两个返回 `Unsubscribe`），`SourceContext` 五字段（`roomRef` / `codeRef` / `seed` / `enhancer{enabled,ackRisk}` / `now()`）。**`available === false` 是状态不是错误**（REQ-26 / T-3.1）。

本件实测的现盘实现进度（直接决定 Go 的功能面大小，工单没提）：

- `apps/gateway/src` 里对 `OpenPlatformSource` / `UnofficialEnhancer` / `access_key` / `HmacSHA256` / `live-open.biliapi` 的搜索**命中 0 处实现**——官方通道与 enhancer 至今只有 `sources.ts` 的 `placeholderFor(kind)` 占位（`UnavailableSource`，reasonCode 分别是 `source-not-ready` / `source-disabled`）。
- ⇒ **Go 本轮需要复刻的是：桩源 + 两枚占位源 + 源注册表**，不是官方协议栈。迁移窗口成本最低的时机正是现在（M3 的 T-3.2/T-3.3 尚未落码）。是否让 Go 直接实现官方通道，属 §8 项 7 的拍板项。
- 注册表侧现盘有一条**已登记的契约缺口**：`GatewaySource` 在接口上加了 `lastStatus()`；`session.snapshot` 由网关注入三枚扩展键 `config` / `link` / `session`（现读 `hub.ts` 的 `snapshotPayloadFor` 附近），只允许本机层消费（DEC-35 / AC-A-52）。Go 侧要么复刻这三键、要么显式声明裁掉——不得默默不做。

---

## 4. 网关端点与 WS 消息清单（Go 的功能对齐靶）

本节是**验收靶**：switch 之后的 Go 网关必须逐条对得上。符号名即锚点。

### 4.1 HTTP 面（`startGateway` 内的请求处理）

| 路径 | 常量 | 方法 | 行为 |
|---|---|---|---|
| `/ws` | `WS_PATH` | WS 升级 | 见 §4.2；非升级请求不进这里 |
| `/status` | `STATUS_PATH` | `GET` / `HEAD` | JSON `StatusPayload`（见 §4.1.3） |
| `/status/stream` | `STATUS_STREAM_PATH` | `GET` / `HEAD` | SSE，间隔 `Math.max(1000, heartbeatMs)` |
| `/logs/export` | `LOG_EXPORT_PATH` | `GET` / `HEAD` | 已脱敏日志行导出（NDJSON） |
| `/`、`/index.html` | — | `GET` / `HEAD` | 纯文本摘要页 |

- 其他方法 → `405`，原因码 `method-not-allowed`。
- 非环回**对端地址** → `403`，原因码 `loopback-only`，**不回显对端地址**（现读刻意不 echo）。
- 未知路径 → `404`，原因码 `not-found`，响应体带 `known` 列表。
- 升级路径另有独立判定：非环回对端直接写 `HTTP/1.1 403` 裸响应，路径不对写 `HTTP/1.1 404`。
- `served.port` 在 `listen()` 之后按**真实端口**回填，使 Origin 白名单跟着实际端口走。

#### 4.1.3 `StatusPayload` 顶层键（现读 `apps/gateway/src/server.ts` 的类型声明）

`ok: true` / `ts` / `uptimeMs` / `contract{envelopeVersion,note}` / `bind{host,port,wsUrl,statusUrl,loopbackOnly: true,note}` / `source{kind,available,implementation,built,link,metrics}` / `transport{connections,perView,undeclaredBudget,configOrigins,clients}` / `heartbeat{intervalMs,pongTimeoutMs,lastBeatTs,heartbeatsSent,terminatedStale}` / `hub` / `config` / `bootstrap` / `filter` / `rundown{items,rev,savedTs,detail}` / `logs` / `redaction{checked,leaks,note}`。

两条纪律随形状一起搬：**`rundown` 块只有条数与修订号**（正文不进状态端点，REQ-34）；**「在盘但不可用」与「不在盘」在这里同形**（差别只进日志，DEC-42 / AC-A-53）。

### 4.2 WS 面（`/ws`）

- 视图声明：`session.hello` 的 `view` ∈ `VIEW_KINDS`（overlay / ops / preview / editor）；`v` 高于支持表按可容忍处理（现读 `applyHello` 不因此断连）。
- 连接预算：`MAX_CONNECTIONS_PER_VIEW = 1`、`MAX_UNDECLARED_CONNECTIONS = 2`、环形缓冲 `HUB_RING_CAPACITY = 500`。
- 心跳：`DEFAULT_HEARTBEAT_MS = 20_000`、`DEFAULT_PONG_TIMEOUT_MS = 10_000`、`DEFAULT_MAX_PAYLOAD = 256 * 1024`、策略性关闭码 `CLOSE_POLICY = 1008`；关停帧 `1001 "gateway-shutdown"`。
- 陈旧判定（现盘谓词逐字）：`!alive && at - (lastPongTs ?? lastSeenTs) >= pongTimeoutMs`。
- **`seq` 是每条连接重打**，不是全局；全局总线序号另算。Go 侧照此，否则 ops 与 overlay 的去重守卫（DEC-53）会看到乱序。
- 入站分发表（`handleInbound`）：`session.hello` / `config.apply` / `rundown.save` / `filter.append` / `theme.save` / `action.pin`，其余方向不对的走 `wrong-direction` 兜底忽略。
- 出站类型：11 型控制帧 + 11 型事件帧（`CONTROL_TYPES` / `EVENT_TYPES`，见 §3.3）。注意 `config.applied` **不在**名单里——DEC-34 的「双证」回显帧至今未落码（docs/02 §3.1 已明写这是设计意图不是现状）。Go 侧不得顺手补上（那属另一批，见 §8 项 8）。
- **四条写帧的来源门分列**（REQ-47 / DEC-51 第 ④ 项 / DEC-64）：`config.apply` / `rundown.save` / `filter.append` / `theme.save` 按帧种各计一枚计数——`configRejectedOrigin` / `rundownRejectedOrigin` / `filterRejectedOrigin` / `themeRejectedOrigin`；名单未接线时给 `<kind>-origin-unwired` 的 noteError；被拒 origin 入错误面时先 `scrubText` 再 `.slice(0, 80)`。
- `rundown.state` 与主题被拒回执是**单播**（走 `sendDirect`），不广播、不进环形缓冲（DEC-51 ③ / DEC-64）。握手时 ops 视图补发 `rundown.state`，四档视图各补一条 `theme.state`。
- 候选编号的序数在 `chat.cmd` 与 `chat.raw` 之间合并计数（现盘 candidate ordinal 逻辑）；`refId` 形制 `ask-<cmd|raw>-<1..4 位>`（`candidateRefId` / `parseCandidateRefId`）。

### 4.3 环回与 Origin（`loopback.ts`）

- `isLoopbackIpv4`：`^127\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$`；`isLoopbackAddress` 先归一 `v6:` / 方括号 / `::ffff:`；`isLoopbackHost` **拒绝 `localhost`**（只认环回字面量，与 DEC-18 同口径）。
- `isValidBindPort`：1–65535；`evaluateBind` 给出中文拒因；`bindFromGatewayUrl` 解析失败回落到 `{LOOPBACK_HOST, DEFAULT_PORTS.gateway}`。
- 写白名单装配：`CONFIG_WRITE_ORIGINS` 现读**只有一枚静态成员** `devServerUrl()`；全集 = 静态 + `gatewayConfigOrigin(port, host)`（`configWriteOrigins()`）。`gatewayConfigOrigin` 的不变量是**同一地址两种写法产出同一个源**（先剥方括号，带冒号再补回）。
- ⚠ `loopback.ts` 的文件内注释明写清单不全：直播姬内嵌页那个 Origin 尚未实测（承重假设 A-2 / A-12 一族），`file://` 的 `"null"` 形制白名单表达不了；缺 `Origin` 头按放行处理（`configWriteAllowed(null/undefined) === true`，现读该函数第一句就是它）。这三条与下一条同属既有裁决。
- 读侧**不设**来源门（跨源连接声明 `view:"ops"` 仍能收 `rundown.state` / `session.snapshot` / `theme.state`）。这条不对称是**既有裁决的边界**而非待办：README 的安全边界段现读列了三条（① 缺 `Origin` 头放行、② 直播姬内嵌页 Origin 未实测且 `file://` 的 `"null"` 白名单表达不了、③ 来源门槛只覆盖四条写帧），docs/02 §9 的补注与 docs/04 的状态补注同口径登记「四枚写帧」是 2026-12-22 的现盘读数、更早的「三枚」留档不改。⇒ **Go 侧照抄、本批不扩面、也不许自行收紧**（收紧属行为变更，要拍板）。

### 4.4 落盘面（`persist.ts` / `paths.ts` / `runtime-config.ts`）

- 路径（`gatewayPaths()`，无 CLI 开关能改配置目录）：`config/overlay.config.local.json`、`config/secrets.local.json`（文件名由 `SECRETS_FILE_NAME` 提供）、`config/danmaku-filter.local.txt`、`data/rundown.local.json`。`findRepoRoot` 向上最多走 8 级找带 `workspaces` 的 `package.json`，否则退回 `resolve(start, "../../..")`。**Go 侧必须复刻同一条发现规则**（否则 clone 到别的目录深度就读不到配置）。
- 原子写：临时文件 `.<pid>-<seq>.writing.local.<ext>` → rename → 保留 `.local.bak`（`backupPathFor` 幂等：已带后缀不再叠）。拒因码四枚：`dir-unavailable` / `backup-failed` / `write-failed` / `replace-failed`。
- `PERSIST_LIMITS` 现值：`rundownMaxItems 200` / `rundownTextMaxChars 200` / `rundownMaxBytes 64*1024` / `filterLineMaxChars = FILTER_RULE_MAX_CHARS(120)` / `filterFileMaxBytes 256*1024`。
- 清单整表替换 + `rev` 乐观并发；写盘文档键序固定 `{rev, savedTs, items}`；拒因集合含 `items-shape` / `too-many-items` / `item-shape` / `time-format` / `rev-shape` / `rev-conflict` / `doc-too-large`。时间形制 `RUNDOWN_TIME_PATTERN` 在契约层（§3.3），Go 与 ops 输入约束共用同一条。
- 名单追加：`FILTER_LINE_FORBIDDEN = /[\x00-\x08\x0B\x0C\x0E-\x1F]/`；换行符按在盘内容嗅探；拒因含 `line-shape` / `line-empty` / `line-chars` / `line-too-long` / `path-outside` / `read-failed` / `file-too-large`。
- 名单限域（`confineFilterPath`，DEC-42）：**两层各比一条轴、同层两侧同拼法**——词法层比未解析的 lexical 与未解析的 anchor；realpath 层比两侧都已解析的结果。含 `..` 段在任何解析之前即拒；祖先链上溯有 64 跳守卫；拒因 `outside-config-dir` / `no-anchor`；被拒与「文件不存在」共用同一句 detail（**刻意不可区分**）。
- 补丁热改：`LEAF_TARGET` 表把 9 条可热改路径映到扁平字段；`validatePatch` 的 issue 码沿用配置那套（`unknown-key` / `type` / `enum` / `const` / `pattern` / `min` / `max`）；`applyPatch` 只在 `source.active` / `source.seed` / `thresholds.giftCoin` 三者变化时**重启数据源**；默认生效值：`active "stub"`、seed 0、`giftCoin = DEFAULT_GIFT_COIN`、volume 0.4、audio 开、maxItems 8、opsBuffer 200、enhancer 两开关都关。
- `config.apply` **不写盘**（现盘事实，README 同段有载）；只有 `theme.save` 写 `overlay.config.local.json` 的 `theme` 字段并保留其余字段，在盘配置坏时整帧拒（`config-invalid`）。

### 4.5 脱敏与日志（`redact.ts` / `logging.ts`）

- 判定族（`redact.ts` 现读）：键名精确集 `SENSITIVE_EXACT`（含 `code` / `roomid` / `sessdata` / `buvid3` / `bili_jct` 等）、部分匹配 `SENSITIVE_PARTIAL`、掩码值识别 `MASKED_VALUE`、良性数字白名单 `BENIGN_NUMBER_KEYS` + 后缀式、行内赋值 `INLINE_ASSIGNMENT`、Cookie 头 `COOKIE_HEADER`、高熵串 `HIGH_ENTROPY`（≥28 且字母数字混合）、房间号形态 `BARE_DIGITS`（6–10 位纯数字）。`redactRecord` 深度 >6 直接落 `[redacted]`。`LeakKind` 四枚：`secret-key` / `high-entropy` / `room-id-shape` / `cookie-header`。标记字面 `[redacted]`。
- 日志：NDJSON 单行；固定键 `level` / `ts` / `layer` / `msg` + 业务字段**先铺**（字段名撞车时不让调用方覆盖那四个）；`LogLayer` 现读 12 枚（`config` / `bind` / `transport.ws` / `transport.http` / `source.stub` / `hub` / `pin` / `rundown` / `filter` / `theme` / `redact` / `gateway`）；级别 debug10/info20/warn30/error40，默认 `info`；ring 默认 200 条、下限 8；**写进内存之前就已脱敏**；`audit()` 暴露 `checked` / `leaks` / `redactions`（DEC-36 的自证计数）。不接任何远端上报（DEC-26）。
- 顺序纪律：先 scrub 后截断（`.slice(0,80)` 在 `scrubText` 之后），反过来会把密钥截成合法片段而漏检。

### 4.6 CLI 与横幅（`main.ts`，Go 必须逐字对齐的对外面）

- 旗标现读 9 枚：`--host` / `--port` / `--loose-port` / `--heartbeat` / `--seed` / `--source` / `--pace` / `--json` / `--serve`。默认 `strictPort = !--loose-port`。
- 不带 `--serve` 只打印一次状态快照、不绑端、rc=0（DEC-43 之所以把两处入口都补上 `--serve`，就是为了堵这个「假成功」）。
- `--json` 的输出面（`apps/gateway/test/bootstrap.test.mjs` 现读断言）：rc=0、stdout 可 `JSON.parse`、含 `state` ∈ {`ready`,`unconfigured`,`invalid`}、含 `message` 与 `missing` 两键、整份 dump 内不得出现 `access_secret` / `sessdata` / `buvid` 后跟赋值的真值形制；同一用例还锁「入口源码里不得出现 `process.exit(`」——Go 等价物应为「入口不调用 `os.Exit`（除 `main` 返回一次）」，并留一条同款机检。
- 横幅六行含 `ws:` / `status:` / `logs:` / `source:` 四枚键；runner 的照抄区**逐字取**这四行（现读 `scripts/lib/dev.mjs` 的 `parseGatewayBanner`，形制是行首空白 + 键 + 可选冒号 + 非空白值）。`bound.wsUrl` 已含 `/ws` 尾段，**不得再拼**。⇒ Go 侧横幅的键名、缩进、单值、行序都是契约。
- 退出码：0 正常、1 绑定被拒 / 端口忙；永不抛（REQ-27 的不变量：`startGateway` 失败以 `{ok:false, code, reason}` 返回而不是 throw）。SIGINT/SIGTERM 优雅关停并发 `1001`。Windows 上 `killTree` 走 `taskkill /T /F`（**没有**优雅窗口，两边同形，不算差异；POSIX 侧才需要真信号处理）。

### 4.7 桩源确定性（Go parity 最难的一靶）

- 现盘是 **mulberry32 + murmur 式种子混淆**（`apps/gateway/src/rng.ts`：`UINT32_SPAN = 2**32` 刻意写成幂而不是十进制字面量以躲 `room-id-literal`；`hashSeed` 用 `0x9e3779b9` / `0x85ebca6b` / `0xc2b2ae35` 三段混淆；`createRng` 在 state 为 0 时替换成 `0x6d2b79f5`）。
- 时间线（`timeline.ts` 的 `buildStubTimeline`）：17 枚 `StubRole`（现读 `StubRole` 联合成员逐枚数得 17）、`ROLE_ORDER`、循环常量 `CHAT_RAW_STEPS 4` / `CHAT_CMD_STEPS 3` / `ENTER_STEPS 2` / `LIKE_STEPS 3` / `DEGRADED_STEP_MS 1000` / `RECOVERY_GAP_MS 400`、假文案表、`makeActor` 的 openId 形制 `stub-openid-<tag>`（tag 由 `rngTagPair` 产）、`timelineDigest` 的段形制 `<atMs>#<kind>#<role>` 以 `|` 连接。**结构（本件现读，抄形状而不是抄数）**：函数体自带 `/* 1) … */` 到 `/* 11) … */` 的 11 段编号注释；`push` 辅助有 14 处调用点，其中 13 处给字面角色名、1 处是 `push(role, …)` 随第 4 段的边界值礼物（阈值 −1 / 阈值 / 阈值+1 → `gift-under` / `gift-at` / `gift-over`）展开；`extended` 那一段按 `EXTENDED_KEYS` 展开；第 8、9 段是两枚直推的 `kind:"status"` 步（`reasonCode` 字面 `stub-link-drop` / `stub-link-restored`），窗口长度是 `rngInt(rng, 4, 9) * DEGRADED_STEP_MS`——**变的是时刻不是步数**。⇒ impl 棒不要抄「多少步」，要复刻的是段序 + 每段的角色 + 那两枚 status reasonCode，验收以同一 seed 下的 `timelineDigest` 串比对（§6.2 的 `stub` 块）。
- **要求**：Go 侧逐位对齐 32 位无符号溢出语义（JS 的 `Math.imul` / `>>> 0` vs Go 的 `uint32`），且用同一枚 `seed → timelineDigest` 表作为对账夹具（§6）。同一时间线要同时喂 ops 与 overlay（REQ-25）。做不到逐位一致的话，**退而求其次的做法是把 digest 变成契约件的一部分**，让「不一致」当场响，而不是留一句「大致相同」。
- 调度器侧现盘有 `ManualScheduler`（`advance` / `runAll` / `runUntil`）作为确定性入口——Go 侧必须提供等价的可控时钟注入点，否则这条 parity 无法被测试。

---

## 5. 入口切换的改动面（给 switch 棒，逐文件逐处）

先给一句总账：**「切换入口」在现盘不是一个点，是 6 个脚本文件 + 4 处文档面 + 12 个测试文件（共 187 条直接依赖网关产物的用例）**。下面逐项列，并给出建议处置：`改` / `撤` / `留` / `新增`。

### 5.1 命令面（`package.json`）

| 位置 | 现值（本件现读） | 处置 |
|---|---|---|
| 根 `scripts.build` | `npm run build:shared && npm run build:gateway && npm run build:overlay` | **改**：`build:gateway` 改成 Go 构建（或新增 `build:gateway:go` 并让 `build:gateway` 指向它）。**顺序不变**，否则 `test/bundle-purity.test.mjs` 的 `ensureFreshBuild()`（拿 shared 产物与手写面比 mtime）可能被重排打到 |
| 根 `scripts["build:gateway"]` | `npm run build --workspace @soforge/live-layout-gateway` | **改**为 Go 构建命令（如 `node scripts/build-go.mjs`，见 §5.3 末条）——直接把 `go build` 写进 npm script 会把 `GOOS/GOARCH` 与 `-o` 落点变成第二份真相 |
| 根 `scripts.typecheck` | 四段串，含 `typecheck:gateway` | **改**：摘掉 `typecheck:gateway`（Go 无此步），并把 `go vet ./...` 接进 `typecheck` 链或 `build` 链（二选一，**必须与 §5.2 的 README 门禁表同步**，否则门禁表说的七道/六道与脚本不一致） |
| 根 `scripts["typecheck:gateway"]` | `npm run typecheck --workspace @soforge/live-layout-gateway` | **撤**（或改指 `go vet`） |
| 根 `scripts["start:gateway"]`（现读第 **34** 行） | `node dist/gateway/main.js --serve` | **改**为直接执行 Go 产物；`--serve` 必须保留（DEC-43 的语义：不带就是假成功） |
| 根 `scripts.test` / `test:only` | 四个 glob：`packages/shared/test/*.test.mjs`、`apps/gateway/test/*.test.mjs`、`apps/overlay/test/*.test.mjs`、`test/*.test.mjs` | **改**：`apps/gateway/test/*.test.mjs` 这一 glob 要么整条摘掉、要么换目录；`test/*.test.mjs` 是通配，摘文件即可（不能改成枚举，否则新增测试无人加）。`npm test` 里要不要串 `go test`：见 §6.4 |
| 根 `scripts.gen` / `gen:check` | `node scripts/generate.mjs [--check]` | **留**，但 §6 会往里加一条产物 |
| 根 `scripts.lint` / `lint:format` / `lint:repo` / `format` | prettier + `node scripts/lint.mjs` | **留**；`.go` 是否进扫描面属 §5.5 与 §8 项 5 |
| `apps/gateway/package.json` 的 `scripts` | `build: tsc -p tsconfig.json` / `typecheck: tsc -p tsconfig.json --noEmit` / `start: node ../../dist/gateway/main.js --serve` | **留或撤**取决于 §8 项 2。注意 `name` 值仍被根 `build:gateway`/`typecheck:gateway` 当**工作区选择器**用（DEC-41 已点名这两处不参与模块解析），一旦脚本撤掉，`scripts/doctor.mjs` 的工作区映射表要同步（见下） |

### 5.2 文档面（README 与四份 docs，switch 棒必改）

- **`README.md`**（工单未列，但现读有 4 处 `dist/gateway` / `main.js` 引用）：端点段、「`node dist/gateway/main.js` 不带 `--serve` 只打印一次状态」那句、脚本表里的 `npm run build` 与 `npm run start:gateway` 两行、门禁六道表的「构建」与「自动化」两行判据文字。
- **`docs/02-技术方案.md` §2 进程与模块划分**：那张表把 `apps/gateway` 写成「本机 Node 服务」，且同表 `packages/shared` 行写「TS 包」；本批要改成「本机 Go 服务（单一可执行文件）」并把 shared 的角色补一句「定义面（TS）+ 运行期两份实现之一」。**§10** 的口径句同步。
- **`docs/04-验收清单.md`**：P-1 / AC-A-01 / AC-A-02（干净克隆两条命令起起来——现在隐含要求 Go 工具链在场）/ AC-A-55 / AC-A-56 各条按新落点与 `start:gateway` 语义改写。
- **`docs/03-任务分解.md`**：新增迁移批次条目（编号现算，本件不给号）；`T-4.4` 的 runner 描述、`T-4.2` 的产物纯净性描述要点名「Go 产物不在扫描面」。
- 新增一条 DEC（号需写时现算）：把「网关由 TS 换 Go、一次性替换入口、TS 那份退出运行期真相」写成决策件，含被拒路线与本件 §8 的拍板结果。

### 5.3 runner 与生命周期（`scripts/`）

| 文件 | 改动位（按符号） | 要点 |
|---|---|---|
| `scripts/dev.mjs` | `GATEWAY_ENTRY` 常量；`spawnProc("gateway", …)` | 现读 `GATEWAY_ENTRY = join(ROOT, "dist", "gateway", "main.js")` —— **路径是按段拼的**，全文没有 `dist/gateway` 这个连续字面串。⇒ 用它做 grep 会漏。现在 spawn 的是 `process.execPath` + **JS 路径**；Go 化后要变成「直接执行可执行文件」，argv 与指纹语义都跟着变。`ensureGatewayEntry()` 目前缺产物就跑一次 `npm run build` 再复查同一枚路径——复查对象要换成 Go 产物名。横幅等待 `GATEWAY_WAIT_MS`（现读 20000）对 Go 冷启动是过宽，但**缩短它没有收益、只有新的偶发红**，建议不动。`recordState()` / `shutdown()` 的记账结构里 `kind:"gateway"` 不变 |
| `scripts/lib/dev.mjs` | `pidFingerprint(kind)`；`gatewayServeArgs`；`parseGatewayBanner`；`splitArgs` 的两条报错文案；`devStatePath` | **最阴的一处**：`pidFingerprint("gateway")` 现返回字面 `"dist/gateway/main.js"`，`scripts/stop.mjs` 靠它与 `Win32_Process.CommandLine` 比对**才肯动手**。改了入口路径没改指纹，`npm run stop` 会**拒绝杀自己的进程**并只剩「账本外进程一律不动手」的沉默。`splitArgs` 的拒参文案里还有一句散文直接写着 `node dist/gateway/main.js --serve --host <地址>`——那是**第二处**指向 JS 入口的地方，改漏就是给人抄错的指令。`gatewayServeArgs` 产出的旗标集必须与 §4.6 的 Go 旗标逐一对应 |
| `scripts/stop.mjs` | 账本读取 → 指纹复核 → `killTree` → `waitPortsFree` | 逻辑不改；它吃的指纹来自 `lib/dev.mjs`，所以修在上表那一行。rc 语义不变（只有端口复测算释放证据） |
| `scripts/lib/proc.mjs` | 无改动 | 现读它对进程形态无 JS 假设：`processCommand` 读命令行、`killTree` 用 `taskkill /T /F`。Go 单进程无子树，`/T` 无害 |
| `scripts/doctor.mjs` | `FALLBACK.ports`；`checkTooling` 表；`expected` 工作区名→目录映射；`checkDistWritable` 的 `outs` 清单与三份代表文件 | 四处都要点名：① `FALLBACK` 里**已经**写死 `{gateway:5310, devServer:5173}` 当 shared 未构建时的兜底——Go 里再写一份端口就是第三份，必须靠 §6 契约件钉；② `checkTooling` 现列 typescript / prettier / vite，Go 工具链要不要进来属 §8 项 4；③ `expected` 表含 `@soforge/live-layout-gateway → apps/gateway`，若 `apps/gateway` 被撤，这一项会让 doctor **FAIL**（不是 INFO）；④ `checkDistWritable` 的 `outs` 含 `dist/gateway`（Go 产物仍在那儿，可不改），但存在性探针列的是 `dist/gateway/main.js`（**必须改**，且它只是 INFO、永不 FAIL，属「改了也看不见」的那类——红证要另找） |
| `scripts/generate.mjs` | `ARTIFACTS` 表 + `check()` + 底部直接执行守卫 | §6 的契约件要作为**第四条产物**进这张表。注意产物落点必须**在跟踪路径**上（DEC-43 的教训 + 本仓已踩过的 gitignore 目录坑：runner 落在忽略目录＝交付一份 clone 不到的验收件） |
| `scripts/lint.mjs` + `scripts/lib/repo.mjs` | `TEXT_EXT` 集合 | 现读 `TEXT_EXT` 含 `.ts/.tsx/.js/.mjs/.cjs/.json/.jsonc/.md/.css/.html/.txt/.yaml/.yml`，**不含 `.go`**；`.gitattributes` 也**没有** `*.exe binary` 规则。⇒ 默认情况下 Go 源码**完全不在 `npm run lint:repo` 的扫描面**，三族敏感形态（`room-id-literal` / `secret-shaped-literal` / `high-entropy-token`）对 Go 代码零覆盖。要不要补，属 §8 项 5（补了要连带预期：Go 测试夹具里的假房间号会被 `room-id-literal` 咬） |
| `scripts/clean.mjs` | targets | 若 Go 产物按 §1.3 落 `dist/gateway/`，**无需改**；落别处必须加一条 |

### 5.4 测试面（12 个文件、本件现读 187 条用例直接依赖网关产物）

| 文件 | 现读用例数 | 为什么红 | 建议处置 |
|---|---|---|---|
| `test/gateway-config.test.mjs` | 6 | 顶层 `import … from "../dist/gateway/index.js"` | **撤**（转 Go）或改指契约件；见下「共同说明」 |
| `test/gateway-filter.test.mjs` | 12 | 同上（另含一枚 `spawnSync(node, ["--input-type","module","-e",…])` 子臂） | 同上 |
| `test/gateway-hub.test.mjs` | 11 | 同上 | 同上 |
| `test/gateway-loopback.test.mjs` | 9 | 同上 | 同上 |
| `test/gateway-redact.test.mjs` | 7 | 同上 | 同上 |
| `test/gateway-rundown.test.mjs` | 19 | 同上 | 同上 |
| `test/gateway-server.test.mjs` | 14 | 同上，且**额外** `import { serveBanner } from "../dist/gateway/main.js"` | 同上；`serveBanner` 的六行形制必须在 §6 契约件里留档，否则横幅这条外显面失去唯一测点 |
| `test/gateway-theme.test.mjs` | 15 | 同上 | 同上 |
| `apps/gateway/test/bootstrap.test.mjs` | 14 | 顶层 import `../../../dist/gateway/index.js` + 动态 import `paths.js` + 真起进程跑 `main.js --json` | **转**：CLI/横幅/退出码三件事的等价用例最省事的写法是由 `go test` 承担；Node 侧只留「runner 起得来的进程能被 stop 收干净」这一类跨语言面 |
| `apps/gateway/test/persist.test.mjs` | 33 | 顶层 import `dist/gateway/index.js`（含一枚 `git check-ignore` 断言，与网关无关） | **转**（`go test ./internal/persist`），并把那枚 `check-ignore` 断言留在 Node 侧 |
| `apps/gateway/test/stub-source.test.mjs` | 23 | 同上 | **转**，digest 对账进契约件（§6.2） |
| `apps/overlay/test/ops-rundown.test.mjs` | 24 | **工单漏了这件**：现读它先 `const GATEWAY_DIST = join(REPO_ROOT, "dist", "gateway", "index.js")`，再在模块作用域 `await import(pathToFileURL(GATEWAY_DIST).href)` 取 `saveRundown` / `readRundownDoc`，并紧跟一句 `assert.ok(existsSync(GATEWAY_DIST) && …, "dist/gateway/index.js 缺失或不带 rundown 写盘原语：先跑 npm run build")` | **改**判据来源：要么把「ops 落盘判据」换成对 §6 契约件的断言，要么让它改吃 Go 产物的一条 CLI 行为。注意它在 `apps/overlay/test/*.test.mjs` glob 里，**不在**任何「网关测试」目录里——按目录摘除会漏 |
| `test/dev-entrypoint.test.mjs` | 13 | 现读该件有一枚**字面钉指纹**的断言：`assert.equal(gw, "dist/gateway/main.js", "网关指纹形制变了——账本与复核会各按一份")`；另有两条实跑臂真起 `scripts/dev.mjs` / `scripts/stop.mjs` | **改**（不是撤）：这条红是**设计好的绊线**，切 Go 时必须同步翻正它，而不是删掉。同时检查它的「runner 不写死端口」用例——那份被扫文件清单是**硬编码数组**（`scripts/dev.mjs` / `scripts/stop.mjs` / `scripts/lib/dev.mjs` / `scripts/lib/proc.mjs`），新增的 Go 构建脚本不在其中＝**盲区**，要么并入清单，要么在 §6 里为它立一条独立对账（并入时注意：该用例自带一条「谓词失效：写死端口也不会红」的反空臂，改清单要连着看那条是否还咬得住） |
| `test/build-outdir.test.mjs` | 3 | `APPS` 表第二项 `config: "apps/gateway/tsconfig.json"`，且 `outDirValue()` 断「恰有一条」 | **改**判据形制。注意：**不会静默绿**——文件不存在时 `readFileSync` 抛错、用例红（这正是它比 `checkDistWritable` 强的地方）。选项：保留 `apps/gateway/tsconfig.json` 只为过这道闸（假话，不采）／把该项换成「Go 的 `-o` 落点声明在 `scripts/build-go.mjs` 里且形如 `<repo>/dist/gateway/<name>`」（推荐，谓词同轴）／整项撤掉并登记覆盖收缩 |
| `test/repo-scan.test.mjs` | 25 | 只把 `dist/gateway/main.js` 当作 `isBuildOutput` 的**输入字符串**（不是真文件） | **留**。但若 §5.3 改了 `TEXT_EXT`（纳入 `.go`），本件的「扫描面非空 / 排除为真」两条要重取读数 |
| `test/room-refs.test.mjs` | 10 | 只吃 `/dev` + `/server` 与两份示例件 | **留** |
| `test/bundle-purity.test.mjs` | 12 | 只走 `dist/overlay` 与 `packages/shared/dist` | **留**（它是「别把这件事搞到播出面上」的守卫，见 §7） |
| `test/overlay-dist.test.mjs` | 6 | 只走 `dist/overlay` | **留** |

**共同说明（这一条决定本批是否可逐字撤销）**：一旦 `npm run build` 不再产出 `dist/gateway/index.js`，上表前 12 行会在**模块解析阶段**就失败（不是断言失败），`node --test` 直接把整件记为 fail。所以「切入口」与「处置那 12 个文件」**必须同批**，否则 `npm test` 红 187 条、六道门里「自动化」那一道开局即崩，switch 棒将无法区分「迁移造成的预期红」与「我写坏的意外红」。

**取数口径（照此复算，别换成另一把尺）**：用例数 = 每文件按行首锚定的 `test(` / `it(` 计数（本件对全仓 32 个测试文件跑此口径得 469，与 README 当前声称的总数吻合，说明这把尺就是仓内既有口径）。找「谁消费网关产物」不能只 grep `dist/gateway`：现读 `scripts/dev.mjs` 与 `apps/overlay/test/ops-rundown.test.mjs` 都把路径**按段拼接**（`join(…, "dist", "gateway", …)`），全文没有那个连续字面串。⇒ 复核顺序应是：先按 `readdirSync` 枚举产物目录、再 grep `"gateway"` 段名与 `dist/gateway` 两种形制，最后用 `npm run clean` 后跑 `npm test` 看谁开局红。

**建议的处置姿势（写死，供 switch 棒照做）**：本批**不物理删除** `apps/gateway/**` 与那 12 个 `.test.mjs`，只做两件事——① 从命令链（`build:gateway` / `typecheck:gateway` / `start:gateway` / `test` 的 glob）里摘出；② 在 `docs/02` 新增的那条 DEC 里写明「TS 网关与 TS 网关用例自本批起不再是运行期真相，保留一个评审周期，按 §8 项 2 的拍板决定下一批是否删」。这样撤销 = 还原 `package.json` 的三行脚本与一个 glob，**逐字可回退**，符合本仓 append-only、不改写历史的纪律。

### 5.5 建议新增的文件（impl 棒的全部新增面）

```
go.mod                          # 模块路径见 §1.1；Go 版本取本机可读的下限
cmd/lh-gateway/main.go
internal/<十个包>/…              # §1.2 清单
scripts/build-go.mjs            # 唯一持有 -o 落点与产物名的地方（对齐 DEC-43 的「声明位置」判据）
contract/gateway-v1.json        # §6 的契约件（生成物，落跟踪路径）
test/contract-pack.test.mjs     # Node 侧对账 + 反空断言（§6.3）
```

`.gitignore` **不需要**新增（`dist/` 已覆盖产物）。`docs/` 已整体在 `.prettierignore` 内，本件不受格式闸门影响；但 `contract/gateway-v1.json` **不在**忽略面内 ⇒ 它必须按 prettier 的 JSON 形制产出（2 空格缩进、LF、文件尾换行），否则 `lint:format` 红——写进 impl 棒的验收口径。

---

## 6. 契约单一来源闸门设计与红证方案

### 6.1 单一来源是什么（现盘已有机制，不要另起一套）

现读事实：`scripts/generate.mjs` 的 `ARTIFACTS` 表已有 **3 条**派生产物（`apps/overlay/src/tokens/tokens.css`、`config/overlay.config.example.json`、`config/secrets.example.json`），全部从 `@soforge/live-layout-shared/server` 派生；`npm run gen` 写、`npm run gen:check` 用**字节相等**比对漂移、漂移即 rc 1。这就是 DEC-79 一脉的既有接线点。

- **单一来源**：`packages/shared/src`（TS 定义面，受 §2 约束 A 保护、不可删）。
- **生成物**：新增第 **4** 条产物 `contract/gateway-v1.json`（名字建议，落跟踪路径、根级新目录）。
- **Runner**：`scripts/generate.mjs` 的 `ARTIFACTS` 表新增一项 ⇒ **自动**被 `npm run gen` / `npm run gen:check` 带进六道门的「派生一致」那道。**不要**新开第七道门（新开就要同时改 README 门禁表、docs/04 的 P 组、以及所有「六道门」措辞的面，成片且易漏）。

### 6.2 契约件内容清单（每族都要给出可判的形状）

| 块 | 内容 | 来自本件哪一节 |
|---|---|---|
| `envelope` | 版本常量、支持版本表、字段名有序表、§3.2 全表（条件 + reason + **逐字 detail 模板**）、判定次序本身 | §3.1 / §3.2 |
| `events` | 11 型事件与 11 型控制帧的名单、上屏许可名单 4 枚 + 那枚 6 项断言名单（**两者之和不等于 11，缺 `event.sc`**，见 §3.3 末）、§3.3 每型每条件（含 `ignored` 码与 detail 串）、`RUNDOWN_TIME_PATTERN` 源码串、`DEFAULT_GIFT_COIN`、`>=` 语义、指标累加映射 | §3.3 |
| `metrics` | 十项定义的全字段 + 由字段派生的三枚集合（`ENHANCER_ONLY_KEYS` / `OVERLAY_METRIC_KEYS` / 默认上屏序）——**派生关系也要写进去**（写明「由 layer/defaultOn/enhancerOnly 过滤得到」，防 Go 手抄结果表） | §3.4 |
| `configFields` | §3.4 那 27 行逐路径约束（含 example / const / enum / min / max / pattern / patternHint）、10 枚 `IssueCode`、`DOC_KEYS`、`checkLeaf` 与 `validateOverlayConfig` 的判定次序、唯一那条跨字段冲突 | §3.4 |
| `ports` | `DEFAULT_PORTS{gateway,devServer}`、`LOOPBACK_HOST`、两个 URL 拼法模板 | §2 项 7 |
| `transport` | 四枚 HTTP 路径常量、`405/403/404` 三个原因码、`StatusPayload` 顶层键序、心跳/载荷/关闭码/环容量/连接预算五枚常量、`Origin` 门三枚规则（缺头放行、清单不全、只覆盖四条写帧） | §4.1 / §4.2 / §4.3 |
| `persist` | `PERSIST_LIMITS` 五值、临时文件与备份命名模板、全部拒因码集合、名单行禁字符类、限域两层算法的**拒因**与「不可区分」要求 | §4.4 |
| `redact` | 标记字面、键名集、四枚 `LeakKind`、阈值数（28 位高熵、6–10 位房间号形态）、scrub→truncate 次序与截断宽度 80 | §4.5 |
| `cli` | 9 枚旗标、横幅四键与行序、`--json` 输出键集与 `state` 三值、退出码语义、「入口不调用退出」这条锁 | §4.6 |
| `stub` | 若干枚 `seed → timelineDigest` 对照条目（建议覆盖 seed 0 与两枚非零值）、`makeActor` 的 openId 形制模板、`candidateRefId` 形制模板 | §4.7 |

**夹具卫生（不写进契约件就会红给自己看）**：`contract/` 会被 `scopesOf` 判成 `source` 档，于是 `room-id-literal`（6–10 位裸数字）、`high-entropy-token`（≥28 的字母数字混合串）、`secret-shaped-literal` 三族**都会扫它**。⇒ 契约件里的示例值必须避开 6–10 位纯数字（时间戳用 13 位毫秒或写成语义占位）、不得含长 base64 形串、不得含密钥赋值形制。这条约束本身是好事：它逼 Go/TS 两边的夹具都用占位形制（与 DEC-39「跨系统种子 SQL 卫生」同源）。

### 6.3 两份实现对账的接线形状

- **TS 侧**：新增 `test/contract-pack.test.mjs`（落跟踪路径、被 `test/*.test.mjs` glob 自动收）断言三件事：① 契约件存在、可解析、每块的条目数 **≥ 下限**（不是「等于本批快照数」——那是会随轮次腐烂的计数）；② TS 现盘跑这些条件得出的结果与件内记录**逐条相等**；③ 反空断言：往件里注一枚不存在的条件，用例必须红（照 `bundle-purity` 与 `build-outdir` 已有的「尺子是准的」用例写法）。
- **Go 侧**：`go:embed contract/gateway-v1.json`（或 `go:generate` 生成表），`go test ./internal/contract/…` 用同一份 oracle 断 Go 行为。
- 关键点：**oracle 是文件，不是任何一方的实现**。两边任一漂移，各自那一侧红；两边同时漂到同一个错值，则 `gen:check` 红（产物与 TS 现盘不一致）。这三条臂里至少要有两条能独立咬住——只有一条时，那条闸门的 runner 一旦没接线就全瞎（本仓已踩过的「新闸门必须接线」坑）。

### 6.4 门禁接线（含 `go` 三条命令）

建议形制（switch 棒落地，二选一并在 DEC 里点名选了哪个）：

- **甲（推荐）**：`npm run build` 里 `build:gateway` = Go 构建；`typecheck` 链或 `build` 链承担 `go vet`；新增 `test:go` = `go test ./...`，并让 `npm test` 的前置从 `npm run build` 变成 `npm run build && npm run test:go`。收益：六道门**表不变**，「构建」与「自动化」两行判据文字各补一句；CI/评审只需继续跑 `npm test` 就覆盖 Go。代价：无 Go 工具链的机器上 `npm test` 从「构建失败」变成「一条可读的缺工具链错误」——`scripts/build-go.mjs` 必须在缺 `go` 时给出下一步动作（照 `scripts/dev.mjs` 里 `loadShared()` 失败时那句「下一步：npm run build」的写法）。
- **乙**：只把三条 `go` 命令写进文档与 `npm run doctor`，不进 `npm test`。**不采**：那等于交付一道「绿 run 只证明当时的步骤表」的门。

### 6.5 注入红证方案（本节的可执行部分）

要求：**恰 1 红、真的抵达那一层、注前取基线、逐字节还原**。现盘已有的三条陷阱都要绕开（本仓踩过：恒真注入＝无操作；产物锁按源码搜必 0；runner 落在 gitignore 目录＝clone 里不存在）。

- **臂 1（推荐主臂）**：改 `packages/shared/src/metrics.ts` 里 `pinText` 那一项的 `defaultOn: false` → `true`。
  - 预期：`npm run gen:check` **恰 1 红**（契约件里 `metrics.entries.pinText.defaultOn` 与现盘不符）；`test/contract-pack.test.mjs` **恰 1 红**；其余全绿（因为改的是 `layer === "overlay"` 但 `defaultOn` 翻转，overlay 的默认六格集确实变了—— ⇒ 必须**先验证**这条会不会连带 `bundle-purity` 的 AC-A-10 类断言红。**这一步本件没有实跑**（禁跑门禁），留给 impl/switch 现场做，并在此登记为**待验前提**：若连带红，换臂 2）。
  - 正因这条不确定，臂 2 是更干净的默认选择。
- **臂 2（默认主臂）**：改 `packages/shared/src/envelope.ts` 里第 1 条 detail 文案 `envelope 必须是对象` → 加一个字符（如 `envelope 必须是对象。`）。
  - 预期：只有吃文案的 `gen:check` 与 `contract-pack` 红（各恰 1），运行期行为不变（文案不参与判定），因此不会牵连 overlay / 播出面 / 其他用例——**这才是「恰 1 红且抵达该层」的形制**。
  - 对照臂（必须同时留档）：还原后 `gen:check` 复绿、且**同一注入**在旧的三道产物（tokens.css / 两份 example json）上不产生红——证明新那块产物不是靠「改了就全红」蒙过检查。
- **基线与还原**：注前先 `cp` 一份到系统临时目录并记 `sha256`（现盘纪律：`git checkout --` 会抹掉不可再生的未提交 hunk）；还原后断逐字节全等，而不是只断「测试绿」。
- **不要做的注入**：改 `DEFAULT_PORTS.gateway`（会同时红端口表、runner 用例、注入位、Origin 白名单一族——红数无法归因）；改 `ENVELOPE_VERSION` 到 2（会让 overlay 与 ops 的兼容用例成片红）。

---

## 7. 播出面不受影响的论证（以及怎么现场量，别背数）

### 7.1 论证

1. **预算的定义面没被触碰**：上限常量与分组判据都在 `test/bundle-purity.test.mjs`（现读 `ON_AIR_LIMIT = 40960` / `PROBE_LIMIT = 4096`；上限值是 DEC-52 的用户裁决，**代码侧不许改**）。分组按「产物引用图」算：`index.html` 引用的 JS chunk = 播出面，其余入口各归其组，且有 `orphan` 为空、组间不相交两条口径锁。
2. **播出面内容的唯一来源是 `apps/overlay/src/**` + `packages/shared/src` 经根入口 / `/theme` 的导出面**。本批三条不变量成立即不受影响：① 不动 `apps/overlay/**` 任何源文件；② 不给 `packages/shared/src/index.ts` 加任何新再导出（§2 约束 A + 播出面禁集双重锁）；③ 不改 `apps/overlay/vite.config.ts` 的 `input` 表与 `outDir`。
3. **网关产物与播出面物理隔离**：Go 二进制落 `dist/gateway/`（§1.3），`bundle-purity` 只 `readdir` `dist/overlay`，二者唯一的公共面是「同一枚根 `dist`」——那也只是 `emptyOutDir` 的互删风险（DEC-41 已用 `test/build-outdir.test.mjs` 的形制机检挡住清空**之前**那一腿，端到端那一腿仍是登记欠账）。
4. **一个真实的间接风险**：`npm test` 自带 `npm run build`，而 `ensureFreshBuild()` 拿产物 mtime 与手写面比。把 `go build` 插进 `build:gateway` 会改变 `dist/gateway/*` 的时间戳，但**不改变** `apps/overlay/src/**` 与 `packages/shared/src/**` 的 mtime ⇒ 不触发判过期。反例（要避开）：若让 Go 构建顺带改写 `packages/shared/src` 下任何文件（例如把契约件生成到源码目录里），下一轮纯净性会判产物过期并自己重跑 vite 构建——多花一次构建是小，「谁改写了源码目录」是大。

### 7.2 给 switch / accept 棒的现场量法（写判据，不写数）

- **绿判据（首选，最省）**：`node --test --test-name-pattern '尺寸闸门（播出面）' "test/bundle-purity.test.mjs"` rc=0 ⇒ 未越上限。同族再跑 `'分组口径'` 一条 ⇒ 证明分组没退化成空断言。**注意**：本仓 `node --test <目录>` 是假失败形制，必须带引号 glob 或指到文件。
- **数值口径（要报数时）**：先 `npm run build`，再按「`dist/overlay/index.html` 引用的 `/assets/*.js` 集合逐件求字节」现读（与 `bundle-purity` 同口径，**不是** `assets` 全量求和）。报告必须同时给：五（或当时实际）枚 chunk 的文件名与字节、合计、与上限的差、以及**产物时间戳**（DEC-40 的纪律：字节数与构建时间戳同写）。
- **本件现读值（仅作本轮快照，引用前重算）**：产物 mtime `2026-12-23T07:32:17.247Z`；`index 878` + `metrics 8914` + `client 8152` + `geometry 1168` + `letterbox 21779` = **40891 字节**，上限 40960，余量 **69**（0.17%）。同目录 `assets/*.js` 实有 9 件、合计 128294 字节——两把尺差 3 倍，这正是「必须按引用图分组、不能全量求和」的量级说明。同文件注释里最新一条是 DEC-77 轮的 40876 / 余量 84 —— 差 15 字节全在 `letterbox` chunk，即**注释落后于盘**。⇒ 任何引用「余量」的文档句子都必须现读，不得抄注释。
- **不受影响的连带面（每条都是一个独立读数，别互相顶替）**：探针组 `< 4096`；ops / preview / editor 三组只记录不设限（DEC-48）；`dist/overlay` 产物 CSS 件数与 `color-mix` 0 处那条（DEC-68）；禁 token 三族按值形制扫描零命中 + 覆盖面下限（AC-A-25 的等价面）。

---

## 8. 需要用户拍板的遗留项

按「返工成本」排序；每项给推荐与影响面。**未拍板前，impl 棒只建骨架、不写运行期逻辑**（因为项 1/2/6 会决定包结构与依赖表）。

| # | 决策 | 推荐 | 不选另一侧的代价 / 影响面 |
|---|---|---|---|
| 1 | Go 模块路径 | `github.com/iMocking/live-layout-plugins`（与远端逐字一致，含大小写） | 选 (b) 组织名 → 模块路径与现实不符；选 (c) 自域 → 需要 import path 元页面。影响面：`go.mod` 首行 + 每条 import 前缀（机械、成片） |
| 2 | TS 网关（`apps/gateway/src` 16 件 + `apps/gateway/test` 3 件）物理去留 | **本批只从命令链摘出、源码与用例留盘**，下一批按 `go test` 覆盖度再决定删 | 立刻删 → `test/build-outdir.test.mjs`（`APPS` 第二项按 `apps/gateway/tsconfig.json` 取 `outDir`）、`scripts/doctor.mjs` 的工作区映射（`@soforge/live-layout-gateway → apps/gateway` 是 FAIL 级）、`apps/overlay/test/ops-rundown.test.mjs` 三处同时红，且丢掉 187 条 parity oracle；永远留 → 「谁还在维护第二份」的腐化面（现盘已有此风险：注释里的行锚已漂移，见附录 A.2） |
| 3 | Go 二进制入库还是构建产物 | **构建产物**（落 `dist/gateway/`，沿用现忽略面） | 入库需：`.gitattributes` 现读**无** `*.exe binary` 规则要补、跨平台要么提交多平台产物要么只提交 Windows（`AC-A-02` 的「干净克隆两条命令起起来」语义随之改变）、`isBuildOutput` 的排除面与实际目录要对齐 |
| 4 | Go 工具链要不要进 `npm run doctor` | **要**，进 `checkTooling`（present/absent + 一句「装 Go」的下一步） | 不进：无 Go 的机器上失败点是 `npm run build` 里一句生硬的 `go: command not found`，与本仓「FAIL 必带下一步动作」的既有口径不一致（`AC-A-02` 的「两条命令」承诺随之打折） |
| 5 | `.go` / `go.mod` / `go.sum` 要不要进 `scripts/lib/repo.mjs` 的 `TEXT_EXT` | **要进**，并把三族敏感规则的预期命中写进 Go 测试夹具纪律 | 不进：Go 代码成为文本扫描面**整块**盲区（现读事实即如此），「仓内不出现真房间号 / 凭据形态」这条 REQ-1 / REQ-21 的不变量从此只管一半。要的是诚实登记，不是默认沉默 |
| 6 | Go 侧是否保留 `layout.slots` 的越界校验（要就得同源搬槽名表 + 几何推导） | **保留**（与 §3.4 的字段表完整性一致，且 `config.apply` 的拒因面不能缩水） | 裁掉＝**行为差异**：同一条补丁 TS 侧拒、Go 侧收。若选裁，必须同时把 §2 表里 `slots` / `tokens` 两行改成「TS 保留」并在 DEC 里写明这条差异，否则 accept 棒会把差异读成 bug |
| 7 | 官方通道（`/v2/app/start` + 双签 + 长连，M3 的 T-3.2/T-3.3）随本批 Go 化，还是等 M3 再说 | **随本批：Go 直接实现，不留 TS 半成品**（现读实现数为 0，此刻没有返工成本） | 等 M3：会出现「Go 只有桩源，官方通道要用 TS 或再翻一次」的二次迁移。风险要点名：本批因此**不能**用官方通道做验收证据（现盘本来也不能，REQ-26 / DEC-17 已定「官方通道不进 v1 验收」） |
| 8 | `config.applied` 回显帧（DEC-34 双证缺的那一半）是否随批补 | **不补**，另批 | 随批＝把「契约迁移」和「新增契约」混在一轮，红因无法归因（本仓纪律：注入与新增判据不同批评审） |
| — | （不属于本批，但必须重复一次以免被误改）`ON_AIR_LIMIT = 40960` 与播出面基线 | **只有用户能改**，且必须附现跑 `npm run build` 的实测 | 代码侧为跑绿而改预算数＝缺陷（DEC-40 / DEC-52 已两次明写这条纪律） |

---

## 附录 A：本件现读反驳掉的工单错处

写在这里是为了让下游三棒不要照抄工单：

1. **`packages/shared/src` 是 16 件，不是 17**（13 叶 + 3 barrel，已逐名读出）。
2. **`apps/gateway/src` 是 16 件，工单只列了 10 件**，漏 `logging.ts` / `rng.ts` / `stub-source.ts` / `index.ts`。其中 `rng.ts` + `stub-source.ts` 恰恰是 parity 最难的两件（§4.7）。
3. **工单漏了 `apps/overlay/test/ops-rundown.test.mjs` 也直接加载网关产物**（按段拼路径后在模块作用域 `await import`，并断产物存在，24 条用例）。按「八条 `test/gateway-*`」的口径估改动面会漏掉它，且**用 `grep "dist/gateway"` 也找不到它**（见 §5.4 取数口径）。
4. **官方通道与 enhancer 在 `apps/gateway/src` 里没有实现**。本件实测：`OpenPlatformSource` / `UnofficialEnhancer` / `HmacSHA256` / `live-open.biliapi` 四枚 token 在该目录**命中 0 处**；`access_key` 只命中 1 处，且是 `sources.ts` 的 `placeholderFor("open")` 里那句 `UnavailableSource` 说明文案（「官方通道在 M3（T-3.2/T-3.3）交付；当前需要 access_key/access_secret 与已审核项目（REQ-26）」），不是实现。工单把 §4 描述成「Go 的功能对齐靶」是对的，但靶面比「TS 网关 = 全套通道」小得多。
5. **`cmd/` 与 `internal/` 只在盘上存在、未入库**（`git ls-files cmd internal` 空）。「现盘已存在的空目录」在干净克隆里不存在。
6. **播出面余量**：工单的 40891 / 69 与**当前盘上产物**的实测吻合；但 `test/bundle-purity.test.mjs` 注释里最新一条是 40876 / 84（DEC-77 轮），即**注释落后于盘**。本件一度据注释判工单的数过期，实测后撤回该判：数是活的、注释是旧的。
7. **`apps/gateway/src/runtime-config.ts` 的注释带了三枚裸行锚**，本件逐行核过其指向：`:188` 对得上（现读该行是 `startGateway` 里的 `loadBootstrap(paths)`）；`:301` 与 `:307` **已漂**（现读分别落在 `attachSource` 的 `if (detach) detach();` 与那段 `detach` 闭包的收尾 `};`，都不是注释所称的 `applyPatch` / `loadFilterList`）。真实调用点是符号可寻的四处：`startGateway` 内首次 `loadFilterList`、`applyPatch` 一处、其后 `loadFilterList` 重读两处。⇒ 本件与后续各件一律按符号名指代；这些漂移**只登记不代改**（本棒无权改码，且改注释会移动跨文锚）。

## 附录 A.2：本件初稿被现读推翻的四处（点名更正，供 review 比对）

按「先写后验」的规矩，下列数字在我自己的初稿里是错的，现按实测更正；写工单或抄规格时**不要**沿用初稿值：

1. `NON_OVERLAY_EVENT_TYPES` 初稿写 7 枚 → 实测 **6 枚**，且因此暴露 `event.sc` 不在任何一档里（见 §3.3 末，这条比数字本身重要）。
2. `apps/overlay/src` 对共享包的 import 面，初稿写「20 个源文件 / 9 处 `/theme`」→ 实测 **30 个源文件里 24 个 import；裸包名 25 处、`/theme` 11 处、`/server` 0 处真 import（唯一出现是注释）**（见 §2 约束 B）。
3. 桩源时间线初稿写「11 步主脚本」→ 实测是 **13 处 `push` 调用点 + 四处循环展开**，步数随 seed 与循环常量派生，不该当契约抄（见 §4.7）。
4. 初稿把「读侧无来源门」写成「已在 docs/02 §9 登记为待裁决项」→ 现读 §9 那两条补注登记的是**写帧覆盖面从三枚到四枚的翻正**，不是待裁决项；真正的既有表述在 README 的安全边界段三条里（见 §4.3）。

## 附录 B：本件的停止条件与自证

- **改动面**：本件新建的唯一文件是 `docs/design/go-gateway-migration.md`（`docs/design/` 目录此前不存在，现读 `docs/` = 四份编号件 + `design/`）。未改任何既有文件、未写 Go 代码、未提交 git；`git status --porcelain` 本件末轮复跑仍只有 `?? docs/design/` 一行。所有读数都是**只读**取得（`Read` / Node `readFileSync` / `readdirSync` / `git ls-files` / 已存在的 `dist/` 产物），**没有跑过任何一道闸门命令**（`npm run build` / `gen:check` / `typecheck` / `lint` / `npm test` 均未在本会话内执行），因此本件里所有关于「会不会红」的推断都是**读谓词与读断言推出来的，不是跑出来的**——§6.5 已按此标注。
- **自查清单（本件实际跑过的机检）**：① 全仓测试用例按行首锚定复算 = 32 文件 / 469 条（与 README 声称一致），§5.4 每行的数字取自这把尺；② 本件引用的 44 枚 `DEC-` / `REQ-` / `T-` / `AC-A-` / `B-` / `P-` 标识符逐一在 README + 四份 docs + 三处源码目录 + 测试目录里做过存在性回扫，**缺失 0 枚**；③ 本件全部 Markdown 表格按「转义感知的竖线切分」逐表核列数，**每表列数唯一**（表内出现的命令字面量与 `\|` 转义已计入）；④ 未替换标记扫描 0 命中（谓词是仓内常用的那组「待填词形」集合；该句自身不计入命中，避免自指计数——本仓已踩过这个坑）；扫描中的两处假阳性已现读排除：一处是散文里的「兜底**忽略。**」，一处是代码跨度里的空值合并运算符；⑤ 27 行配置字段表是跑 `packages/shared/dist/server.js` 的 `OVERLAY_CONFIG_FIELDS` 现导出的，不是手抄。
- **未闭合（诚实版，下游不要当已完成）**：① §6.5 臂 1 的连带红**未实跑**（本棒不跑门禁），故默认主臂选臂 2；② §7.2 的字节读数只覆盖本机当前产物，换构建即失效，必须现读；③ 桩源逐位对齐（§4.7）在 Go 侧能否复刻 32 位溢出语义，是 impl 棒的第一次自证项，做不到就走 digest 契约件那条退路；④ `test/build-outdir.test.mjs` 换成 Go 落点判据后，那道门对 overlay 那一半的覆盖不变、对 gateway 那一半是**重写而非继承**，等价性要由 switch 棒的注入红证现场立（§6.5 未覆盖它）。

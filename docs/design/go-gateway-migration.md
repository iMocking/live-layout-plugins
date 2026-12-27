# 网关 Go 迁移规格（需求分析件）

读者与用途：本件是 Go 实现棒（impl）与入口切换棒（switch）的**唯一规格输入**，也是 review / accept 两棒的比对基准。它只回答四件事——Go 侧要建什么形状、哪些契约必须由两边共享、切换要动哪几处、怎么证明那道共享闸门真的会响。**它不给 Go 代码、不定实现细节、不改任何既有文件。**

- 现读基准：工作树 `57dacd3`（`git status --porcelain` 为空），读数取证时点 2026-12-23T08:3x–09:0xZ。产物 `dist/` 的构建时间是 2026-12-23T07:32:1xZ。
  - **修订轮基准变更（同日晚，`cmd/` 启动器裁决轮）**：现盘 HEAD 是 `d5aa93c`，上面那句「`git status --porcelain` 为空」**自本轮起作废、按第一轮快照保留**（本仓纪律：不改写历史读数，就地加注，见附录 A.3）。本轮修订段写作时现读 porcelain 六条：` M .gitignore`、`?? cmd/`、`?? go.mod`、`?? internal/`、`?? config/config.yaml`、`?? config/config.local.yaml`；**本件收口前末读为八条**（多出本件自身 ` M docs/design/go-gateway-migration.md` 与 ` M package.json`，且 `.gitignore` 由 ` M` 变 `M `＝被并行棒 stage 进索引；末读 `git diff --numstat` = `.gitignore +3 −0` / `package.json +1 −1`（本件**自己的 diffstat 不写进本件**——那是枚随下一次编辑就漂的自指计数，口径见附录 B 那条纪律））。两次读数差都在并行写的那几条路径上，**不是**本件的改动面。凡本件第一轮涉及 `cmd/`、`internal/`、`.gitignore`、根 `scripts` 键数的读数都属**第一轮快照**；新增的 §9 全部按 `d5aa93c` 现读。`cmd/` / `internal/` 的**文件计数**本轮取过两次（47 → 49 枚 `.go`，见 §1.2），那把尺一轮就漂 ⇒ 本件对 Go 侧只立两条不变量作判据：**目录名集合**（九枚包 + `lh-gateway` 一枚）与 **`git ls-files cmd internal` 为空**。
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
  - **修订轮加注**：这一条是第一轮快照，**本轮已失效**——现读盘上有 47 个 `.go` 文件（34 非测试 + 13 测试，`func Test*` 合计 143 条），`cmd/` 下只有 `lh-gateway`（`main.go` + `cmd_test.go`），`internal/` 下**九枚**包（`contract` / `hub` / `logging` / `paths` / `persist` / `redact` / `runtimecfg` / `source` / `transport`，逐目录 `readdirSync` 计数与下面那张清单的包名一致）。作废登记在附录 A.3 项 2。
    - **同一轮内的第二次读数（相隔约二十分钟，实现在写）**：49 个 `.go`（34 非测试 + 15 测试，`func Test*` 合计 161 枚），包数与 `cmd/` 目录名**未变**（仍是九枚 + `lh-gateway` 一枚），`internal/launch` 与 `internal/proc` 现读**仍不存在**（⇒ §9.3 那两枚新包的建议未被实现抢跑）。 ⇒ 文件数与用例数是**随批漂移的实现面读数**，本件不用它们作判据；可复算的判据是「`cmd/` + `internal/` 的目录名集合」与「`git ls-files cmd internal` 是否为空」这两条不变量。附带一条形状事实（对 review 有用）：15 枚 `_test.go` 里 `internal/hub/fakes_test.go` 的 `func Test*` 计数为 **0**（它是夹具不是套件），所以「测试文件数」与「测试单元数」不同轴。
- `git ls-files cmd internal` 输出为空 ⇒ 这两枚目录**没有入库**（git 不跟踪空目录）。所以「现盘已存在」不等于「干净克隆里存在」——clone 出来的仓库没有它们，impl 棒必须自己创建并让文件落进去才算存在。
  - 修订轮现读：这一条**继续成立**且后果升级——`go.mod` 同样是 `??`（未入库）。⇒ 此刻做一次干净克隆，`npm run dev` 连 Go 源都拿不到，AC-A-02 的「两条命令起起来」腿**必然**红（见 §9.8）。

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

修订轮（§9.2 / §9.3 的三枚新启动器）追加同样的单向形状：

```
cmd/lh-gateway → transport → …（上面那张表）
cmd/{lh-dev,lh-stop,lh-doctor} → { launch, proc, contract }
launch → proc → (stdlib)
```

⇒ 启动器一侧的第 4 条**禁边**：`internal/launch` **不得** import `internal/hub` 或 `internal/transport`。`lh-dev` 起网关的方式是**spawn 那枚产物**（与现盘 `scripts/dev.mjs` 同形制：它 spawn `GATEWAY_ENTRY`，不 in-process 调用 `startGateway`），一旦有人图省事在启动器里直接调总线，横幅 / 账本 / 端口三件事会立刻分叉成两份真相，且 `npm run stop` 的指纹复核从此失去可比对象。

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
   - **修订轮更正（本轮现读）**：第一轮把触发方式写成 `npm run clean`，但根 `package.json` 的 scripts 现读 **22 键里没有 `clean`**（逐键读出，实体只能按 `node scripts/clean.mjs` 跑；`docs/02-技术方案.md` 里那句 `npm run clean` 同样落空——本棒不改他件，登记在 §9.1 行 15 与附录 A.3 项 3）。**结论不变、调用面变了**：清空根 `dist` 的能力在盘上，命令面上没有那条键。切换批要么补一条根 `clean` 键，要么把文档口径改成 `node scripts/clean.mjs`（§9.7 项 b）。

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

> **修订轮（`cmd/` 启动器裁决）读法**：本节仍是**行为对齐清单**——表里点名的符号、字面串、陷阱与红因都有效，Go 侧要照它们复刻。过期的是「在 `.mjs` 里改」这一处置姿势：`dev` / `stop` / `doctor` 三枚 runner 的去向已被用户裁决改为**整枚进 `cmd/`**（§9.2），§5.1 与 §5.3 里凡写「改 `scripts/dev.mjs` 的 `GATEWAY_ENTRY`」的地方按 §9.6 项 1 的逐用例去向读。数字口径不变（本轮现读：根 scripts 仍 22 键、`test/dev-entrypoint.test.mjs` 仍 13 条用例、全仓仍 32 文件 / 469 条）。

### 5.1 命令面（`package.json`）

| 位置 | 现值（本件现读） | 处置 |
|---|---|---|
| 根 `scripts.build` | `npm run build:shared && npm run build:gateway && npm run build:overlay` | **改**：`build:gateway` 改成 Go 构建（或新增 `build:gateway:go` 并让 `build:gateway` 指向它）。**顺序不变**，否则 `test/bundle-purity.test.mjs` 的 `ensureFreshBuild()`（拿 shared 产物与手写面比 mtime）可能被重排打到 |
| 根 `scripts["build:gateway"]` | `npm run build --workspace @soforge/live-layout-gateway` | **改**为 Go 构建命令（如 `node scripts/build-go.mjs`，见 §5.3 末条）——直接把 `go build` 写进 npm script 会把 `GOOS/GOARCH` 与 `-o` 落点变成第二份真相 |
| 根 `scripts.typecheck` | 四段串，含 `typecheck:gateway` | **改**：摘掉 `typecheck:gateway`（Go 无此步），并把 `go vet ./...` 接进 `typecheck` 链或 `build` 链（二选一，**必须与 §5.2 的 README 门禁表同步**，否则门禁表说的七道/六道与脚本不一致） |
| 根 `scripts["typecheck:gateway"]` | `npm run typecheck --workspace @soforge/live-layout-gateway` | **撤**（或改指 `go vet`） |
| 根 `scripts["start:gateway"]`（现读第 **34** 行） | `node dist/gateway/main.js --serve` | **改**为直接执行 Go 产物；`--serve` 必须保留（DEC-43 的语义：不带就是假成功）。修订轮：具体 exec 形制由 §9.5 定（三种形制里只有 (b) 不改动本行的既有谓词面） |
| 根 `scripts.dev` / `dev:overlay` / `stub` / `stop` / `doctor` | 现读逐值：`node scripts/dev.mjs` / `node scripts/dev.mjs --no-gateway` / `node scripts/dev.mjs --source stub` / `node scripts/stop.mjs` / `node scripts/doctor.mjs` | **修订轮（用户裁决）改法**：五枚键名一律不变，内部改为 exec 对应 Go 启动器（去向与旗标集见 §9.1 / §9.2，薄壳形制见 §9.5）。第一轮暗示的「留在 `.mjs` 里改」读法**作废**（附录 A.3 项 4）；但 `test/dev-entrypoint.test.mjs` 那条 `/^node scripts\/[a-z-]+\.mjs/` 在推荐的 (b) 形制下**继续绿**，不要顺手删断言（§9.6 项 1） |
| 根 `scripts.test` / `test:only` | 四个 glob：`packages/shared/test/*.test.mjs`、`apps/gateway/test/*.test.mjs`、`apps/overlay/test/*.test.mjs`、`test/*.test.mjs` | **改**：`apps/gateway/test/*.test.mjs` 这一 glob 要么整条摘掉、要么换目录；`test/*.test.mjs` 是通配，摘文件即可（不能改成枚举，否则新增测试无人加）。`npm test` 里要不要串 `go test`：见 §6.4 |
| 根 `scripts.gen` / `gen:check` | `node scripts/generate.mjs [--check]` | **留**，但 §6 会往里加一条产物 |
| 根 `scripts.lint` / `lint:format` / `lint:repo` / `format` | prettier + `node scripts/lint.mjs` | **留**；`.go` 是否进扫描面属 §5.5 与 §8 项 5 |
| `apps/gateway/package.json` 的 `scripts` | `build: tsc -p tsconfig.json` / `typecheck: tsc -p tsconfig.json --noEmit` / `start: node ../../dist/gateway/main.js --serve` | **留或撤**取决于 §8 项 2。注意 `name` 值仍被根 `build:gateway`/`typecheck:gateway` 当**工作区选择器**用（DEC-41 已点名这两处不参与模块解析），一旦脚本撤掉，`scripts/doctor.mjs` 的工作区映射表要同步（见下） |

### 5.2 文档面（README 与四份 docs，switch 棒必改）

> 修订轮：`cmd/` 裁决之后 README 与 docs/04 的翻正清单以 **§9.6 项 6** 为准（那节按新事实重列了一遍）。本节的 P-1 / AC-A-01 / AC-A-02 / AC-A-55 / AC-A-56 清单**仍然有效**，只是多一条不变量：裁决保住「npm 键名不变」⇒ **命令文本大多无需翻正**，要改的是载体名、端点来源与门禁表措辞这三族。

- **`README.md`**（工单未列，但现读有 4 处 `dist/gateway` / `main.js` 引用）：端点段、「`node dist/gateway/main.js` 不带 `--serve` 只打印一次状态」那句、脚本表里的 `npm run build` 与 `npm run start:gateway` 两行、门禁六道表的「构建」与「自动化」两行判据文字。
- **`docs/02-技术方案.md` §2 进程与模块划分**：那张表把 `apps/gateway` 写成「本机 Node 服务」，且同表 `packages/shared` 行写「TS 包」；本批要改成「本机 Go 服务（单一可执行文件）」并把 shared 的角色补一句「定义面（TS）+ 运行期两份实现之一」。**该件自己的 §10（标题「事实与来源」，本轮现读存在）的口径句同步**——注意这个节号指 `docs/02`，本件只到 §9，别按本件节号读。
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

**修订轮加注（用户 `cmd/` 裁决，本轮）**：上表里 `scripts/dev.mjs` / `scripts/stop.mjs` / `scripts/doctor.mjs` 三行的处置自本轮起**不是**「把 JS 改成 exec Go」，而是**整枚搬进 `cmd/lh-dev` / `cmd/lh-stop` / `cmd/lh-doctor`**（§9.2）。表内列的符号与陷阱全部照搬为 Go 侧要复刻的行为清单，仍然有效——过期的只有「留在 `.mjs` 里改」这一句。具体：`GATEWAY_ENTRY` 的按段拼、`pidFingerprint("gateway")` 返回 `"dist/gateway/main.js"` 这条字面锁、`splitArgs` 拒参文案里那句指向 JS 入口的散文、`checkWorkspaces` 里 `expected` 的 `@soforge/live-layout-gateway → apps/gateway`（FAIL 级）、`checkDistWritable` 的存在性探针（只 INFO、改了也看不见）——**五处都是 Go 侧的必抄面**，逐条去向见 §9.6。`scripts/lib/dev.mjs` 那一行的 13 枚导出成为 §9.3 的分层靶。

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
| `test/dev-entrypoint.test.mjs` | 13 | 现读该件有一枚**字面钉指纹**的断言：`assert.equal(gw, "dist/gateway/main.js", "网关指纹形制变了——账本与复核会各按一份")`；另有两条实跑臂真起 `scripts/dev.mjs` / `scripts/stop.mjs` | **改**（不是撤）：这条红是**设计好的绊线**，切 Go 时必须同步翻正它，而不是删掉。同时检查它的「runner 不写死端口」用例——那份被扫文件清单是**硬编码数组**（`scripts/dev.mjs` / `scripts/stop.mjs` / `scripts/lib/dev.mjs` / `scripts/lib/proc.mjs`），新增的 Go 构建脚本不在其中＝**盲区**，要么并入清单，要么在 §6 里为它立一条独立对账（并入时注意：该用例自带一条「谓词失效：写死端口也不会红」的反空臂，改清单要连着看那条是否还咬得住）。**修订轮**：本行只覆盖了「指纹字面」与「端口清单硬编码」两面，裁决之后该件 **13 条用例全动**——10 枚随实现搬进 `go test`、3 枚必须重写谓词（脚本表那枚的 `/^node scripts\/[a-z-]+\.mjs/`、「runner 不写死端口」那枚的换靶、「横幅地址与 vite input 表同源」那枚的入口清单来源），逐条去向见 §9.6 项 1 |
| `apps/overlay/test/gateway-inject.test.mjs` | 6 | **本轮新点名的连带面（第一轮与工单都没列）**：它 `readFileSync` 读 `scripts/dev.mjs` 当文本（常量 `DEV_RUNNER`），并逐字断 `env: { ...process.env, LH_GATEWAY_PORT: String(gatewayPort) }` 这句 **JS 源文本**存在；另一枚用例还断 `devRunner.includes(inject.GATEWAY_PORT_ENV)`。它不 import 网关产物（所以**不在**上面那 12 件 / 187 条的口径里），但 dev runner 一旦搬进 Go，这两条**永远满足不了** | **改**判据形制：换成运行期证据（起 `lh-dev --gateway-port <free>`，从 dev server 真交付的 HTML 里读注入串断端口一致）或让契约件承载 env 键名做对账。**不得**为了让这两条绿而在薄壳里留一行假的 `LH_GATEWAY_PORT` 字面——详见 §9.6 项 2 |
| `test/build-outdir.test.mjs` | 3 | `APPS` 表第二项 `config: "apps/gateway/tsconfig.json"`，且 `outDirValue()` 断「恰有一条」 | **改**判据形制。注意：**不会静默绿**——文件不存在时 `readFileSync` 抛错、用例红（这正是它比 `checkDistWritable` 强的地方）。选项：保留 `apps/gateway/tsconfig.json` 只为过这道闸（假话，不采）／把该项换成「Go 的 `-o` 落点声明在 `scripts/build-go.mjs` 里且形如 `<repo>/dist/gateway/<name>`」（推荐，谓词同轴）／整项撤掉并登记覆盖收缩 |
| `test/repo-scan.test.mjs` | 25 | 只把 `dist/gateway/main.js` 当作 `isBuildOutput` 的**输入字符串**（不是真文件） | **留**。但若 §5.3 改了 `TEXT_EXT`（纳入 `.go`），本件的「扫描面非空 / 排除为真」两条要重取读数 |
| `test/room-refs.test.mjs` | 10 | 只吃 `/dev` + `/server` 与两份示例件 | **留** |
| `test/bundle-purity.test.mjs` | 12 | 只走 `dist/overlay` 与 `packages/shared/dist` | **留**（它是「别把这件事搞到播出面上」的守卫，见 §7） |
| `test/overlay-dist.test.mjs` | 6 | 只走 `dist/overlay` | **留** |

**共同说明（这一条决定本批是否可逐字撤销）**：一旦 `npm run build` 不再产出 `dist/gateway/index.js`，上表前 12 行会在**模块解析阶段**就失败（不是断言失败），`node --test` 直接把整件记为 fail。所以「切入口」与「处置那 12 个文件」**必须同批**，否则 `npm test` 红 187 条、六道门里「自动化」那一道开局即崩，switch 棒将无法区分「迁移造成的预期红」与「我写坏的意外红」。修订轮补一句同轴风险：`test/dev-entrypoint.test.mjs` 在模块作用域 `import` 了 `scripts/lib/dev.mjs` 的 12 枚符号与 `scripts/lib/proc.mjs` 的 4 枚（现读那两段 import）——**那两枚 lib 文件不能随手删**，删了该件整枚在解析阶段红；`apps/overlay/test/gateway-inject.test.mjs` 则用 `readFileSync` 读 `scripts/dev.mjs`，文件不在就抛 ENOENT 也是整件红。⇒ 裁决后 `.mjs` runner 的物理去留（§9.7 项 g）不是洁癖问题，而是这两件的红因归类问题。

**取数口径（照此复算，别换成另一把尺）**：用例数 = 每文件按行首锚定的 `test(` / `it(` 计数（本件对全仓 32 个测试文件跑此口径得 469，与 README 当前声称的总数吻合，说明这把尺就是仓内既有口径）。找「谁消费网关产物」不能只 grep `dist/gateway`：现读 `scripts/dev.mjs` 与 `apps/overlay/test/ops-rundown.test.mjs` 都把路径**按段拼接**（`join(…, "dist", "gateway", …)`），全文没有那个连续字面串。⇒ 复核顺序应是：先按 `readdirSync` 枚举产物目录、再 grep `"gateway"` 段名与 `dist/gateway` 两种形制，最后用 `npm run clean` 后跑 `npm test` 看谁开局红。

**建议的处置姿势（写死，供 switch 棒照做）**：本批**不物理删除** `apps/gateway/**` 与那 12 个 `.test.mjs`，只做两件事——① 从命令链（`build:gateway` / `typecheck:gateway` / `start:gateway` / `test` 的 glob）里摘出；② 在 `docs/02` 新增的那条 DEC 里写明「TS 网关与 TS 网关用例自本批起不再是运行期真相，保留一个评审周期，按 §8 项 2 的拍板决定下一批是否删」。这样撤销 = 还原 `package.json` 的三行脚本与一个 glob，**逐字可回退**，符合本仓 append-only、不改写历史的纪律。

### 5.5 建议新增的文件（impl 棒的全部新增面）

```
go.mod                          # 修订轮现读：已在盘（module 路径与 go 版本行都在），但仍 `?? ` 未入库
cmd/lh-gateway/main.go          # 修订轮现读：已在建（同目录还有 cmd_test.go）
cmd/lh-dev/main.go              # 修订轮新增（用户裁决）：整栈启动器，旗标集见 §9.2
cmd/lh-stop/main.go             # 修订轮新增（用户裁决）：账本收尾，只支持 --help / -h
cmd/lh-doctor/main.go           # 修订轮新增（用户裁决）：环境自检，现盘 doctor.mjs 不解析 argv
internal/<九枚包>/…              # §1.2 清单（修订轮更正：第一轮这里写「十个包」，§1.2 列的是九枚、盘上现读也是九枚——附录 A.3 项 5）
internal/launch/ 与 internal/proc/  # 修订轮新增建议：四枚启动器的共用逻辑落点（§9.3）
scripts/build-go.mjs            # 唯一持有 -o 落点与产物名的地方（对齐 DEC-43 的「声明位置」判据）
scripts/run-go.mjs              # 修订轮新增建议：npm 薄壳的平台可执行名解析与缺产物指路（§9.5 形制 b）
contract/gateway-v1.json        # §6 的契约件（生成物，落跟踪路径）；修订轮起它还要承载 §9.6 的端口/入口/env 键名三族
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
| `ports` | `DEFAULT_PORTS{gateway,devServer}`、`LOOPBACK_HOST`、两个 URL 拼法模板。**修订轮**：薄壳形态下这一族从「可选」变成**必载**——它是端口单源纪律在跨语言之后唯一的落脚点（§9.6 项 1 的三值对账） | §2 项 7 |
| `launchers`（修订轮新增族） | 四枚启动器名 + 产物目录映射、`lh-dev` 的旗标集（含三条拒参）、账本路径形制、pid 指纹与其归一化规则、`LH_GATEWAY_PORT` 键名、overlay 入口清单（现读五枚 `.html`）| §9.2 / §9.3 / §9.6 |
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

1. **预算的定义面没被触碰**：上限常量与分组判据都在 `test/bundle-purity.test.mjs`（本件写作时现读 `ON_AIR_LIMIT = 40960` / `PROBE_LIMIT = 4096`；上限值当时是 DEC-52 的用户裁决，**代码侧不许改**——该句现态已由 DEC-103 更正为「抬限须同批立 DEC + 附现跑实测 + 写明授权来源」，现值 **49152**）。分组按「产物引用图」算：`index.html` 引用的 JS chunk = 播出面，其余入口各归其组，且有 `orphan` 为空、组间不相交两条口径锁。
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

> 修订轮两条：① 项 1 已被现盘取代（`go.mod` 在盘、值与推荐逐字一致，见附录 A.3 项 7），本表那一行只作历史；② 裁决 `cmd/` 之后**另有九条字母项**在 §9.7（薄壳形制、`gen` 归属、根 `clean` 键、Go 工具链与 AC-A-02 的冲突、`.mjs` 去留、`--port` 别名等），其中项 d / e / g / f 会决定 switch 棒的施工顺序，**与这九条一起拍**比分两轮省一次返工。

| # | 决策 | 推荐 | 不选另一侧的代价 / 影响面 |
|---|---|---|---|
| 1 | Go 模块路径 | `github.com/iMocking/live-layout-plugins`（与远端逐字一致，含大小写） | 选 (b) 组织名 → 模块路径与现实不符；选 (c) 自域 → 需要 import path 元页面。影响面：`go.mod` 首行 + 每条 import 前缀（机械、成片） |
| 2 | TS 网关（`apps/gateway/src` 16 件 + `apps/gateway/test` 3 件）物理去留 | **本批只从命令链摘出、源码与用例留盘**，下一批按 `go test` 覆盖度再决定删 | 立刻删 → `test/build-outdir.test.mjs`（`APPS` 第二项按 `apps/gateway/tsconfig.json` 取 `outDir`）、`scripts/doctor.mjs` 的工作区映射（`@soforge/live-layout-gateway → apps/gateway` 是 FAIL 级）、`apps/overlay/test/ops-rundown.test.mjs` 三处同时红，且丢掉 187 条 parity oracle；永远留 → 「谁还在维护第二份」的腐化面（现盘已有此风险：注释里的行锚已漂移，见附录 A.2）。**落地（2026-12-24，用户裁「TS 退役批」，DEC-89 / AC-A-71，代码笔 `c3603c1`）**：本行右列那三处「同时红」都已在同批改锚后才删——`test/build-outdir.test.mjs` 的 gateway 臂自 switch-3 起改断 `scripts/build-go.mjs` 的唯一 `-o`、`scripts/doctor.mjs` 连同其工作区映射一起删（`cmd/lh-doctor` 的期望表撤网关行并改断恰三枚）、`apps/overlay/test/ops-rundown.test.mjs` 早已随 DEC-86 迁入 `apps/console`；「丢掉 187 条 parity oracle」这条代价**按裁决接受**——`internal/source/parity_test.go` 的 golden 自 TS 源删除后失去可再生对照源，性质从活对照变回归锁，要重算只能从版本库里的退役前源树取（出处句已写明）。 |
| 3 | Go 二进制入库还是构建产物 | **构建产物**（落 `dist/gateway/`，沿用现忽略面） | 入库需：`.gitattributes` 现读**无** `*.exe binary` 规则要补、跨平台要么提交多平台产物要么只提交 Windows（`AC-A-02` 的「干净克隆两条命令起起来」语义随之改变）、`isBuildOutput` 的排除面与实际目录要对齐 |
| 4 | Go 工具链要不要进 `npm run doctor` | **要**，进 `checkTooling`（present/absent + 一句「装 Go」的下一步） | 不进：无 Go 的机器上失败点是 `npm run build` 里一句生硬的 `go: command not found`，与本仓「FAIL 必带下一步动作」的既有口径不一致（`AC-A-02` 的「两条命令」承诺随之打折） |
| 5 | `.go` / `go.mod` / `go.sum` 要不要进 `scripts/lib/repo.mjs` 的 `TEXT_EXT` | **要进**，并把三族敏感规则的预期命中写进 Go 测试夹具纪律 | 不进：Go 代码成为文本扫描面**整块**盲区（现读事实即如此），「仓内不出现真房间号 / 凭据形态」这条 REQ-1 / REQ-21 的不变量从此只管一半。要的是诚实登记，不是默认沉默 |
| 6 | Go 侧是否保留 `layout.slots` 的越界校验（要就得同源搬槽名表 + 几何推导） | **保留**（与 §3.4 的字段表完整性一致，且 `config.apply` 的拒因面不能缩水） | 裁掉＝**行为差异**：同一条补丁 TS 侧拒、Go 侧收。若选裁，必须同时把 §2 表里 `slots` / `tokens` 两行改成「TS 保留」并在 DEC 里写明这条差异，否则 accept 棒会把差异读成 bug |
| 7 | 官方通道（`/v2/app/start` + 双签 + 长连，M3 的 T-3.2/T-3.3）随本批 Go 化，还是等 M3 再说 | **随本批：Go 直接实现，不留 TS 半成品**（现读实现数为 0，此刻没有返工成本） | 等 M3：会出现「Go 只有桩源，官方通道要用 TS 或再翻一次」的二次迁移。风险要点名：本批因此**不能**用官方通道做验收证据（现盘本来也不能，REQ-26 / DEC-17 已定「官方通道不进 v1 验收」） |
| 8 | `config.applied` 回显帧（DEC-34 双证缺的那一半）是否随批补 | **不补**，另批 | 随批＝把「契约迁移」和「新增契约」混在一轮，红因无法归因（本仓纪律：注入与新增判据不同批评审） |
| — | （不属于本批，但必须重复一次以免被误改）本件写作时的 `ON_AIR_LIMIT = 40960` 与播出面基线 | **拍板权在用户**，且必须附现跑 `npm run build` 的实测 | 代码侧为跑绿而改预算数＝缺陷（DEC-40 / DEC-52 已两次明写这条纪律）。**2026-12-27 更正**：该值已被抬到 **49152** 并换成「基线 + 单批涨幅」两臂（DEC-103）；纪律未被废除，变的是落账形态——本行原句保留作历史读数 |

---

## 9. `cmd/` 启动器分层与手动测试启动命令的归置（修订轮新增）

### 9.0 裁决原文与本件采用的解释

用户裁决（本轮已拍板两项）：「**所有手动测试的启动命令都归置到 `cmd/` 目录下**」——

1. **每命令一枚**：`cmd/lh-gateway`（已在建）之外，手动测试启动器各自成枚，典型为 `cmd/lh-dev`（起 vite + 网关整栈，含 `--no-gateway` / `--source stub` 这类旗标）、`cmd/lh-stop`、`cmd/lh-doctor`；共用逻辑进 `internal/`，每枚 `main.go` 只解旗标。
2. **npm 键留作薄壳转发**：`dev` / `dev:overlay` / `stub` / `stop` / `doctor` 键名不变，内部改为 exec 对应 Go 二进制（「不是删掉 `.mjs`，也不是两套并存」）。

裁决文本没写到的三处边界，本件按下述解释落地，并各挂一条待确认（不要下游再猜）：

- **「每命令一枚」≠「每键一枚」**：现读 `dev:overlay` = `node scripts/dev.mjs --no-gateway`、`stub` = `node scripts/dev.mjs --source stub`，同一枚 runner 加不同旗标，且裁决原文自己把这两个旗标写进了 `cmd/lh-dev`。⇒ **五枚 npm 键、四枚 `cmd/` 启动器**（第四枚是已在建的 `lh-gateway`）。
- **「不是两套并存」管的是运行路径，不是磁盘去留**：本件按「`.mjs` 不再承担任何一键的运行面」来读；`.mjs` 文件的物理去留（同批删 / 留一个评审周期）单列 §9.7 项 g。若用户其实要「`.mjs` 留在盘上并继续做转发」，那是 §9.5 的形制 (c)，与裁决原文的「两套并存」禁项相抵——**请点名确认**。
- **`stop` 与 `doctor` 严格义都不是「启动命令」**（前者收尾、后者读数），但裁决点名了它们。本件在普查表里如实登记判定，不擅自缩窄裁决范围（§9.1 行 5、行 6）。

### 9.1 普查：手动测试命令全集与逐条判定

普查面（本轮逐面现读，不是照抄工单那张表）：根 `package.json` 的 **22 枚 scripts 键**（逐键读出）+ 三份 workspace 的 `package.json` scripts + `README.md` 的启动章 / 环境段 / 脚本表 / 六道门表 / 已知限制段 + `docs/04-验收清单.md` 的 **P 组四行（P-0…P-3）** 与 12 枚 `### B-` 真机项 + `docs/03-任务分解.md` 指向手动跑的条目（T-4.4 全段、T-5.1）+ `scripts/` 与 `scripts/lib/` 的 6 + 4 枚实体文件。

判定口径：**启动命令** = 占端口或起常驻进程；**收尾命令** = 只碰已在跑的进程 / 端口；**读数命令** = 跑完即退、只报状态或做判定；**构建 / 生成 / 清理命令** = 写盘但不进生命周期。去向三档：`Go 一枚` / `留在 npm` / `归文档不进仓`。

| # | 命令 | 现盘载体（本轮现读） | 判定 | 去向 |
|---|---|---|---|---|
| 1 | `npm run dev` | 根 `scripts.dev` = `node scripts/dev.mjs`；引用于 README 启动章、docs/03 T-4.4、docs/04 AC-A-02 状态段与 AC-A-56 步骤①、B-1 步骤 1 | 启动命令（占 `gateway` + `devServer` 两口、起两条常驻进程） | **Go 一枚 `cmd/lh-dev`**，npm 键转薄壳 |
| 2 | `npm run dev -- --dev-port <n>` / `--gateway-port <n>` | `scripts/dev.mjs` 的 `USAGE_LINES` 与 `scripts/lib/dev.mjs` 的 `VALUE_FLAGS`（两处本轮逐字读过，旗标集一致） | 启动命令的旗标面 | 随 `cmd/lh-dev`，旗标名逐字保留（§9.2） |
| 3 | `npm run dev:overlay` | `node scripts/dev.mjs --no-gateway`；README 启动章与脚本表、docs/04 B-1 步骤 7 | 启动命令 | **不另开一枚**：`lh-dev --no-gateway`；npm 键名不变 |
| 4 | `npm run stub` | `node scripts/dev.mjs --source stub`；README 启动章与脚本表 | 启动命令 | `lh-dev --source stub`。**要点名**：现读 `test/dev-entrypoint.test.mjs` 断 `pkg.scripts.stub` 含 `--source stub` 且不含 `open` / `enhancer` 字样，薄壳值必须保留那段字面 |
| 5 | `npm run stop` | `node scripts/stop.mjs`；README 启动章与脚本表、docs/04 AC-A-56 收尾步 | **收尾命令**（碰进程与端口，但不是「起」） | **Go 一枚 `cmd/lh-stop`**（裁决点名）。登记理由：它与 `lh-dev` 共用账本路径与 pid 指纹规则，**必须同语言**，否则切换期两套 runner 互相收不掉（§9.6 项 1 末条） |
| 6 | `npm run doctor` | `node scripts/doctor.mjs`；README 环境段与脚本表、docs/04 **P-1**、docs/03 多处 | **读数命令**（自检，跑完即退） | **仍归 Go 一枚 `cmd/lh-doctor`**（裁决点名）。如实登记：它不是启动命令，成立的理由是它读端口占用、读进程归属、试探 `dist/` 可写——三件都碰系统面。连带：P-1 的输出判据要按 Go 侧现跑读数翻正（§9.6 项 6） |
| 7 | `npm run start:gateway` | `node dist/gateway/main.js --serve`；README 脚本表、docs/04 AC-A-56 步骤① | 启动命令（只网关一条） | 由**已在建的 `cmd/lh-gateway`** 承载，npm 键转薄壳；`--serve` 字面必须留在值里（DEC-43 的假成功面 + 现读该用例锁 `/--serve/`） |
| 8 | 裸 `node dist/gateway/main.js`（不带 `--serve`） | README 端点段那句「只打印一次状态」；`scripts/lib/dev.mjs` 的 `splitArgs` 拒参散文里那句 `--serve --host <地址>` 指令 | 读数（同一枚二进制的另一种旗标态） | **归文档不进仓**：文档改成「跑 `lh-gateway` 不带 `--serve`」；**不给它单开 `cmd/` 一枚**。要点名：docs/04 AC-A-56 把「不带 `--serve` 的 rc=0 不能当服务起来的证据」写成了判据，载体换名后这句仍然真 |
| 9 | `npm install` | README 启动章第一条、docs/04 **P-0**、docs/03 T-4.4 状态段的未重跑腿 | 安装命令 | **留在 npm**（Go 无等价物；`checkPnpm` 的禁 pnpm 面不变）。**工单错处**：P 组现读**是四行 P-0…P-3**，交付记录按「通过 __ / 4」计，工单那张表漏了 P-0（附录 A.3 项 1） |
| 10 | `npm run build` / `build:shared` / `build:gateway` / `build:overlay` | 根 scripts 四条 | 构建 | 留在 npm（`build:gateway` 改指 `scripts/build-go.mjs`，§5.1） |
| 11 | `npm run typecheck` / `typecheck:shared` / `:gateway` / `:overlay` | 根 scripts 四条 | 读数 | 留在 npm（gateway 那枚摘或换 `go vet`，§5.1） |
| 12 | `npm run gen` / `gen:check` | `node scripts/generate.mjs [--check]` | `gen` 写盘、`gen:check` 读数；**都不起进程** | **待拍板**（§9.7 项 a）。本件推荐：不算启动命令，留在 npm |
| 13 | `npm run lint` / `lint:format` / `lint:repo` / `format` | prettier + `node scripts/lint.mjs` | 闸门 / 写文件 | 留在 npm（`.go` 进不进 `TEXT_EXT` 是 §8 项 5，与本节独立） |
| 14 | `npm test` / `npm run test:only` | `node --test` + 四个 glob | 读数（会 spawn 真进程，跑完即退） | 留在 npm；Go 侧等价物 `go test` 的门禁接线属 §6.4，**不进 `cmd/`** |
| 15 | `node scripts/clean.mjs` | 现读根 scripts **无 `clean` 键**（22 键逐键确认）；targets = 根 `dist` + 两枚 `tsbuildinfo` | 清理 | 留在 npm 侧的脚本调用；补不补根 `clean` 键 → §9.7 项 b。**登记一条跨文缺陷**：`docs/02-技术方案.md` 把它写成 `npm run clean`，本棒不改他件（§1.3 依据 3 的同一处已在本件就地加注） |
| 16 | `npm run audit:bundle` | **现盘不存在的键**（README 的 AC-A-25 段、docs/03 T-4.2、docs/04 P-3 单元格里都这么写） | 读数 | 落码时留在 npm，**不进 `cmd/`** |
| 17 | 工作区级旁路：`npm run dev --workspace @soforge/live-layout-overlay`、`npm run preview --workspace …` | `apps/overlay/package.json` 现读含 `dev: vite` / `preview: vite preview` | 启动命令的**旁路**（绕过 runner 与横幅照抄纪律） | **留在 npm、不迁 Go**。两条要点名：① 现读 `test/dev-entrypoint.test.mjs` 有谓词钉死「`dev:overlay` 不得回到 npm→npm 双层转发」（附一条反证臂），薄壳不得把它改回去；② `DEFAULT_PORTS` 现读只有 `gateway` / `devServer` 两键 ⇒ `vite preview` 的默认端口天然在端口表外，Go 化不会关掉它，README 该有一句现状说明 |
| 18 | `npm run start --workspace @soforge/live-layout-gateway` | `apps/gateway/package.json` 现读 `start` = `node ../../dist/gateway/main.js --serve` | 启动命令旁路 | **切换后必失败**（JS 产物不再产出）⇒ 去留随 §8 项 2；本件推荐随工作区撤除一并消失，**不要**把它改成薄壳（工单表也没列它） |
| 19 | `npm run clean --workspace @soforge/live-layout-shared` | `packages/shared/package.json` 现读 `clean` = `node -e "…rmSync('dist'…)"` | 清理 | 留在 npm。顺带登记：根 `scripts/clean.mjs` 文件头自己写着「写成真实 `.mjs` 而不是 package.json 里的 `node -e`：Windows 下引号转义不可靠」，而这一枚正是 `node -e` ⇒ 与本仓既有纪律相悖（只登记，不代改） |
| 20 | 真机读数入口：五枚 `.html` + 横幅 `ws:` / `status:` 两行 | 现读 `scripts/dev.mjs` 的 `ROLE_BY_FILE` 五键（index / probe / ops / preview / editor）；docs/04 B-1 步骤 2/3/7、B-9 步骤 1、B-10 步骤 2、B-11 步骤 1、B-12 步骤 3/4 的 URL | 手动测试的**入口**，不是命令 | **归文档不进仓**。入口清单的单一来源仍是 `apps/overlay/vite.config.ts` 的 `build.rollupOptions.input` 表（DEC-44 / DEC-61），Go 侧**不得再写一份五枚名单**（§9.6 项 1、§6.2 的 `launchers` 族） |
| 21 | B 组真机项的启动前提 | docs/04 现读 12 枚 `### B-` 行（B-1 步骤 1 与 7 直接写命令；B-9 / B-10 / B-11 / B-12 以「上屏页已在跑」为前提） | 手动测试（依赖启动器） | **裁决的净收益，要点名**：键名不变 ⇒ 这些步骤里的 `npm run dev` / `npm run dev:overlay` **命令文本无需翻正**。要翻正的只有 B-1 步骤 3 那句「若改用网关 `--serve` 起的产物面」所隐含的**载体文件名**，与 README 端点段同一处（§9.6 项 5） |

**普查口径（照此复算，别换尺）**：命令 token 的提取谓词是 `npm run <键>` / `npm install` / `node scripts/<file>.mjs` / `npx <tool>` 四族，命中 README + 四份 docs 去重后得 24 个不同 token；上表 21 行是把其中指向「手动跑」的条目按载体归并的结果（`build:*` 与 `typecheck:*` 各归一行）。余下 3 个 token 属纯门禁内部引用（`prettier --check .`、`node --test`、`go` 侧尚未存在的命令），不构成手动测试入口。工单给的三行（P-1 / P-2 / P-3）只覆盖本表行 6、10、14 的一部分。

### 9.2 四枚启动器的目录与旗标集

```
cmd/lh-gateway/main.go   已在建。旗标现读 9 枚：--serve --host --port --loose-port --source
                         --seed --pace --heartbeat --json（本轮读 `cmd/lh-gateway/main.go` 的 argv
                         解析点，与 §4.6 冻结的 TS 旗标集同形制）
cmd/lh-dev/main.go       --dev-port <n>（别名 --port） | --gateway-port <n> | --source <s> | --no-gateway | --help|-h
                         现读 `scripts/lib/dev.mjs` 的 `splitArgs` + `parsePort` 共**八条**拒参支路，
                         由 `test/dev-entrypoint.test.mjs` 里那枚名字含「旧缺陷的三种绕过」的用例用**十条输入**钉住：
                         ①裸位置参数（`5174`）②尾部裸数字（`--dev-port 5174 5311`）③未知旗标（`--nope 1`）
                         ④带值旗标缺值（`--port`）⑤值本身以 `-` 开头（与④同一条支路）⑥`--host` / `--host=`
                         单独拒（DEC-18：dev 只按 `LOOPBACK_HOST` 绑环回；裸数字会被 vite 当成项目 root）
                         ⑦`--source` 值不在三值表 ⑧端口非纯数字（`abc`）⑨端口越界（`0` / `70000`，区间 1–65535）
                         ⑩`--dev-port` 与 `--gateway-port` 同值。⇒ Go 侧全部非 0 退 + 可执行建议，不得静默忽略。
                         两处**必须照搬或显式改判**的不对称：`--port` 在 `VALUE_FLAGS` 里、被同一用例钉为
                         `--dev-port` 的等价别名（断言原文：「--port 应当等价于 --dev-port（文档用的就是这个写法）」），
                         但它既没写进 `USAGE_LINES`、也没写进③那句「可用：…」清单 → §9.7 项 i；
                         不覆盖端口时 `gatewayServeArgs({})` 返回**只有 `--serve`**（同件现读断言「不能塞 --port undefined」）
                         ⇒ Go 拼 argv 的可选段按这条写。
cmd/lh-stop/main.go      --help|-h（现读 scripts/stop.mjs 只认这两枚，其它旗标报「stop 不认识旗标 …
                         （只支持 --help）」并退非 0）
cmd/lh-doctor/main.go    无旗标（现读 scripts/doctor.mjs 不解析 process.argv；要不要加 --json 属新契约面，
                         列 §9.7 项 c）
```

三条分层纪律：

1. 每枚 `main.go` 只做「解旗标 → 调 `internal/` → 打面 → 定 rc」，**不含业务**。现读 `cmd/lh-gateway/main.go` 已是这形制（文件末尾唯一 `func main()` 调 `run(realDeps(), os.Args[1:], os.Stdout)`），其余三枚照同一形状；这也让「旗标集」在四枚之间是可机检的一张表而非四段散文。
2. `dev` 与 `stop` **必须共用同一枚账本 + 同一枚指纹实现**（现盘 JS 就是共用 `scripts/lib/dev.mjs` 的 `devStatePath` / `pidFingerprint` / `commandMatchesFingerprint`）。⇒ 落点只能是 `internal/launch/`，不得在两枚 `main.go` 里各写一遍——写了就是「`npm run stop` 收不掉 `npm run dev` 起的进程」的第二份真相。
3. `--source` 的取值集合不得在 `lh-dev` 里重写：现读 `SOURCE_KINDS` 三值属契约件（§3.5），桩语义按 §4.7；`cmd/lh-dev` 只做透传与校验，值集来自 `internal/contract`。

### 9.3 共用逻辑进 `internal/` 的分层（四枚 lib 层的去向）

现读 `scripts/` = 6 枚实体（`clean` / `dev` / `doctor` / `generate` / `lint` / `stop`）+ `scripts/lib/` = 4 枚（`dev` / `proc` / `repo` / `scan`）。裁决只搬「启动面」，不搬「门面」：

| 现盘层 | 现读导出（数 + 代表符号） | Go 落点建议 | 说明 / 必抄面 |
|---|---|---|---|
| `scripts/lib/dev.mjs` | 13 枚：`DevUsageError`、`splitArgs`、`parsePort`、`parseOverlayEntries`、`overlayUrls`、`parseGatewayBanner`、`gatewayServeArgs`、`viteServeArgs`、`originMismatchNotice`、`occupiedWithRole`、`devStatePath`、`pidFingerprint`、`commandMatchesFingerprint` | **新包 `internal/launch/`**（纯函数、不起进程） | 该文件头写的抽取理由（「用例里直接跑 `dev` 就成了环境项，跳过的那条等于没有闸门」）在 Go 侧同样成立 ⇒ 判定逻辑必须是**免进程可判**的纯函数，`go test` 才接得住。`originMismatchNotice`（换端口点名 Origin 白名单代价）与 `occupiedWithRole`（占用播报带角色、面上不得出现 undefined）是两条 UX 判据，别当装饰丢掉的 |
| `scripts/lib/proc.mjs` | 10 枚：`probePort`、`probePorts`、`listeningPids`、`processCommand`、`pidAlive`、`killTree`、`waitPortsFree`、`readState`、`writeState`、`clearState` | **新包 `internal/proc/`**（唯一允许碰系统的一层） | Go 里端口探测用 `net.Listen` 比 Node 的 bind 试探更直接，但「**判释放只信复测、不信 kill 的 rc**」这条纪律要原样保留（现盘文件头记着 Windows/MSYS 的 taskkill 陷阱，Go 不经 shell 虽免疫，复测那一手不能跟着省）。`killTree` 在 Windows 走 `taskkill /T /F`：Go 单进程无子树，`/T` 无害，但**vite 那一枚仍是 Node 子树**，`/T` 必须留 |
| `scripts/lib/repo.mjs` | 12 枚（`REPO_ROOT`、`SKIP_DIRS`、`isBuildOutput`、`BUILD_OUTPUT_PATTERNS`、`LOCAL_ONLY_*`、`listFiles`、`readText`…） | **不进 Go**（闸门/遍历面）；Go 侧仓根与四枚本机路径已有 `internal/paths` | 两套仓根发现要给同一条不变量：产物目录 = `<repo>/dist`（§9.4）。这条对账由 §6.2 的 `launchers` 族承载，不靠人读 |
| `scripts/lib/scan.mjs` | 6 枚（`scanRepo`、`scanText`、`scopesOf`、`ruleById`、`formatHit`、`isBrowserSurface`） | **不进 Go** | 扫描规则表是开发工具数据（现读头注释：绝不能被观众可见层产物引用）。要不要让 Go 源码进它的扫描面是 §8 项 5，与本节独立 |
| `scripts/dev.mjs` | 479 行实体（`GATEWAY_ENTRY`、`VITE_BIN`、`ROLE_BY_FILE`、`USAGE_LINES`、`ensureGatewayEntry`、`spawnProc`、`recordState`、`shutdown`、`GATEWAY_WAIT_MS` / `VITE_WAIT_MS` / `PROBE_TIMEOUT_MS`） | → `cmd/lh-dev/main.go` + `internal/launch` | 三处本轮现读、必须照搬而工单未列的语义：① `spawnProc` 用 `process.execPath` + JS 路径起**两条**进程，Go 化后网关那枚变成直接 exec 产物、vite 那枚**仍是 Node 脚本**（`node_modules/vite/bin/vite.js`）⇒ `lh-dev` 仍要找 Node 可执行文件或那枚 `.js`，跨平台名解析是新增缺陷高发点；② `LH_GATEWAY_PORT` 只在这里转发给 vite（键名与 `apps/overlay/gateway-inject.ts` 的 `GATEWAY_PORT_ENV` 同源，现读漂移由用例机检）；③ `recordState()` 的账本 JSON 字段名 = `lh-stop` 的读侧契约 |
| `scripts/stop.mjs` | 175 行实体（`reportOrphans`、账本读取 → 指纹复核 → `killTree` → `waitPortsFree`） | → `cmd/lh-stop/main.go` | 「账本外的占用进程一律不动手，只报归属」是这条命令的全部安全性，Go 侧要复刻 `reportOrphans` 的**只念不杀**形制；rc 语义不变（只有端口复测算释放证据） |
| `scripts/doctor.mjs` | 320 行、八段自检（`checkNode` / `checkNpm` / `checkPnpm` / `checkPorts` / `checkWorkspaces` / `checkTooling` / `checkDistWritable` / `checkContract`，外加 `loadShared` 与 `FALLBACK`） | → `cmd/lh-doctor/main.go` | 四处必抄面 + 一处**跨语言不可搬**面：见 §9.6 项 4 |

### 9.4 产物落点、clean 与忽略面

- **落点**：四枚统一落 `dist/gateway/`（沿用 §1.3 三条现读依据，对四枚同样成立）。目录名语义随第 2/3/4 枚变窄（`dist/gateway/` 里装着 dev / stop / doctor 启动器）是**可接受的命名债**；改名 `dist/bin/` 要同批改 §1.3 反例段点名的四处，属一次动作、不属两批。**本件冻结的是「只有一处映射」**：产物目录 + 名字 + 平台扩展名只由 `scripts/build-go.mjs` 持有（对齐 DEC-43 的「声明位置」判据），薄壳与 doctor 都不得各写一份。
- **clean 关系**：现读 `scripts/clean.mjs:12` 的 targets = `["dist", "tsconfig.tsbuildinfo", "packages/shared/tsconfig.tsbuildinfo"]` ⇒ 根 `dist` 一条覆盖四枚产物，**无需为新增三枚启动器改该脚本**。但两点必须写清：① 根没有 `clean` 键（§9.1 行 15），「四枚随 clean 清空」现盘是**脚本能力**、不是**命令面事实**；② `go.sum` 与 Go 构建缓存不在任何 clean 面内（现读 targets 无相关项），切换批若引入 `go clean -cache` 语义要显式加一条，别指望根 `dist` 带走它。
- **忽略面**：现读 `.gitignore` 第 3 行的 `dist/`（不带前导斜杠）覆盖任意层级 ⇒ 新产物**不需要**新增忽略规则（本轮用 `git check-ignore -v` 对 `dist/gateway/lh-dev.exe` 实测，命中 `.gitignore:3:dist/`）。同轮实测 `go.sum` 命中 `.gitignore:31:go.sum`——**这条忽略本身是缺陷**，见 §9.8。
- **扫描面**：现读 `scripts/lib/repo.mjs` 的 `BUILD_OUTPUT_PATTERNS` 含 `^dist\//` ⇒ 产物不会被 `npm run lint:repo` 当源码扫；而 `TEXT_EXT` 不含 `.go` ⇒ 四枚 `main.go` 与 `internal/launch` 的源码今天对三族敏感形态**零覆盖**（§8 项 5 未拍板前，这条盲区从「网关一件」扩大到「启动器四件」）。

### 9.5 npm 薄壳的三种形制（只有一种不动既有谓词面）

| 形制 | 写法 | 现读谓词后果 | 采否 |
|---|---|---|---|
| (a) 纯 exec 产物路径 | `"dev": "dist/gateway/lh-dev"` 或 `"dev": "dist/gateway/lh-dev.exe"` | `test/dev-entrypoint.test.mjs` 的 `/^node scripts\/[a-z-]+\.mjs/`（意图是「必须指向仓内 runner」）**必红**，要翻正；且 Windows 少 `.exe` 起不来、写 `.exe` 则 POSIX 断 ⇒ 要么拆两枚键（违反「键名不变」），要么放弃跨平台 | **不采** |
| (b) **极薄转发脚本（推荐）** | 新增 `scripts/run-go.mjs`，只做四件事：解析产物目录 + 可执行名 + 平台扩展名 + 缺产物时打印「先跑 npm run build」并非 0 退。**不含端口、旗标语义、横幅、账本** | 五枚键的值形如 `node scripts/run-go.mjs dev --no-gateway`，**逐条命中现读谓词**：`^node scripts/[a-z-]+\.mjs` 仍真（`run-go` 合法）、`stub` 仍含 `--source stub`、`dev:overlay` 仍不匹配 npm→npm 的 `brokenForward`、`start:gateway` 仍含 `--serve`、键数仍 ≥ 22 | **采** |
| (c) 保留 `.mjs` 做真转发 | `scripts/dev.mjs` 继续承担 argv 编排、只把网关子进程换成 Go 产物 | 与裁决原文「不是两套并存」相抵（旗标语义会同时活在 `.mjs` 与 Go 两处），且 §5.3 表里那五处必抄面一个都没消掉 | **不采**，除非用户按 §9.7 项 g 改判 |

**(b) 的两条硬约束**（写进 switch 棒验收口径）：

1. **失败形制必须可读**：干净克隆没跑 build 时，薄壳**不得**把 OS 的「不是内部或外部命令 / ENOENT」原样抛给用户。这条职责在形制 (b) 下只有两处可放（薄壳或 `lh-dev`），**只能放一处**——推荐 `lh-dev`（理由见 §9.7 项 e），薄壳只做「产物名不存在 → 指路 npm run build」这一句，因为它是平台名解析的副产品。
2. **argv 必须原样透传**：`scripts/lib/dev.mjs` 的 `VALUE_FLAGS` / `BOOL_FLAGS` 集合是靶，薄壳不得吞旗标（本仓 README 已把 npm 吃 `--` 的历史写成「已知限制」；现读 `splitArgs` 的三条拒参正是为堵「以为换了端口、服务仍落默认端口」而写的）。⇒ 机检建议：薄壳侧留一条用例断「`run-go.mjs` 把 argv 逐字交给产物」，与 §9.6 项 1 的 Go 侧用例配对，两枚缺一不可（只有配对才同时证活两层）。

### 9.6 连带受影响面（点名到符号）

**项 1 · `test/dev-entrypoint.test.mjs`（现读 13 条用例）逐条去向**——下表 **11 行承载 13 条**（两枚「参数转发」并一行、两枚「实跑 / 归属复核」并一行）；处置分布 = 搬 Go 10 枚 + 重写或换靶 3 枚。

| 用例（按标题符号指代） | 现读锚 | 裁决后的红形制 | 处置 |
|---|---|---|---|
| 根脚本表：dev / stub / stop 就位… | `keys.length >= 22`、`/^node scripts\/[a-z-]+\.mjs/`、`/--source stub/`、`brokenForward`、`/--serve/` | 形制 (b) 全绿；(a) 下第二条与第五红 | **重写谓词**：把「必须指向仓内 runner」重述为「必须指向仓内薄壳或 Go 产物」，**不得整条删**（它挡的是 AC-A-02 的「两条命令内起起来」） |
| dev 账本不落仓库 | `devStatePath("/tmp/x") == "/tmp/x/live-layout-dev/state.json"` | Go 的临时目录与 Node `os.tmpdir()` 在 Windows 上不同串（`%TEMP%` vs MSYS `/tmp`）⇒ 路径形制一变，`lh-stop` 与旧 `stop.mjs` 互相找不到账本 | **搬 Go**（`internal/launch`），并在同批把「路径必须落在仓库外」这条反空臂一起搬（现读该用例自带反证臂） |
| 参数转发 / 参数转发反例（两枚） | `splitArgs`、`viteServeArgs` 不含 `apps\|overlay` 段 | Node 侧谓词失去调用面 | **搬 Go**：`go test` 对 `internal/launch` 跑同名判据；Node 侧只留 §9.5 约束 2 那条「薄壳不改写 argv」 |
| 横幅地址与 vite input 表同源：五枚入口 | `parseOverlayEntries(read("apps/overlay/vite.config.ts"))` 断键集 `index,probe,ops,preview,editor` + 三条反证臂 | 提取逻辑搬 Go 后，Node 侧这枚用例变成**测死码**；Go 侧若自己写死五枚名单，就成了端口表之后的**第二份表**（DEC-44 明禁的形状） | **必须重写**：入口清单改由 §6.2 的 `launchers` 族承载（推荐），或 Go 复刻同一提取谓词 + 三条反证臂同形制搬过去。**不得**只删 Node 臂而不立 Go 臂 |
| runner 不写死端口表的值 | 正面 `assert.match(runnerText(rel), /DEFAULT_PORTS\|LOOPBACK_HOST/)` 扫 `scripts/dev.mjs` + `scripts/lib/dev.mjs`；负面 `scanned` 四枚 `.mjs` | 删 `.mjs` ⇒ `readFileSync` ENOENT **红**；留死码 `.mjs` ⇒ **静默绿**（假绿：谓词管的那条路径已不在运行面上）——本仓最坏的一类 | **换靶**为三值对账：`packages/shared/src/ports.ts` ↔ §6 契约件 `ports` 族 ↔ Go 侧常量（现读盘上已有 `internal/contract/ports.go`）。**被扫清单必须显式含 `.go`**，且由该用例自己 `readdirSync` 枚举 `cmd/` + `internal/`——不要等 §8 项 5（`TEXT_EXT` 是闸门面，与此独立）。保留那条「谓词失效：写死端口也不会红」反空臂，换靶后重取一次读数 |
| 网关横幅逐字取用 | `parseGatewayBanner` + 散文里的 `ws:` 不算横幅 | 随 `internal/launch` 搬 | **搬 Go**（§4.6 的横幅四键是同一批判据，别在 Go 侧分两处） |
| 换端口不许静默 | `originMismatchNotice` | 同上 | **搬 Go** |
| 占用播报带角色 | `occupiedWithRole` + `ROLE_BY_FILE` 五键 | 同上；且 `ROLE_BY_FILE` 是第三份入口名单的诱惑 | **搬 Go**，角色表随 `launchers` 族进契约件 |
| stop 的指纹比对分隔符无关 | `commandMatchesFingerprint`、`pidFingerprint("gateway") == "dist/gateway/main.js"` | 裁决后指纹串必须变成产物名；**Windows 带 `.exe`、POSIX 不带**，且命令行大小写与斜杠不一 ⇒ 归一化规则要扩到扩展名轴 | **搬 Go + 加一臂**：新增「带 / 不带 `.exe` 的同一枚产物必须命中同一指纹」的反证（现读只有斜杠轴） |
| dev 的 CLI 面 | `spawnSync(node, ["scripts/dev.mjs", "--help"])` 断 rc 与建议行 | spawn 目标随裁决换 | **改 spawn 目标**（Go 产物），或整枚转 `go test`。**不要**改判据强度 |
| 实跑：一条 dev 起两条进程…stop 释放端口 / stop 的归属复核（两枚） | 系统分配空闲端口起真进程、照抄区逐串可达、`stop` 后端口复测；另一枚断指纹不符的 PID 不动手 | **本节最容易漏的验收面**：切换期 Go 写的账本 JS 读不了、JS 写的账本 Go 也读不了 ⇒ 这**不是**用例缺陷，是切换批的硬约束。混用会留下常驻进程 | 两枚**整臂同批**转 Go；同批立一条「账本格式（路径 + JSON 字段名 + 指纹串）单源」对账（§9.3 纪律 2）。转 Go 之前**不得**删 `.mjs`（否则 Node 侧这两臂变 ENOENT 红而 Go 侧还没有臂＝覆盖真空） |

**项 2 · `apps/overlay/test/gateway-inject.test.mjs`（现读 6 条，其中 3 条被裁决打到）**——工单与本件第一轮都没点名：

- 常量 `DEV_RUNNER = join(REPO_ROOT, "scripts", "dev.mjs")`，用 `readFileSync` 当**文本**读。
- 用例「vite 配置与 dev 脚本确实接线」断 `runner.includes("env: { ...process.env, LH_GATEWAY_PORT: String(gatewayPort) }")`——**逐字钉一句 JS 源文本**，Go 产物永远满足不了；同用例还断 `runner.includes("LH_GATEWAY_DISABLED") == false`（禁豁免开关，现读该注释写明「那条口子会让本文件的判据变成可选」）。
- 用例「env 缺省时注入指默认端口…」断 `devRunner.includes(inject.GATEWAY_PORT_ENV)`，并按 `name.startsWith("build")` 扫两份 `package.json` 禁构建侧自己转发端口。
- 处置：判据换成**运行期证据**——起 `lh-dev --gateway-port <free>`，从 dev server 真交付的 HTML 里读注入串，断端口 == 传入值（这才是「转发」的可判形状）；或让契约件承载 env 键名做常量对账。**不得**为了让这两条绿而在薄壳里留一行假的 `LH_GATEWAY_PORT` 字面（那会把「薄壳不含启动逻辑」的裁决解释面直接破掉）。构建侧那圈 `startsWith("build")` 扫描**不受影响**（`build-go.mjs` 的键名仍以 `build` 开头，须确保它不转发端口——本轮现读它还不存在，属 impl 棒的自证项）。

**项 3 · `test/dev-entrypoint.test.mjs` 与 `test/repo-scan.test.mjs` / `test/room-refs.test.mjs` 的静态 import**：现读 `test/dev-entrypoint.test.mjs` 在模块作用域 import `../scripts/lib/dev.mjs` 的 12 枚符号与 `../scripts/lib/proc.mjs` 的 4 枚。⇒ 裁决**不授权**删 `scripts/lib/{dev,proc}.mjs`：删了该件整枚在解析阶段红（不是断言红）。`lib/{repo,scan}.mjs` 另被 `test/repo-scan.test.mjs`、`test/room-refs.test.mjs`、`scripts/{generate,lint}.mjs` 共用，属门面、不动。

**项 4 · `scripts/doctor.mjs` 的八段自检搬进 `cmd/lh-doctor` 后的等价性**（四处必抄 + 一处不可搬）：

- `checkWorkspaces` 里硬编码的 `expected` 表含 `@soforge/live-layout-gateway → apps/gateway`，**FAIL 级**：撤 `apps/gateway` 与改这张表**必须同批**，否则 `npm run doctor` 开局即 FAIL（裁决只是换了谁写死，没换这条因果）。⇒ 推荐把期望表改由契约件驱动，不在 Go 里再写一份。
- `FALLBACK` 里已经写死 `{gateway:5310, devServer:5173}` 当 shared 未构建时的兜底 ⇒ Go 侧再来一份就是第三份表，靠 §9.6 项 1 的三值对账钉。
- `checkDistWritable` 的存在性探针写死 `dist/gateway/main.js`（且只 INFO、永不 FAIL，属「改了也看不见」那类）⇒ 换成产物名清单，来源同 §9.4 那一处映射；红证要另找（现盘无 FAIL 级承载）。
- `checkTooling` 现列 typescript / prettier / vite；裁决后 Go 工具链要不要进来属 §8 项 4（未拍板前 `lh-doctor` 不得静默加检查项，否则 P-1 的判据在无人改 docs 的情况下变了）。
- **不可搬的一面**：`loadShared` 用 `await import("@soforge/live-layout-shared")` 读 TS 产物，`checkContract` 再打印 `ENVELOPE_VERSION` / `HUD_SLOTS` / `METRIC_KEYS` / `TOKENS` 计数。Go 无法 import TS 产物，而这条现在是 AC-A-02「doctor 端点集合与 T-4.4 清单逐项一致」的承载件之一 ⇒ 处置：`lh-doctor` 只报 Go 侧事实，「契约常量可读」那枚 PASS 改由 §6 对账闸门承担，并在 docs 面把 AC-A-02 的这句判据换承载件重写（**登记为待翻正句，见项 5/6**）。附一条本轮现读更正：docs/04 AC-A-02 通过句写着「四个可用端点含配置台 `apps/console`」，而现读 `apps/` 只有 `gateway` 与 `overlay`——**`apps/console` 不存在**，本机运营面现读是 `ops.html` 那一枚（见附录 A.3 项 6）。

**项 5 · AC-A-02 的前提变更（`[人工]`，docs/04:35–39）**：

- 现读方法句：「在干净克隆仓库中照文档执行安装与启动，**不额外全局安装任何工具**」——Go 路线下这条**直接冲突**：语言工具链成为新的全局前置（§8 项 3/4 只讨论了要不要报，没讨论它推翻了 AC-A-02 的措辞）。⇒ 二选一：把该句改成「除语言工具链外不装任何全局工具」（并把 Go 版本下限写进 README 与 `lh-doctor`），或改走 §8 项 3 的另一侧（产物入库，代价已列）。**列 §9.7 项 f 请用户拍板，本件不替用户定。**
- 现读该条还要求「`npm run doctor` 的端点集合与 docs/03 T-4.4 清单逐项一致（不得两边各写一份）」+「启动横幅地址与实际可访问地址一致」+「文档命令清单与实际一致」⇒ 裁决保住「键名不变」这一面，但**端点集合的来源**在 `lh-doctor` 里必须是契约件（否则 doctor 自写一份 = 第六份表）。
- 失败形制（本轮按源码推演，**未实跑**，与 §6.5 同标注）：薄壳 exec 不存在的产物 ⇒ Windows 下是一句 OS 级「不是内部或外部命令」、rc 非 0 但**不指路**；这与本仓「FAIL 必带下一步动作」的既有口径不一致。⇒ 形制 (b) 的「缺产物指路」不是锦上添花，是 AC-A-02 的组成部分。

**项 6 · 文档面要翻正的句子（逐处点名，本棒不改）**：

- README：启动章三条命令（`npm install` / `npm run dev` / `npm run stop`）**命令文本不变**；要改的是脚本表里 `start:gateway` 那行的现值句（写着 `node dist/gateway/main.js --serve`）、端点段那句「不带 `--serve` 只打印一次状态」的载体名、「已知限制」段关于 npm→npm 转发的两句（形制 (b) 后限制面变了）、六道门表的「构建」行（含 Go 构建）。
- docs/04：**P-1** 的输出判据（现读「输出 Node/npm 版本与端口占用；Vite 与 workspaces 可解析；失败项附下一步动作」——`lh-doctor` 要逐面复刻，且「Vite 与 workspaces 可解析」这一面在 Go 侧怎么判属新契约，见项 4）；**P-0 / P-2 / P-3 三行不变**（命令名未动）；AC-A-02（项 5）；AC-A-56 步骤① 的载体名；B-1 步骤 3 的「产物面」载体名。
- docs/03：T-4.4 状态段那句「`dev:overlay` 改为 `node scripts/dev.mjs --no-gateway`」与「新件 `scripts/dev.mjs` 471 行、`scripts/stop.mjs` 175 行」的**现状句**、以及「端口只取 `packages/shared/src/ports.ts`（runner 里不写死端口表的值，I4 锁）」——三处按新载体重写（本棒只登记）。T-5.1 的真机清单**不必**改命令（裁决收益），但「复用既有探针入口」那句里的地址来源仍照横幅。**顺带登记一条已漂的现状读数**（本轮 Node 读盘行数）：`scripts/dev.mjs` 现读 **479** 行而非 docs/03 写的 471，`scripts/stop.mjs` 现读 175 行（同值）、`scripts/doctor.mjs` 现读 320 行——行数是会随轮次漂的那类数，本件不为它开新号，只提示 switch 棒按现读翻正。
- 新增一条 DEC（号需写时现算）：把「手动测试启动面归 `cmd/`、npm 键降为薄壳」写成决策件，含 §9.5 被拒的两种形制与 §9.7 的拍板结果。

### 9.7 仍需用户拍板的新项（不在 §8 那 8 项里）

| 字母 | 决策 | 本件推荐 | 不选另一侧的代价 / 影响面 |
|---|---|---|---|
| a | `npm run gen` 算不算「手动测试启动命令」？ | **不算**（写盘、无进程），留在 npm | 若算：`cmd/lh-gen` 成第 5 枚，且 `scripts/generate.mjs` 的 `ARTIFACTS` 表要搬 Go ⇒ §6 的对账失去「生成者 ≠ 校验者」的形状（TS 定义面投影改由 Go 产，漂移方向只剩一侧可查） |
| b | 根要不要补 `clean` 键（现读 22 键无此键，脚本实体在盘）？ | **补**一条 `"clean": "node scripts/clean.mjs"`，并把 `packages/shared` 那条 `node -e` 形制一并换成同纪律 | 不补：§1.3 与 §9.4 的「产物随 clean 清空」只能按 `node scripts/clean.mjs` 叙述，README / docs/02 现有那句 `npm run clean` 是假的（本轮已现读确认） |
| c | `cmd/lh-doctor` 要不要旗标（如 `--json`）？ | **先无旗标**，与现盘 `doctor.mjs` 同形制 | 加旗标 = 新契约面，必须随批进 §6.2 与 P-1 判据；不加则未来加时要改验收文案 |
| d | 薄壳选 (a) 纯 exec 还是 (b) 极薄转发脚本？ | **(b)**（§9.5 表里现读谓词收益那列） | 选 (a)：Windows / POSIX 扩展名分叉要拆键（违反「键名不变」）或放弃跨平台，且脚本表用例两条谓词要翻正 |
| e | 「缺产物时先自动 build」放薄壳还是 `cmd/lh-dev`？ | **放 `lh-dev`** | 放薄壳：薄壳就含业务，与「每枚 `main.go` 只解旗标 / 薄壳只转发的」裁决解释面冲突；且 Go 里 spawn `go build` 会把工具链依赖藏进启动路径。放 `lh-dev` 的代价：`npm run dev` 首次运行要等一次 Go 编译，`GATEWAY_WAIT_MS`（现读 20000）够不够要现跑一次才算数 |
| f | Go 工具链成为新前置 → AC-A-02「不额外全局安装任何工具」怎么改？ | 改成「除语言工具链外不装任何全局工具」，Go 下限同时进 README 与 `lh-doctor` | 不改：AC-A-02 从「通过」变「按字面必不通过」，验收棒会把它记成失败项（现读该条判据句逐字是这么写的） |
| g | 「不是删掉 `.mjs`，也不是两套并存」的解释确认 | 本件按「**npm 键保留、`.mjs` 不再是运行路径**」执行；`.mjs` 物理去留推荐**留一个评审周期并从命令链摘出**（与 §8 项 2 同姿势，可逐字撤销） | 若用户要「同批删」：先按 §9.6 项 1 末行把那**两枚实跑臂**转 Go 再删，否则 Node 侧 ENOENT 红、Go 侧无臂 = 覆盖真空。若用户要「`.mjs` 继续转发」：那是形制 (c)，与裁决原文相抵，请点名。**落地（2026-12-24，用户裁「同批删」）**：前提条件早已满足——§9.6 项 1 那两枚实跑臂在 switch-3 就搬进了 `go test`（`cmd/lh-dev` 的 `TestDevHappyPathWritesLedgerAndCopyArea` 与 `cmd/lh-stop` 侧对应臂），所以删除不产生覆盖真空；`scripts/dev.mjs` / `stop.mjs` / `doctor.mjs` / `lib/proc.mjs` 四枚同批删（`proc.mjs` 的十枚导出现役载体是 `internal/proc`），`test/dev-entrypoint.test.mjs` 的被扫 targets 换成 `scripts/run-go.mjs`。**唯一偏差点名**：`scripts/lib/dev.mjs` 未删——它仍被 `scripts/lib/contract-pack.mjs`、`test/contract-pack.test.mjs:67`、`test/dev-entrypoint.test.mjs:36` 引用，是契约件生成器与 Node 对账套件的构建期投影面（不在运行路径），文件头角色已按此改写。 |
| h | 三枚旁路（工作区级 `dev` / `preview` / `apps/gateway` 的 `start`）要不要同批收口？ | `apps/gateway` 的 `start` 随 §8 项 2 撤；overlay 的 `dev` / `preview` **保留**但 README 加一句现状：绕过 runner 起的 dev server 不会转发注入位环境变量，注入会指默认端口 | 全收口：`cmd/` 要长出第 6/7 枚去包 vite 自带的工具，属把裁决范围扩到「非网关面」；不收口又不在 README 写明，用户会以为所有手动入口都受横幅纪律约束 |
| i | `--port` 这枚「能用但不在文档里」的别名怎么办？（现读细节见 §9.2） | **保留别名，并把它补进 `USAGE_LINES` 与「可用：…」那句**——别名已被用例钉住，删它才是破坏性变更 | 照搬不对称：用户照 `--help` 抄不到 `--port`，而文档与用例都在用它（工单说 P-3 是 `npm run test:only`、现读那格其实是条件式，同族）。另一可选形制是 Go 侧只认 `--dev-port`、把 `--port` 当未知旗标拒——那会让现盘等价断言红，属**改契约**不是改文案，需随批进 §6.2 |

### 9.8 现盘风险登记（只登记，本棒不改任何非己路径）

- **Go 面全部未入库**：`git ls-files cmd internal` 现读为空，porcelain 有 `?? cmd/`、`?? internal/`、`?? go.mod` 三条 ⇒ 此刻做干净克隆拿不到 Go 源，AC-A-02 的「两条命令」腿必红。切换批的前置第一条是把这些路径落跟踪。
- **`.gitignore` 现读尾部 `"# go "` + `"go.sum"`，且文件无尾换行**：忽略 `go.sum` 破坏依赖校验和的可复现性（无 `go.sum` 时 `go build` 需现网重算，CI 与离线机器行为不同），注释行还带一个尾随空格。⇒ 交 review 判为缺陷；本棒不碰该文件。
- **该件被并行轮次改写过、本件的两处行锚末轮复验过**：`.gitignore` 的 mtime 在本轮读数之间前进过（现读 `2026-12-23T10:24:20.566Z`），但内容按本轮末次通读仍是 31 行、第 3 行 `dist/`、第 31 行 `go.sum`（无尾换行）⇒ §9.4 与 §9.8 引用的 `git check-ignore -v` 命中串本轮重跑过两次、结果一致。另附一条**取数方法警告**（我自己踩过）：验「`.gitattributes` 里没有 `*.exe binary`」不能用 `/\.exe|binary/` 这类或匹配——该件第 8–16 行有九条 `binary` 规则（png / jpg / jpeg / gif / webp / ico / woff / woff2 / pdf），或匹配会假命中。正确判据是搜 `exe` 这个 token（现读**不在**该件里，文件 mtime `2026-12-16T03:05:08.625Z` 未随本轮变）⇒ §5.4 与 §8 项 3 那句「没有 `*.exe binary` 规则」仍然成立。

- **两枚 0 字节 YAML 探针**：`config/config.yaml` 与 `config/config.local.yaml`（现读各 0 B，mtime 落在 impl 轮次窗口内），`git check-ignore -v` 现读**两条都不被任何忽略规则命中** ⇒ 一旦有人 `git add -A` 就会入库。且本轮 grep 现读 `cmd/` + `internal/` 对 `yaml` **命中 0 处**、`internal/paths/paths.go` 的 `ConfigFile` 仍是 `config/overlay.config.local.json` ⇒ 这两枚文件不对应任何已知代码路径，属孤儿探针；`config.local.yaml` 名字含 `.local.` 但不落在 `.gitignore` 的 `*.local.json|jsonc|txt|bak` 四条形制里，`config.yaml` 连 `.local.` 段都没有（DEC-56 是关于写盘副本名的裁定，本件不把它扩解成配置格式裁定）。⇒ 建议 impl / review 棒删除，或补一条 `*.local.yaml` 忽略形制并解释「为什么多一种配置文件」；本棒不代删（非我的路径）。

---

### 9.9 遗留键退役补记（2026-12-25，DEC-97；本件 §9.5 / §9.6 的「键名不变」句自本条起作废）

本件 §9.5 采形制 (b)、§9.6 项 1 与 §9.1 普查表都写着「五枚 npm 键名一律不变」。**那句只在 switch 批内成立**，且它钉的是「switch 批不得顺手改名」，不是「键名永不可动」：2026-12-25 两批之后键集变成——新增 `dev:live` / `dev:console`（`--only` 单端启动），删除 `dev:overlay`（overlay 时代的键名，DEC-82 / DEC-83 已把应用与产物改名 live）/ `start:gateway`（TS 网关时代的 `start:` 前缀）/ `build:go`（switch-1 与 `build:gateway` 并存留下的重复名）。替代形制与代价逐条见 `docs/02` **DEC-97**。

不受影响、仍然成立的三条：① §9.5 形制 (b) 的薄壳边界（`scripts/run-go.mjs` 不含端口 / 旗标语义 / 横幅 / 账本）——本轮只删 npm 键，没动 runner；② §9.6 项 1 的仓内脚本谓词 `/^node scripts\/[a-z-]+\.mjs/`——六枚在册启动器键仍逐条命中，`test/dev-entrypoint.test.mjs` 的「坏转发」判据反而从钉一枚键改成钉整张表；③ §9.1 项 17 的裁决——工作区级旁路 `npm run dev --workspace …` / `npm run preview --workspace …` 仍留在 npm、不迁 Go，本轮没碰。

- **`--serve` 换了承载点（要点名）**：§9.2 与 DEC-43 靠 `start:gateway` 键值里写死的 `--serve` 兜住「看着成功、其实没起服务」。键删了，兜底只剩 Go 侧 `cmd/lh-gateway/main.go` 的 `if has(argv, "--serve")` 分派与 `cmd_test.go` 那条「不带 --serve 却起了服务」的锁；真机步骤（`docs/04` AC-A-56 ①）已改成显式带 `--serve` 的薄壳直调。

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

## 附录 A.3：本轮修订（`cmd/` 启动器裁决轮）——上一版失效读数点名清单

按「就地加注、不改写历史读数」的规矩，下面每一条都在原处留了「修订轮」注、这里只给索引与作废理由（供 review 棒逐条比对）：

1. **件首「现读基准：工作树 `57dacd3`（`git status --porcelain` 为空）」** → 整句作废。现盘 HEAD `d5aa93c`，porcelain 六条（` M .gitignore` / `?? cmd/` / `?? go.mod` / `?? internal/` / `?? config/config.yaml` / `?? config/config.local.yaml`，本轮 `git status --porcelain` 实跑）。第一轮那些读数**不重取**——它们记录的是一轮真实快照，重取会把「第一轮的结论凭什么成立」抹掉。⇒ 同一条 porcelain 本轮又读了一次，**变八条**（多出本件自身与 ` M package.json`，`.gitignore` 进了索引）；以件首那条末读为准，本行六条是本件正文写作时的快照。
2. **§1.2 现读事实第一条「`cmd/` 与 `internal/` 在工作盘上存在且为空」** → 作废。本轮现读：47 个 `.go`（34 非测试 + 13 测试，`func Test*` 143 枚），`internal/` 九枚包，`cmd/` 只有 `lh-gateway`。同节第二条（未入库）**继续成立**，且本轮多一条：`go.mod` 也是 `??`。⇒ 本轮末次又读一次得 49（34 非测试 + 15 测试，`func Test*` 161 枚），目录名集合未变、`internal/launch` 与 `internal/proc` 仍不存在（细节与「计数不作判据」的说明在 §1.2 第二条子项）。
3. **§1.3 依据 3 的触发方式「随 `npm run clean` 一并被清」** → 调用面作废、结论不变：根 scripts 现读 22 键里**没有** `clean`，清空能力只能按 `node scripts/clean.mjs` 叙述。⇒ 本件第一轮这一句是**照 `docs/02-技术方案.md` 抄的**（该件确有一处写 `npm run clean`），照抄未复算是我的方法错——本轮起按「引用前重算」补上。
4. **§5.1 / §5.3 中「留在 `.mjs` 里改」那一族处置**（`scripts/dev.mjs` 改 `GATEWAY_ENTRY`、`scripts/stop.mjs` 「逻辑不改」、`scripts/doctor.mjs` 四处点名改）→ **作废为处置、保留为行为清单**：三枚 runner 整枚进 `cmd/lh-dev` / `cmd/lh-stop` / `cmd/lh-doctor`。表内那些符号（`pidFingerprint` 字面、`splitArgs` 拒参散文、`expected` 工作区映射、`checkDistWritable` 探针）仍然是必抄面，**没有被撤销**。
5. **§5.5 的 `internal/<十个包>/…`** → 作废为「九枚」。第一轮那句是我自己数错（§1.2 那张清单列的就是九行），盘上现读也是九目录——**不是**现盘变了。已在原处改注，并按纪律登记为「初稿自错」而非「现盘变更」。
6. **本轮新登记的跨文事实（第一轮未涉及，登记在此避免被读成推翻旧句）**：docs/04 AC-A-02 的通过句写「四个可用端点（overlay / gateway / ops / 配置台 `apps/console`）」，而本轮现读 `apps/` 只有 `gateway` 与 `overlay`——**`apps/console` 不存在**，本机运营面现读是 `ops.html` 那一枚。本棒不改 docs/04，交 switch / review 棒翻正。
7. **§8 项 1（Go 模块路径待拍板）→ 已被现盘取代**：本轮现读 `go.mod` = `module github.com/iMocking/live-layout-plugins` + `go 1.27`，与第一轮推荐**逐字一致** ⇒ 该项状态从「待拍板」变「已落盘但未入库」。§8 表里那一行保留原文作历史。
8. **本轮工单给的 P 组三行 → 实测四行**：docs/04 现读 P-0 `npm install` / P-1 `npm run doctor` / P-2 `npm run build && npm run typecheck` / P-3 一条**带条件的**判据句（现读单元格原文含「现盘跑 `npm run test:only`；`npm run audit:bundle` 是 M4 的 T-4.2、2026-12-16 现读根 scripts 里没有该键」），且该件的交付记录格式块写着「前置：P-0 … P-3 通过 __ / 4」并明写「P 组的编号是表行，不是 AC-A-NN / B-N 式条目」。工单漏了 P-0、并把 P-3 简化成单条命令——**不要照工单抄**。
9. **本轮未复核、因此不得当现态引用的面**：§2 归属表、§3 契约冻结清单、§4 端点清单、§7 播出面读数第一轮那批（`packages/shared/src` 与 `apps/gateway/src` 的文件数、envelope 字段表、40891 / 69 的余量对）。它们对应的源文件本轮没有重读（本轮实测 `dist/` 产物 mtime 仍是 `2026-12-23T07:32:1xZ` 那一族——`dist/gateway/main.js` 07:32:15.839Z、`dist/gateway/index.js` .840Z、`dist/gateway/hub.js` .843Z、`packages/shared/dist/server.js` 07:32:14.960Z、`dist/overlay/index.html` 07:32:17.247Z，与件首第一轮写的构建时间同一次 ⇒ 播出面与契约读数**没有被这两轮的实现改动动过**）——**引用前仍须现算**，件首的编号纪律行管着它们。

## 附录 B：本件的停止条件与自证

- **改动面**：本件新建的唯一文件是 `docs/design/go-gateway-migration.md`（`docs/design/` 目录此前不存在，现读 `docs/` = 四份编号件 + `design/`）。未改任何既有文件、未写 Go 代码、未提交 git；`git status --porcelain` 本件末轮复跑仍只有 `?? docs/design/` 一行。所有读数都是**只读**取得（`Read` / Node `readFileSync` / `readdirSync` / `git ls-files` / 已存在的 `dist/` 产物），**没有跑过任何一道闸门命令**（`npm run build` / `gen:check` / `typecheck` / `lint` / `npm test` 均未在本会话内执行），因此本件里所有关于「会不会红」的推断都是**读谓词与读断言推出来的，不是跑出来的**——§6.5 已按此标注。
  - **修订轮加注（上一句自本轮起部分作废）**：「没有跑过任何一道闸门命令」被本轮推翻——工单本轮点名要两条实跑 rc，已跑且**只跑这两条**：`node scripts/lint.mjs` **rc=0**（汇总尾行逐字「结果：全部通过（10 条检查）」，本轮读数为源码面 143 个文本文件 / 排除构建产物 83 个 / 跳过本机忽略文件 1 个 / 规则 9 条 + `color-single-source`）、`npx prettier --check docs/design/go-gateway-migration.md` **rc=0**。⇒ 但后者**不构成「本件格式合规」的证据**：现读 `.prettierignore` 含 `docs/` 一条，prettier 那句 `All matched files use Prettier code style!` 是**零命中**的绿，不是检过了的绿。别把这两个 rc 抄成「本件过了两道门」。`build` / `gen:check` / `typecheck` / `npm test` / `go build` / `go test` 本轮**一条都没跑**，§9.6 与 §9.7 里所有「会不会红」仍是读谓词与读断言推出来的。
- **自查清单（本件实际跑过的机检；修订轮重跑并重取）**：① 全仓测试用例按行首锚定复算 = 32 文件 / 469 条（两轮同值，与 README 声称一致），§5.4 与 §9.6 引用的就是这把尺——`test/dev-entrypoint.test.mjs` 现读 **13 条**、`apps/overlay/test/gateway-inject.test.mjs` 现读 **6 条**；② 本件引用的 **46 枚** `DEC-` / `REQ-` / `T-` / `AC-A-` / `B-` / `P-` 标识符（第一轮是 44 枚，§9 新增引用后重算）逐一在 README + 根 `package.json` + 四份 docs + 三处源码目录 + 三处测试目录 + `scripts/` + `config/` 的语料里做存在性回扫，**缺失 0 枚**；③ 本件全部 Markdown 表格按「转义感知的竖线切分」逐表核列数，本轮重跑 **bad tables = 0**（197 行、含 `\|` 转义的行现读 4 行，表内命令字面量已计入）——并且换了一把**独立的尺**复算：把两字符序列「反斜杠+竖线」先整体替换成哨兵再按裸竖线切分，与正则后视断言法**逐行同值**（197/197 一致）。加这条是因为本轮出现过一次假红：我用 `new RegExp` 拼同一枚模式时反斜杠层级写错（`\\\\` 落成两条而非一条），探针把 §3.1 与 §9.6 两张表报成列数不齐——**是探针坏了，不是表格坏了**。教训按本仓纪律登记：改判据前先换原语复现。④ 未替换标记扫描：本轮唯一命中是**本清单上一版自己把那组词形逐字列了出来**（自指计数，本仓已踩过），该自指枚举已从本句移除——现在这条判据的写法是「按仓内常用的那组词形扫，字面不在本件列出」，重跑时除本句外 0 命中；⑤ 本件 CR 计数 0、无 BOM、文件尾有换行（Node 读盘，与 `crlf-or-bom` 那条 PASS 同轴）；⑥ 27 行配置字段表是跑 `packages/shared/dist/server.js` 的 `OVERLAY_CONFIG_FIELDS` 现导出的，不是手抄；⑦ **节号与字母项的交叉引用自查**（修订轮新增）：把本件所有 `§N` / `§N.M` 引用与标题集合对账，唯一不解析的是 `docs/02` 的节号 `§10`（已就地改成「该件自己的 §10，标题『事实与来源』，本轮现读该标题在盘」并写明本件只到 §9）；`项 a`–`项 i` 九枚逐一回扫本件表格行，**九枚都有定义行**（写引用时它们是承诺，不确认就是空头）。附一条**探针口径警告**（我自己第一版踩了）：本件二级标题写成 `## 9. 标题`（号后带句点），提取标题号的正则若不吞那个句点，就会把 `§1`…`§9` 整批报成「无匹配节」——假红 9 条。改成正则 `/^#{2,3}\s+(\d+(?:\.\d+)?)\s*[.、]?/` 后重跑，未解析引用只剩 `§10` 那一条（即上面那句指 `docs/02` 的）。另加一条形状自查：本件裸 `---` 分隔符 10 枚、相邻重复 0 处（修订轮插入曾造出过一次双分隔符，已并掉）。
- **修订轮的 git 事实（不写会随轮次漂的本件行数 / 字节数）**：本件已被 Leader 随 `d5aa93c`（提交标题「docs: 新增网关 Go 迁移规格件（契约边界与切换面冻结）」）**入库**，故本轮改动在 porcelain 里是 ` M docs/design/go-gateway-migration.md` 而不是第一轮的 `?? docs/design/`。同轮 ` M package.json` 是**别的棒的 hunk**——现读该 diff 只有一行（`"version"` 由 `0.0.0` 改 `0.26.1223`），scripts 面未变（本轮重读仍 22 键、仍无 `clean` 键，故 §9.1 的行 9 / 行 15 结论不受影响）。本棒**未 stage、未提交**（工单未授权，且工作树正被并发写）；要落跟踪请由 Leader 按阶段收口单独提一笔 docs 提交，并按 append-only 纪律走**新提交**而非改写 `d5aa93c`。
  - **收口前的末轮 git 读数（与本件写作时的六条不同，两值都保留）**：porcelain 八条 = `M .gitignore`（**已进索引**，`M ` 而非 ` M` ⇒ 并行棒 stage 了它，本棒没碰）+ ` M docs/design/go-gateway-migration.md` + ` M package.json` + `?? cmd/` / `?? config/config.local.yaml` / `?? config/config.yaml` / `?? go.mod` / `?? internal/`；`git diff --numstat` 的非本件两枚 = `.gitignore +3 −0`、`package.json +1 −1`。本件**不自报自己的行数与 diffstat**（写完最后一句就会变，属自指读数），验收时请按 `git diff --numstat -- docs/design/go-gateway-migration.md` 现读；本轮末读落在「新增两百多行、删十行内」这个量级，只作「改动幅度对得上 §9 那一节的体量」的粗校验，不作判据。
- **未闭合（诚实版，下游不要当已完成）**：① §6.5 臂 1 的连带红**未实跑**（本棒不跑门禁），故默认主臂选臂 2；② §7.2 的字节读数只覆盖本机当前产物，换构建即失效，必须现读；③ 桩源逐位对齐（§4.7）在 Go 侧能否复刻 32 位溢出语义，是 impl 棒的第一次自证项，做不到就走 digest 契约件那条退路；④ `test/build-outdir.test.mjs` 换成 Go 落点判据后，那道门对 overlay 那一半的覆盖不变、对 gateway 那一半是**重写而非继承**，等价性要由 switch 棒的注入红证现场立（§6.5 未覆盖它）。
  - **修订轮新增欠账（本轮只到「读盘 + 读谓词」，没有一条是跑出来的）**：ⓐ §9.5 形制 (b) 的薄壳**尚未落码**（`scripts/run-go.mjs` 是我建议的新件，现读盘上不存在），所以「薄壳把 argv 逐字透传」那条配对机检目前只是设计，两臂都不存在；ⓑ §9.6 项 1 末条那个跨 runner 账本互不收的失败**未实跑复现**（本轮没起任何常驻进程），它是按现读的 `devStatePath` / `pidFingerprint` 字面推出来的；ⓒ §9.7 项 e 里「Go 冷启动一次编译要多久、`GATEWAY_WAIT_MS` 20000 够不够」需要一次实跑才有读数，本件**不给估数**；ⓓ `cmd/` 与 `internal/` 未入库（§9.8 首条）⇒ 本件对 Go 侧文件名的任何引用都只属本机盘快照，干净克隆上不可复现，下游要按入库后的树重取；ⓔ §9.1 行 17 那条「`vite preview` 的默认端口在端口表外」是按 `DEFAULT_PORTS` 现读两键推的，vite 实际默认值本件**没有实跑读数**，写它只是为了说明「端口表外的入口存在」。

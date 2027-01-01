# 控制台美术层重设计 · 「暗 · 操作台」单档样机（DEC-98 起草，待签核 → **2027-01-01 翻正：美术层已落码，见下方状态注**）

> **状态注（2027-01-01，DEC-91 / DEC-92 登记批）**：件头三句现读仍分别写「DEC-98 起草，**待签核**」（`:1`）、
> 「本批**代码零落**：`apps/console/src/layouts/console.css`…与 `apps/console/src/legacy/ops/ops.css`…本批一字未改」
> （`:5`）、「**签核后才动**」（`:6`）——三句都是 2026-12-25 上午那一轮（样机 + 规格稿）的读数，**按现盘已过期，原句一律保留不抹**。
> 现读：美术层已随 **`b2b9e79`** 入库（2026-12-25 16:26，`feat(console): 运营面美术层落到「暗 · 操作台」（DEC-98）`），
> `git show --numstat` 现读三件 = `apps/console/src/layouts/console.css` **+196 −84**、`apps/console/src/legacy/ops/ops.css`
> **+380 −149**、`apps/console/src/legacy/ops/rundown.ts` **+1 −1**（合计 +577 −234；`--stat` 栏上那两枚 **280 / 529 是「改动行数」= 增删之和，不是新增行数**，
> 引数时按本注这组写），diff 里 `lh-ops-fs-ui` 命中 **8** 次。其后 `0c31877`（2026-12-27「全新『直播工作台』后台界面」）
> 与 `de6fd39`（2027-01-01「参数配置」页）又各改过这两件，所以本稿 §2 / §5 的 `ops.css:NNN`、`console.css:NNN` 锚点
> 要按那之后的盘面重读。**仍未闭的三格照实留**：① **DEC-98 至今没有自己的 `### DEC-` 条目**（`docs/02` 现读缺号 95 / 96 / 98，
> 本批按令不给它立、也不冒领它的号）；② 预留验收件 **AC-A-76 仍未立**、**`REQ-62` 同样未立**（`docs/01` 现读最大号 REQ-58）；
> ③ §11 的 **Q1～Q10** 待拍板项没有一条带「已裁」字样，§12 第 6 格那七枚未落码页的界面层仍归 `docs/03` 的任务面。
> ⇒ 本件此刻的准确说法是「**美术层已落码（`b2b9e79`），但 DEC-98 的登记条目与验收件仍未立**」。
> 〔**2027-01-01 追认批把上面那三格翻正（原三句保留不抹）**：**① 已闭**——`docs/02-技术方案.md` 现读已有 **DEC-98** 条目（与 DEC-95 / DEC-96 同批补入；`grep -c '^### DEC-'` 现读 **119** 枚、最大 **DEC-119**、无缺号）。**② 改口而非闭**——`AC-A-76` 的预留由用户裁**撤销**，缺号 **作废、永不复用**（不立验收件），`REQ-62` 同样不立且作废（`docs/01` 现读最大 **REQ-58**、`^#### REQ-` **58** 行）。**③ 已闭**——§11 的 Q1～Q10 逐枚有结论，见该表 2027-01-01 注。⇒ 本件此刻的准确说法改为「**美术层已落码、DEC-98 已登记、十条待拍板全部有结论、验收件按裁不立**」。本批同样不代用户扩写裁决。〕
> 本注只翻正「待签核 / 代码零落 / 签核后才动」这三句，**不代用户签 §11 的十条**。相邻两处同族过期句已在
> `docs/02-技术方案.md` DEC-107 内就地加注（`:1255` 的「DEC-98 仍是草案」与 `:1270` 的「DEC-98 草案」——那两处比本注更难看：
> DEC-107 的落文提交 `8747674` 是 2026-12-27 21:33，**比 `b2b9e79` 晚两天**，属写下时即漏改）。

样机：[docs/design/mockups/console-restyle.html](./mockups/console-restyle.html)（双击即开；现读 **3,967 行 / 206,235 字节 / sha256 前 12 位 `385b4b0e3be4`**）。
截图：`docs/design/mockups/shots/`（本机取证件，按 `.gitignore` 不入库，克隆里没有）。
本批**代码零落**：`apps/console/src/layouts/console.css`（现读 234 行，与 HEAD 无差异）与 `apps/console/src/legacy/ops/ops.css`（现读 506 行）本批一字未改；后者当前带别批未提交的 hunk（DEC-95 卡 A 凭据面，`git status` 现读 ` M`），所以本文件里所有 `ops.css:NNN` 都按**脏盘现读**行号取，与 `git show HEAD:` 的版本会差那一坨。
签核后才动。编号取现盘最大值往后一枚：`DEC-97` / `REQ-61` / `AC-A-75` 是本轮实测最大值（全仓活扫，含未跟踪件，样机与本文件除外），本稿占 **DEC-98 / REQ-62 / AC-A-76**。〔2027-01-01 追认：只有 **DEC-98** 这一枚真占了号（登记进 `docs/02`）；**`REQ-62` 与 `AC-A-76` 随撤预留一并作废**——美术层不立需求条也不立验收件，两枚缺号不复用。原句保留。〕
`DEC-98` 目前只出现在样机、截图与本文件里，没和别人在飞的批次撞号。

## 1 · 裁决

| # | 议题 | 结论 | 来源 |
| --- | --- | --- | --- |
| 1 | 样机里的颜色从哪来 | **只重组现令牌通道**——不新增色源、不加生成面、不开豁免 | 用户选「只重组现令牌通道（推荐）」 |
| 2 | 画几档美术路线 | **只深画一档：暗 · 操作台**（不做三档对比板） | 用户选 |
| 3 | 画到哪几屏 | 外壳 + 左栏 + 一枚代表页（12 弹幕台账） | 用户选（**已被第 5 条取代**） |
| 4 | 交付件形态 | **样机 HTML + 本规格稿**，落码等签核 | 用户选 |
| 5 | 范围扩到全部工作台界面 | 主题组 01～09 + 运营组 10～20 共 **20 屏**全画，沿用已签的色道与尺度，不重开路线对比 | 本轮指令「继续补上全部工作台界面」 |
| 6 | 补截图 | Browser 面板已开 → 逐屏出图，落 `docs/design/mockups/shots/` | 本轮指令「把样机这几屏的截图补上」 |

第 5 条不是风格改判，是把同一套语汇铺满：新页一律复用 §5 的尺度与 §4 的色道分工，只有「本页独有的件」（名单行、日志行、开关行、卡片栅、额度条、画布预览）新画，逐屏清单与新增件见 §6。

## 2 · 现盘事实（本轮逐条实测，规划的前提）

1. **颜色只有一个来源**：`packages/shared/src/tokens.ts` → `npm run gen` → `packages/stage/src/tokens/tokens.css`（GENERATED 头见 `tokens.css:1-3`，`gen:check` 逐字节比）。生成的色道共 **十枚**：`tokens.css:5-24` 的 primary / secondary / glow / ink / ink-dim / surface / surface-alt / degraded / alert / probe-border。
2. **闸门扫得到样机**：`scripts/lint.mjs` 的 `colorFindings()` 把 `docs/**.html` 一起扫，白名单只有两枚路径——所以样机里写不出色值字面量，也不该写。唯一放行的 rgba 形制是 `rgba(var(--lh-<name>-rgb), α)`。
3. **控制台没有 CSS 层主题**：`data-lh-theme` 与 `prefers-color-scheme` 全仓活扫 **0 命中**。皮肤只在 JS 侧（`packages/shared/src/theme.ts` 的 template × style preset × overrides）且只作用于上屏层，本机层外壳永远是 cyber 默认档。**这条限定了本稿的天花板**：美术层的可变面是「样式表本身」，不是「换一张皮」。
4. **本机层的尺度是从画布令牌折算的**：`ops.css:26-28` 用 `--lh-font-xs`（18px，为 1920 画布定的）乘 0.72 / 0.85 / 1 得 12.96 / 15.3 / 18px，页面基准取 15.3px（`ops.css:45`）。一套给 1080p 推流的尺子被拿来当本地操作台的正文尺寸——这是现在「松、大、稀」的根因，不是配色问题。
5. **结构线是紫的**：`ops.css:31` 把 `--lh-ops-edge` 指到 `--lh-hairline-stroke`（= secondary α0.5，`tokens.css:96`），于是每一根边框、分隔线、输入框都带紫；外壳同样（`console.css:36,105,130,154`）。
6. **橙被用了五处、语义互不相干**：`ops.css:34` 的 `--lh-ops-mark-warn` = degraded-fill（α0.5）同时喂 ① 计数 chip（`ops.css:89-92`）②「未落码」角标（`:188-191`）③ 自检「未接入」（`:324-326`）④ **非官方来源**（`:447-450`）⑤ 左栏脏计数（`console.css:117-118`）。降级与数据来源共用一个色，扫描时读不出「哪块出事了」。
7. **青也兼四职**：`ops.css:33` 的 mark = frame-stroke（primary α0.85）做按钮 hover 边框（`:246-248`）、焦点环（`:343-348`）、当前行左轨（`:410-412`）、自检「满足」（`:315-317`）；外壳的 hover / 当前位 / focus / 序号同色（`console.css:67-79,91-92`）。
8. **外壳尺**：左栏 208px（`console.css:29-30`）、条目 34px 高 / radius 8（`:53-60`）、角标是 radius 999 的胶囊（`:113`）、底栏与进程点（`:127-161`）。
9. **面板尺**：控件高 `calc(--lh-font-xs * 1.25)` = **22.5px**（`ops.css:242,273`）、单元格上下内边距 `--lh-ops-row-pad` = 3px（`:39,383`）、表体 12.96px（`:366`）、滚动区 `max-height: 56vh` + `thead` sticky（`:352-357,369-379`）。
10. **探针红不进本机层**：`--lh-color-probe-border` 的唯一消费者是 `apps/live/src/probe/probe.css:35,39`（上屏探活框）。本稿沿用这个边界，紫以外的第三枚红不引入。
11. **样机家族已有约定**（`mockups/console-shell.html` / `mockups/console-config.html` / `mockups/console-ledger.html`）：单文件自包含、`<link>` 生成的 tokens.css、`:root` 自造别名层、`.mockflag` 角标声明「未落码」。剥掉注释后这三件**加上本稿共四件**的 `transition` / `animation` / `@keyframes` / `color-mix(` / `<img` / `url(data:` 声明数都是 **0**——本稿按同一纪律写（这条判据必须剥注释，本文件自述句本身含这三个词）。
12. **代表页的页号不是我自造的**：`docs/design/danmaku-ledger-and-room-credentials.md:91-101`（DEC-95 卡 B）已裁「现有弹幕管理 → 弹幕台账，**12 页就地改造**（id 保留 `feed`，label/title 改）」，且明写「12 页整块换成台账」「与观众端滚动条无关」。本稿画的就是那条裁定落地后的 12 页形制；现盘该页仍是「普通弹幕（本机滚动）」（`apps/console/src/legacy/ops/pages.ts:66-72`，`landed: true`），台账化未落。
13. **左栏类名有测试锁**：`apps/console/test/routes.test.mjs:178-201` 锁 `lh-rail-caption` 存在、禁 `lh-console-top|lh-console-nav` 档名、禁活代码对用户说「顶栏」。落码时这些类名一个都不能改。
14. **左栏全集是 20 枚，两张表单源**：主题组九枚在 `apps/console/src/legacy/editor/sections.ts:20-28`（01～09，`09 分区显示` 带 `templateOnly: "classic"`），运营组十一枚在 `apps/console/src/legacy/ops/pages.ts:46-146`（10～20）。样机的栏内文案逐字取自这两张表——包括 12 页仍写「普通弹幕」（第 12 条那条改名还没落）。
15. **运营组十一枚里只有四枚落了界面层**：`pages.ts` 的 `landed: true` 现读 4 处（`:53` rundown / `:71` feed / `:116` storage / `:143` source），其余七枚 `false`（`:62,80,89,98,107,125,134`）。样机把这七枚画成完整形制，但每页页头带 `未落码 · 本稿拟形制` 角标、栏内带同名小标——拆页不能让没落的东西看起来像落了。
16. **面板标题与说明不在同一处**：九组的 title/desc 在 `apps/console/src/legacy/editor/main.ts:156` 的 `SECTION_META`，导航元数据在 `sections.ts`。分开写的理由写在 `sections.ts` 头注释：把面板文案搬进导航表会让整块编辑器内容进 console 入口 chunk。样机抄的是 `SECTION_META` 的说明句（如 09 页「经典分区 5 块区域的『填充』开关；悬停行可在预览里高亮对应分区」逐字）。
17. **主题组各页的项数是令牌集合的大小，不是我挑的**：色彩 9 行（`packages/shared/src/theme.ts:70-80` `THEME_COLOR_KEYS`）、透明度 6 行（`:81` `THEME_ALPHA_KEYS`）、模板 2 张（`:27` `TEMPLATE_KEYS` = cyber / classic）、风格预设 6 张（`packages/shared/src/tokens.ts:174` `STYLE_PRESET_KEYS`）、位图槽 **4 枚**（`theme.ts:95-99` 的 `background.image` + `:101-108` 的 `decor.left/right/figure`，`THEME_DECOR_KEYS` 在 `:111`）各限 60,000 字符、四枚共用总池 **180,000**（`:232,234`，`THEME_ASSET_TOTAL_MAX_CHARS = THEME_ASSET_MAX_CHARS * 3`——四张满额度装不进总池，7 页的额度条画的就是这条张力）、经典分区 5 块（`theme.ts:114` `THEME_REGION_KEYS`，几何在 `packages/stage/src/classic/classic.ts:21-27` `CLASSIC_LAYOUT`）。09 页每行右侧的几何后缀（`banner · 96,54 · 560×140` 等）逐字取 `CLASSIC_LAYOUT` 真值。
18. **一块一页是现盘机制**：十页同批写进 DOM、非当前页只带 `hidden`（`ops.css:131-139` 注释），靠 `ops.css:51-53` 的 `[hidden]{display:none!important}` 兜底才藏得住。样机沿用同一机制（脚本 `show()` + 同一条兜底，样机 CSS 的 `[hidden]` 规则）——落码时不需要新写可见性判定。
19. **预览栏只属于编辑器面**：现盘 `apps/console/src/layouts/ConsoleLayout.tsx:83-100` 把底栏快捷键块包在 `{onEditor ? … : null}` 里；样机的脚本按同一条判据（`viewOf(id)`）切预览栏的 `hidden`。**但样机把底栏做成常驻**（运营页也看得见快捷键），这条差异是行为变更，登记在 §11 Q9。
20. **12 页现盘不是表格**：`ops.css:359-361` 的 `.lh-ops-scroller--feed` 是一块 `max-height: 62vh` 的滚动区。台账化（九列表 + 翻页器 + 筛选）按 DEC-95 卡 B 才成立，本稿画的是落地后的形制。

## 3 · 本稿边界：一枚色源都不加

- 全部颜色 = 上面那十枚色道 + 它们的 `-rgb` 通道做 alpha 合成；本稿新增的是 **`--cn-*` 语义别名层**（样机 CSS 第 0 节，现读 **41 枚**唯一别名声明），每个别名都直接指向现通道，**没有一处色值算术、没有一处新色相**。尺度别名（`--cn-fs-*` / `--cn-g*` / `--cn-r-*`）同层，其中圆角三档仍从 `--lh-radius-sm|md` 派生。 **〔2027-01-01 用户裁：本格的边界照裁维持**——「不新增色源、不加令牌、不开豁免」继续有效（裁决面：色道纪律不破，橙与粉都继续吃既有色道）。落码形制与稿名有一处差：别名层**没有**用样机里的 `--cn-*` 族名，而是照 Q1 的建议扩既有的 `--lh-ops-*` 键——现读 `apps/console/src/legacy/ops/ops.css` 有 `--lh-ops-*` 声明 **46** 行（去重名 **42** 枚），`console.css` 与 `ops.css` 里 `--cn-` 前缀现读 **0 命中**；色源仍指 `:80 --lh-ops-mark-warn: var(--lh-color-degraded)` 与 `:81 --lh-ops-mark-bad: var(--lh-color-alert)`（后者 8 处用法）。⇒ 稿 §3 那句「41 枚唯一别名声明」是**样机 CSS** 的读数，不是落码件读数，两套数别混。〕
- 三件刻意不做的事：① 不往 `packages/shared/src/tokens.ts` 加令牌（会重生成 `tokens.css`，牵动播出面 `bundle-purity` 的字节口径）；② 不把 `COLOR_LITERAL_ALLOW` 从 2 枚扩到 3 枚给样机开口子；③ 不用 `exemptFiles` 类豁免位（本仓已知后门形制）。
- 若将来确实要新色相（例如一套中性冷灰），只有「加生成令牌 + 重跑 `gen` + 复测播出面余量」这一条路，见 §11 Q4。本稿不需要它——重组已够。

## 4 · 色道职责重排（撞色消解表）

| 色道 | 现盘用途 | 本稿用途 | 落码时要一并改的旧用法 |
| --- | --- | --- | --- |
| primary（青） | hover 边框 / 焦点环 / 当前行左轨 / 自检满足 / 外壳当前位 | 收为**「当前态」与「已通过」两族**：当前位（含栏内序号转青）、焦点环（左栏项 / 分段控件 / 输入 / 按钮 / feed 行 + checkbox 强调色）、主操作、链路已连 chip、台账当前行左轨、自检 `●`——**hover 不再吃青** | `ops.css:246-248`（hover 改中性抬起）、`:315-317`（自检满足改 ink 字 + 青点） |
| secondary（紫） | 每一根结构线（hairline-stroke）+ 左栏进程点 | **只剩两处**：「非官方来源」的底纹 + 内描边、左栏进程点 `lh-rail-dot`；紫一律不上正文——实测满值对裸页面底 4.51、对面板 / 左栏底 4.30、对页头底 3.88、对非官方 chip 自己的淡底 4.10，α0.85 时更低到 3.17～3.57（§8） | `ops.css:31`（`--lh-ops-edge` 改中性细线）、`console.css:36,105,130,154`（外壳四根紫线退 hair），进程点 `console.css:156-161` 留紫 |
| degraded（橙） | 计数 chip / 未落码角标 / 自检未接入 / 非官方来源 / 脏计数 | 五处搬走一处（非官方来源 → 紫）；其余仍是橙，语义收敛为「降级 + 两类弱态（未接入 / 未落码）」，弱态都另带 `○` / `◌` 字面——是否把角标也移走见 §11 Q2 | `ops.css:89-92,188-191,324-326,447-450` | 〔2027-01-01 用户裁（Q2 的结论）：**不移中性，橙继续一色三义**（真降级／字段未接入／这块未落码），消歧只靠 `○` 前缀与字面文案——现读 `ops.css:284` 的 `.lh-ops-tag--todo` 与其 `::before content: "○ "`（`:289`）就是这套；**新增色源那一案被否**。表里的 `ops.css:NNN` 锚点是脏盘当时读数，本批未重锚（该件其后又被别批改过）。〕
| alert（粉） | 危险按钮 / 自检不满足 / 校验失败行 / `badge--err` | **只表被拒与缺值**（danger 是否算同类见 §11 Q3） | `ops.css:261-263,319-321,414-416` | 〔2027-01-01 用户裁（Q3 的结论）：**danger 与「被拒／缺值」算同类，粉继续一色两用**，不拆成 ink + 二次确认弹窗；「退掉凸起底」随美术批已落。⇒ 本格「只表被拒与缺值」那句要连 danger 一起读。〕
| glow | 播出面辉光派生 | 外壳顶部那条**静态**扫描条渐变的一档（样机 CSS 第 1 节开头） | 无 |
| ink / ink-dim | 正文 / 弱文 | 拆成三档正文 + 一档装饰（§5.1、§8） | 无 |
| surface / surface-alt | 两层半透面板混用 | 页面底 = surface；输入框与空态凹槽反用 `surface` 读作内凹；层级改由 ink 叠加承担 | `ops.css:36-38` |
| probe-border | 上屏探活框 | **不进本机层**（照现状） | 无 |

## 5 · 尺度与排版 · 现→拟逐属性对照

样机侧一律按 **CSS 节名 + 选择器**指（行号会随注释增删移动）：样机 `<style>` 体分七节——0) 别名层、1) 外壳与左栏、2) 链路条与页头、3) 控件语汇、4) 表与翻页、5) 演示件、5b) 运营页共用件、5c) 主题组共用件、6) 窄窗。拟值列里带「实测」的是页内 `getBoundingClientRect` 读数，取证视口 1055×745 CSS（§8 末条）。

### 5.1 基础尺度（本稿最大的一档改动）

| 项 | 现值（file:line） | 拟值 | 样机 |
| --- | --- | --- | --- |
| 页面基准字号 | 15.3px = `calc(--lh-font-xs*0.85)`（`ops.css:27,45`） | **12.5px**（`--cn-fs-ui`，与外壳条目同值；实测栏内标签 12.5px） | 别名层 `--cn-fs-ui` |
| 字号阶梯 | 12.96 / 15.3 / 18 三档，全部从画布令牌折算（`ops.css:26-28`） | **10 / 11 / 12.5 / 13 / 15** 五档绝对阶梯（micro / cap / ui / num / title），不再折算 | 别名层 `--cn-fs-*` |
| 行高 | 1.45（`ops.css:46`） | 1.45（保留，`--cn-lh`） | 别名层 |
| 间距 | `--lh-ops-gap` 6px / `gap-2` 9px（`ops.css:29-30`） | **4 / 8 / 12 / 16** 四档（`--cn-g1..g4`） | 别名层 |
| 控件高 | 22.5px（`ops.css:242,273`） | **24px**（`--cn-ctl-h`；实测 `.lh-ops-btn` = 24）——比现盘高 1.5px 是为换 12.5px 字号后仍可点 | 别名层 + 第 3 节 |
| 表格行高 | 内容撑开（`td` 只有 3px 内边距，`ops.css:383`） | 声明 **26px**（`--cn-row-h`），台账行实测 **28.8px**、表头 27.2px——行内 chip 把行撑高 2.8px，落码时要么收 chip 的内距要么改声明 | 第 4 节 |
| 圆角 | 外壳 8px（`console.css:60`）+ 令牌 sm 6 / md 12（`ops.css:78,108,142`） | **chip 4px / 控件 6px / 面板 12px**，且 4px 由 `calc(--lh-radius-sm - 2px)` 从令牌派生 | 别名层 `--cn-r-*` |
| 等宽族 | `ui-monospace, "Cascadia Mono", "Consolas", monospace`（`console.css:83-87`） | 同一栈，抽成 `--ed-mono` 别名复用（本稿多加了 `"Courier New"` 兜底） | 别名层 |

### 5.2 表面与线（美术层的骨架）

| 项 | 现值（file:line） | 拟值 | 样机 |
| --- | --- | --- | --- |
| 层级做法 | 靠 `surface-fill` / `surface-alt-fill` 两层 α0.62 半透面板（`tokens.css:93-94`，`ops.css:37-38,109,144`） | **四级 ink 叠加**：base 0 → panel α0.022 → raised α0.045 → sunk α0.075；输入框与空态凹槽反用 `surface` | 别名层 `--cn-base/panel/raised/sunk-fill/well` |
| 上缘高光 | 无 | `--cn-bevel` = `inset 0 1px 0 rgba(ink,0.05)`，只给控件、页号码、读数条 | 别名层 + 第 2/3 节 |
| 结构线 | 紫 hairline（`ops.css:31`）+ 1px 实线（`console.css:36`） | **三档中性线**：hair α0.12（行分隔）/ line α0.20（控件边）/ line-strong α0.34（凹槽边、强调线），全部 ink-dim | 别名层 `--cn-hair/line/line-strong` |
| 表格外框 | `scroller` 带边框圆角（`ops.css:352-357`） | 台账容器同样带框，但线退到 hair；表体改 `border-collapse: separate` + `table-layout: fixed`（现盘是 collapse + 无列宽声明） | 第 4 节 `.lh-ops-ledger-wrap` |

### 5.3 左栏（外壳）

| 项 | 现值（file:line） | 拟值 | 样机 |
| --- | --- | --- | --- |
| 栏宽 | 208px（`console.css:29-30`） | **218px**（窄窗 178px）——214 时「翻牌候选与上屏」「操作与状态日志」各差 1px 被省略号吃掉末字，实测 `--rail-w` 生效后裁切消失 | 别名层 `--rail-w` + 第 6 节 |
| 品牌块 | 无（左栏直接从分组小字起） | 新增 `.lh-rail-head`：内联 SVG 记号 + 两行字块（零位图） | 第 1 节 |
| 条目 | 34px 高 / radius 8 / gap 2px / 栏内 padding 10 8 8（`console.css:33-34,58-60`） | **26px 高（实测）/ radius 4 / 内距 0 8 0 7** | 第 1 节 `.lh-rail-item` |
| 当前位 | 底 α(primary,0.13) + `inset 2px 0 0 primary`（`console.css:71-74`） | 同两条，底降到 **α0.07**，其余交给 `rail-num` 转青 + 文案转 ink | 第 1 节 `.lh-rail-item.is-on` |
| hover | 底 α(primary,0.07)（`console.css:68`） | **中性** `--cn-raised`（hover 不是「当前」，不该吃强调色） | 第 1 节 |
| 分组小字 | 11px / 600 / 0.14em / α0.72，无尾线（`console.css:43-46`） | **10px / 600 / 0.12em / α0.76 + 尾随细线**（`::after`），实测行高 24.5px | 第 1 节 `.lh-rail-caption` |
| 序号 | 18px 槽宽、`600 10px/1` 等宽、α0.62（`console.css:80-89`） | 同形制，色提到 faint 档（现值 α0.62 在左栏底上只有 3.98:1，见 §8） | 第 1 节 `.rail-num` |
| 角标 | radius 999 胶囊、min-width 16、α0.16 橙底（`console.css:108-118`，`--err` 变体 `:120-122`） | **radius 4 方角、17×17（实测）、等宽字**，橙底退到 α0.1 | 第 1 节 `.rail-badge` |
| 标签 | 9.5px + 1px 紫边（`console.css:99-107`） | **无框填充**：`--cn-raised` 底 + radius 3 + dim 字（实测 6.39:1；faint 档同位 4.97:1） | 第 1 节 `.rail-tag` |
| 底栏 | 10.5px / 1.7 / α0.62 + 紫顶线（`console.css:127-156`） | 10px / 1.8 / α0.76 + hair 线；`kbd` 去紫边改填充；实测整块 157.7px 高 | 第 1 节 `.lh-rail-foot` |

### 5.4 页头与说明带（ops 层）

| 项 | 现值（file:line） | 拟值 | 样机 |
| --- | --- | --- | --- |
| 页壳 | 1px 紫边 + radius 12 + `surface-fill`（`ops.css:141-146`） | 1px hair 边 + radius 12 + `--cn-panel` | 第 2 节 `.lh-ops-page` |
| 页头 | flex + 下边线，无底（`ops.css:148-155`） | 加 `--cn-raised` 底带（页头与表体之间要有台面） | 第 2 节 `.lh-ops-page-head` |
| 页号码 | radius 6 + `hover-bg` 底 + α 弱字（`ops.css:158-165`） | **24×24（实测）方角键帽**：`--cn-base` 底 + bevel + 1px line 外环 + 等宽 11px | 第 2 节 `.lh-ops-page-num` |
| 说明带 | 一整块圆角盒（`ops.css:106-116`） | **去盒，只留 2px 左轨** + 圆角走右侧；降级时轨道换橙 | 第 2 节 `.lh-ops-band` |
| 路由串 | `--lh-ops-fs-0` + ink-dim（`ops.css:173-177`） | 等宽 11px + α0.76 | 第 2 节 `.lh-ops-page-route` |
| 角标 | 1px 紫边胶囊 + ink-dim 字，`--todo` 另吃橙（`ops.css:179-191`） | **无框填充**：`--cn-raised` 底 + radius 3 + 等宽 10px + faint 字；`--todo` 保留橙底但加 `○` 前缀（色道未让位，见 §11 Q2） | 第 2 节 `.lh-ops-tag` |
| 页脚 | 1px 紫上线 + α 弱字（`ops.css:199-205`） | hair 上线 + 计数 `<b>` 转 ink + `▸ ` 分隔符 | 第 2 节 `.lh-ops-foot` |

### 5.5 控件语汇

| 项 | 现值（file:line） | 拟值 | 样机 |
| --- | --- | --- | --- |
| 输入框 | 1px 紫边 + `surface` 底（`ops.css:265-276`） | 1px line 边 + `--cn-well`（= surface，读作内凹）+ 1px 内上高光 | 第 3 节 `.lh-ops-inp` |
| 按钮 | 1px 紫边 + `hover-bg` 底（`ops.css:234-244`） | **无边框填充键帽**：transparent 边 + `--cn-raised` + bevel + 600 字重 11px | 第 3 节 `.lh-ops-btn` |
| hover | 边框转青（`ops.css:246-248`） | 底转 `--cn-sunk-fill`（不吃强调色） | 第 3 节 |
| 主操作 | 无独立档 | 新增 `.lh-ops-btn--primary`：`--cn-accent-soft` 淡底 + 1px `--cn-accent-edge` 边 + 青字。青淡底在样机里共 **9 处**声明，全属「当前 / 已开启 / 已通过」一族：左栏当前位、主操作键、来源「开放」chip（`.lh-ops-dm-src--open`）、三态「已设」、台账当前行、画布开启槽、卡片当前位、缩略线框填充块、开关滑钮 | 第 3 节 |
| 危险键 | 只把字染红，仍与常规键同底同边（`ops.css:261-263`） | `.lh-ops-btn--danger` **退掉凸起底**（实测：留底 5.02:1、退底 5.56:1——退底的理由是形制区分，不是对比度） | 第 5c 节 |
| 禁用 | `opacity: 0.6`（`ops.css:250-254`） | 不用 opacity 压整件（会把底纹一起压掉），改字色 α0.62 + `not-allowed` | 第 3 节 |
| 焦点环 | `outline: 2px solid mark`（`ops.css:343-348`） | 同形制（2px + offset 1），色收归 `--cn-accent` | 第 1/3 节 |
| chip | 1px 紫边胶囊（`ops.css:73-82`） | **无边填充** + 前缀 2px 状态短杠（`::before`），态色只上短杠与 `b`；实测字 11px | 第 3 节 `.lh-ops-chip` |
| 输入宽 | `calc(--lh-font-xs*4)` / `*7`（`ops.css:278-294`） | 阶梯脱开画布令牌后改定值：`--time` **72** / `--dt` **168**（datetime-local 压到 72 只剩一枚箭头）/ `--num` **84** / `--num2` **62** / checkbox **14×14**；20 页的种子位另给内联 92（10 位房间号） | 第 3 节 + 第 5b 节 |
| 空态 | 一行弱字（`ops.css:470-474`） | **虚线内凹槽**（dashed line-strong + `--cn-well` + 16px 内距），无插画、无位图 | 第 3 节 `.lh-ops-empty` |
| 拒绝回执 | 无（现盘失败只在 console 里留一条） | 新增 `.lh-ops-refusal` 整行说明（pink 左轨 + `rejected` 字符道 + 恢复路径），并联动链路条上的「被拒」chip | 第 3 节 + 演示件 A |

### 5.6 表与翻页

| 项 | 现值（file:line） | 拟值 | 样机 |
| --- | --- | --- | --- |
| 列宽 | 只锁首列与两处 `calc(xs*3)`（`ops.css:387-395`） | **`<colgroup>` 逐列定宽 + `table-layout: fixed`**；台账九列实测声明 = **160 / 80 / 88 / 250 / 150 / 114 / 88 / 134 / 146**，合计 1,210，与 `#ledger-table{min-width:1210px}` 同值（不给下限 fixed 会把正文列压到 0 宽） | 第 4 节 |
| 表头 | sticky + `surface` 底（`ops.css:369-379`） | 保留 sticky，底转 `--cn-raised`、字 10px / 0.08em / α0.76 | 第 4 节 |
| 数字列 | 无对齐约定 | `.is-num` 右对齐 + `tabular-nums` | 别名层 + 第 4 节 |
| 当前行 | `active-bg` 底 + 2px 青内轨（`ops.css:406-412`） | 同两条，底走 `--cn-accent-soft`（0.07） | 第 4 节 |
| 翻页器 | 无——现盘 12 页是滚动区不是表格（`ops.css:359-361`），整块换成台账后按 DEC-95 要「正常表格 + 分页器 + 筛选条件」（`docs/design/danmaku-ledger-and-room-credentials.md:93`） | **档位驱动**：可达窗口 5,000 行，每页 50/100/200 改的是可达页数；跳页越界 → 一条 `bad-params` 回执，不改当前页 | 第 4 节 + 脚本 |

## 6 · 屏幕清单（20 屏 + 两块演示件）

「新增件」列 = 该页相对 12 页已建立的语汇**第一次出现**的档名（脚本按 DOM 逐节取类名差集，非手写）。

| 号 | id | 页标题（样机） | 现盘态 | 本页新增件 | 截图 |
| --- | --- | --- | --- | --- | --- |
| 12 | `feed` | 弹幕台账（落库归档） | 已落滚动区、台账化未落（DEC-95 卡 B） | 基准页：链路条 / 四态档位 / 九列台账 / 翻页器 / 拒绝回执 / 来源 chip | `p12-feed.png` |
| 10 | `rundown` | 当日计划 | 已落 T-2.2 | 读数行 `.lh-ops-read*`、时间列 `--time`、`.lh-ops-btn--danger` | `p10-rundown.png` |
| 11 | `filterlist` | 不上屏名单 | 未落码 T-2.4 | 名单行 `.lh-ops-list*`、`chip--ok`、`tag--todo`、小节题 `.lh-ops-sec` | `p11-filterlist.png` |
| 13 | `audio` | 提示音与阈值 | 未落码 T-2.6 | 两列 `.lh-ops-cols/.lh-ops-col`、控件行 `.lh-ops-ctlrow`、`--num2`、上传位 `.lh-ops-drop` | `p13-audio.png` |
| 14 | `pin` | 翻牌候选与上屏 | 未落码 T-2.5 | 三态字面 `.lh-ops-state--set/--ph`（`--miss` 已在 12 页） | `p14-pin.png` |
| 15 | `diag` | 链路与诊断 | 未落码 T-2.7 | 只读两列读数、`chip--ok`（帧率标「令牌声明值」） | `p15-diag.png` |
| 16 | `recovery` | 跨场次持久化与重启恢复 | 未落码 T-2.8 | 恢复 N/N 读数 + 三态字面 | `p16-recovery.png` |
| 17 | `storage` | 数据落库 | 已落 DEC-88 | 纯读数页（无表、无控件），`chip--ok` | `p17-storage.png` |
| 18 | `control` | 链路控制 | 未落码 REQ-29（G2 未达前只读） | 动作键组 + `--danger` + 只读态说明 | `p18-control.png` |
| 19 | `log` | 操作与状态日志（本机层面板，非网关日志） | 未落码 T-2.1 | 日志行 `.lh-ops-log/-t/-m` | `p19-log.png` |
| 20 | `source` | 直播数据源（本机层热改） | 已落 DEC-91 + DEC-95 卡 A | 自检三档 `.lh-ops-check--ok/bad/none`、`.lh-ops-lbl--inline` 复选、种子位 92px | `p20-source.png` |
| 01 | `template` | 版式模板 | 已落码 | 卡片栅 `.lh-ops-cards/.lh-ops-card` + CSS 线框缩略 `.lh-ops-thumb` | `p01-template.png` |
| 02 | `preset` | 风格预设 | 已落码 | 卡内色点 `.lh-ops-dots`（六张 = `STYLE_PRESET_KEYS`） | `p02-preset.png` |
| 03 | `colors` | 色彩 | 已落码 · 现盘默认组 | 色道行 `.lh-ops-hex*`（九行 = `THEME_COLOR_KEYS`，值位不印十六进制） | `p03-colors.png` |
| 04 | `metrics` | 圆角与线宽 | 已落码 | 滑器+数字成对 `.lh-ops-pair`、只读徽标 `.lh-ops-lvl--ro` | `p04-metrics.png` |
| 05 | `alpha` | 透明度 | 已落码 | 六档滑器 + 合成预览色块（= 令牌合成结果，可当验收位） | `p05-alpha.png` |
| 06 | `fonts` | 字体 | 已落码 | 字体栈实时预览 `.lh-ops-fp/--disp` | `p06-fonts.png` |
| 07 | `media` | 背景与立绘 | 已落码 | 额度条 `.lh-ops-bar/.lh-ops-pool`、贴图行 `.lh-ops-media*`、分段 `.lh-ops-seg` | `p07-media.png` |
| 08 | `content` | 文案与列表 | 已落码 | 两副骨架分支并列、超限计数 `.lh-ops-charn--over`、`chip--bad` | `p08-content.png` |
| 09 | `regions` | 分区显示 | 已落码 · 仅 classic | 开关行 `.lh-ops-sw*`（几何后缀取 `CLASSIC_LAYOUT`）+ 共用预览栏 `.lh-ops-stage/.lh-ops-canvas` | `p09-regions.png` |
| — | 演示件 A | 状态档位阶梯（每态一条非色道） | 不落码 | `.cn-demo` / `.cn-states` | `p00-legend.png` |
| — | 演示件 B | 令牌映射图例（「不新增色源」自证件） | 不落码 | `.cn-legend` / `.cn-sw--*` / `.cn-scale` | 同上 |

## 7 · 落码面与演示件的分界

样机 CSS 第 5 节（`/* ===== 5) 本稿新增的两块演示件 ===== */` 起，到 5b) 之前）是两块评审用演示件的样式——`.cn-demo` / `.cn-states` / `.cn-legend` / `.cn-sw` / `.cn-scale`——**不属于落码面**；对应 DOM 是 `<main>` 尾部两个 `<section class="cn-demo">`（演示件 A 在 `<!-- 演示件 A -->` 注释后、演示件 B 在 `<!-- 演示件 B -->` 注释后）。签核后落码只搬 CSS 第 0/1/2/3/4/5b/5c/6 节的声明。
`<script>`（`<body>` 之后、`</body>` 之前那一段）同理：它只做切页、切状态档位、翻页守卫、复制/还原回执四件事，落码后由 React 状态驱动。样机里唯一保留的常驻 JS 语义是「非当前页 `hidden`」与「预览栏只在编辑器视图出现」（§2 第 18、19 条）。

## 8 · 无障碍读数（本轮实测，附算式与口径）

- **算式**：WCAG 2.1 相对亮度（sRGB 通道 `c/255`，≤0.03928 取 `c/12.92`，否则 `((c+0.055)/1.055)^2.4`；`L=0.2126R+0.7152G+0.0722B`；对比 `(L1+0.05)/(L2+0.05)`）。
- **口径**：α 先从叶子沿祖先链逐级合成到页面底（`--lh-color-surface` = `#0B1220`），**分母是该节点自己合成后的底**，不是父元素的底；只统计「有直接文本 + 未被 `display:none` 藏掉 + 宽高 > 0 + 未禁用」的节点，逐页驱动（点栏内条目切页后再扫）。比值两位小数、不四舍五入到整档。
- **取证视口 1055×745 CSS、dpr 1.5**（in-app Browser 面板的当前视口，§9 的截图同视口）。
- 全量读数（本轮末次跑，对象 = 交付的这份 HTML）：**逐页驱动 20 屏**（点栏内条目切页后现扫，非当前页靠 `hidden` 天然不计入）、**可见启用文本节点 4,630 枚 / 去重 1,015 组**（键 = 页 id + 标签 + 类名前 40 字符 + 字号）**/ 低于 4.5:1 的 0 组 / 最低 4.55:1**（`source` 页 `.rail-badge--err` 的 10px 数字——它压在「当前位」的青色淡底上，同一枚角标在非当前项是 5.20:1，青底吃掉 0.65 档），次低 4.56:1（各页页头 `.lh-ops-chip` 11px）。逐页最低值落在 **4.55～4.97** 之间（`source` 4.55、多数页 4.56、`fonts` 4.65、`content` 4.67、`alpha`/`colors`/`media` 4.97）。禁用件内的文本节点 41 枚、最低 **3.57:1**（`pin` 页「翻牌」；`media` 页「清除」3.65:1），按 WCAG 1.4.3 豁免；装饰字形（`⊘` / `▸` / `○` 前缀、画布槽位框）按 1.4.11 只需 3:1。
- 四档正文色在**实际宿主**上的读数（不是理想单层；宿主底由 `getComputedStyle` 逐级合成）：

| 宿主（实际叠层） | ink | dim（α0.9） | faint（α0.76） | mute（α0.62） |
| --- | --- | --- | --- | --- |
| `.lh-ops-page`（panel 叠 base） | 16.26 | 7.00 | 5.34 | 3.98 |
| `.lh-ops-page-head` / `.lh-ops-chip`（raised 叠 panel 叠 base） | 14.69 | 6.39 | **4.97** | 3.78 |
| `.lh-ops-btn` / `.lh-ops-card` / `.lh-rail-item.is-on`（raised 或 accent-soft 叠 panel） | 14.19 | 6.19 | **4.84** | 3.70 |
| `.lh-ops-drop`（虚线说明位，sunk 叠 panel） | 13.45 | 5.90 | **4.65 ← faint 下界** | 3.60 |
| `.lh-ops-inp`（井位 = surface 裸值） | 17.05 | 7.29 | 5.51 | 4.05 |

- 由这张表定下的取值：**α0.62（`--cn-mute`）不当正文色**——它在每一种宿主上都是 3.6～4.05，只留给禁用件与装饰字符。`--cn-faint` 的下界是虚线说明位上的 4.65:1，α 由 0.72 提到 0.76 之前同一位只有 4.33:1（同一次提档：页头 chip 4.61→4.97、按钮 4.49→4.84、页面底 4.92→5.34、井位 5.06→5.51）。
- **紫不做正文色**是本稿的硬约束而非风格选择：secondary 满值只在裸页面底上勉强 4.51，对面板 / 左栏底 4.30、对页头底 3.88、对非官方 chip 自己的淡底 4.10；α0.85 时四档为 3.57 / 3.45 / 3.17 / 3.32。故「非官方来源」的紫只上底纹 + 内描边，文字用 ink。
- 状态外显三条都不靠色：`●` / `◌` / `✕` 字形 + 文案（saved / placeholder / missing）+ 着色底纹，文字本身是 ink。
- **本轮被自己的读数推翻的两条**（写下来防止下轮再犯）：
  1. 旧 §7 报「57 组配对、55 组可用文本最低 4.61:1」——探针把半透明底当不透明底算，整体虚高约 2.6 档；换「先合成 α 再算」的探针后重扫，才暴露出 `--cn-bad` 文字在淡底上的真实余量。
  2. 本轮第一版全量扫描（含一条 `opacity!==1` 的额外合成支路、且没有宽度守卫）报「`.rail-tag` 4.43:1 不达标」，我据此把该处从 faint 提到 dim。按最终口径重测：faint 在该三层底上是 **4.97:1（达标）**，dim 是 6.39:1。改动保留，但理由换成「10px 状态标 + 它是『这页未落码』的唯一外显，要余量」——**不是**「faint 不达标」。同一版扫描还把一条只在 12 页可见的省略号单元格报成「20 页各裁一次」，因为漏了 `width>0` 守卫。

## 9 · 截图交付（本轮取证件）

目录 `docs/design/mockups/shots/`（本机取证件，按 `.gitignore` 不入库，克隆里没有），命名 = `p<页号>-<页 id>[<后缀>].png`，与 §6 的表一一对应。

| 组 | 件 | 像素（设备） | 口径 |
| --- | --- | --- | --- |
| 逐屏 20 件 | `p01-template.png` … `p20-source.png` | 1583×1218（= 1055×812 CSS，dpr 1.5）；`p20-source.png` 1583×1305（本页内容最高） | 注入解约束样式（`html,body,.lh-console{height:auto}`）后 `fullPage` 整页；演示件藏掉 |
| 代表页四态 | `p12-feed-{live,degraded,refused,empty}.png` | 1583×1118（= 1055×745，未解约束＝视口高） | 点 `.lh-ops-seg button[data-state=…]` 后取视口 |
| 演示件 | `p00-legend.png` | 1583×1970（= 1055×1313） | 解约束 + 两块 `.cn-demo` 可见，整页 |
| 窄窗 | `p21-narrow-860.png`（运营页）/ `p22-narrow-860-edit.png`（主题组 09 + 预览栏堆到下方） | 1290×1110（= 860×740 CSS） | 860×740 的 iframe 外壳件（`build/tmp/narrow*.html`），按 iframe 元素取图 |

- 为什么需要那步「解约束」：外壳是 `.lh-console{height:100vh}` +  outlet 内滚，不注入时 `documentElement.scrollHeight` 恒等于视口 745，`fullPage` 只会拿到视口那一屏。注入后 20 屏的文档高实测 812～870 CSS，截图与内容高等宽，**没有纵向截断**（逐页比过 `section.scrollHeight` 与截图高）。
- 已知限制：in-app Browser 的元素截图吃不到宿主视口以下（~745 CSS px），所以两张窄窗图只到首屏；860 视口下的溢出/裁切判据不靠图，靠页内测量（`scrollWidth-clientWidth` = 0）。
- 复现性：同配方重拍同一页得同尺寸（1583×1218），**但字节不逐字节相同**（重拍件与入库件差 ~150 B，且首轮入库件宽 1568 = 滚动条占位差异）——截图是取证件，不是哈希对象。
- 仓库现在跟踪 0 枚 PNG（`git ls-files | grep -c '\.png$'` = 0），`git check-ignore` 对这些路径 rc=1（没被忽略）。目录 `du -sb` 现读 **6,292,388 字节 / 27 件**，这么大一把二进制要不要进 git 是 §11 Q10。

## 10 · 样机核验与欠账（本轮实测）
〔**2027-01-01 追认批给本节的定位（原内容一律保留）**：用户裁把样机的地位定为「**示意，非施工图**」——样机里画出但落码没有对应实物的档名**不列为欠账、不补登记**。按本批现读的口径给一枚可复算的数：`docs/design/mockups/console-restyle.html` 里用到、而三件落码 CSS（`console.css` / `ops.css` / `editor.css`）没有定义的 `lh-*` 类名现读 **26** 枚；若把谓词收严成「只数 `lh-ops*` 前缀、且五件样机取并集」则 **22** 枚〔**枚数更正 2027-01-01（Leader 自纠）**：追认批上一版此处写 28，按本句谓词换四种提取法（`class="…"`／任意引号 `class=…`／`classList.*` 参数／`className=…`）都只得 **26**——样机 `lh-*` 名共 81 枚、缺集完全相同；放宽到「全文任意 `lh-*` 字面」得 109 枚名、缺 53，没有一种口径给 28〕（工单给的「24 枚」是第三种口径，同样不复现，只点名差异）。两处实测纠正：**`lh-ops-read-*` 那族其实存在**（`lh-ops-read` / `-k` / `-v` / `-r` 都在 `ops.css`，样机 `console-restyle.html:1156` 那处 `lh-ops-read-` 字面是**注释**，不是档名）；主题族 `lh-ops-cards` / `-thumb` / `-hex` / `-pool` 出现在**规格稿** `:176 / :178 / :182` 而不是样机，且在三件 CSS 里 0 命中。⇒ 结论不变（有一批稿面档名没有实物），数会随口径动，引用时先写谓词。〕

**已证（可复算）**

| 判据 | 读数 | 取法 |
| --- | --- | --- |
| 色值单一来源 | PASS | `node scripts/lint.mjs` → 结果「全部通过（10 条检查）」，含 `color-single-source`、`var-color-fallback`、`crlf-or-bom`、`resident-infinite-animation`、`browser-resident-loop` |
| 格式化 | PASS | `npx prettier --check docs/design/mockups/console-restyle.html` → 「All matched files use Prettier code style!」 |
| 零色值字面量 | 四件样机各 **0 处** | 同一脚本（`build/tmp/nulled.mjs`）剥 HTML/CSS 注释后正则数 `#[0-9A-Fa-f]{3,8}\b`：`console-shell` / `console-config` / `console-ledger` / 本稿 = 0 / 0 / 0 / 0。本稿另有 `rgba(` 35 处，全部是 `rgba(var(--lh-*-rgb), α)` 形制——这条由 `color-single-source` 判定，不靠正则 |
| 零动效 / 零位图 / 零 `color-mix` | 四件样机各 **0 条声明** | 同一脚本剥 HTML/CSS 注释后数 `transition\|animation\|@keyframes\|color-mix(\|<img\|url(data:`：四件全 0。**只能用剥注释版**——本文件 §2 第 11 条与本行的自述句里就含这几个词 |
| 档名覆盖 | 定义 148 / 使用 146；未定义 **0**；定义未用仅 `.lh-ops-dm` | `node build/tmp/inventory2.mjs`（把 `<style>` 里的选择器类名与 DOM 里出现的类名取差集，先剥注释） |
| 窄窗规则 | 三声明齐 | CSSOM 读到 `@media (max-width: 900px)` 的 `--rail-w: 178px` / `.lh-ops-band` 单列 / 预览栏改堆叠 |
| 无横向溢出 | 0 | 20 屏各自 `documentElement.scrollWidth - clientWidth` = 0（视口 1055 CSS） |
| 无意外裁切 | 1 处，且刻意 | 全量扫 `td` 的 `scrollWidth-clientWidth` + `text-overflow:ellipsis`：只有台账那条无 ULID 历史行（13px，带 `title` 兜底） |
| 表头随滚动可见 | `position: sticky` | 计算样式（`thead th`） |
| 四态切换 | 4/4 | 点 `.lh-ops-seg button`，读 `[data-el]` 可见集：`常态→tbody`、`降级→tbody+decl`、`被拒→tbody+refusal`、`空态→empty` |
| 翻页与越界守卫 | 通过 | 每页档位驱动可达页数：100→50 页、200→25 页、50→100 页；跳 20 生效；越界（999，以及档位收到 200 后跳 50）→ 现「窗口守卫越界 → bad-params」且**当前页不动**；首页/尾页时对应键 disabled |
| 预览栏归属判据 | 与现盘同源 | 切到运营页 → `#edit-stage.hidden === true` 且 `.lh-ops-pagerow` 去掉 `is-edit`；切回主题组恢复（脚本 `viewOf()`） |
| 复制回执 | 通过 | 点 `.lh-ops-copy` → ⧉ 转「已复制」，1200ms 后复位 |
| 脚本报错 | 0 | 页内 `window.onerror` 收集 + `listConsoleMessages({types:[error,warn]})` total=0 |
| 文本对比度全量扫描 | 4,630 节点 / 1,015 组 / **0 组 <4.5**，最低 4.55 | 见 §8（本轮末次跑）；禁用件内文本节点 41 枚、最低 3.57 按 1.4.3 豁免 |
| 截图无纵向截断 | 20/20 | 逐页 `section.scrollHeight` ≤ 截图高 ÷ 1.5（见 §9） |

**本轮为「画满 20 屏」而暴露并修掉的缺陷**（都是先把形制画错、再被测量逮住）

1. 台账 `<colgroup>` 缺下限：`table-layout: fixed` 把正文列压到 0 宽 → 补 `min-width: 1210px` 并让九列声明值之和等于它。
2. 时刻列与 `datetime-local` 共用一个宽度档：HH:MM 与「年/月/日 时:分」不是一回事 → 拆成 `--time` 72 与 `--dt` 168。
3. 08 页两副骨架分支并列画时挤在一行 → 改纵向堆叠（现盘一次只显示一副，样机并列是为了让评审看见分支集合）。
4. 20 页房间号种子位 10 位数被压成滚动框 → 该位内联 92px。
5. 画布预览里 4.8%～6.9% 高的槽位（title / metrics / status）放不下 10px 槽位名 → 新增 `.is-thin`（底对齐 8px）与 `.is-scrim`（安全区遮罩位）两档；改后逐框 `gapBottom ≥ 5.9px`。
6. 栏宽 214 时两枚 7 字标签各差 1px 被省略号吃掉末字 → `--rail-w` 218（窄窗仍 178）。
7. `.lh-ops-lbl--inline` 在样机里被用到但没有定义（它只存在于 `ops.css:329-334`）→ 补样机侧定义。
8. 四段死样式（`.lh-ops-bar--warn/--bad i`、整块 `.lh-ops-swatch*`、`.lh-ops-area`）定义了却没人用 → 删。
9. 09 页五行几何后缀误用了徽标档 `.lh-ops-lvl` → 换成专用 `.lh-ops-sw-g`。
10. 自检三档 `.lh-ops-check--ok/bad/none` 的着色规则漏了（现盘 `ops.css:315-326` 有）→ 补齐，`none` 取弱态（它是「本机层没有字段源」，不是失败）。
11. `.lh-ops-media > i` 占位符在凹槽底上只有 4.23:1 → 提到 dim（实测 5.28:1）。
12. `.rail-tag` 由 faint 提到 dim（读数与理由见 §8 第 7 条推翻项 2）。

**未证（欠账，按实登记）**

- **真实指针操作**：状态切换、翻页、切页都是 `evaluateScript` 里的 `click()`，不是命中测试过的鼠标点按；键盘 Tab 序与焦点环顺序未走查。
- **窄窗只到首屏**：860 视口下的元素截图吃不到 745 CSS px 以下（§9），窄窗的整页像素未证。
- 台账数据是样机内的固定夹具（七行，含一条无 ULID 的历史行），不代表真网关读数；12 页现盘落的还是「普通弹幕（本机滚动）」（`pages.ts:66-72`），`/api/events` 三端点的消费方本身也未接。
- 09 页预览栏的槽位框是按 `slots.ts` 生成坐标等比摆的**示意**，不是真 iframe 舞台；「悬停行高亮对应分区」（现盘 09 页有）样机未联动。
- 灰度 / 色盲模拟视图未做（本稿只保证每条态都有非色道冗余）。

## 11 · 待拍板（签核时请逐条给结论）〔**2027-01-01 追认批：十条全部有结论**，逐枚记在下表各行的注里；标题行按 provenance 保留原读数。总账在 `docs/02-技术方案.md` **DEC-98**。〕

| # | 议题 | 本稿默认 | 若不同意的代价 |
| --- | --- | --- | --- |
| Q1 | 别名层落码命名 | 沿用现盘 `--lh-ops-*` 键名扩档位（样机里的 `--cn-*` 只是评审名） | 若改新 `--cn-*` 族名，`ops.css` 与两块测试的字面锁同批改 |〔2027-01-01 追认：**按本稿默认落**——扩既有 `--lh-ops-*` 键名，`--cn-*` 只留在样机里当评审名（现读落码两件 `--cn-` **0 命中**；`ops.css` 的 `--lh-ops-*` 声明 46 行／去重 42 名）。⇒ 没有同批改字面锁那笔代价。〕
| Q2 | 「未落码」角标还吃橙吗 | 样机现画的是**橙底 + `○` 前缀**：非色道已补上，色道仍占 degraded。本条问的是要不要整件移到中性（`--cn-raised` 底 + faint 字） | 橙现在同时说三件事（真降级 / 字段未接入 / 这块未落码），只靠 `○`、`◌` 与文案分辨；移到中性则橙退回单一语义，代价是「未落码」在页头上不再跳眼 |〔2027-01-01 用户裁：**不整件移到中性**——橙继续同时说三件事（真降级／字段未接入／这块未落码），消歧靠 `○`（`◌` 那枚现读未出现在落码件里）与文案；不新增色源、不改 `--lh-ops-mark-warn` 的指向。⇒ 本格「橙一色退回单一语义」那支作废。〕
| Q3 | 危险按钮的粉 vs「被拒/缺值」的粉 | 算同类，danger 仍用粉，且**退掉凸起底**。样机里 danger 落在**四页**（脚本按页统计）：08 页列表行的「×」5 枚、10 页「删」4 枚、11 页「移除」3 枚、18 页「结束场次」1 枚（禁用态）。12 页没有 danger | 若拆：danger 转 ink + 二次确认弹窗，粉只剩一用；代价是那四页的 13 枚动作键与 §5.5 的 danger 行同批改，且 18 页的 G2 只读态说明要重写 |〔2027-01-01 用户裁：**算同类，不拆**——danger 仍吃粉，粉仍兼表「被拒／缺值」；「退掉凸起底」已随美术批落。⇒ 「danger 转 ink + 二次确认、粉只剩一用」那支作废，13 枚动作键与 18 页 G2 说明不必重写。〕
| Q4 | 要不要为操作台扩新色相 | **不要**——本稿证明十枚现成色道够铺 20 屏 | 要 → 加 `tokens.ts` 令牌 + `npm run gen` + 复测 `bundle-purity`（播出面余量）与 `gen:check` 基线，另立 DEC |〔2027-01-01 用户裁：**不要**——与 §3 的边界同裁，不加色相、不动 `packages/shared/src/tokens.ts`。现读佐证：`lint` 的 `color-single-source` 至今只放行 `tokens.ts` 与 `packages/stage/src/tokens/tokens.css` 两处色值字面（本批 `node scripts/lint.mjs` 现跑 12 条全通过），说明落码面确实一枚新色源都没加。〕
| Q5 | 过渡动效 | 零 `transition`（与三件现盘样机同纪律，`resident-infinite-animation` 现绿） | 若要 120ms 单次过渡，得先确认闸门谓词不吃单次过渡，并另立 DEC |〔2027-01-01 追认：**零过渡这条照落**——现读 `console.css`（655 行）里 `transition`／`animation`／`@keyframes` 三个词只命中 **1 处**，且那处是 `:5` 的文件头自述注释；`ops.css`（2,057 行）三词 **0 命中**。⇒ 不需要「另立 DEC」。对照面：编辑器孤岛 `editor.css` 的单次过渡与 `@keyframes ed-flash` 是**先于本稿**的既有形态，不属本裁射程。〕
| Q6 | 读数块 / feed 行（`.lh-ops-dm` 族）本稿只画了来源 chip | 整行未画，样机里只留 `.lh-ops-dm:focus-visible` 一条钩子（档名覆盖检查里唯一的「定义未用」，见 §10） | 下轮补画，或落码时按 §5.5/§5.6 的语汇自推（风险：推出来的与评审预期不同） |〔2027-01-01 用户裁：**不补画**——样机的地位由本裁降为「**示意，非施工图**」，未画的那批档名**不列为欠账**，落码按实物与 §5 的语汇自推。⇒ 本格「下轮补画」那一支作废；与本裁配套的档名对账见 §10 的 2027-01-01 注。〕
| Q7 | 落码批次切法 | 建议三刀：① `console.css` 外壳+左栏 ② `ops.css` 面板+表（已落码的 4 页）③ 未落码的 7 页界面层（与 T-2.1/T-2.4～T-2.8/REQ-29 合流） | 一刀全改则 `routes.test.mjs` 与 ops 测试的字面锁同批红，定位成本高；范围从 1 页扩到 20 屏后，第 ③ 刀已不是美术批的活 |〔2027-01-01 追认：**三刀没有按刀次走**——美术层随 `b2b9e79` 一次改 `console.css` + `ops.css`（+577 −234），未落码页的界面层随后各自随功能批落。现读 `apps/console/src/legacy/ops/pages.ts` 的 `landed: true` 已 **12** 枚（本稿写「已落码的 4 页」是 2026-12-25 那一刻的数，其后 DEC-93 拆十页、DEC-94 加 20 页、DEC-92 的 S3 加 21 页），⇒ 第 ③ 刀的范围也已变。〕
| Q8 | 深色之外要不要也出一档中性灰（色弱/投屏） | 本批不做（裁决 2 只要一档） | 出第二档 = 需要 CSS 层主题开关，那是 §2 第 3 条那条不存在的能力，工程量另算 |〔2027-01-01 追认：**不做**——维持「只要暗档」（与原裁决 2 一致），不引入主题开关能力。〕
| Q9 | 左栏底栏（快捷键块）常驻还是仅编辑器视图 | 样机画成**常驻**，并加了一行 `Ctrl K 跳页（拟，本批未落码）`、把「撤销 / 重做」并成一行 | 现盘是 `ConsoleLayout.tsx:83-100` 的 `{onEditor ? … : null}` 且没有 Ctrl+K。常驻的实测代价（1055×745 CSS 视口）：栏内容总高 813 > 可见 745，被推出的是**贴底块（`margin-top:auto`）尾部 59.4px**——20 条目本身全部起始可见（末条目底 646.1 < 745.3），靠 `.lh-rail` 的 `overflow-y: auto` 滚出；跟现盘则样机要在运营页藏掉它 |〔2027-01-01 追认：**底栏按样机落成常驻**——现读 `apps/console/src/layouts/ConsoleLayout.tsx:123` 的 `<div className="lh-rail-foot">` 已**不在** `{onEditor ? … : null}` 里（本稿引的 `:83-100` 那处条件已改），内容与样机一致只有两枚键位（`Ctrl+S` 保存并广播／`Ctrl+Z` 撤销）；**`Ctrl K 跳页`那行仍未落**（`apps/console/src/**` 现读无 `Ctrl+K` 接线，唯一的 `ctrlKey` 在编辑器孤岛 `legacy/editor/main.ts:1886`）。⇒ 本格默认已采纳，欠的只有 Ctrl+K 那一枚键。〕
| Q10 | 27 张 PNG 是否入库 | 本批只落盘、未 `git add` | 入库 = 仓库第一次跟踪二进制（现读 0 枚 PNG，且这些件不被 `.gitignore` 覆盖），每轮改样机都要重拍；不入库 = 规格稿里的 §9 表只能指向本机路径 |〔2027-01-01 追认：**不入库这条照落，且本稿那句前提已过期**——现读 `.gitignore:28` 就是 `docs/design/mockups/shots/`，即截图目录**已被忽略**（本稿写「不被 `.gitignore` 覆盖」是 2026-12-25 那一刻的盘面）；现读 `git ls-files '*.png'` = **3** 枚（仓库早已跟踪过 PNG，「第一次跟踪二进制」的前提也不成立），`shots/` 本地现读 **59 枚 PNG / 11,456,951 字节**（**字节口径更正 2027-01-01**：追认批上一版写的 11,458,442 是**整目录 64 个条目**的和，含 5 枚 `.miora` 源件共 1,491 B；PNG 单独求和 11,456,951）、全部未跟踪。⇒ §9 那张表继续指向本机路径，属本裁接受的代价。〕

## 12 · 连带面（签核后落码批次必须一起收，否则机检红）

1. `apps/console/test/routes.test.mjs:178-201` 的类名与「顶栏」措辞锁——本稿一个类名都没改，落码时也不许改。
2. `apps/console/test/` 里按文件文本做锁的用例（本轮现读 `ops.css|console.css` 命中 8 处，分布于 `ops-entry` / `ops-secrets` / `routes` 三件）——逐条按 §5 的拟值同步。
3. 两份样式表的头注释要重写：`ops.css:1-15` 与 `console.css:1-4` 都在向读者保证「尺度全部从画布令牌折算 / 只引派生令牌」，本稿把基准脱开 `--lh-font-xs`，那句保证不再为真。
4. 播出面零影响：`test/onair-purity.test.mjs` 要求 `CONSOLE_PAGE_LITERALS`（现读含 `lh-ops`、`data-lh-surface`、`ed-app`、`ops-root` 等，见该件 `:35-36`）在 `dist/live/**` 上 **0 命中**，本机层的类名进不了播出产物；`test/bundle-purity.test.mjs:589` 的 `ON_AIR_LIMIT = 40960` 量的是 live 侧**自有面字节**（DEC-83 起 vendor 另计，抬到 40960 是 DEC-52 用户拍板），与 console 的 CSS 无关。
5. 文档面：本文件登记 DEC-98 / REQ-62 / AC-A-76；`docs/02-技术方案.md` 的 DEC 登记表那条**本轮不写**——该文件正被在飞批次改（`git status` 现读为 ` M`），等签核批一并接。
6. 第 15 条那七枚「未落码」页的界面层本身（T-2.1 / T-2.4～T-2.8 / REQ-29）不因本批签核而自动落地：本稿只定形制与语汇，落哪页仍是 docs/03 的任务面。

## 13 · 本轮机检读数（非本批引入，只登记）

`node scripts/lint.mjs` 现读「结果：全部通过（10 条检查）」、`npx prettier --check` 现读「All matched files use Prettier code style!」——两把闸都覆盖本批的样机与本文件。十条 = `color-single-source` + `packages/shared/src/scan-rules.ts:236-309` 的九条规则（`room-id-literal` / `secret-shaped-literal` / `high-entropy-token` / `crlf-or-bom` / `resident-infinite-animation` / `portrait-layout` / `pnpm-in-setup-path` / `var-color-fallback` / `browser-resident-loop`）。本批直接相关且必须保持绿的是前四条 + `var-color-fallback` + `resident-infinite-animation` + `browser-resident-loop`。

一条读数纪律：`room-id-literal` 与 `high-entropy-token` 的命中面落在别批正在写的产物（`internal/enhancer/`、`.qoder-logs/`）上，同一台机连跑会在「0 → N → 0」之间跳。**本轮读到的是全绿，但这不代表下一轮绿**——要判这两条得当场重跑，本文件因此不给它们写历史数值。

本批未 `git add`、未提交：样机、本文件与 `shots/` 都还是未跟踪态（`git status --porcelain docs/design` 现读 6 条 `??` + 1 条 ` M`：`??` 是本文件、`mockups/console-restyle.html`、`mockups/shots/`，以及别批的 `danmaku-ledger-and-room-credentials.md` / `mockups/console-ledger.html` / `unofficial-enhancer-t37.md`；` M` 是别批的 `console-shell-and-source-config.md`）。本批除自己那三件外一个都没碰。取证件脚本落在 `build/tmp/`（gitignore 内），换 clone 跑不到——判据本身已写进 §8/§9/§10 的表里，不依赖脚本存活。

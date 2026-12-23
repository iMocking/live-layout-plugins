# 独立测试验收报告（HEAD `b136767`，main，干净树）

- 构建/修订：`b13676706c111529aade5190fe7c599689bdba91`（P5b 收尾）；验收前 `git status --short` 为空。
- 范围：用户三项诉求 ① config YAML 化（模板 + 本机覆盖深合并、secrets/filter 内联、不双读旧 JSON）② console 独立 React 工程 + 5174 端口/白名单/启动器 ③ GORM 落库（默认关、sqlite 真集成、只读 `/api/*` + CORS、`/status.storage`、console 开关、重启生效）。
- 方法：全部读数由本人重跑/复算；行为黑盒用真 `dist/gateway/lh-gateway.exe --serve --source stub`（临时空闲端口、cwd=仓根、临时 `config/config.local.yaml`），结束后临时件已删除。
- 结论：**通过**（三项诉求的全部必需检查通过；PG 实机、真浏览器点按、真机 B 组为已登记欠账）。另记 1 条观察项 F-1（不阻断）。

## 1. 六道门（逐个实跑，均 rc 0）

| 门 | 原始读数 |
| --- | --- |
| `npm run build` | rc 0（live/console vite 构建成功，Go 产物重建） |
| `npm run gen:check` | `[PASS] 派生文件与 shared 的单一来源一致（3 个）` rc 0 |
| `npm run lint` | prettier `All matched files use Prettier code style!`；lint:repo 扫描 256 文本件 / 排除产物 89，规则 9 条 + `color-single-source` 共 10 条全 PASS，rc 0 |
| `npm run typecheck` | shared/stage/live/console `tsc --noEmit` + `go vet` `[PASS]`，rc 0 |
| `go test -count=1 ./...` | **16 包 ok**，0 fail；`func Test` 合计 **273**（连跑两次均绿，未复现已知偶发） |
| `npm test` | `ℹ tests 343 / pass 343 / fail 0 / cancelled 0 / skipped 0`，rc 0；31 件：`test/` 85（11 件）、`apps/live` 12（1）、`apps/console` 72（6）、`packages/stage` 117（8）、`packages/shared` 57（5） |

跑完 `git status --short` 为空（仅本报告为新增未跟踪件）。

## 2. 产物与契约复算

- `dist/live`（9 件，文件名哈希与基线逐字相同）：`index-BIdWTuiz.js` **30,692** + `geometry-DTCLW9sy.js` **9,976** = onAirOwn **40,668**（上限 40,960，余 292）；`vendor-react-CrowJ5J7.js` **221,699**；`probe-pWqZEUu5.js` **3,223**。
- `dist/console` **16 件**；`grep -rl persist dist/console` **0 命中**；`dist/live` 的 `persist` 仅命中 `vendor-react-CrowJ5J7.js`。
- `contract/gateway-v1.json`：`configFields.rows` **41**；`rootOrder` **10** 项（`room…theme,persist` 末位）；persist 行 14 条（`enabled` 默认 false、`driver` 默认 sqlite/枚举 sqlite|postgres、`dsnRef` 默认 ""、`retentionDays` 0、categories 默认 chat/gift/superchat/guard/follow/pin=true、enter/metrics=false），`issueCodes` 含 `persist-dsn-ref-missing`；顶层 `storage` 族：`states=[disabled,ready,degraded,unavailable]`、7 个 reasonCodes、`sqliteFile=events.local.sqlite`、`api.paths` 3 条、`statusBlockKeys` 10 键；`transport.http.notFoundKnown` 含 `/api/events`、`/api/events/count`、`/api/sessions`；`transport.http.cors`（methods GET/HEAD、`rejectStatus:403`、`preflight:not-supported`、`nullOrigin:rejected`）。
- 双源抽查：console 5174 在 `packages/shared/src/ports.ts` 与 `internal/contract/ports.go`（+契约 `ports.defaults.console`）一致；`CONTROL_TYPES` 13（TS 与 Go 同 13，契约 `controlTypes` 13 / `wireTypes` 24）；Go `hub` counters `View()` **36** 键（含 4 个 storage 计数）；Go eventstore 状态 10 键与契约 `statusBlockKeys` 同形；`/status` 顶层实测 **16** 键。

## 3. 行为黑盒（真网关，临时配置/端口）

- **默认态**（无 `config.local.yaml`）：`/status.storage = {enabled:false,state:"disabled",driver:"",reasonCode:null,written:0,dropped:0,writeErrors:0,lastErrorCode:null,lastWriteTs:null,schemaVersion:0}`；`/api/events`、`/api/events/count`、`/api/sessions` 均 **503** `storage-disabled`；`data/` **未创建**；stdout 无 storage 行。
- **开启态**（临时 `config/config.local.yaml` 只写 `persist.enabled: true`）：`state="ready"`、`driver="sqlite"`、`schemaVersion=1`；`data/events.local.sqlite` 创建（4,096 B，另有 -wal/-shm）；等 4s 后 `/api/events` **200** `ok:true items=3`（行键 `id,sessionId,seq,ts,receivedAt,type,actor,text,payload`）、`/api/events/count` 200 `ok:true`、`/api/sessions` 200 `ok:true items=1`（行键 `id,startedAt,endedAt,source`）。
- **WS（ops，Origin 5174）**：握手推 `[session.snapshot, theme.state, rundown.state, storage.state, chat.raw]`，`storage.state` 初值 `{enabled:true, restartRequired:true, state:ready}`；发 `storage.save {enabled:false}` 回执 `{enabled:false, restartRequired:true, storage.state:"ready", storage.enabled:true, reasonCode:null}`；随后 `/status.storage.state` 仍 **ready**（不热停），盘上写入 `persist:\n  enabled: false\n`。
- **禁用后重启**：`state="disabled"`、`/api/events` 503 `storage-disabled`，`data/events.local.sqlite` **仍在盘**（4,096 B）。
- **CORS**：`/api/events` 带 Origin 5174 → 503 + `Access-Control-Allow-Origin: http://127.0.0.1:5174` + `Vary: Origin`；Origin 5199 → 403 `origin-not-allowed`（无 ACAO）；`Origin: null` → 403；无 Origin → 503 放行；`/status` 均 200 且无 ACAO。
- 清理：已删临时 `config/config.local.yaml`、`config.local.bak`、`data/`，`git status --short` 干净。

## 4. 静态校验与用户裁决落地

- `node scripts/run-go.mjs dev --help` 列出 `--console-port`（rc 0）；Go `TestDevHelpAndRejections` PASS（显式同值对 `--dev-port 5174 --console-port 5174` 等退 2、不 spawn、不写账本）。
- `lh-dev.exe --console-port 5173 --no-gateway`：rc 1，报「端口 5173 已被占用（live dev server）」且同句打印两遍，未 spawn（外部 PID 11144 未动）——见 F-1。
- `config/config.yaml` 入库（`git ls-files config` 仅此一枚）；`git check-ignore -v config/config.local.yaml` → `.gitignore:15`；`config/` 无旧 `overlay.config.example.json` / `secrets.example.json`、盘上无 `secrets.local.json`。旧名残留仅见于历史 TS `apps/gateway/src/bootstrap.ts:53` 与 `apps/gateway/test/bootstrap.test.mjs:137`（不在运行路径、不参与任何门）。
- `persist.enabled` 默认 false（模板与契约一致）；开关「重启生效、不热启停」经上节 WS 黑盒实证。
- `npm run dev`：**未跑成**——5173 被外部 PID 11144（vite）、5310 被外部 PID 14416（旧 `dist/gateway/main.js --serve`）占用，预检 rc 1、未 spawn、外部进程未动（如实登记未跑）。

## 5. 文档与 AC 真实性核对

- DEC-88（`docs/02-技术方案.md:1016`）与 AC-A-70（`docs/04-验收清单.md:425`）的 343/343、31 件分项（85/12/72/117/57）、16 Go 包、273 func Test、dist 尺寸、`dist/console` 16 件零 `persist` —— 与本人重跑**逐项一致**。
- AC-A-68（`:413`）的 337/337、266 func Test、30 件为 P5a 当日读数（P5b 后为 343/273/31，属历史快照）；`:414` 明确写 **「欠账（PG 实机未实测）」** 与复测配方，如实。
- AC-A-66（`:403`）333/333 为 P4 快照；`onair-purity.test.mjs` 重跑 3/3、`console-dist.test.mjs` 3/3。
- A 组：`^**AC-A-N ·` 条目 1..70 无缺（70 条）；`docs/01` 58 条 `#### REQ-` ↔ 映射表 58 行，A 列仅 REQ-55 待补（与 `:430` 所述一致）。
- 两处措辞瑕疵（非读数不符）：`docs/04:412` 写 `gen:check` 对账 4 项（含 `internal/contract`、shared config.ts），实际 `gen:check` 只比对 3 个派生件（tokens.css / config.yaml / gateway-v1.json）；`docs/04:413` 有「`internal/eventstore` 与 `internal/eventstore` 的 13 条测试」重名笔误。

## 6. 失败 / 观察 / 未验证

- **F-1（观察，不阻断）**：`--console-port 5173`（撞默认 dev 端口、未显式给 `--dev-port`）不被旗标层按「同值」拒收（`SplitArgs` 只比显式旗标对，`internal/launch/launch.go:194-201`），落占用预检 rc 1 且同句重复两遍；若 5173 空闲将由 strictPort 兜底失败。`docs/02:992`「与 dev 或 gateway 同值全拒」仅在显式同给两旗标时成立。
- 未验证 / 欠账：PG 实机（无 Docker，AC-A-68 已如实登记）；console 面板真浏览器点按（仅有假根 DOM 用例 + 本次 WS 黑盒）；真机 B 组；`npm run dev` 双 vite 实跑（5173/5310 被外部进程占用）。
- 无阻断失败项。

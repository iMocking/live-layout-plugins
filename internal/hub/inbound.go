// 入站处理（承接退役前的 apps/gateway/src/hub.ts 的 handleInbound / admitWriteOrigin /
// pushRundownState / applyHello，REQ-24 / REQ-47 / AC-A-54 / DEC-51 / DEC-61～DEC-64）
//
// 三条贯穿全文件的判据：
//  1. **永不抛**：一切畸形都是计数，断线属于传输层（REQ-24 / DEC-12）。
//  2. **写帧的来源门槛在派发之前**：`admitWriteOrigin` 返回 false 时直接出帧，
//     不得再触碰 api；六枚帧种各计各的 origin 计数（DEC-51 第 4 项，DEC-88 增 storage、DEC-95 增 secrets）。
//  3. **清单文本不进广播**：`rundown.state` 只走 SendDirect（不 remember、不 fanout）。
//
// 锁纪律：Hub 锁**绝不跨 api 调用持有**（现盘 `api.applyConfig` 的 restartSource 那条腿会
// 回头调 `hub.broadcastEvent`，持锁调用就是自锁死）。api 调用经 h.throughAPI 放开锁执行，
// 因此跨连接的入站处理允许交错；同一连接应由传输层串行投递（与 JS 的单线程事件循环同形）。
package hub

import (
	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/redact"
)

// 六枚上行写帧的帧种名（帧种同时决定日志层名与原因码前缀，一处对齐）。
const (
	FrameConfig  = "config"
	FrameRundown = "rundown"
	FrameFilter  = "filter"
	FrameTheme   = "theme"
	FrameStorage = "storage"
	FrameSecrets = "secrets"
)

// frameLabel 对应 FRAME_LABEL：拒绝文案里的帧种名（日志与状态面都只到这里为止，
// 载荷正文一律不进）。
func frameLabel(kind string) string {
	switch kind {
	case FrameConfig:
		return "配置"
	case FrameRundown:
		return "清单"
	case FrameFilter:
		return "名单"
	case FrameTheme:
		return "主题"
	case FrameStorage:
		return "落库"
	case FrameSecrets:
		return "凭据"
	default:
		return kind
	}
}

// 入站判定的十一种结局（对应 InboundOutcome 的 kind 全集）。
const (
	OutcomeHello        = "hello"
	OutcomeSnapshotSent = "snapshot-sent"
	OutcomeConfig       = "config"
	OutcomeRundown      = "rundown"
	OutcomeFilterAppend = "filter-append"
	OutcomeTheme        = "theme"
	OutcomeStorage      = "storage"
	OutcomeSecrets      = "secrets"
	// OutcomeConfigSave 与 OutcomeConfig（`config.apply` 的热改面）分列：同一帧种的两条腿，
	// 一条只改运行期值、一条写本机覆盖盘，混在一个 kind 上会让验收脚本读不出走了哪条（DEC-92）。
	OutcomeConfigSave = "config-save"
	OutcomePin        = "pin"
	OutcomeIgnored    = "ignored"
	OutcomeMalformed  = "malformed"
)

// Outcome 是 HandleInbound 的判定结果（永不抛错，故无 error 返回）。
//
// 各字段的可观测面与 TS 一致：`Reason` 服务 ignored / malformed，`OK` 服务五枚写帧与 pin，
// `ReasonCode` 服务 rundown / filter-append / theme / storage 四枚（值域含 `origin` /
// `api-missing` / 由 api 给出的业务拒因），`Seq` 只在 snapshot-sent 有意义。
type Outcome struct {
	Kind       string
	Reason     string
	OK         bool
	ReasonCode string
	Seq        int
}

// InboundAPI 是 hub 需要的入站能力（对应 InboundApi）。
//
// **接线约定（Go 侧新增，TS 用 `typeof api.x === "function"` 表达）**：返回值整体为 `nil`
// 即「这一条腿没接线」。据此：
//   - ApplyConfig(nil)  → 计进 configRejected，noteError("config-api-missing")
//   - Pin(nil)          → 计进 pinsUnknownRef，noteError("pin-api-missing")
//   - RundownDoc(nil)   → 握手时**静默跳过** rundown.state（TS 明写：不记 lastError）
//   - SaveRundown(nil)  → rundownRejected + noteError("rundown-api-missing")
//   - AppendFilterLine(nil) → filterRejected + noteError("filter-api-missing")
//   - ThemeState(nil)   → 握手时静默跳过 theme.state 帧
//   - SaveTheme(nil)    → themeRejected + noteError("theme-api-missing")
//   - StorageState(nil) → 握手时静默跳过 storage.state 帧
//   - SaveStorage(nil)  → storageRejected + noteError("storage-api-missing")
//   - SecretsState(nil)   → 握手时静默跳过 secrets.state 帧
//   - SaveSecrets(nil)    → secretsRejected + noteError("secrets-api-missing")
//   - ConfigState(nil)    → 握手时静默跳过 config.state 帧
//   - SaveConfig(nil)     → configSaveRejected + noteError("config-api-missing")
//
// 返回对象的键序不要求有序（hub 只读字段），但**要进广播/单播的值必须原样回传**：
// 主题广播的 `theme` / `config`、清单单播的 `doc` 三块是逐键搬上线的。
type InboundAPI interface {
	// ApplyConfig 校验并热改生效值（不写盘，见规格 §4.4）。
	// 返回 `{ok, changed, restartSource, issues}`；patch 保留原始 JSON 形态
	// ——现盘 `validatePatch` 对「补丁不是对象」给的是 `patch/type` 一条 issue，
	// 收成 *Object 会把这条判定吃掉，故这里必须是 *Value。
	ApplyConfig(patch *contract.Value) *contract.Object
	// Pin 翻牌：`{ok:true, envelope}` | `{ok:false, reason}`（现盘由 Hub.BuildPin 实现）。
	Pin(refID string) *contract.Object
	// RundownDoc 现读在盘清单（磁盘是唯一真相）：`{ok, doc, reasonCode, detail}`。
	RundownDoc() *contract.Object
	// SaveRundown 整表替换 + rev 冲突判定 + 原子写盘（路径不进载荷）。
	SaveRundown(rev, items *contract.Value) *contract.Object
	// AppendFilterLine 往当前生效名单追加一行，随后重读名单。
	AppendFilterLine(line *contract.Value) *contract.Object
	// ThemeState 当前生效主题：`{rev, theme, config}`。
	ThemeState() *contract.Object
	// SaveTheme 校验 → 落盘 → 新状态；成功由 Hub 广播，失败由 Hub 单播回执。
	SaveTheme(theme *contract.Value) *contract.Object
	// StorageState 配置目标值 + 运行期落库快照：`{enabled, storage, restartRequired}`。
	StorageState() *contract.Object
	// SaveStorage 只写本机覆盖 persist.enabled（不热启停 DB）；成功/失败都由 Hub 单播回执。
	SaveStorage(payload *contract.Value) *contract.Object
	// SecretsState 现读本机凭据的**脱敏**三态视图（DEC-95 卡 A）：返回值里永不含 SESSDATA 原文。
	SecretsState() *contract.Object
	// SaveSecrets 把房间号 / SESSDATA 写进本机 gitignored 覆盖文件的 secrets 段并就地重装载。
	SaveSecrets(payload *contract.Value) *contract.Object
	// ConfigState 现读盘给出参数配置的读数面（DEC-92）：`{rev, ok, saved, unset, issues, applied,
	// restartSource, restartSections, overrides, seed, effective}`。`overrides` 只有键路径，
	// `seed` / `effective` 只含契约 configFields 表内成员——被写的值不上线，界面自己按两表算差。
	ConfigState() *contract.Object
	// SaveConfig 把 `{set, unset}` 写进本机覆盖文件的**被点名键路径**（不热启停数据源）；
	// 成功/失败都由 Hub 单播 `config.state` 回执。载荷原样透传（路径与值的形制判定在 api 侧）。
	SaveConfig(payload *contract.Value) *contract.Object
}

// throughAPI 在**放开 Hub 锁**的前提下执行一次入站 api 调用（见文件头锁纪律）。
func (h *Hub) throughAPI(call func()) {
	h.mu.Unlock()
	defer h.mu.Lock()
	call()
}

/* ---------------- 入站 ---------------- */

// HandleInbound 处理一条入站消息。api 传 nil 时回落到 Options.API。
func (h *Hub) HandleInbound(clientID int, raw string, api InboundAPI) Outcome {
	h.mu.Lock()
	defer h.mu.Unlock()
	if api == nil {
		api = h.opts.API
	}
	client := h.clients[clientID]
	if client == nil {
		return Outcome{Kind: OutcomeIgnored, Reason: "client-gone"}
	}
	client.MarkSeen(h.now())

	parsed, parseErr := contract.Parse(raw)
	if parseErr != nil {
		h.counters.InboundMalformedJson += 1
		h.noteErrorLocked("inbound-json", errMessage(parseErr))
		h.log.Warn("transport.ws", "入站消息不是合法 JSON，已忽略",
			logFields("clientId", clientID, "bytes", len(raw)))
		return Outcome{Kind: OutcomeMalformed, Reason: "not-json"}
	}

	verdict := contract.ClassifyEnvelope(parsed)
	if !verdict.Accepted {
		switch verdict.Reason {
		case contract.ReasonUnsupportedVersion:
			h.counters.IgnoredBadVersion += 1
		case contract.ReasonUnknownType:
			h.counters.InboundUnknownType += 1
		default:
			h.counters.InboundMalformedJson += 1
		}
		h.log.Warn("transport.ws", "入站 envelope 被忽略（"+verdict.Reason+"）",
			logFields("clientId", clientID, "detail", verdict.Detail))
		return Outcome{Kind: OutcomeIgnored, Reason: verdict.Reason}
	}

	envelope := verdict.Envelope
	switch envelope.Get("type").StringOr("") {
	case "session.hello":
		return h.applyHelloLocked(client, envelope, api)

	case "config.apply":
		// 来源门槛见 admitWriteOriginLocked（五条写帧共用同一条判定，计数按帧种分列）
		if !h.admitWriteOriginLocked(client, FrameConfig) {
			return Outcome{Kind: OutcomeConfig, OK: false}
		}
		patch := envelope.Get("payload").Get("patch")
		if !isPresent(patch) || patch.IsNull() {
			patch = contract.ObjectValue(contract.NewObject()) // TS: `payload.patch ?? {}`
		}
		var result *contract.Object
		if api == nil {
			result = nil
		} else {
			h.throughAPI(func() { result = api.ApplyConfig(patch) })
		}
		if result == nil {
			h.counters.ConfigRejected += 1
			h.noteErrorLocked("config-api-missing", apiMissing("applyConfig", "配置热改通道"))
			h.log.Warn("config", "补丁被拒绝：热改通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeConfig, OK: false}
		}
		if result.Get("ok").IsBool() && result.Get("ok").Bool {
			h.counters.ConfigApplied += 1
			if filterReloadRequested(patch) {
				h.counters.FilterReloaded += 1
			}
			h.log.Info("config", "热加载已应用", logFields(
				"clientId", clientID,
				"changed", joinStrings(result.Get("changed")),
				"restartSource", result.Get("restartSource").IsBool() && result.Get("restartSource").Bool,
			))
			return Outcome{Kind: OutcomeConfig, OK: true}
		}
		h.counters.ConfigRejected += 1
		paths := joinIssuePaths(result.Get("issues"))
		h.noteErrorLocked("config-apply", paths)
		h.log.Warn("config", "补丁被拒绝", logFields("clientId", clientID, "fields", paths))
		return Outcome{Kind: OutcomeConfig, OK: false}

	/* ---------------- 本机层写帧（DEC-51） ---------------- */

	case "rundown.save":
		payload := envelope.Get("payload")
		// 被来源拒时**不发下行帧**：那条连接没资格拿到清单文本，回一份权威状态等于把内容送给它
		if !h.admitWriteOriginLocked(client, FrameRundown) {
			return Outcome{Kind: OutcomeRundown, OK: false, ReasonCode: "origin"}
		}
		if api == nil {
			h.counters.RundownRejected += 1
			h.noteErrorLocked("rundown-api-missing", apiMissing("saveRundown", "写盘通道"))
			h.log.Warn("rundown", "清单保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeRundown, OK: false, ReasonCode: "api-missing"}
		}
		var result *contract.Object
		rev := payload.Get("rev")
		items := payload.Get("items")
		h.throughAPI(func() { result = api.SaveRundown(rev, items) })
		if result == nil {
			// TS 面已是必填，只剩非 TS 调用方漏接线：一次保存请求确实没被满足，
			// 计进拒绝并给独立原因码
			h.counters.RundownRejected += 1
			h.noteErrorLocked("rundown-api-missing", apiMissing("saveRundown", "写盘通道"))
			h.log.Warn("rundown", "清单保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeRundown, OK: false, ReasonCode: "api-missing"}
		}
		doc := result.Get("doc").ObjOrNil()
		if doc == nil {
			doc = contract.NewObject()
		}
		if result.Get("ok").IsBool() && result.Get("ok").Bool {
			h.counters.RundownSaved += 1
			h.log.Info("rundown", "当日计划已落盘", logFields(
				"clientId", clientID,
				"rev", doc.Get("rev"),
				"items", lengthOf(doc.Get("items")),
			))
			h.pushRundownStateLocked(client, doc, "")
			return Outcome{Kind: OutcomeRundown, OK: true}
		}
		h.counters.RundownRejected += 1
		reasonCode := result.Get("reasonCode").StringOr("")
		// detail 里只有数值与原因码：环节名 / 备注属本机层正文，不得经 lastError 进状态端点
		detail := result.Get("detail")
		noteDetail := reasonCode
		if isPresent(detail) && !detail.IsNull() {
			noteDetail = detail.StringOr(contract.JsString(detail))
		}
		h.noteErrorLocked("rundown-"+reasonCode, noteDetail)
		h.log.Warn("rundown", "清单保存被拒绝", logFields("clientId", clientID, "reasonCode", reasonCode))
		// 来源已过门槛：被拒也回一份**在盘**权威状态，rev 冲突没有别的收敛通道
		h.pushRundownStateLocked(client, doc, reasonCode)
		return Outcome{Kind: OutcomeRundown, OK: false, ReasonCode: reasonCode}

	case "filter.append":
		line := envelope.Get("payload").Get("line")
		if !h.admitWriteOriginLocked(client, FrameFilter) {
			return Outcome{Kind: OutcomeFilterAppend, OK: false, ReasonCode: "origin"}
		}
		if api == nil {
			h.counters.FilterRejected += 1
			h.noteErrorLocked("filter-api-missing", apiMissing("appendFilterLine", "名单写盘通道"))
			h.log.Warn("filter", "名单追加被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeFilterAppend, OK: false, ReasonCode: "api-missing"}
		}
		var result *contract.Object
		h.throughAPI(func() { result = api.AppendFilterLine(line) })
		if result == nil {
			h.counters.FilterRejected += 1
			h.noteErrorLocked("filter-api-missing", apiMissing("appendFilterLine", "名单写盘通道"))
			h.log.Warn("filter", "名单追加被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeFilterAppend, OK: false, ReasonCode: "api-missing"}
		}
		// 与 config.apply 同形制：**没有回执帧**。成败靠 /status 的 filter 读数（api 侧已重读名单）
		// 加下面这两条计数体现 —— 追加成功即等于生效，不需要再向页面证明一次。
		if result.Get("ok").IsBool() && result.Get("ok").Bool {
			h.counters.FilterAppended += 1
			h.log.Info("filter", "名单已追加并重读", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeFilterAppend, OK: true}
		}
		h.counters.FilterRejected += 1
		reasonCode := result.Get("reasonCode").StringOr("")
		// 同样只报数值与原因码：名单行就是弹幕关键词，常常是观众昵称（REQ-34）
		detail := result.Get("detail")
		noteDetail := reasonCode
		if isPresent(detail) && !detail.IsNull() {
			noteDetail = detail.StringOr(contract.JsString(detail))
		}
		h.noteErrorLocked("filter-"+reasonCode, noteDetail)
		h.log.Warn("filter", "名单追加被拒绝", logFields("clientId", clientID, "reasonCode", reasonCode))
		return Outcome{Kind: OutcomeFilterAppend, OK: false, ReasonCode: reasonCode}

	/* ---------------- 主题保存（DEC-61～DEC-64） ---------------- */

	case "theme.save":
		themeVal := envelope.Get("payload").Get("theme")
		// 与其余写帧同一条来源门槛；被拒时不发下行帧（与 rundown 同理由）
		if !h.admitWriteOriginLocked(client, FrameTheme) {
			return Outcome{Kind: OutcomeTheme, OK: false, ReasonCode: "origin"}
		}
		if api == nil {
			h.counters.ThemeRejected += 1
			h.noteErrorLocked("theme-api-missing", apiMissing("saveTheme", "主题写盘通道"))
			h.log.Warn("theme", "主题保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeTheme, OK: false, ReasonCode: "api-missing"}
		}
		var result *contract.Object
		h.throughAPI(func() { result = api.SaveTheme(themeVal) })
		if result == nil {
			h.counters.ThemeRejected += 1
			h.noteErrorLocked("theme-api-missing", apiMissing("saveTheme", "主题写盘通道"))
			h.log.Warn("theme", "主题保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeTheme, OK: false, ReasonCode: "api-missing"}
		}
		state := result.Get("state").ObjOrNil()
		if result.Get("ok").IsBool() && result.Get("ok").Bool && state != nil {
			h.counters.ThemeSaved += 1
			h.log.Info("theme", "主题已保存并广播", logFields(
				"clientId", clientID, "rev", state.Get("rev")))
			broadcast := contract.NewObject()
			broadcast.SetIf("rev", state.Get("rev"))
			broadcast.SetIf("theme", state.Get("theme"))
			// TS: `if (result.state.config !== undefined) broadcast.config = ...`
			// —— 显式 null 也算「有值」，照上；只有缺键才不落键
			broadcast.SetIf("config", state.Get("config"))
			h.counters.ThemeStatesSent += 1
			h.broadcastControlLocked("theme.state", broadcast)
			return Outcome{Kind: OutcomeTheme, OK: true}
		}
		h.counters.ThemeRejected += 1
		issues := result.Get("issues")
		reasonCode := result.Get("reasonCode").StringOr("")
		paths := joinIssuePaths(issues)
		noteCode := "theme-" + reasonCode
		noteDetail := paths
		if noteDetail == "" {
			noteDetail = reasonCode
		}
		h.noteErrorLocked(noteCode, noteDetail)
		h.log.Warn("theme", "主题保存被拒绝", logFields(
			"clientId", clientID, "reasonCode", reasonCode, "fields", paths))
		// 来源已过门槛：被拒也单播回**当前生效**状态 + 原因码 + 字段路径，编辑器据此回滚显示
		if api != nil {
			var current *contract.Object
			h.throughAPI(func() { current = api.ThemeState() })
			if current != nil {
				ack := contract.NewObject()
				ack.SetIf("rev", current.Get("rev"))
				ack.SetIf("theme", current.Get("theme"))
				ack.Set("reasonCode", contract.Str(reasonCode))
				ack.Set("issues", issueObjects(issues))
				ack.SetIf("config", current.Get("config"))
				h.counters.ThemeStatesSent += 1
				h.sendDirectLocked(client, "theme.state", ack, client.Seq()+1)
			}
		}
		return Outcome{Kind: OutcomeTheme, OK: false, ReasonCode: reasonCode}

	/* ---------------- 数据落库开关（DEC-88） ---------------- */

	case "storage.save":
		payload := envelope.Get("payload")
		// 来源门槛先于载荷校验；被拒时不发下行帧
		if !h.admitWriteOriginLocked(client, FrameStorage) {
			return Outcome{Kind: OutcomeStorage, OK: false, ReasonCode: "origin"}
		}
		if api == nil {
			h.counters.StorageRejected += 1
			h.noteErrorLocked("storage-api-missing", apiMissing("saveStorage", "数据落库写盘通道"))
			h.log.Warn("storage", "落库开关保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeStorage, OK: false, ReasonCode: "api-missing"}
		}
		var result *contract.Object
		h.throughAPI(func() { result = api.SaveStorage(payload) })
		if result == nil {
			h.counters.StorageRejected += 1
			h.noteErrorLocked("storage-api-missing", apiMissing("saveStorage", "数据落库写盘通道"))
			h.log.Warn("storage", "落库开关保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeStorage, OK: false, ReasonCode: "api-missing"}
		}
		state := result.Get("state").ObjOrNil()
		if result.Get("ok").IsBool() && result.Get("ok").Bool && state != nil {
			h.counters.StorageSaved += 1
			h.log.Info("storage", "落库开关已写入配置（重启生效）", logFields(
				"clientId", clientID,
				"enabled", state.Get("enabled"),
				"restartRequired", state.Get("restartRequired"),
			))
			ack := storagePayloadFrom(state, "", nil)
			h.counters.StorageStatesSent += 1
			h.sendDirectLocked(client, "storage.state", ack, client.Seq()+1)
			return Outcome{Kind: OutcomeStorage, OK: true}
		}
		h.counters.StorageRejected += 1
		issues := result.Get("issues")
		reasonCode := result.Get("reasonCode").StringOr("")
		paths := joinIssuePaths(issues)
		noteDetail := paths
		if noteDetail == "" {
			noteDetail = reasonCode
		}
		h.noteErrorLocked("storage-"+reasonCode, noteDetail)
		h.log.Warn("storage", "落库开关保存被拒绝", logFields(
			"clientId", clientID, "reasonCode", reasonCode, "fields", paths))
		// 来源已过门槛：被拒也单播回当前状态 + 原因码 + 字段路径
		if api != nil {
			var current *contract.Object
			h.throughAPI(func() { current = api.StorageState() })
			if current != nil {
				ack := storagePayloadFrom(current, reasonCode, issues)
				h.counters.StorageStatesSent += 1
				h.sendDirectLocked(client, "storage.state", ack, client.Seq()+1)
			}
		}
		return Outcome{Kind: OutcomeStorage, OK: false, ReasonCode: reasonCode}

	/* ---------------- 本机凭据写盘（DEC-95 卡 A） ---------------- */

	case "secrets.set":
		payload := envelope.Get("payload")
		// 来源门槛先于载荷校验；被拒时不发下行帧（与 storage 同口径）
		if !h.admitWriteOriginLocked(client, FrameSecrets) {
			return Outcome{Kind: OutcomeSecrets, OK: false, ReasonCode: "origin"}
		}
		if api == nil {
			h.counters.SecretsRejected += 1
			h.noteErrorLocked("secrets-api-missing", apiMissing("saveSecrets", "本机凭据写盘通道"))
			h.log.Warn("secrets", "凭据保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeSecrets, OK: false, ReasonCode: "api-missing"}
		}
		var result *contract.Object
		h.throughAPI(func() { result = api.SaveSecrets(payload) })
		if result == nil {
			h.counters.SecretsRejected += 1
			h.noteErrorLocked("secrets-api-missing", apiMissing("saveSecrets", "本机凭据写盘通道"))
			h.log.Warn("secrets", "凭据保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeSecrets, OK: false, ReasonCode: "api-missing"}
		}
		state := result.Get("state").ObjOrNil()
		if result.Get("ok").IsBool() && result.Get("ok").Bool && state != nil {
			h.counters.SecretsSaved += 1
			// 日志只念脱敏位（REQ-34：这条面进的是可导出的事件流）
			h.log.Info("secrets", "本机凭据已写入覆盖文件并重装载", logFields(
				"clientId", clientID,
				"room", state.Get("room"),
				"sessdata", state.Get("sessdata"),
				// 官方通道两枚同样是脱敏位（state 里本来就只有 missing/placeholder/set(len=N)）
				"credentialRef", state.Get("credentialRef"),
				"authCode", state.Get("authCode"),
				"reloadRequired", state.Get("reloadRequired"),
			))
			ack := secretsPayloadFrom(state, "", nil)
			h.counters.SecretsStatesSent += 1
			h.sendDirectLocked(client, "secrets.state", ack, client.Seq()+1)
			return Outcome{Kind: OutcomeSecrets, OK: true}
		}
		h.counters.SecretsRejected += 1
		issues := result.Get("issues")
		reasonCode := result.Get("reasonCode").StringOr("")
		paths := joinIssuePaths(issues)
		noteDetail := paths
		if noteDetail == "" {
			noteDetail = reasonCode
		}
		h.noteErrorLocked("secrets-"+reasonCode, noteDetail)
		h.log.Warn("secrets", "凭据保存被拒绝", logFields(
			"clientId", clientID, "reasonCode", reasonCode, "fields", paths))
		if api != nil {
			var current *contract.Object
			h.throughAPI(func() { current = api.SecretsState() })
			if current != nil {
				ack := secretsPayloadFrom(current, reasonCode, issues)
				h.counters.SecretsStatesSent += 1
				h.sendDirectLocked(client, "secrets.state", ack, client.Seq()+1)
			}
		}
		return Outcome{Kind: OutcomeSecrets, OK: false, ReasonCode: reasonCode}

	/* ---------------- 参数配置写盘（DEC-92） ---------------- */

	case "config.save":
		payload := envelope.Get("payload")
		// 来源门槛先于载荷校验；被拒时不发下行帧（与 storage / secrets 同口径）。
		// 帧种沿用 `config`：DEC-92 不新增帧种，因此来源被拒计进与 config.apply 同一条
		// configRejectedOrigin，不另开第三枚桶。
		if !h.admitWriteOriginLocked(client, FrameConfig) {
			return Outcome{Kind: OutcomeConfigSave, OK: false, ReasonCode: "origin"}
		}
		if api == nil {
			h.counters.ConfigSaveRejected += 1
			h.noteErrorLocked("config-api-missing", apiMissing("saveConfig", "参数配置写盘通道"))
			h.log.Warn("config", "参数配置保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeConfigSave, OK: false, ReasonCode: "api-missing"}
		}
		var result *contract.Object
		h.throughAPI(func() { result = api.SaveConfig(payload) })
		if result == nil {
			h.counters.ConfigSaveRejected += 1
			h.noteErrorLocked("config-api-missing", apiMissing("saveConfig", "参数配置写盘通道"))
			h.log.Warn("config", "参数配置保存被忽略：写盘通道未接线", logFields("clientId", clientID))
			return Outcome{Kind: OutcomeConfigSave, OK: false, ReasonCode: "api-missing"}
		}
		state := result.Get("state").ObjOrNil()
		if result.Get("ok").IsBool() && result.Get("ok").Bool && state != nil {
			h.counters.ConfigSaveSaved += 1
			// 日志只念路径与档位（saved / unset / applied / restartSections 都是键路径，
			// seed / effective 里才是值，且它们只来自契约表内成员的在盘读数，不进这一行）
			h.log.Info("config", "参数配置已写入本机覆盖", logFields(
				"clientId", clientID,
				"rev", state.Get("rev"),
				"saved", joinLabelPaths(state.Get("saved")),
				"unset", joinLabelPaths(state.Get("unset")),
				"applied", joinLabelPaths(state.Get("applied")),
				"restartSections", joinLabelPaths(state.Get("restartSections")),
				"restartSource", state.Get("restartSource"),
			))
			ack := configPayloadFrom(state, "", nil)
			h.counters.ConfigSaveStatesSent += 1
			h.sendDirectLocked(client, "config.state", ack, client.Seq()+1)
			return Outcome{Kind: OutcomeConfigSave, OK: true}
		}
		h.counters.ConfigSaveRejected += 1
		issues := result.Get("issues")
		reasonCode := result.Get("reasonCode").StringOr("")
		fields := joinIssuePaths(issues)
		noteDetail := fields
		if noteDetail == "" {
			noteDetail = reasonCode
		}
		h.noteErrorLocked("config-save-"+reasonCode, noteDetail)
		h.log.Warn("config", "参数配置保存被拒绝", logFields(
			"clientId", clientID, "reasonCode", reasonCode, "fields", fields))
		// 来源已过门槛：被拒也单播回当前读数 + 原因码 + 字段路径，界面据此把红字落在对应行上。
		var current *contract.Object
		h.throughAPI(func() { current = api.ConfigState() })
		if current != nil {
			ack := configPayloadFrom(current, reasonCode, issues)
			h.counters.ConfigSaveStatesSent += 1
			h.sendDirectLocked(client, "config.state", ack, client.Seq()+1)
		}
		return Outcome{Kind: OutcomeConfigSave, OK: false, ReasonCode: reasonCode}

	case "action.pin":
		refID := ""
		if v := envelope.Get("payload").Get("refId"); isPresent(v) && !v.IsNull() {
			refID = contract.JsString(v)
		}
		var pinned *contract.Object
		if api == nil {
			h.counters.PinsUnknownRef += 1
			h.noteErrorLocked("pin-api-missing", apiMissing("pin", "翻牌通道"))
			h.log.Warn("pin", "翻牌被忽略", logFields("clientId", clientID, "refId", refID))
			return Outcome{Kind: OutcomePin, OK: false}
		}
		h.throughAPI(func() { pinned = api.Pin(refID) })
		if pinned == nil {
			h.counters.PinsUnknownRef += 1
			h.noteErrorLocked("pin-api-missing", apiMissing("pin", "翻牌通道"))
			h.log.Warn("pin", "翻牌被忽略", logFields("clientId", clientID, "refId", refID))
			return Outcome{Kind: OutcomePin, OK: false}
		}
		if pinned.Get("ok").IsBool() && pinned.Get("ok").Bool {
			h.counters.PinsApplied += 1
			h.lastPin = &pinRecord{refID: refID, ts: h.now(), busSeq: h.busSeq}
			h.log.Info("pin", "翻牌已广播", logFields("clientId", clientID, "refId", refID))
			envelopeVal := pinned.Get("envelope")
			if env := envelopeVal.ObjOrNil(); env != nil {
				h.broadcastEventLocked(env)
			}
			return Outcome{Kind: OutcomePin, OK: true}
		}
		h.counters.PinsUnknownRef += 1
		reason := pinned.Get("reason").StringOr("")
		h.noteErrorLocked("pin-unknown-ref", reason)
		h.log.Warn("pin", "翻牌被忽略", logFields("clientId", clientID, "refId", refID, "detail", reason))
		return Outcome{Kind: OutcomePin, OK: false}
	}

	// 其余已知 type 都是下行方向；上行发过来不算错误，只计数并保持连接（REQ-24）
	h.counters.InboundUnknownType += 1
	h.log.Warn("transport.ws", "收到方向不符的已知类型，已忽略",
		logFields("clientId", clientID, "type", envelope.Get("type")))
	return Outcome{Kind: OutcomeIgnored, Reason: "wrong-direction"}
}

// admitWriteOriginLocked 是五条写帧共用的**帧级**来源门槛（REQ-47 / AC-A-54 的复用面）：
// 名单经必填的 `GetConfigOrigins` 注入，缺 `Origin` 头仍按放行（本机脚本面，DEC-37 更新段
// 定的边界不改）。拒绝只计本帧种的 origin 计数（DEC-51 第 4 项），并且**不动连接** ——
// 握手期直拒会连带改掉 REQ-23 的三档视图与未声明连接预算，那正是被驳回的形制。
// 返回 false 时调用方必须直接出帧，不得再触碰 api。
func (h *Hub) admitWriteOriginLocked(client *Client, kind string) bool {
	origins, wired := h.configOriginsLocked()
	if !wired {
		// 名单未接线：TS 面已被**必填**的 `getConfigOrigins` 挡住，这里只剩非 TS 调用方
		// （脚本 / 未来的第二个入口）。宁可整帧拒并给一条**独立原因码**，也不退回一份少了
		// 「网关自托管源」的静态名单 —— 那种静默小名单让同源页面写不进配置，还只表现为计数。
		h.counters.bumpOrigin(kind)
		h.noteErrorLocked(kind+"-origin-unwired", "来源名单未接线：构造 Hub 时没给 getConfigOrigins")
		h.log.Warn(kind, frameLabel(kind)+"写准入的名单未接线，整帧已拒", logFields("clientId", client.ID))
		return false
	}
	if !configWriteAllowed(client.Origin, client.HasOrigin, origins) {
		h.counters.bumpOrigin(kind)
		shown := "(空)"
		if client.HasOrigin {
			shown = client.Origin
		}
		// 先脱敏再截断（顺序是有意的，反证见 `internal/hub/origin_test.go`；判据自退役前的
		// test/gateway-redact.test.mjs 迁入，DEC-89 已删）：Origin 是客户端
		// 自填的头，验收棒实测一枚凭据形态的头让 `findLeaks` 在 /status 的 detail 上报
		// secret-key / high-entropy / room-id-shape 三类命中；而**先截后脱**会把高熵串切成
		// 不足 28 位的残片，脱敏层与审计器双双认不出来，原值前缀却照样留在状态端点里。
		// 先脱后截的最坏情况只是占位吃掉预算 —— 损失可读性，不损失安全性。
		h.noteErrorLocked(kind+"-origin", redact.TruncateScrubbed(shown, originDetailMaxChars))
		h.log.Warn(kind, frameLabel(kind)+"来源不在本机白名单，整帧已拒", logFields(
			"clientId", client.ID,
			"origin", shown,
			"allowed", len(origins),
		))
		return false
	}
	return true
}

// configOriginsLocked 取来源名单；第二个返回值 false = 未接线（Options.GetConfigOrigins 缺失）。
// 判定谓词 `configWriteAllowed` 在本包内复刻（规格 §1.2 把 loopback 归给传输层，hub 不得反向
// import）：语义只有两句 —— 没有 Origin 头 = 不是浏览器 = 放行；有则整串精确匹配白名单。
func (h *Hub) configOriginsLocked() ([]string, bool) {
	if h.opts.GetConfigOrigins == nil {
		return nil, false
	}
	return h.opts.GetConfigOrigins(), true
}

// configWriteAllowed 对应 loopback.ts 的同名函数（帧级来源判定）。
// `hasOrigin == false` 表「握手帧没有 Origin 头」，与 TS 的 null / undefined 同义 → 放行。
func configWriteAllowed(origin string, hasOrigin bool, origins []string) bool {
	if !hasOrigin {
		return true
	}
	return contract.ContainsAny(origins, origin)
}

// storagePayloadFrom 把 api 的状态对象搬成 storage.state 载荷：enabled/storage/restartRequired
// 三键有则搬（保持来源对象键序）；reasonCode 非空追加；issues 是数组时按 issueObjects 投影。
func storagePayloadFrom(state *contract.Object, reasonCode string, issues *contract.Value) *contract.Object {
	payload := contract.NewObject()
	if state != nil {
		payload.SetIf("enabled", state.Get("enabled"))
		payload.SetIf("storage", state.Get("storage"))
		payload.SetIf("restartRequired", state.Get("restartRequired"))
	}
	if reasonCode != "" {
		payload.Set("reasonCode", contract.Str(reasonCode))
	}
	if issues != nil && issues.IsArray() {
		payload.Set("issues", issueObjects(issues))
	}
	return payload
}

// secretsPayloadFrom 把 api 的脱敏凭据视图搬成 secrets.state 载荷。键序 = TS
// SecretsStatePayload 的声明序；**先取白名单十键**，因此 api 侧若误带原文键也不会漏到线上。
// 白名单是「先列出的才上线」而不是「过滤掉已知的原文键」：新增字段忘在这里登记时，
// 界面会看不见它（可发现的失效），而不是把秘密广播出去（不可发现的失效）。
func secretsPayloadFrom(state *contract.Object, reasonCode string, issues *contract.Value) *contract.Object {
	payload := contract.NewObject()
	if state != nil {
		payload.SetIf("idRef", state.Get("idRef"))
		payload.SetIf("sessdataRef", state.Get("sessdataRef"))
		payload.SetIf("room", state.Get("room"))
		payload.SetIf("sessdata", state.Get("sessdata"))
		payload.SetIf("credentialRef", state.Get("credentialRef"))
		payload.SetIf("accessKey", state.Get("accessKey"))
		payload.SetIf("accessSecret", state.Get("accessSecret"))
		payload.SetIf("authCode", state.Get("authCode"))
		payload.SetIf("appId", state.Get("appId"))
		payload.SetIf("reloadRequired", state.Get("reloadRequired"))
	}
	if reasonCode != "" {
		payload.Set("reasonCode", contract.Str(reasonCode))
	}
	if issues != nil && issues.IsArray() {
		payload.Set("issues", issueObjects(issues))
	}
	return payload
}

// configPayloadFrom 把 api 的参数配置读数搬成 `config.state` 载荷。键序 = DEC-92 §4 的声明序，
// 且**先取白名单**（与 secretsPayloadFrom 同一条纪律）：api 侧若误把凭据或别的段整个搬进 state，
// 不在名单上的键也上不了线。`unset` 的每一项只留 `{path, status}`——还原清单形制里没有值的位置。
// `issues` 的每一项是 `{path, message}` 再追加一枚 `code`（`configIssueObjects`，DEC-118）：
// 页面向用户念的是服务端逐条拒绝码，帧级 `reasonCode` 那两枚粗码顶替不了；`expected` / `received`
// 仍然上不了线，所以「越界值 / 凭据原文不顺着状态帧回到线上」这条纪律没动。
//
// 本函数体内**不出现 `payload.Set("code", …)`**：`apps/console/test/ops-config.test.mjs` 按本函数体
// 的 `payload.Set*("k"` 提取帧的键序，多写一枚就会把载荷键集读成十二枚。第三枚键只由
// `configIssueObjects` 落在 issue 元素里。
func configPayloadFrom(state *contract.Object, reasonCode string, issues *contract.Value) *contract.Object {
	payload := contract.NewObject()
	if state != nil {
		payload.SetIf("rev", state.Get("rev"))
		payload.SetIf("ok", state.Get("ok"))
		payload.SetIf("saved", state.Get("saved"))
		unsetItems := []*contract.Value{}
		if v := state.Get("unset"); v != nil && v.IsArray() {
			for _, item := range v.Arr {
				unsetItems = append(unsetItems, contract.ObjectValue(contract.ObjectOf(
					"path", contract.JsString(item.Get("path")),
					"status", contract.JsString(item.Get("status")),
				)))
			}
		}
		payload.Set("unset", contract.Array(unsetItems...))
		if v := state.Get("issues"); v != nil && v.IsArray() {
			payload.Set("issues", configIssueObjects(v))
		} else {
			payload.Set("issues", configIssueObjects(contract.Missing()))
		}
		payload.SetIf("applied", state.Get("applied"))
		payload.SetIf("restartSource", state.Get("restartSource"))
		payload.SetIf("restartSections", state.Get("restartSections"))
		payload.SetIf("overrides", state.Get("overrides"))
		payload.SetIf("seed", state.Get("seed"))
		payload.SetIf("effective", state.Get("effective"))
	}
	if reasonCode != "" {
		// 带着原因码的回执里 `ok` 必为 false：那帧 `config.state` 是「这帧没成」的失败回执，
		// 不能因为它是刚重读的当前读数就把 ok 报成真（DEC-92 §4：校验不过 → 不落盘 + 回执带 issues）。
		// Set 对已存在的键保位，键序仍是 §4 的声明序。
		payload.Set("ok", contract.Bool(false))
		payload.Set("reasonCode", contract.Str(reasonCode))
	}
	if issues != nil && issues.IsArray() {
		payload.Set("issues", configIssueObjects(issues))
	}
	return payload
}

// joinLabelPaths 把「一串键路径」压成日志串：元素既可是字符串（saved / applied / restartSections），
// 也可是带 `path` 的对象（unset）。只念路径，值不进日志（REQ-34）。
func joinLabelPaths(arr *contract.Value) string {
	if arr == nil || !arr.IsArray() {
		return ""
	}
	parts := make([]string, 0, len(arr.Arr))
	for _, item := range arr.Arr {
		if item.IsString() {
			parts = append(parts, item.Str)
			continue
		}
		parts = append(parts, contract.JsString(item.Get("path")))
	}
	return joinComma(parts)
}

// pushRundownStateLocked 单播一条 `rundown.state`（DEC-51 第 2 项的硬边界）：走 SendDirect
// 因此**不进环形缓冲**，于是既不会推给别的连接，也不会被后来接入的 overlay 连接从快照里翻出来。
// seq 取 `client.seq + 1`，与握手补发的快照同一条「连接内单调递增」口径。
func (h *Hub) pushRundownStateLocked(client *Client, doc *contract.Object, reasonCode string) {
	if doc == nil {
		doc = contract.NewObject()
	}
	payload := contract.NewObject()
	// 键序 = TS 字面量 {rev, items, savedTs}（注意与落盘文档的 {rev, savedTs, items} 不同序）
	payload.SetIf("rev", doc.Get("rev"))
	payload.SetIf("items", doc.Get("items"))
	payload.SetIf("savedTs", doc.Get("savedTs"))
	if reasonCode != "" {
		payload.Set("reasonCode", contract.Str(reasonCode))
	}
	h.counters.RundownStatesSent += 1
	h.sendDirectLocked(client, "rundown.state", payload, client.Seq()+1)
}

// applyHelloLocked 对应 applyHello：视图声明 + 版本容错 + 同视图替换 + 三条补发帧。
func (h *Hub) applyHelloLocked(client *Client, envelope *contract.Object, api InboundAPI) Outcome {
	payload := envelope.Get("payload")
	viewVal := payload.Get("view")
	view := ""
	if v, ok := viewVal.Text(); ok && contract.ContainsAny(contract.ViewKinds, v) {
		view = v
	}
	var declaredVersion *float64
	if v := payload.Get("v"); v.IsFiniteNumber() {
		val := v.Num
		declaredVersion = &val
	}

	if view == "" {
		h.counters.HelloMissing += 1
		h.noteErrorLocked("hello-view",
			"session.hello 的 view 不是 "+contract.JoinSlash(contract.ViewKinds))
		h.log.Warn("transport.ws", "握手的 view 无法识别，按未声明处理", logFields("clientId", client.ID))
	} else {
		delete(h.anonymous, client.ID)
		client.setView(view)
		h.enforceViewBudget(client, view)
	}

	// 高于支持表的声明版本：连接继续服务，只计数（REQ-24「忽略并保持可用」）
	if declaredVersion != nil && !supportedVersion(*declaredVersion) {
		h.counters.HelloUnsupportedVersion += 1
		h.log.Warn("transport.ws", "客户端声明了不受支持的契约版本，网关继续服务", logFields(
			"clientId", client.ID,
			"declaredVersion", *declaredVersion,
			"supported", joinSupportedVersions(),
		))
	}
	client.setDeclaredVersion(declaredVersion)
	client.setHelloTs(h.now())

	snapshotSeq := client.Seq() + 1
	snapshot := h.snapshotPayloadLocked(snapshotSeq, client.View() == "overlay")
	h.sendDirectLocked(client, "session.snapshot", snapshot, snapshotSeq)

	// 主题状态：所有视图握手都补一条 `theme.state`（上屏面在渲染前要拿到当前主题）。
	// 与快照同口径走 SendDirect、seq 紧接快照；旧夹具的 api 没接 themeState 时跳过。
	if api != nil {
		var state *contract.Object
		h.throughAPI(func() { state = api.ThemeState() })
		if state != nil {
			themePayload := contract.NewObject()
			themePayload.SetIf("rev", state.Get("rev"))
			themePayload.SetIf("theme", state.Get("theme"))
			themePayload.SetIf("config", state.Get("config"))
			h.counters.ThemeStatesSent += 1
			h.sendDirectLocked(client, "theme.state", themePayload, client.Seq()+1)
		}
	}

	// ops 握手后再补一条 rundown.state（DEC-51 定稿第 2 项：下行只给这一条 ops 连接，绝不广播、
	// 绝不进环形缓冲）。overlay 永远拿不到 —— 清单文本进观众可见层的通路就断在这里。
	// 这里**不套来源门槛**：来源名单管的是「改得动本机配置」，而 ops 本就是本机操作者界面，
	// 「能改」不等于「能看到自己的」；跨源连接能读到在盘清单已被判可接受（写仍被拒）。
	// api 未接 rundownDoc 时**不记 lastError**：握手本身已成功，把一次能力缺口的静默跳过
	// 写进 lastError 会顶掉真正待排障的那条记录；`/status` 上它表现为 `hub.lastError` 的
	// 同层缺席 + `counters.rundownStatesSent` 恒 0（save 那一腿则计进 rundownRejected）。
	if view == "ops" && api != nil {
		var current *contract.Object
		h.throughAPI(func() { current = api.RundownDoc() })
		if current != nil {
			doc := current.Get("doc").ObjOrNil()
			if doc == nil {
				doc = contract.NewObject()
			}
			reasonCode := ""
			if !(current.Get("ok").IsBool() && current.Get("ok").Bool) {
				reasonCode = current.Get("reasonCode").StringOr("")
			}
			h.pushRundownStateLocked(client, doc, reasonCode)
		}
	}

	// 落库状态：ops/editor 握手后各补一条 storage.state（DEC-88）。旧夹具未接 storageState 时静默跳过；
	// 与主题/清单同口径走 SendDirect、seq 紧接前一条补发帧。
	if (view == "ops" || view == "editor") && api != nil {
		var current *contract.Object
		h.throughAPI(func() { current = api.StorageState() })
		if current != nil {
			payload := storagePayloadFrom(current, "", nil)
			h.counters.StorageStatesSent += 1
			h.sendDirectLocked(client, "storage.state", payload, client.Seq()+1)
		}
	}

	// 凭据脱敏视图：ops/editor 握手后各补一条 secrets.state（DEC-95 卡 A）。未接线时静默跳过；
	// 载荷由 secretsPayloadFrom 逐键白名单投影，观众可见层连接永远拿不到这一帧。
	if (view == "ops" || view == "editor") && api != nil {
		var current *contract.Object
		h.throughAPI(func() { current = api.SecretsState() })
		if current != nil {
			payload := secretsPayloadFrom(current, "", nil)
			h.counters.SecretsStatesSent += 1
			h.sendDirectLocked(client, "secrets.state", payload, client.Seq()+1)
		}
	}

	// 参数配置读数：ops/editor 握手后各补一条 config.state（DEC-92）。按 storage.state 的既有
	// 处理照搬——未接线时静默跳过（握手已成功，不顶掉 lastError），SendDirect + seq 紧接前一条，
	// 载荷逐键白名单投影，因此观众可见层连接拿不到这一帧，且 seed / effective 只到契约表内成员。
	if (view == "ops" || view == "editor") && api != nil {
		var current *contract.Object
		h.throughAPI(func() { current = api.ConfigState() })
		if current != nil {
			payload := configPayloadFrom(current, "", nil)
			h.counters.ConfigSaveStatesSent += 1
			h.sendDirectLocked(client, "config.state", payload, client.Seq()+1)
		}
	}

	eventsVal := snapshot.Get("events")
	h.log.Info("transport.ws", "握手完成并补发快照", logFields(
		"clientId", client.ID,
		"view", orUnannounced(view),
		"declaredVersion", orNone(declaredVersion),
		"snapshotSeq", snapshotSeq,
		"events", lengthOf(eventsVal),
	))
	return Outcome{Kind: OutcomeSnapshotSent, Seq: snapshotSeq}
}

/* ---------------- api 结果的读值小工具 ---------------- */

func apiMissing(method, channel string) string {
	return "入站 API 未接 " + method + "：" + channel + "没有接线"
}

func supportedVersion(v float64) bool {
	for _, allowed := range contract.SupportedEnvelopeVersions {
		if v == allowed {
			return true
		}
	}
	return false
}

func joinSupportedVersions() string {
	parts := make([]string, 0, len(contract.SupportedEnvelopeVersions))
	for _, v := range contract.SupportedEnvelopeVersions {
		parts = append(parts, contract.FormatNumber(v))
	}
	return joinComma(parts)
}

func joinComma(parts []string) string {
	out := ""
	for i, part := range parts {
		if i > 0 {
			out += ","
		}
		out += part
	}
	return out
}

// joinStrings 复刻 `(result.changed ?? []).join(",")`：非字符串元素走 JS 的 String()。
func joinStrings(arr *contract.Value) *contract.Value {
	if arr == nil || !arr.IsArray() {
		return contract.Str("")
	}
	parts := make([]string, 0, len(arr.Arr))
	for _, item := range arr.Arr {
		parts = append(parts, contract.JsString(item))
	}
	return contract.Str(joinComma(parts))
}

// joinIssuePaths 复刻 `(result.issues ?? []).map((i) => i.path).join(",")`。
// 注意 TS 取的是 issue 对象的 `path` 键；非字符串按 String() 折。
func joinIssuePaths(arr *contract.Value) string {
	if arr == nil || !arr.IsArray() {
		return ""
	}
	parts := make([]string, 0, len(arr.Arr))
	for _, item := range arr.Arr {
		parts = append(parts, contract.JsString(item.Get("path")))
	}
	return joinComma(parts)
}

// issuePair 是 issue 上线的**共用**两键形制，键序 path, message——TS 的
// `{path: i.path, message: i.message ?? ""}` 字面量。message 缺省或 null 落空串（`??` 只对
// undefined 生效，显式 null 在 TS 里会得到 null，这里按 TS 的 `?? ""` 同样把 null 折成空串，因为
// 现盘 ConfigIssue.message 是可选**字符串**，写不出 null）。
// 抽成一枚函数是为了让 `configIssueObjects` 能在同一份两键之上追加第三枚，而不是抄第二份两键形制。
func issuePair(item *contract.Value) *contract.Object {
	message := ""
	if v := item.Get("message"); isPresent(v) && !v.IsNull() {
		message = contract.JsString(v)
	}
	return contract.ObjectOf(
		"path", contract.JsString(item.Get("path")),
		"message", message,
	)
}

// issueObjects 是 theme.state / storage.state / secrets.state 共用的投影（**两键，不带 code**）。
// `config.state` 不吃它，走 `configIssueObjects`（DEC-118：那一帧的 issues 多带服务端拒绝码）。
func issueObjects(arr *contract.Value) *contract.Value {
	items := []*contract.Value{}
	if arr != nil && arr.IsArray() {
		for _, item := range arr.Arr {
			items = append(items, contract.ObjectValue(issuePair(item)))
		}
	}
	return contract.Array(items...)
}

// configIssueObjects 只服务 `config.state`：两键 + 第三枚 `code`（键序 path, message, code，
// 前两枚的键名与序与 `issueObjects` 逐字相同，第三枚追加在尾部 = 纯增量、逐字撤销）。
//
// 为什么只有这一帧多带（窄口径）：`config.save` 的页面向用户承诺「把**服务端同一枚拒绝码**和原因
// 一起念出来」（DEC-92 的用户裁决），而帧级 `reasonCode` 只有 `invalid-payload` / `config-invalid`
// 两枚粗码，念不出「哪一格为什么被拒」（DEC-118 的实物落差甲）。其余三帧没有这句承诺，形制不动。
//
// 安全面与两键版一致：只搬 `code`，**`expected` / `received` 照旧上不了线**——`code` 的取值是
// 生产者写死的字面量枚举（`secrets-denied` / `const-locked` / `type` / …，见 `docs/02` DEC-118
// 的码表），不来自被写的值；会带出原值的只有 `received`，那一枚仍然被丢。
//
// 不许给没有码值的 issue 硬塞默认码：源对象缺 `code`、或 `code` 不是非空字符串时，
// 该条就仍是两键形制（凭空多一枚假码会把「契约没给原因」读成「契约给了这一枚原因」）。
func configIssueObjects(arr *contract.Value) *contract.Value {
	items := []*contract.Value{}
	if arr != nil && arr.IsArray() {
		for _, item := range arr.Arr {
			obj := issuePair(item)
			if code, ok := item.Get("code").Text(); ok && code != "" {
				obj.Set("code", contract.Str(code))
			}
			items = append(items, contract.ObjectValue(obj))
		}
	}
	return contract.Array(items...)
}

// lengthOf 复刻 `.length`：数组按元素数，字符串按 UTF-16 码元数，其余返回 missing
// （TS 里 undefined 的键不会进 JSON 记录）。
func lengthOf(v *contract.Value) *contract.Value {
	if v == nil {
		return contract.Missing()
	}
	switch v.Kind {
	case contract.KindArray:
		return contract.Int(len(v.Arr))
	case contract.KindString:
		return contract.Int(contract.JsLen(v.Str))
	default:
		return contract.Missing()
	}
}

func orUnannounced(view string) string {
	if view == "" {
		return "unannounced"
	}
	return view
}

func orNone(v *float64) *contract.Value {
	if v == nil {
		return contract.Str("none")
	}
	return contract.Num(*v)
}

// filterReloadRequested 只认 filter.reload === true（DEC-85）：缺失 / false / 非对象都不算重读。
func filterReloadRequested(patch *contract.Value) bool {
	if patch == nil || patch.Kind != contract.KindObject || patch.Obj == nil {
		return false
	}
	filterPatch := patch.Obj.Get("filter").ObjOrNil()
	if filterPatch == nil {
		return false
	}
	reload := filterPatch.Get("reload")
	return reload != nil && reload.IsBool() && reload.Bool
}

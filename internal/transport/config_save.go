// 参数配置的点分路径写盘（DEC-92 §4～§7）：`config.save` → config.local.yaml → 重读 → 能热的立即生效。
//
// 与 SaveStorage / SaveSecrets 同一条纪律链：严格载荷校验 → 只改被点名的键路径（保留其它覆盖键、
// 键序与注释）→ 合成文档过 `ValidateOverlayConfig` → `persist.WriteAtomic` → 重读并更新内存配置 →
// 命中热改表的顺手走既有 `ApplyConfig`。次序是**校验 → 写盘 → 重读 → 热改 → 回执**：
// 写盘失败就停在写盘那步，运行期值一律不动（避免「界面说生效了、盘上没写」）。
//
// 三条服务端硬边界（不只是界面不画控件，§7）：
//  1. 首段为 `secrets` 的路径整条硬拒，且拒绝文案不复述被写的值（凭据的写面属 DEC-91 的 `secrets.set`）；
//  2. D 档（契约 `const` 钉死）与 E 档（本机暂无消费者）拒收——写进盘里要么过不了校验，要么什么都不改变；
//  3. 路径必须逐段命中契约的 `configFields`，未知路径与指向对象节点的整条拒收。
//
// 日志与 lastError 只念路径与档位（saved / unset / restartSections），被写的值一律不进（REQ-34）。
package transport

import (
	"errors"
	"os"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/persist"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
)

// configSecretsSection 是不进这条通用通道的首段（§7）：房间号 / SESSDATA 真值的写面另有通道。
const configSecretsSection = "secrets"

// configNoConsumerPaths 是 E 档清单：可写但今天不产生任何效果（§2.6 —— `resolveLayout` 零调用方、
// 几何全读静态令牌、Origin 白名单取契约常量而不是 YAML 值）。做成可编辑控件等于让用户保存一个
// 不生效的值，因此本批连写面一起关着；接线之后从这里摘掉即可。
var configNoConsumerPaths = []string{"layout.slots", "transport.gateway", "transport.devServer"}

// configUnsetRemoved / configUnsetAbsent 是 `unset` 条目的两种落点。还原不存在的键回 `ok: true`
// 并在这一位标 absent，不谎报删了东西（§5）。
const (
	configUnsetRemoved = "removed"
	configUnsetAbsent  = "absent"
)

// configHotPaths 是热改表的集合形态（**唯一来源** runtimecfg.PatchablePaths，不抄第二份名单）。
var configHotPaths = func() map[string]bool {
	out := map[string]bool{}
	for _, p := range runtimecfg.PatchablePaths() {
		out[p] = true
	}
	return out
}()

/* ============================ 载荷与路径判定 ============================ */

// configPathOp 是一条已经过形制校验的操作：点分路径 + （set 时）待写的值。
type configPathOp struct {
	path  []string
	label string
	value *contract.Value
}

// configUnsetOp 是一条还原操作，`status` 由手术结果回填（removed / absent）。
type configUnsetOp struct {
	path   []string
	label  string
	status string
}

// parseConfigSavePayload 校验载荷形制：只认 set / unset 两键，set 是对象、unset 是字符串数组，
// 两键至少要给一枚（与 secrets.set 同严格度）。路径本身的合法性不在这里判（那是 checkConfigPaths）。
func parseConfigSavePayload(payload *contract.Value) ([]configPathOp, []configUnsetOp, []contract.Issue) {
	issues := []contract.Issue{}
	sets := []configPathOp{}
	unsets := []configUnsetOp{}
	if payload == nil || !payload.IsObjectLike() || payload.IsArray() || payload.Obj == nil {
		return nil, nil, append(issues, contract.Issue{
			Path: "(root)", Code: "type",
			Message: "载荷必须是对象，且 set / unset 至少要给一枚",
		})
	}
	for _, key := range payload.Obj.Keys() {
		raw := payload.Obj.Get(key)
		switch key {
		case "set":
			obj := raw.ObjOrNil()
			if obj == nil {
				issues = append(issues, contract.Issue{
					Path: "set", Code: "type", Message: "set 必须是「点分路径 → 值」的对象", Expected: "object",
				})
				continue
			}
			for _, path := range obj.Keys() {
				segs, ok := splitConfigPath(path)
				if !ok {
					issues = append(issues, configPathShapeIssue("set", path))
					continue
				}
				sets = append(sets, configPathOp{path: segs, label: path, value: obj.Get(path)})
			}
		case "unset":
			if raw == nil || !raw.IsArray() {
				issues = append(issues, contract.Issue{
					Path: "unset", Code: "type", Message: "unset 必须是点分路径的数组", Expected: "array",
				})
				continue
			}
			for i, item := range raw.Arr {
				text, isText := item.Text()
				if !isText {
					issues = append(issues, contract.Issue{
						Path: "unset[" + contract.FormatInt(float64(i)) + "]", Code: "type",
						Message: "unset 的每一项必须是点分路径字符串", Expected: "string",
					})
					continue
				}
				segs, ok := splitConfigPath(text)
				if !ok {
					issues = append(issues, configPathShapeIssue("unset", text))
					continue
				}
				unsets = append(unsets, configUnsetOp{path: segs, label: text})
			}
		default:
			issues = append(issues, contract.Issue{
				Path: key, Code: "unknown-key", Message: "未知字段 " + key, Expected: "set | unset",
			})
		}
	}
	if len(issues) == 0 && len(sets) == 0 && len(unsets) == 0 {
		issues = append(issues, contract.Issue{
			Path: "set", Code: "missing", Message: "set / unset 至少要给一枚（空帧不写盘）",
		})
	}
	return sets, unsets, issues
}

// splitConfigPath 拆点分路径；空串、空段（`a..b`）、首尾点都算形制不对。
func splitConfigPath(path string) ([]string, bool) {
	if path == "" || strings.HasPrefix(path, ".") || strings.HasSuffix(path, ".") {
		return nil, false
	}
	segs := strings.Split(path, ".")
	for _, seg := range segs {
		if seg == "" {
			return nil, false
		}
	}
	return segs, true
}

// configPathShapeIssue 给路径形制的拒绝。文案里只有路径本身——被写的值一律不复述。
func configPathShapeIssue(bucket, path string) contract.Issue {
	return contract.Issue{
		Path: bucket + "[" + path + "]", Code: "unknown-path",
		Message: "路径 " + path + " 不是点分路径（不许有空段）",
	}
}

// configFieldAt 沿点分路径取契约字段表的节点；任一段命中不了给 nil。
// 这是路径合法性的唯一判据源（contract.OverlayConfigFields，与校验器同一张表）。
func configFieldAt(path []string) *contract.ConfigField {
	if len(path) == 0 {
		return nil
	}
	field := contract.FieldByName(path[0])
	for _, seg := range path[1:] {
		if field == nil {
			return nil
		}
		next := (*contract.ConfigField)(nil)
		for _, child := range field.Fields {
			if child.Name == seg {
				next = child.Field
				break
			}
		}
		field = next
	}
	return field
}

// checkConfigPaths 判每一条路径能不能碰：secrets 前缀硬拒、未知路径拒、对象节点拒（只允许叶子）、
// D 档（契约 const）与 E 档（无消费者）拒。issue 的 path 就是被点名的路径，message 只说原因，
// 被写的值一律不进（§7）。
func checkConfigPaths(sets []configPathOp, unsets []configUnsetOp) []contract.Issue {
	issues := []contract.Issue{}
	seen := map[string]string{} // label → 出处（set / unset），同一路径两边都给算冲突
	declared := func(bucket, label string) {
		if where, dup := seen[label]; dup {
			issues = append(issues, contract.Issue{
				Path: label, Code: "conflict",
				Message: "同一路径不能同时出现在 " + where + " 与 " + bucket,
			})
			return
		}
		seen[label] = bucket
	}
	for _, op := range sets {
		declared("set", op.label)
		issues = append(issues, checkConfigPath(op.label, op.path)...)
	}
	for _, op := range unsets {
		declared("unset", op.label)
		issues = append(issues, checkConfigPath(op.label, op.path)...)
	}
	return issues
}

func checkConfigPath(label string, path []string) []contract.Issue {
	if path[0] == configSecretsSection {
		// 硬拒，且不复述被写的值（也不说「值像什么」——只说这一档走哪条通道）
		return []contract.Issue{{
			Path: label, Code: "secrets-denied",
			Message: "secrets 段不走参数配置通道：房间号与 SESSDATA 请用凭据页（secrets.set）写",
		}}
	}
	if contract.FieldByName(path[0]) == nil {
		return []contract.Issue{{
			Path: label, Code: "unknown-path",
			Message:  "配置根没有这一段 " + path[0],
			Expected: strings.Join(contract.ConfigRootNames(), " | "),
		}}
	}
	field := configFieldAt(path)
	if field == nil {
		return []contract.Issue{{
			Path: label, Code: "unknown-path", Message: "契约的 configFields 里没有这一项",
		}}
	}
	if field.Kind == contract.FkObject {
		return []contract.Issue{{
			Path: label, Code: "path-not-leaf",
			Message: "只能写叶子键，" + label + " 是一段映射（要改它下面的具体键）", Expected: "leaf",
		}}
	}
	// D 档：校验表里带 const 的叶子写别的值必被 ValidateOverlayConfig 打死，与其让整帧因为合成
	// 文档不过而失败，不如在这里点名「这一枚被契约钉死了」。
	if field.Const != nil {
		return []contract.Issue{{
			Path: label, Code: "const-locked",
			Message:  label + " 由契约钉死为 " + contract.JsString(field.Const) + "，不可改",
			Expected: contract.JsString(field.Const),
		}}
	}
	if contract.ContainsAny(configNoConsumerPaths, label) {
		return []contract.Issue{{
			Path: label, Code: "no-consumer",
			Message: label + " 在本机没有消费者：写进盘里今天不产生任何效果，本批不开放改（DEC-92 §3 的 E 档）",
		}}
	}
	return nil
}

/* ============================ 三层读盘（overrides 的唯一判据源） ============================ */

// configLayers 是一次现读盘得到的三层值。`overrides` 是**被本机覆盖的键路径全集**（点分、文档序），
// /status.config.overrides 与 config.state 都吃这一份，不抄第二份判定（DEC-92 §8）。
type configLayers struct {
	base      *contract.Object
	local     *contract.Object
	merged    *contract.Object
	overrides []string
}

// readConfigLayers 现读 config.yaml 与 config.local.yaml。模板读不到时 base 为 nil，
// 调用方按「读不到就不动盘」处理；secrets 段不进 merged，也不进 overrides。
func (s *Server) readConfigLayers() configLayers {
	s.mu.Lock()
	baseFile := s.paths.ConfigBaseFile
	localFile := s.paths.ConfigLocalFile
	s.mu.Unlock()
	layers := configLayers{
		base:  readConfigObject(baseFile),
		local: readConfigObject(localFile),
	}
	switch {
	case layers.base != nil && layers.local != nil:
		merged := runtimecfg.DeepMerge(contract.ObjectValue(layers.base), contract.ObjectValue(layers.local))
		if obj := merged.ObjOrNil(); obj != nil {
			layers.merged = obj
		}
	case layers.base != nil:
		layers.merged = layers.base.Clone()
	case layers.local != nil:
		layers.merged = layers.local.Clone()
	}
	if layers.merged != nil {
		layers.merged.Delete("secrets")
	}
	layers.overrides = configOverridePaths(layers.local)
	return layers
}

func readConfigObject(file string) *contract.Object {
	read := paths.ReadYAMLFile(file)
	if !read.OK {
		return nil
	}
	return read.Value.ObjOrNil()
}

// configOverridePaths 把本机覆盖文件摊成被覆盖的**叶子**路径集。规则三条：
//  1. 首段 secrets 整段跳过（这条通道不碰它，读数也不该把它外显）；
//  2. 契约表里是叶子的（string / integer / number / boolean / slots / theme）就此为止，
//     不再往下钻——`layout.slots.chat.x` 这种手写形制在界面上就是一枚 `layout.slots`；
//  3. 表里是映射而盘上也是映射才继续下钻；表里没有的段照样下钻到底（手写的多余键也是真覆盖，
//     /status 上要说得清）。
func configOverridePaths(local *contract.Object) []string {
	out := []string{}
	if local == nil {
		return out
	}
	var walk func(prefix []string, obj *contract.Object)
	walk = func(prefix []string, obj *contract.Object) {
		for _, key := range obj.Keys() {
			next := append(append([]string{}, prefix...), key)
			if len(next) == 1 && next[0] == configSecretsSection {
				continue
			}
			label := strings.Join(next, ".")
			if field := configFieldAt(next); field != nil && field.Kind != contract.FkObject {
				out = append(out, label)
				continue
			}
			if child := obj.Get(key).ObjOrNil(); child != nil {
				walk(next, child)
				continue
			}
			out = append(out, label)
		}
	}
	walk(nil, local)
	return out
}

// configOverridesView 是 overrides 的线上形制（纯路径名，值一律不上线）。
func configOverridesView(overrides []string) *contract.Value {
	return stringsValue(overrides)
}

// configSeedEffective 按 overrides 取「模板值」与「盘上合并后的落盘值」。
// 只含契约 configFields 表内成员（§7）：表外的路径留在 overrides 里说清「盘上有这一格」，
// 但不进 seed / effective——界面没有渲染它的行，也不该由这条通道给它的回落值。
func configSeedEffective(layers configLayers, overrides []string) (*contract.Object, *contract.Object) {
	seed := contract.NewObject()
	effective := contract.NewObject()
	for _, label := range overrides {
		segs, ok := splitConfigPath(label)
		if !ok {
			continue
		}
		field := configFieldAt(segs)
		if field == nil {
			continue
		}
		seed.Set(label, missingToNull(valueAt(layers.base, segs)))
		effective.Set(label, missingToNull(valueAt(layers.merged, segs)))
	}
	return seed, effective
}

func missingToNull(v *contract.Value) *contract.Value {
	if v == nil || v.Kind == contract.KindMissing {
		return contract.Null()
	}
	return v
}

// valueAt 按点分路径取值；任一段不是对象或不存在给 Missing。
func valueAt(obj *contract.Object, path []string) *contract.Value {
	if obj == nil {
		return contract.Missing()
	}
	current := contract.ObjectValue(obj)
	for _, seg := range path {
		current = current.Get(seg)
	}
	return current
}

/* ============================ 状态帧 ============================ */

// ConfigState 现读盘给出 `config.state` 的读数面：握手补发与保存回执共用同一次计算，
// 于是「握手时看到的状态」与「保存后看到的状态」不可能各算一遍。
func (a inboundAPI) ConfigState() *contract.Object {
	s := a.s
	s.mu.Lock()
	rev := s.configRev
	s.mu.Unlock()
	return a.configState(rev, true, nil, nil, nil, nil, false, nil)
}

// configState 拼 config.state 载荷。键序 = DEC-92 §4 声明序；overrides / seed / effective
// 每次现读盘（与 /status 的清单段同口径，不留投影）。
func (a inboundAPI) configState(
	rev int,
	ok bool,
	saved []string,
	unsets []configUnsetOp,
	issues []contract.Issue,
	applied []string,
	restartSource bool,
	restartSections []string,
) *contract.Object {
	layers := a.s.readConfigLayers()
	seed, effective := configSeedEffective(layers, layers.overrides)
	unsetItems := make([]*contract.Value, 0, len(unsets))
	for _, op := range unsets {
		status := op.status
		if status == "" {
			status = configUnsetAbsent
		}
		unsetItems = append(unsetItems, contract.ObjectValue(contract.ObjectOf(
			"path", op.label, "status", status,
		)))
	}
	return contract.ObjectOf(
		"rev", rev,
		"ok", ok,
		"saved", stringsValue(saved),
		"unset", contract.Array(unsetItems...),
		"issues", issuesValue(runtimecfg.IssueObjects(issues)),
		"applied", stringsValue(applied),
		"restartSource", restartSource,
		"restartSections", stringsValue(restartSections),
		"overrides", configOverridesView(layers.overrides),
		"seed", contract.ObjectValue(seed),
		"effective", contract.ObjectValue(effective),
	)
}

/* ============================ 写盘 ============================ */

// SaveConfig 是参数配置唯一写盘入口（DEC-92 S1）：载荷 → 路径判定 → 在盘模板 + 覆盖合并 →
// 只改被点名的键路径 → 合成文档校验 → 原子写 → 重读 → 命中的顺手热改 → 回执。
//
// 「一次页面上的保存 = 一帧」：set 与 unset 同帧出现时也是一次原子写，不存在部分落盘。
func (a inboundAPI) SaveConfig(payload *contract.Value) *contract.Object {
	s := a.s
	sets, unsets, issues := parseConfigSavePayload(payload)
	if len(issues) == 0 {
		issues = checkConfigPaths(sets, unsets)
	}
	if len(issues) > 0 {
		// 只念路径：joinIssuePaths 取的是 path 键，被写的值不在其中
		s.log.Warn("config", "参数配置载荷被拒绝", logging.Fields("fields", joinIssuePaths(issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "invalid-payload",
			"issues", issuesValue(runtimecfg.IssueObjects(issues)),
		)
	}

	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()

	layers := s.readConfigLayers()
	if layers.base == nil {
		s.log.Warn("config", "在盘配置不可读，拒绝用参数配置写入覆盖",
			logging.Fields("reason", paths.ReasonMissing+"/"+paths.ReasonUnreadable))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}

	var doc *yaml.Node
	data, err := os.ReadFile(s.paths.ConfigLocalFile)
	created := false
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
			s.log.Warn("config", "本机覆盖配置不可读，拒绝用参数配置写入覆盖",
				logging.Fields("reason", paths.ReasonUnreadable))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		created = true
		doc = newLocalConfigDocForConfig()
	} else {
		parsed, _, parseErr := paths.ParseYAMLNode(data)
		if parseErr != nil || ensureYAMLDocumentMapping(parsed) != nil {
			s.log.Warn("config", "本机覆盖配置非法，拒绝用参数配置写入覆盖",
				logging.Fields("reason", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		doc = parsed
	}

	// 先还原后写入：同一路径两边都给已在上面判冲突拒掉了，这里的次序只影响「读起来顺不顺」。
	for i, op := range unsets {
		removed, err := deleteYAMLPath(doc, op.path)
		if err != nil {
			s.log.Warn("config", "参数配置还原被拒绝", logging.Fields(
				"reason", paths.ReasonInvalidYAML, "field", op.label))
			return contract.ObjectOf(
				"ok", false, "reasonCode", "config-invalid",
				"issues", issuesValue(runtimecfg.IssueObjects([]contract.Issue{{
					Path: op.label, Code: "type", Message: err.Error(),
				}})),
			)
		}
		unsets[i].status = configUnsetAbsent
		if removed {
			unsets[i].status = configUnsetRemoved
		}
	}
	saved := make([]string, 0, len(sets))
	for _, op := range sets {
		if err := setYAMLPath(doc, op.path, valueToYAMLNode(op.value)); err != nil {
			s.log.Warn("config", "参数配置写入被拒绝", logging.Fields(
				"reason", "yaml-path", "field", op.label))
			return contract.ObjectOf(
				"ok", false, "reasonCode", "config-invalid",
				"issues", issuesValue(runtimecfg.IssueObjects([]contract.Issue{{
					Path: op.label, Code: "type", Message: err.Error(),
				}})),
			)
		}
		saved = append(saved, op.label)
	}

	// 值校验吃的是**整份**「种子 + 新覆盖」的合成文档：不过就不落盘（§4）。
	localValue, err := paths.YAMLNodeValue(doc)
	if err != nil {
		s.log.Warn("config", "本机覆盖配置无法解码，拒绝写盘",
			logging.Fields("reason", paths.ReasonInvalidYAML))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	merged := runtimecfg.DeepMerge(contract.ObjectValue(layers.base), localValue)
	mergedObj := merged.ObjOrNil()
	if mergedObj == nil {
		s.log.Warn("config", "合并后的配置形状非法，拒绝写盘", logging.Fields("reason", "(空)"))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	mergedObj.Delete("secrets")
	if verdict := contract.ValidateOverlayConfig(contract.ObjectValue(mergedObj)); !verdict.OK {
		s.log.Warn("config", "参数配置合成文档校验未通过，未写盘",
			logging.Fields("fields", joinIssuePaths(verdict.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", issuesValue(runtimecfg.IssueObjects(verdict.Issues)),
		)
	}
	yamlBytes, err := encodeYAMLDoc(doc)
	if err != nil {
		s.log.Warn("config", "参数配置无法编码，未写盘", logging.Fields("reason", "encode-failed"))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	wrote := persist.WriteAtomic(s.paths.ConfigLocalFile, string(yamlBytes))
	if !wrote.OK {
		// 停在写盘那步：运行期值与内存配置一律不动（§4）
		s.log.Warn("config", "参数配置写盘失败",
			logging.Fields("reasonCode", wrote.ReasonCode, "detail", wrote.Detail))
		return contract.ObjectOf("ok", false, "reasonCode", wrote.ReasonCode)
	}

	// 写盘成功才更新内存：重读走既有装载路径，随后热改吃重读后的值。
	boot := runtimecfg.LoadBootstrap(s.paths)
	reloaded := boot.Config != nil
	if !reloaded {
		s.log.Warn("config", "参数配置已写盘但重读失败，需重启网关",
			logging.Fields("state", string(boot.State), "detail", boot.Message))
	}
	hot := make([]string, 0, len(sets)+len(unsets))
	for _, op := range sets {
		if configHotPaths[op.label] {
			hot = append(hot, op.label)
		}
	}
	for _, op := range unsets {
		if op.status == configUnsetRemoved && configHotPaths[op.label] {
			hot = append(hot, op.label)
		}
	}
	applied := []string{}
	// restartSource 念的是「**这一帧真的重拨了数据源**」，不是「点了重拨档那格的名」，
	// 更不是「这一帧要重启网关」（后者是下面的 restartSections）。完整算式（DEC-118 定性为设计如此）：
	//
	//	restartSource = 写盘成功且重读成功 && len(hot) > 0 && ApplyConfig 成功 &&
	//	                (runtimecfg 的 changed ∩ {source.active, source.seed, thresholds.giftCoin} ≠ ∅
	//	                 || 当前通道是 enhancer 且 enabled / ackRisk 真变了)      —— server.go:642
	//
	// 三个推论，都是实物而不是缺陷：① 只改热改表外的格子（persist.* 一类）时 hot 为空、压根不跑
	// ApplyConfig，于是恒为 false；② 点了重拨档那格但**写的值等于现值**时 ApplyPatch 不记 changed，
	// 于是 false（真没重拨）；③ 与 restartSections 对「值没变」的口径本就不同——那一列按「有没有被
	// 热改表接住」判，刻意不看值（见下面的 hotHandled 注释）。两态对照的用例见
	// config_save_test.go 的 TestConfigSaveRestartSourceTwoStates。
	restartSource := false
	applyIssues := []contract.Issue{}
	if reloaded && len(hot) > 0 {
		result := a.ApplyConfig(configHotPatch(boot.Config, hot))
		if result.Get("ok").IsBool() && result.Get("ok").Bool {
			for _, item := range result.Get("changed").Arr {
				if text, isText := item.Text(); isText {
					applied = append(applied, text)
				}
			}
			restartSource = result.Get("restartSource").IsBool() && result.Get("restartSource").Bool
		} else if items := result.Get("issues").Arr; len(items) > 0 {
			// 盘上已写、热改没成：这不算写盘失败，照实报「需重启才生效」并附拒因。
			for _, item := range items {
				message := ""
				if v := item.Get("message"); v.IsString() {
					message = v.Str
				}
				applyIssues = append(applyIssues, contract.Issue{
					Path: item.Get("path").StringOr("(root)"), Code: "apply-failed", Message: message,
				})
			}
			s.log.Warn("config", "参数配置已写盘，热改被拒（按重启生效处理）",
				logging.Fields("fields", joinIssuePaths(applyIssues)))
		}
	}
	// 热改表命中的路径都不算「需重启」，哪怕取值本来就等于现值（ApplyConfig 只把真变了的记进 changed）。
	hotHandled := map[string]bool{}
	if reloaded {
		for _, label := range hot {
			hotHandled[label] = true
		}
	}
	restartSections := configRestartSections(hotHandled, sets, unsets)

	s.mu.Lock()
	s.configRev++
	rev := s.configRev
	if reloaded {
		s.configDoc = cloneObject(boot.Config)
		s.bootstrap = boot
	}
	s.mu.Unlock()

	issues = append(issues, applyIssues...)
	state := a.configState(rev, true, saved, unsets, issues, applied, restartSource, restartSections)
	s.log.Info("config", "参数配置已写入本机覆盖", logging.Fields(
		"rev", rev,
		"saved", strings.Join(saved, ","),
		"unset", joinUnsetOps(unsets),
		"applied", strings.Join(applied, ","),
		"restartSections", strings.Join(restartSections, ","),
		"restartSource", restartSource,
		"created", created,
		"bytes", wrote.Bytes,
	))
	return contract.ObjectOf("ok", true, "state", state)
}

// joinUnsetOps 把还原清单压成日志串（只有路径与 removed/absent，值不入日志）。
func joinUnsetOps(unsets []configUnsetOp) string {
	parts := make([]string, 0, len(unsets))
	for _, op := range unsets {
		parts = append(parts, op.label+":"+op.status)
	}
	return strings.Join(parts, ",")
}

// configRestartSections 给出「改了要重启网关才生效」的段名（去重、按被点名的次序）。
// 判据只有一条：这一格没被热改表接住。段名取首段，界面上的重启条幅按它点名。
func configRestartSections(hotHandled map[string]bool, sets []configPathOp, unsets []configUnsetOp) []string {
	out := []string{}
	seen := map[string]bool{}
	push := func(label string) {
		if hotHandled[label] {
			return
		}
		section := label
		if i := strings.Index(label, "."); i > 0 {
			section = label[:i]
		}
		if seen[section] {
			return
		}
		seen[section] = true
		out = append(out, section)
	}
	for _, op := range sets {
		push(op.label)
	}
	for _, op := range unsets {
		if op.status != configUnsetRemoved {
			continue // 盘上本就没有这格，没东西需要重启才消失
		}
		push(op.label)
	}
	return out
}

// configHotPatch 把重读后的配置摊成既有的热改补丁形状（`{source:{enhancer:{enabled:…}}}`）。
// 只摊被点名的热改路径：补丁里没有的叶子，ApplyPatch 就不会碰。
func configHotPatch(config *contract.Object, labels []string) *contract.Value {
	patch := contract.NewObject()
	for _, label := range labels {
		segs, ok := splitConfigPath(label)
		if !ok || len(segs) < 2 {
			continue
		}
		value := valueAt(config, segs)
		if value.Kind == contract.KindMissing {
			continue
		}
		holder := patch
		for _, seg := range segs[:len(segs)-1] {
			next := holder.Get(seg).ObjOrNil()
			if next == nil {
				next = contract.NewObject()
				holder.Set(seg, contract.ObjectValue(next))
			}
			holder = next
		}
		holder.Set(segs[len(segs)-1], value)
	}
	return contract.ObjectValue(patch)
}

// newLocalConfigDocForConfig 在 config.local.yaml 不存在时造一份空根映射（内容由 setYAMLPath 填）。
func newLocalConfigDocForConfig() *yaml.Node {
	root := &yaml.Node{
		Kind:        yaml.MappingNode,
		Tag:         "!!map",
		HeadComment: "config/config.local.yaml — 本机覆盖写（已被 .gitignore 忽略）；config.save 只改被点名的键路径，其余覆盖与 secrets 保留",
	}
	return &yaml.Node{Kind: yaml.DocumentNode, Content: []*yaml.Node{root}}
}

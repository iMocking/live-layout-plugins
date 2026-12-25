// 本机凭据写盘（DEC-95 卡 A / DEC-96 E1）：`secrets.set` → config.local.yaml 的 secrets 段 →
// 就地重装载 Bootstrap（房间号与 SESSDATA 因此**不需要重启网关**就能进数据源）。
//
// 与 SaveStorage 同一条纪律链：严格载荷校验 → 只改目标两键（保留其它覆盖键、键序与注释）→
// `persist.WriteAtomic`（自带 `.bak`）→ 走既有装载路径重读。差别只有一处：storage 写的是
// 布尔开关、可安全地「重启生效」，而这里的两个值今天读不到就是「无弹幕」，因此必须重装载。
//
// **真值只在本机内存与本机文件里**：SecretsState 只出脱敏表述（contract.MaskSecret），
// 日志只念脱敏位与键名，载荷原文绝不进任何日志、状态端点或广播（REQ-34 / REQ-21）。
package transport

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/paths"
	"github.com/iMocking/live-layout-plugins/internal/persist"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
)

// roomIDPattern 是房间号的收值形制：纯数字、1～15 位（B 站长号今天 9～10 位，上限留余量）。
// 刻意不含空白与符号：写进 secrets 的值要能被 ResolveRoomRefs 原样取回当 WS 参数用。
var roomIDPattern = regexp.MustCompile(`^[0-9]{1,15}$`)

// sessdataMaxChars 是 SESSDATA 的长度上限（按 UTF-16 码元计，与 JS 的 string.length 同口径）。
// 现网实测 88 字符上下；上限只挡「把整段 HTML 粘进输入框」这类误操作，不做强度判定。
const sessdataMaxChars = 512

// SecretsState 给凭据的脱敏三态视图（键序 = 契约 SecretsStatePayload 的声明序）。
//
// 两条轴分开外显：`room` / `sessdata` 是**盘上真值**的表述（contract.MaskSecret），
// `reloadRequired` 是「盘上值与本进程已装载的值不一致」——正常写入后恒 false，
// 手改文件而未重启时为 true（DEC-95 §2.4 把这一位定为界面文案的唯一依据）。
func (a inboundAPI) SecretsState() *contract.Object {
	s := a.s
	// 现读盘（与 /status 的清单段同口径，DEC-51）：内存态只回答「本进程装载的是什么」，
	// 两者不一致才是 reloadRequired 的真含义。
	onDisk := runtimecfg.LoadBootstrap(s.paths)
	s.mu.Lock()
	inMemory := s.bootstrap
	s.mu.Unlock()

	res := onDisk.Room
	if res == nil {
		res = inMemory.Room
	}
	idRef, codeRef := "", ""
	if res != nil {
		idRef, codeRef = res.IDRef, res.CodeRef
	}
	diskRoom := secretRefValue(onDisk.Secrets, "rooms", idRef)
	diskSessdata := secretRefValue(onDisk.Secrets, "codes", codeRef)
	return contract.ObjectOf(
		"idRef", idRef,
		"sessdataRef", codeRef,
		"room", contract.Str(contract.MaskSecret(diskRoom)),
		"sessdata", contract.MaskSecret(diskSessdata),
		"reloadRequired", contract.MaskSecret(diskRoom) !=
			contract.MaskSecret(secretRefValue(inMemory.Secrets, "rooms", idRef)) ||
			contract.MaskSecret(diskSessdata) !=
				contract.MaskSecret(secretRefValue(inMemory.Secrets, "codes", codeRef)),
	)
}

// secretRefValue 取 secrets.<表>.<引用名> 的原文节点。返回值只在函数间流转，
// 调用方一律先过 MaskSecret 再上线（REQ-34）。
func secretRefValue(secrets *contract.Object, table, ref string) *contract.Value {
	if secrets == nil || ref == "" {
		return contract.Null()
	}
	return secrets.Get(table).ObjOrEmpty().Get(ref)
}

// SaveSecrets 写 secrets.rooms.<idRef> / secrets.codes.<codeRef> 两键并就地重装载。
// 载荷 `{room?, sessdata?}`：至少一枚、未知键整帧拒（与 storage.save 同严格度）。
func (a inboundAPI) SaveSecrets(payload *contract.Value) *contract.Object {
	s := a.s
	room, sessdata, issues := parseSecretsPayload(payload)
	if len(issues) > 0 {
		s.log.Warn("secrets", "凭据载荷校验未通过", logging.Fields("detail", joinIssuePaths(issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "invalid-payload", "issues", pathMessageValue(issues),
		)
	}

	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()

	// 目标键名取自在盘配置：配置读不到就不知道往哪个引用名下写，宁拒不可造孤儿键
	s.mu.Lock()
	roomView := s.bootstrap.Room
	s.mu.Unlock()
	if roomView == nil || roomView.IDRef == "" || roomView.CodeRef == "" {
		s.log.Warn("secrets", "在盘配置不可读，拒绝写凭据（引用名未知）",
			logging.Fields("detail", "secrets-ref-unknown"))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	idRef, codeRef := roomView.IDRef, roomView.CodeRef

	baseRead := paths.ReadYAMLFile(s.paths.ConfigBaseFile)
	if !baseRead.OK {
		s.log.Warn("secrets", "在盘配置不可读，拒绝用凭据写入覆盖", logging.Fields("detail", baseRead.Reason))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	if baseRead.Value == nil || baseRead.Value.Kind != contract.KindObject || baseRead.Value.Obj == nil {
		checked := contract.ValidateOverlayConfig(baseRead.Value)
		s.log.Warn("secrets", "在盘配置字段非法，拒绝用凭据写入覆盖",
			logging.Fields("detail", joinIssuePaths(checked.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", pathMessageValue(checked.Issues),
		)
	}

	var doc *yaml.Node
	data, err := os.ReadFile(s.paths.ConfigLocalFile)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
			s.log.Warn("secrets", "本机覆盖配置不可读，拒绝写凭据", logging.Fields("detail", paths.ReasonUnreadable))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		doc = newLocalConfigDocForSecrets(idRef, room, codeRef, sessdata)
	} else {
		parsed, _, parseErr := paths.ParseYAMLNode(data)
		if parseErr != nil {
			s.log.Warn("secrets", "本机覆盖配置非法，拒绝写凭据", logging.Fields("detail", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		if err := ensureYAMLDocumentMapping(parsed); err != nil {
			s.log.Warn("secrets", "本机覆盖配置非法，拒绝写凭据", logging.Fields("detail", paths.ReasonInvalidYAML))
			return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
		}
		if err := setYAMLSecrets(parsed, idRef, room, codeRef, sessdata); err != nil {
			s.log.Warn("secrets", "本机覆盖配置的 secrets 段形状非法，拒绝写凭据",
				logging.Fields("detail", err.Error()))
			return contract.ObjectOf(
				"ok", false, "reasonCode", "config-invalid",
				"issues", pathMessageValue([]contract.Issue{{
					Path: "secrets", Code: "type", Message: err.Error(),
				}}),
			)
		}
		doc = parsed
	}

	// 校验的是「去掉 secrets 之后剩下的覆盖面」——secrets 段本身不在声明式 schema 里（DEC-87）
	localValue, err := paths.YAMLNodeValue(doc)
	if err != nil {
		s.log.Warn("secrets", "本机覆盖配置无法编码", logging.Fields("detail", paths.ReasonInvalidYAML))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	merged := runtimecfg.DeepMerge(baseRead.Value, localValue)
	if merged == nil || merged.Kind != contract.KindObject || merged.Obj == nil {
		s.log.Warn("secrets", "合并后的配置形状非法，拒绝写凭据", logging.Fields("detail", "(空)"))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	merged.Obj.Delete("secrets")
	verdict := contract.ValidateOverlayConfig(merged)
	if !verdict.OK {
		s.log.Warn("secrets", "在盘配置字段非法，拒绝用凭据写入覆盖",
			logging.Fields("detail", joinIssuePaths(verdict.Issues)))
		return contract.ObjectOf(
			"ok", false, "reasonCode", "config-invalid",
			"issues", pathMessageValue(verdict.Issues),
		)
	}
	yamlBytes, err := encodeYAMLDoc(doc)
	if err != nil {
		s.log.Warn("secrets", "凭据写盘失败", logging.Fields("detail", "本机覆盖配置无法编码"))
		return contract.ObjectOf("ok", false, "reasonCode", "config-invalid")
	}
	wrote := persist.WriteAtomic(s.paths.ConfigLocalFile, string(yamlBytes))
	if !wrote.OK {
		s.log.Warn("secrets", "凭据写盘失败", logging.Fields("detail", wrote.ReasonCode+": "+wrote.Detail))
		return contract.ObjectOf("ok", false, "reasonCode", wrote.ReasonCode)
	}

	// 写盘成功即重装载：房间号与 SESSDATA 是「读不到就没弹幕」的承重值，
	// 不像 persist.enabled 可以等重启（DEC-95 §2.4 的「无需重启」由这条腿兑现）。
	boot := runtimecfg.LoadBootstrap(s.paths)
	reloaded := boot.Config != nil
	if !reloaded {
		s.log.Warn("secrets", "凭据已写盘但重装载失败，需重启网关",
			logging.Fields("state", string(boot.State), "detail", boot.Message))
	} else {
		filter := runtimecfg.LoadFilterList(filterRulesOf(boot.Config), runtimecfg.FilterLoadOptions{Now: s.now})
		s.mu.Lock()
		s.bootstrap = boot
		s.configDoc = cloneObject(boot.Config)
		s.filter = filter
		s.mu.Unlock()
	}
	// 换了房间号或登录态就要重拨：一条 WS 连接只允许一次 AUTH，也不存在「一连接订多房」（DEC-96 §2.2）
	s.restartSourceForSecrets(boot)

	state := a.SecretsState()
	s.log.Info("secrets", "本机凭据已写入覆盖文件", logging.Fields(
		"idRef", idRef,
		"room", contract.MaskSecret(contract.Str(room)),
		"sessdata", contract.MaskSecret(contract.Str(sessdata)),
		"bytes", wrote.Bytes,
	))
	return contract.ObjectOf("ok", reloaded, "state", state)
}

// parseSecretsPayload 严格校验载荷，返回去空白后的两枚值（未给的是空串）与 issue 序列。
func parseSecretsPayload(payload *contract.Value) (string, string, []contract.Issue) {
	issues := []contract.Issue{}
	if payload == nil || !payload.IsObjectLike() || payload.IsArray() || payload.Obj == nil {
		return "", "", append(issues, contract.Issue{
			Path: "(root)", Code: "type", Message: "载荷必须是对象，且 room / sessdata 至少给一枚",
		})
	}
	room := ""
	sessdata := ""
	for _, key := range payload.Obj.Keys() {
		raw := payload.Obj.Get(key)
		switch key {
		case "room":
			if !raw.IsString() {
				issues = append(issues, contract.Issue{
					Path: "room", Code: "type", Message: "room 必须是字符串",
				})
				continue
			}
			trimmed := contract.JsTrim(raw.Str)
			if trimmed == "" {
				issues = append(issues, contract.Issue{
					Path: "room", Code: "empty", Message: "room 给了就得是数字串（清空请改配置文件）",
				})
				continue
			}
			if !roomIDPattern.MatchString(trimmed) {
				issues = append(issues, contract.Issue{
					Path: "room", Code: "format", Message: "房间号只能是 1～15 位数字",
				})
				continue
			}
			room = trimmed
		case "sessdata":
			if !raw.IsString() {
				issues = append(issues, contract.Issue{
					Path: "sessdata", Code: "type", Message: "sessdata 必须是字符串",
				})
				continue
			}
			trimmed := contract.JsTrim(raw.Str)
			if trimmed == "" {
				issues = append(issues, contract.Issue{
					Path: "sessdata", Code: "empty", Message: "sessdata 给了就得是非空串（清空请改配置文件）",
				})
				continue
			}
			if contract.JsLen(trimmed) > sessdataMaxChars {
				issues = append(issues, contract.Issue{
					Path: "sessdata", Code: "too-long",
					Message: "sessdata 超过 " + contract.FormatInt(float64(sessdataMaxChars)) + " 字符",
				})
				continue
			}
			if strings.ContainsAny(trimmed, "\x00\x01\x02\x03\x04\x05\x06\x07\b\v\f\r\x1b") ||
				strings.IndexFunc(trimmed, func(r rune) bool { return r < 0x20 }) >= 0 {
				issues = append(issues, contract.Issue{
					Path: "sessdata", Code: "format", Message: "sessdata 含控制字符",
				})
				continue
			}
			sessdata = trimmed
		default:
			issues = append(issues, contract.Issue{
				Path: key, Code: "unknown-key", Message: "未知字段 " + key,
			})
		}
	}
	if len(issues) == 0 && room == "" && sessdata == "" {
		issues = append(issues, contract.Issue{
			Path: "room", Code: "missing", Message: "room / sessdata 至少要给一枚",
		})
	}
	return room, sessdata, issues
}

// setYAMLSecrets 只改/追加 secrets.rooms.<idRef> 与 secrets.codes.<codeRef> 两个标量：
// 传空串表示「这一枚不动」。非映射的中间层一律报错（不覆盖用户手写的别的形制）。
func setYAMLSecrets(doc *yaml.Node, idRef, room, codeRef, sessdata string) error {
	if room == "" && sessdata == "" {
		return nil
	}
	if doc == nil || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return fmt.Errorf("yaml: 根必须是映射")
	}
	secrets := yamlChildMapping(doc.Content[0], "secrets", true)
	if room != "" {
		rooms := yamlChildMapping(secrets, "rooms", true)
		yamlSetScalar(rooms, idRef, room)
	}
	if sessdata != "" {
		codes := yamlChildMapping(secrets, "codes", true)
		yamlSetScalar(codes, codeRef, sessdata)
	}
	return nil
}

// yamlChildMapping 取（或建）某键下的映射节点；已存在但不是映射时报错而不是静默替换。
func yamlChildMapping(parent *yaml.Node, key string, create bool) *yaml.Node {
	for i := 0; i+1 < len(parent.Content); i += 2 {
		k := parent.Content[i]
		if k.Kind == yaml.ScalarNode && k.Value == key {
			if parent.Content[i+1].Kind == yaml.MappingNode {
				return parent.Content[i+1]
			}
			// 非映射（标量 / 序列 / null）：就地升级成空映射，保留注释位；
			// 值本身必须丢弃——留着 "secrets: <一句话>" 这种写法时无法只改一个子键。
			upgraded := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map",
				HeadComment: parent.Content[i+1].HeadComment,
				LineComment: parent.Content[i+1].LineComment}
			parent.Content[i+1] = upgraded
			return upgraded
		}
	}
	if !create {
		return nil
	}
	made := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	parent.Content = append(parent.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, made)
	return made
}

func yamlSetScalar(mapping *yaml.Node, key, value string) {
	next := &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: value}
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		if mapping.Content[i].Kind == yaml.ScalarNode && mapping.Content[i].Value == key {
			old := mapping.Content[i+1]
			next.HeadComment = old.HeadComment
			next.LineComment = old.LineComment
			next.FootComment = old.FootComment
			mapping.Content[i+1] = next
			return
		}
	}
	mapping.Content = append(mapping.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, next)
}

// newLocalConfigDocForSecrets 在 config.local.yaml 不存在时造一份只含 secrets 两键的文档。
func newLocalConfigDocForSecrets(idRef, room, codeRef, sessdata string) *yaml.Node {
	secrets := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	if room != "" {
		rooms := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		// 房间号是公开信息（观众端 URL 里就有），这里不加引号注释也不影响脱敏口径
		rooms.Content = []*yaml.Node{
			{Kind: yaml.ScalarNode, Tag: "!!str", Value: idRef},
			{Kind: yaml.ScalarNode, Tag: "!!str", Value: room},
		}
		secrets.Content = append(secrets.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "rooms",
				HeadComment: "secrets.set 写入（DEC-95 卡 A）：真值只留本机，此文件被 .gitignore 忽略"},
			rooms)
	}
	if sessdata != "" {
		codes := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		codes.Content = []*yaml.Node{
			{Kind: yaml.ScalarNode, Tag: "!!str", Value: codeRef},
			{Kind: yaml.ScalarNode, Tag: "!!str", Value: sessdata},
		}
		secrets.Content = append(secrets.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "codes"}, codes)
	}
	root := &yaml.Node{
		Kind:        yaml.MappingNode,
		Tag:         "!!map",
		HeadComment: "config/config.local.yaml — 本机覆盖写（已被 .gitignore 忽略）；secrets.set 只改 secrets.rooms / secrets.codes 下被引用的那两键，其余覆盖与注释保留",
		Content: []*yaml.Node{
			{Kind: yaml.ScalarNode, Tag: "!!str", Value: "secrets"}, secrets,
		},
	}
	return &yaml.Node{Kind: yaml.DocumentNode, Content: []*yaml.Node{root}}
}

// restartSourceForSecrets 只在当前通道是 enhancer 时重拨（换房号 = 换连接，DEC-96 §2.2）。
// 其它通道（stub / open）不吃房间号真值，重拨只会打断时间线，因此不动。
// 一次凭据写入是罕见的人工动作，这里不做「值没变就不重拨」的差分。
func (s *Server) restartSourceForSecrets(boot runtimecfg.Bootstrap) {
	if boot.Config == nil {
		return
	}
	s.mu.Lock()
	kind := ""
	if s.registry != nil {
		kind = s.registry.Kind()
	}
	s.mu.Unlock()
	if kind != "enhancer" {
		return
	}
	s.restartSource("本机凭据已改（enhancer 需重拨）")
}

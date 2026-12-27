// 配置装载与「未配置」状态（承接退役前的 apps/gateway/src/bootstrap.ts，T-0.4 / REQ-27 / REQ-26 / DEC-1 / DEC-22）。
//
// 关键行为：真实配置或密钥文件缺失时**返回状态对象**，不 panic、不调用 os.Exit。
// M1 的 WS 服务与状态端点会复用这里的返回值，因此这里不能有任何副作用。
//
// 规格 §1.2 的包树里没有独立的 bootstrap 包，故本文件住在 runtimecfg 内，入口名 LoadBootstrap /
// RedactedStatus。脱敏口径（规格 §4.5）：RedactedStatus 只出 state/message/missing/issues/source/
// thresholds/room 七键，房间号与身份码原文一律不出（room 只给引用名与摘要）。
package runtimecfg

import (
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

// State 是装载三态。
type State string

const (
	// StateReady 表示配置合法且房间引用可解析。
	StateReady State = "ready"
	// StateUnconfigured 表示缺文件或密钥未填：系统可用但处于未配置态（REQ-27）。
	StateUnconfigured State = "unconfigured"
	// StateInvalid 表示文件存在但字段非法：给出字段级错误名（DEC-22 的代价项）。
	StateInvalid State = "invalid"
)

// Bootstrap 是装载结果，字段与 TS 的 Bootstrap 一一对应（Config/Room 为 nil 即 TS 的 undefined）。
type Bootstrap struct {
	State State
	// Message 是面向人的中文状态说明；失败时包含下一步动作。
	Message string
	// Issues 是字段级错误，State 为 invalid 时非空。
	Issues []contract.Issue
	// Missing 是未配置项清单（缺哪个文件、缺哪个引用名）。
	Missing []string
	// Config 是校验通过的配置；未配置/非法时为 nil。
	Config *contract.Object
	// Room 是房间标识解析结果（只在本机内存中，日志须走 Summary）。
	Room *contract.RoomResolution
	// Secrets 是合并后的密钥段原文（仅进程内部使用：eventstore 解析 databases DSN）；
	// 绝不进入 RedactedStatus / /status / 日志（REQ-34 / DEC-87）。
	Secrets *contract.Object
	Paths   paths.Paths
}

// IssueObjects 给出线上形制的 issue 序列。
func (b Bootstrap) IssueObjects() []*contract.Object { return IssueObjects(b.Issues) }

func messageFor(issues []contract.Issue) string {
	parts := make([]string, 0, len(issues))
	for _, issue := range issues {
		parts = append(parts, issue.Path+": "+issue.Message)
	}
	return strings.Join(parts, "; ")
}

// LoadBootstrap 读入库模板 + 本机覆盖（YAML）并给出状态。任何 IO 失败都被吸收成状态，而不是异常。
//
// 传入零值 Paths 时按 paths.GatewayPaths 现算（对应 TS 的默认参 `paths = gatewayPaths()`）。
func LoadBootstrap(p paths.Paths) Bootstrap {
	if p.ConfigBaseFile == "" {
		p = paths.GatewayPaths(paths.Overrides{
			RepoRoot:        p.RepoRoot,
			ConfigDir:       p.ConfigDir,
			DataDir:         p.DataDir,
			ConfigBaseFile:  p.ConfigBaseFile,
			ConfigLocalFile: p.ConfigLocalFile,
			RundownFile:     p.RundownFile,
		})
	}
	baseFile := paths.ReadYAMLFile(p.ConfigBaseFile)

	if !baseFile.OK {
		if baseFile.Reason == paths.ReasonMissing {
			return Bootstrap{
				State: StateUnconfigured,
				Message: "未配置：缺少 " + p.ConfigBaseFile +
					"。下一步：从版本库恢复入库模板 config/config.yaml（本机覆盖写 " + p.ConfigLocalFile + "）",
				Issues:  []contract.Issue{},
				Missing: []string{p.ConfigBaseFile},
				Paths:   p,
			}
		}
		return Bootstrap{
			State:   StateInvalid,
			Message: "配置文件无法读取（" + baseFile.Reason + "）：" + baseFile.Detail,
			Issues: []contract.Issue{{
				Path: "(file)", Code: "type", Message: baseFile.Detail,
				Expected: "yaml", Received: baseFile.Reason,
			}},
			Missing: []string{},
			Paths:   p,
		}
	}

	localFile := paths.ReadYAMLFile(p.ConfigLocalFile)
	if !localFile.OK && localFile.Reason != paths.ReasonMissing {
		return Bootstrap{
			State:   StateInvalid,
			Message: "本机覆盖配置无法读取（" + localFile.Reason + "）：" + localFile.Detail,
			Issues: []contract.Issue{{
				Path: "(file)", Code: "type", Message: localFile.Detail,
				Expected: "yaml", Received: localFile.Reason,
			}},
			Missing: []string{},
			Paths:   p,
		}
	}

	merged := baseFile.Value.DeepClone()
	// 空文件 / 纯注释的本机覆盖解析成 KindNull：按「缺省」处理，不拿 Null 去深合并把模板整份顶掉。
	if localFile.OK && localFile.Value != nil && localFile.Value.Kind != contract.KindNull {
		merged = DeepMerge(merged, localFile.Value)
	}
	if merged == nil || merged.Kind != contract.KindObject || merged.Obj == nil {
		result := contract.ValidateOverlayConfig(merged)
		return Bootstrap{
			State: StateInvalid,
			Message: "配置字段非法：" + messageFor(result.Issues) +
				"。下一步：按字段名修正 " + p.ConfigLocalFile + "（本机覆盖）或 " + p.ConfigBaseFile + "（模板）",
			Issues:  result.Issues,
			Missing: []string{},
			Paths:   p,
		}
	}
	var secrets *contract.Object
	if sv := merged.Obj.Get("secrets"); sv.Kind != contract.KindMissing {
		secrets = sv.ObjOrNil()
	}
	configRaw := merged.Obj.Clone()
	configRaw.Delete("secrets")
	result := contract.ValidateOverlayConfig(contract.ObjectValue(configRaw))
	if !result.OK || result.Value == nil {
		return Bootstrap{
			State: StateInvalid,
			Message: "配置字段非法：" + messageFor(result.Issues) +
				"。下一步：按字段名修正 " + p.ConfigLocalFile + "（本机覆盖）或 " + p.ConfigBaseFile + "（模板）",
			Issues:  result.Issues,
			Missing: []string{},
			Paths:   p,
		}
	}
	config := result.Value

	room := contract.ResolveRoomRefs(config, secrets)

	if room.State == "unconfigured" {
		// 下一步只点名**就绪判定真要求**的那几枚（DEC-100）：把已经填好的房号和 enhancer 不要求的
		// 身份码一起念出来，会让用户读成「界面没看见我填的房号」——这正是「配了却没弹幕」最难归因的地方。
		wants := make([]string, 0, 2)
		if room.NeedRoom {
			wants = append(wants, "secrets.rooms."+room.IDRef)
		}
		if room.NeedCode {
			wants = append(wants, "secrets.codes."+room.CodeRef)
		}
		step := "下一步：按 " + p.ConfigLocalFile + " 里 secrets 段的引用名补全（该文件已被 gitignore）"
		if len(wants) > 0 {
			step = "下一步：在 " + p.ConfigLocalFile + " 的 secrets 段中填写 " +
				strings.Join(wants, " / ") + "（该文件已被 gitignore）"
		}
		return Bootstrap{
			State:   StateUnconfigured,
			Message: room.Summary + "。" + step,
			Issues:  []contract.Issue{},
			Missing: room.Missing,
			Config:  config,
			Room:    &room,
			Secrets: secrets,
			Paths:   p,
		}
	}

	return Bootstrap{
		State:   StateReady,
		Message: "已配置：" + room.Summary,
		Issues:  []contract.Issue{},
		Missing: []string{},
		Config:  config,
		Room:    &room,
		Secrets: secrets,
		Paths:   p,
	}
}

// RedactedStatus 是状态端点/日志用的脱敏视图：绝不含房间号、身份码、密钥原文（REQ-34 / REQ-21）。
//
// 键序逐字照 TS 的对象字面量：state / message / missing / issues / source / thresholds / room。
// 其中 issues 只出 path/code/message（expected/received 留给补丁回包），room 只出引用名与摘要。
func RedactedStatus(b Bootstrap) *contract.Object {
	missing := make([]*contract.Value, 0, len(b.Missing))
	for _, item := range b.Missing {
		missing = append(missing, contract.Str(item))
	}
	issues := make([]*contract.Value, 0, len(b.Issues))
	for _, issue := range b.Issues {
		issues = append(issues, contract.ObjectValue(contract.ObjectOf(
			"path", issue.Path, "code", issue.Code, "message", issue.Message,
		)))
	}
	var source, thresholds *contract.Value = contract.Null(), contract.Null()
	if b.Config != nil {
		if v := b.Config.Get("source"); v.Kind != contract.KindMissing {
			source = v
		}
		if v := b.Config.Get("thresholds"); v.Kind != contract.KindMissing {
			thresholds = v
		}
	}
	var room *contract.Value = contract.Null()
	if b.Room != nil {
		room = contract.ObjectValue(contract.ObjectOf(
			"idRef", b.Room.IDRef,
			"codeRef", b.Room.CodeRef,
			"summary", b.Room.Summary,
		))
	}
	return contract.ObjectOf(
		"state", string(b.State),
		"message", b.Message,
		"missing", contract.Array(missing...),
		"issues", contract.Array(issues...),
		"source", source,
		"thresholds", thresholds,
		"room", room,
	)
}

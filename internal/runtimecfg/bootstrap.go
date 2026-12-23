// 配置装载与「未配置」状态（对应 apps/gateway/src/bootstrap.ts，T-0.4 / REQ-27 / REQ-26 / DEC-1 / DEC-22）。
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
	Room  *contract.RoomResolution
	Paths paths.Paths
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

// LoadBootstrap 读配置 + 密钥并给出状态。任何 IO 失败都被吸收成状态，而不是异常。
//
// 传入零值 Paths 时按 paths.GatewayPaths 现算（对应 TS 的默认参 `paths = gatewayPaths()`）。
func LoadBootstrap(p paths.Paths) Bootstrap {
	if p.ConfigFile == "" {
		p = paths.GatewayPaths(paths.Overrides{
			RepoRoot:    p.RepoRoot,
			ConfigDir:   p.ConfigDir,
			DataDir:     p.DataDir,
			SecretsFile: p.SecretsFile,
			FilterFile:  p.FilterFile,
			RundownFile: p.RundownFile,
		})
	}
	configFile := paths.ReadJSONFile(p.ConfigFile)

	if !configFile.OK {
		if configFile.Reason == paths.ReasonMissing {
			return Bootstrap{
				State: StateUnconfigured,
				Message: "未配置：缺少 " + p.ConfigFile +
					"。下一步：复制 config/overlay.config.example.json 为 overlay.config.local.json",
				Issues:  []contract.Issue{},
				Missing: []string{p.ConfigFile},
				Paths:   p,
			}
		}
		return Bootstrap{
			State:   StateInvalid,
			Message: "配置文件无法读取（" + configFile.Reason + "）：" + configFile.Detail,
			Issues: []contract.Issue{{
				Path: "(file)", Code: "type", Message: configFile.Detail,
				Expected: "json", Received: configFile.Reason,
			}},
			Missing: []string{},
			Paths:   p,
		}
	}

	result := contract.ValidateOverlayConfig(configFile.Value)
	if !result.OK || result.Value == nil {
		return Bootstrap{
			State: StateInvalid,
			Message: "配置字段非法：" + messageFor(result.Issues) +
				"。下一步：按字段名修正 " + p.ConfigFile,
			Issues:  result.Issues,
			Missing: []string{},
			Paths:   p,
		}
	}
	config := result.Value

	secretsFile := paths.ReadJSONFile(p.SecretsFile)
	if !secretsFile.OK && secretsFile.Reason != paths.ReasonMissing {
		return Bootstrap{
			State:   StateInvalid,
			Message: "密钥文件无法读取（" + secretsFile.Reason + "）：" + secretsFile.Detail,
			Issues: []contract.Issue{{
				Path: "secrets", Code: "type", Message: secretsFile.Detail,
				Expected: "json", Received: secretsFile.Reason,
			}},
			Missing: []string{},
			Config:  config,
			Paths:   p,
		}
	}

	var secrets *contract.Object
	if secretsFile.OK {
		secrets = secretsFile.Value.ObjOrNil()
	}
	room := contract.ResolveRoomRefs(config, secrets)

	if room.State == "unconfigured" {
		return Bootstrap{
			State: StateUnconfigured,
			Message: "未配置：" + room.Summary + "。下一步：在 " + p.SecretsFile +
				" 中填写 rooms." + room.IDRef + " / codes." + room.CodeRef + "（该文件已被 gitignore）",
			Issues:  []contract.Issue{},
			Missing: room.Missing,
			Config:  config,
			Room:    &room,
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

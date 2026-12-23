// Package paths 是网关侧的文件路径与「只读不抛」的 JSON 装载（对应 apps/gateway/src/paths.ts，REQ-27 / DEC-22）。
//
// 仓库根发现规则必须与 TS 侧同源（规格 §4.4）：向上最多 8 级找带 `workspaces` 的 package.json，
// 否则从起点退三级。clone 到别的目录深度时，两端必须读到同一份配置。
package paths

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// Paths 是网关用到的路径集（字段与 GatewayPaths 一一对应）。
type Paths struct {
	RepoRoot    string
	ConfigDir   string
	ConfigFile  string
	SecretsFile string
	FilterFile  string
	DataDir     string
	RundownFile string
}

// Overrides 是可选覆写（无 CLI 开关能改配置目录，只有测试与 runner 注入）。
type Overrides struct {
	RepoRoot    string
	ConfigDir   string
	ConfigFile  string
	SecretsFile string
	FilterFile  string
	DataDir     string
	RundownFile string
}

// FindRepoRoot 向上找带 workspaces 字段的 package.json —— 不依赖固定的相对深度。
func FindRepoRoot(start string) string {
	if start == "" {
		wd, err := os.Getwd()
		if err != nil {
			return "."
		}
		start = wd
	}
	dir, err := filepath.Abs(start)
	if err != nil {
		dir = start
	}
	for i := 0; i < 8; i++ {
		manifest := filepath.Join(dir, "package.json")
		if data, err := os.ReadFile(manifest); err == nil {
			var parsed map[string]json.RawMessage
			if json.Unmarshal(data, &parsed) == nil {
				if raw, ok := parsed["workspaces"]; ok && !isFalsyJSON(raw) {
					return dir
				}
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return filepath.Clean(filepath.Join(absOr(start), "..", "..", ".."))
}

// isFalsyJSON 判定 workspaces 字段是否为 JS 假值（`null` / `false` / 空串 / 0 / 缺字段）。
// 空数组**不算**假值 —— TS 侧判据是 `if (parsed.workspaces)`，而 `[]` 在 JS 里为真。
func isFalsyJSON(raw json.RawMessage) bool {
	text := strings.TrimSpace(string(raw))
	switch text {
	case "null", "false", `""`, "0":
		return true
	}
	return false
}

func absOr(p string) string {
	if abs, err := filepath.Abs(p); err == nil {
		return abs
	}
	return p
}

// GatewayPaths 派生四个本机文件路径（文件名由契约层提供，不在此处硬编码）。
func GatewayPaths(o Overrides) Paths {
	repoRoot := o.RepoRoot
	if repoRoot == "" {
		repoRoot = FindRepoRoot("")
	}
	configDir := o.ConfigDir
	if configDir == "" {
		configDir = filepath.Join(repoRoot, "config")
	}
	dataDir := o.DataDir
	if dataDir == "" {
		dataDir = filepath.Join(repoRoot, "data")
	}
	p := Paths{
		RepoRoot:    repoRoot,
		ConfigDir:   configDir,
		DataDir:     dataDir,
		ConfigFile:  filepath.Join(configDir, "overlay.config.local.json"),
		SecretsFile: filepath.Join(configDir, contract.SecretsFileName),
		FilterFile:  filepath.Join(configDir, "danmaku-filter.local.txt"),
		RundownFile: filepath.Join(dataDir, "rundown.local.json"),
	}
	if o.ConfigFile != "" {
		p.ConfigFile = o.ConfigFile
	}
	if o.SecretsFile != "" {
		p.SecretsFile = o.SecretsFile
	}
	if o.FilterFile != "" {
		p.FilterFile = o.FilterFile
	}
	if o.RundownFile != "" {
		p.RundownFile = o.RundownFile
	}
	return p
}

// ReadReason 是装载失败原因（missing = 「未配置」而不是错误）。
const (
	ReasonMissing     = "missing"
	ReasonUnreadable  = "unreadable"
	ReasonInvalidJSON = "invalid-json"
)

// JSONReadResult 是 readJsonFile 的返回形制。
type JSONReadResult struct {
	OK     bool
	Value  *contract.Value
	Reason string
	Detail string
}

// ReadJSONFile 读 JSON：文件不存在是「未配置」，不是错误（REQ-27）。
func ReadJSONFile(file string) JSONReadResult {
	data, err := os.ReadFile(file)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) || os.IsNotExist(err) {
			return JSONReadResult{OK: false, Reason: ReasonMissing, Detail: file}
		}
		return JSONReadResult{OK: false, Reason: ReasonUnreadable, Detail: file + ": " + err.Error()}
	}
	value, err := contract.ParseBytes(data)
	if err != nil {
		return JSONReadResult{OK: false, Reason: ReasonInvalidJSON, Detail: file + ": " + err.Error()}
	}
	return JSONReadResult{OK: true, Value: value}
}

// ReadTextFile 读文本（名单用），区分「不在盘」与「读不到」。
func ReadTextFile(file string) (string, *JSONReadResult) {
	data, err := os.ReadFile(file)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) || os.IsNotExist(err) {
			return "", &JSONReadResult{OK: false, Reason: ReasonMissing, Detail: file}
		}
		return "", &JSONReadResult{OK: false, Reason: ReasonUnreadable,
			Detail: file + ": " + err.Error()}
	}
	return string(data), nil
}

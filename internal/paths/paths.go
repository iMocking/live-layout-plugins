// Package paths 是网关侧的文件路径与「只读不抛」的 YAML 装载（REQ-27 / DEC-22 / DEC-84）。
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
	RepoRoot        string
	ConfigDir       string
	ConfigBaseFile  string
	ConfigLocalFile string
	DataDir         string
	RundownFile     string
}

// Overrides 是可选覆写。配置/数据目录**可以**由 CLI 旗标与 env 改（`--config-dir` /
// `--data-dir`，见 internal/paths/launch.go 与 DEC-90），但那两层只在本包外面算好目录再填进来：
// 本函数仍是文件名派生的唯一去处，覆写者不许在这里另拼一次 `config.local.yaml`。
type Overrides struct {
	RepoRoot        string
	ConfigDir       string
	ConfigBaseFile  string
	ConfigLocalFile string
	DataDir         string
	RundownFile     string
}

// FilterRuleMaxChars 是单条规则的正文上限（**唯一来源**）：
// 装载侧把超长行记为 parseErrors 并跳过（DEC-85）。
const FilterRuleMaxChars = 120

// FileExists 是「在盘且可 stat」。
func FileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// FindRepoRoot 向上找带 workspaces 字段的 package.json —— 不依赖固定的相对深度。
// 找不到时退三级（与 TS 侧同形制），这条兜底由 internal/paths 的测试锁着，不改。
func FindRepoRoot(start string) string {
	root, _ := FindRepoRootOr(start)
	return root
}

// FindRepoRootOr 同 FindRepoRoot，但带一个「真找到了清单」的位：单文件发行件要靠它区分
// 「在仓里跑」与「被拷到别处跑」（后者该用 exe 同目录的旁挂配置，而不是三级回退猜出来的根）。
func FindRepoRootOr(start string) (string, bool) {
	if start == "" {
		wd, err := os.Getwd()
		if err != nil {
			return ".", false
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
					return dir, true
				}
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return filepath.Clean(filepath.Join(absOr(start), "..", "..", "..")), false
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

// GatewayPaths 派生本机文件路径（文件名由契约层提供，不在此处硬编码）。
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
		RepoRoot:        repoRoot,
		ConfigDir:       configDir,
		DataDir:         dataDir,
		ConfigBaseFile:  filepath.Join(configDir, contract.ConfigBaseFileName),
		ConfigLocalFile: filepath.Join(configDir, contract.ConfigLocalFileName),
		RundownFile:     filepath.Join(dataDir, "rundown.local.json"),
	}
	if o.ConfigBaseFile != "" {
		p.ConfigBaseFile = o.ConfigBaseFile
	}
	if o.ConfigLocalFile != "" {
		p.ConfigLocalFile = o.ConfigLocalFile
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
	ReasonInvalidYAML = "invalid-yaml"
)

// ReadResult 是只读装载的返回形制。
type ReadResult struct {
	OK     bool
	Value  *contract.Value
	Reason string
	Detail string
}

// ReadYAMLFile 读 YAML：文件不存在是「未配置」，不是错误（REQ-27）。
func ReadYAMLFile(file string) ReadResult {
	data, err := os.ReadFile(file)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) || os.IsNotExist(err) {
			return ReadResult{OK: false, Reason: ReasonMissing, Detail: file}
		}
		return ReadResult{OK: false, Reason: ReasonUnreadable, Detail: file + ": " + err.Error()}
	}
	value, err := ParseYAML(data)
	if err != nil {
		return ReadResult{OK: false, Reason: ReasonInvalidYAML, Detail: file + ": " + err.Error()}
	}
	return ReadResult{OK: true, Value: value}
}

// ReadTextFile 读文本（名单用），区分「不在盘」与「读不到」。
func ReadTextFile(file string) (string, *ReadResult) {
	data, err := os.ReadFile(file)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) || os.IsNotExist(err) {
			return "", &ReadResult{OK: false, Reason: ReasonMissing, Detail: file}
		}
		return "", &ReadResult{OK: false, Reason: ReasonUnreadable,
			Detail: file + ": " + err.Error()}
	}
	return string(data), nil
}

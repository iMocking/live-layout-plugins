// 名单路径的限域与单条规则上界（对应 apps/gateway/src/runtime-config.ts 的限域段，REQ-46 / DEC-37 / AC-A-53）
//
// 归属说明：TS 侧这段住在 runtime-config.ts，而 persist.ts 也要读它。规格 §1.2 的依赖表里
// `persist → { contract, paths }` 没有 persist→runtimecfg 这条边，因此把纯路径逻辑落到 paths：
// 判定只用文件系统与路径原语，不碰生效值，语义不变、边也不成环。
//
// 判定分两层，缺一层都不闭合：
//  1. **形状**：字段表声明的 pattern 允许 `..` 段与绝对形态（DEC-37 不收紧声明），所以形状层拦不住逃逸；
//  2. **落点**：必须落在 configDir 之内。词法轴比未解析的两侧，realpath 轴比解析后的两侧（混拼法会误杀目录内名单）。
//
// 锚点缺失（configDir 未传）时只做词法判定：含 `..` 段一律拒，绝对形态拒（无从判定），
// 相对形制原样返回相对串，读取那次按进程 CWD 解析。
package paths

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// FilterRuleMaxChars 是单条规则的正文上限（**唯一来源**）：
// 装载侧把超长行记为 parseErrors 并跳过，`filter.append` 的入站闸门读同一个数（DEC-51）。
const FilterRuleMaxChars = 120

// 限域拒绝原因（面向诊断，不进可见输出；面向运维的拒绝文案走补丁校验）。
const (
	RefusalOutsideConfigDir = "outside-config-dir"
	RefusalNoAnchor         = "no-anchor"
)

// Confinement 是限域判定结果。
type Confinement struct {
	OK bool
	// Resolved 只在通过时给出；被拒时为空串，调用方不得拿被拒路径去读文件。
	Resolved string
	// Lexical 是词法解析结果（无论通过与否都给，供装载方回显同形结果）。
	Lexical string
	// Refusal 是被拒原因码。
	Refusal string
	// Reason 是给人看的短句：不含路径本身（AC-A-53 的「不回显解析后的绝对路径」）。
	Reason string
}

// resolvePath 对应 Node 的 path.resolve（相对 CWD 拼成绝对并规范化）。
func resolvePath(p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return filepath.Clean(p)
	}
	return abs
}

// hasDotSegment 是词法逃逸形制：任一段是 `..`（两种斜杠都当分隔符，跨平台一致地判）。
func hasDotSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return true
		}
	}
	for _, seg := range strings.Split(p, string(filepath.Separator)) {
		if seg == ".." {
			return true
		}
	}
	return false
}

// isInside 判定 child 是否等于 root 或在其内：整段比较（/cfg 不算 /cfg-x 之内），
// win32 大小写不敏感（C:\ 与 c:\、CONFIG 与 config 是同一个目录）。
func isInside(child, root string) bool {
	fold := func(p string) string {
		if runtime.GOOS == "windows" {
			return strings.ToLower(p)
		}
		return p
	}
	c := fold(resolvePath(child))
	r := fold(resolvePath(root))
	return c == r || strings.HasPrefix(c, r+string(filepath.Separator))
}

// realpathDeepest 逐级向上找最近的已存在祖先做解析，再把缺失段接回去：
// 目标常常不存在（「无名单」是合法态），直接解析会失败。64 跳是守卫而不是业务上限。
func realpathDeepest(target string) string {
	missing := []string{}
	node := target
	for guard := 0; guard < 64; guard++ {
		if real, err := filepath.EvalSymlinks(node); err == nil {
			if len(missing) == 0 {
				return real
			}
			parts := make([]string, 0, len(missing)+1)
			parts = append(parts, real)
			for i := len(missing) - 1; i >= 0; i-- {
				parts = append(parts, missing[i])
			}
			return filepath.Join(parts...)
		}
		parent := filepath.Dir(node)
		if parent == node {
			break
		}
		missing = append(missing, filepath.Base(node))
		node = parent
	}
	return resolvePath(target)
}

// ConfineFilterPath 是名单路径的限域判定（热改校验、装载与写盘共用同一个函数）。
func ConfineFilterPath(path string, configDir string) Confinement {
	anchored := configDir != ""
	// 词法落点：绝对形态按自身解析（/etc/x.txt 在 win32 上落到当前盘根，不该当成 config 相对），
	// 其余按「相对 config/」拼接；`./x.txt` 这类同目录写法合法，不计入逃逸。
	lexical := resolvePath(path)
	if anchored {
		if filepath.IsAbs(path) {
			lexical = resolvePath(path)
		} else {
			lexical = resolvePath(filepath.Join(resolvePath(configDir), path))
		}
	}
	if hasDotSegment(path) {
		return Confinement{OK: false, Lexical: lexical,
			Refusal: RefusalOutsideConfigDir, Reason: "路径含上级目录段"}
	}
	if !anchored {
		if filepath.IsAbs(path) {
			return Confinement{OK: false, Lexical: lexical, Refusal: RefusalNoAnchor,
				Reason: "未提供配置目录锚点，绝对路径无从判定落点"}
		}
		return Confinement{OK: true, Resolved: path, Lexical: lexical}
	}
	anchor := resolvePath(configDir)
	if !isInside(lexical, anchor) {
		return Confinement{OK: false, Lexical: lexical,
			Refusal: RefusalOutsideConfigDir, Reason: "解析后落在配置目录之外"}
	}
	root := realpathDeepest(anchor)
	real := realpathDeepest(lexical)
	if !isInside(real, root) {
		return Confinement{OK: false, Lexical: lexical,
			Refusal: RefusalOutsideConfigDir, Reason: "经符号链解析后落在配置目录之外"}
	}
	return Confinement{OK: true, Resolved: real, Lexical: lexical}
}

// FileExists 是「在盘且可 stat」（写盘侧要区分首建行与追加行）。
func FileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

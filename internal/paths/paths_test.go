// 路径面用例（§4.4 的仓库根发现 + REQ-27 / DEC-22 的「只读不抛」装载）
//
// 仓库根规则必须与 TS 侧同源：向上找带 `workspaces` 的 package.json，找不到才退三级。
// clone 到别的目录深度时两端要读到同一份配置，所以这里按「形制」断而非按绝对路径断。
package paths

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// writeFile 落一份夹具（返回值是绝对路径，测试内不拼本机目录）。
func writeFile(t *testing.T, file, body string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatalf("建目录失败：%v", err)
	}
	if err := os.WriteFile(file, []byte(body), 0o644); err != nil {
		t.Fatalf("写文件失败：%v", err)
	}
	return file
}

func TestFindRepoRootWalksUpToWorkspacesManifest(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "package.json"), `{"name":"mono","workspaces":["apps/*"]}`)
	nested := filepath.Join(root, "apps", "gateway", "src")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("建嵌套目录失败：%v", err)
	}
	if got := FindRepoRoot(nested); filepath.Clean(got) != filepath.Clean(root) {
		t.Errorf("仓库根 = %q，应为夹具根 %q", got, root)
	}
	// 最近的带 workspaces 的清单优先（深层清单不会被上层盖掉）
	writeFile(t, filepath.Join(root, "apps", "package.json"), `{"workspaces":["gateway"]}`)
	if got := FindRepoRoot(nested); filepath.Clean(got) != filepath.Clean(filepath.Join(root, "apps")) {
		t.Errorf("就近原则失效：仓库根 = %q", got)
	}
}

func TestFindRepoRootTreatsFalsyWorkspacesAsAbsent(t *testing.T) {
	falsy := []string{"null", "false", `""`, "0"}
	for _, body := range falsy {
		root := t.TempDir()
		writeFile(t, filepath.Join(root, "package.json"), `{"name":"mono","workspaces":`+body+`}`)
		nested := filepath.Join(root, "a", "b", "c")
		if err := os.MkdirAll(nested, 0o755); err != nil {
			t.Fatalf("建目录失败：%v", err)
		}
		// 假值 ⇒ 不认这层清单，退三级（TS 的 `resolve(start, "../../..")`，起点是 a/b/c）
		if got := filepath.Clean(FindRepoRoot(nested)); got != filepath.Clean(root) {
			t.Errorf("workspaces=%s 时仓库根 = %q，应为 %q", body, got, root)
		}
	}
	// 空数组在 JS 里是**真值** ⇒ 这层算命中（把 `[]` 当假值会与 TS 分叉）
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "package.json"), `{"workspaces":[]}`)
	nested := filepath.Join(root, "a", "b", "c")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("建目录失败：%v", err)
	}
	if got := filepath.Clean(FindRepoRoot(nested)); got != filepath.Clean(root) {
		t.Errorf("workspaces=[] 未按真值命中：%q", got)
	}
	// 清单不可解析同样按「不算命中」处理（继续向上，而非抛错）
	unreadableRoot := t.TempDir()
	writeFile(t, filepath.Join(unreadableRoot, "package.json"), `{not json`)
	nested2 := filepath.Join(unreadableRoot, "a", "b", "c")
	if err := os.MkdirAll(nested2, 0o755); err != nil {
		t.Fatalf("建目录失败：%v", err)
	}
	if got := filepath.Clean(FindRepoRoot(nested2)); got != filepath.Clean(unreadableRoot) {
		t.Errorf("坏清单改变了回退形制：%q", got)
	}
}

func TestFindRepoRootOnRealCheckoutFindsManifestWithWorkspaces(t *testing.T) {
	// 空起点 = 当前工作目录（go test 落在包目录）：真仓必须被认出来
	root := FindRepoRoot("")
	manifest := filepath.Join(root, "package.json")
	if info, err := os.Stat(manifest); err != nil || info.IsDir() {
		t.Fatalf("从包目录向上没找到可用清单（root=%q）：%v", root, err)
	}
	raw, err := os.ReadFile(manifest)
	if err != nil {
		t.Fatalf("根清单读取失败：%v", err)
	}
	parsed, err := contract.ParseBytes(raw)
	if err != nil || parsed.Kind != contract.KindObject {
		t.Fatalf("根清单装载失败：%v", err)
	}
	if parsed.Obj.Get("workspaces").Kind == contract.KindMissing {
		t.Errorf("%q 无 workspaces 字段，根发现规则与现盘脱钩", root)
	}
}

func TestGatewayPathsDerivesFromRepoRootAndHonorsOverrides(t *testing.T) {
	root := filepath.Clean(t.TempDir())
	p := GatewayPaths(Overrides{RepoRoot: root})
	if p.RepoRoot != root {
		t.Errorf("RepoRoot 被改写：%q", p.RepoRoot)
	}
	for _, pair := range []struct {
		name string
		got  string
		want string
	}{
		{"ConfigDir", p.ConfigDir, filepath.Join(root, "config")},
		{"DataDir", p.DataDir, filepath.Join(root, "data")},
		{"ConfigBaseFile", p.ConfigBaseFile, filepath.Join(root, "config", "config.yaml")},
		{"ConfigLocalFile", p.ConfigLocalFile, filepath.Join(root, "config", "config.local.yaml")},
		{"FilterFile", p.FilterFile, filepath.Join(root, "config", "danmaku-filter.local.txt")},
		{"RundownFile", p.RundownFile, filepath.Join(root, "data", "rundown.local.json")},
	} {
		if pair.got != pair.want {
			t.Errorf("%s = %q，应为 %q", pair.name, pair.got, pair.want)
		}
	}
	// 每枚覆写各自生效，且不牵连兄弟字段（DataDir 改了不该动 ConfigDir）
	over := GatewayPaths(Overrides{
		RepoRoot: root, DataDir: filepath.Join(root, "elsewhere"),
		ConfigLocalFile: filepath.Join(root, "config", "alt.local.yaml"),
	})
	if over.ConfigDir != p.ConfigDir {
		t.Errorf("DataDir 覆写牵连 ConfigDir：%q", over.ConfigDir)
	}
	if over.RundownFile != filepath.Join(root, "elsewhere", "rundown.local.json") {
		t.Errorf("RundownFile 未跟 DataDir：%q", over.RundownFile)
	}
	if over.ConfigLocalFile == p.ConfigLocalFile || !strings.HasSuffix(over.ConfigLocalFile, "alt.local.yaml") {
		t.Errorf("ConfigLocalFile 覆写未生效：%q", over.ConfigLocalFile)
	}
	if over.ConfigBaseFile != p.ConfigBaseFile {
		t.Errorf("ConfigLocalFile 覆写牵连 ConfigBaseFile：%q", over.ConfigBaseFile)
	}
	// 契约层的两个文件名与派生默认值一致；入库模板不带 .local.，本机文件才带
	if contract.ConfigBaseFileName != "config.yaml" || contract.ConfigLocalFileName != "config.local.yaml" {
		t.Errorf("契约层的配置文件名变了：%q / %q", contract.ConfigBaseFileName, contract.ConfigLocalFileName)
	}
	for _, f := range []string{p.ConfigLocalFile, p.FilterFile, p.RundownFile} {
		if !strings.Contains(filepath.Base(f), ".local.") {
			t.Errorf("本机清单形制漂移：%q", f)
		}
	}
	if strings.Contains(filepath.Base(p.ConfigBaseFile), ".local.") {
		t.Errorf("入库模板不应带 .local. 词段：%q", p.ConfigBaseFile)
	}
}

func TestReadYAMLFileTriState(t *testing.T) {
	dir := t.TempDir()

	missing := ReadYAMLFile(filepath.Join(dir, "nope.yaml"))
	if missing.OK || missing.Reason != ReasonMissing {
		t.Errorf("不存在的文件应为 missing（未配置不是错误），得到 %+v", missing)
	}
	if missing.Detail != filepath.Join(dir, "nope.yaml") {
		t.Errorf("missing 的 Detail 应为路径本身：%q", missing.Detail)
	}
	if missing.Value != nil {
		t.Error("missing 仍带出 Value")
	}

	good := ReadYAMLFile(writeFile(t, filepath.Join(dir, "ok.yaml"), ""+
		"a: 1\n"+
		"b: \"x\"\n"+
		"nested:\n"+
		"  flag: true\n"+
		"  ratio: 0.05\n"+
		"  empty: null\n"+
		"list:\n"+
		"  - 1\n"+
		"  - two\n"))
	if !good.OK || good.Reason != "" {
		t.Fatalf("合法 YAML 读取失败：%+v", good)
	}
	// 键序 = 盘上序（契约靠它出线上顺序，解析不得排成字典序）
	if keys := good.Value.Obj.Keys(); strings.Join(keys, ",") != "a,b,nested,list" {
		t.Errorf("键序被打乱：%v", keys)
	}
	if good.Value.Obj.Get("a").Num != 1 || good.Value.Obj.Get("b").Str != "x" {
		t.Errorf("标量形制不符：%s", contract.Encode(good.Value))
	}
	if nested := good.Value.Obj.Get("nested").Obj; !nested.Get("flag").Bool ||
		nested.Get("ratio").Num != 0.05 || nested.Get("empty").Kind != contract.KindNull {
		t.Errorf("嵌套标量形制不符：%s", contract.Encode(good.Value.Obj.Get("nested")))
	}
	if list := good.Value.Obj.Get("list"); list.Kind != contract.KindArray || len(list.Arr) != 2 ||
		list.Arr[0].Num != 1 || list.Arr[1].Str != "two" {
		t.Errorf("序列形制不符：%s", contract.Encode(list))
	}

	badCases := []struct {
		name string
		body string
	}{
		{"畸形 YAML", "a: [1, 2\n"},
		{"重复键", "a: 1\na: 2\n"},
		{"非字符串键", "1: a\n"},
		{"多文档", "a: 1\n---\nb: 2\n"},
		{"非有限数", "a: .nan\n"},
	}
	for _, tc := range badCases {
		file := writeFile(t, filepath.Join(dir, "bad-"+tc.name+".yaml"), tc.body)
		bad := ReadYAMLFile(file)
		if bad.OK || bad.Reason != ReasonInvalidYAML {
			t.Errorf("%s 应为 invalid-yaml，得到 %+v", tc.name, bad)
		}
		if !strings.HasPrefix(bad.Detail, file) {
			t.Errorf("%s 的 invalid-yaml Detail 未带文件名：%q", tc.name, bad.Detail)
		}
	}

	dirAsFile := ReadYAMLFile(dir)
	if dirAsFile.OK || dirAsFile.Reason != ReasonUnreadable {
		t.Errorf("目录应落 unreadable，得到 %+v", dirAsFile)
	}
}

func TestReadTextFileDistinguishesMissingFromUnreadable(t *testing.T) {
	dir := t.TempDir()
	file := writeFile(t, filepath.Join(dir, "list.txt"), "a\r\nb\r\n")
	text, failure := ReadTextFile(file)
	if failure != nil {
		t.Fatalf("正常文本读取失败：%+v", failure)
	}
	if text != "a\r\nb\r\n" {
		t.Errorf("CRLF 被改写：%q", text)
	}
	if text, failure := ReadTextFile(filepath.Join(dir, "nope.txt")); text != "" ||
		failure == nil || failure.Reason != ReasonMissing {
		t.Errorf("缺文件形制不符：%q %+v", text, failure)
	}
	if _, failure := ReadTextFile(dir); failure == nil || failure.Reason != ReasonUnreadable {
		t.Errorf("目录应落 unreadable，得到 %+v", failure)
	}
}

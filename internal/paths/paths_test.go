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
	res := ReadJSONFile(manifest)
	if !res.OK {
		t.Fatalf("根清单装载失败：%v %v", res.Reason, res.Detail)
	}
	if res.Value.Obj.Get("workspaces").Kind == contract.KindMissing {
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
		{"ConfigFile", p.ConfigFile, filepath.Join(root, "config", "overlay.config.local.json")},
		{"SecretsFile", p.SecretsFile, filepath.Join(root, "config", contract.SecretsFileName)},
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
		SecretsFile: filepath.Join(root, "config", "alt.secrets.json"),
	})
	if over.ConfigDir != p.ConfigDir {
		t.Errorf("DataDir 覆写牵连 ConfigDir：%q", over.ConfigDir)
	}
	if over.RundownFile != filepath.Join(root, "elsewhere", "rundown.local.json") {
		t.Errorf("RundownFile 未跟 DataDir：%q", over.RundownFile)
	}
	if over.SecretsFile == p.SecretsFile || !strings.HasSuffix(over.SecretsFile, "alt.secrets.json") {
		t.Errorf("SecretsFile 覆写未生效：%q", over.SecretsFile)
	}
	// 默认派生的四份本机文件都带 `.local.`（这条约定决定它们不被 git 收走）
	if contract.SecretsFileName != "secrets.local.json" {
		t.Errorf("契约层的密钥文件名变了：%q", contract.SecretsFileName)
	}
	for _, f := range []string{p.ConfigFile, p.SecretsFile, p.FilterFile, p.RundownFile} {
		if !strings.Contains(filepath.Base(f), ".local.") {
			t.Errorf("本机清单形制漂移：%q", f)
		}
	}
}

func TestReadJSONFileTriState(t *testing.T) {
	dir := t.TempDir()

	missing := ReadJSONFile(filepath.Join(dir, "nope.json"))
	if missing.OK || missing.Reason != ReasonMissing {
		t.Errorf("不存在的文件应为 missing（未配置不是错误），得到 %+v", missing)
	}
	if missing.Detail != filepath.Join(dir, "nope.json") {
		t.Errorf("missing 的 Detail 应为路径本身：%q", missing.Detail)
	}
	if missing.Value != nil {
		t.Error("missing 仍带出 Value")
	}

	good := ReadJSONFile(writeFile(t, filepath.Join(dir, "ok.json"), `{"a":1,"b":"x"}`))
	if !good.OK || good.Reason != "" {
		t.Fatalf("合法文件读取失败：%+v", good)
	}
	if good.Value.Obj.Get("a").Num != 1 || good.Value.Obj.Get("b").Str != "x" {
		t.Errorf("载荷不符：%v", good.Value.Obj.Keys())
	}
	// 键序 = 盘上序（契约靠它出线上顺序，解析不得排成字典序）
	if keys := good.Value.Obj.Keys(); len(keys) != 2 || keys[0] != "a" || keys[1] != "b" {
		t.Errorf("键序被打乱：%v", keys)
	}

	bad := ReadJSONFile(writeFile(t, filepath.Join(dir, "bad.json"), `{"a":`))
	if bad.OK || bad.Reason != ReasonInvalidJSON {
		t.Errorf("坏 JSON 应为 invalid-json，得到 %+v", bad)
	}
	if !strings.HasPrefix(bad.Detail, filepath.Join(dir, "bad.json")) {
		t.Errorf("invalid-json 的 Detail 未带文件名：%q", bad.Detail)
	}

	dirAsFile := ReadJSONFile(dir)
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

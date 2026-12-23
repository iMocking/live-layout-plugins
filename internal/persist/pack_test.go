// persist 族的契约件判据（原 test/contract-pack.test.mjs 的 checkPersist，§9.6 第 5 项搬进 Go）。
package persist

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

type persistPack struct {
	Files struct {
		ConfigBaseFile  string `json:"configBaseFile"`
		ConfigLocalFile string `json:"configLocalFile"`
		FilterFile      string `json:"filterFile"`
		RundownFile     string `json:"rundownFile"`
		Dirs            struct {
			Config string `json:"config"`
			Data   string `json:"data"`
		} `json:"dirs"`
	} `json:"files"`
	Backup struct {
		Suffix  string `json:"suffix"`
		Vectors []struct {
			File   string `json:"file"`
			Expect string `json:"expect"`
		} `json:"vectors"`
	} `json:"backup"`
	Limits struct {
		RundownMaxItems     int `json:"rundownMaxItems"`
		RundownTextMaxChars int `json:"rundownTextMaxChars"`
		RundownMaxBytes     struct {
			KiB int `json:"KiB"`
		} `json:"rundownMaxBytes"`
		FilterLineMaxChars int `json:"filterLineMaxChars"`
		FilterFileMaxBytes struct {
			KiB int `json:"KiB"`
		} `json:"filterFileMaxBytes"`
	} `json:"limits"`
	ReasonCodes struct {
		AtomicWrite  []string `json:"atomicWrite"`
		Rundown      []string `json:"rundown"`
		FilterAppend []string `json:"filterAppend"`
		Confinement  []string `json:"confinement"`
		FilterParse  []string `json:"filterParse"`
	} `json:"reasonCodes"`
	Behaviors []string `json:"behaviors"`
}

func readPersistPack(t *testing.T) persistPack {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if err != nil {
		t.Fatalf("读契约件失败：%v", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("契约件不是 JSON 对象：%v", err)
	}
	family, ok := top["persist"]
	if !ok {
		t.Fatal("契约件缺 persist 族")
	}
	var p persistPack
	if err := json.Unmarshal(family, &p); err != nil {
		t.Fatalf("persist 族解析失败：%v", err)
	}
	return p
}

// goSources 拼接目录下所有非测试 .go 源文（判「拒因码字面在实现里存在」用）。
func goSources(t *testing.T, dir string) string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读目录 %s 失败：%v", dir, err)
	}
	var b strings.Builder
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("读 %s 失败：%v", name, err)
		}
		b.Write(raw)
		b.WriteString("\n")
	}
	return b.String()
}

func TestPackPersistFilesAndBackupVectors(t *testing.T) {
	p := readPersistPack(t)
	gp := paths.GatewayPaths(paths.Overrides{RepoRoot: "/repo"})
	if got := filepath.Base(gp.ConfigBaseFile); got != p.Files.ConfigBaseFile || got != contract.ConfigBaseFileName {
		t.Errorf("入库配置模板文件名 = %q，契约件 %q，契约常量 %q", got, p.Files.ConfigBaseFile, contract.ConfigBaseFileName)
	}
	if got := filepath.Base(gp.ConfigLocalFile); got != p.Files.ConfigLocalFile || got != contract.ConfigLocalFileName {
		t.Errorf("本机覆盖配置文件名 = %q，契约件 %q，契约常量 %q", got, p.Files.ConfigLocalFile, contract.ConfigLocalFileName)
	}
	if got := filepath.Base(gp.FilterFile); got != p.Files.FilterFile {
		t.Errorf("名单文件名 = %q，契约件 %q", got, p.Files.FilterFile)
	}
	if got := filepath.Base(gp.RundownFile); got != p.Files.RundownFile {
		t.Errorf("当日计划文件名 = %q，契约件 %q", got, p.Files.RundownFile)
	}
	if got := filepath.Base(gp.ConfigDir); got != p.Files.Dirs.Config {
		t.Errorf("配置目录名 = %q，契约件 %q", got, p.Files.Dirs.Config)
	}
	if got := filepath.Base(gp.DataDir); got != p.Files.Dirs.Data {
		t.Errorf("数据目录名 = %q，契约件 %q", got, p.Files.Dirs.Data)
	}
	if len(p.Backup.Vectors) == 0 {
		t.Fatal("backup.vectors 为空")
	}
	for _, v := range p.Backup.Vectors {
		if got := BackupPathFor(v.File); got != v.Expect {
			t.Errorf("BackupPathFor(%q) = %q，契约件 %q", v.File, got, v.Expect)
		}
	}
}

func TestPackPersistLimits(t *testing.T) {
	p := readPersistPack(t)
	if PersistLimits.RundownMaxItems != p.Limits.RundownMaxItems {
		t.Errorf("RundownMaxItems = %d，契约件 %d", PersistLimits.RundownMaxItems, p.Limits.RundownMaxItems)
	}
	if PersistLimits.RundownTextMaxChars != p.Limits.RundownTextMaxChars {
		t.Errorf("RundownTextMaxChars = %d，契约件 %d", PersistLimits.RundownTextMaxChars, p.Limits.RundownTextMaxChars)
	}
	if want := p.Limits.RundownMaxBytes.KiB * 1024; PersistLimits.RundownMaxBytes != want {
		t.Errorf("RundownMaxBytes = %d，契约件 KiB*1024 = %d", PersistLimits.RundownMaxBytes, want)
	}
	if PersistLimits.FilterLineMaxChars != p.Limits.FilterLineMaxChars {
		t.Errorf("FilterLineMaxChars = %d，契约件 %d", PersistLimits.FilterLineMaxChars, p.Limits.FilterLineMaxChars)
	}
	if want := p.Limits.FilterFileMaxBytes.KiB * 1024; PersistLimits.FilterFileMaxBytes != want {
		t.Errorf("FilterFileMaxBytes = %d，契约件 KiB*1024 = %d", PersistLimits.FilterFileMaxBytes, want)
	}
}

func TestPackPersistReasonCodesPresence(t *testing.T) {
	p := readPersistPack(t)
	if len(p.Behaviors) == 0 {
		t.Error("persist.behaviors 为空")
	}
	src := goSources(t, ".")
	check := func(group []string, text, where string) {
		t.Helper()
		if len(group) == 0 {
			t.Errorf("%s 拒因码组为空", where)
		}
		for _, code := range group {
			if !strings.Contains(text, `"`+code+`"`) {
				t.Errorf("%s 拒因码 %q 在 %s 实现源码里找不到字面", where, code, where)
			}
		}
	}
	check(p.ReasonCodes.AtomicWrite, src, "atomicWrite")
	check(p.ReasonCodes.Rundown, src, "rundown")
	check(p.ReasonCodes.FilterAppend, src, "filterAppend")
	check(p.ReasonCodes.Confinement, goSources(t, filepath.Join("..", "paths")), "confinement")
	// filterParse 的 control-char / too-long 在两端口径里都没有对应码面（装载侧把超长行计入
	// parseErrors 的说明文字，append 侧走 line-chars / line-too-long）；只锁「清单非空」，不冒充实现存在性。
	if len(p.ReasonCodes.FilterParse) == 0 {
		t.Error("filterParse 拒因码组为空")
	}
}

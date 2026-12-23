// storage 族契约件判据（DEC-87 / §6.2）：Go 侧常量与 contract/gateway-v1.json 对账。
package eventstore

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

type storagePack struct {
	Drivers     []string `json:"drivers"`
	Categories  []string `json:"categories"`
	EventTypes  []string `json:"eventTypes"`
	States      []string `json:"states"`
	ReasonCodes []string `json:"reasonCodes"`
	SQLiteFile  string   `json:"sqliteFile"`
	StatusBlock []string `json:"statusBlockKeys"`
}

func readStoragePack(t *testing.T) storagePack {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if err != nil {
		t.Fatalf("读契约件失败：%v", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("契约件不是 JSON 对象：%v", err)
	}
	family, ok := top["storage"]
	if !ok {
		t.Fatal("契约件缺 storage 族")
	}
	var p storagePack
	if err := json.Unmarshal(family, &p); err != nil {
		t.Fatalf("storage 族解析失败：%v", err)
	}
	return p
}

func TestPackStorageConstants(t *testing.T) {
	p := readStoragePack(t)
	if !reflect.DeepEqual([]string{DriverSQLite, DriverPostgres}, p.Drivers) {
		t.Errorf("驱动 = %v，契约件 %v", []string{DriverSQLite, DriverPostgres}, p.Drivers)
	}
	if !reflect.DeepEqual(CategoryNames(), p.Categories) {
		t.Errorf("类别名 = %v，契约件 %v", CategoryNames(), p.Categories)
	}
	if !reflect.DeepEqual(contract.EventTypes, p.EventTypes) {
		t.Errorf("事件型 = %v，契约件 %v", contract.EventTypes, p.EventTypes)
	}
	if !reflect.DeepEqual(StateNames(), p.States) {
		t.Errorf("状态集 = %v，契约件 %v", StateNames(), p.States)
	}
	if !reflect.DeepEqual(ReasonCodeNames(), p.ReasonCodes) {
		t.Errorf("reasonCode 集 = %v，契约件 %v", ReasonCodeNames(), p.ReasonCodes)
	}
	if SQLiteFileName != p.SQLiteFile {
		t.Errorf("SQLiteFileName = %q，契约件 %q", SQLiteFileName, p.SQLiteFile)
	}
	if !reflect.DeepEqual(StatusBlockKeys(), p.StatusBlock) {
		t.Errorf("/status.storage 键序 = %v，契约件 %v", StatusBlockKeys(), p.StatusBlock)
	}
}

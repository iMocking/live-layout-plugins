// 配置写入来源白名单的显式判据（DEC-86 修订 DEC-44：live 5173 + console 5174）。
//
// 契约件里已有向量对账（internal/contract/contract_pack_test.go）；这里单独钉住 Go 侧
// ConfigWriteStaticOrigins() 的实际返回值与 ConfigWriteAllowed 的放行/拒绝臂，避免
// 「名单只改了一处」或「白名单判定退化成恒放行」被契约对账掩盖。
package transport

import (
	"reflect"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

func TestConfigWriteStaticOriginsTwoSources(t *testing.T) {
	got := ConfigWriteStaticOrigins()
	want := []string{
		contract.DevServerURL(contract.DefaultDevServerPort),
		contract.ConsoleURL(contract.DefaultConsolePort),
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ConfigWriteStaticOrigins() = %v，应为 %v", got, want)
	}
	// 字面兜底：常量改动若没同步到端口表，这里直接点名两枚源。
	literal := []string{"http://127.0.0.1:5173", "http://127.0.0.1:5174"}
	if !reflect.DeepEqual(got, literal) {
		t.Fatalf("ConfigWriteStaticOrigins() = %v，应逐字为 %v", got, literal)
	}
}

func TestConfigWriteAllowedOrigins(t *testing.T) {
	origin := func(s string) *string { return &s }
	cases := []struct {
		name string
		got  *string
		want bool
	}{
		{"无 Origin 头（非浏览器）放行", nil, true},
		{"live dev server 源放行", origin("http://127.0.0.1:5173"), true},
		{"console dev server 源放行", origin("http://127.0.0.1:5174"), true},
		{"未列端口 5199 帧级拒", origin("http://127.0.0.1:5199"), false},
		{"localhost 5174 不在名单内", origin("http://localhost:5174"), false},
		{"console 源带路径不是源", origin("http://127.0.0.1:5174/#/ops"), false},
	}
	for _, c := range cases {
		if got := ConfigWriteAllowed(c.got, nil); got != c.want {
			t.Errorf("%s：ConfigWriteAllowed = %v，应为 %v", c.name, got, c.want)
		}
	}

	// 装配面（静态两枚 + 网关自托管源）：网关自己的源放行，名单外仍然拒。
	origins := ConfigWriteOrigins(contract.DefaultGatewayPort, contract.LoopbackHost)
	if len(origins) != 3 || !strings.Contains(origins[2], ":5310") {
		t.Fatalf("ConfigWriteOrigins 装配不对：%v", origins)
	}
	if !ConfigWriteAllowed(origin("http://127.0.0.1:5310"), origins) {
		t.Error("网关自托管源应放行")
	}
	if ConfigWriteAllowed(origin("http://127.0.0.1:5199"), origins) {
		t.Error("名单外源 5199 不应放行")
	}
}

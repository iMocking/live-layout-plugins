// 配置写入来源白名单的显式判据（DEC-86 修订 DEC-44：live 5173 + console 5174）。
//
// 契约件里已有向量对账（internal/contract/contract_pack_test.go）；这里单独钉住 Go 侧
// ConfigWriteStaticOrigins() 的实际返回值与 ConfigWriteAllowed 的放行/拒绝臂，避免
// 「名单只改了一处」或「白名单判定退化成恒放行」被契约对账掩盖。
//
// 自 DEC-89（switch-4 退役批）起，本文件另承**绑定闸门**的单元表：EvaluateBind 的逐字段拒因、
// 对端地址的映射形制归一、BindFromGatewayURL 的环回退回。那三条判据原先只在已退役的
// apps/gateway/test/gateway-loopback.test.mjs 里，Go 侧此前只有端到端拒绑臂。
package transport

import (
	"net"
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

// TestEvaluateBindHostAndPortTables 钉绑定闸门的逐字段拒因表（REQ-21 / DEC-18 / AC-A-23）。
// 判据迁自退役前的 apps/gateway/test/gateway-loopback.test.mjs（DEC-89 的 switch-4 退役批）：
// Go 侧此前只有端到端拒绑臂（server_test.go 的 TestBindRejectedBeforeListen），
// 「哪一格被拒、给的是哪句可读原因」在单元层无人立证，而这张表同时喂 status 端点与 listen 前的判定。
func TestEvaluateBindHostAndPortTables(t *testing.T) {
	allowed := []string{"127.0.0.1", "127.0.0.53", "127.255.255.254", "::1", "[::1]"}
	deniedHost := []string{"0.0.0.0", "::", "[::]", "localhost", "192.168.1.20", "", "127.0.0.1.1", "256.1.1.1"}
	deniedPort := []int{0, -1, 65536, 70000}
	if len(allowed) == 0 || len(deniedHost) == 0 || len(deniedPort) == 0 {
		t.Fatal("判定表被清空：闸门用例成了空断言")
	}
	for _, host := range allowed {
		if d := EvaluateBind(BindTarget{Host: host, Port: contract.DefaultGatewayPort}); !d.OK {
			t.Errorf("%q 应允许绑定：%s", host, d.Reason)
		}
	}
	for _, host := range deniedHost {
		d := EvaluateBind(BindTarget{Host: host, Port: contract.DefaultGatewayPort})
		if d.OK {
			t.Errorf("%q 不得被放行", host)
			continue
		}
		if d.Field != "host" {
			t.Errorf("%q 的出错字段 = %q，望 host", host, d.Field)
		}
		if !strings.Contains(d.Reason, "环回") {
			t.Errorf("%q 的拒绝理由要点名该填什么（REQ-34 的可诊断口径），得到 %q", host, d.Reason)
		}
		if host == "" && !strings.Contains(d.Reason, "(空)") {
			t.Errorf("空主机名要在理由里显式写出占位，得到 %q", d.Reason)
		}
	}
	for _, port := range deniedPort {
		d := EvaluateBind(BindTarget{Host: contract.LoopbackHost, Port: port})
		if d.OK || d.Field != "port" || !strings.Contains(d.Reason, "1–65535") {
			t.Errorf("端口 %d 的拒因不符：%+v", port, d)
		}
	}
	// 反空臂：host 非法时不得先报端口（两条门的先后是判据的一部分）
	d := EvaluateBind(BindTarget{Host: "0.0.0.0", Port: 0})
	if d.Field != "host" {
		t.Errorf("两处同时非法时应先报 host，实得 %q", d.Field)
	}
	ok := EvaluateBind(BindTarget{Host: "127.0.0.1", Port: contract.DefaultGatewayPort})
	if !ok.OK || ok.Host != "127.0.0.1" || ok.Port != contract.DefaultGatewayPort {
		t.Errorf("放行结果要带回生效值：%+v", ok)
	}
}

// TestIsLoopbackAddressRecognisesMappedShapes 锁对端地址归一：双栈监听下 IPv4 对端带 `::ffff:` 前缀，
// 漏认一种就等于把那一类对端当本机放过（或反过来把本机挡在状态端点外）。
// 同迁自 apps/gateway/test/gateway-loopback.test.mjs（DEC-89）。
func TestIsLoopbackAddressRecognisesMappedShapes(t *testing.T) {
	cases := []struct {
		addr string
		want bool
	}{
		{"127.0.0.1", true},
		{"::ffff:127.0.0.1", true},
		{"::1", true},
		{"[::1]", true},
		{"127.255.255.254", true},
		{"localhost", false},
		{"::ffff:192.168.1.20", false},
		{"10.0.0.5", false},
		{"0.0.0.0", false},
		{"", false},
	}
	if len(cases) == 0 {
		t.Fatal("地址形制表被清空")
	}
	for _, c := range cases {
		if got := IsLoopbackAddress(c.addr); got != c.want {
			t.Errorf("IsLoopbackAddress(%q) = %v，望 %v", c.addr, got, c.want)
		}
		if got := StatusAllowed(c.addr); got != c.want {
			t.Errorf("StatusAllowed(%q) = %v，望 %v（状态端点与对端判定必须同源）", c.addr, got, c.want)
		}
	}
	if !IsLoopbackHost("127.255.255.254") {
		t.Error("127.0.0.0/8 整段都是环回，主机名判定不得只认 127.0.0.1")
	}
	if IsLoopbackHost("localhost") {
		t.Error("hosts 文件里的名字不算环回：绑定要可复现")
	}
}

// TestBindFromGatewayURLStaysOnLoopback 锁「配置里的 transport.gateway 不能把网关带去局域网」：
// 非环回 / 端口非法 / 空值一律退回默认环回，而不是拒绝启动（REQ-30 / DEC-18，同迁自 TS 侧 DEC-89）。
func TestBindFromGatewayURLStaysOnLoopback(t *testing.T) {
	got := BindFromGatewayURL("ws://127.0.0.1:5311")
	if got.Host != "127.0.0.1" || got.Port != 5311 {
		t.Errorf("合法环回 URL 应原样解析：%+v", got)
	}
	fallbacks := []string{
		"ws://0.0.0.0:5310",
		"ws://192.168.1.20:5310",
		"ws://localhost:5310",
		"ws://127.0.0.1:0",
		"http://127.0.0.1:notaport",
		"",
	}
	if len(fallbacks) == 0 {
		t.Fatal("退回臂的向量表被清空")
	}
	for _, url := range fallbacks {
		target := BindFromGatewayURL(url)
		if !IsLoopbackHost(target.Host) || target.Host != contract.LoopbackHost {
			t.Errorf("%q 解析后须落回默认环回，实得 %+v", url, target)
		}
		if !IsValidBindPort(target.Port) {
			t.Errorf("%q 解析出的端口非法：%+v", url, target)
		}
	}
}

// TestRawListenAllowsNonLoopback 是绑定闸门的承重对照臂：裸 net 在本机确实能监听非环回地址，
// 所以上面那张表的拒绝是**闸门**在挡，不是操作系统挡（TS 侧同名对照臂见 gateway-loopback.test.mjs）。
// 前提不成立时报错而不是跳过——那样拒绝臂什么也证明不了。
func TestRawListenAllowsNonLoopback(t *testing.T) {
	ln, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatalf("对照组前提不成立：本机连裸监听非环回都失败（%v），此时拒绑臂证明不了闸门", err)
	}
	defer func() { _ = ln.Close() }()
	if d := EvaluateBind(BindTarget{Host: "0.0.0.0", Port: ln.Addr().(*net.TCPAddr).Port}); d.OK {
		t.Error("裸监听成功而闸门放行了 0.0.0.0：闸门不承重")
	}
}

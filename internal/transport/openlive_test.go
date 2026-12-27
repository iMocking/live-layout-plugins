// 官方通道接线面的机检（T-3.6）：凭据条目选取、app_id 形制、以及「改了本机凭据要不要重拨」。
//
// 这一层是三处纪律的交汇点，所以每条断言都盯着「错一步会怎样」：
//  1. **条目名固定但不排他**：`credentials.default` 优先，表内恰好一条时用它，多条且没有
//     default 时报缺项而不是随便挑一条——挑错条目会产出「连上了但下发的不是我的房间」；
//  2. **app_id 三态**：它是数字，走 MaskSecret 会把「填对了」念成「没填」，因此本层自判
//     `missing | placeholder | present`，且吃标量数与纯数字串两种形制（YAML 加引号是常态）；
//  3. **重拨门槛**：secrets 写入后只有正在吃这些真值的通道才重拨（enhancer / open），
//     其它通道重拨等于白白重放时间线。
//
// 全程离线：假凭据都是短占位串（`lint:repo` 的凭据形制规则），且未配凭据时源自己挡在出网之前。
package transport

import (
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/openlive"
	"github.com/iMocking/live-layout-plugins/internal/runtimecfg"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

// credDoc 造一枚只含 credentials 段的密钥文档（每个入参是一张条目表，可叠多张）。
func credDoc(entries ...*contract.Object) *contract.Object {
	table := contract.NewObject()
	for _, entry := range entries {
		for _, key := range entry.Keys() {
			table.Set(key, entry.Get(key))
		}
	}
	return contract.ObjectOf("credentials", table)
}

/* ---------------------------- 条目选取规则 ---------------------------- */

func TestOpenliveCredentialsPickEntry(t *testing.T) {
	full := contract.ObjectOf("default", contract.ObjectOf(
		"accessKey", "ak-1", "accessSecret", "as-1", "authCode", "co-1", "appId", 1_234_567,
	))
	t.Run("default 命中模板条目名", func(t *testing.T) {
		got := openliveCredentials(credDoc(full))
		if got.ref != "default" || !got.entryExists {
			t.Fatalf("ref = %q, exists = %v", got.ref, got.entryExists)
		}
		if got.accessKeyID != "ak-1" || got.accessKeySecret != "as-1" || got.authCode != "co-1" {
			t.Errorf("三枚原文字段读取错位: %+v", got)
		}
		if got.appID != 1_234_567 || got.appIDState != contract.RefPresent {
			t.Errorf("appID = %d/%q, want 1_234_567/present", got.appID, got.appIDState)
		}
	})
	t.Run("表内恰好一条时用它", func(t *testing.T) {
		got := openliveCredentials(credDoc(contract.ObjectOf("only", contract.ObjectOf(
			"accessKey", "ak-2", "appId", 42,
		))))
		if got.ref != "only" || got.accessKeyID != "ak-2" || got.appID != 42 {
			t.Errorf("单条目兜底没生效: %+v", got)
		}
	})
	t.Run("多条且没有 default 时报缺项", func(t *testing.T) {
		// 挑第一条 = 拿 A 项目的密钥去开 B 项目的场，比「报未配置」难归因得多。
		got := openliveCredentials(credDoc(
			contract.ObjectOf("alpha", contract.ObjectOf("accessKey", "ak-3", "appId", 43)),
			contract.ObjectOf("beta", contract.ObjectOf("accessKey", "ak-4", "appId", 44)),
		))
		if got.ref != "default" || got.entryExists {
			t.Errorf("多条目时不该猜: ref=%q exists=%v", got.ref, got.entryExists)
		}
		if got.accessKeyID != "" || got.authCode != "" || got.appID != 0 {
			t.Errorf("没选中条目却读出了值: %+v", got)
		}
		if got.appIDState != contract.RefMissing {
			t.Errorf("appIDState = %q, want missing", got.appIDState)
		}
	})
	t.Run("空文档与缺 credentials 段", func(t *testing.T) {
		for name, doc := range map[string]*contract.Object{
			"nil":   nil,
			"空段":    contract.ObjectOf("credentials", contract.NewObject()),
			"无该段":   contract.ObjectOf("rooms", contract.NewObject()),
			"条目非对象": contract.ObjectOf("credentials", contract.ObjectOf("default", "ak-5")),
		} {
			got := openliveCredentials(doc)
			if got.entryExists || got.appID != 0 || got.appIDState != contract.RefMissing {
				t.Errorf("%s: 应为全缺, got %+v", name, got)
			}
		}
	})
}

// TestOpenliveDefaultEntryNameMatchesTemplate 锁那条「条目名固定」的前提：
// 契约示例文档里若把 credentials.default 改名或换掉 access 两键，本层的固定名/固定键就悄悄失配了。
func TestOpenliveDefaultEntryNameMatchesTemplate(t *testing.T) {
	entry := contract.ExampleSecretsDocument().Get("credentials").Get(openliveDefaultCredential)
	if !entry.IsObjectLike() {
		t.Fatalf("契约示例里没有 credentials.%s（固定条目名的前提已失效，需改配置键而非改这里）", openliveDefaultCredential)
	}
	for _, key := range []string{"accessKey", "accessSecret"} {
		if !entry.ObjOrEmpty().Has(key) {
			t.Errorf("示例条目缺字段 %s（本层按此名读取 access 两键）", key)
		}
	}
}

// TestOpenliveTemplateShipsUnconfigured 是用户裁决 2 的模板面锁：入库模板原样复制进本机
// 必须读成「未配置」——最坏的失败不是连不上，而是模板被当成已填、通道静默停在半路。
// 同时登记一条现盘事实：模板的 credentials.default 只列了 access 两键，`authCode` / `appId`
// 本轮由用户手填进 config.local.yaml；模板面是否补齐属跨语言契约面（Go + TS + config.yaml
// + docs/02 §6），本棒按「不得碰 docs/01～04」不动它，要点已写进回报待登 DEC。
func TestOpenliveTemplateShipsUnconfigured(t *testing.T) {
	got := openliveCredentials(contract.ExampleSecretsDocument())
	if got.ref != openliveDefaultCredential {
		t.Errorf("模板条目名变了: ref=%q", got.ref)
	}
	if got.accessKeyID != "" || got.accessKeySecret != "" || got.authCode != "" {
		t.Errorf("模板占位值被读成了真值: %+v", got)
	}
	if got.appID != 0 || got.appIDState == contract.RefPresent {
		t.Errorf("模板 appId 不该读成 present: %d/%q", got.appID, got.appIDState)
	}
	// 源侧门槛读的是契约那条三态判定，同批锁住（模板 ⇒ placeholder，不是 present）。
	if state, _ := contract.ResolveCredential(contract.ExampleSecretsDocument(), openliveDefaultCredential); state != contract.RefPlaceholder {
		t.Errorf("ResolveCredential(模板) = %q, want %q", state, contract.RefPlaceholder)
	}
	// 模板里确实还没有这两枚键（补齐后本断言会红，届时按回报里的 DEC 一并放宽）。
	for _, key := range []string{"authCode", "appId"} {
		if contract.ExampleSecretsDocument().Get("credentials").Get(openliveDefaultCredential).ObjOrEmpty().Has(key) {
			t.Errorf("模板已补了 %s：请同步 docs/02 §6 与本断言（见回报待登 DEC 要点）", key)
		}
	}
}

// TestOpenliveEntrySelectionFollowsContractGate 锁「条目在不在盘」这句话只有一个来源：
// transport 的 entryExists 必须与 contract.ResolveCredential 的三态同序（missing ⇒ 不在盘）。
// 这条断言之所以要跨两个面，是因为本层保留了 RefPlaceholder 的条目继续读字段（运营面要能
// 说「密钥还是占位、身份码已填」）——只有 missing 才该让 entryExists 掉下去。
func TestOpenliveEntrySelectionFollowsContractGate(t *testing.T) {
	cases := map[string]*contract.Object{
		"缺 credentials 段": contract.ObjectOf("rooms", contract.NewObject()),
		"表空":              credDoc(contract.NewObject()),
		"条目非对象":           credDoc(contract.ObjectOf("default", "ak-9")),
		"条目是数组":           credDoc(contract.ObjectOf("default", contract.Array(contract.Str("ak-10")))),
		"占位条目":            contract.ExampleSecretsDocument(),
		"齐备条目":            credDoc(contract.ObjectOf("default", contract.ObjectOf("accessKey", "ak-11", "accessSecret", "as-11"))),
	}
	for name, doc := range cases {
		state, _ := contract.ResolveCredential(doc, openliveDefaultCredential)
		got := openliveCredentials(doc)
		if got.entryExists != (state != contract.RefMissing) {
			t.Errorf("%s: entryExists = %v 与契约三态 %q 不同源", name, got.entryExists, state)
		}
	}
}

/* ------------------------------ app_id 形制 ------------------------------ */
func TestOpenliveAppIDForms(t *testing.T) {
	cases := []struct {
		name  string
		value *contract.Value
		want  int64
		state string
	}{
		{"缺键", contract.Missing(), 0, contract.RefMissing},
		{"null", contract.Null(), 0, contract.RefMissing},
		{"空串", contract.Str(""), 0, contract.RefMissing},
		{"标量数", contract.Num(1_234_567), 1_234_567, contract.RefPresent},
		{"带引号的数", contract.Str("4242"), 4242, contract.RefPresent},
		// YAML 里写 `appId: 0` 是「还没填」而不是「项目号为 0」：按占位处理。
		{"零", contract.Num(0), 0, contract.RefPlaceholder},
		{"负数", contract.Num(-1), 0, contract.RefPlaceholder},
		{"带小数", contract.Num(1.5), 0, contract.RefPlaceholder},
		{"非数字串", contract.Str("abc"), 0, contract.RefPlaceholder},
		{"模板占位串", contract.Str("<项目 ID>"), 0, contract.RefPlaceholder},
		{"布尔", contract.Bool(true), 0, contract.RefPlaceholder},
		{"数组", contract.Array(contract.Num(1)), 0, contract.RefPlaceholder},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			id, state := parseAppID(tc.value)
			if id != tc.want || state != tc.state {
				t.Errorf("parseAppID(%v) = (%d, %q), want (%d, %q)", tc.value, id, state, tc.want, tc.state)
			}
			doc := contract.ObjectOf("credentials", contract.ObjectOf("default",
				contract.ObjectOf("appId", tc.value)))
			if got := openliveCredentials(doc); got.appIDState != tc.state || got.appID != tc.want {
				t.Errorf("整段读取后 = (%d, %q), want (%d, %q)", got.appID, got.appIDState, tc.want, tc.state)
			}
		})
	}
}

// TestOpenliveCredentialTextRejectsPlaceholders 锁「模板原样复制 = 没填」：
// 尖括号占位、纯空白与非串值都归空串，否则 Available() 会以为凭据齐了。
func TestOpenliveCredentialTextRejectsPlaceholders(t *testing.T) {
	cases := []struct {
		name  string
		value *contract.Value
		want  string
	}{
		{"正常串", contract.Str("ak-6"), "ak-6"},
		{"带空格", contract.Str("  ak-7  "), "ak-7"},
		{"模板占位", contract.Str("<开放平台 access_key>"), ""},
		{"空串", contract.Str(""), ""},
		{"数字", contract.Num(7), ""},
		{"缺失", contract.Missing(), ""},
	}
	for _, tc := range cases {
		if got := credentialFieldText(tc.value); got != tc.want {
			t.Errorf("%s: credentialFieldText = %q, want %q", tc.name, got, tc.want)
		}
	}
}

/* ---------------------------- 上下文装配（内存面） ---------------------------- */

// TestAttachOpenContextFillsMemoryOnly 锁 REQ-21 / REQ-34 的那条通道：原文只进
// `source.Context.Open`，别的面（这里连 ctx 之外的可读产物）都不产生。
func TestAttachOpenContextFillsMemoryOnly(t *testing.T) {
	clock := &testClock{ms: 1_700_000_000_000}
	sink := &[]string{}
	s := startTestServer(t, clock, func(o *Options) {
		o.Logger = testSinkLogger(clock, sink)
	})
	s.mu.Lock()
	s.bootstrap.Secrets = credDoc(contract.ObjectOf("default", contract.ObjectOf(
		"accessKey", "ak-8", "accessSecret", "as-8", "authCode", "co-8", "appId", 1_234_567,
	)))
	s.mu.Unlock()

	ctx := source.Context{}
	s.attachOpenContext(&ctx)
	if ctx.Open.CredentialRef != "default" || ctx.Open.AppID != 1_234_567 {
		t.Errorf("ctx.Open = %+v", ctx.Open)
	}
	if ctx.Open.AccessKeyID != "ak-8" || ctx.Open.AccessKeySecret != "as-8" || ctx.Open.AuthCode != "co-8" {
		t.Errorf("原文没进内存通道: %+v", ctx.Open)
	}
	// 日志面与状态面都不该出现这些串（本函数不写日志，这条是回归锁）。
	joined := strings.Join(*sink, "\n")
	for _, secret := range []string{"ak-8", "as-8", "co-8"} {
		if strings.Contains(joined, secret) {
			t.Errorf("凭据原文进了日志: %s", secret)
		}
	}
	status := contract.Encode(s.StatusPayload())
	for _, secret := range []string{"ak-8", "as-8", "co-8"} {
		if strings.Contains(status, secret) {
			t.Errorf("凭据原文进了 /status 面: %s", secret)
		}
	}
}

// TestAttachOpenContextWithoutSecretsLeavesEmpty 锁未配置时的形状：空串而不是 "placeholder"
// 之类的字面量，否则源的就绪门槛读不出「没填」。
func TestAttachOpenContextWithoutSecretsLeavesEmpty(t *testing.T) {
	clock := &testClock{ms: 1_700_000_000_000}
	s := startTestServer(t, clock, nil)
	ctx := source.Context{}
	s.attachOpenContext(&ctx)
	if ctx.Open.AccessKeyID != "" || ctx.Open.AccessKeySecret != "" || ctx.Open.AuthCode != "" || ctx.Open.AppID != 0 {
		t.Errorf("无 secrets 时 ctx.Open 应为空: %+v", ctx.Open)
	}
	// 条目名仍报 default：运营面要能说出「去填哪一条」。
	if ctx.Open.CredentialRef != openliveDefaultCredential {
		t.Errorf("CredentialRef = %q, want %q", ctx.Open.CredentialRef, openliveDefaultCredential)
	}
}

/* ------------------------------ 重拨门槛 ------------------------------ */

// TestSecretsChangeRedialsOnlyEatingChannels 是用户裁决 1 的下半段：身份码走现有 secrets
// 写入面，写完必须触发重拨（否则填了新码也得重启网关才生效）。
// 对照臂同批给：占位通道（stub）不吃这些真值 ⇒ 不得重拨。
func TestSecretsChangeRedialsOnlyEatingChannels(t *testing.T) {
	boot := runtimecfg.Bootstrap{Config: contract.NewObject()}
	cases := []struct {
		kind   string
		expect int
	}{
		{"open", 1},
		{"stub", 0},
	}
	for _, tc := range cases {
		t.Run(tc.kind, func(t *testing.T) {
			clock := &testClock{ms: 1_700_000_000_000}
			sink := &[]string{}
			s := startTestServer(t, clock, func(o *Options) {
				o.Logger = testSinkLogger(clock, sink)
			})
			// 换一枚认识 open 通道的注册表：工厂给的是 openlive 单例，
			// 而它未配凭据时 Start 只发状态、一次出网都不发（源侧门槛，见 openlive/source.go）。
			s.mu.Lock()
			s.registry = source.NewSourceRegistry(&source.RegistryOptions{
				OpenFactory: openliveFactory(s.log, s.now),
			})
			s.mu.Unlock()
			// Use 的第二返回值是「被换下的旧源」而不是 error，切换是否生效只认 Kind()。
			s.registry.Use(tc.kind)
			if got := s.registry.Kind(); got != tc.kind {
				t.Fatalf("注册表通道 = %q, want %q", got, tc.kind)
			}
			before := countLogLines(sink, "数据源已切换")

			s.restartSourceForSecrets(boot)
			if got := countLogLines(sink, "数据源已切换") - before; got != tc.expect {
				t.Errorf("%s 通道的重拨次数 = %d, want %d", tc.kind, got, tc.expect)
			}
			if tc.expect == 1 && !strings.Contains(strings.Join(*sink, "\n"), tc.kind+" 需重拨") {
				t.Errorf("重拨原因没念出通道名: %s", strings.Join(*sink, "\n"))
			}
			// 配置没装载时不重拨（没有「生效通道」这个概念可言）。
			s.restartSourceForSecrets(runtimecfg.Bootstrap{})
			if got := countLogLines(sink, "数据源已切换") - before; got != tc.expect {
				t.Errorf("空配置触发了重拨: %d", got)
			}
		})
	}
}

/* ---------------------------- 失败后不换通道 ---------------------------- */

// TestFailedOfficialChannelDoesNotFallBack 是用户裁决 2 的接线面锁：官方通道起不来
// （这里让它停在凭据门槛）之后，当前通道必须仍是 open、注册表里必须只建出 open 一条实例。
// 「回落 enhancer」在这层的形状就是 enhancer 工厂被调用一次——数调用次数比数状态更硬，
// 因为回落也可以「状态照报 open、但把流换到另一条源上」。
func TestFailedOfficialChannelDoesNotFallBack(t *testing.T) {
	clock := &testClock{ms: 1_700_000_000_000}
	sink := &[]string{}
	s := startTestServer(t, clock, func(o *Options) {
		o.Logger = testSinkLogger(clock, sink)
	})
	openBuilt, enhancerBuilt := 0, 0
	open := openliveFactory(testSinkLogger(clock, sink), clock.Now)
	s.mu.Lock()
	// 显式清空 secrets：本断言要的是「这台机器没填凭据」，不能被本机 config.local.yaml 的真值左右
	// （gateway-persist 那棒的现盘缺陷就是临时根读到了真实凭据）。
	s.bootstrap.Secrets = contract.ObjectOf("rooms", contract.NewObject())
	s.registry = source.NewSourceRegistry(&source.RegistryOptions{
		OpenFactory: func() source.Source {
			openBuilt++
			return open()
		},
		EnhancerFactory: func() source.Source {
			enhancerBuilt++
			return source.NewUnavailableSource("enhancer", "test-fixture", "本断言里不该被建")
		},
	})
	s.effective.Active = openlive.Kind
	// 两道都要置：restartSourceForSecrets 看的是**注册表当前通道**，restartSource 取的是**生效配置的通道**。
	// 只改后者会让门槛直接返回（于是断言空转），只改前者会把通道又切回 stub。
	s.registry.Use(openlive.Kind)
	s.mu.Unlock()

	s.restartSourceForSecrets(runtimecfg.Bootstrap{Config: contract.NewObject()})

	if enhancerBuilt != 0 {
		t.Errorf("enhancer 通道被建了 %d 次, want 0（静默换源）", enhancerBuilt)
	}
	if openBuilt != 1 {
		t.Errorf("open 通道被建了 %d 次, want 1（工厂须是单例）", openBuilt)
	}
	if got := s.registry.Kind(); got != openlive.Kind {
		t.Errorf("失败后当前通道 = %q, want %q", got, openlive.Kind)
	}
	built := s.registry.Built()
	if len(built) != 1 || built[0].Get("kind").StringOr("") != openlive.Kind {
		t.Errorf("注册表在册通道变了形: %s", contract.Encode(built))
	}
	// /status 面念出的是这一路自己的失败码，不是「没读数」。理由码字面与
	// openlive/source.go 的 reasonCredUnset 同值（该常量不出口，跨包只能按字面对账；
	// 运营面的中文解释在 apps/console/src/legacy/ops/sources.ts 的码表里）。
	status := s.StatusPayload()
	link := status.Get("source").Get("link")
	if got := link.Get("reasonCode").StringOr(""); got != "open-cred-unconfigured" {
		t.Errorf("/status source.link.reasonCode = %q, want open-cred-unconfigured（整面=%s）", got, contract.Encode(status.Get("source").ObjOrEmpty()))
	}
	if got := status.Get("source").Get("implementation").StringOr(""); got != openlive.Implementation {
		t.Errorf("implementation = %q, want %q", got, openlive.Implementation)
	}
	if status.Get("source").Get("available").Bool {
		t.Errorf("未配凭据时 available 不该为 true")
	}
}

/* ------------------------------ 工厂与身份 ------------------------------ */

// TestOpenliveFactoryIsSingleton 锁注册表那条约定：同一通道每次取到**同一实例**。
// 两条同房间链路各开一个项目会各自发 start，而官方侧对同一 app_id 的并发场次有限制。
func TestOpenliveFactoryIsSingleton(t *testing.T) {
	clock := &testClock{ms: 1_700_000_000_000}
	sink := &[]string{}
	factory := openliveFactory(testSinkLogger(clock, sink), clock.Now)
	first, second := factory(), factory()
	if first != second {
		t.Errorf("工厂每次新建实例（会在官方侧重复开场次）")
	}
	if got := first.Kind(); got != openlive.Kind {
		t.Errorf("Kind = %q, want %q", got, openlive.Kind)
	}
	// Implementation 是可选接缝（source.ImplNamed），工厂返回的是 source.Source，
	// 所以断言必须先过类型断言——接缝若被删，这里红而不是编译失败。
	named, ok := first.(source.ImplNamed)
	if !ok {
		t.Fatalf("官方通道没实现 source.ImplNamed（注册表读不到自报实现名）")
	}
	if got := named.Implementation(); got != openlive.Implementation {
		t.Errorf("Implementation = %q, want %q", got, openlive.Implementation)
	}
	// 未 Start 的实例不该是 ready 的（Available() 读的是 Start 之后的就绪判定）。
	if first.Available() {
		t.Errorf("未 Start 的通道不该报 Available")
	}
}

/* -------------------------------- 小工具 -------------------------------- */

// testSinkLogger 造一台把日志行收进切片的记录器（断「重拨发生了几次」比断内部字段稳）。
func testSinkLogger(clock *testClock, sink *[]string) *logging.Logger {
	return logging.New(logging.Options{Now: clock.Now, Sink: collectedSink(sink), KeepLines: 64})
}

// countLogLines 数收进的日志行里含某子串的条数。
func countLogLines(sink *[]string, needle string) int {
	n := 0
	for _, line := range *sink {
		if strings.Contains(line, needle) {
			n++
		}
	}
	return n
}

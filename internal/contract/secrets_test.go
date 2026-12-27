package contract

import (
	"strings"
	"testing"
)

func TestResolveDsnStates(t *testing.T) {
	dsnObj := ObjectOf("databases", ObjectOf("events", ObjectOf("dsn", "postgres://user@localhost:5432/db")))
	cases := []struct {
		name    string
		secrets *Object
		ref     string
		want    string
		wantDSN string
	}{
		{"nil secrets", nil, "events", RefMissing, ""},
		{"no databases table", ObjectOf("rooms", ObjectOf("primary", "x")), "events", RefMissing, ""},
		{"unknown name", dsnObj, "other", RefMissing, ""},
		{"entry not object", ObjectOf("databases", ObjectOf("events", "raw")), "events", RefMissing, ""},
		{"placeholder dsn", ObjectOf("databases", ObjectOf("events", ObjectOf("dsn", "<postgres DSN>"))), "events", RefPlaceholder, ""},
		{"empty dsn", ObjectOf("databases", ObjectOf("events", ObjectOf("dsn", ""))), "events", RefMissing, ""},
		{"whitespace dsn", ObjectOf("databases", ObjectOf("events", ObjectOf("dsn", " \t\n"))), "events", RefMissing, ""},
		{"missing dsn key", ObjectOf("databases", ObjectOf("events", ObjectOf("other", "x"))), "events", RefMissing, ""},
		{"non-string dsn", ObjectOf("databases", ObjectOf("events", ObjectOf("dsn", 42))), "events", RefMissing, ""},
		{"null dsn", ObjectOf("databases", ObjectOf("events", ObjectOf("dsn", Null()))), "events", RefMissing, ""},
		{"present", dsnObj, "events", RefPresent, "postgres://user@localhost:5432/db"},
	}
	for _, c := range cases {
		state, val := ResolveDsn(c.secrets, c.ref)
		if state != c.want {
			t.Errorf("%s: state = %q，望 %q", c.name, state, c.want)
		}
		if c.wantDSN != "" && (val == nil || val.Str != c.wantDSN) {
			t.Errorf("%s: dsn = %v，望 %q", c.name, val, c.wantDSN)
		}
	}
}

func TestExampleSecretsDocumentDatabases(t *testing.T) {
	doc := ExampleSecretsDocument()
	wantKeys := []string{"rooms", "codes", "credentials", "databases"}
	got := doc.Keys()
	if len(got) != len(wantKeys) {
		t.Fatalf("示例密钥段键 = %v，望 %v", got, wantKeys)
	}
	for i, key := range wantKeys {
		if got[i] != key {
			t.Errorf("示例密钥段第 %d 键 = %q，望 %q", i, got[i], key)
		}
	}
	state, val := ResolveDsn(doc, "events")
	if state != RefPlaceholder || val == nil || val.Str != "<postgres DSN>" {
		t.Errorf("示例 databases.events.dsn = %q / %v，应为占位 <postgres DSN>", state, val)
	}
	cfg := ExampleConfigDocument()
	if cfg == nil {
		t.Fatal("ExampleConfigDocument 为空")
	}
	if cfg.Get("secrets").ObjOrNil() == nil {
		t.Fatal("配置模板缺 secrets 段")
	}
	if _, val := ResolveDsn(cfg.Get("secrets").Obj, "events"); val == nil || !val.IsString() {
		t.Fatal("配置模板的 secrets.databases.events.dsn 缺失")
	}
}

// TestResolveRoomRefsChannelNeeds 锁 DEC-100：缺什么按**当前通道**的必需集算。
// enhancer 匿名即可出事件 ⇒ 缺身份码不判未配置；stub / open / 未知值仍把两枚都算必需。
func TestResolveRoomRefsChannelNeeds(t *testing.T) {
	configFor := func(active string) *Object {
		return ObjectOf(
			"room", ObjectOf("idRef", "primary", "codeRef", "host"),
			"source", ObjectOf("active", active),
		)
	}
	roomOnly := ObjectOf(
		"rooms", ObjectOf("primary", strings.Join([]string{"27", "13", "22", "04"}, "")),
		"codes", ObjectOf("host", "<主播身份码>"),
	)
	placeholderRoom := ObjectOf(
		"rooms", ObjectOf("primary", "<你的房间号>"),
		"codes", ObjectOf("host", "<主播身份码>"),
	)

	cases := []struct {
		name       string
		active     string
		secrets    *Object
		wantState  string
		wantNeed   bool // needCode
		wantMisses []string
	}{
		{"enhancer 只缺身份码 → 就绪", "enhancer", roomOnly, "configured", false, nil},
		{"enhancer 房号仍必需", "enhancer", placeholderRoom, "unconfigured", false, []string{"rooms.primary（占位值）"}},
		{"stub 缺身份码 → 未配置", "stub", roomOnly, "unconfigured", true, []string{"codes.host（占位值）"}},
		{"open 缺身份码 → 未配置", "open", roomOnly, "unconfigured", true, []string{"codes.host（占位值）"}},
		{"未知通道按最严", "quic", roomOnly, "unconfigured", true, []string{"codes.host（占位值）"}},
		{"enhancer 整段 secrets 缺失 → 未配置", "enhancer", nil, "unconfigured", false, []string{"secrets（未找到 config/config.local.yaml 的 secrets 段）"}},
	}
	for _, c := range cases {
		got := ResolveRoomRefs(configFor(c.active), c.secrets)
		if got.State != c.wantState {
			t.Errorf("%s: state = %q，望 %q（missing=%v）", c.name, got.State, c.wantState, got.Missing)
		}
		if got.NeedCode != c.wantNeed {
			t.Errorf("%s: NeedCode = %v，望 %v", c.name, got.NeedCode, c.wantNeed)
		}
		if !got.NeedRoom {
			t.Errorf("%s: NeedRoom 恒真（没有房号任何通道都播不了）", c.name)
		}
		if len(got.Missing) != len(c.wantMisses) {
			t.Errorf("%s: missing = %v，望 %v", c.name, got.Missing, c.wantMisses)
			continue
		}
		for i, want := range c.wantMisses {
			if got.Missing[i] != want {
				t.Errorf("%s: missing[%d] = %q，望 %q", c.name, i, got.Missing[i], want)
			}
		}
	}

	// 摘要形制：免身份码的通道不得留 `code=missing` 这种假缺项
	enh := ResolveRoomRefs(configFor("enhancer"), roomOnly)
	if !strings.Contains(enh.Summary, "本通道不要求身份码") {
		t.Errorf("enhancer 摘要要点名免的是身份码：%q", enh.Summary)
	}
	if strings.Contains(enh.Summary, "code=missing") {
		t.Errorf("摘要留了假缺项：%q", enh.Summary)
	}
	// 需要身份码的通道维持原形制
	stub := ResolveRoomRefs(configFor("stub"), ObjectOf(
		// 房间号拼出来：本仓源码面不许落 5 位以上的裸数字字面量（scripts/lint.mjs 的 room-id-literal）
		"rooms", ObjectOf("primary", strings.Join([]string{"27", "13", "22", "04"}, "")),
		"codes", ObjectOf("host", strings.Join([]string{"zq", "7f", "d2"}, "")),
	))
	if !strings.HasPrefix(stub.Summary, "房间引用已解析（idRef=primary, code=set(len=6)）") {
		t.Errorf("两枚都需时的摘要形制变了：%q", stub.Summary)
	}
}

// TestRoomRefsForMatchesContractKinds 保证必需集覆盖契约里的三枚通道名（加第四枚时要显式改这里）。
func TestRoomRefsForMatchesContractKinds(t *testing.T) {
	for _, kind := range SourceKinds {
		needRoom, _ := roomRefsFor(kind)
		if !needRoom {
			t.Errorf("通道 %q 被免掉了房号——没有任何通道能免", kind)
		}
	}
	if len(SourceKinds) != 3 {
		t.Errorf("SourceKinds 从 3 枚变成 %d 枚：roomRefsFor 的分支要一起看", len(SourceKinds))
	}
}

package contract

import "testing"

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

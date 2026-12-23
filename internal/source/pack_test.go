// stub 族的契约件判据（原 test/contract-pack.test.mjs 的 checkStub，§9.6 第 5 项搬进 Go）。
package source

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type stubPack struct {
	Vectors []struct {
		Seed     float64 `json:"seed"`
		GiftCoin float64 `json:"giftCoin"`
		SpanMs   int     `json:"spanMs"`
		Degraded struct {
			FromMs int `json:"fromMs"`
			ToMs   int `json:"toMs"`
		} `json:"degraded"`
		Digest string `json:"digest"`
	} `json:"vectors"`
	RoleCounts  json.RawMessage `json:"roleCounts"`
	RoleOrder   []string        `json:"roleOrder"`
	StepCount   int             `json:"stepCount"`
	ActorOpenID struct {
		Template string   `json:"template"`
		Letters  []string `json:"letters"`
		Digits   []string `json:"digits"`
	} `json:"actorOpenId"`
	CandidateRefID struct {
		Template string            `json:"template"`
		ShortOf  map[string]string `json:"shortOf"`
		Vectors  []struct {
			Type    string `json:"type"`
			Ordinal int    `json:"ordinal"`
			Expect  string `json:"expect"`
		} `json:"vectors"`
		RejectVectors []string `json:"rejectVectors"`
	} `json:"candidateRefId"`
	ReasonCodes []string `json:"reasonCodes"`
	LinkStates  []string `json:"linkStates"`
}

func readStubPack(t *testing.T) stubPack {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if err != nil {
		t.Fatalf("读契约件失败：%v", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("契约件不是 JSON 对象：%v", err)
	}
	family, ok := top["stub"]
	if !ok {
		t.Fatal("契约件缺 stub 族")
	}
	var p stubPack
	if err := json.Unmarshal(family, &p); err != nil {
		t.Fatalf("stub 族解析失败：%v", err)
	}
	return p
}

// orderedRoleCounts 按 JSON 键的出现序读 roleCounts（roleOrder 要与它逐项相等）。
func orderedRoleCounts(t *testing.T, raw json.RawMessage) ([]string, map[string]int) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		t.Fatalf("roleCounts 不可解：%v", err)
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		t.Fatalf("roleCounts 不是对象：%s", raw)
	}
	order := []string{}
	counts := map[string]int{}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			t.Fatalf("roleCounts 键不可解：%v", err)
		}
		key, _ := keyTok.(string)
		var n int
		if err := dec.Decode(&n); err != nil {
			t.Fatalf("roleCounts[%s] 不可解：%v", key, err)
		}
		order = append(order, key)
		counts[key] = n
	}
	return order, counts
}

func TestPackStubVectors(t *testing.T) {
	p := readStubPack(t)
	roleOrder, wantCounts := orderedRoleCounts(t, p.RoleCounts)
	if len(p.Vectors) == 0 {
		t.Fatal("stub.vectors 为空")
	}
	if reflect.DeepEqual(p.RoleOrder, roleOrder) == false {
		t.Errorf("roleOrder = %v，roleCounts 键序 = %v", p.RoleOrder, roleOrder)
	}
	if !reflect.DeepEqual(StubRoles, p.RoleOrder) {
		t.Errorf("StubRoles = %v，契约件 roleOrder = %v", StubRoles, p.RoleOrder)
	}
	if len(wantCounts) == 0 || len(wantCounts) != len(p.RoleOrder) {
		t.Errorf("roleCounts 条数 %d 与 roleOrder 条数 %d 不符", len(wantCounts), len(p.RoleOrder))
	}
	sum := 0
	for _, n := range wantCounts {
		sum += n
	}
	if sum != p.StepCount {
		t.Errorf("stepCount = %d，roleCounts 之和 = %d", p.StepCount, sum)
	}
	if got := len(strings.Split(p.Vectors[0].Digest, "|")); got != p.StepCount {
		t.Errorf("stepCount = %d，首个向量 digest 步数 = %d", p.StepCount, got)
	}
	for _, v := range p.Vectors {
		tl := BuildStubTimeline(v.Seed, v.GiftCoin)
		if got := tl.TimelineDigest(); got != v.Digest {
			t.Errorf("桩源 digest（seed %v · giftCoin %v）不符：\n实得 %s\n契约 %s", v.Seed, v.GiftCoin, got, v.Digest)
		}
		if got := tl.Steps[len(tl.Steps)-1].AtMs; got != v.SpanMs || tl.SpanMs != v.SpanMs {
			t.Errorf("桩源总时长（seed %v）= %d / %d，契约件 %d", v.Seed, got, tl.SpanMs, v.SpanMs)
		}
		counts := map[string]int{}
		for _, s := range tl.Steps {
			counts[s.Role]++
		}
		if !reflect.DeepEqual(counts, wantCounts) {
			t.Errorf("角色出现次数（seed %v）不符：%v vs %v", v.Seed, counts, wantCounts)
		}
		if !reflect.DeepEqual(tl.RoleCounts, wantCounts) {
			t.Errorf("Timeline.RoleCounts（seed %v）不符：%v", v.Seed, tl.RoleCounts)
		}
		degraded := []Step{}
		for _, s := range tl.Steps {
			if s.Kind == "status" {
				degraded = append(degraded, s)
			}
		}
		if len(degraded) != 2 {
			t.Fatalf("status 步数 = %d，应为 2（seed %v）", len(degraded), v.Seed)
		}
		if degraded[0].AtMs != v.Degraded.FromMs || degraded[1].AtMs != v.Degraded.ToMs {
			t.Errorf("降级窗口两端 = [%d %d]，契约件 [%d %d]（seed %v）",
				degraded[0].AtMs, degraded[1].AtMs, v.Degraded.FromMs, v.Degraded.ToMs, v.Seed)
		}
		if degraded[0].Role != "degraded" || degraded[1].Role != "recovered" {
			t.Errorf("降级窗口次序反了：%s → %s", degraded[0].Role, degraded[1].Role)
		}
		if tl.Degraded.FromMs != v.Degraded.FromMs || tl.Degraded.ToMs != v.Degraded.ToMs {
			t.Errorf("Timeline.Degraded = %+v，契约件 %+v", tl.Degraded, v.Degraded)
		}
	}
}

func TestPackStubCandidateRefID(t *testing.T) {
	p := readStubPack(t)
	c := p.CandidateRefID
	if len(c.Vectors) == 0 {
		t.Fatal("candidateRefId.vectors 为空")
	}
	for _, v := range c.Vectors {
		if got := CandidateRefId(v.Type, v.Ordinal); got != v.Expect {
			t.Errorf("CandidateRefId(%q, %d) = %q，契约件 %q", v.Type, v.Ordinal, got, v.Expect)
		}
		kind, ordinal, ok := ParseCandidateRefId(v.Expect)
		if !ok || kind != v.Type || ordinal != v.Ordinal {
			t.Errorf("ParseCandidateRefId(%q) = (%q, %d, %v)，应为 (%q, %d, true)", v.Expect, kind, ordinal, ok, v.Type, v.Ordinal)
		}
		short, hasShort := c.ShortOf[v.Type]
		if !hasShort {
			t.Errorf("shortOf 缺 %q", v.Type)
			continue
		}
		if got := strings.Split(v.Expect, "-")[1]; got != short {
			t.Errorf("%q 的短形 = %q，契约件 %q", v.Type, got, short)
		}
	}
	for _, bad := range c.RejectVectors {
		if kind, ordinal, ok := ParseCandidateRefId(bad); ok {
			t.Errorf("形制外的 refId %q 必须解失败，实得 (%q, %d, true)", bad, kind, ordinal)
		}
	}
}

func TestPackStubActorOpenID(t *testing.T) {
	p := readStubPack(t)
	a := p.ActorOpenID
	if !reflect.DeepEqual(tagLetters, a.Letters) {
		t.Errorf("tagLetters = %v，契约件 %v", tagLetters, a.Letters)
	}
	if !reflect.DeepEqual(tagDigits, a.Digits) {
		t.Errorf("tagDigits = %v，契约件 %v", tagDigits, a.Digits)
	}
	for _, slot := range []string{"{letter}", "{base36}", "{digit}"} {
		if !strings.Contains(a.Template, slot) {
			t.Errorf("openId 模板缺槽 %s：%q", slot, a.Template)
		}
	}
	if len(a.Letters) == 0 || len(a.Digits) == 0 {
		t.Fatal("actorOpenId letters/digits 为空")
	}
	for _, l := range a.Letters {
		if len(l) != 1 {
			t.Errorf("openId 字母槽形制变了：%q", l)
		}
	}
	// 行为锁：base36 段 = (actorIndex + 1).toString(36)，首尾分别取自 letters / digits
	rng := CreateRng(0)
	for i := 0; i < 8; i++ {
		pair := rngTagPair(rng, i)
		if len(pair) < 3 {
			t.Fatalf("rngTagPair(%d) 太短：%q", i, pair)
		}
		if !strings.Contains(strings.Join(a.Letters, ","), pair[:1]) {
			t.Errorf("第 %d 个 actor 的 letter %q 不在契约件 letters 里", i, pair[:1])
		}
		base36 := pair[1 : len(pair)-1]
		if base36 != ToString36(i+1) {
			t.Errorf("base36 段 = %q，应为 %q（index %d）", base36, ToString36(i+1), i)
		}
		if !strings.Contains(strings.Join(a.Digits, ","), pair[len(pair)-1:]) {
			t.Errorf("第 %d 个 actor 的 digit %q 不在契约件 digits 里", i, pair[len(pair)-1:])
		}
	}
}

func TestPackStubReasonCodesAndLinkStatesPresence(t *testing.T) {
	p := readStubPack(t)
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("读包目录失败：%v", err)
	}
	var src strings.Builder
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatalf("读 %s 失败：%v", name, err)
		}
		src.Write(raw)
		src.WriteString("\n")
	}
	text := src.String()
	if len(p.ReasonCodes) == 0 || len(p.LinkStates) == 0 {
		t.Fatalf("stub.reasonCodes / linkStates 为空")
	}
	for _, code := range p.ReasonCodes {
		if !strings.Contains(text, `"`+code+`"`) {
			t.Errorf("桩源拒因码 %q 在源码里找不到字面", code)
		}
	}
	for _, state := range p.LinkStates {
		if !strings.Contains(text, `"`+state+`"`) {
			t.Errorf("链路状态 %q 在源码里找不到字面", state)
		}
	}
}

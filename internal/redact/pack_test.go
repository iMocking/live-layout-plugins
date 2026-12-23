// redact 族的契约件判据（原 test/contract-pack.test.mjs 的 checkRedact，§9.6 第 5 项搬进 Go）。
package redact

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

type redactPack struct {
	Mark        string   `json:"mark"`
	MaskForms   []string `json:"maskForms"`
	MaskVectors []struct {
		Args   []json.RawMessage `json:"args"`
		Expect string            `json:"expect"`
	} `json:"maskVectors"`
	KeyNames struct {
		Exact                []string `json:"exact"`
		BenignExact          []string `json:"benignExact"`
		PartialSamples       []string `json:"partialSamples"`
		BenignPartialSamples []string `json:"benignPartialSamples"`
	} `json:"keyNames"`
	BenignNumbers struct {
		OutputForms struct {
			ByShape   string `json:"byShape"`
			ByKeyName string `json:"byKeyName"`
			Kept      string `json:"kept"`
		} `json:"outputForms"`
		Vectors []struct {
			Key        string            `json:"key"`
			ValueParts []json.RawMessage `json:"valueParts"`
			ExpectForm string            `json:"expectForm"`
		} `json:"vectors"`
	} `json:"benignNumbers"`
	Thresholds struct {
		EntropyMinChars         int  `json:"entropyMinChars"`
		EntropyNeedsBothClasses bool `json:"entropyNeedsBothClasses"`
		RoomDigitMin            int  `json:"roomDigitMin"`
		RoomDigitMax            int  `json:"roomDigitMax"`
		TimestampSafeDigits     int  `json:"timestampSafeDigits"`
		DepthMax                int  `json:"depthMax"`
	} `json:"thresholds"`
	LeakKinds []string `json:"leakKinds"`
	Order     []string `json:"order"`
	Vectors   []struct {
		Name       string            `json:"name"`
		InputParts []json.RawMessage `json:"inputParts"`
		Expect     struct {
			LeakKinds         []string `json:"leakKinds"`
			AfterScrubIsClean bool     `json:"afterScrubIsClean"`
			Changes           bool     `json:"changes"`
		} `json:"expect"`
	} `json:"vectors"`
	RedactRecord struct {
		Vectors []struct {
			Input            json.RawMessage `json:"input"`
			ExpectMaskedKeys []string        `json:"expectMaskedKeys"`
			ExpectKeptKeys   []string        `json:"expectKeptKeys"`
		} `json:"vectors"`
	} `json:"redactRecord"`
}

func readRedactPack(t *testing.T) redactPack {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "gateway-v1.json"))
	if err != nil {
		t.Fatalf("读契约件失败：%v", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("契约件不是 JSON 对象：%v", err)
	}
	family, ok := top["redact"]
	if !ok {
		t.Fatal("契约件缺 redact 族")
	}
	var p redactPack
	if err := json.Unmarshal(family, &p); err != nil {
		t.Fatalf("redact 族解析失败：%v", err)
	}
	return p
}

// joinParts 对应 JS 的 parts.flat(Infinity).join("")。
func joinParts(t *testing.T, parts []json.RawMessage) string {
	t.Helper()
	var b strings.Builder
	for _, raw := range parts {
		var s string
		if err := json.Unmarshal(raw, &s); err == nil {
			b.WriteString(s)
			continue
		}
		var list []string
		if err := json.Unmarshal(raw, &list); err == nil {
			b.WriteString(strings.Join(list, ""))
			continue
		}
		t.Fatalf("parts 元素形制不认识：%s", raw)
	}
	return b.String()
}

// maskArg 把 maskVectors.args 的一枚 JSON 值变成 contract.Value；空 args 回 nil。
func maskArg(t *testing.T, raw json.RawMessage) *contract.Value {
	t.Helper()
	text := strings.TrimSpace(string(raw))
	switch {
	case text == "null":
		return contract.Null()
	case text == "true":
		return contract.Bool(true)
	case text == "false":
		return contract.Bool(false)
	case strings.HasPrefix(text, `"`):
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			t.Fatalf("字符串 arg 解析失败：%v", err)
		}
		return contract.Str(s)
	case strings.HasPrefix(text, "["):
		var list []string
		if err := json.Unmarshal(raw, &list); err != nil {
			t.Fatalf("数组 arg 解析失败：%v", err)
		}
		return contract.Str(strings.Join(list, ""))
	default:
		v, err := contract.ParseBytes(raw)
		if err != nil {
			t.Fatalf("arg 解析失败 %s：%v", raw, err)
		}
		return v
	}
}

func TestPackRedactMarkAndMaskVectors(t *testing.T) {
	p := readRedactPack(t)
	if p.Mark != RedactedMark {
		t.Errorf("mark = %q，契约件 %q", RedactedMark, p.Mark)
	}
	hasMissing, hasPlaceholder, hasLenForm := false, false, false
	for _, f := range p.MaskForms {
		switch {
		case f == "missing":
			hasMissing = true
		case f == "placeholder":
			hasPlaceholder = true
		case f == "set(len=N)":
			hasLenForm = true
		}
	}
	if !hasMissing || !hasPlaceholder || !hasLenForm {
		t.Errorf("maskForms 缺形制：%v", p.MaskForms)
	}
	if len(p.MaskVectors) == 0 {
		t.Fatal("maskVectors 为空")
	}
	for _, v := range p.MaskVectors {
		var val *contract.Value
		if len(v.Args) > 0 {
			val = maskArg(t, v.Args[0])
		}
		got := contract.MaskSecret(val)
		if got != v.Expect {
			t.Errorf("MaskSecret(%s) = %q，契约件 %q", stringifyArgs(v.Args), got, v.Expect)
		}
		// 产物必须落在 maskForms 的词形里（set(len=N) 是 N 轴通配）
		if strings.HasPrefix(got, "set(len=") && strings.HasSuffix(got, ")") {
			n, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(got, "set(len="), ")"))
			if err != nil || n < 0 {
				t.Errorf("MaskSecret 产物 %q 不是 set(len=N) 形制", got)
			}
		} else {
			found := false
			for _, f := range p.MaskForms {
				if f == got {
					found = true
				}
			}
			if !found {
				t.Errorf("MaskSecret 产物 %q 不在 maskForms 里", got)
			}
		}
	}
}

func stringifyArgs(args []json.RawMessage) string {
	parts := make([]string, 0, len(args))
	for _, a := range args {
		parts = append(parts, string(a))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

func TestPackRedactKeyNames(t *testing.T) {
	p := readRedactPack(t)
	for _, key := range p.KeyNames.Exact {
		if !IsSecretKeyName(key) {
			t.Errorf("敏感键名 %q 现盘不认", key)
		}
	}
	for _, key := range p.KeyNames.BenignExact {
		if IsSecretKeyName(key) {
			t.Errorf("良性键名 %q 判成敏感（假阳性）", key)
		}
	}
	for _, key := range p.KeyNames.PartialSamples {
		if !IsSecretKeyName(key) {
			t.Errorf("部分匹配键名 %q 现盘不认", key)
		}
	}
	for _, key := range p.KeyNames.BenignPartialSamples {
		if IsSecretKeyName(key) {
			t.Errorf("良性样本 %q 判成敏感——后缀轴过宽", key)
		}
	}
}

func TestPackRedactBenignNumbers(t *testing.T) {
	p := readRedactPack(t)
	forms := p.BenignNumbers.OutputForms
	if len(p.BenignNumbers.Vectors) == 0 {
		t.Fatal("benignNumbers.vectors 为空")
	}
	for _, v := range p.BenignNumbers.Vectors {
		value := joinParts(t, v.ValueParts)
		in := contract.ObjectValue(contract.ObjectOf(v.Key, contract.Str(value)))
		out := RedactValue(in, 0)
		gotVal := out.Get(v.Key)
		if gotVal == nil || !gotVal.IsString() {
			t.Fatalf("RedactValue 产物缺 %q 或不是字符串：%s", v.Key, contract.Encode(out))
		}
		want := value
		switch v.ExpectForm {
		case "kept":
			want = value
		case "byShape":
			want = strings.ReplaceAll(strings.ReplaceAll(forms.ByShape, "{mark}", p.Mark), "{digits}", strconv.Itoa(contract.JsLen(value)))
		case "byKeyName":
			want = strings.ReplaceAll(forms.ByKeyName, "{chars}", strconv.Itoa(contract.JsLen(value)))
		default:
			t.Fatalf("未知 expectForm %q", v.ExpectForm)
		}
		if gotVal.Str != want {
			t.Errorf("redactRecord(%s=%q) = %q，应为 %q（%s）", v.Key, value, gotVal.Str, want, v.ExpectForm)
		}
		changed := contract.Encode(out) != contract.Encode(in)
		if (v.ExpectForm != "kept") != changed {
			t.Errorf("redactRecord(%s=%q) 改写与否不符 expectForm=%s：%s", v.Key, value, v.ExpectForm, contract.Encode(out))
		}
	}
}

func TestPackRedactThresholdsBehavior(t *testing.T) {
	p := readRedactPack(t)
	th := p.Thresholds
	// 高熵阈值：entropyMinChars 长且数字字母两类都有才命中
	run := strings.Repeat("aB3", 9) + "a" // 28 位
	if contract.JsLen(run) < th.EntropyMinChars {
		t.Fatalf("测试串长度 %d 小于契约件阈值 %d", contract.JsLen(run), th.EntropyMinChars)
	}
	short := run[:th.EntropyMinChars-1]
	if hasKind(FindLeaks(short), LeakHighEntropy) {
		t.Errorf("高熵串 %d 位（阈值 %d）不该命中", len(short), th.EntropyMinChars)
	}
	if !hasKind(FindLeaks(run[:th.EntropyMinChars]), LeakHighEntropy) {
		t.Errorf("高熵串 %d 位应命中", th.EntropyMinChars)
	}
	if th.EntropyNeedsBothClasses {
		lettersOnly := strings.Repeat("a", th.EntropyMinChars)
		if hasKind(FindLeaks(lettersOnly), LeakHighEntropy) {
			t.Error("纯字母串不该按高熵命中（entropyNeedsBothClasses=true）")
		}
	}
	// 房间号形制：roomDigitMin..roomDigitMax 位裸数字才命中
	digits := func(n int) string {
		s := ""
		for i := 0; i < n; i++ {
			s += strconv.Itoa((i % 9) + 1)
		}
		return s
	}
	if hasKind(FindLeaks(digits(th.RoomDigitMin-1)), LeakRoomIDShape) {
		t.Errorf("%d 位裸数字（下界 %d）不该命中房间号形制", th.RoomDigitMin-1, th.RoomDigitMin)
	}
	if !hasKind(FindLeaks(digits(th.RoomDigitMin)), LeakRoomIDShape) {
		t.Errorf("%d 位裸数字应命中房间号形制", th.RoomDigitMin)
	}
	if !hasKind(FindLeaks(digits(th.RoomDigitMax)), LeakRoomIDShape) {
		t.Errorf("%d 位裸数字应命中房间号形制", th.RoomDigitMax)
	}
	if hasKind(FindLeaks(digits(th.RoomDigitMax+1)), LeakRoomIDShape) {
		t.Errorf("%d 位裸数字（上界 %d）不该命中房间号形制", th.RoomDigitMax+1, th.RoomDigitMax)
	}
	if hasKind(FindLeaks(digits(th.TimestampSafeDigits)), LeakRoomIDShape) {
		t.Errorf("%d 位毫秒时间戳形制不该命中房间号形制", th.TimestampSafeDigits)
	}
	// 深度上限：RedactValue(v, d) 在 d == depthMax 仍是对象，d == depthMax+1 整棵换成 mark
	probe := contract.ObjectValue(contract.ObjectOf("token", contract.Str("x")))
	at := RedactValue(probe, th.DepthMax)
	if at == nil || at.IsString() {
		t.Errorf("深度 %d 就被整棵替换，与契约件 depthMax=%d 不符：%s", th.DepthMax, th.DepthMax, contract.Encode(at))
	}
	past := RedactValue(probe, th.DepthMax+1)
	if past == nil || !past.IsString() || past.Str != p.Mark {
		t.Errorf("深度 %d 应整棵换成 %s，实得 %s", th.DepthMax+1, p.Mark, contract.Encode(past))
	}
}

func TestPackRedactLeakVectors(t *testing.T) {
	p := readRedactPack(t)
	wantKinds := []string{LeakCookieHdr, LeakHighEntropy, LeakRoomIDShape, LeakSecretKey}
	gotKinds := append([]string{}, p.LeakKinds...)
	sort.Strings(gotKinds)
	sort.Strings(wantKinds)
	if strings.Join(gotKinds, ",") != strings.Join(wantKinds, ",") {
		t.Errorf("leakKinds = %v，实现四类 = %v", p.LeakKinds, wantKinds)
	}
	if len(p.Order) != 2 || p.Order[0] != "scrub" || p.Order[1] != "truncate" {
		t.Errorf("order = %v，应为 [scrub truncate]", p.Order)
	}
	// 顺序行为锁：先 scrub 再截断（截断在前会把凭据截成合法片段而不是掩码）
	secret := strings.Repeat("ab12cd34", 4)
	if got := TruncateScrubbed(secret, 4); got != p.Mark[:4] {
		t.Errorf("TruncateScrubbed 先 scrub 后截断：%q，应得 %q", got, p.Mark[:4])
	}
	if len(p.Vectors) == 0 {
		t.Fatal("redact.vectors 为空")
	}
	for _, v := range p.Vectors {
		input := joinParts(t, v.InputParts)
		hits := FindLeaks(input)
		kinds := make([]string, 0, len(hits))
		seen := map[string]bool{}
		for _, h := range hits {
			if seen[h.Kind] {
				t.Errorf("findLeaks 对「%s」返回了重复类型 %q", v.Name, h.Kind)
			}
			seen[h.Kind] = true
			kinds = append(kinds, h.Kind)
			if !contains(p.LeakKinds, h.Kind) {
				t.Errorf("现盘跑出件外泄漏类型 %q（「%s」）", h.Kind, v.Name)
			}
		}
		sort.Strings(kinds)
		want := append([]string{}, v.Expect.LeakKinds...)
		sort.Strings(want)
		if strings.Join(kinds, ",") != strings.Join(want, ",") {
			t.Errorf("findLeaks 类型集（「%s」）= %v，契约件 %v", v.Name, kinds, v.Expect.LeakKinds)
		}
		if got := IsClean(ScrubText(input)); got != v.Expect.AfterScrubIsClean {
			t.Errorf("scrubText 后是否干净（「%s」）= %v，契约件 %v", v.Name, got, v.Expect.AfterScrubIsClean)
		}
		if got := ScrubText(input) != input; got != v.Expect.Changes {
			t.Errorf("scrubText 是否改写正文（「%s」）= %v，契约件 %v", v.Name, got, v.Expect.Changes)
		}
	}
}

func TestPackRedactRecordVectors(t *testing.T) {
	p := readRedactPack(t)
	forms := p.BenignNumbers.OutputForms
	if len(p.RedactRecord.Vectors) == 0 {
		t.Fatal("redactRecord.vectors 为空")
	}
	for _, v := range p.RedactRecord.Vectors {
		in, err := contract.ParseBytes(v.Input)
		if err != nil {
			t.Fatalf("redactRecord 向量输入不可解：%v", err)
		}
		before := map[string]*contract.Value{}
		collectKeys(in, before)
		out := RedactValue(in, 0)
		flat := map[string]*contract.Value{}
		collectKeys(out, flat)
		for _, key := range v.ExpectMaskedKeys {
			afterVal, ok := flat[key]
			if !ok {
				t.Errorf("契约件说 %q 该被脱敏，现盘没动它", key)
				continue
			}
			beforeVal := before[key]
			want := strings.ReplaceAll(forms.ByKeyName, "{chars}", strconv.Itoa(contract.JsLen(contract.JsString(beforeVal))))
			if afterVal == nil || !afterVal.IsString() || afterVal.Str != want {
				t.Errorf("%q 的掩码形制 = %s，应为 %q（键名轴是 set(len=N)）", key, contract.Encode(afterVal), want)
			}
		}
		for _, key := range v.ExpectKeptKeys {
			afterVal, ok := flat[key]
			if !ok {
				t.Errorf("契约件说 %q 该保留，现盘把它整键删了", key)
				continue
			}
			beforeVal := before[key]
			if beforeVal != nil && beforeVal.IsObjectLike() || beforeVal.IsArray() || beforeVal.IsNull() {
				continue // 对象/数组键只断「子树还在」
			}
			if contract.Encode(afterVal) != contract.Encode(beforeVal) {
				t.Errorf("%q 是良性键名，值不该被改写：%s → %s", key, contract.Encode(beforeVal), contract.Encode(afterVal))
			}
		}
	}
}

func collectKeys(v *contract.Value, acc map[string]*contract.Value) {
	if v == nil {
		return
	}
	switch v.Kind {
	case contract.KindObject:
		for _, k := range v.Obj.Keys() {
			val := v.Obj.Get(k)
			acc[k] = val
			collectKeys(val, acc)
		}
	case contract.KindArray:
		for _, item := range v.Arr {
			collectKeys(item, acc)
		}
	}
}

func hasKind(hits []LeakHit, kind string) bool {
	for _, h := range hits {
		if h.Kind == kind {
			return true
		}
	}
	return false
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// 配置深合并语义用例（DEC-84：对象递归合并，标量/数组/null 整体替换）。
package runtimecfg

import (
	"testing"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

func mustValue(t *testing.T, text string) *contract.Value {
	t.Helper()
	v, err := contract.Parse(text)
	if err != nil {
		t.Fatalf("夹具解析失败：%v", err)
	}
	return v
}

func TestDeepMergeRecursesObjectsAndPreservesBaseOrder(t *testing.T) {
	base := mustValue(t, `{"a":1,"nested":{"x":1,"y":2},"arr":[1,2],"flag":true}`)
	override := mustValue(t, `{"a":2,"nested":{"y":20,"z":3},"arr":[9],"new":"v"}`)
	baseBefore, overrideBefore := contract.Encode(base), contract.Encode(override)

	merged := DeepMerge(base, override)
	if merged == nil || merged.Kind != contract.KindObject {
		t.Fatalf("合并结果不是对象：%s", contract.Encode(merged))
	}
	if keys := merged.Obj.Keys(); len(keys) != 5 || keys[0] != "a" || keys[1] != "nested" ||
		keys[2] != "arr" || keys[3] != "flag" || keys[4] != "new" {
		t.Errorf("键序不符（基键保留、新键追加）：%v", keys)
	}
	if merged.Obj.Get("a").Num != 2 || merged.Obj.Get("flag").Bool != true {
		t.Errorf("标量覆盖/保留不符：%s", contract.Encode(merged))
	}
	nested := merged.Obj.Get("nested").Obj
	if nested == nil || len(nested.Keys()) != 3 || nested.Get("x").Num != 1 ||
		nested.Get("y").Num != 20 || nested.Get("z").Num != 3 {
		t.Errorf("嵌套对象应递归合并：%s", contract.Encode(merged.Obj.Get("nested")))
	}
	if arr := merged.Obj.Get("arr"); arr.Kind != contract.KindArray || len(arr.Arr) != 1 || arr.Arr[0].Num != 9 {
		t.Errorf("数组必须整体替换：%s", contract.Encode(arr))
	}
	if contract.Encode(base) != baseBefore {
		t.Errorf("合并改动了 base：%s → %s", baseBefore, contract.Encode(base))
	}
	if contract.Encode(override) != overrideBefore {
		t.Errorf("合并改动了 override：%s → %s", overrideBefore, contract.Encode(override))
	}
}

func TestDeepMergeReplacesNonObjectsWhole(t *testing.T) {
	base := mustValue(t, `{"x":{"a":1},"y":[1,2],"z":"keep"}`)
	override := mustValue(t, `{"x":null,"y":{"k":1},"z":[7]}`)
	merged := DeepMerge(base, override)
	if merged.Obj.Get("x").Kind != contract.KindNull {
		t.Errorf("null 应整体替换对象：%s", contract.Encode(merged.Obj.Get("x")))
	}
	if y := merged.Obj.Get("y"); y.Kind != contract.KindObject || y.Obj.Get("k").Num != 1 {
		t.Errorf("对象应整体替换数组：%s", contract.Encode(y))
	}
	if z := merged.Obj.Get("z"); z.Kind != contract.KindArray || len(z.Arr) != 1 || z.Arr[0].Num != 7 {
		t.Errorf("数组应整体替换字符串：%s", contract.Encode(z))
	}

	// 顶层非对象时同样按整体替换处理（不偷偷做浅合并）
	replaced := DeepMerge(mustValue(t, `[1,2]`), mustValue(t, `{"a":1}`))
	if replaced.Kind != contract.KindObject || replaced.Obj.Get("a").Num != 1 {
		t.Errorf("顶层整体替换失效：%s", contract.Encode(replaced))
	}
	scalar := DeepMerge(mustValue(t, `{"a":1}`), mustValue(t, `"text"`))
	if scalar.Kind != contract.KindString || scalar.Str != "text" {
		t.Errorf("顶层标量整体替换失效：%s", contract.Encode(scalar))
	}
}

package runtimecfg

import "github.com/iMocking/live-layout-plugins/internal/contract"

// DeepMerge 把 override 深合并进 base（DEC-84）：
// 两侧都是对象时逐键递归合并（override 的新键按自身顺序追加），标量 / 数组 / null 一律整体替换。
// 两侧输入都不被修改；base 缺失时返回 override 的克隆，override 缺失时返回 base 的克隆。
func DeepMerge(base, override *contract.Value) *contract.Value {
	if base == nil || base.Kind == contract.KindMissing {
		if override == nil {
			return contract.Null()
		}
		return override.DeepClone()
	}
	if override == nil || override.Kind == contract.KindMissing {
		return base.DeepClone()
	}
	if base.Kind == contract.KindObject && override.Kind == contract.KindObject &&
		base.Obj != nil && override.Obj != nil {
		out := base.Obj.DeepClone()
		for _, key := range override.Obj.Keys() {
			out.Set(key, DeepMerge(out.Get(key), override.Obj.Get(key)))
		}
		return contract.ObjectValue(out)
	}
	return override.DeepClone()
}

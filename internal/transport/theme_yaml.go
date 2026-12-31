package transport

import (
	"bytes"
	"fmt"
	"strconv"

	"gopkg.in/yaml.v3"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/paths"
)

// newLocalConfigDoc 在 config.local.yaml 不存在时造一份只含 theme 键的文档（可带一行 YAML 注释）。
func newLocalConfigDoc(themeValue *contract.Value) *yaml.Node {
	root := &yaml.Node{
		Kind:        yaml.MappingNode,
		Tag:         "!!map",
		HeadComment: "config/config.local.yaml — 本机覆盖写（已被 .gitignore 忽略）；SaveTheme 只改 theme 键，其余覆盖与 secrets 保留",
	}
	root.Content = []*yaml.Node{
		{Kind: yaml.ScalarNode, Tag: "!!str", Value: "theme"},
		valueToYAMLNode(themeValue),
	}
	return &yaml.Node{Kind: yaml.DocumentNode, Content: []*yaml.Node{root}}
}

// ensureYAMLDocumentMapping 把空文档（空文件 / 仅注释）收成空映射根；非映射根拒绝。
func ensureYAMLDocumentMapping(doc *yaml.Node) error {
	if doc == nil {
		return fmt.Errorf("yaml: 文档为空")
	}
	if len(doc.Content) == 0 {
		root := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		doc.Kind = yaml.DocumentNode
		doc.Content = []*yaml.Node{root}
		return nil
	}
	root := doc.Content[0]
	if root.Kind == yaml.ScalarNode && root.Tag == "!!null" && root.Value == "" {
		root.Kind = yaml.MappingNode
		root.Tag = "!!map"
		root.Value = ""
		root.Content = nil
		return nil
	}
	if root.Kind != yaml.MappingNode {
		return fmt.Errorf("yaml: 根必须是映射")
	}
	return nil
}

// setYAMLTheme 只改/追加根映射的 theme 键：保留其它键与键序，并尽量保留 theme 原节点的注释。
func setYAMLTheme(doc *yaml.Node, themeValue *contract.Value) error {
	if doc == nil || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return fmt.Errorf("yaml: 根必须是映射")
	}
	root := doc.Content[0]
	next := valueToYAMLNode(themeValue)
	for i := 0; i+1 < len(root.Content); i += 2 {
		keyNode := root.Content[i]
		if keyNode.Kind == yaml.ScalarNode && keyNode.Value == "theme" {
			old := root.Content[i+1]
			next.HeadComment = old.HeadComment
			next.LineComment = old.LineComment
			next.FootComment = old.FootComment
			root.Content[i+1] = next
			return nil
		}
	}
	keyNode := &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "theme"}
	root.Content = append(root.Content, keyNode, next)
	return nil
}

// literalStringNode 是 YAML 字面块标量（`|`）：filter.rules 恒以换行收尾，编成块更可读。
func literalStringNode(text string) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: text, Style: yaml.LiteralStyle}
}

// newLocalConfigDocForFilter 在 config.local.yaml 不存在时造一份只含 filter.rules 的文档。
func newLocalConfigDocForFilter(rules string) *yaml.Node {
	root := &yaml.Node{
		Kind:        yaml.MappingNode,
		Tag:         "!!map",
		HeadComment: "config/config.local.yaml — 本机覆盖写（已被 .gitignore 忽略）；filter.append 只改 filter.rules 键，其余覆盖与 secrets 保留",
	}
	filterMap := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map", Content: []*yaml.Node{
		{Kind: yaml.ScalarNode, Tag: "!!str", Value: "rules"},
		literalStringNode(rules),
	}}
	root.Content = []*yaml.Node{
		{Kind: yaml.ScalarNode, Tag: "!!str", Value: "filter"},
		filterMap,
	}
	return &yaml.Node{Kind: yaml.DocumentNode, Content: []*yaml.Node{root}}
}

// setYAMLFilterRules 只改/追加根映射的 filter.rules：保留其它键、secrets 与尽量多的注释。
func setYAMLFilterRules(doc *yaml.Node, rules string) error {
	if doc == nil || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return fmt.Errorf("yaml: 根必须是映射")
	}
	root := doc.Content[0]
	next := literalStringNode(rules)
	var filterMap *yaml.Node
	for i := 0; i+1 < len(root.Content); i += 2 {
		keyNode := root.Content[i]
		if keyNode.Kind == yaml.ScalarNode && keyNode.Value == "filter" {
			filterMap = root.Content[i+1]
			break
		}
	}
	if filterMap == nil {
		filterMap = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		root.Content = append(root.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "filter"}, filterMap)
	} else if filterMap.Kind != yaml.MappingNode {
		return fmt.Errorf("yaml: filter 必须是映射")
	}
	for i := 0; i+1 < len(filterMap.Content); i += 2 {
		keyNode := filterMap.Content[i]
		if keyNode.Kind == yaml.ScalarNode && keyNode.Value == "rules" {
			old := filterMap.Content[i+1]
			next.HeadComment = old.HeadComment
			next.LineComment = old.LineComment
			next.FootComment = old.FootComment
			filterMap.Content[i+1] = next
			return nil
		}
	}
	filterMap.Content = append(filterMap.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "rules"}, next)
	return nil
}

// newLocalConfigDocForStorage 在 config.local.yaml 不存在时造一份只含 persist.enabled 的文档。
func newLocalConfigDocForStorage(enabled bool) *yaml.Node {
	root := &yaml.Node{
		Kind:        yaml.MappingNode,
		Tag:         "!!map",
		HeadComment: "config/config.local.yaml — 本机覆盖写（已被 .gitignore 忽略）；storage.save 只改 persist.enabled 键，其余覆盖与 secrets 保留",
	}
	persistMap := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map", Content: []*yaml.Node{
		{Kind: yaml.ScalarNode, Tag: "!!str", Value: "enabled"},
		boolYAMLNode(enabled),
	}}
	root.Content = []*yaml.Node{
		{Kind: yaml.ScalarNode, Tag: "!!str", Value: "persist"},
		persistMap,
	}
	return &yaml.Node{Kind: yaml.DocumentNode, Content: []*yaml.Node{root}}
}

func boolYAMLNode(value bool) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: strconv.FormatBool(value)}
}

// setYAMLStorageEnabled 只改/追加根映射的 persist.enabled：保留其它键、secrets、键序与尽量多的注释。
func setYAMLStorageEnabled(doc *yaml.Node, enabled bool) error {
	if doc == nil || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return fmt.Errorf("yaml: 根必须是映射")
	}
	root := doc.Content[0]
	next := boolYAMLNode(enabled)
	var persistMap *yaml.Node
	for i := 0; i+1 < len(root.Content); i += 2 {
		keyNode := root.Content[i]
		if keyNode.Kind == yaml.ScalarNode && keyNode.Value == "persist" {
			persistMap = root.Content[i+1]
			break
		}
	}
	if persistMap == nil {
		persistMap = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		root.Content = append(root.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "persist"}, persistMap)
	} else if persistMap.Kind != yaml.MappingNode {
		return fmt.Errorf("yaml: persist 必须是映射")
	}
	for i := 0; i+1 < len(persistMap.Content); i += 2 {
		keyNode := persistMap.Content[i]
		if keyNode.Kind == yaml.ScalarNode && keyNode.Value == "enabled" {
			old := persistMap.Content[i+1]
			next.HeadComment = old.HeadComment
			next.LineComment = old.LineComment
			next.FootComment = old.FootComment
			persistMap.Content[i+1] = next
			return nil
		}
	}
	persistMap.Content = append(persistMap.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "enabled"}, next)
	return nil
}

/* ---------------- 泛化的点分路径手术（DEC-92 §5，config.save 用） ----------------
 *
 * 与上面三条 setYAML* 并排、但不合并实现：那三条各自锁着一处已锁形制（theme 的字面块标量、
 * filter.rules 的换行收尾、persist.enabled 的布尔形制），改成内部复用泛化助手要靠逐字节对账
 * 才敢说等价，收益只是少几行、代价是三形制的回归面。泛化助手只服务 config.save 的新面。
 *
 * 共同的纪律：只动被点名的那一格；其余键、键序、注释原样保留。
 */

// setYAMLPath 沿点分路径逐段下钻并写叶子：缺失的中间映射按访问序新建在父映射尾部，
// 覆盖已有叶子时把旧节点的 head / line / foot 注释搬到新节点上（与 setYAMLTheme 同口径）。
//
// 中间段落在「有内容的非映射节点」上时报错而不是就地替换——`audio: 一句话` 这种手写形制里
// 没有可改的子键，静默升级会把那句话吞掉。空值（`audio:`，YAML 的 null）不含数据，
// 按空映射处理。
func setYAMLPath(doc *yaml.Node, path []string, value *yaml.Node) error {
	if len(path) == 0 {
		return fmt.Errorf("yaml: 路径为空")
	}
	if value == nil {
		return fmt.Errorf("yaml: 值节点为空")
	}
	if err := ensureYAMLDocumentMapping(doc); err != nil {
		return err
	}
	parent := doc.Content[0]
	for _, seg := range path[:len(path)-1] {
		child := yamlMappingValue(parent, seg)
		if child == nil {
			child = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
			parent.Content = append(parent.Content,
				&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: seg}, child)
		} else if child.Kind == yaml.MappingNode {
			// 正形制，直接下钻
		} else if child.Kind == yaml.ScalarNode && child.Tag == "!!null" {
			// 空值占位（`audio:`）不含数据：升级成空映射，注释位留着
			*child = yaml.Node{Kind: yaml.MappingNode, Tag: "!!map",
				HeadComment: child.HeadComment, LineComment: child.LineComment}
		} else {
			return fmt.Errorf("yaml: %s 不是映射", seg)
		}
		parent = child
	}
	leaf := path[len(path)-1]
	for i := 0; i+1 < len(parent.Content); i += 2 {
		keyNode := parent.Content[i]
		if keyNode.Kind != yaml.ScalarNode || keyNode.Value != leaf {
			continue
		}
		old := parent.Content[i+1]
		value.HeadComment = old.HeadComment
		value.LineComment = old.LineComment
		value.FootComment = old.FootComment
		parent.Content[i+1] = value
		return nil
	}
	parent.Content = append(parent.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: leaf}, value)
	return nil
}

// deleteYAMLPath 删掉点分路径指向的那一格，返回**是否真删了东西**（false = 盘上没有这一格，
// 调用方据此标 absent 而不是谎报「已还原」）。叶子删掉后父映射若变空则一并删，逐级上卷。
//
// 注释与键序：行注释挂在它下面那个键节点的 HeadComment 上，因此删一格只会带走**属于它自己**
// 的注释，相邻键的注释与相对键序都不动（DEC-92 §5 的「保留相邻键的注释与键序」）。
func deleteYAMLPath(doc *yaml.Node, path []string) (bool, error) {
	if len(path) == 0 {
		return false, fmt.Errorf("yaml: 路径为空")
	}
	if doc == nil || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return false, fmt.Errorf("yaml: 根必须是映射")
	}
	// chain 记下的就是「被删叶子所在的那些层映射」：自下而上卷时，某层空了就把它自己在父里
	// 的那一格也摘掉。走到第一层非空即可停——更上层不可能同时变空。
	chain := []*yaml.Node{}
	current := doc.Content[0]
	for _, seg := range path[:len(path)-1] {
		at := yamlPairIndex(current, seg)
		if at < 0 {
			return false, nil // 中间段本就不在盘上：这条路径不存在，什么都不动
		}
		next := current.Content[at+1]
		if next.Kind != yaml.MappingNode {
			return false, nil // 中间段是标量/序列：走不下去，也不许把它改成映射再删
		}
		chain = append(chain, current)
		current = next
	}
	at := yamlPairIndex(current, path[len(path)-1])
	if at < 0 {
		return false, nil
	}
	removeYAMLPair(current, at)
	for len(current.Content) == 0 && len(chain) > 0 {
		parent := chain[len(chain)-1]
		chain = chain[:len(chain)-1]
		removeYAMLPair(parent, yamlValueIndex(parent, current))
		current = parent
	}
	return true, nil
}

// yamlPairIndex 取映射里某键的**键节点**下标（值在 +1），没有则 -1。
func yamlPairIndex(mapping *yaml.Node, key string) int {
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		if mapping.Content[i].Kind == yaml.ScalarNode && mapping.Content[i].Value == key {
			return i
		}
	}
	return -1
}

// yamlMappingValue 取映射里某键的值节点，没有则 nil。
func yamlMappingValue(mapping *yaml.Node, key string) *yaml.Node {
	at := yamlPairIndex(mapping, key)
	if at < 0 {
		return nil
	}
	return mapping.Content[at+1]
}

// yamlValueIndex 反查「某个映射节点作为值挂在父里的下标」，找不到给 -1。
// 上卷时用的是节点身份而不是键名：同一层里不会有两个同值节点，但键名要额外带在链上，
// 用身份反查让链只是一串指针、少一份可能记错的元数据。
func yamlValueIndex(parent *yaml.Node, value *yaml.Node) int {
	for i := 1; i < len(parent.Content); i += 2 {
		if parent.Content[i] == value {
			return i - 1
		}
	}
	return -1
}

// removeYAMLPair 摘掉一对键值节点。at 越界时不动任何东西（调用方已经过 yamlPairIndex）。
func removeYAMLPair(mapping *yaml.Node, at int) {
	if at < 0 || at+1 >= len(mapping.Content) {
		return
	}
	mapping.Content = append(mapping.Content[:at], mapping.Content[at+2:]...)
}

func valueToYAMLNode(v *contract.Value) *yaml.Node {
	if v == nil {
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!null", Value: "null"}
	}
	switch v.Kind {
	case contract.KindNull:
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!null", Value: "null"}
	case contract.KindBool:
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: strconv.FormatBool(v.Bool)}
	case contract.KindNumber:
		return paths.NumberNode(v)
	case contract.KindString:
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: v.Str}
	case contract.KindArray:
		seq := &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
		for _, item := range v.Arr {
			seq.Content = append(seq.Content, valueToYAMLNode(item))
		}
		return seq
	case contract.KindObject:
		mapping := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		if v.Obj != nil {
			for _, key := range v.Obj.Keys() {
				mapping.Content = append(mapping.Content,
					&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
					valueToYAMLNode(v.Obj.Get(key)),
				)
			}
		}
		return mapping
	default:
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!null", Value: "null"}
	}
}

func encodeYAMLDoc(doc *yaml.Node) ([]byte, error) {
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(doc); err != nil {
		return nil, err
	}
	if err := enc.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

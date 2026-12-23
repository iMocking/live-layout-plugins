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

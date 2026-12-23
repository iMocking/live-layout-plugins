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

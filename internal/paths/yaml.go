// YAML → contract.Value 的严格转换（DEC-84）。
//
// Go 侧的配置与密钥合住 config/config.local.yaml，只认 YAML。这里用 yaml.v3 的 Node API
// 而不是直接 Unmarshal 到 map：保住盘上键序（线上对象顺序是契约），并把 JSON 语义表达不了的
// 形制（重复键、非字符串键、多文档、非有限数、循环别名）在装载时判为 invalid-yaml。
package paths

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"

	"gopkg.in/yaml.v3"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// ParseYAML 解析单份 YAML 文档为契约值（只认 null / bool / int / float / string / seq / map）。
func ParseYAML(data []byte) (*contract.Value, error) {
	_, value, err := ParseYAMLNode(data)
	return value, err
}

// ParseYAMLNode 同时返回原始 Node 树（SaveTheme 保留注释与键序时改它）与契约值。
// 空文件（含仅注释）视为 null；多文档直接拒绝。
func ParseYAMLNode(data []byte) (*yaml.Node, *contract.Value, error) {
	dec := yaml.NewDecoder(bytes.NewReader(data))
	var doc yaml.Node
	if err := dec.Decode(&doc); err != nil {
		if errors.Is(err, io.EOF) {
			return &doc, contract.Null(), nil
		}
		return nil, nil, err
	}
	var extra yaml.Node
	if err := dec.Decode(&extra); err == nil {
		return nil, nil, fmt.Errorf("yaml: 不支持多文档")
	} else if !errors.Is(err, io.EOF) {
		return nil, nil, err
	}
	if len(doc.Content) == 0 {
		return &doc, contract.Null(), nil
	}
	value, err := yamlNodeToValue(doc.Content[0], map[*yaml.Node]bool{})
	if err != nil {
		return nil, nil, err
	}
	return &doc, value, nil
}

// YAMLNodeValue 把已改好的 Node 树重新转成契约值（SaveTheme 合并前做严格复核）。
func YAMLNodeValue(node *yaml.Node) (*contract.Value, error) {
	if node == nil || len(node.Content) == 0 {
		return contract.Null(), nil
	}
	root := node
	if node.Kind == yaml.DocumentNode {
		root = node.Content[0]
	}
	return yamlNodeToValue(root, map[*yaml.Node]bool{})
}

func yamlNodeToValue(n *yaml.Node, active map[*yaml.Node]bool) (*contract.Value, error) {
	if n == nil {
		return nil, fmt.Errorf("yaml: 空节点")
	}
	if active[n] {
		return nil, fmt.Errorf("yaml: 循环别名")
	}
	active[n] = true
	defer delete(active, n)

	switch n.Kind {
	case yaml.DocumentNode:
		if len(n.Content) == 0 {
			return contract.Null(), nil
		}
		return yamlNodeToValue(n.Content[0], active)
	case yaml.AliasNode:
		if n.Alias == nil {
			return nil, fmt.Errorf("yaml: 断开的别名")
		}
		return yamlNodeToValue(n.Alias, active)
	case yaml.MappingNode:
		obj := contract.NewObject()
		if len(n.Content)%2 != 0 {
			return nil, fmt.Errorf("yaml: 映射节点不成对")
		}
		for i := 0; i < len(n.Content); i += 2 {
			keyValue, err := yamlNodeToValue(n.Content[i], active)
			if err != nil {
				return nil, err
			}
			if keyValue.Kind != contract.KindString {
				return nil, fmt.Errorf("yaml: 映射键必须是字符串")
			}
			key := keyValue.Str
			if obj.Has(key) {
				return nil, fmt.Errorf("yaml: 重复键 %q", key)
			}
			value, err := yamlNodeToValue(n.Content[i+1], active)
			if err != nil {
				return nil, err
			}
			obj.Set(key, value)
		}
		return contract.ObjectValue(obj), nil
	case yaml.SequenceNode:
		items := make([]*contract.Value, 0, len(n.Content))
		for _, child := range n.Content {
			value, err := yamlNodeToValue(child, active)
			if err != nil {
				return nil, err
			}
			items = append(items, value)
		}
		return contract.Array(items...), nil
	case yaml.ScalarNode:
		switch n.Tag {
		case "!!null":
			return contract.Null(), nil
		case "!!bool":
			var b bool
			if err := n.Decode(&b); err != nil {
				return nil, err
			}
			return contract.Bool(b), nil
		case "!!int":
			var raw any
			if err := n.Decode(&raw); err != nil {
				return nil, err
			}
			var num float64
			switch v := raw.(type) {
			case int:
				num = float64(v)
			case int64:
				num = float64(v)
			case uint64:
				num = float64(v)
			default:
				return nil, fmt.Errorf("yaml: 无法解析整数 %q", n.Value)
			}
			return contract.Num(num), nil
		case "!!float":
			var f float64
			if err := n.Decode(&f); err != nil {
				return nil, err
			}
			if math.IsNaN(f) || math.IsInf(f, 0) {
				return nil, fmt.Errorf("yaml: 不支持非有限数")
			}
			return contract.Num(f), nil
		case "!!str":
			return contract.Str(n.Value), nil
		default:
			return nil, fmt.Errorf("yaml: 不支持的标量标签 %q", n.Tag)
		}
	default:
		return nil, fmt.Errorf("yaml: 不支持的节点类型 %d", n.Kind)
	}
}

// NumberNode 把契约数值落成 yaml.Node（整数形制保留 int 标签，浮点保留 float 标签）。
func NumberNode(v *contract.Value) *yaml.Node {
	if v.IsFiniteNumber() && v.Num == math.Trunc(v.Num) && math.Abs(v.Num) < 1e15 {
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!int", Value: strconv.FormatInt(int64(v.Num), 10)}
	}
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!float", Value: strconv.FormatFloat(v.Num, 'g', -1, 64)}
}

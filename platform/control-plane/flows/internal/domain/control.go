package domain

import (
	"fmt"
	"github.com/lumo-harness/platform/connector-gateway/contract"
	"regexp"
	"strings"
)

var nodeIdentifier = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)

func validateControlNode(n FlowNode) error {
	if !nodeIdentifier.MatchString(n.ID) || strings.Contains(n.ID, "::") || len(n.Operator) > 128 || n.TimeoutMS < 0 || n.TimeoutMS > 300000 || len(n.InputMapping) > 64 {
		return fmt.Errorf("节点 %s 配置超限", n.ID)
	}
	if n.Operator == "subflow" && (n.TimeoutMS != 0 || n.Retry != nil) {
		return fmt.Errorf("subflow timeout and retry must be configured on its child nodes")
	}
	if n.Retry != nil && (n.Retry.MaxAttempts < 1 || n.Retry.MaxAttempts > 5) {
		return fmt.Errorf("节点 %s 重试次数必须在 1..5", n.ID)
	}
	for name, b := range n.InputMapping {
		if !nodeIdentifier.MatchString(name) || b.Source == "" || len(b.Path) > 1024 || b.Path != "" && !strings.HasPrefix(b.Path, "/") {
			return fmt.Errorf("节点 %s 输入映射无效", n.ID)
		}
	}
	for _, schema := range [][]byte{n.InputSchema, n.OutputSchema} {
		if len(schema) > 0 {
			if err := contract.Check(schema); err != nil {
				return fmt.Errorf("节点 %s 输入输出合同: %w", n.ID, err)
			}
		}
	}
	if n.Operator == "human.approval" || n.Operator == "human.input" {
		title, _ := n.Config["title"].(string)
		if strings.TrimSpace(title) == "" || len(title) > 512 {
			return fmt.Errorf("人工节点必须有标题")
		}
		users, ok := n.Config["approverUsers"].([]any)
		if !ok || len(users) == 0 || len(users) > 50 {
			return fmt.Errorf("人工节点必须冻结审批人")
		}
		seen := map[string]bool{}
		for _, v := range users {
			u, ok := v.(string)
			if !ok || !nodeIdentifier.MatchString(u) || seen[u] {
				return fmt.Errorf("审批人无效或重复")
			}
			seen[u] = true
		}
	}
	if n.Operator == "condition" {
		path, ok := n.Config["path"].(string)
		if !ok || len(path) > 1024 || path != "" && !strings.HasPrefix(path, "/") {
			return fmt.Errorf("condition 必须配置 JSON pointer path")
		}
		if _, ok := n.Config["equals"]; !ok {
			return fmt.Errorf("condition 必须配置 equals")
		}
	}
	return nil
}
func ancestor(from, to string, adj map[string][]string, seen map[string]bool) bool {
	if seen[from] {
		return false
	}
	seen[from] = true
	for _, next := range adj[from] {
		if next == to || ancestor(next, to, adj, seen) {
			return true
		}
	}
	return false
}

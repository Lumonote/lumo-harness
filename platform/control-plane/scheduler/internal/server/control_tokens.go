package server

import (
	"encoding/json"
	"errors"
	"strings"
)

// SetControlTokens 在开始接收请求前配置 {"realm":{"node_id":"token"}}。
// 启用后缺项直接拒绝，不能回退到权限更大的共享令牌。
func (s *Server) SetControlTokens(raw string) error {
	var tokens map[string]map[string]string
	invalid := errors.New("expected a nonempty realm to node token map")
	if json.Unmarshal([]byte(raw), &tokens) != nil || len(tokens) == 0 {
		return invalid
	}
	for realm, nodes := range tokens {
		if strings.TrimSpace(realm) == "" || len(nodes) == 0 {
			return invalid
		}
		for node, token := range nodes {
			if strings.TrimSpace(node) == "" || token == "" || strings.TrimSpace(token) != token || strings.ContainsAny(token, "\r\n") {
				return invalid
			}
		}
	}
	s.nodeTokens = tokens
	return nil
}

package server

import (
	"encoding/json"
	"fmt"
	"github.com/lumo-harness/platform/governance/internal/store"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

func applySCIMPatch(w http.ResponseWriter, r *http.Request, kind string, input *store.DirectoryResource) bool {
	var patch struct {
		Schemas    []string `json:"schemas"`
		Operations []struct {
			Op    string          `json:"op"`
			Path  string          `json:"path"`
			Value json.RawMessage `json:"value"`
		} `json:"Operations"`
	}
	if !decodeSCIM(w, r, &patch) {
		return false
	}
	if !slices.Contains(patch.Schemas, "urn:ietf:params:scim:api:messages:2.0:PatchOp") || len(patch.Operations) == 0 || len(patch.Operations) > 100 {
		scimError(w, 400, "invalidSyntax", "Invalid PATCH document")
		return false
	}
	expanded := patch.Operations[:0:0]
	for _, op := range patch.Operations {
		if op.Path != "" {
			expanded = append(expanded, op)
			continue
		}
		if strings.EqualFold(op.Op, "remove") {
			scimError(w, 400, "noTarget", "Remove requires a path")
			return false
		}
		var attributes map[string]json.RawMessage
		if json.Unmarshal(op.Value, &attributes) != nil || len(attributes) == 0 {
			scimError(w, 400, "invalidValue", "Expected attribute object")
			return false
		}
		for path, value := range attributes {
			if path == "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User" {
				var extension map[string]json.RawMessage
				if json.Unmarshal(value, &extension) != nil || len(extension) != 1 || extension["department"] == nil {
					scimError(w, 400, "invalidValue", "Unsupported enterprise attributes")
					return false
				}
				path += ":department"
				value = extension["department"]
			}
			item := op
			item.Path = path
			item.Value = value
			expanded = append(expanded, item)
		}
	}
	for _, op := range expanded {
		action := strings.ToLower(op.Op)
		if action != "add" && action != "replace" && action != "remove" {
			scimError(w, 400, "invalidSyntax", "Invalid PATCH operation")
			return false
		}
		var err error
		if action != "remove" && (len(op.Value) == 0 || string(op.Value) == "null") {
			scimError(w, 400, "invalidValue", "Value is required")
			return false
		}
		switch op.Path {
		case "displayName":
			if action == "remove" {
				err = fmt.Errorf("required")
			} else {
				err = json.Unmarshal(op.Value, &input.DisplayName)
			}
		case "userName":
			if kind != "Users" || action == "remove" {
				err = fmt.Errorf("invalid")
			} else {
				err = json.Unmarshal(op.Value, &input.UserName)
			}
		case "active":
			if kind != "Users" || action == "remove" {
				err = fmt.Errorf("invalid")
			} else {
				var value bool
				err = json.Unmarshal(op.Value, &value)
				input.Active = &value
			}
		case "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department":
			if kind != "Users" {
				err = fmt.Errorf("invalid")
			} else {
				input.Enterprise = &store.DirectoryEnterprise{}
				if action != "remove" {
					err = json.Unmarshal(op.Value, &input.Enterprise.Department)
				}
			}
		case "members":
			if kind != "Groups" {
				err = fmt.Errorf("invalid")
			} else if action == "remove" {
				input.Members = nil
			} else {
				var members []store.DirectoryMember
				err = json.Unmarshal(op.Value, &members)
				if action == "replace" {
					input.Members = members
				} else {
					for _, member := range members {
						if !slices.Contains(input.Members, member) {
							input.Members = append(input.Members, member)
						}
					}
				}
			}
		default:
			if kind == "Groups" && action == "remove" && strings.HasPrefix(op.Path, "members[value eq ") && strings.HasSuffix(op.Path, "]") {
				var id string
				id, err = strconv.Unquote(strings.TrimSuffix(strings.TrimPrefix(op.Path, "members[value eq "), "]"))
				if err == nil {
					input.Members = slices.DeleteFunc(input.Members, func(m store.DirectoryMember) bool { return m.Value == id })
				}
			} else {
				err = fmt.Errorf("unsupported")
			}
		}
		if err != nil {
			scimError(w, 400, "invalidPath", "Unsupported or invalid PATCH value")
			return false
		}
	}
	return true
}

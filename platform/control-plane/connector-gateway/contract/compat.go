package contract

import (
	"bytes"
	"encoding/json"
	"sort"
)

// Accepts reports whether every value allowed by old is provably accepted by
// next. False is conservative: unsupported proofs require explicit review.
func Accepts(nextRaw, oldRaw json.RawMessage) bool {
	next, err := parse(nextRaw)
	if err != nil {
		return false
	}
	old, err := parse(oldRaw)
	if err != nil {
		return false
	}
	return accepts(next, old)
}
func accepts(next, old Schema) bool {
	if next.Type != old.Type && !(next.Type == "number" && old.Type == "integer") {
		return false
	}
	if next.Enum != nil {
		if old.Enum == nil {
			return false
		}
		for _, v := range old.Enum {
			found := false
			a, _ := Canonical(v)
			for _, n := range next.Enum {
				b, _ := Canonical(n)
				if bytes.Equal(a, b) {
					found = true
					break
				}
			}
			if !found {
				return false
			}
		}
	}
	for _, p := range [][2]*int{{next.MinLength, old.MinLength}, {next.MinItems, old.MinItems}} {
		if p[0] != nil && (p[1] == nil && *p[0] > 0 || p[1] != nil && *p[0] > *p[1]) {
			return false
		}
	}
	for _, p := range [][2]*int{{next.MaxLength, old.MaxLength}, {next.MaxItems, old.MaxItems}} {
		if p[0] != nil && (p[1] == nil || *p[0] < *p[1]) {
			return false
		}
	}
	// Numeric bounds are canonicalized, but we deliberately require equality
	// when bounds change rather than claim a potentially unsafe proof.
	for _, p := range [][2]*json.Number{{next.Minimum, old.Minimum}, {next.Maximum, old.Maximum}} {
		if p[0] != nil && (p[1] == nil || *p[0] != *p[1]) {
			return false
		}
	}
	if next.Type == "array" && !accepts(*next.Items, *old.Items) {
		return false
	}
	if next.Type == "object" {
		required := map[string]bool{}
		for _, key := range old.Required {
			required[key] = true
		}
		for _, key := range next.Required {
			if !required[key] {
				return false
			}
		}
		oldOpen := old.AdditionalProperties == nil || *old.AdditionalProperties
		nextOpen := next.AdditionalProperties == nil || *next.AdditionalProperties
		if oldOpen && !nextOpen {
			return false
		}
		for key, child := range old.Properties {
			if newChild, ok := next.Properties[key]; ok {
				if !accepts(newChild, child) {
					return false
				}
			} else if !nextOpen {
				return false
			}
		}
		if oldOpen {
			for key := range next.Properties {
				if _, ok := old.Properties[key]; !ok {
					return false
				}
			}
		}
	}
	return true
}

type Operation struct {
	InputSchema  json.RawMessage            `json:"inputSchema"`
	OutputSchema json.RawMessage            `json:"outputSchema"`
	Scopes       []string                   `json:"scopes"`
	Effect       string                     `json:"effect"`
	Retry        string                     `json:"retry"`
	Compensates  string                     `json:"compensates,omitempty"`
	ResultQuery  string                     `json:"resultQuery,omitempty"`
	Errors       map[string]json.RawMessage `json:"errors,omitempty"`
}

func Compare(old, next map[string]Operation) []string {
	issues := []string{}
	for name, before := range old {
		after, ok := next[name]
		if !ok {
			issues = append(issues, name+": operation removed")
			continue
		}
		if !Accepts(after.InputSchema, before.InputSchema) {
			issues = append(issues, name+": input compatibility not proven")
		}
		if !Accepts(before.OutputSchema, after.OutputSchema) {
			issues = append(issues, name+": output compatibility not proven")
		}
		if before.Effect != after.Effect || before.Retry != after.Retry || before.Compensates != after.Compensates || before.ResultQuery != after.ResultQuery {
			issues = append(issues, name+": effect/retry/recovery semantics changed")
		}
		scopes := map[string]bool{}
		for _, s := range before.Scopes {
			scopes[s] = true
		}
		for _, s := range after.Scopes {
			if !scopes[s] {
				issues = append(issues, name+": added required scope "+s)
			}
		}
		for code, schema := range after.Errors {
			prior, ok := before.Errors[code]
			if !ok || !Accepts(prior, schema) {
				issues = append(issues, name+": error contract changed: "+code)
			}
		}
	}
	sort.Strings(issues)
	return issues
}

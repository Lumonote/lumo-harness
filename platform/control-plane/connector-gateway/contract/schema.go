// Package contract implements the bounded lumo.io/v1 JSON Schema subset.
// Unsupported keywords fail registration; no remote references or executable patterns.
package contract

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"strconv"
	"strings"
	"unicode/utf8"
)

type Schema struct {
	Type                 string            `json:"type"`
	Properties           map[string]Schema `json:"properties,omitempty"`
	Required             []string          `json:"required,omitempty"`
	AdditionalProperties *bool             `json:"additionalProperties,omitempty"`
	Items                *Schema           `json:"items,omitempty"`
	Enum                 []json.RawMessage `json:"enum,omitempty"`
	MinLength            *int              `json:"minLength,omitempty"`
	MaxLength            *int              `json:"maxLength,omitempty"`
	MinItems             *int              `json:"minItems,omitempty"`
	MaxItems             *int              `json:"maxItems,omitempty"`
	Minimum              *json.Number      `json:"minimum,omitempty"`
	Maximum              *json.Number      `json:"maximum,omitempty"`
}

// encoding/json permits a quoted string for json.Number and null for optional
// scalar fields. Neither is a numeric bound in the supported schema language.
func (s *Schema) UnmarshalJSON(raw []byte) error {
	type plain Schema
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return err
	}
	if fields == nil {
		return fmt.Errorf("contract schema must be an object")
	}
	for key, value := range fields {
		if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return fmt.Errorf("contract keyword %s cannot be null", key)
		}
		if key == "minimum" || key == "maximum" {
			var number any
			d := json.NewDecoder(bytes.NewReader(value))
			d.UseNumber()
			if err := d.Decode(&number); err != nil {
				return err
			}
			if _, ok := number.(json.Number); !ok {
				return fmt.Errorf("contract keyword %s must be a number", key)
			}
		}
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	var value plain
	if err := d.Decode(&value); err != nil {
		return err
	}
	*s = Schema(value)
	return nil
}

func parse(raw json.RawMessage) (Schema, error) {
	var s Schema
	if len(raw) > 64<<10 {
		return s, fmt.Errorf("contract exceeds 64 KiB")
	}
	_, err := Canonical(raw)
	if err != nil {
		return s, err
	}
	// Canonical numbers use scientific notation. Preserve the original numeric
	// tokens for integer-valued schema keywords while still rejecting duplicates.
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err = d.Decode(&s); err != nil {
		return s, err
	}
	nodes := 0
	return s, check(s, 0, &nodes)
}

func Check(raw json.RawMessage) error {
	if len(raw) == 0 {
		return nil
	}
	_, err := parse(raw)
	return err
}

func check(s Schema, depth int, nodes *int) error {
	*nodes++
	if depth > 16 || *nodes > 512 {
		return fmt.Errorf("contract complexity exceeded")
	}
	switch s.Type {
	case "object", "array", "string", "number", "integer", "boolean", "null":
	default:
		return fmt.Errorf("unsupported contract type %q", s.Type)
	}
	if s.Type != "object" && (s.Properties != nil || s.Required != nil || s.AdditionalProperties != nil) {
		return fmt.Errorf("object keywords on non-object")
	}
	if (s.Type == "array") != (s.Items != nil) {
		return fmt.Errorf("array requires items; other types forbid items")
	}
	if s.Type != "string" && (s.MinLength != nil || s.MaxLength != nil) {
		return fmt.Errorf("string bounds on non-string")
	}
	if s.Type != "array" && (s.MinItems != nil || s.MaxItems != nil) {
		return fmt.Errorf("array bounds on non-array")
	}
	if s.Type != "number" && s.Type != "integer" && (s.Minimum != nil || s.Maximum != nil) {
		return fmt.Errorf("number bounds on non-number")
	}
	for _, pair := range [][2]*int{{s.MinLength, s.MaxLength}, {s.MinItems, s.MaxItems}} {
		for _, v := range pair {
			if v != nil && (*v < 0 || *v > 4<<20) {
				return fmt.Errorf("invalid contract bounds")
			}
		}
		if pair[0] != nil && pair[1] != nil && *pair[0] > *pair[1] {
			return fmt.Errorf("inverted contract bounds")
		}
	}
	if s.Minimum != nil && s.Maximum != nil {
		a, _ := new(big.Rat).SetString(string(*s.Minimum))
		b, _ := new(big.Rat).SetString(string(*s.Maximum))
		if a == nil || b == nil || a.Cmp(b) > 0 {
			return fmt.Errorf("invalid number bounds")
		}
	}
	seen := map[string]bool{}
	for _, key := range s.Required {
		if _, ok := s.Properties[key]; !ok || seen[key] {
			return fmt.Errorf("required property must be declared once")
		}
		seen[key] = true
	}
	for _, child := range s.Properties {
		if err := check(child, depth+1, nodes); err != nil {
			return err
		}
	}
	if s.Items != nil {
		if err := check(*s.Items, depth+1, nodes); err != nil {
			return err
		}
	}
	if s.Enum != nil && (len(s.Enum) == 0 || len(s.Enum) > 128) {
		return fmt.Errorf("enum must contain 1-128 values")
	}
	enumSeen := map[string]bool{}
	for _, value := range s.Enum {
		canonical, err := Canonical(value)
		if err != nil {
			return err
		}
		if enumSeen[string(canonical)] {
			return fmt.Errorf("duplicate enum value")
		}
		enumSeen[string(canonical)] = true
		var decoded any
		d := json.NewDecoder(bytes.NewReader(canonical))
		d.UseNumber()
		if err = d.Decode(&decoded); err != nil {
			return err
		}
		withoutEnum := s
		withoutEnum.Enum = nil
		if err = validate(withoutEnum, decoded, "enum"); err != nil {
			return err
		}
	}
	return nil
}

func Validate(schema, raw json.RawMessage) error {
	if len(schema) == 0 {
		return nil
	}
	s, err := parse(schema)
	if err != nil {
		return err
	}
	if len(raw) == 0 {
		raw = json.RawMessage(`null`)
	}
	canonical, err := Canonical(raw)
	if err != nil {
		return err
	}
	var v any
	d := json.NewDecoder(bytes.NewReader(canonical))
	d.UseNumber()
	if err = d.Decode(&v); err != nil {
		return err
	}
	return validate(s, v, "$")
}

func validate(s Schema, v any, path string) error {
	fail := func() error { return fmt.Errorf("%s violates %s contract", path, s.Type) }
	if s.Enum != nil {
		raw, _ := json.Marshal(v)
		matched := false
		for _, e := range s.Enum {
			c, _ := Canonical(e)
			if bytes.Equal(c, raw) {
				matched = true
				break
			}
		}
		if !matched {
			return fail()
		}
	}
	switch s.Type {
	case "object":
		object, ok := v.(map[string]any)
		if !ok {
			return fail()
		}
		for _, k := range s.Required {
			if _, ok := object[k]; !ok {
				return fail()
			}
		}
		for k, value := range object {
			child, ok := s.Properties[k]
			if !ok {
				if s.AdditionalProperties != nil && !*s.AdditionalProperties {
					return fail()
				}
				continue
			}
			if err := validate(child, value, path+"."+k); err != nil {
				return err
			}
		}
	case "array":
		values, ok := v.([]any)
		if !ok {
			return fail()
		}
		if s.MinItems != nil && len(values) < *s.MinItems || s.MaxItems != nil && len(values) > *s.MaxItems {
			return fail()
		}
		for _, value := range values {
			if err := validate(*s.Items, value, path+"[]"); err != nil {
				return err
			}
		}
	case "string":
		value, ok := v.(string)
		if !ok {
			return fail()
		}
		size := utf8.RuneCountInString(value)
		if s.MinLength != nil && size < *s.MinLength || s.MaxLength != nil && size > *s.MaxLength {
			return fail()
		}
	case "boolean":
		if _, ok := v.(bool); !ok {
			return fail()
		}
	case "null":
		if v != nil {
			return fail()
		}
	case "number", "integer":
		value, ok := v.(json.Number)
		if !ok {
			return fail()
		}
		n, ok := new(big.Rat).SetString(string(value))
		if !ok {
			return fail()
		}
		if s.Type == "integer" && !n.IsInt() {
			return fail()
		}
		if s.Minimum != nil {
			bound, _ := new(big.Rat).SetString(string(*s.Minimum))
			if n.Cmp(bound) < 0 {
				return fail()
			}
		}
		if s.Maximum != nil {
			bound, _ := new(big.Rat).SetString(string(*s.Maximum))
			if n.Cmp(bound) > 0 {
				return fail()
			}
		}
	}
	return nil
}

// Canonical rejects duplicate object keys and bounds nesting/work. Numbers are
// normalized exactly, avoiding float64 collisions for business identifiers.
func Canonical(raw json.RawMessage) ([]byte, error) {
	if len(raw) > 8<<20 {
		return nil, fmt.Errorf("JSON exceeds 8 MiB")
	}
	if !utf8.Valid(raw) {
		return nil, fmt.Errorf("JSON is not valid UTF-8")
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	nodes := 0
	v, err := read(d, 0, &nodes)
	if err != nil {
		return nil, err
	}
	if _, err = d.Token(); err != io.EOF {
		return nil, fmt.Errorf("trailing JSON")
	}
	return json.Marshal(v)
}
func read(d *json.Decoder, depth int, nodes *int) (any, error) {
	*nodes++
	if depth > 64 || *nodes > 100000 {
		return nil, fmt.Errorf("JSON complexity exceeded")
	}
	token, err := d.Token()
	if err != nil {
		return nil, err
	}
	switch v := token.(type) {
	case json.Delim:
		if v == '{' {
			out := map[string]any{}
			for d.More() {
				key, err := d.Token()
				if err != nil {
					return nil, err
				}
				k, ok := key.(string)
				if !ok {
					return nil, fmt.Errorf("invalid object key")
				}
				if _, exists := out[k]; exists {
					return nil, fmt.Errorf("duplicate object key")
				}
				value, err := read(d, depth+1, nodes)
				if err != nil {
					return nil, err
				}
				out[k] = value
			}
			end, err := d.Token()
			if err != nil || end != json.Delim('}') {
				return nil, fmt.Errorf("invalid object")
			}
			return out, nil
		}
		if v == '[' {
			out := []any{}
			for d.More() {
				value, err := read(d, depth+1, nodes)
				if err != nil {
					return nil, err
				}
				out = append(out, value)
			}
			end, err := d.Token()
			if err != nil || end != json.Delim(']') {
				return nil, fmt.Errorf("invalid array")
			}
			return out, nil
		}
		return nil, fmt.Errorf("invalid delimiter")
	case json.Number:
		return normalizeNumber(string(v))
	default:
		return token, nil
	}
}
func normalizeNumber(value string) (json.Number, error) {
	if len(value) > 128 {
		return "", fmt.Errorf("number is too long")
	}
	mantissa, exponent, hasExponent := strings.Cut(strings.ToLower(value), "e")
	exp := 0
	if hasExponent {
		n, err := strconv.Atoi(exponent)
		if err != nil || n > 10000 || n < -10000 {
			return "", fmt.Errorf("number exponent exceeded")
		}
		exp = n
	}
	sign := ""
	if strings.HasPrefix(mantissa, "-") {
		sign = "-"
		mantissa = mantissa[1:]
	}
	whole, fraction, _ := strings.Cut(mantissa, ".")
	digits := strings.TrimLeft(whole+fraction, "0")
	exp -= len(fraction)
	if digits == "" {
		return "0", nil
	}
	for strings.HasSuffix(digits, "0") {
		digits = strings.TrimSuffix(digits, "0")
		exp++
	}
	if exp == 0 {
		return json.Number(sign + digits), nil
	}
	// Scientific notation keeps large/small values compact without precision loss.
	return json.Number(sign + digits + "e" + strconv.Itoa(exp)), nil
}

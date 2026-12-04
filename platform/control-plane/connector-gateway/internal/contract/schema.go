// Package contract keeps the gateway internal import stable while registry and
// gateway share the same bounded lumo.io/v1 implementation.
package contract

import (
	"encoding/json"
	shared "github.com/lumo-harness/platform/connector-gateway/contract"
)

type Schema = shared.Schema

func Check(raw json.RawMessage) error               { return shared.Check(raw) }
func Validate(schema, raw json.RawMessage) error    { return shared.Validate(schema, raw) }
func Canonical(raw json.RawMessage) ([]byte, error) { return shared.Canonical(raw) }

// Package meteringschema embeds the single cross-language durable metering DDL.
// The TS metering plugin reads the same settlement.sql; no generated copy exists.
package meteringschema

import _ "embed"

//go:embed settlement.sql
var Settlement string

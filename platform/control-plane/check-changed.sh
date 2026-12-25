#!/usr/bin/env bash
set -euo pipefail
control_root="$(cd "$(dirname "$0")" && pwd)"
module=""
static=false
for arg in "$@"; do
  case "$arg" in
    --module=*) module="${arg#--module=}" ;;
    --static) static=true ;;
    *) echo "Usage: check-changed.sh [--module=NAME] [--static]" >&2; exit 2 ;;
  esac
done
if [[ -z "$module" ]]; then
  exec node "$control_root/../tools/check-changed.mjs" --scope=go "$@"
fi
if [[ ! "$module" =~ ^[a-z0-9][a-z0-9-]*(/[a-z0-9][a-z0-9-]*)*$ ]] || [[ ! -f "$control_root/$module/go.mod" ]]; then
  echo "Unknown Go module: $module" >&2
  exit 2
fi
cd "$control_root/$module"
format="$(gofmt -l .)"
if [[ -n "$format" ]]; then
  echo "gofmt required:" >&2
  echo "$format" >&2
  exit 1
fi
go build ./...
go vet ./...
if [[ "$static" == false ]]; then go test ./...; fi
# golangci-lint is an optional stricter layer; build, vet and format always run.
if command -v golangci-lint >/dev/null 2>&1; then
  golangci-lint run --new-from-rev "${LUMO_CHECK_BASE:-HEAD}"
fi

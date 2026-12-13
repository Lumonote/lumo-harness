#!/usr/bin/env bash
# Runtime acceptance for the server Standalone topology after it has been started.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
env_file="${LUMO_ENV_FILE:-$script_dir/.env}"
project="${COMPOSE_PROJECT_NAME:-lumo-platform}"

command -v docker >/dev/null 2>&1 || { echo "smoke-standalone: docker is required" >&2; exit 127; }
command -v curl >/dev/null 2>&1 || { echo "smoke-standalone: curl is required" >&2; exit 127; }
command -v python3 >/dev/null 2>&1 || { echo "smoke-standalone: python3 is required" >&2; exit 127; }

if [[ -r "$env_file" ]]; then
  LUMO_ENV_FILE="$env_file" "$script_dir/preflight-deployment.sh" standalone
fi

compose_args=(--project-name "$project")
if [[ -r "$env_file" ]]; then compose_args+=(--env-file "$env_file"); fi
compose_args+=(-f "$script_dir/compose.shared.yml"
  -f "$script_dir/compose.control-plane.bundle.yml"
  -f "$script_dir/compose.standalone.yml")
if [[ -z "${LUMO_MINIO_IMAGE:-}" ]]; then
  compose_args+=(-f "$script_dir/compose.minio-source.yml")
fi
if [[ -n "${LUMO_COMPOSE_EXTRA_FILES:-}" ]]; then
  IFS=':' read -r -a extra_files <<< "$LUMO_COMPOSE_EXTRA_FILES"
  for extra_file in "${extra_files[@]}"; do
    [[ -r "$extra_file" ]] || {
      echo "smoke-standalone: LUMO_COMPOSE_EXTRA_FILES contains an unreadable file: $extra_file" >&2
      exit 66
    }
    compose_args+=(-f "$extra_file")
  done
fi

# shellcheck source=lib/compose-smoke.sh
source "$script_dir/lib/compose-smoke.sh"
smoke_compose_stack "standalone" "${compose_args[@]}"

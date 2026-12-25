#!/usr/bin/env bash
# Run an isolated, containerized server development stack beside the normal
# standalone/cluster project. Local Desktop remains the SQLite-only product.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
project="${COMPOSE_PROJECT_NAME:-lumo-platform-dev}"
action="${1:-help}"
if [[ $# -gt 0 ]]; then shift; fi

usage() {
  cat >&2 <<'EOF'
usage: platform/deploy/dev-stack.sh {up|ps|logs|config|smoke|down} [Compose options]

Examples:
  platform/deploy/dev-stack.sh up -d --build
  platform/deploy/dev-stack.sh logs -f dsh-node
  platform/deploy/dev-stack.sh down
  platform/deploy/dev-stack.sh smoke  # check container health and rendered API ports
  platform/deploy/dev-stack.sh down --volumes  # deletes this dev stack's data
EOF
  exit 64
}

[[ "$project" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || {
  echo "dev-stack: COMPOSE_PROJECT_NAME must be 1–63 lowercase letters, digits, '_' or '-' and start with a letter or digit" >&2
  exit 64
}

env_file="${LUMO_ENV_FILE:-${LUMO_DEV_ENV_FILE:-$script_dir/.env.dev.local}}"
if [[ "$env_file" != /* ]]; then
  env_file="$PWD/$env_file"
fi
env_dir="$(cd -- "$(dirname -- "$env_file")" && pwd)" || {
  echo "dev-stack: environment file directory does not exist: $(dirname -- "$env_file")" >&2
  exit 73
}
env_file="$env_dir/$(basename -- "$env_file")"
if [[ ! -f "$env_file" ]]; then
  command -v node >/dev/null 2>&1 || { echo "dev-stack: Node.js is required to create the local development credentials file" >&2; exit 69; }
  temporary_env="$(mktemp "$env_dir/.$(basename -- "$env_file").XXXXXX")"
  trap 'rm -f "$temporary_env"' EXIT
  chmod 600 "$temporary_env"
  node --input-type=module -e 'import { randomBytes } from "node:crypto"; for (const key of ["LUMO_CONTROL_PLANE_TOKEN", "LUMO_IDENTITY_ASSERTION_SECRET", "LUMO_SUBAGENT_HOST_TOKEN", "LUMO_MINIO_ROOT_PASSWORD"]) console.log(`${key}=${randomBytes(32).toString("base64url")}`); console.log("LUMO_MINIO_ROOT_USER=lumo-dev")' >"$temporary_env"
  if ! ln "$temporary_env" "$env_file" 2>/dev/null && [[ ! -f "$env_file" ]]; then
    echo "dev-stack: could not create $env_file" >&2
    exit 73
  fi
  rm -f "$temporary_env"
  trap - EXIT
fi
[[ -r "$env_file" ]] || { echo "dev-stack: environment file is not readable: $env_file" >&2; exit 66; }

# Isolate every published endpoint so development can coexist with the normal
# standalone ports. Values can be overridden for local conflicts.
export COMPOSE_PROJECT_NAME="$project"
export LUMO_ENV_FILE="$env_file"
export LUMO_CONSOLE_PORT="${LUMO_CONSOLE_PORT:-14173}"
export LUMO_PROMETHEUS_PORT="${LUMO_PROMETHEUS_PORT:-19090}"
export LUMO_STANDALONE_API_8080_HOST_PORT="${LUMO_STANDALONE_API_8080_HOST_PORT:-28080}"
export LUMO_STANDALONE_API_8081_HOST_PORT="${LUMO_STANDALONE_API_8081_HOST_PORT:-28081}"
export LUMO_STANDALONE_API_8082_HOST_PORT="${LUMO_STANDALONE_API_8082_HOST_PORT:-28082}"
export LUMO_STANDALONE_API_8083_HOST_PORT="${LUMO_STANDALONE_API_8083_HOST_PORT:-28083}"
export LUMO_STANDALONE_API_8084_HOST_PORT="${LUMO_STANDALONE_API_8084_HOST_PORT:-28084}"
export LUMO_STANDALONE_API_8085_HOST_PORT="${LUMO_STANDALONE_API_8085_HOST_PORT:-28085}"
export LUMO_STANDALONE_API_8086_HOST_PORT="${LUMO_STANDALONE_API_8086_HOST_PORT:-28086}"
export LUMO_STANDALONE_API_8087_HOST_PORT="${LUMO_STANDALONE_API_8087_HOST_PORT:-28087}"
export LUMO_STANDALONE_API_8088_HOST_PORT="${LUMO_STANDALONE_API_8088_HOST_PORT:-28088}"
export LUMO_STANDALONE_API_8089_HOST_PORT="${LUMO_STANDALONE_API_8089_HOST_PORT:-28089}"
export LUMO_STANDALONE_API_8090_HOST_PORT="${LUMO_STANDALONE_API_8090_HOST_PORT:-28090}"
export LUMO_STANDALONE_API_8092_HOST_PORT="${LUMO_STANDALONE_API_8092_HOST_PORT:-28092}"
export LUMO_STANDALONE_POSTGRES_HOST_PORT="${LUMO_STANDALONE_POSTGRES_HOST_PORT:-25432}"
export LUMO_STANDALONE_REDIS_HOST_PORT="${LUMO_STANDALONE_REDIS_HOST_PORT:-26379}"
export LUMO_STANDALONE_MINIO_API_HOST_PORT="${LUMO_STANDALONE_MINIO_API_HOST_PORT:-29000}"
export LUMO_STANDALONE_MINIO_CONSOLE_HOST_PORT="${LUMO_STANDALONE_MINIO_CONSOLE_HOST_PORT:-29001}"
export LUMO_STANDALONE_ROCKETMQ_NAMESRV_HOST_PORT="${LUMO_STANDALONE_ROCKETMQ_NAMESRV_HOST_PORT:-29876}"
export LUMO_STANDALONE_ROCKETMQ_BROKER_HOST_PORT="${LUMO_STANDALONE_ROCKETMQ_BROKER_HOST_PORT:-20911}"
export LUMO_STANDALONE_ROCKETMQ_FAST_HOST_PORT="${LUMO_STANDALONE_ROCKETMQ_FAST_HOST_PORT:-20909}"
export LUMO_STANDALONE_ROCKETMQ_HTTP_HOST_PORT="${LUMO_STANDALONE_ROCKETMQ_HTTP_HOST_PORT:-20881}"
export LUMO_STANDALONE_NACOS_HTTP_HOST_PORT="${LUMO_STANDALONE_NACOS_HTTP_HOST_PORT:-28848}"
export LUMO_STANDALONE_NACOS_GRPC_HOST_PORT="${LUMO_STANDALONE_NACOS_GRPC_HOST_PORT:-29848}"

compose_args=(--project-name "$project" --env-file "$env_file"
  -f "$script_dir/compose.shared.yml"
  -f "$script_dir/compose.control-plane.bundle.yml"
  -f "$script_dir/compose.standalone.yml")
if [[ -z "${LUMO_MINIO_IMAGE:-}" ]]; then
  compose_args+=(-f "$script_dir/compose.minio-source.yml")
fi
if [[ -n "${LUMO_COMPOSE_EXTRA_FILES:-}" ]]; then
  IFS=':' read -r -a extra_files <<< "$LUMO_COMPOSE_EXTRA_FILES"
  for extra_file in "${extra_files[@]}"; do
    [[ -r "$extra_file" ]] || {
      echo "dev-stack: LUMO_COMPOSE_EXTRA_FILES contains an unreadable file: $extra_file" >&2
      exit 66
    }
    compose_args+=(-f "$extra_file")
  done
fi

case "$action" in
  up|start)
    # Reuse the established source-pin and build path; the only difference is
    # the isolated Compose project, credentials file, and host-port range.
    exec "$script_dir/up.sh" standalone "$@"
    ;;
  smoke)
    command -v docker >/dev/null 2>&1 || { echo "dev-stack: docker is required" >&2; exit 127; }
    command -v curl >/dev/null 2>&1 || { echo "dev-stack: curl is required" >&2; exit 127; }
    command -v python3 >/dev/null 2>&1 || { echo "dev-stack: python3 is required" >&2; exit 127; }
    # shellcheck source=lib/compose-smoke.sh
    source "$script_dir/lib/compose-smoke.sh"
    smoke_compose_stack "dev-stack" "${compose_args[@]}" "$@"
    ;;
  ps|status|logs|config|down|stop)
    [[ "$action" != "status" ]] || action=ps
    [[ "$action" != "stop" ]] || action=down
    exec docker compose "${compose_args[@]}" "$action" "$@"
    ;;
  *) usage ;;
esac

#!/usr/bin/env bash

# Shared runtime acceptance for rendered Compose topologies. Call with a label
# followed by the same Compose arguments used to start the project.
smoke_compose_stack() {
  local label="$1" timeout_seconds="${LUMO_SMOKE_TIMEOUT_SECONDS:-240}"
  shift
  local script_dir services rendered targets deadline pending failed service container_id status health
  local probe_service probe_host probe_container probe_count
  local -a compose=(docker compose "$@")
  script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
  source "$script_dir/lib/probes.sh"

  services="$("${compose[@]}" config --services)" || {
    echo "smoke: ${label}: Compose could not render the active service set" >&2
    return 1
  }
  rendered="$("${compose[@]}" config --format json)" || {
    echo "smoke: ${label}: Compose could not render JSON configuration" >&2
    return 1
  }
  targets="$(printf '%s' "$rendered" | python3 "$script_dir/probe-targets.py")" || return 1
  deadline=$((SECONDS + timeout_seconds))

  dump_failure() {
    "${compose[@]}" ps -a >&2 || true
    "${compose[@]}" logs --tail=120 "$@" >&2 || true
  }

  while true; do
    pending=""
    failed=""
    while IFS= read -r service; do
      [[ -n "$service" ]] || continue
      container_id="$("${compose[@]}" ps -aq "$service" | sed -n '1p')"
      if [[ -z "$container_id" ]]; then
        pending="$pending $service"
        continue
      fi
      status="$(docker inspect --format '{{.State.Status}}' "$container_id" 2>/dev/null || true)"
      health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container_id" 2>/dev/null || true)"
      if [[ "$status" == "exited" || "$status" == "dead" ]]; then
        failed="$failed $service"
      elif [[ "$status" != "running" || ( "$health" != "none" && "$health" != "healthy" ) ]]; then
        pending="$pending $service"
      fi
    done <<< "$services"

    if [[ -n "$failed" ]]; then
      echo "smoke: ${label}: failed containers:$failed" >&2
      dump_failure $failed
      return 1
    fi
    if [[ -z "$pending" ]]; then
      break
    fi
    if (( SECONDS >= deadline )); then
      echo "smoke: ${label}: timed out waiting for:$pending" >&2
      dump_failure $pending
      return 1
    fi
    echo "smoke: ${label}: waiting for:$pending"
    sleep 3
  done

  probe_count=0
  while IFS=$'\t' read -r probe_service probe_host probe_container; do
    [[ -n "$probe_service" ]] || continue
    if [[ -z "$probe_host" ]]; then
      echo "smoke: FAIL: ${probe_service}（容器端口 ${probe_container}）的宿主端口未发布或无法解析" >&2
      return 1
    fi
    wait_healthz "$probe_service" "$probe_host" "${LUMO_SMOKE_HTTP_ATTEMPTS:-30}" || return 1
    probe_count=$((probe_count + 1))
  done <<< "$targets"
  if (( probe_count == 0 )); then
    echo "smoke: FAIL: ${label} 没有健康端点探针" >&2
    return 1
  fi
  echo "smoke: ${label} runtime acceptance passed (${probe_count} declared control-plane probes)"
}

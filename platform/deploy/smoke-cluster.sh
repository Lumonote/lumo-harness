#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$script_dir/lib/probe-profiles.sh"
env_file="${LUMO_ENV_FILE:-$script_dir/.env}"
timeout_seconds="${LUMO_SMOKE_TIMEOUT_SECONDS:-240}"

command -v docker >/dev/null 2>&1 || { echo "smoke: docker is required" >&2; exit 127; }
command -v curl >/dev/null 2>&1 || { echo "smoke: curl is required" >&2; exit 127; }
command -v python3 >/dev/null 2>&1 || { echo "smoke: python3 is required" >&2; exit 127; }

# Fail before inspecting a partially started topology when the daemon, compose
# render, trust root, or mandatory control-plane credential is unavailable.
LUMO_ENV_FILE="$env_file" "$script_dir/preflight-deployment.sh" cluster

cluster_topology="${LUMO_CLUSTER_TOPOLOGY:-compact}"
export LUMO_PROBE_PROFILES="$(cluster_probe_profile "$cluster_topology")"
compose_files=("$script_dir/compose.shared.yml" "$script_dir/compose.control-plane.bundle.yml" "$script_dir/compose.cluster.yml")
if [[ "$cluster_topology" == "compact" ]]; then
  compose_files+=("$script_dir/compose.cluster.compact.yml")
  # compact：scheduler 折叠进 api-bundle，宿主端口仍是 18083。
  LUMO_SCHEDULER_PROBE_PORT="${LUMO_SCHEDULER_PROBE_PORT:-18083}"
elif [[ "$cluster_topology" == "full" ]]; then
  # full：scheduler-0 是独立容器，宿主端口 18096（避开 api-bundle 的 18080-18095）。
  LUMO_SCHEDULER_PROBE_PORT="${LUMO_SCHEDULER_PROBE_PORT:-18096}"
elif [[ "$cluster_topology" == "single" ]]; then
  compose_files+=("$script_dir/compose.cluster.single.yml")
  LUMO_SCHEDULER_PROBE_PORT="${LUMO_SCHEDULER_PROBE_PORT:-18083}"
else
  echo "smoke: LUMO_CLUSTER_TOPOLOGY must be compact, full, or single" >&2
  exit 64
fi
export LUMO_SCHEDULER_PROBE_PORT

# Render the same overlays as up.sh so smoke checks use the deployed host ports
# and profile-specific services.
if [[ -z "${LUMO_MINIO_IMAGE:-}" ]]; then
  compose_files+=("$script_dir/compose.minio-source.yml")
fi
if [[ -n "${LUMO_COMPOSE_EXTRA_FILES:-}" ]]; then
  IFS=':' read -r -a extra_files <<< "$LUMO_COMPOSE_EXTRA_FILES"
  for extra_file in "${extra_files[@]}"; do
    [[ -r "$extra_file" ]] || {
      echo "smoke: LUMO_COMPOSE_EXTRA_FILES contains an unreadable file: $extra_file" >&2
      exit 66
    }
    compose_files+=("$extra_file")
  done
fi
compose=(docker compose)
if [[ -f "$env_file" ]]; then compose+=(--env-file "$env_file"); fi
for file in "${compose_files[@]}"; do compose+=(-f "$file"); done
case "$cluster_topology" in
  compact) compose+=(--profile cluster-compact) ;;
  full) compose+=(--profile cluster-full) ;;
  single) ;;
esac

control_plane_token="${LUMO_CONTROL_PLANE_TOKEN:-}"
if [[ -z "$control_plane_token" && -r "$env_file" ]]; then
  control_plane_token="$(sed -n 's/^LUMO_CONTROL_PLANE_TOKEN=//p' "$env_file" | sed -n '1p')"
fi
if [[ -z "$control_plane_token" ]]; then
  echo "smoke: LUMO_CONTROL_PLANE_TOKEN is required in the environment or $env_file" >&2
  exit 64
fi

services="$("${compose[@]}" config --services)"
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

    status="$(docker inspect --format '{{.State.Status}}' "$container_id")"
    health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container_id")"

    if [[ "$status" == "exited" || "$status" == "dead" ]]; then
      failed="$failed $service"
    elif [[ "$status" != "running" || ( "$health" != "none" && "$health" != "healthy" ) ]]; then
      pending="$pending $service"
    fi
  done <<< "$services"

  if [[ -n "$failed" ]]; then
    echo "smoke: failed containers:$failed" >&2
    dump_failure $failed
    exit 1
  fi
  if [[ -z "$pending" ]]; then
    break
  fi
  if (( SECONDS >= deadline )); then
    echo "smoke: timed out waiting for:$pending" >&2
    dump_failure $pending
    exit 1
  fi
  echo "smoke: waiting for:$pending"
  sleep 3
done

wait_http() {
  local name="$1"
  local url="$2"
  local auth="${3:-no}"
  local attempt
  # `--noproxy '*'` 的理由同 probe_once：这些都是 127.0.0.1 上的探测，走代理会把
  # 「服务不在」变成代理的 502，于是 wait_http 报出的失败与真实原因无关。
  for attempt in $(seq 1 30); do
    if [[ "$auth" == "yes" ]]; then
      if curl --noproxy '*' --fail --silent --show-error --max-time 3 \
        -H "Authorization: Bearer $control_plane_token" \
        -H "X-Lumo-Realm: ${LUMO_REALM:-dev}" "$url" >/dev/null; then
        echo "smoke: $name ok"
        return
      fi
    elif curl --noproxy '*' --fail --silent --show-error --max-time 3 "$url" >/dev/null; then
      echo "smoke: $name ok"
      return
    fi
    sleep 2
  done
  echo "smoke: $name failed: $url" >&2
  return 1
}

# ---------------------------------------------------------------------------
# 控制面存活探针：**从拓扑派生**，不手写
# ---------------------------------------------------------------------------
#
# 这份名单此前是手写的 10 行，而拓扑里有 13 个控制面服务 —— `edge-gateway`（18080）、
# `terminal-gateway`（18091）、`session-control`（18092）三个服务没有任何存活探针。
# 后果不是「少查三条」：这三个容器里的任何一个启动即崩，本脚本照样打印
# 「cluster acceptance passed」——探针缺失与探针通过，在退出码上是同一件事。
# 这正是一条**部署级**探针本该抓住而没抓住的东西（C5 的 OPA 绑定地址缺陷就是同类：
# 服务进程在、配置错，静态门禁全绿，只有真集群探针能看见）。
#
# 现在探针集合由 `lib/probes.sh` 从 compose 文本算出：新增一个控制面服务会
# 自动多一条探针，**漏掉它反而会红**。`probe-coverage-verify.sh` 把这条派生与写死的
# 期望值对照，所以拓扑变了会强制一次显式的确认。
#
# 失败文案必须把「服务不在」与「服务在但答错」分开：两者的处置完全不同（前者去看
# 容器起没起来 / 端口发没发布，后者去看它自己的日志），而 `curl --fail` 把两者都归成
# 一个「失败」。`probe_once` / `wait_healthz` / `classify_probe` 都在 lib 里，`probes-cluster.sh`
# 用同一份——两份实现迟早会在「哪种失败算哪种」上分叉。
source "$script_dir/lib/probes.sh"

rendered_compose="$("${compose[@]}" config --format json)"
probe_targets="$(printf '%s' "$rendered_compose" | python3 "$script_dir/probe-targets.py")"
probe_count=0
while IFS=$'\t' read -r probe_service probe_host probe_container; do
  [[ -n "$probe_service" ]] || continue
  if [[ -z "$probe_host" ]]; then
    echo "smoke: FAIL: ${probe_service}（容器端口 ${probe_container}）的宿主端口静态判定不了" \
      "—— 探针无法构造。写成不带默认值的变量时，请显式给它一个默认值或钉死端口。" >&2
    exit 1
  fi
  wait_healthz "$probe_service" "$probe_host"
  probe_count=$((probe_count + 1))
done <<< "$probe_targets"
if (( probe_count == 0 )); then
  echo "smoke: FAIL: 一条控制面探针都没构造出来（派生失效？）" >&2
  exit 1
fi
echo "smoke: $cluster_topology 拓扑控制面存活探针 ${probe_count} 条（从拓扑派生）"

# Scheduler 的 leader/nodes 探测端口**随拓扑走**：compact 形态 scheduler 在
# api-bundle 内部（宿主 18083），full 形态是独立容器（宿主 18096，见
# compose.cluster.yml 里 scheduler-0 的注释）。这里曾写死 18083，等于把 full
# 形态的 scheduler 探测指向 compact 的端口 —— 而上面刚强调过「名单不手写」，
# 紧跟着就手写，正是这条注释要反对的那种事。
wait_http "scheduler leader" "http://127.0.0.1:${LUMO_SCHEDULER_PROBE_PORT:-18083}/v1/leader" yes
wait_http "scheduler nodes" "http://127.0.0.1:${LUMO_SCHEDULER_PROBE_PORT:-18083}/v1/nodes" yes
# Full topology has no container-level healthcheck for the DSH hosts. Their
# process being alive does not prove the execution graph or PG lease is ready.
if [[ "$cluster_topology" == "full" ]]; then
  for runtime in cluster-a-dsh-1 cluster-b-dsh-1; do
    ready=false
    # First boot may build source-pinned plugins through the official manager.
    # Honor the same configured budget used for model/container startup.
    runtime_deadline=$((SECONDS + timeout_seconds))
    while (( SECONDS < runtime_deadline )); do
      if "${compose[@]}" exec -T "$runtime" node --input-type=module -e \
        'const r = await fetch("http://127.0.0.1:8091/readyz", {signal: AbortSignal.timeout(5000)}); if (r.status !== 200) process.exit(1)' \
        >/dev/null 2>&1; then
        ready=true
        break
      fi
      sleep 3
    done
    if [[ "$ready" != true ]]; then
      echo "smoke: execution host not ready: $runtime" >&2
      dump_failure "$runtime"
      exit 1
    fi
    echo "smoke: $runtime execution host ready"
  done
fi
wait_http "DSH web login" "http://127.0.0.1:${LUMO_CONSOLE_PORT:-4173}/auth/login"
web_status="$(curl --noproxy '*' --silent --show-error --max-time 5 -o /dev/null -w '%{http_code}' \
  "http://127.0.0.1:${LUMO_CONSOLE_PORT:-4173}/")"
if [[ "$web_status" != 401 ]]; then
  echo "smoke: unauthenticated DSH app must reject access, got HTTP $web_status" >&2
  exit 1
fi
echo "smoke: DSH web authentication boundary ok"
if [[ "$cluster_topology" != "single" ]]; then
  wait_http "Prometheus ready" "http://127.0.0.1:${LUMO_PROMETHEUS_PORT:-9090}/-/ready"
fi

echo "smoke: cluster acceptance passed"

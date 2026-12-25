#!/usr/bin/env bash
# 真集群**行为**探针：断言跑起来的那些进程在做它们该做的事。
#
# ## 与 smoke-cluster.sh 的分工
#
# `smoke-cluster.sh` 回答「服务在不在」（存活探针，`/healthz` 2xx）。本脚本回答
# 「在的那个服务是不是对的」。两者的失效模式完全不同：一个进程可以活着、健康检查
# 自认 ok，而它的**配置是错的**——路由表没加载、特性没装配、上游名字写错了。
# C5 的 OPA 绑定地址缺陷就是这一类的实证：服务全部健康，策略评估对兄弟容器一律
# 连不上，而当时没有任何一条探针会去看这件事。
#
# ## 覆盖的四个缺口
#
#   C3 edge-gateway     探针 1（端到端链）、探针 2（路由表只读面）
#   C4 terminal-gateway 探针 1（端到端链）、探针 3（presence 只读面）
#   C7 lineage          探针 4（投影器装配指标）
#   C1 任务漂移         探针 5（漂移累计指标）+ 目标端的活库用例（scheduler 集成套件）
#   C5 session-control  探针 6（控制面累积器装配指标）—— 顺带补上：它与 C3/C4 一样
#                       此前**一条探针都没有**（存活探针都没有，见 smoke-cluster.sh 的注释）
#
# ## 判据的两条纪律
#
#   ① **区分「服务不存在」与「服务在但行为错」**。前者处置是「去看容器起没起来 /
#      宿主端口发没发布」，后者是「去看它自己的日志」。把两者压成同一个「失败」，
#      等于把一条探针的诊断价值丢掉一半。所以每条探针都按 transport / 401 / 404 /
#      502 / 503 / 2xx 分别给文案。
#   ② **探针目标从拓扑派生**，不手写端口：`lib/probes.sh`。服务被改名或从拓扑里
#      删掉时，`probe-target-port-absent` 会让这条探针红，而不是静默少跑一条。
#
# 探针 1 默认验证 Edge 拒绝未登录请求；提供用户会话和所属会话 ID 后验证完整转发。
# 探针 3 验证控制面令牌不能替代终端用户身份。
#
# ## 一条自己踩过的坑（写在这里，因为下一个人会踩同一处）
#
# **`fail` 绝不能在命令替换里调用。** `$(host_of …)` 会开一个子 shell，子 shell 里
# `failed=$((failed+1))` 加的是**子 shell 的**变量，父 shell 里的计数不变——于是脚本
# 会「打印了 FAIL 却退出 0」。这是本仓库最忌讳的形态：失败被说出来、而退出码说成功，
# 任何只看退出码的调用方（CI、acceptance-cluster.sh）都会把它读成通过。
# 所以 `resolve_host` 只做解析、不报错，报错交给调用方在**当前 shell** 里做。
#
# 用法：
#   LUMO_ENV_FILE=platform/deploy/.env platform/deploy/probes-cluster.sh
#
# 依赖：bash、curl、python3、Docker Compose。运行目标会从与部署相同的渲染拓扑读取。

set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$script_dir/lib/probe-profiles.sh"
topology_label="${LUMO_PROBE_TOPOLOGY:-shared + control-plane bundle + cluster}"
if [[ -n "${LUMO_PROBE_TOPOLOGY:-}" ]]; then
  topology_files=("$LUMO_PROBE_TOPOLOGY")
else
  cluster_topology="${LUMO_CLUSTER_TOPOLOGY:-compact}"
  export LUMO_PROBE_PROFILES="$(cluster_probe_profile "$cluster_topology")"
  topology_files=(
    "$script_dir/compose.shared.yml"
    "$script_dir/compose.control-plane.bundle.yml"
    "$script_dir/compose.cluster.yml"
  )
  if [[ "$cluster_topology" == "compact" ]]; then
    topology_files+=("$script_dir/compose.cluster.compact.yml")
    topology_label+=" + compact overlay"
  elif [[ "$cluster_topology" == "single" ]]; then
    topology_files+=("$script_dir/compose.cluster.single.yml")
    topology_label+=" + single overlay"
  fi
  if [[ -z "${LUMO_MINIO_IMAGE:-}" ]]; then
    topology_files+=("$script_dir/compose.minio-source.yml")
  fi
  if [[ -n "${LUMO_COMPOSE_EXTRA_FILES:-}" ]]; then
    IFS=':' read -r -a extra_files <<< "$LUMO_COMPOSE_EXTRA_FILES"
    for extra_file in "${extra_files[@]}"; do
      [[ -r "$extra_file" ]] || {
        echo "probes: LUMO_COMPOSE_EXTRA_FILES contains an unreadable file: $extra_file" >&2
        exit 66
      }
      topology_files+=("$extra_file")
    done
  fi
fi
env_file="${LUMO_ENV_FILE:-$script_dir/.env}"
export LUMO_PROBE_TIMEOUT_SECONDS="${LUMO_PROBE_TIMEOUT_SECONDS:-3}"
# 指标序列是**后台周期发布**的（session-control 的 tick、flows 的启动期设置），
# 所以探测要给它一个窗口；给窗口不代表放宽判据：窗口走完仍缺席就是缺席。
metric_attempts="${LUMO_PROBE_METRIC_ATTEMPTS:-15}"

# shellcheck source=lib/probes.sh
source "$script_dir/lib/probes.sh"

command -v curl >/dev/null 2>&1 || {
  echo "probes: 需要命令 curl" >&2
  exit 1
}

# 控制面令牌：与 smoke-cluster.sh 同一条回退链（环境变量优先，再读 compose 的 env 文件）。
# 显式环境变量优先是 docker compose 的取值顺序，两处保持一致才不会出现
# 「smoke 过了、probes 过不了」这种由**取值顺序**造成的不一致。
control_plane_token="${LUMO_CONTROL_PLANE_TOKEN:-}"
if [[ -z "$control_plane_token" && -r "$env_file" ]]; then
  control_plane_token="$(sed -n 's/^LUMO_CONTROL_PLANE_TOKEN=//p' "$env_file" | sed -n '1p')"
fi
if [[ -z "$control_plane_token" ]]; then
  echo "probes: 需要 LUMO_CONTROL_PLANE_TOKEN（环境变量或 ${env_file}）" >&2
  exit 64
fi

if [[ -n "${LUMO_PROBE_TOPOLOGY:-}" ]]; then
  targets="$(derive_probe_targets "${topology_files[@]}")"
else
  command -v docker >/dev/null 2>&1 || { echo "probes: 需要命令 docker" >&2; exit 127; }
  command -v python3 >/dev/null 2>&1 || { echo "probes: 需要命令 python3" >&2; exit 127; }
  compose=(docker compose)
  if [[ -r "$env_file" ]]; then compose+=(--env-file "$env_file"); fi
  for file in "${topology_files[@]}"; do compose+=(-f "$file"); done
  compose+=(--profile "$LUMO_PROBE_PROFILES")
  rendered_compose="$("${compose[@]}" config --format json)"
  targets="$(printf '%s' "$rendered_compose" | python3 "$script_dir/probe-targets.py")"
fi

passed=0
failed=0
pass() { printf 'probes: OK: %s\n' "$1"; passed=$((passed + 1)); }
fail() { printf 'probes: FAIL: %s\n' "$1" >&2; failed=$((failed + 1)); }

# resolve_host <service>：打印宿主端口；解析不到返回 1。
# **刻意不报错、不计数**——它总是在命令替换里被调用，而命令替换会开一个子 shell：
# 在子 shell 里 `failed=$((failed+1))` 加的是子 shell 的变量，父 shell 的计数不变，
# 于是脚本会「打印了 FAIL 却退出 0」。报错一律交给调用方在当前 shell 里做：
#
#   if ! host="$(resolve_host edge-gateway)"; then
#     fail "probe-target-port-absent: …"
#     return 0
#   fi
resolve_host() {
  local service="$1" host
  host="$(probe_target_port "$service" "$targets")" || return 1
  [[ -n "$host" ]] || return 1
  printf '%s' "$host"
}

# target_absent <service>：把「探针目标解析不到」记成一条失败。文案单独拎出来，
# 是为了四个调用点说的是同一件事、同一句话。
target_absent() {
  fail "probe-target-port-absent: ${1} 不在 ${topology_label} 派生出的探针目标里" \
    "（改名了？被删了？宿主端口写成动态变量了？）—— 这条探针无法构造，按失败处理"
}

transport_detail() {
  case "${1#transport:}" in
    7) printf '服务不存在：端口上没有监听（容器没起来，或宿主端口没发布）' ;;
    28) printf '连接超时：端口上有东西在听但不回应' ;;
    6) printf '主机名解析不了' ;;
    *) printf '连接失败（curl 退出码 %s）' "${1#transport:}" ;;
  esac
}

# ---------------------------------------------------------------------------
# 探针 1：端到端链 edge-gateway → terminal-gateway（C3 + C4）
# ---------------------------------------------------------------------------
#
# 无用户会话时不把控制面令牌作为用户令牌发给治理服务。
probe_edge_to_terminal() {
  local edge result code body url
  if ! edge="$(resolve_host edge-gateway)"; then
    target_absent edge-gateway
    return 0
  fi
  url="http://127.0.0.1:${edge}/v1/terminals/lumo-probe-ref"

  local token="${LUMO_PROBE_SESSION_TOKEN:-}" ref="${LUMO_PROBE_SESSION_REF:-}"
  if [[ -n "$token" || -n "$ref" ]]; then
    if [[ -z "$token" || ! "$ref" =~ ^[a-zA-Z0-9_.-]+$ || "$ref" == . || "$ref" == .. ]]; then
      fail "probe-terminal-input: 请同时提供用户会话令牌和所属会话 ID"
      return 0
    fi
    url="http://127.0.0.1:${edge}/v1/terminals/${ref}/presence"
    result="$(probe_once_body "$url" -H "Authorization: Bearer $token")" || true
  else
    result="$(probe_once_body "$url")" || true
  fi
  code="${result%%$'\t'*}"
  body="${result#*$'\t'}"

  case "$code" in
    transport:*)
      fail "probe-edge-gateway-absent: ${url} —— $(transport_detail "$code")" \
        "（南北向入口没起来，本探针无法继续）"
      return 0 ;;
    ok:401)
      if [[ -z "$token" && "$body" == *'"edge_identity"'* ]]; then
        pass "探针 1：Edge 已拒绝未登录终端请求，未验证登录后的转发"
      else
        fail "probe-gateway-token-mismatch: 终端路由身份策略或用户会话无效"
      fi
      return 0 ;;
    ok:404)
      fail "probe-edge-route-missing: edge-gateway 回了 404 —— 已加载的路由表里没有 /v1/terminals/" \
        "（表没加载 / 挂载目录为空 / 前缀被改过）。这与「服务在不在」无关，是配置问题"
      return 0 ;;
    ok:502|ok:504)
      fail "probe-edge-upstream-unreachable: edge-gateway 回了 ${code#ok:} —— 上游 terminal-gateway" \
        "不可达（容器名/端口写错？容器没起来？）响应体: ${body:0:200}"
      return 0 ;;
    ok:2*)
      if [[ -z "$token" ]]; then
        fail "probe-terminal-fabricates-history: 未登录的终端请求获得成功响应"
      elif [[ "$code" == ok:200 ]] && python3 -c 'import json,sys
v=json.load(sys.stdin)
sys.exit(0 if v.get("session_ref")==sys.argv[1] and isinstance(v.get("presence"),list) else 1)' "$ref" <<<"$body"; then
        pass "探针 1：用户会话经 Edge 取得所属终端在线列表"
      else
        fail "probe-terminal-presence-shape: 已登录用户未取得正确会话的在线列表"
      fi
      return 0 ;;
    *)
      fail "probe-edge-unexpected: 终端请求返回 ${code#ok:}"
      return 0 ;;
  esac
}

# ---------------------------------------------------------------------------
# 探针 2：edge-gateway 的路由表只读面（C3）
# ---------------------------------------------------------------------------
#
# `/v1/routes` 返回**进程内已加载并已编译**的那张表。它抓到的是「表加载了但是空的」
# 这一类静默失效：网关启动时只拒绝**加载失败**与**校验失败**，表为空是合法输入，
# 于是每个请求都 404，而进程健康、日志干净。
probe_edge_routes_face() {
  local edge result code body routes url
  if ! edge="$(resolve_host edge-gateway)"; then
    target_absent edge-gateway
    return 0
  fi
  url="http://127.0.0.1:${edge}/v1/routes"

  result="$(probe_once_body "$url" -H "Authorization: Bearer $control_plane_token")" || true
  code="${result%%$'\t'*}"
  body="${result#*$'\t'}"

  case "$code" in
    transport:*)
      fail "probe-edge-gateway-absent: ${url} —— $(transport_detail "$code")"
      return 0 ;;
    ok:401)
      fail "probe-gateway-token-mismatch: /v1/routes 回了 401 —— 控制面令牌与网关的不一致"
      return 0 ;;
    ok:200) ;;
    *)
      fail "probe-edge-routes-face: /v1/routes 答了 ${code#ok:}（期望 200）响应体: ${body:0:200}"
      return 0 ;;
  esac

  routes="$(string_count '"prefix"' "$body")"
  if [[ "${routes:-0}" -eq 0 ]]; then
    fail "probe-edge-route-table-empty: edge-gateway 回了 200，但已加载的路由表里**一条路由都没有**" \
      "—— 每个请求都会 404，而进程健康、日志干净。查挂载（$topology_label 里 /etc/lumo/edge-routes.json）"
    return 0
  fi
  pass "探针 2：edge-gateway 已加载并通过编译的路由 ${routes} 条"
}

# ---------------------------------------------------------------------------
# 探针 3：terminal-gateway 的 presence 只读面（C4）
# ---------------------------------------------------------------------------
#
# 与探针 1 的区别：探针 1 走的是**经边缘转发**的 WS 面，探针 3 直连只读面。
# 两条都留着是因为它们能失败的情形不同：探针 1 的 502 可能来自边缘的转发层，
# 而这里直连能立刻区分是「终端自己坏了」还是「边缘到终端这段坏了」。
probe_terminal_presence_face() {
  local terminal result code body url
  if ! terminal="$(resolve_host terminal-gateway)"; then
    target_absent terminal-gateway
    return 0
  fi
  url="http://127.0.0.1:${terminal}/v1/terminals/lumo-probe-ref/presence"

  result="$(probe_once_body "$url" -H "Authorization: Bearer $control_plane_token")" || true
  code="${result%%$'\t'*}"
  body="${result#*$'\t'}"

  case "$code" in
    transport:*)
      fail "probe-terminal-gateway-absent: ${url} —— $(transport_detail "$code")"
      return 0 ;;
    ok:401)
      fail "probe-gateway-token-mismatch: terminal-gateway 的 presence 面回了 401 —— 令牌不一致"
      return 0 ;;
    ok:404)
      fail "probe-terminal-presence-route: terminal-gateway 的 presence 面回了 404 ——" \
        "「/<session_ref>/presence」这条路由形状变了（handleTerminal 的后缀判定被改过？）"
      return 0 ;;
    ok:403)
      if [[ "$body" == terminal_identity_required ]]; then
        pass "探针 3：terminal-gateway 拒绝仅有控制面令牌的在线列表请求"
      else
        fail "probe-terminal-presence-shape: 缺少用户身份时的错误响应不符"
      fi
      return 0 ;;
    ok:2*)
      fail "probe-terminal-presence-shape: 缺少用户身份仍可读取在线列表"
      return 0 ;;
    *)
      fail "probe-terminal-unexpected: presence 面答了 ${code#ok:} 响应体: ${body:0:200}"
      return 0 ;;
  esac
}

# ---------------------------------------------------------------------------
# 探针 4 / 5 / 6：特性是否**装配进了这个部署的二进制**
# ---------------------------------------------------------------------------
#
# 这三条探针查的是一件静态配置查不到的事：**特性在部署里到底有没有被装配**。
# 它们的失效形态是「代码、指标、告警规则全都齐全，而部署里那个开关从头到尾没打开」——
# `cluster-registry-verify.sh` 正是为同一形态而建（那里的实例是一个从未在任何拓扑里
# 打开的开关）。所以这里查的不是「值为 1」，而是**这条序列在不在**：
# 序列在＝特性被装配了（哪怕值是 0，那也是「显式关掉」而不是「压根没有」）。
#
# 指标名是写死的字符串（值定义在代码里，见各自的文件:行 注释）。改名时本探针会红 ——
# 这是刻意的：它强迫改名的人来这里确认一次，而不是让探针跟着漂。
probe_metric_present() {
  local service="$1" metric="$2" where="$3" label="$4"
  local host result code body value attempt url
  if ! host="$(resolve_host "$service")"; then
    target_absent "$service"
    return 0
  fi
  url="http://127.0.0.1:${host}/metrics"

  for attempt in $(seq 1 "$metric_attempts"); do
    result="$(probe_once_body_raw "$url")" || true
    code="${result%%$'\t'*}"
    body="${result#*$'\t'}"
    case "$code" in
      transport:*)
        fail "probe-service-absent: ${service} 的 /metrics 连不上 —— $(transport_detail "$code")"
        return 0 ;;
      ok:200) ;;
      *)
        fail "probe-metrics-face: ${service} 的 /metrics 答了 ${code#ok:}（期望 200）"
        return 0 ;;
    esac
    if value="$(metric_value "$metric" "$body")"; then
      pass "探针：${service} 导出了 ${metric}（当前值 ${value}）—— ${label}已装配"
      return 0
    fi
    sleep 2
  done

  fail "probe-feature-not-assembled: ${service} 在、/metrics 可读，但等了" \
    "$((metric_attempts * 2))s 仍**没有** ${metric} 这条序列 —— ${label}没被装配进这个部署" \
    "的二进制（${where}）。注意这与「值为 0」是两件事：0 是显式关掉，缺席是压根没有。"
  return 0
}

# ---------------------------------------------------------------------------
# 跑
# ---------------------------------------------------------------------------

echo "probes: 拓扑 ${topology_label}（派生 $(printf '%s\n' "$targets" | wc -l | tr -d ' ') 个控制面目标）"

probe_edge_to_terminal
probe_edge_routes_face
probe_terminal_presence_face
# C7：flows/cmd/flows/main.go:147,153 设置的 gauge —— 未配 LUMO_FLOW_NEBULA_URL 时值 0 且
# 带 reason 标签，配上时值 1 且无标签。探针只断言序列在，值照实报出来（0 是合法部署）。
probe_metric_present flows lumo_flow_lineage_projector_enabled \
  "flows/cmd/flows/main.go:147,153" "流程血缘投影器（C7）"
# C1：scheduler/internal/server/metrics.go:77 的 MetricTaskMigrations，由指标快照路径
# **无条件**发布（同文件 metrics.go:237），所以「装了但还没搬过家」（值 0）也看得出来。
probe_metric_present scheduler-0 lumo_scheduler_task_migrations_total \
  "scheduler/internal/server/metrics.go:77" "任务漂移循环（C1）"
# C5：session-control/internal/control/metrics.go:43 —— 三条无标签 gauge 由 PublishMetrics
# 无条件写入（cmd/session-control/main.go:193 的周期循环），所以序列缺席只可能是
# 「这一版没装配控制面累积器」。
probe_metric_present session-control lumo_session_control_forced_releases_total \
  "session-control/internal/control/metrics.go:43" "共享执行控制（C5）"

printf 'probes: %d 项通过 / %d 项失败\n' "$passed" "$failed"
if (( failed > 0 )); then
  exit 1
fi
echo "probes: 真集群行为探针全部通过。"

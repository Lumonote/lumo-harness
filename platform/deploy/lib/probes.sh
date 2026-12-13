#!/usr/bin/env bash
# 存活/行为探针的公共部分。两份东西：
#
#   ① 目标派生  derive_probe_targets / probe_target_port
#      —— 从 compose 拓扑算出「哪些服务该被探」与「它们的宿主端口是多少」。
#   ② HTTP 原语  probe_once / wait_healthz / classify_probe
#      —— 把一次探测的结果分成「服务不在」与「服务在但答错」，并给出各自的处置提示。
#
# 放在 lib 里而不是各脚本内联，是因为 `smoke-cluster.sh`（存活）与 `probes-cluster.sh`
# （行为）都要用，而两份实现迟早会在「哪种失败算哪种」上分叉——那是本仓库最贵的一类
# 缺陷：两份各自都对，只有交叉看才错。顺带它也让 CI 能对**派生**单独取证（不需要
# 集群、不需要 docker 守护进程）。
# ===========================================================================
# 一、目标派生
# ===========================================================================
#
# ## 为什么是派生，而不是一份手写名单
#
# 手写名单的腐烂方向恰好是它唯一要防的那个方向。2026-09-16 实测：`smoke-cluster.sh`
# 手写了 10 条 `wait_http`，而拓扑里有 13 个控制面服务 —— `edge-gateway`（18080）、
# `terminal-gateway`（18091）、`session-control`（18092）**三个服务没有任何存活探针**。
# 后果不是「少查三条」：这三个容器里的任何一个启动即崩，`smoke-cluster.sh` 照样打印
# 「cluster acceptance passed」。同一件事在 `preflight-deployment.sh` 也发生过一次
# （那里的注释自己记着「名单腐烂的方向恰是它唯一要防的方向」），说明靠人记住不管用。
#
# 因此拓扑中的每个控制面 HTTP 目标都通过 `lumo.probe.targets` 显式声明。新增服务时
# 若忘记声明，静态期望值检查会红，而 RocketMQ 之类非控制面 HTTP 端口不会被误纳入。
#
# ## 探针资格显式声明
#
# Compose 服务用 `lumo.probe.targets` 标签列出逻辑服务名和容器端口，例如
# `edge-gateway:8080,flows:8087`。端口号本身不代表它应该有 HTTP `/healthz`：Standalone
# 的 RocketMQ HTTP Proxy 也监听 8081，但它不是控制面探针。Compose 标签把资格与实际
# 端口发布分开声明，静态派生会验证声明的目标确实有对应端口映射。
#
# ## 静态与运行时派生
#
# `derive_probe_targets` 解析原始 Compose 文本，供没有 Docker 守护进程的静态门禁使用。
# 运行时 smoke 脚本改用 `docker compose config --format json` 和 `probe-targets.py`，以拿到
# overlay 合并和变量插值后的实际宿主端口。Compose `config` 本身不连接守护进程。
#
# ## 用法
#
#   source "$repo_root/platform/deploy/lib/probes.sh"
#   derive_probe_targets compose.cluster.yml [compose.extra.yml ...]
#
# 输出每行 `<service>\t<host_port>\t<container_port>`；`host_port` 为空串表示该服务的
# 宿主端口静态判定不了 —— 调用方**必须**把它当成失败（`probe-targets-undecidable`），
# 而不是跳过：跳过它，「无法判定」与「没有问题」在输出上就长得一样了。
#
# 解析不出任何目标时**返回非零并打印原因**，不返回空列表：空列表会被调用方读成
# 「这个拓扑本来就没有控制面服务」，而门禁的全部价值就是发现漏看。
#
# 多文件表示**合并语义**（后者叠加在前者之上），同一 service+container 只保留一条。
#
# ## profile 感知
#
# 派生默认**采集全部服务**（含带 `profiles:` 的），这样既有调用方的行为不变。
# 合并拓扑文件时，不同形态的 profile 服务会一起进来。断言某个形态时用
# `LUMO_PROBE_PROFILES` 限定（如 `cluster-compact`），
# 语义与 `docker compose --profile` 一致：无 `profiles:` 键的服务恒启用。

# awk 程序用**引号 heredoc** 读进来，而不是写成单引号字符串。
# 理由是一个具体的坑：程序里需要匹配 `'`（YAML 允许单引号字符串），而单引号字符串
# 里写不出 `'`；退而用 `\047` 这个转义在 macOS awk 上能用，但在 mawk（Ubuntu 默认
# awk）上不可靠 —— 而本函数的两个调用点一个跑 macOS、一个跑 CI。
# 用 heredoc 就没有这层编码游戏。
#
# `IFS= read -r -d ''` 在读到 EOF 时必然返回非零，所以这里必须吞掉那个状态：
# 调用方普遍开着 `set -e`。
if ! IFS= read -r -d '' LUMO_PROBE_TARGETS_AWK <<'AWK'
# 某服务在本次启用的 profile 下是否参与。PROFILE_ACTIVATED 为空 → 全采集（默认行为）。
function service_active(svc,   n, items, i, item, hit) {
  if (PROFILE_ACTIVATED == "") return 1
  # 键存在但值为空 == 该服务没有 `profiles:` 键 → 恒启用（与 docker compose 一致）。
  if (!(svc in SERVICE_PROFILES) || SERVICE_PROFILES[svc] == "") return 1
  n = split(SERVICE_PROFILES[svc], items, /[ \t]+/)
  for (i = 1; i <= n; i++) {
    item = items[i]
    gsub(/^["'\'']|["'\'']$/, "", item)     # YAML 允许带引号的 profile 名
    if (item == "") continue
    hit = index("," PROFILE_ACTIVATED ",", "," item ",")
    if (hit) return 1
  }
  return 0
}

function declare_probe_targets(svc, raw,   list, n, i, entry, parts, fields, name, port) {
  gsub(/["']/ , "", raw)
  n = split(raw, list, ",")
  for (i = 1; i <= n; i++) {
    entry = list[i]
    gsub(/^[ \t]+|[ \t]+$/, "", entry)
    fields = split(entry, parts, ":")
    name = parts[1]
    port = parts[2]
    if (fields != 2 || name !~ /^[A-Za-z0-9][A-Za-z0-9_.-]*$/ || port !~ /^[0-9]+$/ || port < 1 || port > 65535) {
      print "probe-targets: invalid probe target '" entry "' on service " svc > "/dev/stderr"
      BAD_PROBE_TARGETS = 1
      continue
    }
    if ((svc SUBSEP port) in DECLARED_PROBES && DECLARED_PROBES[svc, port] != name) {
      print "probe-targets: duplicate declared container port " port " on service " svc > "/dev/stderr"
      BAD_PROBE_TARGETS = 1
      continue
    }
    DECLARED_PROBES[svc, port] = name
  }
}

function emit(svc, raw) {
  PORT_COUNT++
  PORT_SERVICES[PORT_COUNT] = svc
  PORT_RAW[PORT_COUNT] = raw
}

function emit_port(svc, raw,   e, parts, n, last, cont, host, hp, logical) {
  if (!service_active(svc)) return
  e = raw
  gsub(/["' \t]/, "", e)             # 去掉引号与空白
  sub(/\/[a-z]+$/, "", e)            # /tcp /udp
  # Compose 的 `${VAR:-default}` 在短语法里含一个额外冒号；先保护这个分隔符，
  # 再去掉插值括号，让默认宿主端口仍作为倒数第二段解析。否则 `parts[n-1]`
  # 会变成 `${VAR` 或 `-18080}`，开发/部署拓扑里覆盖默认端口的变量会被误报成不可判定。
  gsub(/:-/, "#", e)
  gsub(/[{}]/, "", e)
  if (e == "") return
  n = split(e, parts, ":")
  if (n < 2) return                  # `- 8090`：只写容器端口、不绑宿主，不产生探针面
  last = parts[n]
  if (last !~ /^[0-9]+$/) return     # 末段不是端口号（长语法 `target:` 等）→ 不猜
  cont = last + 0
  if (!((svc SUBSEP cont) in DECLARED_PROBES)) return
  host = ""
  hp = parts[n - 1]
  if (hp ~ /[0-9]+$/) {              # 含 `$VAR#18080` 这类已保护的 Compose 默认值形态
    host = hp
    sub(/^.*[^0-9]/, "", host)
  }
  logical = DECLARED_PROBES[svc, cont]
  print logical "\t" host "\t" cont
}

BEGIN { svc = ""; inports = 0; PROFILE_ACTIVATED = ENVIRON["LUMO_PROBE_PROFILES"] }

# 服务键：缩进 2 的 `name:`（可带尾随注释）
/^  [a-z0-9][a-z0-9_-]*:[[:space:]]*(#.*)?$/ {
  svc = $0
  sub(/^  /, "", svc)
  sub(/:.*$/, "", svc)
  inports = 0
  # 服务级的 `profiles:` 键紧跟在服务键之后，落在同一缩进层（4 空格）。
  # 这里就地记录，读到 ports 时已能判定；改到 emit 里再回看会漏掉块序。
  if (!(svc in SERVICE_PROFILES)) SERVICE_PROFILES[svc] = ""
  svc_profile_line = 0
  next
}

# 记录服务的 `profiles: [a, b]`。注意只在「服务键之后、任何 ports 之前」这一段生效，
# 避免把 volume / networks 等无关块里的 profiles 误记到当前服务上。
{
  if (svc != "" && svc_profile_line == 0 && $0 ~ /^    profiles:[[:space:]]*\[/ && inports == 0) {
    rest = $0
    sub(/^    profiles:[[:space:]]*\[/, "", rest)
    sub(/\][[:space:]]*(#.*)?$/, "", rest)
    SERVICE_PROFILES[svc] = rest
    svc_profile_line = 1
    next
  }
}

# 顶层键：离开服务区
/^[A-Za-z]/ { svc = ""; inports = 0; next }

{
  if (svc == "") next

  # Probe eligibility is explicit metadata, not inferred from the numeric port.
  if ($0 ~ /^      lumo\.probe\.targets:[[:space:]]*/) {
    rest = $0
    sub(/^      lumo\.probe\.targets:[[:space:]]*/, "", rest)
    sub(/[[:space:]]+#.*$/, "", rest)
    declare_probe_targets(svc, rest)
    next
  }

  # ports: 键。两种写法都要认：
  #   ports: ["18080:8080"]        （cluster 拓扑的写法）
  #   ports:\n  - "18080:8080"     （standalone 拓扑的写法）
  if ($0 ~ /^[[:space:]]+ports:/) {
    rest = $0
    sub(/^[[:space:]]*ports:[[:space:]]*/, "", rest)
    if (rest ~ /^\[/) {
      sub(/^\[/, "", rest)
      sub(/\][[:space:]]*$/, "", rest)
      n = split(rest, items, ",")
      for (i = 1; i <= n; i++) emit(svc, items[i])
      inports = 0
    } else {
      inports = 1
    }
    next
  }

  if (inports) {
    if ($0 ~ /^[[:space:]]+-[[:space:]]/) {
      rest = $0
      sub(/^[[:space:]]+-[[:space:]]*/, "", rest)
      emit(svc, rest)
      next
    }
    if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
    inports = 0
  }
}

END {
  if (BAD_PROBE_TARGETS) exit 42
  for (port_index = 1; port_index <= PORT_COUNT; port_index++) {
    emit_port(PORT_SERVICES[port_index], PORT_RAW[port_index])
  }
}
AWK
then :; fi

# derive_probe_targets <compose 文件>...
#
# 成功时把目标打到 stdout（按已发布 host-port+container-port 去重、按 service 排序）并返回 0；
# 一个目标都没派生出来时把原因打到 stderr 并返回 1。
derive_probe_targets() {
  if [[ $# -eq 0 ]]; then
    echo "probe-targets: 需要至少一个 compose 文件" >&2
    return 1
  fi

  local file raw
  raw=""
  for file in "$@"; do
    if [[ ! -r "$file" ]]; then
      echo "probe-targets: 读不到拓扑文件 $file" >&2
      return 1
    fi
    local file_targets
    if ! file_targets="$(awk "$LUMO_PROBE_TARGETS_AWK" "$file")"; then
      return 1
    fi
    raw+="$file_targets"$'\n'
  done

  local derived
  # Full topology service 与 compact bundle alias 可以代表同一个外部端口；合并拓扑文件时
  # 只探一次该 host/container 端口。未发布端口没有稳定 host 地址，仍按 service+container 区分。
  derived="$(printf '%s' "$raw" | awk -F'\t' 'NF >= 3 && $1 != "" {
      key = $2 != "" ? "port:" $2 "\t" $3 : "service:" $1 "\t" $3
      seen[key] = $0
    }
    END { for (k in seen) print seen[k] }' | LC_ALL=C sort)"

  if [[ -z "$derived" ]]; then
    echo "probe-targets: probe-targets-not-derived —— 在 $* 里一个显式声明的控制面服务都没有派生出来" \
      "（服务需通过 lumo.probe.targets 标签声明探针目标）。" \
      "「解析器失效」与「拓扑本来就没有控制面服务」在退出码上必须分得开，所以这里直接失败。" >&2
    return 1
  fi

  printf '%s\n' "$derived"
}

# probe_target_port <service> <derive_probe_targets 的输出>
#
# 单独一条函数，是因为行为探针要按**服务名**找端口，而「按名字找不到」是一种必须
# 报出来的情况：服务被改名或从拓扑里删掉时，静默跳过就等于那条探针不再存在。
probe_target_port() {
  local service="$1" list="$2" svc host _
  while IFS=$'\t' read -r svc host _; do
    [[ "$svc" == "$service" ]] || continue
    printf '%s' "$host"
    return 0
  done <<< "$list"
  return 1
}

# ===========================================================================
# 二、HTTP 探针原语
# ===========================================================================
#
# 全部 HTTP 探测都必须带 `--noproxy '*'`，这不是可选项：探针打的是 127.0.0.1，而
# 只要环境里设了 `http_proxy`（2026-09-16 实测：开发机沙箱、不少公司网络都有），
# curl 会先把请求发给代理，代理连不上目标就回 **502**。于是探针把「服务不在」读成
# 「服务在但答错」，而真正的原因（端口上没人听）在输出里一个字都看不到——
# 一个**探测**环节引入的、把结论指向错误方向的噪声。
#
# 判据刻意不用 `curl --fail`：那会把「连不上」「超时」「HTTP 500」「HTTP 404」压成
# 同一个非零退出码，而它们的处置完全不同（前者去看容器起没起来/端口发没发布，
# 后者去看它自己的日志）。所以这里分开取 **curl 退出码** 与 **HTTP 状态码**。

# probe_once <url>
# 打印 `ok:<http 状态码>`（HTTP 层答上了，状态码是多少都不重要）或
# `transport:<curl 退出码>`（压根没答上：7=连不上、28=超时、6=解析不了主机名）。
# 返回 0 表示 HTTP 层答上了，1 表示传输层失败。
probe_once() {
  local url="$1" code rc=0
  # 退出码必须在 `if` **之前**取走：`if c; then …; fi` 在条件为假时整个 if 的退出码是 0，
  # 于是在 `fi` 之后 `$?` 已经不是 curl 的了（第一版就是这么写的，实测所有传输失败都
  # 报成 `transport:0`，看起来像「连上了」）。`|| rc=$?` 同时还让失败不触发 `set -e`。
  code="$(curl --noproxy '*' --silent --max-time "${LUMO_PROBE_TIMEOUT_SECONDS:-3}" \
    --output /dev/null --write-out '%{http_code}' "$url" 2>/dev/null)" || rc=$?
  if (( rc == 0 )); then
    printf 'ok:%s' "$code"
    return 0
  fi
  printf 'transport:%s' "$rc"
  return 1
}

# probe_once_body <url> [<curl 额外参数>...]
# 打印 `<probe_once 的结果>\t<响应体（单行）>`。响应体用于断言**内容**而不只是状态码
# （例如「503 且 reason 是 no_event_source」与「503 但原因不是它」是两件事）。
probe_once_body() {
  local result rc=0
  result="$(probe_once_body_raw "$@")" || rc=$?
  printf '%s' "$result" | tr -d '\n'
  return "$rc"
}

# Prometheus text uses line boundaries as part of its format. Preserve them
# for metric parsers instead of concatenating samples with their TYPE headers.
probe_once_body_raw() {
  local url="$1"; shift
  local out rc=0
  out="$(curl --noproxy '*' --silent --max-time "${LUMO_PROBE_TIMEOUT_SECONDS:-3}" \
    --write-out $'\n%{http_code}' "$@" "$url" 2>/dev/null)" || rc=$?
  if (( rc != 0 )); then
    printf 'transport:%s\t' "$rc"
    return 1
  fi
  local code body
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  printf 'ok:%s\t%s' "$code" "$body"
  return 0
}

# classify_probe <probe_once 的输出>
# 把结果翻成两个机器可读的词 + 一句人话，供调用方决定处置。输出三行：
#   <ok|absent|wrong>   、<detail>、<hint>
# 分开的理由写在上面「判据刻意不用 --fail」那一段。
classify_probe() {
  local result="$1" code
  case "$result" in
    ok:2*)
      printf 'ok\nhttp %s\n服务在且自认健康\n' "${result#ok:}"
      return 0 ;;
    ok:*)
      code="${result#ok:}"
      printf 'wrong\nhttp %s\n服务**在**，但答错了状态码（进程活着却不认为自己健康，去看它自己的日志）\n' "$code"
      return 0 ;;
    transport:7)
      printf 'absent\ncurl exit 7\n服务不存在：端口上没有监听（容器没起来，或宿主端口没发布）\n'
      return 0 ;;
    transport:28)
      printf 'absent\ncurl exit 28\n连接超时：端口上有东西在听但不回应（进程卡死？）\n'
      return 0 ;;
    transport:6)
      printf 'absent\ncurl exit 6\n主机名解析不了（探针目标写错了？）\n'
      return 0 ;;
    transport:*)
      printf 'absent\ntransport %s\n连接失败（curl 退出码 %s）\n' "${result#transport:}" "${result#transport:}"
      return 0 ;;
  esac
  printf 'wrong\n无法分类\n探针输出不是预期的形态：%s\n' "$result"
  return 0
}

# wait_healthz <service> <host_port> [<尝试次数>]
# 轮询 `/healthz` 直到 2xx；超时后按 classify_probe 的结果打印**区分过**的失败文案。
wait_healthz() {
  local service="$1" host_port="$2" attempts="${3:-30}"
  local url="http://127.0.0.1:${host_port}/healthz"
  local attempt result
  for attempt in $(seq 1 "$attempts"); do
    result="$(probe_once "$url")" || true
    case "$result" in
      ok:2*) echo "smoke: ${service} /healthz ok"; return 0 ;;
    esac
    sleep 2
  done
  local kind detail hint
  {
    read -r kind
    read -r detail
    read -r hint
  } <<< "$(classify_probe "$result")"
  echo "smoke: FAIL: ${service} ${hint}（${detail}）: $url" >&2
  return 1
}

# ===========================================================================
# 三、正文解析原语（**刻意避开管道**）
# ===========================================================================
#
# ## 为什么不写 `count="$(… | grep -c …)"`
#
# 因为调用方普遍开着 `set -euo pipefail`，而 `grep` 在**零命中**时的退出码是 1 ——
# pipefail 让整条管道的退出码也变成 1，于是那个赋值语句返回 1，`set -e` 让脚本**当场
# 退出且什么都不打印**。实测（2026-09-16）：路由表为空的场景里，探针应当在退出前打印
# 那条「路由表是空的」FAIL 文案，实际却是静默退出 1 —— 探针把**最该被看见**的那种
# 缺陷（配置空了）报成了「没有任何解释的失败」。
#
# 所以正文解析一律走纯 bash 的字符串操作：没有子进程、没有退出码可被 pipefail 放大。

# string_count <子串> <正文>：返回出现次数。零次返回 0（不是失败）——「出现 0 次」是
# 一个**结论**，不是一个错误，[[]] 的语义在这里刚好。
string_count() {
  local needle="$1" haystack="$2" count=0
  while [[ "$haystack" == *"$needle"* ]]; do
    haystack="${haystack#*"$needle"}"
    count=$((count + 1))
  done
  printf '%s' "$count"
}

# metric_value <指标名> <Prometheus 文本>：取以该名字开头的第一条序列的值。
# 命中返回 0 并把值打到 stdout（可能是 0 / 1e+06 / -1 等）；没命中返回 1。
#
# 判据是「行首就是这个名字」而不是「正文里含这个子串」：`# HELP <名字> …` 这种注释行
# 也含这个名字，用子串判定会把「只有 HELP 没有样本」读成「指标在」——而那恰恰是
# 「注册了但从来没写过值」，与「装配好了」不是一回事。
#
# 序列行有两种形态，**必须都在**（第一版漏了第二种，于是无标签的 gauge 一律被判成
# 「没装配」——一个把结论指向反方向的假失败）：
#   `<name> 0`               无标签
#   `<name>{a="b"} 0`        带标签
# `#TYPE` / `#HELP` 行以 `#` 开头，天然不匹配。
metric_value() {
  local name="$1" text="$2" line
  while IFS= read -r line; do
    case "$line" in
      "$name"[[:space:]]*|"$name"{*)
        printf '%s' "${line##* }"
        return 0 ;;
    esac
  done <<< "$text"
  return 1
}

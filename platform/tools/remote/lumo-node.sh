#!/bin/sh
# lumo 服务端安装包的启动入口（打包时复制为 <包根>/bin/lumo-node）。POSIX sh。
#   lumo-node run            前台启动 dsh-node（systemd ExecStart / nohup 使用）
#   lumo-node --version      输出 VERSION 中的 version 与 dsh_sha，用于安装自检
#   lumo-node --healthcheck  校验 /lumo/healthz 的服务身份、版本、执行依赖与就绪状态
# 环境变量（可写在 <root>/lumo.env）：LUMO_WEB_PORT（默认 7420，与 SSH 隧道 LUMO_REMOTE_PORT 一致）、
# LUMO_DSH_PROFILE（默认 web）、LUMO_NODE_BIN（默认 PATH 中的 node）。
set -eu
here="$(cd "$(dirname "$0")/.." && pwd -P)"
app="$here/app"
port="${LUMO_WEB_PORT:-7420}"
default_node="node"
[ ! -x "$app/runtime/node" ] || default_node="$app/runtime/node"
node_bin="${LUMO_NODE_BIN:-$default_node}"

case "${1:-run}" in
  --version)
    v="$(sed -n 's/^version=//p' "$here/VERSION")"; d="$(sed -n 's/^dsh_sha=//p' "$here/VERSION")"
    [ -n "$v" ] && [ -n "$d" ] || exit 1
    command -v "$node_bin" >/dev/null 2>&1 || { echo "node not found" >&2; exit 1; }
    [ -f "$app/platform/data-plane/dsh-node/src/index.ts" ] || [ -f "$app/runtime/dsh-node/src/index.ts" ] || { echo "dsh-node missing" >&2; exit 1; }
    echo "lumo-server $v dsh $d"
    ;;
  --healthcheck)
    v="$(sed -n 's/^version=//p' "$here/VERSION")"; d="$(sed -n 's/^dsh_sha=//p' "$here/VERSION")"
    exec "$node_bin" --input-type=module - "$port" "$v" "$d" <<'JS'
const [port, version, dshSha] = process.argv.slice(2)
try {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('invalid port')
  if (!/^[0-9A-Za-z.+-]{1,40}$/.test(version) || !/^[0-9a-f]{40}$/.test(dshSha)) throw new Error('invalid release metadata')
  const response = await fetch(`http://127.0.0.1:${port}/lumo/healthz`, { redirect: 'error', signal: AbortSignal.timeout(3000) })
  if (response.status !== 200) throw new Error(`health HTTP ${response.status}`)
  const reader = response.body.getReader(); let text = '', bytes = 0
  for (;;) {
    const item = await reader.read(); if (item.done) break
    bytes += item.value.length; if (bytes > 16384) { await reader.cancel(); throw new Error('health response too large') }
    text += new TextDecoder().decode(item.value)
  }
  const health = JSON.parse(text)
  if (health.schema !== 1 || health.service !== 'lumo-server' || health.version !== version || health.dshSha !== dshSha
    || health.ready !== true || health.executionReady !== true || !health.dependencies
    || !Object.keys(health.dependencies).length || Object.values(health.dependencies).some(value => value !== true)) throw new Error('service identity, version or readiness mismatch')
} catch (error) { console.error(`health: ${error.message}`); process.exitCode = 1 }
JS
    ;;
  run)
    export LUMO_SERVER_VERSION="$(sed -n 's/^version=//p' "$here/VERSION")"
    export LUMO_SERVER_DSH_SHA="$(sed -n 's/^dsh_sha=//p' "$here/VERSION")"
    export LUMO_WEB_PORT="$port"
    export LUMO_DSH_PROFILE="${LUMO_DSH_PROFILE:-web}"
    export NODE_ENV="${NODE_ENV:-production}"
    export LUMO_DEPLOYMENT_MODE="${LUMO_DEPLOYMENT_MODE:-standalone}"
    if [ -x "$app/runtime/lumo-runtime.sh" ]; then exec "$app/runtime/lumo-runtime.sh"; fi
    export LUMO_BUNDLED_SKILLS_ROOT="${LUMO_BUNDLED_SKILLS_ROOT:-$app/platform/upstream/skills}"
    cd "$app/platform/data-plane/dsh-node"
    exec "$node_bin" "$app/platform/data-plane/dsh-node/node_modules/tsx/dist/cli.mjs" src/index.ts
    ;;
  *) echo "usage: lumo-node run|--version|--healthcheck" >&2; exit 2 ;;
esac

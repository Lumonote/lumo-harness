#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/../.." && pwd)"
app="${script_dir}/target/debug/bundle/macos/Lumo.app/Contents/MacOS/lumo-desktop"

if [[ ! -x "${app}" ]]; then
  echo "Lumo.app 不存在，请先在 platform/desktop 执行：cargo tauri build --debug --bundles app" >&2
  exit 1
fi

# local-runtime.sh owns the shared cached build; do not build Web a second time.

export LUMO_LOCAL_RUNTIME="${script_dir}/local-runtime.sh"
export LUMO_LOCAL_WEB_PORT="${LUMO_LOCAL_WEB_PORT:-3080}"
export LUMO_SQLITE_PATH="${LUMO_SQLITE_PATH:-${HOME}/Library/Application Support/Lumo/lumo.sqlite}"
export DSH_HOME="${DSH_HOME:-${HOME}/Library/Application Support/Lumo/dsh}"

echo "Lumo 本地单机预览"
echo "SQLite: ${LUMO_SQLITE_PATH}"
echo "运行时: ${repo_root}/platform/data-plane/dsh-node"
exec "${app}"

#!/usr/bin/env bash
# Native Linux only. prepare fetches dependencies. package and verify work offline.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
desktop="$PWD"
upstream="$desktop/../../deepseek-harness"
mode="${1:-all}"
if [[ $(uname -sm) != "Linux x86_64" ]] || ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
  echo "Linux 桌面包必须在 x86_64 glibc 宿主构建和验收" >&2
  exit 1
fi
export CARGO_TARGET_DIR="$desktop/target"
export LUMO_DSH_SOURCE_ROOT="$upstream"
export LUMO_RUNTIME_NODE_VERSION=24.22.3
unset LUMO_DESKTOP_TARGET LUMO_RUNTIME_NODE
version=$(node -p "require('./tauri.conf.json').version")
deb="$CARGO_TARGET_DIR/release/bundle/deb/Lumo_${version}_amd64.deb"
report="$CARGO_TARGET_DIR/linux-desktop"
mkdir -p "$report"

prepare_linux() {
  [[ "$(node -v)" == "v$LUMO_RUNTIME_NODE_VERSION" ]] || { echo "Node v$LUMO_RUNTIME_NODE_VERSION required" >&2; exit 1; }
  [[ "$(git -C "$upstream" rev-parse HEAD)" == "$(node ../tools/resolve-upstream-ref.mjs)" ]]
  [[ -z "$(git -C "$upstream" status --porcelain --untracked-files=no)" ]]
  node ../dsh-overrides/check-compatibility.mjs "$upstream"
  (cd "$upstream" && corepack pnpm install --frozen-lockfile)
  (cd .. && corepack pnpm install --frozen-lockfile)
  node ../tools/prepare-source-plugins.mjs
  uv python install 3.13
  local python ppt venv
  python=$(uv python find --managed-python 3.13)
  LUMO_PPT_BOOTSTRAP_PYTHON="$python" bash ../upstream/install-components.sh --snapshots-only
  ppt="../upstream/skills/ppt-master"
  venv="$ppt/.venv-linux-x64"
  "$python" -m venv "$venv"
  "$venv/bin/python" -m pip install --only-binary=:all: -c ../upstream/ppt-constraints.txt -r "$ppt/requirements.txt"
  "$venv/bin/python" -m pip check
  # before-build stages the actual desktop plugins, pinned Node, Python, skills and native modules.
  LUMO_DESKTOP_TARGET=linux-x64 cargo tauri build --no-bundle -- --locked
  [[ -z "$(git -C "$upstream" status --porcelain --untracked-files=no)" ]]
  sha256sum target/release/lumo-desktop tauri.conf.json tauri.linux.conf.json Cargo.lock ../dsh-pin.json > "$report/prepared.sha256"
  find lumo-runtime -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > "$report/runtime.sha256"
}

package_linux() {
  sha256sum --check "$report/prepared.sha256"
  find lumo-runtime -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | cmp "$report/runtime.sha256" -
  node --input-type=module -e "import {checkRuntimeManifest} from './verify-linux.mjs'; checkRuntimeManifest('./lumo-runtime')"
  CARGO_NET_OFFLINE=true cargo tauri bundle --bundles deb
  [[ -s "$deb" ]] || { echo "未生成 $deb" >&2; exit 1; }
  (cd "$(dirname "$deb")" && sha256sum "$(basename "$deb")" > "$(basename "$deb").sha256")
}

verify_linux() {
  local file="$1"
  (cd "$(dirname "$file")" && sha256sum --check "$(basename "$file").sha256")
  xvfb-run -a dbus-run-session -- node verify-linux.mjs "$file" "$report/verification.json"
}

case "$mode" in
  prepare) prepare_linux ;;
  package) package_linux ;;
  verify) verify_linux "${2:-$deb}" ;;
  all) prepare_linux; package_linux; verify_linux "$deb" ;;
  *) echo "usage: bash build-linux.sh [prepare|package|verify [ABSOLUTE_DEB_PATH]|all]" >&2; exit 64 ;;
esac

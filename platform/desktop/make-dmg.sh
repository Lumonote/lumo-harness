#!/usr/bin/env bash
# 把 release Lumo.app 打成压缩 dmg。
# tauri 的 dmg bundler（create-dmg）会用 AppleScript 让 Finder 摆图标，没有 GUI
# 自动化权限的环境（CI / 代理沙箱）必挂在 -10004「发生权限违例」。本脚本只做内容：
# Lumo.app + /Applications 拖放链接，UDZO 压缩，全程不碰 Finder。
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app="${script_dir}/target/release/bundle/macos/Lumo.app"
version="$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "${script_dir}/tauri.conf.json" | head -1)"
arch="$(uname -m)"
[ "${arch}" = "arm64" ] && arch="aarch64" || arch="x64"
dmg_dir="${script_dir}/target/release/bundle/dmg"
signing_mode="$(node "${script_dir}/release-desktop.mjs" mode)"
suffix=""
[[ "${signing_mode}" == "unsigned" ]] && suffix="-unsigned"
dmg="${dmg_dir}/Lumo_${version}_${arch}${suffix}.dmg"

if [[ ! -d "${app}" ]]; then
  echo "Lumo.app 不存在，请先在 platform/desktop 执行：cargo tauri build --bundles app" >&2
  exit 1
fi

# Signed builds require certificate signing and notarization before copying the
# .app into the disk image. Unsigned builds retain the application's ad-hoc signature.
if [[ "${signing_mode}" == "signed" ]]; then
  node "${script_dir}/release-desktop.mjs" app "${app}"
else
  # The Rust linker signs only the executable. Seal the completed local bundle
  # so its Info.plist and resources are covered as well; this is not notarization.
  codesign --force --sign - "${app}"
  codesign --verify --strict "${app}"
fi

staging="$(mktemp -d)"
trap 'rm -rf "${staging}" 2>/dev/null || true' EXIT
# APFS clonefile 秒级完成且不占额外空间；非 APFS 回退 ditto。
cp -Rc "${app}" "${staging}/Lumo.app" 2>/dev/null || ditto "${app}" "${staging}/Lumo.app"
ln -s /Applications "${staging}/Applications"

mkdir -p "${dmg_dir}"
rm -f "${dmg}"
hdiutil create -srcfolder "${staging}" -volname "Lumo" -fs HFS+ -format UDZO -ov "${dmg}"
node "${script_dir}/release-desktop.mjs" installer "${dmg}"
echo "dmg 完成：${dmg}（$(du -h "${dmg}" | cut -f1)）"

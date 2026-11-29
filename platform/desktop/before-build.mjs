import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureWindowsIcon } from './windows-icon.mjs'

const desktopRoot = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(desktopRoot, '..', '..')

function run(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} 执行失败：${String(result.status ?? result.signal)}`)
}

// macOS 需要由 CoreGraphics 生成 icns；Windows 直接复用已提交的 PNG 图标，
// 不让 Tauri 的 beforeBuildCommand 依赖 bash、swiftc 或 iconutil。
if (process.env.LUMO_RELEASE_SIGNING_REQUIRED === '1') run(process.execPath, [resolve(desktopRoot, 'release-desktop.mjs'), 'preflight'])
if (process.platform === 'darwin') run('sh', [resolve(desktopRoot, 'make-icons.sh')])
ensureWindowsIcon(desktopRoot)
run(process.execPath, [resolve(desktopRoot, 'build-runtime.mjs')])

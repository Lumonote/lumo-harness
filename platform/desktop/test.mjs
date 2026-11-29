import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureWindowsIcon } from './windows-icon.mjs'

// Unit tests embed the checked-in static assets and do not build/package a runtime.
export function runDesktopTests({ root = fileURLToPath(new URL('.', import.meta.url)), args = [], env = process.env, run = spawnSync } = {}) {
  // cargo test bypasses Tauri's beforeBuildCommand; tauri-build still needs an ICO.
  ensureWindowsIcon(root)
  const config = readFileSync(join(root, 'tauri.test.conf.json'), 'utf8')
  return run('cargo', ['test', '--locked', ...args], {
    cwd: root, stdio: 'inherit', env: { ...env, TAURI_CONFIG: config },
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runDesktopTests({ args: process.argv.slice(2) })
  if (result.error) console.error(result.error.message)
  process.exitCode = result.status ?? 1
}

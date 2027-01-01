import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { spawnStdioTransport, stopWindowsProcessTree } from '../src/stdio.ts'
import { CLI_RECIPES } from '../src/cli-install-catalog.ts'
import { installedCommand } from '../src/cli-install-runner.ts'

it.each(['nonzero', 'error', 'timeout', 'success'] as const)('bounds Windows taskkill and handles %s', async outcome => {
  vi.useFakeTimers()
  try {
    const child = { pid: 123, kill: vi.fn() } as unknown as ChildProcess
    const killer = Object.assign(new EventEmitter(), { unref: vi.fn(), kill: vi.fn() })
    const spawner = vi.fn(() => killer as unknown as ChildProcess)
    stopWindowsProcessTree(child, spawner)
    expect(spawner).toHaveBeenCalledWith('taskkill.exe', ['/PID', '123', '/T', '/F'], expect.objectContaining({ shell: false }))
    if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(3000)
    else if (outcome === 'error') killer.emit('error', new Error('missing'))
    else killer.emit('close', outcome === 'success' ? 0 : 1)
    expect(child.kill).toHaveBeenCalledTimes(outcome === 'success' ? 0 : 1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(child.kill).toHaveBeenCalledTimes(outcome === 'success' ? 0 : 1)
    if (outcome === 'timeout') expect(killer.kill).toHaveBeenCalledWith('SIGKILL')
  } finally { vi.useRealTimers() }
})

it('uses the maintained Codex adapter and resolves old managed Windows installs', () => {
  const recipe = CLI_RECIPES.find(r => r.engineId === 'codex-acp')!
  expect(recipe.packageName).toBe('@agentclientprotocol/codex-acp')
  const dir = mkdtempSync(join(tmpdir(), 'lumo-old-adapter-')), root = join(dir, 'node_modules/@zed-industries/codex-acp')
  try {
    mkdirSync(root, { recursive: true }); writeFileSync(join(root, 'package.json'), JSON.stringify({ bin: { 'codex-acp': 'cli.js' } })); writeFileSync(join(root, 'cli.js'), '')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try { expect(installedCommand(recipe, dir)).toMatchObject({ bin: process.execPath, args: [join(root, 'cli.js')] }) } finally { Object.defineProperty(process, 'platform', platform) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
it.skipIf(process.platform === 'win32').each(['close', 'parent-exit'] as const)('reaps a resistant native descendant after %s', async mode => {
  const dir = mkdtempSync(join(tmpdir(), 'lumo-stdio-tree-')), marker = join(dir, 'writes'), pidFile = join(dir, 'child-pid')
  const descendant = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>require('node:fs').appendFileSync(${JSON.stringify(marker)},'.'),20)`
  // The descendant must start writing before its parent exits, even on a busy worker.
  const exitWhenReady = `setInterval(()=>{if(require('node:fs').existsSync(${JSON.stringify(marker)}))process.exit(0)},20)`
  const launcher = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'inherit'});${mode === 'parent-exit' ? exitWhenReady : 'setInterval(()=>{},100)'}`
  const transport = spawnStdioTransport({ bin: process.execPath, args: ['-e', launcher], cwd: dir, env: { ...process.env } as Record<string, string> })
  let childPid: number | undefined
  try {
    await vi.waitFor(() => { expect(statSync(marker).size).toBeGreaterThan(0) }, { timeout: 3000 }); childPid = Number(readFileSync(pidFile, 'utf8'))
    if (mode === 'close') transport.close()
    await vi.waitFor(() => expect(() => process.kill(childPid!, 0)).toThrow(), { timeout: 5000, interval: 50 })
    const size = statSync(marker).size; await delay(80); expect(statSync(marker).size).toBe(size)
    expect(() => process.kill(process.pid, 0)).not.toThrow()
  } finally {
    transport.close(); if (childPid) { try { process.kill(childPid, 'SIGKILL') } catch {} }
    if (transport.pid) { try { process.kill(-transport.pid, 'SIGKILL') } catch {} }
    rmSync(dir, { recursive: true, force: true })
  }
}, 10000)

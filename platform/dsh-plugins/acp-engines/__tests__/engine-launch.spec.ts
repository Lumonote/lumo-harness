import { spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BUILTIN_ENGINES, EngineRegistry, engineEnv } from '../src/registry.ts'
import { spawnStdioTransport } from '../src/stdio.ts'

const directories: string[] = []
afterEach(() => { vi.unstubAllEnvs(); directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })) })

describe('desktop engine launch environment', () => {
  it.skipIf(process.platform === 'win32')('keeps system commands reachable when the GUI provides no PATH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lumo-cli-system-path-')); directories.push(dir)
    const bin = join(dir, 'tool')
    writeFileSync(bin, '#!/usr/bin/env node\nprocess.stdout.write(require("node:child_process").execFileSync("uname", ["-s"]))\n', { mode: 0o700 })
    const env = engineEnv(BUILTIN_ENGINES.find(engine => engine.id === 'workbuddy')!, {}, dir)
    const result = spawnSync(bin, [], { env, encoding: 'utf8', timeout: 5000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toMatch(/Darwin|Linux|BSD|SunOS/u)
  })
  it.skipIf(process.platform === 'win32')('runs an installed Node CLI with only the GUI system PATH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lumo-cli-path-')); directories.push(dir)
    const bin = join(dir, 'tool')
    writeFileSync(bin, '#!/usr/bin/env node\nconsole.log("ready")\n', { mode: 0o700 })
    const env = engineEnv(BUILTIN_ENGINES.find(engine => engine.id === 'workbuddy')!, { PATH: '/usr/bin:/bin' }, dir)
    const result = spawnSync(bin, [], { env, encoding: 'utf8', timeout: 5000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('ready')
    expect(env.PATH!.split(delimiter)).toContain(dirname(process.execPath))
  })
  it('uses the installed Claude CLI for its ACP adapter and preserves an explicit override', () => {
    vi.stubEnv('CLAUDE_CODE_EXECUTABLE', '')
    const registry = new EngineRegistry(BUILTIN_ENGINES, new Set(), { home: '/fixture', pathEnv: '', isExecutable: file => ['/fixture/.local/bin/claude', '/opt/homebrew/bin/claude-agent-acp'].includes(file) })
    expect(registry.resolve('claude-code')).toMatchObject({ definition: { env: { CLAUDE_CODE_EXECUTABLE: '/fixture/.local/bin/claude' } } })
    vi.stubEnv('CLAUDE_CODE_EXECUTABLE', '/explicit/claude')
    const resolved = registry.resolve('claude-code')
    expect('error' in resolved).toBe(false)
    if (!('error' in resolved)) expect(engineEnv(resolved.definition).CLAUDE_CODE_EXECUTABLE).toBe('/explicit/claude')
  })
  it('keeps managed companions and the host runtime on PATH', () => {
    const registry = new EngineRegistry(BUILTIN_ENGINES, new Set(), { isExecutable: () => false, managed: id => id === 'claude-code' ? { bin: '/managed/bin/claude-agent-acp', args: [], pathDir: '/managed/bin' } : undefined })
    const resolved = registry.resolve('claude-code')
    if ('error' in resolved) throw new Error(resolved.error)
    const env = engineEnv(resolved.definition, { PATH: '/usr/bin', LUMO_PG_DSN: 'private' }, dirname(resolved.bin))
    expect(env.PATH!.split(delimiter)).toEqual(expect.arrayContaining(['/managed/bin', dirname(process.execPath), '/usr/bin']))
    expect(env.LUMO_PG_DSN).toBeUndefined()
  })
  it('finds the real Claude CLI installed alongside a Lumo-managed ACP adapter', () => {
    vi.stubEnv('CLAUDE_CODE_EXECUTABLE', '')
    // A managed npm install (see CLI_RECIPES' `claude-code` companion package) puts the real
    // `claude` CLI next to the adapter binary, not on the system PATH.
    const registry = new EngineRegistry(BUILTIN_ENGINES, new Set(), {
      isExecutable: file => file === '/managed/bin/claude',
      managed: id => id === 'claude-code' ? { bin: '/managed/bin/claude-agent-acp', args: [], pathDir: '/managed/bin' } : undefined,
    })
    expect(registry.resolve('claude-code')).toMatchObject({ definition: { env: { CLAUDE_CODE_EXECUTABLE: '/managed/bin/claude' } } })
  })
})

describe('startup diagnostics', () => {
  it('waits for stderr to drain, redacts credentials and preserves the reason for late subscribers', () => {
    const child = Object.assign(new EventEmitter(), { pid: 123, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() })
    const transport = spawnStdioTransport({ bin: '/tool', args: [], cwd: '/', env: {} }, () => child as unknown as ChildProcess)
    const closed = vi.fn(); transport.onClose(closed)
    child.emit('exit', 127, null)
    child.stderr.write('env: node: No such file or directory\nAPI_KEY=private-value\n')
    child.emit('close', 127, null)
    expect(closed).toHaveBeenCalledTimes(1)
    const reason = closed.mock.calls[0]![0] as string
    expect(reason).toContain('code=127')
    expect(reason).toContain('node: No such file')
    expect(reason).not.toContain('private-value')
    const late = vi.fn(); transport.onClose(late)
    expect(late).toHaveBeenCalledWith(reason)
  })
})

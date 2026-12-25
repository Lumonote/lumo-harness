import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CLI_RECIPES } from '../src/cli-install-catalog.ts'
import { installedCommand } from '../src/cli-install-runner.ts'
import { ManagedCliTools } from '../src/managed-cli.ts'
import { EngineRegistry, engineEnv } from '../src/registry.ts'

const roots: string[] = []
function root() {
  const path = mkdtempSync(join(tmpdir(), 'lumo-engines-'))
  roots.push(path)
  return path
}
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { force: true, recursive: true }) })

describe('additional ACP tools', () => {
  it.each([
    ['openclaw', 'openclaw', ['acp']],
    ['oh-my-pi', 'omp', ['acp']],
    ['hermes', 'hermes', ['acp']],
    ['hermes', 'hermes-acp', []],
  ] as const)('detects installed %s via %s', (id, binary, args) => {
    const bin = join('/fixture/.local/bin', binary)
    const registry = new EngineRegistry(undefined, undefined, { home: '/fixture', pathEnv: '', isExecutable: path => path === bin })
    expect(registry.resolve(id)).toMatchObject({ bin, args, definition: { protocol: 'acp', integration: 'native' } })
  })

  it('requires Pi and pi-acp and adds a separately installed Pi to the adapter PATH', () => {
    const pi = join('/fixture/.local/bin', 'pi')
    const bin = join('/opt/homebrew/bin', 'pi-acp')
    const tools = new Set([bin])
    const registry = new EngineRegistry(undefined, undefined, { home: '/fixture', pathEnv: '', isExecutable: path => tools.has(path) })
    expect(registry.resolve('pi')).toMatchObject({ error: expect.stringContaining('Pi CLI') })
    tools.add(pi)
    const resolved = registry.resolve('pi')
    if ('error' in resolved) throw new Error(resolved.error)
    expect(resolved).toMatchObject({ bin, args: [], definition: { integration: 'community-adapter' } })
    expect(engineEnv(resolved.definition).PATH!.split(delimiter)).toContain(join('/fixture/.local/bin'))
  })

  it('links to the official Hermes installer without offering the unrelated npm wrapper', () => {
    expect(new ManagedCliTools(root()).view('hermes').supported).toBe(false)
    expect(new EngineRegistry().get('hermes')?.homepage).toBe('https://hermesagent.com/docs/getting-started/installation')
  })

  it.skipIf(process.platform === 'win32').each([
    ['openclaw', 'openclaw', 'openclaw', [], ['acp']],
    ['pi', 'pi-acp', 'pi-acp', ['@earendil-works/pi-coding-agent'], []],
    ['oh-my-pi', 'omp', '@oh-my-pi/pi-coding-agent', ['bun'], ['acp']],
  ] as const)('installs and activates %s with its companion binaries', async (id, binary, packageName, companions, args) => {
    const cli = new ManagedCliTools(root(), {
      freeSpace: () => 8 * 1024 ** 3,
      install: async ({ recipe, directory }) => {
        expect(recipe.packageName).toBe(packageName)
        expect(recipe.companions ?? []).toEqual(companions)
        const dir = join(directory, 'bin')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, binary), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
        if (companions.length) {
          expect(() => installedCommand(recipe, directory)).toThrow('缺少')
          writeFileSync(join(dir, id === 'pi' ? 'pi' : 'bun'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
        }
        return '1.0.0'
      },
    })
    cli.start(id, { requestId: randomUUID(), action: 'install', version: 'latest' })
    await cli.idle()
    const tool = cli.view(id)
    expect(tool.job?.status).toBe('succeeded')
    const registry = new EngineRegistry(undefined, undefined, { managed: engine => cli.resolve(engine) })
    expect(registry.resolve(id)).toMatchObject({ bin: tool.executable, args })
  })

  it('uses the vendored Bun executable when launching the Windows npm entry for omp', () => {
    const recipe = CLI_RECIPES.find(r => r.engineId === 'oh-my-pi')!
    const dir = root(), pkg = join(dir, 'node_modules', recipe.packageName!)
    const bun = join(dir, 'node_modules/bun/bin/bun.exe')
    mkdirSync(pkg, { recursive: true })
    mkdirSync(join(dir, 'node_modules/bun/bin'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { omp: 'cli.js' } }))
    writeFileSync(join(pkg, 'cli.js'), '')
    writeFileSync(bun, '')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try { expect(installedCommand(recipe, dir)).toMatchObject({ bin: bun, args: [join(pkg, 'cli.js')] }) }
    finally { Object.defineProperty(process, 'platform', platform) }
  })
})

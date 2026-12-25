import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { CLI_RECIPES } from '../src/cli-install-catalog.ts'
import { ManagedCliTools } from '../src/managed-cli.ts'
import { EngineRegistry } from '../src/registry.ts'

const roots: string[] = []
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lumo vendor-'))
  roots.push(root)
  const cli = new ManagedCliTools(join(root, 'tools'), { freeSpace: () => 10 * 1024 ** 3 })
  const start = (version = 'latest') => cli.start('antigravity', { requestId: randomUUID(), action: 'install', version })
  return { cli, start, root }
}
afterEach(() => {
  vi.unstubAllGlobals()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('uses the official Grok Build npm package and the desktop WorkBuddy download', () => {
  const { cli } = fixture()
  expect(CLI_RECIPES.find(recipe => recipe.engineId === 'grok-build')).toMatchObject({
    method: 'npm', packageName: '@xai-official/grok', binary: 'grok', allowScripts: ['@xai-official/grok'],
  })
  expect(new EngineRegistry().get('workbuddy')?.homepage).toBe('https://www.workbuddy.cn/')
  expect(cli.view('workbuddy').supported).toBe(false)
})

it('allows only the latest Antigravity release and rejects non-vendor downloads', async () => {
  const { cli, start } = fixture()
  const fetch = vi.fn(async () => Response.json({ version: '1.6.4', url: 'https://example.invalid/rogue.tar.gz', sha512: '0'.repeat(128) }))
  vi.stubGlobal('fetch', fetch)
  expect(cli.view('antigravity')).toMatchObject({ latestOnly: true, supported: true })
  expect(() => start('1.6.4')).toThrow('最新版本')
  start()
  await cli.idle()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(cli.view('antigravity').job).toMatchObject({ status: 'failed', error: expect.stringContaining('发行清单') })
})

it.skipIf(process.platform === 'win32')('verifies the Google archive, installs only agy and preserves it on a bad checksum', async () => {
  const { cli, start, root } = fixture()
  writeFileSync(join(root, 'antigravity'), '#!/bin/sh\necho "$*" >> checks\n', { mode: 0o700 })
  writeFileSync(join(root, 'unused'), 'unrelated')
  const archive = execFileSync('/usr/bin/tar', ['-czf', '-', '-C', root, 'antigravity', 'unused'])
  const url = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-1234/darwin-arm/cli_mac_arm64.tar.gz'
  let sha512 = createHash('sha512').update(archive).digest('hex')
  vi.stubGlobal('fetch', vi.fn(async (request: string) => request === url
    ? new Response(new Uint8Array(archive))
    : Response.json({ version: '1.6.4', url, sha512 })))
  start()
  await cli.idle()
  expect(cli.view('antigravity').job?.status).toBe('succeeded')
  const executable = cli.view('antigravity').executable!
  const directory = dirname(dirname(executable))
  expect(readFileSync(join(directory, 'checks'), 'utf8')).toBe('--version\nacp --help\n')
  expect(existsSync(join(directory, 'bin/unused'))).toBe(false)
  expect(existsSync(join(directory, '.installer-home'))).toBe(false)
  const registry = new EngineRegistry(undefined, undefined, { managed: id => cli.resolve(id) })
  expect(registry.resolve('antigravity')).toMatchObject({ bin: executable, args: ['acp'] })
  sha512 = '0'.repeat(128)
  start()
  await cli.idle()
  expect(cli.view('antigravity').job).toMatchObject({ status: 'failed', error: expect.stringContaining('SHA-512') })
  expect(cli.view('antigravity').executable).toBe(executable)
})

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveInteractiveCli } from '../src/interactive-cli.ts'
import { EngineRegistry } from '../src/registry.ts'

const roots: string[] = []
function fixture(files: Record<string, string>, disabled: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'lumo interactive-'))
  roots.push(dir)
  const register = (name: string) => writeFileSync(join(dir, name), '', { mode: 0o700 })
  Object.values(files).forEach(register)
  const registry = new EngineRegistry(undefined, new Set(disabled), {
    home: dir, pathEnv: '', isExecutable: () => false,
    managed: id => files[id] ? { bin: join(dir, files[id]!), args: ['injected'] } : undefined,
  })
  return { dir, registry, register }
}
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it.each([
  ['codex', 'codex', []], ['gemini', 'gemini', []], ['github-copilot', 'copilot', []],
  ['codebuddy', 'codebuddy', []], ['trae', 'traecli', []], ['kiro', 'kiro-cli', ['chat']],
  ['grok-build', 'grok', []], ['antigravity', 'agy', []], ['openclaw', 'openclaw', ['tui']],
  ['oh-my-pi', 'omp', []], ['hermes', 'hermes', []], ['opencode', 'opencode', []],
  ['qwen-code', 'qwen', []], ['qoder', 'qodercli', []], ['kimi-code', 'kimi', []],
  ['minimax-code', 'mcode', []], ['kilo', 'kilo', []], ['muse', 'muse', []],
] as const)('resolves %s without forwarding ACP or caller-supplied arguments', (id, name, args) => {
  const { dir, registry } = fixture({ [id]: name })
  vi.stubEnv('PATH', ['.', 'relative', '/unrelated/host/path', dirname(process.execPath)].join(delimiter))
  vi.stubEnv('LUMO_CONTROL_PLANE_TOKEN', 'secret')
  const result = resolveInteractiveCli(id, registry)
  expect(result).toMatchObject({ bin: join(dir, name), args })
  expect(Object.keys(result!.env)).toEqual(['PATH'])
  expect(result!.env.PATH!.split(delimiter)).toEqual([dir, dirname(process.execPath), ...(process.platform === 'win32' ? [] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'])].filter((item, i, a) => a.indexOf(item) === i))
})

it.each([['claude-code', 'claude-agent-acp', 'claude'], ['pi', 'pi-acp', 'pi']])('requires the interactive companion for %s', (id, adapter, companion) => {
  vi.stubEnv('CLAUDE_CODE_EXECUTABLE', undefined)
  const { dir, registry, register } = fixture({ [id]: adapter })
  expect(resolveInteractiveCli(id, registry)).toBeUndefined()
  register(companion)
  expect(resolveInteractiveCli(id, registry)).toMatchObject({ bin: join(dir, companion), args: [] })
})

it('honors both disabled flags for the Codex adapter and never runs the adapter', () => {
  const files = { 'codex-acp': 'codex-acp', codex: 'codex' }
  const { dir, registry } = fixture(files)
  expect(resolveInteractiveCli('codex-acp', registry)).toMatchObject({ bin: join(dir, 'codex'), args: [] })
  for (const disabled of ['codex', 'codex-acp']) expect(resolveInteractiveCli('codex-acp', fixture(files, [disabled]).registry)).toBeUndefined()
})

it('rejects disabled, missing, desktop-only, dynamic, mismatched and shell-like entries', () => {
  vi.stubEnv('CLAUDE_CODE_EXECUTABLE', undefined)
  const { registry } = fixture({ 'claude-code': 'npx', 'grok-build': 'npx', codex: 'codex', workbuddy: 'codebuddy', zcode: 'zcode-acp', 'deepseek-harness': 'dsh' }, ['codex'])
  for (const id of ['claude-code', 'grok-build', 'gemini', 'codex', 'workbuddy', 'zcode', 'deepseek-harness', 'custom', 'constructor', 'codex; foo']) {
    expect(resolveInteractiveCli(id, registry)).toBeUndefined()
  }
})

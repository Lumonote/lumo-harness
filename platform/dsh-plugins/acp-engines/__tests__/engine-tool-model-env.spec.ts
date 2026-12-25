import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EngineHost } from '../src/engine-host.ts'
import { EngineRegistry } from '../src/registry.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { ACP_METHODS } from '../src/acp-protocol.ts'

const dirs: string[] = []
const dir = () => { const created = mkdtempSync(join(tmpdir(), 'lumo-tool-env-')); dirs.push(created); return created }
afterEach(() => { vi.unstubAllEnvs(); dirs.splice(0).forEach(item => rmSync(item, { recursive: true, force: true })) })

describe('engine inherits the model the tool itself configures', () => {
  it('passes the tool config model selection keys to the engine process and nothing else', async () => {
    const home = dir(), cwd = dir()
    mkdirSync(join(home, '.claude'))
    writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ model: 'fable', env: {
      ANTHROPIC_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2[1M]',
      ANTHROPIC_AUTH_TOKEN: 'settings-secret', ANTHROPIC_BASE_URL: 'https://gateway.example',
    } }))
    vi.stubEnv('HOME', home)
    const registry = new EngineRegistry([{ id: 'claude-code', label: 'Claude Code', protocol: 'acp', provider: 'claude-code', commands: [{ bin: '/bin/sh', args: [] }] }], new Set(), { home, isExecutable: () => true })
    const captured: Array<Record<string, string>> = []
    const host = new EngineHost({ registry, asks: new SessionAskBroker(0), recoveryIndexPath: join(cwd, 'sessions.json'), connect: (_resolved, spec) => {
      captured.push(spec.env)
      const [client, agent] = memoryTransportPair(), rpc = new JsonRpcConnection(agent, 0)
      rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
      rpc.onRequest(ACP_METHODS.sessionNew, () => ({ sessionId: 'engine-1' }))
      return client
    } })
    const scope = { realm: 'local', userId: 'me' }
    await host.createSession({ ...scope, cwd, engineId: 'claude-code' })
    host.closeAll()
    expect(captured[0]).toMatchObject({ ANTHROPIC_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2[1M]' })
    // 鉴权与网关地址仍由工具自己读，Lumo 不代为注入。
    expect(captured[0]!.ANTHROPIC_AUTH_TOKEN).not.toBe('settings-secret')
    expect(captured[0]!.ANTHROPIC_BASE_URL).not.toBe('https://gateway.example')
  })

  it('leaves engines without such a convention untouched', async () => {
    vi.stubEnv('ANTHROPIC_MODEL', 'parent-model')
    const home = dir(), cwd = dir()
    mkdirSync(join(home, '.codex')); writeFileSync(join(home, '.codex/config.toml'), 'model = "gpt-6-astra"\n')
    vi.stubEnv('HOME', home)
    const registry = new EngineRegistry([{ id: 'codex', label: 'Codex', protocol: 'acp', provider: 'codex', commands: [{ bin: '/bin/sh', args: [] }] }], new Set(), { home, isExecutable: () => true })
    const captured: Array<Record<string, string>> = []
    const host = new EngineHost({ registry, asks: new SessionAskBroker(0), recoveryIndexPath: join(cwd, 'sessions.json'), connect: (_resolved, spec) => {
      captured.push(spec.env)
      const [client, agent] = memoryTransportPair(), rpc = new JsonRpcConnection(agent, 0)
      rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
      rpc.onRequest(ACP_METHODS.sessionNew, () => ({ sessionId: 'engine-1' }))
      return client
    } })
    await host.createSession({ realm: 'local', userId: 'me', cwd, engineId: 'codex' })
    host.closeAll()
    expect(captured[0]!.ANTHROPIC_MODEL).toBe('parent-model')
  })
})

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EngineHost } from '../src/engine-host.ts'
import { JsonRpcConnection, memoryTransportPair, RpcRemoteError } from '../src/jsonrpc.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { EngineRegistry } from '../src/registry.ts'
import { createTraeLogin } from '../src/trae-login.ts'
import { modelOptions, modelScope } from './fixtures/model-engine.ts'

const temp: string[] = []
afterEach(() => { for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'lumo trae-'))
  temp.push(home)
  const env = { HOME: home, LUMO_DEPLOYMENT_MODE: 'local', LUMO_DESKTOP_HANDOFF_FILE: join(home, 'handoff') }
  const bin = join(home, 'traecli')
  writeFileSync(bin, `#!/bin/sh
test "$1" = login || exit 2
if test "$2" = status; then
  echo status >> calls
  if test -f logged-in; then exit 0; fi
  if test -f unsupported; then echo "unknown command"; exit 1; fi
  echo '没有本地 TRAE 登录。' >&2
  exit 1
fi
test "$2" = --from-app && test "$3" = --app-data-dir && test "$#" = 4 || exit 2
echo "$4" >> calls
if test -f "$4/offline"; then echo 'network error' >&2; exit 1; fi
if test ! -f "$4/active"; then echo 'The App login source could not be read.' >&2; exit 1; fi
echo "$4" > logged-in
`, { mode: 0o700 })
  const registry = new EngineRegistry(undefined, undefined, { managed: () => ({ bin, args: [] }) })
  const engine = registry.resolve('trae')
  if ('error' in engine) throw new Error(engine.error)
  const login = createTraeLogin(env, 'darwin')!
  const file = (name: string) => join(home, name)
  const profile = (name: string, lastUsed = 100, state = 'active') => {
    const path = file(join('Library/Application Support', name))
    const logs = join(path, 'logs')
    mkdirSync(logs, { recursive: true })
    writeFileSync(join(path, state), '')
    utimesSync(logs, lastUsed, lastUsed)
    return path
  }
  const calls = () => existsSync(file('calls')) ? readFileSync(file('calls'), 'utf8').trim().split('\n') : []
  return { home, env, file, registry, engine, login, profile, calls }
}

describe.skipIf(process.platform === 'win32')('TRAE desktop login', () => {
  it.each(['Trae CN', 'Trae'])('uses %s with spaces in the profile path, once across concurrent requests', async name => {
    const { login, engine, profile, calls } = fixture()
    const path = profile(name)
    await Promise.all([login(engine), login(engine)])
    expect(calls()).toEqual(['status', path, 'status'])
  })

  it('prefers the recently used edition, falling back only when the app login is missing', async () => {
    const { login, engine, profile, calls } = fixture()
    const cn = profile('Trae CN'), global = profile('Trae', 300, 'empty')
    await login(engine)
    expect(calls()).toEqual(['status', global, cn])
  })

  it('does not change accounts on a network failure', async () => {
    const { login, engine, profile, calls } = fixture()
    profile('Trae')
    const cn = profile('Trae CN', 300, 'offline')
    await login(engine)
    expect(calls()).toEqual(['status', cn])
  })

  it.each(['logged-in', 'unsupported'])('leaves the CLI alone when %s', async state => {
    const { login, engine, profile, calls, file } = fixture()
    profile('Trae CN')
    writeFileSync(file(state), '')
    await login(engine)
    expect(calls()).toEqual(['status'])
  })

  it('skips shared hosts, empty homes, cancelled requests and custom commands', async () => {
    const { env, login, engine, profile, calls } = fixture()
    expect(createTraeLogin({ ...env, LUMO_DEPLOYMENT_MODE: 'server' }, 'darwin')).toBeUndefined()
    expect(createTraeLogin({ ...env, LUMO_DESKTOP_HANDOFF_FILE: '' }, 'darwin')).toBeUndefined()
    expect(createTraeLogin(env, 'linux')).toBeUndefined()
    await login(engine)
    profile('Trae')
    await login(engine, AbortSignal.abort())
    await login({ ...engine, args: ['custom'] })
    expect(calls()).toEqual([])
  })

  it('reads the actual ACP options after login, without signing in during tool discovery', async () => {
    const { home, registry, login, profile, calls, file } = fixture()
    const host = new EngineHost({ registry, asks: new SessionAskBroker(), traeLogin: login, connect: () => {
      const [client, server] = memoryTransportPair()
      const peer = new JsonRpcConnection(server)
      peer.onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
      peer.onRequest('session/new', () => {
        if (!existsSync(file('logged-in'))) throw new RpcRemoteError(-32000, 'Authentication required')
        return { sessionId: 'live', ...modelOptions('large') }
      })
      return client
    } })
    try {
      const input = { ...modelScope, engineId: 'trae', cwd: home }
      await expect(host.createSession(input)).rejects.toThrow('请先登录 TRAE 国内版或国际版')
      expect(host.list(modelScope)).toHaveLength(0)
      const path = profile('Trae')
      await host.probe('trae', home)
      expect(calls()).toEqual([])
      const session = await host.createSession(input)
      expect(calls()).toEqual(['status', path])
      expect(session.models?.currentModelId).toBe('large')
      expect(session.models?.availableModels.map(model => model.id)).toEqual(['small', 'large'])
    } finally { host.closeAll() }
  })
})

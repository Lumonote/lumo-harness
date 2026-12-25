import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toolConfigEnv, toolConfigModel } from '../src/tool-config-model.ts'
import { EngineHost } from '../src/engine-host.ts'
import { EngineRegistry } from '../src/registry.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { ACP_METHODS } from '../src/acp-protocol.ts'

let home: string, db: string
const pref = (uid: string) => Buffer.from(`_file://\0\x01cb-newtask:model:${uid}`)
function log(seq: number, uid: string, id?: string) {
  const key = pref(uid), value = Buffer.from('\x01' + JSON.stringify({ id, isThinking: true }))
  const head = Buffer.alloc(19)
  head[6] = 1; head.writeBigUInt64LE(BigInt(seq), 7); head.writeUInt32LE(1, 15)
  const record = Buffer.concat([head, Buffer.from([id ? 1 : 0, key.length]), key, ...(id ? [Buffer.from([value.length]), value] : [])])
  record.writeUInt16LE(record.length - 7, 4)
  return record
}
beforeEach(() => {
  for (const key of ['ACC_PRODUCT_CONFIG_PATH', 'ACC_PRODUCT_CONFIG_V3', 'ACC_PRODUCT_CONFIG_V2', 'ACC_PRODUCT_CONFIG']) vi.stubEnv(key, undefined)
  home = mkdtempSync(join(tmpdir(), 'lumo-workbuddy-'))
  db = join(home, '.workbuddy/app/session/Local Storage/leveldb')
  mkdirSync(db, { recursive: true }); mkdirSync(join(home, '.workbuddy/storage/skeleton'), { recursive: true })
  writeFileSync(join(home, '.workbuddy/storage/skeleton/account-snapshot.json'), JSON.stringify({ primary: { uid: 'me' } }))
})
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })

describe('WorkBuddy new task preference', () => {
  it('refreshes only WorkBuddy from the newest desktop snapshot, never the old bootstrap cache', () => {
    const dir = join(home, '.workbuddy/product-snapshots')
    mkdirSync(dir)
    const old = join(dir, 'acc-product-config-v3-9-old.json'), current = join(dir, 'acc-product-config-v3-1-new.json')
    const product = { productName: 'WorkBuddy', platform: 'CLI', agents: [{ name: 'cli', models: ['current'] }], models: [{ id: 'current' }] }
    writeFileSync(old, JSON.stringify(product)); utimesSync(old, 1, 1)
    expect(toolConfigEnv('workbuddy', home)).toEqual({ ACC_PRODUCT_CONFIG_PATH: old, CODEBUDDY_DISABLE_PRODUCT_CACHE: '1' })
    writeFileSync(current, JSON.stringify(product))
    writeFileSync(join(dir, 'other.json'), '{}')
    symlinkSync(old, join(dir, 'acc-product-config-v3-link.json'))
    expect(toolConfigEnv('workbuddy', home)).toEqual({ ACC_PRODUCT_CONFIG_PATH: current, CODEBUDDY_DISABLE_PRODUCT_CACHE: '1' })
    expect(toolConfigEnv('codebuddy', home)).toEqual({})
    writeFileSync(current, '{')
    expect(toolConfigEnv('workbuddy', home)).toEqual({})
    writeFileSync(current, JSON.stringify({ ...product, productName: 'Other' }))
    expect(toolConfigEnv('workbuddy', home)).toEqual({})
    vi.stubEnv('ACC_PRODUCT_CONFIG_PATH', '/explicit/config.json')
    expect(toolConfigEnv('workbuddy', home)).toEqual({ CODEBUDDY_DISABLE_PRODUCT_CACHE: '1' })
  })
  it('reads only the active account, respects deletion and never uses file order', () => {
    writeFileSync(join(db, '000002.log'), log(2, 'me', 'old'))
    writeFileSync(join(db, '000001.log'), Buffer.concat([log(4, 'me', 'current'), log(7, 'other', 'foreign')]))
    expect(toolConfigModel('workbuddy', home)).toMatchObject({ modelId: 'current', field: 'cb-newtask:model' })
    writeFileSync(join(db, '000003.log'), log(8, 'me'))
    expect(toolConfigModel('workbuddy', home)).toBeUndefined()
  })
  it('ignores malformed data and does not guess an account', () => {
    writeFileSync(join(db, '000002.ldb'), Buffer.alloc(60, 255))
    writeFileSync(join(db, '000001.log'), log(4, 'other', 'foreign'))
    expect(toolConfigModel('workbuddy', home)).toBeUndefined()
  })
  it.each([[undefined, 'current', 'current'], ['old', 'current', 'old'], [undefined, 'unlisted', 'old']])('respects a pin of %s and the ACP list for %s', async (pin, desktop, expected) => {
    vi.stubEnv('HOME', home)
    writeFileSync(join(db, '000001.log'), log(1, 'me', desktop))
    const registry = new EngineRegistry([{ id: 'workbuddy', label: 'WorkBuddy', protocol: 'acp', provider: 'workbuddy', commands: [{ bin: '/bin/sh', args: [] }] }], new Set(), { home, isExecutable: () => true })
    const set = vi.fn(() => ({}))
    const host = new EngineHost({ registry, asks: new SessionAskBroker(0), recoveryIndexPath: join(home, 'sessions.json'), connect: () => {
      const [client, agent] = memoryTransportPair(), rpc = new JsonRpcConnection(agent, 0)
      rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1, agentCapabilities: {} }))
      rpc.onRequest(ACP_METHODS.sessionNew, () => ({ sessionId: 'workbuddy', models: { currentModelId: 'old', availableModels: [{ modelId: 'old' }, { modelId: 'current' }] } }))
      rpc.onRequest('session/set_model', set)
      return client
    } })
    try {
      const session = await host.createSession({ realm: 'local', userId: 'me', engineId: 'workbuddy', cwd: home, ...(pin ? { modelId: pin } : {}) })
      expect(session.modelId).toBe(expected)
      expect(set).toHaveBeenCalledTimes(expected === 'current' ? 1 : 0)
    } finally { host.closeAll() }
  })
})

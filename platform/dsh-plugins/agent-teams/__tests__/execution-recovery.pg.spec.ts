import { afterEach, describe, expect, it, vi } from 'vitest'
import { PgStorageBackend } from '../../storage/src/index.ts'
import { freshSchemaDsn } from '../../storage/__tests__/pg-schema.ts'
import { PgMailbox } from '../../mailbox/src/pg-mailbox.ts'
import { MailboxCourier } from '../src/courier.ts'
import { AgentTeamsService } from '../src/service.ts'
import { StorageHubTeamStore } from '../src/store.ts'
import { isAcceptedDelivery, taskOutputDigest } from '../src/model.ts'

const pgTest = process.env.LUMO_TEST_PG_DSN ? it : it.skip
const closers: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close() })

describe('durable execution recovery after reopening PG stores', () => {
  pgTest.each(['journal', 'mailbox', 'failure'] as const)('recovers %s with no member replay and reloads the review', async source => {
    const dsn = await freshSchemaDsn(process.env.LUMO_TEST_PG_DSN!, 'team_result_recovery')
    const start = vi.fn(async () => ({ id: 'child-run', result: Promise.resolve({ stopReason: source === 'failure' ? 'error' : 'completed', output: [{ type: 'text', text: 'durable delivery' }] }), dispose: async () => {} }))
    async function open() {
      const backend = new PgStorageBackend(dsn)
      const mailbox = new PgMailbox({ connectionString: dsn })
      const store = new StorageHubTeamStore(backend as never, { realm: 'test', requireAtomic: true })
      const close = async () => { await store.close(); await mailbox.close(); await backend.close() }
      closers.push(close)
      await store.init(); await mailbox.init()
      const courier = new MailboxCourier(mailbox, 'test')
      const service = new AgentTeamsService({ realm: 'test', ownerUserId: 'owner', requireDurableStore: true,
        resolveStore: () => ({ store, durable: true }), resolveCourier: () => courier,
        resolveSeam: () => ({ seam: { list: () => ['spawn'], start }, provider: { provider: 'spawn', kind: 'in-process', reason: 'test' } }) })
      return { store, service, courier, close }
    }
    const first = await open()
    await first.service.create({ id: 'team', name: 'team', topology: 'pipeline', subjects: ['deliver'], captainSessionId: 'captain' })
    await first.service.addMember('team', { name: 'alice' })
    const commit = first.store.compareAndSet.bind(first.store)
    vi.spyOn(first.store, 'compareAndSet').mockImplementation(async (id, before, next) => {
      const task = next?.tasks[0]
      if (task?.status === 'completed' || task?.status === 'failed' || (source !== 'journal' && task?.execution?.result)) throw new Error('injected persistence failure')
      return commit(id, before, next)
    })
    if (source === 'journal') vi.spyOn(first.courier, 'settle').mockRejectedValue(new Error('mailbox unavailable'))
    await first.service.runRound({ teamId: 'team', parent: {}, signal: new AbortController().signal })
    expect((await first.service.get('team')).tasks[0]?.status).toBe('claimed')
    await first.close(); closers.pop()
    const second = await open()
    expect((await second.service.reconcile('team')).finalized).toEqual(['t1'])
    const task = (await second.service.get('team')).tasks[0]!
    expect(task).toMatchObject({ status: source === 'failure' ? 'failed' : 'completed', execution: { state: 'finished', result: { runId: 'child-run', text: 'durable delivery' } } })
    expect((await second.service.reconcile('team')).finalized).toEqual([])
    expect(start).toHaveBeenCalledOnce()
    if (source !== 'failure') {
      await second.service.asCaptain('captain', () => second.service.review('team', 't1', 'accepted', { attempt: task.attempt, outputDigest: taskOutputDigest(task) }))
      await second.close(); closers.pop()
      const third = await open()
      expect(isAcceptedDelivery((await third.service.get('team')).tasks[0]!)).toBe(true)
    }
  })
})

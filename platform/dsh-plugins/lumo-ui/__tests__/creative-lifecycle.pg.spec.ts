import { expect, it } from 'vitest'
import { rm } from 'node:fs/promises'
import { PgStorageBackend } from '../../storage/src/index.ts'
import { schemaDsn } from '../../session-log/__tests__/pg-schema.ts'
import { CreativeLifecycle } from '../src/creative-lifecycle.ts'
import { creativeFixture, creativeIdentity as identity, fileCreativeAttachments } from './fixtures/creative-lifecycle.ts'
const DSN = process.env['LUMO_TEST_PG_DSN'], live = DSN ? it : it.skip
live('PG and attachment history survive backend restart, enforce CAS and isolate owners', async () => {
  const dsn = await schemaDsn(DSN!, 'creative_lifecycle_test'), firstBackend = new PgStorageBackend(dsn)
  const descriptor = { name: 'lumo_creative_history', version: 1, tables: ['creations'], hasGlobal: false, layout: 'per-record' as const }
  const firstUnit = await firstBackend.kv.open(descriptor), f = await creativeFixture(firstUnit, true)
  let expected
  try {
    await f.service.start(identity, f.input); await f.files(); f.startTurn(); f.endTurn()
    expected = await f.service.reconcile(identity, f.input.id)
    expect(expected.state).toBe('completed')
  } finally { await f.service.close(); await firstBackend.close() }
  const secondBackend = new PgStorageBackend(dsn), thirdBackend = new PgStorageBackend(dsn)
  const secondUnit = await secondBackend.kv.open(descriptor), thirdUnit = await thirdBackend.kv.open(descriptor)
  const reopened = new CreativeLifecycle(secondUnit, f.snapshot, () => fileCreativeAttachments(f.cwd), true)
  try {
    expect(await reopened.get(identity, f.input.id)).toEqual(expected)
    expect((await reopened.content(identity, f.input.id, 1, 0)).body.toString()).toBe('source.md: first')
    await expect(reopened.get({ ...identity, userId: 'other' }, f.input.id)).rejects.toThrow('不存在')
    const key = Object.entries((await secondUnit.loadAll()).tables.creations!).find(([, value]) => (value as any).id === f.input.id)![0]
    const compare = (unit: typeof secondUnit, title: string) => (unit as any).compareAndSetRecord('creations', key, expected, { ...expected, title })
    const winners = await Promise.all([compare(secondUnit, 'writer one'), compare(thirdUnit, 'writer two')])
    expect(winners.filter(Boolean)).toHaveLength(1)
  } finally { await reopened.close(); await secondBackend.close(); await thirdBackend.close(); await rm(f.cwd, { recursive: true, force: true }) }
})

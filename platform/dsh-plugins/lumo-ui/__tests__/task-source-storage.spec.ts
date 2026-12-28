import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { LocalCredentialProvider } from '../../../../deepseek-harness/packages/credentials/credentials-local/src/index.ts'
import { sourceProfiles, type TaskSourceCredentials } from '../src/task-source-profiles.ts'
import { taskSources } from '../src/task-sources.ts'

async function withCredentials<T>(path: string, run: (credentials: TaskSourceCredentials) => Promise<T>) {
  const ctx = new Context()
  const fiber = ctx.plugin(LocalCredentialProvider, { path, watch: false })
  try {
    await fiber
    return await run(ctx.credentials)
  } finally { await fiber.dispose() }
}

it('通过本机 DSH 凭据服务跨重启保存和移除实例，按用户隔离且公开清单不含令牌', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lumo-task-source-storage-'))
  const path = join(dir, '.credentials.yaml')
  const owner = { realm: 'test-realm', userId: 'owner' }
  const config = { baseUrl: 'https://gitlab.example.test/team', project: 'team/app', limit: '12' }
  const token = 'test-only-secret-token'
  const input = { provider: 'gitlab', label: '研发环境', values: { ...config, token } }
  try {
    const id = await withCredentials(path, credentials => sourceProfiles(credentials, owner).save(input, []))
    await withCredentials(path, async credentials => {
      const store = sourceProfiles(credentials, owner)
      const profiles = await store.list()
      expect(profiles).toEqual([{ id, ...input }])
      expect(await sourceProfiles(credentials, { ...owner, userId: 'other' }).list()).toEqual([])
      expect(await sourceProfiles(credentials, { ...owner, realm: 'other' }).list()).toEqual([])
      const { sources } = taskSources({}, () => undefined, profiles, true)
      const instance = sources.find(source => source.id === id)
      expect(instance?.configured).toBe(true)
      expect(instance?.profile).toEqual({ values: config, hasSecret: true })
      expect(JSON.stringify(sources)).not.toContain(token)
      await store.remove(id)
    })
    expect(await withCredentials(path, credentials => sourceProfiles(credentials, owner).list())).toEqual([])
    expect(await readFile(path, 'utf8')).not.toContain(token)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

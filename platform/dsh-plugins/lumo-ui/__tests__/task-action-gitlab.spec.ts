import { afterEach, expect, it, vi } from 'vitest'
import { actionInput } from '../src/task-action-core.ts'
import { gitlabActions, validateGitlabOptions } from '../src/task-action-gitlab.ts'
import { connectionDispatcher } from '../src/connection-network.ts'

const fetch = vi.hoisted(() => vi.fn())
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { fetch.mockReset() })
const signal = new AbortController().signal
const env = {
  GITLAB_BASE_URL: 'https://scm.example.test:8443/gitlab/', GITLAB_API_PATH: '/private/v4/', GITLAB_PROJECT: 'team/sub/api',
  GITLAB_SELF_HOSTED_TOKEN: 'corp-secret', GITLAB_TOKEN: 'public-secret', GITLAB_TRIGGER_REFS: 'main, release/staging',
  GITLAB_DEPLOY_JOB: 'deploy:dev', GITLAB_DEPLOY_REF: 'main', GITLAB_ENVIRONMENT: 'dev',
}
const api = env.GITLAB_BASE_URL + 'private/v4/projects/team%2Fsub%2Fapi'
const sha = 'a'.repeat(40)
const job = { id: 11, name: 'deploy:dev', ref: 'main', status: 'manual', commit: { id: sha } }
const deployment = { id: 84, status: 'success', sha, environment: { name: 'dev' }, deployable: { ...job, status: 'success' } }
function action(id: string, extra: NodeJS.ProcessEnv = {}) {
  return gitlabActions({ ...env, ...extra }).find(a => a.id === id)!
}
function run(id: string, input: unknown) {
  const adapter = action(id)
  return adapter.run!(actionInput(adapter, input), signal)
}

it('requires a fixed project, separate company credentials and explicit scope', () => {
  for (const invalid of [{ GITLAB_SELF_HOSTED_TOKEN: '' }, { GITLAB_PROJECT: '../foo' }, { GITLAB_BASE_URL: 'http://unsafe.test' },
    { GITLAB_API_PATH: '//other.test' }, { GITLAB_BASE_URL: 'https://127.0.0.1' }]) {
    expect(gitlabActions({ ...env, ...invalid }).every(a => a.setup && !a.run)).toBe(true)
  }
  for (const invalid of [{ GITLAB_TRIGGER_REFS: 'main,main' }, { GITLAB_TRIGGER_REFS: 'foo/../bar' },
    { GITLAB_ENVIRONMENT: 'a?b' }, { GITLAB_DEPLOY_JOB: 'j\nb' }, { GITLAB_DEPLOY_REF: '--help' }]) {
    expect(() => validateGitlabOptions(invalid)).toThrow()
    expect(gitlabActions({ ...env, ...invalid }).every(a => !a.run)).toBe(true)
  }
  expect(action('trigger', { GITLAB_TRIGGER_REFS: undefined }).run).toBeUndefined()
  expect(action('release', { GITLAB_DEPLOY_REF: undefined }).run).toBeUndefined()
  expect(action('rollback', { GITLAB_ENVIRONMENT: undefined }).run).toBeUndefined()
  expect(JSON.stringify(gitlabActions(env))).not.toContain('secret')
  expect(fetch).not.toHaveBeenCalled()
})

it('only allows configured refs and uses the company token for the configured pipeline', async () => {
  for (const invalid of [{ ref: 'release' }, { ref: 'main', variables: [] }, { ref: 'main', url: 'https://evil.invalid' }]) {
    expect(() => actionInput(action('trigger'), invalid)).toThrow()
  }
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockResolvedValueOnce(Response.json({ id: 7, user: 'secret' }))
  const receipt = await run('trigger', { ref: 'release/staging' })
  expect(receipt).toContain('#7')
  expect(receipt).not.toContain('secret')
  const [url, init] = fetch.mock.calls[0]!
  expect(url).toBe(api + '/pipeline')
  expect(init).toMatchObject({ signal, method: 'POST', redirect: 'error', dispatcher: connectionDispatcher('private') })
  expect(init.headers['PRIVATE-TOKEN']).toBe('corp-secret')
  expect(JSON.parse(init.body)).toEqual({ ref: 'release/staging' })
})

it('validates job IDs and SHA before reading the job, then plays only the confirmed manual job', async () => {
  expect(() => run('release', { jobId: '11/erase', sha })).toThrow()
  expect(() => run('release', { jobId: '11', sha: 'abc' })).toThrow()
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockResolvedValueOnce(Response.json(job)).mockResolvedValueOnce(Response.json({ id: 11 }))
  expect(await run('release', { jobId: '11', sha })).toContain('发布作业 #11')
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
    [api + '/jobs/11', 'GET', undefined], [api + '/jobs/11/play', 'POST', undefined],
  ])
})

it('rejects release jobs with mismatched target, state, ref, SHA or environment', async () => {
  for (const change of [{ id: 12 }, { name: 'test' }, { status: 'success' }, { ref: 'other' },
    { commit: { id: 'b'.repeat(40) } }, { environment: { name: 'production' } }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...job, ...change }))
    await expect(run('release', { jobId: '11', sha })).rejects.toThrow(/未执行/u)
  }
  expect(fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})

it('uses the historical successful deployment job ID for rollback and never retries the entire pipeline', async () => {
  fetch.mockResolvedValueOnce(Response.json(deployment)).mockResolvedValueOnce(Response.json({ id: 12 }))
  expect(await run('rollback', { deploymentId: '84', sha })).toContain('#12')
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    [api + '/deployments/84', 'GET'], [api + '/jobs/11/retry', 'POST'],
  ])
})

it('fails closed for other environments, unverified deployment records and mismatched versions', async () => {
  for (const change of [{ id: 11 }, { status: 'failed' }, { sha: 'b'.repeat(40) }, { environment: { name: 'production' } },
    { environment: null }, { deployable: job }, { deployable: null }, { deployable: { ...deployment.deployable, id: '../x' } }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...deployment, ...change }))
    await expect(run('rollback', { deploymentId: '84', sha })).rejects.toThrow(/未执行/u)
  }
  expect(fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})

it('suppresses provider errors and unrecognized receipts, without replaying a mutation', async () => {
  fetch.mockResolvedValueOnce(Response.json({ error: 'secret' }, { status: 403 })).mockResolvedValueOnce(Response.json({ id: 'secret' }))
  await expect(run('trigger', { ref: 'main' })).rejects.toThrow(/拒绝/u)
  await expect(run('trigger', { ref: 'main' })).rejects.toThrow(/结果未知/u)
  expect(fetch).toHaveBeenCalledTimes(2)
})

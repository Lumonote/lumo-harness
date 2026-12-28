import { afterEach, expect, it, vi } from 'vitest'
import { connectionDispatcher } from '../src/connection-network.ts'
import { zadigSource } from '../src/task-source-zadig.ts'

const fetch = vi.hoisted(() => vi.fn())
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { fetch.mockReset() })

const env = { ZADIG_BASE_URL: 'https://ci.example.test/proxy/', ZADIG_TOKEN: 'zadig-private', ZADIG_PROJECT: 'team-app',
  ZADIG_WORKFLOW: 'build-ui', GITLAB_TOKEN: 'gitlab-private' }
const signal = new AbortController().signal
const capability = (id: string, overrides: NodeJS.ProcessEnv = {}) => zadigSource({ ...env, ...overrides }).capabilities.find(c => c.id === id)!

it('requires a valid project and a workflow identifier only for run history', () => {
  expect(JSON.stringify(zadigSource(env))).not.toMatch(/private|example\.test|team-app|build-ui/u)
  for (const invalid of [{ ZADIG_BASE_URL: 'http://host.test' }, { ZADIG_BASE_URL: 'https://127.0.0.1' },
    { ZADIG_API_PATH: '/proxy/../admin' }, { ZADIG_API_PATH: '//host.test' }, { ZADIG_PROJECT: 'p&admin=1' }, { ZADIG_TOKEN: '' }]) {
    expect(zadigSource({ ...env, ...invalid }).capabilities.every(c => !c.read)).toBe(true)
  }
  for (const workflow of ['', '..', '../other', 'build%2Fdeploy', 'deploy?token=bad']) {
    expect(capability('runs', { ZADIG_WORKFLOW: workflow }).read).toBeUndefined()
    expect(capability('workflows', { ZADIG_WORKFLOW: workflow }).read).toBeTypeOf('function')
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('reads project workflows over a fixed authenticated GET without forwarding workflow configuration', async () => {
  fetch.mockResolvedValueOnce(Response.json({ workflows: [
    { workflow_key: 'test', workflow_name: '测试', type: 'custom', update_by: 'private', stages: ['private'] },
    { workflow_key: 'deploy' },
  ] }))
  const result = await capability('workflows', { LUMO_TASK_SOURCE_LIMIT: '1' }).read!(signal)
  expect(result).toEqual({ projects: [{ id: 'team-app', title: 'team-app' }],
    tasks: [{ id: 'test', projectId: 'team-app', title: '测试', state: 'custom' }] })
  const [url, init] = fetch.mock.calls[0]!
  expect(url).toBe(env.ZADIG_BASE_URL + 'openapi/workflows?projectKey=team-app')
  expect(init.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer zadig-private' })
  expect(init.redirect).toBe('error')
  expect(init.dispatcher).toBe(connectionDispatcher('private'))
  expect(init.body).toBeUndefined()
  expect(init.signal).toBe(signal)
})

it.each([false, true])('separates test and production environments (production=%s)', async production => {
  const resource = { env_name: 'demo', production, namespace: 'dev', status: 'unstable', cluster_id: 'private', registry_id: 'private' }
  fetch.mockResolvedValueOnce(Response.json([resource, { ...resource, production: !production }]))
  const data = await capability(production ? 'production' : 'environments', { ZADIG_API_PATH: '/gateway/v2/' }).read!(signal)
  expect(data.tasks).toHaveLength(1)
  expect(data.tasks[0]).toMatchObject({ id: 'demo', projectId: 'team-app', state: 'unstable' })
  expect(JSON.stringify(data.tasks)).not.toContain('private')
  expect(fetch.mock.calls[0]![0]).toBe(env.ZADIG_BASE_URL + 'gateway/v2/environments' + (production ? '/production' : '') + '?projectKey=team-app')
})

it('restricts run history to the selected project and workflow and drops the job payload', async () => {
  const run = { workflow_key: env.ZADIG_WORKFLOW, project_key: env.ZADIG_PROJECT, workflow_name: '构建前端', task_id: 18, status: 'failed', task_creator: 'private' }
  fetch.mockResolvedValueOnce(Response.json({ workflow_tasks: [run, { ...run, project_key: 'x' }, { ...run, workflow_key: 'other' }] }))
  const data = await capability('runs', { LUMO_TASK_SOURCE_LIMIT: '3' }).read!(signal)
  expect(data.tasks).toEqual([{ id: 'build-ui#18', title: '构建前端', state: 'failed', projectId: 'team-app' }])
  expect(fetch.mock.calls[0]![0]).toBe(env.ZADIG_BASE_URL + 'openapi/workflows/custom/build-ui/tasks?projectKey=team-app&pageSize=3')
})

it('rejects unexpected schemas and errors without exposing upstream details', async () => {
  fetch.mockResolvedValueOnce(Response.json({ type: 'error', message: 'private', workflows: [] }))
    .mockResolvedValueOnce(Response.json({ envs: [] }))
  await expect(capability('workflows').read!(signal)).rejects.toThrow('Zadig 读取失败，请检查项目、工作流和访问权限。')
  await expect(capability('environments').read!(signal)).rejects.toThrow('Unexpected response')
})

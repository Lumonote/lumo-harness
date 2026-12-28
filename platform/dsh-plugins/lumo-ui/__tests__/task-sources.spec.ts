import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApiRequest } from '../src/http-runtime.ts'
import { handleTaskSources } from '../src/task-source-routes.ts'
import { createSourceAudit } from '../src/task-source-audit.ts'
import { SourceOperations } from '../src/task-source-operations.ts'
import { connectionDispatcher } from '../src/connection-network.ts'
import { taskSources, type TaskSource } from '../src/task-sources.ts'
import { sourceProfiles, type TaskSourceCredentials } from '../src/task-source-profiles.ts'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'

const signal = new AbortController().signal
const noCli = () => undefined
const headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }
const env = { GITHUB_TOKEN: 'git-private', GITLAB_TOKEN: 'lab-private', LINEAR_API_KEY: 'linear-private',
  JIRA_EMAIL: 'user@team.invalid', JIRA_API_TOKEN: 'cloud-private', JIRA_PERSONAL_ACCESS_TOKEN: 'server-private', JIRA_BASE_URL: 'https://team.atlassian.net' }

const fetch = vi.hoisted(() => vi.fn())
const operations = new SourceOperations(createSourceAudit(':memory:'))
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { fetch.mockReset() })

async function call(suffix = '', options: { mode?: string; method?: string; userId?: string; roles?: string[]; headers?: object; address?: string; body?: string; env?: NodeJS.ProcessEnv; credentials?: TaskSourceCredentials } = {}) {
  const url = '/lumo/api/task-sources' + suffix
  const req = Object.assign(Readable.from([options.body ?? '{}']), {
    method: options.method ?? (suffix ? 'POST' : 'GET'), headers: { ...headers, ...options.headers }, url, socket: { remoteAddress: options.address ?? '::ffff:127.0.0.1' },
  })
  let status = 0, body = ''
  const res = Object.assign(new EventEmitter(), { writeHead(code: number) { status = code }, end(text: string) { body = text } })
  const ctx = { config: { deploymentMode: options.mode ?? 'local', realm: 'r', userId: 'owner' },
    identity: { realm: 'r', userId: options.userId ?? 'owner', roles: options.roles ?? [] }, req, res, pathname: url.split('?')[0] } as unknown as ApiRequest
  await handleTaskSources(ctx, (profiles, editable, roles) => taskSources(options.env ?? env, noCli, profiles, editable, roles), options.credentials, operations)
  return { status, body: JSON.parse(body) }
}

it('lists only public connection metadata without making any requests', async () => {
  const result = await call()
  expect(result.status).toBe(200)
  expect(result.body.version).toBe(1)
  expect(result.body.sources.map((s: TaskSource) => s.id)).toEqual(['github', 'gitlab', 'linear', 'jira', 'zentao', 'zadig', 'k8s', 'docker'])
  expect(result.body.sources[1].capabilities.map((item: { configured: boolean }) => item.configured)).toEqual([true, true, false, false])
  expect(JSON.stringify(result.body)).not.toMatch(/private|team\.invalid/u)
  expect((await call('/github/read', { env: {} })).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
})

it('blocks non-owner, remote, cross-site, untrusted and arbitrary requests before connecting', async () => {
  for (const options of [{ mode: 'standalone' }, { userId: 'other' }, { address: '10.1.1.2' }, { headers: { host: 'example.com', origin: 'http://example.com' } },
    { headers: { origin: 'https://example.com' } }, { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { origin: undefined } }]) {
    expect((await call('/github/read', options)).status).toBe(403)
  }
  expect((await call('/github/read', { body: '{"url":"https://example.com"}' })).status).toBe(400)
  expect((await call('/jira/read?token=override')).status).toBe(400)
  expect((await call('/github/read', { method: 'GET' })).status).toBe(405)
  expect((await call('/unknown/read')).status).toBe(404)
  expect(fetch).not.toHaveBeenCalled()
})

it('fetches GitHub repositories and assigned issues, omitting pull requests and untrusted links', async () => {
  fetch.mockResolvedValueOnce(Response.json([{ full_name: 'corp/repo', html_url: 'https://github.com/corp/repo?secret=hidden' }]))
    .mockResolvedValueOnce(Response.json([{ title: 'Fix', number: 23, repository: { full_name: 'corp/repo' }, html_url: 'https://other.invalid/issue', body: 'Scope', state: 'open' },
      { title: 'PR', number: 24, repository: { full_name: 'corp/repo' }, pull_request: {} }]))
  const result = await call('/github/read')
  expect(result.body.projects).toEqual([{ title: 'corp/repo', id: 'corp/repo', url: 'https://github.com/corp/repo' }])
  expect(result.body.tasks).toEqual([{ title: 'Fix', id: 'corp/repo#23', projectId: 'corp/repo', description: 'Scope', state: 'open' }])
  expect(fetch.mock.calls.every(([url, init]) => url.startsWith('https://api.github.com/') && !url.includes('private')
    && init.headers.Authorization === 'Bearer git-private' && init.redirect === 'error' && !init.body)).toBe(true)
})

it('uses GitLab membership and assigned issue queries with the GitLab token only', async () => {
  fetch.mockResolvedValueOnce(Response.json([{ id: 42, path_with_namespace: 'team/repo' }]))
    .mockResolvedValueOnce(Response.json([{ title: 'Issue', iid: 16, project_id: 42, description: 'Lab' }]))
  const result = await call('/gitlab/read')
  expect(result.body.tasks[0]).toMatchObject({ id: '42#16', description: 'Lab', projectId: '42' })
  expect(fetch.mock.calls[0]![0]).toContain('https://gitlab.com/api/v4/projects?membership=true')
  expect(fetch.mock.calls[1]![0]).toContain('scope=assigned_to_me')
  expect(fetch.mock.calls[1]![1].headers['PRIVATE-TOKEN']).toBe('lab-private')
})

it('handles assigned Linear issues and rejects partial GraphQL errors without leaking upstream messages', async () => {
  const project = { id: 'a', name: 'Project' }
  const issue = { identifier: 'ENG-4', title: 'Bug', project, state: { name: 'Ready' } }
  fetch.mockResolvedValueOnce(Response.json({ data: { projects: { nodes: [] }, viewer: { assignedIssues: { nodes: [issue] } } } }))
    .mockResolvedValueOnce(Response.json({ errors: [{ message: 'linear-private' }] }))
  const result = await call('/linear/read')
  expect(result.body.tasks[0]).toMatchObject({ id: 'ENG-4', projectId: 'a', state: 'Ready' })
  expect(result.body.projects[0].title).toBe('Project')
  const [url, init] = fetch.mock.calls[0]!
  expect(url).toBe('https://api.linear.app/graphql')
  expect(init.headers.Authorization).toBe('linear-private')
  expect(JSON.parse(init.body).query).toMatch(/^query LumoTasks/u)
  const failed = await call('/linear/read')
  expect(failed.status).toBe(502)
  expect(failed.body.error).not.toContain('private')
})

it.each([true, false])('separates Jira Cloud and Data Center paths and credentials (cloud=%s)', async cloud => {
  const base = cloud ? env.JIRA_BASE_URL : 'https://jira.company.test:8443/context'
  const project = { key: 'APP', name: 'Mobile' }
  const fields = { project, summary: 'Crash', status: { name: 'Open' }, description: cloud ? { content: [{ content: [{ text: 'Steps' }] }] } : 'Steps' }
  fetch.mockResolvedValueOnce(Response.json(cloud ? { values: [project] } : [project]))
    .mockResolvedValueOnce(Response.json({ issues: [{ key: 'APP-4', fields }] }))
  const result = await call('/jira/read', { env: { ...env, JIRA_BASE_URL: base + '/' } })
  expect(result.body.projects[0]).toMatchObject({ id: 'APP', title: 'Mobile' })
  expect(result.body.tasks[0]).toMatchObject({ id: 'APP-4', projectId: 'APP', description: 'Steps', url: base + '/browse/APP-4' })
  expect(fetch.mock.calls[1]![0]).toBe(base + (cloud ? '/rest/api/3/search/jql' : '/rest/api/2/search'))
  for (const [url, init] of fetch.mock.calls) {
    expect(init.headers.Authorization).toBe(cloud ? 'Basic ' + Buffer.from(env.JIRA_EMAIL + ':' + env.JIRA_API_TOKEN).toString('base64') : 'Bearer server-private')
    expect(init.redirect).toBe('error')
    expect(init.dispatcher).toBe(cloud ? undefined : connectionDispatcher('private'))
    expect(url).not.toContain('private')
  }
})

it('rejects insecure Jira addresses and never sends Cloud credentials to another host or vice versa', async () => {
  for (const url of ['http://jira.example.com', 'https://user@jira.test', 'https://127.0.0.1', 'https://[::1]', 'https://jira.test?q=token', 'https://team.atlassian.net:8443']) {
    expect((await call('/jira/read', { env: { ...env, JIRA_BASE_URL: url } })).status).toBe(409)
  }
  expect((await call('/jira/read', { env: { ...env, JIRA_BASE_URL: 'https://jira.test', JIRA_PERSONAL_ACCESS_TOKEN: '' } })).status).toBe(409)
  expect((await call('/jira/read', { env: { ...env, JIRA_API_TOKEN: '' } })).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
})

it.skipIf(process.platform === 'win32').each(['github', 'gitlab'] as const)('uses the logged-in %s CLI without extracting credentials', async id => {
  const dir = mkdtempSync(join(tmpdir(), 'task-sources-'))
  try {
    const cli = join(dir, id === 'github' ? 'gh' : 'glab')
    writeFileSync(cli, '#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "api --hostname ' + id + '.com --method GET" ] || exit 1\n[ -z "$LINEAR_API_KEY" ] || exit 2\necho "[]"\n', { mode: 0o700 })
    const api = taskSources({ HOME: dir, LINEAR_API_KEY: 'secret' }, () => cli)
    await expect(api.read(id, signal)).resolves.toEqual({ projects: [], tasks: [] })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

const company = { ...env, GITLAB_BASE_URL: 'https://scm.example.test:8443/g/', GITLAB_API_PATH: '/custom/v4/',
  GITLAB_SELF_HOSTED_TOKEN: 'self-private', GITLAB_PROJECT: 'team/sub/app', LUMO_TASK_SOURCE_LIMIT: '2' }
it('reads merge requests through the selected GitLab site without inheriting cloud credentials or external links', async () => {
  fetch.mockResolvedValueOnce(Response.json([{ id: 7, path_with_namespace: 'team/repo', web_url: 'https://gitlab.com/other' }]))
    .mockResolvedValueOnce(Response.json([{ project_id: 7, iid: 9, title: 'review', web_url: company.GITLAB_BASE_URL + 'team/repo/-/merge_requests/9?q=secret' }]))
  const result = await call('/gitlab/read', { env: company, body: '{"capability":"merge-requests"}' })
  expect(result.body.tasks[0]).toMatchObject({ id: '7!9', url: company.GITLAB_BASE_URL + 'team/repo/-/merge_requests/9' })
  expect(result.body.projects[0].url).toBeUndefined()
  for (const [url, init] of fetch.mock.calls) {
    expect(url.startsWith(company.GITLAB_BASE_URL + 'custom/v4/')).toBe(true)
    expect(init.headers['PRIVATE-TOKEN']).toBe('self-private')
    expect(init.dispatcher).toBe(connectionDispatcher('private'))
    expect(init.redirect).toBe('error')
  }
  expect(fetch.mock.calls[1]![0]).toContain('merge_requests?scope=assigned_to_me&state=opened&per_page=2')
})

it.each(['pipelines', 'jobs'])('reads GitLab %s from the configured project, excluding job payloads', async capability => {
  fetch.mockResolvedValueOnce(Response.json([{ id: 123, ref: 'main', status: 'running', runner: 'secret', user: 'secret', variables: 'secret' }]))
  const result = await call('/gitlab/read', { env: company, body: JSON.stringify({ capability }) })
  expect(result.status).toBe(200)
  expect(result.body.tasks[0]).toMatchObject({ projectId: 'team/sub/app', id: '123', state: 'running' })
  expect(JSON.stringify(result.body)).not.toContain('secret')
  expect(fetch.mock.calls[0]![0]).toBe(company.GITLAB_BASE_URL + 'custom/v4/projects/team%2Fsub%2Fapp/' + capability + '?per_page=2')
})

it('rejects invalid private hosts, unconfigured project reads, unknown capabilities and arbitrary input', async () => {
  for (const override of [{ GITLAB_BASE_URL: 'https://127.1' }, { GITLAB_BASE_URL: 'http://lab.test' },
    { GITLAB_BASE_URL: 'https://lab.test/%2e%2e/' }, { GITLAB_BASE_URL: 'https://lab.test/../admin' },
    { GITLAB_SELF_HOSTED_TOKEN: '' }, { GITLAB_PROJECT: '../x' }, { GITLAB_API_PATH: '//other.test' }]) {
    expect((await call('/gitlab/read', { env: { ...company, ...override }, body: '{"capability":"jobs"}' })).status).toBe(409)
  }
  for (const body of [{ capability: null }, { capability: 'constructor' }, { capability: 'delete' }, { capability: 'jobs', project: '2' }]) {
    expect((await call('/gitlab/read', { env: company, body: JSON.stringify(body) })).status).toBe(400)
  }
  expect(fetch).not.toHaveBeenCalled()
})

function memoryCredentials(): TaskSourceCredentials {
  const records = new Map<string, CredentialRecord>()
  return {
    async readRecord(key) { return records.get(key) },
    async modifyRecord(key, modify) {
      const next = await modify(records.get(key))
      if (next) records.set(key, structuredClone(next))
      return records.get(key)
    },
  }
}
const save = (credentials: TaskSourceCredentials, input: object) => call('/profiles', { credentials, body: JSON.stringify(input) })

it('persists multiple independent instances, keeping secrets write-only and requiring a new secret on endpoint changes', async () => {
  const credentials = memoryCredentials()
  const profile = { provider: 'gitlab', label: '公司仓库', values: { baseUrl: 'https://lab.example.test/scm/', apiPath: '/v4', token: 'lab-own', project: '8' } }
  const saved = await save(credentials, profile)
  expect(saved.status).toBe(200)
  const { id } = saved.body
  expect(id).toMatch(/^instance-/u)
  const other = await save(credentials, { provider: 'gitlab', label: '另一仓库', values: { baseUrl: 'https://other.example.test', token: 'other-own', project: '10' } })
  expect(other.body.id).not.toEqual(id)
  const get = async () => (await call('', { credentials })).body.sources as TaskSource[]
  const sources = await get()
  expect(sources).toHaveLength(10)
  expect(JSON.stringify(sources)).not.toMatch(/lab-own|other-own|private|team\.invalid/u)
  const item = sources.find(s => s.id === id)!
  expect(item.fields?.find(f => f.key === 'token')?.secret).toBe(true)
  expect(item.profile).toEqual({ hasSecret: true, values: { baseUrl: 'https://lab.example.test/scm', apiPath: '/v4', project: '8' } })
  const edit = { id, provider: item.provider, label: item.label }
  const values = { ...item.profile!.values, limit: '1', project: '42', timeout: '9' }
  expect((await save(credentials, { ...edit, values })).status).toBe(200)
  for (const changed of [{ baseUrl: 'https://other.example.test' }, { apiPath: '/v3' }, { token: '', baseUrl: 'https://gitlab.com' }]) {
    expect((await save(credentials, { ...edit, values: { ...values, ...changed } })).status).toBe(400)
  }
  expect((await save(credentials, { ...edit, provider: 'zadig', values })).status).toBe(400)
  expect((await save(credentials, profile)).status).toBe(400)
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockResolvedValueOnce(Response.json([{ id: 1 }, { id: 2 }])).mockResolvedValueOnce(Response.json([]))
  const read = (key: string) => call('/' + key + '/read', { credentials, body: '{"capability":"jobs"}' })
  expect((await read(id)).body.tasks).toHaveLength(1)
  expect((await read(other.body.id)).status).toBe(200)
  expect(fetch.mock.calls.map(([url, init]) => [url, init.headers['PRIVATE-TOKEN']])).toEqual([
    ['https://lab.example.test/scm/v4/projects/42/jobs?per_page=1', 'lab-own'],
    ['https://other.example.test/api/v4/projects/10/jobs?per_page=50', 'other-own'],
  ])
  expect(await sourceProfiles(credentials, { realm: 'another', userId: 'owner' }).list()).toEqual([])
  expect((await call('/profiles/' + id, { method: 'DELETE', credentials })).status).toBe(200)
  expect((await read(id)).status).toBe(404)
  expect(await get()).toHaveLength(9)
})

it('selects the first configured capability and permits a custom ZenTao API prefix', async () => {
  const credentials = memoryCredentials()
  const { body } = await save(credentials, { provider: 'zentao', label: '产品缺陷',
    values: { baseUrl: 'https://pm.example.test', token: 'my-token', productId: '15', apiPath: '/gateway/v2' } })
  const url = '/' + body.id + '/read'
  expect((await call(url, { credentials, body: '{"capability":"tasks"}' })).status).toBe(409)
  fetch.mockResolvedValueOnce(Response.json({ bugs: [{ id: 3, title: '崩溃' }] }))
  expect((await call(url, { credentials })).body.tasks[0].id).toBe('BUG-3')
  expect(fetch.mock.calls[0]![0]).toContain('https://pm.example.test/gateway/v2/products/15/bugs?')
})

it('rejects unsafe profile settings before network or CLI use, and keeps the profile store behind owner checks', async () => {
  const credentials = memoryCredentials()
  const base = { baseUrl: 'https://corp.test', token: 'instance-token' }
  const denied = [{ mode: 'cluster' }, { userId: 'other' }, { address: '10.1.2.3' }, { headers: { origin: 'https://other.invalid' } }]
  for (const options of denied) {
    expect((await call('/profiles', { ...options, credentials })).status).toBe(403)
    expect((await call('/profiles/instance-fake', { ...options, method: 'DELETE', credentials })).status).toBe(403)
  }
  for (const [provider, values] of [
    ['gitlab', { ...base, url: 'https://other.test' }], ['gitlab', { ...base, token: '' }], ['gitlab', { ...base, limit: '51' }],
    ['gitlab', { ...base, timeout: '0' }], ['gitlab', { ...base, apiPath: '/../admin' }], ['gitlab', { ...base, token: 'x\nx' }],
    ['github', { ...base, baseUrl: 'https://localhost' }], ['jira', { ...base, baseUrl: 'https://team.atlassian.net' }],
    ['docker', { context: '--help' }], ['k8s', { KUBECONFIG: '/tmp/x' }], ['k8s', { ...base, context: 'prod' }],
    ['zadig', { ...base, project: 'app', workflow: 'a/?b' }], ['zentao', base], ['zentao', { ...base, version: 'v3', productId: '1' }],
    ['constructor', base],
  ]) {
    const result = await save(credentials, { provider, label: 'test', values })
    expect(result.status).toBe(400)
    expect(JSON.stringify(result)).not.toContain('instance-token')
  }
  expect((await call('/profiles')).status).toBe(503)
  expect(fetch).not.toHaveBeenCalled()
})

it('does not leak credential provider failures or overwrite unknown profile formats', async () => {
  const broken = memoryCredentials()
  broken.readRecord = async () => ({ kind: 'grant', payload: { version: 2, profiles: ['secret'] } })
  broken.modifyRecord = async () => { throw Error('secret') }
  const response = await call('', { credentials: broken })
  expect(response.status).toBe(503)
  expect(JSON.stringify(response)).not.toContain('secret')
  const mutation = await save(broken, {})
  expect(mutation.status).toBe(503)
  expect(JSON.stringify(mutation)).not.toContain('secret')
})

it.each([
  ['jira', {}, 'issues', [{key: 'CORE', name: 'Core'}], {issues: []}, 'Authorization', 'Bearer site-token', '/project'],
  ['github', {}, 'issues', [], [], 'Authorization', 'Bearer site-token', '/user/repos?'],
  ['linear', {}, 'issues', {data: {projects: {nodes: []}, viewer: {assignedIssues: {nodes: []}}}}, null, 'Authorization', 'site-token', ''],
  ['zadig', {project: 'app'}, 'workflows', {workflows: []}, null, 'Authorization', 'Bearer site-token', '/workflows?'],
  ['k8s', {namespace: 'app'}, 'pods', {items: []}, null, 'Authorization', 'Bearer site-token', '/api/v1/namespaces/app/pods?'],
  ['docker', {}, 'images', [], null, 'Authorization', 'Bearer site-token', '/images/json'],
] as const)('routes %s profile settings to the right HTTPS adapter without ambient credentials',
  async (provider, extra, capability, first, second, header, expected, path) => {
    const credentials = memoryCredentials()
    const baseUrl = 'https://corp.example.test/team'
    const values = { baseUrl, apiPath: '/custom', token: 'site-token', timeout: '25', ...extra }
    const saved = await save(credentials, { provider, label: 'test', values })
    expect(saved.status).toBe(200)
    const id = saved.body.id
    const profiles = await sourceProfiles(credentials, { realm: 'r', userId: 'owner' }).list()
    expect(taskSources(env, noCli, profiles).timeoutMs(id)).toBe(25_000)
    fetch.mockResolvedValueOnce(Response.json(first))
    if (second) fetch.mockResolvedValueOnce(Response.json(second))
    const response = await call('/' + id + '/read', { credentials, body: JSON.stringify({ capability }) })
    expect(response.status).toBe(200)
    expect(fetch.mock.calls[0]![0].startsWith(baseUrl + '/custom' + path)).toBe(true)
    for (const [, init] of fetch.mock.calls) {
      expect(init.headers[header]).toBe(expected)
      expect(init.dispatcher).toBe(connectionDispatcher('private'))
    }
  })

it('can switch from HTTPS to a CLI context without retaining the previous token', async () => {
  const credentials = memoryCredentials()
  const item = { provider: 'docker', label: '环境' }
  const saved = await save(credentials, { ...item, values: { baseUrl: 'https://docker.example.test', token: 'old-token' } })
  const id = saved.body.id
  expect((await save(credentials, { ...item, id, values: { context: 'dev' } })).status).toBe(200)
  const profiles = await sourceProfiles(credentials, { realm: 'r', userId: 'owner' }).list()
  expect(profiles[0]!.values).toEqual({ context: 'dev' })
  const registry = taskSources({ DOCKER_BASE_URL: 'https://some.test', DOCKER_TOKEN: 'ambient' }, noCli, profiles, true)
  expect(registry.sources.find(s => s.id === id)).toMatchObject({ configured: false, profile: { hasSecret: false } })
  expect(fetch).not.toHaveBeenCalled()
})

const deployment = {
  provider: 'k8s', label: '测试集群',
  values: { baseUrl: 'https://api.test.invalid:6443', namespace: 'test', token: 'cluster-secret', maxReplicas: '4' },
  permissions: { reads: ['deployments'], actions: ['scale'], roles: ['operator'] },
}
const scaleInput = { action: 'scale', input: { name: 'checkout', replicas: '3' } }
const operator = ['operator']
const submit = (id: string, stage: string, body: unknown, credentials: TaskSourceCredentials, roles = operator, settings: NodeJS.ProcessEnv = {}) =>
  call('/' + id + '/' + stage, { credentials, roles, env: settings, body: JSON.stringify(body) })

it('previews without a network request and executes the exact approved parameters only once', async () => {
  const credentials = memoryCredentials()
  const { id } = (await save(credentials, deployment)).body
  const preview = await submit(id, 'prepare', scaleInput, credentials)
  expect(preview.status).toBe(200)
  expect(preview.body.target).toContain(deployment.values.baseUrl)
  expect(preview.body.target).toContain('命名空间 test')
  expect(preview.body.input).toEqual(scaleInput.input)
  expect(JSON.stringify(preview)).not.toContain('cluster-secret')
  expect(fetch).not.toHaveBeenCalled()
  const { confirmationId, phrase } = preview.body
  fetch.mockResolvedValueOnce(Response.json({ metadata: { secret: 'private' } }))
  const execute = () => submit(id, 'execute', { confirmationId, phrase }, credentials)
  const results = await Promise.all([execute(), execute()])
  expect(results.map(r => r.status).sort()).toEqual([200, 409])
  expect(JSON.stringify(results)).not.toContain('private')
  expect(fetch).toHaveBeenCalledOnce()
  const [url, init] = fetch.mock.calls[0]!
  expect(url).toBe(deployment.values.baseUrl + '/apis/apps/v1/namespaces/test/deployments/checkout/scale')
  expect(init.method).toBe('PATCH')
  expect(init.headers.Authorization).toBe('Bearer cluster-secret')
  expect(JSON.parse(init.body)).toEqual({ spec: { replicas: 3 } })
})

it('rejects undeclared fields, unauthorized actions, missing roles, unsafe inputs and disallowed reads on the server', async () => {
  const credentials = memoryCredentials()
  for (const change of [{ actions: ['exec'] }, { reads: ['secrets'] }, { roles: 'admin' }, { admin: true }]) {
    expect((await save(credentials, { ...deployment, permissions: { ...deployment.permissions, ...change } })).status).toBe(400)
  }
  const { id } = (await save(credentials, deployment)).body
  expect((await submit(id, 'prepare', scaleInput, credentials, ['viewer'])).status).toBe(403)
  expect((await submit(id, 'prepare', { action: 'stop', input: { name: 'checkout' } }, credentials)).status).toBe(403)
  expect((await submit(id, 'read', { capability: 'pods' }, credentials)).status).toBe(409)
  for (const input of [{ replicas: '0' }, { replicas: '5' }, { replicas: 2 }, { name: '../db' }, { namespace: 'prod' }, { url: 'https://x' }]) {
    expect((await submit(id, 'prepare', { action: 'scale', input: { ...scaleInput.input, ...input } }, credentials)).status).toBe(400)
  }
  expect((await submit(id, 'execute', scaleInput, credentials)).status).toBe(400)
  const path = '/' + id + '/prepare'
  for (const change of [{ mode: 'standalone' }, { userId: 'other' }, { address: '10.0.0.2' }, { headers: { origin: 'https://other.test' } }]) {
    expect((await call(path, { credentials, roles: operator, body: JSON.stringify(scaleInput), ...change })).status).toBe(403)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('invalidates on wrong phrase, tampering, cancellation, expiration, role change or profile edit', async () => {
  const credentials = memoryCredentials()
  const { id } = (await save(credentials, deployment)).body
  const prepare = async () => {
    const { confirmationId, phrase } = (await submit(id, 'prepare', scaleInput, credentials)).body
    return { confirmationId, phrase }
  }
  const execute = (body: object) => submit(id, 'execute', body, credentials)
  let approval = await prepare()
  expect((await execute({ ...approval, phrase: 'yes' })).status).toBe(403)
  expect((await execute(approval)).status).toBe(409)
  approval = await prepare()
  expect((await execute({ ...approval, input: { name: 'db', replicas: '2' } })).status).toBe(400)
  expect((await execute(approval)).status).toBe(409)
  approval = await prepare()
  expect((await submit(id, 'cancel', { confirmationId: approval.confirmationId }, credentials)).status).toBe(200)
  expect((await execute(approval)).status).toBe(409)
  approval = await prepare()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000)
  try { expect((await execute(approval)).status).toBe(409) } finally { clock.mockRestore() }
  approval = await prepare()
  expect((await submit(id, 'execute', approval, credentials, ['viewer'])).status).toBe(403)
  approval = await prepare()
  expect((await save(credentials, { ...deployment, id, values: { ...deployment.values, namespace: 'another' } })).status).toBe(200)
  expect((await execute(approval)).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
})

it('enforces host allowlists and per-action roles even if the local profile grants more', async () => {
  const credentials = memoryCredentials()
  const { id } = (await save(credentials, deployment)).body
  const restricted = { k8s: { actions: ['scale'], actionRoles: { scale: ['approver'] }, reads: [], instances: [id] } }
  const prepare = (policy: object, roles = operator) => submit(id, 'prepare', scaleInput, credentials, roles,
    { LUMO_TASK_SOURCE_POLICY: JSON.stringify(policy) })
  expect((await prepare({})).status).toBe(403)
  expect((await prepare(restricted)).status).toBe(403)
  expect((await prepare(restricted, ['approver'])).status).toBe(403)
  expect((await prepare({ k8s: { actions: ['scale'], instances: ['other'] } })).status).toBe(403)
  expect((await prepare({ k8s: { actions: ['scale'], roles: [] } })).status).toBe(403)
  expect((await prepare({ k8s: { action: ['scale'] } })).status).toBe(400)
  expect((await prepare({ kubernets: { actions: ['scale'] } })).status).toBe(400)
  expect((await prepare({ k8s: { actions: ['scale'], actionRoles: { scael: ['approver'] } } })).status).toBe(400)
  expect((await prepare({ k8s: { actions: ['scale'], reads: ['secrets'] } })).status).toBe(400)
  const roles = ['operator', 'approver']
  const preview = await prepare(restricted, roles)
  expect(preview.status).toBe(200)
  const { confirmationId, phrase } = preview.body
  expect((await submit(id, 'execute', { confirmationId, phrase }, credentials, roles, { LUMO_TASK_SOURCE_POLICY: '{}' })).status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

it('requires explicit built-in enablement, binds configuration and never retries uncertain submissions', async () => {
  const credentials = memoryCredentials()
  const input = { action: 'trigger', input: { ref: 'main' } }
  const settings = { ...company, GITLAB_TRIGGER_REFS: 'main' }
  const policy = { LUMO_TASK_SOURCE_POLICY: '{"gitlab":{"enableBuiltin":true,"actions":["trigger"]}}' }
  const prepare = (config: NodeJS.ProcessEnv) => submit('gitlab', 'prepare', input, credentials, operator, config)
  expect((await prepare(settings)).status).toBe(403)
  const active = { ...settings, ...policy }
  const approval = async () => {
    const { confirmationId, phrase } = (await prepare(active)).body
    return { confirmationId, phrase }
  }
  const execute = (body: object, config = active) => submit('gitlab', 'execute', body, credentials, operator, config)
  expect((await execute(await approval(), { ...active, GITLAB_SELF_HOSTED_TOKEN: 'different' })).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
  const request = await approval()
  fetch.mockRejectedValueOnce(new Error('upstream secret'))
  const failure = await execute(request)
  expect(failure.status).toBe(502)
  expect(failure.body.error).not.toContain('secret')
  expect((await execute(request)).status).toBe(409)
  expect(fetch).toHaveBeenCalledOnce()
})

it('invalidates a second window’s preview even while its execution is loading credentials', async () => {
  const credentials = memoryCredentials()
  const { id } = (await save(credentials, deployment)).body
  const preview = async () => {
    const { confirmationId, phrase } = (await submit(id, 'prepare', scaleInput, credentials)).body
    return { confirmationId, phrase }
  }
  const first = await preview(), second = await preview()
  let resume!: () => void, started!: () => void
  const wait = new Promise<void>(resolve => { resume = resolve })
  const reading = new Promise<void>(resolve => { started = resolve })
  const slower: TaskSourceCredentials = {
    ...credentials,
    async readRecord(key) {
      const value = await credentials.readRecord(key)
      started()
      await wait
      return value
    },
  }
  fetch.mockResolvedValue(Response.json({}))
  const delayed = submit(id, 'execute', second, slower)
  await reading
  try {
    expect((await submit(id, 'execute', first, credentials)).status).toBe(200)
  } finally { resume() }
  expect((await delayed).status).toBe(409)
  expect(fetch).toHaveBeenCalledOnce()
})

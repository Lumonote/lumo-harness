import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApiRequest } from '../src/http-runtime.ts'
import { handleTaskSources } from '../src/task-source-routes.ts'
import { connectionDispatcher } from '../src/connection-network.ts'
import { taskSources } from '../src/task-sources.ts'

const signal = new AbortController().signal
const noCli = () => undefined
const headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }
const env = { GITHUB_TOKEN: 'git-private', GITLAB_TOKEN: 'lab-private', LINEAR_API_KEY: 'linear-private',
  JIRA_EMAIL: 'user@team.invalid', JIRA_API_TOKEN: 'cloud-private', JIRA_PERSONAL_ACCESS_TOKEN: 'server-private', JIRA_BASE_URL: 'https://team.atlassian.net' }

const fetch = vi.hoisted(() => vi.fn())
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { fetch.mockReset() })

async function call(suffix = '', options: { mode?: string; method?: string; userId?: string; headers?: object; address?: string; body?: string; env?: NodeJS.ProcessEnv } = {}) {
  const url = '/lumo/api/task-sources' + suffix
  const req = Object.assign(Readable.from([options.body ?? '{}']), {
    method: options.method ?? (suffix ? 'POST' : 'GET'), headers: { ...headers, ...options.headers }, url, socket: { remoteAddress: options.address ?? '::ffff:127.0.0.1' },
  })
  let status = 0, body = ''
  const res = Object.assign(new EventEmitter(), { writeHead(code: number) { status = code }, end(text: string) { body = text } })
  const ctx = { config: { deploymentMode: options.mode ?? 'local', realm: 'r', userId: 'owner' },
    identity: { realm: 'r', userId: options.userId ?? 'owner' }, req, res, pathname: url.split('?')[0] } as unknown as ApiRequest
  await handleTaskSources(ctx, () => taskSources(options.env ?? env, noCli))
  return { status, body: JSON.parse(body) }
}

it('lists only public connection metadata without making any requests', async () => {
  const result = await call()
  expect(result.status).toBe(200)
  expect(result.body.sources.map((s: { id: string }) => s.id)).toEqual(['github', 'gitlab', 'linear', 'jira'])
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

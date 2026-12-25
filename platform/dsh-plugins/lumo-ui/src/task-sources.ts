import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { fetch } from 'undici'
import { findExecutable } from '../../acp-engines/src/registry.ts'
import { connectionDispatcher, connectionScope } from './connection-network.ts'

export type TaskSourceId = 'github' | 'gitlab' | 'linear' | 'jira'
export interface TaskSource { id: TaskSourceId; label: string; configured: boolean; setup: string }
export interface TaskSourceProject { id: string; title: string; url?: string | undefined }
export interface TaskSourceTask extends TaskSourceProject {
  projectId?: string | undefined
  state?: string | undefined
  description?: string | undefined
}
export interface TaskSourceData { projects: TaskSourceProject[]; tasks: TaskSourceTask[] }

const maxBytes = 4 * 1024 * 1024
type Row = Record<string, unknown>
const object = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
const field = (v: unknown, max = 240) => typeof v === 'string' || typeof v === 'number'
  ? String(v).replace(/[\x00-\x1F\x7F]+/gu, ' ').trim().slice(0, max) : ''
function rows(v: unknown): Row[] {
  if (!Array.isArray(v)) throw new Error('Unexpected response')
  return v.slice(0, 50).map(object)
}
function link(raw: unknown, origin: string): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2048) return
  try {
    const url = new URL(raw)
    if (url.origin === origin && !url.username && !url.password) return url.origin + url.pathname
  } catch { /* Ignore invalid provider links. */ }
}
interface JiraServer { base: string; cloud: boolean; authorization: string }
function jiraServer(env: NodeJS.ProcessEnv): JiraServer | undefined {
  const raw = env.JIRA_BASE_URL?.trim()
  if (!raw || !/^https:\/\//iu.test(raw) || /[\\?#@\s]/u.test(raw)) return
  let url: URL
  try { url = new URL(raw) } catch { return }
  if (url.username || url.password) return
  if (/(?:^|\.)atlassian\.net\.?$/iu.test(url.hostname)) {
    const email = env.JIRA_EMAIL?.trim(), token = env.JIRA_API_TOKEN?.trim()
    if (!/^[a-z0-9][a-z0-9-]*\.atlassian\.net$/iu.test(url.host) || url.pathname !== '/' || !email || !token) return
    return { base: url.origin, cloud: true, authorization: 'Basic ' + Buffer.from(email + ':' + token).toString('base64') }
  }
  // An explicitly configured Data Center server can be on a private network.
  // It must never inherit the Cloud API token, even if the local PAT is absent.
  const pat = env.JIRA_PERSONAL_ACCESS_TOKEN?.trim()
  if (!pat || connectionScope(url, url.origin) !== 'private' || !/^\/[\w./-]*$/u.test(url.pathname)) return
  return { base: url.href.replace(/\/+$/u, ''), cloud: false, authorization: 'Bearer ' + pat }
}
function jiraText(v: unknown, depth = 0): string {
  if (depth > 8 || typeof v === 'string') return field(v, 1000)
  const node = object(v), content = node['content']
  return Array.isArray(content)
    ? content.slice(0, 32).map(item => jiraText(item, depth + 1)).join(' ').trim().slice(0, 1000)
    : field(node['text'], 1000)
}

export class TaskSourceError extends Error {}

// The requests below contain only fixed list queries. No prompt, local project name or user text is forwarded.
async function request(url: string, headers: Record<string, string>, signal: AbortSignal, body?: Row, privateHost = false): Promise<unknown> {
  const response = await fetch(url, {
    ...(privateHost ? { dispatcher: connectionDispatcher('private') } : {}),
    redirect: 'error', signal, headers: { Accept: 'application/json', ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    if (response.status === 401 || response.status === 403) throw new TaskSourceError('认证失败或权限不足，请检查账号和读取权限。')
    if (response.status === 429) throw new TaskSourceError('请求过于频繁，请稍后重试。')
    throw new Error('Service unavailable')
  }
  const bytes: Buffer[] = []
  const reader = response.body.getReader()
  let size = 0
  while (true) {
    const next = await reader.read()
    if (next.done) break
    size += next.value.byteLength
    if (size > maxBytes) { await reader.cancel(); throw new TaskSourceError('来源返回的数据过大，请稍后重试。') }
    bytes.push(Buffer.from(next.value))
  }
  return JSON.parse(Buffer.concat(bytes).toString('utf8'))
}

// Ask the official CLI to make the API request itself, never to print its login token.
function cliRead(bin: string, hostname: string, path: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<unknown> {
  const childEnv: NodeJS.ProcessEnv = { GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' }
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'PATH', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'GLAB_CONFIG_DIR']) {
    if (env[key]) childEnv[key] = env[key]
  }
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ['api', '--hostname', hostname, '--method', 'GET', path], {
      signal, cwd: childEnv.HOME ?? homedir(), env: childEnv, timeout: 12_000, maxBuffer: maxBytes, windowsHide: true, encoding: 'utf8',
    }, (error, stdout) => {
      if (error) { reject(new TaskSourceError('读取失败，请检查命令行登录状态、访问权限和网络。')); return }
      try { resolve(JSON.parse(stdout)) } catch { reject(new Error('Unexpected CLI result')) }
    })
    child.stdin?.end()
  })
}

async function gitData(github: boolean, read: (path: string) => Promise<unknown>): Promise<TaskSourceData> {
  const origin = github ? 'https://github.com' : 'https://gitlab.com'
  const [repos, issues] = await Promise.all(github ? [
    read('/user/repos?per_page=50&sort=pushed'),
    read('/issues?filter=assigned&state=open&per_page=50&sort=updated'),
  ] : [
    read('/projects?membership=true&per_page=50&order_by=last_activity_at'),
    read('/issues?scope=assigned_to_me&state=opened&per_page=50&order_by=updated_at'),
  ])
  const projects = new Map<string, TaskSourceProject>()
  for (const repo of rows(repos)) {
    const title = field(github ? repo['full_name'] : repo['path_with_namespace'])
    const id = github ? title : field(repo['id'])
    if (title && id) projects.set(id, { id, title, url: link(github ? repo['html_url'] : repo['web_url'], origin) })
  }
  const tasks: TaskSourceTask[] = []
  for (const issue of rows(issues)) {
    if (github && issue['pull_request']) continue
    const repo = object(issue['repository'])
    const url = link(github ? issue['html_url'] : issue['web_url'], origin)
    const path = url?.slice(origin.length + 1).split(github ? '/issues/' : '/-/issues/')[0]
    const projectId = github ? field(repo['full_name']) || path : field(issue['project_id'])
    const number = field(github ? issue['number'] : issue['iid'])
    const title = field(issue['title'])
    if (!projectId || !number || !title) continue
    if (!projects.has(projectId) && path) projects.set(projectId, { id: projectId, title: path, url: origin + '/' + path })
    tasks.push({ id: projectId + '#' + number, projectId, title, url, state: field(issue['state']),
      description: field(github ? issue['body'] : issue['description'], 1000) })
  }
  return { projects: [...projects.values()], tasks }
}

async function linearData(key: string, signal: AbortSignal): Promise<TaskSourceData> {
  const result = object(await request('https://api.linear.app/graphql', { Authorization: key }, signal, {
    query: 'query LumoTasks { projects(first: 50) { nodes { id name url } } viewer { assignedIssues(first: 50, orderBy: updatedAt) { nodes { identifier title description url state { name } project { id name url } } } } }',
  }))
  if (Array.isArray(result['errors']) && result['errors'].length) throw new TaskSourceError('Linear 查询失败，请检查 API 密钥和工作区访问权限。')
  const data = object(result['data'])
  const projects = new Map<string, TaskSourceProject>()
  function addProject(p: Row) {
    const id = field(p['id']), title = field(p['name'])
    if (id && title) projects.set(id, { id, title, url: link(p['url'], 'https://linear.app') })
    return id || undefined
  }
  rows(object(data['projects'])['nodes']).forEach(addProject)
  const tasks = rows(object(object(data['viewer'])['assignedIssues'])['nodes']).map(item => ({
    id: field(item['identifier']), title: field(item['title']), url: link(item['url'], 'https://linear.app'),
    state: field(object(item['state'])['name']), description: field(item['description'], 1000), projectId: addProject(object(item['project'])),
  }))
  return { projects: [...projects.values()], tasks: tasks.filter(t => t.id && t.title) }
}

async function jiraData({ base, cloud, authorization }: JiraServer, signal: AbortSignal): Promise<TaskSourceData> {
  const headers = { Authorization: authorization }
  const [catalog, result] = await Promise.all([
    request(base + (cloud ? '/rest/api/3/project/search?maxResults=50' : '/rest/api/2/project'), headers, signal, undefined, !cloud),
    request(base + (cloud ? '/rest/api/3/search/jql' : '/rest/api/2/search'), headers, signal, {
      jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC',
      maxResults: 50, fields: ['summary', 'description', 'status', 'project'],
    }, !cloud),
  ])
  const projects = new Map<string, TaskSourceProject>()
  function addProject(p: Row) {
    const id = field(p['key']), title = field(p['name'])
    if (id && title) projects.set(id, { id, title, url: base + '/browse/' + encodeURIComponent(id) })
    return id || undefined
  }
  rows(cloud ? object(catalog)['values'] : catalog).forEach(addProject)
  const tasks = rows(object(result)['issues']).map(item => {
    const fields = object(item['fields']), id = field(item['key'])
    return { id, title: field(fields['summary']), url: base + '/browse/' + encodeURIComponent(id),
      projectId: addProject(object(fields['project'])), state: field(object(fields['status'])['name']), description: jiraText(fields['description']) }
  })
  return { projects: [...projects.values()], tasks: tasks.filter(t => t.id && t.title) }
}

export function taskSources(env = process.env, lookup: (bin: string) => string | undefined = findExecutable) {
  const gh = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim()
  const gl = env.GITLAB_TOKEN?.trim()
  const ghBin = gh ? undefined : lookup('gh'), glBin = gl ? undefined : lookup('glab')
  const linear = env.LINEAR_API_KEY?.trim()
  const jira = jiraServer(env)
  const sources: TaskSource[] = [
    { id: 'github', label: 'GitHub', configured: Boolean(gh || ghBin), setup: '使用 gh auth login 登录 github.com，或为 Lumo 设置 GH_TOKEN 或 GITHUB_TOKEN。' },
    { id: 'gitlab', label: 'GitLab', configured: Boolean(gl || glBin), setup: '使用 glab auth login 登录 gitlab.com，或为 Lumo 设置 GITLAB_TOKEN。' },
    { id: 'linear', label: 'Linear', configured: Boolean(linear), setup: '为 Lumo 设置 LINEAR_API_KEY，使用有读取权限的个人 API 密钥。' },
    { id: 'jira', label: 'Jira', configured: Boolean(jira), setup: '请设置 HTTPS 站点地址 JIRA_BASE_URL。Jira Cloud 使用 JIRA_EMAIL 和 JIRA_API_TOKEN，自托管版使用 JIRA_PERSONAL_ACCESS_TOKEN。' },
  ]
  async function read(id: TaskSourceId, signal: AbortSignal): Promise<TaskSourceData> {
    if (id === 'github' && (gh || ghBin)) return gitData(true, path => gh
      ? request('https://api.github.com' + path, { Authorization: 'Bearer ' + gh }, signal)
      : cliRead(ghBin!, 'github.com', path, env, signal))
    if (id === 'gitlab' && (gl || glBin)) return gitData(false, path => gl
      ? request('https://gitlab.com/api/v4' + path, { 'PRIVATE-TOKEN': gl }, signal)
      : cliRead(glBin!, 'gitlab.com', path, env, signal))
    if (id === 'linear' && linear) return linearData(linear, signal)
    if (id === 'jira' && jira) return jiraData(jira, signal)
    throw new TaskSourceError('请先配置此来源的读取权限。')
  }
  return { sources, read }
}

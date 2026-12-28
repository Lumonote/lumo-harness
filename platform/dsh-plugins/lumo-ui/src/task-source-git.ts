import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import {
  apiPrefix, field, link, maxBytes, object, readLimit, readTimeout, request, rows, serverBase, TaskSourceError,
  type SourceCapability, type TaskSourceAdapter, type TaskSourceData, type TaskSourceProject, type TaskSourceTask,
} from './task-source-core.ts'

// Ask the official CLI to make the API request itself, never to print its login token.
function cliRead(bin: string, hostname: string, path: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<unknown> {
  const childEnv: NodeJS.ProcessEnv = { GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' }
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'PATH', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'GLAB_CONFIG_DIR']) {
    if (env[key]) childEnv[key] = env[key]
  }
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ['api', '--hostname', hostname, '--method', 'GET', path], {
      signal, cwd: childEnv.HOME ?? homedir(), env: childEnv, timeout: readTimeout(env) * 1000, maxBuffer: maxBytes, windowsHide: true, encoding: 'utf8',
    }, (error, stdout) => {
      if (error) { reject(new TaskSourceError('读取失败，请检查命令行登录状态、访问权限和网络。')); return }
      try { resolve(JSON.parse(stdout)) } catch { reject(new Error('Unexpected CLI result')) }
    })
    child.stdin?.end()
  })
}

type Lookup = (bin: string) => string | undefined
type Reader = (path: string, signal: AbortSignal) => Promise<unknown>

interface GitSite {
  base: string
  read: Reader
}

function gitSite(github: boolean, env: NodeJS.ProcessEnv, lookup: Lookup): GitSite | undefined {
  const host = github ? 'github.com' : 'gitlab.com'
  const base = serverBase((github ? env.GITHUB_BASE_URL : env.GITLAB_BASE_URL)?.trim() || 'https://' + host)
  if (!base) return
  const cloud = base === 'https://' + host
  const prefix = apiPrefix(github ? env.GITHUB_API_PATH : env.GITLAB_API_PATH, github ? cloud ? '' : '/api/v3' : '/api/v4')
  if (prefix === undefined) return
  const token = github
    ? cloud ? env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() : env.GH_ENTERPRISE_TOKEN?.trim()
    : cloud ? env.GITLAB_TOKEN?.trim() : env.GITLAB_SELF_HOSTED_TOKEN?.trim()
  if (token) {
    const api = (github && cloud ? 'https://api.github.com' : base) + prefix
    const headers: Record<string, string> = github ? { Authorization: 'Bearer ' + token } : { 'PRIVATE-TOKEN': token }
    return { base, read: (path, signal) => request(api + path, headers, signal, undefined, !cloud) }
  }
  // A configured internal site must never fall back to the public CLI account.
  if (!cloud || (github ? env.GITHUB_API_PATH : env.GITLAB_API_PATH)?.trim()) return
  const bin = lookup(github ? 'gh' : 'glab')
  if (bin) return { base, read: (path, signal) => cliRead(bin, host, path, env, signal) }
}

function gitLink(raw: unknown, base: string) {
  const url = link(raw, new URL(base).origin)
  return url?.startsWith(base + '/') ? url : undefined
}

async function gitData({ base, read }: GitSite, kind: 'github' | 'gitlab' | 'mr', limit: number, signal: AbortSignal): Promise<TaskSourceData> {
  const github = kind === 'github', merge = kind === 'mr'
  const [repos, issues] = await Promise.all([
    read(github ? '/user/repos?per_page=' + limit + '&sort=pushed' : '/projects?membership=true&per_page=' + limit + '&order_by=last_activity_at', signal),
    read(github ? '/issues?filter=assigned&state=open&per_page=' + limit + '&sort=updated'
      : (merge ? '/merge_requests' : '/issues') + '?scope=assigned_to_me&state=opened&per_page=' + limit + '&order_by=updated_at', signal),
  ])
  const projects = new Map<string, TaskSourceProject>()
  for (const repo of rows(repos)) {
    const title = field(github ? repo['full_name'] : repo['path_with_namespace'])
    const id = github ? title : field(repo['id'])
    if (title && id) projects.set(id, { id, title, url: gitLink(github ? repo['html_url'] : repo['web_url'], base) })
  }
  const tasks: TaskSourceTask[] = []
  for (const issue of rows(issues)) {
    if (github && issue['pull_request']) continue
    const repo = object(issue['repository'])
    const url = gitLink(github ? issue['html_url'] : issue['web_url'], base)
    const path = url?.slice(base.length + 1).split(github ? '/issues/' : merge ? '/-/merge_requests/' : '/-/issues/')[0]
    const projectId = github ? field(repo['full_name']) || path : field(issue['project_id'])
    const number = field(github ? issue['number'] : issue['iid'])
    const title = field(issue['title'])
    if (!projectId || !number || !title) continue
    if (!projects.has(projectId) && path) projects.set(projectId, { id: projectId, title: path, url: base + '/' + path })
    tasks.push({ id: projectId + (merge ? '!' : '#') + number, projectId, title, url, state: field(issue['state']),
      description: field(github ? issue['body'] : issue['description'], 1000) })
  }
  return { projects: [...projects.values()], tasks }
}

async function gitlabCI({ base, read }: GitSite, resource: 'pipelines' | 'jobs', project: string, limit: number, signal: AbortSignal): Promise<TaskSourceData> {
  const result = await read('/projects/' + encodeURIComponent(project) + '/' + resource + '?per_page=' + limit, signal)
  const tasks = rows(result).map(item => {
    const id = field(item['id']), ref = field(item['ref'])
    const name = field(item['name']) || (resource === 'pipelines' ? 'Pipeline' : 'Job')
    const title = [name, ref].filter(Boolean).join(' · ')
    const details = [field(item['stage']), field(item['source']), field(item['sha'], 12), field(item['created_at'])]
    return { id, projectId: project, title, state: field(item['status']), description: details.filter(Boolean).join(' · '), url: gitLink(item['web_url'], base) }
  }).filter(item => item.id)
  return { projects: [{ id: project, title: project }], tasks }
}

export function validGitlabProject(value: string): boolean {
  return value.length <= 240 && value.split('/').every(segment => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(segment))
}

export function githubSource(env: NodeJS.ProcessEnv, lookup: Lookup): TaskSourceAdapter {
  const site = gitSite(true, env, lookup)
  return {
    id: 'github', label: 'GitHub', description: '仓库和分配给我的议题',
    setup: '使用 gh auth login 登录 github.com 或设置 GH_TOKEN / GITHUB_TOKEN。企业服务器使用 GITHUB_BASE_URL 和 GH_ENTERPRISE_TOKEN。',
    capabilities: [{ id: 'issues', label: '我的议题', kind: 'work', groupLabel: '项目', itemLabel: '工单',
      read: site ? signal => gitData(site, 'github', readLimit(env), signal) : undefined }],
  }
}

export function gitlabSource(env: NodeJS.ProcessEnv, lookup: Lookup): TaskSourceAdapter {
  const site = gitSite(false, env, lookup)
  const project = env.GITLAB_PROJECT?.trim()
  const limit = readLimit(env)
  const ci = (id: 'pipelines' | 'jobs', label: string): SourceCapability => ({
    id, label, kind: 'ops', groupLabel: '项目', itemLabel: label,
    setup: '读取 CI 还需设置 GITLAB_PROJECT，填写项目编号或完整的组/项目路径。',
    read: site && project && validGitlabProject(project) ? signal => gitlabCI(site, id, project, limit, signal) : undefined,
  })
  return {
    id: 'gitlab', label: 'GitLab', description: '项目、议题、合并请求、流水线和作业',
    setup: '公司站点使用 GITLAB_BASE_URL 和 GITLAB_SELF_HOSTED_TOKEN。gitlab.com 使用 glab auth login 或 GITLAB_TOKEN。',
    capabilities: [
      { id: 'issues', label: '我的议题', kind: 'work', groupLabel: '项目', itemLabel: '工单',
        read: site ? signal => gitData(site, 'gitlab', limit, signal) : undefined },
      { id: 'merge-requests', label: '我的合并请求', kind: 'work', groupLabel: '项目', itemLabel: '合并请求',
        read: site ? signal => gitData(site, 'mr', limit, signal) : undefined },
      ci('pipelines', '流水线'), ci('jobs', '作业'),
    ],
  }
}

import {
  apiPrefix, field, link, object, readLimit, request, rows, serverBase, TaskSourceError,
  type Row, type TaskSourceAdapter, type TaskSourceData, type TaskSourceProject,
} from './task-source-core.ts'

interface JiraServer { base: string; api: string; cloud: boolean; authorization: string }
function jiraServer(env: NodeJS.ProcessEnv): JiraServer | undefined {
  const base = serverBase(env.JIRA_BASE_URL)
  if (!base) return
  const url = new URL(base)
  const cloud = /(?:^|\.)atlassian\.net\.?$/iu.test(url.hostname)
  const prefix = apiPrefix(env.JIRA_API_PATH, cloud ? '/rest/api/3' : '/rest/api/2')
  if (prefix === undefined) return
  const api = base + prefix
  if (cloud) {
    const email = env.JIRA_EMAIL?.trim(), token = env.JIRA_API_TOKEN?.trim()
    if (!/^[a-z0-9][a-z0-9-]*\.atlassian\.net$/iu.test(url.host) || url.pathname !== '/' || !email || !token) return
    return { base, api, cloud, authorization: 'Basic ' + Buffer.from(email + ':' + token).toString('base64') }
  }
  const pat = env.JIRA_PERSONAL_ACCESS_TOKEN?.trim()
  if (pat) return { base, api, cloud, authorization: 'Bearer ' + pat }
}
function jiraText(v: unknown, depth = 0): string {
  if (depth > 8 || typeof v === 'string') return field(v, 1000)
  const node = object(v), content = node['content']
  return Array.isArray(content)
    ? content.slice(0, 32).map(item => jiraText(item, depth + 1)).join(' ').trim().slice(0, 1000)
    : field(node['text'], 1000)
}

async function linearData(key: string, api: string, origin: string, limit: number, signal: AbortSignal): Promise<TaskSourceData> {
  const result = object(await request(api, { Authorization: key }, signal, {
    query: 'query LumoTasks { projects(first: ' + limit + ') { nodes { id name url } } viewer { assignedIssues(first: ' + limit + ', orderBy: updatedAt) { nodes { identifier title description url state { name } project { id name url } } } } }',
  }, origin !== 'https://linear.app'))
  if (Array.isArray(result['errors']) && result['errors'].length) throw new TaskSourceError('Linear 查询失败，请检查 API 密钥和工作区访问权限。')
  const data = object(result['data'])
  const projects = new Map<string, TaskSourceProject>()
  function addProject(p: Row) {
    const id = field(p['id']), title = field(p['name'])
    if (id && title) projects.set(id, { id, title, url: link(p['url'], origin) })
    return id || undefined
  }
  rows(object(data['projects'])['nodes']).forEach(addProject)
  const tasks = rows(object(object(data['viewer'])['assignedIssues'])['nodes']).map(item => ({
    id: field(item['identifier']), title: field(item['title']), url: link(item['url'], origin),
    state: field(object(item['state'])['name']), description: field(item['description'], 1000), projectId: addProject(object(item['project'])),
  }))
  return { projects: [...projects.values()], tasks: tasks.filter(t => t.id && t.title) }
}

async function jiraData({ base, api, cloud, authorization }: JiraServer, limit: number, signal: AbortSignal): Promise<TaskSourceData> {
  const headers = { Authorization: authorization }
  const [catalog, result] = await Promise.all([
    request(api + (cloud ? '/project/search?maxResults=' + limit : '/project'), headers, signal, undefined, !cloud),
    request(api + (cloud ? '/search/jql' : '/search'), headers, signal, {
      jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC',
      maxResults: limit, fields: ['summary', 'description', 'status', 'project'],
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

export function jiraSource(env: NodeJS.ProcessEnv): TaskSourceAdapter {
  const server = jiraServer(env)
  return {
    id: 'jira', label: 'Jira', description: '项目和分配给我的未完成工单',
    setup: '设置 JIRA_BASE_URL。Jira Cloud 使用 JIRA_EMAIL 和 JIRA_API_TOKEN，自托管版使用 JIRA_PERSONAL_ACCESS_TOKEN。',
    capabilities: [{ id: 'issues', label: '我的工单', kind: 'work', groupLabel: '项目', itemLabel: '工单',
      read: server ? signal => jiraData(server, readLimit(env), signal) : undefined }],
  }
}

export function linearSource(env: NodeJS.ProcessEnv): TaskSourceAdapter {
  const base = serverBase(env.LINEAR_BASE_URL?.trim() || 'https://api.linear.app')
  const prefix = apiPrefix(env.LINEAR_API_PATH, '/graphql')
  const cloud = base === 'https://api.linear.app'
  const key = (cloud ? env.LINEAR_API_KEY : env.LINEAR_SERVER_API_KEY)?.trim()
  return {
    id: 'linear', label: 'Linear', description: '项目、工单和相关技能',
    setup: '设置 LINEAR_API_KEY，或为自定义服务设置 LINEAR_BASE_URL 和 LINEAR_SERVER_API_KEY。',
    capabilities: [{ id: 'issues', label: '我的工单', kind: 'work', groupLabel: '项目', itemLabel: '工单',
      read: base && prefix !== undefined && key ? signal => linearData(key, base + prefix,
        cloud ? 'https://linear.app' : new URL(base).origin, readLimit(env), signal) : undefined }],
  }
}

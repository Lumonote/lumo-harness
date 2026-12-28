import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import { apiPrefix, field, object, readLimit, request, rows, serverBase, TaskSourceError,
  type SourceCapability, type TaskSourceAdapter, type TaskSourceTask } from './task-source-core.ts'

const positiveId = /^[1-9]\d{0,15}$/u

// ZenTao descriptions can contain HTML, including attachment URLs with credentials.
// Keep the visible text only, never the markup or element attributes.
function description(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text: string[] = []
  function collect(node: DefaultTreeAdapterMap['node'], depth: number) {
    if ('value' in node) text.push(node.value)
    if (depth < 24 && 'childNodes' in node && node.nodeName !== 'script' && node.nodeName !== 'style') {
      for (const child of node.childNodes) collect(child, depth + 1)
    }
  }
  collect(parseFragment(value.slice(0, 8192)), 0)
  return field(text.join(' '), 1000)
}

export function zentaoSource(env: NodeJS.ProcessEnv): TaskSourceAdapter {
  const base = serverBase(env.ZENTAO_BASE_URL)
  const version = env.ZENTAO_API_VERSION?.trim() || 'v2'
  const prefix = apiPrefix(env.ZENTAO_API_PATH, '/api.php/' + version)
  const token = env.ZENTAO_TOKEN?.trim()
  const limit = readLimit(env)
  const execution = env.ZENTAO_EXECUTION_ID?.trim(), product = env.ZENTAO_PRODUCT_ID?.trim()
  const setup = '设置 HTTPS 地址 ZENTAO_BASE_URL 和 ZENTAO_TOKEN。任务需 ZENTAO_EXECUTION_ID，缺陷和需求需 ZENTAO_PRODUCT_ID。ZENTAO_API_VERSION 默认 v2，也可选 v1。'

  function list(id: 'tasks' | 'bugs' | 'stories', itemLabel: string, module: string, filter: string): SourceCapability {
    const isTask = id === 'tasks'
    const scope = isTask ? execution : product
    const groupLabel = isTask ? '执行' : '产品'
    const meta: SourceCapability = { id, label: '分配给我的' + itemLabel, kind: 'work', groupLabel, itemLabel }
    if (!base || !token || prefix === undefined || !['v1', 'v2'].includes(version)) return meta
    if (!scope || !positiveId.test(scope)) return { ...meta, setup: '请将 ' + (isTask ? 'ZENTAO_EXECUTION_ID' : 'ZENTAO_PRODUCT_ID') + ' 设为正整数。' }
    const api = base + prefix
    const path = (isTask ? '/executions/' : '/products/') + scope + '/' + id
    const query = version === 'v2' ? filter + '&recPerPage=' + limit : 'limit=' + limit + (id === 'stories' ? '&status=assignedtome' : '')
    const headers = { Token: token }
    return { ...meta, read: async signal => {
      // v1 documents a server-side assignee filter only for stories. Restrict
      // the other lists to the token holder before projecting any fields.
      const localFilter = version === 'v1' && id !== 'stories'
      const [response, user] = await Promise.all([
        request(api + path + '?' + query, headers, signal, undefined, true),
        localFilter ? request(api + '/user', headers, signal, undefined, true) : undefined,
      ])
      const result = object(response)
      const account = object(object(user)['profile'])['account']
      if ((result['status'] !== undefined && result['status'] !== 'success') || (localFilter && (typeof account !== 'string' || !account.trim()))) {
        throw new TaskSourceError('禅道读取失败，请检查 API 版本、令牌和访问权限。')
      }
      const tasks: TaskSourceTask[] = []
      for (const row of rows(result[id]).slice(0, limit)) {
        const assigned = row['assignedTo']
        if (localFilter && (typeof assigned === 'string' ? assigned : object(assigned)['account']) !== account) continue
        const number = field(row['id']), title = field(row[isTask ? 'name' : 'title'])
        if (!positiveId.test(number) || !title) continue
        const status = row['status']
        tasks.push({ id: module.toUpperCase() + '-' + number, projectId: scope, title,
          state: field(status) || field(object(status)['name']),
          description: description(row[isTask ? 'desc' : id === 'bugs' ? 'steps' : 'spec']),
          url: base + '/' + module + '-view-' + number + '.html' })
      }
      return { projects: [{ id: scope, title: groupLabel + ' #' + scope }], tasks }
    } }
  }

  return {
    id: 'zentao', label: '禅道', description: '查看分配给我的任务、缺陷和需求',
    setup: version === 'v1' ? setup + 'v1 任务和缺陷仅在首批数据中筛选。' : setup,
    capabilities: [
      list('tasks', '任务', 'task', 'status=assignedtome'),
      list('bugs', '缺陷', 'bug', 'browseType=assigntome'),
      list('stories', '需求', 'story', 'browseType=assignedtome'),
    ],
  }
}

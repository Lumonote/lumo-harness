import { apiPrefix, field, object, readLimit, request, rows, serverBase, TaskSourceError,
  type Row, type SourceCapability, type TaskSourceAdapter, type TaskSourceTask } from './task-source-core.ts'

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u

export function zadigSource(env: NodeJS.ProcessEnv): TaskSourceAdapter {
  const base = serverBase(env.ZADIG_BASE_URL)
  const prefix = apiPrefix(env.ZADIG_API_PATH, '/openapi')
  const token = env.ZADIG_TOKEN?.trim(), project = env.ZADIG_PROJECT?.trim(), workflow = env.ZADIG_WORKFLOW?.trim() ?? ''
  const limit = readLimit(env)
  function list(id: string, label: string, path: string, property: string | undefined,
    projectRow: (row: Row) => TaskSourceTask | undefined): SourceCapability {
    const meta: SourceCapability = { id, label, kind: 'ops', groupLabel: '项目', itemLabel: label }
    if (!base || prefix === undefined || !token || !project || !identifier.test(project)) return meta
    if (id === 'runs' && (!workflow || !identifier.test(workflow))) return { ...meta, setup: '读取执行记录还需设置工作流标识 ZADIG_WORKFLOW。' }
    const url = base + prefix + path + '?projectKey=' + project + (id === 'runs' ? '&pageSize=' + limit : '')
    return { ...meta, read: async signal => {
      const response = await request(url, { Authorization: 'Bearer ' + token }, signal, undefined, true)
      const result = object(response)
      if (result['type'] === 'error') throw new TaskSourceError('Zadig 读取失败，请检查项目、工作流和访问权限。')
      const tasks: TaskSourceTask[] = []
      for (const row of rows(property ? result[property] : response).slice(0, limit)) {
        const task = projectRow(row)
        if (task?.id && task.title) tasks.push({ ...task, projectId: project })
      }
      return { projects: [{ id: project, title: project }], tasks }
    } }
  }
  function environments(production: boolean) {
    const label = production ? '生产环境' : '测试环境'
    return list(production ? 'production' : 'environments', label, production ? '/environments/production' : '/environments', undefined, row => {
      if (row['production'] !== undefined && row['production'] !== production) return
      const id = field(row['env_name']), namespace = field(row['namespace'])
      return { id, title: namespace ? label + ' · ' + namespace : label + ' · ' + id, state: field(row['status']) }
    })
  }
  return {
    id: 'zadig', label: 'Zadig', description: '查看工作流、执行记录和测试、生产环境状态',
    setup: '设置 HTTPS 地址 ZADIG_BASE_URL、ZADIG_TOKEN 和项目标识 ZADIG_PROJECT。可用 ZADIG_WORKFLOW 指定工作流标识。',
    capabilities: [
      list('workflows', '工作流', '/workflows', 'workflows', row => ({
        id: field(row['workflow_key']), title: field(row['workflow_name']) || field(row['workflow_key']), state: field(row['type']),
      })),
      environments(false),
      environments(true),
      list('runs', '执行记录', '/workflows/custom/' + workflow + '/tasks', 'workflow_tasks', row => {
        if (row['project_key'] !== project || row['workflow_key'] !== workflow) return
        const number = field(row['task_id'])
        if (!/^[1-9]\d*$/u.test(number)) return
        return { id: workflow + '#' + number, title: field(row['workflow_name']) || workflow, state: field(row['status']) }
      }),
    ],
  }
}

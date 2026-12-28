import { actionRequest, type SourceAction } from './task-action-core.ts'
import { apiPrefix, object, serverBase, TaskSourceError, type TaskSourceField } from './task-source-core.ts'

type Input = Record<string, string>
const taskId: TaskSourceField = { key: 'taskId', label: '任务编号', required: true, placeholder: '123 或 TASK-123' }
const assignee: TaskSourceField = { key: 'assignedTo', label: '指派给', required: true, placeholder: '禅道登录账号' }

function positiveId(value: unknown): string {
  if (typeof value !== 'number' && typeof value !== 'string') return ''
  return /^[1-9]\d{0,15}$/u.test(String(value)) && Number.isSafeInteger(Number(value)) ? String(value) : ''
}

function failed(result: Record<string, unknown>): boolean {
  return !!result.error || result.status === 'fail' || result.status === 'failed' || result.status === 'error'
}

function taskNumber(input: Input): string {
  const id = positiveId(input.taskId?.replace(/^TASK-/iu, ''))
  if (!id) throw new TaskSourceError('请输入有效的禅道任务编号。')
  return id
}

function validateFields(input: Input) {
  if (input.name && input.name.length > 255) throw new TaskSourceError('任务名称不能超过 255 个字符。')
  if (input.assignedTo && !/^[\p{L}\p{N}_.@+-]{1,128}$/u.test(input.assignedTo)) throw new TaskSourceError('请填写单个禅道登录账号。')
  if (input.estimate && !/^\d{1,6}(?:\.\d{1,2})?$/u.test(input.estimate)) throw new TaskSourceError('预计工时须为非负数，最多保留两位小数。')
  for (const day of [input.estStarted, input.deadline]) {
    if (!day) continue
    if (!/^[1-9]\d{3}-\d{2}-\d{2}$/u.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
      throw new TaskSourceError('请按 YYYY-MM-DD 填写有效日期。')
    }
  }
  if (input.estStarted && input.deadline && input.estStarted > input.deadline) throw new TaskSourceError('截止日期不能早于预计开始日期。')
}

function taskBody(input: Input, fields: TaskSourceField[]) {
  const body: Record<string, string | number> = {}
  for (const { key } of fields) {
    const value = input[key]
    if (!value || key === 'taskId') continue
    if (key === 'estimate' || key === 'pri') body[key] = Number(value)
    else if (key === 'desc') body[key] = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    else body[key] = value
  }
  return body
}

export function zentaoActions(env: NodeJS.ProcessEnv): SourceAction[] {
  const base = serverBase(env.ZENTAO_BASE_URL)
  const version = env.ZENTAO_API_VERSION?.trim() || 'v2'
  const prefix = apiPrefix(env.ZENTAO_API_PATH, '/api.php/' + version)
  const token = env.ZENTAO_TOKEN?.trim()
  const scope = positiveId(env.ZENTAO_EXECUTION_ID?.trim())
  const v1 = version === 'v1'
  const editFields: TaskSourceField[] = [
    { key: 'name', label: '任务名称' },
    { key: 'type', label: '任务类型', options: ['design', 'devel', 'request', 'test', 'study', 'discuss', 'ui', 'affair', 'misc'] },
    { key: 'estStarted', label: '预计开始日期', placeholder: 'YYYY-MM-DD' },
    { key: 'deadline', label: '截止日期', placeholder: 'YYYY-MM-DD' },
    { key: 'pri', label: '优先级', options: ['1', '2', '3', '4'] },
    { key: 'estimate', label: '预计工时（小时）', placeholder: '例如 1.5' },
  ]
  if (!v1) editFields.push({ key: 'desc', label: '任务描述（纯文本）' })
  const createFields = editFields.map(f => ({ ...f, required: f.key === 'name' || (v1 && ['type', 'estStarted', 'deadline'].includes(f.key)) }))
  createFields.splice(2, 0, { ...assignee, required: v1 })
  const target = scope ? '禅道执行 #' + scope : '未设置执行 ID'
  const actions: SourceAction[] = [
    { id: 'create-task', label: '创建任务', target, fields: createFields, validate: validateFields },
    { id: 'assign-task', label: '指派任务', target, fields: [taskId, assignee], validate(input) {
      taskNumber(input)
      validateFields(input)
    } },
    { id: 'update-task', label: '修改任务', target, fields: [taskId, ...editFields], validate(input) {
      taskNumber(input)
      if (!editFields.some(f => input[f.key])) throw new TaskSourceError('请至少填写一个需要修改的字段。')
      validateFields(input)
    } },
  ]
  if (!base || prefix === undefined || !token || !scope || (!v1 && version !== 'v2')) {
    return actions.map(a => ({ ...a, setup: '请配置禅道服务地址、令牌、API 版本和执行 ID。' }))
  }

  const api = base + prefix, headers = { Token: token }
  const executionTasks = api + '/executions/' + scope + '/tasks'
  async function inScope(id: string, signal: AbortSignal): Promise<boolean> {
    const result = object(await actionRequest(api + '/tasks/' + id, headers, signal, 'GET'))
    if (failed(result)) return false
    const detail = result.task === undefined ? result : object(result.task)
    if (v1 || detail.id !== undefined || detail.execution !== undefined) {
      return positiveId(detail.id) === id && positiveId(detail.execution) === scope
    }
    // Some v2 servers return only {status: "success"} for task details.
    // Require a positive membership match in the configured execution before PUT.
    if (result.status !== 'success') return false
    for (let page = 1; page <= 5; page++) {
      const url = executionTasks + '?status=all&recPerPage=50&pageID=' + page
      const list = object(await actionRequest(url, headers, signal, 'GET'))
      if (list.status !== 'success' || !Array.isArray(list.tasks)) return false
      const row = list.tasks.find(item => positiveId(object(item).id) === id)
      if (row) return positiveId(object(row).execution) === scope
      if (list.tasks.length < 50) break
    }
    return false
  }

  return actions.map(action => ({ ...action, run: async (input, signal) => {
    const create = action.id === 'create-task'
    const id = create ? '' : taskNumber(input)
    if (!create && !(await inScope(id, signal))) throw new TaskSourceError('无法确认任务属于当前执行，本次未写入。')
    const body = taskBody(input, action.fields)
    if (create && !v1) body.executionID = Number(scope)
    const url = create ? (v1 ? executionTasks : api + '/tasks') : api + '/tasks/' + id
    const result = object(await actionRequest(url, headers, signal, create ? 'POST' : 'PUT', body))
    const number = positiveId(result.id)
    const success = v1
      ? !!number && positiveId(result.execution) === scope
      : result.status === 'success' && (!create || !!number)
    if (!success || failed(result) || (id && result.id !== undefined && number !== id)) {
      throw new TaskSourceError('禅道未确认操作成功，请先在禅道核对任务后再决定是否重试。')
    }
    return '已' + action.label + ' TASK-' + (id || number) + '。'
  } }))
}

import { TaskSourceError, type TaskSource } from './task-source-core.ts'

export interface SourceIntent {
  provider?: string
  instance?: string
  capability?: string
  action?: string
  query?: string
}

const aliases: Record<string, string[]> = { k8s: ['kubernetes', 'kube'], docker: ['swarm'], zentao: ['禅道', '禪道'] }
const reads: Record<string, string[]> = {
  issues: ['issue', '工单', '议题'], 'merge-requests': ['merge request', 'merge requests', 'mr', '合并请求'],
  pipelines: ['pipeline', '流水线'], jobs: ['job', '作业'], tasks: ['task', '任务'],
  bugs: ['bug', '缺陷'], stories: ['story', '需求'], workflows: ['workflow', '工作流'],
  runs: ['执行记录', '运行记录', '流水线', 'pipeline', 'pipelines'], environments: ['测试环境'], production: ['生产环境'],
  containers: ['container', '容器'], images: ['image', '镜像'], pods: ['pod'],
  deployments: ['deployment'], services: ['service', '服务'],
}
const changes: Record<string, string[]> = {
  'create-task': ['新建任务', '创建任务', 'create task'], 'assign-task': ['指派', '改派', 'assign'],
  'update-task': ['修改任务', '编辑任务', 'update task'], trigger: ['触发', 'trigger'],
  release: ['发布', 'release'], rollback: ['回滚', 'rollback', 'roll back'],
  start: ['启动', 'start'], stop: ['停止', '停机', 'stop'], restart: ['重启', 'restart'],
  scale: ['扩容', '缩容', '扩缩容', 'scale'],
}
const excluded = /不要|不必|禁止|不用|取消|避免|排除|暂不|不能|不许|无需|别(?:再|用|在|对|重启|停止|启动|回滚|发布)|\b(?:never|not|cancel|don't|except|exclude|avoid)\b/u
const readOnly = /只(?:看|读|查|列出)|仅(?:看|查|列出)|\bread[- ]only\b/u
const environmentNames = [
  ['生产', '线上', 'prod', 'production'], ['预发布', 'staging'], ['测试', 'test', 'testing'], ['开发', 'dev', 'development'],
]

// Project a positive list of routing metadata. In particular, never forward
// connection fields, instructions, account addresses, credentials or roles.
function scope(source: TaskSource): Record<string, string> {
  const values = source.profile?.values
  const result: Record<string, string> = {}
  for (const key of ['project', 'environment', 'context', 'namespace', 'executionId', 'productId', 'workflow', 'maxReplicas']) {
    const value = values?.[key]
    if (value && /^[\p{L}\p{N}][\p{L}\p{N}._+ /-]{0,127}$/u.test(value)) result[key] = value
  }
  return result
}
const label = (source: TaskSource) => /[:@\\\x00-\x1f\u202a-\u202e\u2066-\u2069]|\/\//u.test(source.label) ? source.id : source.label
const readable = (s: TaskSource) => s.capabilities.filter(c => c.configured)
const writable = (s: TaskSource) => s.actions?.filter(a => a.configured && a.allowed) ?? []

export function chatCatalog(sources: TaskSource[]) {
  return sources.filter(s => readable(s).length || writable(s).length).map(s => ({
    instance: s.id, provider: s.provider, label: label(s), scope: scope(s),
    capabilities: readable(s).map(({ id, label }) => ({ id, label })),
    actions: writable(s).map(({ id, label, fields }) => ({
      id, label, fields: fields.filter(field => !field.secret).map(({ key, label, required, options, hint }) =>
        ({ key, label, required: !!required, ...(options && { options }), ...(hint && { hint }) })),
    })),
  }))
}

// Match complete ASCII tokens, while allowing Chinese text beside them.
// Use string matching for user-defined labels, never user-supplied patterns.
function mentions(text: string, term: string): boolean {
  const word = term.toLowerCase()
  if (!word) return false
  const token = /[a-z0-9_/]/u
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
    if (token.test(word[0]!) && token.test(text[i - 1] ?? '')) continue
    if (token.test(word.at(-1)!) && token.test(text[i + word.length] ?? '')) continue
    return true
  }
  return false
}

function clarify(message: string, choices: TaskSource[] = []): never {
  const list = choices.filter(s => readable(s).length || writable(s).length).slice(0, 8)
    .map(s => s.provider + ' · ' + label(s) + ' (' + s.id + ')')
  throw new TaskSourceError(message + (list.length ? ' 可选实例为 ' + list.join('、') + '。' : ''))
}

export function resolveIntent(sources: TaskSource[], hint: SourceIntent, previous?: { instance: string; provider: string }):
  { source: TaskSource; kind: 'read' | 'write'; id: string } {
  if (!hint || typeof hint !== 'object' || Array.isArray(hint) || Object.entries(hint).some(([key, value]) =>
    !['provider', 'instance', 'capability', 'action', 'query'].includes(key) ||
    value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > (key === 'query' ? 4096 : 128)))) {
    clarify('请检查平台、实例和操作参数。')
  }
  const query = hint.query?.trim().toLowerCase() ?? ''
  const action = hint.action?.trim(), capability = hint.capability?.trim()
  if (!action && !capability && !query) clarify('请指定要读取的内容或执行的操作。')
  if (action && capability) clarify('每次只能选择一个读取或变更操作。')
  const has = (word: string) => mentions(query, word)
  const operation = query.replaceAll('预发布', '')
  const writes = Object.keys(changes).filter(id => changes[id]!.some(term => mentions(operation, term)))
  if (excluded.test(query)) clarify('本次描述包含排除条件，请明确指定单个操作目标。')
  const conflict = writes.some(id => id !== action && !(action === 'create-task' && id === 'assign-task') &&
    !(id === 'trigger' && (action === 'release' || action === 'rollback')))
  if (action && (conflict || readOnly.test(query))) {
    clarify('变更意图存在否定或冲突，请重新确认要执行的操作。')
  }
  if (!action && !capability && writes.length) clarify('变更必须指定明确的 action，不能只根据文字执行。')

  // Resolve the destination before checking permission. A denied production
  // target must never fall through to a writable staging instance.
  const providers = [...new Set(sources.map(s => s.provider))]
  const names = (id: string) => [id, ...(aliases[id] ?? [])]
  const provider = hint.provider?.trim().toLowerCase()
  const requested = provider && providers.find(id => names(id).includes(provider))
  const named = providers.filter(id => names(id).some(has))
  if (provider && !requested) clarify('找不到指定平台。')
  if (named.length > 1 || requested && named.length && !named.includes(requested)) clarify('平台信息冲突，请指定一个平台。')
  const platform = requested || named[0]
  const instance = hint.instance?.trim().toLowerCase()
  const matching = sources.filter(s => !platform || s.provider === platform)
  const ids = sources.filter(s => s.id !== s.provider && (has(s.id) || has(label(s))))
  const exact = matching.filter(s => s.id.toLowerCase() === instance || label(s).toLowerCase() === instance)
  if (instance && exact.length !== 1) clarify('实例名称不存在或不唯一，请指定实例 ID。', exact.length ? exact : matching)
  if (ids.length > 1 || ids[0] && (!matching.includes(ids[0]) || instance && ids[0] !== exact[0])) {
    clarify('对话中有多个目标，请确认实例 ID。', ids)
  }
  const explicit = exact[0] ?? ids[0]
  const scoped = matching.filter(s => Object.entries(scope(s)).some(([key, value]) =>
    ['project', 'environment', 'context', 'namespace', 'workflow'].includes(key) && !/^\d+$/u.test(value) && has(value)))
  if (explicit && scoped.length && !scoped.includes(explicit)) clarify('指定实例与对话中的目标范围不一致。', scoped)

  const readNames = (s: TaskSource) => s.capabilities.filter(c => [c.id, ...(reads[c.id] ?? [])].some(has))
  const possible = matching.filter(s => action ? s.actions?.some(a => a.id === action)
    : !capability || s.capabilities.some(c => c.id === capability))
  const targets = scoped.length ? scoped : possible.filter(s => s.profile || s.configured || s.actions?.some(a => a.configured))
  const mentioned = capability ? [] : targets.filter(s => readNames(s).length)
  const choices = mentioned.length ? mentioned : targets
  let source: TaskSource | undefined = explicit
  if (!source && !scoped.length && previous && (!platform || previous.provider === platform) &&
    choices.some(s => s.provider === previous.provider)) {
    source = choices.find(s => s.provider === previous.provider && s.id === previous.instance)
    if (!source) clarify('上次使用的实例已不可用，请重新指定。', choices)
  }
  if (!source) {
    if (choices.length !== 1) clarify('请明确指定平台和实例。', choices)
    source = choices[0]!
  }
  if (action) {
    // An old session target must not win over an explicit change of environment.
    // Aliases can veto an unsafe choice, never authorize a fuzzy match.
    if (['restart', 'stop', 'start', 'scale', 'release', 'rollback', 'trigger'].includes(action)) {
      const hints = environmentNames.filter(words => words.some(has))
      const destination = [label(source), ...Object.values(scope(source))].join(' ').toLowerCase()
      const environments = environmentNames.filter(words => words.some(word => mentions(destination, word)))
      if (hints.length > 1 || hints.length && (!explicit || environments.length) && !environments.includes(hints[0]!)) {
        clarify('无法确认本次操作的环境，请明确指定实例 ID。', choices)
      }
    }
    if (!writable(source).some(item => item.id === action)) clarify('目标实例未授权、未配置或不支持该操作。')
    return { source, kind: 'write', id: action }
  }
  const available = readable(source)
  const inferred = readNames(source)
  const options = inferred.length ? inferred : available
  const id = capability ?? (options.length === 1 ? options[0]?.id : undefined)
  if (!id) clarify('请指定需要读取的内容。' + available.map(c => c.id + '（' + c.label + '）').join('、'))
  if (!available.some(item => item.id === id)) clarify('目标实例未授权、未配置或不支持该读取内容。')
  return { source, kind: 'read', id }
}

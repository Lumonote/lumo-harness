// Both the workbench and the gateway parse the same narrow projection. In
// particular a registry row can never turn into a raw command in an API reply.
export const commandReasons = {
  waiting_authorization: '计量授权已过期，需原协调方重新授权',
  claim_unconfirmed: '节点已领取，尚无执行回执',
  round_running: '回合仍在执行，请核对节点进展',
  cleanup_pending: '执行结果已保存，等待授权清理',
  terminal_conflict: '命令与回合结论不同，需人工核对',
  identity_mismatch: '回合身份与原命令不符',
  projection_pending: '回合已结束，命令回执待补齐',
  missing_round: '暂未找到对应回合',
} as const
type Reason = keyof typeof commandReasons
export const validRef = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/u.test(v) && v !== '.' && v !== '..'
export const validTime = (v: unknown): v is string =>
  typeof v === 'string' && v.length < 64 && /^\d{4}-\d\d-\d\dT/.test(v) && Number.isFinite(Date.parse(v))
export const validCursor = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 4096 && !/[\u0000-\u001f]/u.test(v)

export function parseAttention(raw: unknown, project: string) {
  const invalid = (): never => { throw Error('线程核查记录格式或范围有误，请刷新。') }
  const page = raw as { items?: unknown; next_cursor?: string }
  if (!Array.isArray(page?.items) || page.items.length > 100 || (page.next_cursor != null && !validCursor(page.next_cursor))) return invalid()
  const seen = new Set<string>()
  const items = page.items.map((row: Record<string, unknown>) => {
    if (!row || row.project_id !== project || !validRef(row.id) || seen.has(row.id)
      || !validRef(row.task_id) || !validRef(row.thread_id) || !validRef(row.node_id)
      || typeof row.attempt !== 'number' || !Number.isSafeInteger(row.attempt) || row.attempt < 1
      || !validTime(row.created_at) || !validTime(row.last_progress_at)
      || typeof row.reason !== 'string' || !Object.hasOwn(commandReasons, row.reason)
      || typeof row.state !== 'string' || !['waiting','pending','claimed','completed','failed','expired'].includes(row.state)
      || (row.round_state != null && row.round_state !== '' && !validRef(row.round_state))
      || [row.authorization_expires_at, row.claimed_at, row.wake_deadline, row.review_at].some(t => t != null && !validTime(t))) return invalid()
    seen.add(row.id)
    return {
      id: row.id, project_id: project, task_id: row.task_id, thread_id: row.thread_id, node_id: row.node_id,
      attempt: row.attempt, state: row.state, reason: row.reason as Reason,
      created_at: row.created_at, last_progress_at: row.last_progress_at,
      round_state: row.round_state as string | undefined, has_successor: row.has_successor === true,
      reconcile_available: row.reconcile_available === true,
      claimed_at: row.claimed_at as string | undefined, review_at: row.review_at as string | undefined,
      authorization_expires_at: row.authorization_expires_at as string | undefined,
      wake_deadline: row.wake_deadline as string | undefined,
    }
  })
  return {items, next_cursor: page.next_cursor ?? ''}
}
export type AttentionItem = ReturnType<typeof parseAttention>['items'][number]

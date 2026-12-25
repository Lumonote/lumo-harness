import { executionID } from './chat-remote-api.ts'
import type { ReviewActor } from './run-review-panel.tsx'

export const questionStates = {
  open: '等待答复',
  answered: '答复已保存，等待执行人领取',
  claimed: '执行人已领取，等待确认接收',
  consumed: '执行人已确认接收，等待继续',
  resumed: '执行人已报告继续',
  cancelled: '提问已撤销',
  stale: '原运行已变更，问题已失效',
} as const
export const runtimeQuestionStates: Record<keyof typeof questionStates, string> = {
  open: 'Agent 等待澄清',
  answered: '答复已保存，等待工作器领取',
  claimed: '工作器已领取，尚未确认接收',
  consumed: '工作器已确认接收，等待模型返回文本',
  resumed: 'Agent 已使用答复完成文本回合',
  cancelled: '本次澄清已撤销',
  stale: '原运行已结束或变更，澄清已失效',
}
export const questionActions = {
  answer: '答复', offer: '转交答复', accept: '接受转交', decline: '婉拒转交', withdraw: '撤回转交',
  claim: '领取答复', consume: '确认已接收', resume: '报告已继续', cancel:'撤销提问', revoke:'撤销澄清',
} as const
type State = keyof typeof questionStates
export type QuestionAction = keyof typeof questionActions
export type Action = QuestionAction | 'ask'
const afterAction: Record<Action, State> = {
  ask:'open', offer:'open', withdraw:'open', accept:'open', decline:'open',
  answer:'answered', claim:'claimed', consume:'consumed', resume:'resumed', cancel:'cancelled', revoke:'cancelled',
}

export interface Question {
  id:string
  task_id:string
  task_title:string
  run_id:string
  attempt:number
  project_id:string
  node_id:string
  worker_id:string
  executor_kind?:'human'|'runtime'
  asked_by:string
  answerer:string
  offered_to?:string
  prompt:string
  answer?:string
  revision:number
  status:State
  updated_at:string
  created_at:string
  reminder:boolean
  actions:QuestionAction[]
}
export interface QuestionPage {
  realm:string
  user:string
  items:Question[]
  next_cursor:string
  can_ask?:boolean
  run_id?:string
  attempt?:number
  requester_user_id?:string
  task_title?:string
}

const uuid = (v:unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(v)
const taskID = (v:unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(v) && v !== '.' && v !== '..'
const positive = (v:unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const text = (v:unknown) => typeof v === 'string' && !!v.trim() && Array.from(v).length <= 4000
const date = (v:unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v))

// Membership and actions are authorized by Governance. Reject a misrouted
// response even if the page envelope happens to name the current account.
function inScope(q:Question, user:string) {
  const runtime = q.executor_kind === 'runtime'
  if (q.executor_kind !== undefined && !runtime && q.executor_kind !== 'human') return false
  if (runtime && (q.worker_id !== q.asked_by || !q.worker_id.startsWith('agent:') || !q.node_id)) return false
  if (!(runtime ? [q.answerer,q.offered_to] : [q.asked_by,q.answerer,q.offered_to]).includes(user)) return false
  if (q.status !== 'stale' && !(runtime && q.status === 'cancelled')
    && (['open','cancelled'].includes(q.status) ? !!q.answer : !text(q.answer))) return false
  return q.actions.every(action=>{
    if (runtime && ['claim','consume','resume','cancel'].includes(action)) return false
    switch (action) {
      case 'answer': case 'offer': case 'withdraw': return q.status === 'open' && q.answerer === user
      case 'accept': case 'decline': return q.status === 'open' && q.offered_to === user
      case 'cancel': return q.status === 'open' && q.asked_by === user
      case 'revoke': return runtime && ['open','answered','claimed'].includes(q.status) && q.answerer === user
      case 'claim': return q.status === 'answered' && q.asked_by === user
      case 'consume': return q.status === 'claimed' && q.asked_by === user
      case 'resume': return q.status === 'consumed' && q.asked_by === user
    }
  })
}

export function validQuestions(page:QuestionPage, actor:ReviewActor, task?:string): boolean {
  if (!page || page.realm !== actor.realm || page.user !== actor.userId || !Array.isArray(page.items)
    || page.items.length > 25 || typeof page.next_cursor !== 'string' || !/^[A-Za-z0-9_-]{0,1024}$/u.test(page.next_cursor)
    || (page.can_ask !== undefined && typeof page.can_ask !== 'boolean')
    || (page.requester_user_id !== undefined && typeof page.requester_user_id !== 'string')
    || (page.can_ask && (!task || !executionID(page.run_id) || !positive(page.attempt)))) return false
  const seen = new Set<string>()
  for (const q of page.items) {
    if (!q || !uuid(q.id) || seen.has(q.id) || !taskID(q.task_id) || (task && task !== q.task_id)
      || typeof q.task_title !== 'string' || !executionID(q.run_id) || !positive(q.attempt)
      || !positive(q.revision) || !text(q.prompt) || (q.answer !== undefined && typeof q.answer !== 'string')
      || typeof q.project_id !== 'string' || typeof q.node_id !== 'string' || !text(q.worker_id)
      || !text(q.asked_by) || !text(q.answerer) || (q.offered_to !== undefined && typeof q.offered_to !== 'string')
      || !date(q.created_at) || !date(q.updated_at) || typeof q.reminder !== 'boolean'
      || typeof q.status !== 'string' || !Object.hasOwn(questionStates,q.status)
      || !Array.isArray(q.actions) || !q.actions.every(a => typeof a === 'string' && Object.hasOwn(questionActions,a))
      || new Set(q.actions).size !== q.actions.length || !inScope(q,actor.userId)) return false
    seen.add(q.id)
  }
  return true
}

export interface QuestionInput {
  action:Action
  text?:string
  target_user_id?:string
}
export interface QuestionCommand extends QuestionInput {
  realm:string
  user:string
  operation_id:string
  run_id:string
  attempt:number
  expected_revision:number
  id?:string
}

export function validQuestionReceipt(value:unknown, sent:QuestionCommand): boolean {
  if (!value || typeof value !== 'object') return false
  const receipt = value as Record<string,unknown>
  return receipt['operation_id'] === sent.operation_id && uuid(receipt['id'])
    && (!sent.id || receipt['id'] === sent.id) && receipt['status'] === afterAction[sent.action]
    && receipt['revision'] === sent.expected_revision + 1
}

export function questionEndpoint(task?:string): string {
  if (task === undefined) return '/lumo/api/workforce/questions'
  if (!taskID(task)) throw Error('任务编号无效。')
  return `/lumo/api/tasks/${encodeURIComponent(task)}/questions`
}

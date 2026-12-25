import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import { planURL, type Actor } from './project-plan.ts'

export interface ManagerScope { request: RemoteRequest; project: string; actor: Actor; editable: boolean }
export interface Settings {
  notify?: '' | 'owners' | 'members'
  review_repeat?: boolean
  revision: number; enabled: boolean; minutes: number; escalate_hours: number
  daily: boolean; weekly: boolean; hour_utc: number; weekday: number
}
export const reasons = {
  failed: ['执行失败', '核对当前运行回执和可用节点，再决定重试或改派'],
  rejected: ['验收退回', '确认退回原因和补交条件'],
  blocked: ['推进受阻', '明确阻塞依赖、解除人和预计恢复时间'],
  overdue: ['已经逾期', '核对剩余工期和下游影响，必要时申请改期'],
  at_risk: ['进度风险', '核对负责人最近汇报和交接计划'],
  stale: ['更新超时', '联系负责人确认实际进度和下一步'],
} as const
export type Risk = { recovery?: {run:string;attempt:number;granted:boolean}; task: string; title: string; reason: keyof typeof reasons; since: string; escalated: boolean }
export interface ManagerConfig {
  role: string; project: string; user: string; realm: string
  watch: { settings: Settings; checked?: string; failed?: string; next?: string }
}
export interface Report extends ManagerConfig {
  selected: string; reports: string[]; generated: string | null
  summary: { total: number; active: number; accepted: number; review: number; changed: number; escalated: number; risks: Risk[] }
}
export type Operation = { mode: 'config'; update?: Settings } | { mode: 'report'; selected: string; inspect?: number; review?: {task_id:string;run_id:string;expected:number;action:'approve_recovery'|'revoke_recovery'} }
const count = (n: number, max = Number.MAX_SAFE_INTEGER, min = 0) => Number.isSafeInteger(n) && n >= min && n <= max
const date = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v))
export function validSettings(m: Settings) {
  return !!m && (m.notify === undefined || ['','owners','members'].includes(m.notify))
    && (m.review_repeat === undefined || typeof m.review_repeat === 'boolean') && count(m.revision) && [m.enabled,m.daily,m.weekly].every(x => typeof x === 'boolean')
    && [15,60,240].includes(m.minutes) && count(m.escalate_hours,720,1) && count(m.hour_utc,23) && count(m.weekday,7,1)
}
export async function managerAPI({ request, actor, project }: ManagerScope, op: Operation, signal: AbortSignal) {
  const selected = op.mode === 'config' ? 'config' : op.selected
  const write = op.mode === 'config' ? op.update && { action: 'manager', manager: op.update }
    : op.review ?? (op.inspect && { action: 'inspect', expected: op.inspect })
  const data = await request<Report>(planURL(project) + (write ? '' : `?manager=${encodeURIComponent(selected)}`), {
    signal, cache: 'no-store', ...(write ? { method: 'POST', body: JSON.stringify({ ...write, expected_user: actor.userId, expected_realm: actor.realm }) } : {}),
  })
  if (data?.project !== project || data.user !== actor.userId || data.realm !== actor.realm || !['owner','editor','viewer'].includes(data.role)) throw Error('项目或账号已变化，请重新打开项目')
  const w = data.watch
  if (!w || !validSettings(w.settings) || [w.next,w.checked,w.failed].some(t => t !== undefined && !date(t))
    || (op.mode === 'config' && op.update && w.settings.revision !== op.update.revision + 1)) throw Error('巡检设置响应无效')
  if (op.mode === 'config') return { mode: 'config' as const, data: data as ManagerConfig }
  const s = data.summary
  if (data.selected !== selected || !Array.isArray(data.reports) || !data.reports.every(x => /^(daily|weekly):\d{4}-\d{2}-\d{2}$/u.test(x))
    || (selected !== 'latest' && !data.reports.includes(selected)) || (data.generated !== null && !date(data.generated))
    || !s || !count(s.total) || (!data.generated && s.total > 0) || !Array.isArray(s.risks) || s.risks.length > s.total
    || ![s.active,s.accepted,s.review,s.changed,s.escalated].every(v => count(v,s.total))
    || !s.risks.every(v => v && executionID(v.task) && typeof v.title === 'string' && Object.hasOwn(reasons,v.reason) && typeof v.escalated === 'boolean' && date(v.since)
      && (v.recovery === undefined || (selected === 'latest' && data.role === 'owner' && executionID(v.recovery?.run)
        && count(v.recovery.attempt,Number.MAX_SAFE_INTEGER,2) && typeof v.recovery.granted === 'boolean')))
    || s.escalated !== s.risks.filter(v => v.escalated).length || new Set(s.risks.map(v => v.task)).size !== s.risks.length) throw Error('巡检报告响应无效')
  return { mode: 'report' as const, data }
}

export const reportLabel = (key: string) => key === 'latest' ? '最近巡检' : `${key.startsWith('daily:') ? '日报' : '周报'} · ${key.split(':')[1]}`
export const timestamp = (value: string) => `${new Date(value).toISOString().slice(0,16).replace('T',' ')} UTC`
export function reportText(r: Report, limit = r.summary.risks.length) {
  const s = r.summary
  const entries = s.risks.slice(0, limit)
  return [`项目 ${r.project} · ${reportLabel(r.selected)}`, `生成时间：${timestamp(r.generated!)} · 当前账号可见范围`,
    `受管任务 ${s.total} · 在办 ${s.active} · 待评审 ${s.review} · 已验收 ${s.accepted} · 近 ${r.selected.startsWith('weekly:') ? 7 : 1} 天有更新 ${s.changed}`,
    `风险 ${s.risks.length} · 已升级 ${s.escalated}`,
    ...entries.map(v => `- ${v.escalated ? '已升级 · ' : ''}${reasons[v.reason][0]} · ${v.title.replace(/[\r\n]/gu,' ')} (${v.task}) · 自 ${timestamp(v.since)} · ${reasons[v.reason][1]}`),
    ...(entries.length < s.risks.length ? [`另有 ${s.risks.length - entries.length} 项风险未列入草稿。`] : []),
  ].join('\n')
}

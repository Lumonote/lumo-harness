import { executionID } from './chat-remote-api.ts'
import type { Plan } from './project-plan.ts'

export interface PlanEvent {
  key: string; at: string; actor: string; kind: string; state?: string
  task?: string; run?: string; attempt?: number; revision?: number; reason?: string; node?: string; percent?: number
}
export interface Activity {
  mode: 'latest' | 'reset' | 'older' | 'delta'
  events: PlanEvent[]; head?: string; older?: string; added: number
}

const token = (value: unknown) => typeof value === 'string' && /^[\w-]{1,1024}$/u.test(value)

// Recheck cached rows against the new binding set even if a server incorrectly
// returns a delta instead of resetting the cursor on a visibility change.
export function mergeActivity(plan: Plan, incoming: Activity, params: URLSearchParams, prior?: Activity): Activity {
  const { mode, events, head, older, added } = incoming
  const append = mode === 'older', prepend = mode === 'delta'
  if (!['latest', 'reset', 'older', 'delta'].includes(mode) || !Array.isArray(events) || events.length > 50
    || !Number.isInteger(added) || added < 0 || added > events.length || (!append && !token(head)) || (older !== undefined && !token(older))
    || (append && (!prior?.older || params.get('before') !== prior.older || older === prior.older))
    || (prepend && (!prior?.head || params.get('after') !== prior.head || added !== events.length))) throw Error('轨迹分页不一致，请刷新计划')
  const allowed = new Set(Object.values(plan.bindings).flatMap(b => !b.restricted && b.task ? [b.task] : []))
  const combined = append ? [...prior!.events, ...events] : prepend ? [...events, ...prior!.events] : events
  const seen = new Set<string>()
  const visible = combined.filter(e => {
    if (!e || !executionID(e.key) || !Number.isFinite(Date.parse(e.at)) || typeof e.actor !== 'string' || !executionID(e.kind)
      || (e.state !== undefined && typeof e.state !== 'string') || (e.run !== undefined && !executionID(e.run))
      || (e.node !== undefined && (typeof e.node !== 'string' || !e.run))
      || (e.percent !== undefined && (!Number.isInteger(e.percent) || e.percent < 0 || e.percent > 100))
      || (e.attempt !== undefined && (!Number.isSafeInteger(e.attempt) || e.attempt < 1))) throw Error('轨迹记录无效')
    if (e.kind === 'revision') {
      if (!Number.isSafeInteger(e.revision) || e.revision! < 1 || e.revision! > plan.revision || typeof e.reason !== 'string' || e.task || e.run) throw Error('轨迹版本无效')
    } else if (!e.task || !allowed.has(e.task)) return false
    if (seen.has(e.key)) return false
    seen.add(e.key)
    return true
  })
  const next = append ? prior!.head : head, previous = prepend ? prior!.older : older
  return { mode, events: visible, added: events.slice(0, added).filter(e => visible.includes(e)).length,
    ...(next ? { head: next } : {}), ...(previous ? { older: previous } : {}) }
}

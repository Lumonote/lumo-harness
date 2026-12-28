import { useEffect, useRef, useState } from 'react'
import type { HandoffItem } from './machine-handoff-api.ts'

type Intent = 'create' | 'temporary'
export interface Recommendation { pool: string; profile: string; language: string; backend: 'docker' | 'kubernetes'; intent?: Intent }
export const backendName = (backend: Recommendation['backend']) => backend === 'kubernetes' ? 'Kubernetes' : 'Docker'

interface RoutingProps {
  locked: boolean
  pool: string
  task: HandoffItem | undefined
  initialTask: string | undefined
  pending: boolean
  setPending(value: boolean): void
  suggest(request: { action: 'recommend'; task: string; pool?: string; intent?: Intent }, signal: AbortSignal): Promise<Recommendation | null>
  select(value: Recommendation): void
}
export function SandboxRouting({ locked, pool, task, initialTask, pending, setPending, suggest, select }: RoutingProps) {
  const [description, setDescription] = useState(task ? [task.title, task.text].filter(Boolean).join('\n') : initialTask ?? '')
  const [fixed, setFixed] = useState(false)
  const [intent, setIntent] = useState<Intent | ''>('')
  const [error, setError] = useState('')
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])
  const tooLong = new TextEncoder().encode(description).byteLength > 32768
  const recommend = async () => {
    if (active.current || locked || !description.trim() || tooLong) return
    const controller = active.current = new AbortController()
    setPending(true); setError('')
    try {
      const result = await suggest({ action: 'recommend', task: description, ...(fixed && pool && { pool }), ...(intent && { intent }) }, controller.signal)
      if (controller.signal.aborted) return
      if (result && (!fixed || !pool || result.pool === pool)) select({ ...result, ...(intent && { intent }) })
      else setError('没有匹配的可用环境，请手动选择。')
    } catch {
      if (!controller.signal.aborted) setError('暂时无法推荐环境，请手动选择。')
    } finally {
      if (!controller.signal.aborted) { active.current = undefined; setPending(false) }
    }
  }
  return <details className="sb-route" open={!!task || !!initialTask}>
    <summary>根据任务自动选择资源池和模板</summary>
    <div>
      <label>任务描述<textarea rows={2} aria-label="任务描述" value={description} disabled={locked || pending}
        onChange={e => setDescription(e.target.value)} placeholder="例如，使用 GPU 跑一段 Python 脚本" /></label>
      <div className="sb-row">
        <label>匹配范围<select aria-label="匹配范围" value={fixed && pool ? 'pool' : 'all'} disabled={locked || pending}
          onChange={e => setFixed(e.target.value === 'pool')}>
          <option value="all">全部授权资源池</option><option value="pool" disabled={!pool}>仅当前资源池</option>
        </select></label>
        <label>运行方式<select aria-label="运行方式" value={intent} disabled={locked || pending}
          onChange={e => setIntent(e.target.value as Intent | '')}>
          <option value="">自动匹配</option><option value="temporary">临时执行</option><option value="create">常驻开发</option>
        </select></label>
        <button type="button" disabled={locked || pending || !description.trim() || tooLong} onClick={() => void recommend()}>
          {pending ? '正在匹配…' : '自动选择环境'}
        </button>
      </div>
      {tooLong ? <p role="alert">任务描述不能超过 32 KiB。</p> : error ? <p role="alert">{error}</p> :
        <small>仅将以上描述用于匹配。可手动调整，不会创建沙箱或执行任务。</small>}
    </div>
  </details>
}

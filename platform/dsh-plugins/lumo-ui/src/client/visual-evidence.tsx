import { useEffect, useRef, useState, type FormEvent } from 'react'
import { executionID, readExecution, runPath, type ExecutionArtifact, type ExecutionSnapshot, type RemoteRequest } from './chat-remote-api.ts'
import { matchingRun } from './plan-recovery.tsx'
import type { Actor, Plan, PlanRow } from './project-plan.ts'

interface Props {
  actor: Actor
  plan: Plan
  row: PlanRow
  snapshot: ExecutionSnapshot
  request: RemoteRequest
  busy: boolean
  setBusy(value: boolean): void
  finish(message: string, failed: boolean): void
}

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
type StoredArtifact = ExecutionArtifact & { realm: string; task_id: string; run_id: string; status: string }
function currentArtifact(file: Partial<StoredArtifact> | undefined, snapshot: ExecutionSnapshot, actor: Actor) {
  return !!file && executionID(file.id) && file.status === 'ready' && file.realm === actor.realm
    && file.task_id === snapshot.task.id && file.run_id === snapshot.run?.id && digest(file.sha256)
}
const mediaType = (file: ExecutionArtifact) => {
  if (/\.(?:png|webp|jpe?g)$/iu.test(file.name)) return 'screenshot'
  if (/\.(?:mp4|webm|mov)$/iu.test(file.name)) return 'video'
  if (/\.(?:zip|trace)$/iu.test(file.name)) return 'trace'
  return undefined
}

function writable(props: Props) {
  const { row, snapshot } = props
  return !row.restricted && !row.b.restricted && matchingRun(props)
    && snapshot.task.access === 'contributor' && !snapshot.result && !snapshot.resultError && !snapshot.artifactError
    && ['QUEUED', 'ASSIGNED', 'RUNNING'].includes(snapshot.run!.state)
    && !['DONE', 'REJECTED', 'ARCHIVED'].includes(snapshot.task.business_state ?? '')
}

// A hand-authored observation is a managed attachment only. It never enters
// the CI projection or the independent approval path.
export function VisualEvidence(props: Props) {
  const { snapshot, request, busy, setBusy } = props
  const [chosen, choose] = useState('')
  const [error, setError] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => pending.current?.abort(), [])
  if (!writable(props) || !snapshot.run) return null
  const run = snapshot.run
  const media = snapshot.artifacts.filter(a => mediaType(a) && currentArtifact(a, snapshot, props.actor))
  const file = media.find(a => a.id === chosen)
  const kind = file && mediaType(file)

  async function archive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!file || !kind || pending.current || busy || uncertain) return
    const form = new FormData(event.currentTarget)
    const input = (name: string) => String(form.get(name) ?? '').trim()
    const route = input('route'), commit = input('commit').toLowerCase(), browser = input('browser')
    const note = input('note'), width = Number(input('width')), height = Number(input('height'))
    const frame = Number(input('frame'))
    if (!/^\/(?!\/)[^?#\\\s]*$/u.test(route) || route.length > 512 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(commit)
      || !browser || browser.length > 96 || !note || note.length > 1200
      || ![width, height].every(v => Number.isInteger(v) && v >= 1 && v <= 65535)
      || (kind === 'video' && (!input('frame') || !Number.isSafeInteger(frame) || frame < 0))) {
      setError('请填写完整提交 SHA、以 / 开头且不含参数的路由、浏览器、真实 CSS 视口及观察记录。视频还需填写帧时间。')
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    pending.current = controller
    setBusy(true)
    setError('')
    let sending = false
    try {
      // Never reuse the displayed permission, version or attachment after a withdrawal.
      const current = await readExecution(request, snapshot.task.id, run.id, signal)
      if (signal.aborted) return
      const same = current.artifacts.filter(a => a.id === file.id)
      if (!writable({ ...props, snapshot: current }) || same.length !== 1 || !currentArtifact(same[0], current, props.actor)
        || same[0]?.sha256 !== file.sha256 || same[0]?.name !== file.name) {
        setError('运行、附件版本或权限已变化，请刷新证据。')
        return
      }
      const body = JSON.stringify({
        kind: 'lumo-visual-observation-v1', source: 'manual',
        project_id: props.plan.project, task_id: snapshot.task.id, run_id: run.id, attempt: run.attempt,
        commit, route, browser, css_viewport: { width, height }, note,
        attachment: { kind, id: file.id, sha256: file.sha256, ...(kind === 'video' ? { frame_ms: frame } : {}) },
      }, null, 2)
      const name = `visual-${commit.slice(0, 12)}-${crypto.randomUUID()}.json`
      sending = true
      const result = await request<StoredArtifact>(
        `${runPath(snapshot.task.id, run.id)}/artifacts`, { method: 'POST', signal, body,
          headers: { 'Content-Type': 'application/json', 'X-Lumo-File-Name': name } })
      if (signal.aborted) return
      if (!currentArtifact(result, snapshot, props.actor) || result.name !== name) throw Error('invalid receipt')
      props.finish(`反馈已保存为任务附件 · ${name}`, false)
    } catch {
      if (!signal.aborted) {
        setUncertain(sending)
        setError(sending ? '未确认归档结果，请刷新并检查任务产物。未自动重发。' : '无法复核当前运行与附件，请刷新证据。')
      }
    } finally {
      if (!signal.aborted) { pending.current = undefined; setBusy(false) }
    }
  }
  return <details className="pm-visual-evidence">
    <summary>记录页面与视频反馈</summary>
    <small>引用本次运行已有的截图、Trace 或视频，保存为人工观察附件。不会改变 CI、审核或验收结论。</small>
    {!media.length ? <small>请先在“协作与评审”的“持久化产物”中上传截图、Trace 压缩包或视频，再刷新证据。</small>
      : <form onSubmit={event => void archive(event)}>
        <fieldset disabled={busy || uncertain}>
          <label>证据附件<select required value={chosen} onChange={e => choose(e.target.value)}>
            <option value="">选择已上传的版本</option>
            {media.map(a => <option key={a.id} value={a.id}>{a.name} · {a.sha256?.slice(0, 12)}</option>)}
          </select></label>
          {kind === 'video' && <label>帧时间（毫秒）<input required type="number" name="frame" min="0" step="1" /></label>}
          <label>被测提交 SHA<input name="commit" required maxLength={64} placeholder="完整提交标识" /></label>
          <label>页面路由<input name="route" required maxLength={512} placeholder="/orders，不含查询参数" /></label>
          <label>浏览器与版本<input name="browser" required maxLength={96} /></label>
          <div>
            <label>实际宽度（CSS px）<input name="width" type="number" min="1" max="65535" step="1" required /></label>
            <label>实际高度（CSS px）<input name="height" type="number" min="1" max="65535" step="1" required /></label>
          </div>
          <label>观察记录<textarea name="note" required rows={3} maxLength={1200} placeholder="记录目标元素、预期与实际表现。请勿填写凭据或隐私数据。" /></label>
          <button type="submit" disabled={!file}>保存为任务附件</button>
        </fieldset>
      </form>}
    {error ? <small role="alert">{error}</small> : null}
  </details>
}

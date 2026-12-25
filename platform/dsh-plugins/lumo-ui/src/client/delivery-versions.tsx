import { useEffect, useState } from 'react'
import { readExecution, type ExecutionSnapshot, type RemoteRequest } from './chat-remote-api.ts'
import { matchingRun } from './plan-recovery.tsx'
import type { Actor, Plan, PlanRow } from './project-plan.ts'

interface VersionProps {
  request: RemoteRequest
  actor: Actor
  plan: Plan
  row: PlanRow
  snapshot: ExecutionSnapshot
}

function inventory(snapshot: ExecutionSnapshot) {
  if (snapshot.resultError || snapshot.artifactError) throw Error('证据不完整')
  const files = new Map<string, string[]>()
  function add(name: string, identity: string) {
    const group = files.get(name) ?? []
    group.push(identity)
    files.set(name, group)
  }
  for (const a of snapshot.artifacts) {
    if (!a.sha256 || !/^[a-f0-9]{64}$/u.test(a.sha256)) throw Error('附件缺少版本摘要')
    add('附件 · ' + a.name, a.sha256)
  }
  for (const f of snapshot.result?.files ?? []) {
    if (snapshot.result?.review_scope === 'platform-closed-repository-v1') {
      const change = JSON.parse(f.text)
      if (typeof change?.path !== 'string' || typeof change?.after !== 'string') throw Error('文件变更不完整')
      add('仓库路径 · ' + change.path, change.after)
    } else add('受控文件 · ' + f.name, f.text)
  }
  return files
}

export function compareVersions(before: ExecutionSnapshot, after: ExecutionSnapshot) {
  const previous = inventory(before), current = inventory(after)
  return [...new Set([...previous.keys(), ...current.keys()])].sort().map(name => {
    const a = previous.get(name)?.sort(), b = current.get(name)?.sort()
    const state = !a ? '新增' : !b ? '本次未列出' : a.length === b.length && a.every((v, i) => v === b[i]) ? '内容相同' : '内容变更'
    return { name, state }
  })
}

export function DeliveryVersions(props: VersionProps) {
  const { actor, plan, row, snapshot, request } = props
  const [selected, select] = useState('')
  const [result, setResult] = useState<{ source: ExecutionSnapshot; key: string; diff?: ReturnType<typeof compareVersions> }>()
  const key = JSON.stringify([actor.realm, actor.userId, plan.project, plan.id, plan.revision, row.b.task, row.b.run, row.b.attempt, selected])
  const resolved = result?.source === snapshot && result.key === key ? result : undefined
  const diff = resolved?.diff
  const failed = !!resolved && !diff
  const current = !row.restricted && !row.b.restricted && matchingRun(props)
  useEffect(() => {
    if (!current || !selected || !row.b.task || !row.b.run) return
    const controller = new AbortController(), { signal } = controller
    const history = snapshot.runs.slice(1).find(r => r.id === selected)
    setResult(undefined)
    if (!history) { select(''); return }
    // Re-read both attempts. A previously visible artifact may have been withdrawn.
    void Promise.all([
      readExecution(request, row.b.task, selected, signal),
      readExecution(request, row.b.task, row.b.run, signal),
    ]).then(([before, after]) => {
      if (signal.aborted) return
      if (!history || !matchingRun({ actor, row, plan, snapshot: after }) || before.run?.id !== selected
        || before.run.attempt !== history.attempt || before.run.task_id !== row.b.task || before.task.realm !== actor.realm
        || before.run.realm !== actor.realm || before.task.project_id !== plan.project || before.runs[0]?.id !== row.b.run
        || !after.runs.some(r => r.id === selected && r.attempt === history.attempt)) throw Error('运行已变化')
      setResult({source:snapshot,key,diff:compareVersions(before, after)})
    }).catch(() => { if (!signal.aborted) setResult({source:snapshot,key}) })
    return () => controller.abort()
  }, [key, selected, current, request, row.b.task, row.b.run, snapshot, actor.realm, actor.userId, plan.project])
  if (!current || snapshot.runs.length < 2) return null
  return <section className="pm-dlv-diff">
    <label>与当前运行比较文件
      <select value={selected} onChange={e => { setResult(undefined); select(e.target.value) }}>
        <option value="">选择历史版本</option>
        {snapshot.runs.slice(1).map(r => <option key={r.id} value={r.id}>第 {r.attempt} 次 · {r.id}</option>)}
      </select>
    </label>
    {selected ? failed ? <small role="alert">版本或权限已变化，或文件摘要不完整，请刷新证据。</small>
      : !diff ? <small role="status">正在核对两个版本…</small>
      : diff.length ? <><strong>{['新增','内容变更','内容相同','本次未列出'].map(s => s + ' ' + diff.filter(d=>d.state===s).length).join(' · ')}</strong>
        {diff.map(d => <div className="pm-line" key={d.name}><span>{d.name}</span><b className="pm-dlv-tag" data-complete={d.state === '内容相同'}>{d.state}</b></div>)}
        <small>按当前可见的同名文件和仓库路径比较。本次未列出也可能是附件已撤回。</small></>
      : <small>两个运行均无可比较的可见文件</small> : null}
  </section>
}

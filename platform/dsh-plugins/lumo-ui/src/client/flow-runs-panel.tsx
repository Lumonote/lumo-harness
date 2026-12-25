import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { FlowEffectPanel } from './flow-effect-panel.tsx'
import { FlowInputForm } from './flow-input-form.tsx'
import { BusyButton, Empty, Notice } from './surface-shell.tsx'

export interface FlowDefinition { [key: string]: unknown; nodes?: Array<{ id?: string; operator?: string; [key: string]: unknown }>; edges?: Array<{ from?: string; to?: string; [key: string]: unknown }> }

// Object key order is irrelevant; array order remains part of the execution contract.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([key,item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  return JSON.stringify(value) ?? 'undefined'
}
export function flowVersionChanges(previous: FlowDefinition, current: FlowDefinition): string[] {
  const nodeMap = (definition: FlowDefinition) => new Map((definition.nodes ?? []).filter(node => node.id).map(node => [node.id!, node]))
  const edgeMap = (definition: FlowDefinition) => {
    const groups = new Map<string, unknown[]>()
    for (const edge of definition.edges ?? []) if (edge.from && edge.to) { const id = `${edge.from}→${edge.to}`; groups.set(id,[...(groups.get(id) ?? []),edge]) }
    return new Map([...groups].map(([key,edges]) => [key,edges.map(canonical).sort().join(',')]))
  }
  const beforeNodes = nodeMap(previous), afterNodes = nodeMap(current), beforeEdges = edgeMap(previous), afterEdges = edgeMap(current)
  const changes: string[] = []
  const add = (label: string, items: string[]) => { if (items.length) changes.push(`${label}：${items.join('、')}`) }
  add('新增节点',[...afterNodes.keys()].filter(id => !beforeNodes.has(id)))
  add('移除节点',[...beforeNodes.keys()].filter(id => !afterNodes.has(id)))
  add('节点算子变更',[...afterNodes].filter(([id,node]) => beforeNodes.has(id) && beforeNodes.get(id)!.operator !== node.operator).map(([id,node]) => `${id}（${beforeNodes.get(id)!.operator ?? ''} → ${node.operator ?? ''}）`))
  add('节点配置变更',[...afterNodes].filter(([id,node]) => {
    const before = beforeNodes.get(id); if (!before) return false
    const { operator: _old, ...oldConfig } = before, { operator: _new, ...newConfig } = node
    return canonical(oldConfig) !== canonical(newConfig)
  }).map(([id]) => id))
  add('新增连线',[...afterEdges.keys()].filter(id => !beforeEdges.has(id)))
  add('移除连线',[...beforeEdges.keys()].filter(id => !afterEdges.has(id)))
  add('连线配置变更',[...afterEdges].filter(([id,edge]) => beforeEdges.has(id) && beforeEdges.get(id) !== edge).map(([id]) => id))
  add('流程配置变更',[...new Set([...Object.keys(previous),...Object.keys(current)])].filter(key => key !== 'nodes' && key !== 'edges' && canonical(previous[key]) !== canonical(current[key])).sort())
  return changes.length ? changes : ['两个发布快照的流程定义一致。']
}

interface FlowRun { id: number; automation_id: string; flow_version: number; status: string; error?: string; started_at: string }
interface NodeRecovery { renewableApproval?: boolean; recoveryReason?: string; executionRef?: string }
interface NodeResult extends NodeRecovery { nodeId: string; attempt: number; operator: string; status: string; output?: unknown; error?: string; decision?: { actor: string; decision: string } }
interface RunResult { id: number; status: string; flowVersion: number; generation: number; output?: unknown; error?: string; nodes: NodeResult[] }
interface Waiting { runId: number; status: string; nodes: Array<NodeRecovery & { nodeId: string; attempt: number; operator: string; title: string; input: unknown; outputSchema?: unknown; canDecide: boolean }> }
const labels: Record<string, string> = { running: '运行中', waiting: '等待决定', ready: '待继续', succeeded: '已完成', skipped: '已跳过', failed: '失败', unknown: '结果未知' }

export interface FlowRunSelection { flowId: string; runId: number; nodeId?: string }
export function FlowRunsPanel({ flows, request = api, initialSelection }: { flows: Array<{ id?: string; name?: string }>; request?: typeof api; initialSelection?: FlowRunSelection }) {
  const [flowId, setFlowId] = useState(initialSelection?.flowId ?? '')
  const openedSelection = useRef('')
  const [runs, setRuns] = useState<FlowRun[]>([])
  const [result, setResult] = useState<RunResult | null>(null)
  const [waiting, setWaiting] = useState<Waiting | null>(null)
  const [safeOperators, setSafeOperators] = useState<string[]>([])
  const [notice, setNotice] = useState('')
  const activeRun = useRef<FlowRun | null>(null), mutating = useRef(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const generation = useRef(0)
  const selection = useRef('')
  selection.current = flowId
  useEffect(() => {
    const epoch = ++generation.current
    const controller = new AbortController()
    setRuns([]); setResult(null); setWaiting(null); setNotice(''); setError(''); setBusy(Boolean(flowId)); activeRun.current = null; mutating.current = false
    if (flowId) void request<{ runs: FlowRun[] }>(`/lumo/api/flows/${encodeURIComponent(flowId)}/runs`, { signal: controller.signal }).then(data => {
      if (epoch === generation.current) setRuns(data.runs ?? [])
    }).catch(reason => { if (epoch === generation.current) setError(String(reason instanceof Error ? reason.message : reason)) })
      .finally(() => { if (epoch === generation.current) setBusy(false) })
    return () => { generation.current++; controller.abort() }
  }, [flowId, revision, request])
  useEffect(() => { if (flowId && !flows.some(flow => flow.id === flowId)) setFlowId('') }, [flows, flowId])
  const read = async (run: FlowRun) => {
    const epoch = ++generation.current
    const selected = flowId
    activeRun.current = run
    setBusy(true); setError(''); setResult(null); setWaiting(null)
    try {
      const path = `/lumo/api/flows/${encodeURIComponent(selected)}/runs/${run.id}`
      const [data, decisions, operators] = await Promise.allSettled([request<RunResult>(`${path}/result`), request<Waiting>(`${path}/waiting`), request<{ operators: Array<{ name: string; retrySafe: boolean }> }>('/lumo/api/flows/operators')])
      if (epoch !== generation.current || selection.current !== selected) return
      if (data.status === 'fulfilled' && data.value.id === run.id && Array.isArray(data.value.nodes)) setResult(data.value)
      else if (data.status === 'rejected' && !(decisions.status === 'fulfilled' && decisions.value?.runId === run.id && Array.isArray(decisions.value.nodes))) setError(data.reason instanceof Error ? data.reason.message : String(data.reason))
      if (decisions.status === 'fulfilled' && decisions.value?.runId === run.id && Array.isArray(decisions.value.nodes)) setWaiting(decisions.value)
      setSafeOperators(operators.status === 'fulfilled' && Array.isArray(operators.value?.operators) ? operators.value.operators.filter(item => item.retrySafe).map(item => item.name) : [])
    } catch (reason) { if (epoch === generation.current && selection.current === selected) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (epoch === generation.current && selection.current === selected) setBusy(false) }
  }
  useEffect(() => {
    if (!initialSelection || flowId !== initialSelection.flowId || busy) return
    const key = JSON.stringify(initialSelection)
    if (openedSelection.current === key) return
    openedSelection.current = key
    void read(runs.find(run => run.id === initialSelection.runId) ?? { id: initialSelection.runId, automation_id: '', flow_version: 0, status: 'waiting', started_at: '' })
  }, [initialSelection, flowId, runs, busy])
  const mutate = async (action: string, body: unknown, text: string) => {
    if (mutating.current || busy || !activeRun.current) return
    const run = activeRun.current, selected = flowId, epoch = ++generation.current
    mutating.current = true; setBusy(true); setError(''); setNotice('')
    try {
      await request(`/lumo/api/flows/${encodeURIComponent(selected)}/runs/${run.id}/${action}`, { method: 'POST', body: JSON.stringify(body) })
      if (epoch !== generation.current || selected !== selection.current) return
      setNotice(text); await read(run)
    } catch (reason) { if (epoch === generation.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (selected === selection.current) { mutating.current = false; setBusy(false) } }
  }
  const latest = [...new Map((result?.nodes ?? []).map(node => [node.nodeId, (result?.nodes ?? []).filter(other => other.nodeId === node.nodeId).reduce((a, b) => (a.attempt ?? 1) >= (b.attempt ?? 1) ? a : b)])).values()]
  const canResume = result && ['waiting','failed'].includes(result.status) && !latest.some(node => node.status === 'unknown' || node.status === 'running')
  return <section className="lumo-section">
    <div className="lumo-section-title"><b>流程运行记录</b><BusyButton busy={busy} disabled={!flowId} onClick={() => setRevision(value => value + 1)}>刷新记录</BusyButton></div>
    <label>查看流程<select aria-label="运行记录流程" value={flowId} onChange={event => { generation.current++; setResult(null); setFlowId(event.target.value) }}><option value="">选择流程</option>{flows.filter(flow => flow.id).map(flow => <option key={flow.id} value={flow.id}>{flow.name ?? flow.id}</option>)}</select></label>
    {error ? <Notice error>{error}</Notice> : null}{notice ? <Notice>{notice}</Notice> : null}
    {runs.length ? <ul>{runs.map(run => <li key={run.id}>#{run.id} · v{run.flow_version} · {labels[run.status] ?? run.status} · {run.automation_id === 'manual' ? '手动执行' : run.automation_id} {run.error ? <span>{run.error}</span> : null}<BusyButton busy={busy} onClick={() => void read(run)}>查看结果 #{run.id}</BusyButton></li>)}</ul> : <Empty>{busy ? '正在读取运行记录…' : flowId ? '暂无运行记录。' : '选择流程后可查询断连前启动的运行。'}</Empty>}
    {result ? <div aria-label="流程执行结果"><b>#{result.id} · {labels[result.status] ?? result.status} · 执行代次 {result.generation}</b>{result.error ? <p>{result.error}</p> : null}<p>仅原执行者可查看完整结果。结果未知时请先核对外部操作；这里不会自动重放。</p>
      <ul>{latest.map(node => <li key={node.nodeId}>{node.nodeId} · 尝试 {node.attempt ?? 1} · {labels[node.status] ?? node.status}{node.decision ? ` · ${node.decision.actor}: ${node.decision.decision}` : ''}{node.recoveryReason ? <p>{node.recoveryReason === 'compensation_investigation_required' ? '请在原操作入口完成外部效果核查，再继续补偿。' : node.recoveryReason}{node.executionRef ? ` · 外部回执 ${node.executionRef}` : ''}</p> : null}{node.renewableApproval ? <BusyButton busy={busy} onClick={() => void mutate(`nodes/${encodeURIComponent(node.nodeId)}/renew-approval`, { attempt: node.attempt }, '已准备重新申请审批；请继续流程以获取新的审批请求。')}>重新申请审批 {node.nodeId}</BusyButton> : null}{node.status === 'failed' && safeOperators.includes(node.operator) ? <BusyButton busy={busy} onClick={() => void mutate('retry', { nodeId: node.nodeId, attempt: node.attempt }, '节点已创建新尝试；由原执行者继续流程。')}>准备重试 {node.nodeId}</BusyButton> : null}</li>)}</ul>
      {canResume ? <BusyButton busy={busy} onClick={() => void mutate('resume', {}, '已请求继续流程，当前回执如下。')}>继续当前流程</BusyButton> : null}
      {latest.filter(node => (node.status === 'unknown' || node.recoveryReason === 'compensation_investigation_required') && (!initialSelection?.nodeId || node.nodeId === initialSelection.nodeId) && ['connector.invoke','tool.invoke','connector.compensate'].includes(node.operator)).map(node => <FlowEffectPanel key={flowId + ':' + result.id + ':' + node.nodeId + ':' + node.attempt} request={request} path={'/lumo/api/flows/' + encodeURIComponent(flowId) + '/runs/' + result.id + '/nodes/' + encodeURIComponent(node.nodeId) + '/investigate'} attempt={node.attempt} />)}
      <details><summary>完整节点回执与结果</summary><pre>{JSON.stringify({ nodes: result.nodes, output: result.output }, null, 2)}</pre></details></div> : null}
    {waiting?.nodes.filter(node => !initialSelection?.nodeId || node.nodeId === initialSelection.nodeId).map(node => <section className="lumo-cluster-panel" key={`${waiting.runId}:${node.nodeId}:${node.attempt}`} aria-label={`待决节点 ${node.nodeId}`}><b>{node.title || node.nodeId} · 尝试 {node.attempt}</b><p>需要核对的内容</p><pre>{JSON.stringify(node.input, null, 2)}</pre><details><summary>查看数据契约</summary><pre>{JSON.stringify(node.outputSchema, null, 2)}</pre></details>
      {node.canDecide && node.operator === 'human.approval' ? <div>{(['approve','reject'] as const).map(decision => <BusyButton key={decision} busy={busy} onClick={() => void mutate(`nodes/${encodeURIComponent(node.nodeId)}/decision`, { attempt: node.attempt, decision }, '决定已保存；等待原执行者继续流程。')}>{decision === 'approve' ? '批准节点' : '拒绝节点'} {node.nodeId}</BusyButton>)}</div> : null}
      {node.canDecide && node.operator === 'human.input' ? <FlowInputForm nodeID={node.nodeId} schema={node.outputSchema} busy={busy} onSubmit={value => void mutate(`nodes/${encodeURIComponent(node.nodeId)}/decision`, { attempt: node.attempt, decision: 'complete', value }, '人工输入已保存；等待原执行者继续流程。')} /> : null}
      {!node.canDecide ? <p>等待被分配的独立审批者提交决定。</p> : null}
    </section>)}
  </section>
}

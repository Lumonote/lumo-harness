import { useEffect, useId, useRef, useState, type FormEvent } from 'react'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
type Node = { id: string; operator: string; config?: Record<string, unknown>; inputMapping?: unknown; inputSchema?: unknown; outputSchema?: unknown; timeoutMs?: number; retry?: { maxAttempts: number }; subflow?: unknown }
type Edge = { from: string; to: string; when?: boolean }
type Definition = { nodes: Node[]; edges: Edge[]; parallelism?: number; [key: string]: unknown }
type Preview = { valid: boolean; mode: string; effectsDispatched: boolean; diagnostics: string[]; nodes: Array<{ nodeId: string; operator: string; effect: string; permissionChecks: string[]; approval: string; cost: string; status: string; output?: unknown; error?: string }> }
const button = 'lumo-button lumo-secondary'
const operators = ['identity', 'echo', 'condition', 'join', 'human.approval', 'human.input', 'subflow', 'connector.invoke', 'connector.compensate', 'llm.chat']
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const optionalInteger = (value: unknown) => value === undefined || Number.isSafeInteger(value)
const parse = (source: string): Definition | undefined => {
  try {
    const value: unknown = JSON.parse(source)
    if (!object(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges) || !optionalInteger(value.parallelism)) return undefined
    if (!value.nodes.every(node => object(node) && typeof node.id === 'string' && typeof node.operator === 'string'
      && optionalInteger(node.timeoutMs) && (node.retry === undefined || object(node.retry) && optionalInteger(node.retry.maxAttempts)))) return undefined
    if (!value.edges.every(edge => object(edge) && typeof edge.from === 'string' && typeof edge.to === 'string'
      && (edge.when === undefined || typeof edge.when === 'boolean'))) return undefined
    return value as Definition
  } catch { return undefined }
}
const validPreview = (value: unknown): value is Preview => object(value) && value.effectsDispatched === false
  && typeof value.valid === 'boolean' && typeof value.mode === 'string' && strings(value.diagnostics) && Array.isArray(value.nodes)
  && value.nodes.every(node => object(node) && ['nodeId', 'operator', 'effect', 'approval', 'cost', 'status'].every(key => typeof node[key] === 'string')
    && strings(node.permissionChecks) && (node.error === undefined || typeof node.error === 'string'))
const position = (index: number) => ({ x: 20 + (index % 3) * 250, y: 24 + Math.floor(index / 3) * 110 })

/** All edits update the existing versioned draft; preview never runs effects. */
export function FlowDraftEditor({ source, onChange, request, flowID, editable }: { source: string; onChange: (value: string) => void; request: Request; flowID: string; editable: boolean }) {
  const definition = parse(source), arrow = useId().replace(/:/gu, '')
  const [selected, setSelected] = useState(''), [error, setError] = useState(''), [input, setInput] = useState('{}')
  const [preview, setPreview] = useState<Preview | null>(null), [busy, setBusy] = useState(false)
  const generation = useRef(0), current = useRef(source)
  current.current = source
  useEffect(() => { ++generation.current; setPreview(null); setBusy(false) }, [source, flowID])
  useEffect(() => () => { ++generation.current }, [])
  const update = (value: Definition) => { if (editable) { setError(''); onChange(JSON.stringify(value, null, 2)) } }
  const node = definition?.nodes.find(item => item.id === selected)
  const addNode = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!definition) return
    const fields = new FormData(event.currentTarget), id = String(fields.get('id')).trim(), operator = String(fields.get('operator'))
    if (definition.nodes.some(node => node.id === id)) { setError('节点标识已存在。'); return }
    const next: Node = { id, operator }
    if (operator === 'condition') next.config = { path: '/approved', equals: true }
    else if (operator.startsWith('human.')) next.config = { title: id, approverUsers: [] }
    else if (operator === 'subflow') next.subflow = { nodes: [], edges: [] }
    update({ ...definition, nodes: [...definition.nodes, next] }); setSelected(id)
    event.currentTarget.reset()
  }
  const saveNode = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!definition || !node) return
    const fields = new FormData(event.currentTarget)
    try {
      const next: Node = { ...node, operator: String(fields.get('operator')) }
      for (const key of ['config', 'inputMapping', 'inputSchema', 'outputSchema', 'subflow'] as const) { const raw = String(fields.get(key) ?? '').trim(); if (raw) { const value = JSON.parse(raw); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${key} 必须是 JSON 对象。`); next[key] = value } else delete next[key] }
      const timeout = String(fields.get('timeoutMs') ?? ''), attempts = String(fields.get('maxAttempts') ?? '')
      if (timeout) next.timeoutMs = Number(timeout); else delete next.timeoutMs
      if (attempts) next.retry = { maxAttempts: Number(attempts) }; else delete next.retry
      update({ ...definition, nodes: definition.nodes.map(value => value.id === node.id ? next : value) })
    } catch (reason) { setError(reason instanceof Error ? reason.message : '节点设置不是有效 JSON。') }
  }
  const plan = async (dryRun: boolean) => {
    if (!definition || busy) return
    const epoch = ++generation.current, frozen = source
    setBusy(true); setError(''); setPreview(null)
    try {
      const value = await request<Preview>(`/lumo/api/flows/${encodeURIComponent(flowID)}/preview`, { method: 'POST', body: JSON.stringify({ definition, input: JSON.parse(input), dryRun }) })
      if (epoch !== generation.current || current.current !== frozen) return
      if (!validPreview(value)) throw new Error('流程预览响应无效。')
      setPreview(value)
    } catch (reason) { if (epoch === generation.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (epoch === generation.current) setBusy(false) }
  }
  return <section className="lumo-cluster-panel" aria-label="流程草稿画布">
    <h3>流程草稿画布</h3>{error ? <p role="alert">{error}</p> : null}
    {!definition ? <p>流程 JSON 暂时无效，请在下方修正后继续编辑画布。</p> : <>
      <label>并行节点上限<input aria-label="并行节点上限" type="number" min={1} max={8} disabled={!editable} value={definition.parallelism ?? 1} onChange={event => { const value = Number(event.target.value); if (Number.isInteger(value) && value >= 1 && value <= 8) update({ ...definition, parallelism: value }) }} /></label>
      <svg role="img" aria-label="流程节点与连接" viewBox={`0 0 760 ${Math.max(130, Math.ceil(definition.nodes.length / 3) * 110 + 24)}`} style={{ width: '100%', minHeight: 130 }}>
        <defs><marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" /></marker></defs>
        {definition.edges.map((edge, index) => { const from = definition.nodes.findIndex(node => node.id === edge.from), to = definition.nodes.findIndex(node => node.id === edge.to); if (from < 0 || to < 0) return null; const a = position(from), b = position(to); return <g key={index}><line x1={a.x + 100} y1={a.y + 60} x2={b.x + 100} y2={b.y} stroke="currentColor" opacity=".45" markerEnd={`url(#${arrow})`} /><text x={(a.x+b.x)/2+108} y={(a.y+b.y)/2+25} fontSize="12" fill="currentColor">{edge.when === undefined ? '' : edge.when ? '是' : '否'}</text></g> })}
        {definition.nodes.map((node, index) => { const point = position(index); return <g key={node.id} role="button" tabIndex={0} aria-label={`选择节点 ${node.id}`} onClick={() => setSelected(node.id)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(node.id) } }} style={{ cursor: 'pointer' }}><rect x={point.x} y={point.y} width="210" height="60" rx="8" fill="var(--lumo-panel)" stroke={node.id === selected ? 'var(--lumo-mint)' : 'var(--lumo-muted)'} strokeWidth="2" /><text x={point.x+12} y={point.y+24} fill="var(--lumo-text)" fontSize="14">{node.id.slice(0,25)}</text><text x={point.x+12} y={point.y+45} fill="var(--lumo-muted)" fontSize="12">{node.operator}</text></g> })}
      </svg>
      {editable ? <form onSubmit={addNode}><label>新节点标识<input name="id" required maxLength={120} pattern="[A-Za-z0-9_.-]+" /></label><label>新节点算子<select name="operator">{operators.map(value => <option key={value}>{value}</option>)}</select></label><button className={button}>添加节点</button></form> : null}
      {node ? <form key={`${node.id}:${JSON.stringify(node)}`} onSubmit={saveNode}><fieldset disabled={!editable}><legend>节点 {node.id}</legend><label>节点算子<input name="operator" required defaultValue={node.operator} /></label>
        {([['config','操作设置'],['inputMapping','字段映射'],['inputSchema','输入合同'],['outputSchema','输出合同'],['subflow','内嵌子流程']] as const).map(([key,label]) => <label key={key}>{label}<textarea name={key} rows={3} defaultValue={node[key] ? JSON.stringify(node[key],null,2) : ''} /></label>)}
        <small>人工节点在操作设置中填写 title 和 approverUsers；字段映射使用来源节点与 JSON Pointer。保存后由服务端校验权限、依赖及合同。</small>
        <label>超时毫秒<input name="timeoutMs" type="number" min="1" max="300000" defaultValue={node.timeoutMs} /></label><label>最大尝试次数<input name="maxAttempts" type="number" min="1" max="5" defaultValue={node.retry?.maxAttempts} /></label>
        <button className={button}>应用节点设置</button><button className={button} type="button" onClick={() => { update({ ...definition, nodes: definition.nodes.filter(value => value.id !== node.id), edges: definition.edges.filter(edge => edge.from !== node.id && edge.to !== node.id) }); setSelected('') }}>删除节点及连线</button>
      </fieldset></form> : null}
      <ul>{definition.edges.map((edge,index) => <li key={index}>{edge.from} → {edge.to}{edge.when === undefined ? '' : edge.when ? ' · 条件成立' : ' · 条件不成立'}{editable ? <button className={button} onClick={() => update({ ...definition, edges: definition.edges.filter((_,at) => at !== index) })}>删除连线 {index+1}</button> : null}</li>)}</ul>
      {editable && definition.nodes.length > 1 ? <form onSubmit={event => { event.preventDefault(); const fields = new FormData(event.currentTarget), from = String(fields.get('from')), to = String(fields.get('to')), when = fields.get('when'); if (from === to || definition.edges.some(edge => edge.from === from && edge.to === to)) { setError('连接不能指向自身或重复添加。'); return } update({ ...definition, edges: [...definition.edges, { from, to, ...(when === 'true' || when === 'false' ? { when: when === 'true' } : {}) }] }) }}>
        <label>来源节点<select name="from">{definition.nodes.map(node => <option key={node.id}>{node.id}</option>)}</select></label><label>目标节点<select name="to">{definition.nodes.map(node => <option key={node.id}>{node.id}</option>)}</select></label><label>分支条件<select name="when"><option value="">全部</option><option value="true">成立</option><option value="false">不成立</option></select></label><button className={button}>添加连线</button>
      </form> : null}
      <label>预览输入（JSON）<textarea value={input} onChange={event => { ++generation.current; setBusy(false); setPreview(null); setInput(event.target.value) }} /></label>
      <button className={button} disabled={busy} onClick={() => void plan(false)}>预览权限与费用</button><button className={button} disabled={busy} onClick={() => void plan(true)}>试算纯计算节点</button>
      {preview ? <div aria-label="流程预览"><p>{preview.valid ? '定义校验通过' : '定义需要修正'} · {preview.mode === 'dry_run' ? '纯计算试算' : '运行计划'} · 未发起外部操作</p>{preview.diagnostics.map((value,index) => <p key={index}>{value}</p>)}<table><thead><tr><th>节点</th><th>权限检查</th><th>审批</th><th>费用</th><th>状态</th></tr></thead><tbody>{preview.nodes.map(node => <tr key={node.nodeId}><td>{node.nodeId}</td><td>{node.permissionChecks.join('、')}</td><td>{node.approval}</td><td>{node.cost === 'none' ? '无' : node.cost === 'variable' ? '随模型或用量变化' : '未知'}</td><td>{node.status}{node.error ? ` · ${node.error}` : ''}</td></tr>)}</tbody></table></div> : null}
    </>}
  </section>
}

import { useEffect, useState } from 'react'
import { DirectoryUserPicker } from './directory-user-picker.tsx'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
export interface TemplateParameter { name: string; label: string; type: 'string' | 'string[]' | 'object'; required: boolean; input?: 'connector' | 'operation' | 'approver' | 'worker' | 'schema' | 'pathParams' }
interface Operation { name: string; write?: boolean; compensates?: unknown; pathParams?: string[]; inputSchema?: Record<string, unknown> }
interface Connector { id: string; name: string; enabled?: boolean; operations: Operation[] }
interface Worker { worker_id: string; display_name: string; status: string; eligible: boolean }
const button = 'lumo-button lumo-secondary'
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function FlowConnectorFields({ request, parameters, disabled }: { request: Request; parameters: TemplateParameter[]; disabled: boolean }) {
  const [connectors, setConnectors] = useState<Connector[]>([]), [selected, setSelected] = useState(''), [operationName, setOperationName] = useState('')
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setLoading(true); setError(''); setConnectors([]); setSelected(''); setOperationName('')
    void request<{ connectors: Connector[] }>('/lumo/api/connectors', { signal: controller.signal }).then(value => {
      if (!active) return
      if (!Array.isArray(value?.connectors) || value.connectors.some(row => !row || typeof row.id !== 'string' || typeof row.name !== 'string' || !Array.isArray(row.operations) || row.operations.some(op => !op || typeof op.name !== 'string'))) throw new Error('业务系统目录响应无效。')
      setConnectors(value.connectors.filter(row => row.enabled !== false))
    }).catch(reason => { if (active) setError(message(reason)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false; controller.abort() }
  }, [request, revision])
  const connector = connectors.find(row => row.id === selected)
  const operations = (connector?.operations ?? []).filter(op => op.write !== false && !op.compensates)
  const operation = operations.find(row => row.name === operationName)
  const schemaParameter = parameters.find(row => row.input === 'schema')
  const pathParameter = parameters.find(row => row.input === 'pathParams')
  const schema = operation?.inputSchema
  const validSchema = record(schema) && schema.type === 'object' && record(schema.properties) && Object.keys(schema.properties).length > 0
  const fieldLabel = (name: string, value: unknown) => record(value) && typeof value.title === 'string' ? value.title : name
  return <fieldset disabled={disabled || loading} aria-label="业务系统与保存操作">
    {error ? <p role="alert">{error}<button className={button} type="button" onClick={() => setRevision(value => value + 1)}>重新读取业务系统</button></p> : null}
    <label>{parameters.find(row => row.input === 'connector')?.label ?? '业务系统'}<select name="connectorId" required value={selected} onChange={event => { setSelected(event.target.value); setOperationName('') }}><option value="">{loading ? '正在读取业务系统…' : '选择业务系统'}</option>{connectors.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
    {!loading && !error && !connectors.length ? <p>当前没有可用业务系统，请先配置连接器。</p> : null}
    <label>{parameters.find(row => row.input === 'operation')?.label ?? '保存操作'}<select name="operation" required value={operationName} disabled={!connector || loading} onChange={event => setOperationName(event.target.value)}><option value="">选择保存操作</option>{operations.map(row => <option key={row.name} value={row.name}>{row.name}</option>)}</select></label>
    {connector && !operations.length ? <p>此业务系统没有可用的保存操作。</p> : null}
    {schemaParameter ? <>
      <input type="hidden" name={schemaParameter.name} value={validSchema ? JSON.stringify(schema) : ''} />
      {operation ? validSchema ? <div aria-label="保存内容表单预览"><b>复核时需确认的保存内容</b><ul>{Object.entries(schema.properties as Record<string, unknown>).map(([name, value]) => <li key={name}>{fieldLabel(name, value)}{Array.isArray(schema.required) && schema.required.includes(name) ? '（必填）' : ''}</li>)}</ul><p>复核人将收到原始资料及草稿，填写这些字段后，继续确认批准或退回，再执行保存。</p></div> : <p role="alert">此操作尚未提供可填写的输入合同，请先配置业务字段或选择其他操作。</p> : null}
    </> : null}
    {pathParameter ? <div key={selected + ':' + operationName}>{(operation?.pathParams ?? []).map(name => <label key={name}>目标位置：{name}<input name={'destination:' + name} required maxLength={2000} placeholder="填写目标记录或文件夹" /></label>)}<input type="hidden" name="destinationKeys" value={JSON.stringify(operation?.pathParams ?? [])} /></div> : null}
    {operation ? <p>保存位置：{connector?.name} / {operation.name}。执行时将重新核对当前权限和目标操作合同。</p> : null}
  </fieldset>
}

export function FlowWorkerPicker({ request, projectID, parameter, disabled }: { request: Request; projectID: string; parameter: TemplateParameter; disabled: boolean }) {
  const [workers, setWorkers] = useState<Worker[]>([]), [selected, setSelected] = useState(''), [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setLoading(true); setWorkers([]); setSelected(''); setError('')
    void request<{ workers: Worker[] }>('/lumo/api/workers?project_id=' + encodeURIComponent(projectID), { signal: controller.signal }).then(value => {
      if (!active) return
      if (!Array.isArray(value?.workers) || value.workers.some(row => !row || typeof row.worker_id !== 'string' || typeof row.display_name !== 'string' || typeof row.eligible !== 'boolean')) throw new Error('负责人目录响应无效。')
      setWorkers(value.workers)
    }).catch(reason => { if (active) setError(message(reason)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false; controller.abort() }
  }, [request, projectID, revision])
  const visible = workers.filter(worker => worker.worker_id === selected || (worker.display_name + ' ' + worker.worker_id).toLowerCase().includes(query.trim().toLowerCase()))
  return <div>
    <label>搜索{parameter.label}<input value={query} disabled={disabled} onChange={event => setQuery(event.target.value)} /></label>
    <label>{parameter.label}<select name={parameter.name} required={parameter.required} value={selected} disabled={disabled || loading} onChange={event => setSelected(event.target.value)}><option value="">{loading ? '正在读取负责人…' : '选择负责人'}</option>{visible.map(row => <option key={row.worker_id} value={row.worker_id} disabled={!row.eligible}>{row.display_name}{row.eligible ? '' : '（当前不可接收）'}</option>)}</select></label>
    {error ? <p role="alert">{error}<button className={button} type="button" disabled={disabled || loading} onClick={() => setRevision(value => value + 1)}>重新读取负责人</button></p> : null}
    {!loading && !error && !workers.length ? <p>当前项目没有可选负责人，请先配置人员或智能体授权。</p> : null}
  </div>
}

export function FlowReviewerPicker({ request, projectID, parameter, disabled }: { request: Request; projectID: string; parameter: TemplateParameter; disabled: boolean }) {
  const [members, setMembers] = useState<string[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState(''), [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setLoading(true); setMembers([]); setError('')
    void request<{ members: Array<{ userId: string; role: string }> }>('/lumo/api/projects/' + encodeURIComponent(projectID) + '/members', { signal: controller.signal }).then(value => {
      if (!active) return
      if (!Array.isArray(value?.members) || value.members.some(row => !row || typeof row.userId !== 'string' || typeof row.role !== 'string')) throw new Error('项目复核人目录响应无效。')
      setMembers(value.members.filter(row => row.role === 'owner' || row.role === 'editor').map(row => row.userId))
    }).catch(reason => { if (active) setError(message(reason)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false; controller.abort() }
  }, [request, projectID, revision])
  return <div>
    <DirectoryUserPicker request={request} name={parameter.name} label={parameter.label} disabled={disabled || loading || !!error} allowedUserIds={members} />
    <p>复核人须是当前项目的所有者或编辑成员，且不能是本次流程执行者。</p>
    {error ? <p role="alert">{error}<button type="button" className={button} disabled={disabled || loading} onClick={() => setRevision(value => value + 1)}>重新读取项目复核人</button></p> : null}
  </div>
}

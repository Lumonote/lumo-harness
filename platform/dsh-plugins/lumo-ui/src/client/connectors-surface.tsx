import { openTaskSources } from './surface-navigation.ts'
import type { Row, Overview, AuthAccount } from './surface-types.ts'
import { ApiError, api } from './api.ts'
import { BusyButton, SpotlightCard, Section, Empty, Notice, WorkspaceHero } from './surface-shell.tsx'
import { AsksPanel } from './asks-panel.tsx'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ConnectorManifestPanel, type ManifestEditor } from './connector-manifest-panel.tsx'
import { ConnectorAccountPanel } from './cluster-panels.tsx'
import { ConnectorRecoveryPanel } from './connector-recovery-panel.tsx'
import { emptyOverview } from './management-data.ts'

interface ConnectorApproval {
  id: string; requester_user_id: string; project_id?: string; connector_id: string; connector_version: number; operation: string
  status: 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired'; approver_user_id?: string; created_at: string; expires_at: string
}
interface ConnectorApprovals { approvals: ConnectorApproval[] }

interface ProbeResult { status?: number; url?: string; durationMs?: number; redacted?: boolean; contentType?: string; body?: unknown; headers?: Record<string, string>; encoding?: string; execution?: { id: string; state: string } }

function parseOptionalJSON(value: string, label: string): unknown {
  if (!value.trim()) return undefined
  try { return JSON.parse(value) as unknown } catch { throw new Error(`${label}必须是合法 JSON。`) }
}

function parseOptionalObject(value: string, label: string): Record<string, string> | undefined {
  const parsed = parseOptionalJSON(value, label)
  if (parsed === undefined) return undefined
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${label}必须是 JSON 对象。`)
  return Object.fromEntries(Object.entries(parsed).map(([key, item]) => [key, String(item)]))
}

export function ConnectorsSurface({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<Overview>(emptyOverview)
  const [loading, setLoading] = useState(true)
  const editor = useRef<ManifestEditor>(null)
  const [admin, setAdmin] = useState<{ manage: boolean; draftRegistration?: boolean }>()
  const canReview = data.generatedAt !== '' && (data.deployment.clusterReady || data.deployment.mode === 'standalone')
  useEffect(() => {
    if (!canReview) { setAdmin(undefined); return }
    let active = true
    void api<{ manage: boolean; draftRegistration?: boolean }>('/lumo/api/connectors/capabilities')
      .then(value => { if (active) setAdmin(value) }).catch(() => { if (active) setAdmin(undefined) })
    return () => { active = false }
  }, [canReview])
  const manage = canReview && admin?.manage === true
  const drafts = manage && admin.draftRegistration === true
  const [probeBusy, setProbeBusy] = useState(false)
  const [invokeBusy, setInvokeBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirm, setConfirm] = useState<string | null>(null)
  const [probe, setProbe] = useState<ProbeResult | null>(null)
  const [invokeResult, setInvokeResult] = useState<ProbeResult | null>(null)
  const [approvals, setApprovals] = useState<ConnectorApproval[]>([])
  const [approvalBusy, setApprovalBusy] = useState('')
  const [filter, setFilter] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [invokeOperation, setInvokeOperation] = useState('')
  const [pathParams, setPathParams] = useState('')
  const [queryParams, setQueryParams] = useState('')
  const [invokeBody, setInvokeBody] = useState('')
  const [invokeKey, setInvokeKey] = useState(() => `ui:${crypto.randomUUID()}`)
  const [compensates, setCompensates] = useState('')
  const [recoveryScope, setRecoveryScope] = useState('')
  useEffect(() => { let active = true; void api<AuthAccount>('/auth/account', { headers: { 'X-Lumo-Auth-Request': '1' } }).then(account => { if (active && account.realm && account.userId) setRecoveryScope(`${account.realm}:${account.userId}`) }).catch(() => { if (active) setRecoveryScope('') }); return () => { active = false } }, [])
  const load = useCallback(async () => { setLoading(true); try { const [next, approvalData, connectorData] = await Promise.all([api<Overview>('/lumo/api/overview'), api<ConnectorApprovals>('/lumo/api/connector-approvals').catch(() => null), api<{ connectors: Row[] }>('/lumo/api/connectors?includeDisabled=true').catch(() => null)]); const merged = { ...next, connectors: connectorData?.connectors ?? next.connectors }; setData(merged); setApprovals(approvalData?.approvals ?? []); setSelectedId(current => current || merged.connectors[0]?.id || ''); setError('') } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) } finally { setLoading(false) } }, [])
  useEffect(() => { void load() }, [load])
  const connectors = useMemo(() => data.connectors.filter(connector => `${connector.name ?? ''} ${connector.id ?? ''} ${connector.protocol ?? ''}`.toLowerCase().includes(filter.toLowerCase())), [data.connectors, filter])
  const selected = data.connectors.find(connector => connector.id === selectedId) ?? connectors[0]
  const operations = selected?.operations ?? []
  useEffect(() => { if (selected && !operations.some(operation => operation.name === invokeOperation) && !compensates) setInvokeOperation(operations[0]?.name ?? '') }, [invokeOperation, operations, selected, compensates])
  const remove = async (connector: Row) => {
    if (!connector.id) return
    try { await api(`/lumo/api/connectors/${encodeURIComponent(connector.id)}`, { method: 'DELETE' }); setConfirm(null); setNotice(`连接器「${connector.name ?? connector.id}」已停用。`); await load() }
    catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
  }
  const invokeCurrent = async (approvalId?: string) => {
    if (!selected?.id || !invokeOperation) { setNotice('请选择一个可调用操作。'); return }
    setInvokeBusy(true); setNotice(''); setInvokeResult(null)
    try {
      const result = await api<ProbeResult>(`/lumo/api/connectors/${encodeURIComponent(selected.id)}/invoke`, { method: 'POST', body: JSON.stringify({ operation: invokeOperation, pathParams: parseOptionalObject(pathParams, '路径参数'), query: parseOptionalObject(queryParams, '查询参数'), body: parseOptionalJSON(invokeBody, '请求体'), correlationId: invokeKey, idempotencyKey: invokeKey, ...(compensates ? { compensates } : {}), ...(approvalId === undefined ? {} : { approvalId }) }) })
      setInvokeResult(result); setNotice(`连接器调用已完成，结果经过网关脱敏。${result.execution ? ` 执行回执：${result.execution.id} · ${result.execution.state}` : ''}`)
    } catch (reason) {
      const approval = reason instanceof ApiError && reason.status === 428 && typeof reason.body === 'object' && reason.body !== null ? (reason.body as { approval?: ConnectorApproval }).approval : undefined
      if (approval !== undefined) { setApprovals(current => [approval, ...current.filter(item => item.id !== approval.id)]); setNotice(`高敏感写操作已创建审批「${approval.id}」。管理员批准后，使用下方“按已批准请求执行”按钮重试同一请求。`) }
      else { const receipt = reason instanceof ApiError && reason.body && typeof reason.body === 'object' ? (reason.body as { execution?: { id?: string; state?: string } }).execution : undefined; setNotice(`${reason instanceof Error ? reason.message : String(reason)}${receipt?.id ? ` · 外部执行回执 ${receipt.id}（${receipt.state}），请在下方核查。` : ''}`) }
    }
    finally { setInvokeBusy(false) }
  }
  const invoke = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void invokeCurrent() }
  const decideApproval = async (approval: ConnectorApproval, decision: 'approve' | 'reject') => {
    setApprovalBusy(`${decision}:${approval.id}`); setNotice('')
    try { await api(`/lumo/api/connector-approvals/${encodeURIComponent(approval.id)}/${decision}`, { method: 'POST' }); setNotice(decision === 'approve' ? '审批已通过；申请人可按原请求执行一次。' : '审批已拒绝。'); await load() }
    catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setApprovalBusy('') }
  }
  const probeWeb = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const url = String(new FormData(event.currentTarget).get('url') ?? '').trim(); if (!url) { setNotice('请输入需要检查的 URL。'); return }
    setProbeBusy(true); setNotice('')
    try { setProbe(await api('/lumo/api/web/fetch', { method: 'POST', body: JSON.stringify({ url }) })); setNotice('Web 出站策略已返回结果。') }
    catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setProbeBusy(false) }
  }
  return <div className="lumo-surface lumo-connectors-surface lumo-workspace-page">
    <WorkspaceHero surface="connectors" onClose={onClose}>
      <div className={'lumo-workspace-status' + (!loading && (error || !data.services.connector?.ok) ? ' degraded' : '')}><b title="网关状态"><i aria-hidden="true" />{loading ? '正在同步' : error ? '目录不可用' : data.services.connector?.ok ? '网关已就绪' : '等待网关'}</b><dl><div><dt>连接器</dt><dd>{data.connectors.length}</dd></div><div><dt>操作</dt><dd>{data.connectors.reduce((count, connector) => count + (connector.operations?.length ?? 0), 0)}</dd></div><div><dt>审批</dt><dd>{approvals.length}</dd></div></dl><small>{data.deployment.clusterReady ? '集群配置入口已开放' : '配置入口需要集群模式'}</small></div>
    </WorkspaceHero>
    {error ? <Notice error>{error}</Notice> : null}{notice ? <Notice close={() => setNotice('')}>{notice}</Notice> : null}
    <div className="lumo-workspace-toolbar"><button type="button" className="lumo-button lumo-secondary" onClick={openTaskSources}>项目与任务来源</button></div>
    <Section title="连接器目录" meta={`${connectors.length} 个可见能力`} actions={<label className="lumo-filter"><span>搜索</span><input value={filter} onChange={event => setFilter(event.target.value)} placeholder="连接器名称、协议或 ID" /></label>}>
      {connectors.length ? <div className="lumo-connector-layout">
        <div className="lumo-connector-grid">
          {connectors.map((connector, index) => <SpotlightCard key={connector.id} index={index}
            className={`lumo-connector-card ${selected?.id === connector.id ? 'selected' : ''}`}
            onClick={() => setSelectedId(connector.id ?? '')}>
            <header>
              <span className="lumo-connector-mark">{(connector.name ?? connector.id ?? 'C').slice(0, 1).toUpperCase()}</span>
              <div><b>{connector.name ?? connector.id}</b><small>{connector.protocol ?? '未知协议'} · {connector.operations?.length ?? 0} 项操作</small></div>
              <i className={`lumo-status-dot ${connector.enabled === false ? 'disabled' : ''}`} />
            </header>
            <div className="lumo-operation-list">{connector.operations?.slice(0, 5).map(operation =>
              <span key={operation.name}>{operation.method || '调用'} · {operation.name}</span>)}</div>
            <footer>
              <span>{connector.enabled === false ? '已停用 · 待审核' : connector.version ? `能力清单 v${connector.version}` : '能力清单已启用'}</span>
              <span>查看能力 ↗</span>
            </footer>
            <div className="lumo-form-actions" onClick={event => event.stopPropagation()}>
              {drafts && connector.id && (connector.enabled === false || data.deployment.clusterReady) &&
                <BusyButton className="lumo-secondary lumo-small" onClick={() => {
                  if (connector.id) { setSelectedId(connector.id); editor.current?.open(connector.id) }
                }}>{connector.enabled === false ? '审核清单' : '编辑清单'}</BusyButton>}
              {manage && connector.enabled !== false && (confirm === connector.id ?
                <div className="lumo-inline-confirm"><p>停用后运行中的工作流将无法调用它。</p><span>
                  <BusyButton onClick={() => setConfirm(null)}>取消</BusyButton>
                  <BusyButton className="lumo-danger" onClick={() => void remove(connector)}>确认停用</BusyButton>
                </span></div> :
                <BusyButton className="lumo-danger lumo-small" onClick={() => setConfirm(connector.id ?? null)}>停用连接器</BusyButton>)}
            </div>
          </SpotlightCard>)}
        </div>
        <aside className="lumo-inspector lumo-connector-inspector">{selected ? <><span className="lumo-inspector-label">连接器检查</span><h3>连接器详情 · {selected.name ?? selected.id}</h3><p>所有外部调用都经过网关策略、凭证闸门、限流、熔断和审计。</p><div className="lumo-detail-stack"><div><span>连接器 ID</span><b>{selected.id}</b></div><div><span>协议</span><b>{selected.protocol ?? '未声明'}</b></div><div><span>版本</span><b>{selected.version ?? '未声明'}</b></div><div><span>可用操作</span><b>{selected.operations?.length ?? 0}</b></div></div><div className="lumo-operation-detail"><span>操作面</span>{selected.operations?.length ? selected.operations.map(operation => <div key={operation.name}><b>{operation.name}</b><small>{operation.method || '调用'} · {operation.write ? '写入需审批' : '只读'}</small></div>) : <Empty>该能力清单没有声明操作。</Empty>}</div>{selected.enabled === false ? <Empty>该连接器已停用，管理员核对清单并启用后才可调用。</Empty> : <form className="lumo-invoke-form" onSubmit={invoke}><p>本次业务请求标识：{invokeKey}</p><button type="button" className="lumo-button lumo-secondary" disabled={invokeBusy} onClick={() => { setInvokeKey(`ui:${crypto.randomUUID()}`); setCompensates(''); setInvokeResult(null); setNotice('已创建新的业务请求。请核对操作与参数后提交。') }}>开始新的业务请求</button>{compensates ? <p>独立补偿原执行：{compensates}。请选择已声明的补偿操作；网关会要求新审批。</p> : null}<label><span>操作</span><select value={invokeOperation} onChange={event => setInvokeOperation(event.target.value)}><option value="" disabled>选择操作</option>{operations.map(operation => <option key={operation.name} value={operation.name}>{operation.name} · {operation.method || '调用'}</option>)}</select></label><label><span>路径参数 JSON</span><textarea rows={2} value={pathParams} onChange={event => setPathParams(event.target.value)} placeholder='{"id":"order-42"}' /></label><label><span>查询参数 JSON</span><textarea rows={2} value={queryParams} onChange={event => setQueryParams(event.target.value)} placeholder='{"limit":"20"}' /></label><label><span>请求体 JSON</span><textarea rows={3} value={invokeBody} onChange={event => setInvokeBody(event.target.value)} placeholder='{"dryRun":true}' /></label><BusyButton type="submit" busy={invokeBusy} className="lumo-primary">受控调用</BusyButton></form>}{invokeResult ? <div className="lumo-invoke-result"><div><b>{invokeResult.status ?? '未返回'}</b><span>{invokeResult.contentType ?? '响应'} · {invokeResult.durationMs ?? 0} ms</span></div><small>{invokeResult.redacted ? '响应已按策略脱敏' : '响应未脱敏'}</small><pre>{typeof invokeResult.body === 'string' ? invokeResult.body : JSON.stringify(invokeResult.body ?? {}, null, 2)}</pre></div> : null}</> : <Empty>当前没有可见连接器。</Empty>}</aside></div> : <Empty>{loading ? '正在读取连接器能力清单' : '连接器清单为空；登记成功的能力清单会出现在这里。'}</Empty>}
    </Section>
    <AsksPanel onChange={() => void load()} />
    {drafts && <ConnectorManifestPanel ref={editor} key={recoveryScope} request={api} refresh={load} reviewOnly={!data.deployment.clusterReady} />}
    {manage && !drafts && <Notice>当前网关尚未支持停用草稿。请先升级连接器网关，再登记或启用清单。</Notice>}
    {!data.deployment.clusterReady && <div className="lumo-workspace-note" role="status">编辑连接器配置与管理 OAuth 需要就绪的集群。</div>}
    {data.deployment.clusterReady && selected?.enabled !== false && selected?.id ? <ConnectorAccountPanel request={api} connectorID={selected.id} /> : null}
    <Section title="高敏感写入审批" meta="审批绑定连接器版本、操作和请求参数；每次批准只能执行一次" actions={<BusyButton busy={loading} onClick={() => void load()}>刷新</BusyButton>}>
      {approvals.length ? <div className="lumo-market-note-grid">{approvals.map(approval => <div key={approval.id}><span>{approval.status === 'pending' ? '等待管理员处理' : approval.status === 'approved' ? '已批准 · 等待一次执行' : approval.status === 'consumed' ? '已使用' : approval.status === 'expired' ? '已过期' : '已拒绝'}</span><b>{approval.connector_id} · {approval.operation}</b><small>申请人 {approval.requester_user_id} · v{approval.connector_version} · 到期 {approval.expires_at}{approval.approver_user_id ? ` · 处理人 ${approval.approver_user_id}` : ''}</small>{approval.status === 'pending' ? <span className="lumo-surface-actions"><BusyButton busy={approvalBusy === `approve:${approval.id}`} onClick={() => void decideApproval(approval, 'approve')}>批准</BusyButton><BusyButton className="lumo-danger" busy={approvalBusy === `reject:${approval.id}`} onClick={() => void decideApproval(approval, 'reject')}>拒绝</BusyButton></span> : null}{approval.status === 'approved' && selected?.id === approval.connector_id && invokeOperation === approval.operation ? <BusyButton className="lumo-primary" busy={invokeBusy} onClick={() => void invokeCurrent(approval.id)}>按已批准请求执行</BusyButton> : null}</div>)}</div> : <Empty>没有待展示的连接器审批。高敏感写操作会在网关策略命中后创建一次性审批。</Empty>}
    </Section>
    {recoveryScope ? <ConnectorRecoveryPanel key={recoveryScope} request={api} scope={recoveryScope} onCompensate={receipt => { setSelectedId(receipt.connectorId); setCompensates(receipt.id); setInvokeKey(`ui:${crypto.randomUUID()}`); setInvokeOperation(''); setInvokeResult(null); setNotice(`已准备 ${receipt.operation} 的独立补偿。请在调用表单选择补偿操作与参数，提交后另行审批。`) }} /> : null}
    <Section title="Web 出站诊断" meta="复用连接器网关的 SSRF / 出站策略"><form className="lumo-inline-form" onSubmit={probeWeb}><label><span>目标 URL</span><input name="url" type="url" placeholder="https://api.example.com/health" /></label><BusyButton type="submit" busy={probeBusy} className="lumo-primary">检查策略</BusyButton></form>{probe ? <div className="lumo-probe-result"><b>{probe.status ?? '未返回'}</b><span>{probe.contentType ?? '响应'} · {probe.durationMs ?? 0} ms</span><small>{probe.redacted ? '响应已按策略脱敏' : probe.url ?? '策略允许访问'}</small></div> : <div className="lumo-diagnostic-empty"><span>输入公网 URL 进行一次受控探测</span><small>私有网络、凭证和未经允许的请求会被网关拒绝。</small></div>}</Section>
  </div>
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
type Choice = { id: string; name?: string; display_name?: string; status?: string }

function message(error: unknown): string {
  if (error instanceof Error && 'status' in error && error.status === 409) return `${error.message}。数据已被其他操作更新，请重新读取后再提交。`
  return error instanceof Error ? error.message : String(error)
}
function denied(error: unknown): boolean {
  return error instanceof Error && 'status' in error && (error.status === 401 || error.status === 403)
}
function Button({ children, onClick, disabled, danger = false, submit = false }: { children: ReactNode; onClick?: () => void; disabled?: boolean; danger?: boolean; submit?: boolean }) {
  return <button type={submit ? 'submit' : 'button'} className={`lumo-button ${danger ? 'lumo-danger' : 'lumo-secondary'}`} disabled={disabled} onClick={onClick}>{children}</button>
}
function Feedback({ error, notice }: { error: string; notice?: string }) {
  return <>{error ? <div className="lumo-cluster-feedback error" role="alert">{error}</div> : null}{notice ? <div className="lumo-cluster-feedback" role="status">{notice}</div> : null}</>
}

interface TaskCollaboratorFact { subject_type: 'user' | 'department'; subject_id: string; access: 'viewer' | 'contributor'; include_children?: boolean; created_by?: string; expires_at?: string; source?: string; reason?: string; actions?: Array<'review' | 'publish'> }
interface AuthoritySource extends Omit<TaskCollaboratorFact, 'subject_type'> { subject_type: 'user' | 'department' | 'role'; task_id: string; inherited: boolean }
const actionLabels = { review: '验收任务', publish: '发布或撤回记忆' } as const
function localDate(value: string): string { const date = new Date(value); if (!Number.isFinite(date.getTime())) return ''; return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) }

function TaskCollaboratorsEditor({ request, taskID }: { request: Request; taskID: string }) {
  const [grants, setGrants] = useState<TaskCollaboratorFact[]>([])
  const [revision, setRevision] = useState<number | null>(null)
  const [draft, setDraft] = useState<TaskCollaboratorFact[] | null>(null)
  const [conflict, setConflict] = useState(false)
  const pending = useRef(false)
  const mounted = useRef(true)
  const loadVersion = useRef(0)
  const currentRequest = useRef(request)
  currentRequest.current = request
  const [users, setUsers] = useState<Choice[]>([])
  const [departments, setDepartments] = useState<Choice[]>([])
  const [subject, setSubject] = useState('')
  const [access, setAccess] = useState<'viewer' | 'contributor'>('viewer')
  const [includeChildren, setIncludeChildren] = useState(false)
  const [expiresAt, setExpiresAt] = useState('')
  const [source, setSource] = useState('task-owner')
  const [reason, setReason] = useState('')
  const [actions, setActions] = useState<Array<'review' | 'publish'>>([])
  const [editing, setEditing] = useState<string | null>(null)
  const [authority, setAuthority] = useState<AuthoritySource[]>([])
  const [effectiveActions, setEffectiveActions] = useState<{ review?: boolean; publish?: boolean }>({})
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [canManage, setCanManage] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const clearAuthority = useCallback(() => {
    setGrants([]); setRevision(null); setDraft(null); setConflict(false)
    setAuthority([]); setEffectiveActions({}); setCanManage(false)
    setUsers([]); setDepartments([]); setSubject(''); setAccess('viewer'); setIncludeChildren(false)
    setEditing(null); setExpiresAt(''); setSource('task-owner'); setReason(''); setActions([]); setNotice('')
  }, [])
  const load = useCallback(async () => {
    const version = ++loadVersion.current
    setLoading(true); setCanManage(false)
    try {
      const share = await request<{ collaborators?: TaskCollaboratorFact[]; can_manage?: boolean; revision: number; authority_sources?: AuthoritySource[]; actions?: { review?: boolean; publish?: boolean } }>(`/lumo/api/tasks/${encodeURIComponent(taskID)}/collaborators`)
      if (!mounted.current || version !== loadVersion.current || currentRequest.current !== request) return
      setGrants(share.collaborators ?? [])
      setAuthority(share.authority_sources ?? [])
      setEffectiveActions(share.actions ?? {})
      setRevision(share.revision); setConflict(false)
      if (share.can_manage) {
        const [directory, org] = await Promise.all([
          request<{ users?: Array<{ id: string; display_name?: string; status?: string }> }>('/lumo/api/users'),
          request<{ departments?: Array<{ id: string; name?: string; status?: string; children?: Array<{ id: string; name?: string; status?: string }> }> }>('/lumo/api/departments'),
        ])
        if (!mounted.current || version !== loadVersion.current || currentRequest.current !== request) return
        setUsers((directory.users ?? []).filter(item => item.status !== 'disabled' && item.status !== 'suspended').map(item => ({ id: item.id, name: item.display_name ?? item.id })))
        const flat: Choice[] = []
        const visit = (rows: Array<{ id: string; name?: string; status?: string; children?: Array<{ id: string; name?: string; status?: string }> }>) => rows.forEach(item => { if (item.status !== 'disabled') flat.push({ id: item.id, name: item.name ?? item.id }); if (item.children) visit(item.children) })
        visit(org.departments ?? [])
        setDepartments(flat)
      } else {
        setUsers([]); setDepartments([])
      }
      setCanManage(share.can_manage === true)
      setError('')
    } catch (reason) {
      if (mounted.current && version === loadVersion.current && currentRequest.current === request) {
        if (denied(reason)) clearAuthority()
        setError(message(reason))
      }
    }
    finally { if (mounted.current && version === loadVersion.current && currentRequest.current === request) setLoading(false) }
  }, [request, taskID, clearAuthority])
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false; loadVersion.current++ } }, [load])
  const save = async (next: TaskCollaboratorFact[]) => {
    if (pending.current || revision === null || conflict) return
    pending.current = true
    setSaving(true); setError(''); setNotice('')
    try {
      const result = await request<{ collaborators?: TaskCollaboratorFact[]; can_manage?: boolean; revision: number; authority_sources?: AuthoritySource[]; actions?: { review?: boolean; publish?: boolean } }>(`/lumo/api/tasks/${encodeURIComponent(taskID)}/collaborators`, { method: 'PUT', body: JSON.stringify({ collaborators: next, expected_revision: revision }) })
      if (!mounted.current || currentRequest.current !== request) return
      setGrants(result.collaborators ?? next); setRevision(result.revision); setDraft(null); setSubject(''); setIncludeChildren(false); setEditing(null); setExpiresAt(''); setSource('task-owner'); setReason(''); setActions([]); setNotice('任务协作者已更新。')
      setCanManage(result.can_manage === true)
      setAuthority(result.authority_sources ?? [])
      setEffectiveActions(result.actions ?? {})
    } catch (reason) {
      if (!mounted.current || currentRequest.current !== request) return
      if (denied(reason)) { clearAuthority(); setError(message(reason)); return }
      setDraft(next)
      const stale = reason instanceof Error && 'status' in reason && reason.status === 409
      setConflict(stale)
      setError(stale ? '协作者已被其他人修改。你的修改草稿已保留，请刷新并核对最新授权后重新修改。' : message(reason))
    }
    finally { pending.current = false; if (mounted.current && currentRequest.current === request) setSaving(false) }
  }
  const edit = (item: TaskCollaboratorFact) => {
    const key = `${item.subject_type}:${item.subject_id}`
    setEditing(key); setSubject(key); setAccess(item.access); setIncludeChildren(!!item.include_children)
    setExpiresAt(item.expires_at ? localDate(item.expires_at) : ''); setSource(item.source ?? 'task-owner'); setReason(item.reason ?? ''); setActions(item.actions ?? [])
  }
  const add = () => {
    const separator = subject.indexOf(':')
    const subjectType = subject.slice(0, separator), subjectID = subject.slice(separator + 1)
    if ((subjectType !== 'user' && subjectType !== 'department') || !subjectID || (!editing && grants.some(item => item.subject_type === subjectType && item.subject_id === subjectID))) return
    const expiry = expiresAt ? new Date(expiresAt) : null
    if (expiry && (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now())) { setError('授权到期时间必须晚于当前时间。'); return }
    if ((expiry || actions.length) && !reason.trim()) { setError('临时授权和审核、发布委派需要填写原因。'); return }
    const item: TaskCollaboratorFact = { subject_type: subjectType, subject_id: subjectID, access, source: source.trim() || 'task-owner', reason: reason.trim(), actions,
      ...(expiry ? { expires_at: expiry.toISOString() } : {}), ...(subjectType === 'department' ? { include_children: includeChildren } : {}) }
    void save(editing ? grants.map(grant => `${grant.subject_type}:${grant.subject_id}` === editing ? item : grant) : [...grants, item])
  }
  return <section className="lumo-section lumo-cluster-panel"><div className="lumo-section-title"><div><b>任务协作者</b><span>{loading ? '正在同步' : `${grants.length} 项用户或部门授权`}</span></div><Button disabled={loading || saving} onClick={() => void load()}>刷新</Button></div>
    <Feedback error={error} notice={notice} />
    {!loading && revision !== null ? <small>当前可执行：{(Object.keys(actionLabels) as Array<keyof typeof actionLabels>).filter(action => effectiveActions[action]).map(action => actionLabels[action]).join('、') || '无审核或发布动作'}</small> : null}
    {draft !== null ? <details className="lumo-form-note" open><summary>未保存的修改草稿</summary><p>请与刷新后的授权列表逐项核对。</p>{draft.length ? <ul>{draft.map(item => <li key={`${item.subject_type}:${item.subject_id}`}>{item.subject_id} · {item.access === 'contributor' ? '协作编辑' : '查看'}{item.include_children ? ' · 包含下级部门' : ''}</li>)}</ul> : <p>移除全部显式协作者。</p>}</details> : null}
    {canManage ? <div className="lumo-cluster-toolbar"><label>添加用户或部门<select value={subject} disabled={editing !== null} onChange={event => setSubject(event.target.value)}><option value="">选择授权对象</option><optgroup label="用户">{users.map(item => <option key={`user:${item.id}`} value={`user:${item.id}`}>{item.name} · {item.id}</option>)}</optgroup><optgroup label="部门">{departments.map(item => <option key={`department:${item.id}`} value={`department:${item.id}`}>{item.name} · {item.id}</option>)}</optgroup></select></label><label>权限<select value={access} onChange={event => setAccess(event.target.value as 'viewer' | 'contributor')}><option value="viewer">查看</option><option value="contributor">协作编辑</option></select></label>{subject.startsWith('department:') ? <label className="lumo-checkbox"><input type="checkbox" checked={includeChildren} onChange={event => setIncludeChildren(event.target.checked)} />包含下级部门</label> : null}<label>授权到期时间<input type="datetime-local" value={expiresAt} onChange={event => setExpiresAt(event.target.value)} /></label><label>授权来源<input value={source} maxLength={160} onChange={event => setSource(event.target.value)} /></label><label>委派原因<input value={reason} maxLength={2000} onChange={event => setReason(event.target.value)} /></label>{(Object.keys(actionLabels) as Array<keyof typeof actionLabels>).map(action => <label key={action} className="lumo-checkbox"><input type="checkbox" checked={actions.includes(action)} onChange={event => setActions(current => event.target.checked ? [...current, action] : current.filter(value => value !== action))} />{actionLabels[action]}</label>)}<Button disabled={saving || loading || conflict || revision === null || !subject} onClick={add}>{editing ? '保存授权修改' : '添加'}</Button>{editing ? <Button disabled={saving} onClick={() => { setEditing(null); setSubject(''); setExpiresAt(''); setActions([]); setReason('') }}>取消修改</Button> : null}</div> : null}
    <div className="lumo-compact-list">{grants.length ? grants.map(item => { const key = `${item.subject_type}:${item.subject_id}`; const expired = !!item.expires_at && new Date(item.expires_at).getTime() <= Date.now(); const label = (item.subject_type === 'user' ? users : departments).find(value => value.id === item.subject_id)?.name ?? item.subject_id; return <div key={key}><span><b>{label}</b><small>{item.subject_type === 'user' ? '用户' : item.include_children ? '部门及下级部门' : '部门'} · {item.access === 'contributor' ? '协作编辑' : '查看'}{item.expires_at ? ` · ${new Date(item.expires_at).getTime() <= Date.now() ? '已到期' : '到期'} ${new Date(item.expires_at).toLocaleString()}` : ' · 长期'} · {(item.actions ?? []).map(action => actionLabels[action]).join('、') || '无审核或发布授权'}{item.source ? ` · 来源 ${item.source}` : ''}{item.reason ? ` · ${item.reason}` : ''}</small></span>{canManage ? <>{item.subject_type === 'department' ? <label className="lumo-checkbox"><input type="checkbox" checked={!!item.include_children} disabled={saving || loading || conflict || expired} onChange={event => void save(grants.map(grant => grant === item ? { ...grant, include_children: event.target.checked } : grant))} />包含下级</label> : null}<select aria-label={`${label} 权限`} value={item.access} disabled={saving || loading || conflict || expired} onChange={event => void save(grants.map(grant => grant === item ? { ...grant, access: event.target.value as 'viewer' | 'contributor' } : grant))}><option value="viewer">查看</option><option value="contributor">协作编辑</option></select><Button disabled={saving || loading || conflict} onClick={() => edit(item)}>修改期限与责任</Button><Button danger disabled={saving || loading || conflict} onClick={() => void save(grants.filter(grant => grant !== item))}>移除</Button></> : null}</div> }) : <p className="lumo-inline-empty">尚未添加协作者。查看权限可读取任务记录与产物；协作编辑可上传产物并创建子任务。</p>}</div>
    {authority.length ? <details><summary>当前权限来源</summary><ul>{authority.map((item, index) => <li key={`${item.task_id}:${item.subject_id}:${index}`}>{item.inherited ? `继承自 ${item.task_id}` : `当前任务 ${item.task_id}`} · {item.subject_type === 'department' ? '部门' : item.subject_type === 'role' ? '角色' : '用户'} {item.subject_id} · {item.source}{item.reason ? ` · ${item.reason}` : ''} · {(item.actions ?? []).map(action => actionLabels[action]).join('、') || '无审核或发布授权'}{item.expires_at ? ` · 到期 ${new Date(item.expires_at).toLocaleString()}` : ''}</li>)}</ul></details> : null}
    <small className="lumo-form-note">到期授权立即停止授予访问；验收任务仍须已有独立审核证据，不能自审。部门授权按用户当前主部门实时计算，并沿任务父子树继承。只有任务发起人或 Realm 管理员可以维护授权。</small>
  </section>
}


export function TaskCollaboratorsPanel(props: { request: Request; taskID: string }) {
  const [scope, setScope] = useState({ request: props.request, version: 0 })
  if (scope.request !== props.request) setScope({ request: props.request, version: scope.version + 1 })
  return <TaskCollaboratorsEditor key={`${props.taskID}:${scope.version}`} {...props} />
}

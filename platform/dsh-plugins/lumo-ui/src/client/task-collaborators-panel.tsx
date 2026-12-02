import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
type Choice = { id: string; name?: string; display_name?: string; status?: string }

function message(error: unknown): string {
  if (error instanceof Error && 'status' in error && error.status === 409) return `${error.message}。数据已被其他操作更新，请重新读取后再提交。`
  return error instanceof Error ? error.message : String(error)
}
function Button({ children, onClick, disabled, danger = false, submit = false }: { children: ReactNode; onClick?: () => void; disabled?: boolean; danger?: boolean; submit?: boolean }) {
  return <button type={submit ? 'submit' : 'button'} className={`lumo-button ${danger ? 'lumo-danger' : 'lumo-secondary'}`} disabled={disabled} onClick={onClick}>{children}</button>
}
function Feedback({ error, notice }: { error: string; notice?: string }) {
  return <>{error ? <div className="lumo-cluster-feedback error" role="alert">{error}</div> : null}{notice ? <div className="lumo-cluster-feedback" role="status">{notice}</div> : null}</>
}

interface TaskCollaboratorFact { subject_type: 'user' | 'department'; subject_id: string; access: 'viewer' | 'contributor'; include_children?: boolean; created_by?: string }

function TaskCollaboratorsEditor({ request, taskID }: { request: Request; taskID: string }) {
  const [grants, setGrants] = useState<TaskCollaboratorFact[]>([])
  const [revision, setRevision] = useState<number | null>(null)
  const [draft, setDraft] = useState<TaskCollaboratorFact[] | null>(null)
  const [conflict, setConflict] = useState(false)
  const pending = useRef(false)
  const [users, setUsers] = useState<Choice[]>([])
  const [departments, setDepartments] = useState<Choice[]>([])
  const [subject, setSubject] = useState('')
  const [access, setAccess] = useState<'viewer' | 'contributor'>('viewer')
  const [includeChildren, setIncludeChildren] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [canManage, setCanManage] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const load = useCallback(async () => {
    setLoading(true); setCanManage(false)
    try {
      const share = await request<{ collaborators?: TaskCollaboratorFact[]; can_manage?: boolean; revision: number }>(`/lumo/api/tasks/${encodeURIComponent(taskID)}/collaborators`)
      setGrants(share.collaborators ?? [])
      setRevision(share.revision); setConflict(false)
      if (share.can_manage) {
        const [directory, org] = await Promise.all([
          request<{ users?: Array<{ id: string; display_name?: string; status?: string }> }>('/lumo/api/users'),
          request<{ departments?: Array<{ id: string; name?: string; status?: string; children?: Array<{ id: string; name?: string; status?: string }> }> }>('/lumo/api/departments'),
        ])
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
    } catch (reason) { setError(message(reason)) }
    finally { setLoading(false) }
  }, [request, taskID])
  useEffect(() => { void load() }, [load])
  const save = async (next: TaskCollaboratorFact[]) => {
    if (pending.current || revision === null || conflict) return
    pending.current = true
    setSaving(true); setError(''); setNotice('')
    try {
      const result = await request<{ collaborators?: TaskCollaboratorFact[]; can_manage?: boolean; revision: number }>(`/lumo/api/tasks/${encodeURIComponent(taskID)}/collaborators`, { method: 'PUT', body: JSON.stringify({ collaborators: next, expected_revision: revision }) })
      setGrants(result.collaborators ?? next); setRevision(result.revision); setDraft(null); setSubject(''); setIncludeChildren(false); setNotice('任务协作者已更新。')
      setCanManage(result.can_manage === true)
    } catch (reason) {
      setDraft(next)
      const stale = reason instanceof Error && 'status' in reason && reason.status === 409
      setConflict(stale)
      setError(stale ? '协作者已被其他人修改。你的修改草稿已保留，请刷新并核对最新授权后重新修改。' : message(reason))
    }
    finally { pending.current = false; setSaving(false) }
  }
  const add = () => {
    const [subjectType, subjectID] = subject.split(':', 2)
    if ((subjectType !== 'user' && subjectType !== 'department') || !subjectID || grants.some(item => item.subject_type === subjectType && item.subject_id === subjectID)) return
    void save([...grants, { subject_type: subjectType, subject_id: subjectID, access, ...(subjectType === 'department' ? { include_children: includeChildren } : {}) }])
  }
  return <section className="lumo-section lumo-cluster-panel"><div className="lumo-section-title"><div><b>任务协作者</b><span>{loading ? '正在同步' : `${grants.length} 项用户或部门授权`}</span></div><Button disabled={loading || saving} onClick={() => void load()}>刷新</Button></div>
    <Feedback error={error} notice={notice} />
    {draft !== null ? <details className="lumo-form-note" open><summary>未保存的修改草稿</summary><p>请与刷新后的授权列表逐项核对。</p>{draft.length ? <ul>{draft.map(item => <li key={`${item.subject_type}:${item.subject_id}`}>{item.subject_id} · {item.access === 'contributor' ? '协作编辑' : '查看'}{item.include_children ? ' · 包含下级部门' : ''}</li>)}</ul> : <p>移除全部显式协作者。</p>}</details> : null}
    {canManage ? <div className="lumo-cluster-toolbar"><label>添加用户或部门<select value={subject} onChange={event => setSubject(event.target.value)}><option value="">选择授权对象</option><optgroup label="用户">{users.map(item => <option key={`user:${item.id}`} value={`user:${item.id}`}>{item.name} · {item.id}</option>)}</optgroup><optgroup label="部门">{departments.map(item => <option key={`department:${item.id}`} value={`department:${item.id}`}>{item.name} · {item.id}</option>)}</optgroup></select></label><label>权限<select value={access} onChange={event => setAccess(event.target.value as 'viewer' | 'contributor')}><option value="viewer">查看</option><option value="contributor">协作编辑</option></select></label>{subject.startsWith('department:') ? <label className="lumo-checkbox"><input type="checkbox" checked={includeChildren} onChange={event => setIncludeChildren(event.target.checked)} />包含下级部门</label> : null}<Button disabled={saving || loading || conflict || revision === null || !subject} onClick={add}>添加</Button></div> : null}
    <div className="lumo-compact-list">{grants.length ? grants.map(item => { const key = `${item.subject_type}:${item.subject_id}`; const label = (item.subject_type === 'user' ? users : departments).find(value => value.id === item.subject_id)?.name ?? item.subject_id; return <div key={key}><span><b>{label}</b><small>{item.subject_type === 'user' ? '用户' : item.include_children ? '部门及下级部门' : '部门'} · {item.access === 'contributor' ? '协作编辑' : '查看'}</small></span>{canManage ? <>{item.subject_type === 'department' ? <label className="lumo-checkbox"><input type="checkbox" checked={!!item.include_children} disabled={saving || loading || conflict} onChange={event => void save(grants.map(grant => grant === item ? { ...grant, include_children: event.target.checked } : grant))} />包含下级</label> : null}<select aria-label={`${label} 权限`} value={item.access} disabled={saving || loading || conflict} onChange={event => void save(grants.map(grant => grant === item ? { ...grant, access: event.target.value as 'viewer' | 'contributor' } : grant))}><option value="viewer">查看</option><option value="contributor">协作编辑</option></select><Button danger disabled={saving || loading || conflict} onClick={() => void save(grants.filter(grant => grant !== item))}>移除</Button></> : null}</div> }) : <p className="lumo-inline-empty">尚未添加协作者。查看权限可读取任务记录与产物；协作编辑可上传产物并创建子任务。</p>}</div>
    <small className="lumo-form-note">部门授权按用户当前主部门实时计算，并沿任务父子树继承。只有任务发起人或 Realm 管理员可以维护授权。</small>
  </section>
}


export function TaskCollaboratorsPanel(props: { request: Request; taskID: string }) {
  return <TaskCollaboratorsEditor key={props.taskID} {...props} />
}

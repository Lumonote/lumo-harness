import { api } from './api.ts'
import { BusyButton, Section, Empty, Notice } from './surface-shell.tsx'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { UserSecurityPanel } from './user-security-panel.tsx'
import { IdentityProviderPanel } from './identity-provider-panel.tsx'
import { UserDirectoryPagination, userDirectoryURL } from './user-directory.tsx'
import { DirectoryUserPicker } from './directory-user-picker.tsx'
import { RolePermissionsPanel } from './role-permissions-panel.tsx'
interface GovernanceRole { id: string; name: string; description?: string; status: string; parent_role_id?: string; permission_revision?: number }
interface GovernanceDepartment { id: string; name: string; parent_dept_id?: string; manager_user_id?: string; status: string }
export interface DirectoryUser { id: string; display_name: string; primary_dept_id?: string; status?: string }
interface UserRole { role_id: string; name: string; status: string; expires_at?: string; granted_by: string }
interface UserAccess { username: string; login_enabled: boolean; local_login_enabled?: boolean; roles: UserRole[]; oidc_available?: boolean; oidc_issuer?: string; oidc?: { issuer: string; subject: string; enabled: boolean } }

export function OrganizationManagement({ view }: { view: 'users' | 'departments' | 'roles' }) {
  const pageSize = 50
  const [users, setUsers] = useState<DirectoryUser[]>([])
  const [roles, setRoles] = useState<GovernanceRole[]>([])
  const [departments, setDepartments] = useState<GovernanceDepartment[]>([])
  const [selectedUserID, setSelectedUserID] = useState('')
  const [selectedRoleID, setSelectedRoleID] = useState('')
  const [editingDepartment, setEditingDepartment] = useState<GovernanceDepartment | null>(null)
  const [editingRole, setEditingRole] = useState<GovernanceRole | null>(null)
  const [permissionRole, setPermissionRole] = useState<GovernanceRole | null>(null)
  const [creating, setCreating] = useState(false)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [departmentID, setDepartmentID] = useState('')
  const [page, setPage] = useState({ total: 0, offset: 0, hasMore: false, search: '', status: 'all', departmentID: '' })
  const [loading, setLoading] = useState(true)
  const [access, setAccess] = useState<UserAccess | null>(null)
  const [accessError, setAccessError] = useState('')
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const selected = users.find(user => user.id === selectedUserID)
  const sequence = useRef(0)
  const pendingSelection = useRef('')
  const pendingMutation = useRef(false)
  const currentPage = page.search === search && page.status === status && page.departmentID === departmentID
  const searchPending = query.trim() !== search
  useEffect(() => {
    if (!searchPending) return
    const timer = window.setTimeout(() => setSearch(query.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [query, searchPending])
  const load = useCallback(async (offset = 0) => {
    const current = ++sequence.current
    setLoading(true)
    try {
      type DirectoryPage = { users?: DirectoryUser[]; total?: number; has_more?: boolean }
      const readPage = (requestedOffset: number) => api<DirectoryPage>(userDirectoryURL({ query: search, status, departmentId: departmentID, limit: pageSize, offset: requestedOffset }))
      const [firstPage, roleResult, departmentResult] = await Promise.all([
        readPage(offset), api<{ roles?: GovernanceRole[] }>('/lumo/api/roles'), api<{ departments?: GovernanceDepartment[] }>('/lumo/api/departments'),
      ])
      if (current !== sequence.current) return
      let userResult = firstPage
      let resolvedOffset = offset
      // A directory can shrink while an administrator is on a later page.
      // Keep the displayed rows and range together until a valid page arrives.
      for (let correction = 0; resolvedOffset > 0 && typeof userResult.total === 'number' && resolvedOffset >= userResult.total; correction++) {
        resolvedOffset = correction < 2 ? Math.max(0, Math.floor((userResult.total - 1) / pageSize) * pageSize) : 0
        userResult = await readPage(resolvedOffset)
        if (current !== sequence.current) return
      }
      const preferredID = search === pendingSelection.current && status === 'all' && !departmentID ? pendingSelection.current : ''
      while (preferredID && !userResult.users?.some(user => user.id === preferredID) && userResult.has_more && (userResult.users?.length ?? 0) > 0) {
        resolvedOffset += pageSize
        userResult = await readPage(resolvedOffset)
        if (current !== sequence.current) return
      }
      setUsers(userResult.users ?? []); setRoles(roleResult.roles ?? []); setDepartments(departmentResult.departments ?? [])
      setPage({ total: userResult.total ?? userResult.users?.length ?? 0, offset: resolvedOffset, hasMore: userResult.has_more ?? false, search, status, departmentID })
      setSelectedUserID(id => userResult.users?.some(user => user.id === preferredID) ? preferredID : userResult.users?.some(user => user.id === id) ? id : userResult.users?.[0]?.id ?? '')
      if (pendingSelection.current === preferredID) pendingSelection.current = ''
      setSelectedRoleID(id => roleResult.roles?.some(role => role.id === id && role.status === 'active') ? id : roleResult.roles?.find(role => role.status === 'active')?.id ?? '')
      setError('')
    } catch (reason) { if (current === sequence.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (current === sequence.current) setLoading(false) }
  }, [search, status, departmentID])
  useEffect(() => { void load(0); return () => { sequence.current++ } }, [load])
  useEffect(() => {
    setAccess(null); setAccessError('')
    if (!selectedUserID || creating) return
    let active = true
    void api<UserAccess>(`/lumo/api/users/${encodeURIComponent(selectedUserID)}/access`)
      .then(value => { if (active) setAccess(value) })
      .catch(reason => { if (active) setAccessError(reason instanceof Error ? reason.message : String(reason)) })
    return () => { active = false }
  }, [selectedUserID, creating, revision])
  const run = async (key: string, success: string, operation: () => Promise<unknown>, refresh = true): Promise<boolean> => {
    if (pendingMutation.current) return false
    pendingMutation.current = true; setBusy(key); setError(''); setNotice('')
    try { await operation(); setNotice(success); if (refresh) await load(currentPage ? page.offset : 0); setRevision(value => value + 1); return true }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return false }
    finally { pendingMutation.current = false; setBusy('') }
  }
  const saveUser = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const displayName = String(fields.get('display_name') ?? '').trim()
    const body = { display_name: displayName, primary_dept_id: String(fields.get('primary_dept_id') ?? '') }
    if (creating) {
      const id = String(fields.get('id') ?? '').trim()
      const password = String(fields.get('password') ?? '')
      if (password !== String(fields.get('confirmation') ?? '')) { setError('两次输入的密码不一致。'); return }
      if (await run('user', `用户「${displayName}」已创建。`, () => api('/lumo/api/users', { method: 'POST', body: JSON.stringify({ ...body, id, username: String(fields.get('username') ?? '').trim(), password }) }), false)) {
        form.reset(); pendingSelection.current = id; setCreating(false); setQuery(id); setSearch(id); setStatus('all'); setDepartmentID('')
        if (search === id && status === 'all' && !departmentID) void load(0)
      }
    } else if (selected) {
      await run('user', `用户「${displayName}」已更新。`, () => api(`/lumo/api/users/${encodeURIComponent(selected.id)}`, { method: 'PUT', body: JSON.stringify({ ...body, status: String(fields.get('status') ?? 'active') }) }))
    }
  }
  const saveCredentials = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selected) return
    const form = event.currentTarget; const fields = new FormData(form)
    const password = String(fields.get('password') ?? '')
    if (password !== String(fields.get('confirmation') ?? '')) { setError('两次输入的密码不一致。'); return }
    if (await run('credentials', '登录凭证已更新，原有会话已失效。', () => api(`/lumo/api/users/${encodeURIComponent(selected.id)}/credentials`, { method: 'PUT', body: JSON.stringify({ username: String(fields.get('username') ?? '').trim(), password }) }))) form.reset()
  }
  const linkOIDC = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selected) return
    const subject = String(new FormData(event.currentTarget).get('subject') ?? '')
    await run('oidc', '企业身份已关联。', () => api(`/lumo/api/users/${encodeURIComponent(selected.id)}/oidc`, { method: 'PUT', body: JSON.stringify({ subject }) }))
  }
  const assignRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedUserID || !selectedRoleID) return
    const expiry = String(new FormData(event.currentTarget).get('expires_at') ?? '')
    await run('role', '角色分配已保存。', () => api(`/lumo/api/users/${encodeURIComponent(selectedUserID)}/roles/${encodeURIComponent(selectedRoleID)}`, { method: 'PUT', body: JSON.stringify({ expires_at: expiry ? new Date(expiry).toISOString() : null }) }))
  }
  const revokeRole = async (role: UserRole) => {
    await run(`revoke-${role.role_id}`, `角色「${role.name}」已撤销。`, () => api(`/lumo/api/users/${encodeURIComponent(selectedUserID)}/roles/${encodeURIComponent(role.role_id)}`, { method: 'DELETE' }))
  }
  const saveDepartment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = event.currentTarget; const fields = new FormData(form); const name = String(fields.get('name') ?? '').trim(); if (!name) return
    const body = { name, parent_dept_id: String(fields.get('parent_dept_id') ?? ''), manager_user_id: String(fields.get('manager_user_id') ?? '').trim(), ...(editingDepartment ? { status: String(fields.get('status') ?? 'active') } : {}) }
    if (await run('department', `部门「${name}」已${editingDepartment ? '更新' : '创建'}。`, () => api(`/lumo/api/departments${editingDepartment ? `/${encodeURIComponent(editingDepartment.id)}` : ''}`, { method: editingDepartment ? 'PUT' : 'POST', body: JSON.stringify(body) }))) { form.reset(); setEditingDepartment(null) }
  }
  const saveRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = event.currentTarget; const fields = new FormData(form)
    const body = { name: String(fields.get('name') ?? '').trim(), description: String(fields.get('description') ?? '').trim(), ...(editingRole ? { status: String(fields.get('status') ?? 'active') } : { id: String(fields.get('id') ?? '').trim() }) }
    if (await run('catalog-role', `角色已${editingRole ? '更新' : '创建'}。`, () => api(`/lumo/api/roles${editingRole ? `/${encodeURIComponent(editingRole.id)}` : ''}`, { method: editingRole ? 'PUT' : 'POST', body: JSON.stringify(body) }))) { form.reset(); setEditingRole(null) }
  }
  const canParentDepartment = (department: GovernanceDepartment) => {
    if (department.status !== 'active') return false
    const visited = new Set<string>()
    let current: GovernanceDepartment | undefined = department
    while (current) {
      if (current.id === editingDepartment?.id || visited.has(current.id)) return false
      visited.add(current.id)
      current = departments.find(item => item.id === current?.parent_dept_id)
    }
    return true
  }
  const statusName = (value?: string) => value === 'disabled' ? '已停用' : value === 'suspended' ? '已暂停' : '正常'
  const visible = users
  const departmentOptions = departments.filter(department => department.status === 'active').map(department => <option key={department.id} value={department.id}>{department.name}</option>)
  const title = view === 'users' ? '用户管理' : view === 'departments' ? '部门管理' : '角色管理'
  const meta = loading ? '正在同步' : view === 'users' ? `${page.total} 位用户` : view === 'departments' ? `${departments.length} 个部门` : `${roles.length} 个角色`
  return <Section title={title} meta={meta} actions={<div className="lumo-form-actions"><BusyButton className="lumo-secondary" busy={loading} disabled={Boolean(busy) || searchPending} onClick={() => void load(currentPage ? page.offset : 0)}>刷新</BusyButton>{view === 'users' ? <BusyButton className="lumo-primary" disabled={Boolean(busy)} onClick={() => { setCreating(true); setError(''); setNotice('') }}>新建用户</BusyButton> : null}</div>}>
    {error ? <Notice error>{error}</Notice> : null}
    {notice ? <Notice close={() => setNotice('')}>{notice}</Notice> : null}
    {view === 'users' ? <IdentityProviderPanel request={api} /> : null}
    <div className="lumo-organization-grid" id="lumo-organization-users" hidden={view !== 'users'}>
      <div>
        <div className="lumo-organization-filter"><label><span>搜索用户</span><input value={query} disabled={Boolean(busy)} onChange={event => setQuery(event.target.value)} placeholder="名称或用户 ID" /></label><label><span>用户状态</span><select value={status} disabled={Boolean(busy)} onChange={event => setStatus(event.target.value)}><option value="all">全部状态</option><option value="active">正常</option><option value="suspended">已暂停</option><option value="disabled">已停用</option></select></label><label><span>所属部门</span><select value={departmentID} disabled={Boolean(busy)} onChange={event => setDepartmentID(event.target.value)}><option value="">全部部门</option>{departments.map(department => <option key={department.id} value={department.id}>{department.name}{department.status === 'active' ? '' : '（已停用）'}</option>)}</select></label></div>
        <div className="lumo-organization-users" aria-label="用户目录" aria-busy={loading || searchPending}>{visible.map(user => <button type="button" key={user.id} className={!creating && selectedUserID === user.id ? 'selected' : ''} disabled={Boolean(busy) || loading || searchPending || !currentPage} aria-pressed={!creating && selectedUserID === user.id} onClick={() => { setSelectedUserID(user.id); setCreating(false); setError(''); setNotice('') }}><span><b>{user.display_name}</b><small>{user.id} · {departments.find(department => department.id === user.primary_dept_id)?.name ?? (user.primary_dept_id || '未分配部门')}</small></span><em>{statusName(user.status)}</em></button>)}</div>
        {!visible.length ? <Empty>{loading ? '正在读取用户。' : error ? '用户目录读取失败。' : '没有匹配的用户。'}</Empty> : null}
        {error && visible.length ? <p className="lumo-muted">目录尚未更新，当前显示上次成功读取的结果。</p> : null}
        <UserDirectoryPagination total={page.total} limit={pageSize} offset={page.offset} hasMore={page.hasMore} loading={loading || searchPending || Boolean(busy) || !currentPage} onOffsetChange={offset => void load(offset)} />
      </div>
      <div className="lumo-organization-detail">
        {creating || selected ? <>
          <h3>{creating ? '新建用户' : selected!.display_name}</h3>
          <form key={creating ? 'create' : `${selected!.id}:${selected!.display_name}:${selected!.status}:${selected!.primary_dept_id}`} className="lumo-governance-form lumo-user-form" onSubmit={saveUser} aria-label={creating ? '新建用户' : '用户资料'}>
            {creating ? <label><span>用户 ID</span><input name="id" required maxLength={128} pattern="[A-Za-z0-9_\x2d][A-Za-z0-9._\x2d]{0,127}" /></label> : null}
            <label><span>显示名称</span><input name="display_name" required maxLength={160} defaultValue={creating ? '' : selected?.display_name} /></label>
            <label><span>主部门</span><select name="primary_dept_id" defaultValue={creating ? '' : selected?.primary_dept_id ?? ''}><option value="">未分配</option>{!creating && selected?.primary_dept_id && !departments.some(department => department.id === selected.primary_dept_id && department.status === 'active') ? <option value={selected.primary_dept_id}>{selected.primary_dept_id}</option> : null}{departmentOptions}</select></label>
            {creating ? <><label><span>登录名</span><input name="username" required maxLength={128} autoComplete="off" /></label><label><span>初始密码</span><input name="password" type="password" required minLength={10} maxLength={72} autoComplete="new-password" /></label><label><span>确认密码</span><input name="confirmation" type="password" required minLength={10} maxLength={72} autoComplete="new-password" /></label></> : <label><span>状态</span><select name="status" defaultValue={selected?.status ?? 'active'}><option value="active">正常</option><option value="suspended">暂停</option><option value="disabled">停用</option></select></label>}
            <div className="lumo-user-form-actions"><BusyButton type="submit" busy={busy === 'user'} disabled={Boolean(busy)} className="lumo-primary">{creating ? '创建用户' : '保存资料'}</BusyButton>{creating ? <BusyButton className="lumo-secondary" disabled={Boolean(busy)} onClick={() => setCreating(false)}>取消</BusyButton> : null}</div>
          </form>
          {!creating && selected ? <>
            {view === 'users' ? <UserSecurityPanel key={selected.id} request={api} userId={selected.id} userName={selected.display_name} refreshKey={revision} disabled={Boolean(busy)} /> : null}
            {accessError ? <Notice error>{accessError}</Notice> : null}
            {access ? <>
              <h3>本地登录凭证 <small>{access.username ? (access.local_login_enabled ?? access.login_enabled) ? '可登录' : '登录已停用' : '未设置'}</small></h3>
              <form key={`${selected.id}:${access.username}:${revision}`} className="lumo-governance-form lumo-user-form" onSubmit={saveCredentials} aria-label="登录凭证">
                <label><span>登录名</span><input name="username" required maxLength={128} defaultValue={access.username} autoComplete="off" /></label><label><span>新密码</span><input name="password" type="password" required minLength={10} maxLength={72} autoComplete="new-password" /></label><label><span>确认新密码</span><input name="confirmation" type="password" required minLength={10} maxLength={72} autoComplete="new-password" /></label><div className="lumo-user-form-actions"><BusyButton type="submit" busy={busy === 'credentials'} disabled={Boolean(busy)} className="lumo-danger">{access.username ? '重置登录凭证' : '设置登录凭证'}</BusyButton></div>
              </form>
              {access.oidc_available || access.oidc ? <>
                <h3>企业身份 <small>{access.oidc ? access.oidc.enabled ? '已关联' : '已解除' : '未关联'}{!access.oidc_available ? ' · 身份源未启用' : ''}</small></h3>
                <form key={`oidc:${selected.id}:${revision}`} className="lumo-governance-form lumo-user-form" onSubmit={linkOIDC} aria-label="企业身份">
                  <label><span>身份提供方</span><input value={access.oidc?.issuer ?? access.oidc_issuer ?? ''} readOnly /></label>
                  <label><span>企业用户标识（sub）</span><input name="subject" required maxLength={255} defaultValue={access.oidc?.subject ?? ''} readOnly={Boolean(access.oidc)} autoComplete="off" /></label>
                  <div className="lumo-user-form-actions">{access.oidc?.enabled ? <BusyButton className="lumo-danger" busy={busy === 'oidc'} disabled={Boolean(busy)} onClick={() => void run('oidc', '企业身份已解除，相关登录会话已撤销。', () => api(`/lumo/api/users/${encodeURIComponent(selected.id)}/oidc`, { method: 'DELETE' }))}>解除关联</BusyButton> : <BusyButton type="submit" className="lumo-primary" busy={busy === 'oidc'} disabled={Boolean(busy) || !access.oidc_available || selected.status !== 'active' || Boolean(access.oidc && access.oidc.issuer !== access.oidc_issuer)}>{access.oidc ? '恢复关联' : '关联企业身份'}</BusyButton>}</div>
                </form>
              </> : null}
              <h3>已分配角色</h3>
              <div className="lumo-organization-roles">{access.roles.map(role => <div key={role.role_id}><span><b>{role.name}</b><small>{role.expires_at ? `到期 ${new Date(role.expires_at).toLocaleString('zh-CN')}` : '长期有效'}{role.status !== 'active' ? ' · 已停用' : role.expires_at && Date.parse(role.expires_at) <= Date.now() ? ' · 已过期' : ''}</small></span><BusyButton className="lumo-danger lumo-small" busy={busy === `revoke-${role.role_id}`} disabled={Boolean(busy)} onClick={() => void revokeRole(role)} aria-label={`撤销角色 ${role.name}`}>撤销</BusyButton></div>)}</div>
              {!access.roles.length ? <Empty>尚未分配角色。</Empty> : null}
              <form className="lumo-organization-controls" onSubmit={assignRole}><label><span>角色</span><select value={selectedRoleID} onChange={event => setSelectedRoleID(event.target.value)}>{roles.filter(role => role.status === 'active').map(role => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label><label><span>到期时间</span><input name="expires_at" type="datetime-local" /></label><BusyButton type="submit" className="lumo-primary" busy={busy === 'role'} disabled={Boolean(busy) || !selectedRoleID}>分配角色</BusyButton></form>
            </> : !accessError ? <Empty>正在读取用户权限。</Empty> : null}
          </> : null}
        </> : <Empty>请选择用户。</Empty>}
      </div>
    </div>
    <div className="lumo-organization-grid lumo-organization-catalogs" hidden={view === 'users'}>
      <div id="lumo-organization-departments" hidden={view !== 'departments'}><h3>部门目录</h3><div className="lumo-compact-list">{departments.map(department => <div key={department.id}><span><b>{department.name}</b><small>{department.id}{department.parent_dept_id ? ` · 上级 ${department.parent_dept_id}` : ''}</small></span><em>{department.status === 'active' ? '正常' : '已停用'}</em><BusyButton className="lumo-secondary lumo-small" disabled={Boolean(busy)} onClick={() => setEditingDepartment(department)}>编辑</BusyButton></div>)}</div>
        <h3>{editingDepartment ? `编辑部门 · ${editingDepartment.name}` : '新建部门'}</h3>
        <form key={editingDepartment?.id ?? 'new-department'} className="lumo-governance-form lumo-user-form" onSubmit={saveDepartment}>
          <label><span>部门名称</span><input name="name" required maxLength={160} defaultValue={editingDepartment?.name ?? ''} /></label>
          <label><span>上级部门</span><select name="parent_dept_id" defaultValue={editingDepartment?.parent_dept_id ?? ''}><option value="">根部门</option>{departments.filter(canParentDepartment).map(department => <option key={department.id} value={department.id}>{department.name}</option>)}</select></label>
          {view === 'departments' ? <DirectoryUserPicker request={api} initialUserId={editingDepartment?.manager_user_id ?? ''} disabled={Boolean(busy)} /> : null}
          {editingDepartment ? <label><span>状态</span><select name="status" defaultValue={editingDepartment.status}><option value="active">正常</option><option value="disabled">停用</option></select></label> : null}
          <div className="lumo-user-form-actions"><BusyButton type="submit" busy={busy === 'department'} disabled={Boolean(busy)} className="lumo-primary">{editingDepartment ? '保存部门' : '创建部门'}</BusyButton>{editingDepartment ? <BusyButton className="lumo-secondary" disabled={Boolean(busy)} onClick={() => setEditingDepartment(null)}>取消</BusyButton> : null}</div>
        </form>
      </div>
      <div id="lumo-organization-roles" hidden={view !== 'roles'}><h3>角色目录</h3><div className="lumo-compact-list">{roles.map(role => <div key={role.id}><span><b>{role.name}</b><small>{role.id}{role.description ? ` · ${role.description}` : ''}</small></span><em>{role.status === 'active' ? '正常' : '已停用'}</em><BusyButton className="lumo-secondary lumo-small" disabled={Boolean(busy)} onClick={() => setEditingRole(role)}>编辑</BusyButton><BusyButton className="lumo-secondary lumo-small" disabled={Boolean(busy)} onClick={() => setPermissionRole(role)}>配置权限</BusyButton></div>)}</div>
        {view === 'roles' && permissionRole ? <RolePermissionsPanel key={permissionRole.id} request={api} role={roles.find(role => role.id === permissionRole.id) ?? permissionRole} roles={roles} disabled={Boolean(busy)} refreshKey={revision} /> : null}
        <h3>{editingRole ? `编辑角色 · ${editingRole.name}` : '新建角色'}</h3>
        <form key={editingRole?.id ?? 'new-role'} className="lumo-governance-form lumo-user-form" onSubmit={saveRole}>
          <label><span>角色 ID</span><input name="id" required readOnly={Boolean(editingRole)} defaultValue={editingRole?.id ?? ''} maxLength={128} pattern="[A-Za-z0-9_\x2d][A-Za-z0-9._\x2d]{0,127}" /></label>
          <label><span>角色名称</span><input name="name" required maxLength={160} defaultValue={editingRole?.name ?? ''} /></label>
          <label><span>角色说明</span><input name="description" maxLength={500} defaultValue={editingRole?.description ?? ''} /></label>
          {editingRole ? <label><span>状态</span><select name="status" defaultValue={editingRole.status}><option value="active">正常</option><option value="disabled">停用</option></select></label> : null}
          <div className="lumo-user-form-actions"><BusyButton type="submit" busy={busy === 'catalog-role'} disabled={Boolean(busy)} className="lumo-primary">{editingRole ? '保存角色' : '创建角色'}</BusyButton>{editingRole ? <BusyButton className="lumo-secondary" disabled={Boolean(busy)} onClick={() => setEditingRole(null)}>取消</BusyButton> : null}</div>
        </form>
      </div>
    </div>
  </Section>
}

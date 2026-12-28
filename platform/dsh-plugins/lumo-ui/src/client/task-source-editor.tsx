import { useState } from 'react'
import type { TaskSource, TaskSourcePermissions } from '../task-source-core.ts'
import { api } from './api.ts'
import { sourceValues, TaskSourceFields } from './task-source-fields.tsx'

interface EditorProps {
  source: TaskSource
  platform: string
  onChange(id?: string): void
  onCancel(): void
}

const profiles = '/lumo/api/task-sources/profiles'

function permissions(inputs: FormData): TaskSourcePermissions {
  const roles = String(inputs.get('roles') ?? '').split(/[,，]/u).map(role => role.trim()).filter(Boolean)
  return { reads: inputs.getAll('reads').map(String), actions: inputs.getAll('actions').map(String), roles: [...new Set(roles)] }
}

function Permissions({ source }: { source: TaskSource }) {
  const saved = source.profile?.permissions
  return <fieldset className="lumo-source-permissions">
    <legend>实例权限</legend>
    <p>可读取</p>
    <div>{source.capabilities.map(item => <label key={item.id}>
      <input type="checkbox" name="reads" value={item.id} defaultChecked={saved?.reads.includes(item.id) ?? true} />
      {item.label}
    </label>)}</div>
    {!!source.actions?.length && <>
      <p>可执行 · 每次变更都需要二次确认</p>
      <div>{source.actions.map(item => <label key={item.id}>
        <input type="checkbox" name="actions" value={item.id} defaultChecked={saved?.actions.includes(item.id) ?? false} />
        {item.label}
      </label>)}</div>
      <label>执行角色
        <input name="roles" aria-label="执行角色" placeholder="多个角色用逗号分隔" defaultValue={saved?.roles.join(', ') ?? ''} />
        <small>留空仅限本机所有者。填写后还需匹配至少一个工作台角色。</small>
      </label>
    </>}
  </fieldset>
}

export function TaskSourceEditor({ source, platform, onChange, onCancel }: EditorProps) {
  const { profile, provider, label, fields = [] } = source
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async (form: HTMLFormElement) => {
    if (busy || confirm) return
    setBusy(true); setError('')
    try {
      const inputs = new FormData(form)
      const values = sourceValues(inputs, fields)
      const result = await api<{ id: string }>(profiles, {
        method: 'POST',
        body: JSON.stringify({ ...(profile && { id: source.id }), provider, label: inputs.get('label'), values,
          ...(source.actions && { permissions: permissions(inputs) }) }),
      })
      onChange(result.id)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '暂时无法保存实例。')
      setBusy(false)
    }
  }
  const remove = async () => {
    if (busy || !confirm || !profile) return
    setBusy(true); setError('')
    try {
      await api(profiles + '/' + encodeURIComponent(source.id), { method: 'DELETE' })
      onChange()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '暂时无法移除实例。')
      setBusy(false)
    }
  }
  return <form className="lumo-source-editor" autoComplete="off" onSubmit={event => { event.preventDefault(); void save(event.currentTarget) }}>
    <div className="lumo-source-row">
      <strong>{profile ? '编辑实例' : '新增实例'} · {platform}</strong>
      <button type="button" disabled={busy} onClick={onCancel}>取消</button>
    </div>
    <p>实例保存在本机，可与其他账号或环境同时使用。保存后需手动验证。</p>
    <label><span>实例名称<span className="lumo-source-required" aria-hidden="true"> *</span></span>
      <input autoFocus required name="label" aria-label="实例名称" defaultValue={profile ? label : ''} placeholder={'例如 ' + platform + ' 测试环境'} />
      {profile && <small>实例 ID <code className="lumo-source-id">{source.id}</code></small>}
    </label>
    <TaskSourceFields fields={fields} defaults={profile?.values} hasSecret={profile?.hasSecret} />
    {source.actions && <Permissions source={source} />}
    {error && <p role="alert">{error}</p>}
    {confirm ? <>
      <p role="alert">确认移除「{label}」及其本机配置？外部服务不会受到影响。</p>
      <div className="lumo-source-row">
        <button type="button" disabled={busy} onClick={() => setConfirm(false)}>保留实例</button>
        <button type="button" disabled={busy} className="lumo-source-danger" onClick={() => void remove()}>{busy ? '移除中…' : '确认移除'}</button>
      </div>
    </> : <div className="lumo-source-row">
      {profile && <button type="button" className="lumo-source-danger" disabled={busy} onClick={() => { setError(''); setConfirm(true) }}>移除实例</button>}
      <button type="submit" className="lumo-source-primary" disabled={busy}>{busy ? '保存中…' : '保存实例'}</button>
    </div>}
  </form>
}

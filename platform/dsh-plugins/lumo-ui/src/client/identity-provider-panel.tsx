import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'

interface IdentityProvider {
  enabled: boolean; realm: string; issuer?: string; client_id?: string; redirect_url?: string
  allow_signup?: boolean; scim_enabled?: boolean; group_roles?: Record<string, string[]> | null
}

export function IdentityProviderPanel({ request = api }: { request?: typeof api }) {
  const [provider, setProvider] = useState<IdentityProvider | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [revision, setRevision] = useState(0)
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController(); active.current = controller
    setBusy(true); setError(''); setProvider(null)
    void request<IdentityProvider>('/lumo/api/identity-provider', { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setProvider(value)
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => { controller.abort(); if (active.current === controller) active.current = undefined }
  }, [request, revision])
  return <section className="lumo-cluster-panel" aria-label="企业身份源" aria-busy={busy}>
    <div className="lumo-section-title"><h3>企业身份源</h3><button type="button" className="lumo-button lumo-secondary" disabled={busy} onClick={() => { active.current?.abort(); setRevision(value => value + 1) }}>刷新企业身份配置</button></div>
    <p>显示当前租户的登录与目录同步配置。配置由服务管理员通过 <code>LUMO_AUTH_IDENTITY_PROVIDERS</code> 维护。</p>
    {busy ? <p role="status">正在读取企业身份配置…</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {provider ? <>
      <p>租户：{provider.realm}</p>
      {!provider.enabled ? <p>当前租户尚未启用企业身份源。</p> : <>
        <dl className="lumo-fact-grid">
          <div><dt>身份提供方</dt><dd>{provider.issuer}</dd></div>
          <div><dt>客户端 ID</dt><dd>{provider.client_id}</dd></div>
          <div><dt>登录回调地址</dt><dd>{provider.redirect_url}</dd></div>
          <div><dt>首次登录创建用户</dt><dd>{provider.allow_signup ? '允许' : '关闭'}</dd></div>
          <div><dt>目录同步</dt><dd>{provider.scim_enabled ? '已启用' : '未启用'}</dd></div>
        </dl>
        {provider.scim_enabled ? <p>SCIM 服务地址：<code>{`${window.location.origin}/scim/v2`}</code></p> : null}
        <h4>目录组与角色</h4>
        {Object.keys(provider.group_roles ?? {}).length ? <table><thead><tr><th>目录组</th><th>治理角色</th></tr></thead><tbody>{Object.entries(provider.group_roles ?? {}).map(([group, roles]) => <tr key={group}><td>{group}</td><td>{roles.join('、')}</td></tr>)}</tbody></table> : <p>尚未配置组角色映射。</p>}
      </>}
    </> : null}
  </section>
}

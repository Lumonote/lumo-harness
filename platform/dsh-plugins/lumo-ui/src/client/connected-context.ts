import { useEffect, useState } from 'react'
import { api } from './api.ts'
export interface ConnectedAccount { realm: string; userId: string; roles: string[]; displayName: string; username: string }
export interface ConnectedServer { id: string; name: string; origin: string; authenticated: boolean; account?: ConnectedAccount }
export const CONNECTIONS = '/lumo/api/connected-servers'
export const CONNECTION_EVENT = 'lumo:connected-context'
const SELECTED = 'lumo:connected-context:v1'
export function selectedConnection(): string { try { return sessionStorage.getItem(SELECTED) ?? '' } catch { return '' } }
export function selectConnection(id: string) { try { if (id) sessionStorage.setItem(SELECTED, id); else sessionStorage.removeItem(SELECTED) } catch { /* The current view still refreshes. */ } window.dispatchEvent(new CustomEvent(CONNECTION_EVENT, { detail: id })) }
export function connectionRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers); headers.set('x-lumo-connection-request', '1')
  return api<T>(path, { ...init, headers })
}
export const connectedApiPath = (id: string, path: string) => {
  if (!/^[a-f0-9]{64}$/u.test(id) || !path.startsWith('/lumo/api/') || /[\\#]/u.test(path) || /(?:^|\/)\.\.(?:\/|$|\?)/u.test(path)) throw new Error('服务器协作路径无效')
  return `${CONNECTIONS}/${id}/api/${path.slice('/lumo/api/'.length)}`
}
export function connectedRequest(id: string): typeof api { return <T>(path: string, init?: RequestInit) => connectionRequest<T>(connectedApiPath(id, path), init) }
export function validConnection(value: ConnectedServer | undefined): value is ConnectedServer {
  return !!value && /^[a-f0-9]{64}$/u.test(value.id) && typeof value.origin === 'string' && typeof value.name === 'string' && typeof value.authenticated === 'boolean'
    && (!value.authenticated || (!!value.account && typeof value.account.realm === 'string' && !!value.account.realm && typeof value.account.userId === 'string' && !!value.account.userId && Array.isArray(value.account.roles) && value.account.roles.every(role => typeof role === 'string')))
}
export function useConnectedContext() {
  const [selection, setSelection] = useState(() => ({ id: selectedConnection(), epoch: 0 }))
  const [verified, setVerified] = useState<{ id: string; epoch: number; connection?: ConnectedServer; error: string }>()
  const { id, epoch } = selection
  useEffect(() => {
    const changed = (event: Event) => setSelection(previous => ({ id: event.type === CONNECTION_EVENT ? (event as CustomEvent<string>).detail ?? selectedConnection() : previous.id, epoch: previous.epoch + 1 }))
    window.addEventListener(CONNECTION_EVENT, changed); window.addEventListener('focus', changed)
    return () => { window.removeEventListener(CONNECTION_EVENT, changed); window.removeEventListener('focus', changed) }
  }, [])
  useEffect(() => {
    const abort = new AbortController()
    if (id) void connectionRequest<ConnectedServer>(`${CONNECTIONS}/${encodeURIComponent(id)}`, { signal: abort.signal }).then(value => {
      if (!validConnection(value) || value.id !== id || !value.authenticated) throw new Error('服务器登录已失效，请重新登录')
      if (!abort.signal.aborted) setVerified({ id, epoch, connection: value, error: '' })
    }).catch(reason => { if (!abort.signal.aborted) setVerified({ id, epoch, error: reason instanceof Error ? reason.message : '服务器身份验证失败' }) })
    return () => abort.abort()
  }, [id, epoch])
  const current = verified?.id === id && verified.epoch === epoch ? verified : undefined
  return { id, connection: current?.connection, error: current?.error ?? '' }
}

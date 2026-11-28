// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ConnectedServerPanel } from '../src/client/connected-server-panel.tsx'
import { CONNECTIONS, connectedApiPath, selectConnection, useConnectedContext } from '../src/client/connected-context.ts'

const id = 'a'.repeat(64), other = 'b'.repeat(64)
const account = { realm: 'team', userId: 'alice', displayName: 'Alice', username: 'alice', roles: ['member'] }
const connection = { id, name: 'Team', origin: 'https://team.example', authenticated: true, account }
let host: HTMLDivElement, root: Root
beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(async () => { await act(async () => root.unmount()); host.remove(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.useRealTimers() })
const button = (name: string) => [...host.querySelectorAll('button')].find(value => (value.getAttribute('aria-label') ?? value.textContent) === name)!
const click = (name: string) => act(async () => { button(name).click() })
const input = (name: string, value: string) => act(async () => { const field = host.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })) })
function ContextView() { const context = useConnectedContext(); return <p>{context.connection?.account?.userId ?? context.error ?? ''}</p> }

it('clears old account data while a server switch is being verified and rejects late responses', async () => {
  let resolveOther: (value: Response) => void = () => {}
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path.endsWith(other) ? new Promise<Response>(resolve => { resolveOther = resolve }) : Response.json(connection)))
  selectConnection(id)
  await act(async () => root.render(<ContextView />)); expect(host.textContent).toBe('alice')
  await act(async () => selectConnection(other)); expect(host.textContent).not.toContain('alice')
  await act(async () => selectConnection(id)); expect(host.textContent).toBe('alice')
  await act(async () => resolveOther(Response.json({ ...connection, id: other, account: { ...account, userId: 'bob' } })))
  expect(host.textContent).toBe('alice')
})
it('revalidates the same selected server after login changes and clears a revoked account', async () => {
  let revoked = false
  const fetcher = vi.fn(async () => revoked ? Response.json({ error: 'expired account' }, { status: 401 }) : Response.json(connection))
  vi.stubGlobal('fetch', fetcher); selectConnection(id)
  await act(async () => root.render(<ContextView />)); expect(host.textContent).toBe('alice')
  revoked = true; await act(async () => selectConnection(id))
  expect(fetcher).toHaveBeenCalledTimes(2); expect(host.textContent).toBe('expired account')
})
it('uses the native three-click captcha and sends login only to the local connection API', async () => {
  const fetcher = vi.fn(async (path: string, _init?: RequestInit) => {
    if (path === CONNECTIONS) return Response.json({ connections: [] })
    if (path.endsWith('/challenge')) return Response.json({ id: 'challenge', image: 'png', prompt: '依次点击 1、2、3', expiresIn: 180 })
    if (path.endsWith('/login') || path === `${CONNECTIONS}/${id}`) return Response.json(connection)
    if (path.includes('/api/projects/directory')) return Response.json({ projects: [], hasMore: false })
    if (path.endsWith('/bindings')) return Response.json({ bindings: [] })
    if (path.endsWith('/runner')) return Response.json({ connectionId: id, enabled: false, ready: false, active: 0, error: '' })
    if (path === '/lumo/api/acp/engines') return Response.json({ engines: [] })
    throw Error(path)
  })
  vi.stubGlobal('fetch', fetcher)
  await act(async () => root.render(<ConnectedServerPanel servers={[{ name: 'Team', origin: connection.origin }]} />))
  await act(async () => { const field = host.querySelector<HTMLSelectElement>('[aria-label="登录服务器"]')!; field.value = connection.origin; field.dispatchEvent(new Event('change', { bubbles: true })) })
  await input('服务器账号', 'alice'); await input('服务器密码', 'secret')
  await click('获取验证'); await click('验证码第 4 格'); await click('验证码第 1 格'); await click('验证码第 9 格')
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  const request = fetcher.mock.calls.find(([path]) => path.endsWith('/login'))!
  expect(JSON.parse(String(request[1]!.body))).toMatchObject({ challengeId: 'challenge', username: 'alice', password: 'secret', captcha: '308' })
  expect(new Headers(request[1]!.headers).get('x-lumo-connection-request')).toBe('1')
  expect(fetcher.mock.calls.every(([path]) => path.startsWith('/lumo/api/'))).toBe(true)
  expect(host.querySelector<HTMLInputElement>('[aria-label="服务器密码"]')!.value).toBe('')
})
it('requires an enabled project binding before explicitly enabling the local runner', async () => {
  let enabled = false
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === CONNECTIONS) return Response.json({ connections: [connection] })
    if (path === `${CONNECTIONS}/${id}`) return Response.json(connection)
    if (path.includes('/api/projects/directory')) return Response.json({ projects: [], hasMore: false })
    if (path.endsWith('/bindings')) return Response.json({ bindings: [{ id: 'binding', projectId: 'project', projectName: 'Project', workspaceRoot: '/repo', repository: 'team/repo', revision: '1234567890', engineId: 'codex', enabled: true }] })
    if (path.endsWith('/runner')) { if (init?.method === 'POST') enabled = JSON.parse(String(init.body)).enabled; return Response.json({ connectionId: id, enabled, ready: enabled, active: 0, error: '' }) }
    if (path === '/lumo/api/acp/engines') return Response.json({ engines: [{ id: 'codex', title: 'Codex', available: true }] })
    throw Error(path)
  })
  vi.stubGlobal('fetch', fetcher); selectConnection(id)
  await act(async () => root.render(<ConnectedServerPanel servers={[]} />))
  expect(enabled).toBe(false); expect(button('允许服务器使用本机开发工具').getAttribute('aria-checked')).toBe('false')
  await click('允许服务器使用本机开发工具')
  expect(enabled).toBe(true); expect(button('允许服务器使用本机开发工具').getAttribute('aria-checked')).toBe('true')
  expect(host.textContent).toContain('已就绪')
})
it('only constructs a same-origin collaboration URL for a valid server and BFF path', () => {
  expect(connectedApiPath(id, '/lumo/api/projects?limit=20')).toBe(`${CONNECTIONS}/${id}/api/projects?limit=20`)
  expect(() => connectedApiPath(id, 'https://external.example/api')).toThrow()
  expect(() => connectedApiPath(id, '/lumo/api/../auth')).toThrow()
  expect(() => connectedApiPath('invalid', '/lumo/api/projects')).toThrow()
})

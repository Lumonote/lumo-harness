// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ConnectedServerPanel } from '../src/client/connected-server-panel.tsx'
import { CONNECTIONS, selectConnection, selectedConnection } from '../src/client/connected-context.ts'

let host: HTMLDivElement, root: Root
const connection = { id: 'a'.repeat(64), name: 'Team', origin: 'https://team.example', authenticated: true, account: { realm: 'team', userId: 'alice', roles: ['member'], username: 'alice', displayName: 'Alice' } }
beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(async () => { await act(async () => root.unmount()); host.remove(); sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const button = (name: string) => [...host.querySelectorAll('button')].find(value => (value.getAttribute('aria-label') ?? value.textContent) === name)!
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

it('clears the selected account after local logout even when remote session revocation fails', async () => {
  let loggedOut = false
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === CONNECTIONS) return reply({ connections: [{ ...connection, authenticated: !loggedOut }] })
    if (path.endsWith('/logout')) { loggedOut = true; return reply({ error: '已断开本机连接；服务器退出尚未确认' }, 503) }
    if (path === `${CONNECTIONS}/${connection.id}`) return reply(connection)
    if (path.endsWith('/bindings')) return reply({ bindings: [] })
    if (path.endsWith('/runner')) return reply({ connectionId: connection.id, enabled: false, ready: false, active: 0, error: '' })
    if (path.includes('/projects/directory?')) return reply({ projects: [], hasMore: false })
    if (path === '/lumo/api/acp/engines') return reply({ engines: [] })
    throw Error(`unexpected ${path}`)
  }))
  selectConnection(connection.id)
  await act(async () => root.render(<ConnectedServerPanel servers={[{ name: connection.name, origin: connection.origin }]} />))
  expect(host.querySelector('.lumo-connected-bindings')).not.toBeNull()
  await act(async () => button('退出').click())
  expect(selectedConnection()).toBe('')
  expect(host.querySelector('.lumo-connected-bindings')).toBeNull()
  expect(host.textContent).toContain('服务器退出尚未确认')
  expect(host.textContent).toContain('登录已失效')
})

it('preserves the explicitly bound model, skills and project file context when editing a binding', async () => {
  const binding = { id: 'b'.repeat(64), projectId: 'project', projectName: 'Project', workspaceRoot: '/tmp/project', repository: 'team/project', revision: 'a'.repeat(40), engineId: 'codex', modelId: 'model-a', skills: ['review'], files: ['src/main.ts'], enabled: true }
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === CONNECTIONS) return reply({ connections: [connection] })
    if (path === `${CONNECTIONS}/${connection.id}`) return reply(connection)
    if (path.endsWith('/bindings')) return reply(init?.method === 'POST' ? { ...binding, ...JSON.parse(String(init.body)) } : { bindings: [binding] })
    if (path.endsWith('/runner')) return reply({ connectionId: connection.id, enabled: false, ready: false, active: 0, error: '' })
    if (path.includes('/projects/directory?')) return reply({ projects: [{ id: 'project', name: 'Project', status: 'active', yourRole: 'editor' }], hasMore: false })
    if (path === '/lumo/api/acp/engines') return reply({ engines: [{ id: 'codex', available: true }] })
    if (path.startsWith('/lumo/api/projects/local')) return reply({ projects: [] })
    throw Error(`unexpected ${path}`)
  })
  vi.stubGlobal('fetch', fetch); selectConnection(connection.id)
  await act(async () => root.render(<ConnectedServerPanel servers={[{ name: connection.name, origin: connection.origin }]} />))
  await act(async () => button('编辑绑定 Project').click())
  expect(host.querySelector<HTMLInputElement>('[aria-label="绑定开发模型"]')?.value).toBe('model-a')
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="绑定项目 Skill"]')?.value).toBe('review')
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="绑定项目文件引用"]')?.value).toBe('src/main.ts')
  await act(async () => host.querySelector('.lumo-connected-bindings form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  const post = fetch.mock.calls.find(([path, init]) => path.endsWith('/bindings') && init?.method === 'POST')!
  expect(JSON.parse(String(post[1]!.body))).toMatchObject({ projectId: 'project', engineId: 'codex', modelId: 'model-a', skills: ['review'], files: ['src/main.ts'], enabled: true })
})

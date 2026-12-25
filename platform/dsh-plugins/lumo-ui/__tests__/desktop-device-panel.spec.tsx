// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { DesktopDevicePanel, type DeviceSnapshot } from '../src/client/desktop-device-panel.tsx'
import { loadSharedServerBook } from '../src/client/shared-server-book.ts'
import { SERVER_BOOK_KEY } from '../src/client/server-book.ts'

let host: HTMLDivElement, root: Root
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(async () => { await act(async () => root.unmount()); host.remove(); localStorage.clear(); vi.unstubAllGlobals() })
const snapshot: DeviceSnapshot = { available: true, config: { gateway: 'https://device.example.com', realm: 'team', node_id: 'laptop', trust_file: '/trusted/publishers.json', server_ca: '', task_runner_socket: '', allowed_digests: [], client_version: '0.1.0' }, status: { state: 'connecting', connected: false, paused: false, process_running: true, certificate_expires: '2026-11-29T00:00:00Z', certificate_valid: true } }
it('does not treat a running process as a connected device and sends pause through the local API', async () => {
  const fetcher = vi.fn(async (path: string) => Response.json(path.endsWith('/pause') ? { ...snapshot, status: { ...snapshot.status, desired_paused: true } } : snapshot))
  vi.stubGlobal('fetch', fetcher)
  await act(async () => root.render(<DesktopDevicePanel servers={[]} />))
  expect(host.textContent).toContain('正在连接设备网关'); expect(host.textContent).not.toContain('设备通道已连接')
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '暂停接单')!.click())
  expect(fetcher).toHaveBeenCalledWith('/lumo/api/environment/device/pause', expect.objectContaining({ method: 'POST' }))
  expect(host.textContent).toContain('正在暂停接单')
})
it('migrates browser addresses through an atomic merge and clears legacy data only after success', async () => {
  localStorage.setItem(SERVER_BOOK_KEY, JSON.stringify([{ name: 'Old', origin: 'https://old.example.com' }]))
  let fail = true
  const fetcher = vi.fn(async (_: string, init: RequestInit) => init.method === 'POST' && fail ? Response.json({ error: 'disk full' }, { status: 400 }) : Response.json({ servers: [{ name: 'Old', origin: 'https://old.example.com' }] }))
  vi.stubGlobal('fetch', fetcher)
  await expect(loadSharedServerBook(true)).rejects.toThrow('disk full')
  expect(localStorage.getItem(SERVER_BOOK_KEY)).not.toBeNull()
  fail = false
  expect((await loadSharedServerBook(true)).native).toBe(true)
  expect(localStorage.getItem(SERVER_BOOK_KEY)).toBeNull()
})
it('selects a managed server account for activation and drops it when the Realm no longer matches', async () => {
  const id = 'a'.repeat(64)
  const available: DeviceSnapshot = { ...snapshot, config: null, runners: [{ connection_id: id, realm: 'team', user_id: 'alice', origin: 'https://team.example', ready: true, active: 0 }] }
  const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => Response.json(available)); vi.stubGlobal('fetch', fetcher)
  await act(async () => root.render(<DesktopDevicePanel servers={[]} />))
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="激活本机设备"]')!.click())
  expect(host.querySelector<HTMLSelectElement>('[aria-label="设备执行账号"]')!.value).toBe(id)
  expect(host.querySelector<HTMLInputElement>('[aria-label="设备 Realm"]')!.value).toBe('team')
  await act(async () => host.querySelector('.lumo-device-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  const post = fetcher.mock.calls.find(([path]) => path.endsWith('/activate'))!
  expect(JSON.parse(String(post[1]!.body)).config).toMatchObject({ connection_id: id, realm: 'team', task_runner_socket: '' })
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="激活本机设备"]')!.click())
  await act(async () => { const field = host.querySelector<HTMLInputElement>('[aria-label="设备 Realm"]')!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'other'); field.dispatchEvent(new Event('input', { bubbles: true })) })
  expect(host.querySelector<HTMLSelectElement>('[aria-label="设备执行账号"]')!.value).toBe('')
  expect(host.querySelector<HTMLButtonElement>('.lumo-device-form button[type="submit"]')!.disabled).toBe(true)
})
it('does not present a connected device channel as an available execution runner', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...snapshot, status: { ...snapshot.status, connected: true, runner_ready: false, runner_source: 'managed', runner_error: '运行器账号已退出' } })))
  await act(async () => root.render(<DesktopDevicePanel servers={[]} />))
  expect(host.textContent).toContain('设备通道已连接')
  expect(host.textContent).toContain('本机运行器未就绪，暂不能执行任务')
  expect(host.textContent).toContain('运行器账号已退出')
})

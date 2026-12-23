// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { RuntimeDiagnosticsPanel } from '../src/client/runtime-diagnostics-panel.tsx'
import { managementEntries } from '../src/client/management-catalog.ts'
import { MarketSurface } from '../src/client/market-surface.tsx'
import { downloadFile } from '../src/client/download-file.ts'

vi.mock('../src/client/download-file.ts', () => ({ downloadFile: vi.fn() }))

const snapshot = {
  schema: 1, mode: 'cluster', sampledAt: '2026-12-01T00:00:00.000Z', clusterReady: false,
  services: { governance: 'failed', connector: 'ok', secret: 'private' },
  agents: { state: 'forbidden', secret: 'private' }, tasks: { state: 'ok', sampled: 2, failed: 1, queued: 1, secret: 'private',
    recentIssues: [{ state: 'FAILED', updatedAt: '2026-12-01T00:00:00Z', title: 'private' }, { state: 'private' }] },
  process: { node: '24.22.3', url: 'private', rssBytes: 'private' }, platformVersion: '1.2.3',
  dshVersion: '0.3.0-rc.4', targetVersion: '0.3.0-rc.3', targetSha: 'private', token: 'private',
}
let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals(); vi.clearAllMocks()
})
const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent === label)!
const click = async (label: string) => act(async () => { button(label).click() })

it('limits the menu to platform admins on servers even when the cluster is degraded', () => {
  for (const [local, platformAdmin, expected] of [[false, false, false], [true, true, false], [false, true, true]] as const) {
    const entries = managementEntries({ local, organization: true, clusterReady: false, platformAdmin })
    expect(entries.some(entry => entry.id === 'diagnostics')).toBe(expected)
  }
})

it('loads on demand, renders partial results, downloads only the safe projection and links to tasks', async () => {
  const fetch = vi.fn(async (path: string) => {
    if (path === '/lumo/api/overview') return Response.json({ deployment: { mode: 'cluster', clusterReady: false } })
    if (path === '/auth/account') return Response.json({ roles: ['platform_admin'] })
    if (path === '/lumo/api/ops/diagnostics') return Response.json(snapshot)
    return Response.json({})
  })
  vi.stubGlobal('fetch', fetch)
  await act(async () => root.render(<MarketSurface onClose={vi.fn()} renderOperations={area => area} renderSurface={vi.fn()} />))
  expect(fetch.mock.calls.some(([path]) => path.includes('diagnostics'))).toBe(false)
  await click('运行诊断')
  expect(container.textContent).toContain('探测失败')
  expect(container.textContent).toContain('无读取权限')
  expect(container.textContent).toContain('会话包版本不一致')
  expect(container.textContent).toContain('最近异常委派（1）')
  expect(container.textContent).not.toContain('private')
  await click('下载脱敏报告')
  const [blob, filename] = vi.mocked(downloadFile).mock.calls[0]!
  expect(filename).toBe('lumo-diagnostics-2026-12-01.json')
  const content = typeof blob.text === 'function' ? await blob.text() : await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result)); reader.onerror = reject
    reader.readAsText(blob)
  })
  expect(content).not.toMatch(/private|secret|token|url/)
  expect(JSON.parse(content)).toMatchObject({ tasks: { queued: 1, failed: 1 }, process: { rssBytes: null }, targetSha: null })
  await click('查看任务')
  expect(container.textContent).toContain('delivery')
})

it('clears stale data on access loss, hides raw errors, retries, and cancels on unmount', async () => {
  const request = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValueOnce(Error('private'))
    .mockResolvedValueOnce({ schema: 0 }).mockImplementation(() => new Promise(() => {}))
  await act(async () => root.render(<RuntimeDiagnosticsPanel request={request} onTasks={vi.fn()} />))
  expect(button('下载脱敏报告').disabled).toBe(false)
  for (let i = 0; i < 2; i++) {
    await click('重新检测')
    expect(button('下载脱敏报告').disabled).toBe(true)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('无法读取运行诊断')
    expect(container.textContent).not.toMatch(/private|会话包版本/)
  }
  await click('重新检测')
  const signal = request.mock.lastCall![1].signal as AbortSignal
  expect(signal.aborted).toBe(false)
  await act(async () => root.render(null))
  expect(signal.aborted).toBe(true)
})

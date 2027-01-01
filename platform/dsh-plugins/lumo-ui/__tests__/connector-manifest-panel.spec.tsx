// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ConnectorManifestPanel } from '../src/client/connector-manifest-panel.tsx'
import { ConnectorsSurface } from '../src/client/connectors-surface.tsx'
import { emptyOverview } from '../src/client/management-data.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const path = '/lumo/api/connectors/orders'
const receipt = { id: 'orders', realm: 'sales', version: 1, enabled: false }
const manifest = { ...receipt, name: 'Order API', baseUrl: 'https://orders.example.test', operations: {} }
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = (name: string) => fireEvent.click(button(name))
const input = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })

it('validates without persisting, stores a disabled draft and activates only the reviewed gateway version', async () => {
  const request = vi.fn().mockResolvedValueOnce({ id: 'orders', valid: true }).mockResolvedValueOnce(receipt)
    .mockResolvedValueOnce(manifest).mockResolvedValueOnce(null)
  const refresh = vi.fn().mockResolvedValue(undefined)
  render(<ConnectorManifestPanel request={request} refresh={refresh} />)
  input('连接器 ID', 'orders')
  input('能力清单', JSON.stringify({ name: 'Order API', enabled: true, version: 98 }))
  click('校验清单')
  await screen.findByText(/清单校验通过/)
  const body = { id: 'orders', name: 'Order API', enabled: false, version: 0 }
  expect(request.mock.calls[0]![0]).toBe(path + '/validate')
  expect(request.mock.calls[0]![1].method).toBe('POST')
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual(body)
  expect(refresh).not.toHaveBeenCalled()
  click('保存停用草稿')
  await screen.findByText(/已保存停用草稿/)
  expect(request.mock.calls[1]![0]).toBe(path + '/draft')
  expect(request.mock.calls[1]![1].method).toBe('PUT')
  expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual(body)
  expect(request.mock.calls[2]![0]).toBe(path + '/manifest')
  expect((screen.getByLabelText('能力清单') as HTMLTextAreaElement).value).toContain(manifest.baseUrl)
  expect(button('确认启用 v1').disabled).toBe(true)
  expect(request).toHaveBeenCalledTimes(3)
  fireEvent.click(screen.getByRole('checkbox', { name: /sales.*orders.*v1/ }))
  click('确认启用 v1')
  await screen.findByText('已启用「orders」v1。')
  expect(request).toHaveBeenLastCalledWith(path + '/enable-reviewed', { method: 'POST', body: '{"expectedVersion":1}' })
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('checkbox')).toBeNull()
})

it('requires explicit confirmation when replacing a live manifest and preserves the fetched version even if edited', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  const request = vi.fn().mockResolvedValueOnce({ ...manifest, enabled: true, version: 7 })
    .mockResolvedValueOnce({ ...receipt, version: 8 }).mockResolvedValueOnce({ ...manifest, version: 8 })
  render(<ConnectorManifestPanel request={request} refresh={vi.fn()} />)
  input('连接器 ID', 'orders')
  click('读取配置')
  await screen.findByDisplayValue(/"version": 7/)
  expect(screen.queryByRole('checkbox')).toBeNull()
  input('能力清单', JSON.stringify({ ...manifest, version: 52, name: 'revision', enabled: true }))
  click('保存停用草稿')
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/orders.*v7.*停用/))
  expect(request).toHaveBeenCalledTimes(1)
  click('保存停用草稿')
  await screen.findByRole('checkbox', { name: /v8/ })
  expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({ ...manifest, version: 7, name: 'revision' })
})

it('clears review on edit, ID change or stale approval, requiring a fresh server read', async () => {
  const request = vi.fn().mockResolvedValueOnce(manifest).mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
  render(<ConnectorManifestPanel request={request} refresh={vi.fn()} />)
  input('连接器 ID', 'orders')
  click('读取配置')
  fireEvent.click(await screen.findByRole('checkbox'))
  input('能力清单', '{}')
  expect(screen.queryByRole('checkbox')).toBeNull()
  input('能力清单', JSON.stringify(manifest, null, 2))
  expect(button('确认启用 v1').disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  click('确认启用 v1')
  await screen.findByRole('alert')
  expect(button('保存停用草稿').disabled).toBe(true)
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
  input('连接器 ID', 'sales')
  expect(screen.queryByText('确认启用 v1')).toBeNull()
})

it('blocks review when read-back differs from the saved version or the requested connector', async () => {
  const request = vi.fn().mockResolvedValueOnce(receipt).mockResolvedValueOnce({ ...manifest, version: 2 })
  render(<ConnectorManifestPanel request={request} refresh={vi.fn()} />)
  input('连接器 ID', 'orders')
  input('能力清单', '{"name":"Orders"}')
  click('保存停用草稿')
  await screen.findByRole('alert')
  expect(button('保存停用草稿').disabled).toBe(true)
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps standalone review read-only and never sends a mutation without confirmation', async () => {
  const request = vi.fn().mockResolvedValueOnce(manifest)
  render(<ConnectorManifestPanel request={request} refresh={vi.fn()} reviewOnly />)
  input('连接器 ID', 'orders')
  click('读取配置')
  await screen.findByRole('checkbox')
  expect((screen.getByLabelText('能力清单') as HTMLTextAreaElement).readOnly).toBe(true)
  expect(screen.queryByText('保存停用草稿')).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
})

function mockDirectory(capabilities: object) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/lumo/api/overview') return Response.json({ ...emptyOverview, generatedAt: 'now',
      deployment: { ...emptyOverview.deployment, mode: 'cluster', clusterReady: true } })
    if (url === '/lumo/api/connectors/capabilities') return Response.json(capabilities)
    if (url === '/lumo/api/connectors?includeDisabled=true') return Response.json({ connectors: [{ ...receipt, name: '订单', operations: [] }] })
    if (url === path + '/manifest' && !init?.method) return Response.json(manifest)
    if (url === '/lumo/api/connector-approvals') return Response.json({ approvals: [] })
    return Response.json({}, { status: 403 })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

it('opens the selected disabled connector for inspection without enabling it', async () => {
  const fetch = mockDirectory({ manage: true, draftRegistration: true })
  render(<ConnectorsSurface onClose={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: '审核清单' }))
  await screen.findByRole('checkbox', { name: /sales.*orders.*v1/ })
  expect(button('确认启用 v1').disabled).toBe(true)
  expect(fetch.mock.calls.some(([url]) => url.includes('/enable'))).toBe(false)
})

it('does not expose draft writes or unversioned activation on a legacy gateway', async () => {
  const fetch = mockDirectory({ manage: true })
  render(<ConnectorsSurface onClose={vi.fn()} />)
  await waitFor(() => expect(screen.getByText(/当前网关尚未支持停用草稿/)).toBeTruthy())
  expect(screen.queryByText('保存停用草稿')).toBeNull()
  expect(screen.queryByText('恢复连接器')).toBeNull()
  expect(fetch.mock.calls.some(([url]) => url.includes('/enable'))).toBe(false)
})

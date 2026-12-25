// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { EngineModelPicker } from '../src/client/engine-model-picker.tsx'
import { scopeKey } from '../src/client/acp-session-state.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const identity = { realm: 'r', userId: 'u' }
const models = { source: 'legacy', currentModelId: 'fast', availableModels: [{ id: 'fast', name: 'Fast' }, { id: 'large', name: 'Thorough' }] }
const props = { engineId: 'codex', identity: scopeKey(identity), available: true, cwd: '/workspace', setCwd: vi.fn(), setModelId: vi.fn() }

it('offers an actionable model control before discovery and enables the returned choices', async () => {
  const request = vi.fn(async () => Response.json({ identity, models })), choose = vi.fn()
  vi.stubGlobal('fetch', request)
  const view=render(<EngineModelPicker {...props} setModelId={choose} />)
  const trigger = screen.getByRole('button', { name: '选择模型' }) as HTMLButtonElement
  expect(trigger.disabled).toBe(false)
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(trigger)
  const select = await screen.findByRole('combobox', { name: '模型' }) as HTMLSelectElement
  expect(select.disabled).toBe(false)
  expect(select.options.length).toBe(3)
  fireEvent.change(select, { target: { value: 'large' } })
  expect(choose).toHaveBeenCalledWith('large')
  view.rerender(<EngineModelPicker {...props} modelId="large" setModelId={choose} />)
  expect(select.title).toBe('Thorough · large')
  fireEvent.click(screen.getByRole('button',{name:'跟随工具当前模型'}))
  expect(choose).toHaveBeenLastCalledWith('')
  expect(request.mock.calls[0]).toMatchObject(['/lumo/api/acp/engines/codex/models', { method: 'POST', body: JSON.stringify({ cwd: '/workspace' }) }])
})

it('explains the workspace prerequisite when the model control is clicked', () => {
  const request = vi.fn(); vi.stubGlobal('fetch', request)
  render(<EngineModelPicker {...props} cwd="" />)
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  expect(screen.getByRole('alert').textContent).toContain('请先选择项目文件夹')
  expect(request).not.toHaveBeenCalled()
})

it('keeps discovery failures actionable so the user can retry', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ error: '请先登录 Codex' }, { status: 422 })).mockResolvedValueOnce(Response.json({ identity, models })))
  render(<EngineModelPicker {...props} />)
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  expect((await screen.findByRole('alert')).textContent).toContain('请先登录 Codex')
  fireEvent.click(screen.getByRole('button', { name: '重新读取模型' }))
  await waitFor(() => expect((screen.getByRole('combobox', { name: '模型' }) as HTMLSelectElement).disabled).toBe(false))
})

it('shows the default returned by TRAE without pinning a model', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ identity, models })))
  render(<EngineModelPicker {...props} engineId="trae" />)
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  const select = await screen.findByRole('combobox', { name: '模型' }) as HTMLSelectElement
  expect(select.selectedOptions[0]?.textContent).toBe('会话默认 · fast')
  expect(select.value).toBe('')
})

it('disables an existing catalog while it is being refreshed', async () => {
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ identity, models })).mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve })))
  render(<EngineModelPicker {...props} />)
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  const select = await screen.findByRole('combobox', { name: '模型' }) as HTMLSelectElement
  fireEvent.click(screen.getByRole('button', { name: '重新读取模型' }))
  expect(select.disabled).toBe(true)
  await act(async () => { finish(Response.json({ identity, models })) })
  expect(select.disabled).toBe(false)
})

it.each([
  { engineId: 'qoder' }, { cwd: '/other-workspace' }, { identity: 'another-user' },
])('ignores late discovery after the tool, project or identity changes: %j', async change => {
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve })))
  const view = render(<EngineModelPicker {...props} />)
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  view.rerender(<EngineModelPicker {...props} {...change} />)
  await act(async () => { finish(Response.json({ identity, models })) })
  expect(screen.queryByRole('combobox', { name: '模型' })).toBeNull()
  expect((screen.getByRole('button', { name: '选择模型' }) as HTMLButtonElement).disabled).toBe(false)
})

it.each([
  { engineId: 'claude-code' }, { cwd: '/other-workspace' }, { identity: scopeKey({ realm: 'r', userId: 'other' }) },
])('automatically reloads a completed catalog when its scope changes: %j', async change => {
  const nextIdentity = change.identity ? { realm: 'r', userId: 'other' } : identity
  const request = vi.fn().mockResolvedValueOnce(Response.json({ identity, models })).mockResolvedValueOnce(Response.json({ identity: nextIdentity, models }))
  vi.stubGlobal('fetch', request)
  const view = render(<EngineModelPicker {...props} autoLoad />)
  await screen.findByRole('combobox', { name: '模型' })
  view.rerender(<EngineModelPicker {...props} {...change} autoLoad />)
  await screen.findByRole('combobox', { name: '模型' })
  expect(request).toHaveBeenCalledTimes(2)
})

it('does not automatically repeat failed discovery on the same scope', async () => {
  const request = vi.fn().mockRejectedValue(new Error('暂时无法连接'))
  vi.stubGlobal('fetch', request)
  const view = render(<EngineModelPicker {...props} autoLoad />)
  await screen.findByRole('alert')
  view.rerender(<EngineModelPicker {...props} autoLoad />)
  await act(async () => {})
  expect(request).toHaveBeenCalledTimes(1)
  expect((screen.getByRole('button', { name: '选择模型' }) as HTMLButtonElement).disabled).toBe(false)
})

it('shows the confirmed WorkBuddy default without pinning it and reads the latest desktop preference on refresh', async () => {
  const config = { modelId: 'fast', field: 'cb-newtask:model', path: '/profile' }
  const choose = vi.fn()
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ identity, models, configModel: config }))
    .mockResolvedValueOnce(Response.json({ identity, models: { ...models, currentModelId: 'large' }, configModel: { ...config, modelId: 'large' } })))
  render(<EngineModelPicker {...props} engineId="workbuddy" configModel={config} setModelId={choose} />)
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  const select = await screen.findByRole('combobox', { name: '模型' }) as HTMLSelectElement
  expect(select.selectedOptions[0]?.textContent).toBe('跟随 WorkBuddy · fast')
  fireEvent.click(screen.getByRole('button', { name: '重新读取模型' }))
  await screen.findByRole('option', { name: '跟随 WorkBuddy · large' })
  expect(select.value).toBe('')
  expect(choose).not.toHaveBeenCalled()
  expect(screen.getByText('large', { selector: 'code' })).toBeTruthy()
})

it('distinguishes the WorkBuddy desktop preference from the actual fallback when unavailable', async () => {
  const configModel = { modelId: 'desktop-only', field: 'cb-newtask:model', path: '/profile' }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ identity, models, configModel })))
  render(<EngineModelPicker {...props} engineId="workbuddy" configModel={configModel} />)
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  const select = await screen.findByRole('combobox', { name: '模型' }) as HTMLSelectElement
  expect(select.selectedOptions[0]?.textContent).toBe('会话默认 · fast')
  expect(Array.from(select.options, item => item.value)).toEqual(['', 'fast', 'large'])
  expect(screen.getByText(/当前连接未采用该选择/)).toBeTruthy()
})

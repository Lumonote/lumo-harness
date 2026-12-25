// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RoomEngineSettings } from '../src/client/room-engine-settings.tsx'
import { AcpEngineSelect } from '../src/client/acp-session-panel.tsx'
import { scopeKey } from '../src/client/acp-session-state.ts'
const identity = { realm: 'r', userId: 'u' }
const engines = [
  { id: 'claude-code', label: 'Claude Code', protocol: 'acp', available: true },
  { id: 'codex', label: 'Codex', protocol: 'codex-app-server', available: true },
  { id: 'kiro', label: 'Kiro', protocol: 'acp', available: false },
  { id: 'zcode', label: 'ZCode', protocol: 'acp', available: false },
]
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
it('opens the current member model catalog without mixing the tool catalog into it', async () => {
  const fetch = vi.fn(async () => Response.json({ identity, models: { source: 'legacy', currentModelId: 'my-model', availableModels: [{ id: 'my-model', name: '我的模型' }, { id: 'other-model', name: '我的另一模型' }] } }))
  vi.stubGlobal('fetch', fetch)
  const save = vi.fn(async () => true)
  const view = render(<RoomEngineSettings role={{ id: 'worker', name: '成员', engineId: 'claude-code', modelId: 'my-model', instruction: 'Work' }} identity={scopeKey(identity)} cwd="/workspace" engines={engines} disabled={false} save={save} />)
  const details = view.container.querySelector('details')!
  await act(async () => { details.open = true; fireEvent(details, new Event('toggle')) })
  const models = await screen.findByRole('combobox', { name: '成员 新模型' })
  expect(within(models).getAllByRole('option').map(o => o.textContent)).toEqual(['使用工具默认模型', '我的模型 · my-model', '我的另一模型 · other-model'])
  expect(fetch.mock.calls[0]![0]).toBe('/lumo/api/acp/engines/claude-code/models')
  expect(view.container.textContent).not.toMatch(/Kiro|ZCode/u)
  expect(screen.getByRole('combobox', { name: '成员 执行工具' }).closest('details')!.open).toBe(false)
  fireEvent.change(models, { target: { value: 'other-model' } })
  fireEvent.click(screen.getByRole('button', { name: '保存模型' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith({ roleId: 'worker', engineId: 'claude-code', modelId: 'other-model' }))
})
it('lists only detected tools separately from models in standalone session setup', () => {
  render(<AcpEngineSelect engines={engines} value="claude-code" onChange={vi.fn()} />)
  expect(screen.getAllByRole('option').map(o => (o as HTMLOptionElement).value)).toEqual(['claude-code', 'codex'])
  expect(screen.getByText('执行工具')).toBeTruthy()
})

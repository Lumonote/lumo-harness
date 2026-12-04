// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoleResponsibilitiesEditor } from '../src/client/role-responsibilities.tsx'
import { RoleLibraryControls } from '../src/client/role-library-controls.tsx'
import { RoleSkillEditor } from '../src/client/role-skill-editor.tsx'
import { RoomEngineSettings } from '../src/client/room-engine-settings.tsx'
import { scopeKey } from '../src/client/acp-session-state.ts'

const identity = { realm: 'local', userId: 'owner' }, key = scopeKey(identity)
const role = { id: 'worker', name: '分析专家', instruction: '自定义专家定义', capabilities: ['数据分析'], skills: ['research'], engineId: 'codex', modelId: 'old' }
const engines = [{ id: 'codex', label: 'Codex', protocol: 'acp', available: true }, { id: 'claude-code', label: 'Claude Code', protocol: 'acp', available: true }]
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); localStorage.clear() })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
describe('role library, expert definitions and tool switching', () => {
  it('applies a complete editable expert definition and retains referenced Skills', () => {
    const change = vi.fn()
    render(<RoleResponsibilitiesEditor label="专家" value={role} onChange={change} />)
    fireEvent.change(screen.getByLabelText('专家 职责模板'), { target: { value: 'frontend' } })
    expect((screen.getByLabelText('专家 职责') as HTMLTextAreaElement).value).toBe(role.instruction)
    fireEvent.click(screen.getByRole('button', { name: '专家 应用完整专家定义' }))
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ instruction: expect.stringContaining('交付与验收'), skills: ['research'], capabilities: ['frontend', 'testing'] }))
    fireEvent.change(screen.getByLabelText('专家 职责'), { target: { value: '编辑后的完整专家定义' } })
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ instruction: '编辑后的完整专家定义', skills: ['research'] }))
  })
  it('saves a shared role and explicitly reuses or updates a saved definition', async () => {
    const agent = { ...role, ...identity, id: 'saved', visibility: 'personal' }, apply = vi.fn()
    const request = vi.fn(async (_path: string, init?: RequestInit) => Response.json(init?.method === 'POST'
      ? { agent: { ...JSON.parse(init.body as string), ...identity }, identity } : { agents: [agent], identity }))
    vi.stubGlobal('fetch', request)
    const view = render(<RoleLibraryControls identity={key} label="专家" value={role} engineId={role.engineId} modelId={role.modelId} name={role.name} disabled={false} onApply={apply} />)
    const details = view.container.querySelector('details')!; details.open = true; fireEvent(details, new Event('toggle'))
    await screen.findByRole('option', { name: '分析专家 · 个人' })
    fireEvent.change(screen.getByLabelText('专家 角色库'), { target: { value: 'saved' } })
    expect(apply).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '复用选中角色' }))
    expect(apply).toHaveBeenCalledWith({ instruction: role.instruction, capabilities: role.capabilities, skills: ['research'] })
    fireEvent.change(screen.getByLabelText('专家 保存范围'), { target: { value: 'shared' } })
    fireEvent.change(screen.getByLabelText('专家 角色库名称'), { target: { value: '通用分析专家' } })
    fireEvent.click(screen.getByRole('button', { name: '更新选中角色' }))
    await screen.findByText('角色库定义已更新')
    const body = JSON.parse(request.mock.calls.find(([, init]) => init?.method === 'POST')![1]!.body as string)
    expect(body).toMatchObject({ ...role, id: 'saved', name: '通用分析专家', visibility: 'shared' })
  })
  it('keeps edits after a save failure and rejects mismatched identities when loading the library', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: '磁盘不可用' }, { status: 500 })))
    const view = render(<RoleLibraryControls identity={key} label="专家" value={role} engineId="codex" name={role.name} disabled={false} onApply={vi.fn()} />)
    const details = view.container.querySelector('details')!; details.open = true; fireEvent(details, new Event('toggle'))
    await screen.findByRole('alert')
    fireEvent.change(screen.getByLabelText('专家 角色库名称'), { target: { value: '保留名称' } })
    fireEvent.click(screen.getByRole('button', { name: '保存为新角色' }))
    await waitFor(() => expect((screen.getByLabelText('专家 角色库名称') as HTMLInputElement).disabled).toBe(false))
    expect((screen.getByLabelText('专家 角色库名称') as HTMLInputElement).value).toBe('保留名称')
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ agents: [], identity: { ...identity, userId: 'other' } })))
    fireEvent.click(screen.getByRole('button', { name: '刷新角色库' }))
    await screen.findByText('身份已变化，请刷新角色配置')
  })
  it('adds Skill references without submitting an enclosing form and enforces reference validation', () => {
    const change = vi.fn(), submit = vi.fn()
    render(<form onSubmit={submit}><RoleSkillEditor label="专家" value={['research']} disabled={false} onChange={change} /></form>)
    const input = screen.getByLabelText('专家 Skill 标识')
    fireEvent.change(input, { target: { value: '../private' } }); fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('alert').textContent).toContain('Skill 标识')
    expect(change).not.toHaveBeenCalled(); expect(submit).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'frontend-design' } }); fireEvent.keyDown(input, { key: 'Enter' })
    expect(change).toHaveBeenLastCalledWith(['research', 'frontend-design'])
    fireEvent.click(screen.getByRole('button', { name: '专家 移除 Skill research' }))
    expect(change).toHaveBeenLastCalledWith([])
  })
  it('clears the old model on a tool change and saves a model returned by the new tool', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ identity, models: { currentModelId: 'fast', availableModels: [{ id: 'fast', name: '快速模型' }, { id: 'expert', name: '专家模型' }] } })))
    const save = vi.fn(async () => true)
    const view = render(<RoomEngineSettings role={role} identity={key} cwd="/workspace" engines={engines} disabled={false} save={save} />)
    const details = view.container.querySelector('details')!
    await act(async () => { details.open = true; fireEvent(details, new Event('toggle')) })
    view.container.querySelector('details details')!.open = true
    fireEvent.change(screen.getByLabelText('分析专家 执行工具'), { target: { value: 'claude-code' } })
    await screen.findByRole('option', { name: '专家模型 · expert' })
    fireEvent.change(screen.getByLabelText('分析专家 新模型'), { target: { value: 'expert' } })
    fireEvent.click(screen.getByRole('button', { name: '保存工具与模型' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith({ roleId: 'worker', engineId: 'claude-code', modelId: 'expert' }))
  })
})

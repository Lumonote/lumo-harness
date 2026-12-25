// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FlowDraftEditor } from '../src/client/flow-draft-editor.tsx'
afterEach(cleanup)
const initial = { nodes: [{ id: 'read', operator: 'identity', config: { preserved: true } }], edges: [], custom: { preserved: true } }
function Harness({ request, changed }: { request: ReturnType<typeof vi.fn>; changed: ReturnType<typeof vi.fn> }) {
 const [source,setSource] = useState(JSON.stringify(initial))
 return <FlowDraftEditor source={source} onChange={next => { changed(JSON.parse(next)); setSource(next) }} request={request} flowID="flow" editable />
}
it('edits nodes and conditional edges in the same versioned draft without publishing', () => {
 const request = vi.fn(), changed = vi.fn()
 render(<Harness request={request} changed={changed} />)
 fireEvent.change(screen.getByLabelText('新节点标识'), { target: { value: 'choose' } })
 fireEvent.change(screen.getByLabelText('新节点算子'), { target: { value: 'condition' } })
 fireEvent.submit(screen.getByRole('button', { name: '添加节点' }).closest('form')!)
 expect(changed.mock.calls.at(-1)![0]).toMatchObject({ custom: { preserved: true }, nodes: [{ id: 'read', config: { preserved: true } }, { id: 'choose', operator: 'condition' }] })
 fireEvent.change(screen.getByLabelText('来源节点'), { target: { value: 'choose' } }); fireEvent.change(screen.getByLabelText('目标节点'), { target: { value: 'read' } }); fireEvent.change(screen.getByLabelText('分支条件'), { target: { value: 'true' } })
 fireEvent.submit(screen.getByRole('button', { name: '添加连线' }).closest('form')!)
 expect(changed.mock.calls.at(-1)![0].edges).toEqual([{ from: 'choose', to: 'read', when: true }])
 fireEvent.click(screen.getByRole('button', { name: '选择节点 choose' })); fireEvent.click(screen.getByRole('button', { name: '删除节点及连线' }))
 expect(changed.mock.calls.at(-1)![0]).toEqual(initial)
 expect(request).not.toHaveBeenCalled()
})
it('previews the current draft and drops results invalidated by edits', async () => {
 let finish!: (value: unknown) => void
 const request = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValue({ valid: true, mode: 'dry_run', effectsDispatched: false, diagnostics: [], nodes: [] })
 render(<Harness request={request} changed={vi.fn()} />)
 fireEvent.click(screen.getByRole('button', { name: '预览权限与费用' }))
 expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ definition: initial, input: {}, dryRun: false })
 fireEvent.change(screen.getByLabelText('并行节点上限'), { target: { value: '2' } })
 await act(async () => finish({ valid: true, mode: 'plan', effectsDispatched: false, diagnostics: ['stale'], nodes: [] }))
 expect(screen.queryByText('stale')).toBeNull()
 fireEvent.click(screen.getByRole('button', { name: '试算纯计算节点' }))
 await screen.findByLabelText('流程预览')
 expect(request).toHaveBeenLastCalledWith('/lumo/api/flows/flow/preview', expect.objectContaining({ method: 'POST' }))
 expect(JSON.parse(request.mock.calls[1]![1].body).definition.parallelism).toBe(2)
})

it.each([null, {}, { from: {}, to: 'read' }, { from: 'read', to: null }, { from: 'read', to: 'read', when: 'yes' }])('keeps invalid edge input editable without crashing: %j', edge => {
 render(<FlowDraftEditor source={JSON.stringify({ ...initial, edges: [edge] })} onChange={vi.fn()} request={vi.fn()} flowID="flow" editable />)
 expect(screen.getByText('流程 JSON 暂时无效，请在下方修正后继续编辑画布。')).toBeTruthy()
 expect(screen.queryByLabelText('流程节点与连接')).toBeNull()
})

it.each([null, { nodeId: 'read', permissionChecks: null }, { nodeId: 'read', permissionChecks: [{}] }])('rejects malformed preview nodes without breaking the editor: %j', node => {
 const request = vi.fn().mockResolvedValue({ valid: true, mode: 'plan', effectsDispatched: false, diagnostics: [], nodes: [node] })
 render(<Harness request={request} changed={vi.fn()} />)
 fireEvent.click(screen.getByRole('button', { name: '预览权限与费用' }))
 return screen.findByText('流程预览响应无效。')
})

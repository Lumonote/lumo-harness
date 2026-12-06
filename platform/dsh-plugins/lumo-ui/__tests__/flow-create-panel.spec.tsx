// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FlowCreatePanel } from '../src/client/flow-create-panel.tsx'
afterEach(cleanup)
const templates = [{ id:'approval',version:1,name:'独立审批',description:'审批后执行',parameters:[{name:'intent',label:'业务目标',type:'string',required:true},{name:'approverUsers',label:'独立审核者',type:'string[]',required:true}] }]
const created = { flow:{id:'flow-1',projectId:'p',name:'订单',status:'draft'},definition:{nodes:[],edges:[]},preview:{effectsDispatched:false,diagnostics:[]},source:{kind:'template',id:'approval',version:1} }
it('instantiates a typed template and opens the resulting unpublished draft', async () => {
 const request = vi.fn().mockResolvedValueOnce({ templates }).mockResolvedValueOnce(created), onCreated = vi.fn().mockResolvedValue(undefined)
 render(<FlowCreatePanel projectID="p" request={request} onCreated={onCreated} />)
 await screen.findByLabelText('业务目标')
 fireEvent.change(screen.getByLabelText('新流程名称'), { target:{value:'订单'} })
 fireEvent.change(screen.getByLabelText('业务目标'), { target:{value:'批准订单'} })
 fireEvent.change(screen.getByLabelText('独立审核者'), { target:{value:'alice\nbob'} })
 fireEvent.submit(screen.getByRole('button',{name:'创建可编辑草稿',hidden:true}).closest('form')!)
 await screen.findByText('已创建草稿：订单。请在下方编辑并预览。')
 expect(request).toHaveBeenLastCalledWith('/lumo/api/projects/p/flows/from-template',{method:'POST',body:JSON.stringify({name:'订单',templateId:'approval',parameters:{intent:'批准订单',approverUsers:['alice','bob']}})})
 expect(onCreated).toHaveBeenCalledWith('flow-1')
 expect(request.mock.calls.some(([path]) => /publish|submit|run$/u.test(path))).toBe(false)
})
it('sends explicit model and instructions for generation without publishing or running', async () => {
 const request = vi.fn().mockResolvedValueOnce({templates}).mockResolvedValueOnce({...created,source:{kind:'generated',model:'logical-model'}})
 render(<FlowCreatePanel projectID="p" request={request} onCreated={vi.fn().mockResolvedValue(undefined)} />)
 await screen.findByLabelText('业务目标')
 fireEvent.change(screen.getByLabelText('创建方式'),{target:{value:'generated'}})
 fireEvent.change(screen.getByLabelText('新流程名称'),{target:{value:'订单'}})
 fireEvent.change(screen.getByLabelText('生成模型'),{target:{value:'logical-model'}})
 fireEvent.change(screen.getByLabelText('业务流程描述'),{target:{value:'并行读入后由alice审批'}})
 fireEvent.submit(screen.getByRole('button',{name:'创建可编辑草稿',hidden:true}).closest('form')!)
 await screen.findByText('已创建草稿：订单。请在下方编辑并预览。')
 expect(request).toHaveBeenLastCalledWith('/lumo/api/projects/p/flows/generate',{method:'POST',body:JSON.stringify({name:'订单',instruction:'并行读入后由alice审批',model:'logical-model'})})
})
it('ignores a generated result arriving after project selection changes', async () => {
 let finish!: (value:unknown)=>void
 const request=vi.fn().mockResolvedValueOnce({templates}).mockReturnValueOnce(new Promise(resolve=>{finish=resolve})).mockResolvedValueOnce({templates:[]}), onCreated=vi.fn()
 const view=render(<FlowCreatePanel projectID="p" request={request} onCreated={onCreated} />)
 await screen.findByLabelText('业务目标')
 fireEvent.change(screen.getByLabelText('业务目标'), { target: { value: '旧项目任务' } })
 fireEvent.change(screen.getByLabelText('独立审核者'), { target: { value: 'reviewer' } })
 fireEvent.submit(screen.getByRole('button',{name:'创建可编辑草稿',hidden:true}).closest('form')!)
 view.rerender(<FlowCreatePanel projectID="other" request={request} onCreated={onCreated} />)
 await act(async()=>finish(created))
 expect(onCreated).not.toHaveBeenCalled()
 expect(screen.queryByText('已创建草稿：订单。请在下方编辑并预览。')).toBeNull()
})

const outputSchema = { type: 'object', properties: { title: { type: 'string', title: '周报标题' }, content: { type: 'string', title: '周报正文' } }, required: ['content'], additionalProperties: false }
const weekly = { id: 'weekly-report', version: 1, name: '周报汇总', description: '生成草稿并独立复核后保存', steps: ['检索资料', '生成周报草稿', '独立复核并填写保存内容', '保存到业务系统'], parameters: [
 { name: 'sourceQuery', label: '周报资料范围', type: 'string', required: true },
 { name: 'reportGoal', label: '周报重点与交付要求', type: 'string', required: true },
 { name: 'model', label: '汇总模型', type: 'string', required: true },
 { name: 'connectorId', label: '保存到业务系统', type: 'string', required: true, input: 'connector' },
 { name: 'operation', label: '保存操作', type: 'string', required: true, input: 'operation' },
 { name: 'outputSchema', label: '保存内容表单', type: 'object', required: true, input: 'schema' },
 { name: 'pathParams', label: '目标位置', type: 'object', required: true, input: 'pathParams' },
 { name: 'approverUsers', label: '独立复核人', type: 'string[]', required: true, input: 'approver' },
] }
const routing = { id: 'customer-routing', version: 1, name: '客户需求分派', description: '确认需求后交给指定负责人', steps: ['复核本次客户需求', '交给指定负责人'], parameters: [
 { name: 'assigneeWorkerId', label: '跟进负责人', type: 'string', required: true, input: 'worker' },
 { name: 'intent', label: '跟进目标', type: 'string', required: true },
 { name: 'approverUsers', label: '独立复核人', type: 'string[]', required: true, input: 'approver' },
] }
const connectors = [
 { id: 'docs', name: '团队文档', enabled: true, operations: [{ name: 'save-report', write: true, pathParams: ['folder'], inputSchema: outputSchema }, { name: 'lookup', write: false }, { name: 'undo', write: true, compensates: ['save-report'] }] },
 { id: 'other', name: '其他业务系统', enabled: true, operations: [{ name: 'legacy-write', write: true }] },
 { id: 'stopped', name: '已停用系统', enabled: false, operations: [{ name: 'write', write: true }] },
]
function scenarioRequest(catalog = [weekly]) {
 return vi.fn().mockImplementation(async (path: string, init?: RequestInit) => {
  if (path.endsWith('/flow-templates')) return { templates: catalog }
  if (path === '/lumo/api/connectors') return { connectors }
  if (path.endsWith('/members')) return { members: [{ userId: 'reviewer', role: 'editor' }] }
  if (path.startsWith('/lumo/api/users?')) return { users: [{ id: 'reviewer', display_name: '王审核', status: 'active' }], total: 1, has_more: false }
  if (path.startsWith('/lumo/api/workers?')) return { workers: [{ worker_id: 'agent:sales', display_name: '客户助理', status: 'active', eligible: true }, { worker_id: 'user:away', display_name: '休假同事', status: 'active', eligible: false }] }
  if (init?.method === 'POST') return { ...created, flow: { ...created.flow, name: '周报汇总' } }
  throw new Error('Unexpected request: ' + path)
 })
}
function showPanel(request: ReturnType<typeof scenarioRequest>, projectID = 'p') {
 const view = render(<FlowCreatePanel projectID={projectID} request={request} onCreated={vi.fn().mockResolvedValue(undefined)} />)
 fireEvent.click(screen.getByText('从业务模板或描述创建流程'))
 return view
}
it('selects real connector operations, frozen business fields and a directory reviewer for weekly reports', async () => {
 const request = scenarioRequest()
 showPanel(request)
 await screen.findByRole('option', { name: '团队文档' })
 expect(screen.queryByRole('option', { name: '已停用系统' })).toBeNull()
 fireEvent.change(screen.getByLabelText('保存到业务系统'), { target: { value: 'docs' } })
 expect(screen.queryByRole('option', { name: 'lookup' })).toBeNull()
 expect(screen.queryByRole('option', { name: 'undo' })).toBeNull()
 fireEvent.change(screen.getByLabelText('保存操作'), { target: { value: 'save-report' } })
 expect(screen.getByText('周报正文（必填）')).toBeTruthy()
 expect(screen.getByLabelText('流程步骤预览')).toBeTruthy()
 fireEvent.change(screen.getByLabelText('目标位置：folder'), { target: { value: 'weekly-team' } })
 fireEvent.change(screen.getByLabelText('周报资料范围'), { target: { value: '本周项目进展' } })
 fireEvent.change(screen.getByLabelText('周报重点与交付要求'), { target: { value: '进展与风险' } })
 fireEvent.change(screen.getByLabelText('汇总模型'), { target: { value: 'report-model' } })
 fireEvent.click(await screen.findByRole('button', { name: /王审核/ }))
 fireEvent.click(screen.getByRole('button', { name: '创建可编辑草稿' }))
 await screen.findByText('已创建草稿：周报汇总。请在下方编辑并预览。')
 const post = request.mock.calls.find(([, init]) => init?.method === 'POST')!
 expect(JSON.parse(post[1]!.body as string)).toEqual({ name: '周报汇总', templateId: 'weekly-report', parameters: { sourceQuery: '本周项目进展', reportGoal: '进展与风险', model: 'report-model', connectorId: 'docs', operation: 'save-report', outputSchema, pathParams: { folder: 'weekly-team' }, approverUsers: ['reviewer'] } })
})
it('clears destination fields when switching systems and blocks missing operation contracts', async () => {
 const request = scenarioRequest()
 showPanel(request)
 await screen.findByRole('option', { name: '团队文档' })
 fireEvent.change(screen.getByLabelText('保存到业务系统'), { target: { value: 'docs' } })
 fireEvent.change(screen.getByLabelText('保存操作'), { target: { value: 'save-report' } })
 fireEvent.change(screen.getByLabelText('目标位置：folder'), { target: { value: 'old-folder' } })
 fireEvent.change(screen.getByLabelText('保存到业务系统'), { target: { value: 'other' } })
 expect((screen.getByLabelText('保存操作') as HTMLSelectElement).value).toBe('')
 expect(screen.queryByLabelText('目标位置：folder')).toBeNull()
 fireEvent.change(screen.getByLabelText('保存操作'), { target: { value: 'legacy-write' } })
 expect(screen.getByText(/此操作尚未提供可填写的输入合同/)).toBeTruthy()
 for (const [label, value] of [['周报资料范围', '进展'], ['周报重点与交付要求', '周报'], ['汇总模型', 'model']]) fireEvent.change(screen.getByLabelText(label!), { target: { value } })
 fireEvent.click(await screen.findByRole('button', { name: /王审核/ }))
 fireEvent.submit(screen.getByRole('button', { name: '创建可编辑草稿' }).closest('form')!)
 await screen.findByText('请填写或选择保存内容表单。')
 expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})
it('creates customer routing from eligible project workers without typing worker identifiers', async () => {
 const request = scenarioRequest([routing] as typeof weekly[])
 showPanel(request)
 await screen.findByRole('option', { name: '客户助理' })
 expect(request).toHaveBeenCalledWith('/lumo/api/workers?project_id=p', expect.objectContaining({ signal: expect.any(AbortSignal) }))
 expect((screen.getByRole('option', { name: '休假同事（当前不可接收）' }) as HTMLOptionElement).disabled).toBe(true)
 fireEvent.change(screen.getByLabelText('跟进负责人'), { target: { value: 'agent:sales' } })
 fireEvent.change(screen.getByLabelText('跟进目标'), { target: { value: '联系客户并整理需求' } })
 fireEvent.click(await screen.findByRole('button', { name: /王审核/ }))
 fireEvent.click(screen.getByRole('button', { name: '创建可编辑草稿' }))
 await screen.findByText('已创建草稿：周报汇总。请在下方编辑并预览。')
 const post = request.mock.calls.find(([, init]) => init?.method === 'POST')!
 expect(JSON.parse(post[1]!.body as string).parameters).toEqual({ assigneeWorkerId: 'agent:sales', intent: '联系客户并整理需求', approverUsers: ['reviewer'] })
})
it('allows language generation after switching from a business template with object fields', async () => {
 const request = scenarioRequest()
 showPanel(request)
 await screen.findByLabelText('周报资料范围')
 fireEvent.change(screen.getByLabelText('创建方式'), { target: { value: 'generated' } })
 fireEvent.change(screen.getByLabelText('新流程名称'), { target: { value: '自定义流程' } })
 fireEvent.change(screen.getByLabelText('生成模型'), { target: { value: 'model' } })
 fireEvent.change(screen.getByLabelText('业务流程描述'), { target: { value: '整理项目待办' } })
 fireEvent.click(screen.getByRole('button', { name: '创建可编辑草稿' }))
 await screen.findByText('已创建草稿：周报汇总。请在下方编辑并预览。')
 expect(request.mock.calls.find(([path]) => path.endsWith('/flows/generate'))?.[1]?.body).toBe(JSON.stringify({ name: '自定义流程', instruction: '整理项目待办', model: 'model' }))
})

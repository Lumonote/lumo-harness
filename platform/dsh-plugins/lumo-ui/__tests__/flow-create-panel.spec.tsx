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
 fireEvent.submit(screen.getByRole('button',{name:'创建可编辑草稿',hidden:true}).closest('form')!)
 view.rerender(<FlowCreatePanel projectID="other" request={request} onCreated={onCreated} />)
 await act(async()=>finish(created))
 expect(onCreated).not.toHaveBeenCalled()
 expect(screen.queryByText('已创建草稿：订单。请在下方编辑并预览。')).toBeNull()
})

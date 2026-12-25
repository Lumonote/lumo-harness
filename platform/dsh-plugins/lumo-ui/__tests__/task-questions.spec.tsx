// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '../src/client/api.ts'
import { PersonalInboxPanel } from '../src/client/personal-inbox-panel.tsx'
import { TaskQuestionsPanel } from '../src/client/task-questions-panel.tsx'
import { validQuestions, type Question, type QuestionCommand, type QuestionPage } from '../src/client/task-questions.ts'

vi.mock('../src/client/flow-inbox-panel.tsx', () => ({ FlowInboxPanel: () => null }))
vi.mock('../src/client/automation-inbox-panel.tsx', () => ({ AutomationInboxPanel: () => null }))

const actor = { realm:'company',userId:'alice' }
const caller = { realm:actor.realm,userId:'bob' }
const q:Question = {
  id:'4b8a0808-6310-4d52-885a-eb41c9302e16',task_id:'task-1',task_title:'核对付款',project_id:'p1',
  run_id:'task-1:attempt:2',attempt:2,worker_id:'user:bob',node_id:'node-a',asked_by:'bob',answerer:'alice',
  prompt:'以哪份合同为准？',status:'open',revision:1,reminder:false,actions:['answer','offer'],
  created_at:'2026-12-22T00:00:00Z',updated_at:'2026-12-22T01:00:00Z',
}
const page:QuestionPage={realm:'company',user:'alice',items:[q],next_cursor:'',can_ask:false}
const answered:Question={...q,status:'answered',answer:'以补充协议为准',revision:2,actions:[]}
const base='/lumo/api/tasks/task-1/questions'
const inbox='/lumo/api/workforce/questions'
const receipt=(input:QuestionCommand,status:Question['status'])=>({
  id:q.id,operation_id:input.operation_id,revision:input.expected_revision+1,status,
})
const button = (name:string) => within(screen.getByLabelText('任务问答')).getByRole('button',{name})
beforeEach(()=>vi.stubGlobal('EventSource',undefined))
afterEach(()=>{cleanup();vi.unstubAllGlobals()})

it('answers from the authorized personal inbox and never conflates viewing, answering and receiving',async()=>{
  let current=page
  const writes:QuestionCommand[]=[]
  const request=vi.fn(async(path:string,options?:RequestInit)=>{
    if (path.startsWith('/lumo/api/workforce/inbox?')) return {...page,questions:true,items:[],total:0,unread:0}
    if (path===inbox) return current
    if (path!==base || options?.method!=='POST') throw Error('unexpected')
    const input=JSON.parse(String(options.body))
    writes.push(input)
    current={...page,items:[answered]}
    return receipt(input,'answered')
  })
  const open=vi.fn()
  render(<PersonalInboxPanel request={request as never} actor={actor} onOpen={open}/>)
  await screen.findByText(q.prompt)
  fireEvent.click(button('查看对应任务'))
  expect(open).toHaveBeenCalledWith(q.task_id)
  expect(writes).toEqual([])
  fireEvent.click(button('答复'))
  fireEvent.change(screen.getByLabelText('你的答复'),{target:{value:'  以补充协议为准  '}})
  fireEvent.click(button('发送答复'))
  await screen.findByText('答复已保存，等待执行人领取')
  expect(writes).toEqual([{
    realm:'company',user:'alice',id:q.id,expected_revision:1,run_id:q.run_id,attempt:2,
    action:'answer',operation_id:expect.stringMatching(/^[0-9a-f-]{36}$/),text:answered.answer,
  }])
  expect(screen.queryByRole('button',{name:'答复'})).toBeNull()
})

it('creates a question for the current run, suggests contributors only and honors the default requester', async()=>{
  const asking={...page,user:'bob',items:[],run_id:q.run_id,attempt:2,can_ask:true,requester_user_id:'alice'}
  const request=vi.fn(async(path:string,init?:RequestInit)=>{
    if (path.endsWith('/collaborators')) return {collaborators:[
      {subject_type:'user',subject_id:'c',access:'contributor'},{subject_type:'user',subject_id:'d',access:'viewer'},
    ]}
    if (init?.method==='POST') return receipt(JSON.parse(String(init.body)),'open')
    return asking
  })
  render(<TaskQuestionsPanel request={request as never} actor={caller} taskID={q.task_id}/>)
  fireEvent.click(await screen.findByRole('button',{name:'新建提问'}))
  expect(screen.getByPlaceholderText('默认任务发起人 · alice')).toBeTruthy()
  await waitFor(()=>expect(document.querySelector('datalist option')?.getAttribute('value')).toBe('c'))
  expect(document.querySelectorAll('datalist option')).toHaveLength(1)
  const field=screen.getByLabelText(/需要澄清的问题/)
  fireEvent.change(field,{target:{value:'字'.repeat(4001)}})
  expect((button('提出问题') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(field,{target:{value:q.prompt}})
  fireEvent.click(button('提出问题'))
  await screen.findByText('问题已登记，等待对方答复。')
  const call=request.mock.calls.find(([,init])=>init?.method==='POST')!
  expect(call[0]).toBe(base)
  expect(JSON.parse(String(call[1]?.body))).toEqual({
    realm:'company',user:'bob',expected_revision:0,run_id:q.run_id,attempt:q.attempt,operation_id:expect.any(String),action:'ask',text:q.prompt,
  })
})

it('keeps immutable operation identity on a lost response and only retries on explicit action',async()=>{
  const sent:QuestionCommand[]=[]
  let current=page
  const request=vi.fn(async (_path:string,init?:RequestInit)=>{
    if (init?.method!=='POST') return current
    const input=JSON.parse(String(init.body)); sent.push(input)
    if (sent.length===1) throw Error('lost')
    current={...page,items:[answered]}
    return receipt(input,'answered')
  })
  render(<TaskQuestionsPanel request={request as never} actor={actor}/>)
  fireEvent.click(await screen.findByRole('button',{name:'答复'}))
  fireEvent.change(screen.getByLabelText('你的答复'),{target:{value:answered.answer}})
  fireEvent.click(button('发送答复'))
  await screen.findByText('未确认提交结果，请先核对当前记录。')
  await waitFor(()=>expect((button('重试同一请求') as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(button('刷新问答'))
  await act(async()=>{})
  expect(sent).toHaveLength(1)
  expect((button('发送答复') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(button('重试同一请求'))
  await screen.findByText(answered.answer!)
  expect(sent).toHaveLength(2)
  expect(sent[0]).toEqual(sent[1])
})

it('requires explicit acknowledgement for each step and does not treat consumption as task approval',async()=>{
  let record:Question={...answered,actions:['claim'],reminder:true}
  const sent:QuestionCommand[]=[]
  const request=vi.fn(async (_path:string,init?:RequestInit)=>{
    if (init?.method!=='POST') return {...page,user:'bob',items:[record]}
    const input=JSON.parse(String(init.body));sent.push(input)
    record={...record,revision:record.revision+1,...(sent.length===1
      ? {status:'claimed' as const,actions:['consume' as const]}
      : sent.length===2 ? {status:'consumed' as const,actions:['resume' as const],reminder:false}
      : {status:'resumed' as const,actions:[],reminder:false})}
    return receipt(input,record.status)
  })
  render(<TaskQuestionsPanel request={request as never} actor={caller}/>)
  await screen.findByText(/尚未确认接收/)
  expect(sent).toEqual([])
  for (const label of ['领取答复','确认已接收','报告已继续']) {
    await waitFor(()=>expect((button(label) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(button(label))
  }
  await screen.findByText('执行人已报告继续')
  expect(sent.map(c=>[c.action,c.expected_revision])).toEqual([['claim',2],['consume',3],['resume',4]])
  expect(screen.queryByText(/尚未确认接收/)).toBeNull()
})

it('renders an offer without granting control, then removes the old answer action on conflict',async()=>{
  let current=page
  const request=vi.fn(async (path:string,init?:RequestInit)=>{
    if (path.endsWith('/collaborators')) return {collaborators:[]}
    if (init?.method!=='POST') return current
    const input=JSON.parse(String(init.body))
    if (input.action==='offer' && input.target_user_id==='carol') {
      current={...page,items:[{...q,revision:2,offered_to:'carol',actions:['answer','withdraw']}]}
      return receipt(input,'open')
    }
    current={...page,items:[]}
    throw new ApiError(409,{},'conflict')
  })
  render(<TaskQuestionsPanel request={request as never} actor={actor}/>)
  fireEvent.click(await screen.findByRole('button',{name:'转交答复'}))
  fireEvent.change(screen.getByLabelText(/接手人账号 ID/),{target:{value:'carol'}})
  fireEvent.click(button('邀请接手'))
  await screen.findByText(/等待 carol 接手/)
  expect(screen.queryByRole('button',{name:'接受转交'})).toBeNull()
  fireEvent.click(button('撤回转交'))
  await screen.findByText(/问题或运行已更新/)
  await waitFor(()=>expect(screen.queryByText(q.prompt)).toBeNull())
  expect(screen.queryByRole('button',{name:'重试同一请求'})).toBeNull()
})

it('only accepts an offer on explicit action and checks the returned operation ID',async()=>{
  const current={...page,user:'carol',items:[{...q,revision:2,offered_to:'carol',actions:['accept','decline']}]}
  const request=vi.fn(async (_path:string,init?:RequestInit)=>{
    if (init?.method!=='POST') return current
    return {...receipt(JSON.parse(String(init.body)),'open'),operation_id:'unrelated'}
  })
  render(<TaskQuestionsPanel request={request as never} actor={{...actor,userId:'carol'}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'接受转交'}))
  await screen.findByText('未确认提交结果，请先核对当前记录。')
  expect(screen.queryByText('已接手这个问题。')).toBeNull()
})

it('supports empty filtered pages and drops content after revocation or actor change',async()=>{
  let complete!:(p:QuestionPage)=>void
  const late=new Promise<QuestionPage>(resolve=>{complete=resolve})
  const request=vi.fn().mockResolvedValueOnce({...page,items:[],next_cursor:'next'}).mockResolvedValueOnce(page)
    .mockRejectedValueOnce(new ApiError(403,{},'denied')).mockReturnValueOnce(late)
    .mockResolvedValueOnce({...page,user:'bob',items:[]})
  const view=render(<TaskQuestionsPanel actor={actor} request={request}/>)
  fireEvent.click(await screen.findByRole('button',{name:'下一页问题'}))
  await screen.findByText(q.prompt)
  expect(request.mock.calls[1]![0]).toBe(inbox+'?cursor=next')
  fireEvent.click(button('刷新问答'))
  await screen.findByText(/暂时无法读取任务问答/)
  expect(screen.queryByText(q.prompt)).toBeNull()
  fireEvent.click(button('刷新问答'))
  view.rerender(<TaskQuestionsPanel actor={caller} request={request}/>)
  await act(async()=>complete(page))
  expect(screen.queryByText(q.prompt)).toBeNull()
  expect(request.mock.calls.at(-1)![0]).toBe(inbox)
})

it('rejects wrong scope, stale controls, malformed pagination and duplicate identities',()=>{
  expect(validQuestions(page,actor)).toBe(true)
  expect(validQuestions(page,actor,'other')).toBe(false)
  expect(validQuestions({...page,realm:'other'},actor)).toBe(false)
  expect(validQuestions({...page,items:[q,q]},actor)).toBe(false)
  expect(validQuestions({...page,items:[{...q,answerer:'carol',actions:[]}]},actor)).toBe(false)
  expect(validQuestions({...page,items:[{...answered,actions:['consume']}]},actor)).toBe(false)
  expect(validQuestions({...page,items:[{...q,status:'stale',actions:[]}]},actor)).toBe(true)
  expect(validQuestions({...page,items:[{...q,status:'stale'}]},actor)).toBe(false)
  expect(validQuestions({...page,next_cursor:'?leak=1'},actor)).toBe(false)
})

it('requires confirmation before cancelling an open question and keeps the historical prompt',async()=>{
  let current:QuestionPage={...page,user:'bob',items:[{...q,actions:['cancel']}]}
  const request=vi.fn(async (_path:string,init?:RequestInit)=>{
    if (init?.method!=='POST') return current
    const input=JSON.parse(String(init.body))
    current={...current,items:[{...q,actions:[],status:'cancelled',revision:2}]}
    return receipt(input,'cancelled')
  })
  render(<TaskQuestionsPanel request={request as never} actor={caller} taskID={q.task_id}/>)
  fireEvent.click(await screen.findByRole('button',{name:'撤销提问'}))
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(button('确认撤销提问'))
  await screen.findByText('提问已撤销')
  expect(screen.getByText(q.prompt)).toBeTruthy()
  expect(screen.queryByRole('button',{name:'撤销提问'})).toBeNull()
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toMatchObject({action:'cancel',id:q.id,expected_revision:1})
})

const agentQuestion:Question = { ...q, asked_by:'agent:writer',worker_id:'agent:writer',executor_kind:'runtime',
  actions:['answer','offer','revoke'] }

it('requires fresh consent for the exact answer and shows the actual runtime receipts separately',async()=>{
  let record=agentQuestion
  const sent:QuestionCommand[]=[]
  const request=vi.fn(async (_path:string,init?:RequestInit)=>{
    if (init?.method!=='POST') return {...page,items:[record]}
    const input=JSON.parse(String(init.body))
    sent.push(input)
    record={...record,answer:input.text,revision:2,status:'answered',actions:['revoke']}
    return receipt(input,'answered')
  })
  render(<TaskQuestionsPanel request={request as never} actor={actor}/>)
  await screen.findByText('Agent 等待澄清')
  fireEvent.click(button('答复'))
  const field=screen.getByLabelText('你的答复')
  const consent=screen.getByRole('checkbox',{name:/同意将这份答复发送/})
  const send=button('发送答复') as HTMLButtonElement
  fireEvent.change(field,{target:{value:'草稿'}})
  expect(send.disabled).toBe(true)
  fireEvent.click(consent)
  fireEvent.change(field,{target:{value:'新答复'}})
  expect(send.disabled).toBe(true)
  expect(sent).toHaveLength(0)
  fireEvent.click(consent)
  fireEvent.click(send)
  await screen.findByText('答复已保存，等待工作器领取')
  expect(sent[0]).toMatchObject({action:'answer',text:'新答复',attempt:2,id:q.id})
  for (const [status,label] of [
    ['claimed','工作器已领取，尚未确认接收'],['consumed','工作器已确认接收，等待模型返回文本'],['resumed','Agent 已使用答复完成文本回合'],
  ] as const) {
    record={...record,status,revision:record.revision+1,actions:status==='claimed'?['revoke']:[]}
    await waitFor(()=>expect((button('刷新问答') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(button('刷新问答'))
    await screen.findByText(label)
    expect(screen.queryByRole('button',{name:/报告已继续|领取答复|确认已接收/})).toBeNull()
  }
  expect(sent).toHaveLength(1)
  expect(screen.queryByRole('button',{name:'撤销澄清'})).toBeNull()
})

it('permits explicit revocation until consumption while refusing forged runtime and manual acknowledgements',async()=>{
  let record:Question={...agentQuestion,answer:'CNY',status:'claimed',revision:3,actions:['revoke']}
  for (const changes of [{status:'consumed'},{worker_id:'agent:other'},{asked_by:'alice'},{node_id:''},{actions:['consume']}]) {
    expect(validQuestions({...page,items:[{...record,...changes} as Question]},actor)).toBe(false)
  }
  const request=vi.fn(async (_path:string,init?:RequestInit)=>{
    if (init?.method!=='POST') return {...page,items:[record]}
    const input=JSON.parse(String(init.body))
    record={...agentQuestion,status:'cancelled',revision:4,actions:[]}
    return receipt(input,'cancelled')
  })
  render(<TaskQuestionsPanel request={request as never} actor={actor}/>)
  fireEvent.click(await screen.findByRole('button',{name:'撤销澄清'}))
  expect(request).toHaveBeenCalledTimes(1)
  expect(screen.getByText(/已领取的内容可能已经传输/)).toBeTruthy()
  fireEvent.click(button('确认撤销澄清'))
  await screen.findByText('本次澄清已撤销')
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toMatchObject({action:'revoke',id:q.id,expected_revision:3})
  expect(screen.queryByText('CNY')).toBeNull()
})

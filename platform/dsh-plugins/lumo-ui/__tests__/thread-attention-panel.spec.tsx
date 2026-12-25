// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ThreadAttentionPanel } from '../src/client/thread-attention-panel.tsx'
const actor={realm:'r',userId:'u'}
const date='2026-12-22T03:01:00Z'
const row={id:'c',project_id:'p',thread_id:'th',task_id:'t',node_id:'node',attempt:5,reason:'waiting_authorization',
  created_at:date,last_progress_at:date,authorization_expires_at:date,editable:true,state:'pending'}
const page={...actor,projectId:'p',items:[row]}
afterEach(cleanup)
it('loads on demand, confirms one renewal for this expiry and reads back the current result', async()=>{
  const request=vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce({...actor,projectId:'p',id:'c',action:'reauthorize'})
    .mockResolvedValue({...page,items:[]})
  render(<ThreadAttentionPanel request={request} project="p" actor={actor}/>)
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('线程核查'))
  fireEvent.click(await screen.findByText('重新授权'))
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('确认使用原预算'))
  await screen.findByText(/没有需核查/)
  expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({id:'c',taskId:'t',action:'reauthorize',
    expectedExpiry:date,expectedRealm:'r',expectedUser:'u'})
  expect(request).toHaveBeenCalledTimes(3)
})
it('cannot renew historical or read-only entries, removes stale entries on disconnect',async()=>{
  const request=vi.fn().mockResolvedValue({...page,items:[{...row,has_successor:true},{...row,id:'d',editable:false}]})
  const open=vi.fn()
  render(<ThreadAttentionPanel request={request} project="p" actor={actor} open={open}/>)
  fireEvent.click(screen.getByText('线程核查'))
  fireEvent.click((await screen.findAllByText('查看任务'))[0]!)
  expect(open).toHaveBeenCalledWith('t')
  expect(screen.queryByText('重新授权')).toBeNull()
  act(()=>{window.dispatchEvent(new Event('offline'))})
  await waitFor(()=>expect(screen.queryByText('查看任务')).toBeNull())
})
it('rejects a different account even when the project name matches', async()=>{
  const request=vi.fn().mockResolvedValue({...page,userId:'other'})
  render(<ThreadAttentionPanel request={request} project="p" actor={actor}/>)
  fireEvent.click(screen.getByText('线程核查'))
  expect((await screen.findByRole('alert')).textContent).toContain('账号')
  expect(screen.queryByText('重新授权')).toBeNull()
})

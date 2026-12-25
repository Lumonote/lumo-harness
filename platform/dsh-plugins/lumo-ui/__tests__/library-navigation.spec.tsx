// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LumoOverlay } from '../src/client/index.tsx'
import { fixtureResponse } from '../../../tools/fixtures/ui-acceptance-data.mjs'
const file={docId:'review-doc',realm:'r',filename:'review.md',mimeType:'text/markdown',revision:1,sha256:'a'.repeat(64),canEdit:true,byteSize:6,ownerUserId:'u',createdAt:'2026-12-03'}
beforeEach(()=>{
 history.replaceState({},'', '/?lumo=knowledge');localStorage.clear()
 vi.stubGlobal('matchMedia',vi.fn(()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()})))
 vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request)=>{
  const u=new URL(String(input),'http://localhost')
  if(u.pathname==='/lumo/api/knowledge/library/editor-identity')return Response.json({editorIdentity:'a'.repeat(64)})
  if(u.pathname==='/lumo/api/knowledge/library/files')return Response.json({files:[file]})
  if(u.pathname==='/lumo/api/knowledge/library/files/review-doc/editor')return Response.json({editorIdentity:'a'.repeat(64),file,content:btoa('source')})
  const result=fixtureResponse(u,'cluster');return Response.json(result.body,{status:result.status})
 }))
})
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.restoreAllMocks();history.replaceState({},'','/')})
async function open() {
  render(<LumoOverlay {...{} as never} />)
  await act(() => vi.dynamicImportSettled())
  fireEvent.click(await screen.findByRole('button', { name: /文件资料/ }))
  fireEvent.click(await screen.findByRole('button', { name: '编辑正文' }))
  fireEvent.change(await screen.findByLabelText('Markdown 正文'), { target: { value: 'UNSAVED REVIEW' } })
}
it('Escape from dirty real nested editor should prompt and preserve on cancel',async()=>{const confirm=vi.spyOn(window,'confirm').mockReturnValue(false);await open();fireEvent.keyDown(screen.getByLabelText('Markdown 正文'),{key:'Escape'});expect(confirm).toHaveBeenCalled();expect(screen.queryByLabelText('Markdown 正文')).not.toBeNull()})
it('host close event from dirty real nested editor should prompt and preserve on cancel',async()=>{const confirm=vi.spyOn(window,'confirm').mockReturnValue(false);await open();fireEvent(window,new Event('lumo:close-workbench'));expect(confirm).toHaveBeenCalled();expect(screen.queryByLabelText('Markdown 正文')).not.toBeNull()})

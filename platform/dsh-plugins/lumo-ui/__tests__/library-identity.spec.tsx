// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LibraryContentEditor } from '../src/client/library-content-editor.tsx'
const file={docId:'file-a',realm:'r',filename:'secret.md',mimeType:'text/markdown',revision:1,sha256:'a'.repeat(64),canEdit:true}
afterEach(()=>{cleanup();vi.restoreAllMocks()})
it('binds saves to the opening actor and clears an old draft when focus finds a new actor',async()=>{
 let actor='a'.repeat(64);const writes:RequestInit[]=[]
 const request=async(path:string,init?:RequestInit):Promise<any>=>{
  if(path.endsWith('/editor-identity'))return {editorIdentity:actor}
  if(init?.method==='PUT'){writes.push(init);return {file:{...file,revision:2,sha256:'b'.repeat(64)},editorIdentity:actor}}
  return {file,content:btoa('old actor secret'),editorIdentity:actor}
 }
 render(<LibraryContentEditor docId="file-a" request={request} onClose={()=>{}} onSaved={()=>{}} />)
 fireEvent.change(await screen.findByLabelText('Markdown 正文'),{target:{value:'actor A draft'}})
 fireEvent.click(screen.getByText('保存并更新检索'));await screen.findByText(/已保存 v2/)
 expect((writes[0]!.headers as Record<string,string>)['X-Lumo-Editor-Identity']).toBe('a'.repeat(64))
 fireEvent.change(screen.getByLabelText('Markdown 正文'),{target:{value:'private draft'}})
 actor='b'.repeat(64);fireEvent(window,new Event('focus'))
 await screen.findByRole('alert');await waitFor(()=>expect(screen.queryByLabelText('Markdown 正文')).toBeNull())
 expect(screen.queryByText('secret.md')).toBeNull();expect((screen.getByText('下载草稿') as HTMLButtonElement).disabled).toBe(true)
})
it('discards a delayed old-actor GET when focus detects a changed identity',async()=>{
 let actor='a'.repeat(64),finish:((value:unknown)=>void)|undefined
 const request=async(path:string):Promise<any>=>path.endsWith('/editor-identity')?{editorIdentity:actor}:new Promise(resolve=>{finish=resolve})
 render(<LibraryContentEditor docId="file-a" request={request} onClose={()=>{}} onSaved={()=>{}} />)
 await waitFor(()=>expect(finish).toBeDefined());actor='b'.repeat(64);fireEvent(window,new Event('focus'))
 await screen.findByRole('alert');finish!({file,content:btoa('old actor secret'),editorIdentity:'a'.repeat(64)})
 await waitFor(()=>expect(screen.queryByLabelText('Markdown 正文')).toBeNull())
 expect(screen.queryByText('secret.md')).toBeNull()
})
it('retains the hidden draft during transient identity failure and restores it after verification',async()=>{
 let offline=false
 const request=async(path:string):Promise<any>=>{
  if(path.endsWith('/editor-identity')){if(offline)throw new Error('offline');return {editorIdentity:'a'.repeat(64)}}
  return {file,content:btoa('initial'),editorIdentity:'a'.repeat(64)}
 }
 render(<LibraryContentEditor docId="file-a" request={request} onClose={()=>{}} onSaved={()=>{}} />)
 fireEvent.change(await screen.findByLabelText('Markdown 正文'),{target:{value:'precious unsaved draft'}})
 offline=true;fireEvent.focus(window)
 await screen.findByRole('button',{name:'重新验证登录身份'});offline=false
 fireEvent.click(screen.getByRole('button',{name:'重新验证登录身份'}))
 await waitFor(()=>expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).disabled).toBe(false))
 expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).value).toBe('precious unsaved draft')
})

it('failed identity revalidation after a save receipt keeps pending bytes locked until the same save is reconciled',async()=>{
 let offline=false;const writes:string[]=[]
 const request=async(path:string,init?:RequestInit):Promise<any>=>{
  if(path.endsWith('/editor-identity')){if(offline)throw new Error('temporary offline');return {editorIdentity:'a'.repeat(64)}}
  if(init?.method==='PUT'){writes.push(new TextDecoder().decode(init.body as Uint8Array));offline=true;return {editorIdentity:'a'.repeat(64),file:{...file,revision:2,sha256:'b'.repeat(64)}}}
  return {editorIdentity:'a'.repeat(64),file:file,content:btoa('original')}
 }
 render(<LibraryContentEditor docId="file-a" request={request} onClose={()=>{}} onSaved={()=>{}}/>)
 fireEvent.change(await screen.findByLabelText('Markdown 正文'),{target:{value:'first pending draft'}})
 fireEvent.click(screen.getByRole('button',{name:'保存并更新检索'}));await screen.findByRole('button',{name:'重新验证登录身份'})
 offline=false;fireEvent.focus(window)
 await waitFor(()=>expect((screen.getByRole('button',{name:'下载草稿'}) as HTMLButtonElement).disabled).toBe(false))
 expect(writes).toEqual(['first pending draft'])
 expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).disabled).toBe(true)
 expect(screen.getByRole('button',{name:'重试本次保存'})).toBeDefined()
})
it('keeps the immutable draft when a malformed save receipt omits identity',async()=>{
 const writes:RequestInit[]=[]
 const request=async(path:string,init?:RequestInit):Promise<any>=>{
  if(path.endsWith('/editor-identity'))return {editorIdentity:'a'.repeat(64)}
  if(init?.method==='PUT'){writes.push(init);return {file:{...file,revision:2,sha256:'b'.repeat(64)},...(writes.length>1?{editorIdentity:'a'.repeat(64)}:{})}}
  return {file,content:btoa('initial'),editorIdentity:'a'.repeat(64)}
 }
 render(<LibraryContentEditor docId="file-a" request={request} onClose={()=>{}} onSaved={()=>{}} />)
 fireEvent.change(await screen.findByLabelText('Markdown 正文'),{target:{value:'draft awaiting confirmation'}})
 fireEvent.click(screen.getByText('保存并更新检索'));fireEvent.click(await screen.findByRole('button',{name:'重试本次保存'}))
 await screen.findByText(/已保存 v2/)
 expect(writes).toHaveLength(2);expect(writes[1]!.body).toEqual(writes[0]!.body);expect(writes[1]!.headers).toEqual(writes[0]!.headers)
 expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).value).toBe('draft awaiting confirmation')
})

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FlowInputForm } from '../src/client/flow-input-form.tsx'
afterEach(cleanup)
it('submits named business fields with typed values and omits optional blanks', () => {
 const submit = vi.fn()
 render(<FlowInputForm nodeID="review" busy={false} onSubmit={submit} schema={{ type:'object', properties:{ summary:{type:'string',title:'审核摘要'}, count:{type:'integer',title:'数量'}, accepted:{type:'boolean',title:'是否接受'}, channel:{type:'string',enum:['email','chat']}, note:{type:'string'} },required:['summary','count','accepted','channel'] }} />)
 for (const [label,value] of [['审核摘要','确认无误'],['数量','2'],['是否接受','false'],['channel','1']]) fireEvent.change(screen.getByLabelText(label),{target:{value}})
 fireEvent.submit(screen.getByRole('form',{name:'补充材料 review'}))
 expect(submit).toHaveBeenCalledWith({summary:'确认无误',count:2,accepted:false,channel:'chat'})
})
it('keeps complex schemas editable as explicit JSON and rejects malformed input', () => {
 const submit=vi.fn()
 render(<FlowInputForm nodeID="complex" busy={false} onSubmit={submit} schema={{type:'object',properties:{list:{type:'array',items:{type:'string'}}}}} />)
 fireEvent.change(screen.getByLabelText('高级 JSON · complex'),{target:{value:'broken'}})
 fireEvent.submit(screen.getByRole('form'))
 expect(submit).not.toHaveBeenCalled(); expect(screen.getByRole('alert').textContent).toContain('有效 JSON')
 fireEvent.change(screen.getByLabelText('高级 JSON · complex'),{target:{value:'{"list":["report"]}'}})
 fireEvent.submit(screen.getByRole('form')); expect(submit).toHaveBeenCalledWith({list:['report']})
})
it('requires an explicit boolean choice and rejects absent required fields', () => {
 const submit=vi.fn()
 render(<FlowInputForm nodeID="review" busy={false} onSubmit={submit} schema={{type:'object',properties:{ok:{type:'boolean',title:'确认'}},required:['ok']}} />)
 fireEvent.submit(screen.getByRole('form')); expect(submit).not.toHaveBeenCalled(); expect(screen.getByRole('alert').textContent).toContain('请填写确认')
})

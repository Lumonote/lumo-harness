import { expect, it } from 'vitest'
import { DualPluginGateway, LocalDecider, handleMcpMessage } from '../src/index.ts'
import { mcpContent } from '../src/mcp-content.ts'

it('delivers native screenshots and native errors without treating arbitrary tool JSON as MCP content', async () => {
  const events: unknown[] = []
  const gateway = new DualPluginGateway({ decider: new LocalDecider(), runTree: { apply: event => events.push(event) } })
  const content = [{ type: 'image' as const, data: 'AQID', mimeType: 'image/png' }]
  gateway.register({ manifestVersion: 1, id: 'screenshots', title: 'Screenshots', pages: [], tools: ['native_image', 'json_result', 'native_error'].map(name => ({ name, description: 'fixture', action: 'test:read', risk: 'low' as const, parameters: { type: 'object' } })) }, {
    native_image: () => mcpContent({ content, isError: false }), json_result: () => ({ content, isError: true }), native_error: () => mcpContent({ content: [{ type: 'text', text: 'Native denial' }], isError: true }),
  })
  const call = (name: string) => handleMcpMessage(gateway, { realm: 'r', userId: 'u', sessionRef: 's' }, { id: 1, method: 'tools/call', params: { name } })
  expect(await call('native_image')).toMatchObject({ result: { content, isError: false } })
  expect(await call('native_error')).toMatchObject({ result: { content: [{ type: 'text', text: 'Native denial' }], isError: true } })
  expect(events.at(-1)).toMatchObject({ type: 'subagent.end', stopReason: 'error' })
  expect(await call('json_result')).toMatchObject({ result: { content: [{ type: 'text', text: JSON.stringify({ content, isError: true }) }], isError: false } })
})

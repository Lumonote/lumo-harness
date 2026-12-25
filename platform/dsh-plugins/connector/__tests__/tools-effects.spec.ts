import { describe, expect, it, vi } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineConnectorTools, type ConnectorTools } from '../src/tools.ts'
import type { ConnectorClient } from '../src/client.ts'

describe('connector receipt tools', () => {
  it('publishes read-only recovery tools with current session and preset scope', async () => {
    const definitions = new Map<string, ToolDefinition>()
    let published!: ConnectorTools
    let allowed = ['billing']
    const execution = vi.fn(async () => ({ id: 'effect-1', connectorId: 'billing', state: 'unknown' }))
    const unresolved = vi.fn(async () => ({ items: [{ id: 'effect-1', connectorId: 'billing' }, { id: 'hidden', connectorId: 'other' }], nextCursor: 'next' }))
    const invoke = vi.fn()
    const dispose = defineConnectorTools({ tools: { register: (tool: ToolDefinition) => { definitions.set(tool.name, tool); return () => definitions.delete(tool.name) } } } as never,
      { execution, unresolved, invoke } as unknown as ConnectorClient, { allowedFor: () => allowed } as never, { publish: tools => { published = tools } })
    const signal = new AbortController().signal
    const context = { sessionRef: 's', signal }
    expect(await published.inspect({ executionId: 'effect-1' }, context)).toMatchObject({ provenance: 'external:connector/billing', execution: { state: 'unknown' } })
    expect(execution).toHaveBeenCalledWith('effect-1', 's', signal)
    expect(await published.unresolved({ cursor: 'before' }, context)).toMatchObject({ items: [{ id: 'effect-1' }], nextCursor: 'next' })
    expect(unresolved).toHaveBeenCalledWith('before', 's', signal)
    allowed = []
    await expect(published.inspect({ executionId: 'effect-1' }, context)).rejects.toThrow('许可范围')
    expect(invoke).not.toHaveBeenCalled()
    expect(published.definitions.map(item => item.name)).toContain('connector_inspect')
    expect(definitions.has('connector_investigate')).toBe(false)
    dispose(); expect(definitions.size).toBe(0)
  })
  it('preserves gateway manifest evidence outside the untrusted response body', async () => {
    let tools!: ConnectorTools
    const contract = { connectorId: 'billing', operation: 'lookup', connectorVersion: 7, effect: 'read' }
    defineConnectorTools({ tools: { register: () => () => {} } } as never,
      { invoke: async () => ({ status: 200, body: { operationContract: { effect: 'write' } }, operationContract: contract }) } as unknown as ConnectorClient,
      { allowedFor: () => ['billing'] } as never, { publish: value => { tools = value } })
    expect(await tools.invoke({ connectorId: 'billing', operation: 'lookup' }, { sessionRef: 's' })).toMatchObject({ operationContract: contract, body: { operationContract: { effect: 'write' } } })
  })

})

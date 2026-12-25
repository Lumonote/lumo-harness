import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { createHash } from 'node:crypto'
import type { ConnectorTools } from '../../connector/src/tools.ts'

/** Installed by node configuration and intersected with the current preset. */
export interface ThreadToolAction { connectorId: string; operation: string; version: number }
export function validateThreadToolActions(value: unknown): asserts value is ThreadToolAction[] {
  if (!Array.isArray(value) || value.length > 50 || value.some(a => !a || Object.keys(a).some(k => !['connectorId', 'operation', 'version'].includes(k))
    || !/^[A-Za-z0-9._-]{1,128}$/u.test(a.connectorId) || !/^[A-Za-z0-9._:-]{1,128}$/u.test(a.operation)
    || !Number.isSafeInteger(a.version) || a.version < 1) || new Set(value.map(a => `${a.connectorId}:${a.operation}`)).size !== value.length) {
    throw new Error('Thread requires a fixed connector operation and positive manifest version')
  }
}

export function installThreadTools(ctx: Context, agent: AgentHandle['agent'], actions: ThreadToolAction[], tools: ConnectorTools | undefined,
  runId: string, signal: AbortSignal, authorize: () => Promise<void>): void {
  ctx.tools.restrict({ allow: [] })
  const names = actions.length ? ['thread_connector_invoke', 'thread_connector_inspect'] : []
  ctx.tools.guard(exec => !names.includes(exec.name) || exec.agent !== agent ? 'Thread execution does not grant tool access' : undefined)
  if (!actions.length) return
  if (!tools) throw new Error('Thread approved tools require the connector runtime')
  const invocation = tools.definitions.find(d => d.name === 'connector_invoke')
  if (!invocation) throw new Error('Thread connector schema is unavailable')
  ctx.tools.register({ name: names[0]!, description: `执行已批准的固定操作：${JSON.stringify(actions)}。写操作按网关策略等待人工批准，效果保存在动作日志。`,
    parameters: { type: 'object', additionalProperties: false, required: ['connectorId', 'operation'], properties: {
      connectorId: { type: 'string' }, operation: { type: 'string' }, body: {},
      pathParams: { type: 'object', additionalProperties: { type: 'string' } }, query: { type: 'object', additionalProperties: { type: 'string' } },
    } },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const input = structuredClone(args) as Record<string, unknown>
      const action = actions.find(a => a.connectorId === input.connectorId && a.operation === input.operation)
      if (!action || exec.agent !== agent) throw new Error('Thread operation is outside its frozen tool contract')
      await authorize()
      const active = AbortSignal.any([signal, exec.signal])
      active.throwIfAborted()
      const idempotencyKey = `thread-${createHash('sha256').update(JSON.stringify([runId, String(exec.callId)])).digest('hex')}`
      return tools.invoke({ ...input, idempotencyKey, correlationId: runId }, { sessionRef: String(agent.session.id), runId,
        signal: active, expectedConnectorVersion: action.version, authorize })
    },
  })
  ctx.tools.register({ name: names[1]!, description: '核对动作日志中已执行的效果；不会重新执行外部操作。',
    parameters: { type: 'object', required: ['executionId'], additionalProperties: false, properties: { executionId: { type: 'string' } } },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      if (exec.agent !== agent) throw new Error('Thread session mismatch')
      await authorize()
      const result = await tools.inspect(args, { sessionRef: String(agent.session.id), runId, signal: AbortSignal.any([signal, exec.signal]) })
      const effect = (result as { execution?: { connectorId?: string; operation?: string; connectorVersion?: number } }).execution
      if (!actions.some(a => a.connectorId === effect?.connectorId && a.operation === effect.operation && a.version === effect.connectorVersion)) throw new Error('Effect is outside the frozen Thread contract')
      return result
    },
  })
}

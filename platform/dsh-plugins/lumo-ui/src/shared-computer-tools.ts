/** Native computer tools are delivered to ACP with exact member identity and the existing human consent path. */
import type { Context } from '@deepseek-ai/cordis'
import type { AcpEngines } from '../../acp-engines/src/embed.ts'
import type { EngineHostOptions, SessionSummary } from '../../acp-engines/src/engine-host.ts'
import type { LumoComputerUseService } from '../../computer-use/src/index.ts'
import type { Caller, DualHost } from '../../dual-plugins/src/index.ts'
import { mcpContent } from '../../dual-plugins/src/mcp-content.ts'

interface Config { realm: string; userId: string; projectId?: string; deploymentMode: string }

export function computerSessionActivity(ctx: Context, session: SessionSummary, activity: Parameters<NonNullable<EngineHostOptions['onSessionActivity']>>[1]): void {
  const service = ctx.get('lumoComputerUse') as LumoComputerUseService | undefined
  if (!service) return
  if (activity === 'turn.started') service.external.startTurn({ id: session.id, cwd: session.cwd })
  else void (activity === 'session.closed' ? service.external.closeSession(session.id) : service.external.endTurn(session.id)).catch(error => ctx.logger.warn(`成员电脑操作清理失败：${String(error)}`))
}

export function installSharedComputerTools(ctx: Context, host: DualHost | undefined, config: Config, engines: () => AcpEngines | undefined): void {
  if (!host?.mcp || config.deploymentMode !== 'local') return
  const bound = (caller: Caller) => {
    if (caller.realm !== config.realm || caller.userId !== config.userId || (caller.projectId || undefined) !== (config.projectId || undefined) || !caller.sessionRef) throw Error('电脑操作调用身份与当前宿主不匹配')
    const scope = { realm: config.realm, userId: config.userId, ...(config.projectId ? { projectId: config.projectId } : {}) }
    const session = engines()?.host.get(caller.sessionRef, scope)
    if (!session || session.state !== 'running') throw Error('COMPUTER_USE_TURN_NOT_RUNNING')
    return session
  }
  ctx.inject(['lumoComputerUse', 'computerUse'], scope => {
    const service = scope.get('lumoComputerUse') as LumoComputerUseService
    // The registry exists before a driver registers. Resolve readiness per call so late-loaded drivers work.
    const readySession = (caller: Caller) => {
      const session = bound(caller)
      const provider = (scope.get('computerUse') as { providerName?: string }).providerName
      if (provider !== 'dsh-cua' && !(provider === 'lumo-cua-windows' && (scope.get('lumoWindowsComputerUse') as { available?: boolean } | undefined)?.available)) throw Error('COMPUTER_USE_PROVIDER_UNAVAILABLE')
      return session
    }
    scope.effect(() => host.gateway.register({ manifestVersion: 1, id: 'computer-use-shared', title: '本机电脑操作', pages: [], tools: [
      { name: 'computer_use_reference', description: '读取本成员可用的电脑操作工具、准确参数和原生使用说明。每轮首次调用电脑操作前必须读取，按返回的工具名与参数调用 computer_use_call；没有返回的能力不可猜测。', parameters: { type: 'object', properties: {}, additionalProperties: false }, action: 'computer:reference', risk: 'low', approval: 'never', channels: ['acp'] },
      { name: 'computer_use_call', description: '执行 computer_use_reference 返回的一个原生电脑工具。需要人先在共享工具面板授权本成员；原生应用/系统输入确认单独返回本成员审批。观察、操作后用新状态核验；停止/回合结束即取消，不可自动重试副作用。', parameters: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name', 'arguments'], additionalProperties: false }, action: 'computer:interact', risk: 'high', approval: 'auto', channels: ['acp'] },
    ] }, {
      computer_use_reference: (_args, context) => service.external.reference(readySession(context.caller).id, context.signal),
      computer_use_call: async (args, context) => mcpContent(await service.external.execute(readySession(context.caller).id, args.name as string, args.arguments as Record<string, unknown>, context.signal)),
    }), 'lumo: shared native computer tools')
    const pending = new Set<string>()
    scope.on('user-questions/request', async (request, next) => {
      const id = service.external.sessionFor(request.agent)
      if (!id) return next()
      const session = bound({ ...config, sessionRef: id, channel: 'acp' }), runtime = engines()
      if (!runtime) throw Error('COMPUTER_USE_RUNTIME_UNAVAILABLE')
      const answers = []
      for (const question of request.questions) {
        if (question.intent?.kind !== 'approval' || question.multiSelect || !question.options?.length) throw Error('COMPUTER_USE_APPROVAL_UNSUPPORTED')
        const intent = question.intent
        const options = question.options.map((option, i) => ({ optionId: `native-${i}`, name: option.label, kind: option.label === intent.reject ? 'reject_once' as const : 'allow_once' as const }))
        const ask = runtime.asks.request({ ...config, lumoSessionId: id, engineId: '电脑操作' }, session.engineSessionId, { sessionId: session.engineSessionId, toolCall: { toolCallId: `computer-${question.id}`, title: question.question, kind: 'execute' }, options }, question.detail ?? question.question)
        pending.add(ask.ask.id)
        const abort = () => { runtime.asks.cancel(ask.ask.id) }
        request.signal?.addEventListener('abort', abort, { once: true })
        if (request.signal?.aborted) abort()
        try {
          const response = await ask.response
          if (response.outcome.outcome !== 'selected') throw Error('COMPUTER_USE_APPROVAL_CANCELLED')
          const optionId = response.outcome.optionId
          const option = options.find(option => option.optionId === optionId)
          if (!option) throw Error('COMPUTER_USE_APPROVAL_INVALID')
          answers.push({ id: question.id, selected: [option.name] })
        } finally { request.signal?.removeEventListener('abort', abort); pending.delete(ask.ask.id) }
      }
      return { answers }
    }, { prepend: true })
    scope.effect(() => () => { for (const id of pending) engines()?.asks.cancel(id) }, 'lumo: member native computer approvals')
  })
}

import { readJson, writeJson, type ApiRequest } from './http-runtime.ts'
import { malformed, type LoadSources, type SourceOperations, type SourceTrace } from './task-source-operations.ts'

const validSession = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.:@/-]{1,256}$/u.test(id)

// Chat and settings use separate, strictly bound approval endpoints. Neither
// accepts a target, an operation or new inputs alongside a confirmation.
export async function handleSourceAction(ctx: ApiRequest, id: string, stage: string, load: LoadSources,
  operations: SourceOperations, trace: SourceTrace) {
  const { res, req, identity } = ctx
  const send = (data: unknown) => { writeJson(res, 200, data); return true }
  const max = stage === 'pending' ? 36 * 1024 : stage === 'prepare' ? 16 * 1024 : 1024
  const body = await readJson(req, max).catch(() => undefined)
  if (!body) throw malformed()
  const disconnected = () => res.destroyed || req.aborted
  if (stage === 'pending' || stage === 'answer') {
    const channel = body['channel']
    if (channel !== 'platform' && channel !== 'acp') throw malformed()
    if (stage === 'pending') {
      const ids = body['sessionIds']
      if (Object.keys(body).length !== 2 || !Array.isArray(ids) || !ids.length || ids.length > 128 || !ids.every(validSession)) throw malformed()
      // An idle UI poll is not an operation. Creation and every decision on
      // a ticket are logged by the queue, independently of poll frequency.
      return send({ previews: operations.list(identity, channel, ids) })
    }
    const sessionId = body['sessionId']
    if (!validSession(sessionId)) throw malformed()
    const message = await operations.answer(identity, undefined, stage, body, load, trace, disconnected, { sessionId, channel })
    return send({ message })
  }
  if (stage === 'prepare') {
    if (typeof body['action'] !== 'string' || Object.keys(body).some(key => !['action', 'input'].includes(key))) throw malformed()
    const registry = await load()
    return send(operations.prepare(identity, registry, id, body['action'], body['input'], trace))
  }
  const message = await operations.answer(identity, id, stage, body, load, trace, disconnected)
  return send(stage === 'cancel' ? { ok: true } : { message })
}

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'
import type { AgentTeamsQuality } from '../../agent-teams/src/quality.ts'
import { parseQualityPolicy } from '../../agent-teams/eval/gate.ts'
import { artifactDigest } from '../../agent-teams/eval/schema.ts'

export type TeamQualityService = Pick<AgentTeamsQuality, 'scope' | 'catalog' | 'start' | 'cancel' | 'list' | 'report' | 'recommend'>
export type TeamQualityCatalog = ReturnType<TeamQualityService['catalog']> & { scope: ReturnType<TeamQualityService['scope']> }
export type TeamQualityReport = Awaited<ReturnType<TeamQualityService['report']>> & {
  policyBinding: { suite_digest: string; configuration_id: string; configuration_digest: string }
}
export type TeamQualityRecommendation = Awaited<ReturnType<TeamQualityService['recommend']>>
const base = '/lumo/api/team-quality'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
class InputError extends Error {}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('请求必须是 JSON 对象')
  return value as Record<string, unknown>
}
function fields(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) throw new InputError('请求包含缺失或不允许的字段')
}
function text(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new InputError('评测标识无效')
  return value
}
function status(error: unknown): number {
  if (error instanceof InputError || error instanceof SyntaxError) return 400
  const detail = error instanceof Error ? error.message : ''
  if (/too large|exceeds.*limit|body.*limit/iu.test(detail)) return 413
  if (detail === 'Unknown quality collection') return 404
  if (/conflict|concurrent|owns this scope|lease expired|receipt changed/iu.test(detail)) return 409
  if (/authority|authorization|unauthorized|forbidden|403/iu.test(detail)) return 403
  if (/unavailable|requires durable storage|requires atomic persistent records|storage is closed/iu.test(detail)) return 503
  if (/policy|baseline|suite digest|configuration|repetitions|UUID/iu.test(detail)) return 400
  return 500
}

/** Only the BFF's verified principal can reach this fixed-scope service. */
export async function handleTeamQualityRoutes(req: IncomingMessage, res: ServerResponse, deps: {
  identity: RequestIdentity
  quality?: TeamQualityService | undefined
  readBody: (req: IncomingMessage, limit?: number) => Promise<Buffer>
  writeJson: (res: ServerResponse, status: number, value: unknown) => void
}): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://lumo.local')
  if (url.pathname !== base && !url.pathname.startsWith(base + '/')) return false
  const { identity, quality, writeJson, readBody } = deps
  res.setHeader('cache-control', 'no-store')
  const reject = (code: number, error: string) => { writeJson(res, code, { error }); return true }
  if (!identity.roles.some(role => ['platform_admin', 'realm_admin', 'admin'].includes(role))) return reject(403, '团队质量评测仅对管理员开放')
  if (!quality) return reject(503, '团队质量评测服务未装配')
  const scope = quality.scope()
  if (scope.realm !== identity.realm || scope.ownerUserId !== identity.userId) return reject(403, '当前身份不能访问此评测服务')
  if (!scope.projectId) return reject(503, '团队质量评测尚未绑定项目')
  if (url.searchParams.size) return reject(400, '评测路由不接受查询参数或范围覆盖')
  const path = url.pathname.slice(base.length)
  const record = path.match(/^\/collections\/([^/]+)(\/cancel)?$/u)
  const known = ['/catalog', '/collections', '/recommendations'].includes(path) || record !== null
  if (!known) return reject(404, '未知团队质量评测接口')
  if (record && !uuid.test(record[1]!)) return reject(400, '评测标识无效')
  const method = path === '/collections' ? ['GET', 'POST'] : path === '/recommendations' || record?.[2] ? ['POST'] : ['GET']
  if (!method.includes(req.method ?? '')) return reject(405, '请求方法不受支持')
  try {
    const payload = async (empty = false) => {
      const raw = await readBody(req, 64 << 10)
      return object(raw.length === 0 && empty ? {} : JSON.parse(raw.toString('utf8')))
    }
    if (path === '/catalog') writeJson(res, 200, { ...quality.catalog(), scope })
    else if (path === '/collections' && req.method === 'GET') writeJson(res, 200, await quality.list())
    else if (path === '/collections') {
      const body = await payload()
      fields(body, ['id', 'suiteId', 'configurationId', 'repetitions'])
      const id = text(body.id, uuid), suiteId = text(body.suiteId, identifier), configurationId = text(body.configurationId, identifier)
      if (!Number.isSafeInteger(body.repetitions) || (body.repetitions as number) < 1 || (body.repetitions as number) > 20) throw new InputError('重复次数必须是 1 至 20 的整数')
      const catalog = quality.catalog()
      if (!catalog.suites.some(suite => suite.id === suiteId) || !catalog.configurations.some(configuration => configuration.id === configurationId)) throw new InputError('请选择当前服务目录中的套件与配置')
      const collection = await quality.start({ id, suiteId, configurationId, repetitions: body.repetitions as number })
      res.setHeader('location', `${base}/collections/${id}`)
      writeJson(res, collection.state === 'running' ? 202 : 200, collection)
    } else if (path === '/recommendations') {
      const body = await payload()
      fields(body, ['candidateId', 'policy'], ['baselineId'])
      const candidateId = text(body.candidateId, uuid), baselineId = body.baselineId === undefined ? undefined : text(body.baselineId, uuid)
      let policy
      try { policy = parseQualityPolicy(body.policy) } catch (error) { throw new InputError(error instanceof Error ? error.message : '质量政策无效') }
      if ((policy.baseline !== null) !== (baselineId !== undefined)) throw new InputError('基线记录必须与质量政策一致')
      writeJson(res, 200, await quality.recommend({ candidateId, ...(baselineId ? { baselineId } : {}), policy }))
    } else if (record?.[2]) {
      fields(await payload(true), [])
      writeJson(res, 200, await quality.cancel(record[1]!))
    } else {
      const report = await quality.report(record![1]!)
      writeJson(res, 200, { ...report, policyBinding: { suite_digest: report.collection.suiteDigest,
        configuration_id: report.collection.configuration.id, configuration_digest: artifactDigest(report.collection.configuration) } })
    }
  } catch (error) {
    const code = status(error)
    writeJson(res, code, { error: code === 500 ? '团队质量评测服务暂时无法处理请求' : error instanceof Error ? error.message : '团队质量评测请求失败' })
  }
  return true
}

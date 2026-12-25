/**
 * subagent-remote 的 HTTP 客户端:父节点对 Scheduler 放置/终态、承载节点 start/stop
 * 的出站调用(fetch 风格照 connector/src/client.ts:超时合并、结构化错误优先、
 * 非结构化按状态映射;错误归因分两族 —— Scheduler 域外语义与基础设施走平台
 * `RemoteSubagentError`,承载节点 wire 失败走平台 `SeamError`,code 透传由调用方定夺重试)。
 */
import { RemoteSubagentError } from './error.ts'
import { SeamError } from '../../../shared/seam-contracts/errors.ts'
import { codeForStatus, type SeamErrorCode } from '../../../shared/seam-contracts/remote.ts'
import type { ChildResultBody, StartChildRequest, StartChildFail } from '../../../shared/seam-contracts/subagent-host.ts'
import { setTimeout as delay } from 'node:timers/promises'

/** 单次调用超时(控制面内网调用;过短误杀健康节点,undici 默认 300s 又太长)。 */
const TIMEOUT_MS = 30_000

/**
 * Scheduler 放置:`POST {schedulerUrl}/v1/placements`(X-Lumo-Realm 头)。
 * 201 → node_id; 202 → poll the durable placement until assigned or cancelled.
 * 其它 → 基础设施 `RemoteSubagentError`(服务端错误码透传)。
 */
export interface PlacementResult {
  nodeId: string
  attempt: number
}

export async function postPlacement(opts: {
  base: string
  realm: string
  childId: string
  clusterId?: string
  controlPlaneToken?: string
  signal?: AbortSignal
  requires?: { key: string }[]
  avoidNodes?: string[]
  requiredNodeId?: string
  placementTimeoutMs?: number
  pollIntervalMs?: number
}): Promise<PlacementResult> {
  const signal = AbortSignal.any([...(opts.signal ? [opts.signal] : []), AbortSignal.timeout(opts.placementTimeoutMs ?? 120_000)])
  const res = await rawFetch(`${opts.base}/v1/placements`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-lumo-realm': opts.realm, ...(opts.controlPlaneToken ? { Authorization: `Bearer ${opts.controlPlaneToken}` } : {}) },
    body: JSON.stringify({ task_id: opts.childId, cluster_id: opts.clusterId ?? '', requires: opts.requires ?? [], priority: 0, ...(opts.requiredNodeId ? { required_node_id: opts.requiredNodeId } : {}), ...(opts.avoidNodes?.length ? { avoid_nodes: opts.avoidNodes } : {}) }),
    signal,
  })
  if (res.status === 202) {
    for (;;) {
      const placement = await getPlacement({ ...opts, signal })
      if (placement.state === 'PLACED' || placement.state === 'RUNNING') return parseAssignment(placement)
      if (placement.state !== 'PENDING') throw new RemoteSubagentError(`Queued child ended before dispatch: ${placement.state}`, 'REMOTE_PLACEMENT_CANCELLED')
      await delay(opts.pollIntervalMs ?? 250, undefined, { signal })
    }
  }
  if (res.status !== 201) {
    const detail = await schedulerErrorOf(res)
    throw new RemoteSubagentError(
      `Scheduler 放置失败(HTTP ${res.status})${detail.message !== undefined ? `: ${detail.message}` : ''}`,
      detail.error ?? 'internal',
    )
  }
  const placement = await res.json() as Record<string, unknown>
  // Scheduler replays durable terminal placements as 201, too.
  if (placement['state'] !== undefined && !['PLACED', 'RUNNING'].includes(String(placement['state']))) {
    throw new RemoteSubagentError(`Child ended before dispatch: ${placement['state']}`, 'REMOTE_PLACEMENT_CANCELLED')
  }
  return parseAssignment(placement)
}

function parseAssignment(body: Record<string, unknown>): PlacementResult {
  const nodeId = body['node_id']
  const attempt = body['attempt']
  const nodeIdBad = typeof nodeId !== 'string' || nodeId === ''
  const attemptBad = typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1
  if (nodeIdBad || attemptBad) {
    // 逐字段列名:两个字段共用一条「缺 node_id」的文案时,缺的是 attempt 也会把排查引向 node_id。
    const missing = [nodeIdBad ? 'node_id' : '', attemptBad ? 'attempt(正整数)' : ''].filter((f) => f !== '')
    throw new RemoteSubagentError(`Scheduler 201 应答缺 ${missing.join('、')}(收到 ${JSON.stringify(body)})`, 'internal')
  }
  return { nodeId, attempt }
}

export interface PlacementIdentity { base: string; realm: string; childId: string; controlPlaneToken?: string; signal?: AbortSignal }
export async function getPlacement(opts: PlacementIdentity): Promise<Record<string, unknown>> {
  const res = await rawFetch(`${opts.base}/v1/placements/${encodeURIComponent(opts.childId)}`, {
    headers: schedulerHeaders(opts), signal: opts.signal,
  })
  if (!res.ok) throw new RemoteSubagentError(`Scheduler placement query failed (HTTP ${res.status})`, 'PLACEMENT_QUERY_FAILED')
  return await res.json() as Record<string, unknown>
}

/** Read-only lookup used to decide whether an unregistered continuation ID is reusable. */
export async function findPlacement(opts: PlacementIdentity): Promise<Record<string, unknown> | undefined> {
  const res = await rawFetch(`${opts.base}/v1/placements/${encodeURIComponent(opts.childId)}`, {
    headers: schedulerHeaders(opts), signal: opts.signal,
  })
  if (res.status === 404) { await res.body?.cancel(); return undefined }
  if (!res.ok) throw new RemoteSubagentError(`Scheduler placement query failed (HTTP ${res.status})`, 'PLACEMENT_QUERY_FAILED')
  return await res.json() as Record<string, unknown>
}

/** Cancellation is durable server-side; a 202 remains pending until the host settles. */
export async function cancelPlacement(opts: PlacementIdentity & { attempt?: number; nodeId?: string }): Promise<boolean> {
  const res = await rawFetch(`${opts.base}/v1/tasks/${encodeURIComponent(opts.childId)}/cancel`, {
    method: 'POST', headers: schedulerHeaders(opts),
    body: JSON.stringify({ ...(opts.attempt ? { attempt: opts.attempt, node_id: opts.nodeId } : {}) }),
  })
  if (res.status === 404) return true
  if (!res.ok) throw new RemoteSubagentError(`Scheduler cancellation failed (HTTP ${res.status})`, 'PLACEMENT_CANCEL_FAILED')
  const body = await res.json() as Record<string, unknown>
  return ['ABORTED', 'COMPLETED', 'FAILED', 'LOST'].includes(String(body.state))
}

function schedulerHeaders(opts: Pick<PlacementIdentity, 'realm' | 'controlPlaneToken'>): Record<string, string> {
  return { 'content-type': 'application/json', 'x-lumo-realm': opts.realm,
    ...(opts.controlPlaneToken ? { Authorization: `Bearer ${opts.controlPlaneToken}` } : {}) }
}

/**
 * 承载 start:`POST {nodeUrl}/subagent/start`(realm + 令牌头)。
 * 200 → 成功;StartChildFail → `SeamError`(code 透传,重试与否由 code 定);
 * 非结构化错误 → 按状态映射(codeForStatus)。
 */
export async function postChildStart(opts: {
  base: string
  realm: string
  token?: string
  request: StartChildRequest
  signal?: AbortSignal
}): Promise<void> {
  const res = await rawFetch(`${opts.base}/subagent/start`, {
    method: 'POST',
    headers: jsonHeaders(opts.realm, opts.token),
    body: JSON.stringify(opts.request),
    signal: opts.signal,
  })
  if (res.ok) return
  const fail = await startChildFailOf(res)
  throw new SeamError(codeOf(fail?.code, res.status), fail?.message ?? `承载节点返回 ${res.status}`)
}

/** 承载 stop:`POST {nodeUrl}/subagent/stop`。幂等由承载侧保证(未知 runId 也 200)。 */
export async function postChildStop(opts: {
  base: string
  realm: string
  token?: string
  childId: string
  attempt?: number
  nodeId?: string
}): Promise<void> {
  const res = await rawFetch(`${opts.base}/subagent/stop`, {
    method: 'POST',
    headers: jsonHeaders(opts.realm, opts.token),
    body: JSON.stringify({ childId: opts.childId, attempt: opts.attempt, nodeId: opts.nodeId }),
  })
  if (res.ok) return
  const fail = await startChildFailOf(res)
  throw new SeamError(codeOf(fail?.code, res.status), fail?.message ?? `承载节点返回 ${res.status}`)
}

/**
 * 拒绝码归因:承载侧 StartChildFail.code 透传(平台 SeamError 族);
 * 通不过边界校验的宿主在 `codeOf` 内被归为 `internal`(未知状态一律当作 internal,不猜)。
 */
function codeOf(wireCode: string | undefined, status: number): SeamErrorCode {
  if (status === 401 || status === 403) return 'forbidden'
  const mapped = wireCode ?? codeForStatus(status)
  if (mapped === 'forbidden' || mapped === 'invalid' || mapped === 'unavailable'
    || mapped === 'timeout' || mapped === 'internal' || mapped === 'capability_unavailable') {
    return mapped
  }
  return 'internal'
}

/**
 * Scheduler 终态上报:`POST {schedulerUrl}/v1/tasks/{childId}/result`。
 * 回调接收器必须等待确认；失败交由承载侧持久回执重试。
 */
export async function postTerminalState(opts: {
  base: string
  realm: string
  childId: string
  state: string
  attempt?: number
  nodeId?: string
  controlPlaneToken?: string
}): Promise<void> {
  if (!Number.isSafeInteger(opts.attempt) || !opts.attempt || !opts.nodeId) {
    throw new RemoteSubagentError('Scheduler result requires the original attempt and execution node', 'RESULT_IDENTITY_MISSING')
  }
  const res = await rawFetch(`${opts.base}/v1/tasks/${encodeURIComponent(opts.childId)}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-lumo-realm': opts.realm, ...(opts.controlPlaneToken ? { Authorization: `Bearer ${opts.controlPlaneToken}` } : {}) },
    body: JSON.stringify({ state: opts.state, attempt: opts.attempt, node_id: opts.nodeId }),
  })
  if (res.status === 204) return
  if (res.ok) {
    // The Scheduler returns its current placement even when a stale attempt or
    // conflicting terminal update changed no rows. HTTP success alone is not
    // confirmation that this execution's receipt was accepted.
    const placement = await res.json().catch(() => undefined) as Record<string, unknown> | undefined
    if (placement?.task_id === opts.childId && placement.realm === opts.realm
      && placement.attempt === opts.attempt && placement.node_id === opts.nodeId && placement.state === opts.state) return
    throw new RemoteSubagentError('Scheduler did not confirm this execution result', 'RESULT_NOT_CONFIRMED')
  }
  const detail = await schedulerErrorOf(res)
  throw new RemoteSubagentError(
    `Scheduler 终态上报失败(HTTP ${res.status})${detail.message !== undefined ? `: ${detail.message}` : ''}`,
    detail.error ?? 'internal',
  )
}

/** 回执体 → Scheduler 终态词表(scheduler-tasks.state 闭集 COMPLETED/FAILED/ABORTED)。 */
export function terminalStateOf(body: ChildResultBody): string {
  if (!body.ok) return 'FAILED'
  switch (body.stopReason) {
    case 'completed': return 'COMPLETED'
    case 'aborted': return 'ABORTED'
    // error/max-tokens/refusal 都是任务层面的失败结局;缺省 stopReason 不猜成功
    default: return 'FAILED'
  }
}

function jsonHeaders(realm: string, token?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-lumo-realm': realm,
    ...(token !== undefined ? { 'x-lumo-seam-token': token } : {}),
  }
}

/**
 * 通用出站取回:超时(AbortSignal.timeout)与网络层失败分类 ——
 * 超时 → `timeout`(可重试);连接失败/DNS → `unavailable`(可重试,遥感熔断)。
 */
async function rawFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(TIMEOUT_MS)]) })
  } catch (e) {
    if (init.signal?.aborted) throw init.signal.reason
    if (e instanceof DOMException && e.name === 'TimeoutError') {
      throw new SeamError('timeout', `调用 ${url} 超时(${TIMEOUT_MS}ms)`)
    }
    throw new SeamError('unavailable', `调用 ${url} 失败: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 解析 StartChildFail(承载侧 wire 的 ok:false 信封);非该形状返回 undefined(不猜)。 */
async function startChildFailOf(res: Response): Promise<StartChildFail | undefined> {
  try {
    const body = (await res.json()) as Record<string, unknown>
    if (body['ok'] === false && typeof body['code'] === 'string' && typeof body['message'] === 'string') {
      return { ok: false, code: body['code'], message: body['message'] }
    }
  } catch {
    /* 非 JSON:回退状态映射 */
  }
  return undefined
}

/** 解析 Scheduler 错误体(Go writeError 的 {error, message});不可解析 → 不反馈细节。 */
async function schedulerErrorOf(res: Response): Promise<{ error?: string; message?: string }> {
  try {
    const body = (await res.json()) as Record<string, unknown>
    return {
      ...(typeof body['error'] === 'string' ? { error: body['error'] } : {}),
      ...(typeof body['message'] === 'string' ? { message: body['message'] } : {}),
    }
  } catch {
    return {}
  }
}

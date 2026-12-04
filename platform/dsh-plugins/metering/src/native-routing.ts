import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionModelBillingRoute } from '../../../shared/seam-contracts/model-billing.ts'

export interface NativeDeployment extends SessionModelBillingRoute {
  id: string
  tenantAllowlist: string[]
  capabilities: Array<'chat' | 'tools' | 'vision' | 'audio' | 'structured-output'>
  enabled: boolean
  healthy: boolean
  approvedFallback?: boolean
}
export interface NativeModelRoute {
  provider: string
  model: string
  policy?: 'priority' | 'price' | 'latency'
  deployments: NativeDeployment[]
}

/** Native adapters keep their own transport; each selected deployment re-enters
 * the real llm/stream metering hook with its independently approved route. */
export async function* routeNative(
  options: GenerateOptions,
  route: NativeModelRoute,
  tenant: string,
  approved: readonly SessionModelBillingRoute[] | undefined,
  available: (id: string) => Promise<boolean>,
  outcome: (id: string, failed: boolean, latencyMs: number) => Promise<void>,
  dispatch: (options: GenerateOptions, deployment: NativeDeployment) => AsyncIterable<StreamChunk>,
  score: (deployment: NativeDeployment, policy: 'price' | 'latency') => Promise<number> = async () => Number.POSITIVE_INFINITY,
): AsyncIterable<StreamChunk> {
  if (!tenant || !approved) throw new Error('metering: native routing requires trusted tenant and Session model routes')
  const required = ['chat', ...options.tools?.length ? ['tools'] : [], ...mediaCapabilities(options.messages)]
  const policy = route.policy ?? 'priority'
  if (!['priority', 'price', 'latency'].includes(policy)) throw new Error('metering: invalid routing policy')
  const candidates: Array<{ deployment: NativeDeployment; index: number; score: number }> = []
  for (const [index, deployment] of route.deployments.entries()) {
    if (index > 0 && !deployment.approvedFallback) continue
    if (!deployment.enabled || !deployment.healthy || !deployment.tenantAllowlist.includes(tenant) || !required.every(c => deployment.capabilities.includes(c as 'chat')) ||
      !approved.some(r => r.provider === deployment.provider && r.model === deployment.model && r.billingModel === deployment.billingModel) || !await available(deployment.id)) continue
    candidates.push({ deployment, index, score: policy === 'priority' ? index : await score(deployment, policy) })
  }
  candidates.sort((a, b) => a.score - b.score || a.index - b.index)
  let failure: unknown
  for (const [attempt, { deployment }] of candidates.entries()) {
    if (attempt > 0 && !deployment.approvedFallback) continue
    const startedAt = performance.now()
    let emitted = false, retry = false, failed = false
    try {
      for await (const chunk of dispatch({ ...options, provider: deployment.provider, model: deployment.model }, deployment)) {
        if (chunk.type === 'finish' && chunk.reason.kind === 'error') failed = true
        if (!emitted && chunk.type === 'finish' && chunk.reason.kind === 'error') {
          retry = true; failure = chunk.reason.failure; break
        }
        emitted = true
        yield chunk
      }
      await outcome(deployment.id, failed, performance.now() - startedAt)
      if (!retry) return
    } catch (error) {
      await outcome(deployment.id, true, performance.now() - startedAt)
      if (emitted || options.signal?.aborted) throw error
      // Admission errors must not turn into alternate authorization paths.
      throw error
    }
  }
  throw new Error(`metering: approved native deployments unavailable${failure ? ' after provider failure' : ''}`)
}

function mediaCapabilities(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const child of value) mediaCapabilities(child, found)
  else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (['image', 'image_url', 'input_image'].includes(String(record.type))) found.add('vision')
    if (['audio', 'input_audio', 'output_audio'].includes(String(record.type))) found.add('audio')
    for (const child of Object.values(record)) mediaCapabilities(child, found)
  }
  return found
}

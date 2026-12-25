import { expect, it, vi } from 'vitest'
import { SessionMeterRegistry } from '../../../shared/seam-contracts/meter-attribution.ts'

it('retries durable revocation without restoring authority or revoking a newer binding', async () => {
  let resolveRetry!: () => void
  const revokeParent = vi.fn().mockRejectedValueOnce(new Error('database unavailable')).mockImplementationOnce(() => new Promise<void>(resolve => { resolveRetry = resolve }))
  const registry = new SessionMeterRegistry({ issue: vi.fn(), adopt: vi.fn(), release: vi.fn(), assertActive: vi.fn(), revokeParent })
  const binding = { context: { userId: 'u', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'f' }, traceId: 'run' }
  const release = registry.bind('s', binding), captured = registry.capture('s')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const first = release()
    expect(registry.resolve('s')).toBeUndefined()
    await expect(first).rejects.toThrow('database unavailable')
    await expect(captured.assertCurrent()).rejects.toThrow('revoked')
    expect(() => registry.bind('s', binding)).toThrow('revocation is still pending')
    const retry = release()
    expect(release()).toBe(retry)
    await vi.waitFor(() => expect(revokeParent).toHaveBeenCalledTimes(2))
    resolveRetry(); await retry
    registry.bind('s', binding)
    await release()
    expect(revokeParent).toHaveBeenCalledTimes(2)
    expect(registry.resolve('s')).toMatchObject(binding)
  } finally { log.mockRestore() }
})

it('shares recovery cleanup with the original release and revokes after a fresh-process restart', async () => {
  const revokeParent = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
  const store = { issue: vi.fn(), adopt: vi.fn(), release: vi.fn(), assertActive: vi.fn(), revokeParent }
  const registry = new SessionMeterRegistry(store)
  const identity = { context: { userId: 'u', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'f' }, traceId: 'trace' }
  const release = registry.bind('s', identity)
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await expect(registry.revoke('s')).rejects.toThrow('offline')
    expect(registry.resolve('s')).toBeUndefined()
    await release()
    expect(revokeParent).toHaveBeenCalledTimes(2)
    registry.bind('s', identity)
    await release()
    expect(registry.resolve('s')).toMatchObject(identity)
    expect(revokeParent).toHaveBeenCalledTimes(2)
    const restarted = new SessionMeterRegistry(store)
    await restarted.revoke('s')
    await restarted.revoke('s')
    expect(revokeParent).toHaveBeenCalledTimes(3)
  } finally { log.mockRestore() }
})

import type { MeterContext } from './metering.ts'
import type { SessionModelBillingRoute } from './model-billing.ts'

/** Installed by trusted execution code, never by a prompt or model tool. */
export interface SessionMeterAttribution {
  context: Pick<MeterContext, 'userId' | 'projectId' | 'agentId' | 'componentId' | 'feature'>
  traceId: string
  /** Root task monetary pool, installed only by trusted binding code. */
  budgetScopeRef?: string
  /** Present only for explicit dynamic model selection; every native call must
   * match a route and acquire its current enabled pricing-registry quote. */
  modelRoutes?: SessionModelBillingRoute[]
}

export interface MeterDelegationRef { id: string }
/** A pending grant is still single use. Only a trusted coordinator sees its deadline. */
export interface PendingMeterGrant extends MeterDelegationRef { childSession: string; expiresAt: string }
export interface MeterDelegationStore {
  issue(realm: string, parentSession: string, childSession: string, attribution: SessionMeterAttribution): Promise<MeterDelegationRef & { expiresAt?: string }>
  replacePending?(realm: string, parentSession: string, previous: PendingMeterGrant, childSession: string, attribution: SessionMeterAttribution): Promise<PendingMeterGrant>
  adopt(ref: MeterDelegationRef, realm: string, parentSession: string, childSession: string): Promise<SessionMeterAttribution>
  assertActive(ref: MeterDelegationRef): Promise<void>
  release(ref: MeterDelegationRef): Promise<void>
  revokeParent?(sessionRef: string): Promise<void>
}
export interface SessionMeterScope {
  /** Release removes local authority immediately. Await durable revocation and
   * retry the same release after failure; completion is idempotent. */
  bind(sessionRef: string, attribution: SessionMeterAttribution): () => void | Promise<void>
  /** Trusted cleanup/recovery: revoke even when no local binding survived restart. */
  revoke?(sessionRef: string): Promise<void>
  resolve(sessionRef: string): SessionMeterAttribution | undefined
  capture?(sessionRef: string): { attribution: SessionMeterAttribution | undefined; assertCurrent(): Promise<void> }
  delegate?(realm: string, parentSession: string, childSession: string): Promise<MeterDelegationRef | undefined>
  delegatePending?(realm: string, parentSession: string, childSession: string, previous?: PendingMeterGrant): Promise<PendingMeterGrant>
  adopt?(ref: MeterDelegationRef, realm: string, parentSession: string, childSession: string): Promise<() => Promise<void>>
}

interface Revocation { complete: boolean; attempt?: Promise<void> }

export class SessionMeterRegistry implements SessionMeterScope {
  private readonly bindings = new Map<string, SessionMeterAttribution>()
  private readonly validators = new Map<string, () => Promise<void>>()
  private readonly revocations = new Map<string, Revocation>()
  private readonly bindingRevocations = new WeakMap<SessionMeterAttribution, Revocation>()
  constructor(private readonly delegations?: MeterDelegationStore, private readonly ready: Promise<unknown> = Promise.resolve()) {}

  capture(sessionRef: string): { attribution: SessionMeterAttribution | undefined; assertCurrent(): Promise<void> } {
    const binding = this.bindings.get(sessionRef)
    return {
      attribution: binding === undefined ? undefined : structuredClone(binding),
      assertCurrent: async () => {
        if (this.bindings.get(sessionRef) !== binding) throw new Error('metering: Session authority was revoked or changed')
        await this.validators.get(sessionRef)?.()
        if (this.bindings.get(sessionRef) !== binding) throw new Error('metering: Session authority was revoked or changed')
      },
    }
  }

  async delegate(realm: string, parentSession: string, childSession: string): Promise<MeterDelegationRef | undefined> {
    const captured = this.capture(parentSession)
    await this.ready
    if (!captured.attribution) return undefined
    if (!this.delegations) throw new Error('metering: durable delegation is unavailable')
    await captured.assertCurrent()
    const ref = await this.delegations.issue(realm, parentSession, childSession, captured.attribution)
    // The remote-subagent wire only accepts an opaque id.
    try { await captured.assertCurrent(); return { id: ref.id } } catch (e) { await this.delegations.release(ref); throw e }
  }

  async delegatePending(realm: string, parentSession: string, childSession: string, previous?: PendingMeterGrant): Promise<PendingMeterGrant> {
    const captured = this.capture(parentSession)
    await this.ready
    await captured.assertCurrent()
    if (!captured.attribution || !this.delegations || (previous && !this.delegations.replacePending)) {
      throw new Error('metering: pending command requires a live parent and durable delegation')
    }
    const grant = previous
      ? await this.delegations.replacePending!(realm, parentSession, previous, childSession, captured.attribution)
      : { childSession, ...await this.delegations.issue(realm, parentSession, childSession, captured.attribution) }
    try {
      if (!grant.expiresAt || !Number.isFinite(Date.parse(grant.expiresAt))) throw new Error('metering: missing grant deadline')
      await captured.assertCurrent()
      return { id: grant.id, childSession: grant.childSession, expiresAt: grant.expiresAt }
    } catch (error) {
      await this.delegations.release(grant)
      throw error
    }
  }

  async adopt(ref: MeterDelegationRef, realm: string, parentSession: string, childSession: string): Promise<() => Promise<void>> {
    if (!this.delegations) throw new Error('metering: durable delegation is unavailable')
    await this.ready
    const attribution = await this.delegations.adopt(ref, realm, parentSession, childSession)
    let release: () => Promise<void>
    try { release = this.bind(childSession, attribution) } catch (error) { await this.delegations.release(ref); throw error }
    this.validators.set(childSession, () => this.delegations!.assertActive(ref))
    return async () => { await release(); await this.delegations!.release(ref) }
  }

  bind(sessionRef: string, attribution: SessionMeterAttribution): () => Promise<void> {
    if (!sessionRef.trim() || !attribution.traceId.trim()
      || Object.values(attribution.context).some(value => typeof value !== 'string' || !value.trim())) {
      throw new Error('metering: session attribution requires complete trusted identity and trace')
    }
    if (this.bindings.has(sessionRef)) throw new Error('metering: session attribution is already bound')
    if (this.revocations.get(sessionRef)?.complete === false) throw new Error('metering: previous Session revocation is still pending')
    if (attribution.modelRoutes !== undefined && (!Array.isArray(attribution.modelRoutes) || !attribution.modelRoutes.length || attribution.modelRoutes.length > 32
      || attribution.modelRoutes.some(route => Object.values(route).some(value => typeof value !== 'string' || !value.trim()) || !route.provider || !route.model || !route.billingModel))) throw new Error('metering: dynamic model attribution requires approved priced routes')
    const binding = structuredClone({ ...attribution, budgetScopeRef: attribution.budgetScopeRef ?? sessionRef })
    this.bindings.set(sessionRef, binding)
    this.revocations.delete(sessionRef)
    let released = false
    const operation: Revocation = { complete: false }
    this.bindingRevocations.set(binding, operation)
    return () => {
      if (!released) {
        if (this.bindings.get(sessionRef) === binding) {
          this.bindings.delete(sessionRef)
          this.validators.delete(sessionRef)
        } else if (this.revocations.get(sessionRef) !== operation) return Promise.resolve()
        released = true
      }
      return this.performRevocation(sessionRef, operation)
    }
  }

  revoke(sessionRef: string): Promise<void> {
    if (!sessionRef.trim()) return Promise.reject(new Error('metering: session revocation requires an identity'))
    const binding = this.bindings.get(sessionRef)
    const operation = binding ? this.bindingRevocations.get(binding)! : this.revocations.get(sessionRef) ?? { complete: false }
    this.bindings.delete(sessionRef)
    this.validators.delete(sessionRef)
    return this.performRevocation(sessionRef, operation)
  }

  private performRevocation(sessionRef: string, operation: Revocation): Promise<void> {
    if (operation.complete) return Promise.resolve()
    if (operation.attempt) return operation.attempt
    this.revocations.set(sessionRef, operation)
    if (!this.delegations?.revokeParent) { operation.complete = true; return Promise.resolve() }
    operation.attempt = this.ready.then(() => this.delegations!.revokeParent!(sessionRef)).then(() => {
      operation.complete = true
    }).finally(() => { delete operation.attempt })
    // Legacy synchronous disposal sites may ignore this Promise. Observe failures
    // while preserving them for callers that await and retry durable cleanup.
    void operation.attempt.catch(error => console.error('metering: durable delegation revocation failed', error))
    return operation.attempt
  }

  resolve(sessionRef: string): SessionMeterAttribution | undefined {
    const binding = this.bindings.get(sessionRef)
    return binding === undefined ? undefined : structuredClone(binding)
  }
}

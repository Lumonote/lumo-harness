// Stored per logical model. Omitting this field preserves the current policy.
export const modelRoutingPolicies = ['priority', 'balanced', 'quality', 'latency', 'price'] as const
export type ModelRoutingPolicy = typeof modelRoutingPolicies[number]

export function isModelRoutingPolicy(value: unknown): value is ModelRoutingPolicy {
  return modelRoutingPolicies.some(policy => value === policy)
}

import { validateHandoff, type ContextHandoff } from '../../../shared/seam-contracts/context-handoff.ts'
export { validateHandoff, renderHandoff } from '../../../shared/seam-contracts/context-handoff.ts'
import { createHash } from 'node:crypto'
import { isAcceptedDelivery, taskById, taskOutputDigest, type TeamMember, type TeamState } from './model.ts'

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
export function redactHandoffText(text: string): string {
  return text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gu, '[凭据已删除]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [已删除]')
    .replace(/((?<![\w])(?:["']?)(?:password|passwd|api[_-]?key|access[_-]?token|secret)(?:["']?)\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/giu, '$1[已删除]')
}
function bounded(text: string, max: number): string {
  let out = ''
  for (const char of redactHandoffText(text)) { if (Buffer.byteLength(out + char) > max) break; out += char }
  return out
}
function taskBinding(team: TeamState, taskId: string) {
  const task = taskById(team, taskId)
  return digest([team.id, team.realm, team.ownerUserId, team.captainSessionId, task.id, task.attempt, task.subject, task.description, task.acceptance, task.dependencies, task.dependencyPolicy])
}
export function createTeamHandoff(team: TeamState, taskId: string, member: TeamMember, now: number,
  options = { summaryBytes: 16000, ttlMs: 600_000 }): ContextHandoff {
  const task = taskById(team, taskId)
  if (!team.members.some(m => m.name === member.name && m.status !== 'removed') || member.ownerUserId && member.ownerUserId !== team.ownerUserId) throw new Error('Handoff recipient is outside the authorized team owner')
  if (!Number.isSafeInteger(options.summaryBytes) || options.summaryBytes < 2048 || options.summaryBytes > 64000
    || !Number.isSafeInteger(options.ttlMs) || options.ttlMs < 1 || options.ttlMs > 3_600_000) throw new Error('Invalid handoff summary budget or expiry')
  const dependencies = task.dependencies.map(id => taskById(team, id)).filter(dep => dep.output && dep.status === 'completed' && (task.dependencyPolicy === 'completed' || isAcceptedDelivery(dep)))
  const value: ContextHandoff = {
    schema: 'lumo-context-handoff/v1', goal: { taskId, attempt: task.attempt, objective: redactHandoffText(task.subject), acceptance: redactHandoffText(task.acceptance ?? ''), description: bounded(task.description ?? '', 2000) },
    decisions: dependencies.map(dep => `${dep.id}: ${dep.review?.decision ?? 'explicit-intermediate'} (${dep.attempt})`),
    unfinished: [taskId],
    artifacts: dependencies.map(dep => ({ taskId: dep.id, version: dep.attempt, digest: taskOutputDigest(dep), summary: bounded(dep.output!, 3000), truncated: Buffer.byteLength(redactHandoffText(dep.output!)) > 3000, sourceRefs: (dep.evidence ?? []).map(redactHandoffText) })),
    permissions: { realm: team.realm ?? 'agent-teams', ownerUserId: team.ownerUserId ?? team.captainSessionId, recipient: member.name, tools: [] },
    sources: [`team:${team.id}/task:${taskId}/attempt:${task.attempt}`], createdAt: now, expiresAt: now + options.ttlMs, summaryBytes: options.summaryBytes,
    invalidation: { taskDigest: taskBinding(team, taskId), sourceDigests: dependencies.map(taskOutputDigest), policy: 'reauthorize-on-receipt' }, digest: '',
  }
  const seal = () => { value.digest = digest({ ...value, digest: '' }) }
  seal()
  while (Buffer.byteLength(JSON.stringify(value)) > options.summaryBytes) {
    const artifact = value.artifacts.find(a => a.summary.length > 0)
    if (artifact) { artifact.summary = bounded(artifact.summary, Math.max(0, Buffer.byteLength(artifact.summary) - 512)); artifact.truncated = true }
    else if (value.goal.description) value.goal.description = bounded(value.goal.description, Math.max(0, Buffer.byteLength(value.goal.description) - 512))
    else throw new Error('Handoff mandatory acceptance and evidence exceed summary budget')
    seal()
  }
  return value
}

export function assertCurrentHandoff(value: ContextHandoff, team: TeamState, member: TeamMember, now: number): void {
  validateHandoff(value, { realm: team.realm ?? 'agent-teams', ownerUserId: team.ownerUserId ?? team.captainSessionId, recipient: member.name, tools: [] }, now)
  const current = createTeamHandoff(team, value.goal.taskId, member, now, { summaryBytes: value.summaryBytes, ttlMs: value.expiresAt - value.createdAt })
  if (current.invalidation.taskDigest !== value.invalidation.taskDigest || JSON.stringify(current.invalidation.sourceDigests) !== JSON.stringify(value.invalidation.sourceDigests)) throw new Error('Handoff source or acceptance changed')
}

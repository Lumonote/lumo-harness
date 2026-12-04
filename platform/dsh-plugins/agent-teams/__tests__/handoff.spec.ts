import { describe, expect, it } from 'vitest'
import { createTeam, addMember, addTasks } from '../src/model.ts'
import { createTeamHandoff, validateHandoff, renderHandoff, redactHandoffText } from '../src/handoff.ts'

function team() {
  const t = { ...createTeam({ id: 'team', name: 'team', topology: 'pipeline', captainSessionId: 'captain', now: 100 }), realm: 'realm', ownerUserId: 'owner' }
  const result=addTasks(addMember(t, { name: 'worker', provider: 'lumo-remote' }, 100), [{ subject: 'Finish report', acceptance: 'Use verified totals' }], 100).team
  result.tasks[0]!.attempt=1
  return result
}
describe('structured team handoff', () => {
  it('carries the same acceptance with source and scope but never ambient history or credentials', () => {
    const t = team()
    const value = createTeamHandoff(t, 't1', t.members[0]!, 100, { summaryBytes: 4096, ttlMs: 60000 })
    expect(value.goal.acceptance).toBe('Use verified totals')
    expect(value.permissions).toMatchObject({ realm: 'realm', ownerUserId: 'owner', recipient: 'worker', tools: [] })
    expect(value.sources.length).toBeGreaterThan(0)
    expect(() => validateHandoff({ ...value, credentials: { token: 'secret' } }, value.permissions, 101)).toThrow()
    expect(() => validateHandoff(value, { ...value.permissions, recipient: 'stranger' }, 101)).toThrow()
    expect(() => validateHandoff(value, value.permissions, 60100)).toThrow('expired')
    expect(renderHandoff(value)).toContain('Use verified totals')
  })
  it('bounds summaries and invalidates changed acceptance or source artifacts', () => {
    const t = team()
    t.tasks[0]!.description = 'x'.repeat(20000)
    const value = createTeamHandoff(t, 't1', t.members[0]!, 100, { summaryBytes: 2048, ttlMs: 60000 })
    expect(Buffer.byteLength(renderHandoff(value))).toBeLessThanOrEqual(2048)
    const changed = structuredClone(value); changed.goal.acceptance = 'Forged'
    expect(() => validateHandoff(changed, value.permissions, 101)).toThrow('digest')
  })
})

it.each([
  ['Settings: {"api_key":"secret-api-key", "password": "secret password"}', ['secret-api-key', 'secret password']],
  ["{'secret': 'with spaces', 'access-token' : 'escaped\\'value'}", ['with spaces', 'value']],
  ['api_key=unquoted; note=public', ['unquoted']],
])('redacts quoted credential keys and complete quoted values', (input, secrets) => {
  const redacted = redactHandoffText(input)
  for (const secret of secrets) expect(redacted).not.toContain(secret)
  expect(redacted).toContain('[已删除]')
})

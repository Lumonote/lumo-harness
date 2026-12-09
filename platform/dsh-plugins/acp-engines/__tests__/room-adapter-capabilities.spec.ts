import { describe, expect, it } from 'vitest'
import { missingAdapterCapabilities, selectRoomAdapter } from '../src/room-adapter-capabilities.ts'
import { ROOM_SCENARIOS, scenarioRoles } from '../src/room-scenarios.ts'
import { roomConfig } from '../src/role-room-model.ts'

describe('scenario adapter selection', () => {
  const engines = [
    { id: 'text', available: true, adapterCapabilities: {} },
    { id: 'editor', available: true, adapterCapabilities: { codeEdit: true } },
    { id: 'search', available: true, adapterCapabilities: { webSearch: true } },
  ]
  it('assigns required edit roles only to explicitly capable engines', () => {
    const scenario = ROOM_SCENARIOS.find(item => item.id === 'development')!
    expect(scenarioRoles(scenario, engines).find(role => role.id === 'engineer')).toMatchObject({ engineId: 'editor', requiredAdapterCapabilities: ['codeEdit'] })
    expect(scenarioRoles(scenario, engines.slice(0, 1)).find(role => role.id === 'engineer')?.engineId).toBe('')
    expect(selectRoomAdapter([{ ...engines[1]!, available: false }], ['codeEdit'])).toBe('')
  })
  it('prefers declared search without treating skill names as engine facts', () => {
    expect(scenarioRoles(ROOM_SCENARIOS[0]!, engines)[0]?.engineId).toBe('search')
    expect(missingAdapterCapabilities(['loadSession'], { loadSession: false })).toEqual(['loadSession'])
  })
  it('derives mandatory scenario requirements server-side even if the caller drops them', () => {
    const scenario = ROOM_SCENARIOS.find(item => item.id === 'development')!
    const roles = scenarioRoles(scenario, engines).map(({ requiredAdapterCapabilities: _required, ...role }) => role)
    const config = roomConfig({ id: 'room', name: 'room', cwd: '/workspace', coordinatorId: 'assistant', roles, brief: { scenario: 'development', goal: 'implement', inputs: '', deliverables: 'tested code' } })
    expect(config.roles.find(role => role.id === 'engineer')?.requiredAdapterCapabilities).toEqual(['codeEdit'])
  })
})

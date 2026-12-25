import { RoomError, roomRole } from './role-room-model.ts'
import { sameScope, type SessionScope } from './session-scope.ts'
import type { ProjectCapability } from './project-workflow-model.ts'

export interface AgentProfile extends SessionScope { id: string; name: string; engineId: string; instruction: string; modelId?: string; capabilities?: ProjectCapability[]; skills?: string[]; visibility?: 'personal' | 'shared' }
export const agentProfile = (value: unknown, scope: SessionScope): AgentProfile => {
  const role = roomRole(value)
  const { agentId: _agentId, sessionId: _sessionId, ...config } = role
  const visibility = (value as AgentProfile).visibility
  if (visibility !== undefined && visibility !== 'personal' && visibility !== 'shared') throw new RoomError('角色保存范围无效', 400)
  return { ...config, ...scope, ...(visibility ? { visibility } : {}) }
}
export const ownsAgent = (profile: AgentProfile, scope: SessionScope): boolean => profile.visibility
  ? profile.realm === scope.realm && profile.userId === scope.userId : sameScope(profile, scope)
export const scopedAgents = (profiles: AgentProfile[], scope: SessionScope): AgentProfile[] => profiles.filter(p => p.visibility === 'shared' ? p.realm === scope.realm : ownsAgent(p, scope))

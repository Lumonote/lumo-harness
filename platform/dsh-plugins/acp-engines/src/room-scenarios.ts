import type { AdapterCapability } from '../../../shared/seam-contracts/adapter-manifest.ts'
import { selectRoomAdapter, type RoomAdapterCandidate } from './room-adapter-capabilities.ts'
import { ROLE_TEMPLATES } from './role-templates.ts'
import type { RoomRole } from './role-room-model.ts'

export type RoomScenarioID = 'research' | 'content' | 'development'
export interface RoomBrief { scenario: RoomScenarioID; goal: string; inputs: string; deliverables: string }
interface ScenarioRole { template: string; skills: readonly string[]; required?: readonly AdapterCapability[]; preferred?: readonly AdapterCapability[] }
export interface RoomScenario { id: RoomScenarioID; label: string; name: string; description: string; deliverables: string; roles: readonly ScenarioRole[] }
export const ROOM_SCENARIOS: readonly RoomScenario[] = [
  { id: 'research', label: '调研报告', name: '调研报告团队', description: '核对资料、组织结论、独立审阅，交付可追溯的调研报告。', deliverables: '调研报告与结论摘要；注明来源、资料日期、关键假设和未核实内容。', roles: [
    { template: 'researcher', preferred: ['webSearch'], skills: ['deep-research', 'content-research-writer'] },
    { template: 'documenter', required: ['codeEdit'], skills: ['docx', 'documents', 'pptx'] },
    { template: 'reviewer', preferred: ['codeEdit'], skills: ['deep-research'] },
  ] },
  { id: 'content', label: '内容制作', name: '内容制作团队', description: '明确受众与主张，制作可编辑内容，再核对事实和交付要求。', deliverables: '可编辑内容稿与发布说明；保留引用来源，并列出需要人工确认的事实和素材授权。', roles: [
    { template: 'assistant', skills: ['content-research-writer'] },
    { template: 'documenter', required: ['codeEdit'], skills: ['content-research-writer', 'docx', 'pptx'] },
    { template: 'reviewer', preferred: ['codeEdit'], skills: ['content-research-writer'] },
  ] },
  { id: 'development', label: '研发交付', name: '研发交付团队', description: '拆解验收标准、实现功能、独立验证，交付实际改动与测试证据。', deliverables: '可运行的代码改动、测试结果和交付说明；列出未完成事项与剩余风险。', roles: [
    { template: 'assistant', skills: ['feature-planning'] },
    { template: 'engineer', required: ['codeEdit'], skills: ['frontend-design', 'test-driven-development'] },
    { template: 'reviewer', preferred: ['codeEdit'], skills: ['code-review', 'verification-before-completion'] },
  ] },
]

export function scenarioRoles(scenario: RoomScenario, engines: readonly (string | RoomAdapterCandidate)[]): RoomRole[] {
  return scenario.roles.map(({ template, required = [], preferred = [] }, index) => {
    const role = ROLE_TEMPLATES.find(role => role.id === template)!
    return { ...role, capabilities: [...role.capabilities], requiredAdapterCapabilities: [...required], engineId: selectRoomAdapter(engines.map(engine => typeof engine === 'string' ? { id: engine, available: true } : engine), required, preferred, index) }
  })
}
export function scenarioSkills(scenario: RoomScenario, roleId: string, available: readonly string[]): string[] {
  return (scenario.roles.find(role => role.template === roleId)?.skills ?? []).filter(skill => available.includes(skill)).slice(0, 4)
}
export function roomBriefPrompt(brief: RoomBrief): string {
  return [`场景：${ROOM_SCENARIOS.find(scenario => scenario.id === brief.scenario)?.label ?? brief.scenario}`, `目标：${brief.goal}`, `输入资料：${brief.inputs || '先检查工作区资料；缺失的必要资料明确列出。'}`, `交付与验收：${brief.deliverables}`, '按角色顺序完成工作，保存可继续编辑的成果到当前工作区，并报告实际路径、来源及验证结果。'].join('\n\n')
}

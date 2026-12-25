import { fixtureResponse } from './ui-acceptance-data.mjs'

// These deterministic records exercise actual group components without starting
// an engine. The HTTP fixture still rejects every write and external request.
export const groupIdentity = { realm: 'ui-fixture', userId: 'ui-fixture' }
const createdAt = '2026-12-08T01:00:00.000Z'
const cwd = '/workspace/customer-platform-with-long-project-directory-name'
const longModel = 'fixture-coding-model-with-an-intentionally-long-version-and-provider-reference'
const roles = [
  { id: 'lead', name: '跨团队需求协调与交付负责人', engineId: 'claude-code', instruction: '明确目标、依赖与验收标准，综合各成员结论并列出可核验交付结果。', sessionId: 'fixture-lead', modelId: longModel },
  { id: 'engineer', name: '全栈实现工程师与性能优化专家', engineId: 'codex', instruction: '实施代码变更，记录真实工具调用、验证结果和未解决的问题。', sessionId: 'fixture-engineer', modelId: longModel },
  { id: 'reviewer', name: '独立质量评审与安全边界检查专家', engineId: 'gemini', instruction: '检查实现、测试证据与交付标准，对剩余风险给出明确结论。', sessionId: 'fixture-reviewer', modelId: longModel },
  { id: 'designer', name: '交互设计与响应式布局验收专家', engineId: 'codex', instruction: '检查桌面、窄窗口以及长内容布局，保持主要操作始终可见。', sessionId: 'fixture-designer', modelId: longModel },
]
const sessionModels = Object.fromEntries(roles.map(role => [role.id, { source: 'config', configId: 'model', currentModelId: longModel, availableModels: [{ id: longModel, name: longModel }] }]))
const tool = (id, status, kind, title, extra = {}) => ({ id, title, kind, status, startedAt: createdAt, ...(status === 'completed' || status === 'failed' ? { endedAt: '2026-12-08T01:00:02.000Z' } : {}), ...extra })
const completed = {
  id: 'completed-round', text: '请检查订单导出与群组布局，展示每位成员的真实结论和工具调用。', mode: 'relay', state: 'completed', createdAt,
  steps: roles.map((role, index) => ({ roleId: role.id, purpose: index === 0 ? 'summary' : 'reply', state: 'completed', startedAt: createdAt, endedAt: '2026-12-08T01:00:32.000Z',
    ...(index < 2 ? { contextUsage: { used: (index + 1) * 8192, size: 32768 } } : {}),
    text: `已完成第 ${index + 1} 项检查。\n\n- 窄窗口中的内容应自然换行。\n- 工具名称、长路径与模型信息保持可读。\n\n\`src/features/order-export/responsive-layout-regression.tsx\``, tools: [
    tool(`${role.id}-read`, 'completed', 'read', '读取 src/features/order-export/responsive-layout-regression.tsx', { path: `${cwd}/src/features/order-export/responsive-layout-regression.tsx`, result: '读取 248 行' }),
    tool(`${role.id}-edit`, 'completed', 'edit', '编辑群组布局与输入区域', { path: `${cwd}/src/features/order-export/group-conversation-responsive-layout.tsx`, added: 128, removed: 42 }),
    tool(`${role.id}-test`, 'completed', 'execute', '运行 pnpm test --filter group-conversation-layout', { result: '48 passed · 0 failed' }),
    tool(`${role.id}-review`, 'completed', 'read', '读取测试验收报告', { path: `${cwd}/reports/group-conversation-layout-acceptance-results.json`, result: '检查完成' }),
  ] })),
}
const failed = {
  id: 'failed-round', text: '验证错误与长输出在群组中的展示', mode: 'direct', targetRoleId: 'reviewer', state: 'failed', createdAt: '2026-12-08T01:02:00.000Z',
  steps: [{ roleId: 'reviewer', purpose: 'reply', state: 'failed', text: '已定位验证失败，需要修复后重新执行。', error: '布局检查发现长内容超出可用宽度；此错误来自验收 fixture。', tools: [tool('failed-test', 'failed', 'execute', '运行 responsive-layout-regression-for-group-conversation.test.ts', { result: 'Expected content to fit the available conversation width.' })] }],
}
export const completedGroup = { ...groupIdentity, id: 'fixture-group-completed', name: '产品交付协作群 · 长名称与多工具布局验收', cwd, createdAt, updatedAt: '2026-12-08T01:03:00.000Z', revision: 3, coordinatorId: 'lead', busy: false, roles, sessionModels, sessionStates: Object.fromEntries(roles.map(role => [role.id, 'idle'])), turns: [completed, failed], appearance: { logo: 'team', color: '#367ad4' } }
export const runningGroup = { ...completedGroup, id: 'fixture-group-running', name: '执行中的群组 · 运行与失败状态验收', updatedAt: '2026-12-08T01:04:00.000Z', busy: true, sessionStates: { lead: 'idle', engineer: 'running', reviewer: 'idle', designer: 'idle' }, turns: [{ id: 'active-round', text: '继续检查正在执行的工具和失败成员', mode: 'discuss', state: 'running', createdAt, steps: [
  { roleId: 'engineer', purpose: 'reply', state: 'running', startedAt: createdAt, text: '正在执行布局验证…', tools: [...Array.from({ length: 4 }, (_, index) => tool(`active-read-${index}`, 'completed', 'read', `读取第 ${index + 1} 份布局验证记录`)), tool('active-test', 'in_progress', 'execute', '运行全部群组浏览器回归检查')] },
  { roleId: 'reviewer', purpose: 'reply', state: 'failed', text: '检查失败，等待下一轮处理。', error: '只读 fixture 的模拟失败状态。', tools: [tool('active-failed', 'failed', 'read', '读取缺失的交付记录', { result: '文件不存在' })] },
  { roleId: 'lead', purpose: 'summary', state: 'pending', text: '' },
] }] }
const rooms = [completedGroup, runningGroup]
const engines = ['claude-code', 'codex', 'gemini'].map(id => ({ id, label: id === 'claude-code' ? 'Claude Code' : id === 'codex' ? 'Codex' : 'Gemini CLI', protocol: id === 'codex' ? 'codex-app-server' : 'acp', available: true, configModel: { modelId: longModel, field: 'model', path: `/fixture/${id}/settings.json` } }))

export function groupFixtureResponse(url, mode = 'local') {
  const ok = body => ({ status: 200, body }), path = url.pathname
  if (path === '/lumo/api/acp/rooms') return ok({ identity: groupIdentity, rooms: rooms.map(room => ({ ...room, engineIds: room.roles.map(role => role.engineId), preview: room.turns.at(-1).text })) })
  if (path === '/lumo/api/acp/engines') return ok({ engines })
  if (path === '/lumo/api/acp/sessions') return ok({ identity: groupIdentity, sessions: [] })
  if (path === '/lumo/api/acp/attachments/stats') return ok({ usedBytes: 0, limitBytes: 104857600, referencedBytes: 0, reclaimableBytes: 0, files: 0 })
  for (const room of rooms) {
    if (path === `/lumo/api/acp/rooms/${room.id}`) return ok({ identity: groupIdentity, room })
    if (path === `/lumo/api/acp/rooms/${room.id}/events`) return { status: 200, eventStream: ': deterministic group fixture\n\n' }
  }
  return fixtureResponse(url, mode)
}

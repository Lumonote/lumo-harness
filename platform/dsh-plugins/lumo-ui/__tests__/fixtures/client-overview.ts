export const overview = {
  generatedAt: new Date().toISOString(),
  deployment: { mode: 'cluster', label: '服务器集群', storage: 'postgres', middleware: ['PostgreSQL', 'Nacos'], distributed: true, desktop: false, clusterReady: true, clusterOnly: true },
  services: { scheduler: { ok: true, status: 200 }, governance: { ok: true, status: 200 } },
  cluster: { leader: { holder: 'node-a' }, nodes: [
    { node_id: 'nacos-cn-01', cluster_id: 'cluster-a', capacity: 8, capabilities: ['llm', 'browser'], residency: 'cn-east' },
  ] },
  projects: [{ id: 'growth', name: '增长项目', status: 'active', realm: 'dev' }],
  flows: [{ id: 'launch-flow', name: '发布流程', projectId: 'growth', status: 'published', version: 2 }],
  connectors: [{ id: 'orders', name: '订单中台', protocol: 'http', operations: [] }],
  plugins: [{ id: 'metering', label: '用量计量', description: 'ledger', surface: 'operations', kind: 'governance' }],
}
export const governance = {
  features: { ok: true, status: 200, data: {} },
  departments: { ok: true, status: 200, data: { departments: [] } },
  roles: { ok: true, status: 200, data: { roles: [] } },
  catalog: { ok: true, status: 200, data: { skills: [] } },
  effective: { ok: true, status: 200, data: { skills: [] } },
}
export const skillhubCatalog = {
  source: 'seed',
  generatedAt: new Date().toISOString(),
  counts: { skills: 1, packs: 1, plugins: 1 },
  skills: [{ id: 'tencent-docs', name: '腾讯文档 TENCENT DOCS', tag: '办公效率', description: '在线云文档平台。', rating: 274, downloads: 719000, source: 'SkillHub', verified: true, command: 'tencent-docs', apiKey: true }],
  packs: [{ id: 'automation-testing', name: '自动化测试', role: '高级开发工程师', category: '科技', description: '从 TDD 到 E2E 测试。', skills: 6, source: 'SkillHub', command: 'automation-testing' }],
  plugins: [{ id: 'modlens', name: 'liustack/modlens', category: '模型推理', description: 'DSH 视觉插件。', stars: 3800, forks: 112, source: 'GitHub', installable: true, repo: 'liustack/modlens' }],
  installed: { skills: [], packs: [], plugins: [] },
}

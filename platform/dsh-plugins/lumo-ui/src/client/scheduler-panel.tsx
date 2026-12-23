import type { ServiceState, DeploymentState, Overview } from './surface-types.ts'
import { api } from './api.ts'
import { BusyButton, SpotlightCard, Section, formatSync, Metric } from './surface-shell.tsx'
import type { FormEvent } from 'react'
import { ClusterNodesPanel, SchedulerClustersPanel } from './cluster-panels.tsx'

export interface Placement { task_id?: string; realm?: string; node_id?: string; attempt?: number; state?: string; fencing_token?: number; preemption_requested_task_id?: string }

function localizedServiceName(name: string): string {
  return ({
    scheduler: '调度服务',
    projects: '项目服务',
    flows: '流程服务',
    connector: '连接器网关',
    governance: '治理服务',
    registry: '制品注册服务',
    'session-control': '会话控制服务',
    'llm-gateway': '模型网关',
    'usage-ledger': '计量台账服务',
    'edge-gateway': '边缘网关',
    'terminal-gateway': '终端网关',
  } as Record<string, string>)[name] ?? '平台服务'
}

function localizedServiceHealth(service: ServiceState): string {
  if (service.ok) return '进程探活正常'
  if (service.error === 'upstream_not_configured') return '未配置'
  if (service.status === 0) return '探测失败'
  return `HTTP ${service.status}`
}

function DeploymentBanner({ deployment }: { deployment: DeploymentState }) {
  const local = deployment.mode === 'local'
  return <section className={`lumo-deployment-banner ${local ? 'local' : deployment.mode}`} aria-label="当前部署形态"><div className="lumo-deployment-mode"><span className="lumo-deployment-signal"><i className="lumo-live-dot" />{local ? '本地模式' : deployment.mode === 'cluster' ? '集群模式' : '单机模式'}</span><b>{deployment.label}</b><small>{deployment.storage === 'sqlite' ? '本机 SQLite' : '服务端 PostgreSQL'}</small></div><div className="lumo-deployment-line"><span>{local ? '本地单机不连接任何分布式中间件' : deployment.mode === 'cluster' ? '集群能力由服务端配置与就绪门禁共同决定' : '服务器单例：服务端组件各一份'}</span>{deployment.middleware.length ? <div className="lumo-middleware-list">{deployment.middleware.map(item => <i key={item}>{item}</i>)}</div> : <strong>无 RocketMQ · 无 Nacos · 无 MinIO · 无 Redis</strong>}</div><span className={`lumo-deployment-gate ${deployment.clusterReady ? 'ready' : ''}`}>{deployment.clusterReady ? '集群已就绪' : deployment.clusterOnly ? '集群未解锁' : local ? '离线优先' : '单机服务'}</span></section>
}

function countOnline(data: Overview): number { return Object.values(data.services).filter(service => service.ok).length }

export function SchedulerPanel({ data, platformAdmin, loading, busy, scheduleTask, placement, refreshPlacement }: {
  data: Overview
  platformAdmin: boolean
  loading: boolean
  busy: string
  scheduleTask: (event: FormEvent<HTMLFormElement>) => Promise<void>
  placement: Placement | null
  refreshPlacement: () => Promise<void>
}) {
  const online = countOnline(data)
  return <>
    <DeploymentBanner deployment={data.deployment} />
    {data.deployment.clusterReady ? <ClusterNodesPanel request={api} /> : null}
    {data.deployment.clusterReady && platformAdmin ? <SchedulerClustersPanel request={api} /> : null}
    <div className="lumo-metric-grid"><Metric label="在线服务" value={`${online}/${Object.keys(data.services).length}`} note={loading ? '同步中' : '服务进程探活'} tone="mint" /><Metric label="Nacos 执行节点" value={String(data.cluster.nodes.length)} note={data.cluster.leader?.holder ?? '等待主节点'} /><Metric label="装配插件" value={String(data.plugins.length)} note="生效装配" /><Metric label="当前项目" value={String(data.projects.length)} note={data.generatedAt ? `同步 ${formatSync(data.generatedAt)}` : '尚未同步'} /></div>
    <div className="lumo-project-control-grid">
    <Section title="服务与调度" meta={data.generatedAt ? `进程探活 · 同步 ${formatSync(data.generatedAt)}` : '尚未同步'}><div className="lumo-service-grid">{Object.entries(data.services).map(([name, service], index) => <SpotlightCard className="lumo-service-card" index={index} key={name}><i className={service.ok ? 'online' : 'offline'} /><span><b>{localizedServiceName(name)}</b><small>{localizedServiceHealth(service)}</small></span><em>{service.ok ? '可达' : '不可达'}</em></SpotlightCard>)}</div><div className="lumo-inline-empty">服务卡片来自 /healthz 进程探活；Nacos 执行节点、调度集群心跳与受管桌面节点各自独立统计。</div>{data.cluster.nodes.length ? <div className="lumo-node-strip">{data.cluster.nodes.map(node => <span key={node.node_id}><i />{node.node_id}<small>{node.capacity ?? 0} 个名额</small></span>)}</div> : <div className="lumo-inline-empty">Nacos 调度目录暂时没有健康、已启用的执行节点。</div>}</Section>
    <Section title="提交调度任务" meta="调度放置 · 支持能力、驻留和队列约束"><form className="lumo-placement-form" onSubmit={scheduleTask}><label><span>任务 ID</span><input name="task_id" required placeholder="例如 report-2026-001" /></label><label><span>集群 ID</span><input name="cluster_id" placeholder="cluster-a" /></label><label><span>队列</span><input name="queue" defaultValue="default" /></label><label><span>优先级</span><input name="priority" type="number" defaultValue="0" /></label><label><span>截止时间戳</span><input name="deadline_ms" type="number" placeholder="可选，Unix ms" /></label><label><span>权重</span><input name="weight" type="number" min="1" defaultValue="1" /></label><label className="wide"><span>能力要求</span><input name="requires" placeholder="gpu=1, region=cn-east" /></label><label><span>数据驻留</span><input name="residency" placeholder="cn-east" /></label><label><span>避让节点</span><input name="avoid_nodes" placeholder="node-b, node-c" /></label><BusyButton type="submit" busy={busy === 'placement'} className="lumo-primary">提交调度</BusyButton></form>{placement ? <div className="lumo-placement-result"><div><b>{placement.state ?? '等待中'}</b><span>{placement.task_id} · {placement.node_id ?? '等待节点'} · 尝试 {placement.attempt ?? 0}{placement.preemption_requested_task_id ? ` · 已向 ${placement.preemption_requested_task_id} 请求抢占，等待其终态释放名额` : ''}</span></div><small>隔离令牌 {placement.fencing_token ?? '未分配'}</small><BusyButton className="lumo-secondary lumo-small" busy={busy === 'placement-refresh'} onClick={() => void refreshPlacement()}>刷新任务状态</BusyButton></div> : null}</Section>
    </div>
  </>
}

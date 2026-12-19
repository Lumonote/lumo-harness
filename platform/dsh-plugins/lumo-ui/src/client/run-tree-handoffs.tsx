import type { RemoteHandoff } from '../../../../shared/seam-contracts/run-tree.ts'

type Diagnostic = { label: string; note: string; tone?: 'warn' | 'danger' | 'success' }
export const HANDOFF_DIAGNOSTICS: Record<RemoteHandoff['phase'], Diagnostic> = {
  placing: { label: '重新调度', note: '原节点失去响应，正在选择其他节点。' },
  starting: { label: '等待接管', note: '新节点已分配，等待启动确认。' },
  running: { label: '已接管', note: '新节点已接受检查点，正在继续执行。' },
  stopping: { label: '正在取消', note: '正在等待调度或启动请求结束。' },
  stop_pending: { label: '等待停止确认', note: '取消请求已处理，尚未收到执行终态。', tone: 'warn' },
  stop_unknown: { label: '取消未确认', note: '新运行可能仍在执行。请按运行编号核对调度记录，再重试取消。', tone: 'danger' },
  aborted: { label: '已停止', note: '新节点已返回取消结果。' },
  completed: { label: '恢复完成', note: '新节点已完成执行。', tone: 'success' },
  failed: { label: '恢复后失败', note: '新节点已接管，但执行没有成功。请查看节点说明。', tone: 'danger' },
  hung: { label: '再次无响应', note: '接管节点失去响应，继续转交下一节点。', tone: 'warn' },
  limit: { label: '已达恢复上限', note: '接管节点再次失去响应。请检查可用节点和任务负载。', tone: 'danger' },
  setup_failed: { label: '接管失败', note: '新运行未能启动。请检查调度结果和节点连接。', tone: 'danger' },
  lost: { label: '结果无法确认', note: '请核对执行回执和检查点所属的节点及运行编号。', tone: 'danger' },
}

export function RunTreeHandoffs({ steps }: { steps: RemoteHandoff[] }) {
  return <section className="lumo-run-tree-handoffs" aria-label="远程恢复记录">
    <b>远程恢复记录</b>
    <ol>{steps.map((step, index) => {
      const diagnostic = HANDOFF_DIAGNOSTICS[step.phase]
      return <li key={step.toRun} data-tone={diagnostic.tone}>
        <strong role="status">第 {index + 1} 次交接 · {diagnostic.label}</strong>
        <p>{diagnostic.note}</p>
        <dl>
          <dt>恢复前</dt><dd>{step.fromNode}<code>{step.fromRun}</code></dd>
          <dt>恢复后</dt><dd>{step.toNode ?? '未分配节点'}<code>{step.toRun}</code></dd>
          <dt>检查点</dt><dd>{step.checkpointEvents} 条事件</dd>
          <dt>接管耗时</dt><dd>{step.acceptedAt === undefined ? '未确认启动' : `${step.acceptedAt - step.startedAt} ms`}</dd>
        </dl>
      </li>
    })}</ol>
  </section>
}

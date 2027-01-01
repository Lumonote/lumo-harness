import { useState } from 'react'
import { deliveryReport } from '../../../acp-engines/src/project-workflow-evidence.ts'
import { taskOverlaps } from '../../../acp-engines/src/project-workflow-overlaps.ts'
import type { ProjectWorkflow } from '../../../acp-engines/src/project-workflow-model.ts'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { ChatButton } from './chat-button.tsx'

type Props = { run: ProjectWorkflow; roles: RoomView['roles'] }
function jump(source: HTMLElement, id: string, checkSet?: string) {
  const items = source.closest('.lumo-project-workflow')?.querySelectorAll<HTMLDetailsElement>('details[data-task-id],details[data-check-id]')
  const target = Array.from(items ?? []).find(item => checkSet === undefined ? item.dataset.taskId === id
    : item.dataset.checkId === id && item.dataset.checkSet === checkSet)
  if (!target) return
  target.open = true
  target.querySelector<HTMLElement>(checkSet === undefined ? 'summary' : '[tabindex="-1"]')?.focus()
}

export function WorkflowCriteria({ run, previous }: { run: ProjectWorkflow; previous?: number }) {
  const evidence = previous === undefined ? run : run.previousEvidence?.[previous]
  const rows = evidence?.review?.criteria
  if (!rows?.length && !(run.policy?.strictEvidence && (evidence?.reviewReply || evidence?.review || ['failed', 'cancelled', 'interrupted'].includes(run.state)))) return null
  const count = run.tasks.reduce((sum, task) => sum + task.acceptanceCriteria.length, 0)
  const passed = rows?.filter(row => row.passed).length ?? 0
  return <details className="lumo-workflow-section" open={previous === undefined && passed < count}>
    <summary>逐条验收 · 通过 {passed} / {count}</summary>
    {run.tasks.map(task => <div key={task.id}>
      <ChatButton type="button" variant="ghost" onClick={event => jump(event.currentTarget, task.id)}>查看任务 · {task.title}</ChatButton>
      <ol className="lumo-workflow-criteria">{task.acceptanceCriteria.map((text, index) => {
        const row = rows?.find(item => item.taskId === task.id && item.criterion === index + 1)
        return <li key={index}>
          <strong>{!row ? '缺少证据' : row.passed ? '通过' : '未通过'}</strong> · {text}
          {row ? <><p>{row.evidence}</p><div className="lumo-workflow-actions">
            {row.checkIds.map(id => evidence?.results.some(result => result.id === id)
              ? <ChatButton key={id} type="button" onClick={event => jump(event.currentTarget, id, String(previous ?? 'current'))}>查看证据 · {id}</ChatButton>
              : <small key={id}>缺少检查记录 · {id}</small>)}
          </div></> : null}
        </li>
      })}</ol>
    </div>)}
  </details>
}

const mode = { repair: '定向返工', resume: '恢复未完成任务', auto: '自动返工' }
export function WorkflowHistory({ run, roles, inspect }: Props & { inspect(id: string): void }) {
  const overlaps = taskOverlaps(run.tasks)
  const [shown, setShown] = useState(20)
  const title = (id: string) => run.tasks.find(task => task.id === id)?.title ?? id
  return <>
    {overlaps.length ? <details className="lumo-workflow-section">
      <summary>多个任务修改了同一文件 · {overlaps.length} 个</summary>
      <p className="lumo-workflow-hint">请复核下列改动。是否有合并冲突以 Git 检查结果为准。</p>
      <ul>{overlaps.slice(0, shown).map(({repositoryId, file, taskIds}) =>
        <li key={repositoryId + ':' + file}><code>{repositoryId} / {file}</code><br/>{taskIds.map(title).join('、')}</li>)}</ul>
      {shown < overlaps.length ? <ChatButton type="button" onClick={() => setShown(n => n + 20)}>查看更多文件</ChatButton> : null}
    </details> : null}
    {run.assistance?.length ? <details className="lumo-workflow-section">
      <summary>成员求助 · {run.assistance.length} 次</summary>
      {run.assistance.map(({ taskId, helperId, at, question, answer, sessionId }, index) => <details key={sessionId + index}>
        <summary>{title(taskId)} → {roles.find(role => role.id === helperId)?.name ?? helperId}</summary>
        <small>{new Date(at).toLocaleString()}</small>
        <p>提问 · {question}</p><p>答复 · {answer}</p>
        <ChatButton type="button" variant="ghost" onClick={() => inspect(sessionId)}>查看求助记录</ChatButton>
      </details>)}
    </details> : null}
    {run.reworks?.length ? <details className="lumo-workflow-section">
      <summary>恢复与返工记录 · {run.reworks.length} 轮</summary>
      {run.reworks.map(({ at, taskIds, mode: kind, reason, prior }, index) => <details key={index}>
        <summary>第 {index + 1} 轮 · {mode[kind]} · {taskIds.map(title).join('、')}</summary>
        <small>{new Date(at).toLocaleString()}</small>
        <p>{reason}</p>
        {prior.map(({ taskId, head, path, sessionId, error }) => <div key={taskId} className="lumo-workflow-path">
          {title(taskId)} · 原提交 {head?.slice(0, 12) ?? '未记录'}{path ? <><br/>{path}</> : null}
          {error ? <p>{error}</p> : null}
          {sessionId ? <ChatButton type="button" variant="ghost" onClick={() => inspect(sessionId)}>查看原执行记录</ChatButton> : null}
        </div>)}
      </details>)}
    </details> : null}
  </>
}

export function WorkflowDelivery({ run, roles }: Props) {
  const [error, setError] = useState(false)
  const report = deliveryReport(run, roles)
  function download() {
    setError(false)
    try {
      const link = document.createElement('a')
      const url = URL.createObjectURL(new Blob([report], { type: 'text/markdown;charset=utf-8' }))
      link.href = url
      link.download = `workflow-${run.id}.md`
      document.body.append(link)
      try { link.click() } finally {
        link.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    } catch { setError(true) }
  }
  return <div className="lumo-workflow-section">
    <details><summary>预览交付报告</summary><pre>{report}</pre></details>
    <p className="lumo-workflow-hint">报告包含成员、任务和验收摘要，分享前请核对内容。</p>
    <ChatButton type="button" onClick={download}>下载交付报告</ChatButton>
    {error ? <p role="alert">下载失败，可展开预览复制 Markdown 报告。</p> : null}
  </div>
}

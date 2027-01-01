import { useState } from 'react'
import { workflowBudgetError } from '../../../acp-engines/src/project-workflow-budget.ts'
import { suggestedRepairs } from '../../../acp-engines/src/project-workflow-evidence.ts'
import { affectedTasks } from '../../../acp-engines/src/project-workflow-recovery.ts'
import { PROJECT_WORKFLOW_LIMITS, type ProjectWorkflow } from '../../../acp-engines/src/project-workflow-model.ts'
import type { WorkflowAction } from './project-workflow-panel.tsx'
import { ChatButton } from './chat-button.tsx'

export function retryError(run: ProjectWorkflow) {
  if (run.group?.merged.length || run.mergedAt) return '已有仓库合入，请先核对各仓库的合并状态。当前流程不能恢复或返工。'
  if ((run.previousEvidence?.length ?? 0) >= PROJECT_WORKFLOW_LIMITS.previousEvidence) return '此前验收记录已达容量上限。为保留现有证据，请沿用配置新建流程。'
  if (!run.checks.length) return '缺少验收命令，请沿用配置新建流程并添加命令。'
  return workflowBudgetError(run)
}

export function WorkflowRecovery({ run, disabled, send }: { run: ProjectWorkflow; disabled: boolean; send: WorkflowAction }) {
  const unfinished = run.tasks.filter(task => task.state !== 'completed').map(task => task.id)
  const [repair, setRepair] = useState(!unfinished.length)
  const [selected, setSelected] = useState(() => suggestedRepairs(run))
  const [reason, setReason] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [accepted, setAccepted] = useState(false)
  const blocked = retryError(run) ?? ((run.reworks?.length ?? 0) >= (run.policy?.maxReworks ?? 2)
    ? '已达到恢复与返工总上限。如需继续开发，请沿用配置新建流程。' : undefined)
  const affected = affectedTasks(run.tasks, repair ? [...selected, ...unfinished] : unfinished)
  const downstream = affected.filter(id => !unfinished.includes(id) && (!repair || !selected.includes(id)))
  const titles = (ids: string[]) => run.tasks.filter(task => ids.includes(task.id)).map(task => task.title).join('、')
  const invalid = disabled || accepted || !!blocked || !confirmed || (repair ? !selected.length || !reason.trim() || reason.length > 2000 : !unfinished.length)
  async function submit() {
    if (invalid) return
    const ok = await send({ runId: run.id, expected: run.updatedAt,
      ...(repair ? { action: 'repair', taskIds: selected, reason: reason.trim() } : { action: 'resume' }) })
    if (ok) setAccepted(true)
    setConfirmed(false)
  }
  return <section className="lumo-workflow-section" aria-label="复核与恢复">
    <h4>复核与恢复</h4>
    <p>{run.state === 'interrupted' ? '执行中断，部分结果可能还未写入记录。' : run.state === 'cancelled' ? '流程已停止，请确认成员进程已退出。' : '流程执行失败，请核对任务错误和验收记录。'}
      请先检查工作区和当前分支，确认提交是否已合入。流程不会自行恢复或合并。</p>
    {blocked ? <p role="status">{blocked}</p> : accepted ? <p role="status">已提交，等待流程状态更新。</p> : <>
      {unfinished.length ? <label className="lumo-workflow-field">继续方式
        <select value={repair ? 'repair' : 'resume'} disabled={disabled} onChange={event => { setRepair(event.target.value === 'repair'); setConfirmed(false) }}>
          <option value="resume">恢复未完成任务</option>
          <option value="repair">定向返工</option>
        </select>
      </label> : <p>全部任务已完成。可在下方重新验收，或指定需要返工的任务。</p>}
      {repair ? <>
        <fieldset className="lumo-workflow-dependencies lumo-workflow-options" disabled={disabled}>
          <legend>选择返工任务</legend>
          {run.tasks.map(task => <label key={task.id}>
            <input type="checkbox" checked={selected.includes(task.id)}
              onChange={event => {
                setSelected(event.target.checked ? [...selected, task.id] : selected.filter(id => id !== task.id))
                setConfirmed(false)
              }} />
            {task.title}{run.group ? ' · ' + (task.repositoryId ?? 'main') : ''}
          </label>)}
        </fieldset>
        <label className="lumo-workflow-field">返工原因
          <textarea value={reason} maxLength={2000} rows={3} disabled={disabled} placeholder="说明问题和修复要求" onChange={event => { setReason(event.target.value); setConfirmed(false) }} />
        </label>
      </> : null}
      {unfinished.length ? <p>包含未完成任务 · {titles(unfinished)}</p> : null}
      {downstream.length ? <p>连带重跑的下游任务 · {titles(downstream)}</p> : null}
      <p className="lumo-workflow-hint">本轮将重新派发 {affected.length} 个任务，保留先前工作区，并计入恢复与返工总上限。完成后重新验收。</p>
      <div className="lumo-workflow-dependencies">
        <label><input type="checkbox" disabled={disabled} checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />已核对工作区和派发范围</label>
      </div>
      <ChatButton type="button" disabled={!!invalid} onClick={() => void submit()}>{repair ? '确认定向返工' : '恢复未完成任务'}</ChatButton>
    </>}
  </section>
}

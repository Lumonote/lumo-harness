import type { WorktreeResult } from '../../../../shared/seam-contracts/worktree-lease.ts'
import type { ProjectTask, ProjectWorkflow } from '../../../acp-engines/src/project-workflow-model.ts'
import { taskWorkspaceId } from '../../../acp-engines/src/project-workflow-recovery.ts'

// Provenance only. Never serialize file contents, private paths, credentials or
// an assertion of approval into this shared view of two different authorities.
type Snapshot = Readonly<{
  source: 'subagent' | 'project'
  task: string
  run: string | undefined
  workspaceRun: string | undefined
  host: string | undefined
  repository: string | undefined
  base: string | undefined
  head: string
  dirty: boolean
  files: number
  incomplete: boolean
  digest: string | undefined
}>
export function leaseSnapshot(result: WorktreeResult): Snapshot {
  return {
    source: 'subagent', task: result.lease.taskId, run: undefined, workspaceRun: result.lease.id, host: undefined,
    repository: undefined, base: result.lease.revision, head: result.head, dirty: result.dirty,
    files: result.files.length, incomplete: result.omitted.length > 0, digest: result.digest,
  }
}
export function taskSnapshot(run: ProjectWorkflow, task: ProjectTask): Snapshot | undefined {
  const { workspace, changes } = task
  // workspace.runId is a host-generated room-scoped key, distinct from the
  // logical workflow ID. The runner verifies the binding before each action.
  if (!changes || !run.tasks.includes(task) || (run.reworks?.length ?? 0) > 5 ||
      (workspace && workspace.taskId !== taskWorkspaceId(run, task.id))) return undefined
  return {
    source: 'project', task: task.id, run: run.id, workspaceRun: workspace?.runId,
    host: run.group?.hostId, repository: task.repositoryId ?? 'main',
    base: workspace?.baseCommit, head: changes.head, dirty: !!changes.status, files: changes.files.length,
    incomplete: changes.truncated || (!!changes.commit && changes.head !== changes.commit), digest: undefined,
  }
}
function sha(value?: string) {
  return value && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value) ? value : '未记录有效版本'
}
export function WorktreeEvidence({ snapshot }: { snapshot: Snapshot | undefined }) {
  if (!snapshot) return <small>工作树与任务记录不一致，请核对原始记录。</small>
  const {source, task, run, host, repository, base, head, dirty, files, incomplete, digest} = snapshot
  return <details style={{overflowWrap:'anywhere'}}>
    <summary>工作树版本与范围</summary>
    <p>{source==='subagent' ? '子代理租约' : '群组工作树'} {snapshot.workspaceRun || '未记录'} · 任务 {task}</p>
    {run ? <p>群组流程 {run}</p> : null}
    <p>宿主 {host || '未记录'} · 仓库标识 {repository || '未记录'}</p>
    <p>工作树基线 <code>{sha(base)}</code><br/>采集时 HEAD <code>{sha(head)}</code></p>
    {digest ? <p>快照摘要 <code>{digest}</code></p> : null}
    <p>记录 {files} 个文件{incomplete ? '，差异存在遗漏、截断或版本不符' : ''}。{dirty ? '存在未提交改动，HEAD 无法覆盖这些内容。' : ''}外部 CI 和合并权限需单独核对。</p>
  </details>
}

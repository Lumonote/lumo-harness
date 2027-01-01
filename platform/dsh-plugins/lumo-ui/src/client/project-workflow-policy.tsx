import { parseWorkflowPolicy, type WorkflowPolicy, type WorkflowUsage } from '../../../acp-engines/src/project-workflow-budget.ts'
import type { ProjectWorkflow } from '../../../acp-engines/src/project-workflow-model.ts'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import './project-workflow-controls.css'

const defaults = parseWorkflowPolicy({})
export function policyDraft(policy?: WorkflowPolicy) {
  return {
    seconds: policy?.maxDurationMs ? String(policy.maxDurationMs / 1000) : '',
    tokens: String(policy?.maxTokens ?? ''),
    reworks: String(policy?.maxReworks ?? ''),
    strict: !!policy?.strictEvidence,
    automatic: !!policy?.autoRework,
  }
}
type Draft = ReturnType<typeof policyDraft>

export function readPolicy(draft: Draft, existing?: WorkflowPolicy) {
  const { seconds, tokens, reworks, strict, automatic } = draft
  if (!seconds && !tokens && !reworks && !strict && !automatic) return existing ? { policy: {} } : {}
  if (seconds && !/^\d+(?:\.\d{1,3})?$/u.test(seconds)) throw new Error('执行时长请填 1 到 86400 秒，最多保留三位小数')
  if (tokens && !/^\d+$/u.test(tokens)) throw new Error('Token 上限请填正整数')
  return { policy: parseWorkflowPolicy({
    ...(seconds ? { maxDurationMs: Math.round(Number(seconds) * 1000) } : {}),
    ...(tokens ? { maxTokens: Number(tokens) } : {}),
    ...(reworks ? { maxReworks: Number(reworks) } : {}),
    ...(strict ? { strictEvidence: true } : {}),
    ...(automatic ? { autoRework: true } : {}),
  }) }
}

export function WorkflowPolicyFields({ draft, edit, disabled }: { draft: Draft; edit(draft: Draft): void; disabled: boolean }) {
  const { seconds, tokens, reworks, strict, automatic } = draft
  return <details className="lumo-workflow-section">
    <summary>流程预算与验收{strict ? ' · 严格逐条验收' : ''}{automatic ? ' · 自动返工' : ''}</summary>
    <div className="lumo-workflow-limits">
      <label className="lumo-workflow-field">执行时长上限（秒）
        <input inputMode="decimal" maxLength={20} value={seconds} placeholder="不限" disabled={disabled}
          onChange={event => edit({ ...draft, seconds: event.target.value })} />
      </label>
      <label className="lumo-workflow-field">Token 上限
        <input inputMode="numeric" maxLength={20} value={tokens} placeholder="不限" disabled={disabled}
          onChange={event => edit({ ...draft, tokens: event.target.value })} />
      </label>
    </div>
    <p className="lumo-workflow-hint">时长只计执行时间，上限 24 小时。设置 Token 上限后，达到上限或用量未知时暂停后续派发。并行中的任务可能超出上限。</p>
    <label className="lumo-workflow-field">恢复与返工总上限
      <select value={reworks} disabled={disabled} onChange={event => edit({ ...draft, reworks: event.target.value, automatic: automatic && event.target.value !== '0' && !!event.target.value })}>
        <option value="">默认 {defaults.maxReworks} 轮</option>
        {[0, 1, 2, 3, 4, 5].map(n => <option key={n} value={String(n)}>{n} 轮</option>)}
      </select>
    </label>
    <fieldset className="lumo-workflow-dependencies lumo-workflow-options">
      <label><input type="checkbox" checked={strict} disabled={disabled}
        onChange={event => edit({ ...draft, strict: event.target.checked, automatic: automatic && event.target.checked })} />严格逐条验收</label>
      <small className="lumo-workflow-hint">每行验收条件都要有独立评审结论和对应的检查证据。</small>
      <label><input type="checkbox" checked={automatic} disabled={disabled || !strict || !reworks || reworks === '0'}
        onChange={event => edit({ ...draft, automatic: event.target.checked })} />允许自动定向返工</label>
      <small className="lumo-workflow-hint">需开启严格验收并选择 1 到 5 轮上限。自动返工会重新派发未通过的任务及其下游，合并仍需手动确认。</small>
    </fieldset>
  </details>
}

type Totals = WorkflowUsage['byRole'][string]
function tokenCount(value?: Totals) {
  return !value || value.turns === value.unmetered ? '未知' : value.totalTokens.toLocaleString('zh-CN') + (value.unmetered ? '（部分）' : '')
}
function cost(value?: Totals) {
  return value?.priced ? value.costUsd.toLocaleString('zh-CN', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 }) + (value.priced < value.turns ? '（部分）' : '') : '未知'
}

export function WorkflowUsageSummary({ run, roles }: { run: ProjectWorkflow; roles: RoomView['roles'] }) {
  const { usage, policy } = run
  return <div className="lumo-workflow-section">
    <h4>执行用量 · {policy?.strictEvidence ? '严格逐条验收' : '常规验收'}{policy?.autoRework ? ' · 自动返工' : ''}</h4>
    <dl className="lumo-workflow-limits">
      <div><dt>累计执行时间</dt><dd>{usage ? usage.elapsedMs / 1000 + ' 秒' : '未知'}{policy?.maxDurationMs ? ' / ' + policy.maxDurationMs / 1000 + ' 秒' : ''}</dd></div>
      <div><dt>Token</dt><dd>{tokenCount(usage)}{policy?.maxTokens ? ' / ' + policy.maxTokens.toLocaleString('zh-CN') : ''}</dd></div>
      <div><dt>已报费用（美元）</dt><dd>{cost(usage)}</dd></div>
      <div><dt>恢复与返工</dt><dd>{run.reworks?.length ?? 0} / {policy?.maxReworks ?? defaults.maxReworks} 轮</dd></div>
    </dl>
    {usage?.turns ? <details>
      <summary>成员用量 · {usage.turns} 次调用</summary>
      {Object.entries(usage.byRole).map(([id, value]) => <p key={id}>
        {roles.find(role => role.id === id)?.name ?? id} · {value.turns} 次 · Token {tokenCount(value)} · 费用 {cost(value)}
      </p>)}
    </details> : null}
    {usage && (usage.unmetered || usage.turns > usage.priced) ? <small className="lumo-workflow-hint">未上报 Token 的调用 {usage.unmetered} 次，费用未知 {usage.turns - usage.priced} 次。合计仅含已上报的用量。</small> : null}
  </div>
}

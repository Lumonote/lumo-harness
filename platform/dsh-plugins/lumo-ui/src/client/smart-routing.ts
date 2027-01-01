import type { AdapterCapability } from '../../../../shared/seam-contracts/adapter-manifest.ts'
import type { RoomRole, RoomStep, RoomView } from '../../../acp-engines/src/role-room-model.ts'
import type { EngineUsage } from '../../../acp-engines/src/room-usage.ts'
import type { SessionModels } from '../../../acp-engines/src/session-models.ts'
import { adapterCapabilityLabels, missingAdapterCapabilities } from '../../../acp-engines/src/room-adapter-capabilities.ts'
import { resolveToolModelId, toolDefaultModelId } from '../../../acp-engines/src/tool-model-view.ts'
import type { EngineProbeView } from './acp-session-panel.tsx'

export const modes = { balanced: '智能均衡', quality: '质量优先', speed: '速度优先', cost: '成本优先' }
export type Mode = keyof typeof modes
export const tasks = { review: '独立评审', planning: '架构规划', testing: '测试验证', frontend: '前端开发',
  backend: '后端开发', documentation: '文档写作', gpu: 'GPU 计算', general: '代码修改', question: '日常问答' }
type Task = keyof typeof tasks
const patterns: Record<Task, RegExp> = {
  review: /代码审查|评审|审阅|复核|审计|审查代码|\b(?:review|audit)\b/iu,
  planning: /架构|规划|技术方案|拆解|系统设计|设计方案|\b(?:architect(?:ure)?|planning|design)\b/iu,
  testing: /测试|回归|验收|覆盖率|单测|\b(?:tests?|testing|qa|vitest|pytest)\b/iu,
  frontend: /前端|界面|页面|样式|交互|\b(?:css|react|vue|ui|frontend)\b/iu,
  backend: /后端|服务端|接口|数据库|网关|\b(?:backend|api|sql|server)\b/iu,
  documentation: /文档|手册|撰写|翻译|\b(?:docs?|documentation|readme|translate)\b/iu,
  gpu: /显卡|显存|模型训练|训练模型|深度学习|模型微调|gpu|cuda|pytorch|tensorflow/iu,
  general: /代码|仓库|实现|修复|重构|开发|编程|\b(?:fix|refactor|implement|code|repo)\b/iu,
  question: /问答|解释|咨询|答疑|\b(?:explain|question)\b/iu,
}

export function classify(text: string, image = false) {
  const match = (Object.keys(tasks) as Task[]).find(key => patterns[key].test(text))
  const task: Task = match ?? 'question'
  const needs = new Set<AdapterCapability>()
  if (image || /分析图片|识别截图|读图|查看截图/u.test(text)) needs.add('image')
  if (/联网搜索|上网查询|搜索网页|\bweb search\b/iu.test(text)) needs.add('webSearch')
  if (/操作电脑|控制桌面|控制鼠标|\bcomputer use\b/iu.test(text)) needs.add('computerUse')
  if (task !== 'review' && !/不要修改|只读|仅分析|不要改动|无需修改|\bread.only\b/iu.test(text)
    && /重构|(?:代码|仓库|文件)(?:修改|改动|编辑)|(?:调整|改动|修改|编辑).{0,12}(?:代码|仓库|文件)|新增文件|实现.{0,16}(?:代码|接口|功能)|修复.{0,16}(?:问题|错误|漏洞|bug)|\b(?:refactor|edit files|modify code|fix (?:the )?bug)\b/iu.test(text)) needs.add('codeEdit')
  const complex = task === 'planning' || task === 'review' || /复杂|大规模|多文件|推理|跨模块|\b(?:complex|reasoning)\b/iu.test(text)
  return { task, needs: [...needs], complex, gpu: patterns.gpu.test(text) }
}

export type Rate = { input: number; output: number }
export const rateKey = (engine: string, model: string) => JSON.stringify([engine, model])
export function validRate(value: unknown): value is Rate {
  const rate = value as Rate
  return !!rate && [rate.input, rate.output].every(n => Number.isFinite(n) && n >= 0 && n <= 1_000_000)
}
export const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

// A group-specific limit does not prove that every model on the account is exhausted.
export function quotaFor(item: EngineUsage | undefined, now: number) {
  if (!item || !Array.isArray(item.windows)) return
  const stamp = Date.parse(item.updatedAt ?? '')
  if (!Number.isFinite(stamp) || now - stamp > 300_000 || stamp > now + 30_000) return
  const valid = item.windows.filter(w => w && typeof w.label === 'string' && isAmount(w.usedPercent) && w.usedPercent <= 100
    && (w.resetsAt === undefined || Date.parse(w.resetsAt) > now))
  const account = valid.filter(w => ('scope' in w && w.scope === 'account') ||
    (!('scope' in w) && ['codex', 'codex-acp'].includes(item.engineId)))
  const peak = (account.length ? account : valid).sort((a,b) => b.usedPercent - a.usedPercent)[0]
  if (!peak) return
  // A very small positive balance may round to zero. Only an actual 100% window blocks the account.
  return { remaining: 100 - peak.usedPercent, account: account.length > 0,
    reset: peak.resetsAt, label: peak.label }
}

export function history(steps: RoomStep[]) {
  const done = steps.filter(s => s.state === 'completed' || s.state === 'failed')
  const completed = done.filter(s => s.state === 'completed')
  const times = completed.map(s => Date.parse(s.endedAt ?? '') - Date.parse(s.startedAt ?? '')).filter(isAmount)
  const costs = done.map(s => s.costUsd).filter(isAmount)
  const sum = (values: number[]) => values.reduce((a,b) => a+b,0)
  return { attempts: done.length, successes: completed.length, meanMs: times.length ? sum(times) / times.length : undefined,
    cost: sum(costs), priced: costs.length, meanCost: costs.length ? sum(costs) / costs.length : undefined }
}
export interface Target {
  id: string; name: string; engineId: string; role?: RoomRole; models?: SessionModels | undefined
  current?: string | undefined; alternatives?: boolean; continuation?: boolean
}
export interface RoutingInput {
  engines: EngineProbeView[]; targets: Target[]; room?: RoomView | undefined; text: string; image?: boolean
  mode: Mode; usage: EngineUsage[]; now: number; rates: Record<string, Rate>; tokens: Rate
  author?: string | undefined
}
const weights: Record<Mode, number[]> = {
  // Task fit, successful completions, measured speed, costs, account headroom.
  balanced: [32, 22, 14, 16, 16], quality: [36, 43, 4, 3, 14],
  speed: [22, 10, 51, 5, 12], cost: [20, 10, 4, 54, 12],
}
export function recommend(input: RoutingInput) {
  const { task, complex, needs } = classify(input.text, input.image)
  const steps = input.room?.turns.flatMap(t => t.steps.filter(s => s.purpose === 'reply')) ?? []
  const author = task === 'review' ? input.targets.find(t => t.id === input.author) : undefined
  const currentModel = (target: Target) => {
    const config = input.engines.find(e => e.id === target.engineId)?.configModel
    return resolveToolModelId(config, target.models?.currentModelId || target.current) ?? toolDefaultModelId(config)
  }
  // A role can switch tools between writing the code and requesting review.
  const prior = author && steps.findLast(s => s.roleId === author.id && s.state === 'completed')
  const priorConfig = input.engines.find(e => e.id === prior?.engineId)?.configModel
  const sourceModel = prior?.modelId ? resolveToolModelId(priorConfig, prior.modelId) : author && currentModel(author)
  const options = input.targets.flatMap(target => {
    const engine = input.engines.find(e => e.id === target.engineId)
    const role = target.role
    const quota = quotaFor(input.usage.find(e => e.engineId === target.engineId), input.now)
    const missing = missingAdapterCapabilities([...new Set([...needs, ...role?.requiredAdapterCapabilities ?? []])], engine?.adapterCapabilities)
    const isAuthor = author?.id === target.id || (!!author?.role?.agentId && author.role.agentId === role?.agentId)
    const excluded = !engine?.available ? '工具未就绪' : isAuthor ? '作者不参与本次独立评审'
      : missing.length ? '缺少已声明能力 · ' + missing.map(k => adapterCapabilityLabels[k]).join('、')
        : quota?.account && quota.remaining === 0 ? '账号额度已用尽' : ''
    const current = currentModel(target)
    const choices = [{ id: '', model: current, name: current || '工具默认模型' }]
    if (!excluded && target.alternatives) for (const option of target.models?.availableModels ?? []) {
      const model = resolveToolModelId(engine?.configModel, option.id)
      if (option.id && model && !choices.some(entry => entry.model === model)) choices.push({ id: option.id, model, name: option.name })
    }
    return choices.map(choice => {
      const model = choice.model
      const blocked = excluded || (sourceModel && sourceModel.toLowerCase() === model?.toLowerCase() ? '与作者使用相同模型' : '')
      const signals: string[] = []
      const explicit = role?.capabilities?.includes(task)
      const aligned = explicit || (role && patterns[task].test([role.name, role.instruction, ...role.skills ?? [], ...role.capabilities ?? []].join(' ')))
      if (aligned) signals.push((explicit ? '职责匹配' : '描述匹配') + ' · ' + tasks[task])
      if (sourceModel && model && !blocked && (!prior || prior.modelId)) signals.push('与作者模型不同')
      else if (author && !blocked) signals.push('需核对评审模型')
      const samples = steps.filter(step => step.roleId === target.id && step.engineId === target.engineId
        && !!model && step.modelId === model)
      const stats = history(samples)
      if (samples.some(s => s.modelSource === 'session')) signals.push('历史含会话选型')
      const key = model && rateKey(target.engineId, model)
      const rate = key ? input.rates[key] : undefined
      const estimate = validRate(rate) ? (rate.input * input.tokens.input + rate.output * input.tokens.output) / 1e6 : undefined
      const price = estimate ?? stats.meanCost
      const hint = (model ?? '') + ' ' + choice.name
      const reasoner = /(?:^|[- ./_])(?:reasoning|reasoner|thinking|pro|opus|o[134])(?:$|[- ./_])/iu.test(hint)
      const light = /(?:^|[- ./_])(?:fast|mini|flash|haiku|lite|nano)(?:$|[- ./_])/iu.test(hint)
      const favorReasoning = complex || input.mode === 'quality'
      if (favorReasoning && reasoner) signals.push('模型名称提示推理型')
      const coldStart = !stats.attempts && light
      if (!favorReasoning && coldStart) signals.push('模型名称提示轻量型')
      // A label is a weak cold-start hint. It must not dominate measured results.
      const fit = (explicit ? 0.85 : aligned ? 0.7 : 0.3) + (favorReasoning ? +reasoner * .12 : +coldStart * .025)
      const reliability = (stats.successes+2)/(stats.attempts+4)
      const speed = stats.meanMs === undefined ? (coldStart ? 0.62 : 0.5) : 30000/(30000+stats.meanMs)
      const cost = price === undefined ? 0.38 : 0.52 + 0.48/(1+price*100)
      const headroom = quota?.account ? quota.remaining/100 : .5
      const values = [fit, reliability, speed, cost, headroom]
      const score = weights[input.mode].reduce((total,w,i) => total + w*values[i]!, 0)
        + (sourceModel && model && sourceModel !== model ? 10 : 0) - (quota?.account && quota.remaining <= 10 ? 12 : 0)
      return { target, engine, choice, key, stats, signals, quota, estimate, blocked, score }
    })
  })
  return options.sort((a,b) => Number(!!a.blocked) - Number(!!b.blocked) || b.score - a.score
    || Number(!!a.target.continuation) - Number(!!b.target.continuation)
    || Number(!!a.choice.id) - Number(!!b.choice.id))
}
export type Route = ReturnType<typeof recommend>[number]

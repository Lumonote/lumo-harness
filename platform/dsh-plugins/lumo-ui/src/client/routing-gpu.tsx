import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, ApiError } from './api.ts'
import { ClusterSandbox, type GpuRecommendation } from './cluster-sandbox.tsx'
import { backendName, type Recommendation } from './cluster-sandbox-routing.tsx'
import './routing-gpu.css'

type Demand = { count: number; backend?: Recommendation['backend']; intent?: 'create' | 'temporary' }
type Result = { message: string; choice?: GpuRecommendation; expires?: number }
const validName = (name: unknown) => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/u.test(name)
const digits = new Map(Object.entries({ 一: 1, 二: 2, 两: 2, 双: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }))

function cardCount(token: string) {
  const tens = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/u.exec(token)
  if (tens) return (digits.get(tens[1] ?? '') ?? 1) * 10 + (digits.get(tens[2] ?? '') ?? 0)
  return digits.get(token) ?? Number(token)
}

// Keep the draft in the browser. The placement service only needs a device
// count, a backend (where specified), and the requested sandbox lifecycle.
function gpuDemand(task: string): Demand | string | null {
  const text = task.normalize('NFKC').toLowerCase()
  if (!/显卡|显存|模型训练|训练模型|深度学习|模型微调|gpu|cuda|pytorch|tensorflow/u.test(text) ||
      /(?:不(?:使用|要|用|需要)|无需|禁用|without|no)\s*(?:gpu|显卡|cuda)|cpu[- ]only/u.test(text)) return null
  // Avoid reading the digits in device names (A100, H200) as a card count.
  const before = text.match(/(?<![a-z0-9.])([0-9]+(?:\.[0-9]+)?|[一二两双三四五六七八九十]+)\s*(?:张|块|台|个|x|×|-)?\s*(?:gpu|显卡|(?:nvidia\s*)?[ah]\d{2,3}\b)/u)
  const after = text.match(/(?:gpus?|显卡)\s*(?:数量|数)?\s*(?:x|×|=|:)\s*(\d+(?:\.\d+)?)/u)
  const count = cardCount(before?.[1] ?? after?.[1] ?? '1')
  if (!Number.isInteger(count) || count < 1 || count > 128) return '请指定 1 至 128 张 GPU。'
  const kubernetes = /\b(?:k8s|kubernetes)\b|原生集群/u.test(text)
  const docker = /\bdocker\b/u.test(text)
  const persistent = /常驻|持久|驻留|\b(?:persistent|resident)\b/u.test(text)
  const temporary = /临时|一次性|\b(?:temporary|one-shot)\b/u.test(text)
  if (kubernetes && docker) return '请指定 Kubernetes 或 Docker 中的一种环境。'
  if (persistent && temporary) return '请指定临时运行或常驻开发中的一种方式。'
  return { count, ...(kubernetes ? { backend: 'kubernetes' } : docker ? { backend: 'docker' } : {}),
    ...(persistent ? { intent: 'create' } : temporary ? { intent: 'temporary' } : {}) }
}

export function GpuMatch({ task, disabled }: { task: string; disabled: boolean }) {
  if (disabled) return null
  const demand = gpuDemand(task)
  if (!demand) return null
  if (typeof demand === 'string') return <p role="status">{demand}</p>
  // Only changing a placement requirement invalidates an in-flight lookup.
  return <GpuLookup key={JSON.stringify(demand)} {...demand} />
}

function GpuLookup({ count, backend, intent }: Demand) {
  const [result, setResult] = useState<Result>()
  const [opening, setOpening] = useState<GpuRecommendation>()
  const [revision, refresh] = useState(0)
  const active = useRef<AbortController | undefined>(undefined)
  const sandbox = useRef<HTMLDialogElement>(null)
  // Keep placement inputs and the parent dialog inert while the sandbox owns a pending operation.
  useLayoutEffect(() => {
    const dialog = sandbox.current
    if (!dialog) return
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    return () => dialog.close?.()
  }, [opening])
  const label = intent === 'create' ? '常驻开发' : intent === 'temporary' ? '临时运行' : '自动匹配'
  useEffect(() => {
    const controller = active.current = new AbortController()
    const { signal } = controller
    let timeout: ReturnType<typeof setTimeout>, expiry: ReturnType<typeof setTimeout>
    setResult(undefined)
    const debounce = setTimeout(async () => {
      if (signal.aborted) return
      timeout = setTimeout(() => {
        if (signal.aborted) return
        controller.abort()
        setResult({ message: '查询 GPU 资源超时，请重新匹配。' })
      }, 25_000)
      try {
        const { recommendation: match } = await api<{ recommendation: Recommendation | null }>('/lumo/api/sandboxes', {
          method: 'POST', cache: 'no-store', signal,
          body: JSON.stringify({ action: 'recommend', task: [count, 'GPU', backend].filter(Boolean).join(' '), intent }),
        })
        if (signal.aborted) return
        if (match === null) { setResult({ message: '当前授权范围内没有匹配的 GPU 环境。' }); return }
        if (match.language !== 'gpu' || !validName(match.pool) || !validName(match.profile) ||
          !['docker', 'kubernetes'].includes(match.backend) || (backend && match.backend !== backend)) throw new Error()
        const choice: GpuRecommendation = { pool: match.pool, profile: match.profile, backend: match.backend, language: 'gpu',
          minGpus: count, ...(intent && { intent }) }
        setResult({ choice, message: '尚未预留资源。进入后会重新检查权限和可用量。', expires: Date.now() + 30_000 })
        expiry = setTimeout(() => setResult({ message: 'GPU 资源信息已过期，请重新匹配。' }), 30_000)
      } catch (error) {
        if (!signal.aborted) setResult({ message: error instanceof ApiError && [401, 403].includes(error.status)
          ? '当前账号无权查询 GPU 资源，请检查授权。' : '暂时无法查询 GPU 资源，请稍后重试。' })
      } finally { clearTimeout(timeout) }
    }, 500)
    return () => { clearTimeout(debounce); clearTimeout(timeout); clearTimeout(expiry); controller.abort() }
  }, [count, backend, intent, revision])

  if (opening) return createPortal(<dialog ref={sandbox} className="lumo-routing-sandbox" aria-label="GPU 沙箱"
    onCancel={event => {
      event.preventDefault()
      event.stopPropagation()
      if (!event.currentTarget.querySelector('.lumo-sandbox[aria-busy=true]')) setOpening(undefined)
    }}>
    <ClusterSandbox mode="local" initialGpu={opening} onClose={() => setOpening(undefined)} />
  </dialog>, document.body)
  const choice = result?.choice
  return <section className="lumo-routing-gpu" aria-label="GPU 沙箱推荐">
    <header><strong>GPU 沙箱</strong><span>至少 {count} 张 GPU · {backend ? backendName(backend) + ' · ' : ''}{label}</span></header>
    {choice && <div>{backendName(choice.backend)} · 资源池 <bdi>{choice.pool}</bdi> · 模板 <bdi>{choice.profile}</bdi></div>}
    <small role="status">{result?.message ?? '正在匹配可用的 GPU 环境…'}</small>
    <footer>
      {choice && <button type="button" onClick={() => {
        if (Date.now() >= (result?.expires ?? 0)) setResult({ message: 'GPU 资源信息已过期，请重新匹配。' })
        else setOpening(choice)
      }}>进入 GPU 沙箱</button>}
      {result ? <button type="button" onClick={() => refresh(n => n + 1)}>重新匹配</button>
        : <button type="button" onClick={() => { active.current?.abort(); setResult({ message: '已取消 GPU 匹配。' }) }}>取消匹配</button>}
    </footer>
  </section>
}

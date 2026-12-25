import { Component, Suspense, lazy, useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { recordTiming, timingNow } from './workbench-timing.ts'

class SurfaceBoundary extends Component<{ children: ReactNode; retry(): void; label: string; failed(): void }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override componentDidCatch() { this.props.failed() }
  override render() {
    return this.state.failed
      ? <div role="alert">{this.props.label}暂时无法加载。<button type="button" onClick={() => {
        this.props.retry()
        this.setState({ failed: false })
      }}>重新加载</button></div>
      : this.props.children
  }
}

/** React caches rejected lazy promises. Create a fresh type on explicit retry. */
export function lazySurface<P extends object>(load: () => Promise<ComponentType<P>>, options?: {
  label: string
  failed?(props: P): void
}) {
  const create = () => lazy(async () => {
    const start = timingNow()
    const View = await load()
    const loaded = timingNow()
    recordTiming('import', start)
    let firstMount = true
    function MeasuredView({ input }: { input: P }) {
      useEffect(() => {
        if (firstMount) { firstMount = false; recordTiming('mount', loaded) }
      }, [])
      return <View {...input} />
    }
    return { default: function LoadedSurface({ input }: { input: P }) {
      return <MeasuredView input={input} />
    } }
  })
  const initial = create()
  return function DeferredSurface(props: P) {
    const [Page, setPage] = useState(() => initial)
    return <SurfaceBoundary retry={() => setPage(() => create())} label={options?.label ?? '页面'} failed={() => options?.failed?.(props)}>
      <Suspense fallback={<div role="status" aria-busy="true">{options ? <><progress aria-label={options.label} /> 正在加载{options.label}…</> : '正在加载页面…'}</div>}><Page input={props} /></Suspense>
    </SurfaceBoundary>
  }
}

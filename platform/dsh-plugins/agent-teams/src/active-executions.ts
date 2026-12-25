import type { MemberRun } from './roster.ts'

/** Local ownership only. Durable execution/stop records remain on the task board. */
export class ActiveExecution {
  readonly controller = new AbortController()
  private run?: MemberRun
  private disposal?: Promise<void>
  private acknowledge!: () => void
  readonly ended = new Promise<void>(resolve => { this.acknowledge = resolve })

  constructor(private readonly warn: (message: string) => void) {}

  attach(run: MemberRun): void {
    this.run = run
    if (this.controller.signal.aborted) this.stop()
  }

  confirmEnded(): void { this.acknowledge() }

  stop(): void {
    this.controller.abort(new Error('团队任务已请求停止'))
    // A successful dispose only acknowledges the command, not the remote execution.
    void this.dispose()
  }

  async dispose(): Promise<void> {
    if (!this.run) return
    this.disposal ??= Promise.resolve().then(() => this.run!.dispose()).catch(error => {
      this.warn(`agent-teams: 停止/释放执行句柄失败：${String(error)}`)
    })
    await this.disposal
  }

  async waitForStop(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([this.ended.then(() => true), new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      })])
    } finally { clearTimeout(timer) }
  }
}

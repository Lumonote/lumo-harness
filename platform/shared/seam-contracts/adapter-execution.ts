import type { StartChildRequest, ChildResultBody } from './subagent-host.ts'

/** Node-local execution. A task supplies an adapter ID, never an executable or cwd. */
export interface AdapterExecutionSeam {
  run(input: { request: StartChildRequest; cwd: string; signal: AbortSignal }): Promise<ChildResultBody>
}

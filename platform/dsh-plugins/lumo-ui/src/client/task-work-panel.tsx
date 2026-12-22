import type { RemoteRequest } from './chat-remote-api.ts'
import type { ReviewActor } from './run-review-panel.tsx'
import { TaskCollaboratorsPanel } from './task-collaborators-panel.tsx'
import { TaskQuestionsPanel } from './task-questions-panel.tsx'
import { TaskProgressPanel } from './workforce-progress-panel.tsx'

export function TaskWorkPanel({ request, actor, taskID }: {request:RemoteRequest; actor:ReviewActor | null; taskID:string}) {
  return <>
    <TaskProgressPanel key={taskID} request={request} taskID={taskID}/>
    {actor ? <TaskQuestionsPanel request={request} actor={actor} taskID={taskID}/> : null}
    <TaskCollaboratorsPanel request={request} taskID={taskID}/>
  </>
}

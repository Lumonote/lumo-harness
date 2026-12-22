import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { RemoteRequest } from './chat-remote-api.ts'
import type { ReviewActor } from './run-review-panel.tsx'
import { visiblePoll } from './visible-poll.ts'
import {
  questionActions, questionEndpoint, questionStates, runtimeQuestionStates, validQuestionReceipt, validQuestions,
  type Question, type QuestionCommand, type QuestionInput, type QuestionPage,
} from './task-questions.ts'
import './task-questions.css'

interface Props {
  actor: ReviewActor
  request: RemoteRequest
  taskID?: string
  onOpen?: (taskID: string) => void
  refreshKey?: number
}
type Send = (input: QuestionInput) => void
type Editor = 'ask' | 'answer' | 'offer'
type Submission = { task:string; body:QuestionCommand }
const labels = { ask:'提出问题', answer:'发送答复', offer:'邀请接手' }
const success = {
  ask:'问题已登记，等待对方答复。', answer:'答复已保存，等待执行人领取。', offer:'转交邀请已发出，对方接受后生效。',
  accept:'已接手这个问题。', decline:'已婉拒转交。', withdraw:'已撤回邀请。',
  claim:'已记录领取，阅读答复后请确认接收。', consume:'已确认接收。', resume:'已记录继续执行的反馈。',
  cancel:'已撤销提问。需要其他成员答复时，请在任务中重新提问。',
  revoke:'已撤销本次澄清。请在任务详情核对运行状态。',
}
const secondary = 'lumo-button lumo-secondary'
const httpStatus = (err:unknown) => err && typeof err === 'object' && 'status' in err ? Number(err.status) : 0

function EditorForm({ action, request, task, actor, send, cancel, disabled, requester, asker, runtime }: {
  action:Editor; request:RemoteRequest; task:string; actor:ReviewActor; send:Send; cancel():void; disabled:boolean; requester?:string | undefined
  asker?:string
  runtime?:boolean
}) {
  const [content,setContent] = useState('')
  const [approved,setApproved] = useState(false)
  const [target,setTarget] = useState('')
  const [members,setMembers] = useState<string[]>([])
  const options = useId()
  const counter = useId()
  const needsMember = action !== 'answer'
  const needsRecipient = action === 'offer' || requester === actor.userId
  useEffect(() => {
    if (!needsMember) return
    const controller = new AbortController()
    type Collaborator = {subject_id:string; subject_type:string; access:string}
    void request<{collaborators: Collaborator[]}>(`/lumo/api/tasks/${encodeURIComponent(task)}/collaborators`, {
      cache:'no-store', signal:controller.signal,
    }).then(page => {
      if (controller.signal.aborted || !Array.isArray(page?.collaborators)) return
      setMembers(page.collaborators.filter(c => c?.subject_type === 'user' && c.access === 'contributor'
        && typeof c.subject_id === 'string' && c.subject_id !== actor.userId && c.subject_id !== asker).map(c => c.subject_id))
    }).catch(() => { /* A contributor may answer without visibility of the full grant list. */ })
    return () => controller.abort()
  },[request,task,actor.userId,needsMember,asker])
  const text = content.trim(), recipient = target.trim()
  const length = Array.from(content).length
  const invalid = (action !== 'offer' && (!text || length > 4000)) || (needsRecipient && !recipient)
    || (runtime && action === 'answer' && !approved)
    || recipient === actor.userId || recipient === asker || new TextEncoder().encode(recipient).length > 160
  return <form className="lumo-question-editor" onSubmit={event => {
    event.preventDefault()
    if (!disabled && !invalid) send({ action, ...(text ? {text} : {}), ...(recipient ? {target_user_id:recipient} : {}) })
  }}>
    {action !== 'offer' ? <>
      <label>{action === 'answer' ? '你的答复' : '需要澄清的问题'}
        <textarea aria-describedby={counter} rows={3} required value={content} disabled={disabled}
          onChange={event => { setContent(event.target.value); setApproved(false) }}/>
      </label>
      <small id={counter}>{length} / 4000 字</small>
      {runtime && action === 'answer' ? <label className="lumo-question-consent">
        <input type="checkbox" checked={approved} disabled={disabled} required onChange={event=>setApproved(event.target.checked)}/>
        <span>我同意将这份答复发送给任务使用的模型。请勿填写密钥和敏感信息。</span>
      </label> : null}
    </> : null}
    {needsMember ? <label>{action === 'offer' ? '接手人账号 ID' : needsRecipient ? '答复人账号 ID' : '答复人账号 ID（选填）'}
      <input list={options} placeholder={needsRecipient ? '选择或输入有协作权限的账号' : `默认任务发起人${requester ? ' · '+requester : ''}`}
        autoComplete="off" required={needsRecipient} value={target} maxLength={160}
        disabled={disabled} onChange={event => setTarget(event.target.value)}/>
      <datalist id={options}>{members.map(id=><option key={id} value={id}/>)}</datalist>
      <small>{recipient === actor.userId || recipient === asker ? '请选择提问者和本人之外的成员。' : action === 'offer'
        ? '对方确认接手后承担答复责任。任务执行人和权限保持不变。' : '仅可选择当前任务的协作成员。'}</small>
    </label> : null}
    <div className="lumo-surface-actions">
      <button className="lumo-button lumo-primary" type="submit" disabled={disabled || invalid}>{labels[action]}</button>
      <button className={secondary} type="button" disabled={disabled} onClick={cancel}>取消编辑</button>
    </div>
  </form>
}

function QuestionCard({ q, actor, request, disabled, send, onOpen }: {
  q:Question; actor:ReviewActor; request:RemoteRequest; disabled:boolean; send:Send; onOpen?:Props['onOpen']
}) {
  const [editing,setEditing] = useState<'answer'|'offer'>()
  const [confirmCancel,setConfirmCancel] = useState(false)
  const runtime = q.executor_kind === 'runtime'
  const cancelAction = runtime ? 'revoke' : 'cancel'
  const minutes = Math.max(0,Math.floor((Date.now()-Date.parse(q.updated_at))/60000))
  return <article data-reminder={q.reminder} aria-label={q.task_title || q.task_id}>
    <div className="lumo-question-line"><b>{q.task_title || q.task_id}</b>
      <span>{(runtime ? runtimeQuestionStates : questionStates)[q.status]}</span>
    </div>
    <small>{[q.project_id && '项目 '+q.project_id, '第 '+q.attempt+' 次运行', q.node_id && '节点 '+q.node_id,
      ['stale','resumed','cancelled'].includes(q.status) ? new Date(q.updated_at).toLocaleString() : minutes ? `已等待 ${minutes} 分钟` : '刚刚更新'].filter(Boolean).join(' · ')}</small>
    <small>{q.asked_by} 提问 · {q.answerer} 负责答复{q.offered_to ? ` · 等待 ${q.offered_to} 接手` : ''}</small>
    {runtime ? <small>自动执行 · 仅用于一次无工具文本问答。交付和验收状态请查看任务详情。</small> : null}
    <details><summary>运行信息</summary><small>任务 {q.task_id} · 运行 {q.run_id} · 执行者 {q.worker_id} · 问题修订 {q.revision}</small></details>
    <p>{q.prompt}</p>
    {q.answer ? <blockquote>{q.answer}</blockquote> : null}
    {q.reminder ? <strong>答复尚未确认接收，请核查执行进度。</strong> : null}
    {q.actions.includes('resume') ? <small>仅在实际继续执行后报告。此操作只登记人工进展。</small> : null}
    <div className="lumo-surface-actions">
      {q.actions.map(action => <button key={action} type="button" className={secondary} disabled={disabled}
        onClick={() => {
          if (action === cancelAction) setConfirmCancel(true)
          else if (action === 'answer' || action === 'offer') setEditing(action)
          else send({action})
        }}>{questionActions[action]}</button>)}
      {onOpen ? <button type="button" className={secondary} onClick={() => onOpen(q.task_id)}>查看对应任务</button> : null}
    </div>
    {confirmCancel && q.actions.includes(cancelAction) ? <div className="lumo-surface-actions">
      <span>{runtime ? '撤销仅阻止工作器继续接收本次澄清。已领取的内容可能已经传输。若需停止任务，请在任务详情中操作。'
        : '撤销后将保留问题记录，答复人无法再回复。'}</span>
      <button type="button" className={secondary} disabled={disabled} onClick={()=>send({action:cancelAction})}>确认{questionActions[cancelAction]}</button>
      <button type="button" className={secondary} disabled={disabled} onClick={()=>setConfirmCancel(false)}>保持提问</button>
    </div> : null}
    {editing && q.actions.includes(editing) ? <EditorForm key={editing} action={editing} task={q.task_id} actor={actor} asker={q.asked_by}
      request={request} disabled={disabled} runtime={runtime} send={send} cancel={()=>setEditing(undefined)}/> : null}
  </article>
}

export function TaskQuestionsPanel(props:Props) {
  const key = JSON.stringify([window.location.origin,props.actor.realm,props.actor.userId,props.taskID])
  return <QuestionFeed key={key} {...props}/>
}

function QuestionFeed({actor,request,taskID,onOpen,refreshKey}:Props) {
  const [page,setPage] = useState<QuestionPage>()
  const [cursors,setCursors] = useState([''])
  const [notice,setNotice] = useState('')
  const [error,setError] = useState('')
  const [busy,setBusy] = useState(false)
  const [retry,setRetry] = useState<Submission>()
  const [ask,setAsk] = useState(false)
  const [filter,setFilter] = useState<'all'|'answer'|'accept'|'remind'>('all')
  const read = useRef<AbortController | undefined>(undefined)
  const write = useRef<AbortController | undefined>(undefined)
  const cursor = cursors.at(-1) ?? ''

  const load = useCallback(async () => {
    if (write.current || navigator.onLine === false) return false
    read.current?.abort()
    const controller = read.current = new AbortController()
    try {
      const result = await request<QuestionPage>(questionEndpoint(taskID) + (cursor ? '?cursor='+cursor : ''),
        {signal:controller.signal,cache:'no-store'})
      if (controller.signal.aborted) return false
      if (!validQuestions(result,actor,taskID) || (cursor && result.next_cursor === cursor)) throw Error('invalid question scope')
      setPage(result)
      setError('')
      setRetry(previous => {
        if (!previous) return undefined
        const sent = previous.body
        if (sent.action === 'ask') return result.can_ask && result.run_id === sent.run_id && result.attempt === sent.attempt ? previous : undefined
        return result.items.some(q => q.id === sent.id && q.revision === sent.expected_revision
          && q.run_id === sent.run_id && q.attempt === sent.attempt && q.actions.some(a=>a === sent.action)) ? previous : undefined
      })
      return true
    } catch (reason) {
      if (controller.signal.aborted) return false
      setPage(undefined)
      if ([401,403,404].includes(httpStatus(reason))) setRetry(undefined)
      setError('暂时无法读取任务问答，请核对当前权限和服务版本。')
      return false
    }
  },[request,taskID,actor.realm,actor.userId,cursor])

  useEffect(() => {
    const stop = visiblePoll(load,30000)
    const offline = () => {
      read.current?.abort()
      setPage(undefined)
      setError('网络已断开，恢复连接后将重新核对问题。')
    }
    window.addEventListener('offline',offline)
    return () => { stop(); read.current?.abort(); window.removeEventListener('offline',offline) }
  },[load,refreshKey])
  useEffect(() => () => write.current?.abort(),[])

  const post = async (submission:Submission) => {
    if (write.current || !page || navigator.onLine === false) return
    read.current?.abort()
    const controller = write.current = new AbortController()
    setBusy(true); setNotice('')
    const {task,body} = submission
    try {
      const receipt = await request<unknown>(questionEndpoint(task),{
        method:'POST', body:JSON.stringify(body), signal:controller.signal,
      })
      if (controller.signal.aborted) return
      if (!validQuestionReceipt(receipt,body)) throw Error('invalid receipt')
      setNotice(success[body.action])
      setRetry(undefined)
      if (body.action === 'ask') setAsk(false)
    } catch (reason) {
      if (controller.signal.aborted) return
      const status = httpStatus(reason)
      if ([400,401,403,404,409,422].includes(status)) {
        setRetry(undefined)
        if (status === 401 || status === 403 || status === 404) setPage(undefined)
        setNotice(status === 409 ? '问题或运行已更新，请核对新状态后再操作。' : '提交未获允许，请核对成员、权限和问题状态。')
      } else {
        setRetry(submission)
        setNotice('未确认提交结果，请先核对当前记录。')
      }
    } finally {
      if (!controller.signal.aborted) {
        write.current = undefined
        await load()
        if (!controller.signal.aborted) setBusy(false)
      }
    }
  }
  const send = (input:QuestionInput,q?:Question) => {
    if (!page || retry || busy || (!q && (!taskID || !page.can_ask))) return
    const body:QuestionCommand = {
      ...input, realm:actor.realm, user:actor.userId, operation_id:crypto.randomUUID(),
      run_id:q?.run_id ?? page.run_id!, attempt:q?.attempt ?? page.attempt!,
      expected_revision:q?.revision ?? 0, ...(q ? {id:q.id} : {}),
    }
    void post({task:q?.task_id ?? taskID!,body})
  }
  const items = page?.items ?? []
  const groups = {all:items,answer:items.filter(q=>q.actions.includes('answer')),accept:items.filter(q=>q.actions.includes('accept')),
    remind:items.filter(q=>q.reminder)}
  const locked = busy || !!retry
  return <section className="lumo-task-questions" aria-label="任务问答" aria-busy={busy}>
    <header className="lumo-question-line">
      <b>任务问答{page ? ' · 本页 '+items.length+' 条' : ''}</b>
      <button className={secondary} type="button" disabled={busy} onClick={()=>void load()}>刷新问答</button>
    </header>
    <small>普通答复只用于澄清任务。权限审批与交付验收请前往对应页面。</small>
    {!taskID ? <details>
      <summary>如何让 Agent 先提问再处理任务？</summary>
      <p>将受管根任务指派给无工具、无外部提示的纯文本 Agent。任务意图第一行写 <code>/clarify 请确认预算币种</code>，下一行写正文。答复会发给模型。等待占用运行时限，超时后请核对任务状态。</p>
    </details> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {page && retry ? <button className={secondary} type="button" disabled={busy} onClick={()=>void post(retry)}>重试同一请求</button> : null}
    {page && taskID && page.can_ask ? ask
      ? <EditorForm key={page.run_id} action="ask" request={request} actor={actor} task={taskID} requester={page.requester_user_id}
        disabled={locked} send={send} cancel={()=>setAsk(false)}/>
      : <button className={secondary} type="button" disabled={locked} onClick={()=>setAsk(true)}>新建提问</button> : null}
    {items.length ? <div className="lumo-inbox-focus" role="group" aria-label="本页问答筛选">
      {([['all','全部问题'],['answer','等我答复'],['accept','待我接手'],['remind','需核查']] as const).map(([id,label])=>
        <button type="button" key={id} disabled={locked} aria-pressed={filter===id} onClick={()=>setFilter(id)}>{label}<span>{groups[id].length}</span></button>)}
    </div> : null}
    {groups[filter].map(q=><QuestionCard key={JSON.stringify([q.id,q.run_id,q.attempt,q.revision])} q={q} request={request}
      actor={actor} disabled={locked} send={input=>send(input,q)} onOpen={onOpen}/>)}
    {page && !groups[filter].length ? <small>本页没有此类问题。</small> : null}
    {(cursor || page?.next_cursor) ? <div className="lumo-surface-actions">
      <button type="button" className={secondary} disabled={!cursor || locked} onClick={()=>{setPage(undefined);setCursors(old=>old.slice(0,-1))}}>上一页问题</button>
      <span>第 {cursors.length} 页</span>
      <button type="button" className={secondary} disabled={!page?.next_cursor || locked} onClick={()=>{setPage(undefined);setCursors(old=>[...old,page!.next_cursor])}}>下一页问题</button>
    </div> : null}
  </section>
}

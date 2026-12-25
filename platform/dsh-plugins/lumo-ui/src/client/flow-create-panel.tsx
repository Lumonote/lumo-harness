import { useEffect, useRef, useState, type FormEvent } from 'react'
import { FlowConnectorFields, FlowWorkerPicker, FlowReviewerPicker, type TemplateParameter } from './flow-template-fields.tsx'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Template { id: string; version: number; name: string; description: string; parameters: TemplateParameter[]; steps?: string[] }
interface Created { flow: { id: string; projectId: string; name: string; status: string }; definition: unknown; preview: { effectsDispatched: boolean; diagnostics: string[] }; source: unknown }
const button = 'lumo-button lumo-secondary'

export function FlowCreatePanel({ projectID, request, onCreated }: { projectID: string; request: Request; onCreated: (id: string) => Promise<void> }) {
  const [templates,setTemplates] = useState<Template[]>([]), [templateID,setTemplateID] = useState('')
  const [mode,setMode] = useState<'template'|'generated'>('template'), [busy,setBusy] = useState(false), [error,setError] = useState('')
  const [created,setCreated] = useState<Created | null>(null)
  const epoch = useRef(0), pending = useRef(false)
  useEffect(() => {
    const generation = ++epoch.current
    pending.current = false; setBusy(false); setTemplates([]); setTemplateID(''); setError(''); setCreated(null)
    if (projectID) void request<{ templates: Template[] }>(`/lumo/api/projects/${encodeURIComponent(projectID)}/flow-templates`).then(value => {
      if (generation !== epoch.current) return
      if (!Array.isArray(value?.templates)) throw new Error('模板目录无效。')
      setTemplates(value.templates); setTemplateID(value.templates[0]?.id ?? '')
    }).catch(reason => { if (generation === epoch.current) setError(reason instanceof Error ? reason.message : String(reason)) })
    return () => { ++epoch.current }
  },[projectID,request])
  const template = templates.find(item => item.id === templateID)
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!projectID || pending.current) return
    const generation = epoch.current, fields = new FormData(event.currentTarget), name = String(fields.get('name') ?? '').trim()
    if (mode === 'template' && !template) return
    let parameters: Record<string, unknown> = {}
    try {
      parameters = Object.fromEntries((mode === 'template' ? template?.parameters ?? [] : []).map(parameter => {
        const raw = String(fields.get(parameter.name) ?? '').trim()
        if (parameter.input === 'pathParams') {
          const keys: string[] = JSON.parse(String(fields.get('destinationKeys') ?? '[]'))
          const entries = keys.map(key => [key, String(fields.get('destination:' + key) ?? '').trim()])
          if (entries.some(([, value]) => !value)) throw new Error('请填写目标位置。')
          return [parameter.name, Object.fromEntries(entries)]
        }
        if (mode === 'template' && parameter.required && !raw) throw new Error('请填写或选择' + parameter.label + '。')
        return [parameter.name, parameter.type === 'object' ? JSON.parse(raw) : parameter.type === 'string[]' ? [...new Set(raw.split(/[,，\n]/u).map(value => value.trim()).filter(Boolean))] : raw]
      }))
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return }
    const body = mode === 'generated' ? { name, instruction: String(fields.get('instruction') ?? '').trim(), model: String(fields.get('model') ?? '').trim() } : {
      name, templateId: templateID, parameters,
    }
    pending.current = true; setBusy(true); setCreated(null); setError('')
    try {
      const result = await request<Created>(`/lumo/api/projects/${encodeURIComponent(projectID)}/flows/${mode === 'generated' ? 'generate' : 'from-template'}`, { method:'POST',body:JSON.stringify(body) })
      if (generation !== epoch.current) return
      if (!result?.flow?.id || result.flow.projectId !== projectID || result.flow.status !== 'draft' || result.preview?.effectsDispatched !== false) throw new Error('创建结果不是当前项目的未发布草稿，请刷新流程目录核查。')
      setCreated(result)
      try { await onCreated(result.flow.id) } catch { if (generation === epoch.current) setError('草稿已创建，目录刷新失败。请刷新目录后继续编辑。') }
    } catch (reason) { if (generation === epoch.current) setError(`${reason instanceof Error ? reason.message : String(reason)}。请求结果不明时请先刷新目录核查，再决定是否重新创建。`) }
    finally { if (generation === epoch.current) { pending.current = false; setBusy(false) } }
  }
  return <details className="lumo-cluster-panel"><summary>从业务模板或描述创建流程</summary>
    <p>创建后打开同一流程草稿编辑器，核对节点、权限与费用，再提交独立审核。生成草稿会调用所选模型并计入项目用量。</p>
    {error ? <p role="alert">{error}</p> : null}
    <form key={`${projectID}:${mode}:${templateID}`} onSubmit={event => void create(event)}><fieldset disabled={busy || !projectID}>
      <label>创建方式<select value={mode} onChange={event => setMode(event.target.value as typeof mode)}><option value="template">业务模板</option><option value="generated">自然语言描述</option></select></label>
      <label>新流程名称<input name="name" required maxLength={160} defaultValue={mode === 'template' ? template?.name : ''} /></label>
      {mode === 'template' ? <><label>业务模板<select value={templateID} onChange={event => setTemplateID(event.target.value)}><option value="" disabled>选择模板</option>{templates.map(item => <option key={item.id} value={item.id}>{item.name} · v{item.version}</option>)}</select></label><p>{template?.description}</p>{template?.steps?.length ? <div aria-label="流程步骤预览"><b>实际执行步骤</b><ol>{template.steps.map((step, index) => <li key={index}>{step}</li>)}</ol><p>每次运行在独立复核后，由原执行者继续后续步骤。</p></div> : null}{template?.parameters.some(parameter => parameter.input === 'connector') ? <FlowConnectorFields request={request} parameters={template.parameters} disabled={busy} /> : null}{template?.parameters.map(parameter => parameter.input === 'approver' ? <FlowReviewerPicker key={parameter.name} request={request} projectID={projectID} parameter={parameter} disabled={busy} /> : parameter.input === 'worker' ? <FlowWorkerPicker key={parameter.name} request={request} projectID={projectID} parameter={parameter} disabled={busy} /> : parameter.input ? null : <label key={parameter.name}>{parameter.label}<textarea name={parameter.name} required={parameter.required} maxLength={8000} placeholder={parameter.type === 'string[]' ? '每行一个，或使用逗号分隔' : parameter.name === 'model' ? '已配置的逻辑模型名称' : undefined} /></label>)}</> : <><label>生成模型<input name="model" required maxLength={200} placeholder="已配置的逻辑模型名称" /></label><label>业务流程描述<textarea name="instruction" required rows={5} maxLength={16000} placeholder="说明输入、处理步骤、独立审核者和预期业务结果" /></label></>}
      <button className={button} type="submit" disabled={mode === 'template' && !template}>创建可编辑草稿</button>
    </fieldset></form>
    {created ? <div role="status"><p>已创建草稿：{created.flow.name}。请在下方编辑并预览。</p><details><summary>草稿来源与初始权限费用预览</summary><pre>{JSON.stringify({ source:created.source,preview:created.preview },null,2)}</pre></details></div> : null}
  </details>
}

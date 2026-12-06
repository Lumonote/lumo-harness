import { useState, type FormEvent } from 'react'
import { BusyButton } from './surface-shell.tsx'

type Field = { type: 'string' | 'number' | 'integer' | 'boolean'; title?: string; description?: string; enum?: Array<string | number | boolean>; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; pattern?: string }
type Schema = { type: 'object'; properties: Record<string, Field>; required?: string[] }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
function businessSchema(value: unknown): Schema | null {
  if (!object(value) || value.type !== 'object' || !object(value.properties) || !Object.keys(value.properties).length || Object.keys(value.properties).length > 80) return null
  if (value.required !== undefined && (!Array.isArray(value.required) || !value.required.every(key => typeof key === 'string' && Object.hasOwn(value.properties as object, key)))) return null
  if (Object.keys(value).some(key => !['type','title','description','properties','required','additionalProperties','$schema'].includes(key))) return null
  for (const field of Object.values(value.properties)) {
    if (!object(field) || !['string','number','integer','boolean'].includes(String(field.type))) return null
    if (Object.keys(field).some(key => !['type','title','description','enum','minLength','maxLength','minimum','maximum','pattern'].includes(key))) return null
    if (field.enum !== undefined && (!Array.isArray(field.enum) || !field.enum.length || !field.enum.every(item => typeof item === (field.type === 'integer' ? 'number' : field.type)))) return null
  }
  return value as Schema
}

/** Flat business contracts get named fields. Complex schemas retain their full JSON contract. */
export function FlowInputForm({ nodeID, schema, busy, onSubmit }: { nodeID: string; schema: unknown; busy: boolean; onSubmit: (value: unknown) => void }) {
  const fields = businessSchema(schema)
  const [advanced, setAdvanced] = useState(false), [error, setError] = useState('')
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setError('')
    const data = new FormData(event.currentTarget)
    try {
      if (!fields || advanced) { onSubmit(JSON.parse(String(data.get('json')))); return }
      const value: Record<string, unknown> = Object.create(null)
      for (const [key, field] of Object.entries(fields.properties)) {
        const raw = String(data.get(key) ?? ''), required = fields.required?.includes(key) ?? false
        if (!raw && !required) continue
        if (!raw && required) throw new Error(`请填写${field.title || key}。`)
        const parsed = field.enum ? field.enum[Number(raw)] : field.type === 'boolean' ? raw === 'true' : field.type === 'string' ? raw : Number(raw)
        if (parsed === undefined || (field.type === 'number' || field.type === 'integer') && (typeof parsed !== 'number' || !Number.isFinite(parsed) || field.type === 'integer' && !Number.isInteger(parsed))) throw new Error(`${field.title || key}的值无效。`)
        value[key] = parsed
      }
      onSubmit(value)
    } catch (reason) { setError(reason instanceof SyntaxError ? '高级输入必须是有效 JSON。' : reason instanceof Error ? reason.message : String(reason)) }
  }
  return <form onSubmit={submit} aria-label={`补充材料 ${nodeID}`}>
    <p>按要求补充材料。提交后由原执行者继续流程。</p>
    {fields ? <label><input type="checkbox" checked={advanced} onChange={event => setAdvanced(event.target.checked)} />使用高级 JSON 输入</label> : <p>此步骤使用复合数据结构，请按输出契约填写高级 JSON。</p>}
    {fields && !advanced ? Object.entries(fields.properties).map(([key, field]) => <label key={key}>{field.title || key}{fields.required?.includes(key) ? '（必填）' : ''}
      {field.description ? <small>{field.description}</small> : null}
      {field.enum ? <select name={key} aria-label={field.title || key} required={fields.required?.includes(key)} defaultValue=""><option value="">请选择</option>{field.enum.map((item, index) => <option key={index} value={index}>{String(item)}</option>)}</select> : field.type === 'boolean' ? <select name={key} aria-label={field.title || key} required={fields.required?.includes(key)} defaultValue=""><option value="">请选择</option><option value="true">是</option><option value="false">否</option></select> : <input name={key} aria-label={field.title || key} required={fields.required?.includes(key)} type={field.type === 'string' ? 'text' : 'number'} step={field.type === 'integer' ? 1 : 'any'} min={field.minimum} max={field.maximum} minLength={field.minLength} maxLength={field.maxLength ?? 100000} pattern={field.pattern} />}
    </label>) : <label>高级 JSON · {nodeID}<textarea name="json" required maxLength={500000} rows={7} /></label>}
    {error ? <p role="alert">{error}</p> : null}<BusyButton busy={busy} type="submit">提交人工输入</BusyButton>
  </form>
}

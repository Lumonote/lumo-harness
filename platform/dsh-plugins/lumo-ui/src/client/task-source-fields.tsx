import type { TaskSourceField } from '../task-source-core.ts'

export function sourceValues(inputs: FormData, fields: TaskSourceField[]) {
  const values: Record<string, string> = {}
  for (const field of fields) {
    const value = String(inputs.get('option.' + field.key) ?? '').trim()
    if (value) values[field.key] = value
  }
  return values
}

export function TaskSourceFields({ fields, defaults, hasSecret }: {
  fields: TaskSourceField[]
  defaults?: Record<string, string> | undefined
  hasSecret?: boolean | undefined
}) {
  return <>{fields.map(field => {
    const keep = field.secret && hasSecret
    const required = field.required && !keep
    return <label key={field.key}>
      <span>{field.label}{required && <span className="lumo-source-required" aria-hidden="true"> *</span>}</span>
      {field.options?.length && !field.secret ? <select name={'option.' + field.key} aria-label={field.label}
        required={required} defaultValue={defaults?.[field.key] ?? ''}>
        <option value="">{field.placeholder || (required ? '请选择' : '使用默认值')}</option>
        {field.options.map(value => <option key={value} value={value}>{value}</option>)}
      </select> : <input type={field.secret ? 'password' : 'text'} name={'option.' + field.key} aria-label={field.label}
        required={required} placeholder={keep ? '留空保留现有凭据' : field.placeholder}
        autoComplete={field.secret ? 'new-password' : 'off'} spellCheck={false}
        defaultValue={field.secret ? '' : defaults?.[field.key] ?? ''} />}
      {(field.hint || keep) && <small>{field.hint}{keep && ' 修改服务地址、API 或账号后需重新填写凭据。'}</small>}
    </label>
  })}</>
}

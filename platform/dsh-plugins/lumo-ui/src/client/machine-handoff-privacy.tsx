// Best-effort local screening. Only the reviewed text goes to the handoff API.
const hidden = '【已隐藏】'
export function redactHandoff(text: string) {
  return text
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/gu, hidden)
    .replace(/(:\/\/)[^/\s@:]+:[^/\s@]+@/gu, '$1' + hidden + '@')
    .replace(/(\b(?:bearer|basic)\s+)[\w.+/~=-]{6,}/giu, '$1' + hidden)
    .replace(/((?:\b(?:[a-z0-9]+[_-]){0,4}(?:api[_-]?key|(?:access|refresh)?token|password|passwd|(?:client)?secret)|密钥|令牌|密码)["']?\s*[:：=]\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;，；&]+)/giu, '$1' + hidden)
    .replace(/\b(?:sk-|gh[pors]_|github_pat_|glpat-|xox[baprs]-)[\w-]{10,}|\bAKIA[A-Z0-9]{16}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gu, hidden)
    .replace(/\b[\w.+-]{1,64}@[\w.-]{1,255}\.[a-z]{2,}\b/giu, hidden)
}

export function SensitiveNotice({ areas, redact, disabled }: {
  areas: string[]; redact(): void; disabled?: boolean
}) {
  return <div className="lumo-ho-row lumo-ho-warning">
    <p role="alert">{areas.slice(0, 3).join('、')}{areas.length > 3 ? '等 ' + areas.length + ' 处' : ''}可能含有凭据或邮箱地址。仅检查常见格式，请逐项复核。</p>
    <button type="button" disabled={disabled} onClick={redact}>一键脱敏</button>
  </div>
}

export function SensitiveApproval({ checked, change, disabled }: {
  checked: boolean; change(value: boolean): void; disabled: boolean
}) {
  return <label className="lumo-ho-approval"><input type="checkbox" checked={checked} disabled={disabled}
    onChange={e => change(e.target.checked)} />已核对疑似敏感内容，仍按原文发送</label>
}

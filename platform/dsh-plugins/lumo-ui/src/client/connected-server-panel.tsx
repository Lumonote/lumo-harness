import { useEffect, useRef, useState } from 'react'
import { Button, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { AgentProjectPicker } from './agent-project-picker.tsx'
import { api } from './api.ts'
import { CONNECTIONS, connectedRequest, connectionRequest, selectConnection, useConnectedContext, validConnection, type ConnectedServer } from './connected-context.ts'
import type { SavedServer } from './server-book.ts'
import { BackIcon, EditIcon, NextIcon, RefreshIcon, TrashIcon } from './chat-icons.tsx'
import { promptContext, type PromptContext } from '../../../acp-engines/src/prompt-context.ts'
import './connected-server.css'

interface Directory { projects: Array<{ id: string; name: string; status: string; yourRole: string }>; hasMore: boolean }
interface Binding extends PromptContext { id: string; projectId: string; projectName: string; workspaceRoot: string; repository: string; revision: string; engineId: string; modelId?: string; enabled: boolean }
interface Runner { connectionId: string; enabled: boolean; ready: boolean; active: number; error: string }

export function ConnectedServerPanel({ servers }: { servers: SavedServer[] }) {
  const context = useConnectedContext(), [connections, setConnections] = useState<ConnectedServer[]>([])
  const [target, setTarget] = useState(''), [challenge, setChallenge] = useState<{ id: string; image: string; prompt: string; expiresIn: number }>()
  const [username, setUsername] = useState(''), [password, setPassword] = useState(''), [mfa, setMfa] = useState(''), [tiles, setTiles] = useState<number[]>([])
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const mounted = useRef(true), loadEpoch = useRef(0)
  const load = async () => { const epoch = ++loadEpoch.current; try { const data = await connectionRequest<{ connections: ConnectedServer[] }>(CONNECTIONS); if (!Array.isArray(data.connections) || !data.connections.every(validConnection)) throw new Error('连接目录响应无效'); if (mounted.current && epoch === loadEpoch.current) { setConnections(data.connections); setError('') } } catch (reason) { if (mounted.current && epoch === loadEpoch.current) setError(reason instanceof Error ? reason.message : '连接目录不可用') } }
  useEffect(() => { void load() }, [])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { if (!challenge) return; const timer = setTimeout(() => { setChallenge(undefined); setTiles([]); setError('验证码已过期，请重新获取') }, Math.max(1, challenge.expiresIn || 180) * 1000); return () => clearTimeout(timer) }, [challenge])
  const begin = async () => {
    const server = servers.find(s => s.origin === target); if (!server || busy) return
    setBusy(true); setError(''); setChallenge(undefined); setTiles([])
    try { const next = await connectionRequest<NonNullable<typeof challenge>>(`${CONNECTIONS}/challenge`, { method: 'POST', body: JSON.stringify(server) }); if (mounted.current) setChallenge(next) }
    catch (reason) { setError(reason instanceof Error ? reason.message : '无法获取登录验证') }
    finally { setBusy(false) }
  }
  const login = async () => {
    if (!challenge || busy || tiles.length !== 3) return
    setBusy(true); setError('')
    try {
      const connection = await connectionRequest<ConnectedServer>(`${CONNECTIONS}/login`, { method: 'POST', body: JSON.stringify({ challengeId: challenge.id, username, password, mfa, captcha: tiles.join('') }) })
      if (!validConnection(connection) || !connection.authenticated) throw new Error('服务器未确认登录身份')
      if (!mounted.current) return
      setChallenge(undefined); setPassword(''); setMfa(''); await load(); selectConnection(connection.id)
    } catch (reason) { setChallenge(undefined); setError(reason instanceof Error ? reason.message : '登录未完成，请刷新验证后重试') }
    finally { setPassword(''); setBusy(false) }
  }
  const logout = async (id: string) => {
    if (busy) return
    setBusy(true); setError('')
    // The backend ends local authority even if the remote logout response is lost.
    // Remove that account's view immediately, without clearing a later selection.
    if (context.id === id) selectConnection('')
    let failure = ''
    try { await connectionRequest(`${CONNECTIONS}/${id}/logout`, { method: 'POST', body: '{}' }) }
    catch (reason) { failure = reason instanceof Error ? reason.message : '退出未确认' }
    finally { await load(); if (mounted.current) { if (failure) setError(failure); setBusy(false) } }
  }
  return <section className="lumo-connected-panel lumo-native-content" aria-label="服务器协作上下文">
    <header><h2>协作账号</h2><Button size="sm" title="刷新账号" aria-label="刷新服务器账号" onClick={() => { void load(); selectConnection(context.id) }}><RefreshIcon size={15} /></Button></header>
    <div className="lumo-connected-accounts"><Button size="sm" aria-pressed={!context.id} onClick={() => selectConnection('')}>个人本机</Button>{connections.map(connection => <div key={connection.id}><Button size="sm" aria-pressed={context.id === connection.id} disabled={!connection.authenticated} onClick={() => selectConnection(connection.id)}><StateDot size={7} state={connection.authenticated ? 'done' : 'error'} />{connection.name} · {connection.account?.displayName}</Button>{connection.authenticated ? <Button size="sm" disabled={busy} onClick={() => void logout(connection.id)}>退出</Button> : <small>登录已失效</small>}</div>)}</div>
    {context.connection?.account ? <p>{context.connection.origin}<br />{context.connection.account.realm} · {context.connection.account.displayName} · {context.connection.account.roles.join(' / ')}</p> : context.id && !context.error ? <p role="status">正在校验服务器账号…</p> : null}
    {error || context.error ? <p role="alert">{error || context.error}</p> : null}
    <details><summary>登录服务器</summary><form onSubmit={e => { e.preventDefault(); void login() }}>
      <label>服务器<select aria-label="登录服务器" value={target} disabled={busy} onChange={e => { setTarget(e.target.value); setChallenge(undefined); setPassword('') }}><option value="">从地址簿选择</option>{servers.map(server => <option key={server.origin} value={server.origin}>{server.name} · {server.origin}</option>)}</select></label>
      <label>账号<Input aria-label="服务器账号" autoComplete="username" value={username} maxLength={128} required onChange={e => setUsername(e.target.value)} /></label>
      <label>密码<Input aria-label="服务器密码" type="password" autoComplete="current-password" value={password} maxLength={256} required onChange={e => setPassword(e.target.value)} /></label>
      <label>动态验证码<Input autoComplete="one-time-code" inputMode="numeric" maxLength={6} value={mfa} onChange={e => setMfa(e.target.value)} placeholder="启用 MFA 时填写" /></label>
      <div><Button size="sm" type="button" disabled={busy || !target} onClick={() => void begin()}>{challenge ? '刷新验证' : '获取验证'}</Button></div>
      {challenge ? <fieldset><legend>{challenge.prompt}</legend><div className="lumo-connection-captcha" style={{ backgroundImage: `url(data:image/png;base64,${challenge.image})` }}>{Array.from({ length: 9 }, (_, index) => <button key={index} type="button" aria-label={`验证码第 ${index + 1} 格`} aria-pressed={tiles.includes(index)} onClick={() => setTiles(previous => previous.includes(index) ? previous.filter(n => n !== index) : previous.length < 3 ? [...previous, index] : previous)}>{tiles.includes(index) ? tiles.indexOf(index) + 1 : ''}</button>)}</div><Button size="sm" type="submit" disabled={busy || tiles.length !== 3 || !username || !password}>登录并连接</Button></fieldset> : null}
    </form></details>
    {context.connection?.account ? <ConnectedProjectBindings key={`${context.connection.id}:${context.connection.account.realm}:${context.connection.account.userId}`} connection={context.connection} /> : null}
  </section>
}

function ConnectedProjectBindings({ connection }: { connection: ConnectedServer }) {
  const [query, setQuery] = useState(''), [offset, setOffset] = useState(0), [directory, setDirectory] = useState<Directory>(), [bindings, setBindings] = useState<Binding[]>([])
  const [engines, setEngines] = useState<Array<{ id: string; title?: string; available: boolean }>>([])
  const [projectId, setProjectId] = useState(''), [cwd, setCwd] = useState(''), [repository, setRepository] = useState(''), [engineId, setEngineId] = useState(''), [enabled, setEnabled] = useState(false)
  const [modelId, setModelId] = useState(''), [skills, setSkills] = useState(''), [files, setFiles] = useState('')
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0)
  const [directoryBusy, setDirectoryBusy] = useState(false), [runner, setRunner] = useState<Runner>(), [runnerError, setRunnerError] = useState('')
  const base = `${CONNECTIONS}/${connection.id}/bindings`
  useEffect(() => {
    const controller = new AbortController(); setDirectoryBusy(true)
    void connectedRequest(connection.id)<Directory>(`/lumo/api/projects/directory?status=active&sort=name&limit=20&offset=${offset}&q=${encodeURIComponent(query)}`, { signal: controller.signal })
      .then(page => { if (!Array.isArray(page.projects)) throw new Error('项目目录无效'); if (!controller.signal.aborted) { setDirectory(page); setError('') } })
      .catch(reason => { if (!controller.signal.aborted) { setDirectory(undefined); setError(reason instanceof Error ? reason.message : '项目加载失败') } })
      .finally(() => { if (!controller.signal.aborted) setDirectoryBusy(false) })
    return () => controller.abort()
  }, [connection.id, offset, query])
  useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      connectionRequest<{ bindings: Binding[] }>(base, { signal: controller.signal }),
      api<{ engines: typeof engines }>('/lumo/api/acp/engines', { signal: controller.signal }),
    ]).then(([local, tools]) => { if (!Array.isArray(local.bindings) || !Array.isArray(tools.engines)) throw new Error('本机项目或工具目录无效'); if (!controller.signal.aborted) { setBindings(local.bindings); setEngines(tools.engines); setError('') } }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '项目加载失败') })
    return () => controller.abort()
  }, [connection.id, revision])
  useEffect(() => {
    const controller = new AbortController(); let loading = false
    const refresh = async () => { if (loading || controller.signal.aborted) return; loading = true; try { const value = await connectionRequest<Runner>(`${CONNECTIONS}/${connection.id}/runner`, { signal: controller.signal }); if (value.connectionId !== connection.id || typeof value.enabled !== 'boolean' || typeof value.ready !== 'boolean') throw new Error('本机执行状态无效'); if (!controller.signal.aborted) { setRunner(value); setRunnerError('') } } catch (reason) { if (!controller.signal.aborted) { setRunner(undefined); setRunnerError(reason instanceof Error ? reason.message : '本机执行状态不可用') } } finally { loading = false } }
    void refresh(); const timer = setInterval(() => { if (!document.hidden) void refresh() }, 5000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [connection.id, revision])
  const bind = async () => {
    if (busy) return; setBusy(true); setError('')
    try {
      const lines = (value: string) => value.split('\n').map(line => line.trim()).filter(Boolean)
      const context = promptContext({ skills: lines(skills), files: lines(files) })
      await connectionRequest(base, { method: 'POST', body: JSON.stringify({ projectId, cwd, repository, engineId, enabled, ...(modelId.trim() ? { modelId: modelId.trim() } : {}), ...context }) }); setRevision(value => value + 1)
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : '绑定失败') }
    finally { setBusy(false) }
  }
  return <details className="lumo-connected-bindings"><summary>项目与本机执行</summary>
    {error ? <p role="alert">{error}</p> : null}
    <div className="lumo-connected-runner"><div><b>本机执行</b><small>{runner?.ready ? `已就绪 · ${runner.active} 个任务` : runner?.enabled ? '已授权，运行器尚未就绪' : '尚未开启'}</small></div><Button size="sm" role="switch" aria-label="允许服务器使用本机开发工具" aria-checked={runner?.enabled === true} disabled={busy || !runner || (!runner.enabled && !bindings.some(binding => binding.enabled))} onClick={async () => { if (!runner) return; setBusy(true); setRunnerError(''); try { const value = await connectionRequest<Runner>(`${CONNECTIONS}/${connection.id}/runner`, { method: 'POST', body: JSON.stringify({ enabled: !runner.enabled }) }); if (value.connectionId !== connection.id) throw new Error('运行器连接身份不匹配'); setRunner(value) } catch (reason) { setRunnerError(reason instanceof Error ? reason.message : '运行器操作失败') } finally { setBusy(false) } }}>{runner?.enabled ? '停止接单' : '开启接单'}</Button></div>
    {runnerError || runner?.error ? <p role="alert">{runnerError || runner?.error}</p> : null}
    {!bindings.some(binding => binding.enabled) ? <small>先绑定项目并授权本机工具，再开启服务器接单。</small> : null}
    {bindings.map(binding => <div className="lumo-connected-binding" key={binding.id}><div><b>{binding.projectName} <StateDot size={7} state={binding.enabled ? 'done' : 'idle'} /></b><small>{binding.repository} · {binding.revision.slice(0, 10)} · {binding.engineId}{binding.modelId ? ` / ${binding.modelId}` : ''}</small><small>{binding.workspaceRoot}</small>{binding.skills?.length || binding.files?.length ? <small>{binding.skills?.length ?? 0} 个 Skill · {binding.files?.length ?? 0} 个文件引用</small> : null}</div><Button size="sm" title="编辑绑定" aria-label={`编辑绑定 ${binding.projectName}`} disabled={busy} onClick={() => { setProjectId(binding.projectId); setCwd(binding.workspaceRoot); setRepository(binding.repository); setEngineId(binding.engineId); setModelId(binding.modelId ?? ''); setSkills(binding.skills?.join('\n') ?? ''); setFiles(binding.files?.join('\n') ?? ''); setEnabled(binding.enabled) }}><EditIcon size={15} /></Button><Button size="sm" title="解除绑定" aria-label={`解除绑定 ${binding.projectName}`} disabled={busy} onClick={async () => { setBusy(true); try { await connectionRequest(`${base}/${binding.id}`, { method: 'DELETE' }); setRevision(n => n + 1) } catch (reason) { setError(reason instanceof Error ? reason.message : '移除失败') } finally { setBusy(false) } }}><TrashIcon size={15} /></Button></div>)}
    <form onSubmit={event => { event.preventDefault(); void bind() }}>
      <Input aria-label="搜索服务器项目" placeholder="搜索项目" value={query} onChange={e => { setQuery(e.target.value); setOffset(0) }} />
      <label>项目<select required aria-label="绑定服务器项目" value={projectId} onChange={e => setProjectId(e.target.value)}><option value="">选择项目</option>{directory?.projects.map(project => <option key={project.id} value={project.id}>{project.name} · {project.yourRole}</option>)}{projectId && !directory?.projects.some(p => p.id === projectId) ? <option value={projectId}>{bindings.find(b => b.projectId === projectId)?.projectName ?? projectId}</option> : null}</select></label>
      {directoryBusy ? <small role="status">正在更新项目…</small> : null}
      {offset > 0 || directory?.hasMore ? <div className="lumo-connected-pagination"><Button size="sm" type="button" aria-label="上一页服务器项目" title="上一页" disabled={directoryBusy || !offset} onClick={() => setOffset(Math.max(0, offset - 20))}><BackIcon size={15} /></Button><Button size="sm" type="button" aria-label="下一页服务器项目" title="下一页" disabled={directoryBusy || !directory?.hasMore} onClick={() => setOffset(offset + 20)}><NextIcon size={15} /></Button></div> : null}
      <AgentProjectPicker value={cwd} onChange={value => { setCwd(value); setFiles('') }} disabled={busy} />
      <label>仓库<Input aria-label="仓库身份" placeholder="owner/repository" value={repository} required onChange={e => setRepository(e.target.value)} /></label>
      <label>开发工具<select aria-label="受管本机开发工具" value={engineId} required onChange={e => setEngineId(e.target.value)}><option value="">选择已安装工具</option>{engines.filter(engine => engine.available).map(engine => <option key={engine.id} value={engine.id}>{engine.title ?? engine.id}</option>)}</select></label>
      <details><summary>模型与任务上下文</summary><div className="lumo-connected-context-fields">
        <label>模型<Input aria-label="绑定开发模型" placeholder="留空使用工具默认模型" maxLength={200} value={modelId} onChange={event => setModelId(event.target.value)} /></label>
        <label>Skill<textarea aria-label="绑定项目 Skill" rows={2} value={skills} onChange={event => setSkills(event.target.value)} placeholder="每行一个 Skill 名称，最多 4 个" /></label>
        <label>项目文件<textarea aria-label="绑定项目文件引用" rows={2} value={files} onChange={event => setFiles(event.target.value)} placeholder="每行一个仓库内相对路径，最多 8 个" /></label>
        <small>项目规范会自动读取。这里选择的 Skill 和文件用于此绑定下的任务输入。</small>
      </div></details>
      <label className="lumo-connected-consent"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />允许此服务器项目通过本机工具执行任务</label>
      <Button size="sm" type="submit" disabled={busy || !projectId || !cwd || !engineId}>保存绑定</Button>
    </form>
  </details>
}

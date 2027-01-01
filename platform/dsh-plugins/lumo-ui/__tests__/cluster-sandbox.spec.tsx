// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ClusterSandbox } from '../src/client/cluster-sandbox.tsx'
import type { HandoffItem } from '../src/client/machine-handoff-api.ts'

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })
const pool = { id: 'pool-1', title: '开发环境' }
const profile = { id: 'py', language: 'python', cpus: 1, memory_mb: 256, work_mb: 64, pids: 24 }
const resident = { id: 'res', profile: 'py', state: 'ready', created_at: '2026-01-01T01:02:03Z', expires_at: '2026-01-01T02:02:03Z' }
const inventory = { profiles: [profile], residents: [], used: 0, capacity: 3, idle_seconds: 600, timeout_seconds: 60 }
const result = { stdout: '<img src=x>', stderr: '检查失败', exit_code: 2, truncated: true, execution_ms: 6, startup_ms: 220, reused: false }
const task: HandoffItem = {
  id: 'handoff-1', kind: 'task', status: 'accepted', source_id: 'peer', source_owner: 'sender',
  target_id: 'me', target_owner: 'me', title: '检查任务', text: '<strong>外部任务代码</strong>',
  created_at: '2026-01-01T01:02:03Z', updated_at: '2026-01-01T01:02:03Z',
}
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => fireEvent.click(button(name))

function service(handle: (action: string, poolId: string) => unknown, pools = [pool]) {
  const requests: Record<string, string>[] = []
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    requests.push(body)
    const response = body.action === 'pools' ? { pools } : await handle(body.action, body.pool)
    return response instanceof Response ? response : Response.json(response)
  })
  vi.stubGlobal('fetch', fetch)
  return { fetch, requests }
}

it('没有模板单价时不展示金额', async () => {
  service(() => ({ ...inventory, residents: [{ ...resident, occupied_seconds: 60 }] }))
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByText(/我的常驻沙箱/)
  expect(screen.queryByText(/费用估算|美元/)).toBeNull()
})

it('按网关占用秒数估算，含暂停、排除预热，刷新后只统计仍在列表的本人实例', async () => {
  let refreshed = false
  const paused = { ...resident, state: 'paused', occupied_seconds: 1800 }
  const running = { ...resident, id: 'other', state: 'running', occupied_seconds: 900 }
  service(() => ({ ...inventory, used: 3, ready_warm: 1, profiles: [{ ...profile, hourly_usd: 1.2 }],
    residents: refreshed ? [{ ...running, occupied_seconds: 3600 }] : [paused, running] }))
  render(<ClusterSandbox onClose={vi.fn()} />)
  fireEvent.click(await screen.findByText('我的常驻费用估算 · 合计 0.90 美元'))
  expect(screen.getByText(/常驻单价 · 1.20 美元/)).toBeTruthy()
  expect(screen.getByText('1.20 美元/小时 · 1800 秒 · 约 0.60 美元')).toBeTruthy()
  expect(screen.getByText('1.20 美元/小时 · 900 秒 · 约 0.30 美元')).toBeTruthy()
  refreshed = true
  click('刷新')
  await screen.findByText('我的常驻费用估算 · 合计 1.20 美元')
  expect(screen.queryByText(/1800 秒/)).toBeNull()
})

it('部分模板未定价、旧网关缺时长或时钟异常时逐项提示，不回退到创建时间或显示虚假的合计', async () => {
  const profiles = [{ ...profile, hourly_usd: 0.05 }, { ...profile, id: 'other' }]
  service(() => ({ ...inventory, profiles, residents: [
    { ...resident, occupied_seconds: 3600 },
    { ...resident, id: 'unknown', profile: 'other', occupied_seconds: 3600 },
    { ...resident, id: 'old' },
    { ...resident, id: 'skew', occupied_seconds: -1 },
  ] }))
  render(<ClusterSandbox onClose={vi.fn()} />)
  fireEvent.click(await screen.findByText('我的常驻费用估算 · 可估算 1 / 4 个'))
  expect(screen.getByText('0.05 美元/小时 · 3600 秒 · 约 0.05 美元')).toBeTruthy()
  expect(screen.getByText('未配置单价')).toBeTruthy()
  expect(screen.getAllByText(/缺少有效占用时长/)).toHaveLength(2)
  expect(screen.queryByText(/合计 .*美元|0\.00 美元/)).toBeNull()
})

it('任务信息只读，临时沙箱在确认后仅运行填写的代码，手动复制回执', async () => {
  const { fetch, requests } = service(action => action === 'list' ? inventory : result)
  const writeText = vi.fn(), onClose = vi.fn()
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  render(<ClusterSandbox task={task} onClose={onClose} />)
  await screen.findByLabelText('代码')
  expect(fetch.mock.calls[0]?.[0]).toBe('/lumo/api/sandboxes')
  expect(screen.getByText(task.text!).tagName).toBe('P')
  expect(screen.getByLabelText<HTMLTextAreaElement>('代码').value).toBe('')
  expect(button('运行代码').disabled).toBe(true)
  change('代码', '大'.repeat(11000))
  expect(button('运行代码').disabled).toBe(true)
  const code = 'print("核实")\n'
  change('代码', code)
  click('运行代码')
  expect(screen.getByLabelText('待执行代码').textContent).toBe(code)
  expect(screen.getByLabelText<HTMLSelectElement>('资源池').disabled).toBe(true)
  expect(button('返回任务').disabled).toBe(true)
  click('返回编辑')
  expect(screen.getByLabelText<HTMLTextAreaElement>('代码').value).toBe(code)
  click('运行代码')
  expect(requests).toEqual([{ action: 'pools' }, { action: 'list', pool: pool.id }])
  click('确认执行')
  const output = await screen.findByLabelText('执行结果')
  expect(screen.getByText(/冷启动/)).toBeTruthy()
  expect(output.textContent).toContain('退出码 2\n输出已截断')
  expect(output.textContent).toContain('<img src=x>')
  expect(output.querySelector('img')).toBeNull()
  expect(requests[2]).toEqual({ action: 'run', pool: pool.id, profile: 'py', code, confirmed: true, handoff_id: task.id })
  expect(writeText).not.toHaveBeenCalled()
  click('复制结果')
  await screen.findByText(/手动粘贴/)
  expect(writeText).toHaveBeenCalledWith(output.textContent)
  click('返回任务')
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(requests.map(req => req.action)).toEqual(['pools', 'list', 'run', 'list'])
})

it('常驻沙箱的创建、按实例执行、销毁逐次显示明确的目标和确认操作', async () => {
  let created = false
  const { requests } = service(action => {
    if (action === 'list') return { ...inventory, residents: created ? [resident] : [], used: Number(created) }
    if (action === 'create') { created = true; return { resident, startup_ms: 5 } }
    if (action === 'destroy') { created = false; return { removed: true } }
    return { ...result, reused: true }
  })
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByText('常驻沙箱')
  click('常驻沙箱')
  expect(screen.getByText(/空闲 600 秒/)).toBeTruthy()
  expect(button('销毁常驻沙箱').disabled).toBe(true)
  click('创建常驻沙箱')
  expect(screen.getByText('运行环境 · Python · py')).toBeTruthy()
  expect(requests).toHaveLength(2)
  click('确认创建')
  await screen.findByLabelText('目标沙箱')
  expect(screen.getByLabelText<HTMLSelectElement>('目标沙箱').value).toBe('res')
  change('代码', 'print(1)')
  click('运行代码')
  expect(screen.getByText('常驻沙箱 · res · py · 空闲')).toBeTruthy()
  expect(requests).toHaveLength(4)
  click('确认执行')
  await screen.findByText(/复用常驻沙箱/)
  fireEvent.click(await screen.findByRole('button', { name: '销毁常驻沙箱' }))
  expect(screen.getByText(/无法撤销/)).toBeTruthy()
  expect(requests).toHaveLength(6)
  click('确认销毁')
  await screen.findByText('已销毁 res。')
  expect(requests.filter(r => r.confirmed)).toEqual([
    { action: 'create', pool: pool.id, profile: 'py', confirmed: true },
    { action: 'run', pool: pool.id, id: resident.id, code: 'print(1)', confirmed: true },
    { action: 'destroy', pool: pool.id, id: resident.id, confirmed: true },
  ])
})

it.each([[409, /状态已变化/], [429, /配额/], [504, /执行超时/]] as const)('服务返回 %i 时显示安全说明，刷新列表但不重试执行', async (status, message) => {
  const { requests } = service(action => action === 'list' ? inventory : Response.json({ error: 'secret' }, { status }))
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('代码')
  change('代码', 'print(1)')
  click('运行代码')
  click('确认执行')
  expect((await screen.findByRole('alert')).textContent).toMatch(message)
  expect(screen.queryByText(/secret/)).toBeNull()
  await screen.findByLabelText('代码')
  expect(requests.map(req => req.action)).toEqual(['pools', 'list', 'run', 'list'])
})

it('切换资源池不显示旧列表，已满或运行中的沙箱不可再次操作', async () => {
  let stale!: (value: Response) => void
  service((_action, id) => id === pool.id ? new Promise(resolve => { stale = resolve })
    : { ...inventory, used: 3, residents: [{ ...resident, state: 'running' }] }, [pool, { id: 'other', title: '其他' }])
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('资源池')
  change('资源池', pool.id)
  change('资源池', 'other')
  await screen.findByText('常驻沙箱')
  await act(async () => stale(Response.json(inventory)))
  click('常驻沙箱')
  change('目标沙箱', resident.id)
  change('代码', 'print(1)')
  for (const name of ['创建常驻沙箱', '销毁常驻沙箱', '运行代码']) expect(button(name).disabled).toBe(true)
})

it('无可用资源池时不请求清单或创建环境', async () => {
  const { requests } = service(() => inventory, [])
  render(<ClusterSandbox onClose={vi.fn()} />)
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('没有可用的资源池'))
  expect(requests).toEqual([{ action: 'pools' }])
})

it('已用配额含待用预热环境时仍可运行和创建，并显示预热耗时', async () => {
  service(action => {
    if (action === 'list') return { ...inventory, ready_warm: 2, used: inventory.capacity }
    if (action === 'create') return { resident, startup_ms: 8, prewarmed: true }
    return { ...result, prewarmed: true }
  })
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByText(/含预热待用 2/)
  change('代码', 'print(1)')
  click('运行代码')
  click('确认执行')
  await screen.findByText(/预热环境 · 启动 220 ms/)
  fireEvent.click(await screen.findByRole('button', { name: '常驻沙箱' }))
  click('创建常驻沙箱')
  click('确认创建')
  await screen.findByText(/预热环境耗时 8 ms/)
})

it('执行期间锁住资源池和确认按钮，重复点击不会发起第二次执行', async () => {
  let finish!: (value: Response) => void
  const { requests } = service(action => action === 'list' ? inventory : new Promise(resolve => { finish = resolve }))
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('代码')
  change('代码', 'print(1)')
  click('运行代码')
  click('确认执行')
  expect(button('正在处理…').disabled).toBe(true)
  click('正在处理…')
  expect(button('返回编辑').disabled).toBe(true)
  expect(screen.getByLabelText<HTMLSelectElement>('资源池').disabled).toBe(true)
  await act(async () => finish(Response.json(result)))
  await screen.findByLabelText('执行结果')
  expect(requests.filter(r => r.action === 'run')).toHaveLength(1)
})

it('环境用途、隔离方式和限制随选择变化，确认页显示即将使用的策略', async () => {
  const tools = [
    ['python-check', '只检查 Python 语法'], ['html-check', '不运行 JavaScript'],
    ['sql', '内存数据库'], ['wat', 'WAT 模块'], ['node', 'console.log'], ['shell', 'Shell 命令'],
  ] as const
  const profiles = tools.map(([id]) => ({
    ...profile, id, language: id, actions: ['temporary'], isolation: 'gvisor', workspace: 'readonly',
    timeout_seconds: 12, output_kb: 40, network: 'internal',
  }))
  const { requests } = service(() => ({ ...inventory, profiles }))
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('运行环境')
  for (const [id, hint] of tools) {
    change('运行环境', id)
    expect(screen.getByLabelText('环境策略').textContent).toContain(hint)
    expect(screen.getByLabelText<HTMLTextAreaElement>('代码').value).toBe('')
  }
  change('运行环境', 'html-check')
  change('代码', '<h1>测试</h1>')
  click('运行代码')
  const policy = screen.getByLabelText('环境策略').textContent
  for (const label of ['HTML 静态检查', 'gVisor', '只读', '共享网络', '可能相互访问', '超时 12 秒', '输出 40 KiB', '允许操作 · 临时运行']) {
    expect(policy).toContain(label)
  }
  expect(screen.getByLabelText('待执行代码').textContent).toBe('<h1>测试</h1>')
  expect(requests).toHaveLength(2)
})

it('显式空动作集不回退到旧版，工作区只读时不提供任何文件操作', async () => {
  const profiles = [
    { ...profile, actions: [], isolation: 'container' },
    { ...profile, id: 'readonly', actions: ['run', 'read_file', 'write_file'], workspace: 'readonly', isolation: 'kata' },
  ]
  const { requests } = service(() => ({ ...inventory, profiles, residents: [resident, { ...resident, id: 'res2', profile: 'readonly' }] }))
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('运行环境')
  change('运行环境', 'py')
  change('代码', 'print(1)')
  expect(button('运行代码').disabled).toBe(true)
  click('常驻沙箱')
  change('目标沙箱', 'res')
  for (const name of ['创建常驻沙箱', '销毁常驻沙箱', '运行代码']) expect(button(name).disabled).toBe(true)
  expect(screen.getByText(/允许操作 · 无/)).toBeTruthy()
  change('目标沙箱', 'res2')
  expect(screen.getByText(/Kata · 工作区只读/)).toBeTruthy()
  expect(screen.getByText(/允许操作 · 常驻运行/)).toBeTruthy()
  expect(button('运行代码').disabled).toBe(false)
  expect(screen.queryByLabelText('文件名')).toBeNull()
  expect(screen.queryByText('暂停')).toBeNull()
  click('运行代码')
  expect(screen.getByText('运行环境 · Python · readonly')).toBeTruthy()
  expect(requests).toHaveLength(2)
})

it('只有空闲实例可以暂停，暂停期间只允许恢复和销毁，各操作分别确认', async () => {
  let row = resident
  const { requests } = service(action => {
    if (action === 'list') return {
      ...inventory, profiles: [{ ...profile, actions: ['pause', 'resume', 'destroy', 'run', 'read_file'] }], residents: [row],
    }
    row = { ...resident, state: action === 'pause' ? 'paused' : 'ready' }
    return { resident: row }
  })
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByText('常驻沙箱')
  click('常驻沙箱')
  change('目标沙箱', 'res')
  change('代码', 'print(1)')
  expect(screen.queryByRole('button', { name: '恢复' })).toBeNull()
  expect(screen.getByLabelText('文件名')).toBeTruthy()
  click('暂停')
  expect(requests).toHaveLength(2)
  expect(screen.getByText('常驻沙箱 · res · py · 空闲')).toBeTruthy()
  click('确认暂停')
  await screen.findByRole('button', { name: '恢复' })
  expect(screen.queryByRole('button', { name: '暂停' })).toBeNull()
  expect(button('运行代码').disabled).toBe(true)
  expect(screen.queryByLabelText('文件名')).toBeNull()
  expect(button('销毁常驻沙箱').disabled).toBe(false)
  click('恢复')
  expect(requests).toHaveLength(4)
  expect(screen.getByText('常驻沙箱 · res · py · 已暂停')).toBeTruthy()
  click('确认恢复')
  await screen.findByRole('button', { name: '暂停' })
  expect(button('运行代码').disabled).toBe(false)
  expect(requests.filter(r => r.confirmed)).toEqual([
    { action: 'pause', id: 'res', pool: pool.id, confirmed: true },
    { action: 'resume', id: 'res', pool: pool.id, confirmed: true },
  ])
})

it('读写限定单个文件名和 UTF-8 字节数，先确认再读取或新建，文件内容作为纯文本显示', async () => {
  const { requests } = service(action => {
    if (action === 'list') return { ...inventory, profiles: [{ ...profile, actions: ['read_file', 'write_file'] }], residents: [resident] }
    return action === 'read_file' ? { text: '<b>外部文本</b>' } : { written: true }
  })
  render(<ClusterSandbox task={task} onClose={vi.fn()} />)
  await screen.findByText('常驻沙箱')
  click('常驻沙箱')
  change('目标沙箱', 'res')
  for (const name of ['../path', '.dot', 'dir/path', 'a'.repeat(97), 'two names']) {
    change('文件名', name)
    expect(button('新建文件').disabled).toBe(true)
    expect(button('读取文件').disabled).toBe(true)
  }
  change('文件名', 'out-1.txt')
  for (const text of ['a\0b', '试'.repeat(11000)]) {
    change('新文件内容', text)
    expect(button('新建文件').disabled).toBe(true)
  }
  change('新文件内容', '待写入的内容')
  click('读取文件')
  expect(screen.getByText('文件 · /work/out-1.txt')).toBeTruthy()
  expect(screen.queryByText('待写入的内容')).toBeNull()
  expect(requests).toHaveLength(2)
  click('确认读取')
  const output = await screen.findByLabelText('文件内容')
  expect(output.textContent).toBe('<b>外部文本</b>')
  expect(output.querySelector('b')).toBeNull()
  expect(screen.getByLabelText<HTMLTextAreaElement>('代码').value).toBe('')
  change('文件名', 'other.txt')
  expect(screen.queryByLabelText('文件内容')).toBeNull()
  click('新建文件')
  expect(screen.getByText(/不覆盖同名文件/)).toBeTruthy()
  expect(screen.getByLabelText('待写入内容').textContent).toBe('待写入的内容')
  expect(requests).toHaveLength(4)
  click('确认写入')
  await screen.findByText('已新建 /work/other.txt。')
  expect(requests.filter(r => r.confirmed)).toEqual([
    { action: 'read_file', id: 'res', pool: pool.id, filename: 'out-1.txt', confirmed: true },
    { action: 'write_file', id: 'res', pool: pool.id, filename: 'other.txt', text: '待写入的内容', confirmed: true },
  ])
})

const browserProfile = {
  ...profile, language: 'browser', actions: ['browser', 'create'], browser_hosts: ['docs.example.org', 'work.example.org:8443'],
}
const projectProfile = {
  ...profile, language: 'project', actions: ['create', 'tree', 'read_file', 'write_file', 'import_zip', 'export_zip', 'snapshot', 'restore', 'run'],
}
const snapshot = 'snap-' + '12'.repeat(16)
const writableProject = { ...projectProfile, actions: [...projectProfile.actions, 'delete_snapshot'] }
const snapshotRow = (id = snapshot, delay = 60_000) => ({
  snapshot: id, profile: 'py', bytes: 1536,
  created_at: new Date(Date.now() - 3600_000).toISOString(), expires_at: new Date(Date.now() + delay).toISOString(),
})
const snapshotList = (snapshots = [snapshotRow()]) => ({ snapshots, per_user: 10, available: 10 - snapshots.length, ttl_seconds: 7200 })

it('按需查看模板快照、容量与即将过期提示，恢复前核对模板、来源、体积和自动保存', async () => {
  const { requests } = service(action => {
    if (action === 'list') return { ...inventory, profiles: [writableProject], auto_snapshot_on_idle: true, used: 1, residents: [resident] }
    if (action === 'list_snapshots') return snapshotList()
    return { resident: { ...resident, auto_snapshot: true }, startup_ms: 3 }
  })
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('目标沙箱')
  expect(screen.getByLabelText<HTMLMeterElement>('资源池已用名额').value).toBe(1)
  expect(requests.map(r => r.action)).toEqual(['pools', 'list'])
  click('管理项目快照 · py')
  await screen.findByText(/1.5 KiB/)
  expect(requests[2]).toEqual({ action: 'list_snapshots', pool: pool.id, profile: 'py' })
  expect(screen.getByText(/仅剩/)).toBeTruthy()
  expect(screen.getByText(/账号上限 10 份 · 可新增 9 份/)).toBeTruthy()
  click('恢复快照 ' + snapshot)
  expect(screen.getByText('快照 · ' + snapshot)).toBeTruthy()
  expect(screen.getByText(/1.5 KiB/)).toBeTruthy()
  expect(requests).toHaveLength(3)
  const toggle = screen.getByRole<HTMLInputElement>('checkbox', { name: '空闲回收前自动创建快照' })
  expect(toggle.checked).toBe(false)
  fireEvent.click(toggle)
  click('确认从快照恢复')
  await screen.findByText(/已从快照恢复/)
  expect(requests.filter(r => r.confirmed)).toEqual([{ pool: pool.id, action: 'restore', profile: 'py', snapshot, confirmed: true, auto_snapshot: true }])
  fireEvent.click(await screen.findByRole('button', { name: '创建常驻沙箱' }))
  expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false)
  click('确认创建')
  await screen.findByText(/已创建 res/)
  expect(requests.find(r => r.action === 'create')).toEqual({ pool: pool.id, action: 'create', profile: 'py', confirmed: true })
})

it('删除快照需确认，取消无副作用，完成后清空最近快照和编号并刷新列表', async () => {
  let removed = false
  const { requests } = service(action => {
    if (action === 'list') return { ...inventory, profiles: [writableProject], residents: [resident] }
    if (action === 'snapshot') return { snapshot }
    if (action === 'list_snapshots') return snapshotList(removed ? [] : [snapshotRow()])
    if (action === 'delete_snapshot') removed = true
    return { removed }
  })
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('目标沙箱')
  change('目标沙箱', resident.id)
  click('创建快照')
  click('确认生成快照')
  await screen.findByText(/最近创建的快照/)
  fireEvent.click(await screen.findByRole('button', { name: '管理项目快照 · py' }))
  const remove = () => screen.findByRole('button', { name: '删除快照 ' + snapshot })
  fireEvent.click(await remove())
  expect(screen.getByText(/所有共享此快照的节点/)).toBeTruthy()
  click('返回编辑')
  expect(removed).toBe(false)
  fireEvent.click(await remove())
  expect(screen.getByLabelText<HTMLSelectElement>('资源池').disabled).toBe(true)
  click('确认删除快照')
  await screen.findByText(/当前项目和模板暂无快照/)
  expect(screen.getByLabelText<HTMLInputElement>('项目快照编号').value).toBe('')
  expect(screen.queryByText(/最近创建的快照/)).toBeNull()
  expect(requests.filter(r => r.action === 'delete_snapshot')).toEqual([
    { action: 'delete_snapshot', pool: pool.id, profile: 'py', snapshot, confirmed: true },
  ])
})

it('仅恢复权限的模板不展示删除和自动保存，资源池满时禁止恢复，快照列表保留可读', async () => {
  const restoreOnly = { ...projectProfile, actions: ['create', 'restore', 'delete_snapshot'] }
  const { requests } = service(action => action === 'list'
    ? { ...inventory, used: 3, profiles: [restoreOnly], auto_snapshot_on_idle: true }
    : snapshotList())
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('目标沙箱')
  click('管理项目快照 · py')
  await screen.findByText(/仅剩/)
  expect(button('恢复快照 ' + snapshot).disabled).toBe(true)
  expect(screen.queryByRole('button', { name: /删除快照/ })).toBeNull()
  expect(screen.queryByText(/删除快照/)).toBeNull()
  expect(requests.some(r => r.confirmed)).toBe(false)
})

it('旧网关不支持列表时保留手输快照恢复，并隐藏自动保存', async () => {
  const { requests } = service(action => action === 'list'
    ? { ...inventory, profiles: [projectProfile] }
    : Response.json({ error: 'worker details' }, { status: 400 }))
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('目标沙箱')
  click('管理项目快照 · py')
  await screen.findByText(/请检查网关版本/)
  expect(screen.queryByText(/worker details/)).toBeNull()
  change('项目快照编号', snapshot)
  click('从快照恢复')
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.getByText('快照 · ' + snapshot)).toBeTruthy()
  expect(requests.some(r => r.confirmed)).toBe(false)
})

it('按常驻实例定位对应模板，切换资源池后不展示迟到的快照清单', async () => {
  let finish!: (value: Response) => void
  const gpu = { ...writableProject, id: 'gpu', language: 'gpu', gpus: 2 }
  service((action, id) => {
    if (action === 'list') return { ...inventory, profiles: [writableProject, gpu], used: 2,
      residents: [resident, { ...resident, id: 'gpu-res', profile: gpu.id, state: 'paused' }] }
    if (id === pool.id) return new Promise(resolve => { finish = resolve })
    return snapshotList([])
  }, [pool, { id: 'other', title: '另一个资源池' }])
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('资源池')
  for (const id of [pool.id, 'other']) {
    change('资源池', id)
    await screen.findByText(/我的常驻沙箱 2 个 · 模板配额合计 2 CPU · 2 GPU · 内存 512 MB/)
    click('常驻沙箱')
    change('目标沙箱', 'gpu-res')
    expect(screen.getByLabelText<HTMLSelectElement>('新建环境').value).toBe('gpu')
    click('管理项目快照 · gpu')
  }
  await screen.findByText(/当前项目和模板暂无快照/)
  await act(async () => finish(Response.json(snapshotList([{ ...snapshotRow(), profile: 'gpu' }]))))
  expect(screen.queryByText(snapshot)).toBeNull()
  expect(screen.queryByText(/当前项目和模板暂无快照/)).toBeTruthy()
})

it('快照创建需本人明确选择，网关未明确确认时提示手动保存，暂停时提醒暂停计入空闲时间', async () => {
  const paused = { ...resident, state: 'paused', auto_snapshot: true, expires_at: new Date(Date.now() + 30_000).toISOString() }
  const { requests } = service(action => action === 'list'
    ? { ...inventory, profiles: [writableProject], residents: [paused], auto_snapshot_on_idle: true }
    : { resident, startup_ms: 4 })
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('目标沙箱')
  click('创建常驻沙箱')
  fireEvent.click(screen.getByRole('checkbox'))
  click('返回编辑')
  expect(requests.some(r => r.confirmed)).toBe(false)
  click('创建常驻沙箱')
  expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false)
  fireEvent.click(screen.getByRole('checkbox'))
  click('确认创建')
  await screen.findByText(/网关未确认启用自动快照/)
  await screen.findByText(/暂停仍计入空闲时间/)
  expect(screen.getByText(/已暂停，回收时不会自动创建快照/)).toBeTruthy()
  expect(requests.filter(r => r.confirmed)).toEqual([{ action: 'create', profile: 'py', pool: pool.id, confirmed: true, auto_snapshot: true }])
})

it('过期倒计时只更新展示，不会自动创建快照或发起删除、恢复', async () => {
  vi.useFakeTimers()
  const end = new Date(Date.now() + 122_000).toISOString()
  const { requests } = service(action => action === 'list'
    ? { ...inventory, profiles: [writableProject], residents: [{ ...resident, expires_at: end, auto_snapshot: true }] }
    : snapshotList([snapshotRow(snapshot, 8_000)]))
  await act(async () => { render(<ClusterSandbox onClose={vi.fn()} />) })
  change('目标沙箱', resident.id)
  expect(screen.getByRole('timer').textContent).toBe('剩余 2 分 2 秒')
  expect(screen.getByText(/回收前将尝试自动创建快照/)).toBeTruthy()
  await act(async () => { click('管理项目快照 · py') })
  expect(button('恢复快照 ' + snapshot).disabled).toBe(false)
  act(() => vi.advanceTimersByTime(9_000))
  expect(screen.getByText(/即将回收/)).toBeTruthy()
  expect(screen.getByText(/已过期/)).toBeTruthy()
  expect(button('恢复快照 ' + snapshot).disabled).toBe(true)
  expect(button('删除快照 ' + snapshot).disabled).toBe(true)
  act(() => vi.advanceTimersByTime(114_000))
  expect(screen.getByText(/已到预计清理时间/)).toBeTruthy()
  expect(requests.map(r => r.action)).toEqual(['pools', 'list', 'list_snapshots'])
})

it('本机入口仅将问题用于手动请求推荐，选择 GPU 模板后仍需确认才可运行', async () => {
  const gpu = { ...profile, id: 'gpu1', language: 'gpu', gpus: 2, gpu_available: 2, actions: ['temporary'] }
  const { requests } = service(action => {
    if (action === 'recommend') return { recommendation: { pool: 'other', backend: 'kubernetes', profile: 'gpu1', language: 'gpu' } }
    return { ...inventory, profiles: [gpu, profile], backend: 'kubernetes', available: 2 }
  }, [pool, { id: 'other', title: '计算集群' }])
  render(<ClusterSandbox mode="local" initialTask="GPU 上测试模型" onClose={vi.fn()} />)
  expect(screen.getByText('本机沙箱')).toBeTruthy()
  await screen.findByLabelText('任务描述')
  expect(screen.getByLabelText<HTMLTextAreaElement>('任务描述').value).toBe('GPU 上测试模型')
  expect(requests).toEqual([{ action: 'pools' }])
  change('运行方式', 'temporary')
  click('自动选择环境')
  await screen.findByText(/空闲 GPU · 2/)
  expect(screen.getByLabelText<HTMLSelectElement>('资源池').value).toBe('other')
  expect(screen.getByLabelText<HTMLSelectElement>('运行环境').value).toBe('gpu1')
  expect(screen.getByLabelText<HTMLTextAreaElement>('代码').value).toBe('')
  expect(requests).toEqual([{ action: 'pools' }, { action: 'recommend', task: 'GPU 上测试模型', intent: 'temporary' }, { action: 'list', pool: 'other' }])
  change('运行环境', 'py')
  expect(screen.queryByText(/已匹配/)).toBeNull()
})

it('推荐可限定在当前资源池，无可用 GPU 时不能运行', async () => {
  const gpu = { ...profile, language: 'gpu', gpus: 2, gpu_available: 1 }
  const { requests } = service(action => action === 'recommend' ? { recommendation: null } : { ...inventory, profiles: [gpu] })
  render(<ClusterSandbox initialTask="计算" onClose={vi.fn()} />)
  await screen.findByText(/空闲 GPU 数量不足/)
  change('代码', 'print(1)')
  expect(button('运行代码').disabled).toBe(true)
  change('匹配范围', 'pool')
  click('自动选择环境')
  await screen.findByText(/没有匹配的可用环境/)
  expect(requests[2]).toEqual({ action: 'recommend', task: '计算', pool: pool.id })
})

it('浏览器按缩放截图换算待点击坐标，分别核对输入、按键、滚动、离线 HTML 和允许的域名', async () => {
  const { requests } = service(action => action === 'list'
    ? { ...inventory, profiles: [browserProfile], residents: [resident] }
    : { image: '/9j/', title: '测试页面' })
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('目标沙箱')
  change('目标沙箱', resident.id)
  click('获取截图')
  expect(requests).toHaveLength(2)
  click('确认操作')
  const viewport = await screen.findByRole('button', { name: '在截图上选取点击位置' })
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 512, 320))
  fireEvent.click(viewport, { clientX: 110, clientY: 220, detail: 1 })
  expect(screen.getByText(/X 200 · Y 400 像素/)).toBeTruthy()
  expect(requests.filter(r => r.action === 'browser')).toHaveLength(1)
  click('确认操作')
  await screen.findByLabelText('浏览器操作')
  for (const value of ['http://localhost', 'http://10.0.0.1', 'http://user@docs.example.org', 'http://docs.example.org.attacker.com', 'https://docs.example.org:8443']) {
    change('网址', value)
    expect(button('打开网址').disabled).toBe(true)
  }
  change('网址', 'https://work.example.org:8443/')
  click('打开网址')
  click('确认操作')
  for (const [event, field, value, submit] of [
    ['html', '离线 HTML', '<h1>示例</h1>', '加载 HTML'],
    ['type', '输入到当前焦点', 'hello', '输入文本'],
    ['press', '键盘按键', 'Tab', '按键'],
    ['scroll', 'Y', '-200', '滚动'],
  ] as const) {
    await screen.findByLabelText('浏览器操作')
    change('浏览器操作', event)
    change(field, value)
    click(submit)
    click('确认操作')
  }
  await screen.findByLabelText('浏览器操作')
  const common = { action: 'browser', pool: pool.id, id: 'res', confirmed: true }
  expect(requests.filter(r => r.action === 'browser')).toEqual([
    { ...common, event: 'screenshot' }, { ...common, event: 'click', x: 200, y: 400 },
    { ...common, event: 'open', text: 'https://work.example.org:8443/' },
    { ...common, event: 'html', text: '<h1>示例</h1>' }, { ...common, event: 'type', text: 'hello' },
    { ...common, event: 'press', text: 'Tab' }, { ...common, event: 'scroll', x: 0, y: -200 },
  ])
})

it.each(['project', 'gpu'])('%s 文件树只选路径，嵌套读写需逐次确认且覆盖前给出明确提示', async language => {
  const path = 'src/构建 脚本/.main.py'
  const { requests } = service(action => {
    if (action === 'list') return { ...inventory, profiles: [{ ...projectProfile, language }], residents: [resident] }
    if (action === 'tree') return { files: [path] }
    return action === 'read_file' ? { text: 'print(1)' } : { written: true }
  })
  render(<ClusterSandbox onClose={vi.fn()} />)
  await screen.findByLabelText('目标沙箱')
  change('目标沙箱', resident.id)
  for (const value of ['../main.py', 'path//main.py', 'a/b.', 'a/ b', 'a\\path', 'a/'.repeat(25) + 'b', '一'.repeat(86)]) {
    change('文件名', value)
    expect(button('读取文件').disabled).toBe(true)
    expect(button('保存文件').disabled).toBe(true)
  }
  click('查看文件树')
  click('确认查看')
  fireEvent.click(await screen.findByRole('button', { name: path }))
  expect(screen.getByLabelText<HTMLInputElement>('文件名').value).toBe(path)
  expect(requests.filter(r => r.action === 'read_file')).toHaveLength(0)
  click('读取文件')
  click('确认读取')
  fireEvent.click(await screen.findByRole('button', { name: '将文件内容带入编辑器' }))
  expect(screen.getByLabelText<HTMLTextAreaElement>('编辑内容').value).toBe('print(1)')
  change('编辑内容', 'print(2)')
  click('保存文件')
  expect(screen.getByText(/保存将覆盖同名文件/)).toBeTruthy()
  click('确认写入')
  await screen.findByText(/已保存/)
  expect(requests.filter(r => r.confirmed)).toEqual([
    { action: 'tree', confirmed: true, pool: pool.id, id: 'res' },
    { action: 'read_file', confirmed: true, pool: pool.id, id: 'res', filename: path },
    { action: 'write_file', confirmed: true, pool: pool.id, id: 'res', filename: path, text: 'print(2)' },
  ])
})

it.each(['project', 'gpu'])('%s ZIP 导入确认后才上传，按授权导出下载，切换资源池后可用快照恢复项目', async language => {
  const createURL = vi.fn(() => 'blob:download')
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = createURL
    static override revokeObjectURL = vi.fn()
  })
  const { requests } = service((action, source) => {
    if (action === 'list') return { ...inventory, profiles: [{ ...projectProfile, language }], residents: source === pool.id ? [resident] : [] }
    if (action === 'import_zip') return { imported: true }
    if (action === 'export_zip') return { archive: 'UEsDBA==' }
    if (action === 'snapshot') return { snapshot }
    return { resident, startup_ms: 4 }
  }, [pool, { id: 'other', title: '集群 B' }])
  await act(async () => { render(<ClusterSandbox onClose={vi.fn()} />) })
  change('资源池', pool.id)
  await screen.findByLabelText('目标沙箱')
  change('目标沙箱', resident.id)
  const input = screen.getByLabelText('ZIP 文件')
  fireEvent.change(input, { target: { files: [new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'big.zip')] } })
  expect(button('导入 ZIP').disabled).toBe(true)
  fireEvent.change(input, { target: { files: [new File([new Uint8Array([80, 75, 3, 4])], 'project.zip')] } })
  click('导入 ZIP')
  expect(screen.getByText(/project.zip · 4 字节/)).toBeTruthy()
  expect(requests).toHaveLength(2)
  click('确认导入')
  fireEvent.click(await screen.findByRole('button', { name: '导出 ZIP' }))
  click('确认导出')
  const download = await screen.findByRole('link', { name: /下载 workspace.zip/ })
  expect(download.getAttribute('download')).toBe('workspace.zip')
  click('创建快照')
  click('确认生成快照')
  await screen.findByText(snapshot)
  change('资源池', 'other')
  await screen.findByLabelText('项目快照编号')
  expect(screen.getByLabelText<HTMLInputElement>('项目快照编号').value).toBe(snapshot)
  click('从快照恢复')
  expect(screen.getByText('资源池 · 集群 B · other')).toBeTruthy()
  click('确认从快照恢复')
  await screen.findByText(/已从快照恢复/)
  expect(requests.filter(r => r.confirmed)).toEqual([
    { action: 'import_zip', pool: pool.id, confirmed: true, id: 'res', archive: 'UEsDBA==' },
    { action: 'export_zip', pool: pool.id, confirmed: true, id: 'res' },
    { action: 'snapshot', pool: pool.id, confirmed: true, id: 'res' },
    { action: 'restore', pool: 'other', confirmed: true, profile: 'py', snapshot },
  ])
})

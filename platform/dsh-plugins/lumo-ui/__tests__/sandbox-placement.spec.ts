import { expect, it } from 'vitest'
import { recommendSandbox, type SandboxCandidate } from '../src/sandbox-placement.ts'

function node(language: string, overrides: Partial<SandboxCandidate> = {}): SandboxCandidate {
  return { pool: 'west', profile: 'test', language, actions: ['create', 'run', 'temporary'], used: 1,
    capacity: 4, warm: 0, backend: 'docker', gpus: 0, ...overrides }
}

it('识别任务所需环境，不在无匹配时降级到更宽泛的解释器', () => {
  for (const [task, language] of [
    ['检查 Python 语法', 'python-check'], ['执行 Python 脚本', 'python'], ['运行 Node.js', 'node'],
    ['启动项目并运行 pytest', 'project'], ['静态检查 HTML 结构', 'html-check'], ['验证 SQL 查询', 'sql'],
    ['运行 WAT', 'wat'], ['执行 shell 脚本', 'shell'],
  ] as const) {
    const item = node(language)
    expect(recommendSandbox(task, [item])).toBe(item)
    expect(recommendSandbox(task, [node('browser')])).toBeNull()
  }
  expect(recommendSandbox('帮我看看', [node('shell')])).toBeNull()
  expect(recommendSandbox('运行 CUDA 计算', [node('python')])).toBeNull()
  expect(recommendSandbox('用 2 张显卡做推理', [node('gpu', { gpus: 1 })])).toBeNull()
})

it('遵守后端和动作约束并按任务选择最小可用 GPU 规格', () => {
  const small = node('gpu', { gpus: 1, backend: 'kubernetes', used: 3 })
  const large = node('gpu', { gpus: 4, backend: 'kubernetes', used: 0 })
  const local = node('gpu', { gpus: 1 })
  expect(recommendSandbox('K8s GPU 计算', [local, large, small])).toBe(small)
  expect(recommendSandbox('Docker GPU 计算', [large, small, local])).toBe(local)
  expect(recommendSandbox('运行 Python', [node('python', { actions: ['create'] })], 'temporary')).toBeNull()
  expect(recommendSandbox('创建项目快照', [node('project', { actions: ['create', 'run'] })])).toBeNull()
})

it('匹配容量和预热库存，拒绝未授权的浏览器域名和临时浏览器', () => {
  const warm = node('python', { warm: 1, used: 2 })
  const idle = node('python', { used: 0 })
  const full = node('python', { used: 4 })
  expect(recommendSandbox('临时 Python 脚本', [idle, warm])).toBe(warm)
  expect(recommendSandbox('临时 Python 脚本', [full])).toBeNull()
  expect(recommendSandbox('Python', [node('python', { used: 3 }), idle])).toBe(idle)
  const browser = node('browser', { actions: ['create', 'browser'] })
  const web = { ...browser, network: 'internal', browserHosts: ['app.test:443'] }
  expect(recommendSandbox('浏览器打开 https://app.test/login', [browser, web])).toBe(web)
  expect(recommendSandbox('打开 https://app.test.evil', [browser, web])).toBeNull()
  expect(recommendSandbox('点击网页按钮', [web, browser])).toBe(browser)
  expect(recommendSandbox('浏览器截图', [browser], 'temporary')).toBeNull()
})

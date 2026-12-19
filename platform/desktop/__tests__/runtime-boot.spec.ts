import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'

const html = readFileSync(new URL('../../desktop-assets/boot.html', import.meta.url), 'utf8')

it('renders cumulative boot stages and retries only after an explicit click', async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error('正在退出')).mockResolvedValue(undefined)
  const page = new JSDOM(html, { runScripts: 'dangerously', beforeParse(window) {
    Object.assign(window, { __TAURI__: { core: { invoke } } })
  } })
  const { document, __lumoBoot: boot } = page.window
  const retry = document.getElementById('retry') as HTMLButtonElement
  try {
    boot.progress({ stages: [['准备桌面服务', 123]], failure: null })
    expect(document.getElementById('stages')?.textContent).toContain('准备桌面服务123 ms')
    boot.logPath('/local/runtime.log')
    boot.progress({ stages: [['准备桌面服务', 123], ['启动中断', 300]], failure: '<b>引擎退出</b>' })
    expect(document.getElementById('message')?.textContent).toBe('<b>引擎退出</b>')
    expect(document.querySelector('#message b')).toBeNull()
    expect(document.querySelectorAll('#stages li')).toHaveLength(2)
    expect(document.body.classList.contains('failed')).toBe(true)
    expect(invoke).not.toHaveBeenCalled()
    retry.click()
    retry.click()
    expect(invoke).toHaveBeenCalledExactlyOnceWith('retry_runtime_boot')
    await vi.waitFor(() => expect(retry.disabled).toBe(false))
    expect(document.getElementById('action-error')?.textContent).toContain('正在退出')
    retry.click()
    boot.progress({ stages: [], failure: null })
    expect(document.body.classList.contains('failed')).toBe(false)
    expect(document.querySelectorAll('#stages li')).toHaveLength(0)
    expect(document.getElementById('message')?.textContent).toBe('')
    expect(invoke).toHaveBeenCalledTimes(2)
    boot.progress({ stages: [['启动中断', 30]], failure: '再次退出' })
    expect(retry.disabled).toBe(false)
    expect(invoke).toHaveBeenCalledTimes(2)
  } finally { page.window.close() }
})

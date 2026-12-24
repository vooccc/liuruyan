// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openExternal } from '../lib/externalLinks'
import PrimaryRail from './PrimaryRail'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const forms = resolve(import.meta.dirname, '../../../.github/ISSUE_TEMPLATE')
const bug = readFileSync(resolve(forms, 'bug.yml'), 'utf8')
const feature = readFileSync(resolve(forms, 'feature.yml'), 'utf8')

vi.mock('../lib/externalLinks', () => ({ openExternal: vi.fn() }))
vi.mock('../context/UpdaterContext', () => ({
  useUpdaterContext: () => ({ currentInstalledVersion: '3.2.1+local', runtimeInfo: { platform: 'windows' } }),
}))

let root: ReturnType<typeof createRoot>
const change = vi.fn()
const writeText = vi.fn()
const button = (name: string) => Array.from(document.querySelectorAll('button')).find(
  (b) => b.getAttribute('aria-label') === name || b.textContent?.trim() === name,
)!
const click = async (name: string) => act(async () => { button(name).click() })

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const proto = HTMLDialogElement.prototype
  Object.defineProperty(proto, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(proto, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<PrimaryRail view="roundtable" onChange={change} />))
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('opens only on request, switches codes locally and leaves the active view intact', async () => {
  expect(document.querySelector('dialog')).toBeNull()
  await click('交流与反馈')
  const qq = document.querySelector('dialog[open] img')!.getAttribute('src')
  expect(document.body.textContent).toContain('607362188')
  await click('开发者公众号')
  expect(document.body.textContent).toContain('赛博合伙人')
  expect(document.querySelector('dialog img')!.getAttribute('src')).not.toEqual(qq)
  expect(document.querySelectorAll('dialog img')).toHaveLength(1)
  await click('关闭交流与反馈')
  expect(document.querySelector('dialog')).toBeNull()
  expect(change).not.toHaveBeenCalled()
  expect(openExternal).not.toHaveBeenCalled()
})

it('keeps the number available on clipboard denial and allows retry', async () => {
  await click('交流与反馈')
  writeText.mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined)
  await click('复制群号')
  expect(document.querySelector('[role=status]')?.textContent).toContain('手动复制')
  await click('复制群号')
  expect(writeText).toHaveBeenCalledWith('607362188')
  expect(button('复制群号').textContent).toContain('已复制')
  expect(document.querySelector('[role=status]')).toBeNull()
})

it('opens the supplied invite and matching public forms with no session data', async () => {
  expect(bug).toContain('id: version')
  expect(feature).toContain('id: scenario')
  await click('交流与反馈')
  await click('加入 QQ 群')
  await click('开发者公众号')
  await click('反馈问题')
  await click('功能建议')
  await click('最新联系方式')
  expect(vi.mocked(openExternal).mock.calls).toEqual([
    ['https://qm.qq.com/q/K4vJX8Eaci'],
    ['https://github.com/vooccc/liuruyan/issues/new?template=bug.yml&version=3.2.1%2Blocal'],
    ['https://github.com/vooccc/liuruyan/issues/new?template=feature.yml'],
    ['https://github.com/vooccc/liuruyan#community'],
  ])
})

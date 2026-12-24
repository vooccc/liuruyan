// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, afterEach, it, vi, expect } from 'vitest'
import TopBarUpdateBadge from './TopBarUpdateBadge'
import UpdateSettings from './settings/UpdateSettings'
import { UpdateModal } from './UpdateModal'

const openModal = vi.fn()
const notes = '### 新增功能\n- **工作区**切换\n- `<input>`\n\n### 修复\n- 末项'
function stateFor(available: boolean) {
  return {
    currentInstalledVersion: available ? '2.0.34' : '2.0.35',
    runtimeInfo: { platform: 'windows' }, telemetry: {}, showModal: false, openModal,
    updateAvailable: available, phase: available ? 'available' : 'upToDate', downloadProgress: 31,
    updateInfo: available ? { version: '2.0.35', body: notes, date: '2026-12-23' } : null,
    recentReleases: [
      { version: '2.0.35', notes },
      { version: '2.0.34', notes: '旧版说明' },
    ],
  }
}
let state = stateFor(true)
vi.mock('../context/UpdaterContext', () => ({ useUpdaterContext: () => state }))
let root: ReturnType<typeof createRoot>
let host: HTMLDivElement
const button = () => host.querySelector('button')!
const tip = () => document.querySelector('[role="tooltip"]')
const render = () => act(() => root.render(<TopBarUpdateBadge />))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  state = stateFor(true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  render()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('shows all items on hover and stays open when crossing into the preview', () => {
  expect(tip()).toBeNull()
  act(() => { button().dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
  expect(tip()!.querySelectorAll('h4')).toHaveLength(2)
  expect(tip()!.querySelectorAll('.upd-notes-bullet')).toHaveLength(3)
  expect(tip()!.querySelector('code')?.textContent).toBe('<input>')
  expect(tip()!.querySelector('input')).toBeNull()
  act(() => { button().dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: tip() })) })
  expect(tip()!.textContent).toContain('末项')
  expect(openModal).not.toHaveBeenCalled()
  act(() => { tip()!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })) })
  expect(tip()).toBeNull()
})

it('supports keyboard preview, Escape, and click without duplicate modals', () => {
  act(() => button().focus())
  expect(button().getAttribute('aria-describedby')).toBe(tip()!.id)
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  expect(tip()).toBeNull()
  act(() => button().click())
  expect(openModal).toHaveBeenCalledTimes(1)
  state.showModal = true
  act(() => root.render(<><TopBarUpdateBadge /><UpdateModal /></>))
  expect(tip()).toBeNull()
  expect(document.querySelectorAll('.upd-notes-bullet')).toHaveLength(3)
})

it('keeps the status and shows an honest fallback for an empty release', () => {
  state.phase = 'downloading'
  state.updateInfo!.body = '  '
  render()
  act(() => button().focus())
  expect(button().textContent).toContain('31%')
  expect(tip()!.textContent).toContain('暂未提供')
  state = stateFor(false)
  render()
  expect(button()).toBeNull()
  expect(tip()).toBeNull()
})

it('keeps history after upgrade without duplicating the offered release', () => {
  act(() => root.render(<UpdateSettings />))
  expect(host.querySelectorAll('details')).toHaveLength(1)
  expect(host.querySelectorAll('.upd-notes-bullet')).toHaveLength(3)
  state = stateFor(false)
  act(() => root.render(<UpdateSettings />))
  expect(host.querySelectorAll('details')).toHaveLength(2)
  expect(host.querySelector('details summary')?.textContent).toContain('v2.0.35 · 当前版本')
  expect(host.querySelector('details')?.textContent).toContain('末项')
})

// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../api/chat'
import { useAppStore, type BackendToast } from '../stores/useAppStore'
import BackendModifiedToastContainer, {
  MAX_VISIBLE_BACKEND_TOASTS,
  TOAST_TTL_MS,
  formatBackupLabel,
  formatCompactDir,
  formatLineDeltaLabel,
  resolveAgentDisplayName,
} from './BackendModifiedToastContainer'
import { ToastProvider, useToast } from './ToastSystem'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | null = null
let root: Root | null = null

const sampleAgents: Agent[] = [
  {
    id: 'agent_1776182827_2768',
    name: 'enzjjq',
    description: '',
    avatar: '',
    createdAt: '2026-01-01T00:00:00Z',
    order: 0,
  },
]

function makeToast(overrides: Partial<BackendToast> = {}): BackendToast {
  return {
    id: 'bw_1',
    ts: 1700000000000,
    agentId: 'agent_1776182827_2768',
    toolName: 'edit',
    path: './backend\\tests_core\\test_v2_health_endpoints.py',
    filename: 'test_v2_health_endpoints.py',
    charsBefore: 2947,
    charsAfter: 3936,
    linesBefore: 93,
    linesAfter: 115,
    created: false,
    backupPath: './data\\backups\\20261228T021015_123456\\backend\\tests_core\\test_v2_health_endpoints.py',
    ...overrides,
  }
}

function mount(node: JSX.Element) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => {
    root!.render(node)
  })
  return host
}

beforeEach(() => {
  useAppStore.getState().clearBackendToasts()
})

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount()
    })
  }
  host?.remove()
  host = null
  root = null
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('BackendModifiedToastContainer helpers', () => {
  it('精简目录路径且不重复文件名', () => {
    expect(formatCompactDir('./backend\\tests_core\\test_v2_health_endpoints.py')).toBe('backend/tests_core')
    expect(formatCompactDir('./backend\\main.py')).toBe('backend')
    expect(formatCompactDir('./backend\\a\\b\\c\\d\\file.py')).toBe('backend/…/c/d')
    expect(formatCompactDir('/tmp/project/sub/file.py')).toBe('project/sub')
    expect(formatCompactDir('file.py')).toBe('')
  })

  it('格式化备份路径时保留时间戳与 backend/ 相对路径', () => {
    const label = formatBackupLabel('./data\\backups\\20261228T021015_123456\\backend\\tests_core\\test_v2_health_endpoints.py')
    expect(label).toContain('backend/tests_core/test_v2_health_endpoints.py')
    expect(label).toMatch(/\d{2}-\d{2} \d{2}:\d{2}:\d{2} · backend\/tests_core\/test_v2_health_endpoints\.py/)
    expect(formatBackupLabel('D:\\custom\\a\\b\\c.py')).toBe('a/b/c.py')
  })

  it('解析真实角色名并隐藏未知内部 agent ID', () => {
    expect(resolveAgentDisplayName('agent_1776182827_2768', sampleAgents)).toBe('enzjjq')
    expect(resolveAgentDisplayName('agent_9999999999_0000', sampleAgents)).toBe('')
    expect(resolveAgentDisplayName(undefined, sampleAgents)).toBe('')
  })

  it('格式化行变化徽章', () => {
    expect(formatLineDeltaLabel({ created: false, linesBefore: 93, linesAfter: 115 })).toEqual({ text: '+22', tone: 'add' })
    expect(formatLineDeltaLabel({ created: false, linesBefore: 20, linesAfter: 15 })).toEqual({ text: '-5', tone: 'del' })
    expect(formatLineDeltaLabel({ created: false, linesBefore: 10, linesAfter: 10 })).toEqual({ text: '0', tone: 'flat' })
    expect(formatLineDeltaLabel({ created: true, linesBefore: 0, linesAfter: 42 })).toEqual({ text: '新建 +42', tone: 'created' })
    expect(formatLineDeltaLabel({ created: true, linesBefore: 0, linesAfter: 0 })).toEqual({ text: '新建', tone: 'created' })
  })
})

describe('BackendModifiedToastContainer component', () => {
  it('默认态保持 2 行高信噪比，点击复制备份显示反馈，点击卡片展开详情', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const toast = makeToast()
    useAppStore.getState().pushBackendToast(toast)
    const el = mount(<BackendModifiedToastContainer agents={sampleAgents} embedded />)

    expect(el.textContent).toContain('test_v2_health_endpoints.py')
    expect(el.textContent).toContain('+22')
    expect(el.textContent).toContain('backend/tests_core · enzjjq')
    expect(el.textContent).not.toContain('agent_1776182827_2768')
    expect(el.textContent).not.toContain('2947 → 3936')

    const copyBtn = el.querySelector('.bm-toast-copy-btn') as HTMLButtonElement
    expect(copyBtn.textContent).toContain('复制备份')
    await act(async () => {
      copyBtn.click()
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledWith(toast.backupPath)
    expect(copyBtn.textContent).toContain('已复制')
    expect(el.querySelector('.bm-toast-details')).toBeNull()

    const main = el.querySelector('.bm-toast-main') as HTMLElement
    act(() => {
      main.click()
    })
    const details = el.querySelector('.bm-toast-details')
    expect(details).not.toBeNull()
    expect(details?.textContent).toContain('2947 → 3936 字')
    expect(details?.textContent).toContain('backend/tests_core/test_v2_health_endpoints.py')
  })

  it('超过可视栈上限时折叠为溢出胶囊并支持一键清空', () => {
    const total = MAX_VISIBLE_BACKEND_TOASTS + 2
    for (let i = 1; i <= total; i++) {
      useAppStore.getState().pushBackendToast(makeToast({ id: `bw_${i}`, filename: `file_${i}.py` }))
    }

    const el = mount(<BackendModifiedToastContainer agents={sampleAgents} embedded />)
    const cards = el.querySelectorAll('.bm-toast-card')
    expect(cards.length).toBe(MAX_VISIBLE_BACKEND_TOASTS)
    expect(cards[0].textContent).toContain(`file_${total}.py`)
    expect(el.querySelector('.bm-toast-overflow')?.textContent).toContain('另有 2 个后端文件变更')

    const clearBtn = el.querySelector('.bm-toast-overflow-clear') as HTMLButtonElement
    act(() => {
      clearBtn.click()
    })
    expect(useAppStore.getState().backendToasts.length).toBe(0)
    expect(el.querySelectorAll('.bm-toast-card').length).toBe(0)
  })

  it('嵌入 ToastProvider 后与全局 toast 共享同一个右上队列容器', () => {
    useAppStore.getState().pushBackendToast(makeToast())

    function Trigger() {
      const { addToast } = useToast()
      return (
        <button
          type="button"
          className="trigger-toast"
          onClick={() => addToast({
            type: 'info',
            title: '普通通知',
            desc: '测试队列共存',
            icon: '💬',
            urgency: 'low',
            color: '#60a5fa',
          })}
        >
          add
        </button>
      )
    }

    const el = mount(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    )

    act(() => {
      (el.querySelector('.trigger-toast') as HTMLButtonElement).click()
    })

    const container = el.querySelector('.toast-container')
    expect(container).not.toBeNull()
    expect(el.querySelector('.bm-toast-fixed-anchor')).toBeNull()
    expect(container?.querySelectorAll('.toast-card').length).toBe(1)
    expect(container?.querySelectorAll('.bm-toast-card').length).toBe(1)
  })

  it('悬停暂停自动消失并在移开后按剩余时间关闭', () => {
    vi.useFakeTimers()
    useAppStore.getState().pushBackendToast(makeToast())
    const el = mount(<BackendModifiedToastContainer agents={sampleAgents} embedded />)
    const card = el.querySelector('.bm-toast-card') as HTMLElement

    act(() => {
      vi.advanceTimersByTime(3000)
    })
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    act(() => {
      vi.advanceTimersByTime(10000)
    })
    expect(useAppStore.getState().backendToasts.length).toBe(1)

    act(() => {
      card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
    })
    act(() => {
      vi.advanceTimersByTime(TOAST_TTL_MS - 3000)
    })
    expect(card.classList.contains('is-exiting')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(250)
    })
    expect(useAppStore.getState().backendToasts.length).toBe(0)
  })
})

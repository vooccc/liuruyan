// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import GameThinkingBlock from './GameThinkingBlock'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let cleanupRoot: (() => void) | undefined
afterEach(() => {
  cleanupRoot?.()
  cleanupRoot = undefined
})

function mountBlock(props: Parameters<typeof GameThinkingBlock>[0]) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  cleanupRoot = () => {
    act(() => root.unmount())
    host.remove()
  }

  const rerender = (nextProps: Parameters<typeof GameThinkingBlock>[0]) => {
    act(() => {
      root.render(<GameThinkingBlock {...nextProps} />)
    })
  }

  rerender(props)
  return { host, rerender }
}

describe('GameThinkingBlock', () => {
  it('auto-expands with Markdown formatting and pins scrollTop to bottom while streaming, then auto-collapses when streaming ends', () => {
    const { host, rerender } = mountBlock({
      content: '**第一点**：1号逻辑漏洞明显。\n\n- 怀疑对象：1号、6号\n- 保护对象：3号预言家',
      streaming: true,
    })

    const rootEl = host.querySelector('.ug-thought') as HTMLDivElement
    const bodyEl = host.querySelector('.ug-thought-body') as HTMLDivElement
    expect(rootEl.getAttribute('data-expanded')).toBe('true')
    expect(rootEl.getAttribute('data-streaming')).toBe('true')
    // 不再渲染脑子图标
    expect(host.querySelector('.lucide-brain')).toBeNull()
    // 流式阶段即走 Markdown 排版
    expect(bodyEl.querySelector('strong')?.textContent).toBe('第一点')
    expect(bodyEl.querySelectorAll('li')).toHaveLength(2)

    // 模拟思考框内部可滚动，新句到达后自动贴底
    let scrollHeight = 260
    let scrollTop = 0
    Object.defineProperty(bodyEl, 'clientHeight', { configurable: true, get: () => 156 })
    Object.defineProperty(bodyEl, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(bodyEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (val: number) => {
        scrollTop = Math.max(0, Math.min(val, scrollHeight - 156))
      },
    })

    scrollHeight = 320
    rerender({
      content: '**第一点**：1号逻辑漏洞明显。\n\n- 怀疑对象：1号、6号\n\n准备站边3号真预言家。',
      streaming: true,
    })
    expect(scrollTop).toBe(320 - 156)

    // 用户在思考框内向上滚轮翻看前文 → 让出贴底权并保持当前阅读位置
    act(() => {
      bodyEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
    })
    scrollTop = 40
    act(() => {
      bodyEl.dispatchEvent(new Event('scroll'))
    })

    scrollHeight = 380
    rerender({
      content: '**第一点**：1号逻辑漏洞明显。\n\n- 怀疑对象：1号、6号\n\n准备站边3号真预言家。\n\n今天归票1号。',
      streaming: true,
    })
    expect(scrollTop).toBe(40)

    // 思考结束、正文开始输出（streaming: false）→ 自动折叠，并展示耗时
    rerender({
      content: '**第一点**：1号逻辑漏洞明显。\n\n- 怀疑对象：1号、6号\n\n准备站边3号真预言家。\n\n今天归票1号。',
      streaming: false,
      durationMs: 2400,
    })
    expect(rootEl.getAttribute('data-expanded')).toBe('false')
    expect(host.textContent).toContain('内心独白（上帝视角）')
    expect(host.textContent).toContain('2.4s')

    // 点击标题可再次手动展开
    const toggleBtn = host.querySelector('.ug-thought-toggle') as HTMLButtonElement
    act(() => {
      toggleBtn.click()
    })
    expect(rootEl.getAttribute('data-expanded')).toBe('true')
  })

  it('starts collapsed for persisted speeches and lazily renders Markdown on expand', () => {
    const { host } = mountBlock({
      content: '重点怀疑 **2号**，准备先打他。',
      streaming: false,
    })

    const rootEl = host.querySelector('.ug-thought') as HTMLDivElement
    const bodyEl = host.querySelector('.ug-thought-body') as HTMLDivElement
    expect(rootEl.getAttribute('data-expanded')).toBe('false')
    expect(bodyEl.innerHTML).toBe('')

    const toggleBtn = host.querySelector('.ug-thought-toggle') as HTMLButtonElement
    act(() => {
      toggleBtn.click()
    })
    expect(rootEl.getAttribute('data-expanded')).toBe('true')
    expect(bodyEl.querySelector('strong')?.textContent).toBe('2号')
  })
})

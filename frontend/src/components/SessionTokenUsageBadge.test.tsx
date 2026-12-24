// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionTokenUsageBadge } from './SessionTokenUsageBadge'
import { useAppStore, type TokenUsageState } from '../stores/useAppStore'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function makeUsage(overrides: Partial<TokenUsageState> = {}): TokenUsageState {
  return {
    input: 96666,
    output: 8931,
    cacheRead: 3840,
    cacheCreate: 0,
    total: 109437,
    calls: 1,
    lastCallAt: '2026-12-24T11:56:32.000Z',
    contextBreakdown: {
      system: 18000,
      tools: 13000,
      messages: 23000,
      extra: 2200,
      total: 56200,
      contextLength: 272000,
      compactThreshold: 200000,
      model: 'gpt-6.3-astra',
    },
    ...overrides,
  }
}

describe('SessionTokenUsageBadge', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState({ sessions: {} })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState({ sessions: {} })
  })

  function seedSession(sid: string, usage: TokenUsageState) {
    useAppStore.setState({
      sessions: {
        [sid]: { tokenUsage: usage } as never,
      },
    })
  }

  it('renders nothing when session has no calls', () => {
    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="empty-sid" />)
    })
    expect(container.innerHTML).toBe('')
  })

  it('renders pure ring with no percentage text below 70%', () => {
    seedSession('s1', makeUsage())
    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s1" />)
    })

    const badge = container.querySelector('.token-usage-badge')
    expect(badge?.classList.contains('tone-normal')).toBe(true)
    expect(container.querySelector('.token-usage-badge__ring-progress')).not.toBeNull()
    expect(container.querySelector('.token-usage-badge__pct')).toBeNull()
  })

  it('switches to warning and bad tones with compact percentage at >=70% and >=85%', () => {
    seedSession(
      's-warn',
      makeUsage({
        contextBreakdown: {
          system: 10000,
          tools: 10000,
          messages: 170000,
          extra: 10000,
          total: 200000,
          contextLength: 272000,
          model: 'gpt-6.3-astra',
        },
      }),
    )
    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-warn" />)
    })

    expect(container.querySelector('.token-usage-badge')?.classList.contains('tone-warn')).toBe(true)
    expect(container.querySelector('.token-usage-badge__pct')?.textContent).toBe('74%')

    seedSession(
      's-bad',
      makeUsage({
        contextBreakdown: {
          system: 10000,
          tools: 10000,
          messages: 210000,
          extra: 10000,
          total: 240000,
          contextLength: 272000,
          model: 'gpt-6.3-astra',
        },
      }),
    )
    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-bad" />)
    })

    expect(container.querySelector('.token-usage-badge')?.classList.contains('tone-bad')).toBe(true)
    expect(container.querySelector('.token-usage-badge__pct')?.textContent).toBe('88%')
  })

  it('falls back to muted track ring when contextLength is unavailable', () => {
    seedSession('s-nolimit', makeUsage({ contextBreakdown: undefined }))
    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-nolimit" />)
    })

    expect(container.querySelector('.token-usage-badge__ring-track')).not.toBeNull()
    expect(container.querySelector('.token-usage-badge__ring-progress')).toBeNull()
    expect(container.querySelector('.token-usage-badge__pct')).toBeNull()
  })

  it('opens interactive popover on click, dispatches open-settings, and closes on Escape', () => {
    seedSession(
      's-tools',
      makeUsage({
        contextBreakdown: {
          system: 5000,
          tools: 50000,
          messages: 10000,
          extra: 0,
          total: 65000,
          contextLength: 272000,
          model: 'gpt-6.3-astra',
        },
      }),
    )
    const listener = vi.fn()
    window.addEventListener('lry:open-settings', listener)

    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-tools" />)
    })

    const trigger = container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!
    act(() => {
      trigger.click()
    })

    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('本次会话累计')
    expect(dialog?.textContent).toContain('96,666')

    const hintBtn = container.querySelector<HTMLButtonElement>('.token-usage-badge__hintbtn')!
    expect(hintBtn).not.toBeNull()
    act(() => {
      hintBtn.click()
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    // Re-open and dismiss with Escape
    act(() => {
      trigger.click()
    })
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    window.removeEventListener('lry:open-settings', listener)
  })
})

// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionTokenUsageBadge } from './SessionTokenUsageBadge'
import {
  parseTokenUsagePayload,
  useAppStore,
  type TokenUsageState,
} from '../stores/useAppStore'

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
      version: 2,
      tools: 13000,
      system: 18000,
      checkpoint: 0,
      rulesSkills: 2000,
      memory: 1500,
      messages: 15000,
      toolResults: 4500,
      dynamic: 2200,
      extra: 2200,
      total: 56200,
      contextLength: 272000,
      compactThreshold: 120000,
      compactWarningThreshold: 100000,
      compaction: {
        status: 'ok',
        historyTokens: 19500,
        warningThreshold: 100000,
        overflowThreshold: 120000,
        count: 0,
      },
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

  it('renders pure ring with no percentage text below 70% and compaction ok', () => {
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

    act(() => {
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
      root.render(<SessionTokenUsageBadge sessionId="s-bad" />)
    })

    expect(container.querySelector('.token-usage-badge')?.classList.contains('tone-bad')).toBe(true)
    expect(container.querySelector('.token-usage-badge__pct')?.textContent).toBe('88%')
  })

  it('alerts on compaction warning/overflow even when large context window usage is low', () => {
    seedSession(
      's-compact',
      makeUsage({
        contextBreakdown: {
          version: 2,
          tools: 15000,
          system: 12000,
          checkpoint: 5000,
          messages: 90000,
          toolResults: 88000,
          extra: 2000,
          dynamic: 2000,
          total: 212000,
          contextLength: 872000, // 仅占整窗 24%，但历史已触及 175K 预警线
          compactThreshold: 200000,
          compactWarningThreshold: 175000,
          compaction: {
            status: 'warning',
            historyTokens: 183000,
            warningThreshold: 175000,
            overflowThreshold: 200000,
            count: 2,
            lastTokensBefore: 196000,
            lastTokensAfter: 110000,
            lastFreed: 86000,
          },
          model: 'gpt-6.3-astra',
        },
      }),
    )

    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-compact" />)
    })

    expect(container.querySelector('.token-usage-badge')?.classList.contains('tone-warn')).toBe(true)
    expect(container.querySelector('.token-usage-badge__pct')?.textContent).toBe('压缩')

    const trigger = container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!
    act(() => {
      trigger.click()
    })

    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('历史压缩')
    expect(dialog?.textContent).toContain('接近压缩')
    expect(dialog?.textContent).toContain('已压缩 2 次')
    expect(dialog?.textContent).toContain('最近释放 86K')
  })

  it('renders strict prefix-to-tail order, hides zero buckets, anchors on real lastCall, and shows per-call cache', () => {
    seedSession(
      's-v2',
      makeUsage({
        input: 143833,
        output: 12614,
        cacheRead: 657452,
        cacheCreate: 0,
        total: 813899,
        calls: 12,
        lastCall: {
          input: 15642,
          output: 5388,
          cacheRead: 82304,
          cacheCreate: 0,
          promptTokens: 97946,
        },
        contextBreakdown: {
          version: 2,
          tools: 15000,
          system: 12000,
          checkpoint: 0, // 零项应自动隐藏
          rulesSkills: 4000,
          memory: 3500,
          messages: 25000,
          toolResults: 32000,
          dynamic: 2200,
          extra: 2200,
          total: 93700,
          contextLength: 872000,
          compactThreshold: 200000,
          compactWarningThreshold: 175000,
          compaction: {
            status: 'ok',
            historyTokens: 57000,
            warningThreshold: 175000,
            overflowThreshold: 200000,
            count: 0,
          },
          toolsMeta: { count: 24, mcpCount: 4, deferredActive: true },
          round: 5,
          model: 'gpt-6.3-astra',
        },
      }),
    )

    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-v2" />)
    })

    const trigger = container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!
    act(() => {
      trigger.click()
    })

    const rows = Array.from(container.querySelectorAll('.token-usage-badge__seg-label')).map((el) =>
      el.textContent?.trim(),
    )
    expect(rows).toEqual([
      '工具定义',
      '系统提示',
      '规则与技能',
      '记忆上下文',
      '对话消息',
      '工具结果',
      '动态注入',
      '估算差额',
      '可用空间',
    ])
    // 压缩摘要为 0，不应出现；且数字列不再出现杂乱的约等于号
    expect(rows).not.toContain('压缩摘要')
    expect(container.querySelector('[role="dialog"]')?.textContent).not.toContain('≈')

    // 顶部主占比锚定上游实测 97.9K / 872K = 11.2%
    expect(container.querySelector('.token-usage-badge__hero-pct')?.textContent).toBe('11.2%')
    expect(container.querySelector('.token-usage-badge__hero-used')?.textContent).toContain('97.9K')

    // 本次缓存命中 82304 / 97946 = 84.0% -> tone-high，文案使用「缓存命中」
    const dialogText = container.querySelector('[role="dialog"]')?.textContent || ''
    expect(dialogText).toContain('缓存命中')
    expect(dialogText).not.toContain('缓存复用')
    const cacheRate = container.querySelector('.token-usage-badge__cache-rate')
    expect(cacheRate?.classList.contains('tone-high')).toBe(true)
    expect(cacheRate?.textContent).toBe('84.0%')

    // 账单默认折叠，点击展开后显示精确数字与友好列名
    expect(container.querySelector('.token-usage-badge__billing-grid')).toBeNull()
    const toggle = container.querySelector<HTMLButtonElement>('.token-usage-badge__billing-toggle')!
    act(() => {
      toggle.click()
    })
    const gridText = container.querySelector('.token-usage-badge__billing-grid')?.textContent || ''
    expect(gridText).toContain('累计 Token')
    expect(gridText).toContain('813,899')
    expect(gridText).toContain('非缓存输入')
    expect(gridText).toContain('143,833')
    expect(gridText).toContain('输出')
  })

  it('keeps low cache hit rate neutral instead of green', () => {
    seedSession(
      's-low-cache',
      makeUsage({
        lastCall: {
          input: 9500,
          output: 200,
          cacheRead: 500, // 5% 命中率
          cacheCreate: 0,
          promptTokens: 10000,
        },
      }),
    )

    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-low-cache" />)
    })
    act(() => {
      container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!.click()
    })

    const cacheRate = container.querySelector('.token-usage-badge__cache-rate')
    expect(cacheRate?.classList.contains('tone-low')).toBe(true)
    expect(cacheRate?.classList.contains('tone-high')).toBe(false)
  })

  it('falls back to muted track ring and auto-expanded billing when contextBreakdown is unavailable', () => {
    seedSession('s-nolimit', makeUsage({ contextBreakdown: undefined }))
    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-nolimit" />)
    })

    expect(container.querySelector('.token-usage-badge__ring-track')).not.toBeNull()
    expect(container.querySelector('.token-usage-badge__ring-progress')).toBeNull()
    expect(container.querySelector('.token-usage-badge__pct')).toBeNull()

    act(() => {
      container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!.click()
    })
    expect(container.querySelector('.token-usage-badge__billing-grid')).not.toBeNull()
    expect(container.textContent).toContain('96,666')
  })

  it('dispatches open-settings from tool hint and closes on Escape', () => {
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

  it('expands and switches inline drilldown details on click without approx signs', () => {
    seedSession(
      's-drill',
      makeUsage({
        contextBreakdown: {
          version: 2,
          tools: 13300,
          system: 16500,
          messages: 17200,
          toolResults: 105700,
          dynamic: 1700,
          extra: 1700,
          total: 154400,
          contextLength: 872000,
          model: 'gpt-6.3-astra',
          details: {
            system: [
              { label: 'SOUL.md', tokens: 6500 },
              { label: 'USER.md', tokens: 3200 },
              { label: '工具调用纪律', tokens: 1800 },
            ],
            toolResults: [
              { label: 'read_file', tokens: 72000, meta: '8 次' },
              { label: 'execute_command', tokens: 23700, meta: '4 次' },
              { label: '工具图片/媒体附件', tokens: 10000, meta: '2 次' },
            ],
          },
        },
      }),
    )

    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-drill" />)
    })
    act(() => {
      container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!.click()
    })

    expect(container.querySelector('.token-usage-badge__drilldown')).toBeNull()
    expect(container.querySelector('[role="dialog"]')?.textContent).not.toContain('≈')

    const drillButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.token-usage-badge__seg-row.is-drillable'),
    )
    expect(drillButtons).toHaveLength(2)

    // 点击「系统提示」展开明细
    act(() => {
      drillButtons[0].click()
    })
    let drill = container.querySelector('.token-usage-badge__drilldown')
    expect(drill?.textContent).toContain('SOUL.md')
    expect(drill?.textContent).toContain('6.5K')
    expect(drill?.textContent).toContain('USER.md')

    // 点击「工具结果」手风琴切换
    act(() => {
      drillButtons[1].click()
    })
    drill = container.querySelector('.token-usage-badge__drilldown')
    expect(drill?.textContent).toContain('read_file')
    expect(drill?.textContent).toContain('8 次')
    expect(drill?.textContent).toContain('72K')
    expect(drill?.textContent).not.toContain('SOUL.md')

    // 再次点击同一项收起
    act(() => {
      drillButtons[1].click()
    })
    expect(container.querySelector('.token-usage-badge__drilldown')).toBeNull()
  })

  it('uses parent category total as drilldown denominator and exposes unexplained gap', () => {
    seedSession(
      's-unexplained',
      makeUsage({
        contextBreakdown: {
          version: 2,
          tools: 1000,
          system: 1000,
          messages: 1000,
          dynamic: 11351,
          extra: 11351,
          total: 14351,
          contextLength: 100000,
          model: 'gpt-6.3-astra',
          details: {
            dynamic: [
              { label: '临时回忆片段', tokens: 5084 },
              { label: '跨会话感知', tokens: 2445 },
              { label: '工作模式纪律', tokens: 355 },
            ],
          },
        },
      }),
    )

    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-unexplained" />)
    })
    act(() => {
      container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!.click()
    })
    act(() => {
      container.querySelector<HTMLButtonElement>('.token-usage-badge__seg-row.is-drillable')!.click()
    })

    const drill = container.querySelector('.token-usage-badge__drilldown')
    const text = drill?.textContent || ''
    // 5084 / 11351 = 44.8%（而非按子项合计 7884 算出的虚假 64.5%）
    expect(text).toContain('44.8%')
    expect(text).not.toContain('64.5%')
    expect(text).toContain('未归类')
    expect(text).toContain('3.5K')
    expect(text).toContain('30.5%')
  })

  it('aligns outer progress bar and estimation delta row for both negative and small positive deltas', () => {
    // 1) 负差额：实测 50K < 本地估算 60K（窗口 100K）
    seedSession(
      's-neg',
      makeUsage({
        lastCall: { input: 10000, output: 100, cacheRead: 40000, cacheCreate: 0, promptTokens: 50000 },
        contextBreakdown: {
          version: 2,
          tools: 20000,
          system: 20000,
          messages: 20000,
          extra: 0,
          total: 60000,
          contextLength: 100000,
          model: 'gpt-6.3-astra',
        },
      }),
    )
    act(() => {
      root.render(<SessionTokenUsageBadge sessionId="s-neg" />)
    })
    act(() => {
      container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!.click()
    })

    const usedBar = container.querySelector<HTMLElement>('.token-usage-badge__ctxbar-used')
    expect(usedBar?.style.width).toBe('50%')
    const textNeg = container.querySelector('[role="dialog"]')?.textContent || ''
    expect(textNeg).toContain('估算差额')
    expect(textNeg).toContain('-10K')
    expect(textNeg).toContain('-10.0%')

    // 2) 小正差额（+300）：统一门槛，彩条与列表同步显示
    act(() => {
      seedSession(
        's-pos-small',
        makeUsage({
          lastCall: { input: 10300, output: 100, cacheRead: 50000, cacheCreate: 0, promptTokens: 60300 },
          contextBreakdown: {
            version: 2,
            tools: 20000,
            system: 20000,
            messages: 20000,
            extra: 0,
            total: 60000,
            contextLength: 100000,
            model: 'gpt-6.3-astra',
          },
        }),
      )
      root.render(<SessionTokenUsageBadge sessionId="s-pos-small" />)
    })
    act(() => {
      container.querySelector<HTMLButtonElement>('.token-usage-badge__trigger')!.click()
    })

    const usedBar2 = container.querySelector<HTMLElement>('.token-usage-badge__ctxbar-used')
    expect(usedBar2?.style.width).toBe('60.3%')
    expect(container.querySelector('.token-usage-badge__ctxbar-seg--delta')).not.toBeNull()
    const textPos = container.querySelector('[role="dialog"]')?.textContent || ''
    expect(textPos).toContain('估算差额')
    expect(textPos).toContain('+300')
    expect(textPos).toContain('+0.3%')
  })

  it('parses both v2 and legacy v1 token_usage payloads cleanly', () => {
    const v2 = parseTokenUsagePayload({
      input: 1000,
      output: 200,
      cache_read: 4000,
      cache_create: 0,
      total: 5200,
      calls: 3,
      last_call: { input: 200, output: 50, cache_read: 1800, cache_create: 0, prompt_tokens: 2000 },
      context_breakdown: {
        version: 2,
        tools: 300,
        system: 500,
        checkpoint: 100,
        rules_skills: 200,
        memory: 150,
        messages: 400,
        tool_results: 250,
        dynamic: 100,
        extra: 100,
        total: 2000,
        model: 'gpt-6.3-astra',
        context_length: 872000,
        compact_threshold: 200000,
        compact_warning_threshold: 175000,
        compaction: {
          status: 'ok',
          history_tokens: 750,
          warning_threshold: 175000,
          overflow_threshold: 200000,
          count: 1,
          last_freed: 50000,
        },
        tools_meta: { count: 12, mcp_count: 2, deferred_active: true },
        details: {
          system: [{ label: 'SOUL.md', tokens: 320 }],
          rules_skills: [{ label: '技能清单', tokens: 200 }],
          tool_results: [{ label: 'read_file', tokens: 250, meta: '3 次' }],
        },
        round: 2,
      },
    })

    expect(v2.lastCall?.promptTokens).toBe(2000)
    expect(v2.contextBreakdown?.rulesSkills).toBe(200)
    expect(v2.contextBreakdown?.toolResults).toBe(250)
    expect(v2.contextBreakdown?.compaction?.lastFreed).toBe(50000)
    expect(v2.contextBreakdown?.toolsMeta?.deferredActive).toBe(true)
    expect(v2.contextBreakdown?.details?.system?.[0].label).toBe('SOUL.md')
    expect(v2.contextBreakdown?.details?.rulesSkills?.[0].label).toBe('技能清单')
    expect(v2.contextBreakdown?.details?.toolResults?.[0].meta).toBe('3 次')

    const v1 = parseTokenUsagePayload({
      input: 100,
      output: 10,
      cache_read: 0,
      cache_create: 0,
      total: 110,
      calls: 1,
      context_breakdown: {
        system: 50,
        extra: 20,
        messages: 30,
        tools: 10,
        total: 110,
      },
    })
    expect(v1.lastCall).toBeUndefined()
    expect(v1.contextBreakdown?.extra).toBe(20)
    expect(v1.contextBreakdown?.checkpoint).toBeUndefined()
  })
})

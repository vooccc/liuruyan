// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MemoryDreamHubView from './MemoryDreamHubView'
import * as chatApi from '../api/chat'
import * as providersApi from '../api/providers'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

describe('MemoryDreamHubView', () => {
  let root: ReturnType<typeof createRoot> | null = null
  let container: HTMLDivElement | null = null

  afterEach(() => {
    if (root) {
      act(() => root!.unmount())
      root = null
    }
    container?.remove()
    container = null
    vi.restoreAllMocks()
  })

  it('loads data once on mount without entering a refresh loop and settles button state', async () => {
    const telemetrySpy = vi.spyOn(chatApi, 'getMemoryTelemetry').mockResolvedValue({
      agent_id: 'agent-1',
      telemetry: {
        searches: 0,
        total_returned: 0,
        total_citations: 0,
        citation_rate: 0,
        drift_alerts: 0,
        tracked_items: 0,
        top_cited: [],
        unread_candidates: [],
      },
      dream: {
        agent_id: 'agent-1',
        governance_tier: 'frontier',
        auto_enabled: false,
        dream_model: null,
        dream_provider: null,
        last_dream_at: null,
        last_dream_id: null,
        last_status: 'idle',
        runs_count: 2,
        hours_since_last: 360,
        uncovered_sessions: 43,
        gate: {
          min_interval_hours: 24,
          min_new_sessions: 3,
          ready: true,
        },
      },
      dream_config: {
        auto_enabled: false,
        online_refine_enabled: true,
        provider_id: 'custom-1',
        model: 'gpt-6.2-sol',
        min_interval_hours: 24,
        min_new_sessions: 3,
      },
      refine_queue: {
        pending: 0,
        running: 0,
        done: 170,
        failed: 0,
      },
      governance: {
        model: 'gpt-6.3-astra',
        tier: 'frontier',
        topics_soft_limit: 12,
        allow_wiki_linking: true,
        prompt_style: 'natural',
      },
    })
    const historySpy = vi.spyOn(chatApi, 'listDreamHistory').mockResolvedValue({ history: [] })
    const reportSpy = vi.spyOn(chatApi, 'getMemoryReport').mockResolvedValue({
      agent_id: 'agent-1',
      files: {},
      conversation_history_tokens: 0,
      conversation_history_messages: 0,
      total_tokens_estimate: 0,
    })
    const providersSpy = vi.spyOn(providersApi, 'listProviders').mockResolvedValue({ providers: [] })
    const runDreamSpy = vi.spyOn(chatApi, 'runMemoryDream').mockResolvedValue({
      ok: true,
      dry_run: true,
      would_change: false,
      audit: {
        ns_active: true,
        uncovered_session_count: 0,
        reflections_lines: 0,
        reflections_chars: 0,
        bloated_reflections: false,
        bloated_global: false,
        projects: [],
      },
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(<MemoryDreamHubView agentId="agent-1" />)
      await Promise.resolve()
      await Promise.resolve()
    })

    // 多等几轮微任务确认不会继续重复触发 loadAll
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    expect(telemetrySpy).toHaveBeenCalledTimes(1)
    expect(historySpy).toHaveBeenCalledTimes(1)
    expect(reportSpy).toHaveBeenCalledTimes(1)
    expect(providersSpy).toHaveBeenCalledTimes(1)

    const refreshBtn = container.querySelector('.dream-hub-topbar .text-btn') as HTMLButtonElement
    expect(refreshBtn).not.toBeNull()
    expect(refreshBtn.disabled).toBe(false)
    expect(refreshBtn.textContent).toContain('刷新状态')
    expect(refreshBtn.textContent).not.toContain('刷新中')

    // 运行免费体检后，结果卡片应稳定保留不会被清空
    const dryRunBtn = Array.from(container.querySelectorAll('.dream-action-btn')).find(el =>
      el.textContent?.includes('免费体检'),
    ) as HTMLButtonElement
    expect(dryRunBtn).not.toBeNull()
    await act(async () => {
      dryRunBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(runDreamSpy).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('状态健康')
    expect(telemetrySpy).toHaveBeenCalledTimes(1)
  })
})

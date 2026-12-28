// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ObservabilitySettings from './ObservabilitySettings'
import * as tokenApi from '../../api/tokenUsage'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

describe('ObservabilitySettings', () => {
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

  it('renders Token usage dashboard by default and supports tool expansion and insights', async () => {
    vi.spyOn(tokenApi, 'fetchTokenUsageStats').mockResolvedValue({
      range: '14d',
      generated_at: 1_798_221_966,
      today: {
        date: '2026-12-26',
        call_count: 12,
        input_tokens: 10_000,
        output_tokens: 5_000,
        cache_read: 85_000,
        cache_create: 0,
        total_tokens: 100_000,
        hit_ratio: 0.8947,
        estimated_savings_tokens: 76_500,
        active_sessions: 2,
        by_model: [],
        by_agent: [],
      },
      yesterday: {
        date: '2026-12-25',
        call_count: 8,
        input_tokens: 5_000,
        output_tokens: 3_000,
        cache_read: 42_000,
        cache_create: 0,
        total_tokens: 50_000,
        hit_ratio: 0.8936,
        estimated_savings_tokens: 37_800,
      },
      range_totals: {
        call_count: 20,
        input_tokens: 15_000,
        output_tokens: 8_000,
        cache_read: 127_000,
        cache_create: 0,
        total_tokens: 150_000,
        hit_ratio: 0.8944,
        estimated_savings_tokens: 114_300,
        active_days: 2,
        active_sessions: 3,
        avg_daily_tokens: 75_000,
      },
      daily: [
        {
          date: '2026-12-25',
          call_count: 8,
          input_tokens: 5_000,
          output_tokens: 3_000,
          cache_read: 42_000,
          cache_create: 0,
          total_tokens: 50_000,
          hit_ratio: 0.89,
          estimated_savings_tokens: 37_800,
        },
        {
          date: '2026-12-26',
          call_count: 12,
          input_tokens: 10_000,
          output_tokens: 5_000,
          cache_read: 85_000,
          cache_create: 0,
          total_tokens: 100_000,
          hit_ratio: 0.89,
          estimated_savings_tokens: 76_500,
        },
      ],
      hourly_today: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        label: `${String(hour).padStart(2, '0')}:00`,
        call_count: hour === 10 ? 12 : 0,
        input_tokens: hour === 10 ? 10_000 : 0,
        output_tokens: hour === 10 ? 5_000 : 0,
        cache_read: hour === 10 ? 85_000 : 0,
        cache_create: 0,
        total_tokens: hour === 10 ? 100_000 : 0,
      })),
      by_model: [
        {
          model: 'claude-sonnet-4',
          call_count: 20,
          input_tokens: 15_000,
          output_tokens: 8_000,
          cache_read: 127_000,
          cache_create: 0,
          total_tokens: 150_000,
          hit_ratio: 0.8944,
          estimated_savings_tokens: 114_300,
        },
      ],
      by_agent: [
        {
          agent_id: 'default',
          call_count: 20,
          input_tokens: 15_000,
          output_tokens: 8_000,
          cache_read: 127_000,
          cache_create: 0,
          total_tokens: 150_000,
          hit_ratio: 0.8944,
          estimated_savings_tokens: 114_300,
        },
      ],
    })

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/tools/stats/insights')) {
        return new Response(
          JSON.stringify({
            summary: {
              total_calls: 200,
              tools_observed: 2,
              overall_success_rate: 0.96,
              issues_count: 1,
              issues_by_severity: { critical: 1 },
              issues_by_category: { low_success: 1 },
            },
            health: [
              {
                tool: 'grep',
                total_calls: 50,
                success_rate: 0.9,
                failure_count: 5,
                health_score: 82.4,
                avg_time_ms: 120,
                p95_time_ms: 480,
              },
            ],
            issues: [
              {
                severity: 'critical',
                category: 'low_success',
                tool: 'grep',
                title: 'grep 近期错误偏多',
                detail: '连续 3 次正则转义失败',
                suggestion: '补充参数示例',
                metric: {},
              },
            ],
            per_agent: {
              default: {
                total_calls: 200,
                success_rate: 0.96,
                top_tools: [{ tool: 'read_file', count: 150 }],
                top_errors: [{ error_type: 'RegexError', count: 5 }],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/tools/registered_names')) {
        return new Response(JSON.stringify({ names: ['read_file', 'grep'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/tools/stats')) {
        return new Response(
          JSON.stringify({
            read_file: {
              total_calls: 150,
              success_rate: '100.0%',
              failure_rate: '0.0%',
              json_repair_rate: '0.0%',
              json_repair_layers: {},
              retry_distribution: { '0_retries': '100.0%' },
              error_types: {},
              avg_execution_time_ms: 4.2,
            },
            grep: {
              total_calls: 50,
              success_rate: '90.0%',
              failure_rate: '10.0%',
              json_repair_rate: '4.0%',
              json_repair_layers: { 2: 2 },
              retry_distribution: { '0_retries': '96.0%', '1_retries': '4.0%' },
              error_types: { RegexError: 5 },
              avg_execution_time_ms: 120.5,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200 })
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(<ObservabilitySettings />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).toContain('今日实时消耗')
    expect(container.textContent).toContain('较昨日 +100%')
    expect(container.textContent).toContain('claude-sonnet-4')
    // 洞察角标同步展示
    expect(container.querySelector('.obs-wb-tab-badge')?.textContent).toBe('1')

    // 切到「工具调用」并展开 grep 行查看错误详情
    const toolsTab = Array.from(container.querySelectorAll('.obs-wb-tab')).find((el) =>
      el.textContent?.includes('工具调用'),
    ) as HTMLButtonElement
    await act(async () => {
      toolsTab.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('read_file')
    expect(container.textContent).toContain('grep')

    const grepRow = Array.from(container.querySelectorAll('.obs-wb-tr-clickable')).find((el) =>
      el.textContent?.includes('grep'),
    ) as HTMLTableRowElement
    await act(async () => {
      grepRow.click()
    })
    expect(container.textContent).toContain('RegexError')
    expect(container.textContent).toContain('第 2 层')

    // 切到「运行洞察」验证 per_agent 画像渲染
    const insightsTab = Array.from(container.querySelectorAll('.obs-wb-tab')).find((el) =>
      el.textContent?.includes('运行洞察'),
    ) as HTMLButtonElement
    await act(async () => {
      insightsTab.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('按角色工具画像')
    expect(container.textContent).toContain('grep 近期错误偏多')
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/tools/stats/insights?per_agent=true'))
  })

  it('separates attention warnings from aggregated cold tools and expands suggestions on demand', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/tools/stats/insights')) {
        return new Response(
          JSON.stringify({
            summary: {
              total_calls: 5000,
              tools_observed: 29,
              overall_success_rate: 0.997,
              issues_count: 4,
              issues_by_severity: { warning: 2, info: 2 },
              issues_by_category: { streak_fail: 1, slow: 1, cold: 2 },
            },
            health: [
              {
                tool: 'web_extract',
                total_calls: 30,
                success_rate: 0.96,
                failure_count: 1,
                health_score: 74.6,
                avg_time_ms: 25700,
                p95_time_ms: 81000,
              },
            ],
            issues: [
              {
                severity: 'warning',
                category: 'streak_fail',
                tool: 'collab_board',
                title: 'collab_board 出现连续 3 次失败',
                detail: '主要错误类型：ArtifactError。',
                suggestion: '在工具实现里加入 retry hint。',
                metric: { max_consecutive_failures: 3, errors: 'ArtifactError' },
              },
              {
                severity: 'warning',
                category: 'slow',
                tool: 'web_extract',
                title: 'web_extract P95 执行时间 81.0s',
                detail: '平均 25.7s，P95 81.0s。',
                suggestion: '考虑加超时与取消机制。',
                metric: { avg_ms: 25700, p95_ms: 81000 },
              },
              {
                severity: 'info',
                category: 'cold',
                tool: 'add_project_rule',
                title: 'add_project_rule 最近 500 次中只调用 0 次',
                detail: '该工具几乎不被使用。',
                suggestion: '检查 description 是否清晰。',
                metric: { call_count: 0, lookback: 500 },
              },
              {
                severity: 'info',
                category: 'cold',
                tool: 'rare_export_tool',
                title: 'rare_export_tool 最近 500 次中只调用 1 次',
                detail: '该工具几乎不被使用。',
                suggestion: '检查 description 是否清晰。',
                metric: { call_count: 1, lookback: 500 },
              },
            ],
            per_agent: {
              default: {
                total_calls: 5000,
                success_rate: 0.997,
                top_tools: [{ tool: 'read_file', count: 1200 }],
                top_errors: [],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200 })
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(<ObservabilitySettings initialSubTab="insights" />)
      await Promise.resolve()
      await Promise.resolve()
    })

    // 默认聚焦「需关注」，展示 2 条警告且不渲染 2 条冷门工具刷屏
    expect(container.textContent).toContain('99.7%')
    expect(container.textContent).toContain('collab_board 出现连续 3 次失败')
    expect(container.textContent).toContain('P95 81.0s')
    expect(container.textContent).not.toContain('add_project_rule')
    // 建议默认收起
    expect(container.textContent).not.toContain('在工具实现里加入 retry hint。')

    // 点击行展开具体建议
    const firstRowBtn = container.querySelector('.obs-ins-row-trigger') as HTMLButtonElement
    await act(async () => {
      firstRowBtn.click()
    })
    expect(container.textContent).toContain('在工具实现里加入 retry hint。')

    // 切到「优化提示」，冷门工具聚合成紧凑标签并只展示一次通用建议
    const infoTabBtn = Array.from(container.querySelectorAll('.obs-wb-seg-btn')).find((el) =>
      el.textContent?.includes('优化提示'),
    ) as HTMLButtonElement
    await act(async () => {
      infoTabBtn.click()
    })
    expect(container.textContent).toContain('冷门与未调用工具')
    expect(container.textContent).toContain('add_project_rule')
    expect(container.textContent).toContain('rare_export_tool')
    expect(container.querySelectorAll('.obs-ins-cold-note').length).toBe(1)
  })

  it('handles zero today usage calmly and renders precision Y-axis ticks and daily average line', async () => {
    vi.spyOn(tokenApi, 'fetchTokenUsageStats').mockResolvedValue({
      range: '14d',
      generated_at: 1_798_388_814,
      today: {
        date: '2026-12-28',
        call_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read: 0,
        cache_create: 0,
        total_tokens: 0,
        hit_ratio: 0,
        estimated_savings_tokens: 0,
        active_sessions: 0,
        by_model: [],
        by_agent: [],
      },
      yesterday: {
        date: '2026-12-27',
        call_count: 240,
        input_tokens: 5_000_000,
        output_tokens: 400_000,
        cache_read: 32_000_000,
        cache_create: 0,
        total_tokens: 37_400_000,
        hit_ratio: 0.86,
        estimated_savings_tokens: 28_800_000,
      },
      range_totals: {
        call_count: 1404,
        input_tokens: 33_300_000,
        output_tokens: 1_290_000,
        cache_read: 98_300_000,
        cache_create: 0,
        total_tokens: 132_890_000,
        hit_ratio: 0.747,
        estimated_savings_tokens: 88_500_000,
        active_days: 13,
        active_sessions: 42,
        avg_daily_tokens: 10_200_000,
      },
      daily: [
        {
          date: '2026-12-26',
          call_count: 80,
          input_tokens: 1_000_000,
          output_tokens: 100_000,
          cache_read: 4_170_000,
          cache_create: 0,
          total_tokens: 5_270_000,
          hit_ratio: 0.8,
          estimated_savings_tokens: 3_753_000,
        },
        {
          date: '2026-12-27',
          call_count: 240,
          input_tokens: 5_000_000,
          output_tokens: 400_000,
          cache_read: 32_000_000,
          cache_create: 0,
          total_tokens: 37_400_000,
          hit_ratio: 0.86,
          estimated_savings_tokens: 28_800_000,
        },
        {
          date: '2026-12-28',
          call_count: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read: 0,
          cache_create: 0,
          total_tokens: 0,
          hit_ratio: 0,
          estimated_savings_tokens: 0,
        },
      ],
      hourly_today: [],
      by_model: [],
      by_agent: [],
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(<ObservabilitySettings />)
      await Promise.resolve()
      await Promise.resolve()
    })

    // 今日为 0 且昨日有消耗时，不再显示误导性绿色「较昨日 -100%」
    expect(container.textContent).toContain('今日暂无')
    expect(container.textContent).not.toContain('-100%')
    // Y 轴刻度自动取整到 40M / 20M / 0（去掉冗余 .0），且展示日均参考线
    expect(container.querySelector('.obs-chart-yaxis')?.textContent).toContain('40M')
    expect(container.querySelector('.obs-chart-yaxis')?.textContent).toContain('20M')
    expect(container.querySelector('.obs-chart-avg-tag')?.textContent).toContain('日均 10.2M')
    // 统一使用「缓存命中」而非割裂的「缓存读」，且展示聚焦日命中率百分比
    const readoutText = container.querySelector('.obs-chart-readout')?.textContent ?? ''
    expect(readoutText).toContain('缓存命中')
    expect(readoutText).toContain('命中 86.0%')
    // 堆叠顺序（方案 A）：自底向上为 未缓存输入 → 输出 → 缓存命中
    const activeStackSegs = Array.from(
      container.querySelectorAll('.obs-chart-col.is-active .obs-chart-bar-stack .seg'),
    )
    expect(activeStackSegs.map((el) => el.className)).toEqual([
      'seg cache-read',
      'seg output',
      'seg input',
    ])
    // KPI 第二格底缘构成条同步为左→右：未缓存输入 → 输出 → 缓存命中
    const compSegs = Array.from(container.querySelectorAll('.obs-comp-bar .seg'))
    expect(compSegs.map((el) => el.className)).toEqual([
      'seg input',
      'seg output',
      'seg cache-read',
    ])
  })
})

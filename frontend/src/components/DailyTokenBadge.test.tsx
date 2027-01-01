// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DailyTokenBadge } from './DailyTokenBadge'
import { useDailyTokenStore } from '../stores/dailyTokenStore'
import * as tokenApi from '../api/tokenUsage'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

describe('DailyTokenBadge', () => {
  let root: ReturnType<typeof createRoot> | null = null
  let container: HTMLDivElement | null = null

  afterEach(() => {
    if (root) {
      act(() => root!.unmount())
      root = null
    }
    container?.remove()
    container = null
    useDailyTokenStore.getState().reset()
    vi.restoreAllMocks()
  })

  it('hydrates today usage, reacts to live deltas with shatter-to-ignition roll, and jumps to observability', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(tokenApi, 'fetchTodayTokenUsage').mockResolvedValue({
        date: '2026-12-26',
        call_count: 10,
        input_tokens: 12_000,
        output_tokens: 8_000,
        cache_read: 108_400,
        cache_create: 0,
        total_tokens: 128_400,
        hit_ratio: 108_400 / 120_400,
        estimated_savings_tokens: 97_560,
        active_sessions: 3,
        top_models: [
          {
            model: 'deepseek-flash',
            call_count: 10,
            input_tokens: 12_000,
            output_tokens: 8_000,
            cache_read: 108_400,
            cache_create: 0,
            total_tokens: 128_400,
            hit_ratio: 0.9,
            estimated_savings_tokens: 97_560,
          },
        ],
        top_agents: [
          {
            agent_id: 'a1',
            call_count: 10,
            input_tokens: 12_000,
            output_tokens: 8_000,
            cache_read: 108_400,
            cache_create: 0,
            total_tokens: 128_400,
            hit_ratio: 0.9,
            estimated_savings_tokens: 97_560,
          },
        ],
        updated_at: 1_798_221_966,
      })

      const onOpenObservability = vi.fn()
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)

      await act(async () => {
        root!.render(
          <DailyTokenBadge
            agents={[{ id: 'a1', name: '如烟大帝', description: '', avatar: '', createdAt: '', order: 0 }]}
            backendOnline
            onOpenObservability={onOpenObservability}
          />,
        )
        await Promise.resolve()
      })
      await act(async () => {
        vi.advanceTimersByTime(32)
      })

      const trigger = container.querySelector('.daily-token-pill') as HTMLButtonElement
      expect(trigger).not.toBeNull()
      expect(trigger.textContent).toContain('128K')

      // 模拟后端推送一条新的 token 消耗增量：底层 Store 与 aria-label 0ms 即时入账，
      // 左侧无框金属字脱离胶囊蓄能展示（不撑宽胶囊），碎尘吸入撞击焰心瞬间滚轮进位到 150K
      await act(async () => {
        useDailyTokenStore.getState().applyDelta({
          date: '2026-12-26',
          input_tokens: 1_000,
          output_tokens: 600,
          cache_read: 20_000,
          cache_create: 0,
          total_tokens: 21_600,
          model: 'deepseek-flash',
          agent_id: 'a1',
        })
      })
      expect(useDailyTokenStore.getState().today?.total_tokens).toBe(150_000)
      expect(trigger.getAttribute('aria-label')).toContain('150,000')
      // 增量悬浮层必须位于胶囊按钮外部（避免按钮撑大/回缩抖动）
      expect(trigger.querySelector('.daily-token-delta-float')).toBeNull()
      const floatDelta = container.querySelector('.daily-token-delta-float')
      expect(floatDelta).not.toBeNull()
      expect(floatDelta?.textContent).toBe('+21.6K')
      expect(floatDelta?.getAttribute('data-tier')).toBe('1')
      expect(floatDelta?.querySelectorAll('.daily-token-delta-char').length).toBe(6)

      // 推进过蓄能停留（680ms）+ 碎尘飞入撞击（260ms）：胶囊点燃且机械滚轮落定到 150K
      await act(async () => {
        vi.advanceTimersByTime(680 + 260)
      })
      expect(trigger.textContent).toContain('150K')
      expect(trigger.classList.contains('is-pulsing')).toBe(true)
      // 机械滚轮：150K 的三位数字对应 3 条独立 20 格循环纵向滚轮轨道
      const strips = trigger.querySelectorAll('.daily-token-roll__strip')
      expect(strips.length).toBe(3)
      expect((strips[0] as HTMLElement).style.transform).toBe('translate3d(0, -5%, 0)')
      expect((strips[1] as HTMLElement).style.transform).toBe('translate3d(0, -25%, 0)')
      expect(['translate3d(0, -0%, 0)', 'translate3d(0, -50%, 0)']).toContain(
        (strips[2] as HTMLElement).style.transform,
      )

      // 点击固定展开浮层，检查角色名映射与跳转按钮
      await act(async () => {
        trigger.click()
      })
      expect(container.textContent).toContain('今日实时用量')
      expect(container.textContent).toContain('deepseek-flash')

      const agentTab = Array.from(container.querySelectorAll('[role="tab"]')).find((el) =>
        el.textContent?.includes('按角色'),
      ) as HTMLButtonElement
      await act(async () => {
        agentTab.click()
      })
      expect(container.textContent).toContain('如烟大帝')

      const cta = container.querySelector('.daily-token-pop__cta') as HTMLButtonElement
      await act(async () => {
        cta.click()
      })
      expect(onOpenObservability).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('tracks live active_sessions without inflating for multi-agent calls in one council session', async () => {
    vi.spyOn(tokenApi, 'fetchTodayTokenUsage').mockResolvedValue({
      date: '2026-12-26',
      call_count: 5,
      input_tokens: 1_000,
      output_tokens: 500,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 1_500,
      hit_ratio: 0,
      estimated_savings_tokens: 0,
      active_sessions: 2,
      active_session_ids: ['sess-1', 'sess-2'],
      top_models: [],
      top_agents: [],
      updated_at: 1_798_221_966,
    })

    await useDailyTokenStore.getState().refreshToday()
    expect(useDailyTokenStore.getState().today?.active_sessions).toBe(2)

    // 6 个狼人杀角色归属同一个议事厅会话 council-ww：active_sessions 只 +1，不虚增 6 个
    for (let i = 1; i <= 6; i++) {
      useDailyTokenStore.getState().applyDelta({
        date: '2026-12-26',
        input_tokens: 100,
        output_tokens: 50,
        cache_read: 0,
        cache_create: 0,
        total_tokens: 150,
        model: `model-${((i - 1) % 4) + 1}`,
        agent_id: `agent-${i}`,
        session_id: 'council-ww',
      })
    }

    // 无会话后台任务（session_id 为空）计入总量与调用次数，但不虚增活跃会话
    useDailyTokenStore.getState().applyDelta({
      date: '2026-12-26',
      input_tokens: 40,
      output_tokens: 20,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 60,
      model: 'fast-model',
      agent_id: 'voice_polish',
      session_id: '',
    })

    const snap = useDailyTokenStore.getState().today!
    expect(snap.active_sessions).toBe(3)
    expect(snap.call_count).toBe(12)
    expect(snap.total_tokens).toBe(1_500 + 6 * 150 + 60)
  })

  it('reconciles stale snapshots, delayed duplicate pushes, out-of-order seqs, and 6+ player rankings', async () => {
    const date = '2026-12-27'
    const mkSnap = (
      ledger_seq: number,
      total: number,
      ids: string[],
      calls = ids.length,
    ): tokenApi.TodayTokenUsageSummary => ({
      date,
      ledger_seq,
      call_count: calls,
      input_tokens: total,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: total,
      hit_ratio: 0,
      estimated_savings_tokens: 0,
      active_sessions: ids.length,
      active_session_ids: ids,
      top_models: [],
      top_agents: [],
      updated_at: 1_798_300_000,
    })

    const spy = vi.spyOn(tokenApi, 'fetchTodayTokenUsage')

    // 场景 A：刷新进行中收到新事件 seq=2，旧快照 ledger_seq=1 返回时不得把新数据抹回 100
    spy.mockResolvedValueOnce(mkSnap(1, 100, ['A']))
    await useDailyTokenStore.getState().refreshToday()

    let resolveStale!: (v: tokenApi.TodayTokenUsageSummary) => void
    spy.mockReturnValueOnce(
      new Promise<tokenApi.TodayTokenUsageSummary>((resolve) => {
        resolveStale = resolve
      }),
    )
    const inflight = useDailyTokenStore.getState().refreshToday()
    useDailyTokenStore.getState().applyDelta({
      date,
      seq: 2,
      record_id: 'rec-2',
      input_tokens: 20,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 20,
      session_id: 'B',
      agent_id: 'p6',
      model: 'm',
    })
    expect(useDailyTokenStore.getState().today?.total_tokens).toBe(120)
    resolveStale(mkSnap(1, 100, ['A']))
    await inflight
    expect(useDailyTokenStore.getState().today?.total_tokens).toBe(120)
    expect(useDailyTokenStore.getState().today?.call_count).toBe(2)
    expect(useDailyTokenStore.getState().today?.active_sessions).toBe(2)

    // 场景 B：已包含 seq=2 的快照水合后，延迟到达的 seq=2 不得重复累加；seq=3 正常累加
    useDailyTokenStore.getState().reset()
    spy.mockResolvedValueOnce(mkSnap(2, 120, ['A', 'B']))
    await useDailyTokenStore.getState().refreshToday()
    useDailyTokenStore.getState().applyDelta({
      date,
      seq: 2,
      record_id: 'rec-2',
      input_tokens: 20,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 20,
      session_id: 'B',
      agent_id: 'p6',
      model: 'm',
    })
    expect(useDailyTokenStore.getState().today?.total_tokens).toBe(120)
    expect(useDailyTokenStore.getState().today?.call_count).toBe(2)

    // 乱序到达（先 seq=4 再 seq=3）两者均须入账不丢，重连校准到 ledger_seq=5 精确对齐
    useDailyTokenStore.getState().applyDelta({
      date,
      seq: 4,
      record_id: 'rec-4',
      input_tokens: 40,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 40,
      session_id: 'B',
      agent_id: 'p1',
      model: 'm',
    })
    useDailyTokenStore.getState().applyDelta({
      date,
      seq: 3,
      record_id: 'rec-3',
      input_tokens: 30,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 30,
      session_id: 'B',
      agent_id: 'p2',
      model: 'm',
    })
    expect(useDailyTokenStore.getState().today?.total_tokens).toBe(190)
    expect(useDailyTokenStore.getState().today?.call_count).toBe(4)

    spy.mockResolvedValueOnce(mkSnap(5, 250, ['A', 'B'], 5))
    await useDailyTokenStore.getState().refreshToday()
    expect(useDailyTokenStore.getState().today?.total_tokens).toBe(250)
    expect(useDailyTokenStore.getState().today?.call_count).toBe(5)

    // 场景 C：六人狼人杀排行榜，第 6 名 p6 累加后必须升为第 1 名（不被前 5 截断丢账）
    useDailyTokenStore.getState().reset()
    spy.mockResolvedValueOnce(mkSnap(0, 0, [], 0))
    await useDailyTokenStore.getState().refreshToday()
    for (let i = 1; i <= 6; i++) {
      useDailyTokenStore.getState().applyDelta({
        date,
        seq: i,
        record_id: `r-${i}`,
        input_tokens: 101 - i,
        output_tokens: 0,
        cache_read: 0,
        cache_create: 0,
        total_tokens: 101 - i,
        session_id: 'council-6p',
        agent_id: `p${i}`,
        model: `m${i}`,
      })
    }
    useDailyTokenStore.getState().applyDelta({
      date,
      seq: 7,
      record_id: 'r-7',
      input_tokens: 60,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 60,
      session_id: 'council-6p',
      agent_id: 'p6',
      model: 'm6',
    })
    const finalSnap = useDailyTokenStore.getState().today!
    expect(finalSnap.total_tokens).toBe(645)
    expect(finalSnap.call_count).toBe(7)
    expect(finalSnap.active_sessions).toBe(1)
    expect(finalSnap.top_agents[0]).toMatchObject({ agent_id: 'p6', total_tokens: 155 })
    expect(finalSnap.top_models[0]).toMatchObject({ model: 'm6', total_tokens: 155 })
  })

  it('guards against same-day empty zero snapshots, coalesces reconnect refresh, and prevents midnight rewind', async () => {
    const day = '2026-12-27'
    const nextDay = '2026-12-28'
    const mkSnap = (
      date: string,
      ledger_seq: number,
      total: number,
      calls = ledger_seq,
      ids: string[] = calls > 0 ? ['A'] : [],
    ): tokenApi.TodayTokenUsageSummary => ({
      date,
      ledger_seq,
      call_count: calls,
      input_tokens: total,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: total,
      hit_ratio: 0,
      estimated_savings_tokens: 0,
      active_sessions: ids.length,
      active_session_ids: ids,
      top_models: [],
      top_agents: [],
      updated_at: 1_798_300_000,
    })

    const spy = vi.spyOn(tokenApi, 'fetchTodayTokenUsage')

    // 1) 同日瞬态空快照（ledger_seq=0, total=0）绝不抹除已确认的 120 用量
    spy.mockResolvedValueOnce(mkSnap(day, 2, 120))
    await useDailyTokenStore.getState().refreshToday()
    spy.mockResolvedValueOnce(mkSnap(day, 0, 0, 0, []))
    await useDailyTokenStore.getState().refreshToday()
    expect(useDailyTokenStore.getState().today?.total_tokens).toBe(120)

    // 2) 在途旧刷新期间收到再次刷新请求（如重连 hello），完成后自动排队执行一次权威校准
    let resolveInflight!: (v: tokenApi.TodayTokenUsageSummary) => void
    spy.mockReturnValueOnce(
      new Promise<tokenApi.TodayTokenUsageSummary>((resolve) => {
        resolveInflight = resolve
      }),
    )
    const first = useDailyTokenStore.getState().refreshToday()
    spy.mockResolvedValueOnce(mkSnap(day, 3, 180))
    void useDailyTokenStore.getState().refreshToday()
    resolveInflight(mkSnap(day, 2, 120))
    await first
    await vi.waitFor(() => {
      expect(useDailyTokenStore.getState().today?.total_tokens).toBe(180)
    })

    // 3) 跨午夜竞态：旧日在途刷新返回前收到新日增量，绝不回退到昨日，且自动切换到新日权威值
    let resolveOldDay!: (v: tokenApi.TodayTokenUsageSummary) => void
    spy.mockReturnValueOnce(
      new Promise<tokenApi.TodayTokenUsageSummary>((resolve) => {
        resolveOldDay = resolve
      }),
    )
    const oldRefresh = useDailyTokenStore.getState().refreshToday()
    spy.mockResolvedValueOnce(mkSnap(nextDay, 4, 25, 1))
    useDailyTokenStore.getState().applyDelta({
      date: nextDay,
      seq: 4,
      record_id: 'rec-4',
      input_tokens: 25,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 25,
      session_id: 'A',
      agent_id: 'p1',
      model: 'm1',
    })
    resolveOldDay(mkSnap(day, 3, 180))
    await oldRefresh
    await vi.waitFor(() => {
      expect(useDailyTokenStore.getState().today?.date).toBe(nextDay)
      expect(useDailyTokenStore.getState().today?.total_tokens).toBe(25)
    })

    // 4) 已进入新日后，迟到的昨日增量被忽略
    useDailyTokenStore.getState().applyDelta({
      date: day,
      seq: 5,
      record_id: 'rec-late',
      input_tokens: 99,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 99,
      session_id: 'A',
      agent_id: 'p1',
      model: 'm1',
    })
    expect(useDailyTokenStore.getState().today?.date).toBe(nextDay)
    expect(useDailyTokenStore.getState().today?.total_tokens).toBe(25)
  })

  it('formats 3-significant-digit boundaries without 1000K/10.00M/100.0M/1000.0M overflow', () => {
    expect(tokenApi.formatTokenCount(0)).toBe('0')
    expect(tokenApi.formatTokenCount(999)).toBe('999')
    expect(tokenApi.formatTokenCount(999_000)).toBe('999K')
    expect(tokenApi.formatTokenCount(999_500)).toBe('1.00M')
    expect(tokenApi.formatTokenCount(1_000_000)).toBe('1.00M')
    expect(tokenApi.formatTokenCount(7_924_503)).toBe('7.92M')
    expect(tokenApi.formatTokenCount(9_999_999)).toBe('10.0M')
    expect(tokenApi.formatTokenCount(10_000_000)).toBe('10.0M')
    expect(tokenApi.formatTokenCount(99_950_000)).toBe('100M')
    expect(tokenApi.formatTokenCount(100_000_000)).toBe('100M')
    expect(tokenApi.formatTokenCount(999_500_000)).toBe('1.00B')
    expect(tokenApi.formatTokenCount(999_999_999)).toBe('1.00B')
    expect(tokenApi.formatTokenCount(1_000_000_000)).toBe('1.00B')
  })

  it('merges 190ms burst deltas (+17.3K -> +43.1K ×2), shatters right-to-left, and rolls 7.99M -> 8.03M strictly forward on impact', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(tokenApi, 'fetchTodayTokenUsage').mockResolvedValue({
        date: '2026-12-27',
        ledger_seq: 1,
        call_count: 10,
        input_tokens: 7_990_000,
        output_tokens: 0,
        cache_read: 0,
        cache_create: 0,
        total_tokens: 7_990_000,
        hit_ratio: 0,
        estimated_savings_tokens: 0,
        active_sessions: 1,
        active_session_ids: ['s1'],
        top_models: [],
        top_agents: [],
        updated_at: 1_798_300_000,
      })

      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)

      await act(async () => {
        root!.render(<DailyTokenBadge backendOnline />)
        await Promise.resolve()
      })
      // 推进一帧 RAF 让 rollReady 开启
      await act(async () => {
        vi.advanceTimersByTime(32)
      })

      const trigger = container.querySelector('.daily-token-pill') as HTMLButtonElement
      const initialStrips = trigger.querySelectorAll('.daily-token-roll__strip')
      expect(initialStrips.length).toBe(3)
      // 7.99M 初始停在 pos 7 / 9 / 9 → -35% / -45% / -45%
      expect((initialStrips[0] as HTMLElement).style.transform).toBe('translate3d(0, -35%, 0)')
      expect((initialStrips[1] as HTMLElement).style.transform).toBe('translate3d(0, -45%, 0)')
      expect((initialStrips[2] as HTMLElement).style.transform).toBe('translate3d(0, -45%, 0)')

      // 第 1 笔 +17,269（T1 轻燃）：左侧无框字浮现蓄能，表盘暂保 7.99M 等待金尘汇入，底层即时入账
      await act(async () => {
        useDailyTokenStore.getState().applyDelta({
          date: '2026-12-27',
          seq: 2,
          record_id: 'r-15',
          input_tokens: 17_269,
          output_tokens: 0,
          cache_read: 0,
          cache_create: 0,
          total_tokens: 17_269,
          model: 'm1',
          agent_id: 'p1',
          session_id: 's1',
        })
      })
      const float1 = container.querySelector('.daily-token-delta-float')
      expect(float1?.textContent).toBe('+17.3K')
      expect(float1?.getAttribute('data-tier')).toBe('1')

      // 190ms 后第 2 笔 +25,810（350ms 合并窗口内）：同节点原地升级为 +43.1K ×2（T2 炽金），主胶囊预热
      await act(async () => {
        vi.advanceTimersByTime(190)
        useDailyTokenStore.getState().applyDelta({
          date: '2026-12-27',
          seq: 3,
          record_id: 'r-16',
          input_tokens: 25_810,
          output_tokens: 0,
          cache_read: 0,
          cache_create: 0,
          total_tokens: 25_810,
          model: 'm2',
          agent_id: 'p2',
          session_id: 's1',
        })
      })
      const float2 = container.querySelector('.daily-token-delta-float')
      expect(float2).toBe(float1) // 同一 DOM 节点原地更新，未重播淡入动画
      expect(float2?.textContent).toBe('+43.1K×2')
      expect(float2?.getAttribute('data-tier')).toBe('2')
      expect(float2?.querySelector('.daily-token-delta-combo')?.textContent).toBe('×2')
      expect(trigger.classList.contains('is-charging')).toBe(true)
      // 底层 store 两笔均即时独立入账
      expect(useDailyTokenStore.getState().today?.call_count).toBe(12)
      expect(useDailyTokenStore.getState().today?.total_tokens).toBe(7_990_000 + 17_269 + 25_810)

      // 合并后停留 500ms 进入从右向左逐字碎裂打散态
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      const shatteringFloat = container.querySelector('.daily-token-delta-float')
      expect(shatteringFloat?.classList.contains('is-exiting')).toBe(true)
      const chars = Array.from(shatteringFloat!.querySelectorAll<HTMLElement>('.daily-token-delta-char'))
      expect(chars.length).toBe(7) // + 4 3 . 1 K ×2
      expect(chars.every((c) => c.classList.contains('is-shattering'))).toBe(true)
      // 右端字符先碎（0ms），左端 '+' 最晚碎
      expect(chars[chars.length - 1].style.animationDelay).toBe('0ms')
      expect(Number.parseInt(chars[0].style.animationDelay, 10)).toBeGreaterThan(0)

      // 推进 260ms 至前锋金尘撞击焰心：流金描边点亮 + 滚轮从 7.99M → 8.03M 严格顺向进位（9→10，绝不倒滚）
      await act(async () => {
        vi.advanceTimersByTime(260)
      })
      expect(trigger.classList.contains('is-pulsing')).toBe(true)
      expect(trigger.classList.contains('tier-2')).toBe(true)
      expect(container.querySelector('.daily-token-pill__rim.tier-2')).not.toBeNull()
      const stripsAfterImpact = trigger.querySelectorAll('.daily-token-roll__strip')
      expect((stripsAfterImpact[0] as HTMLElement).style.transform).toBe('translate3d(0, -40%, 0)')
      expect((stripsAfterImpact[1] as HTMLElement).style.transform).toBe('translate3d(0, -50%, 0)')
      expect((stripsAfterImpact[2] as HTMLElement).style.transform).toBe('translate3d(0, -65%, 0)')

      // 碎裂收尾后悬浮增量卸载干净
      await act(async () => {
        vi.advanceTimersByTime(300)
      })
      expect(container.querySelector('.daily-token-delta-float')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('escalates to T3 furnace on >=100K delta, settles mid-shatter waves cleanly, and updates at 0ms under prefers-reduced-motion', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(tokenApi, 'fetchTodayTokenUsage').mockResolvedValue({
        date: '2026-12-27',
        ledger_seq: 1,
        call_count: 5,
        input_tokens: 9_470_000,
        output_tokens: 0,
        cache_read: 0,
        cache_create: 0,
        total_tokens: 9_470_000,
        hit_ratio: 0,
        estimated_savings_tokens: 0,
        active_sessions: 1,
        active_session_ids: ['s1'],
        top_models: [],
        top_agents: [],
        updated_at: 1_798_300_000,
      })

      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      await act(async () => {
        root!.render(<DailyTokenBadge backendOnline />)
        await Promise.resolve()
      })
      await act(async () => {
        vi.advanceTimersByTime(32)
      })

      const trigger = container.querySelector('.daily-token-pill') as HTMLButtonElement

      // 1) 单笔 +115K 直接触发 T3 熔炉档
      await act(async () => {
        useDailyTokenStore.getState().applyDelta({
          date: '2026-12-27',
          seq: 2,
          record_id: 'r-t3',
          input_tokens: 115_000,
          output_tokens: 0,
          cache_read: 0,
          cache_create: 0,
          total_tokens: 115_000,
          model: 'm1',
          agent_id: 'p1',
          session_id: 's1',
        })
      })
      expect(container.querySelector('.daily-token-delta-float')?.getAttribute('data-tier')).toBe('3')
      expect(trigger.classList.contains('is-charging')).toBe(true)

      // 进入碎裂态但尚未撞击时又来新一笔 +20K：上一笔基线 9.59M 立即结算到表盘，新一笔独立蓄能不丢账
      await act(async () => {
        vi.advanceTimersByTime(680)
      })
      expect(container.querySelector('.daily-token-delta-float')?.classList.contains('is-exiting')).toBe(true)
      await act(async () => {
        vi.advanceTimersByTime(80)
        useDailyTokenStore.getState().applyDelta({
          date: '2026-12-27',
          seq: 3,
          record_id: 'r-next',
          input_tokens: 20_000,
          output_tokens: 0,
          cache_read: 0,
          cache_create: 0,
          total_tokens: 20_000,
          model: 'm1',
          agent_id: 'p1',
          session_id: 's1',
        })
      })
      expect(trigger.textContent).toContain('9.59M')
      expect(container.querySelector('.daily-token-delta-float')?.textContent).toBe('+20.0K')

      // 等新笔撞击完成后落定到 9.61M
      await act(async () => {
        vi.advanceTimersByTime(680 + 260)
      })
      expect(trigger.textContent).toContain('9.61M')

      // 2) prefers-reduced-motion: reduce 模式下 0ms 即时刷新表盘读数
      const origMatchMedia = window.matchMedia
      window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia
      try {
        await act(async () => {
          useDailyTokenStore.getState().applyDelta({
            date: '2026-12-27',
            seq: 4,
            record_id: 'r-rm',
            input_tokens: 100_000,
            output_tokens: 0,
            cache_read: 0,
            cache_create: 0,
            total_tokens: 100_000,
            model: 'm1',
            agent_id: 'p1',
            session_id: 's1',
          })
        })
        expect(trigger.textContent).toContain('9.71M')
      } finally {
        window.matchMedia = origMatchMedia
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('displays all models and all 6 players in the popover distribution instead of silently truncating to 3', async () => {
    const mkBucket = (total: number) => ({
      call_count: 10,
      input_tokens: total,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: total,
      hit_ratio: 0,
      estimated_savings_tokens: 0,
    })

    vi.spyOn(tokenApi, 'fetchTodayTokenUsage').mockResolvedValue({
      date: '2026-12-27',
      ledger_seq: 10,
      call_count: 60,
      input_tokens: 1_200_000,
      output_tokens: 0,
      cache_read: 0,
      cache_create: 0,
      total_tokens: 1_200_000,
      hit_ratio: 0,
      estimated_savings_tokens: 0,
      active_sessions: 1,
      active_session_ids: ['council-1'],
      top_models: [
        { model: 'gpt-6.3-astra', ...mkBucket(600_000) },
        { model: 'hy4flash-free', ...mkBucket(250_000) },
        { model: 'sn-sensenova-6-9-flash', ...mkBucket(200_000) },
        { model: 'swe-2-flash-medium', ...mkBucket(150_000) },
      ],
      top_agents: [
        { agent_id: 'a1', ...mkBucket(400_000) },
        { agent_id: 'a2', ...mkBucket(250_000) },
        { agent_id: 'a3', ...mkBucket(200_000) },
        { agent_id: 'a4', ...mkBucket(150_000) },
        { agent_id: 'a5', ...mkBucket(120_000) },
        { agent_id: 'a6', ...mkBucket(80_000) },
      ],
      updated_at: 1_798_300_000,
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(
        <DailyTokenBadge
          agents={[
            { id: 'a1', name: '如烟大帝', description: '', avatar: '', createdAt: '', order: 0 },
            { id: 'a2', name: '克劳德', description: '', avatar: '', createdAt: '', order: 1 },
            { id: 'a3', name: '风浪', description: '', avatar: '', createdAt: '', order: 2 },
            { id: 'a4', name: '韩清雪', description: '', avatar: '', createdAt: '', order: 3 },
            { id: 'a5', name: '顾温书', description: '', avatar: '', createdAt: '', order: 4 },
            { id: 'a6', name: '沈微澜', description: '', avatar: '', createdAt: '', order: 5 },
          ]}
          backendOnline
        />,
      )
      await Promise.resolve()
    })

    const trigger = container.querySelector('.daily-token-pill') as HTMLButtonElement
    await act(async () => {
      trigger.click()
    })
    // 按模型：全部 4 个模型均显示
    expect(container.querySelectorAll('.daily-token-pop__rank-row').length).toBe(4)
    expect(container.textContent).toContain('swe-2-flash-medium')

    // 切换到按角色：全部 6 个角色均显示
    const agentTab = Array.from(container.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes('按角色'),
    ) as HTMLButtonElement
    await act(async () => {
      agentTab.click()
    })
    expect(container.querySelectorAll('.daily-token-pop__rank-row').length).toBe(6)
    expect(container.textContent).toContain('韩清雪')
    expect(container.textContent).toContain('顾温书')
    expect(container.textContent).toContain('沈微澜')
  })

  it('opens only on click (never hover), has no close X, and dismisses cleanly on outside click, Escape, or re-clicking the pill', async () => {
    vi.spyOn(tokenApi, 'fetchTodayTokenUsage').mockResolvedValue({
      date: '2026-12-27',
      ledger_seq: 1,
      call_count: 156,
      input_tokens: 2_950_000,
      output_tokens: 132_000,
      cache_read: 9_120_091,
      cache_create: 0,
      total_tokens: 12_202_091,
      hit_ratio: 9_120_091 / 12_070_091,
      estimated_savings_tokens: 8_200_000,
      active_sessions: 3,
      active_session_ids: ['s1', 's2', 's3'],
      top_models: [],
      top_agents: [],
      updated_at: 1_798_300_000,
    })

    const outside = document.createElement('div')
    outside.addEventListener('mousedown', (e) => e.stopPropagation())
    document.body.appendChild(outside)

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(<DailyTokenBadge backendOnline />)
      await Promise.resolve()
    })

    const trigger = container.querySelector('.daily-token-pill') as HTMLButtonElement
    // 1) 悬停不展开
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
      trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(container.querySelector('.daily-token-popover')).toBeNull()

    // 2) 点击展开，且右上角无 × 关闭按钮，零值单元标记为 .is-zero
    await act(async () => {
      trigger.click()
    })
    const pop = container.querySelector('.daily-token-popover')
    expect(pop).not.toBeNull()
    expect(container.querySelector('[aria-label="收起浮层"]')).toBeNull()
    expect(container.querySelectorAll('.daily-token-pop__cell.is-zero').length).toBe(1)

    // 3) 点击浮层内部不关闭
    await act(async () => {
      pop!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(container.querySelector('.daily-token-popover')).not.toBeNull()

    // 4) 点击外部（即使目标节点调用 stopPropagation）捕获阶段也能立刻收起
    await act(async () => {
      outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(container.querySelector('.daily-token-popover')).toBeNull()

    // 5) 再次点击打开，再点胶囊立刻关闭（不需移开鼠标）
    await act(async () => {
      trigger.click()
    })
    expect(container.querySelector('.daily-token-popover')).not.toBeNull()
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      trigger.click()
    })
    expect(container.querySelector('.daily-token-popover')).toBeNull()

    // 6) Escape 收起
    await act(async () => {
      trigger.click()
    })
    expect(container.querySelector('.daily-token-popover')).not.toBeNull()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(container.querySelector('.daily-token-popover')).toBeNull()

    outside.remove()
  })

  it('renders 20px character avatars in 按角色 tab, avoids duplicate hit rate in hero meta, and fits 7 full rows cleanly', async () => {
    const mkBucket = (tokens: number) => ({
      call_count: 10,
      input_tokens: Math.floor(tokens * 0.2),
      output_tokens: Math.floor(tokens * 0.1),
      cache_read: Math.floor(tokens * 0.7),
      cache_create: 0,
      total_tokens: tokens,
      hit_ratio: 0.78,
      estimated_savings_tokens: 0,
    })

    const agents = [
      { id: 'a1', name: '如烟大帝', description: '', avatar: '', avatar_url: 'data:image/png;base64,AAAA', createdAt: '', order: 0 },
      { id: 'a2', name: 'enzjjq', description: '', avatar: 'acp:antigravity', runtime: { type: 'acp' as const, engine: 'antigravity' }, createdAt: '', order: 1 },
      { id: 'a3', name: '克劳德', description: '', avatar: '', createdAt: '', order: 2 },
      { id: 'a4', name: '风浪', description: '', avatar: '', createdAt: '', order: 3 },
      { id: 'a5', name: '韩清雪', description: '', avatar: '', createdAt: '', order: 4 },
      { id: 'a6', name: '沈微澜', description: '', avatar: '', createdAt: '', order: 5 },
      { id: 'a7', name: '顾温书', description: '', avatar: '', createdAt: '', order: 6 },
    ]

    vi.spyOn(tokenApi, 'fetchTodayTokenUsage').mockResolvedValue({
      date: '2026-12-27',
      ledger_seq: 85,
      call_count: 160,
      input_tokens: 3_100_000,
      output_tokens: 136_000,
      cache_read: 9_590_000,
      cache_create: 0,
      total_tokens: 12_826_000,
      hit_ratio: 0.74,
      estimated_savings_tokens: 8_500_000,
      active_sessions: 4,
      active_session_ids: ['s1', 's2', 's3', 's4'],
      top_models: [
        { model: 'gpt-6.3-astra', ...mkBucket(11_400_000) },
        { model: 'gemini-helium', ...mkBucket(455_225) },
      ],
      top_agents: [
        { agent_id: 'a1', ...mkBucket(11_700_000) },
        { agent_id: 'a2', ...mkBucket(455_225) },
        { agent_id: 'a3', ...mkBucket(281_000) },
        { agent_id: 'a4', ...mkBucket(239_000) },
        { agent_id: 'a5', ...mkBucket(180_000) },
        { agent_id: 'a6', ...mkBucket(173_554) },
        { agent_id: 'a7', ...mkBucket(135_970) },
      ],
      updated_at: 1_798_300_000,
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(<DailyTokenBadge agents={agents} backendOnline />)
      await Promise.resolve()
    })

    await act(async () => {
      ;(container!.querySelector('.daily-token-pill') as HTMLButtonElement).click()
    })

    // 1) 顶部副行不再重复命中率，保留绿色胶囊里的 74%
    const heroMeta = container.querySelector('.daily-token-pop__hero-meta')
    expect(heroMeta?.textContent).toContain('160 次调用')
    expect(heroMeta?.textContent).toContain('4 个会话')
    expect(heroMeta?.textContent).not.toContain('命中率')
    expect(container.querySelector('.daily-token-pop__hit-badge')?.textContent).toBe('74%')

    // 2) 底部入口文案清晰表达完整运行观测
    const cta = container.querySelector('.daily-token-pop__cta')
    expect(cta?.textContent).toContain('查看每日趋势与完整运行观测')

    // 3) 按模型默认等宽风格、不带角色头像
    expect(container.querySelectorAll('.daily-token-pop__rank-avatar').length).toBe(0)

    // 4) 切换到按角色：7 行全部渲染且全部带 20px 角色头像（肖像图 / ACP 品牌图标 / 首字兜底），整行容量至少 230px
    const agentTab = Array.from(container.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes('按角色'),
    ) as HTMLButtonElement
    await act(async () => {
      agentTab.click()
    })

    const rankEl = container.querySelector('.daily-token-pop__rank') as HTMLElement
    expect(rankEl.style.maxHeight).toBe('230px')
    expect(container.querySelectorAll('.daily-token-pop__rank-row.is-agent').length).toBe(7)
    expect(container.querySelectorAll('.daily-token-pop__rank-avatar').length).toBe(7)
    expect(container.querySelectorAll('.daily-token-pop__rank-avatar-img').length).toBe(2)
    expect(container.querySelector('.daily-token-pop__rank-avatar-img.is-acp-brand')).not.toBeNull()
    expect(container.querySelectorAll('.daily-token-pop__rank-avatar-fallback').length).toBe(5)
  })
})

/**
 * useGlobalEventStream — 跨 session 全局事件 SSE 订阅
 *
 * 后端 /events/global 端点（main.py）走 v2 EventBus fan-out，白名单仅
 * 推 cron_fired 等"用户跨 session 关心"的事件类型。本 hook 把它们映射
 * 成 ToastSystem 的 toast。
 *
 * 设计稿：docs/cron_toast_design.md
 *
 * 注意事项：
 * - 多 tab 同开会同时收到事件；按 event_id dedup（容量 100 自动 GC 一半）
 * - EventSource 浏览器原生自动重连，不用手动处理 onerror
 * - hello / heartbeat 系统消息直接吃掉不弹 toast
 * - 后端推帧带 `event: xxx` 字段时浏览器只走 addEventListener，**不走
 *   onmessage**——必须按事件名分别订阅（详见 MEMORY
 *   feedback_eventsource_addeventlistener）
 */

import { useEffect, useRef } from 'react'
import { API_BASE, appendAuthToken } from '../api/base'
import type { Agent } from '../api/chat'
import { t } from '../i18n'
import { useToast } from './ToastSystem'
import {
  normalizeTasksPayload,
  notifyTasksChanged,
  useTasksStore,
} from '../stores/tasksStore'
import { useDailyTokenStore } from '../stores/dailyTokenStore'
import { subscribeEventChannel } from '../lib/eventSocket'

interface GlobalEvent {
  event_id: string | number
  type: string
  trace_id?: string
  session_id?: string
  agent_id?: string
  payload?: Record<string, any>
  ts?: number
}

const SEEN_CAP = 100

const CRON_DAY_KEYS = [
  'chatx.cron.day0',
  'chatx.cron.day1',
  'chatx.cron.day2',
  'chatx.cron.day3',
  'chatx.cron.day4',
  'chatx.cron.day5',
  'chatx.cron.day6',
] as const

/** cron 表达式 → 自然语言（覆盖常用模式，不识别的 fallback 原表达式）。 */
function cronToNatural(expr: string): string {
  if (!expr) return ''
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return expr
  const [m, h, dom, mon, dow] = parts
  const isNum = (s: string) => /^\d+$/.test(s)
  const fmt = (hh: string, mm: string) => `${hh.padStart(2, '0')}:${mm.padStart(2, '0')}`

  // 每分钟
  if (m === '*' && h === '*' && dom === '*' && mon === '*' && dow === '*') return t('chatx.cron.everyMinute')
  // 每 N 分钟
  const stepMatch = m.match(/^\*\/(\d+)$/)
  if (stepMatch && h === '*' && dom === '*' && mon === '*' && dow === '*') {
    return t('chatx.cron.everyNMinutes', { n: stepMatch[1] })
  }
  // 每小时 N 分
  if (isNum(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') {
    return t('chatx.cron.hourlyAt', { m })
  }

  // 工作日某时刻
  if (isNum(m) && isNum(h) && dom === '*' && mon === '*' && dow === '1-5') {
    return t('chatx.cron.weekdaysAt', { time: fmt(h, m) })
  }
  // 每周 N 某时刻
  if (isNum(m) && isNum(h) && dom === '*' && mon === '*' && isNum(dow)) {
    const day = t(CRON_DAY_KEYS[parseInt(dow, 10) % 7])
    return t('chatx.cron.weeklyAt', { day, time: fmt(h, m) })
  }
  // 每月 D 号某时刻
  if (isNum(m) && isNum(h) && isNum(dom) && mon === '*' && dow === '*') {
    return t('chatx.cron.monthlyAt', { dom, time: fmt(h, m) })
  }
  // 每天某时刻
  if (isNum(m) && isNum(h) && dom === '*' && mon === '*' && dow === '*') {
    return t('chatx.cron.dailyAt', { time: fmt(h, m) })
  }
  // 一次性具体日期：N N D M *
  if (isNum(m) && isNum(h) && isNum(dom) && isNum(mon) && dow === '*') return `${mon}/${dom} ${fmt(h, m)}`

  return expr
}

export function useGlobalEventStream(agents: Agent[] = []) {
  const { addToast } = useToast()
  const seenIds = useRef<Set<string>>(new Set())
  const agentsRef = useRef(agents)
  agentsRef.current = agents  // 保持最新引用，handler 闭包内拿得到当前值

  useEffect(() => {
    const handle = (rawEvent: Record<string, unknown>) => {
      const event = rawEvent as unknown as GlobalEvent
      if (event?.type === 'hello') {
        // 全局事件通道建连/重连后主动拉取权威快照：
        // - 首次加载失败（hydrated=false）时借重连自动恢复；
        // - 已水合后借 ledger_seq 水位补齐断线期间遗漏的 Token 增量；
        // - 若有断线前的在途刷新，store 会合并排队一次后续校准。
        void useDailyTokenStore.getState().refreshToday()
        return
      }
      // heartbeat / 缺 id 的事件不弹 toast
      if (!event || !event.event_id) return
      const idStr = String(event.event_id)
      if (seenIds.current.has(idStr)) return
      seenIds.current.add(idStr)
      // 容量上限：过半就把前一半扔掉，保留较新的
      if (seenIds.current.size > SEEN_CAP) {
        const arr = Array.from(seenIds.current)
        seenIds.current = new Set(arr.slice(Math.floor(arr.length / 2)))
      }

      // tasks_changed：仅通知 InlineTasksPanel 更新，不弹 toast。
      // 优先直接消费后端随事件推送的会话权威快照 payload.tasks（零额外 HTTP 往返，
      // 短连接抖动时也不丢步）；缺快照或全局 broadcast（session_id 为空）时回退 refetch。
      if (event.type === 'tasks_changed') {
        const sid = event.session_id ?? ''
        const inlineTasks = sid ? normalizeTasksPayload(event.payload?.tasks, sid) : null
        if (sid && inlineTasks !== null) {
          useTasksStore.getState().setTasks(sid, inlineTasks)
        } else {
          notifyTasksChanged(sid)
        }
        return
      }

      if (event.type === 'daily_token_usage_updated') {
        const p = event.payload ?? {}
        useDailyTokenStore.getState().applyDelta({
          date: typeof p.date === 'string' ? p.date : '',
          seq: typeof p.seq === 'number' && Number.isFinite(p.seq) ? p.seq : undefined,
          record_id: typeof p.record_id === 'string' ? p.record_id : undefined,
          input_tokens: Number(p.input_tokens) || 0,
          output_tokens: Number(p.output_tokens) || 0,
          cache_read: Number(p.cache_read) || 0,
          cache_create: Number(p.cache_create) || 0,
          total_tokens: Number(p.total_tokens) || 0,
          model: typeof p.model === 'string' ? p.model : undefined,
          agent_id: typeof p.agent_id === 'string' ? p.agent_id : event.agent_id,
          session_id: typeof p.session_id === 'string' ? p.session_id : event.session_id,
          interrupted: Boolean(p.interrupted),
        })
        return
      }

      if (event.type === 'cron_completed' || event.type === 'cron_failed') {
        const p = event.payload ?? {}
        const desc = p.description ?? t('chatx.cron.defaultTask')
        const ok = event.type === 'cron_completed'
        addToast({
          type: 'info',
          title: ok
            ? t('chatx.cron.completedTitle', { desc })
            : t('chatx.cron.failedTitle', { desc }),
          desc: ok
            ? t('chatx.cron.completedDesc')
            : String(p.error || t('chatx.cron.failedDescFallback')),
          icon: ok ? '✓' : '!',
          urgency: ok ? 'low' : 'high',
          color: ok ? '#22c55e' : '#ef4444',
          duration: ok ? 6000 : 10000,
        })
        return
      }

      if (event.type === 'cron_fired') {
        const p = event.payload ?? {}
        const desc = p.description ?? t('chatx.cron.defaultTask')
        const cron = p.cron ?? ''
        const isOnce = p.mode === 'once'
        const nextFireAt: string | null = p.next_fire_at ?? null
        const agentId = event.agent_id ?? ''

        // 把 agent_id 翻译成角色名 + 头像（拿不到时退回 id 字符串显示）
        // 头像优先级跟 Sidebar.getAvatarSrc 一致：
        //   avatar_url（拼 API_BASE） > avatar 是 data:/http 直接用 > emoji fallback
        const agentEntry = agentsRef.current.find(a => a.id === agentId)
        const agentName = agentEntry?.name || agentId || t('chatx.cron.currentAgentFallback')
        let avatarUrl: string | undefined
        let avatarEmoji: string | undefined
        if (agentEntry) {
          if (agentEntry.avatar_url) {
            avatarUrl = /^(?:data:|https?:|blob:)/i.test(agentEntry.avatar_url)
              ? agentEntry.avatar_url
              : appendAuthToken(`${API_BASE}${agentEntry.avatar_url}`)
          } else if (agentEntry.avatar && (agentEntry.avatar.startsWith('data:') || agentEntry.avatar.startsWith('http'))) {
            avatarUrl = agentEntry.avatar
          } else if (agentEntry.avatar) {
            avatarEmoji = agentEntry.avatar
          }
        }

        // 下次时间格式化：今天 / 明天 / 月-日 hh:mm
        const formatNext = (iso: string | null): string => {
          if (!iso) return '—'
          const d = new Date(iso)
          if (isNaN(d.getTime())) return iso
          const now = new Date()
          const hh = d.getHours().toString().padStart(2, '0')
          const mm = d.getMinutes().toString().padStart(2, '0')
          const hm = `${hh}:${mm}`
          if (d.toDateString() === now.toDateString()) return t('chatx.cron.todayAt', { time: hm })
          const tmr = new Date(now); tmr.setDate(tmr.getDate() + 1)
          if (d.toDateString() === tmr.toDateString()) return t('chatx.cron.tomorrowAt', { time: hm })
          return `${d.getMonth() + 1}/${d.getDate()} ${hm}`
        }
        const nextText = isOnce
          ? t('chatx.cron.onceDoneCleanable')
          : nextFireAt ? t('chatx.cron.nextRun', { time: formatNext(nextFireAt) }) : ''

        addToast({
          type: 'cron',
          title: desc,
          desc: '',  // cron type 走 cronDetails，desc 不显示
          icon: '⏰',
          urgency: 'medium',
          color: '#60a5fa',
          duration: 10000,  // 用户偏好：cron toast 停 10s 充分看清
          cronDetails: {
            agent_name: agentName,
            agent_avatar_url: avatarUrl,
            agent_avatar_emoji: avatarEmoji,
            cron,
            cron_natural: cronToNatural(cron),
            mode_label: isOnce ? t('chatx.cron.modeOnce') : t('chatx.cron.modeRecurring'),
            once_completed: isOnce,
            next_text: nextText,
          },
        })
      }
    }

    return subscribeEventChannel('global', handle, {
      sseFallbackUrl: () => `${API_BASE}/events/global`,
      sseEventTypes: ['hello', 'cron_fired', 'cron_completed', 'cron_failed', 'tasks_changed', 'daily_token_usage_updated'],
    })
  }, [addToast])
}

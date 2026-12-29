import { useEffect, useRef, useState } from 'react'
import { Clock, RefreshCw, Trash2, X, Play, Pause, Sparkles, Check } from 'lucide-react'
import './CronJobsPanel.css'
import { API_BASE } from '../api/base'
import { startPolling } from '../lib/pollingLoop'
import { subscribeEventChannel } from '../lib/eventSocket'
import { useConfirmDialog } from './ConfirmDialog'

/**
 * 定时任务面板（仅 list / 暂停-恢复 / 删除；创建仍走对话）
 *
 * 数据流：
 *   - 打开时 GET /cron/jobs?agent_id=X 全量加载
 *   - 订阅 /events/global SSE，cron_fired 时按 job_id 增量刷
 *     fire_count / last_fired_at / next_fire_at（不重新整体拉取）
 *
 * 作用域：per-agent（cron 跨 session 共享）。
 */

interface CronJob {
  job_id: string
  agent_id: string
  cron: string
  description: string
  prompt: string
  mode: 'recurring' | 'once'
  enabled: boolean
  fire_count: number
  last_fired_at: number | null
  next_fire_at: string | null
  created_at: number
}

interface CronJobsPanelProps {
  agentId: string
  onClose: () => void
}

function formatRelative(ts: number | null): string {
  if (!ts) return '从未触发'
  const now = Date.now() / 1000
  const diff = now - ts
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  return new Date(ts * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

function formatNextFire(iso: string | null): string {
  if (!iso) return '—'
  // ISO "2026-05-01T09:03" → "5/1 09:03"
  const d = new Date(iso)
  if (isNaN(d.getTime())) return iso
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  if (sameDay) {
    return `今天 ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
  }
  const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1)
  if (d.toDateString() === tomorrow.toDateString()) {
    return `明天 ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
}

export default function CronJobsPanel({ agentId, onClose }: CronJobsPanelProps) {
  const [jobs, setJobs] = useState<CronJob[]>([])
  const [loading, setLoading] = useState(false)
  const [featureEnabled, setFeatureEnabled] = useState(true)
  // Tauri webview 不支持 window.confirm
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()
  const [highlight, setHighlight] = useState<string | null>(null)  // job_id 触发后短暂高亮
  const seenEventIds = useRef<Set<string>>(new Set())

  const fetchJobs = async () => {
    if (!agentId) return
    try {
      setLoading(true)
      const res = await fetch(`${API_BASE}/cron/jobs?agent_id=${encodeURIComponent(agentId)}`)
      const data = await res.json()
      if (data.ok) {
        // 最新创建的排最上面（用户最常关心刚建的那条）
        const sorted = [...(data.jobs || [])].sort((a: CronJob, b: CronJob) =>
          (b.created_at || 0) - (a.created_at || 0)
        )
        setJobs(sorted)
        setFeatureEnabled(data.feature_enabled !== false)
      }
    } catch (e) {
      console.error('[CronJobsPanel] fetch failed', e)
    } finally {
      setLoading(false)
    }
  }

  const toggleEnabled = async (job: CronJob) => {
    try {
      const res = await fetch(`${API_BASE}/cron/jobs/${encodeURIComponent(job.job_id)}/enabled`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !job.enabled, agent_id: agentId }),
      })
      if (res.ok) {
        setJobs(prev => prev.map(j => j.job_id === job.job_id ? { ...j, enabled: !job.enabled } : j))
      }
    } catch (e) {
      console.error('[CronJobsPanel] toggle failed', e)
    }
  }

  const deleteJob = async (job: CronJob) => {
    const ok = await askConfirm(
      '删除定时任务',
      `确认删除『${job.description}』？此操作不可撤销。`,
      'danger',
      '删除',
    )
    if (!ok) return
    try {
      const res = await fetch(
        `${API_BASE}/cron/jobs/${encodeURIComponent(job.job_id)}?agent_id=${encodeURIComponent(agentId)}`,
        { method: 'DELETE' }
      )
      if (res.ok) {
        setJobs(prev => prev.filter(j => j.job_id !== job.job_id))
      }
    } catch (e) {
      console.error('[CronJobsPanel] delete failed', e)
    }
  }

  // 打开 / agentId 变化时立刻拉一次；之后 30s 兜底轮询（cron_jobs_changed 事件
  // 通常会先到，轮询只是网络断连/事件丢的兜底）。
  useEffect(() => {
    return startPolling(fetchJobs, 30000)
  }, [agentId])

  // 复用共享 WebSocket 的 global 通道：cron_fired 局部更新；cron_jobs_changed 触发整列表 refetch
  useEffect(() => {
    const handle = (event: Record<string, unknown>) => {
      try {
        if (!event || !event.event_id) return
        if (event.agent_id && event.agent_id !== agentId) {
          return
        }

        const idStr = String(event.event_id)
        if (seenEventIds.current.has(idStr)) return
        seenEventIds.current.add(idStr)
        if (seenEventIds.current.size > 100) {
          const arr = Array.from(seenEventIds.current)
          seenEventIds.current = new Set(arr.slice(arr.length / 2))
        }

        if (event.type === 'cron_jobs_changed') {
          fetchJobs()
          return
        }

        if (event.type === 'cron_fired') {
          const p = (event.payload || {}) as Record<string, unknown>
          const fired_job_id = p.job_id as string | undefined
          if (!fired_job_id) return
          setJobs(prev => prev.map(j => j.job_id === fired_job_id ? {
            ...j,
            fire_count: typeof p.fire_count === 'number' ? p.fire_count : j.fire_count + 1,
            last_fired_at: typeof event.ts === 'number' ? event.ts : j.last_fired_at,
            next_fire_at: typeof p.next_fire_at === 'string' ? p.next_fire_at : j.next_fire_at,
            enabled: p.mode === 'once' ? false : j.enabled,
          } : j))
          setHighlight(fired_job_id)
          setTimeout(() => setHighlight(curr => curr === fired_job_id ? null : curr), 3500)
        }
      } catch (err) { console.warn('[CronJobsPanel] event parse failed', err) }
    }

    return subscribeEventChannel('global', handle, {
      sseFallbackUrl: () => `${API_BASE}/events/global`,
      sseEventTypes: ['cron_fired', 'cron_jobs_changed'],
    })
  }, [agentId])

  return (
    <div className="cron-panel">
      <div className="cron-panel-header">
        <div className="cron-panel-title">
          <Clock size={16} strokeWidth={1.5} />
          <span>定时任务</span>
          {jobs.length > 0 && <span className="cron-panel-count">{jobs.length}</span>}
        </div>
        <div className="cron-panel-actions">
          <button onClick={fetchJobs} disabled={loading} title="刷新" className="cron-btn-icon">
            <RefreshCw size={14} strokeWidth={1.5} className={loading ? 'spinning' : ''} />
          </button>
          <button onClick={onClose} title="关闭" className="cron-btn-icon cron-btn-close">
            <X size={14} strokeWidth={1.5} />
          </button>
        </div>
      </div>

      <div className="cron-panel-body">
        {!featureEnabled ? (
          <EmptyState
            title="功能未启用"
            hint="设置 FEATURE_CRON_TOOL=true 后重启后端。"
          />
        ) : jobs.length === 0 ? (
          <EmptyState
            title="还没有定时任务"
            hint={'跟当前角色说『每天早 9:03 提醒我喝水』即可建一条。\ncron 表达式让她翻译比手写顺手。'}
          />
        ) : (
          <div className="cron-list">
            {jobs.map(job => (
              <CronJobCard
                key={job.job_id}
                job={job}
                pulsing={highlight === job.job_id}
                onToggle={() => toggleEnabled(job)}
                onDelete={() => deleteJob(job)}
              />
            ))}
          </div>
        )}
      </div>

      {confirmDialog}
    </div>
  )
}

// ============================================================
// 子组件
// ============================================================

function EmptyState({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="cron-empty">
      <div className="cron-empty-icon">
        <Sparkles size={20} strokeWidth={1.4} />
      </div>
      <div className="cron-empty-title">{title}</div>
      <div className="cron-empty-hint">{hint}</div>
    </div>
  )
}

function CronJobCard({
  job,
  pulsing,
  onToggle,
  onDelete,
}: {
  job: CronJob
  pulsing: boolean
  onToggle: () => void
  onDelete: () => void
}) {
  const isOnce = job.mode === 'once'
  const isOnceCompleted = isOnce && !job.enabled && job.fire_count > 0
  const isPaused = !job.enabled && !isOnceCompleted  // 手动暂停（recurring）
  const cardClass = [
    'cron-card',
    `mode-${job.mode}`,
    isOnceCompleted && 'completed',
    isPaused && 'paused',
    pulsing && 'pulsing',
  ].filter(Boolean).join(' ')

  // 状态徽章 + "下次"显示文案分三态
  let tag: { cls: string; text: string }
  let nextText: string
  let nextCls: string
  if (isOnceCompleted) {
    tag = { cls: 'tag-completed', text: '已完成' }
    nextText = '一次性已完成'
    nextCls = 'completed'
  } else if (isPaused) {
    tag = { cls: 'tag-paused', text: '已暂停' }
    nextText = '已暂停'
    nextCls = 'paused'
  } else {
    tag = { cls: `tag-${job.mode}`, text: isOnce ? '一次性' : '周期' }
    nextText = formatNextFire(job.next_fire_at)
    nextCls = ''
  }

  return (
    <div className={cardClass}>
      {pulsing && <div className="cron-fired-badge">⚡ 刚刚触发</div>}
      <div className="cron-card-row1">
        <div className="cron-card-desc" title={job.description}>
          {isOnceCompleted && <Check size={13} strokeWidth={2.4} className="check-icon" />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{job.description}</span>
        </div>
        <span className={`cron-tag ${tag.cls}`}>
          <span className="dot" />{tag.text}
        </span>
        <div className="cron-card-actions">
          <button
            onClick={onToggle}
            title={job.enabled ? '暂停' : '恢复'}
            disabled={isOnceCompleted}
            className={`cron-card-btn ${job.enabled ? 'toggle-on' : ''}`}
          >
            {job.enabled ? <Pause size={12} /> : <Play size={12} />}
          </button>
          <button onClick={onDelete} title="删除" className="cron-card-btn delete">
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      <div className="cron-expr">{job.cron}</div>

      <div className="cron-stats">
        <span>触发 <b>{job.fire_count}</b> 次</span>
        <span>上次 <b>{formatRelative(job.last_fired_at)}</b></span>
        <span className={`next-fire ${nextCls}`}>下次 <b>{nextText}</b></span>
      </div>
    </div>
  )
}

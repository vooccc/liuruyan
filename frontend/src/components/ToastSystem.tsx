import { useState, useEffect, useCallback, useRef, createContext, useContext, type ReactNode } from 'react'
import { X } from 'lucide-react'
import './ToastSystem.css'
import { useI18n } from '../i18n'
import { openLocalFile, revealLocalFile } from '../lib/externalLinks'
import BackendModifiedToastContainer from './BackendModifiedToastContainer'

// ========================================================================
// Toast 通知系统 — 全局弹幕式提示
// ========================================================================

export interface ToastAction {
  label: string
  onClick: () => void
  primary?: boolean
}

interface ToastItem {
  id: string
  type: 'achievement' | 'affinity' | 'jealousy' | 'bond' | 'label' | 'info' | 'cron'
  title: string
  desc: string
  icon: string
  urgency: 'low' | 'medium' | 'high'
  color: string
  duration?: number  // ms，默认由 urgency 决定
  actions?: ToastAction[]
  // type='cron' 专属：结构化展示角色名 / cron 表达式 / 状态
  cronDetails?: {
    agent_name: string
    agent_avatar_url?: string  // 真头像图片（来自 avatar_url + API_BASE 拼接）
    agent_avatar_emoji?: string  // 兜底 emoji
    cron: string                // 原表达式（如 "0 9 * * *"）
    cron_natural?: string       // 自然语言版（如 "每天 09:00"）；显示用
    mode_label: string  // "一次性"/"周期"
    once_completed: boolean
    next_text: string
  }
}

// 全局通知上下文
interface ToastContextValue {
  addToast: (toast: Omit<ToastItem, 'id'>) => void
  removeToast: (id: string) => void
}

const ToastContext = createContext<ToastContextValue>({
  addToast: () => {},
  removeToast: () => {},
})

export function useToast() {
  return useContext(ToastContext)
}

// 通知类型 → 颜色/图标映射
const TOAST_STYLES: Record<string, { color: string; icon: string }> = {
  achievement: { color: '#fbbf24', icon: '🏆' },
  affinity:    { color: '#ec4899', icon: '💗' },
  jealousy:    { color: '#f97316', icon: '😤' },
  bond:        { color: '#a78bfa', icon: '🔗' },
  label:       { color: '#60a5fa', icon: '🔄' },
  info:        { color: '#94a3b8', icon: '💬' },
  cron:        { color: '#60a5fa', icon: '⏰' },
}

// 紧急度 → 持续时间
const URGENCY_DURATION: Record<string, number> = {
  low: 3000,
  medium: 4500,
  high: 6000,
}

// ---- 单条 Toast ----
function ToastCard({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: string) => void }) {
  const { t } = useI18n()
  const [exiting, setExiting] = useState(false)
  const [paused, setPaused] = useState(false)
  const [progress, setProgress] = useState(100)
  const remainingRef = useRef<number>(0)
  const lastTickRef = useRef<number>(0)

  const duration = toast.duration || URGENCY_DURATION[toast.urgency] || 4000

  useEffect(() => {
    remainingRef.current = duration
    setProgress(100)
  }, [duration, toast.id])

  useEffect(() => {
    if (paused || exiting) return undefined
    lastTickRef.current = Date.now()
    const interval = window.setInterval(() => {
      const now = Date.now()
      const delta = now - lastTickRef.current
      lastTickRef.current = now
      remainingRef.current = Math.max(0, remainingRef.current - delta)
      setProgress(duration > 0 ? (remainingRef.current / duration) * 100 : 0)
      if (remainingRef.current <= 0) {
        window.clearInterval(interval)
        setExiting(true)
        window.setTimeout(() => onDismiss(toast.id), 300)
      }
    }, 50)

    return () => {
      window.clearInterval(interval)
    }
  }, [duration, exiting, onDismiss, paused, toast.id])

  const handleDismiss = () => {
    setExiting(true)
    window.setTimeout(() => onDismiss(toast.id), 300)
  }

  const style = TOAST_STYLES[toast.type] || TOAST_STYLES.info

  const isCron = toast.type === 'cron' && toast.cronDetails

  // ============ Cron 专属高级版布局 ============
  if (isCron && toast.cronDetails) {
    const cd = toast.cronDetails
    return (
      <div
        className="toast-card-cron-v2"
        style={{
          '--toast-color': toast.color || style.color,
          animation: exiting
            ? 'toastOut 0.3s cubic-bezier(.16,1,.3,1) forwards'
            : 'toastIn 0.4s cubic-bezier(.16,1,.3,1)',
        } as React.CSSProperties}
      >
        <button className="toast-close-v2" onClick={handleDismiss} aria-label={t('chatx.toast.closeAria')}>
          <X size={13} />
        </button>

        <div className="toast-cron-v2-head">
          <div className="toast-cron-v2-avatar-wrap">
            {cd.agent_avatar_url ? (
              <img
                src={cd.agent_avatar_url}
                alt=""
                className="toast-cron-v2-avatar"
                onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none' }}
              />
            ) : (
              <div className="toast-cron-v2-avatar toast-cron-v2-avatar-emoji">
                {cd.agent_avatar_emoji || '⏰'}
              </div>
            )}
            <div className="toast-cron-v2-bell" aria-hidden>⏰</div>
          </div>
          <div className="toast-cron-v2-text">
            <div className="toast-cron-v2-title">{toast.title}</div>
            <div className="toast-cron-v2-by">{t('chatx.toast.cronFrom', { name: cd.agent_name })}</div>
          </div>
        </div>

        <div className="toast-cron-v2-meta">
          <span className="toast-cron-v2-time">{cd.cron_natural || cd.cron}</span>
          {cd.once_completed ? (
            <span className="toast-cron-v2-pill completed">{t('chatx.toast.cronOnceCompleted')}</span>
          ) : (
            <span className="toast-cron-v2-pill recurring">{cd.mode_label}</span>
          )}
        </div>

        {cd.next_text && (
          <div className="toast-cron-v2-next">{cd.next_text}</div>
        )}

        <div className="toast-progress-v2">
          <div
            className="toast-progress-v2-bar"
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>
    )
  }

  // ============ 其它 type 保持原版布局 ============
  return (
    <div
      className="toast-card"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      style={{
        '--toast-color': toast.color || style.color,
        animation: exiting
          ? 'toastOut 0.3s cubic-bezier(.16,1,.3,1) forwards'
          : 'toastIn 0.35s cubic-bezier(.16,1,.3,1)',
      } as React.CSSProperties}
    >
      <div className="toast-icon-glow" style={{ background: `${toast.color || style.color}15` }}>
        <span style={{ fontSize: 18 }}>{toast.icon || style.icon}</span>
      </div>
      <div className="toast-body">
        <div className="toast-title">{toast.title}</div>
        <div className="toast-desc" title={toast.desc}>{toast.desc}</div>
        {toast.actions && toast.actions.length > 0 && (
          <div className="toast-actions">
            {toast.actions.map((act, idx) => (
              <button
                key={`${act.label}-${idx}`}
                type="button"
                className={`toast-action-btn${act.primary ? ' is-primary' : ''}`}
                onClick={() => act.onClick()}
              >
                {act.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <button className="toast-close" onClick={handleDismiss} aria-label={t('chatx.toast.closeAria')}>
        <X size={12} />
      </button>
      <div className="toast-progress">
        <div
          className="toast-progress-bar"
          style={{
            width: `${progress}%`,
            background: `linear-gradient(90deg, ${toast.color || style.color}88, ${toast.color || style.color})`,
          }}
        />
      </div>
    </div>
  )
}

interface WebviewDownloadFinishedPayload {
  path?: string | null
  file_name?: string
  success: boolean
}

// ---- Toast 容器 ----
export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const idCounter = useRef(0)

  const addToast = useCallback((toast: Omit<ToastItem, 'id'>) => {
    const id = `toast-${++idCounter.current}`
    setToasts(prev => [...prev.slice(-4), { ...toast, id }])  // 最多5条
  }, [])

  const removeToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id))
  }, [])

  // 监听 Tauri 桌面端 WebView 下载完成事件（含共创画布内导出按钮），给出清晰落盘反馈与快捷打开入口
  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return undefined
    let unlisten: (() => void) | null = null
    let disposed = false

    void import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen<WebviewDownloadFinishedPayload>('webview-download-finished', (event) => {
          const payload = event.payload
          if (!payload) return
          const fileName = (payload.file_name || '').trim() || 'download'
          const savedPath = (payload.path || '').trim()

          if (payload.success) {
            addToast({
              type: 'info',
              icon: '📥',
              color: '#34d399',
              urgency: 'high',
              duration: 7500,
              title: t('chatx.toast.downloadSaved', { name: fileName }),
              desc: savedPath || t('chatx.toast.downloadSavedDesc'),
              actions: savedPath
                ? [
                    {
                      label: t('chatx.toast.openFile'),
                      primary: true,
                      onClick: () => { void openLocalFile(savedPath) },
                    },
                    {
                      label: t('chatx.toast.revealFolder'),
                      onClick: () => { void revealLocalFile(savedPath) },
                    },
                  ]
                : undefined,
            })
          } else {
            addToast({
              type: 'info',
              icon: '⚠️',
              color: '#f59e0b',
              urgency: 'high',
              duration: 6000,
              title: t('chatx.toast.downloadFailed', { name: fileName }),
              desc: t('chatx.toast.downloadFailedDesc'),
            })
          }
        }),
      )
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch(() => {
        /* non-tauri or listener init failure */
      })

    return () => {
      disposed = true
      if (unlisten) unlisten()
    }
  }, [addToast, t])

  return (
    <ToastContext.Provider value={{ addToast, removeToast }}>
      {children}
      {/* 统一右上通知队列（含全局事件 toast 与后端源码写改护网卡片，避免重叠） */}
      <div className="toast-container">
        {toasts.map(toast => (
          <ToastCard key={toast.id} toast={toast} onDismiss={removeToast} />
        ))}
        <BackendModifiedToastContainer embedded />
      </div>
    </ToastContext.Provider>
  )
}

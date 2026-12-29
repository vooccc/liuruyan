import { useState, useEffect, useCallback, useRef, createContext, useContext, type ReactNode } from 'react'
import { X } from 'lucide-react'
import './ToastSystem.css'
import BackendModifiedToastContainer from './BackendModifiedToastContainer'

// ========================================================================
// Toast 通知系统 — 全局弹幕式提示
// ========================================================================

interface ToastItem {
  id: string
  type: 'achievement' | 'affinity' | 'jealousy' | 'bond' | 'label' | 'info' | 'cron'
  title: string
  desc: string
  icon: string
  urgency: 'low' | 'medium' | 'high'
  color: string
  duration?: number  // ms，默认由 urgency 决定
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
  const [exiting, setExiting] = useState(false)
  const [progress, setProgress] = useState(100)
  const timerRef = useRef<number>(0)
  const startRef = useRef<number>(0)

  const duration = toast.duration || URGENCY_DURATION[toast.urgency] || 4000

  useEffect(() => {
    startRef.current = Date.now()
    timerRef.current = window.setTimeout(() => {
      setExiting(true)
      setTimeout(() => onDismiss(toast.id), 300)
    }, duration)

    // 进度条动画
    const interval = window.setInterval(() => {
      const elapsed = Date.now() - startRef.current
      setProgress(Math.max(0, 100 - (elapsed / duration) * 100))
    }, 50)

    return () => {
      clearTimeout(timerRef.current)
      clearInterval(interval)
    }
  }, [duration, toast.id, onDismiss])

  const handleDismiss = () => {
    clearTimeout(timerRef.current)
    setExiting(true)
    setTimeout(() => onDismiss(toast.id), 300)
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
        <button className="toast-close-v2" onClick={handleDismiss} aria-label="关闭">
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
            <div className="toast-cron-v2-by">来自 {cd.agent_name}</div>
          </div>
        </div>

        <div className="toast-cron-v2-meta">
          <span className="toast-cron-v2-time">{cd.cron_natural || cd.cron}</span>
          {cd.once_completed ? (
            <span className="toast-cron-v2-pill completed">✓ 一次性已完成</span>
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
        <div className="toast-desc">{toast.desc}</div>
      </div>
      <button className="toast-close" onClick={handleDismiss}>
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

// ---- Toast 容器 ----
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const idCounter = useRef(0)

  const addToast = useCallback((toast: Omit<ToastItem, 'id'>) => {
    const id = `toast-${++idCounter.current}`
    setToasts(prev => [...prev.slice(-4), { ...toast, id }])  // 最多5条
  }, [])

  const removeToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id))
  }, [])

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

/**
 * Backend 写改通知栈（自进化护网 D）
 *
 * 监听 store.backendToasts，默认嵌入 ToastSystem 右上角统一通知队列（embedded），
 * 避开顶栏与主头栏（top: 80px + safe-area），并与 cron/info 等全局通知共享同一队列避免重叠。
 *   - 方案 A 宣纸轻卡片：2 行高信噪比布局 + 独立「复制备份」按钮 + 可选展开详情
 *   - 自动 6 秒消失；hover 或展开详情时暂停倒计时与进度条
 *   - 可视栈上限 3 张，超出折叠为「另有 N 个后端文件变更」胶囊并支持一键清空
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, FileDiff, FilePlus2, ShieldCheck, X } from 'lucide-react'
import { getAgentsLocal } from '../api/agents'
import type { Agent } from '../api/chat'
import { useAppStore, type BackendToast } from '../stores/useAppStore'
import './BackendModifiedToastContainer.css'

export const TOAST_TTL_MS = 6000
export const MAX_VISIBLE_BACKEND_TOASTS = 3
const EXIT_ANIM_MS = 180
const COPY_RESET_MS = 1500

/**
 * 提取不含文件名的精简目录路径：
 *   D:\...\backend\tests_core\foo.py -> backend/tests_core
 *   D:\...\backend\a\b\c\d\foo.py    -> backend/…/c/d
 *   /other/dir/foo.py                -> other/dir
 */
export function formatCompactDir(rawPath: string): string {
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length <= 1) return ''
  const dirParts = parts.slice(0, -1)
  const backendIdx = dirParts.lastIndexOf('backend')
  const relevant = backendIdx >= 0 ? dirParts.slice(backendIdx) : dirParts.slice(-2)
  if (relevant.length > 3) {
    return `${relevant[0]}/…/${relevant.slice(-2).join('/')}`
  }
  return relevant.join('/')
}

/**
 * 将 backups/<UTC时间戳>/<relPath> 格式化为可辨识的备份摘要，避免截掉时间戳与 backend/ 前缀。
 */
export function formatBackupLabel(backupPath: string): string {
  const normalized = backupPath.replace(/\\/g, '/')
  const match = normalized.match(/\/backups\/([^/]+)\/(.+)$/)
  if (match) {
    const [, rawTs, relPath] = match
    const tsMatch = rawTs.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/)
    let tsLabel = rawTs
    if (tsMatch) {
      const [, y, mo, d, h, mi, s] = tsMatch
      const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)))
      const pad = (n: number) => String(n).padStart(2, '0')
      tsLabel = `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`
    }
    return `${tsLabel} · ${relPath}`
  }
  const parts = normalized.split('/').filter(Boolean)
  return parts.slice(-3).join('/')
}

/**
 * 解析人类可读角色名；未命中时返回空串，避免泄漏 agent_1776182827_2768 类内部 ID。
 */
export function resolveAgentDisplayName(agentId?: string, agents?: Agent[]): string {
  if (!agentId) return ''
  const list = agents ?? getAgentsLocal()
  const matched = list.find((a) => a.id === agentId)
  return matched?.name?.trim() || ''
}

export function formatLineDeltaLabel(toast: Pick<BackendToast, 'created' | 'linesBefore' | 'linesAfter'>): {
  text: string
  tone: 'created' | 'add' | 'del' | 'flat'
} {
  const diff = toast.linesAfter - toast.linesBefore
  if (toast.created) {
    return {
      text: diff > 0 ? `新建 +${diff}` : '新建',
      tone: 'created',
    }
  }
  if (diff > 0) return { text: `+${diff}`, tone: 'add' }
  if (diff < 0) return { text: `${diff}`, tone: 'del' }
  return { text: '0', tone: 'flat' }
}

interface ToastCardProps {
  toast: BackendToast
  agentName: string
  onDismiss: (id: string) => void
}

function ToastCard({ toast, agentName, onDismiss }: ToastCardProps) {
  const [hovered, setHovered] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [exiting, setExiting] = useState(false)
  const [copied, setCopied] = useState(false)

  const remainingRef = useRef<number>(TOAST_TTL_MS)
  const startedAtRef = useRef<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dismissedRef = useRef(false)

  const paused = hovered || expanded

  const triggerDismiss = useCallback(() => {
    if (dismissedRef.current) return
    dismissedRef.current = true
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setExiting(true)
    exitTimerRef.current = setTimeout(() => {
      onDismiss(toast.id)
    }, EXIT_ANIM_MS)
  }, [onDismiss, toast.id])

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (paused || exiting) return
    const startedAt = Date.now()
    startedAtRef.current = startedAt
    const timer = setTimeout(() => {
      startedAtRef.current = null
      remainingRef.current = 0
      triggerDismiss()
    }, remainingRef.current)
    timerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (timerRef.current === timer) {
        timerRef.current = null
      }
      if (startedAtRef.current !== null) {
        const elapsed = Math.max(0, Date.now() - startedAtRef.current)
        remainingRef.current = Math.max(0, remainingRef.current - elapsed)
        startedAtRef.current = null
      }
    }
  }, [paused, exiting, triggerDismiss])

  const delta = formatLineDeltaLabel(toast)
  const compactDir = formatCompactDir(toast.path)
  const metaParts = [compactDir, agentName].filter(Boolean)
  const metaText = metaParts.join(' · ') || (toast.created ? '后端新建' : '后端修改')
  const copyTarget = toast.backupPath || toast.path
  const lineDiff = toast.linesAfter - toast.linesBefore
  const lineDiffSign = lineDiff > 0 ? '+' : ''
  const backupLabel = toast.backupPath ? formatBackupLabel(toast.backupPath) : ''
  const cardTitle = [
    toast.path,
    `${toast.toolName} · ${toast.charsBefore} → ${toast.charsAfter} 字 · ${toast.linesBefore} → ${toast.linesAfter} 行 (${lineDiffSign}${lineDiff})`,
    backupLabel ? `备份：${backupLabel}` : '',
  ].filter(Boolean).join('\n')

  const handleCopy = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    if (!copyTarget) return
    try {
      await navigator.clipboard.writeText(copyTarget)
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        setCopied(false)
      }, COPY_RESET_MS)
    } catch {
      // ignore — 非安全上下文或剪贴板被拒时静默降级
    }
  }

  const Icon = toast.created ? FilePlus2 : toast.backupPath ? ShieldCheck : FileDiff

  return (
    <div
      className={`bm-toast-card${toast.created ? ' is-created' : ''}${exiting ? ' is-exiting' : ''}`}
      role="status"
      aria-live="polite"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div
        className="bm-toast-main"
        onClick={() => setExpanded((prev) => !prev)}
        title={expanded ? undefined : cardTitle}
      >
        <div className="bm-toast-row-top">
          <span className="bm-toast-icon" aria-hidden>
            <Icon size={13} strokeWidth={1.9} />
          </span>
          <span className="bm-toast-filename">{toast.filename}</span>
          <span className={`bm-toast-delta is-${delta.tone}`}>{delta.text}</span>
          <button
            type="button"
            className="bm-toast-close"
            onClick={(e) => {
              e.stopPropagation()
              triggerDismiss()
            }}
            aria-label="关闭通知"
            title="关闭"
          >
            <X size={12} />
          </button>
        </div>

        <div className="bm-toast-row-bottom">
          <span className="bm-toast-meta">
            <span className="bm-toast-meta-text">{metaText}</span>
            <ChevronDown
              size={11}
              className={`bm-toast-chevron${expanded ? ' is-open' : ''}`}
              aria-hidden
            />
          </span>

          <button
            type="button"
            className={`bm-toast-copy-btn${copied ? ' is-copied' : ''}`}
            onClick={handleCopy}
            title={toast.backupPath ? `复制备份路径：${toast.backupPath}` : `复制文件路径：${toast.path}`}
          >
            {copied ? <Check size={11} strokeWidth={2.2} /> : <Copy size={11} strokeWidth={1.8} />}
            <span>{copied ? '已复制' : toast.backupPath ? '复制备份' : '复制路径'}</span>
          </button>
        </div>
      </div>

      {expanded && (
        <div className="bm-toast-details">
          <div className="bm-toast-detail-row">
            <span className="bm-toast-detail-label">变更</span>
            <span className="bm-toast-detail-value">
              {toast.toolName} · {toast.charsBefore} → {toast.charsAfter} 字 · {toast.linesBefore} → {toast.linesAfter} 行 ({lineDiffSign}{lineDiff})
            </span>
          </div>
          <div className="bm-toast-detail-row">
            <span className="bm-toast-detail-label">路径</span>
            <span className="bm-toast-detail-value">{toast.path}</span>
          </div>
          {backupLabel && (
            <div className="bm-toast-detail-row">
              <span className="bm-toast-detail-label">备份</span>
              <span className="bm-toast-detail-value">{backupLabel}</span>
            </div>
          )}
        </div>
      )}

      <div className="bm-toast-progress" aria-hidden>
        <div
          className="bm-toast-progress-bar"
          style={{
            animationDuration: `${TOAST_TTL_MS}ms`,
            animationPlayState: paused || exiting ? 'paused' : 'running',
          }}
        />
      </div>
    </div>
  )
}

export interface BackendModifiedToastContainerProps {
  /** 嵌入 ToastSystem 统一右上通知队列时为 true（去掉自身 fixed 锚点避免重叠） */
  embedded?: boolean
  /** 可选传入最新角色列表用于解析 agentId 显示名；不传时回退读取本地缓存 */
  agents?: Agent[]
}

export default function BackendModifiedToastContainer({
  embedded = false,
  agents,
}: BackendModifiedToastContainerProps) {
  const toasts = useAppStore((s) => s.backendToasts)
  const dismiss = useAppStore((s) => s.dismissBackendToast)
  const clearAll = useAppStore((s) => s.clearBackendToasts)

  if (toasts.length === 0) return null

  const visibleToasts = toasts.slice(-MAX_VISIBLE_BACKEND_TOASTS).reverse()
  const hiddenCount = Math.max(0, toasts.length - MAX_VISIBLE_BACKEND_TOASTS)

  const content = (
    <div className="bm-toast-stack">
      {visibleToasts.map((t) => (
        <ToastCard
          key={t.id}
          toast={t}
          agentName={resolveAgentDisplayName(t.agentId, agents)}
          onDismiss={dismiss}
        />
      ))}
      {hiddenCount > 0 && (
        <div className="bm-toast-overflow" role="status">
          <span>另有 {hiddenCount} 个后端文件变更</span>
          <button
            type="button"
            className="bm-toast-overflow-clear"
            onClick={clearAll}
          >
            清空全部
          </button>
        </div>
      )}
    </div>
  )

  if (embedded) return content

  return <div className="bm-toast-fixed-anchor">{content}</div>
}

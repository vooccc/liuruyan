import { PenLine, ShieldAlert, Terminal, Trash2 } from 'lucide-react'
import type { ToolPermissionDecision, ToolPermissionRequestEvent } from '../api/chat'
import { useI18n } from '../i18n'

interface ToolPermissionCardProps {
  request: ToolPermissionRequestEvent
  /** 议事厅多人场可选透传发起请求的角色名，避免并发时不知是谁请求变更 */
  agentName?: string
  pendingCount?: number
  submitting?: boolean
  onDecision: (decision: ToolPermissionDecision) => void
}

function getKindIcon(kind: ToolPermissionRequestEvent['kind']) {
  switch (kind) {
    case 'command':
      return Terminal
    case 'delete':
      return Trash2
    case 'write':
      return PenLine
    default:
      return ShieldAlert
  }
}

/** 变更前确认（confirm）模式的内联审批条，紧贴输入框上方，不打断对话阅读。 */
export default function ToolPermissionCard({
  request,
  agentName,
  pendingCount = 1,
  submitting = false,
  onDecision,
}: ToolPermissionCardProps) {
  const { t } = useI18n()
  const Icon = getKindIcon(request.kind)
  const extraCount = Math.max(0, pendingCount - 1)

  return (
    <div
      className={`tool-perm-card is-${request.kind || 'other'}`}
      role="alertdialog"
      aria-label={request.title || t('chatx.perm.ariaFallback')}
    >
      <div className="tool-perm-header">
        <span className="tool-perm-icon">
          <Icon size={14} strokeWidth={2} />
        </span>
        {agentName && (
          <span className="tool-perm-agent">{agentName}</span>
        )}
        <span className="tool-perm-title">{request.title || t('chatx.perm.titleFallback')}</span>
        <code className="tool-perm-tool">{request.tool_name}</code>
        {extraCount > 0 && (
          <span className="tool-perm-queue">{t('chatx.perm.queueExtra', { count: extraCount })}</span>
        )}
      </div>

      {request.detail && (
        <div className="tool-perm-detail" title={request.detail}>
          <code>{request.detail}</code>
        </div>
      )}

      <div className="tool-perm-actions">
        <button
          type="button"
          className="tool-perm-btn tool-perm-btn-deny"
          disabled={submitting}
          onClick={() => onDecision('deny')}
        >
          {t('chatx.perm.deny')}
        </button>
        <button
          type="button"
          className="tool-perm-btn tool-perm-btn-session"
          disabled={submitting}
          onClick={() => onDecision('allow_session')}
          title={t('chatx.perm.allowSessionTitle')}
        >
          {t('chatx.perm.allowSession')}
        </button>
        <button
          type="button"
          className="tool-perm-btn tool-perm-btn-allow"
          disabled={submitting}
          onClick={() => onDecision('allow')}
        >
          {t('chatx.perm.allowOnce')}
        </button>
      </div>
    </div>
  )
}

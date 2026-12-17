import { PenLine, ShieldAlert, Terminal, Trash2 } from 'lucide-react'
import type { ToolPermissionDecision, ToolPermissionRequestEvent } from '../api/chat'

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
  const Icon = getKindIcon(request.kind)
  const extraCount = Math.max(0, pendingCount - 1)

  return (
    <div
      className={`tool-perm-card is-${request.kind || 'other'}`}
      role="alertdialog"
      aria-label={request.title || '操作权限确认'}
    >
      <div className="tool-perm-header">
        <span className="tool-perm-icon">
          <Icon size={14} strokeWidth={2} />
        </span>
        {agentName && (
          <span className="tool-perm-agent">{agentName}</span>
        )}
        <span className="tool-perm-title">{request.title || '请求执行变更操作'}</span>
        <code className="tool-perm-tool">{request.tool_name}</code>
        {extraCount > 0 && (
          <span className="tool-perm-queue">+{extraCount} 待确认</span>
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
          拒绝
        </button>
        <button
          type="button"
          className="tool-perm-btn tool-perm-btn-session"
          disabled={submitting}
          onClick={() => onDecision('allow_session')}
          title="批准本次并在本会话切回自动执行"
        >
          本会话自动放行
        </button>
        <button
          type="button"
          className="tool-perm-btn tool-perm-btn-allow"
          disabled={submitting}
          onClick={() => onDecision('allow')}
        >
          允许本次
        </button>
      </div>
    </div>
  )
}

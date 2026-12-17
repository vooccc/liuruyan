import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { BookmarkPlus, BookText, Check, Copy, FileText, FolderGit2, Lock, X } from 'lucide-react'
import { saveCouncilNote, type CouncilNoteSaveResponse } from '../api/lry'
import type { CollabBubble } from './CollabMessageItem'
import { buildCouncilDecisionNoteDraft } from './collabHandoff'

interface CouncilArchiveModalProps {
  open: boolean
  onClose: () => void
  councilTitle: string
  participantNames: string[]
  sessionId?: string
  workspacePath: string | null
  bubbles: CollabBubble[]
  focusedBubble?: CollabBubble | null
  onSaved?: (res: CouncilNoteSaveResponse) => void
}

export default function CouncilArchiveModal({
  open,
  onClose,
  councilTitle,
  participantNames,
  sessionId,
  workspacePath,
  bubbles,
  focusedBubble,
  onSaved,
}: CouncilArchiveModalProps) {
  const [topic, setTopic] = useState('')
  const [target, setTarget] = useState<'memory' | 'notes'>('memory')
  const [isPrivate, setIsPrivate] = useState(false)
  const [content, setContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setTopic(councilTitle.trim() || '议事厅决议')
    setTarget('memory')
    setIsPrivate(false)
    setContent(buildCouncilDecisionNoteDraft({
      councilTitle,
      participantNames,
      bubbles,
      focusedBubble,
    }))
    setCopied(false)
    setError('')
  }, [open, councilTitle, participantNames, bubbles, focusedBubble])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose, saving])

  if (!open) return null

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setError('复制失败，请手动全选复制')
    }
  }

  const handleSave = async () => {
    const cleanContent = content.trim()
    if (!cleanContent) {
      setError('纪要内容不能为空')
      return
    }
    setSaving(true)
    setError('')
    try {
      const res = await saveCouncilNote({
        topic: topic.trim() || councilTitle.trim() || 'council-decision',
        content: cleanContent,
        target,
        workspace_path: workspacePath,
        session_id: sessionId || null,
        participants: participantNames,
        private: target === 'memory' ? isPrivate : false,
      })
      onSaved?.(res)
      onClose()
    } catch (err: any) {
      setError(err?.message || '写入 .lry/ 失败')
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div
      className="council-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="沉淀决议纪要到 .lry/"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose()
      }}
    >
      <div className="council-modal-card council-modal-card--wide">
        <div className="council-modal-header">
          <div className="council-modal-header-left">
            <span className="council-modal-badge-icon">
              <BookmarkPlus size={15} strokeWidth={1.7} />
            </span>
            <div>
              <h3 className="council-modal-title">沉淀议事厅决议纪要</h3>
              <p className="council-modal-subtitle">
                将共识、分歧与拍板结论结构化写入项目 `.lry/`，供后续所有单聊与议事厅自动感知
              </p>
            </div>
          </div>
          <button
            type="button"
            className="council-modal-close"
            onClick={onClose}
            disabled={saving}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div className="council-modal-body">
          {workspacePath && (
            <div className="council-modal-workspace-pill" title={workspacePath}>
              <FolderGit2 size={13} />
              <span>目标工作区：</span>
              <code>{workspacePath}</code>
            </div>
          )}

          <div className="council-modal-field">
            <label className="council-modal-label" htmlFor="council-archive-topic">
              决议主题
            </label>
            <input
              id="council-archive-topic"
              type="text"
              className="council-modal-input"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="输入本次决策主题（用于文件索引与标题）"
            />
          </div>

          <div className="council-modal-field">
            <span className="council-modal-label">写入位置</span>
            <div className="council-radio-row">
              <button
                type="button"
                className={`council-radio-card${target === 'memory' ? ' is-active' : ''}`}
                onClick={() => setTarget('memory')}
              >
                <FileText size={14} />
                <div>
                  <div className="council-radio-title">项目决策记忆（.lry/memory/adr_*.md）</div>
                  <div className="council-radio-desc">独立 ADR 文档，自动更新 INDEX.md 并支持按需检索</div>
                </div>
              </button>
              <button
                type="button"
                className={`council-radio-card${target === 'notes' ? ' is-active' : ''}`}
                onClick={() => setTarget('notes')}
              >
                <BookText size={14} />
                <div>
                  <div className="council-radio-title">追加到项目笔记（.lry/PROJECT_NOTES.md）</div>
                  <div className="council-radio-desc">直接注入后续对话上下文，超上限自动归档旧记录</div>
                </div>
              </button>
            </div>
          </div>

          {target === 'memory' && (
            <div className="council-modal-toggles">
              <label className="council-toggle-pill">
                <input
                  type="checkbox"
                  checked={isPrivate}
                  onChange={(e) => setIsPrivate(e.target.checked)}
                />
                <Lock size={12} />
                <span>存为私密记忆（写入 .lry/private/memory/，不入 Git）</span>
              </label>
            </div>
          )}

          <div className="council-modal-field">
            <label className="council-modal-label" htmlFor="council-archive-content">
              Markdown 决议纪要（可自由编辑）
            </label>
            <textarea
              id="council-archive-content"
              className="council-modal-textarea is-mono"
              rows={10}
              value={content}
              onChange={(e) => setContent(e.target.value)}
            />
          </div>

          {error && <div className="council-modal-error" role="alert">{error}</div>}
        </div>

        <div className="council-modal-footer">
          <button
            type="button"
            className="council-modal-btn is-secondary"
            onClick={onClose}
            disabled={saving}
          >
            取消
          </button>
          <button
            type="button"
            className="council-modal-btn is-ghost"
            onClick={() => { void handleCopy() }}
            disabled={saving}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? '已复制 Markdown' : '复制 Markdown'}</span>
          </button>
          <button
            type="button"
            className="council-modal-btn is-primary"
            onClick={() => { void handleSave() }}
            disabled={saving}
          >
            <BookmarkPlus size={13} />
            <span>{saving ? '正在写入 .lry/…' : '写入 .lry/'}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

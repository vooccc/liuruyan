import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { AtSign, Paperclip, Plus, Waypoints } from 'lucide-react'
import type { Agent } from '../api/chat'
import ChatCorridorPanel from './ChatCorridorPanel'
import { CHAT_UI_TEXT } from './chatUiText'

interface ChatInputPlusMenuProps {
  /** 点击引用上下文项时调起 mention dropdown（在光标位置插 @ 触发） */
  onInsertMention?: () => void
  /** mention dropdown 当前是否已打开（控制按钮高亮） */
  mentionActive?: boolean
  /** 选完文件后触发，files 是浏览器 FileList */
  onChooseFiles?: (files: FileList | null) => void
}

/** 底栏最左侧统一 `+` 添加菜单：收纳「上传附件」与「@ 引用项目上下文」。 */
export default function ChatInputTopToolbar({
  onInsertMention,
  mentionActive,
  onChooseFiles,
}: ChatInputPlusMenuProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const anchorRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!menuOpen) return undefined
    const handlePointerDown = (e: MouseEvent) => {
      if (!anchorRef.current?.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [menuOpen])

  const handleClickAttach = () => {
    setMenuOpen(false)
    fileInputRef.current?.click()
  }

  const handleClickMention = () => {
    setMenuOpen(false)
    onInsertMention?.()
  }

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    onChooseFiles?.(e.target.files)
    // 清空 input value：浏览器对同一文件 change 事件不会重复触发，必须重置才能连选同文件
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  return (
    <div className="input-top-toolbar" ref={anchorRef}>
      <button
        type="button"
        className={`input-tool-btn ${menuOpen || mentionActive ? 'is-active' : ''}`}
        title="添加附件或引用上下文"
        aria-label="添加附件或引用上下文"
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <Plus className="input-tool-icon" size={16} strokeWidth={1.9} />
      </button>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={handleFileChange}
      />

      {menuOpen && (
        <div className="input-plus-menu" role="menu">
          <button
            type="button"
            className="input-plus-menu-item"
            role="menuitem"
            onClick={handleClickAttach}
          >
            <Paperclip size={14} className="input-plus-menu-icon" />
            <span className="input-plus-menu-label">上传文件</span>
          </button>
          <button
            type="button"
            className="input-plus-menu-item"
            role="menuitem"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleClickMention}
          >
            <AtSign size={14} className="input-plus-menu-icon" />
            <span className="input-plus-menu-label">引用文件</span>
          </button>
        </div>
      )}
    </div>
  )
}

interface ChatCorridorTriggerProps {
  currentAgentId?: string | null
  currentAgentName?: string | null
  agents: Agent[]
  showCorridorPanel: boolean
  corridorTarget: string | null
  corridorContent: string
  corridorSending: boolean
  onToggleCorridorPanel: () => void
  onTargetChange: (target: string | null) => void
  onContentChange: (content: string) => void
  onCancelCorridor: () => void
  onSendCorridor: () => void
}

/** 嵌套托盘顶部右侧的「走廊传话」轻协作入口（与左侧工作区同属会话外围协作层）。 */
export function ChatCorridorTrigger({
  currentAgentId,
  currentAgentName,
  agents,
  showCorridorPanel,
  corridorTarget,
  corridorContent,
  corridorSending,
  onToggleCorridorPanel,
  onTargetChange,
  onContentChange,
  onCancelCorridor,
  onSendCorridor,
}: ChatCorridorTriggerProps) {
  const anchorRef = useRef<HTMLDivElement>(null)

  // 点击浮层外区域或按 Esc 自动收起（保留草稿，点击「取消」才清空）
  useEffect(() => {
    if (!showCorridorPanel) return undefined
    const handlePointerDown = (event: MouseEvent) => {
      if (!anchorRef.current?.contains(event.target as Node)) {
        onToggleCorridorPanel()
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onToggleCorridorPanel()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [showCorridorPanel, onToggleCorridorPanel])

  return (
    <div className="composer-corridor-anchor" ref={anchorRef}>
      <button
        type="button"
        className={`composer-tray-btn ${showCorridorPanel ? 'is-open' : ''} ${corridorTarget ? 'has-draft' : ''}`}
        title={CHAT_UI_TEXT.corridorTitle}
        aria-label={CHAT_UI_TEXT.corridorTitle}
        aria-expanded={showCorridorPanel}
        onClick={onToggleCorridorPanel}
      >
        <Waypoints size={14} />
        <span>传话</span>
      </button>

      {showCorridorPanel && (
        <ChatCorridorPanel
          currentAgentId={currentAgentId}
          currentAgentName={currentAgentName}
          agents={agents}
          corridorTarget={corridorTarget}
          corridorContent={corridorContent}
          corridorSending={corridorSending}
          onTargetChange={onTargetChange}
          onContentChange={onContentChange}
          onCancel={onCancelCorridor}
          onSend={onSendCorridor}
        />
      )}
    </div>
  )
}

import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { AtSign, Paperclip, Plus } from 'lucide-react'
import { useI18n } from '../i18n'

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
  const { t } = useI18n()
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
        title={t('chat.plusMenu.title')}
        aria-label={t('chat.plusMenu.title')}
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
            <span className="input-plus-menu-label">{t('chat.plusMenu.uploadFile')}</span>
          </button>
          <button
            type="button"
            className="input-plus-menu-item"
            role="menuitem"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleClickMention}
          >
            <AtSign size={14} className="input-plus-menu-icon" />
            <span className="input-plus-menu-label">{t('chat.plusMenu.mentionOrSummon')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

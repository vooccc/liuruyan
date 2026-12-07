import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react'

export function hasDraggedFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false
  if (dt.files && dt.files.length > 0) return true
  if (dt.types && Array.from(dt.types).includes('Files')) return true
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i++) {
      if (dt.items[i].kind === 'file') return true
    }
  }
  return false
}

export function extractDraggedFiles(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return []
  if (dt.files && dt.files.length > 0) return Array.from(dt.files)
  const files: File[] = []
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i]
      if (item.kind === 'file') {
        const f = item.getAsFile()
        if (f) files.push(f)
      }
    }
  }
  return files
}

interface ChatInputComposerProps {
  commandsPanel?: ReactNode
  topToolbar?: ReactNode
  inputRef: RefObject<HTMLTextAreaElement>
  input: string
  onInputChange: (value: string) => void
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  placeholder: string
  bottomToolbar: ReactNode
  guardianDialog?: ReactNode
  /** InlineTasksPanel Portal 锚点（LLM 闲态形态）。常驻 DOM。 */
  tasksAnchorSlot?: ReactNode
  /** 附件 chip 列表（用户从 📎 上传的文件状态）。渲染在 topToolbar 和 textarea 之间。 */
  attachmentsSlot?: ReactNode
  /** 粘贴文件回调（剪贴板里有截图/文件时触发）。与 📎 走同一条 handleChooseFiles。 */
  onPasteFiles?: (files: File[]) => void
  /** 拖拽文件进输入框回调（支持音频/图片/文档等任意文件）。与 📎 走同一条 handleChooseFiles。 */
  onDropFiles?: (files: File[]) => void
  /** 托盘顶部左侧插槽（工作区切换及后续 Git 分支栏） */
  trayLeftSlot?: ReactNode
  /** 托盘顶部最右侧插槽（如走廊传话轻协作入口） */
  trayRightSlot?: ReactNode
  /** 新建空会话准备态：为贴底输入框叠加悬浮质感与极轻氛围衔接带 */
  isEmptyStage?: boolean
  /** 空态贴底输入框正上方的轻量快捷任务胶囊 */
  emptyStartersSlot?: ReactNode
}

export default function ChatInputComposer({
  commandsPanel,
  topToolbar,
  inputRef,
  input,
  onInputChange,
  onKeyDown,
  placeholder,
  bottomToolbar,
  guardianDialog,
  tasksAnchorSlot,
  attachmentsSlot,
  onPasteFiles,
  onDropFiles,
  trayLeftSlot,
  trayRightSlot,
  isEmptyStage = false,
  emptyStartersSlot,
}: ChatInputComposerProps) {
  const [isDragOver, setIsDragOver] = useState(false)
  const dragDepthRef = useRef(0)

  useEffect(() => {
    if (!isDragOver) return undefined
    const resetDragState = () => {
      dragDepthRef.current = 0
      setIsDragOver(false)
    }
    window.addEventListener('dragend', resetDragState)
    window.addEventListener('drop', resetDragState)
    return () => {
      window.removeEventListener('dragend', resetDragState)
      window.removeEventListener('drop', resetDragState)
    }
  }, [isDragOver])

  // 剪贴板里若有 file（截图复制 / 资源管理器复制文件），不打断文本粘贴。
  // 浏览器把图片/文件项放在 clipboardData.items 里 kind='file'；纯文本粘贴不含 file 项。
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onPasteFiles) return
    const items = event.clipboardData?.items
    if (!items || items.length === 0) return
    const files: File[] = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item.kind === 'file') {
        const f = item.getAsFile()
        if (f) files.push(f)
      }
    }
    if (files.length === 0) return
    // 阻止 textarea 把图片的 dataURL / 文件路径作为 text 塞进来。
    event.preventDefault()
    onPasteFiles(files)
  }

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy'
    }
    if (!isDragOver) setIsDragOver(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles) return
    if (dragDepthRef.current > 0) dragDepthRef.current -= 1
    const related = event.relatedTarget as Node | null
    if (dragDepthRef.current <= 0 || (related && !event.currentTarget.contains(related))) {
      dragDepthRef.current = 0
      setIsDragOver(false)
    }
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0
    setIsDragOver(false)
    if (!onDropFiles || !hasDraggedFiles(event.dataTransfer)) return
    // 阻止 Chromium/WebView2 把文件名或路径当文本插进 textarea，或触发整页 file:// 跳转
    event.preventDefault()
    event.stopPropagation()
    const files = extractDraggedFiles(event.dataTransfer)
    if (files.length > 0) {
      onDropFiles(files)
    }
  }

  const hasTrayHeader = Boolean(trayLeftSlot || trayRightSlot)

  return (
    <div className={`input-area${isEmptyStage ? ' input-area--empty' : ''}`}>
      {tasksAnchorSlot}
      {commandsPanel}
      {emptyStartersSlot}

      <div className="composer-stage-anchor">
        {isEmptyStage && (
          <div className="composer-empty-horizon" aria-hidden="true">
            <div className="composer-empty-mist" />
            <svg
              className="composer-empty-particles"
              viewBox="0 0 740 56"
              preserveAspectRatio="none"
              fill="none"
            >
              <circle cx="96" cy="36" r="1.4" fill="currentColor" opacity="0.46" />
              <circle cx="164" cy="22" r="1.15" fill="currentColor" opacity="0.34" />
              <circle cx="232" cy="40" r="1.5" fill="currentColor" opacity="0.5" />
              <circle cx="316" cy="20" r="1.1" fill="currentColor" opacity="0.3" />
              <circle cx="430" cy="24" r="1.25" fill="currentColor" opacity="0.4" />
              <circle cx="512" cy="38" r="1.45" fill="currentColor" opacity="0.46" />
              <circle cx="585" cy="21" r="1.15" fill="currentColor" opacity="0.35" />
              <circle cx="644" cy="35" r="1.35" fill="currentColor" opacity="0.44" />
            </svg>
            <div className="composer-empty-mist-line" />
          </div>
        )}

        <div className={`composer-shell${hasTrayHeader ? '' : ' composer-shell--bare'}`}>
          {hasTrayHeader && (
            <div className="composer-tray-header">
              {trayLeftSlot}
              {trayRightSlot}
            </div>
          )}

          <div
            className={`input-bar-modern${isDragOver ? ' is-drag-over' : ''}`}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {topToolbar}
            {attachmentsSlot}

            <form className="input-form-modern" onSubmit={(event) => event.preventDefault()}>
              <textarea
                ref={inputRef}
                value={input}
                onChange={(event) => onInputChange(event.target.value)}
                onKeyDown={onKeyDown}
                onPaste={handlePaste}
                placeholder={placeholder}
                rows={1}
                className="modern-textarea"
              />
            </form>

            {bottomToolbar}
          </div>
        </div>
      </div>

      {guardianDialog}

    </div>
  )
}

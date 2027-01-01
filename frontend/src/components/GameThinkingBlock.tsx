import { memo, useLayoutEffect, useMemo, useRef, useState, type WheelEvent as ReactWheelEvent } from 'react'
import { ChevronRight } from 'lucide-react'
import { renderChatMarkdown } from './chatMarkdown'
import { formatGameThinkingMarkdown } from '../utils/gameSmoothStream'
import { useI18n, type TranslationKey, type TranslationParams } from '../i18n'

export interface GameThinkingBlockProps {
  content: string
  /** 是否正处于流式思考中（正文尚未开始输出）；true 自动展开贴底，转 false 自动优雅折起 */
  streaming?: boolean
  /** 思考耗时（毫秒，可选） */
  durationMs?: number | null
  /** 主标题，默认「内心独白」 */
  label?: string
  /** 副标，默认「（上帝视角）」；与主标题紧密拼接保持语义完整 */
  subtitle?: string
  /** 流式思考态标题，默认「内心推演中…」 */
  streamingLabel?: string
  /** 紧凑模式（用于投票卡内思考等小空间） */
  compact?: boolean
}

function formatThoughtDuration(
  ms: number | null | undefined,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  if (ms < 1000) return t('collab.thinking.underOneSec')
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const mins = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return rem > 0
    ? t('collab.thinking.minsSecs', { mins, secs: rem })
    : t('collab.thinking.mins', { mins })
}

/**
 * 桌游局（狼人杀 / 谁是卧底）高定可折叠思考块：
 * - 置顶于正文之上，去除厚重脑子图标，改用极简旋动尖角 + 丝绒扫光推演态；
 * - 流式思考期间自动展开，走 Markdown 排版 + 内部视口逐句平滑贴底（顶部柔和渐隐）；
 * - 若用户主动在思考框内向上滚轮翻看前文，立即让出控制权并稳住当前阅读位，滑回底部恢复跟底；
 * - 思考结束、正文开始输出瞬间自动平滑折起，点击标题栏随时可再展开/收起。
 */
function GameThinkingBlock({
  content,
  streaming = false,
  durationMs,
  label,
  subtitle,
  streamingLabel,
  compact = false,
}: GameThinkingBlockProps) {
  const { t } = useI18n()
  const resolvedLabel = label !== undefined ? label : t('collab.thinking.label')
  const resolvedSubtitle = subtitle !== undefined ? subtitle : t('collab.thinking.subtitle')
  const resolvedStreamingLabel = streamingLabel !== undefined ? streamingLabel : t('collab.thinking.streaming')
  // null = 跟随自动策略（streaming 展开 / 完成后折叠）；boolean = 用户当前阶段手动覆盖
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null)
  const [prevStreaming, setPrevStreaming] = useState<boolean>(streaming)

  // streaming 状态切换（尤其是 true → false 思考收尾转正文）时在渲染期同步清空手动覆盖，
  // 零延迟触发自动折起动效，避免多一帧闪动。
  if (prevStreaming !== streaming) {
    setPrevStreaming(streaming)
    if (manualExpanded !== null) {
      setManualExpanded(null)
    }
  }

  const isExpanded = manualExpanded !== null ? manualExpanded : streaming

  // 懒渲染：历史已折叠思考块在首次展开前不构建 Markdown HTML
  const [everExpanded, setEverExpanded] = useState<boolean>(Boolean(isExpanded))
  if (isExpanded && !everExpanded) {
    setEverExpanded(true)
  }

  const scrollBodyRef = useRef<HTMLDivElement | null>(null)
  const userScrolledUpRef = useRef(false)
  const savedScrollTopRef = useRef(0)

  const renderedHtml = useMemo(() => {
    if (!everExpanded || !content.trim()) return ''
    return renderChatMarkdown(formatGameThinkingMarkdown(content))
  }, [everExpanded, content])

  // 在绘制前同步贴底（或保持用户主动上滑后的阅读位置），避免流式 Markdown 更新造成跳动
  useLayoutEffect(() => {
    const el = scrollBodyRef.current
    if (!el) return
    if (!streaming) {
      userScrolledUpRef.current = false
      return
    }
    if (!isExpanded) return
    if (userScrolledUpRef.current) {
      el.scrollTop = savedScrollTopRef.current
    } else {
      el.scrollTop = el.scrollHeight
      savedScrollTopRef.current = el.scrollTop
    }
  }, [streaming, isExpanded, renderedHtml])

  if (!content.trim()) return null

  const durationText = !streaming ? formatThoughtDuration(durationMs, t) : null

  const handleBodyScroll = () => {
    const el = scrollBodyRef.current
    if (!el || !streaming) return
    savedScrollTopRef.current = el.scrollTop
    const distanceFromBottom = el.scrollHeight - el.clientHeight - el.scrollTop
    if (distanceFromBottom <= 24) {
      userScrolledUpRef.current = false
    }
  }

  const handleBodyWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const el = scrollBodyRef.current
    if (!el) return
    if (streaming && event.deltaY < -3) {
      userScrolledUpRef.current = true
      savedScrollTopRef.current = el.scrollTop
    }
    // 思考框自身可滚动时阻止冒泡到外层 .ug-stage，避免翻看思考记录误解锁主舞台贴底
    const hasOverflow = el.scrollHeight > el.clientHeight + 2
    if (hasOverflow) {
      const canScrollUp = event.deltaY < 0 && el.scrollTop > 0
      const canScrollDown = event.deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1
      if (canScrollUp || canScrollDown) {
        event.stopPropagation()
      }
    }
  }

  return (
    <div
      className={`ug-thought${isExpanded ? ' is-expanded' : ''}${streaming ? ' is-streaming' : ''}${compact ? ' is-compact' : ''}`}
      data-streaming={streaming ? 'true' : 'false'}
      data-expanded={isExpanded ? 'true' : 'false'}
    >
      <button
        type="button"
        className="ug-thought-toggle"
        aria-expanded={isExpanded}
        onClick={() => setManualExpanded((prev) => {
          const current = prev !== null ? prev : streaming
          return !current
        })}
      >
        <ChevronRight size={compact ? 12 : 13} strokeWidth={2} className="ug-thought-chevron" aria-hidden="true" />
        {streaming ? (
          <span className="ug-thought-title-group">
            <span className="ug-thought-live-dot" aria-hidden="true" />
            <span className="ug-thought-label agent-shimmer-text">{resolvedStreamingLabel}</span>
          </span>
        ) : (
          <span className="ug-thought-title-group">
            <span className="ug-thought-label">{resolvedLabel}</span>
            {resolvedSubtitle && <span className="ug-thought-subtitle">{resolvedSubtitle}</span>}
          </span>
        )}
        {durationText && <span className="ug-thought-duration">{durationText}</span>}
      </button>

      <div className="ug-thought-collapse" aria-hidden={!isExpanded}>
        <div className="ug-thought-collapse-inner">
          <div className="ug-thought-rail-wrap">
            <div
              ref={scrollBodyRef}
              className={`ug-thought-body${streaming && isExpanded ? ' is-streaming-viewport' : ''}`}
              onScroll={handleBodyScroll}
              onWheel={handleBodyWheel}
              dangerouslySetInnerHTML={everExpanded ? { __html: renderedHtml } : undefined}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

export default memo(GameThinkingBlock)
